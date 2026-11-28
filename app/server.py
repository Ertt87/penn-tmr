# -*- coding: utf-8 -*-
"""
«Просевы TMR» — сервер общей базы для фермы.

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
import ctypes
import datetime
import json
import mimetypes
import os
import shutil
import socket
import sqlite3
import sys
import tempfile
import threading
import traceback
import urllib.parse
import urllib.request
import uuid
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

VERSION = '1.3'
FROZEN = bool(getattr(sys, 'frozen', False))
ROOT = os.path.dirname(os.path.abspath(sys.executable if FROZEN else __file__))
BUNDLE = os.path.normpath(getattr(sys, '_MEIPASS', ROOT)) if FROZEN else ROOT
STATIC = os.path.normpath(os.path.join(BUNDLE, 'static'))
DATA = os.environ.get('TMR_DATA_DIR') or os.path.join(ROOT, 'data')
DB_PATH = os.path.join(DATA, 'tmr.sqlite')
MAX_BODY = 8 * 1024 * 1024
LOCK = threading.Lock()
CONFIG_ERROR = None
NO_CONSOLE = False
LOG_PATH = None
NET_INFO = {'port': None, 'addrs': [], 'vpn': False}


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
    return con


def init_db():
    os.makedirs(DATA, exist_ok=True)
    with db() as con:
        con.executescript('''
            create table if not exists rec (
                id text primary key, kind text not null, data text not null,
                rev integer not null, updated_at text, author text, deleted integer not null default 0);
            create index if not exists rec_rev on rec(rev);
            -- прежние версии записей: страховка от ошибочной правки и от встречных правок с двух устройств
            create table if not exists history (
                id text not null, rev integer not null, data text not null, updated_at text, author text,
                deleted integer, replaced_at text not null);
            create table if not exists meta (k text primary key, v text);
        ''')
        if con.execute("select v from meta where k = 'db_id'").fetchone() is None:
            con.execute("insert into meta (k, v) values ('db_id', ?)", (uuid.uuid4().hex,))


def db_id(con):
    row = con.execute("select v from meta where k = 'db_id'").fetchone()
    if row is None:
        val = uuid.uuid4().hex
        con.execute("insert or ignore into meta (k, v) values ('db_id', ?)", (val,))
        return val
    return row['v']


def backup_db():
    """Копия базы раз в сутки, хранится 30 последних."""
    if not os.path.exists(DB_PATH):
        return
    bdir = os.path.join(DATA, 'backup')
    os.makedirs(bdir, exist_ok=True)
    target = os.path.join(bdir, 'tmr-%s.sqlite' % datetime.date.today().strftime('%Y%m%d'))
    if not os.path.exists(target):
        src = sqlite3.connect(DB_PATH)
        dst = sqlite3.connect(target)
        with dst:
            src.backup(dst)
        src.close()
        dst.close()
    for old in sorted(os.listdir(bdir))[:-30]:
        os.remove(os.path.join(bdir, old))


def current_rev(con):
    row = con.execute('select coalesce(max(rev), 0) from rec').fetchone()
    return row[0]


def rec_json(row):
    return {'id': row['id'], 'kind': row['kind'], 'data': json.loads(row['data']), 'rev': row['rev'],
            'updatedAt': row['updated_at'], 'author': row['author'], 'deleted': bool(row['deleted'])}


def sync_since(since):
    with db() as con:
        rows = con.execute('select * from rec where rev > ? order by rev', (since,)).fetchall()
        return {'dbId': db_id(con), 'rev': current_rev(con), 'records': [rec_json(r) for r in rows]}


def record_history(rid):
    with db() as con:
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
    with db() as con:
        rows = con.execute('select * from rec where deleted = 1 order by rev desc limit 100').fetchall()
        return {'records': [rec_json(r) for r in rows]}


def restore_record(rid, target_rev=None, author=''):
    now = datetime.datetime.now().isoformat(timespec='seconds')
    with LOCK, db() as con:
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
        rev = current_rev(con) + 1
        con.execute(
            'insert or replace into rec (id, kind, data, rev, updated_at, author, deleted) values (?,?,?,?,?,?,0)',
            (rid, kind, data_str, rev, now, next_author),
        )
        new_row = con.execute('select * from rec where id = ?', (rid,)).fetchone()
        return {'ok': True, 'rev': rev, 'record': rec_json(new_row)}


def push(records):
    """Сохранить записи. Побеждает последняя запись; прежняя версия уходит в history."""
    saved = []
    now = datetime.datetime.now().isoformat(timespec='seconds')
    with LOCK, db() as con:
        rev = current_rev(con)
        for r in records:
            rid, kind = str(r['id']), str(r['kind'])
            if kind not in ('session', 'intake', 'manure', 'settings'):
                continue
            data = json.dumps(r.get('data') or {}, ensure_ascii=False)
            old = con.execute('select * from rec where id = ?', (rid,)).fetchone()
            if old is not None:
                if old['data'] == data and bool(old['deleted']) == bool(r.get('deleted')):
                    saved.append({'id': rid, 'rev': old['rev']})
                    continue
                con.execute('insert into history values (?,?,?,?,?,?,?)',
                            (old['id'], old['rev'], old['data'], old['updated_at'], old['author'], old['deleted'], now))
            rev += 1
            con.execute('insert or replace into rec (id, kind, data, rev, updated_at, author, deleted) values (?,?,?,?,?,?,?)',
                        (rid, kind, data, rev, r.get('updatedAt') or now, r.get('author') or '', 1 if r.get('deleted') else 0))
            saved.append({'id': rid, 'rev': rev})
        return {'rev': rev, 'saved': saved}


def all_records(kind):
    with db() as con:
        rows = con.execute('select * from rec where kind = ? and deleted = 0 order by rev', (kind,)).fetchall()
    return [rec_json(r) for r in rows]


# ---------------------------------------------------------------- выгрузка в Excel
# отметки «что видно на ситах»: ключи как в static/core.js (MARKS)
MARKS = [('grainWhole', 'целое зерно'), ('grainCracked', 'дроблёное зерно'), ('longFiber', 'длинное волокно'),
         ('mucin', 'слизь'), ('gas', 'пузырьки газа')]

PARAM_ORDER = ['cvTarget', 'cvLimit', 'nMin', 'nRec', 'sortThr', 'pefMin', 'pefMax', 'peMin', 'peMax',
               'wMin', 'wMax', 'topMax', 'dmMin', 'd0', 'd1', 'd2', 'd3', 'refMin', 'refMax']


def as_date(iso):
    parts = str(iso or '').split('-')
    if len(parts) != 3:
        raise ValueError('Некорректная дата: %s' % iso)
    return datetime.date(int(parts[0]), int(parts[1]), int(parts[2]))


def export_source():
    """Перевести записи приложения в структуру, из которой build_journal собирает книгу."""
    import build_journal as bj
    sessions = sorted((r['data'] for r in all_records('session')),
                      key=lambda d: (d.get('date') or '', d.get('createdAt') or ''))
    journal, row = {}, bj.J0
    for s in sessions:
        if not s.get('date') or not s.get('group'):
            continue
        first = True
        for smp in s.get('samples') or []:
            w = smp.get('w') or []
            if len(w) != 4 or any(not isinstance(x, (int, float)) for x in w):
                continue
            d = {'date': as_date(s['date']), 'group': s['group'],
                 'type': bj.T_REF if smp.get('type') == 'ref' else (bj.T_TMR if s.get('kind', 'TMR') == 'TMR' else s['kind']),
                 'g19': w[0], 'g8': w[1], 'g4': w[2], 'gpan': w[3]}
            if s.get('loadNo') not in (None, '', 1):
                d['load'] = s['loadNo']
            for src_key, dst_key in (('point', 'point'), ('hours', 'hours'), ('refpct', 'refpct')):
                if isinstance(smp.get(src_key), (int, float)):
                    d[dst_key] = smp[src_key]
            if first:
                for k in ('mixer', 'oper', 'dm', 'ndf', 'mixmin', 'loadkg', 'comment'):
                    if s.get(k) not in (None, ''):
                        d[k] = s[k]
                first = False
            journal[row] = d
            row += 1
    if row - bj.J0 > bj.N_ROWS:
        raise ValueError('В истории %d проб, а книга Excel вмещает %d.' % (row - bj.J0, bj.N_ROWS))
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
        raise ValueError('Строк потребления %d, а книга Excel вмещает %d.' % (row - bj.I0, bj.N_INT))
    manure, row = {}, bj.M0
    for d in sorted((r['data'] for r in all_records('manure')), key=lambda d: (d.get('date') or '', d.get('group') or '')):
        w = d.get('w') or []
        if not d.get('date') or not d.get('group') or len(w) != 3 or any(not isinstance(x, (int, float)) for x in w):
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
        raise ValueError('Промывок %d, а книга Excel вмещает %d.' % (row - bj.M0, bj.N_MAN))
    src = {'journal': journal, 'intake': intake, 'manure': manure}
    st = next((r['data'] for r in all_records('settings')), None)
    if st and st.get('m'):
        m = st['m']
        src['manure_norms'] = [m.get('topMax', 10), m.get('midMax', 20), m.get('botMin', 50), m.get('starchMax', 3)]
    if st:
        p = dict(st.get('p') or {})
        for i, v in enumerate(p.get('d') or []):
            p['d%d' % i] = v
        src['params'] = [p.get(k) for k in PARAM_ORDER]
        src['groups'], src['mixers'], src['opers'] = st.get('groups') or [], st.get('mixers') or [], st.get('opers') or []
        src['normset'] = st.get('activeNorm')
        own = (st.get('normSets') or {}).get('TMR — свои нормы')
        if own:
            src['own_norms'] = own
    return src


def export_xlsx():
    import build_journal as bj
    fd, path = tempfile.mkstemp(suffix='.xlsx')
    os.close(fd)
    try:
        bj.build(path, False, export_source())
        with open(path, 'rb') as f:
            return f.read()
    finally:
        os.remove(path)


# ---------------------------------------------------------------- импорт из книги Excel
def import_book(path, force=False):
    import build_journal as bj
    if all_records('session') and not force:
        sys.exit('В базе уже есть замесы. Чтобы всё равно загрузить книгу, добавьте --force.')
    try:
        src = bj.read_source(path)
    except ModuleNotFoundError as e:
        if 'openpyxl' in str(e):
            sys.exit('Для импорта из Excel нужен модуль openpyxl.')
        raise
    now = datetime.datetime.now().isoformat(timespec='seconds')
    sessions, order = {}, []
    for r in sorted(src['journal']):
        d = src['journal'][r]
        w = [d.get(k) for k in ('g19', 'g8', 'g4', 'gpan')]
        if not d.get('date') or not d.get('group') or not d.get('type'):
            continue
        kind = 'TMR' if d['type'] in (bj.T_TMR, bj.T_REF) else d['type']
        key = (d['date'], d['group'], d.get('load') or 1, kind)
        if key not in sessions:
            sessions[key] = {'date': d['date'].isoformat(), 'group': d['group'], 'loadNo': key[2], 'kind': kind,
                             'samples': [], 'createdAt': now}
            order.append(key)
        s = sessions[key]
        for k in ('mixer', 'oper', 'dm', 'ndf', 'mixmin', 'loadkg', 'comment'):
            if d.get(k) not in (None, '') and k not in s:
                s[k] = d[k]
        s['samples'].append({'type': 'ref' if d['type'] == bj.T_REF else 'fresh', 'point': d.get('point'), 'w': w,
                             'hours': d.get('hours'), 'refpct': d.get('refpct')})
    recs = [{'id': uuid.uuid4().hex, 'kind': 'session', 'data': sessions[k], 'updatedAt': now, 'author': 'импорт из Excel'}
            for k in order]
    for r in sorted(src['intake']):
        d = dict(src['intake'][r])
        if not d.get('date') or not d.get('group'):
            continue
        d['date'] = d['date'].isoformat()
        recs.append({'id': uuid.uuid4().hex, 'kind': 'intake', 'data': d, 'updatedAt': now, 'author': 'импорт из Excel'})
    n_manure = 0
    for r in sorted(src.get('manure', {})):
        d = src['manure'][r]
        w = [d.get('top'), d.get('mid'), d.get('bot')]
        if not d.get('date') or not d.get('group'):
            continue
        text = str(d.get('marks') or '').lower()
        rec = {'date': d['date'].isoformat(), 'group': d['group'], 'w': w,
               'marks': {key: True for key, label in MARKS if label in text}}
        for k in ('starch', 'cows', 'comment'):
            if d.get(k) not in (None, ''):
                rec[k] = d[k]
        recs.append({'id': uuid.uuid4().hex, 'kind': 'manure', 'data': rec, 'updatedAt': now, 'author': 'импорт из Excel'})
        n_manure += 1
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
        recs.append({'id': 'settings', 'kind': 'settings', 'data': st, 'updatedAt': now, 'author': 'импорт из Excel'})
    push(recs)
    print('Загружено: замесов %d, строк потребления %d, промывок %d' % (len(order), sum(1 for r in recs if r['kind'] == 'intake'), n_manure))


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


class Handler(BaseHTTPRequestHandler):
    server_version = 'TMRSieve/' + VERSION

    def log_message(self, fmt, *args):
        if os.environ.get('TMR_QUIET'):
            return
        sys.stderr.write('%s  %s\n' % (datetime.datetime.now().strftime('%H:%M:%S'), fmt % args))

    def send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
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
        try:
            return json.loads(self.rfile.read(n).decode('utf-8') or '{}')
        except ValueError:
            raise HttpError('Некорректный JSON', 400)

    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        try:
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
                    addrs, vpn = phone_addresses()
                    NET_INFO['addrs'] = addrs
                    NET_INFO['vpn'] = vpn
                with db() as con:
                    did = db_id(con)
                port = NET_INFO['port']
                addrs = [{'ip': a, 'name': n, 'url': 'http://%s:%d' % (a, port)} for a, n in NET_INFO['addrs']] if port else []
                return self.send_json({
                    'version': VERSION,
                    'telegram': telegram_ready(),
                    'dbId': did,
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
                name = 'Журнал просевов TMR %s.xlsx' % datetime.date.today().strftime('%d.%m.%Y')
                self.send_response(200)
                self.send_header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
                self.send_header('Content-Disposition', "attachment; filename*=UTF-8''" + urllib.parse.quote(name))
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                return self.wfile.write(body)
            return self.static(url.path)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            return
        except HttpError as e:
            self.send_json({'error': str(e)}, e.status)
        except Exception as e:                                  # ошибка доходит до человека, а не теряется в консоли
            self.send_json({'error': str(e)}, 500)

    def do_HEAD(self):
        self.send_response(200)
        self.end_headers()

    def do_POST(self):
        url = urllib.parse.urlparse(self.path)
        try:
            body = self.read_json()
            if url.path == '/api/push':
                return self.send_json(push(body.get('records') or []))
            if url.path == '/api/restore':
                rid = str(body.get('id') or '').strip()
                if not rid:
                    raise HttpError('Не указан id записи', 400)
                raw_rev = body.get('rev')
                target_rev = None
                if raw_rev is not None:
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
                    png = base64.b64decode(body['png'].split(',', 1)[-1])
                res = telegram_send(str(body.get('text') or ''), png)
                return self.send_json({'ok': bool(res.get('ok'))})
            self.send_json({'error': 'Нет такого адреса'}, 404)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            return
        except HttpError as e:
            self.send_json({'error': str(e)}, e.status)
        except Exception as e:
            self.send_json({'error': str(e)}, 500)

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
        self.send_header('Cache-Control', 'no-cache')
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


def phone_addresses():
    """Адреса, по которым компьютер виден телефону: только настоящие сетевые карты (Wi-Fi, кабель).

    Адреса VPN и виртуальных адаптеров (Hyper-V, WSL) телефону не подходят, поэтому не показываются.
    Возвращает ([(адрес, имя адаптера)], включён_ли_VPN).
    """
    if os.name == 'nt':
        try:
            import subprocess
            cmd = ("[Console]::OutputEncoding=[Text.Encoding]::UTF8; "
                   "$phys = Get-NetAdapter -Physical | Where-Object Status -eq 'Up'; "
                   "$phys | Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | "
                   "ForEach-Object { 'A|' + $_.IPAddress + '|' + $_.InterfaceAlias }; "
                   "Get-NetAdapter | Where-Object { $_.Status -eq 'Up' -and $_.InterfaceDescription -match "
                   "'WireGuard|Wintun|TAP-|Amnezia|OpenVPN|sing-tun|tun2socks|Clash|Hiddify|Nekoray|Tailscale|ZeroTier|NordLynx|ProtonVPN|Outline' } | ForEach-Object { 'V|' + $_.Name }")
            res = subprocess.run(
                ['powershell', '-NoProfile', '-Command', cmd],
                capture_output=True,
                timeout=8,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
            )
            lines = res.stdout.decode('utf-8', 'replace').splitlines()
            addrs = [tuple(l.split('|')[1:3]) for l in lines if l.startswith('A|') and not l.split('|')[1].startswith('169.254.')]
            if addrs:
                return addrs, any(l.startswith('V|') for l in lines)
        except Exception:
            pass                                          # не получилось спросить систему — покажем всё, что знаем
    return [(a, '') for a in lan_addresses()], False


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
            k32.SetConsoleTitleW('Просевы TMR v' + VERSION)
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
            tray.show_error_box('Просевы TMR — ошибка запуска', full)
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
            init_db()
            return import_book(imp_arg, '--force' in args)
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
        if want > 0 and already_running(want):
            url = 'http://localhost:%d' % want
            print('«Просевы TMR» уже запущены: %s' % url, flush=True)
            if not no_browser:
                webbrowser.open(url)
            if not NO_CONSOLE:
                pause_if_frozen()
            return
        check_data_dir()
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
        addrs, vpn = phone_addresses()
        NET_INFO['port'] = port
        NET_INFO['addrs'] = addrs
        NET_INFO['vpn'] = vpn
        local_url = 'http://localhost:%d' % port
        print('«Просевы TMR» v%s запущены. База: %s' % (VERSION, DB_PATH), flush=True)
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
                    refresh_addrs=phone_addresses,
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
