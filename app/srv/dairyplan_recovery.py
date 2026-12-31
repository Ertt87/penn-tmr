"""Проверка встроенной очереди до снятия серверной паузы."""
import json

from srv import dairyplan_rules as rules


CONFLICT = ('Сверка остановлена. Сохраните журнал и очередь. Восстановите согласованную копию '
            'этой базы с исходным профилем и календарём, затем повторите сверку с архивом.')


class Conflict(rules.Error):
    def __init__(self):
        super().__init__(CONFLICT, 'conflict', 409)


def _check(ok):
    if not ok:
        raise Conflict()


def _receipt(body, binding, event, checksum):
    data = json.loads(body)
    _check(data.get('status') == 'stored' and data.get('ok') is True and data.get('hash') == checksum
           and type(data.get('seq')) is int and type(data.get('rev')) is int and data['rev'] >= 0
           and isinstance(data.get('result'), str)
           and (event['type'] not in rules.ARCHIVE or data['result'] == 'archive_only')
           and all(data.get(k) == v for k, v in binding.items())
           and all(data.get(k) == event[k] for k in ('seq', 'sourceId', 'sourceEpoch', 'streamId')))


def _verify_pending_rebind(journal, old, binding, delivery, events):
    # Сбой после COMMIT журнала и до записи профиля возможен при нескольких
    # восстановленных эпохах подряд. Архив на каждом таком переходе тот же.
    target = journal.settings.binding
    start_epoch = int(old['epoch'])
    _check(type(delivery) is int and delivery > 1 and old['dbId'] == binding['dbId'] == target['dbId']
           and start_epoch < int(binding['epoch']) <= int(target['epoch']))
    archive_hash = rules.digest(events)
    rows = journal.db.execute("SELECT data FROM operations WHERE type='reconcile' ORDER BY id DESC LIMIT ?",
                              (delivery - 1,))
    for row in rows:
        decision = json.loads(row[0])
        previous = decision['oldBinding']
        epoch = int(previous['epoch'])
        _check(decision['newBinding'] == binding and previous == dict(dbId=old['dbId'], epoch=str(epoch))
               and start_epoch <= epoch < int(binding['epoch'])
               and all(decision[key] == value for key, value in journal.settings.identity.items())
               and decision['archiveHighSeq'] == len(events) and decision['archiveHash'] == archive_hash)
        if previous == old:
            return
        binding = previous
    raise Conflict()


def prepare(journal, profile, data):
    """Выполняется без LOCK, под исключительной блокировкой агента и BEGIN IMMEDIATE."""
    settings = journal.settings
    binding = journal.get('binding')
    old = dict(dbId=profile['dbId'], epoch=profile['epoch'])
    target = settings.binding
    delivery = journal.get('delivery')
    _check(int(old['epoch']) <= int(target['epoch']) and journal.get('pause') != 'archive_integrity')
    known = journal.db.execute('SELECT COUNT(*) FROM versions').fetchone()[0]
    events = []
    for row in journal.db.execute('SELECT seq,body,hash FROM events ORDER BY seq'):
        event = json.loads(row['body'])
        _check(all(event[k] == v for k, v in settings.identity.items()))
        try:
            index = rules.integer(event['configVersion'], 1, known)
            rules.validate_event(event, settings.versions[index - 1])
        except rules.Error:
            raise Conflict() from None
        _check(rules.digest(event) == row['hash'])
        events.append(dict(seq=row['seq'], hash=row['hash']))
    _check(rules.integer(data.get('highSeq'), 0) <= len(events))
    if binding != old:
        _verify_pending_rebind(journal, old, binding, delivery, events)
    for n, row in enumerate(journal.db.execute(
            'SELECT r.seq,r.body,e.body,e.hash FROM receipts r JOIN events e USING(seq) '
            'WHERE delivery=? ORDER BY r.seq', (delivery,)), 1):
        _check(n == row[0])
        _receipt(row[1], binding, json.loads(row[2]), row[3])
    if binding != target or journal.get('pause'):
        journal.stage_reconcile(dict(settings.identity, oldBinding=binding, newBinding=target,
                                     archiveHighSeq=len(events), archiveHash=rules.digest(events),
                                     author=data['author'], basis=data['reason']))
    else:
        journal.verify_archive()
    return events


def verify_receiver(con, events, versions, data):
    """highSeq может опережать сохранённый префикс после одного heartbeat."""
    rt = json.loads(con.execute('SELECT body FROM dp_runtime WHERE id=1').fetchone()[0])
    high, contiguous = rt['highSeq'], rt['contiguousSeq']
    _check(data['highSeq'] == high and 0 <= contiguous <= high <= len(events))
    _check(versions == [json.loads(row[0]) for row in con.execute('SELECT body FROM dp_config ORDER BY version')])
    count = 0
    for count, (seq, checksum, body) in enumerate(con.execute('SELECT seq,hash,body FROM dp_event ORDER BY seq'), 1):
        _check(count == seq and count <= contiguous and checksum == events[count - 1]['hash']
               and rules.digest(json.loads(body)) == checksum)
    _check(count == contiguous)
    for did, epoch, seq, body, event in con.execute(
            'SELECT r.db_id,r.epoch,r.seq,r.body,e.body FROM dp_receipt r LEFT JOIN dp_event e USING(seq)'):
        _check(event and did == data['expectedDbId'] and 1 <= seq <= contiguous)
        _receipt(body, dict(dbId=did, epoch=epoch), json.loads(event), events[seq - 1]['hash'])
