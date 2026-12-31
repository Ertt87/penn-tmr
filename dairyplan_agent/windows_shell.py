"""Win32-обвязка оконного EXE. Командная ветка не создаёт окон."""

import ctypes as c
from ctypes import wintypes as w
import os
import sys

kernel = c.WinDLL("kernel32", use_last_error=True)
user = c.WinDLL("user32", use_last_error=True)
shell = c.WinDLL("shell32", use_last_error=True)
INVALID_HANDLE = w.HANDLE(-1).value


def api(dll, name, result, *args):
    method = getattr(dll, name)
    method.restype = result
    method.argtypes = args
    return method


close_handle = api(kernel, "CloseHandle", w.BOOL, w.HANDLE)
wait_handle = api(kernel, "WaitForSingleObject", w.DWORD, w.HANDLE, w.DWORD)


class Instance:
    def __init__(self, name):
        event = api(kernel, "CreateEventW", w.HANDLE, w.LPVOID, w.BOOL, w.BOOL, w.LPCWSTR)
        mutex = api(kernel, "CreateMutexW", w.HANDLE, w.LPVOID, w.BOOL, w.LPCWSTR)
        self.signal = event(None, False, False, name + ".Show")
        if not self.signal:
            raise c.WinError(c.get_last_error())
        c.set_last_error(0)
        self.mutex = mutex(None, False, name)
        error = c.get_last_error()
        if not self.mutex:
            close_handle(self.signal)
            raise c.WinError(error)
        self.primary = error != 183

    def activate(self, pid=None):
        if pid:
            api(user, "AllowSetForegroundWindow", w.BOOL, w.DWORD)(pid)
        if not api(kernel, "SetEvent", w.BOOL, w.HANDLE)(self.signal):
            raise c.WinError(c.get_last_error())

    def activated(self):
        return wait_handle(self.signal, 0) == 0

    def close(self):
        close_handle(self.mutex)
        close_handle(self.signal)


def process_image(pid):
    if not pid:
        return None
    handle = api(kernel, "OpenProcess", w.HANDLE, w.DWORD, w.BOOL, w.DWORD)(0x1000, False, pid)
    if not handle:
        return None
    try:
        path = c.create_unicode_buffer(32768)
        size = w.DWORD(len(path))
        query = api(kernel, "QueryFullProcessImageNameW", w.BOOL, w.HANDLE, w.DWORD, w.LPWSTR, c.POINTER(w.DWORD))
        return path.value if query(handle, 0, path, c.byref(size)) else None
    finally:
        close_handle(handle)


class ProcessEntry(c.Structure):
    _fields_ = [
        ("dwSize", w.DWORD), ("cntUsage", w.DWORD), ("pid", w.DWORD),
        ("defaultHeap", c.c_size_t), ("module", w.DWORD), ("threads", w.DWORD),
        ("parent", w.DWORD), ("priority", w.LONG), ("flags", w.DWORD),
        ("exe", w.WCHAR * 260),
    ]


def ancestors():
    snapshot = api(kernel, "CreateToolhelp32Snapshot", w.HANDLE, w.DWORD, w.DWORD)(2, 0)
    if snapshot == INVALID_HANDLE:
        return
    entries = {}
    entry = ProcessEntry()
    entry.dwSize = c.sizeof(entry)
    read = api(kernel, "Process32FirstW", w.BOOL, w.HANDLE, c.POINTER(ProcessEntry))
    advance = api(kernel, "Process32NextW", w.BOOL, w.HANDLE, c.POINTER(ProcessEntry))
    try:
        found = read(snapshot, c.byref(entry))
        while found:
            entries[entry.pid] = entry.parent
            found = advance(snapshot, c.byref(entry))
    finally:
        close_handle(snapshot)
    pid = os.getpid()
    visited = {pid}
    while (parent := entries.get(pid)) and parent not in visited:
        yield parent
        visited.add(parent)
        pid = parent


def command_streams():
    import msvcrt

    get_handle = api(kernel, "GetStdHandle", w.HANDLE, w.DWORD)
    get_mode = api(kernel, "GetConsoleMode", w.BOOL, w.HANDLE, c.POINTER(w.DWORD))
    file_type = api(kernel, "GetFileType", w.DWORD, w.HANDLE)
    inherited = [get_handle(number) for number in (-10, -11, -12)]
    attach = api(kernel, "AttachConsole", w.BOOL, w.DWORD)
    # Windows считает NUL символьным устройством. isatty() на stdin поэтому
    # не доказывает, что оконный загрузчик унаследовал консоль.
    if any(not handle or handle == INVALID_HANDLE or not file_type(handle) for handle in inherited[1:]):
        for pid in ancestors():
            if attach(pid) or c.get_last_error() == 5:  # Уже подключена консоль.
                break

    process = api(kernel, "GetCurrentProcess", w.HANDLE)()
    duplicate = api(kernel, "DuplicateHandle", w.BOOL, w.HANDLE, w.HANDLE, w.HANDLE,
                    c.POINTER(w.HANDLE), w.DWORD, w.BOOL, w.DWORD)
    for index, name in enumerate(("stdin", "stdout", "stderr")):
        existing = getattr(sys, name)
        if existing is not None:
            if index:
                existing.reconfigure(encoding="utf-8", errors="backslashreplace")
            continue
        handle = inherited[index]
        output = index != 0
        mode = "w" if output else "r"
        options = dict(encoding="utf-8", errors="backslashreplace" if output else "replace",
                       buffering=1 if index == 2 else -1)
        console = "CONOUT$" if output else "CONIN$"
        if not handle or handle == INVALID_HANDLE or not file_type(handle):
            try:
                stream = open(console, mode, **options)
            except OSError:
                stream = open(os.devnull, mode, **options)
        elif get_mode(handle, c.byref(w.DWORD())):
            stream = open(console, mode, **options)
        else:
            copy = w.HANDLE()
            if not duplicate(process, handle, process, c.byref(copy), 0, False, 2):
                raise c.WinError(c.get_last_error())
            try:
                fd = msvcrt.open_osfhandle(copy.value, os.O_BINARY | (os.O_WRONLY if output else os.O_RDONLY))
            except BaseException:
                close_handle(copy.value)
                raise
            stream = open(fd, mode, **options)
        setattr(sys, name, stream)
        setattr(sys, "__" + name + "__", stream)
