"""Окно состояния и переход к общему мастеру DairyPlan."""

import ctypes as c
from ctypes import wintypes as w
from dataclasses import replace
import os
from pathlib import Path
from queue import Empty
import sys
from time import monotonic, sleep
import tkinter as tk
from tkinter import messagebox, ttk

from dairyplan_agent.config import ConfigError, load
from dairyplan_agent.windows_exchange import Exchange, Preferences, Startup, Status
from dairyplan_agent.windows_shell import Instance, api, process_image, user
from dairyplan_agent.windows_tray import Tray, foreground, tray_pid
from dairyplan_agent.windows_text import REVIEW_ACTION, for_worker
from tools.dairyplan_pilot.setup_entry import BG, INK, MUTED, Setup, confirm_new_journal, wrap_to_window
from tools.dairyplan_pilot.setup_core import open_profile


def position(window, width, height, minimum):
    area = w.RECT()
    system_parameters = api(user, "SystemParametersInfoW", w.BOOL, w.UINT, w.UINT, w.LPVOID, w.UINT)
    if not system_parameters(0x30, 0, c.byref(area), 0):
        area.right, area.bottom = window.winfo_screenwidth(), window.winfo_screenheight()
    scale = max(1, window.winfo_fpixels("1i") / 96)
    width = min(round(width * scale), area.right - area.left - 20)
    height = min(round(height * scale), area.bottom - area.top - 70)
    x = area.left + (area.right - area.left - width) // 2
    y = area.top + (area.bottom - area.top - height) // 2
    window.minsize(min(width, round(minimum[0] * scale)), min(height, round(minimum[1] * scale)))
    window.geometry(f"{width}x{height}+{x}+{y}")


def autostart_style(root, style):
    size = round(root.winfo_fpixels("14p"))
    border = max(1, round(size / 14))
    gap = round(root.winfo_fpixels("7p"))
    empty = tk.PhotoImage(master=root, width=size + gap, height=size)
    checked = tk.PhotoImage(master=root, width=size + gap, height=size)
    empty.put(MUTED, to=(0, 0, size, size))
    empty.put("white", to=(border, border, size - border, size - border))
    checked.put("#156760", to=(0, 0, size, size))
    # Два штриха обычной галочки, масштабированные вместе с текстом.
    points = [(round(size * x), round(size * y)) for x, y in ((.22, .50), (.43, .70), (.78, .32))]
    for (left, start), (right, end) in zip(points, points[1:]):
        for x in range(left, right + 1):
            y = round(start + (end - start) * (x - left) / (right - left))
            checked.put("white", to=(x, y, x + border + 1, y + border + 1))
    style.element_create("Autostart.indicator", "image", empty, ("selected", checked), sticky="")
    style.layout("Autostart.TCheckbutton", [
        ("Checkbutton.padding", {"sticky": "nswe", "children": [
            ("Autostart.indicator", {"side": "left", "sticky": ""}),
            ("Checkbutton.focus", {"side": "left", "children": [
                ("Checkbutton.label", {"sticky": "nswe"}),
            ]}),
        ]}),
    ])
    style.configure("Autostart.TCheckbutton", font=("Segoe UI", 11), background=BG, foreground=INK, padding=(0, 4))
    return empty, checked


class App:
    def __init__(self, root, instance, name, exe, folder, version, icon, hidden, built=""):
        self.root, self.instance, self.exe = root, instance, exe
        self.title = f"DairyPlanAgent {version}" + (f" · сборка {built}" if built else "")
        self.icon = icon
        self.prefs = Preferences(folder / "window.json")
        self.startup = Startup(exe)
        self.notice = self.prefs.recovery_message
        try:
            enabled = self.startup.refresh()
        except OSError:
            enabled = False
            self.notice = "Не удалось обновить автозапуск. Проверьте права учётной записи Windows."
        self.autostart = tk.BooleanVar(value=enabled)
        self.message = None
        self.alert = None
        self.alert_sent = False
        self.requested_at = None
        self.requesting = False
        self.wizard = self.worker = self.profile = self.settings = None
        self.after_stop = None
        self.allowed_missing_journal = None
        self.resume_settings = self.exiting = False
        self.snapshot = Status("Откройте настройки")
        self.tray = Tray(name, icon)
        self.setup_window()
        if self.prefs.profile:
            try:
                self.set_profile(open_profile(self.prefs.profile))
            except (OSError, ValueError, RecursionError):
                self.notice = "Не удалось открыть последний профиль. Выберите сохранённый agent.json в настройках."
        if self.profile:
            self.start()
            if not hidden:
                self.show()
        elif not hidden:
            self.open_settings()
        else:
            self.finish()
            return
        self.root.after(0, self.tick)
        self.root.after(2000, self.retry_tray)

    def setup_window(self):
        root = self.root
        root.title(self.title)
        if self.icon.is_file():
            root.iconbitmap(default=str(self.icon))
        position(root, 685, 465, (570, 430))
        root.configure(bg=BG)
        root.protocol("WM_DELETE_WINDOW", self.hide)
        style = ttk.Style(root)
        style.theme_use("clam")
        style.configure(".", font=("Segoe UI", 10))
        style.configure("TFrame", background=BG)
        style.configure("TLabel", background=BG, foreground=INK)
        style.configure("TCheckbutton", background=BG, foreground=INK)
        style.configure("TButton", padding=(9, 6))
        body = ttk.Frame(root, padding=(22, 16))
        body.pack(fill="both", expand=True)
        controls = ttk.Frame(body)
        controls.pack(fill="x", side="bottom")
        self.sync_button = ttk.Button(controls, text="Обмен сейчас", command=self.sync)
        self.toggle_button = ttk.Button(controls, command=self.toggle)
        self.settings_button = ttk.Button(controls, text="Настройки…", command=self.open_settings)
        self.log_button = ttk.Button(controls, text="Открыть журнал", command=self.open_log)
        self.sync_button.grid(row=0, column=0, padx=(0, 5), pady=(0, 6), sticky="ew")
        self.toggle_button.grid(row=0, column=1, pady=(0, 6), sticky="ew")
        self.settings_button.grid(row=1, column=0, padx=(0, 5), sticky="ew")
        self.log_button.grid(row=1, column=1, sticky="ew")
        for index in range(2):
            controls.columnconfigure(index, weight=1)
        self.autostart_images = autostart_style(root, style)
        ttk.Checkbutton(body, text="Запускать при входе в Windows", variable=self.autostart,
                        command=self.set_autostart, style="Autostart.TCheckbutton").pack(
                            side="bottom", anchor="w", pady=(5, 8))
        content = ttk.Frame(body)
        content.pack(fill="both", expand=True)
        ttk.Label(content, text="Передача доек из DairyPlan", foreground=MUTED).pack(anchor="w")
        self.heading = ttk.Label(content, font=("Segoe UI", 21, "bold"), justify="left")
        self.heading.pack(fill="x", pady=(4, 5))
        self.detail = ttk.Label(content, justify="left")
        self.detail.pack(fill="x")
        self.last = ttk.Label(content, foreground=MUTED, justify="left")
        self.last.pack(fill="x", pady=(13, 4))
        self.counts = ttk.Label(content, font=("Segoe UI", 11, "bold"))
        self.counts.pack(fill="x", pady=(0, 10))
        ttk.Separator(content).pack(fill="x")
        self.paths = ttk.Label(content, justify="left")
        self.paths.pack(fill="x", pady=8)
        self.banner = ttk.Label(content, justify="left")
        self.banner.pack(fill="x")
        wrap_to_window(root, [(label, 44) for label in
                              (self.heading, self.detail, self.last, self.paths, self.banner)])
        self.menu = tk.Menu(root)
        self.menu.add_command(label="Выход", command=self.exit)
        root.configure(menu=self.menu)

    def set_profile(self, profile):
        settings = load(profile.path)
        if self.profile is None or self.profile.path != profile.path:
            self.snapshot = Status("Обмен остановлен")
        self.profile, self.settings = profile, settings
        self.worker = None
        self.prefs.profile = profile.path
        self.save_preferences()

    def save_preferences(self):
        try:
            self.prefs.save()
        except OSError:
            self.notice = "Не удалось запомнить настройки окна. Проверьте доступ к своему профилю Windows."

    def show(self):
        if self.exiting:
            return
        if not self.profile and not self.wizard:
            self.open_settings()
            return
        window = self.wizard.root if self.wizard else self.root
        window.deiconify()
        window.lift()
        hwnd = api(user, "GetAncestor", w.HWND, w.HWND, w.UINT)(window.winfo_id(), 2)
        if hwnd:
            foreground(hwnd)
        window.focus_set()

    def hide(self):
        if self.wizard:
            self.wizard.close()
            return
        if not self.profile:
            self.exit()
            return
        window = self.root
        if not self.tray.registered:
            if messagebox.askyesno(self.title, "Значок около часов недоступен. Завершить работу агента?", parent=window):
                self.exit()
            return
        if not self.prefs.hide_explained and self.worker and self.worker.is_alive() and not self.after_stop:
            self.prefs.hide_explained = True
            self.save_preferences()
            messagebox.showinfo(self.title, "Программа продолжает обмен после закрытия окна. "
                                "Если значок скрыт, нажмите стрелку рядом с часами. "
                                "Чтобы закрыть программу, выберите «Выход» в меню значка.", parent=window)
        window.withdraw()

    def open_settings(self):
        if self.exiting or self.after_stop:
            return
        if self.wizard:
            self.show()
            return
        self.show_settings()

    def show_settings(self):
        current = tk.Toplevel(self.root)
        current.withdraw()
        self.wizard = Setup(current, self.exe.parent, on_profile=self.profile_selected, on_close=self.close_settings,
                            default_parent=self.prefs.path.parent, before_profile_write=self.before_profile_write)
        current.title(f"{self.title} · Настройки")
        position(current, 850, 620, (715, 430))
        if self.profile:
            self.wizard.display_profile(self.profile)
        elif self.notice:
            self.wizard.status.set(self.notice)
        current.protocol("WM_DELETE_WINDOW", self.hide)
        self.root.withdraw()
        self.show()

    def before_profile_write(self, begin):
        self.resume_settings = bool(self.worker and self.worker.is_alive())
        self.stop_then(begin)

    def profile_selected(self, profile, *, created=False):
        changed = self.profile is None or profile.path != self.profile.path
        try:
            settings = load(profile.path)
            if not created and journal_risk(self.settings, settings) and not confirm_new_journal(
                    self.wizard.root, "Открыть прежние настройки"):
                return
        except (OSError, ValueError, RecursionError) as exc:
            self.wizard.show_error(exc)
            return
        restart = self.resume_settings or changed or bool(self.worker and self.worker.is_alive())
        self.wizard.busy = True
        self.wizard.status.set("Открываем настройки обмена…")
        self.wizard.refresh()

        def switch():
            try:
                self.set_profile(profile)
            except (OSError, ValueError, RecursionError) as exc:
                self.resume_settings = False
                if restart:
                    self.start()
                self.wizard.busy = False
                self.wizard.refresh()
                self.wizard.show_error(exc)
                return
            if created or not settings.journal.is_file():
                self.allowed_missing_journal = settings.journal
            self.resume_settings = False
            if restart:
                self.start()
            self.wizard.busy = False
            self.root.after_idle(self.close_settings)

        self.stop_then(switch)

    def close_settings(self):
        if self.wizard.busy or self.after_stop:
            return
        if not self.profile:
            self.exit()
            return
        self.wizard.dispose()
        self.wizard = None
        if self.resume_settings:
            self.resume_settings = False
            self.start()
        self.show()

    def start(self, *, requested=False):
        if not self.settings or (self.worker and self.worker.is_alive()):
            return
        try:
            self.settings = load(self.profile.path)
        except (OSError, ValueError, RecursionError) as exc:
            message = for_worker(str(exc)) if isinstance(exc, ConfigError) else "Проверьте файл профиля и права доступа."
            self.snapshot = replace(self.snapshot, heading="Обмен остановлен", detail=message, state="fault", alert=None)
            self.worker = None
            return
        journal = self.settings.journal
        if not journal.is_file() and self.allowed_missing_journal != journal:
            if not requested:
                self.snapshot = Status("Журнал обмена не найден",
                                       "Восстановите журнал из исходной папки настроек. " + REVIEW_ACTION, state="fault")
                self.worker = None
                return
            if not confirm_new_journal(self.root, "Запустить обмен с новым журналом"):
                return
        self.allowed_missing_journal = None
        self.worker = Exchange(self.settings, self.snapshot)
        self.worker.start()

    def stop_then(self, action):
        if self.worker and self.worker.is_alive():
            self.after_stop = action
            self.worker.stop.set()
        else:
            action()

    def toggle(self):
        if self.exiting or self.wizard or self.after_stop:
            return
        if self.worker and self.worker.is_alive():
            self.stop_then(lambda: None)
        else:
            self.start(requested=True)

    def sync(self):
        if self.exiting or self.wizard or self.after_stop or not self.worker or not self.worker.is_alive():
            return
        requested_at = self.worker.status.at
        try:
            self.worker.request()
            self.set_message("Запрошен обмен. Проверяем отчёт и связь.", "info")
            self.requested_at = requested_at
            self.requesting = True
        except OSError:
            self.set_message("Не удалось запустить обмен. Проверьте права на папку журнала.", "warning")

    def set_message(self, text, kind):
        self.message = (text, kind, monotonic() + 7)

    def open_log(self):
        log = self.settings.journal.with_name(self.settings.journal.name + ".log")
        try:
            os.startfile(log)
        except OSError:
            self.set_message("Журнал ещё недоступен. Запустите обмен и повторите попытку.", "warning")

    def set_autostart(self):
        enabled = self.autostart.get()
        try:
            self.startup.set(enabled)
            self.set_message("Автозапуск включён." if enabled else "Автозапуск выключен.", "success")
        except OSError:
            self.autostart.set(not enabled)
            self.set_message("Не удалось изменить автозапуск. Проверьте права учётной записи Windows.", "warning")

    def exit(self):
        if self.exiting:
            return
        if self.wizard and self.wizard.busy:
            self.show()
            messagebox.showinfo(self.title, "Дождитесь завершения проверки или сохранения настроек.",
                                parent=self.wizard.root)
            return
        self.exiting = True
        self.stop_then(self.finish)

    def finish(self):
        self.tray.close()
        self.root.destroy()

    def retry_tray(self):
        if not self.tray.registered and not self.exiting:
            self.tray.add()
        self.root.after(2000, self.retry_tray)

    def tick(self):
        if self.instance.activated():
            self.show()
        actions = dict(open=self.show, sync=self.sync, toggle=self.toggle, exit=self.exit)
        while not self.exiting:
            try:
                command = self.tray.events.get_nowait()
            except Empty:
                break
            actions[command]()
        running = bool(self.worker and self.worker.is_alive())
        if self.after_stop and not running:
            action, self.after_stop = self.after_stop, None
            action()
            if self.exiting:
                return
            running = bool(self.worker and self.worker.is_alive())
        if self.exiting and not running:
            return
        if self.resume_settings and self.wizard and not self.wizard.busy:
            self.resume_settings = False
            self.start()
            running = bool(self.worker and self.worker.is_alive())
        if self.worker:
            self.snapshot = self.worker.status
        self.render(running)
        self.root.after(125, self.tick)

    def render(self, running):
        status = self.snapshot
        heading = "Останавливаем обмен…" if self.after_stop else status.heading
        detail = "Ждём завершения текущего чтения или запроса." if self.after_stop else status.detail
        at = status.at.strftime("%d.%m.%Y %H:%M:%S") if status.at else "ещё не было"
        delivered = status.delivered if status.delivered is not None else "—"
        queued = status.queued if status.queued is not None else "—"
        fault = status.state == "fault" and not self.after_stop and not self.wizard
        self.heading.configure(text=heading, foreground="#8b411a" if fault else INK)
        self.detail.configure(text=detail)
        self.last.configure(text=f"Последняя проверка: {at}")
        self.counts.configure(text=f"Отправлено событий: {delivered}     Ждут отправки: {queued}")
        if self.settings:
            folders = "\n".join(sorted({str(path.parent) for path in self.settings.inputs.values()}))
            self.paths.configure(text=f"Адрес «Анализа кормления»: {self.settings.receiver}\nПапка отчётов: {folders}")
        if self.requesting:
            if not running or self.after_stop:
                self.requesting = False
                self.message = None
            elif self.requested_at != status.at and not self.worker.request_pending():
                self.requesting = False
                if status.state == "working":
                    self.set_message("Обмен по запросу завершён.", "success")
        if self.notice:
            self.set_message(self.notice, "warning")
            self.notice = ""
        if self.message and (self.message[2] <= monotonic() or fault and self.message[1] != "warning"):
            self.message = None
        text, kind, _ = self.message or ("", "info", 0)
        self.banner.configure(text=text, foreground={"info": MUTED, "warning": "#8b411a", "success": "#156760"}[kind])
        ready = bool(self.profile and not self.wizard and not self.after_stop and not self.exiting)
        toggle = "Остановить обмен" if running else "Запустить обмен"
        self.sync_button.configure(state="normal" if ready and running else "disabled")
        self.toggle_button.configure(text=toggle, state="normal" if ready else "disabled")
        self.settings_button.configure(state="disabled" if self.after_stop or self.exiting else "normal")
        self.log_button.configure(state="normal" if self.settings else "disabled")
        tip = f"DairyPlanAgent · {'Настройки' if self.wizard else heading}"
        visual = "fault" if fault else "working" if running and not self.after_stop else "stopped"
        self.tray.update(tip, visual)
        self.notify_fault(status.alert if fault and running else None, status)
        self.tray.menu = (("open", "Открыть", True), ("sync", "Обмен сейчас", ready and running),
                          ("toggle", toggle, ready), ("exit", "Выход", not self.exiting))

    def notify_fault(self, alert, status):
        if alert != self.alert:
            self.tray.dismiss_warning()
            self.alert, self.alert_sent = alert, False
        if alert and not self.alert_sent and self.root.state() in ("withdrawn", "iconic"):
            self.alert_sent = self.tray.warning(status.heading, status.detail)


def journal_risk(current, selected):
    return (not selected.journal.is_file() or
            bool(current and current.journal != selected.journal and
                 current.binding == selected.binding and current.identity == selected.identity))


def activate_existing(instance, name, exe):
    deadline = monotonic() + 2
    pid = tray_pid(name)
    while not pid and monotonic() < deadline:
        sleep(.05)
        pid = tray_pid(name)
    active = process_image(pid)
    if active and Path(active) == exe:
        instance.activate(pid)
        return
    message = (f"Уже работает другая копия DairyPlanAgent:\n{active}" if active else
               "Копия DairyPlanAgent уже запущена. Windows не сообщила путь к её файлу.")
    message += "\n\nВыберите «Выход» в меню её значка рядом с часами и запустите эту копию снова."
    api(user, "MessageBoxW", c.c_int, w.HWND, w.LPCWSTR, w.LPCWSTR, w.UINT)(
        None, message, "DairyPlanAgent", 0x00010030)


def run(*, hidden):
    local = Path(os.environ["LOCALAPPDATA"]) / "DairyPlanAgent"
    from hashlib import sha256

    name = "Local\\DairyPlanAgent." + sha256(os.fsencode(str(local).casefold())).hexdigest()[:24]
    exe = Path(sys.executable).resolve()
    instance = Instance(name)
    try:
        if not instance.primary:
            if not hidden:
                activate_existing(instance, name, exe)
            return 0
        api(user, "SetProcessDPIAware", w.BOOL)()
        root = tk.Tk()
        root.withdraw()
        if getattr(sys, "frozen", False):
            data = Path(sys._MEIPASS)
            version = (data / "agent-version.txt").read_text(encoding="ascii")
            built = (data / "agent-build.txt").read_text(encoding="ascii")
            icon = data / "dairyplan.ico"
        else:
            from dairyplan_agent.build_windows import release_version

            data = Path(__file__).resolve().parents[1]
            version = release_version(data)
            built = ""
            icon = data / "dairyplan_agent" / "dairyplan.ico"
        App(root, instance, name, exe, local, version, icon, hidden, built)
        root.mainloop()
        return 0
    finally:
        instance.close()

