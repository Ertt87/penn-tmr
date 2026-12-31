"""Значок DairyPlan около часов. События обрабатываются в цикле Tk."""

import ctypes as c
from ctypes import wintypes as w
from queue import SimpleQueue

from dairyplan_agent.windows_shell import api, kernel, shell, user

CLASS_NAME = "DairyPlanAgentTray"
ICON_ID = 1
WM_TRAY = 0x8001
WARNING_TIMER = 1
WNDPROC = c.WINFUNCTYPE(c.c_ssize_t, w.HWND, w.UINT, c.c_size_t, c.c_ssize_t)


class WindowClass(c.Structure):
    _fields_ = [
        ("style", w.UINT), ("proc", WNDPROC), ("classExtra", c.c_int), ("windowExtra", c.c_int),
        ("instance", w.HINSTANCE), ("icon", w.HICON), ("cursor", w.HANDLE), ("background", w.HBRUSH),
        ("menu", w.LPCWSTR), ("name", w.LPCWSTR),
    ]


class IconData(c.Structure):
    _fields_ = [
        ("size", w.DWORD), ("window", w.HWND), ("id", w.UINT), ("flags", w.UINT),
        ("callback", w.UINT), ("icon", w.HICON), ("tip", w.WCHAR * 128),
        ("state", w.DWORD), ("stateMask", w.DWORD), ("info", w.WCHAR * 256),
        ("version", w.UINT), ("infoTitle", w.WCHAR * 64), ("infoFlags", w.DWORD),
        ("guid", c.c_byte * 16), ("balloonIcon", w.HICON),
    ]


class IconIdentifier(c.Structure):
    _fields_ = [
        ("size", w.DWORD), ("window", w.HWND), ("id", w.UINT), ("guid", c.c_byte * 16),
    ]


class TooltipTool(c.Structure):
    _fields_ = [
        ("size", w.UINT), ("flags", w.UINT), ("window", w.HWND), ("id", c.c_size_t),
        ("rect", w.RECT), ("instance", w.HINSTANCE), ("text", w.LPWSTR),
        ("parameter", w.LPARAM), ("reserved", w.LPVOID),
    ]


class CommonControls(c.Structure):
    _fields_ = [("size", w.DWORD), ("classes", w.DWORD)]


class MonitorInfo(c.Structure):
    _fields_ = [("size", w.DWORD), ("monitor", w.RECT), ("work", w.RECT), ("flags", w.DWORD)]


notify = api(shell, "Shell_NotifyIconW", w.BOOL, w.DWORD, c.POINTER(IconData))
icon_bounds = api(shell, "Shell_NotifyIconGetRect", c.c_long, c.POINTER(IconIdentifier), c.POINTER(w.RECT))
default_proc = api(user, "DefWindowProcW", c.c_ssize_t, w.HWND, w.UINT, c.c_size_t, c.c_ssize_t)
find_window = api(user, "FindWindowW", w.HWND, w.LPCWSTR, w.LPCWSTR)
post_message = api(user, "PostMessageW", w.BOOL, w.HWND, w.UINT, c.c_size_t, c.c_ssize_t)
send_message = api(user, "SendMessageW", c.c_ssize_t, w.HWND, w.UINT, c.c_size_t, c.c_void_p)
foreground = api(user, "SetForegroundWindow", w.BOOL, w.HWND)
create_window = api(user, "CreateWindowExW", w.HWND, w.DWORD, w.LPCWSTR, w.LPCWSTR, w.DWORD,
                    c.c_int, c.c_int, c.c_int, c.c_int, w.HWND, w.HMENU, w.HINSTANCE, w.LPVOID)


def warning_origin(work, anchor, width, height, gap):
    left, top, right, bottom = work
    x0, y0, x1, y1 = anchor
    if x0 >= right:
        x, y = right - width - gap, y1 - height
    elif x1 <= left:
        x, y = left + gap, y1 - height
    elif y1 <= top or (y0 - height - gap < top and y1 + gap + height <= bottom):
        x, y = x1 - width, y1 + gap
    else:
        x, y = x1 - width, y0 - height - gap
    return max(left, min(x, right - width)), max(top, min(y, bottom - height))


def warning_area(parent):
    anchor = w.RECT()
    icon = IconIdentifier(size=c.sizeof(IconIdentifier), window=parent, id=ICON_ID)
    if icon_bounds(c.byref(icon), c.byref(anchor)) != 0 or anchor.left == anchor.right or anchor.top == anchor.bottom:
        taskbar = find_window("Shell_TrayWnd", None)
        if not taskbar or not api(user, "GetWindowRect", w.BOOL, w.HWND, c.POINTER(w.RECT))(taskbar, c.byref(anchor)):
            taskbar = None
        monitor = api(user, "MonitorFromWindow", w.HANDLE, w.HWND, w.DWORD)(taskbar, 1)
    else:
        monitor = api(user, "MonitorFromRect", w.HANDLE, c.POINTER(w.RECT), w.DWORD)(c.byref(anchor), 2)
    info = MonitorInfo(size=c.sizeof(MonitorInfo))
    if not api(user, "GetMonitorInfoW", w.BOOL, w.HANDLE, c.POINTER(MonitorInfo))(monitor, c.byref(info)):
        return None
    work = info.work
    if anchor.left == anchor.right or anchor.top == anchor.bottom:
        anchor = w.RECT(work.right, work.bottom, work.right, work.bottom)
    return work, anchor


def bounds(rect):
    return rect.left, rect.top, rect.right, rect.bottom


def tray_pid(name):
    hwnd = find_window(CLASS_NAME, name)
    if hwnd:
        pid = w.DWORD()
        api(user, "GetWindowThreadProcessId", w.DWORD, w.HWND, c.POINTER(w.DWORD))(hwnd, c.byref(pid))
        return pid.value
    return None


class Tray:
    def __init__(self, name, icon_file):
        self.events = SimpleQueue()
        self.registered = False
        self.warning_window = None
        self.warning_tool = None
        self.menu = ()
        self.taskbar_created = api(user, "RegisterWindowMessageW", w.UINT, w.LPCWSTR)("TaskbarCreated")
        self.proc = WNDPROC(self.window_proc)
        self.instance = api(kernel, "GetModuleHandleW", w.HMODULE, w.LPCWSTR)(None)
        load = api(user, "LoadImageW", w.HANDLE, w.HINSTANCE, w.LPCWSTR, w.UINT, c.c_int, c.c_int, w.UINT)
        self.icons = {
            state: load(None, str(path), 1, 0, 0, 0x50)
            for state, path in (("working", icon_file), ("stopped", icon_file.with_name("dairyplan-stopped.ico")))
        }
        system_icon = api(user, "LoadIconW", w.HICON, w.HINSTANCE, c.c_void_p)
        self.fallback = {
            "working": system_icon(None, 32512),
            "stopped": system_icon(None, 32516),
            "fault": system_icon(None, 32515),
        }
        main_icon = self.icons["working"] or self.fallback["working"]
        self.data = IconData(c.sizeof(IconData), None, ICON_ID, 7, WM_TRAY, main_icon, "DairyPlanAgent")
        cls = WindowClass(proc=self.proc, instance=self.instance, icon=main_icon, name=CLASS_NAME)
        if not api(user, "RegisterClassW", w.ATOM, c.POINTER(WindowClass))(c.byref(cls)):
            self.release_icons()
            raise c.WinError(c.get_last_error())
        self.data.window = create_window(0, CLASS_NAME, name, 0, 0, 0, 0, 0, None, None, self.instance, None)
        if not self.data.window:
            error = c.get_last_error()
            self.close()
            raise c.WinError(error)
        self.add()

    def add(self):
        if self.data.window:
            self.registered = bool(notify(0, c.byref(self.data)) or notify(1, c.byref(self.data)))

    def update(self, tip, state):
        tip = tip[:127]
        icon = self.icons.get(state) or self.fallback[state]
        if self.data.tip == tip and self.data.icon == icon:
            return
        self.data.tip, self.data.icon = tip, icon
        if self.registered:
            self.registered = bool(notify(1, c.byref(self.data)))

    def warning(self, title, text):
        if not self.registered:
            return False
        self.dismiss_warning()
        controls = CommonControls(c.sizeof(CommonControls), 0xFF)
        if not api(c.WinDLL("comctl32"), "InitCommonControlsEx", w.BOOL, c.POINTER(CommonControls))(c.byref(controls)):
            return False
        # Отслеживаемая подсказка у значка не переводит фокус из рабочего окна пользователя.
        parent = self.data.window
        area = warning_area(parent)
        if area is None:
            return False
        work, anchor = area
        window = create_window(0x08000088, "tooltips_class32", None, 0x80000033,
                               0, 0, 0, 0, parent, None, self.instance, None)
        if not window:
            return False
        self.warning_window = window
        self.warning_tool = TooltipTool(size=c.sizeof(TooltipTool), flags=0xA0, window=parent, id=ICON_ID, text=text)
        if not send_message(window, 0x432, 0, c.byref(self.warning_tool)):  # TTM_ADDTOOLW
            self.dismiss_warning()
            return False

        scale = api(user, "GetDpiForWindow", w.UINT, w.HWND)(parent) or 96
        gap = round(8 * scale / 96)
        available = work.right - work.left
        send_message(window, 0x418, 0, min(round(350 * scale / 96), available - 2 * gap))  # TTM_SETMAXTIPWIDTH
        heading = c.create_unicode_buffer(title)
        send_message(window, 0x421, 2, heading)  # TTM_SETTITLEW, TTI_WARNING
        bubble = send_message(window, 0x41E, 0, c.byref(self.warning_tool))  # TTM_GETBUBBLESIZE
        x, y = warning_origin(bounds(work), bounds(anchor), bubble & 0xFFFF, (bubble >> 16) & 0xFFFF, gap)
        point = (y & 0xFFFF) << 16 | (x & 0xFFFF)
        send_message(window, 0x412, 0, point)  # TTM_TRACKPOSITION
        send_message(window, 0x411, 1, c.byref(self.warning_tool))  # TTM_TRACKACTIVATE
        rect = w.RECT()
        if not api(user, "IsWindowVisible", w.BOOL, w.HWND)(window) or not api(
                user, "GetWindowRect", w.BOOL, w.HWND, c.POINTER(w.RECT))(window, c.byref(rect)):
            self.dismiss_warning()
            return False
        width, height = rect.right - rect.left, rect.bottom - rect.top
        x, y = warning_origin(bounds(work), bounds(anchor), width, height, gap)
        moved = api(user, "SetWindowPos", w.BOOL, w.HWND, w.HWND,
                    c.c_int, c.c_int, c.c_int, c.c_int, w.UINT)(window, None, x, y, 0, 0, 0x15)
        if not moved or not api(user, "SetTimer", c.c_size_t, w.HWND, c.c_size_t, w.UINT, w.LPVOID)(
                parent, WARNING_TIMER, 9000, None):
            self.dismiss_warning()
            return False
        return True

    def dismiss_warning(self):
        if self.warning_window:
            api(user, "KillTimer", w.BOOL, w.HWND, c.c_size_t)(self.data.window, WARNING_TIMER)
            api(user, "DestroyWindow", w.BOOL, w.HWND)(self.warning_window)
            self.warning_window = self.warning_tool = None

    def popup(self):
        menu = api(user, "CreatePopupMenu", w.HMENU)()
        if not menu:
            return
        try:
            append = api(user, "AppendMenuW", w.BOOL, w.HMENU, w.UINT, c.c_size_t, w.LPCWSTR)
            for index, (_, text, enabled) in enumerate(self.menu, 1):
                append(menu, 0 if enabled else 3, index, text)
            point = w.POINT()
            api(user, "GetCursorPos", w.BOOL, c.POINTER(w.POINT))(c.byref(point))
            foreground(self.data.window)
            command = api(user, "TrackPopupMenu", w.UINT, w.HMENU, w.UINT, c.c_int, c.c_int,
                          c.c_int, w.HWND, w.LPVOID)(menu, 0x182, point.x, point.y, 0, self.data.window, None)
            post_message(self.data.window, 0, 0, 0)
        finally:
            api(user, "DestroyMenu", w.BOOL, w.HMENU)(menu)
        if command:
            self.events.put(self.menu[command - 1][0])

    def window_proc(self, hwnd, msg, wparam, lparam):
        if self.taskbar_created and msg == self.taskbar_created:
            self.add()
            return 0
        if msg == 0x0113 and wparam == WARNING_TIMER:  # WM_TIMER
            self.dismiss_warning()
            return 0
        if msg == WM_TRAY:
            if lparam in (0x0202, 0x0203):
                self.events.put("open")
            elif lparam == 0x0205:
                self.popup()
            return 0
        if msg == 0x0011:  # WM_QUERYENDSESSION
            return 1
        if msg == 0x0010 or (msg == 0x0016 and wparam):
            self.events.put("exit")
            return 0
        return default_proc(hwnd, msg, wparam, lparam)

    def release_icons(self):
        destroy = api(user, "DestroyIcon", w.BOOL, w.HICON)
        for icon in self.icons.values():
            if icon:
                destroy(icon)

    def close(self):
        self.dismiss_warning()
        if self.data.window:
            notify(2, c.byref(self.data))
            api(user, "DestroyWindow", w.BOOL, w.HWND)(self.data.window)
            self.data.window = None
        self.release_icons()
        api(user, "UnregisterClassW", w.BOOL, w.LPCWSTR, w.HINSTANCE)(CLASS_NAME, self.instance)
