# -*- coding: utf-8 -*-
"""Иконка в системном трее Windows и диалоги на чистом Win32 API (ctypes)."""
import ctypes
from ctypes import wintypes
import os
import sys
import webbrowser

LRESULT = ctypes.c_ssize_t
WPARAM = ctypes.c_size_t
LPARAM = ctypes.c_ssize_t
HWND = wintypes.HANDLE
HINSTANCE = wintypes.HANDLE
HICON = wintypes.HANDLE
HMENU = wintypes.HANDLE
HBRUSH = wintypes.HANDLE
HCURSOR = wintypes.HANDLE
HGLOBAL = wintypes.HANDLE

WNDPROC = ctypes.WINFUNCTYPE(LRESULT, HWND, wintypes.UINT, WPARAM, LPARAM)

WM_NULL = 0x0000
WM_DESTROY = 0x0002
WM_CLOSE = 0x0010
WM_QUERYENDSESSION = 0x0011
WM_ENDSESSION = 0x0016
WM_APP = 0x8000
WM_TRAY = WM_APP + 1

WM_LBUTTONUP = 0x0202
WM_LBUTTONDBLCLK = 0x0203
WM_RBUTTONUP = 0x0205

NIM_ADD = 0x00000000
NIM_MODIFY = 0x00000001
NIM_DELETE = 0x00000002
NIF_MESSAGE = 0x00000001
NIF_ICON = 0x00000002
NIF_TIP = 0x00000004
NIF_INFO = 0x00000010
NIIF_INFO = 0x00000001

MF_STRING = 0x00000000
MF_GRAYED = 0x00000001
MF_DISABLED = 0x00000002
MF_SEPARATOR = 0x00000800

TPM_LEFTALIGN = 0x0000
TPM_BOTTOMALIGN = 0x0020
TPM_RIGHTBUTTON = 0x0002
TPM_NONOTIFY = 0x0080
TPM_RETURNCMD = 0x0100

MB_OK = 0x00000000
MB_ICONERROR = 0x00000010
GMEM_MOVEABLE = 0x0002
CF_UNICODETEXT = 13
IDI_APPLICATION = 32512

CMD_OPEN = 1001
CMD_DATA = 1002
CMD_LOG = 1003
CMD_UPDATE = 1005
CMD_QUIT = 1009
CMD_ADDR_BASE = 1100


class WNDCLASSEXW(ctypes.Structure):
    _fields_ = [
        ('cbSize', wintypes.UINT),
        ('style', wintypes.UINT),
        ('lpfnWndProc', WNDPROC),
        ('cbClsExtra', ctypes.c_int),
        ('cbWndExtra', ctypes.c_int),
        ('hInstance', HINSTANCE),
        ('hIcon', HICON),
        ('hCursor', HCURSOR),
        ('hbrBackground', HBRUSH),
        ('lpszMenuName', wintypes.LPCWSTR),
        ('lpszClassName', wintypes.LPCWSTR),
        ('hIconSm', HICON),
    ]


class NOTIFYICONDATAW(ctypes.Structure):
    _fields_ = [
        ('cbSize', wintypes.DWORD),
        ('hWnd', HWND),
        ('uID', wintypes.UINT),
        ('uFlags', wintypes.UINT),
        ('uCallbackMessage', wintypes.UINT),
        ('hIcon', HICON),
        ('szTip', wintypes.WCHAR * 128),
        ('dwState', wintypes.DWORD),
        ('dwStateMask', wintypes.DWORD),
        ('szInfo', wintypes.WCHAR * 256),
        ('uVersion', wintypes.UINT),
        ('szInfoTitle', wintypes.WCHAR * 64),
        ('dwInfoFlags', wintypes.DWORD),
    ]


class POINT(ctypes.Structure):
    _fields_ = [('x', wintypes.LONG), ('y', wintypes.LONG)]


class MSG(ctypes.Structure):
    _fields_ = [
        ('hwnd', HWND),
        ('message', wintypes.UINT),
        ('wParam', WPARAM),
        ('lParam', LPARAM),
        ('time', wintypes.DWORD),
        ('pt', POINT),
    ]


user32 = ctypes.WinDLL('user32', use_last_error=True)
kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
shell32 = ctypes.WinDLL('shell32', use_last_error=True)

user32.DefWindowProcW.argtypes = [HWND, wintypes.UINT, WPARAM, LPARAM]
user32.DefWindowProcW.restype = LRESULT
user32.RegisterClassExW.argtypes = [ctypes.POINTER(WNDCLASSEXW)]
user32.RegisterClassExW.restype = wintypes.ATOM
user32.UnregisterClassW.argtypes = [wintypes.LPCWSTR, HINSTANCE]
user32.UnregisterClassW.restype = wintypes.BOOL
user32.CreateWindowExW.argtypes = [
    wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
    ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
    HWND, HMENU, HINSTANCE, wintypes.LPVOID,
]
user32.CreateWindowExW.restype = HWND
user32.DestroyWindow.argtypes = [HWND]
user32.DestroyWindow.restype = wintypes.BOOL
user32.GetMessageW.argtypes = [ctypes.POINTER(MSG), HWND, wintypes.UINT, wintypes.UINT]
user32.GetMessageW.restype = wintypes.BOOL
user32.TranslateMessage.argtypes = [ctypes.POINTER(MSG)]
user32.TranslateMessage.restype = wintypes.BOOL
user32.DispatchMessageW.argtypes = [ctypes.POINTER(MSG)]
user32.DispatchMessageW.restype = LRESULT
user32.PostMessageW.argtypes = [HWND, wintypes.UINT, WPARAM, LPARAM]
user32.PostMessageW.restype = wintypes.BOOL
user32.PostQuitMessage.argtypes = [ctypes.c_int]
user32.PostQuitMessage.restype = None
user32.RegisterWindowMessageW.argtypes = [wintypes.LPCWSTR]
user32.RegisterWindowMessageW.restype = wintypes.UINT
user32.CreatePopupMenu.argtypes = []
user32.CreatePopupMenu.restype = HMENU
user32.AppendMenuW.argtypes = [HMENU, wintypes.UINT, WPARAM, wintypes.LPCWSTR]
user32.AppendMenuW.restype = wintypes.BOOL
user32.SetMenuDefaultItem.argtypes = [HMENU, wintypes.UINT, wintypes.UINT]
user32.SetMenuDefaultItem.restype = wintypes.BOOL
user32.TrackPopupMenu.argtypes = [HMENU, wintypes.UINT, ctypes.c_int, ctypes.c_int, ctypes.c_int, HWND, wintypes.LPVOID]
user32.TrackPopupMenu.restype = wintypes.BOOL
user32.DestroyMenu.argtypes = [HMENU]
user32.DestroyMenu.restype = wintypes.BOOL
user32.SetForegroundWindow.argtypes = [HWND]
user32.SetForegroundWindow.restype = wintypes.BOOL
user32.GetCursorPos.argtypes = [ctypes.POINTER(POINT)]
user32.GetCursorPos.restype = wintypes.BOOL
user32.LoadIconW.argtypes = [HINSTANCE, wintypes.LPCWSTR]
user32.LoadIconW.restype = HICON
user32.DestroyIcon.argtypes = [HICON]
user32.DestroyIcon.restype = wintypes.BOOL
user32.MessageBoxW.argtypes = [HWND, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.UINT]
user32.MessageBoxW.restype = ctypes.c_int
user32.OpenClipboard.argtypes = [HWND]
user32.OpenClipboard.restype = wintypes.BOOL
user32.EmptyClipboard.argtypes = []
user32.EmptyClipboard.restype = wintypes.BOOL
user32.SetClipboardData.argtypes = [wintypes.UINT, HGLOBAL]
user32.SetClipboardData.restype = HGLOBAL
user32.CloseClipboard.argtypes = []
user32.CloseClipboard.restype = wintypes.BOOL

kernel32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
kernel32.GetModuleHandleW.restype = HINSTANCE
kernel32.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
kernel32.GlobalAlloc.restype = HGLOBAL
kernel32.GlobalLock.argtypes = [HGLOBAL]
kernel32.GlobalLock.restype = wintypes.LPVOID
kernel32.GlobalUnlock.argtypes = [HGLOBAL]
kernel32.GlobalUnlock.restype = wintypes.BOOL
kernel32.GlobalFree.argtypes = [HGLOBAL]
kernel32.GlobalFree.restype = HGLOBAL

shell32.ExtractIconExW.argtypes = [wintypes.LPCWSTR, ctypes.c_int, ctypes.POINTER(HICON), ctypes.POINTER(HICON), wintypes.UINT]
shell32.ExtractIconExW.restype = wintypes.UINT
shell32.Shell_NotifyIconW.argtypes = [wintypes.DWORD, ctypes.POINTER(NOTIFYICONDATAW)]
shell32.Shell_NotifyIconW.restype = wintypes.BOOL


def show_error_box(title, message):
    try:
        user32.MessageBoxW(None, str(message), str(title), MB_OK | MB_ICONERROR)
    except Exception:
        pass


def copy_to_clipboard(text):
    raw = (str(text) + '\0').encode('utf-16-le')
    hmem = kernel32.GlobalAlloc(GMEM_MOVEABLE, len(raw))
    if not hmem:
        return False
    ptr = kernel32.GlobalLock(hmem)
    if not ptr:
        kernel32.GlobalFree(hmem)
        return False
    ctypes.memmove(ptr, raw, len(raw))
    kernel32.GlobalUnlock(hmem)
    if not user32.OpenClipboard(None):
        kernel32.GlobalFree(hmem)
        return False
    try:
        user32.EmptyClipboard()
        if not user32.SetClipboardData(CF_UNICODETEXT, hmem):
            kernel32.GlobalFree(hmem)
            return False
        return True
    finally:
        user32.CloseClipboard()


def load_tray_icon(exe_path):
    if exe_path and os.path.isfile(exe_path):
        h_small = HICON()
        count = shell32.ExtractIconExW(exe_path, 0, None, ctypes.byref(h_small), 1)
        if count and h_small.value:
            return h_small, True
    return user32.LoadIconW(None, ctypes.cast(IDI_APPLICATION, wintypes.LPCWSTR)), False


class TrayApp:
    """Системный трей приложения «Анализ кормления»."""

    def __init__(self, version, port, local_url, addrs, vpn, data_dir, log_path, on_quit, refresh_addrs=None):
        self.version = version
        self.port = port
        self.local_url = local_url
        self.addrs = list(addrs or [])
        self.vpn = bool(vpn)
        self.data_dir = data_dir
        self.log_path = log_path
        self.on_quit = on_quit
        self.refresh_addrs = refresh_addrs

        self._class_name = 'TMRSieveTrayWindow'
        self._hwnd = None
        self._hicon = None
        self._owns_icon = False
        self._icon_added = False
        self._quit_called = False
        self._wm_taskbar = user32.RegisterWindowMessageW('TaskbarCreated')
        self._wndproc = WNDPROC(self._handle_msg)

    def _nid(self, flags, info_title='', info_text=''):
        nid = NOTIFYICONDATAW()
        nid.cbSize = ctypes.sizeof(NOTIFYICONDATAW)
        nid.hWnd = self._hwnd
        nid.uID = 1
        nid.uFlags = flags
        nid.uCallbackMessage = WM_TRAY
        nid.hIcon = self._hicon
        nid.szTip = ('Анализ кормления v%s · localhost:%d' % (self.version, self.port))[:127]
        if info_text:
            nid.szInfoTitle = info_title[:63]
            nid.szInfo = info_text[:255]
            nid.dwInfoFlags = NIIF_INFO
        return nid

    def _add_icon(self):
        if not self._hwnd or not self._hicon:
            return
        nid = self._nid(NIF_MESSAGE | NIF_ICON | NIF_TIP)
        self._icon_added = bool(shell32.Shell_NotifyIconW(NIM_ADD, ctypes.byref(nid)))

    def _remove_icon(self):
        if self._icon_added and self._hwnd:
            nid = self._nid(0)
            shell32.Shell_NotifyIconW(NIM_DELETE, ctypes.byref(nid))
            self._icon_added = False

    def _notify(self, title, text):
        if not self._icon_added or not self._hwnd:
            return
        nid = self._nid(NIF_INFO, info_title=title, info_text=text)
        shell32.Shell_NotifyIconW(NIM_MODIFY, ctypes.byref(nid))

    def _trigger_quit(self):
        if not self._quit_called:
            self._quit_called = True
            if self.on_quit:
                self.on_quit()

    def _open_path(self, path):
        if path and os.path.exists(path):
            try:
                os.startfile(path)
            except OSError:
                pass

    def _show_menu(self):
        if self.refresh_addrs:
            try:
                self.addrs, self.vpn = self.refresh_addrs()
            except Exception:
                pass
        hmenu = user32.CreatePopupMenu()
        if not hmenu:
            return
        addr_urls = []
        try:
            user32.AppendMenuW(hmenu, MF_STRING, CMD_OPEN, 'Открыть в браузере (localhost:%d)' % self.port)
            user32.SetMenuDefaultItem(hmenu, CMD_OPEN, False)
            user32.AppendMenuW(hmenu, MF_SEPARATOR, 0, None)

            if self.addrs:
                for idx, (ip, name) in enumerate(self.addrs):
                    url = 'http://%s:%d' % (ip, self.port)
                    addr_urls.append(url)
                    label = 'Скопировать для телефона: %s%s' % (url, ' (%s)' % name if name else '')
                    user32.AppendMenuW(hmenu, MF_STRING, CMD_ADDR_BASE + idx, label)
            else:
                user32.AppendMenuW(hmenu, MF_STRING | MF_GRAYED | MF_DISABLED, 0, 'Локальный IP не найден')
            if self.vpn:
                user32.AppendMenuW(hmenu, MF_STRING | MF_GRAYED | MF_DISABLED, 0, 'Включён VPN (может мешать телефону)')

            user32.AppendMenuW(hmenu, MF_SEPARATOR, 0, None)
            user32.AppendMenuW(hmenu, MF_STRING, CMD_UPDATE, 'Проверить обновления…')
            user32.AppendMenuW(hmenu, MF_STRING, CMD_DATA, 'Открыть папку с базой')
            if self.log_path and os.path.isfile(self.log_path):
                user32.AppendMenuW(hmenu, MF_STRING, CMD_LOG, 'Открыть лог сервера')
            user32.AppendMenuW(hmenu, MF_SEPARATOR, 0, None)
            user32.AppendMenuW(hmenu, MF_STRING, CMD_QUIT, 'Выход')

            pt = POINT()
            user32.GetCursorPos(ctypes.byref(pt))
            user32.SetForegroundWindow(self._hwnd)
            cmd = user32.TrackPopupMenu(
                hmenu,
                TPM_LEFTALIGN | TPM_BOTTOMALIGN | TPM_RIGHTBUTTON | TPM_NONOTIFY | TPM_RETURNCMD,
                pt.x, pt.y, 0, self._hwnd, None,
            )
            user32.PostMessageW(self._hwnd, WM_NULL, 0, 0)
        finally:
            user32.DestroyMenu(hmenu)

        if cmd == CMD_OPEN:
            webbrowser.open(self.local_url)
        elif cmd == CMD_UPDATE:
            webbrowser.open(self.local_url + '/#/settings/data')
        elif cmd == CMD_DATA:
            self._open_path(self.data_dir)
        elif cmd == CMD_LOG:
            self._open_path(self.log_path)
        elif cmd == CMD_QUIT:
            user32.PostMessageW(self._hwnd, WM_CLOSE, 0, 0)
        elif CMD_ADDR_BASE <= cmd < CMD_ADDR_BASE + len(addr_urls):
            url = addr_urls[cmd - CMD_ADDR_BASE]
            if copy_to_clipboard(url):
                self._notify('Анализ кормления', 'Адрес скопирован: ' + url)

    def _handle_msg(self, hwnd, msg, wparam, lparam):
        if msg == self._wm_taskbar and self._wm_taskbar:
            self._add_icon()
            return 0
        if msg == WM_TRAY:
            event = lparam & 0xFFFF
            if event == WM_LBUTTONDBLCLK:
                webbrowser.open(self.local_url)
            elif event in (WM_LBUTTONUP, WM_RBUTTONUP):
                self._show_menu()
            return 0
        if msg in (WM_CLOSE, WM_QUERYENDSESSION, WM_ENDSESSION):
            if msg == WM_QUERYENDSESSION:
                return 1
            user32.DestroyWindow(hwnd)
            return 0
        if msg == WM_DESTROY:
            self._remove_icon()
            if self._owns_icon and self._hicon:
                user32.DestroyIcon(self._hicon)
            self._hicon = None
            self._hwnd = None
            user32.PostQuitMessage(0)
            return 0
        return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

    def run(self):
        hinst = kernel32.GetModuleHandleW(None)
        exe = sys.executable if getattr(sys, 'frozen', False) else None
        self._hicon, self._owns_icon = load_tray_icon(exe)

        wc = WNDCLASSEXW()
        wc.cbSize = ctypes.sizeof(WNDCLASSEXW)
        wc.lpfnWndProc = self._wndproc
        wc.hInstance = hinst
        wc.hIcon = self._hicon
        wc.hIconSm = self._hicon
        wc.lpszClassName = self._class_name

        if not user32.RegisterClassExW(ctypes.byref(wc)):
            err = ctypes.get_last_error()
            if err != 1410:  # ERROR_CLASS_ALREADY_EXISTS
                raise OSError('RegisterClassExW failed: %d' % err)

        try:
            self._hwnd = user32.CreateWindowExW(
                0,
                self._class_name,
                'TMRSieveTray:%d' % self.port,
                0,
                0, 0, 0, 0,
                None, None, hinst, None,
            )
            if not self._hwnd:
                raise OSError('CreateWindowExW failed: %d' % ctypes.get_last_error())
            self._add_icon()

            msg = MSG()
            while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
                user32.TranslateMessage(ctypes.byref(msg))
                user32.DispatchMessageW(ctypes.byref(msg))
        finally:
            self._remove_icon()
            if self._owns_icon and self._hicon:
                user32.DestroyIcon(self._hicon)
                self._hicon = None
            user32.UnregisterClassW(self._class_name, hinst)
            self._trigger_quit()

    def stop(self):
        if self._hwnd:
            user32.PostMessageW(self._hwnd, WM_CLOSE, 0, 0)
