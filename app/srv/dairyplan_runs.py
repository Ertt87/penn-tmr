"""Одноразовый запрос на чтение отчётов. Нет аргументов командной строки или путей от клиента."""
import datetime as dt
import json
import uuid

from srv import dairyplan_rules as rules
from srv.dairyplan_store import utc

ACTIVE = ('queued', 'running')
COOLDOWN = dt.timedelta(seconds=15)
WAIT_REASONS = ('source_first_file_missing', 'source_files_missing', 'source_files_busy', 'source_report_pending')
SOURCE_GAP = 'source_history_gap'
CALENDAR_OUTDATED = 'calendar_outdated'
ERROR_REASONS = WAIT_REASONS + ('source_data_rejected', 'receiver_data_rejected', 'delivery_incomplete', SOURCE_GAP,
                                CALENDAR_OUTDATED)
REASONS = {'running': WAIT_REASONS, 'error': ERROR_REASONS}
SOURCE_GAP_MESSAGE = (
    'Нарушена непрерывность источника DairyPlan. Требуется сверка. '
    'Проверьте исходные отчёты DPList и журнал агента (inspect --archive), '
    'а на приёмнике откройте «Настройки → Интеграции → DairyPlan». '
    'Сохраните исходные отчёты, свидетельства Check и журнал агента. Не удаляйте их и очередь. '
    'Закрывайте спор только после независимой проверки.'
)
MESSAGES = {
    'queued': 'Ожидание агента',
    'running': 'Агент проверяет отчёты и доставляет очередь',
    'updated': 'Обмен завершён, проверьте статусы доек',
    'no_data': 'Новых данных нет',
    'error': 'Ошибка обмена. Проверьте журнал агента',
    'timeout': 'Нет ответа агента за отведённое время',
    'cancelled': 'Запрос отменён',
}
CALENDAR_OUTDATED_MESSAGE = (
    'Календарь приёмника отличается от календаря агента. Обновите профиль агента свежим файлом подключения. '
    'Исходные отчёты и очередь сохраните.'
)
# Причину отмены определяет только приёмник. reasonCode относится к отчёту агента.
CANCELLATIONS = {
    'checkpoint_regressed': 'Архивы расходятся. Граница журнала агента отстаёт от ранее принятой.',
    'sequence_conflict': 'Архивы расходятся. Под одним номером получены разные события.',
    'off': 'Приём DairyPlan выключен.',
    'restore': 'База восстановлена из копии.',
    'rollback': 'Обнаружен откат базы.',
}


def _decode(row):
    if not row:
        return None
    run = json.loads(row[0])
    if run.get('reasonCode') not in REASONS.get(run['status'], ()):
        run['reasonCode'] = None
    if run['status'] == 'cancelled':
        # У прежних заявок точная причина неизвестна.
        run['message'] = _cancel_message(run.get('cancelReason'))
    if run['status'] not in ACTIVE and 'retryAt' not in run:
        finished = dt.datetime.fromisoformat(run['finishedAt'].replace('Z', '+00:00'))
        run['retryAt'] = (finished + COOLDOWN).isoformat()
    return run


def _get(con):
    row = con.execute('SELECT body FROM dp_run ORDER BY id DESC LIMIT 1').fetchone()
    return _decode(row)


def _save(con, run):
    con.execute('UPDATE dp_run SET status=?,body=? WHERE run_id=?',
                (run['status'], rules.encode(run), run['runId']))


def _cancel_message(reason):
    detail = CANCELLATIONS.get(reason, '')
    return MESSAGES['cancelled'] + ('. ' + detail if detail else '')


def _finish(con, run, now, status, cancel_reason=None):
    result = status
    if status == 'done':
        result = 'updated' if run['newEvents'] or run['delivered'] else 'no_data'
    detailed = {SOURCE_GAP: SOURCE_GAP_MESSAGE, CALENDAR_OUTDATED: CALENDAR_OUTDATED_MESSAGE}
    message = (status == 'error' and detailed.get(run['reasonCode'])) or MESSAGES[result]
    finished = now.astimezone(dt.timezone.utc)
    run.update(status=status, result=result, finishedAt=finished.isoformat().replace('+00:00', 'Z'),
               retryAt=(finished + COOLDOWN).isoformat(), message=message)
    if status == 'cancelled':
        run.update(cancelReason=cancel_reason, message=_cancel_message(cancel_reason))
    if status != 'error':
        run['reasonCode'] = None
    _save(con, run)


def cancel(con, now, reason):
    run = _get(con)
    if run and run['status'] in ACTIVE:
        _finish(con, run, now, 'cancelled', reason)


def expire(j):
    run = _get(j.con)
    if not run or run['status'] not in ACTIVE:
        return
    if j.rt['paused'] or j.rt['mode'] == 'off':
        cancel(j.con, j.now, j.rt['reason'] if j.rt['paused'] else 'off')
    elif run['expiresAt'] <= utc(j.now):
        _finish(j.con, run, j.now, 'timeout')
    else:
        return
    j.touch()


def latest(j):
    return _get(j.con)


def _response(j, run):
    # Ответ уходит и на непривилегированный POST run: только номера, даты и хеши, без самих настроек.
    periods = [{'version': n, 'from': cfg['from'], 'hash': rules.digest(j.configs[:n])}
               for n, cfg in enumerate(j.configs, 1)]
    return dict(j.identity(), manualRun=run, runId=run and run['runId'], status=run and run['status'],
                reasonCodeSupported=True, sourceGapReasonSupported=True, queueHighSeqSupported=True,
                calendarVersion=j.cfg['version'] if j.cfg else None,
                calendarHash=periods[-1]['hash'] if periods else None,
                calendarPeriods=periods, farmDay=rules.farm_day(j.now, j.cfg) if j.cfg else None,
                calendarReportSupported=True)


def _deadline(j):
    return utc(j.now + dt.timedelta(seconds=300))


def request(j):
    if not j.cfg or j.rt['mode'] == 'off' or j.rt['paused']:
        raise rules.Error('Сначала зарегистрируйте источник и разрешите приём', 'paused', 409)
    run = latest(j)
    if run and (run['status'] in ACTIVE or dt.datetime.fromisoformat(run['retryAt']) > j.now):
        return _response(j, run)
    run = dict(runId=uuid.uuid4().hex, status='queued', requestedAt=utc(j.now), startedAt=None,
               finishedAt=None, expiresAt=_deadline(j), result=None, message=MESSAGES['queued'],
               newEvents=None, delivered=None, reasonCode=None)
    j.con.execute('INSERT INTO dp_run(run_id,db_id,epoch,status,body) VALUES(?,?,?,?,?)',
                  (run['runId'], j.did, j.epoch, 'queued', rules.encode(run)))
    j.touch()
    return _response(j, run)


def pending(j):
    run = latest(j)
    return _response(j, run if run and run['status'] in ACTIVE else None)


def report(j, body):
    run_id = rules.identifier(body['runId'])
    status = body['status']
    rules.require(status in ('running', 'done', 'error'))
    reason = body.get('reasonCode')
    if 'reasonCode' in body:
        rules.require(reason in REASONS.get(status, ()), 'Недопустимый код причины ручного обмена')
    counts = {}
    for key in ('newEvents', 'delivered'):
        if status == 'done' or key in body:
            rules.require(status != 'running')
            counts[key] = rules.integer(body.get(key), 0)
    queue_high = None
    if 'queueHighSeq' in body:
        rules.require(status != 'running')
        queue_high = rules.integer(body['queueHighSeq'], 0)
    row = j.con.execute('SELECT body FROM dp_run WHERE run_id=? AND db_id=? AND epoch=?',
                        (run_id, j.did, j.epoch)).fetchone()
    run = _decode(row)
    if not run or run['status'] in ('timeout', 'cancelled'):
        raise rules.Error('Этот запрос закрыт', 'run_closed', 409)
    if run['status'] in ('done', 'error'):
        same_result = (status == run['status'] and all(run[k] == v for k, v in counts.items()) and
                       (reason is None or reason == run['reasonCode']))
        if queue_high is not None:
            same_result = same_result and 'queueHighSeq' in run and (
                queue_high == run['queueHighSeq'] or (run['queueHighSeq'] is None and queue_high < j.rt['highSeq']))
        if status == 'running' or same_result:
            return _response(j, run)
        raise rules.Error('Завершённый результат менять нельзя', 'run_closed', 409)
    if status == 'running':
        changed = run['status'] == 'queued' or (reason is not None and reason != run['reasonCode'])
        if run['status'] == 'queued':
            run.update(startedAt=utc(j.now), status=status, message=MESSAGES[status], expiresAt=_deadline(j))
        if changed:
            run['reasonCode'] = reason
            _save(j.con, run)
            j.touch()
    else:
        rules.require(run['status'] == 'running', 'Сначала подтвердите начало обмена')
        run.update(counts, reasonCode=reason)
        if queue_high is not None:
            # Заниженная граница непригодна и после досылки. Сохраняем итог с отметкой об этом.
            run['queueHighSeq'] = queue_high if queue_high >= j.rt['highSeq'] else None
        _finish(j.con, run, j.now, status)
        j.touch()
    return _response(j, run)
