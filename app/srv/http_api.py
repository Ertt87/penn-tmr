# -*- coding: utf-8 -*-
"""HTTP-сервер, маршрутизация REST API, раздача статики и защита от CSRF/Host/XSS."""
import base64
import datetime
import gzip
import hashlib
import ipaddress
import json
import mimetypes
import os
import re
import socket
import sys
import traceback
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from srv import backups, dairyplan_http, db, excel_io, kepler, state, telegram, updater, weather, win_net


class Server(ThreadingHTTPServer):
    # В Windows разрешение повторного использования адреса позволило бы запустить второй сервер
    # на уже занятом порту — тогда запросы уходили бы то в одну базу, то в другую.
    allow_reuse_address = False
    request_queue_size = 64

    def handle_error(self, request, client_address):
        exc = sys.exc_info()[1]
        if isinstance(exc, (BrokenPipeError, ConnectionResetError, ConnectionAbortedError)):
            return
        super().handle_error(request, client_address)


def _reject_json_constant(val):
    raise state.HttpError('Недопустимое значение в JSON (%s)' % val, 400)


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
    extra = state.CONFIG.get('allowed_hosts') or []
    return host in {str(h).strip().lower() for h in extra if h}


_assets = {}                                       # путь файла → (признак версии, содержимое, хэш)
_ASSET_REF_RE = re.compile(rb'((?:src|href)=")([\w.-]+\.(?:js|css))(?:\?[^"]*)?"')


def read_asset(full):
    st = os.stat(full)
    key = (st.st_mtime_ns, st.st_size)
    hit = _assets.get(full)
    if hit is None or hit[0] != key:
        with open(full, 'rb') as f:
            body = f.read()
        hit = _assets[full] = (key, body, hashlib.sha256(body).hexdigest()[:16])
    return hit[1], hit[2]


def stamp_assets(html):
    """Вписать в страницу хэши скриптов и стилей: браузер хранит их у себя и скачивает заново, только когда они изменились."""
    def ref(m):
        try:
            digest = read_asset(os.path.join(state.STATIC, m.group(2).decode('ascii')))[1]
        except OSError:
            return m.group(0)
        return m.group(1) + m.group(2) + b'?v=' + digest.encode('ascii') + b'"'
    return _ASSET_REF_RE.sub(ref, html)


class Handler(BaseHTTPRequestHandler):
    server_version = 'TMRSieve/' + state.VERSION
    pilot_receiver = False

    def setup(self):
        super().setup()
        self.request.settimeout(state.SOCKET_TIMEOUT)

    def log_message(self, fmt, *args):
        if os.environ.get('TMR_QUIET') or '/api/dairyplan/' in getattr(self, 'requestline', ''):
            return
        sys.stderr.write('%s  %s\n' % (datetime.datetime.now().strftime('%H:%M:%S'), fmt % args))

    def send_security_headers(self, is_html=False):
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('X-Frame-Options', 'DENY')
        self.send_header('Referrer-Policy', 'no-referrer')
        if is_html:
            self.send_header('Content-Security-Policy', state.CSP_HTML)

    def check_request_security(self, is_write=False):
        host = (self.headers.get('Host') or '').strip()
        if not _is_allowed_host(host):
            raise state.HttpError('Запрещённый Host', 403)
        origin = (self.headers.get('Origin') or '').strip()
        if origin:
            parsed = urllib.parse.urlparse(origin)
            if parsed.scheme not in ('http', 'https') or not parsed.netloc:
                raise state.HttpError('Запрещённый Origin', 403)
            if host and parsed.netloc.lower() != host.lower():
                raise state.HttpError('Запрещённый межсайтовый запрос', 403)
        if is_write:
            sec_site = (self.headers.get('Sec-Fetch-Site') or '').strip().lower()
            if sec_site == 'cross-site':
                raise state.HttpError('Запрещённый межсайтовый запрос', 403)
            ctype = (self.headers.get('Content-Type') or '').split(';', 1)[0].strip().lower()
            if ctype != 'application/json':
                raise state.HttpError('Ожидается Content-Type: application/json', 415)

    def _write_body(self, status, ctype, body, is_html=False, cache_control='no-store', compressible=False):
        out = body
        use_gzip = False
        if compressible and len(body) >= 1024:
            ae = (self.headers.get('Accept-Encoding') or '').lower()
            if 'gzip' in ae:
                out = gzip.compress(body, compresslevel=5)
                use_gzip = True
        self.send_response(status)
        self.send_header('Content-Type', ctype)
        if use_gzip:
            self.send_header('Content-Encoding', 'gzip')
        if compressible:
            self.send_header('Vary', 'Accept-Encoding')
        self.send_header('Content-Length', str(len(out)))
        self.send_header('Cache-Control', cache_control)
        self.send_security_headers(is_html)
        self.end_headers()
        self.wfile.write(out)

    def send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False, allow_nan=False).encode('utf-8')
        self._write_body(status, 'application/json; charset=utf-8', body, is_html=False, cache_control='no-store', compressible=True)

    def read_json(self):
        try:
            n = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            raise state.HttpError('Некорректный Content-Length', 400)
        if n < 0:
            raise state.HttpError('Некорректный размер запроса', 400)
        if n > state.MAX_BODY:
            raise state.HttpError('Слишком большой запрос', 413)
        raw = self.rfile.read(n)
        try:
            text = raw.decode('utf-8')
        except UnicodeDecodeError:
            raise state.HttpError('Некорректная кодировка UTF-8', 400)
        try:
            obj = json.loads(text or '{}', parse_constant=_reject_json_constant)
        except state.HttpError:
            raise
        except ValueError:
            raise state.HttpError('Некорректный JSON', 400)
        if not isinstance(obj, dict):
            raise state.HttpError('Тело запроса должно быть JSON-объектом', 400)
        return obj

    def _log_internal_error(self):
        sys.stderr.write('[%s] HTTP 500 %s\n%s\n' % (
            datetime.datetime.now().isoformat(timespec='seconds'),
            self.path,
            traceback.format_exc(),
        ))

    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        try:
            if url.path.startswith('/api/dairyplan/'):
                return dairyplan_http.dispatch(self, url, False)
            if url.path.startswith('/api/'):
                self.check_request_security(is_write=False)
            if url.path == '/api/sync':
                raw_since = urllib.parse.parse_qs(url.query).get('since', ['0'])[0]
                try:
                    since = int(raw_since)
                except ValueError:
                    raise state.HttpError('Некорректный параметр since', 400)
                if since < 0:
                    raise state.HttpError('Некорректный параметр since', 400)
                return self.send_json(db.sync_since(since))
            if url.path == '/api/info':
                qs = urllib.parse.parse_qs(url.query)
                port = self.server.server_port
                if self.pilot_receiver:
                    # addrs содержит только адреса для подключения с других устройств.
                    phone_addrs, vpn = (), False
                else:
                    refresh = qs.get('refresh', ['0'])[0] == '1'
                    phone_addrs, vpn = win_net.get_cached_phone_addresses(max_age=2.0, refresh=refresh)
                with db.db_tx(write=False) as con:
                    did = db.db_id(con)
                    ep = db.db_epoch(con)
                addrs = [{'ip': a, 'name': n, 'url': 'http://%s:%d' % (a, port)} for a, n in phone_addrs]
                info = {
                    'version': state.VERSION,
                    'telegram': telegram.telegram_ready(),
                    'kepler': kepler.kepler_ready(),
                    'launchMode': 'exe' if state.FROZEN else 'source',
                    'pilotReceiver': self.pilot_receiver,
                    'dairyplanQuick': dairyplan_http.quick_available(self),
                    'canSelfUpdate': not self.pilot_receiver and updater.can_self_update(),
                    'repo': updater.public_repo_slug(),
                    'updateHint': None if self.pilot_receiver else updater.get_cached_status(),
                    'dbId': did,
                    'epoch': ep,
                    'port': port,
                    'addrs': addrs,
                    'vpn': vpn,
                    'maxRecordsPerPush': state.MAX_RECORDS_PER_PUSH,
                    'maxBodyBytes': state.MAX_BODY,
                }
                if (not self.pilot_receiver
                        and _extract_host(self.headers.get('Host')) in ('localhost', '127.0.0.1', '::1')
                        and 'Origin' not in self.headers
                        and 'Sec-Fetch-Site' not in self.headers
                        and self.headers.get('X-TMR-Update-Version') == state.VERSION):
                    proof = updater.startup_proof(self.client_address[0], self.headers.get('X-TMR-Update-Challenge'))
                    if proof:
                        info['updateStartupProof'] = proof
                return self.send_json(info)
            if url.path == '/api/update/check':
                qs = urllib.parse.parse_qs(url.query)
                force = qs.get('force', ['0'])[0] == '1'
                return self.send_json(updater.check_update(force=force))
            if url.path == '/api/kepler/config':
                return self.send_json(kepler.kepler_config_public())
            if url.path == '/api/kepler/capabilities':
                qs = urllib.parse.parse_qs(url.query)
                qdate = qs.get('date', [''])[0].strip()
                return self.send_json(kepler.kepler_detect_capabilities(qdate))
            if url.path == '/api/kepler/groups':
                return self.send_json(kepler.kepler_fetch_groups())
            if url.path == '/api/kepler/mixers':
                return self.send_json(kepler.kepler_fetch_mixers())
            if url.path == '/api/kepler/unloads':
                qs = urllib.parse.parse_qs(url.query)
                qdate = qs.get('date', [''])[0].strip()
                return self.send_json(kepler.kepler_fetch_daily_unloads(qdate))
            if url.path == '/api/weather':
                qs = urllib.parse.parse_qs(url.query)
                return self.send_json(weather.weather_info(qs.get('from', [''])[0].strip(), qs.get('to', [''])[0].strip()))
            if url.path == '/api/history':
                rid = urllib.parse.parse_qs(url.query).get('id', [''])[0].strip()
                if not rid:
                    raise state.HttpError('Не указан id записи', 400)
                return self.send_json(db.record_history(rid))
            if url.path == '/api/trash':
                return self.send_json(db.trash_records())
            if url.path == '/api/backups':
                return self.send_json(backups.backups_info())
            if url.path == '/api/backup/download':
                qs = urllib.parse.parse_qs(url.query)
                if qs.get('current', [''])[0] == '1':
                    body = backups.export_sqlite_snapshot_bytes()
                    dl_name = 'Анализ кормления база %s.sqlite' % datetime.date.today().strftime('%d.%m.%Y')
                else:
                    bname = qs.get('name', [''])[0].strip()
                    fpath = backups._find_backup_file(bname)
                    with open(fpath, 'rb') as f:
                        body = f.read()
                    dl_name = os.path.basename(fpath)
                self.send_response(200)
                self.send_header('Content-Type', 'application/octet-stream')
                self.send_header('Content-Disposition', "attachment; filename*=UTF-8''" + urllib.parse.quote(dl_name))
                self.send_header('Content-Length', str(len(body)))
                self.send_header('Cache-Control', 'no-store')
                self.send_security_headers(False)
                self.end_headers()
                return self.wfile.write(body)
            if url.path == '/api/export.xlsx':
                qs = urllib.parse.parse_qs(url.query)
                flt = {}
                if qs.get('from', [''])[0].strip():
                    flt['date_from'] = qs['from'][0].strip()
                if qs.get('to', [''])[0].strip():
                    flt['date_to'] = qs['to'][0].strip()
                if 'sections' in qs:
                    raw_s = qs['sections'][0].strip()
                    flt['sections'] = [x.strip() for x in raw_s.split(',') if x.strip()] if raw_s else []
                if qs.get('filterGroups', [''])[0] == '1':
                    flt['filter_groups'] = True
                    flt['groups'] = qs.get('g', [])
                body = excel_io.export_xlsx(flt or None)
                name = 'Анализ кормления %s.xlsx' % datetime.date.today().strftime('%d.%m.%Y')
                self.send_response(200)
                self.send_header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
                self.send_header('Content-Disposition', "attachment; filename*=UTF-8''" + urllib.parse.quote(name))
                self.send_header('Content-Length', str(len(body)))
                self.send_header('Cache-Control', 'no-store')
                self.send_security_headers(False)
                self.end_headers()
                return self.wfile.write(body)
            return self.static(url.path, url.query)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, socket.timeout):
            return
        except state.HttpError as e:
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
            if url.path.startswith('/api/dairyplan/'):
                return dairyplan_http.dispatch(self, url, True)
            self.check_request_security(is_write=True)
            body = self.read_json()
            if url.path == '/api/push':
                if body.get('client') != state.VERSION:
                    # Код 426 старые страницы понимают как общую ошибку: записи остаются у них в очереди. Время в тексте меняется,
                    # поэтому подсказка у них всплывает раз в минуту, а не один раз: своей надписи «Обновите страницу» там не появится.
                    raise state.HttpError('Программа на компьютере фермы обновлена до v%s — обновите страницу. '
                                          'Записи сохранены в этом устройстве (%s).' % (state.VERSION, datetime.datetime.now().strftime('%H:%M')), 426)
                recs = body.get('records')
                if recs is None:
                    recs = []
                return self.send_json(db.push(
                    recs,
                    require_binding=True,
                    expected_db_id=body.get('expectedDbId'),
                    expected_epoch=body.get('expectedEpoch'),
                    expected_min_rev=body.get('expectedRev'),
                ))
            if url.path == '/api/restore':
                rid = str(body.get('id') or '').strip()
                if not rid:
                    raise state.HttpError('Не указан id записи', 400)
                raw_rev = body.get('rev')
                target_rev = None
                if raw_rev is not None:
                    if isinstance(raw_rev, bool):
                        raise state.HttpError('Некорректная ревизия', 400)
                    try:
                        target_rev = int(raw_rev)
                    except (TypeError, ValueError):
                        raise state.HttpError('Некорректная ревизия', 400)
                # Клиент без поля replace не подтверждал замену: ни одна действующая запись не вытесняется.
                replace = body.get('replace')
                return self.send_json(db.restore_record(
                    rid, target_rev, str(body.get('author') or ''),
                    expected_db_id=body.get('expectedDbId'), expected_epoch=body.get('expectedEpoch'),
                    expected_min_rev=body.get('expectedRev'),
                    replace=[] if replace is None else replace, op_id=body.get('opId'),
                ))
            if url.path == '/api/backup/create':
                with state.LOCK:
                    created_path = backups.backup_db(prefix='tmr-manual', force=True)
                res = backups.backups_info()
                res['created'] = os.path.basename(created_path) if created_path else ''
                return self.send_json(res)
            if url.path == '/api/backup/config':
                return self.send_json(backups.configure_backup_dir(body.get('extraDir')))
            if url.path == '/api/kepler/config':
                return self.send_json(kepler.configure_kepler(body.get('url'), body.get('token'), clear=bool(body.get('clear'))))
            if url.path == '/api/kepler/sync-range':
                return self.send_json(kepler.kepler_sync_range(
                    body.get('dates'), str(body.get('author') or ''), body.get('context'),
                    expected_db_id=body.get('expectedDbId'), expected_epoch=body.get('expectedEpoch'),
                    expected_min_rev=body.get('expectedRev'),
                ))
            if url.path == '/api/weather/config':
                return self.send_json(weather.configure_weather(body.get('place'), clear=bool(body.get('clear'))))
            if url.path == '/api/backup/restore':
                bname = str(body.get('name') or '').strip()
                if not bname:
                    raise state.HttpError('Не указано имя резервной копии', 400)
                return self.send_json(backups.restore_backup_file(bname))
            if url.path == '/api/update/apply':
                return self.send_json(updater.apply_update(expected_version=str(body.get('expectedVersion') or '').strip()))
            if url.path == '/api/telegram':
                if not telegram.telegram_ready():
                    return self.send_json({'error': 'Бот не настроен: впишите ключ и чат в config.json на компьютере с базой.'}, 400)
                png = None
                if body.get('png'):
                    if not isinstance(body['png'], str):
                        raise state.HttpError('Некорректное изображение PNG', 400)
                    try:
                        png = base64.b64decode(body['png'].split(',', 1)[-1])
                    except Exception:
                        raise state.HttpError('Некорректное изображение PNG', 400)
                try:
                    res = telegram.telegram_send(str(body.get('text') or ''), png)
                except RuntimeError as e:
                    raise state.HttpError(str(e), 502)
                return self.send_json({'ok': bool(res.get('ok'))})
            self.send_json({'error': 'Нет такого адреса'}, 404)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, socket.timeout):
            return
        except state.HttpError as e:
            # У конфликтов записей есть код и список расхождений.
            self.send_json(dict(getattr(e, 'payload', ()), error=str(e)), e.status)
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

    def static(self, path, query=''):
        rel = 'index.html' if path in ('', '/') else path.lstrip('/')
        full = os.path.normpath(os.path.join(state.STATIC, rel))
        if not full.startswith(state.STATIC + os.sep) or not os.path.isfile(full):
            return self.send_json({'error': 'Нет такой страницы'}, 404)
        ext = os.path.splitext(full)[1].lower()
        ctype = self.STATIC_MIME.get(ext)
        if not ctype:
            ctype = mimetypes.guess_type(full)[0] or 'application/octet-stream'
            if ctype.startswith('text/') or ctype in ('application/javascript', 'application/json'):
                ctype += '; charset=utf-8'
        body, digest = read_asset(full)
        cache_hdr = 'no-store' if ext in ('.html', '.js', '.css') else 'no-cache'
        if ext == '.html':
            body = stamp_assets(body)
        elif urllib.parse.parse_qs(query).get('v') == [digest]:
            cache_hdr = 'public, max-age=31536000, immutable'       # адрес меняется вместе с содержимым
        can_zip = ext in ('.html', '.js', '.css', '.json', '.svg')
        self._write_body(200, ctype, body, is_html=(ext == '.html'), cache_control=cache_hdr, compressible=can_zip)
