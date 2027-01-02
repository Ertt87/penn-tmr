"""Молоко по группам за хозяйственные сутки для ручного переноса в ведомость.

Только чтение: ничего не пишет и не участвует в автоматическом зачёте. Килограммы
группе отдаются лишь тогда, когда все плановые дойки суток бесспорны и сумма групп
каждой дойки сходится с её общим итогом. Всё остальное видно отдельно, к сверке.
"""
import datetime as dt

from srv import dairyplan_projection as view, dairyplan_rules as rules

# Дословный сигнал агента: в отчёте есть MSes, но нет подтверждённой истории Check.
UNTRUSTED = 'Кандидат MSes без подтверждённой границы истории.'

_DELIVERY_REASONS = ('delivery_in_progress', 'delivery_incomplete', 'sequence_gap')
_DELIVERY_BLOCKERS = ('paused',) + _DELIVERY_REASONS

MESSAGES = {
    'no_reports': 'Отчёты за эти сутки не поступали.',
    'anomaly_only': 'Отчёт за эти сутки пришёл, но молоко из него не прочитано. '
                    'Причина указана у дойки в журнале доек.',
    'outside_calendar': 'Дата вне календаря DairyPlan: привязка групп за эти сутки не подтверждена.',
    'paused': 'Приём DairyPlan на паузе. Сначала выполните сверку с архивом.',
    'delivery_in_progress': 'Идёт обмен с DairyPlan. Дождитесь его окончания и откройте окно переноса снова.',
    'delivery_incomplete': 'Последний обмен с DairyPlan завершился не полностью. Запустите обмен ещё раз. '
                           'Если все данные уже дошли, повторный обмен снимет эту блокировку.',
    'sequence_gap': 'В номерах событий есть пропуск. Часть событий ещё не подтверждена.',
    'incomplete': 'Есть не все плановые дойки суток, молоко за сутки неполное.',
    'no_groups': 'Есть общий итог дойки, но нет строк групп с её временем. Общий итог между группами не делится.',
    'mass_differs': 'Сумма групп не совпадает с общим итогом дойки.',
    'conflicting_closure': 'У одного закрытия Check несколько разных версий.',
    'conflicting_interval': 'Сводки за одно время дойки с разным Check расходятся или повторяются.',
    'multiple_mses': 'За одну плановую дойку несколько закрытий.',
    'multiple_versions': 'За одну дойку несколько разных групповых выгрузок.',
    'conflicting_groups': 'Одна группа встречается в дойке несколько раз с разными данными.',
    'source_conflict': 'Архивный и текущий отчёты расходятся.',
    'source_gap': 'В истории источника есть разрыв, часть текущих отчётов могла не дойти. Сверьте с исходным отчётом.',
    'negative_count': 'Дойка группы не завершена.',
    'zero_unconfirmed': 'Нулевая масса или нулевое число измерений не подтверждены.',
    'incomplete_time': 'У сводки нет времени начала или конца дойки.',
    'invalid_time_order': 'Начало дойки не раньше конца.',
    'check_before_end': 'Check выполнен раньше конца дойки.',
    'late_check': 'Check выполнен слишком поздно после дойки.',
    'invalid_mses': 'Сводка относится к другому расписанию или непригодна.',
    'outside_window': 'Дойка выходит за плановое время.',
    'resolved_missing': 'Для этой дойки зафиксирован пропуск.',
    'disputed': 'Дойка спорная, сверьте с исходным отчётом.',
    'group_set': 'Состав групп в выгрузке не соответствует привязке.',
    'group_unbound': 'Номер группы не привязан к кормовой группе.',
    'group_time_unmatched': 'Время группы не попадает ни в одну дойку.',
    'group_time_ambiguous': 'Время группы подходит нескольким дойкам.',
    'group_time_unknown': 'У строки группы нет понятного времени.',
    'group_no_data': 'Строк этой группы в отчётах за сутки нет.',
    'partial_groups': 'Перенести можно не все группы. Остальные сверьте с отчётом.',
}
# При этих причинах общий итог суток неоднозначен, складывать его нельзя.
_TOTAL_CONFLICTS = ('conflicting_closure', 'conflicting_interval', 'multiple_mses', 'source_conflict')
_PAIR_REASONS = {'balance': 'mass_differs', 'outside_session': 'group_time_unmatched', 'gap': 'source_gap'}


def _grams(mass, unit):
    try:
        return rules.grams(mass, unit)
    except ValueError:
        return None


def _row(number, row):
    return dict(num=number, grams=_grams(row['mass'], row['unit']), count=row['count'],
                first=row['first'], last=row['last'])


def _rows_reason(cfg, total, rows):
    """Можно ли считать массу дойки полностью распределённой по группам."""
    if total is None:
        return 'invalid_mses'
    if not rows:
        return 'no_groups'
    if any(row['grams'] is None for row in rows):
        return 'disputed'
    if len({row['num'] for row in rows}) != len(rows):
        return 'conflicting_groups'
    if any(row['count'] < 0 for row in rows):
        return 'negative_count'
    if not total and not cfg['allowZero']:
        return 'zero_unconfirmed'
    if abs(sum(row['grams'] for row in rows) - total) > cfg['toleranceG']:
        return 'mass_differs'
    return None


def _farm(j, moment):
    return rules.farm_day(rules.instant(moment, j.cfg), j.cfg)


def _archive(j, day):
    """Архивные сводки суток с их строками групп и строки групп без однозначной сводки.

    Соседние календарные даты нужны для ночных доек и строк после полуночи.
    """
    date = rules.parse_date(day)
    near = [(date + dt.timedelta(days=n)).isoformat() for n in (-1, 0, 1, 2)]
    sessions = [dict(row, rows=[]) for d in near for row in view._archive_sessions(j, d)]
    strays = []
    for d in near:
        for group in view._archive_rows(j, d, 'archive_group'):
            first, last = group['first'], group['last']
            row = _row(group['group'], group)
            if not first or not last or first > last:
                if group['date'] == day:
                    strays.append(dict(row, reason='group_time_unknown'))
                continue
            owners = [s for s in sessions if s['start'] and s['end'] and s['start'] < s['end']
                      and s['start'] <= first <= last <= s['end']]
            if len(owners) == 1:
                owners[0]['rows'].append(row)
            elif owners:
                if any(_farm(j, s['start']) == day for s in owners):
                    strays.append(dict(row, reason='group_time_ambiguous'))
            elif _farm(j, first) == day:
                strays.append(dict(row, reason='group_time_unmatched'))
    sessions = [s for s in sessions if (_farm(j, s['start']) if s['start'] else s['date']) == day]
    return sessions, strays


def _archive_observation(j, day, cfg, session):
    slot, deadline = None, None
    if session['start'] and session['end'] and session['start'] < session['end']:
        start, end = (rules.instant(session[key], j.cfg) for key in ('start', 'end'))
        for item in cfg['slots']:
            left, right = rules.window(day, cfg, item)
            if left <= start < end <= right:
                slot, deadline = item['id'], right + dt.timedelta(minutes=cfg['graceMinutes'])
    issues = list(session['issues'])
    # Для ночной дойки Check сразу после полуночи не является поздним, если он в пределах плана.
    if deadline and 'late_check' in issues and rules.instant(session['checked'], j.cfg) <= deadline:
        issues.remove('late_check')
    conflict = next((code for code in ('conflicting_closure', 'conflicting_interval') if code in issues), None)
    total = _grams(session['total'], session['unit'])
    reason = conflict or (issues[0] if issues else None) or (None if slot else 'outside_window')
    return dict(source='archive', slot=slot, start=session['start'], end=session['end'],
                checked=session['checked'], grams=total, rows=session['rows'], unverified=True,
                reason=reason or _rows_reason(cfg, total, session['rows']))


def _lacks_history(item, events):
    """Комплект не принят только из-за отсутствия истории Check, без иных сигналов источника."""
    return (item['reason'] in (UNTRUSTED, 'unverified') and not any(issue for _, issue in events)
            and not any(e['type'] in rules.SIGNALS and (e['type'] != 'anomaly' or e['payload']['reason'] != UNTRUSTED)
                        for e, _ in events))


def _defect(cfg, candidate, events):
    """Остальные проверки комплекта так, как если бы история Check была подтверждена."""
    batch = next(e for e, _ in events if e['seq'] == candidate['version'])
    if batch['configVersion'] != cfg['version']:
        return 'disputed'
    return rules.pair(cfg, candidate['close'], dict(batch['payload'], verified=True, evidence='manual'))[1]


def _current_observation(j, day, cfg, slot, events):
    """Обычные (не архивные) отчёты этой дойки и решение оператора по ней."""
    name = slot['id']
    decision = j.decision(day, name)
    action = decision['action'] if decision else None
    closes = [e for e, _ in events if e['type'] == 'mses']
    if not closes:
        return None, action
    item = view.compute(j, day, slot)
    chosen = item['selected']
    unverified = False
    if item['status'] == 'accepted':
        close, raw, reason = chosen['close'], chosen['rows'], None
    else:
        candidates = item['candidates']
        close = candidates[0]['close'] if len(candidates) == 1 else item['observed']
        raw = {}
        if len(candidates) == 1:
            raw = candidates[0]['rows']
        if len({rules.subject(e) for e in closes}) > 1:
            reason = 'multiple_mses'
        elif len(candidates) > 1:
            reason = 'multiple_versions'
        elif not candidates:
            reason = 'no_groups'
        else:
            unverified = _lacks_history(item, events)
            code = _defect(cfg, candidates[0], events) if unverified else candidates[0]['reason'] or item['reason']
            code = _PAIR_REASONS.get(code, code)
            reason = code if code is None or code in MESSAGES else 'disputed'
    total = _grams(close['total'], close['unit']) if close else None
    rows = [_row(number, row) for number, row in sorted(raw.items())]
    # Несколько версий показываем все: оператор сверяет их сам.
    if reason == 'multiple_versions':
        rows = [_row(number, row) for c in item['candidates'] for number, row in sorted(c['rows'].items())]
    return dict(source='current', slot=name, start=close.get('start'), end=close.get('end'),
                checked=close.get('checked'), grams=total, rows=rows, unverified=unverified,
                reason=reason or _rows_reason(cfg, total, rows)), action


def _masses(observation):
    return sorted((row['num'], row['grams']) for row in observation['rows'])


def _choose(archive, current, action):
    """Одно наблюдение на плановую дойку: (выбранное, причина отказа)."""
    if action == 'missing':
        return None, 'resolved_missing'
    if len(archive) > 1:
        codes = [o['reason'] for o in archive]
        return None, next((c for c in ('conflicting_closure', 'conflicting_interval') if c in codes),
                          'multiple_mses')
    if archive and current:
        old = archive[0]
        if old['grams'] != current['grams']:
            return None, 'source_conflict'
        if not old['reason'] and not current['reason']:
            return (current, None) if _masses(old) == _masses(current) else (None, 'source_conflict')
        if current['reason'] == 'no_groups':
            return old, old['reason']
        if old['reason'] == 'no_groups':
            return current, current['reason']
        return None, current['reason'] or old['reason']
    chosen = archive[0] if archive else current
    return (chosen, chosen['reason']) if chosen else (None, 'incomplete')


def _kg(grams):
    return None if grams is None else grams / 1000


def _note(reason):
    if reason in _DELIVERY_REASONS:
        # Общий код сохраняем для клиентов, точную причину передаём отдельно.
        return dict(reason='delivery_incomplete', deliveryReason=reason, message=MESSAGES[reason])
    return dict(reason=reason, message=MESSAGES.get(reason) if reason else None)


def transfer(j, day):
    rules.parse_date(day)
    cfg = rules.config_at(j.configs, day)
    result = dict(date=day, dbId=j.did, epoch=j.epoch, rev=j.rev, manualOnly=True,
                  intervals=dict(expected=0, complete=0), rows=[], review=[], totals=[], totalKg=None)
    if not cfg:
        return _outside_calendar(j, day, result)
    delivery = view._archive_delivery(j)
    blocked = next((code for code in _DELIVERY_BLOCKERS if code in delivery), None)
    sessions, strays = _archive(j, day)
    archive = [_archive_observation(j, day, cfg, s) for s in sessions]
    slots, observations = {}, list(archive)
    has_anomaly = False
    # Разрыв касается потока текущих отчётов. Готовый архивный файл от него не зависит.
    gap = j.rt.get('review') and j.rt['reason'] == 'gap'
    for slot in cfg['slots']:
        name = slot['id']
        events = j.events(day, name)
        has_anomaly = has_anomaly or any(event['type'] == 'anomaly' for event, _ in events)
        current, action = _current_observation(j, day, cfg, slot, events)
        old = [o for o in archive if o['slot'] == name]
        if current:
            if gap:
                current['reason'] = current['reason'] or 'source_gap'
            observations.append(current)
        if action == 'cancel':
            if old or current:
                slots[name] = None, 'source_conflict'
            continue
        slots[name] = _choose(old, current, action)
    unplaced = [o for o in archive if not o['slot']]
    result['intervals'] = dict(expected=len(slots),
                               complete=sum(1 for chosen, reason in slots.values() if chosen and not reason))
    failures = [o['reason'] for o in unplaced]
    failures += sorted((reason for _, reason in slots.values() if reason), key=lambda r: r == 'incomplete')
    day_reason = blocked or (failures[0] if failures else None) or (None if slots else 'incomplete')

    def reason_of(observation):
        chosen_reason = slots.get(observation['slot'], (None, None))[1]
        return blocked or chosen_reason or observation['reason'] or day_reason

    _totals(result, observations, unplaced, slots, reason_of)
    if day_reason:
        shown = set()
        for observation in observations:
            for row in observation['rows']:
                key = observation['slot'], row['num'], row['grams'], row['first'], row['last']
                if key not in shown:
                    shown.add(key)
                    _review(j, cfg, result, row, observation['slot'], observation['source'], reason_of(observation))
    else:
        _groups(j, cfg, result, slots, strays)
    for row in strays:
        if day_reason:
            _review(j, cfg, result, row, None, 'archive', blocked or row['reason'])
    return _finish(result, day_reason, has_anomaly=has_anomaly)


def _totals(result, observations, unplaced, slots, reason_of):
    seen = set()
    for o in observations:
        key = o['slot'], o['start'], o['end'], o['checked'], o['grams']
        if key in seen:
            continue
        seen.add(key)
        result['totals'].append(dict(slot=o['slot'], start=o['start'], end=o['end'], checked=o['checked'],
                                     kg=_kg(o['grams']), source=o['source'], **_note(reason_of(o))))
    conflict = any(reason in _TOTAL_CONFLICTS for _, reason in slots.values()) or any(
        o['reason'] in _TOTAL_CONFLICTS for o in unplaced)
    values = [o['grams'] for o in unplaced]
    for name, (chosen, _) in slots.items():
        chosen = chosen or next((o for o in observations if o['slot'] == name), None)
        if chosen:
            values.append(chosen['grams'])
    if values and not conflict and None not in values:
        result['totalKg'] = sum(values) / 1000


def _mapping(j, cfg, number):
    mapping = next((m for m in cfg['mappings'] if m['group'] == number), None)
    return mapping, j.group_name(mapping) if mapping else None


def _review(j, cfg, result, row, slot, source, reason):
    name = _mapping(j, cfg, row['num'])[1] if cfg else None
    result['review'].append(dict(group=name, groupNum=row['num'], kg=_kg(row['grams']),
                                 date=(row['last'] or row['first'] or result['date'] or '')[:10],
                                 start=row['first'], end=row['last'], slot=slot, source=source, **_note(reason)))


def _groups(j, cfg, result, slots, strays):
    """Все дойки суток бесспорны: складываем каждую группу и отсеиваем сомнительные по отдельности."""
    chosen = [(name, o) for name, (o, _) in slots.items()]
    known = {m['group'] for m in cfg['mappings']}
    for mapping in cfg['mappings']:
        number, group = mapping['group'], j.group_name(mapping)
        parts = [(slot, o, row) for slot, o in chosen for row in o['rows'] if row['num'] == number]
        stray = [row for row in strays if row['num'] == number]
        reason = stray[0]['reason'] if stray else None
        if not group:
            reason = 'group_unbound'
        elif not cfg['allowZero'] and any(not row['grams'] or not row['count'] for _, _, row in parts):
            reason = 'zero_unconfirmed'
        if reason:
            for slot, o, row in parts:
                _review(j, cfg, result, row, slot, o['source'], reason)
            for row in stray:
                _review(j, cfg, result, row, None, 'archive', row['reason'])
        elif not parts:
            result['review'].append(dict(group=group, groupNum=number, kg=None, date=result['date'], start=None,
                                         end=None, slot=None, source=None, **_note('group_no_data')))
        else:
            sources = {o['source'] for _, o, _ in parts}
            result['rows'].append(dict(
                group=group, groupId=mapping['groupId'], groupNum=number,
                kg=sum(row['grams'] for _, _, row in parts) / 1000,
                measurements=sum(row['count'] for _, _, row in parts),
                source=sources.pop() if len(sources) == 1 else 'mixed',
                unverified=any(o['unverified'] for _, o, _ in parts), reason=None,
                parts=[dict(slot=slot, start=row['first'], end=row['last'], checked=o['checked'],
                            kg=row['grams'] / 1000, count=row['count'], source=o['source'])
                       for slot, o, row in parts]))
    for slot, o in chosen:
        for row in o['rows']:
            if row['num'] not in known:
                _review(j, cfg, result, row, slot, o['source'], 'group_unbound')
    for row in strays:
        if row['num'] not in known:
            _review(j, cfg, result, row, None, 'archive', 'group_unbound')


def _outside_calendar(j, day, result):
    """Без календаря на эти сутки номера групп не подтверждены: показываем только исходные кг."""
    for session in view._archive_sessions(j, day):
        result['totals'].append(dict(slot=None, start=session['start'], end=session['end'],
                                     checked=session['checked'], kg=session['kg'], source='archive',
                                     **_note('outside_calendar')))
    for group in view._archive_rows(j, day, 'archive_group'):
        _review(j, None, result, _row(group['group'], group), None, 'archive', 'outside_calendar')
    return _finish(result, 'outside_calendar')


def _finish(result, day_reason, *, has_anomaly=False):
    visible = result['rows'] or result['totals'] or any(r['kg'] is not None for r in result['review'])
    sources = {x['source'] for x in (result['rows'] or result['totals'] + result['review']) if x['source']}
    result['source'] = None if not sources else (sources.pop() if len(sources) == 1 else 'mixed')
    excluded = [r for r in result['review'] if r['kg'] is not None]
    if result['rows']:
        result['status'], reason = 'ready', 'partial_groups' if excluded else None
    elif visible:
        result['status'] = 'review'
        reason = day_reason or next((r['reason'] for r in result['review']), 'disputed')
    else:
        result['status'] = 'none'
        if day_reason in _DELIVERY_BLOCKERS:
            reason = day_reason
        else:
            reason = 'anomaly_only' if has_anomaly else 'no_reports'
    result.update(_note(reason))
    return result
