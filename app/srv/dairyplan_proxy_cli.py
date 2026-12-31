# -*- coding: utf-8 -*-
"""Узкий защищённый HTTPS-мост DairyPlan для второго ПК (запуск из TMR.exe или CLI)."""
import ctypes
from ctypes import wintypes
import datetime
import errno
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import os
from pathlib import Path
import re
import signal
import ssl
import stat
import sys
import tempfile
import threading
import time
import urllib.parse

if __package__:
    from .dairyplan_admin import CommandParser, ParameterError, integer_port
else:
    from dairyplan_admin import CommandParser, ParameterError, integer_port

RUN = '/api/dairyplan/agent/run'
ROUTES = ('/api/dairyplan/import', '/api/dairyplan/heartbeat', RUN)
_BOUND_KEYS = {'expectedDbId', 'expectedEpoch', 'sourceId', 'sourceEpoch', 'streamId', 'scope'}
_MAX_CERT_BYTES = 262144
_MAX_LOG_BYTES = 2 * 1024 * 1024
_TITLE = 'Анализ кормления — мост DairyPlan'
_DEVICE_RE = re.compile(r'^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)(?:\..*)?$', re.I)

FROZEN = bool(getattr(sys, 'frozen', False))
EXE_DIR = (
    os.path.dirname(os.path.abspath(sys.executable))
    if FROZEN
    else os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
)


class _TlsConfigError(ValueError):
    """Безопасное сообщение об ошибке настройки TLS/моста без вывода секретов."""


def _usable_ipv4(value):
    addr = value if isinstance(value, ipaddress.IPv4Address) else ipaddress.IPv4Address(value)
    if addr.is_unspecified or addr.is_multicast or addr == ipaddress.IPv4Address('255.255.255.255'):
        raise ValueError('Укажите конкретный IPv4-адрес узла, а не 0.0.0.0 или широковещательный адрес.')
    return addr


def ipv4(value):
    try:
        addr = ipaddress.IPv4Address(value)
    except ValueError as exc:
        raise ParameterError('Укажите IPv4-адрес.') from exc
    if addr.is_unspecified or addr.is_multicast or addr == ipaddress.IPv4Address('255.255.255.255'):
        raise ParameterError('Укажите конкретный IPv4-адрес узла, а не 0.0.0.0 или широковещательный адрес.')
    return addr


def _check_local_regular_path(raw_path, label, *, must_exist=True):
    if raw_path is None:
        raise _TlsConfigError(f'Укажите путь {label}.')
    text = os.fspath(raw_path)
    if not isinstance(text, str) or not text.strip() or len(text) > 1024:
        raise _TlsConfigError(f'Проверьте путь {label}.')
    if text.startswith(('\\\\', '//')):
        raise _TlsConfigError(f'Путь {label} должен находиться на локальном диске, а не в сетевой папке.')
    path = Path(text)
    if os.name == 'nt':
        tail = text[len(path.drive):]
        if ':' in tail:
            raise _TlsConfigError(f'Проверьте локальный путь {label}.')
        if any(_DEVICE_RE.match(part.strip()) for part in path.parts if part not in (path.drive, '\\', '/')):
            raise _TlsConfigError(f'Недопустимое имя файла в {label}.')
    for candidate in (path, *path.parents):
        try:
            st = candidate.lstat()
        except FileNotFoundError:
            if must_exist and candidate == path:
                raise
            continue
        if getattr(st, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT or stat.S_ISLNK(st.st_mode):
            raise _TlsConfigError(f'Путь {label} не должен использовать символические ссылки или перенаправления.')
        if candidate == path and not stat.S_ISREG(st.st_mode):
            raise _TlsConfigError(f'Путь {label} должен указывать на обычный локальный файл.')
    return path


def _validate_tls_files(cert, key):
    cert_path = _check_local_regular_path(cert, '--cert', must_exist=True)
    key_path = _check_local_regular_path(key, '--key', must_exist=True)
    cert_stat = cert_path.lstat()
    key_stat = key_path.lstat()
    if not (0 < cert_stat.st_size <= _MAX_CERT_BYTES and 0 < key_stat.st_size <= _MAX_CERT_BYTES):
        raise _TlsConfigError('Недопустимый размер файла TLS. Проверьте файлы --cert и --key.')
    if (os.path.normcase(os.path.abspath(cert_path)) == os.path.normcase(os.path.abspath(key_path))
            or cert_path.resolve() == key_path.resolve()):
        raise _TlsConfigError('Сертификат (--cert) и закрытый ключ (--key) должны находиться в разных файлах.')
    cert_raw = cert_path.read_bytes()
    key_raw = key_path.read_bytes()
    try:
        if b'PRIVATE KEY' in cert_raw:
            raise _TlsConfigError(
                'Файл сертификата (--cert) содержит закрытый ключ. Разделите публичный сертификат и ключ по разным файлам.'
            )
        if b'-----BEGIN CERTIFICATE-----' not in cert_raw or b'-----END CERTIFICATE-----' not in cert_raw:
            raise _TlsConfigError('Файл --cert не содержит публичного сертификата в формате PEM.')
        if b'ENCRYPTED' in key_raw:
            raise _TlsConfigError(
                'Закрытый ключ зашифрован паролем. Используйте незашифрованный PEM-ключ в закрытой папке.'
            )
        if b'PRIVATE KEY-----' not in key_raw:
            raise _TlsConfigError('Файл --key не содержит закрытого ключа в формате PEM.')
    finally:
        del cert_raw, key_raw
    return cert_path, key_path


class Receiver(ThreadingHTTPServer):
    allow_reuse_address = False
    request_queue_size = 32

    def __init__(self, address, agent_ip, upstream_port, cert, key):
        host_ip = _usable_ipv4(address[0])
        port = address[1]
        if type(port) is not int or not 0 <= port <= 65535:
            raise ValueError('Укажите порт HTTPS от 1 до 65535 или 0.')
        if type(upstream_port) is not int or not 1 <= upstream_port <= 65535:
            raise ValueError('Укажите порт приёмника от 1 до 65535.')
        if port != 0 and port == upstream_port:
            raise _TlsConfigError('Порт HTTPS (--port) должен отличаться от порта локального приёмника (--upstream-port).')
        self.agent_ip = _usable_ipv4(agent_ip)
        self.upstream_port = upstream_port
        cert_path, key_path = _validate_tls_files(cert, key)
        self.context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.context.minimum_version = ssl.TLSVersion.TLSv1_2
        self.context.load_cert_chain(os.fspath(cert_path), os.fspath(key_path), password=lambda: '')
        super().__init__((str(host_ip), port), _Handler)

    def verify_request(self, request, addr):
        try:
            return ipaddress.ip_address(addr[0]) == self.agent_ip
        except ValueError:
            return False

    def finish_request(self, request, client_address):
        request.settimeout(20)
        try:
            with self.context.wrap_socket(request, server_side=True) as secure:
                super().finish_request(secure, client_address)
        except OSError:
            pass

    def handle_error(self, request, client_address):
        # Не выводить сырые заголовки, параметры или стектрейсы внешнего соединения.
        pass


class _Handler(BaseHTTPRequestHandler):
    server_version = 'TMRSieveProxy'
    sys_version = ''

    def log_message(self, fmt, *args):
        pass

    def do_GET(self):
        lengths = self.headers.get_all('Content-Length', [])
        if (not self.path.startswith(RUN + '?') or '#' in self.path
                or 'Transfer-Encoding' in self.headers
                or len(lengths) > 1 or (lengths and lengths[0] != '0')):
            return self.send_error(404)
        values = urllib.parse.parse_qs(self.path.split('?', 1)[1], keep_blank_values=True)
        if set(values) != _BOUND_KEYS or any(len(v) != 1 for v in values.values()):
            return self.send_error(400)
        self._forward('GET', RUN + '?' + urllib.parse.urlencode(values, doseq=True), None)

    def do_POST(self):
        h = self.headers
        lengths = h.get_all('Content-Length', [])
        if 'Transfer-Encoding' in h or len(lengths) != 1 or not lengths[0].isascii() or not lengths[0].isdigit():
            return self.send_error(400)
        if len(lengths[0]) > 8 or int(lengths[0]) > 1024 * 1024:
            return self.send_error(413)
        size = int(lengths[0])
        data = self.rfile.read(size)
        if len(data) != size:
            return self.send_error(400)
        # Не оставлять непрочитанный TLS-фрейм при возврате ошибки (RST на Windows).
        if self.path not in ROUTES:
            return self.send_error(404)
        if len(h.get_all('Content-Type', [])) != 1 or h.get_content_type() != 'application/json':
            return self.send_error(415)
        self._forward('POST', self.path, data)

    def _forward(self, method, path, data):
        h = self.headers
        auths = h.get_all('Authorization', [])
        if ('Origin' in h or 'Sec-Fetch-Site' in h or 'Cookie' in h or 'X-DairyPlan-Admin' in h
                or len(auths) != 1 or not auths[0].startswith('Bearer ')):
            return self.send_error(403)
        token = auths[0][7:]
        if not token or not token.isascii() or not token.isprintable() or ' ' in token:
            return self.send_error(403)
        upstream = http.client.HTTPConnection('127.0.0.1', self.server.upstream_port, timeout=30)
        try:
            upstream.request(method, path, data, {'Content-Type': 'application/json',
                                                  'Authorization': 'Bearer ' + token})
            response = upstream.getresponse()
            body = response.read(65537)
            srv_hdr = response.headers.get('Server') or ''
            if (len(body) > 65536 or response.headers.get_content_type() != 'application/json'
                    or not srv_hdr.startswith('TMRSieve/')):
                return self.send_error(502)
            self.send_response(response.status)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (OSError, http.client.HTTPException, ValueError):
            self.send_error(502)
        finally:
            upstream.close()


class _ParseOutcome(Exception):
    def __init__(self, status, message, *, is_help=False):
        super().__init__(message)
        self.status = status
        self.message = message or ''
        self.is_help = is_help


class _ProxyParser(CommandParser):
    def print_help(self, file=None):
        raise _ParseOutcome(0, self.format_help(), is_help=True)

    def exit(self, status=0, message=None):
        raise _ParseOutcome(status, message or '', is_help=(status == 0 and not message))


def _show_box(message, *, error=True):
    if os.name != 'nt':
        return
    try:
        user32 = ctypes.WinDLL('user32', use_last_error=True)
        user32.MessageBoxW.argtypes = [wintypes.HANDLE, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.UINT]
        user32.MessageBoxW.restype = ctypes.c_int
        flags = 0x00000010 if error else 0x00000040  # MB_ICONERROR | MB_ICONINFORMATION
        user32.MessageBoxW(None, str(message), _TITLE, flags)
    except Exception:
        pass


def _rotate_and_open_log(path):
    if path.exists() and path.stat().st_size > _MAX_LOG_BYTES:
        old = Path(str(path) + '.old')
        try:
            os.replace(path, old)
        except OSError:
            pass
    return open(path, 'a', encoding='utf-8', errors='replace', buffering=1)


def _open_log_stream(explicit_log, *, had_console, protected_paths=()):
    protected = {os.path.normcase(os.path.abspath(p)) for p in protected_paths if p}
    if explicit_log is not None:
        log_path = _check_local_regular_path(explicit_log, '--log', must_exist=False)
        if os.path.normcase(os.path.abspath(log_path)) in protected:
            raise _TlsConfigError('Файл журнала (--log) не должен совпадать с файлами сертификата или ключа.')
        try:
            log_path.parent.mkdir(parents=True, exist_ok=True)
            # Повторно проверяем после создания каталогов, что целевой файл не ссылка и не каталог.
            log_path = _check_local_regular_path(log_path, '--log', must_exist=False)
            return _rotate_and_open_log(log_path), str(log_path.resolve())
        except _TlsConfigError:
            raise
        except OSError as exc:
            raise _TlsConfigError('Не удалось открыть файл журнала. Проверьте путь --log и права записи.') from exc
    if had_console:
        return None, None
    # Без консоли пишем рядом с EXE (или в рабочую/временную папку), никогда не обращаясь к data/.
    seen = set()
    for directory in (EXE_DIR, os.getcwd(), tempfile.gettempdir()):
        if not directory:
            continue
        norm = os.path.normcase(os.path.abspath(directory))
        if norm in seen:
            continue
        seen.add(norm)
        candidate = Path(directory) / 'dairyplan-proxy.log'
        if os.path.normcase(os.path.abspath(candidate)) in protected:
            continue
        try:
            _check_local_regular_path(candidate, '--log', must_exist=False)
            return _rotate_and_open_log(candidate), str(candidate.resolve())
        except (OSError, _TlsConfigError):
            continue
    return None, None


class _Logger:
    def __init__(self, stream, path, *, had_console, allow_dialogs):
        self.stream = stream
        self.path = path
        self.had_console = had_console
        self.allow_dialogs = allow_dialogs
        self._lock = threading.Lock()

    def write(self, text, *, error=False):
        clean = text.rstrip('\n')
        stamp = datetime.datetime.now().isoformat(timespec='seconds')
        with self._lock:
            if self.stream is not None:
                try:
                    self.stream.write(f'[{stamp}] {clean}\n')
                    self.stream.flush()
                except OSError:
                    pass
            if self.had_console:
                target = sys.stderr if error else sys.stdout
                try:
                    target.write(clean + '\n')
                    target.flush()
                except OSError:
                    pass

    def notify(self, text, *, error=True):
        self.write(text, error=error)
        if self.allow_dialogs:
            full = text.rstrip('\n')
            if error and self.path:
                full += '\n\nЖурнал:\n' + self.path
            _show_box(full, error=error)

    def close(self):
        with self._lock:
            if self.stream is not None:
                try:
                    self.stream.close()
                except OSError:
                    pass
                self.stream = None


def _mutex_name(port):
    return f'Local\\TMRSieveDPProxy_{port}'


def _stop_event_name(port):
    return f'Local\\TMRSieveDPProxyStop_{port}'


def _win32_kernel():
    k32 = ctypes.WinDLL('kernel32', use_last_error=True)
    k32.CreateMutexW.argtypes = [wintypes.LPVOID, wintypes.BOOL, wintypes.LPCWSTR]
    k32.CreateMutexW.restype = wintypes.HANDLE
    k32.OpenMutexW.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR]
    k32.OpenMutexW.restype = wintypes.HANDLE
    k32.ReleaseMutex.argtypes = [wintypes.HANDLE]
    k32.ReleaseMutex.restype = wintypes.BOOL
    k32.CreateEventW.argtypes = [wintypes.LPVOID, wintypes.BOOL, wintypes.BOOL, wintypes.LPCWSTR]
    k32.CreateEventW.restype = wintypes.HANDLE
    k32.OpenEventW.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR]
    k32.OpenEventW.restype = wintypes.HANDLE
    k32.SetEvent.argtypes = [wintypes.HANDLE]
    k32.SetEvent.restype = wintypes.BOOL
    k32.ResetEvent.argtypes = [wintypes.HANDLE]
    k32.ResetEvent.restype = wintypes.BOOL
    k32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    k32.WaitForSingleObject.restype = wintypes.DWORD
    k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k32.OpenProcess.restype = wintypes.HANDLE
    k32.GetCurrentProcess.argtypes = []
    k32.GetCurrentProcess.restype = wintypes.HANDLE
    k32.QueryFullProcessImageNameW.argtypes = [
        wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)
    ]
    k32.QueryFullProcessImageNameW.restype = wintypes.BOOL
    k32.GetProcessTimes.argtypes = [
        wintypes.HANDLE, ctypes.POINTER(wintypes.FILETIME), ctypes.POINTER(wintypes.FILETIME),
        ctypes.POINTER(wintypes.FILETIME), ctypes.POINTER(wintypes.FILETIME),
    ]
    k32.GetProcessTimes.restype = wintypes.BOOL
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    k32.CloseHandle.restype = wintypes.BOOL
    return k32


def _filetime_int(ft):
    return (int(ft.dwHighDateTime) << 32) | int(ft.dwLowDateTime)


def _open_frozen_bootloader_parent(k32):
    """В PyInstaller --onefile отслеживает родительский загрузчик того же EXE.

    Если внешний процесс завершил загрузчик через TerminateProcess без дерева,
    рабочий процесс без консоли не остаётся сиротой и штатно закрывает сокет.
    """
    if os.name != 'nt' or not FROZEN or not hasattr(sys, '_MEIPASS'):
        return None
    ppid = os.getppid()
    if not ppid or ppid == os.getpid():
        return None
    # PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE
    handle = k32.OpenProcess(0x00101000, False, ppid)
    if not handle:
        return None
    keep = False
    try:
        buf = ctypes.create_unicode_buffer(2048)
        size = wintypes.DWORD(len(buf))
        if not k32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size)):
            return None
        my_buf = ctypes.create_unicode_buffer(2048)
        my_size = wintypes.DWORD(len(my_buf))
        me = k32.GetCurrentProcess()
        if k32.QueryFullProcessImageNameW(me, 0, my_buf, ctypes.byref(my_size)):
            my_image = my_buf.value
        else:
            my_image = os.path.abspath(sys.executable)
        if os.path.normcase(buf.value) != os.path.normcase(my_image):
            return None
        p_create, p_exit, p_kernel, p_user = (wintypes.FILETIME() for _ in range(4))
        s_create, s_exit, s_kernel, s_user = (wintypes.FILETIME() for _ in range(4))
        if (k32.GetProcessTimes(handle, ctypes.byref(p_create), ctypes.byref(p_exit),
                                ctypes.byref(p_kernel), ctypes.byref(p_user))
                and k32.GetProcessTimes(me, ctypes.byref(s_create), ctypes.byref(s_exit),
                                        ctypes.byref(s_kernel), ctypes.byref(s_user))):
            if _filetime_int(p_create) > _filetime_int(s_create):
                return None
        keep = True
        return handle
    finally:
        if not keep:
            k32.CloseHandle(handle)


class _WinLifecycle:
    def __init__(self, port, on_stop):
        self.port = port
        self.on_stop = on_stop
        self.k32 = _win32_kernel() if os.name == 'nt' else None
        self.mutex = None
        self.stop_event = None
        self.parent = None
        self._closed = threading.Event()
        self._thread = None

    def __enter__(self):
        if self.k32 is None:
            return self
        self.mutex = self.k32.CreateMutexW(None, True, _mutex_name(self.port))
        if self.mutex and ctypes.get_last_error() == 183:  # ERROR_ALREADY_EXISTS
            self.k32.WaitForSingleObject(self.mutex, 1000)
        self.stop_event = self.k32.CreateEventW(None, True, False, _stop_event_name(self.port))
        if self.stop_event:
            self.k32.ResetEvent(self.stop_event)
        self.parent = _open_frozen_bootloader_parent(self.k32)
        self._thread = threading.Thread(target=self._watch, name='DairyPlanProxyWatch', daemon=True)
        self._thread.start()
        return self

    def _watch(self):
        while not self._closed.is_set():
            if self.stop_event and self.k32.WaitForSingleObject(self.stop_event, 200) == 0:
                self.on_stop()
                return
            if not self.stop_event:
                self._closed.wait(0.2)
            if self.parent and self.k32.WaitForSingleObject(self.parent, 0) == 0:
                self.on_stop()
                return

    def __exit__(self, exc_type, exc, tb):
        self._closed.set()
        if self.k32 is None:
            return
        if self.stop_event:
            self.k32.SetEvent(self.stop_event)
        if self._thread is not None:
            self._thread.join(timeout=1.0)
        if self.parent:
            self.k32.CloseHandle(self.parent)
            self.parent = None
        if self.stop_event:
            self.k32.CloseHandle(self.stop_event)
            self.stop_event = None
        if self.mutex:
            self.k32.ReleaseMutex(self.mutex)
            self.k32.CloseHandle(self.mutex)
            self.mutex = None


def stop_running_proxy(port, timeout=10.0):
    if os.name != 'nt':
        return 1, 'Команда --stop поддерживается в Windows. В других ОС завершите процесс сигналом SIGTERM/Ctrl+C.'
    k32 = _win32_kernel()
    # EVENT_MODIFY_STATE = 0x0002, SYNCHRONIZE = 0x00100000
    ev = k32.OpenEventW(0x0002, False, _stop_event_name(port))
    if not ev:
        return 1, f'Мост DairyPlan на порту {port} сейчас не запущен.'
    mtx = k32.OpenMutexW(0x00100000, False, _mutex_name(port))
    try:
        if not k32.SetEvent(ev):
            return 1, f'Не удалось отправить сигнал остановки мосту DairyPlan на порту {port}.'
    finally:
        k32.CloseHandle(ev)
    if mtx:
        try:
            res = k32.WaitForSingleObject(mtx, max(100, int(timeout * 1000)))
            if res in (0x00000000, 0x00000080):  # WAIT_OBJECT_0, WAIT_ABANDONED
                k32.ReleaseMutex(mtx)
                return 0, f'Мост DairyPlan на порту {port} остановлен.'
            return 1, f'Мост DairyPlan на порту {port} не завершился за {int(timeout)} с. Проверьте активные соединения.'
        finally:
            k32.CloseHandle(mtx)
    time.sleep(0.2)
    return 0, f'Мост DairyPlan на порту {port} остановлен.'


class _ProxyTray:
    """Компактная иконка системного трея для управления HTTPS-мостом в TMR.exe без консоли."""
    CMD_COPY = 2001
    CMD_LOG = 2002
    CMD_QUIT = 2009

    def __init__(self, host, port, agent_ip, upstream_port, log_path, on_quit):
        import tray as _tray

        self._t = _tray
        self.host = host
        self.port = port
        self.url = f'https://{host}:{port}'
        self.agent_ip = str(agent_ip)
        self.upstream_port = upstream_port
        self.log_path = log_path
        self.on_quit = on_quit

        self._class_name = f'TMRSieveDPProxyTray_{port}_{os.getpid()}'
        self._hwnd = None
        self._hicon = None
        self._owns_icon = False
        self._icon_added = False
        self._quit_called = False
        self._wm_taskbar = _tray.user32.RegisterWindowMessageW('TaskbarCreated')
        self._wndproc = _tray.WNDPROC(self._handle_msg)

    def _nid(self, flags, info_title='', info_text=''):
        t = self._t
        nid = t.NOTIFYICONDATAW()
        nid.cbSize = ctypes.sizeof(t.NOTIFYICONDATAW)
        nid.hWnd = self._hwnd
        nid.uID = 2
        nid.uFlags = flags
        nid.uCallbackMessage = t.WM_TRAY
        nid.hIcon = self._hicon
        nid.szTip = f'Мост DairyPlan HTTPS · {self.host}:{self.port}'[:127]
        if info_text:
            nid.szInfoTitle = info_title[:63]
            nid.szInfo = info_text[:255]
            nid.dwInfoFlags = t.NIIF_INFO
        return nid

    def _add_icon(self):
        t = self._t
        if not self._hwnd or not self._hicon:
            return False
        nid = self._nid(t.NIF_MESSAGE | t.NIF_ICON | t.NIF_TIP)
        self._icon_added = bool(t.shell32.Shell_NotifyIconW(t.NIM_ADD, ctypes.byref(nid)))
        return self._icon_added

    def _remove_icon(self):
        t = self._t
        if self._icon_added and self._hwnd:
            nid = self._nid(0)
            t.shell32.Shell_NotifyIconW(t.NIM_DELETE, ctypes.byref(nid))
            self._icon_added = False

    def _trigger_quit(self):
        if not self._quit_called:
            self._quit_called = True
            if self.on_quit:
                self.on_quit()

    def _show_menu(self):
        t = self._t
        hmenu = t.user32.CreatePopupMenu()
        if not hmenu:
            return
        try:
            disabled = t.MF_STRING | t.MF_GRAYED | t.MF_DISABLED
            t.user32.AppendMenuW(hmenu, disabled, 0, f'Мост DairyPlan: {self.url}')
            t.user32.AppendMenuW(hmenu, disabled, 0, f'Агент: {self.agent_ip} → 127.0.0.1:{self.upstream_port}')
            t.user32.AppendMenuW(hmenu, t.MF_SEPARATOR, 0, None)
            t.user32.AppendMenuW(hmenu, t.MF_STRING, self.CMD_COPY, f'Скопировать адрес: {self.url}')
            if self.log_path and os.path.isfile(self.log_path):
                t.user32.AppendMenuW(hmenu, t.MF_STRING, self.CMD_LOG, 'Открыть журнал моста')
            t.user32.AppendMenuW(hmenu, t.MF_SEPARATOR, 0, None)
            t.user32.AppendMenuW(hmenu, t.MF_STRING, self.CMD_QUIT, 'Остановить мост DairyPlan')

            pt = t.POINT()
            t.user32.GetCursorPos(ctypes.byref(pt))
            t.user32.SetForegroundWindow(self._hwnd)
            cmd = t.user32.TrackPopupMenu(
                hmenu,
                t.TPM_LEFTALIGN | t.TPM_BOTTOMALIGN | t.TPM_RIGHTBUTTON | t.TPM_NONOTIFY | t.TPM_RETURNCMD,
                pt.x, pt.y, 0, self._hwnd, None,
            )
            t.user32.PostMessageW(self._hwnd, t.WM_NULL, 0, 0)
        finally:
            t.user32.DestroyMenu(hmenu)

        if cmd == self.CMD_COPY:
            if t.copy_to_clipboard(self.url) and self._icon_added and self._hwnd:
                nid = self._nid(t.NIF_INFO, info_title='Мост DairyPlan', info_text='Адрес скопирован: ' + self.url)
                t.shell32.Shell_NotifyIconW(t.NIM_MODIFY, ctypes.byref(nid))
        elif cmd == self.CMD_LOG and self.log_path and os.path.isfile(self.log_path):
            try:
                os.startfile(self.log_path)
            except OSError:
                pass
        elif cmd == self.CMD_QUIT:
            t.user32.PostMessageW(self._hwnd, t.WM_CLOSE, 0, 0)

    def _handle_msg(self, hwnd, msg, wparam, lparam):
        t = self._t
        if msg == self._wm_taskbar and self._wm_taskbar:
            self._add_icon()
            return 0
        if msg == t.WM_TRAY:
            event = lparam & 0xFFFF
            if event in (t.WM_LBUTTONUP, t.WM_RBUTTONUP, t.WM_LBUTTONDBLCLK):
                self._show_menu()
            return 0
        if msg in (t.WM_CLOSE, t.WM_QUERYENDSESSION, t.WM_ENDSESSION):
            if msg == t.WM_QUERYENDSESSION:
                return 1
            t.user32.DestroyWindow(hwnd)
            return 0
        if msg == t.WM_DESTROY:
            self._remove_icon()
            if self._owns_icon and self._hicon:
                t.user32.DestroyIcon(self._hicon)
            self._hicon = None
            self._hwnd = None
            t.user32.PostQuitMessage(0)
            return 0
        return t.user32.DefWindowProcW(hwnd, msg, wparam, lparam)

    def run(self, *, require_icon=False):
        t = self._t
        hinst = t.kernel32.GetModuleHandleW(None)
        exe = sys.executable if FROZEN else None
        self._hicon, self._owns_icon = t.load_tray_icon(exe)

        wc = t.WNDCLASSEXW()
        wc.cbSize = ctypes.sizeof(t.WNDCLASSEXW)
        wc.lpfnWndProc = self._wndproc
        wc.hInstance = hinst
        wc.hIcon = self._hicon
        wc.hIconSm = self._hicon
        wc.lpszClassName = self._class_name

        if not t.user32.RegisterClassExW(ctypes.byref(wc)):
            err = ctypes.get_last_error()
            if err != 1410:
                raise OSError(f'RegisterClassExW failed: {err}')
        try:
            self._hwnd = t.user32.CreateWindowExW(
                0, self._class_name, f'TMRSieveDPProxy:{self.port}', 0,
                0, 0, 0, 0, None, None, hinst, None,
            )
            if not self._hwnd:
                raise OSError(f'CreateWindowExW failed: {ctypes.get_last_error()}')
            if not self._add_icon() and not require_icon:
                # В неинтерактивном сеансе без оболочки Explorer не блокируемся в пустом окне трея.
                t.user32.DestroyWindow(self._hwnd)
                self._hwnd = None
                return False
            msg = t.MSG()
            while t.user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
                t.user32.TranslateMessage(ctypes.byref(msg))
                t.user32.DispatchMessageW(ctypes.byref(msg))
            return True
        finally:
            self._remove_icon()
            if self._owns_icon and self._hicon:
                t.user32.DestroyIcon(self._hicon)
                self._hicon = None
            t.user32.UnregisterClassW(self._class_name, hinst)
        return True

    def stop(self):
        hwnd = self._hwnd
        if hwnd:
            self._t.user32.PostMessageW(hwnd, self._t.WM_CLOSE, 0, 0)


def _build_parser(prog=None):
    kwargs = {'description': 'Отдельный HTTPS-вход DairyPlan для одного ПК агента. Запуск вручную, без изменения настроек ОС.'}
    if prog:
        kwargs['prog'] = prog
    parser = _ProxyParser(**kwargs)
    parser.add_argument('--stop', action='store_true',
                        help='штатно остановить запущенный на этом компьютере мост на указанном --port')
    parser.add_argument('--listen', type=ipv4,
                        help='IPv4-адрес этого компьютера для HTTPS-входа (не 0.0.0.0)')
    parser.add_argument('--agent-ip',
                        help='IPv4-адрес единственного ПК агента DairyPlan')
    parser.add_argument('--port', type=integer_port, default=8443,
                        help='порт HTTPS от 1 до 65535 или 0 для автоматического выбора (по умолчанию 8443)')
    parser.add_argument('--upstream-port', type=integer_port, default=8090,
                        help='фактический порт запущенного приёмника TMR от 1 до 65535 (по умолчанию 8090)')
    parser.add_argument('--cert', help='файл публичного сертификата сервера PEM')
    parser.add_argument('--key', help='файл незашифрованного закрытого ключа PEM')
    parser.add_argument('--log', help='путь к файлу журнала моста')
    parser.add_argument('--no-tray', action='store_true',
                        help='не создавать иконку в системном трее и не открывать окна сообщений')
    parser.add_argument('--tray', action='store_true',
                        help='показать иконку управления мостом в системном трее Windows')
    return parser


def _prepare_streams():
    had_console = (sys.stdout is not None and sys.stderr is not None)
    devnull = None
    if not had_console:
        devnull = open(os.devnull, 'w', encoding='utf-8')
        if sys.stdout is None:
            sys.stdout = devnull
        if sys.stderr is None:
            sys.stderr = devnull
    else:
        for stream in (sys.stdout, sys.stderr):
            if hasattr(stream, 'reconfigure'):
                try:
                    stream.reconfigure(encoding='utf-8', errors='replace')
                except Exception:
                    pass
    return had_console, devnull


def _peek_no_tray(raw_args):
    return ('--no-tray' in raw_args) or bool(os.environ.get('TMR_NO_TRAY'))


def _peek_explicit_log(raw_args):
    for idx, token in enumerate(raw_args):
        if token == '--log' and idx + 1 < len(raw_args):
            val = raw_args[idx + 1]
            if not val.startswith('-'):
                return val
        elif token.startswith('--log='):
            return token.partition('=')[2]
    return None


def run_cli(argv=None, *, prog=None):
    raw_args = list(sys.argv[1:] if argv is None else argv)
    had_console, devnull = _prepare_streams()
    no_tray = _peek_no_tray(raw_args)
    allow_dialogs = (os.name == 'nt' and not had_console and not no_tray and not os.environ.get('TMR_NO_PAUSE'))
    parser = _build_parser(prog=prog)
    logger = None
    try:
        try:
            args = parser.parse_args(raw_args)
        except _ParseOutcome as out:
            if out.is_help:
                if had_console:
                    sys.stdout.write(out.message)
                    sys.stdout.flush()
                elif allow_dialogs:
                    _show_box(out.message, error=False)
                return 0
            try:
                stream, path = _open_log_stream(_peek_explicit_log(raw_args), had_console=had_console)
            except _TlsConfigError:
                stream, path = None, None
            logger = _Logger(stream, path, had_console=had_console, allow_dialogs=allow_dialogs)
            logger.notify(out.message or 'Проверьте параметры команды. Справка: --help.', error=True)
            return out.status or 2

        no_tray = bool(args.no_tray) or bool(os.environ.get('TMR_NO_TRAY'))
        allow_dialogs = (os.name == 'nt' and not had_console and not no_tray and not os.environ.get('TMR_NO_PAUSE'))
        if args.tray and args.no_tray:
            stream, path = _open_log_stream(args.log, had_console=had_console)
            logger = _Logger(stream, path, had_console=had_console, allow_dialogs=allow_dialogs)
            logger.notify('Не указывайте одновременно --tray и --no-tray. Справка: --help.', error=True)
            return 2

        if args.stop:
            try:
                stream, path = _open_log_stream(args.log, had_console=had_console)
            except _TlsConfigError as exc:
                logger = _Logger(None, None, had_console=had_console, allow_dialogs=allow_dialogs)
                logger.notify(str(exc), error=True)
                return 1
            logger = _Logger(stream, path, had_console=had_console, allow_dialogs=allow_dialogs)
            if any(v is not None for v in (args.listen, args.agent_ip, args.cert, args.key)):
                logger.notify('С параметром --stop укажите только --port (при необходимости --log и --no-tray). Справка: --help.',
                              error=True)
                return 2
            if not 1 <= args.port <= 65535:
                logger.notify('Для --stop укажите порт HTTPS от 1 до 65535. Справка: --help.', error=True)
                return 1
            code, msg = stop_running_proxy(args.port)
            logger.notify(msg, error=(code != 0))
            return code

        try:
            stream, path = _open_log_stream(args.log, had_console=had_console,
                                            protected_paths=(args.cert, args.key))
        except _TlsConfigError as exc:
            logger = _Logger(None, None, had_console=had_console, allow_dialogs=allow_dialogs)
            logger.notify(str(exc), error=True)
            return 1
        logger = _Logger(stream, path, had_console=had_console, allow_dialogs=allow_dialogs)

        missing = [flag for flag, val in (('--listen', args.listen), ('--agent-ip', args.agent_ip),
                                          ('--cert', args.cert), ('--key', args.key)) if val is None]
        if missing:
            logger.notify(f"Укажите обязательные параметры: {', '.join(missing)}. Справка: --help.", error=True)
            return 2

        try:
            agent_ip = ipv4(args.agent_ip)
        except ParameterError as exc:
            detail = str(exc)[len(ParameterError.prefix):] if str(exc).startswith(ParameterError.prefix) else 'Укажите IPv4-адрес.'
            logger.notify(f'В --agent-ip: {detail} Справка: --help.', error=True)
            return 1
        if not 0 <= args.port <= 65535:
            logger.notify('Укажите --port от 1 до 65535 или 0 для автоматического выбора. Справка: --help.', error=True)
            return 1
        if not 1 <= args.upstream_port <= 65535:
            logger.notify('В --upstream-port укажите фактический порт запущенного приёмника от 1 до 65535. Справка: --help.',
                          error=True)
            return 1

        try:
            server = Receiver((str(args.listen), args.port), agent_ip, args.upstream_port, args.cert, args.key)
        except FileNotFoundError:
            logger.notify('Файл сертификата или ключа не найден. Проверьте --cert и --key.', error=True)
            return 1
        except _TlsConfigError as exc:
            logger.notify(str(exc), error=True)
            return 1
        except ssl.SSLError as exc:
            if getattr(exc, 'reason', None) == 'KEY_VALUES_MISMATCH':
                logger.notify('Закрытый ключ не соответствует сертификату. Проверьте --cert и --key.', error=True)
            else:
                logger.notify('Не удалось загрузить TLS-сертификат или закрытый ключ. Проверьте файлы PEM.', error=True)
            return 1
        except OSError as exc:
            if exc.errno == errno.EADDRINUSE or getattr(exc, 'winerror', None) == 10048:
                logger.notify('Порт HTTPS уже занят. Укажите другой --port или остановите прежний мост (--stop).',
                              error=True)
            elif exc.errno == errno.EADDRNOTAVAIL or getattr(exc, 'winerror', None) == 10049:
                logger.notify('Адрес HTTPS недоступен на этом компьютере. Проверьте --listen.', error=True)
            else:
                logger.notify('Не удалось открыть HTTPS-вход. Проверьте права на порт и файлы TLS.', error=True)
            return 1
        except ValueError:
            logger.notify('Не удалось открыть файлы TLS. Проверьте пути --cert и --key.', error=True)
            return 1

        host, actual_port = server.server_address
        tray_ref = [None]
        stopping = threading.Event()

        def request_stop():
            if stopping.is_set():
                return
            stopping.set()
            t_app = tray_ref[0]
            if t_app is not None:
                try:
                    t_app.stop()
                except Exception:
                    pass
            threading.Thread(target=server.shutdown, daemon=True).start()

        prev_handlers = {}
        if threading.current_thread() is threading.main_thread():
            for sig_name in ('SIGTERM', 'SIGBREAK'):
                sig = getattr(signal, sig_name, None)
                if sig is not None:
                    try:
                        prev_handlers[sig] = signal.getsignal(sig)
                        signal.signal(sig, lambda _s, _f: request_stop())
                    except (OSError, ValueError):
                        pass

        try:
            with server, _WinLifecycle(actual_port, request_stop):
                logger.write(f'Прокси DairyPlan слушает https://{host}:{actual_port}/')
                logger.write(f'Разрешён агент {agent_ip} -> локальный приёмник 127.0.0.1:{args.upstream_port}.')
                use_tray = (os.name == 'nt' and not no_tray and (bool(args.tray) or (FROZEN and not had_console)))
                if use_tray:
                    srv_thread = threading.Thread(target=server.serve_forever, name='DairyPlanProxyHTTP', daemon=True)
                    srv_thread.start()
                    ran_tray = False
                    try:
                        tray_app = _ProxyTray(
                            host=host,
                            port=actual_port,
                            agent_ip=agent_ip,
                            upstream_port=args.upstream_port,
                            log_path=logger.path,
                            on_quit=request_stop,
                        )
                        tray_ref[0] = tray_app
                        ran_tray = tray_app.run(require_icon=bool(args.tray))
                    except Exception:
                        ran_tray = False
                    if ran_tray:
                        request_stop()
                        srv_thread.join(timeout=5.0)
                    else:
                        tray_ref[0] = None
                        logger.write(
                            f'Системный трей недоступен — мост работает в фоне '
                            f'(остановка: --dairyplan-proxy --stop --port {actual_port}).'
                        )
                        try:
                            while srv_thread.is_alive():
                                srv_thread.join(timeout=0.5)
                        except KeyboardInterrupt:
                            request_stop()
                            srv_thread.join(timeout=5.0)
                else:
                    try:
                        server.serve_forever()
                    except KeyboardInterrupt:
                        pass
                logger.write(f'Прокси DairyPlan на https://{host}:{actual_port}/ остановлен.')
        finally:
            for sig, old_handler in prev_handlers.items():
                try:
                    signal.signal(sig, old_handler)
                except (OSError, ValueError):
                    pass
        return 0
    except Exception:
        if logger is None:
            logger = _Logger(None, None, had_console=had_console, allow_dialogs=allow_dialogs)
        logger.notify('Внутренняя ошибка запуска HTTPS-моста DairyPlan.', error=True)
        return 1
    finally:
        if logger is not None:
            logger.close()
        if devnull is not None:
            if sys.stdout is devnull:
                sys.stdout = None
            if sys.stderr is devnull:
                sys.stderr = None
            try:
                devnull.close()
            except OSError:
                pass


def run_from_server(proxy_args):
    exe_name = Path(sys.executable if FROZEN else (sys.argv[0] or 'server.py')).name
    return run_cli(proxy_args, prog=f'{exe_name} --dairyplan-proxy')


def main(argv=None):
    code = run_cli(argv)
    if code:
        raise SystemExit(code)


if __name__ == '__main__':
    main()
