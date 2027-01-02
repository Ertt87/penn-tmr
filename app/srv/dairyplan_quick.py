"""Однократная локальная регистрация обычного TMR без правки общего config.json."""
from contextlib import ExitStack, nullcontext
import json
import math
import os
from pathlib import Path
import secrets
import sqlite3
import stat
import tempfile
import threading
import uuid

from srv import dairyplan, dairyplan_desktop as desktop, dairyplan_http, dairyplan_store as store, db, state
from srv import dairyplan_rules as rules, dairyplan_recovery as recovery
from srv.dairyplan_rules import Error

_CONTROL = 'expectedDbId expectedEpoch confirm'


def _conflict():
    raise Error('Настройки изменились. Откройте подключение заново.', 'conflict', 409)


def _regular(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
            or getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        raise ValueError()
    return True


def _number(text):
    value = float(text)
    if not math.isfinite(value):
        raise ValueError()
    return value


def _reserved(key):
    return ''.join(c for c in key.casefold() if c.isalnum()).startswith(
        ('dairyplan', 'agenttoken', 'admintoken'))


def _legacy():
    """Даже пустая, ошибочная или добавленная после запуска секция принадлежит оператору."""
    if state.CONFIG_ERROR or any(_reserved(k) and k != 'dairyplan' for k in state.CONFIG):
        return 'blocked'
    path = Path(os.environ.get('TMR_CONFIG_PATH') or os.path.join(state.ROOT, 'config.json'))
    if _regular(path):
        data = json.loads(path.read_text(encoding='utf-8-sig'), object_pairs_hook=dairyplan_http._unique,
                          parse_float=_number, parse_constant=_number)
        if not isinstance(data, dict):
            return 'blocked'
        if any(_reserved(k) for k in data):
            return 'existing' if dairyplan_http.tokens_for(data.get('dairyplan')) else 'blocked'


def _path():
    return Path(os.fspath(state.DB_PATH) + '.dairyplan-profile')


def _read_profile():
    path = _path()
    if not _regular(path):
        return None
    saved = json.loads(desktop.protect(path.read_bytes(), decrypt=True),
                       object_pairs_hook=dairyplan_http._unique)
    if (not isinstance(saved, dict) or saved.get('schema') != 1 or not dairyplan_http.tokens_for(saved)
            or set(saved) - {'journalEpoch'} != set('schema dbId epoch sourceId stamp agentToken adminToken combinedPath archiveDate'.split())
            or (saved.get('journalEpoch') is not None and (not isinstance(saved['journalEpoch'], str)
                                            or not saved['journalEpoch'].isdigit()))):
        raise ValueError()
    return saved


def _replace_profile(previous, current):
    path = _path()
    if not _regular(path):
        _conflict()
    original = path.read_bytes()
    if _read_profile() != previous:
        _conflict()
    encrypted = desktop.protect(rules.encode(current).encode('utf-8'))
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temp:
        name = Path(temp.name)
        try:
            temp.write(encrypted)
            temp.flush()
            os.fsync(temp.fileno())
        except BaseException:
            temp.close()
            name.unlink(missing_ok=True)
            raise
    try:
        if not _regular(path) or path.read_bytes() != original:
            _conflict()
        os.replace(name, path)
    finally:
        name.unlink(missing_ok=True)


def _options(profile):
    return dict(agentToken=profile['agentToken'], adminToken=profile['adminToken'], allowLive=False,
                _quickBinding=(profile['dbId'], profile['sourceId']), _localCombined=bool(profile['combinedPath']))


def _inspect(con, did, epoch):
    legacy = _legacy()
    if legacy:
        return legacy, None
    p = _read_profile()
    if 'dairyplan' in state.CONFIG and (not p or state.CONFIG['dairyplan'] != _options(p)):
        return ('existing' if dairyplan_http.tokens_for(state.CONFIG['dairyplan']) else 'blocked'), None
    cfg = con.execute('SELECT body FROM dp_config WHERE version=1').fetchone()
    if cfg:
        if not p:
            return 'existing', None
        if (p['dbId'] != did or json.loads(cfg[0])['sourceId'] != p['sourceId']
                or not con.execute('SELECT 1 FROM dp_runtime WHERE id=1').fetchone()):
            return 'blocked', None
        return 'ready', p
    # Нельзя переинициализировать частично сохранившийся журнал или прошлое поколение.
    for table in ('dp_config', 'dp_runtime', 'dp_log', 'dp_event', 'dp_receipt', 'dp_group', 'dp_link',
                  'dp_archive', 'dp_heads', 'dp_close', 'dp_slot', 'dp_run'):
        if con.execute('SELECT 1 FROM ' + table + ' LIMIT 1').fetchone():
            return 'blocked', None
    if 'dairyplan' in state.CONFIG or (p and (p['dbId'], p['epoch']) != (did, epoch)):
        return 'blocked', None
    marker = Path(store._marker_path())
    if (_regular(Path(str(marker) + '.tmp')) or
            (_regular(marker) and (not p or store._read_marker() != [did, epoch, p['stamp']]))):
        return 'blocked', None
    return 'new', p


def _snapshot(con):
    did, epoch = db.db_id(con), db.db_epoch(con)
    groups = store.directory(con)
    try:
        status, profile = _inspect(con, did, epoch)
    except (ValueError, KeyError, TypeError, OSError, RecursionError):
        status, profile = 'blocked', None
    now = dairyplan.now().astimezone()
    info = dict(ok=True, dbId=did, epoch=epoch, rev=db.get_server_seq(con), status=status,
                canPick=os.name == 'nt', suggested=dict(date=now.date().isoformat(), offset=now.isoformat()[-6:]),
                groups=[name for name, _ in groups or ()], hasDirectory=groups is not None,
                setupInterrupted=status == 'new' and bool(profile),
                local=bool(profile and profile['combinedPath']), archiveDate=profile and profile['archiveDate'])
    return info, profile


def _check(info, action, body):
    if body['expectedDbId'] != info['dbId'] or body['expectedEpoch'] != info['epoch']:
        raise Error('Изменились база или эпоха. Обновите страницу.', 'database_changed', 409)
    if action == 'setup':
        if info['status'] != 'new':
            raise Error('Подключение уже существует или защищено. Обновите страницу.', 'already_configured', 409)
        if rules.integer(body['expectedRev'], 0) != info['rev']:
            _conflict()
        rules.require(info['groups'], 'Сначала сохраните группы стада в настройках хозяйства.')
    elif info['status'] != 'ready':
        raise Error('Этот профиль недоступен для быстрой настройки.', 'unavailable', 409)
    elif (action == 'start' and not info['local']) or (action == 'connection' and info['local']):
        raise Error('Выбрана другая схема подключения DairyPlan.', 'unavailable', 409)


def _management_prompt(op, body):
    if op == 'mode':
        rules.require(body.get('mode') in ('off', 'shadow'), 'Доступны выключение и режим сверки.')
        return 'Выключить приём DairyPlan?' if body['mode'] == 'off' else 'Включить режим сверки DairyPlan?'
    if op == 'config':
        rules.require(isinstance(body.get('config'), dict))
        return 'Сохранить новый период настроек DairyPlan с ' + rules.parse_date(body['config'].get('from')).isoformat() + '?'
    if op == 'resolve':
        decisions = {'accept': 'Принять версию ' + str(body.get('version')), 'missing': 'Зафиксировать пропуск',
                     'cancel': 'Подтвердить отмену дойки'}
        decision = body.get('action')
        rules.require(isinstance(decision, str) and decision in decisions)
        if decision == 'accept':
            rules.integer(body.get('version'))
        return f"{decisions[decision]} за {rules.parse_date(body.get('date'))}, дойка {rules.identifier(body.get('slot'))}?"
    if op == 'heads':
        verb = 'Снять подтверждение поголовья' if body.get('heads') is None else (
            f"Подтвердить поголовье ({rules.integer(body['heads'], 1, 1000000)} гол.)")
        return f"{verb} за {rules.parse_date(body.get('date'))}, группа {rules.identifier(body.get('groupId'))}?"
    return f"Подтвердить сверку с архивом DairyPlan до события № {rules.integer(body.get('highSeq'), 0)} включительно?"


def _calendar(body):
    rules.label(body['author'])
    opts = body['config']
    rules.keys(opts, 'from offset dayStart schedule slots mappings', 'staleSeconds graceMinutes toleranceG allowZero')
    plan = dict(version=1, staleSeconds=300, graceMinutes=30, toleranceG=0, allowZero=False)
    plan.update(opts)
    plan.update({k: uuid.uuid4().hex for k in rules.IDENTITY})
    rows = plan['mappings']
    rules.require(isinstance(rows, list) and 1 <= len(rows) <= 500, 'Укажите группы для сверки.')
    plan['mappings'] = []
    for row in rows:
        rules.keys(row, 'group name')
        plan['mappings'].append(dict(row, groupId=uuid.uuid4().hex))
    rules.validate_config(plan, [])
    return plan


def _report_path(body):
    from srv import dairyplan_local_agent as agent
    path = rules.label(body['combinedPath'])
    if 'archiveDate' in body:
        rules.parse_date(body['archiveDate'])
    try:
        agent._path(path)
    except agent.LocalAgentError as exc:
        raise Error(str(exc)) from None
    return path


def _preview(body, check_pending=None):
    from srv import dairyplan_local_agent as agent
    try:
        details = agent.preview(body['combinedPath'], archive_date=body.get('archiveDate'),
                                archive_mode=body.get('archive', False), details=True)
        schedules = _schedules(agent, body['combinedPath'], details, body.get('config', {}).get('schedule'), check_pending)
        return dict(ok=True, schedules=schedules, **details)
    except agent.LocalAgentError as exc:
        raise Error(str(exc)) from None


def _schedules(agent, path, details, requested, check_pending):
    """Обе проверки должны видеть один выпуск, даже если даты остались прежними."""
    try:
        chunk = agent.reports.read_chunk(agent._path(path), limit=agent.reports.MAX_READ_BYTES,
                                         opener=agent._open_combined)
    except agent.reports.ReportReadError:
        raise Error('Отчёт недоступен. Повторите проверку Combined.tsv.') from None
    if chunk.stamp.size != details['fileBytes'] or agent.digest(chunk.data) != details.pop('checksum'):
        raise Error('Отчёт изменился. Повторите проверку Combined.tsv.', 'conflict', 409)
    parsed = agent.reports.parse_combined(chunk.data, fmt=agent.FORMAT, final=chunk.end == chunk.stamp.size)
    observed, numbers = set(), set()
    for part in parsed.fragments:
        if not agent.archive.valid_structure(part):
            continue
        sessions = list(agent.reports.archive_sessions(part, agent.FORMAT))
        if len(sessions) + len(part.skipped_sessions) != part.observed_counts[1]:
            details['schedulesComplete'] = False
        for row in sessions:
            day = row.start_date or row.check_date
            if agent.valid_mass(row.total_milk, row.unit) and 1900 <= day.year <= 9998:
                observed.add(day.isoformat())
                if 0 <= row.schedule <= 65535:
                    numbers.add(row.schedule)
                else:
                    details['schedulesComplete'] = False
            else:
                details['schedulesComplete'] = False
    if sorted(observed, reverse=True)[:366] != details['dates']:
        raise Error('Отчёт изменился. Повторите проверку Combined.tsv.', 'conflict', 409)
    # В мастере список ограничен первым МиБ. Перед регистрацией введённый
    # вручную номер также должен встретиться в завершённом выпуске.
    while requested is not None and requested not in numbers and chunk.end < details['fileBytes']:
        check_pending()
        pending = parsed.pending.raw if parsed.pending else b''
        try:
            chunk = agent.reports.read_chunk(agent._path(path), chunk.end, previous=chunk.stamp, anchor=chunk.anchor,
                                             limit=agent.reports.MAX_READ_BYTES, opener=agent._open_combined)
        except agent.reports.ReportReadError:
            raise Error('Отчёт недоступен или изменился. Повторите проверку Combined.tsv.') from None
        if chunk.stamp.size != details['fileBytes'] or not chunk.data:
            raise Error('Отчёт изменился. Повторите проверку Combined.tsv.', 'conflict', 409)
        parsed = agent.reports.parse_combined(pending + chunk.data, fmt=agent.FORMAT, final=chunk.end == chunk.stamp.size)
        if any(row.schedule == requested and agent.valid_mass(row.total_milk, row.unit)
               and 1900 <= (row.start_date or row.check_date).year <= 9998
               for part in parsed.fragments if agent.archive.valid_structure(part)
               for row in agent.reports.archive_sessions(part, agent.FORMAT)):
            numbers.add(requested)
    return sorted(numbers)


def _register(body, plan, saved):
    """Под общей блокировкой. При неудачном COMMIT повтор использует те же ключи."""
    with db.db_tx(write=True, durable=True) as con:
        info, p = _snapshot(con)
        _check(info, 'setup', body)
        if p != saved:
            _conflict()
        new_file = p is None
        if new_file:
            p = dict(schema=1, dbId=info['dbId'], epoch=info['epoch'], sourceId=plan['sourceId'],
                     stamp=uuid.uuid4().hex, agentToken=secrets.token_urlsafe(48), adminToken=secrets.token_urlsafe(48),
                     combinedPath=body.get('combinedPath'), archiveDate=body.get('archiveDate'))
            if p['combinedPath']:
                p['journalEpoch'] = None  # Создание журнала разрешено только до первого запуска.
        elif body.get('replaceInterrupted'):
            from srv import dairyplan_local_agent as agent
            root, _ = agent._profile_dir(state.DATA, p['dbId'], p['epoch'])
            if os.path.lexists(root):
                try:
                    agent._safe_local(root, directory=True)
                    if any(root.iterdir()):
                        _conflict()
                except (OSError, ValueError):
                    _conflict()
            if (not p['combinedPath'] or p.get('journalEpoch') or p['archiveDate'] != body.get('archiveDate')
                    or not body.get('combinedPath') or p['combinedPath'] == body['combinedPath']):
                raise Error('Смена пути невозможна. Сверьте исходный профиль и журнал DairyPlan.', 'conflict', 409)
            p = dict(p, combinedPath=body['combinedPath'])
        elif (p['combinedPath'], p['archiveDate']) != (body.get('combinedPath'), body.get('archiveDate')):
            raise Error('Повторите с прежним файлом и режимом либо подтвердите смену утраченного пути.', 'conflict', 409)
        plan['sourceId'] = p['sourceId']
        tokens = dairyplan_http.tokens_for(p)
        if not tokens or any(t in rules.encode(body) for t in tokens):
            _conflict()
        j = store.Journal(con, dairyplan.now())
        control = {k: body[k] for k in ('expectedDbId', 'expectedEpoch', 'expectedRev', 'author', 'confirm')}
        control.update(config=plan, reason='Первичное подключение DairyPlan для сверки')
        dairyplan._target(j, control)
        dairyplan._manage(j, 'config', control)
        if new_file or p != saved:
            try:
                if new_file:
                    store.publish_new(_path(), desktop.protect(rules.encode(p).encode('utf-8')))
                else:
                    _replace_profile(saved, p)
            except FileExistsError:
                _conflict()
            except OSError:
                raise Error('Не удалось защитить ключи. Проверьте профиль Windows и доступ к папке данных.',
                            'unavailable', 409) from None
        j.finish(initial_stamp=p['stamp'])
        if _legacy() or 'dairyplan' in state.CONFIG or _read_profile() != p:
            _conflict()


class Session:
    """Один экземпляр на сервер. Пилот эту точку входа не устанавливает."""

    def __init__(self, port, stop):
        self.port = port
        self.stop = stop
        self.worker = None
        self.launch_error = None
        self.blocked = False
        self.binding = None
        self.versions = None
        self.monitor = None
        self.management = threading.Lock()
        self.picked = None

    def owns_profile(self):
        options = state.CONFIG.get('dairyplan')
        if dairyplan_http.tokens_for(options):
            return bool(options.get('_quickBinding'))
        # Если Windows не открыла профиль при запуске, интерфейс всё равно знает,
        # что ручного ключа в конфигурации для этой базы нет.
        return os.path.lexists(_path())

    def _pending(self, pending):
        if self.stop.is_set() or not pending():
            raise Error('Подтверждение прервано или истекло. Повторите действие в приложении.', 'interrupted', 409)

    def _running(self):
        return bool(self.worker and self.worker.is_alive() and not self.stop.is_set()
                    and not getattr(self.worker, 'stop', self.stop).is_set())

    def _info(self, info):
        current = info['local'] and self.binding == (info['dbId'], info['epoch'])
        running = current and self._running()
        worker = self.worker if current else None
        status = getattr(worker, 'state', 'running') if running else 'stopped'
        message = self.launch_error or getattr(worker, 'error', None)
        if self.blocked or getattr(worker, 'state', None) == 'blocked' or info['status'] == 'blocked':
            status = 'blocked'
            message = message or recovery.CONFLICT
        if info['local'] and info['status'] == 'ready' and self.binding and not current:
            status, message = 'blocked', 'База изменилась. Сверьте её с архивом исходного агента.'
        return dict(info, running=bool(running and status in ('running', 'starting')),
                    agentState=status, agentMessage=message,
                    loadedVersion=getattr(worker, 'loaded', None) if running else None)

    def _quiesce(self):
        # Нельзя ждать завершения HTTP-запроса агента под общей блокировкой базы.
        worker = self.worker
        interrupted = False
        if worker and worker.is_alive() and hasattr(worker, 'stop'):
            interrupted = self._running() and getattr(worker, 'state', 'running') not in ('blocked', 'stopped')
            worker.stop.set()
            worker.join(timeout=6)
            if worker.is_alive():
                raise Error('Агент ещё завершает обмен. Повторите действие позже.', 'unavailable', 409)
        self.worker = None
        return interrupted

    def close(self):
        # Не отдавать локальный порт другому процессу, пока агент отправляет запросы.
        self.stop.set()
        if self.worker:
            self.worker.stop.set()
            self.worker.join(timeout=5)

    def _monitor(self):
        if not self.monitor or not self.monitor.is_alive():
            self.monitor = threading.Thread(target=dairyplan.monitor_loop, args=(self.stop,), daemon=True)
            self.monitor.start()

    def _activate(self, *, retry=False):
        # Вызывающий удерживает LOCAL_LIFECYCLE, но не LOCK.
        with state.LOCK, db.db_tx() as con:
            info, p = _snapshot(con)
            if info['status'] != 'ready' or self.stop.is_set():
                if retry:
                    _conflict()
                return
            if state.CONFIG.setdefault('dairyplan', _options(p)) != _options(p):
                _conflict()
            self._monitor()
            if not info['local']:
                return
            rt = json.loads(con.execute('SELECT body FROM dp_runtime WHERE id=1').fetchone()[0])
            versions = _versions(con)
            allowed = (not rt['paused'] and rt['mode'] == 'shadow' and p['epoch'] == info['epoch']
                       and store._read_marker() == [info['dbId'], info['epoch'], rt['stamp']])
        binding = info['dbId'], info['epoch']
        if allowed and self._running() and self.binding == binding and self.versions == versions:
            return
        self._quiesce()
        self.binding = binding
        self.launch_error, self.blocked = None, False
        if not allowed:
            if rt['paused'] or p['epoch'] != info['epoch']:
                self.blocked = True
                self.launch_error = 'Приём приостановлен. Выполните сверку с архивом исходного агента.'
                if not rt['paused']:
                    dairyplan.pause_local(binding, versions[0])
            if retry:
                raise Error('Проверьте режим приёма и сверку журнала.', 'unavailable', 409)
            return
        try:
            from srv import dairyplan_local_agent as agent
            if 'journalEpoch' in p and p['journalEpoch'] is None:
                if rt['highSeq']:
                    _conflict()
                with agent.local_journal(state.DATA, p, versions, self.port, info['epoch'], initialize=True):
                    _replace_profile(p, dict(p, journalEpoch=p['epoch']))
            self.versions = versions
            self.worker = agent.start(data_dir=state.DATA, port=self.port, db_id=info['dbId'], epoch=info['epoch'],
                                      versions=versions, agent_token=p['agentToken'],
                                      combined_path=p['combinedPath'], archive_date=p['archiveDate'], stop=self.stop,
                                      prevalidated=True, journal_epoch=p.get('journalEpoch') or p['epoch'],
                                      on_conflict=lambda: dairyplan.pause_local(binding, versions[0]))
        except Exception as exc:
            # Календарь уже сохранён. Агент можно запустить повторно, без новой регистрации.
            self.launch_error = 'Не удалось запустить агент. Проверьте исходный журнал, Combined.tsv и права доступа.'
            if getattr(exc, 'code', None) == 'conflict':
                self.blocked = True
                self.launch_error = recovery.CONFLICT
                dairyplan.pause_local(binding, versions[0])
            if retry:
                raise Error(self.launch_error, 'unavailable', 409) from None

    def startup(self):
        with dairyplan.LOCAL_LIFECYCLE:
            if state.CONFIG.get('dairyplan') and not self.owns_profile():
                self._monitor()
                return
            if not os.path.lexists(_path()):
                return
            self._activate()

    def _manage(self, body, pending):
        rules.keys(body, 'operation body')
        op, data = body['operation'], body['body']
        rules.require(op in dairyplan.ADMIN and isinstance(data, dict), 'Неизвестное действие управления.')
        rules.require(set(_CONTROL.split() + ['expectedRev', 'author', 'reason']) <= data.keys()
                      and data['confirm'] is True, 'Подтвердите действие в приложении.')
        detail = _management_prompt(op, data)
        if not self.management.acquire(blocking=False):
            raise Error('Другое действие DairyPlan ожидает подтверждения. Завершите его и повторите.', 'unavailable', 409)
        try:
            def authorize(con):
                self._pending(pending)
                info, profile = _snapshot(con)
                _check(info, 'key', data)
                if rules.integer(data['expectedRev'], 0) != info['rev']:
                    _conflict()
                tokens = dairyplan_http.tokens_for(profile)
                if not tokens or state.CONFIG.get('dairyplan') != _options(profile):
                    _conflict()
                dairyplan_http.reject_secret(data, tokens)
                return profile

            with state.LOCK, db.db_tx() as con:
                db_path = os.fspath(state.DB_PATH)
                saved = authorize(con)
                versions = _versions(con)
            desktop.prompt('manage', detail)
            local = bool(saved['combinedPath'] and op in ('mode', 'config', 'reconcile'))
            journal = snapshot = None

            def confirmed(con):
                if os.fspath(state.DB_PATH) != db_path:
                    raise Error('Изменились база или эпоха. Обновите страницу.', 'database_changed', 409)
                if authorize(con) != saved:
                    _conflict()
                if snapshot is not None and snapshot.execute('PRAGMA data_version').fetchone()[0] != generation:
                    _conflict()
                return lambda: self._pending(pending)

            def publish():
                # Сначала журнал, затем DPAPI, затем снятие паузы в серверной транзакции.
                # При обрыве до последнего COMMIT повтор допускает уже сменившуюся привязку.
                journal.db.commit()
                if saved['epoch'] != data['expectedEpoch']:
                    updated = dict(saved, epoch=data['expectedEpoch'], journalEpoch=saved.get('journalEpoch') or saved['epoch'])
                    _replace_profile(saved, updated)

            with dairyplan.LOCAL_LIFECYCLE if local else nullcontext():
                applied = resume = False
                if local:
                    with state.LOCK, db.db_tx() as con:
                        confirmed(con)
                        if op == 'reconcile':
                            # Отклоняем неверную команду до остановки потока и открытия
                            # его журнала. В транзакции записи post повторит проверки.
                            rt = json.loads(con.execute('SELECT body FROM dp_runtime WHERE id=1').fetchone()[0])
                            dairyplan._validate_control(data)
                            dairyplan._validate_reconcile(con, rt['highSeq'], data)
                        elif op == 'config':
                            # Срок может истечь в окне подтверждения. Сохраняем текущий поток
                            # при раннем отказе. post проверит период снова после остановки.
                            rules.validate_config(data['config'], versions)
                            dairyplan._validate_new_period(con, versions[-1], data['config'], dairyplan.now())
                    if self.worker and self.worker.is_alive():
                        resume = self._quiesce() and self.binding == (saved['dbId'], data['expectedEpoch'])
                try:
                    with ExitStack() as stack:
                        if local and op in ('reconcile', 'config'):
                            from srv import dairyplan_local_agent as agent
                            journal = stack.enter_context(agent.local_journal(
                                state.DATA, saved, versions, self.port, data['expectedEpoch']))
                            journal.db.execute('BEGIN IMMEDIATE')
                            if op == 'reconcile':
                                events = recovery.prepare(journal, saved, data)
                                # Проверяем большой архив без LOCK. В confirmed уже удерживается
                                # BEGIN IMMEDIATE, и любая промежуточная запись отменяет решение.
                                snapshot = stack.enter_context(db.db_tx())
                                generation = snapshot.execute('PRAGMA data_version').fetchone()[0]
                                recovery.verify_receiver(snapshot, events, versions, data)
                                snapshot.commit()
                            else:
                                journal.check_versions(versions + [data['config']])
                        result = dairyplan.post(op, data, authorize=confirmed,
                                                before_commit=publish if snapshot is not None else None)
                        applied = True
                        return result
                except recovery.Conflict:
                    dairyplan.pause_local((saved['dbId'], data['expectedEpoch']), versions[0])
                    raise
                except (OSError, sqlite3.Error, ValueError, KeyError, TypeError, AttributeError, IndexError):
                    if not local:
                        raise
                    if op == 'reconcile':
                        dairyplan.pause_local((saved['dbId'], data['expectedEpoch']), versions[0])
                    raise recovery.Conflict() from None
                finally:
                    # При позднем отказе возобновляем только прерванный нами поток.
                    # После успешной сверки разрешён и запуск из состояния паузы.
                    if local and (applied or resume) and not self.stop.is_set() and os.fspath(state.DB_PATH) == db_path:
                        self._activate()
        finally:
            self.management.release()

    def request(self, action, body, *, pending=lambda: True):
        if action == 'key':
            return self._manage(body, pending)
        if action in ('pick', 'info'):
            rules.keys(body, '')
        elif action == 'preview':
            rules.keys(body, 'combinedPath', 'archiveDate archive')
            rules.require(type(body.get('archive', False)) is bool)
        elif action in ('start', 'connection', 'setup'):
            if action == 'setup':
                rules.keys(body, _CONTROL + ' author expectedRev config', 'combinedPath archiveDate replaceInterrupted')
                rules.require('replaceInterrupted' not in body or body['replaceInterrupted'] is True)
                rules.require('archiveDate' not in body or 'combinedPath' in body)
            else:
                rules.keys(body, _CONTROL)
            rules.require(body['confirm'] is True, 'Подтвердите действие в приложении.')
        else:
            raise Error('Нет такого адреса', 'not_found', 404)

        with state.LOCK, db.db_tx() as con:
            db_path = os.fspath(state.DB_PATH)
            before, saved = _snapshot(con)
            if action == 'info':
                return self._info(before)
            if action in ('pick', 'preview'):
                if before['status'] != 'new':
                    _conflict()
            else:
                _check(before, action, body)
        if action == 'pick':
            path = desktop.prompt('pick')
            self._pending(pending)
            with state.LOCK:
                self.picked = (db_path, before['dbId'], before['epoch'], path) if path else None
            return dict(ok=True, combinedPath=path)
        if action == 'preview':
            path = _report_path(body)
            if self.picked != (db_path, before['dbId'], before['epoch'], path):
                desktop.prompt('preview', path)
            with state.LOCK, db.db_tx() as con:
                info, _ = _snapshot(con)
                self._pending(pending)
                if (os.fspath(state.DB_PATH) != db_path or info['status'] != 'new' or
                        (info['dbId'], info['epoch']) != (before['dbId'], before['epoch'])):
                    _conflict()
                result = _preview(body)
                self._pending(pending)
                if 'archive' not in body and result.get('schedulesComplete', True):
                    fields = ('ok', 'dates', 'schedules')
                    if result.get('skippedSessions'):
                        fields += ('skippedSessions',)
                    return {k: result[k] for k in fields}
                return result
        if action == 'setup':
            plan = _calendar(body)
            path = _report_path(body) if 'combinedPath' in body else None
            place = f'Чтение локального отчёта\n{path}' if path is not None else 'Агент на другом компьютере'
            if body.get('replaceInterrupted'):
                rules.require(saved and saved['combinedPath'] and path and saved['archiveDate'] == body.get('archiveDate'),
                              'Заменить можно только путь незавершённого локального подключения.')
                place = f"Заменить прежний путь незавершённого подключения?\n{saved['combinedPath']}\n{place}"
            elif saved and saved['combinedPath']:
                place = f"Прежний путь незавершённого подключения\n{saved['combinedPath']}\n{place}"
            mode = 'Архив за ' + body['archiveDate'] if 'archiveDate' in body else 'Обычная сверка'
            desktop.prompt(action, f"{place}\n{mode}. Групп: {len(plan['mappings'])}, доек: {len(plan['slots'])}.")
        elif action in ('start', 'connection'):
            desktop.prompt(action)

        with dairyplan.LOCAL_LIFECYCLE:
            if action == 'setup' and path is not None:
                with state.LOCK, db.db_tx() as con:
                    self._pending(pending)
                    info, profile = _snapshot(con)
                    _check(info, action, body)
                    if os.fspath(state.DB_PATH) != db_path or profile != saved:
                        _conflict()
                details = _preview(body, lambda: self._pending(pending))
                self._pending(pending)
                rules.require(plan['schedule'] in details['schedules'],
                              'Проверьте номер расписания. Он отсутствует в отчёте DairyPlan.')
            with state.LOCK:
                self._pending(pending)
                if os.fspath(state.DB_PATH) != db_path:
                    _conflict()
                if action == 'setup':
                    _register(body, plan, saved)
                with db.db_tx() as con:
                    info, p = _snapshot(con)
                    if action == 'setup':
                        if info['status'] != 'ready':
                            _conflict()
                    else:
                        _check(info, action, body)
                        if saved != p:
                            _conflict()
                    if action == 'connection':
                        return _connection(con, info, p)
            self._activate(retry=action == 'start')
            return self._info(info)


def _versions(con):
    return [json.loads(row[0]) for row in con.execute('SELECT body FROM dp_config ORDER BY version')]


def _connection(con, info, profile):
    # Перепроверить и ранее записанные версии, включая восстановленные из копии.
    versions = []
    for cfg in _versions(con):
        rules.validate_config(cfg, versions)
        versions.append(cfg)
    packet = dict(schema=1, dbId=info['dbId'], epoch=info['epoch'], versions=versions)
    raw = rules.encode(packet)
    if any(key in raw for key in dairyplan_http.tokens_for(profile)):
        _conflict()
    packet['agentToken'] = profile['agentToken']
    if len(rules.encode(packet).encode('utf-8')) > 1024 * 1024:
        raise Error('Файл подключения превышает ограничение мастера в 1 МиБ.', 'too_large', 413)
    return packet
