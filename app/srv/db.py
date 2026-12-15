# -*- coding: utf-8 -*-
"""Работа с SQLite, синхронизация, история версий и корзина."""
import contextlib
import datetime
import json
import os
import sqlite3
import uuid

from srv import state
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
        return {'dbId': did, 'epoch': ep, 'rev': head, 'records': [rec_json(r) for r in rows]}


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
        if old is not None:
            con.execute(
                'insert into history values (?,?,?,?,?,?,?)',
                (old['id'], old['rev'], old['data'], old['updated_at'], old['author'], old['deleted'], now),
            )
        rev = get_server_seq(con) + 1
        con.execute(
            'insert or replace into rec (id, kind, data, rev, updated_at, author, deleted) values (?,?,?,?,?,?,0)',
            (rid, kind, data_str, rev, now, next_author),
        )
        set_server_seq(con, rev)
        new_row = con.execute('select * from rec where id = ?', (rid,)).fetchone()
        return {'ok': True, 'rev': rev, 'record': rec_json(new_row)}


def push(records, expected_db_id=None, expected_epoch=None, max_records=None):
    """Сохранить записи. Побеждает последняя запись; прежняя версия уходит в history."""
    if not isinstance(records, list):
        raise state.HttpError('Поле records должно быть списком', 400)
    limit = state.MAX_RECORDS_PER_PUSH if max_records is None else max_records
    if limit and len(records) > limit:
        raise state.HttpError('Слишком много записей в одном пакете (макс. %d)' % limit, 413)
    clean = [validate_record(r) for r in records]
    saved = []
    now = datetime.datetime.now().isoformat(timespec='seconds')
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
            data_obj = r['data']
            # Tombstone не должен затирать прежние данные пустым {}, иначе корзина восстановит пустышку
            if r['deleted'] and not data_obj and old is not None:
                data_str = old['data']
            else:
                data_str = json.dumps(data_obj, ensure_ascii=False, allow_nan=False)
            if old is not None:
                if old['data'] == data_str and bool(old['deleted']) == r['deleted']:
                    saved.append({'id': rid, 'rev': old['rev']})
                    continue
                con.execute('insert into history values (?,?,?,?,?,?,?)',
                            (old['id'], old['rev'], old['data'], old['updated_at'], old['author'], old['deleted'], now))
            if kind == 'intake' and not r['deleted']:
                d_date = str(data_obj.get('date') or '')
                d_grp = str(data_obj.get('group') or '')
                if d_date and d_grp:
                    dup_rows = con.execute(
                        "select * from rec where kind = 'intake' and deleted = 0 and id != ? "
                        "and json_extract(data, '$.date') = ? and json_extract(data, '$.group') = ?",
                        (rid, d_date, d_grp),
                    ).fetchall()
                    for dup in dup_rows:
                        con.execute('insert into history values (?,?,?,?,?,?,?)',
                                    (dup['id'], dup['rev'], dup['data'], dup['updated_at'], dup['author'], dup['deleted'], now))
                        rev += 1
                        con.execute('update rec set deleted = 1, rev = ?, updated_at = ?, author = ? where id = ?',
                                    (rev, now, r['author'] or dup['author'] or '', dup['id']))
                        saved.append({'id': dup['id'], 'rev': rev})
            rev += 1
            con.execute('insert or replace into rec (id, kind, data, rev, updated_at, author, deleted) values (?,?,?,?,?,?,?)',
                        (rid, kind, data_str, rev, r['updatedAt'] or now, r['author'], 1 if r['deleted'] else 0))
            saved.append({'id': rid, 'rev': rev})
        set_server_seq(con, rev)
        return {'rev': rev, 'dbId': did, 'epoch': ep, 'saved': saved}


def all_records(kind):
    with db_tx(write=False) as con:
        rows = con.execute('select * from rec where kind = ? and deleted = 0 order by rev', (kind,)).fetchall()
    return [rec_json(r) for r in rows]
