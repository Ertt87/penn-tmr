"""Транзакционная граница интеграции DairyPlan. В rec никогда ничего не пишет."""
import datetime as dt
import json
import re
import sys
import threading
from itertools import groupby

from srv import dairyplan_runs as runs, db, state
from srv import dairyplan_milk as milk, dairyplan_projection as view, dairyplan_rules as rules
from srv.dairyplan_store import Journal, archive_hash, bind_groups, link_closure, utc

AGENT = ('import', 'heartbeat', 'agent/run')
_BOUND = 'expectedDbId expectedEpoch sourceId sourceEpoch streamId scope'
ADMIN = ('config', 'resolve', 'heads', 'mode', 'reconcile')
LOCAL_LIFECYCLE = threading.Lock()
_EXPECT = 'expectedDbId expectedEpoch '
_CONTROL = _EXPECT + 'expectedRev confirm author reason '


def now():
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0)


def _run(operation, authorize=None, before_commit=None):
    with state.LOCK, db.db_tx(write=True, durable=True) as con:
        # Локальное подтверждение проверяется до любых изменений и перед сохранением.
        check_pending = authorize(con) if authorize is not None else None
        j = Journal(con, now())
        runs.expire(j)
        view.tick(j)
        # Сохраняем обнаружение отката/просрочки, даже когда запрос отклонён.
        before = dict(j.rt), j.rev, j.dirty
        con.execute('SAVEPOINT request')
        try:
            result = operation(j)
        except rules.Error as exc:
            con.execute('ROLLBACK TO request')
            j.rt, j.rev, j.dirty = before
            result = exc
        con.execute('RELEASE request')
        if check_pending is not None:
            check_pending()
        if before_commit is not None and not isinstance(result, rules.Error):
            before_commit()
        j.finish()
    if isinstance(result, rules.Error):
        raise result
    return result


def monitor():
    _run(lambda j: None)


def pause_local(binding, identity):
    """Отложенное уведомление старого потока не может остановить другую базу."""
    def pause(j):
        if (not j.rt['paused'] and j.cfg and (j.did, j.epoch) == binding and
                all(j.cfg[key] == identity[key] for key in rules.IDENTITY)):
            j.pause('local_conflict')
    _run(pause)


def monitor_loop(stop):
    while not stop.wait(5):
        try:
            monitor()
        except Exception:
            print('DairyPlan: не удалось проверить календарь и журнал', file=sys.stderr, flush=True)


def status(local=False):
    return _run(lambda j: dict(view.snapshot(j, local), archiveHash=j.archive_hash()))


def days(date_from=None, date_to=None, local=False):
    return _run(lambda j: view.days(j, date_from, date_to, local))


def history(date, slot=None):
    if slot is None:
        return _run(lambda j: dict(view.archive_history(j, date), milkTransfer=milk.transfer(j, date)))
    return _run(lambda j: view.history(j, date, slot))


def pending_run(params):
    def read(j):
        rules.keys(params, _BOUND)
        _target(j, params)
        _source(j, params)
        return runs.pending(j)
    return _run(read)


def _target(j, body):
    if body.get('expectedDbId') != j.did or body.get('expectedEpoch') != j.epoch:
        raise rules.Error('Изменились база или эпоха', 'database_changed', 409)
    # Восстановление в работающем TMR не переносит права быстрого профиля на чужую базу.
    options = state.CONFIG.get('dairyplan')
    binding = options.get('_quickBinding') if isinstance(options, dict) else None
    if binding and (not j.cfg or binding != (j.did, j.cfg['sourceId'])):
        raise rules.Error('База не соответствует подключению DairyPlan', 'database_changed', 409)


def _source(j, obj):
    if not j.cfg or not isinstance(obj, dict) or any(obj.get(k) != j.cfg[k] for k in rules.IDENTITY):
        raise rules.Error('Источник или поколение не зарегистрированы', 'source_mismatch', 409)
    if j.rt['paused']:
        raise rules.Error('Приём приостановлен', 'paused', 409)
    if j.rt['mode'] == 'off':
        raise rules.Error('Приём DairyPlan выключен', 'dairyplan_disabled', 409)


def _heartbeat(j, body):
    rules.keys(body, _BOUND + ' highSeq observedThrough')
    _source(j, body)
    high = rules.integer(body['highSeq'], 0)
    rt = j.rt
    observed = body['observedThrough']
    if observed is not None:
        rules.require(rules.instant(observed, j.cfg) <= j.now + dt.timedelta(seconds=30),
                      'Время агента опережает сервер')
    if high < rt['highSeq'] or (observed and rt['observedThrough'] and observed < rt['observedThrough']):
        j.pause('checkpoint_regressed')
        # Только для объяснения паузы. Принятая граница highSeq остаётся прежней.
        rt['reportedHighSeq'] = high
        return rules.Error('Контрольная граница уменьшилась', 'checkpoint_regressed', 409)
    # Обычный сигнал связи не должен каждые несколько секунд обесценивать
    # открытую форму решения. Ревизию меняем при изменении доступности данных.
    boundary, was_fresh = rt['observedThrough'], view.fresh(j)
    if high != rt['highSeq'] or high != rt['verifiedSeq']:
        j.advance(high)
    elif bool(observed) != bool(boundary) or (observed and observed != boundary and j.con.execute(
            'SELECT 1 FROM dp_event WHERE checked>? AND checked<=? LIMIT 1', (boundary, observed)).fetchone()):
        j.touch()
    rt.update(lastSeen=utc(j.now), observedThrough=observed, verifiedSeq=high)
    if view.fresh(j) != was_fresh:
        j.touch()
    if not view.fresh(j) and not rt.get('review') and not (
            rt['mode'] == 'shadow' and view.history_unavailable(j) and not boundary):
        rt.update(mode='shadow', review=True, reason='stale')
        j.log('suspend', {'reason': 'stale' if observed else 'unverified_history'})
    if not j.dirty:
        j.con.execute('UPDATE dp_runtime SET body=? WHERE id=1', (rules.encode(rt),))
    return dict(j.identity(), contiguousSeq=rt['contiguousSeq'], highSeq=rt['highSeq'], paused=rt['paused'])


def _agent_calendar(j, body):
    """Агент сообщает, по какому календарю он читает. Это не сигнал связи и не меняет историю.

    Пауза и выключенный приём не мешают запомнить факт и сами от него не снимаются.
    """
    rules.keys(body, _BOUND + ' agentCalendarVersion agentCalendarHash')
    if not j.cfg or any(body[k] != j.cfg[k] for k in rules.IDENTITY):
        raise rules.Error('Источник или поколение не зарегистрированы', 'source_mismatch', 409)
    checksum = body['agentCalendarHash']
    rules.require(isinstance(checksum, str) and re.fullmatch(r'[0-9a-f]{64}', checksum))
    seen = dict(version=rules.integer(body['agentCalendarVersion']), hash=checksum)
    if j.rt.get('agentCalendar') != seen:
        j.rt['agentCalendar'] = seen
        j.touch()
    return runs.pending(j)


def _unknown(j, seq, reason):
    """Если граница разрыва неизвестна, исключить весь охват, но продолжать сбор."""
    # У повторного сигнала о том же факте сохраняется уже принятое решение.
    raw = j.con.execute('SELECT body FROM dp_event WHERE seq=?', (seq,)).fetchone()
    event = json.loads(raw[0])
    if event['type'] in rules.SIGNALS:
        for row in j.con.execute('SELECT body FROM dp_event WHERE fact=? AND seq!=?',
                                 (event['payload']['factId'], seq)):
            if rules.subject(json.loads(row[0])) == rules.subject(event):
                return
    # Последующие диагностические события не закрывают сверку разрыва источника.
    current = j.rt['reason']
    j.rt.update(mode='shadow', review=True, reason='gap' if current == 'gap' else reason)
    j.log('suspend', dict(seq=seq, reason=reason))


def _place_close(j, e, cfg):
    p, seq = e['payload'], e['seq']
    start, end, checked = [rules.instant(p[key], cfg) for key in ('start', 'end', 'checked')]
    day = rules.farm_day(start, cfg)
    plan = rules.config_at(j.configs, day)
    if not plan or end - start > dt.timedelta(days=1):
        _unknown(j, seq, 'outside_calendar')
        return
    try:
        rules.grams(p['total'], p['unit'])
        issue = None
    except ValueError as exc:
        issue = str(exc)
    if not start < end <= checked or p['schedule'] != plan['schedule']:
        issue = 'invalid_mses'
    if plan['version'] != cfg['version']:
        issue = 'wrong_period'
    found = False
    for d in sorted({day, rules.farm_day(end, cfg)}):
        current = rules.config_at(j.configs, d)
        if not current:
            continue
        for slot in current['slots']:
            left, right = rules.window(d, current, slot)
            if left <= start < right or (start < right and left < end):
                found = True
                within = left <= start < end <= right
                j.link(d, slot['id'], seq, issue if within else 'overlap')
    if not found:
        _unknown(j, seq, 'outside_calendar')


def _place(j, e, cfg):
    p, seq, kind = e['payload'], e['seq'], e['type']
    if kind == 'mses':
        _place_close(j, e, cfg)
        link_closure(j.con, seq, p)
    elif 'date' in p:
        plan = rules.config_at(j.configs, p['date'])
        if not plan or not any(s['id'] == p['slot'] for s in plan['slots']):
            _unknown(j, seq, 'unknown_slot')
        else:
            j.link(p['date'], p['slot'], seq, None if plan == cfg else 'wrong_period')
    elif 'msesSeq' in p:
        ref = p['msesSeq']
        row = j.con.execute("SELECT checked,json_extract(body,'$.type') FROM dp_event WHERE seq=?", (ref,)).fetchone()
        if row and row[1] in rules.ARCHIVE:
            raise rules.Error('Архивная строка не может быть рабочим закрытием', 'invalid_reference')
        if row and not row[0]:
            _unknown(j, seq, 'invalid_reference')
        elif row:
            for day, slot in j.links(ref):
                j.link(day, slot, seq)
    else:
        _unknown(j, seq, kind)
    targets = j.links(seq)
    # Сначала могли прийти зависимые события, в том числе спор без групп.
    for row in j.con.execute('SELECT seq FROM dp_event WHERE ref=?', (seq,)):
        if kind != 'mses':
            _unknown(j, row[0], 'invalid_reference')
        for day, slot in targets:
            j.link(day, slot, row[0])
    return targets


def _receipt(j, e, checksum, result):
    receipt = dict(j.identity(), status='stored', hash=checksum, result=result,
                   **{k: e[k] for k in ('sourceId', 'sourceEpoch', 'streamId', 'seq')})
    j.con.execute('INSERT INTO dp_receipt VALUES(?,?,?,?)', (j.did, j.epoch, e['seq'], rules.encode(receipt)))
    return receipt


def _index_archive(con, seq, kind, payload):
    mass = 'total' if kind == 'archive_mses' else 'mass'
    normalized = dict(payload, **{mass: rules.grams(payload[mass], payload['unit']), 'unit': 'g'})
    if kind == 'archive_mses' and payload['end']:
        # Старый агент записывал напечатанный ноль как null. При совпадении остальных
        # полей в сверке остаётся строка с полуночью, а оба исходных события сохраняются.
        midnight = f"{payload['date']}T00:00:00{payload['end'][19:]}"
        if payload['start'] == midnight:
            legacy = rules.digest([kind, dict(normalized, start=None)])
            con.execute('DELETE FROM dp_archive WHERE subject=?', (legacy,))
        elif payload['start'] is None:
            known = rules.digest([kind, dict(normalized, start=midnight)])
            if con.execute('SELECT 1 FROM dp_archive WHERE subject=?', (known,)).fetchone():
                return
    subject = rules.digest([kind, normalized])
    con.execute('INSERT INTO dp_archive VALUES(?,?,?,?) ON CONFLICT(subject) DO NOTHING',
                (seq, kind, payload['date'], subject))


def _import(j, body):
    rules.keys(body, _EXPECT + 'hash event')
    e = body['event']
    _source(j, e)
    version = rules.integer(e.get('configVersion'))
    if version > len(j.configs):
        raise rules.Error('Неизвестная версия настроек', 'config_mismatch', 409)
    cfg = j.configs[version - 1]
    rules.validate_event(e, cfg)
    checksum = rules.digest(e)
    if checksum != body['hash']:
        raise rules.Error('Не совпала контрольная сумма события', 'hash_mismatch')
    seq, p = e['seq'], e['payload']
    archive = e['type'] in rules.ARCHIVE
    old = j.con.execute('SELECT hash FROM dp_event WHERE seq=?', (seq,)).fetchone()
    if old:
        if checksum != old[0]:
            j.pause('sequence_conflict')
            j.log('conflict', dict(seq=seq, previousHash=old[0], hash=checksum))
            # Диагностика должна попасть в COMMIT, обычное исключение её откатит.
            return rules.Error('Занятый номер с другим содержимым', 'sequence_conflict', 409)
        receipt = j.con.execute('SELECT body FROM dp_receipt WHERE db_id=? AND epoch=? AND seq=?',
                                (j.did, j.epoch, seq)).fetchone()
        if receipt:
            return json.loads(receipt[0])
        j.touch()
        if archive:
            return _receipt(j, e, checksum, 'archive_only')
        targets = j.links(seq)
    else:
        j.con.execute('INSERT INTO dp_event VALUES(?,?,?,?,?,?,?)',
                      (seq, checksum, rules.encode(e), p.get('msesSeq'),
                       None if archive else p.get('checked'), p.get('factId'), utc(j.now)))
        j.advance(seq)
        if archive:
            _index_archive(j.con, seq, e['type'], p)
            return _receipt(j, e, checksum, 'archive_only')
        if not j.rt['firstSeen']:
            j.rt['firstSeen'] = utc(j.now)
        targets = _place(j, e, cfg)
        view.refresh(j, targets)
    if targets:
        day, slot = sorted(targets)[0]
        row = j.con.execute('SELECT status FROM dp_slot WHERE day=? AND slot=?', (day, slot)).fetchone()
        result = row[0] if row else 'waiting_mses'
        if result == 'accepted' and view.block(j):
            result = 'stale'
    else:
        result = 'disputed' if j.rt.get('review') else 'waiting_mses'
    return _receipt(j, e, checksum, result)


def _confirm(body):
    other = rules.label(body.get('confirmedBy'))
    rules.require(other.casefold() != body['author'].casefold(), 'Укажите отдельного подтверждающего зоотехника')


def _validate_new_period(con, previous, cfg, moment):
    day, cut, offset = cfg['from'], previous['dayStart'], previous['offset']
    if day <= rules.farm_day(moment, previous):
        cutoff = rules.instant(f'{day}T{cut}:00{offset}', previous)
        local_now = moment.astimezone(cutoff.tzinfo)
        raise rules.Error(
            f'Новая привязка возможна только с незатронутых будущих суток. '
            f'Период с {day} {cut} {offset} уже начался. Сейчас {local_now:%Y-%m-%d %H:%M:%S} {offset} '
            'по часам приёмника. Сохраните исходный отчёт и ведите ручной учёт за этот период. '
            'Для смены календаря выберите следующие незатронутые хозяйственные сутки.')
    rules.require(not con.execute('SELECT 1 FROM dp_slot WHERE day>=? LIMIT 1', (day,)).fetchone(),
                  'Новая привязка возможна только с незатронутых будущих суток. '
                  'За выбранный или последующий день уже есть данные. Сверьте их с исходным отчётом.')


def _configure(j, body):
    rules.keys(body, _CONTROL + 'config')
    cfg = body['config']
    rules.validate_config(cfg, j.configs)
    bind_groups(j.con, cfg['mappings'])
    initial_setup = not j.cfg
    if j.cfg:
        _validate_new_period(j.con, j.cfg, cfg, j.now)
    j.con.execute('INSERT INTO dp_config VALUES(?,?)', (cfg['version'], rules.encode(cfg)))
    j.configs.append(cfg)
    if initial_setup or j.rt['mode'] != 'off':
        j.rt['mode'] = 'shadow'


def _resolve(j, body):
    rules.keys(body, _CONTROL + 'date slot action confirmedBy', 'version')
    _confirm(body)
    day, name = body['date'], body['slot']
    rules.parse_date(day)
    slot = rules.slot_by_id(rules.config_at(j.configs, day), name)
    item = view.compute(j, day, slot)
    rules.require(body['action'] in ('accept', 'missing', 'cancel'))
    affected = {(day, name)}
    if item['selected']:
        affected.update(j.links(item['selected']['msesSeq']))
    if body['action'] == 'accept':
        version = rules.integer(body.get('version'))
        selected = next((c for c in item['candidates'] if c['version'] == version and c['valid']), None)
        rules.require(selected, 'Нет пригодной версии для принятия')
        owner = j.con.execute('SELECT day,slot FROM dp_slot WHERE closure=?', (j.closure(selected),)).fetchone()
        if owner and tuple(owner) != (day, name):
            raise rules.Error('Закрытие уже принято в другом интервале', 'closure_in_use', 409)
        affected.update(j.links(selected['msesSeq']))
    else:
        rules.require('version' not in body)
    decision = dict(body, facts=item['facts'], contiguousSeq=j.rt['contiguousSeq'],
                    affected=[dict(date=d, slot=s) for d, s in sorted(affected)],
                    reviewed=[e['seq'] for e in item['events']])
    j.log('resolve', decision, day, name)
    for other_day, other_slot in sorted(affected - {(day, name)}):
        j.log('related_resolve', dict(date=day, slot=name, action=body['action'], version=body.get('version'),
                                      author=body['author'], reason=body['reason']), other_day, other_slot)
    view.refresh(j, affected)


def _heads(j, body):
    rules.keys(body, _CONTROL + 'date groupId heads', 'sameCoverage')
    day, gid, heads = body['date'], rules.identifier(body['groupId']), body['heads']
    rules.parse_date(day)
    cfg = rules.config_at(j.configs, day)
    group = next((m for m in cfg['mappings'] if m['groupId'] == gid), None) if cfg else None
    rules.require(group, 'Группа не привязана')
    if heads is None:
        j.con.execute('DELETE FROM dp_heads WHERE day=? AND gid=?', (day, gid))
    else:
        rules.integer(heads, 1, 1000000)
        row, data = j.intake(day, j.group_name(group))
        limits = data.get('headsRange')
        rules.require(body.get('sameCoverage') is True and data.get('heads') == heads
                      and data.get('headsSource') != 'current' and (not limits or limits == [heads, heads])
                      and not data.get('headsIncomplete') and not data.get('headsPartial'),
                      'Нужна сверенная полная ведомость с тем же поголовьем')
        j.con.execute('INSERT OR REPLACE INTO dp_heads VALUES(?,?,?,?,?)', (day, gid, row['id'], row['rev'], heads))


def _require_resolved_slots(j):
    rows = j.con.execute("SELECT day,slot,status,reason FROM dp_slot "
                         "WHERE status NOT IN ('accepted','cancelled') ORDER BY day")
    for day, slots in groupby(rows, key=lambda row: row['day']):
        # При новых фактах проекция меняет статус закрытого пропуска на disputed.
        pending = [row for row in slots if row['status'] != 'missing'
                   or (j.decision(day, row['slot']) or {}).get('action') != 'missing']
        if not pending:
            continue
        cfg = rules.config_at(j.configs, day)
        planned = {slot['id']: slot for slot in cfg['slots']}
        first = min(pending, key=lambda row: rules.window(day, cfg, planned[row['slot']])[0])
        slot = planned[first['slot']]
        problem = {
            'missing': 'Оператор ещё не зафиксировал пропуск.',
            'disputed': 'В данных о дойке есть расхождения. Разберите спор.',
            'waiting_mses': 'Сводка о дойке ещё не поступила.',
            'waiting_groups': 'Отчёт по группам ещё не поступил.',
            'overdue': 'Срок ожидания отчёта о дойке истёк.',
        }[first['status']]
        if first['status'] == 'disputed' and first['reason'] == 'new_evidence':
            problem = 'После решения оператора поступили новые сведения. Разберите дойку снова.'
        date = rules.parse_date(day)
        raise rules.Error('Рабочий режим пока нельзя включить из-за дойки '
                          f'за {date:%d.%m.%Y} ({slot["start"]}–{slot["end"]}). {problem}')


def _mode(j, body):
    rules.keys(body, _CONTROL + 'mode', 'sourceVerified confirmedBy')
    mode = body['mode']
    rules.require(mode in ('off', 'shadow', 'live'))
    if mode == 'live':
        _confirm(body)
        rules.require(body.get('sourceVerified') is True and view.can_live(),
                      'Нет допуска к рабочему расчёту или не проверен источник')
        rules.require(j.active_cfg == j.cfg and j.con.execute(
            "SELECT 1 FROM dp_slot WHERE day>=? AND status='accepted' LIMIT 1", (j.cfg['from'],)).fetchone(),
            'Сначала проверьте дойку в последней версии настроек')
        rules.require(not view.block(j) and view.fresh(j) and j.rt['verifiedSeq'] == j.rt['highSeq'],
                      'Требуется непрерывный журнал и свежая независимая сверка')
        _require_resolved_slots(j)
        rules.require(not j.con.execute('SELECT 1 FROM dp_event WHERE checked>? LIMIT 1',
                                        (j.rt['observedThrough'],)).fetchone(), 'История проверена не полностью')
        rules.require(not j.con.execute('''SELECT 1 FROM dp_event e WHERE NOT EXISTS (
                          SELECT 1 FROM dp_receipt r WHERE r.db_id=? AND r.epoch=? AND r.seq=e.seq) LIMIT 1''',
                                        (j.did, j.epoch)).fetchone(), 'Повторите архив в текущую эпоху')
        today = rules.parse_date(rules.farm_day(j.now, j.cfg))
        rules.require(rules.parse_date(j.rt.get('cursor', j.configs[0]['from'])) >= today - dt.timedelta(days=1),
                      'Идёт заполнение календаря')
    opts = state.CONFIG.get('dairyplan') or {}
    if mode == 'shadow' and j.rt['mode'] == 'off' and isinstance(opts, dict) and opts.get('_quickBinding'):
        # Время выключенного приёма не входит в ожидание нового сигнала.
        # Оставляем границы журнала и все основания для независимой сверки.
        j.rt.update(firstSeen=utc(j.now), lastSeen=None)
    j.rt['mode'] = mode
    if mode == 'off':
        runs.cancel(j.con, j.now, 'off')


def _validate_control(body):
    rules.require(body.get('confirm') is True, 'Подтвердите изменение')
    rules.label(body.get('author'))
    rules.label(body.get('reason'))


def _validate_reconcile(con, high_seq, body):
    rules.keys(body, _CONTROL + 'highSeq confirmedBy', 'archiveHash')
    _confirm(body)
    if 'archiveHash' in body:
        rules.require(body['archiveHash'] == archive_hash(con), 'Хеши журнала и архива различаются')
    rules.require(rules.integer(body['highSeq'], 0) == high_seq, 'Сверьте границу архива')


def _manage(j, op, body):
    _validate_control(body)
    if rules.integer(body.get('expectedRev'), 0) != j.rev:
        raise rules.Error('Данные изменились, повторите сверку', 'revision_changed', 409)
    if not j.cfg and op != 'config':
        raise rules.Error('Сперва зарегистрируйте источник')
    if j.rt['paused'] and op != 'reconcile':
        raise rules.Error('Приём на паузе. Необходима сверка с архивом агента', 'paused', 409)
    if op in ('resolve', 'config') and j.rt['contiguousSeq'] != j.rt['highSeq']:
        raise rules.Error('В журнале есть недоставленные события', 'sequence_gap', 409)
    if op == 'config':
        _configure(j, body)
    elif op == 'resolve':
        _resolve(j, body)
        return j.identity()
    elif op == 'heads':
        _heads(j, body)
    elif op == 'mode':
        _mode(j, body)
    elif op == 'reconcile':
        _validate_reconcile(j.con, j.rt['highSeq'], body)
        j.rt.pop('reportedHighSeq', None)
        j.rt.update(mode='shadow', paused=False, review=False, reason=None, firstSeen=utc(j.now),
                    lastSeen=None, observedThrough=None, verifiedSeq=0)
    j.log(op, body, body.get('date'))
    return j.identity()


def post(op, body, *, authorize=None, before_commit=None):
    def change(j):
        if op == 'run':
            if body:
                rules.keys(body, _EXPECT)
                _target(j, body)
            return runs.request(j)
        _target(j, body)
        if op == 'agent/run':
            if 'agentCalendarVersion' in body:
                return _agent_calendar(j, body)
            rules.keys(body, _BOUND + ' runId status', 'newEvents delivered reasonCode queueHighSeq')
            _source(j, body)
            return runs.report(j, body)
        if op == 'import':
            return _import(j, body)
        if op == 'heartbeat':
            return _heartbeat(j, body)
        if op in ADMIN:
            opts = state.CONFIG.get('dairyplan')
            if (op in ('config', 'mode', 'reconcile') and authorize is None and
                    isinstance(opts, dict) and opts.get('_localCombined')):
                raise rules.Error('Подтвердите изменение локального профиля в приложении.', 'forbidden', 403)
            return _manage(j, op, body)
        raise rules.Error('Нет такого адреса', 'not_found', 404)
    return _run(change, authorize, before_commit)
