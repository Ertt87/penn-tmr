# -*- coding: utf-8 -*-
"""Работа с SQLite, синхронизация, история версий и корзина."""
import contextlib
import datetime
import hashlib
import json
import os
import sqlite3
import sys
import tempfile
import time
import uuid

from srv import merge, state
from srv.validator import check_manual_fields, validate_record


@contextlib.contextmanager
def db_tx(write=False, durable=None, *, initializing=False):
    if durable is None:
        durable = write
    con = sqlite3.connect(state.DB_PATH, timeout=15, isolation_level=None)
    con.row_factory = sqlite3.Row
    try:
        con.execute('PRAGMA busy_timeout = 15000')
        con.execute('PRAGMA synchronous = FULL' if durable else 'PRAGMA synchronous = NORMAL')
        if durable and (con.execute('PRAGMA synchronous').fetchone()[0] != 2 or
                        con.execute('PRAGMA journal_mode').fetchone()[0].lower() != 'wal'):
            raise RuntimeError('Для долговечной записи SQLite необходимы WAL и FULL')
        con.execute('BEGIN IMMEDIATE' if write else 'BEGIN')
        try:
            from srv.dairyplan_store import marker_guard
            # Метки возвращаются только при отказе до COMMIT, поэтому блок покидаем раньше ROLLBACK.
            with marker_guard(con, write) as committing:
                yield con
                if con.in_transaction:
                    if write and not initializing and con.total_changes:
                        checkpoint_history(con)
                    committing()
                    con.execute('COMMIT')
        except BaseException:
            if con.in_transaction:
                con.execute('ROLLBACK')
            raise
    finally:
        con.close()


def _history_path():
    return os.fspath(state.DB_PATH) + '.history-checkpoint'


def _history_identity(con):
    meta = dict(con.execute("SELECT k,v FROM meta WHERE k IN ('db_id','epoch','server_seq','history_stamp')"))
    return [meta.get('db_id') or db_id(con), meta.get('epoch', '1'), meta.get('server_seq'), meta.get('history_stamp')]


def _replace_history(temp, path):
    """Антивирус и индексатор Windows ненадолго занимают файл контрольной метки."""
    for attempt in range(6):
        try:
            os.replace(temp, path)
            return
        except PermissionError:
            if attempt == 5:
                raise
            time.sleep(0.05)


def checkpoint_history(con):
    """Публикуем до COMMIT под BEGIN IMMEDIATE или под блокировкой восстановления."""
    con.execute("INSERT OR REPLACE INTO meta VALUES('history_stamp',?)", (uuid.uuid4().hex,))
    path = _history_path()
    fd, temp = tempfile.mkstemp(dir=os.path.dirname(os.path.abspath(path)))
    try:
        with os.fdopen(fd, 'w', encoding='ascii') as out:
            json.dump(_history_identity(con), out)
            out.flush()
            os.fsync(out.fileno())
        _replace_history(temp, path)
    except BaseException:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(temp)
        raise


def _check_history(con, previous):
    from srv import dairyplan_store
    try:
        with open(_history_path(), encoding='ascii') as src:
            marker = json.load(src)
    except FileNotFoundError:
        if previous[-1] is None:  # Первое открытие, в том числе после обновления.
            checkpoint_history(con)
            return
        marker = None
    except (ValueError, RecursionError):
        marker = None
    if previous[-1] and marker == previous:
        if previous != _history_identity(con):  # Миграция продвинула ревизию.
            checkpoint_history(con)
        return

    # Копия может быть старше нескольких восстановлений. Учитываем обе метки.
    def epoch_of(value):
        if isinstance(value, list) and len(value) >= 2:
            ep = value[1]
            if isinstance(ep, str) and ep.isascii() and ep.isdigit() and len(ep) <= 100:
                return int(ep)
        return 0

    high = max(epoch_of(marker), epoch_of(dairyplan_store._read_marker()), epoch_of(previous))
    if not epoch_of(marker) or len(marker) != 4 or not isinstance(marker[-1], str) or len(marker[-1]) != 32:
        # Без надёжной верхней границы простое +1 могло бы повторить старую эпоху.
        high += uuid.uuid4().int
    dairyplan_store.prepare_restore(con, str(high))
    checkpoint_history(con)


def _db_needs_migration():
    if not os.path.exists(state.DB_PATH):
        return False
    con = sqlite3.connect(state.DB_PATH, timeout=15)
    try:
        ver = con.execute('PRAGMA user_version').fetchone()[0]
        if ver >= state.SCHEMA_VERSION:
            return False
        has_rec = con.execute("select 1 from sqlite_master where type='table' and name='rec'").fetchone()
        if not has_rec:
            return False
        if con.execute('select 1 from rec limit 1').fetchone():
            return True
        return bool(con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dp_config'").fetchone()
                    and con.execute('SELECT 1 FROM dp_config LIMIT 1').fetchone())
    finally:
        con.close()


def init_db():
    os.makedirs(state.DATA, exist_ok=True)
    if _db_needs_migration():
        from srv.backups import backup_db
        backup_db(prefix='tmr-premigrate', force=True)
    wal_con = sqlite3.connect(state.DB_PATH, timeout=15, isolation_level=None)
    try:
        wal_con.execute('PRAGMA busy_timeout = 15000')
        wal_con.execute('PRAGMA synchronous = FULL')
        wal_con.execute('PRAGMA journal_mode = WAL')
    finally:
        wal_con.close()
    with db_tx(write=True, initializing=True) as con:
        con.execute('''
            create table if not exists rec (
                id text primary key, kind text not null, data text not null,
                rev integer not null, updated_at text, author text, deleted integer not null default 0)
        ''')
        con.execute('create index if not exists rec_rev on rec(rev)')
        con.execute('create index if not exists rec_kind_del_rev on rec(kind, deleted, rev)')
        con.execute('''
            create table if not exists history (
                id text not null, rev integer not null, data text not null, updated_at text, author text,
                deleted integer, replaced_at text not null)
        ''')
        con.execute('create index if not exists history_id_rev on history(id, rev)')
        con.execute('''
            create table if not exists delete_receipt (
                epoch text not null, rid text not null, operation text not null,
                primary key (epoch, rid, operation)) without rowid
        ''')
        con.execute('''
            create table if not exists write_receipt (
                epoch text not null, rid text not null, operation text not null, digest text not null,
                stamp text not null, verbatim integer not null, note text not null, target text not null, conflict text not null,
                primary key (epoch, rid, operation)) without rowid
        ''')
        con.execute('create index if not exists write_receipt_stamp on write_receipt(epoch, rid, stamp)')
        # Ревизии истории с непринятым вариантом клиента: они не были состоянием записи и не служат основой слияния.
        con.execute('create table if not exists conflict_version (id text not null, rev integer not null, '
                    'primary key (id, rev)) without rowid')
        try:
            # Повтор ведомости «дата + группа» ищется при каждом сохранении — без индекса это полный перебор.
            con.execute('''
                create index if not exists rec_intake_day on rec(json_extract(data, '$.date'), json_extract(data, '$.group'))
                where kind = 'intake' and deleted = 0
            ''')
        except sqlite3.DatabaseError as e:
            print('Индекс ведомости не создан: %s' % e, file=sys.stderr, flush=True)
        try:
            con.execute('''
                create index if not exists rec_session_day on rec(json_extract(data, '$.date'))
                where kind = 'session' and deleted = 0
            ''')
        except sqlite3.DatabaseError as e:
            print('Индекс просевов не создан: %s' % e, file=sys.stderr, flush=True)
        con.execute('create table if not exists meta (k text primary key, v text)')
        if con.execute("select v from meta where k = 'db_id'").fetchone() is None:
            con.execute("insert into meta (k, v) values ('db_id', ?)", (uuid.uuid4().hex,))
        if con.execute("select v from meta where k = 'epoch'").fetchone() is None:
            con.execute("insert into meta (k, v) values ('epoch', '1')")
        previous = _history_identity(con)
        from srv.dairyplan_store import create_tables
        create_tables(con)
        max_rec = con.execute('select coalesce(max(rev), 0) from rec').fetchone()[0]
        max_hist = con.execute('select coalesce(max(rev), 0) from history').fetchone()[0]
        seq_row = con.execute("select v from meta where k = 'server_seq'").fetchone()
        cur_seq = int(seq_row['v']) if seq_row is not None else 0
        next_seq = max(cur_seq, max_rec, max_hist)
        if seq_row is None or next_seq != cur_seq:
            con.execute("insert or replace into meta (k, v) values ('server_seq', ?)", (str(next_seq),))
        ver = con.execute('PRAGMA user_version').fetchone()[0]
        if ver < state.SCHEMA_VERSION:
            con.execute('PRAGMA user_version = %d' % state.SCHEMA_VERSION)
        _check_history(con, previous)


def db_id(con):
    row = con.execute("select v from meta where k = 'db_id'").fetchone()
    if row is None:
        val = uuid.uuid4().hex
        con.execute("insert or ignore into meta (k, v) values ('db_id', ?)", (val,))
        return val
    return row['v']


def db_epoch(con):
    row = con.execute("select v from meta where k = 'epoch'").fetchone()
    return row['v'] if row is not None else '1'


def get_server_seq(con):
    row = con.execute("select v from meta where k = 'server_seq'").fetchone()
    seq = int(row['v']) if row is not None else 0
    max_rec = con.execute('select coalesce(max(rev), 0) from rec').fetchone()[0]
    return max(seq, max_rec)


def set_server_seq(con, seq):
    con.execute("insert or replace into meta (k, v) values ('server_seq', ?)", (str(int(seq)),))


def current_rev(con):
    return get_server_seq(con)


def _check_write_base(con, expected_db_id, expected_epoch, expected_min_rev):
    did, ep, rev = db_id(con), db_epoch(con), get_server_seq(con)
    if expected_db_id and str(expected_db_id) != did:
        raise state.HttpError('База данных на сервере изменилась — обновите синхронизацию.', 409)
    if expected_epoch and str(expected_epoch) != str(ep):
        raise state.HttpError('База данных была восстановлена из копии — обновите синхронизацию.', 409)
    if expected_min_rev is not None:
        if type(expected_min_rev) is not int or expected_min_rev < 0:
            raise state.HttpError('Некорректная известная ревизия базы', 422)
        if rev < expected_min_rev:
            raise state.HttpError('Ревизия базы на сервере уменьшилась — обновите синхронизацию.', 409)
    return did, ep, rev


class ConflictError(state.HttpError):
    """Отказ из-за расхождения отдельных записей, а не смены базы: ничего не записано, расхождения названы."""

    def __init__(self, message, code, conflicts):
        super().__init__(message, 422)
        self.payload = {'code': code, 'conflicts': conflicts}


def _digest(*parts):
    raw = json.dumps(parts, sort_keys=True, separators=(',', ':'), allow_nan=False)
    return hashlib.sha256(raw.encode('ascii')).hexdigest()


def rec_json(row):
    return {'id': row['id'], 'kind': row['kind'], 'data': json.loads(row['data']), 'rev': row['rev'],
            'updatedAt': row['updated_at'], 'author': row['author'], 'deleted': bool(row['deleted'])}


def sync_since(since):
    with db_tx(write=False) as con:
        did = db_id(con)
        ep = db_epoch(con)
        head = get_server_seq(con)
        rows = con.execute('select * from rec where rev > ? and rev <= ? order by rev', (since, head)).fetchall()
        return {'version': state.VERSION, 'dbId': did, 'epoch': ep, 'rev': head, 'records': [rec_json(r) for r in rows]}


def record_history(rid):
    if not isinstance(rid, str) or not state.ID_RE.match(rid):
        raise state.HttpError('Некорректный id записи', 400)
    with db_tx(write=False) as con:
        rows = con.execute(
            'select id, rev, data, updated_at, author, deleted, replaced_at from history where id = ? order by rev desc limit 50',
            (rid,),
        ).fetchall()
        rejected = {row[0] for row in con.execute('select rev from conflict_version where id = ?', (rid,))}
        out = []
        for r in rows:
            out.append({
                'rev': r['rev'],
                'data': json.loads(r['data']),
                'updatedAt': r['updated_at'],
                'author': r['author'],
                'deleted': bool(r['deleted']),
                'replacedAt': r['replaced_at'],
            })
            if r['rev'] in rejected:
                out[-1]['conflict'] = True
        return {'id': rid, 'versions': out, 'dbId': db_id(con), 'epoch': db_epoch(con), 'rev': get_server_seq(con)}


def trash_records():
    with db_tx(write=False) as con:
        rows = con.execute('select * from rec where deleted = 1 order by rev desc limit 100').fetchall()
        return {'records': [rec_json(r) for r in rows], 'dbId': db_id(con), 'epoch': db_epoch(con),
                'rev': get_server_seq(con)}


def _to_history(con, row, now):
    con.execute('insert into history values (?,?,?,?,?,?,?)',
                (row['id'], row['rev'], row['data'], row['updated_at'], row['author'], row['deleted'], now))


def _same_day_intakes(con, rid, data):
    d_date, d_grp = str(data.get('date') or ''), str(data.get('group') or '')
    if not d_date or not d_grp:
        return []
    return con.execute(
        "select * from rec where kind = 'intake' and deleted = 0 and id != ? "
        "and json_extract(data, '$.date') = ? and json_extract(data, '$.group') = ?",
        (rid, d_date, d_grp),
    ).fetchall()


def _base_data(con, old, r):
    """Данные, с которых клиент начал правку, или None, если их уже не узнать."""
    if r['base'] is not None:
        return r['base']
    rev = r['baseRev'] or r['seenRev']
    if not rev:
        return None
    if old['rev'] == rev or (not r['baseRev'] and old['rev'] < rev):
        return json.loads(old['data'])
    row = con.execute('select data from history h where id = ? and rev %s ? and not exists '
                      '(select 1 from conflict_version c where c.id = h.id and c.rev = h.rev) '
                      'order by rev desc limit 1' % ('=' if r['baseRev'] else '<='), (old['id'], rev)).fetchone()
    return json.loads(row['data']) if row is not None else None


def _already_applied(con, row, r, since_rev):
    """Страница могла закрыться, не дождавшись ответа, и прислать принятую правку ещё раз — уже после чужих изменений."""
    if r['updatedAt']:
        # Отметка времени ставится при каждом сохранении, поэтому узнаёт правку, даже если её слили с чужой.
        if row['rev'] > since_rev and row['updated_at'] == r['updatedAt'] and (row['author'] or '') == r['author']:
            return True
        return con.execute("select 1 from history h where id = ? and rev > ? and updated_at = ? "
                           "and coalesce(author, '') = ? and not exists "
                           "(select 1 from conflict_version c where c.id = h.id and c.rev = h.rev) limit 1",
                           (row['id'], since_rev, r['updatedAt'], r['author'])).fetchone() is not None
    if not since_rev:
        return False
    sent = json.dumps(r['data'], ensure_ascii=False, allow_nan=False)
    # Непринятый вариант состоянием записи не был: совпасть с ним — не значит «уже записано».
    return con.execute('select 1 from history h where id = ? and rev > ? and data = ? and deleted = 0 and not exists '
                       '(select 1 from conflict_version c where c.id = h.id and c.rev = h.rev) limit 1',
                       (row['id'], since_rev, sent)).fetchone() is not None


def _utc_now():
    """Время правки в том же виде, в каком его ставят клиенты."""
    return datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z')


def _lost_answer_base(con, rows, r):
    """Сервер принял прежнюю правку, а ответ до клиента не дошёл: новую сравниваем с ней, а не с ещё более ранней версией.

    Иначе возврат к исходному значению выглядел бы как «клиент ничего не менял».
    """
    for x in reversed(r['sent']):
        was = {'updatedAt': x['at'], 'author': str(x.get('by') or ''), 'data': x['data']}
        if x['at'] and any(_already_applied(con, row, was, since) for row, since in rows):
            return dict(r, base=x['data'], acknowledged_base=True)
    return r


def _own_state_base(con, epoch, old, r):
    """Действующая версия — это в точности прежняя отправка этого клиента: спорить ему не с кем, основа — она сама.

    Иначе пробу, дописанную на экране между сохранением и отправкой, приняли бы за правку другого устройства.
    """
    if old['deleted']:
        return None
    for x in reversed(r['sent']):
        author = str(x.get('by') or '')
        if x['at'] and old['updated_at'] == x['at'] and (old['author'] or '') == author and con.execute(
                'select 1 from write_receipt where epoch = ? and rid = ? and stamp = ? and verbatim = 1 limit 1',
                (epoch, old['id'], _digest(x['at'], author))).fetchone():
            return dict(r, base=json.loads(old['data']), acknowledged_base=True, acknowledged_exact=True)
    return None


def _operations(r):
    """Под какими именами узнать эту же операцию при повторе."""
    out = ['op:' + r['opId']] if r['opId'] else []
    # Замену из копии по времени правки не узнаём: в файле лежат отметки давно принятых правок.
    if r['updatedAt'] and not r['replace']:
        out.append('at:' + _digest(r['kind'], r['updatedAt'], r['author'], r['data']))
    return out


def _find_receipt(con, epoch, r):
    for operation in _operations(r):
        row = con.execute('select * from write_receipt where epoch = ? and rid = ? and operation = ?',
                          (epoch, r['id'], operation)).fetchone()
        if row is not None:
            if operation.startswith('op:') and row['digest'] != _digest(r['kind'], r['data'], r['replace']):
                raise state.HttpError('Идентификатор операции уже использован для других данных (%s)' % r['id'], 422)
            return row
    return None


def _keep_receipt(con, epoch, r, result):
    """Квитанция фиксируется той же транзакцией, что и сама операция, даже если данные не изменились."""
    operations = _operations(r)
    if not operations:
        return
    row = con.execute('select data, deleted from rec where id = ?', (r['id'],)).fetchone()
    verbatim = row is not None and not row['deleted'] and json.loads(row['data']) == r['data']
    stamp = _digest(r['updatedAt'], r['author']) if r['updatedAt'] else ''
    for operation in operations:
        con.execute('insert or ignore into write_receipt values (?,?,?,?,?,?,?,?,?)',
                    (epoch, r['id'], operation, _digest(r['kind'], r['data'], r['replace']), stamp, int(verbatim),
                     result.get('note', ''), result['id'], json.dumps(result.get('conflict'))))


def _record(con, rid):
    return rec_json(con.execute('select * from rec where id = ?', (rid,)).fetchone())


def _current_item(con, rid, sent_data):
    row = con.execute('select * from rec where id = ?', (rid,)).fetchone()
    if row is None:                             # замена из копии удаляла запись, которой на сервере и не было
        return {'id': rid, 'rev': 0, 'replayed': True, 'deleted': True}
    rec = rec_json(row)
    item = {'id': rid, 'rev': rec['rev'], 'replayed': True, 'record': rec}
    if rec['deleted']:
        item['deleted'] = True
    elif rec['data'] != sent_data:
        item['data'] = rec['data']
    return item


def _replay(con, r, receipt):
    """Повтор принятой операции ничего не меняет и получает действующее состояние и прежнее примечание."""
    out = [_current_item(con, r['id'], r['data'])]
    if receipt['target'] != r['id']:                             # правку тогда перенесли в другую ведомость за эти сутки
        out.append(_current_item(con, receipt['target'], None))
    if receipt['note']:
        out[-1]['note'] = receipt['note']
    conflict = json.loads(receipt['conflict'])
    if conflict:
        out[-1]['conflict'] = conflict
    return out


def _resurface_conflict(con, epoch, r, item):
    """Ответ о конфликте мог потеряться, а следующее сохранение уже не спорит: без повтора сообщения клиент
    счёл бы непринятый вариант записанным."""
    if 'conflict' in item or not (item.get('deleted') or 'data' in item):
        return
    for x in reversed(r['sent']):
        if not x['at']:
            continue
        row = con.execute("select note, conflict from write_receipt where epoch = ? and rid = ? and stamp = ? "
                          "and conflict != 'null' limit 1",
                          (epoch, r['id'], _digest(x['at'], str(x.get('by') or '')))).fetchone()
        if row is not None:
            item.update(conflict=json.loads(row['conflict']), note=row['note'], record=_record(con, item['id']))
            return


def _label(kind, data):
    names = {'session': 'Просев', 'intake': 'Ведомость', 'manure': 'Промывка', 'dm': 'Замер СВ', 'walk': 'Обход',
             'event': 'Событие', 'kepler_day': 'Сводка Kepler', 'shift': 'Смена', 'settings': 'Настройки'}
    parts = [names.get(kind, kind)]
    if data.get('date'):
        parts.append(_ru_date(data['date']))
    parts += [str(data[key]) for key in ('group', 'feed', 'title') if data.get(key)][:1]
    return ', '.join(parts)


def _keep_version(con, rid, rev, data, updated_at, author, deleted, now):
    """Непринятый вариант клиента — в историю под своей ревизией: его можно посмотреть и восстановить."""
    con.execute('insert into history values (?,?,?,?,?,?,?)',
                (rid, rev, json.dumps(data, ensure_ascii=False, allow_nan=False), updated_at, author, deleted, now))
    con.execute('insert into conflict_version values (?,?)', (rid, rev))


def _explicitly_deleted(con, epoch, rid):
    return con.execute('select 1 from delete_receipt where epoch = ? and rid = ? limit 1', (epoch, rid)).fetchone() is not None


def _knows_deletion(old, r, seen_rev):
    """Правил ли клиент, уже зная об удалении. Без доказательства удалённую запись не оживляем."""
    if r['baseRev'] >= old['rev']:
        return True
    if any(x['at'] == old['updated_at'] and str(x.get('by') or '') == (old['author'] or '') for x in r['sent']):
        return True
    if seen_rev is None or seen_rev < old['rev']:
        return False
    if r['kind'] in ('shift', 'kepler_day', 'settings') and not r['baseRev']:
        return True                                              # у них постоянный id: такие записи создают заново
    # Кнопка «Вернуть»: тот же автор присылает ровно то, что удалил. Дописанное после удаления — уже не возврат.
    return r['author'] == (old['author'] or '') and r['data'] == json.loads(old['data'])


def _ru_date(iso):
    return '.'.join(reversed(str(iso or '').split('-')))


def _kg(val):
    return '%s кг' % (('%g' % round(val, 1)).replace('.', ',')) if isinstance(val, (int, float)) else 'не внесён'


def _conflict_note(conflicts, data):
    notes = []
    feed = next((c for c in reversed(conflicts) if 'fed' in c), None)
    if feed is not None:
        notes.append('%s, %s: на другом устройстве раздача %s, остаток %s. С вашей правкой это не сходится, '
                     'сохранены раздача %s и остаток %s — проверьте запись.'
                     % (data.get('group'), _ru_date(data.get('date')), _kg(feed['fed']).replace('внесён', 'внесена'),
                        _kg(feed['ref']), _kg(data.get('fed')).replace('внесён', 'внесена'), _kg(data.get('ref'))))
    if data.get('milkDp') and any('milkDp' in c for c in conflicts):
        binding = data['milkDp']
        notes.append('%s: изменилось поголовье. Надой пересчитан на %d гол. (%s кг/гол), исходный надой %s кг сохранён.'
                     % (_label('intake', data), binding['heads'], str(data['milk']).replace('.', ','),
                        str(binding['kg']).replace('.', ',')))
    return ' '.join(notes)


def _keep_intake_conflict(con, target, r, rev, now, utc, saved, code, fields, reason):
    """Действующая версия остаётся на месте, присланная доступна в обычном разрешении конфликтов."""
    current = rec_json(target)
    if target['id'] != r['id']:
        source = con.execute('select * from rec where id = ?', (r['id'],)).fetchone()
        if source is None or source['deleted']:
            saved.append({'id': r['id'], 'rev': source['rev'] if source is not None else 0, 'deleted': True})
        else:
            saved.append(_saved_item(r['id'], source['rev'], r, json.loads(source['data'])))
    rev += 1
    _keep_version(con, target['id'], rev, merge.without_empty_milk_dp(r['data']),
                  r['updatedAt'] or utc, r['author'], 0, now)
    saved.append({'id': target['id'], 'rev': target['rev'], 'deleted': current['deleted'], 'data': current['data'],
                  'record': current, 'conflict': {'code': code, 'rev': rev, 'fields': fields},
                  'note': ('%s. %s Оставлена версия с сервера, ваш вариант сохранён в истории записи.'
                           % (_label('intake', current['data']), reason))})
    return rev + 1


def _milk_conflict(con, target, r, rev, now, utc, saved, error):
    return _keep_intake_conflict(con, target, r, rev, now, utc, saved, 'milk', ['heads', 'milk', 'milkDp'],
                                 str(error) or 'Не удалось совместить правки надоя и поголовья.')


def _intake_draft_note(fields, current, draft):
    def value(row, key):
        v = row.get(key)
        if key == 'ref' and row.get('refNone'):
            return 'не взвешивали'
        if v in (None, ''):
            return 'пусто'
        if key == 'comment':
            v = str(v)
            return '«%s%s»' % (v[:120], '…' if len(v) > 120 else '')
        return str(v).replace('.', ',') + (' кг' if key == 'ref' else '%')

    names = {'ref': 'остатки', 'dm': 'СВ корма', 'refdm': 'СВ остатков', 'comment': 'комментарий'}
    return ', '.join('%s (на сервере %s, в черновике %s)' % (names[k], value(current, k), value(draft, k))
                     for k in fields if k in names)


def _intake_draft_merge_note(current, draft, conflicts):
    details = _intake_draft_note(draft['fields'], current, draft['data'])
    note = ('%s. Расходятся %s. Черновик сохранён в истории записи. Выберите вариант в Настройках.'
            % (_label('intake', current), details))
    return ' '.join(filter(None, (note, _conflict_note(conflicts, current))))


class IntakeDraftConflict(Exception):
    def __init__(self, fields):
        self.fields = fields


def _merge_intake_draft(r, base, current, conflicts, clashes):
    mine = r['data']
    fields = merge.intake_draft_fields(base, current, mine) if r['protectIntakeDraft'] else []
    if not fields:
        return _checked_merge(r, merge.merge_record('intake', base, current, mine, conflicts))
    if base is None:
        raise IntakeDraftConflict(fields)
    # В оба варианта попадают односторонние правки. Надой в обоих пересчитывается обычным слиянием.
    active = merge.merge_record('intake', base, current, merge.with_fields(mine, current, fields), conflicts)
    draft = merge.merge_record('intake', base, current, mine)
    if any(merge._impossible_intake(row) or not merge.same(row, merge.with_fields(row, source, fields))
           for row, source in ((active, current), (draft, mine))):
        raise IntakeDraftConflict(fields)
    try:
        for row in (active, draft):
            validate_record(dict(r, data=row))
    except state.HttpError as exc:
        raise IntakeDraftConflict(fields) from exc
    clashes.append({'field': 'intake_draft', 'fields': fields, 'data': draft})
    return active


def _keep_intake_draft(con, target, r, rev, now, utc, saved, fields):
    note = ('В черновике расходятся %s. Выберите вариант в Настройках.'
            % _intake_draft_note(fields, json.loads(target['data']), r['data']))
    return _keep_intake_conflict(con, target, r, rev, now, utc, saved, 'intake_draft', fields, note)


def _checked_merge(r, merged):
    """Слитая запись проходит ту же проверку. Если не прошла, чужие поля добавляются к присланным, пока запись остаётся верной."""
    def ok(data):
        try:
            validate_record(dict(r, data=data))
            return True
        except state.HttpError:
            return False
    if ok(merged):
        return merged
    if r['kind'] == 'intake' and merge.has_milk_binding(merged, r['data']):
        raise merge.MilkConflict()
    out = dict(r['data'])
    linked = merge.FIELD_GROUPS.get(r['kind'], ())
    parts = list(linked) + [(k,) for k in merged if not any(k in g for g in linked)]
    for keys in parts:
        trial = {k: v for k, v in out.items() if k not in keys}
        trial.update({k: merged[k] for k in keys if k in merged})
        if trial != out and ok(trial):
            out = trial
    return out


def _check_intake_base(base):
    if merge.has_milk_binding(base):
        try:
            check_manual_fields('intake', base)
        except state.HttpError as exc:
            raise merge.MilkConflict() from exc


def _intake_merge_base(con, old, r, *server_rows):
    """Для привязанного надоя и поголовья сверяем версию, с которой началась правка."""
    base = _base_data(con, old, r)
    known = (base if r.get('acknowledged_base') or r['base'] is None
             else _base_data(con, old, dict(r, base=None)))
    mine = r['data']
    linked = merge.has_milk_binding(base, known, mine, *server_rows)
    if not linked:
        return base, False
    if known is None:
        for row in server_rows:
            merge.check_milk_omission(row, mine, verified=False)
        return None, True
    _check_intake_base(known)
    # seenRev описывает общий снимок, а sent может отличаться от принятого результата.
    exact = r.get('acknowledged_exact') or (not r.get('acknowledged_base') and r['baseRev'] > 0)
    # Форма могла сохранить свой прежний снимок отдельно. Если там был пустой надой, пропуск двусмыслен.
    verified = exact and merge.same(base.get('milk'), known.get('milk'))
    merge.check_milk_omission(known, mine, verified=verified)
    if base is known:
        return known, True
    keys = merge.FIELD_GROUPS['intake'][0] + ('milk', 'milkDp')
    return {**{k: v for k, v in base.items() if k not in keys}, **{k: known[k] for k in keys if k in known}}, True


def _merge_with_server(con, old, r, conflicts, clashes):
    """Если запись успели изменить после того, как её открыл клиент, объединить правки по полям."""
    kind, mine = r['kind'], r['data']
    current = json.loads(old['data']) if kind == 'intake' else None
    if kind not in merge.MERGE_KINDS:
        return mine
    if kind == 'intake':
        base, linked_milk = _intake_merge_base(con, old, r, current)
        if r['protectIntakeDraft'] and base is None:
            fields = merge.intake_draft_fields(None, current, mine)
            if fields:
                raise IntakeDraftConflict(fields)
        if linked_milk and base is None:
            if current == merge.without_empty_milk_dp(mine):
                return current
            raise merge.MilkConflict()
    else:
        base, linked_milk = _base_data(con, old, r), False
    if r['base'] is None and r['baseRev'] == old['rev']:
        return merge.save_intake_milk(current, mine, conflicts) if linked_milk else mine
    if base is None:
        # Клиент не видел запись сервера. Для графика смен (id — сама дата) и настроек это обычное дело,
        # а пробы просева с обеих сторон в таком случае просто складываются.
        if r['kind'] not in ('shift', 'settings', 'session') or r['baseRev'] or old['deleted']:
            return r['data']
        base = {}
    if kind == 'intake' and r['protectIntakeDraft']:
        return _merge_intake_draft(r, base, current, conflicts, clashes)
    return _checked_merge(r, merge.merge_record(kind, base, current if current is not None else json.loads(old['data']),
                                               mine, conflicts, clashes))


_INTERNAL_RESTORE = object()


def restore_record(rid, target_rev=None, author='', *, expected_db_id=None, expected_epoch=_INTERNAL_RESTORE,
                   expected_min_rev=None, replace=None, op_id=None):
    """Вернуть запись из корзины или прежнюю версию.

    expected_min_rev — ревизия базы, при которой пользователь видел список: то, что изменили позже, не вытесняется.
    replace — подтверждённые конкуренты [{id, rev}]; если передан, каждый вытесняемый обязан быть в нём.
    """
    if not isinstance(rid, str) or not state.ID_RE.match(rid):
        raise state.HttpError('Некорректный id записи', 400)
    if not isinstance(author, str) or len(author) > 200:
        raise state.HttpError('Некорректное имя автора', 400)
    if replace is not None and (not isinstance(replace, list) or len(replace) > 100 or any(
            not isinstance(x, dict) or not isinstance(x.get('id'), str) or type(x.get('rev')) is not int for x in replace)):
        raise state.HttpError('Некорректный список заменяемых записей', 422)
    if op_id is not None and (not isinstance(op_id, str) or not state.ID_RE.fullmatch(op_id)):
        raise state.HttpError('Некорректный идентификатор операции', 422)
    listed = {(x['id'], x['rev']) for x in replace or ()}
    now = datetime.datetime.now().isoformat(timespec='seconds')
    with state.LOCK, db_tx(write=True) as con:
        # HTTP явно передаёт поля контекста. Восстановление без них допустимо для старых клиентов
        # в исходной эпохе и для внутренних вызовов, которые сами выбирают текущую базу.
        external = expected_epoch is not _INTERNAL_RESTORE
        _, ep, rev = _check_write_base(con, expected_db_id, expected_epoch if external else None, expected_min_rev)
        if external and str(ep) != '1' and not (expected_db_id and expected_epoch):
            raise state.HttpError('База была восстановлена из копии. Загрузите корзину или историю заново.', 409)
        if op_id is not None:
            done = con.execute('select digest from write_receipt where epoch = ? and rid = ? and operation = ?',
                               (ep, rid, 'restore:' + op_id)).fetchone()
            if done is not None:
                if done['digest'] != _digest(target_rev):
                    raise state.HttpError('Идентификатор операции уже использован для другого восстановления', 422)
                return {'ok': True, 'rev': rev, 'record': _record(con, rid), 'replayed': True}
        old = con.execute('select * from rec where id = ?', (rid,)).fetchone()
        if target_rev is not None:
            h = con.execute('select * from history where id = ? and rev = ?', (rid, target_rev)).fetchone()
            if h is None:
                raise state.HttpError('Версия не найдена', 404)
            kind = old['kind'] if old is not None else 'session'
            data_str = h['data']
            next_author = author or (h['author'] or '')
        else:
            if old is None or not old['deleted']:
                raise state.HttpError('Удалённая запись не найдена', 404)
            kind = old['kind']
            data_str = old['data']
            next_author = author or (old['author'] or '')
        check_manual_fields(kind, json.loads(data_str))
        if kind == 'settings':
            from srv.dairyplan_store import directory, sync_groups
            previous_entries = directory(con) or []
        dups = _same_day_intakes(con, rid, json.loads(data_str)) if kind == 'intake' else []
        refused = []
        newer = lambda row: expected_min_rev is not None and row['rev'] > expected_min_rev
        # Вариант из конфликта не должен стереть то, что изменили после конфликта, какой бы свежей ни была
        # ревизия базы у клиента. Сама конфликтная запись получает ревизию не выше target_rev + 1.
        after_conflict = (old is not None and target_rev is not None and old['rev'] > target_rev + 1 and con.execute(
            'select 1 from conflict_version where id = ? and rev = ?', (rid, target_rev)).fetchone() is not None)
        if old is not None and (newer(old) or after_conflict) and (rid, old['rev']) not in listed:
            if target_rev is not None and not old['deleted'] and old['data'] == data_str:
                return {'ok': True, 'rev': rev, 'record': rec_json(old)}      # эта версия уже действует
            refused.append(dict(id=rid, reason='changed', rev=old['rev'], record=rec_json(old)))
        refused += [dict(id=dup['id'], reason='same_day', rev=dup['rev'], record=rec_json(dup)) for dup in dups
                    if (dup['id'], dup['rev']) not in listed and (replace is not None or newer(dup))]
        if refused:
            found = refused[0]['record']
            what, advice = 'запись успели изменить', 'Откройте список заново и проверьте запись.'
            if refused[0]['reason'] == 'same_day':
                what = 'за эти сутки по группе есть другая ведомость (раздача %s)' % _kg(found['data'].get('fed'))
                advice = 'Обновите страницу и подтвердите замену или сначала удалите действующую запись.'
            raise ConflictError('%s: %s. Ничего не изменено. %s' % (_label(kind, found['data']), what, advice),
                                'restore_conflict', refused)
        if kind == 'intake':
            # За сутки по группе бывает только одна запись: действующая уступает место восстановленной и уходит в корзину.
            for dup in dups:
                _to_history(con, dup, now)
                rev += 1
                con.execute('update rec set deleted = 1, rev = ?, updated_at = ? where id = ?', (rev, _utc_now(), dup['id']))
        if old is not None:
            _to_history(con, old, now)
        rev += 1
        con.execute(
            'insert or replace into rec (id, kind, data, rev, updated_at, author, deleted) values (?,?,?,?,?,?,0)',
            (rid, kind, data_str, rev, _utc_now(), next_author),
        )
        set_server_seq(con, rev)
        if kind == 'settings':
            sync_groups(con, rev, previous_entries)
        if op_id is not None:
            con.execute('insert into write_receipt values (?,?,?,?,?,0,?,?,?)',
                        (ep, rid, 'restore:' + op_id, _digest(target_rev), '', '', rid, 'null'))
        new_row = con.execute('select * from rec where id = ?', (rid,)).fetchone()
        return {'ok': True, 'rev': rev, 'record': rec_json(new_row)}


def _saved_item(rid, rev, sent, stored_data):
    item = {'id': rid, 'rev': rev}
    if stored_data != sent['data']:
        item['data'] = stored_data
    return item


def _delete_record(con, old, r, epoch, rev, now, utc):
    """Квитанция и изменение строки фиксируются одной транзакцией."""
    rid = r['id']
    # Запоминаем обе формы операции: сохранённая очередь могла перейти на новый клиент между попытками.
    legacy = json.dumps([r['baseRev'], r['updatedAt'], r['author']], ensure_ascii=False)
    op_id = r['deleteOpId'] or r['opId']
    operation = op_id or legacy
    replayed = con.execute('select 1 from delete_receipt where epoch=? and rid=? and operation=?',
                           (epoch, rid, operation)).fetchone()
    if op_id and r['updatedAt'] and not replayed:
        replayed = con.execute('select 1 from delete_receipt where epoch=? and rid=? and operation=?',
                               (epoch, rid, legacy)).fetchone()
    con.execute('insert or ignore into delete_receipt values (?,?,?)', (epoch, rid, operation))
    if replayed:
        return rev, 'replayed'
    if old is not None and old['deleted']:
        return rev, 'noop'
    if old is not None and con.execute(
        'select 1 from history where id=? and deleted=1 and rev>? limit 1', (rid, r['baseRev']),
    ).fetchone():
        # В том числе для удалений до установки обновления и для автоматически сведённых строк.
        # Удаление из прежней жизни записи нельзя применять к восстановленной версии.
        return rev, 'noop'
    if old is not None:
        _to_history(con, old, now)
    rev += 1
    data_str = old['data'] if old is not None else json.dumps(merge.without_empty_milk_dp(r['data']),
                                                             ensure_ascii=False, allow_nan=False)
    con.execute('insert or replace into rec (id, kind, data, rev, updated_at, author, deleted) values (?,?,?,?,?,?,1)',
                (rid, r['kind'], data_str, rev, r['updatedAt'] or utc, r['author']))
    return rev, 'applied'


def _replace_record(con, old, r, rev, now, utc, saved, refused):
    """Явная замена из копии: без слияния и только от той ревизии, которую видел пользователь."""
    rid = r['id']
    data = merge.without_empty_milk_dp(r['data'])
    present = old is not None and not old['deleted']
    current_rev = old['rev'] if old is not None else 0
    if (not present) if r['deleted'] else (present and json.loads(old['data']) == data):
        saved.append(dict(_saved_item(rid, current_rev, r, data), unchanged=True,
                          **({'deleted': True} if r['deleted'] else {})))
        return rev
    if r['baseRev'] != current_rev:
        refused.append(dict(id=rid, reason='changed' if old is not None else 'missing', baseRev=r['baseRev'], rev=current_rev,
                            deleted=bool(old['deleted']) if old is not None else False,
                            record=rec_json(old) if old is not None else None))
        return rev
    if old is not None:
        _to_history(con, old, now)
    data_str = old['data'] if r['deleted'] else json.dumps(data, ensure_ascii=False, allow_nan=False)
    rev += 1
    con.execute('insert or replace into rec (id, kind, data, rev, updated_at, author, deleted) values (?,?,?,?,?,?,?)',
                (rid, r['kind'], data_str, rev, r['updatedAt'] or utc, r['author'], int(r['deleted'])))
    saved.append(dict(_saved_item(rid, rev, r, data), **({'deleted': True} if r['deleted'] else {})))
    return rev


def _edit_of_deleted(con, old, r, rev, now, saved):
    """Отставшее устройство правит удалённую запись: она остаётся удалённой, а его изменения — в ней, в корзине."""
    rid, previous = r['id'], json.loads(old['data'])
    data = r['data']
    if r['kind'] in merge.MERGE_KINDS:
        try:
            if r['kind'] == 'intake':
                base, linked_milk = _intake_merge_base(con, old, r, previous)
                if linked_milk and base is None and previous != data:
                    raise merge.MilkConflict()
            else:
                base = _base_data(con, old, r)
            data = _checked_merge(r, merge.merge_record(r['kind'], previous if base is None else base, previous, data))
        except merge.MilkConflict as error:
            return _milk_conflict(con, old, r, rev, now, _utc_now(), saved, error)
    if data == previous:
        saved.append({'id': rid, 'rev': old['rev'], 'deleted': True})
        return rev
    _to_history(con, old, now)
    alt_rev = rev + 1
    _keep_version(con, rid, alt_rev, merge.without_empty_milk_dp(r['data']), r['updatedAt'], r['author'], 1, now)
    rev += 2
    con.execute('update rec set data = ?, rev = ? where id = ?',
                (json.dumps(data, ensure_ascii=False, allow_nan=False), rev, rid))
    saved.append({'id': rid, 'rev': rev, 'deleted': True, 'conflict': {'code': 'deleted', 'rev': alt_rev},
                  'record': _record(con, rid),
                  'note': '%s: запись удалена и осталась удалённой. Присланные изменения сохранены в корзине — '
                          'оттуда запись можно вернуть.' % _label(r['kind'], data)})
    return rev


def _twin_points(data):
    points = [x.get('point') for x in data.get('samples') or () if x.get('type') == 'fresh' and x.get('point') is not None]
    return len(points) != len(set(points))


def _intake_milk_equiv(old_data, new_data):
    """Отсутствие ручного надоя и milk: null равны, если все остальные поля совпадают строго."""
    if old_data.get('milk') is not None or new_data.get('milk') is not None:
        return False
    without_milk = lambda d: json.dumps({k: v for k, v in d.items() if k != 'milk'},
                                        sort_keys=True, ensure_ascii=False, allow_nan=False)
    return without_milk(old_data) == without_milk(new_data)


def _upsert(con, old, r, rev, epoch, now, utc, saved, *, trusted, seen_rev):
    """Сохранить неудалённую запись. Последним в saved всегда идёт итог этой операции."""
    rid, kind = r['id'], r['kind']
    if trusted and r['protectIntakeDraft']:
        r = dict(r, protectIntakeDraft=False)
    if (kind == 'kepler_day' and r['data'].get('incomplete') and old is not None and
            not old['deleted'] and not json.loads(old['data']).get('incomplete')):
        raise state.HttpError('Неполная сводка Kepler не заменяет сохранённую полную сводку', 422)
    conflicts, clashes, note = [], [], ''
    live = None
    if kind == 'intake' and old is not None and old['deleted']:
        live = max(_same_day_intakes(con, rid, r['data']), key=lambda x: x['rev'], default=None)
        was = json.loads(old['data'])
        if live is None and _same_day_intakes(con, rid, was):
            note = ('%s: запись перенесена на %s, но за %s осталась запись, сведённая с другого устройства, — проверьте, '
                    'не посчитан ли корм дважды.' % (r['data'].get('group'), _ru_date(r['data'].get('date')), _ru_date(was.get('date'))))
    if r['sent'] and old is not None and kind in merge.MERGE_KINDS:
        r = (_own_state_base(con, epoch, old, r)
             or _lost_answer_base(con, [(old, r['baseRev'])] + ([(live, 0)] if live is not None else []), r))
    if old is not None and kind in merge.MERGE_KINDS and _already_applied(con, old, r, r['baseRev']):
        saved.append({'id': rid, 'rev': old['rev'], 'deleted': True} if old['deleted']
                     else _saved_item(rid, old['rev'], r, json.loads(old['data'])))
        return rev
    if (kind == 'kepler_day' and not trusted and old is not None and not old['deleted']
            and r['baseRev'] != old['rev'] and json.loads(old['data']) != r['data']):
        # Сколько замесов верно, по самой сводке не понять: заменить может только тот, кто видел действующую.
        current = json.loads(old['data'])
        rev += 1
        _keep_version(con, rid, rev, r['data'], r['updatedAt'] or utc, r['author'], 0, now)
        alt_rev, rev = rev, rev + 1            # следующая правка записи получит ревизию больше alt_rev + 1
        saved.append({'id': rid, 'rev': old['rev'], 'data': current, 'conflict': {'code': 'kepler_stale', 'rev': alt_rev},
                      'record': rec_json(old),
                      'note': '%s: сводка уже изменилась, сохранена действующая. Чтобы заменить её, загрузите день из Kepler заново.'
                              % _label(kind, current)})
        return rev
    if live is not None:
        # Эту запись уже свели с другой за те же сутки: правка относится к той, что осталась.
        live_data = json.loads(live['data'])
        if _already_applied(con, live, r, 0):
            joined = live_data
        else:
            previous = json.loads(old['data'])
            try:
                base, linked_milk = _intake_merge_base(con, old, r, previous, live_data)
                if linked_milk and base is None:
                    raise merge.MilkConflict()
                joined = _merge_intake_draft(r, previous if base is None else base, live_data, conflicts, clashes)
            except merge.MilkConflict as error:
                return _milk_conflict(con, live, r, rev, now, utc, saved, error)
            except IntakeDraftConflict as error:
                return _keep_intake_draft(con, live, r, rev, now, utc, saved, error.fields)
        live_rev = live['rev']
        if clashes:
            draft = clashes[0]
            rev += 1
            alt_rev = rev
            _keep_version(con, live['id'], alt_rev, draft['data'], r['updatedAt'] or utc, r['author'], 0, now)
            if joined == live_data:
                rev += 1
        if joined != live_data:
            _to_history(con, live, now)
            rev += 1
            live_rev = rev
            con.execute('update rec set data = ?, rev = ?, updated_at = ?, author = ? where id = ?',
                        (json.dumps(joined, ensure_ascii=False, allow_nan=False), rev, r['updatedAt'] or utc, r['author'], live['id']))
        saved.append({'id': rid, 'rev': old['rev'], 'deleted': True})
        saved.append({'id': live['id'], 'rev': live_rev, 'data': joined})
        if clashes:
            saved[-1].update(record=_record(con, live['id']),
                             conflict={'code': 'intake_draft', 'rev': alt_rev, 'fields': draft['fields']},
                             note=_intake_draft_merge_note(joined, draft, conflicts))
        elif conflicts:
            saved[-1]['note'] = _conflict_note(conflicts, joined)
        elif joined != live_data and _explicitly_deleted(con, epoch, rid):
            saved[-1]['note'] = ('%s: вашу правку удалённой ведомости перенесли в действующую запись за эти сутки — проверьте её.'
                                 % _label('intake', joined))
        return rev
    if old is not None and old['deleted'] and not trusted and not _knows_deletion(old, r, seen_rev):
        # Ведомость, сведённую с другой и перенесённую на свободный день, никто не удалял.
        if not note or _explicitly_deleted(con, epoch, rid):
            return _edit_of_deleted(con, old, r, rev, now, saved)
    try:
        data_obj = r['data'] if old is None else _merge_with_server(con, old, r, conflicts, clashes)
    except merge.MilkConflict as error:
        return _milk_conflict(con, old, r, rev, now, utc, saved, error)
    except IntakeDraftConflict as error:
        return _keep_intake_draft(con, old, r, rev, now, utc, saved, error.fields)
    data_obj = merge.without_empty_milk_dp(data_obj)
    data_str = json.dumps(data_obj, ensure_ascii=False, allow_nan=False)
    if (kind == 'intake' and old is not None and not old['deleted'] and not conflicts and not clashes
            and old['data'] != data_str):
        old_data = json.loads(old['data'])
        if _intake_milk_equiv(old_data, data_obj):
            data_obj, data_str = old_data, old['data']
    extra, alt = {}, None
    draft_clash = clashes[0] if clashes and clashes[0]['field'] == 'intake_draft' else None
    if draft_clash:
        if data_obj == json.loads(old['data']):
            data_str = old['data']
        alt = draft_clash['data']
        note = _intake_draft_merge_note(data_obj, draft_clash, conflicts)
    elif clashes:
        alt = dict(data_obj)
        for clash in clashes:
            for key, value in clash['values'].items():
                alt.pop(key, None)
                if value is not None:
                    alt[key] = value
        alt = _checked_merge(r, alt)
        note = ('%s: %s изменили на двух устройствах по-разному. Оставлен вариант с другого устройства, ваш сохранён '
                'в версиях записи.' % (_label(kind, data_obj),
                                       'одну и ту же пробу' if clashes[0]['field'] == 'samples' else 'замер'))
    elif kind == 'session' and old is not None and _twin_points(data_obj) and not (
            _twin_points(r['data']) or _twin_points(json.loads(old['data']))):
        note = '%s: сохранены пробы с обоих устройств, у двух один номер точки — проверьте.' % _label(kind, data_obj)
    changed = old is None or old['data'] != data_str or old['deleted']
    dups = _same_day_intakes(con, rid, data_obj) if changed and kind == 'intake' else ()
    if dups and draft_clash:
        return _keep_intake_draft(con, old, r, rev, now, utc, saved, draft_clash['fields'])
    for dup in dups:
        # Обе записи созданы независимо (телефон без связи и компьютер): не теряем то, что внёс другой.
        base = r['base'] if old is None else None
        candidate = data_obj
        dup_data = json.loads(dup['data'])
        if r['protectIntakeDraft'] and base is not None:
            fields = merge.intake_draft_fields(base, dup_data, candidate)
            if fields:
                return _keep_intake_draft(con, dup, r, rev, now, utc, saved, fields)
        if ('milkDp' in r['data'] and r['data']['milkDp'] is None and 'milkDp' not in data_obj
                and data_obj.get('milk') == r['data'].get('milk')):
            candidate = dict(data_obj, milkDp=None)
        try:
            _check_intake_base(base)
            data_obj = _checked_merge(r, merge.join_new_intake(base, dup_data, candidate, conflicts))
        except merge.MilkConflict as error:
            return _milk_conflict(con, dup, r, rev, now, utc, saved, error)
        data_str = json.dumps(data_obj, ensure_ascii=False, allow_nan=False)
    if changed and old is not None:
        _to_history(con, old, now)
    if alt is not None:
        rev += 1
        _keep_version(con, rid, rev, alt, r['updatedAt'] or utc, r['author'], 0, now)
        fields = draft_clash['fields'] if draft_clash else [c['field'] for c in clashes]
        extra = {'conflict': {'code': clashes[0]['field'], 'rev': rev, 'fields': fields}}
        if not changed:
            rev += 1                           # следующая правка записи получит ревизию больше варианта + 1
    if changed:
        for dup in dups:
            _to_history(con, dup, now)
            rev += 1
            con.execute('update rec set deleted = 1, rev = ?, updated_at = ?, author = ? where id = ?',
                        (rev, utc, r['author'] or dup['author'] or '', dup['id']))
            saved.append({'id': dup['id'], 'rev': rev, 'deleted': True})
        rev += 1
        con.execute('insert or replace into rec (id, kind, data, rev, updated_at, author, deleted) values (?,?,?,?,?,?,0)',
                    (rid, kind, data_str, rev, r['updatedAt'] or utc, r['author']))
    saved.append(_saved_item(rid, rev if changed else old['rev'], r, data_obj))
    if extra:
        saved[-1].update(extra, record=_record(con, rid))
    if draft_clash:
        saved[-1]['note'] = note
    elif conflicts or (note and (changed or extra)):
        saved[-1]['note'] = _conflict_note(conflicts, data_obj) if conflicts else note
    return rev


def push(records, expected_db_id=None, expected_epoch=None, max_records=None, *,
         prepare_import=None, expected_min_rev=None, write_guard=None, require_binding=False):
    """Сохранить записи. Правки одной записи с двух устройств объединяются по полям, прежняя версия уходит в history.

    Если сохранённое отличается от присланного, в ответе у записи есть data — клиент берёт её себе.
    Записи с replace заменяются точно, все или ни одной (ConflictError).
    """
    if not isinstance(records, list):
        raise state.HttpError('Поле records должно быть списком', 400)
    limit = state.MAX_RECORDS_PER_PUSH if max_records is None else max_records
    if limit and len(records) > limit:
        raise state.HttpError('Слишком много записей в одном пакете (макс. %d)' % limit, 413)
    clean = [validate_record(r) for r in records]
    if any(r['replace'] for r in clean) and not (expected_db_id and expected_epoch):
        raise state.HttpError('Для замены из копии нужны expectedDbId и expectedEpoch', 422)
    saved, refused, replaced, replaced_ids = [], [], [], set()
    now = datetime.datetime.now().isoformat(timespec='seconds')
    utc = _utc_now()
    if expected_min_rev is not None and (type(expected_min_rev) is not int or expected_min_rev < 0):
        raise state.HttpError('Некорректная известная ревизия базы', 422)
    min_rev = expected_min_rev or 0
    if expected_db_id and expected_epoch:
        # Старый клиент передаёт базовые ревизии записей даже без глобального expectedRev.
        # Ревизии замены из копии сюда не входят: их расхождение — конфликт записи, а не базы.
        min_rev = max(min_rev, max((max(r['baseRev'], r['seenRev']) for r in clean if not r['replace']), default=0))
    with state.LOCK, db_tx(write=True) as con:
        did, ep, rev = _check_write_base(con, expected_db_id, expected_epoch, min_rev)
        if require_binding and ep != '1' and not (expected_db_id and expected_epoch):
            raise state.HttpError('База была восстановлена. Перед записью требуется сверка.', 409)
        if write_guard is not None:
            write_guard(con)
        # Локальный импорт проверяет пустоту и снимает копию под тем же BEGIN IMMEDIATE.
        if prepare_import is not None:
            prepare_import(con)
        # Серверная загрузка Kepler и импорт книги сами проверяют, что заменяют.
        trusted = write_guard is not None or prepare_import is not None
        before = rev
        settings_changed = any(r['kind'] == 'settings' for r in clean)
        if settings_changed:
            from srv.dairyplan_store import directory
            previous_entries = directory(con) or []
        for r in clean:
            rid, kind = r['id'], r['kind']
            old = con.execute('select * from rec where id = ?', (rid,)).fetchone()
            if old is not None and old['kind'] != kind:
                raise state.HttpError('Нельзя менять тип существующей записи (%s)' % rid, 400)
            if r['deleted'] and not r['replace']:
                rev, status = _delete_record(con, old, r, ep, rev, now, utc)
                saved.append({'id': rid, 'deleteStatus': status})
                continue
            receipt = _find_receipt(con, ep, r)
            if receipt is not None:
                saved.extend(_replay(con, r, receipt))
                continue
            if r['replace']:
                start, was = len(refused), rev
                rev = _replace_record(con, old, r, rev, now, utc, saved, refused)
                if len(refused) > start:
                    continue
                if rev != was:
                    replaced_ids.add(rid)
                    # Отмечаем саму ревизию замены в write_receipt независимо от наличия opId:
                    # префикс replace: не участвует в поиске повторов, но отличает замену от обычной правки.
                    con.execute('insert or ignore into write_receipt values (?,?,?,?,?,0,?,?,?)',
                                (ep, rid, 'replace:%d' % rev, _digest(kind, r['data'], True), '', '', rid, 'null'))
                    if kind == 'intake' and not r['deleted']:
                        replaced.append(r)
            else:
                rev = _upsert(con, old, r, rev, ep, now, utc, saved, trusted=trusted, seen_rev=expected_min_rev)
                _resurface_conflict(con, ep, r, saved[-1])
            _keep_receipt(con, ep, r, saved[-1])
        # Двойные ведомости ищем после всего пакета: конкурента могли удалить или перенести в нём же.
        for r in replaced:
            refused += [dict(id=r['id'], reason='same_day', baseRev=r['baseRev'], rev=dup['rev'], deleted=False,
                             record=rec_json(dup)) for dup in _same_day_intakes(con, r['id'], r['data'])]
        if refused:
            raise ConflictError('Замена не выполнена, ничего не изменено: расходятся записи (%d). Проверьте их и подтвердите заново.'
                                % len(refused), 'replace_conflict', refused)
        if rev != before:
            set_server_seq(con, rev)
        if rev != before and con.execute('SELECT 1 FROM dp_group LIMIT 1').fetchone():
            from srv.dairyplan_store import preserve_heads, sync_groups
            if settings_changed:
                sync_groups(con, rev, previous_entries)
            if settings_changed or any(r['kind'] == 'intake' for r in clean):
                preserve_heads(con, 0 if settings_changed else before, replaced=replaced_ids)
        for item in saved:
            if 'deleteStatus' in item:
                final = _record(con, item['id'])
                item.update(rev=final['rev'], deleted=final['deleted'], record=final)
        return {'rev': rev, 'dbId': did, 'epoch': ep, 'saved': saved}


def all_records(kind):
    with db_tx(write=False) as con:
        rows = con.execute('select * from rec where kind = ? and deleted = 0 order by rev', (kind,)).fetchall()
    return [rec_json(r) for r in rows]
