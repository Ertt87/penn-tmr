"""Tk layout regression tests. The Windows desktop used here is never activated."""

from collections import Counter, deque
import ctypes as c
from itertools import product
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import tkinter as tk
from tkinter import ttk
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import _tkinter

from tools.dairyplan_pilot import setup_core as core
from tools.dairyplan_pilot import setup_entry


SCALES = (100, 125, 150, 175, 200)
SIZES = ((715, 430), (850, 620), (1080, 720))
MODES = ("empty", "imported", "saved", "editing", "reset", "reset and imported")
EVENT_BUDGET = 1200
REPO = Path(__file__).resolve().parents[2]


def private_desktop():
    from ctypes import wintypes as w
    from uuid import uuid4
    from dairyplan_agent.windows_shell import api, kernel, user

    thread = api(kernel, "GetCurrentThreadId", w.DWORD)()
    original = api(user, "GetThreadDesktop", w.HANDLE, w.DWORD)(thread)
    switch = api(user, "SetThreadDesktop", w.BOOL, w.HANDLE)
    close = api(user, "CloseDesktop", w.BOOL, w.HANDLE)
    create = api(user, "CreateDesktopW", w.HANDLE, w.LPCWSTR, w.LPCWSTR, w.LPVOID,
                 w.DWORD, w.DWORD, w.LPVOID)
    desktop = create(f"DairyPlanLayout_{uuid4().hex}", None, None, 0, 0x01ff, None)
    if not desktop:
        raise c.WinError(c.get_last_error())
    if not switch(desktop):
        error = c.WinError(c.get_last_error())
        close(desktop)
        raise error
    api(user, "SetProcessDPIAware", w.BOOL)()

    def restore():
        # Tk retains thread-owned helper windows until the process exits.
        if switch(original):
            close(desktop)

    return restore


def widgets(widget):
    yield widget
    for child in widget.winfo_children():
        yield from widgets(child)


def settle(window, *, scenario):
    sizes = deque(maxlen=48)
    pending = []
    tag = "LayoutProbe"
    count = 0
    overflow = False

    def resized(event):
        nonlocal count, overflow
        count += 1
        sizes.append((str(event.widget), event.width, event.height))
        if count == EVENT_BUDGET:
            overflow = True
            # Windows may dispatch nested Tk events before dooneevent returns.
            # Break the feedback loop on failure so the test can report it.
            for widget in widgets(window):
                widget.unbind("<Configure>")

    for widget in widgets(window):
        widget.bindtags((tag, *widget.bindtags()))
    binding = window.bind_class(tag, "<Configure>", resized)
    flags = _tkinter.ALL_EVENTS | _tkinter.DONT_WAIT
    try:
        for _ in range(EVENT_BUDGET):
            processed = window.tk.dooneevent(flags)
            if overflow:
                break
            if not processed:
                pending.append(tuple((str(widget), widget.winfo_width(), widget.winfo_height())
                                     for widget in widgets(window)))
                if len(pending) == 2 and pending[0] == pending[1]:
                    return count
            else:
                pending.clear()
        changes = Counter(sizes).most_common(6)
        raise AssertionError(f"{scenario}: Tk queue busy after {EVENT_BUDGET} events; recent sizes: {changes}")
    finally:
        window.unbind_class(tag, "<Configure>")
        window._root().deletecommand(binding)
        for widget in widgets(window):
            widget.bindtags(tuple(item for item in widget.bindtags() if item != tag))


def make_fixture(directory):
    versions = [json.loads((REPO / "tools/dairyplan_pilot/calendar.example.json").read_bytes())]
    day = versions[0]["from"]
    (directory / "Combined.tsv").write_text(
        f"BEGIN\t{day}\t06:56:00\nG\t1\t150.00\t8\t{day}\t06:10:00\t06:35:00\tKg\n"
        f"S\t{day}\t06:55:00\t{day}\t06:05:00\t06:40:00\t1\t2\t150.00\t8\t0\tKg\nROWS\t1\t1\n$\n",
        encoding="ascii", newline="\r\n")
    connection = directory / "DairyPlan.connection.json"
    connection.write_bytes(core.json_bytes(dict(schema=1, dbId="layout-db", epoch="layout-epoch",
                                               versions=versions, agentToken="synthetic-" + "a" * 48)))
    plan = core.connection_plan(core.read_connection(connection), "http://127.0.0.1:18090", "",
                                allow_loopback=True, mode="passive", date="", report_folder=directory,
                                filenames={"combined": "Combined.tsv"}, fmt="iso", encoding="utf-8")
    return connection, core.create_profile(directory, "Сохранённый профиль", plan)


@unittest.skipUnless(sys.platform == "win32", "Tk for Windows is required")
class WindowsLayout(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.addClassCleanup(private_desktop())

    def setUp(self):
        folder = Path(self.enterContext(TemporaryDirectory(prefix="DairyPlan layout ")))
        self.connection, self.profile = make_fixture(folder)
        self.root = tk.Tk()
        self.root.withdraw()
        self.addCleanup(self.root.destroy)
        self.errors = []
        self.root.report_callback_exception = lambda kind, error, trace: self.errors.append(error)

    def set_scale(self, scale):
        self.root.tk.call("tk", "scaling", scale * 96 / 7200)

    def wizard(self, scale, *, profile_selected=None, closed=None):
        self.set_scale(scale)
        window = tk.Toplevel(self.root)
        window.withdraw()
        setup = setup_entry.Setup(window, REPO, on_profile=profile_selected or Mock(),
                                  on_close=closed or Mock(), default_parent=self.connection.parent)
        self.addCleanup(lambda: setup.dispose() if window.winfo_exists() else None)
        return setup

    def test_saved_profile_at_150_percent(self):
        setup = self.wizard(150)
        setup.root.geometry("1275x930")
        setup.display_profile(self.profile)
        setup.root.deiconify()
        settle(setup.root, scenario="saved profile, 150%, 1275x930, connection tab")

    @staticmethod
    def size(window, scale, size):
        width, height = (round(value * scale / 100) for value in size)
        window.minsize(width, height)
        window.geometry(f"{width}x{height}")

    def set_mode(self, setup, mode):
        setup.profile = None
        setup.reset()
        if mode in ("saved", "editing", "reset", "reset and imported"):
            setup.display_profile(self.profile)
        if mode == "editing":
            setup.save_button.invoke()
        if mode in ("reset", "reset and imported"):
            setup.new_button.invoke()
        if mode in ("imported", "reset and imported"):
            setup.open_connection(self.connection)
            setup.put("address", "http://127.0.0.1:18090")
            setup.put("reports", str(self.connection.parent))

    @staticmethod
    def drain_work(setup):
        for _ in range(3):
            if not setup.busy:
                return
            setup.root.after_cancel(setup.poll_timer)
            setup.poll()
        raise AssertionError("Wizard did not finish deferred work")

    def confirm_layout(self, window, scenario):
        self.assertLess(settle(window, scenario=scenario), EVENT_BUDGET)
        self.assertFalse(self.errors, (scenario, self.errors))

    def check_wizard(self, setup, scenario):
        self.confirm_layout(setup.root, scenario)
        saved = setup.profile is not None
        for field, initial in setup.connection_controls:
            expected = "disabled" if saved and not setup.edit else initial
            if field == setup.address_widgets[1] and not (saved or setup.admin or setup.imported):
                expected = "disabled"
            self.assertTrue(field.instate((expected,)) if expected != "normal" else
                            field.instate(("!disabled", "!readonly")), (scenario, field, expected))
        for field, initial in setup.source_controls:
            expected = "disabled" if saved else initial
            self.assertTrue(field.instate((expected,)) if expected != "normal" else
                            field.instate(("!disabled", "!readonly")), (scenario, field, expected))
        if not (saved or setup.admin or setup.imported):
            self.assertIn("Сначала откройте файл подключения", setup.address_hint.cget("text"))
            self.assertEqual(ttk.Style(setup.root).lookup("TEntry", "fieldbackground", ("disabled",)), "#e1e7eb")
        self.assertEqual(bool(setup.ca_widgets[1].winfo_viewable()),
                         setup.selected_page() == 3 and bool(saved or setup.admin or setup.imported))
        controls = tuple(widgets(setup.root))
        visible = {str(widget.cget("text")) for widget in controls
                   if isinstance(widget, ttk.Button) and widget.winfo_viewable()}
        button_names = {str(widget.cget("text")) for widget in controls if isinstance(widget, ttk.Button)}
        button_names.update(("Далее → 2. Отчёты", "Далее → 3. Сохранение", "Сохранить и начать",
                             "Сохранить подключение", "Изменить подключение…"))
        texts = [str(widget.cget("text")) for widget in controls
                 if isinstance(widget, ttk.Label) and widget.winfo_viewable()]
        status = setup.status.get()
        for hint in (*texts, status):
            for name in button_names - {""}:
                if f"«{name}»" in hint:
                    self.assertIn(name, visible, (scenario, hint))
        if setup.selected_page() == 3 and not setup.ca_widgets[1].winfo_viewable():
            self.assertNotIn("можно выбрать сертификат", status)
        if not saved and setup.selected_page() < 2:
            self.assertTrue(setup.next_button.winfo_ismapped(), scenario)

    def file_for_dialog(self, **options):
        title = options.get("title", "")
        if "прежние настройки" in title:
            return str(self.profile.path)
        if title == "Откройте свежий файл подключения из «Анализа кормления»":
            return str(self.calendar_update)
        if "файл подключения из" in title:
            return str(self.connection)
        return ""

    def test_wizard_pages_and_buttons(self):
        packet = json.loads(self.connection.read_bytes())
        next_version = dict(packet["versions"][0], version=2, **{"from": "2030-02-01"})
        packet["versions"].append(next_version)
        self.calendar_update = self.connection.with_name("DairyPlan.connection (2).json")
        self.calendar_update.write_bytes(core.json_bytes(packet))
        self.addCleanup(self.calendar_update.unlink, missing_ok=True)
        def run_now(*, target, daemon):
            self.assertTrue(daemon)
            return SimpleNamespace(start=target)

        with (
            patch.object(setup_entry, "Thread", side_effect=run_now),
            patch.object(setup_entry.filedialog, "askopenfilename", side_effect=self.file_for_dialog),
            patch.object(setup_entry.filedialog, "askdirectory", return_value=str(self.connection.parent)),
            patch.object(setup_entry.filedialog, "asksaveasfilename", return_value=str(self.connection.parent / core.HANDOFF)),
            patch.object(setup_entry.messagebox, "askyesno", return_value=True),
            patch.object(setup_entry.messagebox, "askokcancel", return_value=True),
            patch.object(setup_entry.messagebox, "showerror") as failure,
            patch.object(setup_entry.messagebox, "showinfo"),
            patch.object(core, "probe", return_value=None),
            patch.object(core, "create_profile", return_value=self.profile),
            patch.object(core, "update_connection", return_value=self.profile),
            patch.object(core, "extend_calendar", return_value=self.profile),
            patch.object(core, "export_handoff", return_value="Пакет сохранён"),
        ):
            visits = actions = 0
            for scale, size in product(SCALES, SIZES):
                setup = self.wizard(scale)
                self.size(setup.root, scale, size)
                pages = (setup.connection, setup.source, setup.storage, setup.admin_page)
                setup.root.deiconify()
                for mode, page in product(MODES, pages):
                    self.set_mode(setup, mode)
                    setup.select_page(page)
                    scenario = f"{scale}% {size} {mode} page {pages.index(page) + 1}"
                    self.check_wizard(setup, scenario)
                    visits += 1
                    buttons = [widget for widget in widgets(setup.root)
                               if isinstance(widget, ttk.Button) and widget.winfo_viewable()]
                    for button in buttons:
                        self.set_mode(setup, mode)
                        setup.select_page(page)
                        self.confirm_layout(setup.root, scenario)
                        name = button.cget("text")
                        with self.subTest(scenario=scenario, action=name):
                            button.invoke()
                            self.drain_work(setup)
                            self.check_wizard(setup, f"{scenario}: {name}")
                            for dialog in tuple(setup.root.winfo_children()):
                                if isinstance(dialog, tk.Toplevel):
                                    self.confirm_layout(dialog, f"{scenario}: export dialog")
                                    for control in tuple(widgets(dialog)):
                                        if isinstance(control, ttk.Button):
                                            control.invoke()
                                            self.drain_work(setup)
                                            self.check_wizard(setup, f"{scenario}: export")
                                    if dialog.winfo_exists():
                                        dialog.destroy()
                            actions += 1
                    # The window manager close action is separate from the back button.
                    self.set_mode(setup, mode)
                    self.root.tk.call(setup.root.protocol("WM_DELETE_WINDOW"))
                    self.check_wizard(setup, f"{scenario}: WM_DELETE_WINDOW")
                setup.dispose()
            unexpected = [call for call in failure.call_args_list if "Внутренняя ошибка" in call.args[1]]
            self.assertFalse(unexpected, unexpected)
            print(f"Wizard: {visits} tab layouts, {actions} button invocations")

    def test_first_save_warning_needs_evidence(self):
        setup = self.wizard(150)
        setup.root.deiconify()
        with (
            patch.object(setup_entry, "Thread", side_effect=lambda *, target, daemon: SimpleNamespace(start=target)),
            patch.object(setup_entry.messagebox, "askyesno", return_value=False) as confirm,
            patch.object(setup_entry.messagebox, "showerror") as failure,
            patch.object(core, "create_profile", return_value=self.profile) as save,
        ):
            for has_history in (None, False, True):
                with self.subTest(published_history=has_history):
                    self.set_mode(setup, "imported")
                    self.assertTrue(setup.journal_note.winfo_manager())
                    self.confirm_layout(setup.root, "first save")
                    save.reset_mock()
                    confirm.reset_mock()
                    setup.on_profile.reset_mock()
                    with patch.object(core, "probe", return_value=has_history):
                        setup.save_button.invoke()
                        self.drain_work(setup)
                    self.assertEqual(confirm.called, has_history is True)
                    self.assertEqual(save.called, has_history is not True)
                    self.assertEqual(setup.on_profile.called, has_history is not True)
                    failure.assert_not_called()

    def test_status_sizes_and_buttons(self):
        from dairyplan_agent import windows_app
        from dairyplan_agent.windows_exchange import Preferences, Status
        from dairyplan_agent.windows_text import REVIEW_ACTION

        prefs = Preferences(self.connection.parent / "window.json")
        prefs.profile = self.profile.path
        prefs.save()
        states = (
            (True, Status("Работает", "Данные из отчёта переданы. Пропущено доек без времени начала или конца: 2.",
                          state="working")),
            (False, Status("Обмен остановлен")),
            (True, Status("Нет связи с программой «Анализ кормления»",
                          "Запустите «Анализ кормления» и проверьте адрес. Обмен возобновится сам.",
                          state="fault", alert="connection")),
            (True, Status("Файл отчёта не найден", "Восстановите выгрузку в прежнюю папку отчётов.",
                          state="fault", alert="report")),
            (True, Status("Доставка приостановлена", REVIEW_ACTION, state="fault")),
        )
        window = tk.Toplevel(self.root)
        window.withdraw()
        active = Mock()
        instance = Mock()
        instance.activated.return_value = False
        tray = Mock()
        tray.events.get_nowait.side_effect = windows_app.Empty
        with (
            patch.object(windows_app, "Startup") as startup,
            patch.object(windows_app, "Tray", return_value=tray),
            patch.object(windows_app, "Exchange", return_value=active),
            patch.object(windows_app, "foreground"),
            patch.object(windows_app, "confirm_new_journal", return_value=True),
            patch.object(windows_app.messagebox, "showinfo"),
            patch.object(windows_app.os, "startfile") as open_file,
        ):
            startup.return_value.refresh.return_value = False
            app = windows_app.App(window, instance, "DairyPlanLayout", REPO / "DairyPlanAgent.exe",
                                  self.connection.parent, "2.3.17", REPO / "missing.ico", hidden=False)
            for timer in self.root.tk.splitlist(self.root.tk.call("after", "info")):
                window.after_cancel(timer)
            visits = 0
            for scale, size in product(SCALES, ((570, 430), (685, 465), (920, 620))):
                self.set_scale(scale)
                self.size(window, scale, size)
                for running, status in states:
                    for button in tuple(widget for widget in widgets(window)
                                        if isinstance(widget, (ttk.Button, ttk.Checkbutton))):
                        app.after_stop = None
                        app.worker = active if running else None
                        active.is_alive.return_value = running
                        active.status = status
                        app.snapshot = status
                        app.render(running)
                        scenario = f"status {scale}% {size} {status.heading} {button.cget('text')}"
                        self.confirm_layout(window, scenario)
                        if status.state == "working":
                            self.assertEqual(app.detail.cget("text"), status.detail, scenario)
                            self.assertGreaterEqual(app.detail.winfo_height(), app.detail.winfo_reqheight(), scenario)
                        self.assertEqual(app.sync_button.instate(("disabled",)), not running)
                        button.invoke()
                        if app.wizard:
                            self.confirm_layout(app.wizard.root, scenario)
                            self.assertIs(app.worker, active if running else None)
                            app.close_settings()
                        self.confirm_layout(window, scenario)
                    visits += 1
            self.assertTrue(open_file.called)
            self.assertTrue(startup.return_value.set.called)
            print(f"Status window: {visits} layouts with all controls")

    def test_shortcut_matrix_and_isolated_paste(self):
        actions = ((65, "a", "ф", "SelectAll"), (67, "c", "с", "Copy"),
                   (88, "x", "ч", "Cut"), (86, "v", "м", "Paste"))
        cases = 0
        for code, latin, cyrillic, action in actions:
            for symbol, num, caps, scroll, alt in product((latin, cyrillic), *((False, True),) * 4):
                state = 4 | (8 if num else 0) | (2 if caps else 0) | (16 if scroll else 0)
                event = SimpleNamespace(state=state | (0x20000 if alt else 0), keycode=code,
                                        keysym=symbol.upper() if caps else symbol, widget=Mock())
                with self.subTest(key=code, symbol=symbol, num=num, caps=caps, scroll=scroll, alt=alt):
                    self.assertEqual(setup_entry.edit_shortcut(event), None if alt else "break")
                    if alt:
                        event.widget.event_generate.assert_not_called()
                    else:
                        event.widget.event_generate.assert_called_once_with(f"<<{action}>>")
                cases += 1
        entry = ttk.Entry(self.root)
        entry.pack()
        setup_entry.install_edit_menu(entry)
        self.root.deiconify()
        self.confirm_layout(self.root, "synthetic clipboard")
        for command in ("clipboard", "selection", "::tk::GetSelection"):
            self.root.tk.call("rename", command, f"unused_system_{command.rsplit('::', 1)[-1]}")
            self.root.tk.call("proc", command, "args", "return {Текст из тестового буфера}")
        entry.event_generate("<<Paste>>")
        self.assertEqual(entry.get(), "Текст из тестового буфера")
        entry.focus_force()
        entry.event_generate("<KeyPress>", keycode=50)
        self.assertEqual(entry.get(), "Текст из тестового буфера2")
        entry.delete(0, "end")
        entry.event_generate("<KeyPress>", keycode=86, state=0x20004)
        self.assertNotIn("Текст из тестового буфера", entry.get())
        self.assertIsNone(setup_entry.edit_shortcut(SimpleNamespace(state=0, keycode=86, widget=entry)))
        print(f"Shortcuts: {cases} cases and a Tk paste with a substitute clipboard")
