# -*- coding: utf-8 -*-
"""Опрос LAN/VPN, блокировка экземпляра по БД, логирование, консоль и фоновый бэкап."""
import ctypes
import datetime
import hashlib
import json
import os
import re
import socket
import sys
import tempfile
import time
import traceback
import urllib.request

from srv import backups, state

_VPN_DESC_RE = re.compile(
    r'wireguard|wintun|tap-|amnezia|openvpn|sing-tun|tun2socks|clash|hiddify|'
    r'nekoray|tailscale|zerotier|nordlynx|protonvpn|outline',
    re.I,
)
_VIRTUAL_DESC_RE = re.compile(
    r'hyper-v|vethernet|wsl|vmware|virtualbox|npcap|loopback|bluetooth',
    re.I,
)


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


def _win32_phone_addresses():
    """Быстрый опрос IPv4-адресов через Win32 API GetAdaptersAddresses без запуска PowerShell."""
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
    """Адреса, по которым компьютер виден телефону: только настоящие сетевые карты (Wi-Fi, кабель)."""
    if state.LOCAL_ONLY:
        return [], False
    if os.name == 'nt':
        try:
            res = _win32_phone_addresses()
            if res is not None:
                addrs, vpn = res
                if addrs:
                    return addrs, vpn
                return [(a, '') for a in lan_addresses()], vpn
        except Exception:
            pass
    return [(a, '') for a in lan_addresses()], False


def get_cached_phone_addresses(max_age=3.0, *, refresh=True):
    """Быстрый кэшированный опрос сетевых адресов для трея и /api/info."""
    with state.NET_LOCK:
        now_ts = time.monotonic()
        if refresh and (now_ts - state.NET_REFRESH_TS >= max_age or not state.NET_INFO['addrs']):
            addrs, vpn = phone_addresses()
            state.NET_INFO['addrs'] = addrs
            state.NET_INFO['vpn'] = vpn
            state.NET_REFRESH_TS = now_ts
        return list(state.NET_INFO['addrs']), bool(state.NET_INFO['vpn'])


def configure_console():
    state.NO_CONSOLE = (sys.stdout is None or sys.stderr is None)
    if state.NO_CONSOLE:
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
            k32.SetConsoleTitleW('Анализ кормления v' + state.VERSION)
            handle = k32.GetStdHandle(-10)
            mode = ctypes.c_uint()
            if handle and k32.GetConsoleMode(handle, ctypes.byref(mode)):
                new_mode = (mode.value & ~0x0040) | 0x0080
                k32.SetConsoleMode(handle, new_mode)
        except Exception:
            pass


def setup_file_logging():
    if not state.NO_CONSOLE:
        return None
    for d in (state.DATA, state.ROOT, tempfile.gettempdir()):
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
            state.LOG_PATH = path
            print('\n=== Запуск %s (v%s) ===' % (datetime.datetime.now().isoformat(timespec='seconds'), state.VERSION), flush=True)
            return path
        except OSError:
            continue
    return None


def _db_mutex_name(path):
    canon = os.path.normcase(os.path.abspath(path))
    return 'Local\\TMRSieveDB_' + hashlib.sha256(canon.encode('utf-8')).hexdigest()[:32]


def acquire_db_lock(path=None):
    """Занять межпроцессную блокировку, привязанную к каноническому пути БД."""
    target = path or state.DB_PATH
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
    return os.path.join(state.DATA, '.instance.json')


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
            backups.backup_db()
        except Exception as e:
            print('Ошибка фонового резервного копирования: %s' % e, file=sys.stderr, flush=True)


def running_instance_info(port):
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open('http://127.0.0.1:%d/api/info' % port, timeout=0.6) as resp:
            srv_hdr = resp.headers.get('Server') or ''
            if not srv_hdr.startswith('TMRSieve/'):
                return None
            info = json.loads(resp.read().decode('utf-8'))
            return info if ('version' in info and 'dbId' in info) else None
    except Exception:
        return None


def already_running(port):
    return running_instance_info(port) is not None


def check_data_dir():
    try:
        os.makedirs(state.DATA, exist_ok=True)
        probe = os.path.join(state.DATA, '.write_test_%d' % os.getpid())
        with open(probe, 'w', encoding='utf-8') as f:
            f.write('ok')
        os.remove(probe)
    except OSError as e:
        raise RuntimeError(
            'Нет прав на запись в папку базы %s (%s). '
            'Перенесите программу в обычную папку (например, на рабочий стол или в Документы), '
            'а не в Program Files.' % (state.DATA, e)
        )
    low = state.DATA.lower()
    if any(k in low for k in ('onedrive', 'yandexdisk', 'google drive', 'dropbox')):
        print('  ВНИМАНИЕ: папка базы находится в облачном диске (%s).' % state.DATA, flush=True)
        print('  Синхронизация может временно блокировать файл базы.', flush=True)


def write_error_log(exc):
    text = '[%s]\n%s\n' % (datetime.datetime.now().isoformat(timespec='seconds'), traceback.format_exc())
    for d in (state.DATA, state.ROOT, tempfile.gettempdir()):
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
    if state.FROZEN and not state.NO_CONSOLE and not os.environ.get('TMR_NO_PAUSE') and sys.stdin and sys.stdin.isatty():
        try:
            input('\nНажмите Enter, чтобы закрыть окно…')
        except EOFError:
            pass


def notify_error(message, log_path=None):
    print(message, file=sys.stderr, flush=True)
    if state.NO_CONSOLE and os.name == 'nt' and not os.environ.get('TMR_NO_PAUSE'):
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
