"""Журнал DairyPlan. Все операции выполняются под state.LOCK внутри одной db_tx."""
import contextlib
import datetime as dt
import json
import os
import sqlite3
import sys
import tempfile
import time
import uuid
from collections import defaultdict

from srv import db, state
from srv import dairyplan_rules as rules


def create_tables(con):
    # executescript делает неявный COMMIT. Здесь нужна общая транзакция миграции.
    for sql in (
        'CREATE TABLE IF NOT EXISTS dp_config(version INTEGER PRIMARY KEY, body TEXT NOT NULL)',
        '''CREATE TABLE IF NOT EXISTS dp_group(
              gid TEXT PRIMARY KEY, local_key TEXT NOT NULL UNIQUE, name TEXT)''',
        'CREATE TABLE IF NOT EXISTS dp_runtime(id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL)',
        '''CREATE TABLE IF NOT EXISTS dp_run(
              id INTEGER PRIMARY KEY, run_id TEXT NOT NULL UNIQUE, db_id TEXT NOT NULL, epoch TEXT NOT NULL,
              status TEXT NOT NULL, body TEXT NOT NULL)''',
        "CREATE UNIQUE INDEX IF NOT EXISTS dp_single_run ON dp_run((1)) WHERE status IN ('queued','running')",
        '''CREATE TABLE IF NOT EXISTS dp_event(
              seq INTEGER PRIMARY KEY, hash TEXT NOT NULL, body TEXT NOT NULL, ref INTEGER,
              checked TEXT, fact TEXT, received TEXT NOT NULL)''',
        'CREATE INDEX IF NOT EXISTS dp_ref ON dp_event(ref)',
        'CREATE INDEX IF NOT EXISTS dp_checked ON dp_event(checked)',
        'CREATE INDEX IF NOT EXISTS dp_fact ON dp_event(fact)',
        '''CREATE TABLE IF NOT EXISTS dp_archive(
              seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, day TEXT NOT NULL, subject TEXT NOT NULL UNIQUE)''',
        'CREATE INDEX IF NOT EXISTS dp_archive_day ON dp_archive(kind, day)',
        'CREATE TABLE IF NOT EXISTS dp_close(seq INTEGER PRIMARY KEY, family INTEGER NOT NULL)',
        'CREATE INDEX IF NOT EXISTS dp_family ON dp_close(family)',
        '''CREATE TABLE IF NOT EXISTS dp_receipt(
              db_id TEXT, epoch TEXT, seq INTEGER, body TEXT NOT NULL, PRIMARY KEY(db_id,epoch,seq))''',
        '''CREATE TABLE IF NOT EXISTS dp_link(
              day TEXT, slot TEXT, seq INTEGER, issue TEXT, PRIMARY KEY(day,slot,seq))''',
        'CREATE INDEX IF NOT EXISTS dp_link_seq ON dp_link(seq)',
        '''CREATE TABLE IF NOT EXISTS dp_slot(
              day TEXT, slot TEXT, status TEXT NOT NULL, reason TEXT, version INTEGER UNIQUE,
              overdue INTEGER NOT NULL, rev INTEGER NOT NULL, closure INTEGER, PRIMARY KEY(day,slot))''',
        '''CREATE TABLE IF NOT EXISTS dp_log(
              id INTEGER PRIMARY KEY, rev INTEGER, at TEXT, kind TEXT, day TEXT, slot TEXT, body TEXT NOT NULL)''',
        'CREATE INDEX IF NOT EXISTS dp_log_day ON dp_log(day,slot,kind,id)',
        '''CREATE TABLE IF NOT EXISTS dp_heads(
              day TEXT, gid TEXT, rid TEXT, intake_rev INTEGER, heads INTEGER, PRIMARY KEY(day,gid))''',
    ):
        con.execute(sql)
    if 'closure' not in {r[1] for r in con.execute('PRAGMA table_info(dp_slot)')}:
        _upgrade_slots(con)
        for row in con.execute('SELECT body FROM dp_config ORDER BY version DESC'):
            for m in json.loads(row[0])['mappings']:
                con.execute('INSERT OR IGNORE INTO dp_group VALUES(?,?,?)',
                            (m['groupId'], 'legacy:' + m['name'], m['name']))
        if directory(con) is not None:
            sync_groups(con, db.get_server_seq(con))
    con.execute('CREATE UNIQUE INDEX IF NOT EXISTS dp_one_closure ON dp_slot(closure)')
    for op in ('INSERT', 'UPDATE'):
        # Не позволяем обойти UNIQUE пустым или произвольным ключом закрытия.
        con.execute(f'''CREATE TRIGGER IF NOT EXISTS dp_check_{op} BEFORE {op} ON dp_slot
            WHEN (NEW.status='accepted') != (NEW.version IS NOT NULL)
              OR (NEW.version IS NULL) != (NEW.closure IS NULL)
              OR NEW.closure IS NOT (SELECT c.family FROM dp_event g JOIN dp_close c ON c.seq=g.ref
                                     JOIN dp_link l ON l.seq=c.seq AND l.day=NEW.day AND l.slot=NEW.slot
                                     WHERE g.seq=NEW.version AND json_extract(g.body,'$.type')='groups'
                                       AND l.issue IS NULL)
            BEGIN SELECT RAISE(ABORT,'invalid DairyPlan closure'); END''')


def link_closure(con, seq, p):
    """Один источник и охват на БД. Объединяем также поправки с общим ID факта."""
    families = {r[0] for r in con.execute('''SELECT c.family FROM dp_event e JOIN dp_close c ON c.seq=e.seq
                WHERE (e.checked=? AND json_extract(e.body,'$.payload.schedule')=?) OR e.fact=?''',
                                          (p['checked'], p['schedule'], p.get('factId')))}
    family = min(families) if families else seq
    for other in families - {family}:
        con.execute('UPDATE dp_close SET family=? WHERE family=?', (family, other))
    con.execute('INSERT INTO dp_close VALUES(?,?)', (seq, family))
    if not families:
        return
    # Исходная связь остаётся пригодной только в собственном интервале.
    # В остальных учитываем весь набор доказательств, включая ранние группы и сигналы.
    targets = con.execute('''SELECT DISTINCT day,slot FROM dp_link JOIN dp_close USING(seq)
                             WHERE family=?''', (family,)).fetchall()
    for day, slot in targets:
        con.execute("""INSERT INTO dp_link SELECT ?,?,seq,'retimed' FROM dp_close WHERE family=?
                       ON CONFLICT(day,slot,seq) DO NOTHING""", (day, slot, family))
        con.execute('''INSERT INTO dp_link SELECT ?,?,g.seq,NULL FROM dp_event g JOIN dp_close c ON c.seq=g.ref
                       WHERE c.family=? ON CONFLICT(day,slot,seq) DO NOTHING''', (day, slot, family))


def _upgrade_slots(con):
    """Старые решения по разным интервалам одной проверки требуют новой сверки."""
    con.execute('ALTER TABLE dp_slot ADD COLUMN closure INTEGER')
    for seq, body in con.execute('SELECT seq,body FROM dp_event WHERE checked IS NOT NULL ORDER BY seq'):
        link_closure(con, seq, json.loads(body)['payload'])
    affected = con.execute("SELECT DISTINCT day,slot FROM dp_link WHERE issue='retimed'").fetchall()
    if affected:
        rev = db.get_server_seq(con) + 1
        at = utc(dt.datetime.now(dt.timezone.utc))
        for day, slot in affected:
            con.execute("""UPDATE dp_slot SET status='disputed',reason='retimed',version=NULL,rev=?
                           WHERE day=? AND slot=?""", (rev, day, slot))
            con.execute("""INSERT INTO dp_log(rev,at,kind,day,slot,body) VALUES(?,?,'reopen',?,?,?)""",
                        (rev, at, day, slot, rules.encode(dict(reason='retimed', status='disputed'))))
        db.set_server_seq(con, rev)
    con.execute('''UPDATE dp_slot SET closure=(SELECT c.family FROM dp_event g JOIN dp_close c ON c.seq=g.ref
                   WHERE g.seq=dp_slot.version) WHERE version IS NOT NULL''')


def directory(con):
    row = con.execute("SELECT data FROM rec WHERE id='settings' AND deleted=0").fetchone()
    if not row:
        return None
    data = json.loads(row[0])
    names, keys = data.get('groups') or [], data.get('groupKeys') or {}
    return [(n, keys.get(n, 'legacy:' + n)) for n in names]


def bind_groups(con, mappings):
    entries = directory(con)
    for m in mappings:
        gid, name = m['groupId'], m['name']
        key = 'legacy:' + name
        if entries is not None:
            matches = [(n, k) for n, k in entries if n.strip().casefold() == name.casefold()]
            rules.require(len(matches) == 1 and matches[0][0] == name,
                          'Нужна единственная точная привязка в справочнике групп')
            key = matches[0][1]
            rules.require(sum(k == key for _, k in entries) == 1, 'Повтор ключа кормовой группы')
        old = con.execute('SELECT gid,local_key,name FROM dp_group WHERE gid=? OR local_key=?', (gid, key)).fetchall()
        if old:
            rules.require(len(old) == 1 and old[0][0] == gid and
                          (entries is None or tuple(old[0]) == (gid, key, name)),
                          'Код уже привязан к другой кормовой группе')
        else:
            con.execute('INSERT INTO dp_group VALUES(?,?,?)', (gid, key, name))


def sync_groups(con, rev, previous_entries=()):
    """Привязка меняет только отображаемое имя. Удалённый ключ не оживает по совпадению имён."""
    entries = directory(con) or []
    by_key, counts = {}, {}
    for name, key in entries:
        by_key[key] = name if key not in by_key else None
        norm = name.strip().casefold()
        counts[norm] = counts.get(norm, 0) + 1
    bound = con.execute('SELECT * FROM dp_group WHERE name IS NOT NULL').fetchall()
    owners = {row[2].casefold(): row[0] for row in bound}
    previous_keys = {n.strip().casefold(): k for n, k in previous_entries}
    for gid, key, previous in bound:
        name = by_key.get(key)
        if name and (owners.get(name.casefold(), gid) != gid or
                     previous_keys.get(name.strip().casefold(), key) != key):
            raise rules.Error('Нельзя перенести привязку на другую кормовую группу')
        if name and counts[name.strip().casefold()] != 1:
            name = None
        if previous == name:
            continue
        con.execute('UPDATE dp_group SET name=? WHERE gid=?', (name, gid))
        body = rules.encode(dict(groupId=gid, previous=previous, name=name))
        con.execute("INSERT INTO dp_log(rev,at,kind,body) VALUES(?,?,'group_name',?)",
                    (rev, utc(dt.datetime.now(dt.timezone.utc)), body))


def preserve_heads(con, since, replaced=()):
    """Переносим подтверждение поголовья на новую ревизию той же строки только в двух доказанных случаях:
    чистое переименование группы и изменение одного комментария.

    Каскад переименования может прийти несколькими пакетами, поэтому при смене справочника since=0.
    """
    replaced = set(replaced)
    epoch = db.db_epoch(con)
    rows = con.execute('''SELECT h.day,h.gid,h.rid,r.rev,r.data,v.data FROM dp_heads h
            JOIN dp_group g ON g.gid=h.gid JOIN rec r ON r.id=h.rid
            JOIN history v ON v.id=h.rid AND v.rev=h.intake_rev
            WHERE r.deleted=0 AND r.rev>? AND r.rev!=h.intake_rev AND g.name=json_extract(r.data,'$.group')
              AND NOT EXISTS (SELECT 1 FROM history x WHERE x.id=h.rid AND x.rev>h.intake_rev)''', (since,))
    for day, gid, rid, rev, current, previous in rows.fetchall():
        if rid in replaced or _replaced_rev(con, epoch, rid, rev):
            continue
        new, old = json.loads(current), json.loads(previous)
        if new.get('group') == old.get('group'):
            # Только записи этого пакета: при since=0 под выборку попала бы и строка, восстановленная из версии раньше.
            keep = since > 0 and _only_comment(con, day, rid, new, old)
        else:
            del new['group']
            old.pop('group', None)
            if 'stage' not in old:
                new.pop('stage', None)
            keep = rules.encode(new) == rules.encode(old)
        if keep:
            con.execute('UPDATE dp_heads SET intake_rev=? WHERE day=? AND gid=?', (rev, day, gid))


def _replaced_rev(con, epoch, rid, rev):
    """Эта конкретная ревизия была записана явной заменой (replace=True), независимо от наличия opId."""
    return con.execute('SELECT 1 FROM write_receipt WHERE epoch=? AND rid=? AND operation=? LIMIT 1',
                       (epoch, rid, 'replace:%d' % rev)).fetchone() is not None


def _only_comment(con, day, rid, new, old):
    """Изменился только комментарий: всё остальное совпадает и строка за эти сутки по группе одна."""
    before, after = old.get('comment'), new.get('comment')
    if not all(x is None or isinstance(x, str) for x in (before, after)) or (before or '') == (after or ''):
        return False

    def rest(data):
        # Форма «Одна группа» при любом сохранении дописывает пустой ручной надой: null и отсутствие — одно и то же.
        return rules.encode({k: v for k, v in data.items() if k != 'comment' and not (k == 'milk' and v is None)})

    if new.get('date') != day or rest(new) != rest(old):
        return False
    same_day = con.execute("""SELECT COUNT(*) FROM rec WHERE kind='intake' AND deleted=0
                           AND json_extract(data,'$.date')=? AND json_extract(data,'$.group')=?""",
                           (day, new['group'])).fetchone()[0]
    return same_day == 1


def _marker_path():
    return os.fspath(state.DB_PATH) + '.dairyplan-checkpoint'


def publish_new(path, data):
    """Опубликовать целиком, без возможности заменить существующий файл."""
    fd, temp = tempfile.mkstemp(dir=os.path.dirname(os.path.abspath(path)))
    try:
        with os.fdopen(fd, 'wb') as out:
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        if os.name == 'nt':
            os.rename(temp, path)  # MoveFile без REPLACE_EXISTING
            temp = None
        else:
            os.link(temp, path)
    finally:
        if temp is not None:
            os.unlink(temp)


# Значение «прежнее содержимое метки прочитать не удалось»: такую метку не возвращаем.
UNKNOWN = object()
# Открытые транзакции db_tx: id(соединения) -> _MarkerGuard. Соединение живёт в одном потоке.
_GUARDS = {}


def _retry(action):
    """Антивирус и синхронизация папок ненадолго занимают файлы."""
    for attempt in range(6):
        try:
            return action()
        except PermissionError:
            if attempt == 5:
                raise
            time.sleep(0.05)


def _marker_bytes(path):
    """None: файла точно нет. OSError: прочитать его сейчас нельзя."""
    def read():
        with open(path, 'rb') as src:
            return src.read()
    try:
        return _retry(read)
    except FileNotFoundError:
        return None


def snapshot_marker(path):
    try:
        return _marker_bytes(path)
    except OSError:
        return UNKNOWN


def put_marker(path, data):
    """Вернуть метке прежнее содержимое (None: файла не было)."""
    if data is None:
        with contextlib.suppress(FileNotFoundError):
            _retry(lambda: os.unlink(path))
        return
    fd, temp = tempfile.mkstemp(dir=os.path.dirname(os.path.abspath(path)))
    try:
        with os.fdopen(fd, 'wb') as out:
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        _retry(lambda: os.replace(temp, path))
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(temp)
        raise


class _MarkerGuard:
    def __init__(self, con, write):
        self.con = con
        self.commit_started = False
        self.runtime = None  # (прежнее содержимое метки DairyPlan, записанное этой транзакцией)
        # Метку истории пишет db.checkpoint_history. Под BEGIN IMMEDIATE её прежнее содержимое не изменится.
        self.history = snapshot_marker(db._history_path()) if write else UNKNOWN

    def committing(self):
        """Вызывается прямо перед COMMIT. Дальше исход неизвестен, и расхождение меток остаётся защитой."""
        self.commit_started = True

    def undo(self):
        # Пока транзакция открыта, COMMIT не выполнен и уже не выполнится, а блокировка записи ещё наша.
        if self.commit_started or not self.con.in_transaction:
            return
        for restore in (self._undo_runtime, self._undo_history):
            try:
                restore()
            except (OSError, ValueError, sqlite3.Error) as e:
                # Метка осталась новой: при следующем чтении потребуется сверка.
                print('Контрольную метку вернуть не удалось: %s' % e, file=sys.stderr, flush=True)

    def _undo_runtime(self):
        if self.runtime is None:
            return
        prior, written = self.runtime
        if prior is not UNKNOWN and _marker_bytes(_marker_path()) == written:
            put_marker(_marker_path(), prior)

    def _undo_history(self):
        if self.history is UNKNOWN:
            return
        path = db._history_path()
        current = _marker_bytes(path)
        # Возвращаем только метку, описывающую незафиксированное состояние этой же транзакции.
        if current not in (None, self.history) and json.loads(current) == db._history_identity(self.con):
            put_marker(path, self.history)


@contextlib.contextmanager
def marker_guard(con, write):
    """Для db_tx: после гарантированного отката метки возвращаются к состоянию до транзакции.

    Исключение должно пройти через этот блок ДО ROLLBACK. Выдаёт функцию, которую вызывают перед COMMIT.
    """
    guard = _GUARDS[id(con)] = _MarkerGuard(con, write)
    try:
        yield guard.committing
    except BaseException:
        guard.undo()
        raise
    finally:
        _GUARDS.pop(id(con), None)


def _checkpoint(runtime, did, epoch):
    """Перед COMMIT. При расхождении (включая прерванную запись) требуется сверка."""
    path = _marker_path()
    runtime['stamp'] = uuid.uuid4().hex
    put_marker(path, json.dumps([did, epoch, runtime['stamp']]).encode('ascii'))


def _save(con, runtime, did, epoch):
    guard = _GUARDS.get(id(con))
    prior = None
    if guard is not None:
        prior = guard.runtime[0] if guard.runtime else snapshot_marker(_marker_path())
    _checkpoint(runtime, did, epoch)
    if guard is not None:
        guard.runtime = (prior, json.dumps([did, epoch, runtime['stamp']]).encode('ascii'))
    con.execute('INSERT OR REPLACE INTO dp_runtime VALUES(1,?)', (rules.encode(runtime),))


def _read_marker(strict=False):
    """None: метки нет или она испорчена.

    Занятый или недоступный файл не означает подмену: при strict операция отклоняется без смены эпохи.
    """
    try:
        data = _marker_bytes(_marker_path())
    except OSError:
        if strict:
            raise rules.Error('Контрольный файл DairyPlan временно недоступен. Повторите действие.',
                              'unavailable', 503) from None
        return None
    if data is None:
        return None
    try:
        return json.loads(data.decode('ascii'))
    except (ValueError, RecursionError):
        return None


def halt(runtime, reason):
    runtime.pop('reportedHighSeq', None)
    runtime.update(mode='shadow', paused=True, reason=reason, lastSeen=None, observedThrough=None)


def prepare_restore(con, old_epoch):
    """Меняет поколение в промежуточной копии ДО атомарного SQLite backup в рабочую БД."""
    from srv.backups import _bump_epoch_value
    con.execute('CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)')
    epoch = _bump_epoch_value(old_epoch, db.db_epoch(con))
    con.execute("INSERT OR REPLACE INTO meta VALUES('epoch',?)", (epoch,))
    create_tables(con)
    row = con.execute('SELECT body FROM dp_runtime').fetchone()
    if row:
        from srv.dairyplan_runs import cancel
        cancel(con, dt.datetime.now(dt.timezone.utc), 'restore')
        runtime = json.loads(row[0])
        halt(runtime, 'restore')
        _save(con, runtime, db.db_id(con), epoch)


def initial():
    return dict(mode='off', paused=False, reason=None, highSeq=0, contiguousSeq=0,
                lastSeen=None, observedThrough=None, firstSeen=None, verifiedSeq=0)


def utc(moment):
    return moment.astimezone(dt.timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')


def archive_hash(con):
    return rules.digest([dict(r) for r in con.execute('SELECT seq,hash FROM dp_event ORDER BY seq')])


class Journal:
    def __init__(self, con, now):
        self.con, self.now = con, now
        self.did, self.epoch = db.db_id(con), db.db_epoch(con)
        self.rev = db.get_server_seq(con)
        self.dirty = False
        self.configs = [json.loads(row[0]) for row in con.execute('SELECT body FROM dp_config ORDER BY version')]
        self.names = {gid: name for gid, name in con.execute('SELECT gid,name FROM dp_group')}
        self.has_directory = bool(self.configs and directory(con) is not None)
        row = con.execute('SELECT body FROM dp_runtime').fetchone()
        self.rt = json.loads(row[0]) if row else initial()
        if row:
            marker = _read_marker(strict=True)
            if marker != [self.did, self.epoch, self.rt['stamp']]:
                old = (marker[1] if isinstance(marker, list) and len(marker) == 3 and
                       isinstance(marker[1], str) and marker[1].isascii() and marker[1].isdigit() else '1')
                # Повторное копирование старой БД не должно повторно использовать номер эпохи.
                self.epoch = str(max(int(old), int(self.epoch)) + 1)
                con.execute("INSERT OR REPLACE INTO meta VALUES('epoch',?)", (self.epoch,))
                self.pause('rollback')

    @property
    def cfg(self):
        return self.configs[-1] if self.configs else None

    @property
    def active_cfg(self):
        if not self.cfg:
            return None
        return rules.config_at(self.configs, rules.farm_day(self.now, self.cfg)) or self.configs[0]

    def archive_hash(self):
        return archive_hash(self.con)

    def touch(self):
        if not self.dirty:
            self.rev += 1
            self.dirty = True

    def finish(self, *, initial_stamp=None):
        if self.dirty:
            db.set_server_seq(self.con, self.rev)
            if initial_stamp is None:
                _save(self.con, self.rt, self.did, self.epoch)
                return
            # Только первый календарь. После прерванного COMMIT допустима
            # исключительно своя метка из уже опубликованного профиля.
            marker = [self.did, self.epoch, initial_stamp]
            try:
                publish_new(_marker_path(), rules.encode(marker).encode('ascii'))
            except FileExistsError:
                if _read_marker(strict=True) != marker:
                    raise rules.Error('Изменилась контрольная метка DairyPlan', 'conflict', 409)
            self.rt['stamp'] = initial_stamp
            self.con.execute('INSERT INTO dp_runtime VALUES(1,?)', (rules.encode(self.rt),))

    def log(self, kind, data, day=None, slot=None):
        self.touch()
        self.con.execute('INSERT INTO dp_log(rev,at,kind,day,slot,body) VALUES(?,?,?,?,?,?)',
                         (self.rev, utc(self.now), kind, day, slot, rules.encode(data)))

    def pause(self, reason):
        from srv.dairyplan_runs import cancel
        cancel(self.con, self.now, reason)
        halt(self.rt, reason)
        self.log('pause', {'reason': reason})

    def identity(self):
        return dict(ok=True, dbId=self.did, epoch=self.epoch, rev=self.rev)

    def events(self, day, slot):
        rows = self.con.execute('''SELECT e.body,l.issue FROM dp_link l JOIN dp_event e ON e.seq=l.seq
                                  WHERE l.day=? AND l.slot=? ORDER BY l.seq''', (day, slot))
        return [(json.loads(row[0]), row[1]) for row in rows]

    def decision(self, day, slot):
        row = self.con.execute("""SELECT body,kind FROM dp_log WHERE day=? AND slot=? AND kind IN ('resolve','reopen')
                                 ORDER BY id DESC LIMIT 1""", (day, slot)).fetchone()
        return json.loads(row[0]) if row and row[1] == 'resolve' else None

    def projection_period(self, first, last):
        period = first, last
        events = defaultdict(list)
        for day, slot, body, issue in self.con.execute('''
                SELECT l.day,l.slot,e.body,l.issue FROM dp_link l JOIN dp_event e ON e.seq=l.seq
                WHERE l.day BETWEEN ? AND ? ORDER BY l.day,l.slot,l.seq''', period):
            events[day, slot].append((json.loads(body), issue))
        decisions = {(day, slot): json.loads(body) for day, slot, body in self.con.execute('''
            SELECT day,slot,body FROM dp_log WHERE kind='resolve' AND id IN (
                SELECT MAX(id) FROM dp_log WHERE day BETWEEN ? AND ? AND kind IN ('resolve','reopen')
                GROUP BY day,slot)''', period)}
        # Владелец семейства закрытия может лежать за пределами запрошенного периода.
        owners = {seq: (day, slot) for seq, day, slot in self.con.execute('''
            SELECT DISTINCT c.seq,s.day,s.slot FROM dp_link l JOIN dp_close c ON c.seq=l.seq
            JOIN dp_slot s ON s.closure=c.family WHERE l.day BETWEEN ? AND ?''', period)}
        intakes = {}
        for row in self.con.execute('''SELECT id,rev,data,json_extract(data,'$.date') AS day,
                                      json_extract(data,'$.group') AS name FROM rec
                                      WHERE kind='intake' AND deleted=0
                                      AND json_extract(data,'$.date') BETWEEN ? AND ?''', period):
            key = row['day'], row['name']
            intakes[key] = None if key in intakes else row
        heads = {(row['day'], row['gid']): row for row in self.con.execute(
            'SELECT day,gid,rid,intake_rev,heads FROM dp_heads WHERE day BETWEEN ? AND ?', period)}
        return events, decisions, owners, intakes, heads

    def closure(self, candidate):
        if candidate:
            return self.con.execute('SELECT family FROM dp_close WHERE seq=?', (candidate['msesSeq'],)).fetchone()[0]

    def link(self, day, slot, seq, issue=None):
        self.con.execute('INSERT OR IGNORE INTO dp_link VALUES(?,?,?,?)', (day, slot, seq, issue))

    def links(self, seq):
        return {(r[0], r[1]) for r in self.con.execute('SELECT day,slot FROM dp_link WHERE seq=?', (seq,))}

    def store_slot(self, day, slot, result):
        values = (result['status'], result['reason'], result['version'], int(result['overdue']))
        old = self.con.execute('SELECT status,reason,version,overdue FROM dp_slot WHERE day=? AND slot=?',
                               (day, slot)).fetchone()
        if (old and tuple(old) == values) or (not old and values[0] == 'waiting_mses'):
            return
        self.log('status', {k: result[k] for k in ('status', 'reason', 'version', 'overdue')}, day, slot)
        self.con.execute('''INSERT INTO dp_slot(day,slot,status,reason,version,overdue,rev,closure) VALUES(?,?,?,?,?,?,?,?)
                          ON CONFLICT(day,slot) DO UPDATE SET status=excluded.status,reason=excluded.reason,
                          version=excluded.version,overdue=excluded.overdue,rev=excluded.rev,closure=excluded.closure''',
                         (day, slot, *values, self.rev, self.closure(result['selected'])))

    def advance(self, seq):
        self.touch()
        self.rt['highSeq'] = max(self.rt['highSeq'], seq)
        seen = self.rt['contiguousSeq']
        for row in self.con.execute('SELECT seq FROM dp_event WHERE seq>? ORDER BY seq', (seen,)):
            if row[0] != seen + 1:
                break
            seen += 1
        self.rt['contiguousSeq'] = seen

    def group_name(self, mapping):
        if not self.has_directory and self.names.get(mapping['groupId']) is not None:
            return mapping['name']
        return self.names.get(mapping['groupId'])

    def intake(self, day, name):
        if not name:
            return None, {}
        rows = self.con.execute("""SELECT id,rev,data FROM rec WHERE kind='intake' AND deleted=0
                                  AND json_extract(data,'$.date')=? AND json_extract(data,'$.group')=? LIMIT 2""",
                                (day, name)).fetchall()
        if len(rows) != 1:
            return None, {}
        return rows[0], json.loads(rows[0]['data'])
