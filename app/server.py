# -*- coding: utf-8 -*-
"""
«Анализ кормления» — сервер общей базы для фермы.

Раздаёт страницу приложения и хранит записи всех устройств в одном файле SQLite.
Нужен только Python 3.8+; сторонние библиотеки не требуются (для выгрузки в Excel
используется xlsxwriter из папки vendor и генератор build_journal.py).

Запуск:
    python server.py                      # порт 8090 (если занят — следующий свободный из списка)
    python server.py --port 9000
    python server.py --import "Журнал просевов TMR 1.1.xlsx"   # разово загрузить историю из книги Excel

Настройки — в config.json рядом (образец: config.example.json).
"""
import base64
import contextlib
import ctypes
import datetime
import hashlib
import ipaddress
import json
import math
import mimetypes
import os
import re
import shutil
import socket
import sqlite3
import sys
import tempfile
import threading
import time
import traceback
import urllib.parse
import urllib.request
import uuid
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

VERSION = '1.5'
SCHEMA_VERSION = 1
FROZEN = bool(getattr(sys, 'frozen', False))
ROOT = os.path.dirname(os.path.abspath(sys.executable if FROZEN else __file__))
BUNDLE = os.path.normpath(getattr(sys, '_MEIPASS', ROOT)) if FROZEN else ROOT
STATIC = os.path.normpath(os.path.join(BUNDLE, 'static'))
DATA = os.environ.get('TMR_DATA_DIR') or os.path.join(ROOT, 'data')
DB_PATH = os.path.join(DATA, 'tmr.sqlite')
MAX_BODY = 8 * 1024 * 1024
MAX_RECORDS_PER_PUSH = 2000
SOCKET_TIMEOUT = 60
LOCK = threading.Lock()
EXPORT_LOCK = threading.Lock()
NET_LOCK = threading.Lock()
NET_REFRESH_TS = 0.0
CONFIG_ERROR = None
NO_CONSOLE = False
LOG_PATH = None
NET_INFO = {'port': None, 'addrs': [], 'vpn': False}
VALID_KINDS = ('session', 'intake', 'manure', 'dm', 'settings')
ID_RE = re.compile(r'^[A-Za-z0-9._-]{1,80}$')
DATE_RE = re.compile(r'^\d{4}-\d{2}-\d{2}$')
BACKUP_NAME_RE = re.compile(r'^tmr-\d{8}\.sqlite$')
CSP_HTML = (
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'"
)


class HttpError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status

for extra in (os.path.join(BUNDLE, 'vendor'), BUNDLE, ROOT, os.path.dirname(ROOT)):
    if extra not in sys.path:
        sys.path.append(extra)


def load_config():
    global CONFIG_ERROR
    CONFIG_ERROR = None
    cfg = {'port': 8090, 'telegram': {}}
    path = os.path.join(ROOT, 'config.json')
    if os.path.exists(path):
        try:
            with open(path, encoding='utf-8-sig') as f:
                user = json.load(f)
            if not isinstance(user, dict):
                raise ValueError('корень config.json должен быть объектом {...}')
            cfg.update({k: v for k, v in user.items() if k != 'telegram'})
            if isinstance(user.get('telegram'), dict):
                cfg['telegram'].update(user['telegram'])
        except (OSError, ValueError) as e:
            CONFIG_ERROR = str(e)
    return cfg


CONFIG = load_config()


# ---------------------------------------------------------------- база
def db():
    con = sqlite3.connect(DB_PATH, timeout=15)
    con.row_factory = sqlite3.Row
    con.execute('PRAGMA busy_timeout = 15000')
    return con


@contextlib.contextmanager
def db_tx(write=False):
    con = sqlite3.connect(DB_PATH, timeout=15, isolation_level=None)
    con.row_factory = sqlite3.Row
    try:
        con.execute('PRAGMA busy_timeout = 15000')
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
    if not os.path.exists(DB_PATH):
        return False
    con = sqlite3.connect(DB_PATH, timeout=15)
    try:
        ver = con.execute('PRAGMA user_version').fetchone()[0]
        if ver >= SCHEMA_VERSION:
            return False
        has_rec = con.execute("select 1 from sqlite_master where type='table' and name='rec'").fetchone()
        if not has_rec:
            return False
        return con.execute('select 1 from rec limit 1').fetchone() is not None
    finally:
        con.close()


def init_db():
    os.makedirs(DATA, exist_ok=True)
    if _db_needs_migration():
        backup_db(prefix='tmr-premigrate', force=True)
    with db_tx(write=True) as con:
        con.execute('''
            create table if not exists rec (
                id text primary key, kind text not null, data text not null,
                rev integer not null, updated_at text, author text, deleted integer not null default 0)
        ''')
        con.execute('create index if not exists rec_rev on rec(rev)')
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
        if ver < SCHEMA_VERSION:
            con.execute('PRAGMA user_version = %d' % SCHEMA_VERSION)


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


def backup_db(prefix='tmr', force=False):
    """Атомарная копия базы с проверкой целостности. Суточные копии ротируются (30 шт.)."""
    if not os.path.exists(DB_PATH):
        return None
    bdir = os.path.join(DATA, 'backup')
    os.makedirs(bdir, exist_ok=True)
    if prefix == 'tmr' and not force:
        target = os.path.join(bdir, 'tmr-%s.sqlite' % datetime.date.today().strftime('%Y%m%d'))
        need_write = not os.path.exists(target)
    else:
        stamp = datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
        target = os.path.join(bdir, '%s-%s.sqlite' % (prefix, stamp))
        idx = 1
        while os.path.exists(target):
            target = os.path.join(bdir, '%s-%s-%d.sqlite' % (prefix, stamp, idx))
            idx += 1
        need_write = True
    if need_write:
        tmp_target = '%s.tmp.%d.%d' % (target, os.getpid(), threading.get_ident())
        src = None
        dst = None
        try:
            src = sqlite3.connect(DB_PATH, timeout=15)
            dst = sqlite3.connect(tmp_target, timeout=15)
            src.backup(dst)
            chk = dst.execute('PRAGMA integrity_check').fetchone()
            if not chk or chk[0] != 'ok':
                raise RuntimeError('Ошибка проверки целостности копии: %s' % (chk[0] if chk else 'пусто'))
            dst.close()
            dst = None
            src.close()
            src = None
            os.replace(tmp_target, target)
        except Exception:
            if dst is not None:
                try:
                    dst.close()
                except Exception:
                    pass
            if src is not None:
                try:
                    src.close()
                except Exception:
                    pass
            if os.path.exists(tmp_target):
                try:
                    os.remove(tmp_target)
                except OSError:
                    pass
            raise
    if prefix == 'tmr' and not force:
        daily = sorted(f for f in os.listdir(bdir) if BACKUP_NAME_RE.match(f))
        for old in daily[:-30]:
            try:
                os.remove(os.path.join(bdir, old))
            except OSError:
                pass
    return target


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
    if not isinstance(rid, str) or not ID_RE.match(rid):
        raise HttpError('Некорректный id записи', 400)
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
    if not isinstance(rid, str) or not ID_RE.match(rid):
        raise HttpError('Некорректный id записи', 400)
    if not isinstance(author, str) or len(author) > 200:
        raise HttpError('Некорректное имя автора', 400)
    now = datetime.datetime.now().isoformat(timespec='seconds')
    with LOCK, db_tx(write=True) as con:
        old = con.execute('select * from rec where id = ?', (rid,)).fetchone()
        if target_rev is not None:
            h = con.execute('select * from history where id = ? and rev = ?', (rid, target_rev)).fetchone()
            if h is None:
                raise HttpError('Версия не найдена', 404)
            kind = old['kind'] if old is not None else 'session'
            data_str = h['data']
            next_author = author or (h['author'] or '')
        else:
            if old is None or not old['deleted']:
                raise HttpError('Удалённая запись не найдена', 404)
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


def _is_num(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)


def _check_iso_date(val, label='дата'):
    if not isinstance(val, str) or not DATE_RE.match(val):
        raise HttpError('Некорректная %s: %r' % (label, val), 422)
    try:
        datetime.date.fromisoformat(val)
    except ValueError:
        raise HttpError('Некорректная %s: %r' % (label, val), 422)


def _check_num(val, label, lo=None, hi=None, gt=None, integer=False):
    if val is None:
        return
    if not _is_num(val):
        raise HttpError('Поле «%s» должно быть числом' % label, 422)
    if integer and int(val) != val:
        raise HttpError('Поле «%s» должно быть целым числом' % label, 422)
    if gt is not None and val <= gt:
        raise HttpError('Поле «%s» должно быть больше %s' % (label, gt), 422)
    if lo is not None and val < lo:
        raise HttpError('Поле «%s» не может быть меньше %s' % (label, lo), 422)
    if hi is not None and val > hi:
        raise HttpError('Поле «%s» не может быть больше %s' % (label, hi), 422)


def validate_record(r):
    if not isinstance(r, dict):
        raise HttpError('Каждая запись должна быть JSON-объектом', 400)
    rid = r.get('id')
    kind = r.get('kind')
    if not isinstance(rid, str) or not ID_RE.match(rid):
        raise HttpError('Некорректный id записи', 400)
    if not isinstance(kind, str) or kind not in VALID_KINDS:
        raise HttpError('Некорректный тип записи: %r' % (kind,), 400)
    if kind == 'settings' and rid != 'settings':
        raise HttpError('Некорректный id настроек', 400)
    if rid == 'settings' and kind != 'settings':
        raise HttpError('Зарезервированный id: settings', 400)
    data = r.get('data')
    if data is None:
        data = {}
    if not isinstance(data, dict):
        raise HttpError('Поле data должно быть объектом', 400)
    deleted = bool(r.get('deleted'))
    author = r.get('author')
    if author is not None and (not isinstance(author, str) or len(author) > 200):
        raise HttpError('Некорректное поле author', 400)
    updated_at = r.get('updatedAt')
    if updated_at is not None and (not isinstance(updated_at, str) or len(updated_at) > 64):
        raise HttpError('Некорректное поле updatedAt', 400)
    if not deleted:
        if kind == 'session':
            if data.get('date') not in (None, ''):
                _check_iso_date(data['date'])
            _check_num(data.get('loadNo'), 'loadNo', lo=1, hi=1000, integer=True)
            _check_num(data.get('dm'), 'dm', lo=0, hi=100)
            _check_num(data.get('ndf'), 'ndf', lo=0, hi=100)
            _check_num(data.get('mixmin'), 'mixmin', lo=0, hi=10000)
            _check_num(data.get('loadkg'), 'loadkg', lo=0, hi=1000000)
            samples = data.get('samples')
            if samples is not None:
                if not isinstance(samples, list) or len(samples) > 500:
                    raise HttpError('Некорректный список проб', 422)
                for smp in samples:
                    if not isinstance(smp, dict):
                        raise HttpError('Каждая проба должна быть объектом', 422)
                    w = smp.get('w')
                    if w is not None:
                        if not isinstance(w, list) or len(w) != 4:
                            raise HttpError('В пробе должно быть 4 массы сит', 422)
                        for x in w:
                            _check_num(x, 'масса на сите', lo=0, hi=100000)
                    _check_num(smp.get('point'), 'point', lo=0, hi=1000)
                    _check_num(smp.get('hours'), 'hours', lo=0, hi=1000)
                    _check_num(smp.get('refpct'), 'refpct', lo=0, hi=100)
        elif kind == 'intake':
            if data.get('date') not in (None, ''):
                _check_iso_date(data['date'])
            _check_num(data.get('heads'), 'heads', gt=0, hi=1000000, integer=True)
            _check_num(data.get('fed'), 'fed', gt=0, hi=100000000)
            _check_num(data.get('dm'), 'dm', gt=0, hi=100)
            _check_num(data.get('ref'), 'ref', lo=0, hi=100000000)
            _check_num(data.get('refdm'), 'refdm', gt=0, hi=100)
        elif kind == 'manure':
            if data.get('date') not in (None, ''):
                _check_iso_date(data['date'])
            w = data.get('w')
            if w is not None:
                if not isinstance(w, list) or len(w) != 3:
                    raise HttpError('В промывке должно быть 3 массы сит', 422)
                for x in w:
                    _check_num(x, 'масса навоза', lo=0, hi=100000)
            _check_num(data.get('starch'), 'starch', lo=0, hi=100)
            _check_num(data.get('cows'), 'cows', gt=0, hi=100000, integer=True)
        elif kind == 'dm':
            if data.get('date') not in (None, ''):
                _check_iso_date(data['date'])
            method = data.get('method')
            if method not in (None, '', 'dry', 'direct'):
                raise HttpError('Некорректный способ замера СВ', 422)
            storage = data.get('storage')
            if storage not in (None, '', 'bunker', 'bag', 'balage'):
                raise HttpError('Некорректный тип хранения корма', 422)
            _check_num(data.get('dm'), 'dm', gt=0, hi=100)
            _check_num(data.get('rationDm'), 'rationDm', gt=0, hi=100)
            _check_num(data.get('batchKg'), 'batchKg', gt=0, hi=1000000)
            reps = data.get('reps')
            if reps is not None:
                if not isinstance(reps, list) or len(reps) > 10:
                    raise HttpError('Некорректный список повторностей СВ', 422)
                for rep in reps:
                    if not isinstance(rep, dict):
                        raise HttpError('Каждая повторность СВ должна быть объектом', 422)
                    _check_num(rep.get('tare'), 'тара', lo=0, hi=100000)
                    _check_num(rep.get('wet'), 'сырая масса', lo=0, hi=100000)
                    _check_num(rep.get('dry'), 'сухая масса', lo=0, hi=100000)
            tags = data.get('tags')
            if tags is not None and not isinstance(tags, dict):
                raise HttpError('Поле tags должно быть объектом', 422)
        elif kind == 'settings':
            for lk in ('groups', 'mixers', 'opers', 'users'):
                lv = data.get(lk)
                if lv is not None:
                    if not isinstance(lv, list) or len(lv) > 500 or any(not isinstance(it, str) for it in lv):
                        raise HttpError('Список «%s» должен состоять из строк' % lk, 422)
            feeds = data.get('feeds')
            if feeds is not None:
                if not isinstance(feeds, list) or len(feeds) > 200:
                    raise HttpError('Некорректный список основных кормов', 422)
                for f in feeds:
                    if not isinstance(f, dict) or not isinstance(f.get('name'), str):
                        raise HttpError('Каждый корм в списке feeds должен быть объектом с полем name', 422)
                    _check_num(f.get('rationDm'), 'rationDm', gt=0, hi=100)
                    _check_num(f.get('minDm'), 'minDm', gt=0, hi=100)
                    _check_num(f.get('maxDm'), 'maxDm', gt=0, hi=100)
    return {
        'id': rid,
        'kind': kind,
        'data': data,
        'deleted': deleted,
        'author': author or '',
        'updatedAt': updated_at or '',
    }


def push(records, expected_db_id=None, expected_epoch=None):
    """Сохранить записи. Побеждает последняя запись; прежняя версия уходит в history."""
    if not isinstance(records, list):
        raise HttpError('Поле records должно быть списком', 400)
    if len(records) > MAX_RECORDS_PER_PUSH:
        raise HttpError('Слишком много записей в одном пакете (макс. %d)' % MAX_RECORDS_PER_PUSH, 413)
    clean = [validate_record(r) for r in records]
    saved = []
    now = datetime.datetime.now().isoformat(timespec='seconds')
    with LOCK, db_tx(write=True) as con:
        did = db_id(con)
        ep = db_epoch(con)
        if expected_db_id and str(expected_db_id) != did:
            raise HttpError('База данных на сервере изменилась — обновите синхронизацию.', 409)
        if expected_epoch and str(expected_epoch) != str(ep):
            raise HttpError('База данных была восстановлена из копии — обновите синхронизацию.', 409)
        rev = get_server_seq(con)
        for r in clean:
            rid, kind = r['id'], r['kind']
            old = con.execute('select * from rec where id = ?', (rid,)).fetchone()
            if old is not None and old['kind'] != kind:
                raise HttpError('Нельзя менять тип существующей записи (%s)' % rid, 400)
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


# ---------------------------------------------------------------- выгрузка в Excel
# отметки «что видно на ситах»: ключи как в static/core.js (MARKS)
MARKS = [('grainWhole', 'целое зерно'), ('grainCracked', 'дроблёное зерно'), ('longFiber', 'длинное волокно'),
         ('mucin', 'слизь'), ('gas', 'пузырьки газа')]
DM_TAGS = [('rain', 'после дождя / снега'), ('layer', 'новый слой / срез'),
           ('heating', 'греется край'), ('newPit', 'новая яма / рукав')]
DM_STORAGE_TO_RU = {'bunker': 'Траншея / курган', 'bag': 'Рукав', 'balage': 'Рулоны в плёнке'}
DM_STORAGE_FROM_RU = {v.lower(): k for k, v in DM_STORAGE_TO_RU.items()}

PARAM_ORDER = ['cvTarget', 'cvLimit', 'nMin', 'nRec', 'sortThr', 'pefMin', 'pefMax', 'peMin', 'peMax',
               'wMin', 'wMax', 'topMax', 'dmMin', 'd0', 'd1', 'd2', 'd3', 'refMin', 'refMax']


def as_date(iso):
    if not isinstance(iso, str) or not DATE_RE.match(iso):
        raise HttpError('Некорректная дата: %s' % iso, 422)
    try:
        return datetime.date.fromisoformat(iso)
    except ValueError:
        raise HttpError('Некорректная дата: %s' % iso, 422)


def export_source():
    """Перевести записи приложения в структуру, из которой build_journal собирает книгу."""
    import build_journal as bj
    sessions = sorted((r['data'] for r in all_records('session')),
                      key=lambda d: (d.get('date') or '', d.get('createdAt') or ''))
    journal, row = {}, bj.J0
    session_keys = set()
    for s in sessions:
        if not s.get('date') or not s.get('group'):
            continue
        first = True
        sdate = as_date(s['date'])
        load_no = s.get('loadNo') or 1
        s_kind = s.get('kind') or 'TMR'
        for smp in s.get('samples') or []:
            w = smp.get('w') or []
            if len(w) != 4 or any(not _is_num(x) or x < 0 for x in w) or sum(w) <= 0:
                continue
            t_label = bj.T_REF if smp.get('type') == 'ref' else (bj.T_TMR if s_kind == 'TMR' else s_kind)
            tcode = (1 if t_label in (bj.T_TMR, bj.T_REF)
                     else (2 if t_label == bj.T_CS
                           else (3 if t_label == bj.T_HL
                                 else (4 if t_label == getattr(bj, 'T_ST', 'Дроблёная солома') else None))))
            if tcode is None:
                continue
            d = {'date': sdate, 'group': s['group'],
                 'type': t_label,
                 'g19': w[0], 'g8': w[1], 'g4': w[2], 'gpan': w[3]}
            if load_no not in (None, '', 1):
                d['load'] = load_no
            for src_key, dst_key in (('point', 'point'), ('hours', 'hours'), ('refpct', 'refpct')):
                if _is_num(smp.get(src_key)):
                    d[dst_key] = smp[src_key]
            if first:
                for k in ('mixer', 'oper', 'dm', 'ndf', 'mixmin', 'loadkg', 'comment'):
                    if s.get(k) not in (None, ''):
                        d[k] = s[k]
                first = False
            journal[row] = d
            session_keys.add((sdate, s['group'], load_no, tcode))
            row += 1
    if row - bj.J0 > bj.N_ROWS:
        raise HttpError('В истории %d проб, а книга Excel вмещает %d.' % (row - bj.J0, bj.N_ROWS), 422)
    if len(session_keys) > bj.N_SESS:
        raise HttpError('В истории %d замесов, а книга Excel вмещает %d.' % (len(session_keys), bj.N_SESS), 422)
    intake, row = {}, bj.I0
    for d in sorted((r['data'] for r in all_records('intake')), key=lambda d: (d.get('date') or '', d.get('group') or '')):
        if not d.get('date') or not d.get('group'):
            continue
        out = {'date': as_date(d['date']), 'group': d['group']}
        for k in ('heads', 'fed', 'dm', 'ref', 'refdm', 'comment'):
            if d.get(k) not in (None, ''):
                out[k] = d[k]
        intake[row] = out
        row += 1
    if row - bj.I0 > bj.N_INT:
        raise HttpError('Строк потребления %d, а книга Excel вмещает %d.' % (row - bj.I0, bj.N_INT), 422)
    manure, row = {}, bj.M0
    for d in sorted((r['data'] for r in all_records('manure')), key=lambda d: (d.get('date') or '', d.get('group') or '')):
        w = d.get('w') or []
        if not d.get('date') or not d.get('group') or len(w) != 3 or any(not _is_num(x) or x < 0 for x in w) or sum(w) <= 0:
            continue
        out = {'date': as_date(d['date']), 'group': d['group'], 'top': w[0], 'mid': w[1], 'bot': w[2]}
        marks = [label for key, label in MARKS if (d.get('marks') or {}).get(key)]
        if marks:
            out['marks'] = ', '.join(marks)
        for k in ('starch', 'cows', 'comment'):
            if d.get(k) not in (None, ''):
                out[k] = d[k]
        manure[row] = out
        row += 1
    if row - bj.M0 > bj.N_MAN:
        raise HttpError('Промывок %d, а книга Excel вмещает %d.' % (row - bj.M0, bj.N_MAN), 422)
    dm_rows, row = {}, bj.DM0
    for d in sorted((r['data'] for r in all_records('dm')), key=lambda d: (d.get('date') or '', d.get('feed') or '')):
        if not d.get('date') or not d.get('feed'):
            continue
        method = 'direct' if d.get('method') == 'direct' else 'dry'
        valid_reps = []
        if method == 'dry':
            for rep in d.get('reps') or []:
                t = rep.get('tare') if _is_num(rep.get('tare')) else 0
                w_val, dry_val = rep.get('wet'), rep.get('dry')
                if _is_num(w_val) and _is_num(dry_val) and w_val > t and dry_val > t and dry_val <= w_val:
                    valid_reps.append((t, w_val, dry_val, (dry_val - t) / (w_val - t) * 100.0))
            if not valid_reps:
                continue
        else:
            if not (_is_num(d.get('dm')) and 0 < d['dm'] <= 100):
                continue
        out = {
            'date': as_date(d['date']),
            'feed': d['feed'],
            'crop': d.get('crop') or 'Кукурузный силос',
            'storage': '' if d.get('crop') in ('Готовый TMR', 'Дроблёная солома') else DM_STORAGE_TO_RU.get(d.get('storage') or 'bunker', 'Траншея / курган'),
            'method': 'Готовый %' if method == 'direct' else ('Сушка (%d повт.)' % len(valid_reps) if len(valid_reps) > 1 else 'Сушка'),
        }
        if method == 'dry' and len(valid_reps) == 1:
            t, w_val, dry_val, _ = valid_reps[0]
            if t:
                out['tare'] = t
            out['wet'] = w_val
            out['dry'] = dry_val
        elif method == 'dry':
            out['direct_dm'] = round(sum(x[3] for x in valid_reps) / len(valid_reps), 2)
        else:
            out['direct_dm'] = d['dm']
        if _is_num(d.get('rationDm')):
            out['ration_dm'] = d['rationDm']
        if _is_num(d.get('batchKg')):
            out['batch_kg'] = d['batchKg']
        if d.get('applied'):
            out['applied'] = 'Да'
        t_labels = [label for key, label in DM_TAGS if (d.get('tags') or {}).get(key)]
        if t_labels:
            out['tags'] = ', '.join(t_labels)
        if d.get('comment') not in (None, ''):
            out['comment'] = d['comment']
        dm_rows[row] = out
        row += 1
    if row - bj.DM0 > bj.N_DM:
        raise HttpError('Замеров СВ %d, а книга Excel вмещает %d.' % (row - bj.DM0, bj.N_DM), 422)
    src = {'journal': journal, 'intake': intake, 'manure': manure, 'dm': dm_rows}
    st = next((r['data'] for r in all_records('settings')), None)
    if st and st.get('m'):
        m = st['m']
        src['manure_norms'] = [m.get('topMax', 10), m.get('midMax', 20), m.get('botMin', 50), m.get('starchMax', 3)]
    if st and st.get('dm'):
        dm_cfg = st['dm']
        src['dm_adj_thr'] = dm_cfg.get('adjThr', 2)
    if st:
        p = dict(st.get('p') or {})
        for i, v in enumerate(p.get('d') or []):
            p['d%d' % i] = v
        src['params'] = [p.get(k) for k in PARAM_ORDER]
        src['groups'], src['mixers'], src['opers'] = list(st.get('groups') or []), list(st.get('mixers') or []), list(st.get('opers') or [])
        src['normset'] = st.get('activeNorm')
        own = (st.get('normSets') or {}).get('TMR — свои нормы')
        if own:
            src['own_norms'] = own
    # Preflight ёмкости справочников книги Excel (чтобы группы/миксеры/операторы не обрезались молча)
    all_g = list(src.get('groups') or [])
    all_m = list(src.get('mixers') or [])
    all_o = list(src.get('opers') or [])
    for d in list(journal.values()) + list(intake.values()) + list(manure.values()):
        if d.get('group') and d['group'] not in all_g:
            all_g.append(d['group'])
        if d.get('mixer') and d['mixer'] not in all_m:
            all_m.append(d['mixer'])
        if d.get('oper') and d['oper'] not in all_o:
            all_o.append(d['oper'])
    if len(all_g) > bj.N_GROUPS:
        raise HttpError('В базе %d групп, а книга Excel вмещает %d.' % (len(all_g), bj.N_GROUPS), 422)
    if len(all_m) > bj.N_MIXERS:
        raise HttpError('В базе %d миксеров, а книга Excel вмещает %d.' % (len(all_m), bj.N_MIXERS), 422)
    if len(all_o) > bj.N_OPERS:
        raise HttpError('В базе %d операторов, а книга Excel вмещает %d.' % (len(all_o), bj.N_OPERS), 422)
    return src


def export_xlsx():
    import build_journal as bj
    with EXPORT_LOCK:
        src = export_source()
        fd, path = tempfile.mkstemp(suffix='.xlsx')
        os.close(fd)
        try:
            bj.build(path, False, src)
            with open(path, 'rb') as f:
                return f.read()
        finally:
            if os.path.exists(path):
                os.remove(path)


# ---------------------------------------------------------------- импорт из книги Excel
def _import_id(prefix, *parts):
    raw = '|'.join([prefix] + [str(p) for p in parts])
    return hashlib.sha256(raw.encode('utf-8')).hexdigest()[:32]


def import_book(path, force=False):
    import build_journal as bj
    existing_sessions = all_records('session')
    existing_intakes = all_records('intake')
    existing_manures = all_records('manure')
    existing_dms = all_records('dm')
    if existing_sessions and not force:
        sys.exit('В базе уже есть замесы. Чтобы всё равно загрузить книгу, добавьте --force.')
    if existing_sessions or existing_intakes or existing_manures or existing_dms:
        backup_db(prefix='tmr-preimport', force=True)
    try:
        src = bj.read_source(path)
    except ModuleNotFoundError as e:
        if 'openpyxl' in str(e):
            sys.exit('Для импорта из Excel нужен модуль openpyxl.')
        raise
    now = datetime.datetime.now().isoformat(timespec='seconds')
    sess_by_key = {}
    for r in existing_sessions:
        d = r['data']
        k = (d.get('date') or '', d.get('group') or '', int(d.get('loadNo') or 1), d.get('kind') or 'TMR')
        sess_by_key.setdefault(k, r)
    int_by_key = {(r['data'].get('date') or '', r['data'].get('group') or ''): r for r in existing_intakes}
    man_by_key = {(r['data'].get('date') or '', r['data'].get('group') or ''): r for r in existing_manures}
    dm_by_key = {(r['data'].get('date') or '', r['data'].get('feed') or ''): r for r in existing_dms}

    sessions, order = {}, []
    for r in sorted(src['journal']):
        d = src['journal'][r]
        w = [d.get(k) for k in ('g19', 'g8', 'g4', 'gpan')]
        if not d.get('date') or not d.get('group') or not d.get('type'):
            continue
        iso_date = d['date'].isoformat()
        kind = 'TMR' if d['type'] in (bj.T_TMR, bj.T_REF) else d['type']
        load_no = int(d.get('load') or 1)
        key = (iso_date, d['group'], load_no, kind)
        if key not in sessions:
            prev_rec = sess_by_key.get(key)
            created_at = (prev_rec['data'].get('createdAt') if prev_rec else None) or (iso_date + 'T00:00:00')
            sessions[key] = {'date': iso_date, 'group': d['group'], 'loadNo': load_no, 'kind': kind,
                             'samples': [], 'createdAt': created_at}
            order.append(key)
        s = sessions[key]
        for k in ('mixer', 'oper', 'dm', 'ndf', 'mixmin', 'loadkg', 'comment'):
            if d.get(k) not in (None, '') and k not in s:
                s[k] = d[k]
        s['samples'].append({'type': 'ref' if d['type'] == bj.T_REF else 'fresh', 'point': d.get('point'), 'w': w,
                             'hours': d.get('hours'), 'refpct': d.get('refpct')})
    recs = []
    for k in order:
        rid = sess_by_key[k]['id'] if k in sess_by_key else _import_id('session', *k)
        recs.append({'id': rid, 'kind': 'session', 'data': sessions[k], 'updatedAt': now, 'author': 'импорт из Excel'})
    seen_int = set()
    for r in sorted(src['intake']):
        d = dict(src['intake'][r])
        if not d.get('date') or not d.get('group'):
            continue
        d['date'] = d['date'].isoformat()
        ik = (d['date'], d['group'])
        if ik in seen_int:
            continue
        seen_int.add(ik)
        rid = int_by_key[ik]['id'] if ik in int_by_key else _import_id('intake', *ik)
        recs.append({'id': rid, 'kind': 'intake', 'data': d, 'updatedAt': now, 'author': 'импорт из Excel'})
    n_manure = 0
    seen_man = set()
    for r in sorted(src.get('manure', {})):
        d = src['manure'][r]
        w = [d.get('top'), d.get('mid'), d.get('bot')]
        if not d.get('date') or not d.get('group'):
            continue
        iso_date = d['date'].isoformat()
        mk = (iso_date, d['group'])
        if mk in seen_man:
            continue
        seen_man.add(mk)
        text = str(d.get('marks') or '').lower()
        rec = {'date': iso_date, 'group': d['group'], 'w': w,
               'marks': {key: True for key, label in MARKS if label in text}}
        for k in ('starch', 'cows', 'comment'):
            if d.get(k) not in (None, ''):
                rec[k] = d[k]
        rid = man_by_key[mk]['id'] if mk in man_by_key else _import_id('manure', *mk)
        recs.append({'id': rid, 'kind': 'manure', 'data': rec, 'updatedAt': now, 'author': 'импорт из Excel'})
        n_manure += 1
    n_dm = 0
    seen_dm = set()
    for r in sorted(src.get('dm', {})):
        d = src['dm'][r]
        if not d.get('date') or not d.get('feed'):
            continue
        iso_date = d['date'].isoformat()
        dk = (iso_date, str(d['feed']))
        if dk in seen_dm:
            continue
        seen_dm.add(dk)
        crop = str(d.get('crop') or 'Кукурузный силос')
        feed_str = str(d['feed']).strip()
        if crop == 'Готовый TMR':
            st_code = ''
            grp = ''
            for pref in ('TMR · ', 'TMR — ', 'TMR - '):
                if feed_str.startswith(pref):
                    grp = feed_str[len(pref):].strip()
                    break
        elif crop == 'Дроблёная солома':
            raw_st = str(d.get('storage') or '').strip().lower()
            st_code = DM_STORAGE_FROM_RU.get(raw_st, '') if raw_st else ''
            grp = ''
        else:
            st_code = DM_STORAGE_FROM_RU.get(str(d.get('storage') or '').strip().lower(), 'bunker')
            grp = ''
        rec = {'date': iso_date, 'feed': feed_str, 'crop': crop, 'storage': st_code}
        if grp:
            rec['group'] = grp
        has_weights = _is_num(d.get('wet')) and _is_num(d.get('dry'))
        if has_weights:
            t_val = d['tare'] if _is_num(d.get('tare')) else 0
            rec['method'] = 'dry'
            rec['reps'] = [{'tare': t_val, 'wet': d['wet'], 'dry': d['dry']}]
            if d['wet'] > t_val and d['dry'] > t_val and d['dry'] <= d['wet']:
                rec['dm'] = round((d['dry'] - t_val) / (d['wet'] - t_val) * 100.0, 2)
        elif _is_num(d.get('direct_dm')):
            rec['method'] = 'direct'
            rec['dm'] = d['direct_dm']
        else:
            continue
        if _is_num(d.get('ration_dm')):
            rec['rationDm'] = d['ration_dm']
        if _is_num(d.get('batch_kg')):
            rec['batchKg'] = d['batch_kg']
        if str(d.get('applied') or '').strip().lower() in ('да', 'yes', 'true', '1'):
            rec['applied'] = True
        text = str(d.get('tags') or '').lower()
        tags_map = {key: True for key, label in DM_TAGS if label in text}
        if tags_map:
            rec['tags'] = tags_map
        if d.get('comment') not in (None, ''):
            rec['comment'] = str(d['comment'])
        rid = dm_by_key[dk]['id'] if dk in dm_by_key else _import_id('dm', *dk)
        recs.append({'id': rid, 'kind': 'dm', 'data': rec, 'updatedAt': now, 'author': 'импорт из Excel'})
        n_dm += 1
    if not next((r for r in all_records('settings')), None):
        st = {'groups': src.get('groups') or [], 'mixers': [str(x) for x in src.get('mixers') or []],
              'opers': [str(x) for x in src.get('opers') or []]}
        if src.get('normset'):
            st['activeNorm'] = str(src['normset'])
        own = src.get('own_norms')
        if isinstance(own, (list, tuple)) and len(own) == 8:
            st['normSets'] = {'TMR — свои нормы': [x if isinstance(x, (int, float)) else None for x in own]}
        raw_p = src.get('params') or []
        if raw_p:
            p = {}
            d_arr = []
            for idx, key in enumerate(PARAM_ORDER):
                val = raw_p[idx] if idx < len(raw_p) else None
                if key.startswith('d') and key[1:].isdigit():
                    d_arr.append(val)
                elif isinstance(val, (int, float)):
                    p[key] = val
            if len(d_arr) == 4 and all(isinstance(x, (int, float)) for x in d_arr):
                p['d'] = d_arr
            if p:
                st['p'] = p
        mn = src.get('manure_norms')
        if isinstance(mn, (list, tuple)) and len(mn) == 4 and all(isinstance(x, (int, float)) for x in mn):
            st['m'] = {'topMax': mn[0], 'midMax': mn[1], 'botMin': mn[2], 'starchMax': mn[3]}
        if _is_num(src.get('dm_adj_thr')):
            st['dm'] = {'adjThr': src['dm_adj_thr']}
        recs.append({'id': 'settings', 'kind': 'settings', 'data': st, 'updatedAt': now, 'author': 'импорт из Excel'})
    push(recs)
    print('Загружено: замесов %d, строк потребления %d, промывок %d, замеров СВ %d' % (
        len(order), sum(1 for r in recs if r['kind'] == 'intake'), n_manure, n_dm))


# ---------------------------------------------------------------- Telegram
def telegram_ready():
    t = CONFIG.get('telegram') or {}
    token = str(t.get('token') or '').strip()
    chat_id = str(t.get('chat_id') or '').strip()
    if not token or not chat_id:
        return False
    if token.startswith('СЮДА_') or chat_id.startswith('СЮДА_'):
        return False
    return True


def telegram_send(text, png):
    """Отправить итог в чат от имени бота. Ключ бота берётся из config.json и никуда не выводится."""
    t = CONFIG['telegram']
    base = (t.get('api_base') or 'https://api.telegram.org').rstrip('/')
    if png:
        boundary = uuid.uuid4().hex
        caption = text if len(text) <= 1000 else text[:997] + '…'
        parts = []
        for name, value in (('chat_id', str(t['chat_id'])), ('caption', caption)):
            parts.append(('--%s\r\nContent-Disposition: form-data; name="%s"\r\n\r\n%s\r\n' % (boundary, name, value)).encode('utf-8'))
        parts.append(('--%s\r\nContent-Disposition: form-data; name="photo"; filename="report.png"\r\n'
                      'Content-Type: image/png\r\n\r\n' % boundary).encode('utf-8'))
        parts.append(png)
        parts.append(('\r\n--%s--\r\n' % boundary).encode('utf-8'))
        req = urllib.request.Request('%s/bot%s/sendPhoto' % (base, t['token']), data=b''.join(parts),
                                     headers={'Content-Type': 'multipart/form-data; boundary=' + boundary})
    else:
        body = urllib.parse.urlencode({'chat_id': t['chat_id'], 'text': text}).encode('utf-8')
        req = urllib.request.Request('%s/bot%s/sendMessage' % (base, t['token']), data=body)
    try:
        with urllib.request.urlopen(req, timeout=25) as resp:
            return json.loads(resp.read().decode('utf-8'))
    except urllib.error.HTTPError as e:
        desc = ''
        try:
            body = json.loads(e.read().decode('utf-8', 'replace'))
            desc = body.get('description') or ''
        except Exception:
            pass
        raise RuntimeError('Telegram: %s' % (desc or ('HTTP %s' % e.code)))


# ---------------------------------------------------------------- HTTP
class Server(ThreadingHTTPServer):
    # В Windows разрешение повторного использования адреса позволило бы запустить второй сервер
    # на уже занятом порту — тогда запросы уходили бы то в одну базу, то в другую.
    allow_reuse_address = False

    def handle_error(self, request, client_address):
        exc = sys.exc_info()[1]
        if isinstance(exc, (BrokenPipeError, ConnectionResetError, ConnectionAbortedError)):
            return
        super().handle_error(request, client_address)


def _reject_json_constant(val):
    raise HttpError('Недопустимое значение в JSON (%s)' % val, 400)


def _extract_host(host_header):
    raw = str(host_header or '').strip()
    if not raw:
        return ''
    if raw.startswith('['):
        end = raw.find(']')
        return raw[1:end].lower() if end > 0 else ''
    return raw.rsplit(':', 1)[0].lower()


def _is_allowed_host(host_header):
    host = _extract_host(host_header)
    if not host:
        return True
    if host in ('localhost', '127.0.0.1', '::1'):
        return True
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        pass
    try:
        hn = socket.gethostname().lower()
        if host in (hn, hn + '.local'):
            return True
    except OSError:
        pass
    extra = CONFIG.get('allowed_hosts') or []
    return host in {str(h).strip().lower() for h in extra if h}


class Handler(BaseHTTPRequestHandler):
    server_version = 'TMRSieve/' + VERSION

    def setup(self):
        super().setup()
        self.request.settimeout(SOCKET_TIMEOUT)

    def log_message(self, fmt, *args):
        if os.environ.get('TMR_QUIET'):
            return
        sys.stderr.write('%s  %s\n' % (datetime.datetime.now().strftime('%H:%M:%S'), fmt % args))

    def send_security_headers(self, is_html=False):
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('X-Frame-Options', 'DENY')
        self.send_header('Referrer-Policy', 'no-referrer')
        if is_html:
            self.send_header('Content-Security-Policy', CSP_HTML)

    def check_request_security(self, is_write=False):
        host = (self.headers.get('Host') or '').strip()
        if not _is_allowed_host(host):
            raise HttpError('Запрещённый Host', 403)
        origin = (self.headers.get('Origin') or '').strip()
        if origin:
            parsed = urllib.parse.urlparse(origin)
            if parsed.scheme not in ('http', 'https') or not parsed.netloc:
                raise HttpError('Запрещённый Origin', 403)
            if host and parsed.netloc.lower() != host.lower():
                raise HttpError('Запрещённый межсайтовый запрос', 403)
        if is_write:
            sec_site = (self.headers.get('Sec-Fetch-Site') or '').strip().lower()
            if sec_site == 'cross-site':
                raise HttpError('Запрещённый межсайтовый запрос', 403)
            ctype = (self.headers.get('Content-Type') or '').split(';', 1)[0].strip().lower()
            if ctype != 'application/json':
                raise HttpError('Ожидается Content-Type: application/json', 415)

    def send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False, allow_nan=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_security_headers(False)
        self.end_headers()
        self.wfile.write(body)

    def read_json(self):
        try:
            n = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            raise HttpError('Некорректный Content-Length', 400)
        if n < 0:
            raise HttpError('Некорректный размер запроса', 400)
        if n > MAX_BODY:
            raise HttpError('Слишком большой запрос', 413)
        raw = self.rfile.read(n)
        try:
            text = raw.decode('utf-8')
        except UnicodeDecodeError:
            raise HttpError('Некорректная кодировка UTF-8', 400)
        try:
            obj = json.loads(text or '{}', parse_constant=_reject_json_constant)
        except HttpError:
            raise
        except ValueError:
            raise HttpError('Некорректный JSON', 400)
        if not isinstance(obj, dict):
            raise HttpError('Тело запроса должно быть JSON-объектом', 400)
        return obj

    def _log_internal_error(self):
        sys.stderr.write('[%s] HTTP 500 %s\n%s\n' % (
            datetime.datetime.now().isoformat(timespec='seconds'),
            self.path,
            traceback.format_exc(),
        ))

    def do_GET(self):
        global NET_REFRESH_TS
        url = urllib.parse.urlparse(self.path)
        try:
            if url.path.startswith('/api/'):
                self.check_request_security(is_write=False)
            if url.path == '/api/sync':
                raw_since = urllib.parse.parse_qs(url.query).get('since', ['0'])[0]
                try:
                    since = int(raw_since)
                except ValueError:
                    raise HttpError('Некорректный параметр since', 400)
                if since < 0:
                    raise HttpError('Некорректный параметр since', 400)
                return self.send_json(sync_since(since))
            if url.path == '/api/info':
                qs = urllib.parse.parse_qs(url.query)
                if qs.get('refresh', ['0'])[0] == '1':
                    get_cached_phone_addresses(max_age=2.0)
                with db_tx(write=False) as con:
                    did = db_id(con)
                    ep = db_epoch(con)
                port = NET_INFO['port']
                addrs = [{'ip': a, 'name': n, 'url': 'http://%s:%d' % (a, port)} for a, n in NET_INFO['addrs']] if port else []
                return self.send_json({
                    'version': VERSION,
                    'telegram': telegram_ready(),
                    'dbId': did,
                    'epoch': ep,
                    'port': port,
                    'addrs': addrs,
                    'vpn': bool(NET_INFO['vpn']),
                })
            if url.path == '/api/history':
                rid = urllib.parse.parse_qs(url.query).get('id', [''])[0].strip()
                if not rid:
                    raise HttpError('Не указан id записи', 400)
                return self.send_json(record_history(rid))
            if url.path == '/api/trash':
                return self.send_json(trash_records())
            if url.path == '/api/export.xlsx':
                body = export_xlsx()
                name = 'Анализ кормления %s.xlsx' % datetime.date.today().strftime('%d.%m.%Y')
                self.send_response(200)
                self.send_header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
                self.send_header('Content-Disposition', "attachment; filename*=UTF-8''" + urllib.parse.quote(name))
                self.send_header('Content-Length', str(len(body)))
                self.send_header('Cache-Control', 'no-store')
                self.send_security_headers(False)
                self.end_headers()
                return self.wfile.write(body)
            return self.static(url.path)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, socket.timeout):
            return
        except HttpError as e:
            self.send_json({'error': str(e)}, e.status)
        except Exception:
            self._log_internal_error()
            self.send_json({'error': 'Внутренняя ошибка сервера'}, 500)

    def do_HEAD(self):
        self.send_response(200)
        self.send_security_headers(False)
        self.end_headers()

    def do_POST(self):
        url = urllib.parse.urlparse(self.path)
        try:
            self.check_request_security(is_write=True)
            body = self.read_json()
            if url.path == '/api/push':
                recs = body.get('records')
                if recs is None:
                    recs = []
                return self.send_json(push(
                    recs,
                    expected_db_id=body.get('expectedDbId'),
                    expected_epoch=body.get('expectedEpoch'),
                ))
            if url.path == '/api/restore':
                rid = str(body.get('id') or '').strip()
                if not rid:
                    raise HttpError('Не указан id записи', 400)
                raw_rev = body.get('rev')
                target_rev = None
                if raw_rev is not None:
                    if isinstance(raw_rev, bool):
                        raise HttpError('Некорректная ревизия', 400)
                    try:
                        target_rev = int(raw_rev)
                    except (TypeError, ValueError):
                        raise HttpError('Некорректная ревизия', 400)
                return self.send_json(restore_record(rid, target_rev, str(body.get('author') or '')))
            if url.path == '/api/telegram':
                if not telegram_ready():
                    return self.send_json({'error': 'Бот не настроен: впишите ключ и чат в config.json на компьютере с базой.'}, 400)
                png = None
                if body.get('png'):
                    if not isinstance(body['png'], str):
                        raise HttpError('Некорректное изображение PNG', 400)
                    try:
                        png = base64.b64decode(body['png'].split(',', 1)[-1])
                    except Exception:
                        raise HttpError('Некорректное изображение PNG', 400)
                try:
                    res = telegram_send(str(body.get('text') or ''), png)
                except RuntimeError as e:
                    raise HttpError(str(e), 502)
                return self.send_json({'ok': bool(res.get('ok'))})
            self.send_json({'error': 'Нет такого адреса'}, 404)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, socket.timeout):
            return
        except HttpError as e:
            self.send_json({'error': str(e)}, e.status)
        except Exception:
            self._log_internal_error()
            self.send_json({'error': 'Внутренняя ошибка сервера'}, 500)

    STATIC_MIME = {
        '.html': 'text/html; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.js': 'application/javascript; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.svg': 'image/svg+xml; charset=utf-8',
        '.png': 'image/png',
        '.ico': 'image/x-icon',
    }

    def static(self, path):
        rel = 'index.html' if path in ('', '/') else path.lstrip('/')
        full = os.path.normpath(os.path.join(STATIC, rel))
        if not full.startswith(STATIC + os.sep) or not os.path.isfile(full):
            return self.send_json({'error': 'Нет такой страницы'}, 404)
        ext = os.path.splitext(full)[1].lower()
        ctype = self.STATIC_MIME.get(ext)
        if not ctype:
            ctype = mimetypes.guess_type(full)[0] or 'application/octet-stream'
            if ctype.startswith('text/') or ctype in ('application/javascript', 'application/json'):
                ctype += '; charset=utf-8'
        with open(full, 'rb') as f:
            body = f.read()
        self.send_response(200)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store' if rel == 'sw.js' else 'no-cache')
        self.send_security_headers(ext == '.html')
        self.end_headers()
        self.wfile.write(body)


def lan_addresses():
    out = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(('10.255.255.255', 1))
        out.add(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            out.add(info[4][0])
    except OSError:
        pass
    return sorted(a for a in out if not a.startswith('127.'))


_VPN_DESC_RE = re.compile(
    r'wireguard|wintun|tap-|amnezia|openvpn|sing-tun|tun2socks|clash|hiddify|'
    r'nekoray|tailscale|zerotier|nordlynx|protonvpn|outline',
    re.I,
)
_VIRTUAL_DESC_RE = re.compile(
    r'hyper-v|vethernet|wsl|vmware|virtualbox|npcap|loopback|bluetooth',
    re.I,
)


def _win32_phone_addresses():
    """Быстрый опрос IPv4-адресов через Win32 API GetAdaptersAddresses без запуска PowerShell."""
    import ctypes
    from ctypes import wintypes

    class _SockAddr(ctypes.Structure):
        _fields_ = [
            ('lpSockaddr', ctypes.c_void_p),
            ('iSockaddrLength', ctypes.c_int),
        ]

    class _UnicastAddr(ctypes.Structure):
        pass

    _UnicastAddr._fields_ = [
        ('Length', wintypes.ULONG),
        ('Flags', wintypes.DWORD),
        ('Next', ctypes.POINTER(_UnicastAddr)),
        ('Address', _SockAddr),
    ]

    class _SockAddrIn(ctypes.Structure):
        _fields_ = [
            ('sin_family', ctypes.c_ushort),
            ('sin_port', ctypes.c_ushort),
            ('sin_addr', ctypes.c_ubyte * 4),
            ('sin_zero', ctypes.c_char * 8),
        ]

    class _AdapterAddrs(ctypes.Structure):
        pass

    _AdapterAddrs._fields_ = [
        ('Length', wintypes.ULONG),
        ('IfIndex', wintypes.DWORD),
        ('Next', ctypes.POINTER(_AdapterAddrs)),
        ('AdapterName', ctypes.c_char_p),
        ('FirstUnicastAddress', ctypes.POINTER(_UnicastAddr)),
        ('FirstAnycastAddress', ctypes.c_void_p),
        ('FirstMulticastAddress', ctypes.c_void_p),
        ('FirstDnsServerAddress', ctypes.c_void_p),
        ('DnsSuffix', ctypes.c_wchar_p),
        ('Description', ctypes.c_wchar_p),
        ('FriendlyName', ctypes.c_wchar_p),
        ('PhysicalAddress', ctypes.c_ubyte * 8),
        ('PhysicalAddressLength', wintypes.DWORD),
        ('Flags', wintypes.DWORD),
        ('Mtu', wintypes.DWORD),
        ('IfType', wintypes.DWORD),
        ('OperStatus', ctypes.c_int),
    ]

    iphlpapi = ctypes.WinDLL('iphlpapi')
    get_adapters = iphlpapi.GetAdaptersAddresses
    get_adapters.argtypes = [
        wintypes.ULONG, wintypes.DWORD, ctypes.c_void_p,
        ctypes.c_void_p, ctypes.POINTER(wintypes.ULONG),
    ]
    get_adapters.restype = wintypes.ULONG

    # AF_INET = 2; GAA_FLAG_SKIP_ANYCAST | MULTICAST | DNS_SERVER = 0x000E
    flags = 0x000E
    size = wintypes.ULONG(16384)
    for _ in range(3):
        buf = ctypes.create_string_buffer(size.value)
        rc = get_adapters(2, flags, None, buf, ctypes.byref(size))
        if rc == 0:
            break
        if rc != 111:  # ERROR_BUFFER_OVERFLOW
            return None
    else:
        return None

    addrs = []
    vpn = False
    ptr = ctypes.cast(buf, ctypes.POINTER(_AdapterAddrs))
    while ptr:
        a = ptr.contents
        if a.OperStatus == 1 and a.IfType != 24:  # IfOperStatusUp, не loopback
            desc = a.Description or ''
            name = a.FriendlyName or ''
            is_vpn = bool(_VPN_DESC_RE.search(desc) or _VPN_DESC_RE.search(name))
            # Собираем валидные IPv4 unicast-адреса адаптера
            ips = []
            u = a.FirstUnicastAddress
            while u:
                sa_ptr = u.contents.Address.lpSockaddr
                if sa_ptr:
                    sa = ctypes.cast(sa_ptr, ctypes.POINTER(_SockAddrIn)).contents
                    if sa.sin_family == 2:
                        ip = '.'.join(str(b) for b in sa.sin_addr)
                        if not ip.startswith('127.') and not ip.startswith('169.254.'):
                            ips.append(ip)
                u = u.contents.Next

            if is_vpn or (a.IfType in (23, 131) and ips and not re.search(r'teredo|isatap|wan miniport', desc, re.I)):
                vpn = True
            elif a.IfType in (6, 71) and a.PhysicalAddressLength > 0:
                if not _VIRTUAL_DESC_RE.search(desc) and not _VIRTUAL_DESC_RE.search(name):
                    for ip in ips:
                        addrs.append((ip, name))
        ptr = a.Next
    return addrs, vpn


def phone_addresses():
    """Адреса, по которым компьютер виден телефону: только настоящие сетевые карты (Wi-Fi, кабель).

    Адреса VPN и виртуальных адаптеров (Hyper-V, WSL) телефону не подходят, поэтому не показываются.
    Возвращает ([(адрес, имя адаптера)], включён_ли_VPN).
    """
    if os.name == 'nt':
        try:
            res = _win32_phone_addresses()
            if res is not None:
                addrs, vpn = res
                if addrs:
                    return addrs, vpn
                return [(a, '') for a in lan_addresses()], vpn
        except Exception:
            pass                                          # не получилось спросить систему — покажем всё, что знаем
    return [(a, '') for a in lan_addresses()], False


def get_cached_phone_addresses(max_age=3.0):
    """Быстрый кэшированный опрос сетевых адресов для трея и /api/info."""
    global NET_REFRESH_TS
    with NET_LOCK:
        now_ts = time.monotonic()
        if now_ts - NET_REFRESH_TS >= max_age or not NET_INFO['addrs']:
            addrs, vpn = phone_addresses()
            NET_INFO['addrs'] = addrs
            NET_INFO['vpn'] = vpn
            NET_REFRESH_TS = now_ts
        return list(NET_INFO['addrs']), bool(NET_INFO['vpn'])


def configure_console():
    global NO_CONSOLE
    NO_CONSOLE = (sys.stdout is None or sys.stderr is None)
    if NO_CONSOLE:
        devnull = open(os.devnull, 'w', encoding='utf-8')
        if sys.stdout is None:
            sys.stdout = devnull
        if sys.stderr is None:
            sys.stderr = devnull
        return
    for stream in (sys.stdout, sys.stderr):
        if stream and hasattr(stream, 'reconfigure'):
            try:
                stream.reconfigure(encoding='utf-8', errors='replace')
            except Exception:
                pass
    if os.name == 'nt':
        try:
            k32 = ctypes.windll.kernel32
            k32.SetConsoleTitleW('Анализ кормления v' + VERSION)
            handle = k32.GetStdHandle(-10)
            mode = ctypes.c_uint()
            if handle and k32.GetConsoleMode(handle, ctypes.byref(mode)):
                new_mode = (mode.value & ~0x0040) | 0x0080
                k32.SetConsoleMode(handle, new_mode)
        except Exception:
            pass


def setup_file_logging():
    global LOG_PATH
    if not NO_CONSOLE:
        return None
    for d in (DATA, ROOT, tempfile.gettempdir()):
        try:
            os.makedirs(d, exist_ok=True)
            path = os.path.join(d, 'server.log')
            if os.path.exists(path) and os.path.getsize(path) > 2 * 1024 * 1024:
                old = path + '.old'
                try:
                    os.replace(path, old)
                except OSError:
                    pass
            f = open(path, 'a', encoding='utf-8', errors='replace', buffering=1)
            sys.stdout = f
            sys.stderr = f
            LOG_PATH = path
            print('\n=== Запуск %s (v%s) ===' % (datetime.datetime.now().isoformat(timespec='seconds'), VERSION), flush=True)
            return path
        except OSError:
            continue
    return None


def _db_mutex_name(path):
    canon = os.path.normcase(os.path.abspath(path))
    return 'Local\\TMRSieveDB_' + hashlib.sha256(canon.encode('utf-8')).hexdigest()[:32]


def acquire_db_lock(path=None):
    """Занять межпроцессную блокировку, привязанную к каноническому пути БД."""
    target = path or DB_PATH
    if os.name == 'nt':
        k32 = ctypes.WinDLL('kernel32', use_last_error=True)
        k32.CreateMutexW.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_wchar_p]
        k32.CreateMutexW.restype = ctypes.c_void_p
        k32.CloseHandle.argtypes = [ctypes.c_void_p]
        k32.CloseHandle.restype = ctypes.c_int
        h = k32.CreateMutexW(None, False, _db_mutex_name(target))
        if not h:
            return None
        if ctypes.get_last_error() == 183:  # ERROR_ALREADY_EXISTS
            k32.CloseHandle(h)
            return None
        return ('win32', h, k32)
    import fcntl
    os.makedirs(os.path.dirname(os.path.abspath(target)), exist_ok=True)
    lock_path = os.path.abspath(target) + '.lock'
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        os.close(fd)
        return None
    return ('posix', fd, lock_path)


def release_db_lock(handle):
    if not handle:
        return
    try:
        if handle[0] == 'win32':
            handle[2].CloseHandle(handle[1])
        else:
            import fcntl
            try:
                fcntl.flock(handle[1], fcntl.LOCK_UN)
            finally:
                os.close(handle[1])
    except Exception:
        pass


def _instance_file():
    return os.path.join(DATA, '.instance.json')


def _read_running_port():
    try:
        with open(_instance_file(), encoding='utf-8') as f:
            return int(json.load(f).get('port') or 0)
    except Exception:
        return 0


def _write_instance_port(port):
    try:
        with open(_instance_file(), 'w', encoding='utf-8') as f:
            json.dump({'pid': os.getpid(), 'port': int(port)}, f)
    except OSError:
        pass


def _remove_instance_file():
    try:
        if os.path.exists(_instance_file()):
            os.remove(_instance_file())
    except OSError:
        pass


def _backup_loop(stop_event):
    """Фоновая проверка раз в час: создаёт суточный бэкап после смены дня, пока приложение в трее."""
    while not stop_event.wait(3600):
        try:
            backup_db()
        except Exception as e:
            print('Ошибка фонового резервного копирования: %s' % e, file=sys.stderr, flush=True)


def already_running(port):
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open('http://127.0.0.1:%d/api/info' % port, timeout=0.6) as resp:
            srv = resp.headers.get('Server') or ''
            if not srv.startswith('TMRSieve/'):
                return False
            info = json.loads(resp.read().decode('utf-8'))
            return 'version' in info and 'dbId' in info
    except Exception:
        return False


def check_data_dir():
    try:
        os.makedirs(DATA, exist_ok=True)
        probe = os.path.join(DATA, '.write_test_%d' % os.getpid())
        with open(probe, 'w', encoding='utf-8') as f:
            f.write('ok')
        os.remove(probe)
    except OSError as e:
        raise RuntimeError(
            'Нет прав на запись в папку базы %s (%s). '
            'Перенесите программу в обычную папку (например, на рабочий стол или в Документы), '
            'а не в Program Files.' % (DATA, e)
        )
    low = DATA.lower()
    if any(k in low for k in ('onedrive', 'yandexdisk', 'google drive', 'dropbox')):
        print('  ВНИМАНИЕ: папка базы находится в облачном диске (%s).' % DATA, flush=True)
        print('  Синхронизация может временно блокировать файл базы.', flush=True)


def write_error_log(exc):
    text = '[%s]\n%s\n' % (datetime.datetime.now().isoformat(timespec='seconds'), traceback.format_exc())
    for d in (DATA, ROOT, tempfile.gettempdir()):
        try:
            os.makedirs(d, exist_ok=True)
            log_path = os.path.join(d, 'last_error.log')
            with open(log_path, 'w', encoding='utf-8') as f:
                f.write(text)
            return log_path
        except OSError:
            continue
    return None


def pause_if_frozen():
    if FROZEN and not NO_CONSOLE and not os.environ.get('TMR_NO_PAUSE') and sys.stdin and sys.stdin.isatty():
        try:
            input('\nНажмите Enter, чтобы закрыть окно…')
        except EOFError:
            pass


def notify_error(message, log_path=None):
    print(message, file=sys.stderr, flush=True)
    if NO_CONSOLE and os.name == 'nt' and not os.environ.get('TMR_NO_PAUSE'):
        try:
            import tray
            full = str(message)
            if log_path:
                full += '\n\nПодробности сохранены в:\n' + log_path
            tray.show_error_box('Анализ кормления — ошибка запуска', full)
            return
        except Exception:
            pass
    pause_if_frozen()


def arg_value(args, flag):
    if flag not in args:
        return None
    idx = args.index(flag)
    if idx + 1 >= len(args):
        sys.exit('После флага %s нужно указать значение.' % flag)
    return args[idx + 1]


def main():
    global DATA, DB_PATH
    configure_console()
    try:
        args = sys.argv[1:]
        no_browser = ('--no-browser' in args) or bool(os.environ.get('TMR_NO_BROWSER'))
        no_tray = ('--no-tray' in args) or bool(os.environ.get('TMR_NO_TRAY'))
        data_arg = arg_value(args, '--data')
        if data_arg is not None:                               # другая папка базы (для проверок)
            DATA = os.path.abspath(data_arg)
            DB_PATH = os.path.join(DATA, 'tmr.sqlite')
        imp_arg = arg_value(args, '--import')
        if imp_arg is not None:
            check_data_dir()
            setup_file_logging()
            db_lock = acquire_db_lock(DB_PATH)
            if db_lock is None:
                sys.exit('Приложение сейчас запущено с этой базой. Закройте «Анализ кормления» (правый клик по иконке возле часов → Выход) и повторите импорт.')
            try:
                init_db()
                return import_book(imp_arg, '--force' in args)
            finally:
                release_db_lock(db_lock)
        port_arg = arg_value(args, '--port')
        if port_arg is not None:
            try:
                want = int(port_arg)
            except ValueError:
                sys.exit('После --port нужно указать целое число.')
        else:
            try:
                want = int(CONFIG.get('port') or 8090)
            except (TypeError, ValueError):
                want = 8090
        check_data_dir()
        db_lock = acquire_db_lock(DB_PATH)
        if db_lock is None:
            running_port = _read_running_port()
            found_port = None
            for p in [running_port, want, 8090, 8080, 18090, 28090]:
                if p and p > 0 and already_running(p):
                    found_port = p
                    break
            if found_port:
                url = 'http://localhost:%d' % found_port
                print('«Анализ кормления» уже запущены: %s' % url, flush=True)
                if not no_browser:
                    webbrowser.open(url)
                if not NO_CONSOLE:
                    pause_if_frozen()
                return
            sys.exit('Другой экземпляр «Анализ кормления» уже работает с этой базой данных (%s).' % DB_PATH)
        stop_bg = threading.Event()
        try:
            setup_file_logging()
            if CONFIG_ERROR:
                print('ВНИМАНИЕ: не удалось прочитать config.json (%s) — используются настройки по умолчанию.' % CONFIG_ERROR, flush=True)
            init_db()
            backup_db()
            candidates = []
            for p in [want, 8090, 8080, 18090, 28090, *range(8091, 8100), 0]:
                if p not in candidates:
                    candidates.append(p)
            httpd = None
            # Windows иногда резервирует диапазоны портов (Hyper-V, Docker) — тогда берём следующий из списка
            for p in candidates:
                try:
                    httpd = Server(('0.0.0.0', p), Handler)
                    break
                except OSError:
                    if p != 0:
                        print('Порт %d занят или запрещён системой, пробую другой…' % p, flush=True)
            if httpd is None:
                sys.exit('Не удалось открыть ни один порт. Укажите свободный в config.json ("port").')
            port = httpd.server_address[1]
            _write_instance_port(port)
            threading.Thread(target=_backup_loop, args=(stop_bg,), daemon=True).start()
            addrs, vpn = phone_addresses()
            NET_INFO['port'] = port
            NET_INFO['addrs'] = addrs
            NET_INFO['vpn'] = vpn
            local_url = 'http://localhost:%d' % port
            print('«Анализ кормления» v%s запущены. База: %s' % (VERSION, DB_PATH), flush=True)
            print('На этом компьютере:      %s' % local_url, flush=True)
            for a, name in addrs:
                print('С телефона:              http://%s:%d%s' % (a, port, '   (%s)' % name if name else ''), flush=True)
            if len(addrs) > 1:
                print('  Адресов несколько: берите тот, чья сеть совпадает с сетью телефона.', flush=True)
            if vpn:
                print('  ВНИМАНИЕ: на компьютере включён VPN. Он может не пускать телефон — если страница', flush=True)
                print('  с телефона не открывается, отключите VPN или разрешите в нём локальную сеть.', flush=True)
            print('  Если телефон не подключается: откройте порт %d в брандмауэре (см. ПРОЧТИ.md).' % port, flush=True)
            print('Бот Telegram: %s' % ('настроен' if telegram_ready() else 'не настроен (config.json)'), flush=True)
            if not NO_CONSOLE:
                print('Окно не закрывать: пока оно открыто, приложение работает.', flush=True)
            if not no_browser:
                t = threading.Timer(0.3, webbrowser.open, args=(local_url,))
                t.daemon = True
                t.start()
            use_tray = (os.name == 'nt') and (('--tray' in args) or (FROZEN and not no_tray))
            if use_tray:
                try:
                    import tray
                    srv_thread = threading.Thread(target=httpd.serve_forever, daemon=True)
                    srv_thread.start()
                    tray_app = tray.TrayApp(
                        version=VERSION,
                        port=port,
                        local_url=local_url,
                        addrs=addrs,
                        vpn=vpn,
                        data_dir=DATA,
                        log_path=LOG_PATH,
                        on_quit=lambda: threading.Thread(target=httpd.shutdown, daemon=True).start(),
                        refresh_addrs=get_cached_phone_addresses,
                    )
                    try:
                        tray_app.run()
                    finally:
                        httpd.shutdown()
                        httpd.server_close()
                    return
                except Exception as e:
                    print('Не удалось создать иконку в трее (%s) — продолжаю без трея.' % e, file=sys.stderr, flush=True)
            try:
                httpd.serve_forever()
            except KeyboardInterrupt:
                pass
            finally:
                httpd.server_close()
        finally:
            stop_bg.set()
            _remove_instance_file()
            release_db_lock(db_lock)
    except SystemExit as e:
        if isinstance(e.code, str) and e.code:
            notify_error(e.code)
            sys.exit(1)
        raise
    except Exception as e:
        log_path = write_error_log(e)
        if log_path:
            print('Подробности сохранены в: %s' % log_path, file=sys.stderr, flush=True)
        notify_error('Ошибка запуска: %s' % e, log_path=log_path)
        sys.exit(1)


if __name__ == '__main__':
    main()
