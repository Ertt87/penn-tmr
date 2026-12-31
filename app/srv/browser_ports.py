"""Выбор TCP-порта для локального HTTP-адреса, который открывает браузер."""

import errno
from itertools import chain
import random
import socket


LOOPBACK = '127.0.0.1'
DYNAMIC_PORTS = range(49152, 65536)
MAX_DYNAMIC_ATTEMPTS = 32
# Ограниченные HTTP-порты Chromium, включая диапазон IRC.
BLOCKED_PORTS = frozenset({
    1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77,
    79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123,
    135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530,
    531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719,
    1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, *range(6665, 6670),
    6697, 10080,
})


def is_browser_port(port):
    return 1 <= port <= 65535 and port not in BLOCKED_PORTS


def require_browser_port(port):
    if not 1 <= port <= 65535:
        raise ValueError('Порт должен быть от 1 до 65535.')
    if port in BLOCKED_PORTS:
        raise ValueError(f'Браузер блокирует HTTP на порту {port}. Укажите другой порт.')


def open_browser_server(server_type, handler, host, port=None, *, preferred=(), on_retry=None):
    """Вернуть уже слушающий сервер. При явном порте попробовать только его."""
    if port is None:
        candidates = chain(dict.fromkeys(preferred), random.sample(DYNAMIC_PORTS, MAX_DYNAMIC_ATTEMPTS))
    else:
        require_browser_port(port)
        candidates = (port,)

    for candidate in candidates:
        if not is_browser_port(candidate):
            continue
        address = (host, candidate)
        server = server_type(address, handler, bind_and_activate=False)
        listening = False
        try:
            if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
                server.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            server.server_bind()
            if server.server_address == address:
                server.server_activate()
                listening = True
                return server
        except OSError as exc:
            if exc.errno not in (errno.EADDRINUSE, errno.EACCES) and getattr(exc, 'winerror', None) not in (10048, 10013):
                raise
            if port is not None:
                raise ValueError(f'Не удалось открыть {host}:{port}. Порт занят или недоступен: {exc}.') from exc
            if on_retry is not None:
                on_retry(candidate)
        else:
            if port is not None:
                raise ValueError(f'Сервер не получил запрошенный адрес {host}:{port}.')
        finally:
            if not listening:
                server.server_close()
    raise ValueError(f'Не удалось найти свободный порт на {host} после {MAX_DYNAMIC_ATTEMPTS} попыток в диапазоне '
                     f'{DYNAMIC_PORTS.start}–{DYNAMIC_PORTS.stop - 1}.')
