# -*- coding: utf-8 -*-
"""Работа с SQLite, синхронизация, история версий и корзина."""
import contextlib
import datetime
import json
import os
import sqlite3
import sys
import uuid

from srv import merge, state
from srv.validator import validate_record


def db():
    con = sqlite3.connect(state.DB_PATH, timeout=15)
    con.row_factory = sqlite3.Row
    con.execute('PRAGMA busy_timeout = 15000')
    con.execute('PRAGMA synchronous = NORMAL')
    return con


@contextlib.contextmanager
def db_tx(write=False):
    con = sqlite3.connect(state.DB_PATH, timeout=15, isolation_level=None)
    con.row_factory = sqlite3.Row
    try:
        con.execute('PRAGMA busy_timeout = 15000')
        con.execute('PRAGMA synchronous = NORMAL')
        con.execute('BEGIN IMMEDIATE' if write else 'BEGIN')
        try:
            yield con
            if con.in_transaction:
                con.execute('COMMIT')
        except BaseException:
            if con.in_transaction:
                con.execute('ROLLBACK')
            raise
    finally:
        con.close()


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
        return con.execute('select 1 from rec limit 1').fetchone() is not None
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
        wal_con.execute('PRAGMA journal_mode = WAL')
        wal_con.execute('PRAGMA synchronous = NORMAL')
    finally:
        wal_con.close()
    with db_tx(write=True) as con:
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
        try:
            # Повтор ведомости «дата + группа» ищется при каждом сохранении — без индекса это полный перебор.
            con.execute('''
                create index if not exists rec_intake_day on rec(json_extract(data, '$.date'), json_extract(data, '$.group'))
                where kind = 'intake' and deleted = 0
            ''')
        except sqlite3.DatabaseError as e:
            print('Индекс ведомости не создан: %s' % e, file=sys.stderr, flush=True)
        con.execute('create table if not exists meta (k text primary key, v text)')
        if con.execute("select v from meta where k = 'db_id'").fetchone() is None:
            con.execute("insert into meta (k, v) values ('db_id', ?)", (uuid.uuid4().hex,))
        if con.execute("select v from meta where k = 'epoch'").fetchone() is None:
            con.execute("insert into meta (k, v) values ('epoch', '1')")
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
        return {'id': rid, 'versions': out}


def trash_records():
    with db_tx(write=False) as con:
        rows = con.execute('select * from rec where deleted = 1 order by rev desc limit 100').fetchall()
        return {'records': [rec_json(r) for r in rows]}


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
    row = con.execute('select data from history where id = ? and rev %s ? order by rev desc limit 1' % ('=' if r['baseRev'] else '<='),
                      (old['id'], rev)).fetchone()
    return json.loads(row['data']) if row is not None else None


def _already_applied(con, row, r, since_rev):
    """Страница могла закрыться, не дождавшись ответа, и прислать принятую правку ещё раз — уже после чужих изменений."""
    if r['updatedAt']:
        # Отметка времени ставится при каждом сохранении, поэтому узнаёт правку, даже если её слили с чужой.
        if row['rev'] > since_rev and row['updated_at'] == r['updatedAt'] and (row['author'] or '') == r['author']:
            return True
        return con.execute("select 1 from history where id = ? and rev > ? and updated_at = ? and coalesce(author, '') = ? limit 1",
                           (row['id'], since_rev, r['updatedAt'], r['author'])).fetchone() is not None
    if not since_rev:
        return False
    sent = json.dumps(r['data'], ensure_ascii=False, allow_nan=False)
    return con.execute('select 1 from history where id = ? and rev > ? and data = ? and deleted = 0 limit 1',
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
            return dict(r, base=x['data'])
    return r


def _ru_date(iso):
    return '.'.join(reversed(str(iso or '').split('-')))


def _kg(val):
    return '%s кг' % (('%g' % round(val, 1)).replace('.', ',')) if isinstance(val, (int, float)) else 'не внесён'


def _conflict_note(conflicts, data):
    c = conflicts[-1]
    return ('%s, %s: на другом устройстве раздача %s, остаток %s. С вашей правкой это не сходится, сохранены раздача %s и остаток %s — '
            'проверьте запись.' % (data.get('group'), _ru_date(data.get('date')), _kg(c['fed']).replace('внесён', 'внесена'), _kg(c['ref']),
                                   _kg(data.get('fed')).replace('внесён', 'внесена'), _kg(data.get('ref'))))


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
    out = dict(r['data'])
    linked = merge.FIELD_GROUPS.get(r['kind'], ())
    parts = list(linked) + [(k,) for k in merged if not any(k in g for g in linked)]
    for keys in parts:
        trial = {k: v for k, v in out.items() if k not in keys}
        trial.update({k: merged[k] for k in keys if k in merged})
        if trial != out and ok(trial):
            out = trial
    return out


def _merge_with_server(con, old, r, conflicts):
    """Если запись успели изменить после того, как её открыл клиент, объединить правки по полям."""
    if r['deleted'] or r['kind'] not in merge.MERGE_KINDS or (r['base'] is None and r['baseRev'] == old['rev']):
        return r['data']
    base = _base_data(con, old, r)
    if base is None:
        # Клиент не видел запись сервера. Для графика смен (id — сама дата) и настроек это обычное дело.
        if r['kind'] not in ('shift', 'settings') or r['baseRev'] or old['deleted']:
            return r['data']
        base = {}
    return _checked_merge(r, merge.merge_record(r['kind'], base, json.loads(old['data']), r['data'], conflicts))


def restore_record(rid, target_rev=None, author=''):
    if not isinstance(rid, str) or not state.ID_RE.match(rid):
        raise state.HttpError('Некорректный id записи', 400)
    if not isinstance(author, str) or len(author) > 200:
        raise state.HttpError('Некорректное имя автора', 400)
    now = datetime.datetime.now().isoformat(timespec='seconds')
    with state.LOCK, db_tx(write=True) as con:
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
        rev = get_server_seq(con)
        if kind == 'intake':
            # За сутки по группе бывает только одна запись: действующая уступает место восстановленной и уходит в корзину.
            for dup in _same_day_intakes(con, rid, json.loads(data_str)):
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
        new_row = con.execute('select * from rec where id = ?', (rid,)).fetchone()
        return {'ok': True, 'rev': rev, 'record': rec_json(new_row)}


def _saved_item(rid, rev, sent, stored_data):
    item = {'id': rid, 'rev': rev}
    if not sent['deleted'] and stored_data != sent['data']:
        item['data'] = stored_data
    return item


def push(records, expected_db_id=None, expected_epoch=None, max_records=None):
    """Сохранить записи. Правки одной записи с двух устройств объединяются по полям, прежняя версия уходит в history.

    Если сохранённое отличается от присланного, в ответе у записи есть data — клиент берёт её себе.
    """
    if not isinstance(records, list):
        raise state.HttpError('Поле records должно быть списком', 400)
    limit = state.MAX_RECORDS_PER_PUSH if max_records is None else max_records
    if limit and len(records) > limit:
        raise state.HttpError('Слишком много записей в одном пакете (макс. %d)' % limit, 413)
    clean = [validate_record(r) for r in records]
    saved = []
    now = datetime.datetime.now().isoformat(timespec='seconds')
    utc = _utc_now()
    with state.LOCK, db_tx(write=True) as con:
        did = db_id(con)
        ep = db_epoch(con)
        if expected_db_id and str(expected_db_id) != did:
            raise state.HttpError('База данных на сервере изменилась — обновите синхронизацию.', 409)
        if expected_epoch and str(expected_epoch) != str(ep):
            raise state.HttpError('База данных была восстановлена из копии — обновите синхронизацию.', 409)
        rev = get_server_seq(con)
        for r in clean:
            rid, kind = r['id'], r['kind']
            old = con.execute('select * from rec where id = ?', (rid,)).fetchone()
            if old is not None and old['kind'] != kind:
                raise state.HttpError('Нельзя менять тип существующей записи (%s)' % rid, 400)
            conflicts, note = [], ''
            live = None
            if kind == 'intake' and old is not None and old['deleted'] and not r['deleted']:
                live = max(_same_day_intakes(con, rid, r['data']), key=lambda x: x['rev'], default=None)
                was = json.loads(old['data'])
                if live is None and _same_day_intakes(con, rid, was):
                    note = ('%s: запись перенесена на %s, но за %s осталась запись, сведённая с другого устройства, — проверьте, '
                            'не посчитан ли корм дважды.' % (r['data'].get('group'), _ru_date(r['data'].get('date')), _ru_date(was.get('date'))))
            if r['sent'] and old is not None and not r['deleted'] and kind in merge.MERGE_KINDS:
                r = _lost_answer_base(con, [(old, r['baseRev'])] + ([(live, 0)] if live is not None else []), r)
            if old is not None and not r['deleted'] and kind in merge.MERGE_KINDS and _already_applied(con, old, r, r['baseRev']):
                saved.append({'id': rid, 'rev': old['rev'], 'deleted': True} if old['deleted']
                             else _saved_item(rid, old['rev'], r, json.loads(old['data'])))
                continue
            if live is not None:
                # Эту запись уже свели с другой за те же сутки: правка относится к той, что осталась.
                live_data = json.loads(live['data'])
                if _already_applied(con, live, r, 0):
                    joined = live_data
                else:
                    base = _base_data(con, old, r) or json.loads(old['data'])
                    joined = _checked_merge(r, merge.merge_record('intake', base, live_data, r['data'], conflicts))
                live_rev = live['rev']
                if joined != live_data:
                    _to_history(con, live, now)
                    rev += 1
                    live_rev = rev
                    con.execute('update rec set data = ?, rev = ?, updated_at = ?, author = ? where id = ?',
                                (json.dumps(joined, ensure_ascii=False, allow_nan=False), rev, r['updatedAt'] or utc, r['author'], live['id']))
                saved.append({'id': rid, 'rev': old['rev'], 'deleted': True})
                saved.append({'id': live['id'], 'rev': live_rev, 'data': joined})
                if conflicts:
                    saved[-1]['note'] = _conflict_note(conflicts, joined)
                continue
            data_obj = r['data'] if old is None else _merge_with_server(con, old, r, conflicts)
            # Tombstone не должен затирать прежние данные пустым {}, иначе корзина восстановит пустышку
            if r['deleted'] and not data_obj and old is not None:
                data_str = old['data']
            else:
                data_str = json.dumps(data_obj, ensure_ascii=False, allow_nan=False)
            if old is not None:
                if old['data'] == data_str and bool(old['deleted']) == r['deleted']:
                    saved.append(_saved_item(rid, old['rev'], r, data_obj))
                    continue
                _to_history(con, old, now)
            if kind == 'intake' and not r['deleted']:
                for dup in _same_day_intakes(con, rid, data_obj):
                    # Обе записи созданы независимо (телефон без связи и компьютер): не теряем то, что внёс другой.
                    base = r['base'] if old is None else None
                    data_obj = _checked_merge(r, merge.join_new_intake(base, json.loads(dup['data']), data_obj, conflicts))
                    data_str = json.dumps(data_obj, ensure_ascii=False, allow_nan=False)
                    _to_history(con, dup, now)
                    rev += 1
                    con.execute('update rec set deleted = 1, rev = ?, updated_at = ?, author = ? where id = ?',
                                (rev, utc, r['author'] or dup['author'] or '', dup['id']))
                    saved.append({'id': dup['id'], 'rev': rev, 'deleted': True})
            rev += 1
            con.execute('insert or replace into rec (id, kind, data, rev, updated_at, author, deleted) values (?,?,?,?,?,?,?)',
                        (rid, kind, data_str, rev, r['updatedAt'] or utc, r['author'], 1 if r['deleted'] else 0))
            saved.append(_saved_item(rid, rev, r, data_obj))
            if conflicts or note:
                saved[-1]['note'] = _conflict_note(conflicts, data_obj) if conflicts else note
        set_server_seq(con, rev)
        return {'rev': rev, 'dbId': did, 'epoch': ep, 'saved': saved}


def all_records(kind):
    with db_tx(write=False) as con:
        rows = con.execute('select * from rec where kind = ? and deleted = 0 order by rev', (kind,)).fetchall()
    return [rec_json(r) for r in rows]
