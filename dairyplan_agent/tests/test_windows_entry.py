import json
import os
from contextlib import closing
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import socket
from tempfile import TemporaryDirectory
from threading import Event, Thread
import time
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

from dairyplan_agent.config import ConfigError
from dairyplan_agent.journal import AlreadyRunning, Journal, exclusive
from dairyplan_agent.tests.test_agent import Fixture, MockReceiver, frame
from dairyplan_agent.windows_entry import launch_mode
from dairyplan_agent.windows_exchange import Exchange, Preferences, Startup, Status


class AppLogic(unittest.TestCase):
    def test_arguments_keep_command_mode(self):
        self.assertEqual(launch_mode([]), "window")
        self.assertEqual(launch_mode(["--tray"]), "tray")
        for command in ("check", "once", "sync", "run", "inspect", "archive", "reconcile",
                        "observe-start", "capture-admit", "preflight"):
            with self.subTest(command=command):
                self.assertEqual(launch_mode(["--config", "Профиль агента/agent.json", command]), "command")
        self.assertEqual(launch_mode(["--help"]), "command")
        self.assertEqual(launch_mode(["--tray", "run"]), "command")

    def test_remembers_absolute_profile_and_recovers_from_bad_window_settings(self):
        with TemporaryDirectory() as folder:
            path = Path(folder) / "Настройки DairyPlan" / "window.json"
            prefs = Preferences(path)
            self.assertIsNone(prefs.profile)
            prefs.profile = Path(folder) / "Профиль DairyPlan" / "agent.json"
            prefs.hide_explained = True
            prefs.save()
            restored = Preferences(path)
            self.assertEqual(restored.profile, prefs.profile)
            self.assertTrue(restored.hide_explained)
            path.write_bytes(b"bad json")
            self.assertTrue(Preferences(path).recovery_message)
            self.assertIsNone(Preferences(path).profile)

    @unittest.skipUnless(os.name == "nt", "Требуется Windows.")
    def test_startup_move_and_remove(self):
        import winreg

        key = "Software\\DairyPlanAgent-Test-" + uuid4().hex
        first = Startup(Path(r"C:\Установки\Агент DairyPlan\DairyPlanAgent.exe"), key)
        self.assertFalse(first.refresh())
        first.set(True)
        try:
            self.assertEqual(first.value(), r'"C:\Установки\Агент DairyPlan\DairyPlanAgent.exe" --tray')
            second = Startup(Path(r"D:\Новая папка\DairyPlanAgent.exe"), key)
            self.assertTrue(second.refresh())
            self.assertEqual(second.value(), r'"D:\Новая папка\DairyPlanAgent.exe" --tray')
            second.set(False)
            self.assertIsNone(second.value())
            self.assertFalse(second.refresh())
        finally:
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, key)

    @unittest.skipUnless(os.name == "nt", "Требуется Windows.")
    def test_second_instance_requests_activation(self):
        from dairyplan_agent.windows_shell import Instance

        name = "Local\\DairyPlanAgent.Test." + uuid4().hex
        first, second = Instance(name), Instance(name)
        try:
            self.assertTrue(first.primary)
            self.assertFalse(second.primary)
            self.assertFalse(first.activated())
            second.activate()
            self.assertTrue(first.activated())
            self.assertFalse(first.activated())
        finally:
            second.close()
            first.close()
        third = Instance(name)
        try:
            self.assertTrue(third.primary)
        finally:
            third.close()


@unittest.skipUnless(os.name == "nt", "Требуется Windows.")
class WindowFeedback(unittest.TestCase):
    def test_unconfigured_window_exits_without_saving_hide_hint(self):
        from dairyplan_agent.windows_app import App

        app = App.__new__(App)
        app.wizard = app.profile = None
        app.exit = Mock()
        app.hide()
        app.exit.assert_called_once_with()

    def test_hidden_fault_notifies_once_and_recovery_rearms_it(self):
        from dairyplan_agent.windows_app import App

        app = App.__new__(App)
        app.root = Mock()
        app.tray = Mock()
        app.alert, app.alert_sent = None, False
        app.root.state.return_value = "normal"
        app.tray.warning.side_effect = [False, True, True, True]
        down = Status("Нет связи", "Проверьте адрес", state="fault", alert="connection")
        app.notify_fault(down.alert, down)
        app.tray.warning.assert_not_called()
        app.root.state.return_value = "withdrawn"
        for _ in range(4):
            app.notify_fault(down.alert, down)
        self.assertEqual(app.tray.warning.call_count, 2)
        app.notify_fault(None, Status("Работает", state="working"))
        app.notify_fault(down.alert, down)
        app.tray.warning.assert_called_with(down.heading, down.detail)
        missing = Status("Нет отчёта", "Верните файл", state="fault", alert="report")
        app.notify_fault(missing.alert, missing)
        app.tray.warning.assert_called_with(missing.heading, missing.detail)
        self.assertEqual(app.tray.warning.call_count, 4)
        app.notify_fault(None, Status("Работает", state="working"))
        app.root.state.return_value = "iconic"
        app.tray.warning.side_effect = None
        app.tray.warning.return_value = True
        app.notify_fault(down.alert, down)
        app.tray.warning.assert_called_with(down.heading, down.detail)

    def test_other_copy_is_explained_without_activating_it(self):
        from dairyplan_agent import windows_app

        instance = Mock()
        exe = Path(r"C:\Агент обмена\DairyPlanAgent.exe")
        previous = r"C:\Прежний агент\DairyPlanAgent.exe"
        with (patch.object(windows_app, "tray_pid", return_value=42),
              patch.object(windows_app, "process_image", return_value=previous) as image,
              patch.object(windows_app, "api") as api):
            windows_app.activate_existing(instance, "DairyPlanAgent", exe)
            instance.activate.assert_not_called()
            self.assertIn(previous, api.return_value.call_args.args[1])
            self.assertIn("«Выход»", api.return_value.call_args.args[1])
            image.return_value = str(exe)
            windows_app.activate_existing(instance, "DairyPlanAgent", exe)
            instance.activate.assert_called_once_with(42)

    def test_received_pause_points_to_the_review_action(self):
        journal = Mock()
        journal.get.return_value = "receiver_sequence"
        result = Exchange.result(None, journal, Mock())
        self.assertIn("Настройки → Интеграции → DairyPlan", result.detail)
        self.assertIn("Сверить с архивом", result.detail)

    def test_warning_fits_near_icons_in_work_area(self):
        from dairyplan_agent.windows_tray import warning_origin

        for percent in (100, 125, 150):
            width, height, gap = (round(n * percent / 100) for n in (450, 83, 8))
            examples = (
                ((0, 0, 1366, 720), (1280, 726, 1304, 750)),
                ((0, 0, 1366, 720), (1280, 630, 1304, 654)),
                ((0, 46, 1366, 768), (1270, 12, 1294, 36)),
                ((0, 0, 1300, 768), (1320, 750, 1344, 774)),
                ((-1318, -120, 0, 640), (-1360, -120, -1336, -96)),
                ((3840, -2160, 7680, -48), (7610, -38, 7646, -12)),
            )
            for work, icon in examples:
                with self.subTest(percent=percent, work=work, icon=icon):
                    x, y = warning_origin(work, icon, width, height, gap)
                    self.assertLessEqual(work[0], x)
                    self.assertLessEqual(work[1], y)
                    self.assertLessEqual(x + width, work[2])
                    self.assertLessEqual(y + height, work[3])
                    if icon[1] >= work[3]:
                        self.assertLessEqual(y + height, icon[1])
                    if icon[3] <= work[1]:
                        self.assertGreaterEqual(y, icon[3])


class SetupFeedback(unittest.TestCase):
    def test_new_setup_defaults_to_refusal_before_reset(self):
        from tools.dairyplan_pilot.setup_entry import Setup

        setup = Setup.__new__(Setup)
        setup.embedded, setup.profile, setup.root = True, Mock(), Mock()
        setup.on_close = Mock()
        previous = setup.profile
        with patch("tools.dairyplan_pilot.setup_entry.messagebox.askyesno", return_value=False) as ask:
            setup.reset()
        self.assertIs(setup.profile, previous)
        setup.on_close.assert_called_once_with()
        self.assertEqual(ask.call_args.kwargs["default"], "no")
        self.assertIn("может остановить передачу доек", ask.call_args.args[1])
        self.assertIn("останутся на диске", ask.call_args.args[1])

    def test_shortcuts_use_key_code_instead_of_the_layout_symbol(self):
        from tools.dairyplan_pilot.setup_entry import edit_shortcut

        for code, latin, cyrillic, action in ((65, "a", "ф", "SelectAll"), (67, "c", "с", "Copy"),
                                                (86, "v", "м", "Paste"), (88, "x", "ч", "Cut")):
            for symbol in (latin, cyrillic):
                event = Mock(keycode=code, keysym=symbol, state=4)
                self.assertEqual(edit_shortcut(event), "break")
                event.widget.event_generate.assert_called_once_with(f"<<{action}>>")
        event = Mock(keycode=86, state=0x20004)
        self.assertIsNone(edit_shortcut(event))
        event.widget.event_generate.assert_not_called()

    def test_wheel_is_consumed_before_the_combobox_class_binding(self):
        from tools.dairyplan_pilot.setup_entry import Setup

        setup = Setup.__new__(Setup)
        setup.fields = {}
        with (patch("tools.dairyplan_pilot.setup_entry.tk.StringVar"),
              patch("tools.dairyplan_pilot.setup_entry.ttk.Label"),
              patch("tools.dairyplan_pilot.setup_entry.ttk.Combobox") as combobox):
            setup.field(Mock(), 0, "mode", "Режим", choices=("a", "b"))
        sequence, callback = combobox.return_value.bind.call_args.args
        self.assertEqual(sequence, "<MouseWheel>")
        self.assertEqual(callback(Mock(delta=-120)), "break")

    def test_address_and_pinned_path_messages(self):
        from dairyplan_agent.windows_text import for_worker, require_address_scheme

        with self.assertRaisesRegex(ConfigError, "Адрес должен начинаться с https://"):
            require_address_scheme("127.0.0.1")
        require_address_scheme("https://192.168.0.10:8443")
        require_address_scheme("http://127.0.0.1:8945")
        refused = for_worker("Приёмник не ответил. Проверьте адрес, запущенный приёмник и для двух ПК — HTTPS-прокси.")
        self.assertIn("«Анализ кормления» по этому адресу не отвечает", refused)
        self.assertIn("убедитесь, что программа запущена", refused)
        explanation = for_worker("Пути входов расходятся с журналом.")
        self.assertIn("верните его на прежнее место", explanation)
        self.assertIn("согласуйте перенос с администратором", explanation)

    @unittest.skipUnless(os.name == "nt", "Требуется Windows.")
    def test_missing_journal_and_other_journal_of_same_source_are_risks(self):
        from dairyplan_agent.windows_app import journal_risk

        previous = Mock(binding={"dbId": "test"}, identity={"sourceId": "report"})
        candidate = Mock(binding=previous.binding, identity=previous.identity)
        candidate.journal.is_file.return_value = False
        self.assertTrue(journal_risk(None, candidate))
        candidate.journal.is_file.return_value = True
        self.assertTrue(journal_risk(previous, candidate))
        previous.journal = candidate.journal
        self.assertFalse(journal_risk(previous, candidate))
        candidate.journal = Mock()
        candidate.identity = {"sourceId": "other"}
        self.assertFalse(journal_risk(previous, candidate))


class ExchangeLifecycle(Fixture):
    def setUp(self):
        super().setUp()
        self.receiver = MockReceiver(self.settings.binding)
        self.entered, self.release = Event(), Event()
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def reply(self, status, value):
                data = json.dumps(value).encode()
                try:
                    self.send_response(status)
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                except socket.error:
                    pass

            def do_GET(self):
                self.reply(200, {**fixture.receiver.binding, "ok": True})

            def do_POST(self):
                name = self.path.rsplit("/", 1)[-1]
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                status, value = fixture.receiver.post(name, body)
                if name == "import" and fixture.pause_import:
                    fixture.entered.set()
                    fixture.release.wait(4)
                self.reply(status, value)

            def log_message(self, *args):
                pass

        self.pause_import = False
        server = self.stack.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Handler))
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.stack.callback(thread.join, 5)
        self.stack.callback(server.shutdown)
        self.cfg["receiver"]["url"] = f"http://127.0.0.1:{server.server_port}"
        self.cfg.update(pollSeconds=1, timeoutSeconds=2)
        self.persist()
        self.lock_path = self.settings.journal.with_name(self.settings.journal.name + ".lock")
        self.append(frame())

    def worker(self, settings=None):
        exchange = Exchange(settings or self.settings)
        exchange.start()
        self.addCleanup(self.stop, exchange)
        return exchange

    def stop(self, exchange):
        exchange.stop.set()
        self.release.set()
        exchange.join(6)
        self.assertFalse(exchange.is_alive(), exchange.status)

    def until(self, predicate, exchange):
        end = time.monotonic() + 6
        while time.monotonic() < end and exchange.is_alive():
            if predicate():
                return
            time.sleep(.02)
        self.fail(str(exchange.status))

    def test_runs_on_start_handles_local_trigger_and_releases_journal(self):
        exchange = self.worker()
        self.until(lambda: exchange.status.delivered and exchange.status.queued == 0, exchange)
        self.assertEqual(exchange.status.state, "working")
        original = self.receiver.events.copy()
        with self.assertRaises(AlreadyRunning), exclusive(self.lock_path):
            self.fail("second exchange acquired the lock")
        exchange.request()
        self.until(lambda: not exchange.trigger.exists() and not exchange.trigger.with_suffix(".sync.active").exists(),
                   exchange)
        self.stop(exchange)
        with exclusive(self.lock_path), closing(Journal(self.settings)) as journal:
            self.assertEqual(journal.acknowledged(), len(original))
        resumed = self.worker()
        self.until(lambda: resumed.status.at and resumed.status.queued == 0, resumed)
        self.assertEqual(self.receiver.events, original)

    def test_stop_during_read_preserves_cursor_and_resumes(self):
        from dairyplan_agent.reports import _open_shared

        def open_report(path):
            self.entered.set()
            self.release.wait(4)
            return _open_shared(path)

        exchange = self.worker(replace(self.settings, report_opener=open_report))
        self.assertTrue(self.entered.wait(4))
        self.stop(exchange)
        with exclusive(self.lock_path), closing(Journal(self.settings)) as journal:
            self.assertEqual(journal.high(), 0)
            self.assertEqual(journal.db.execute("SELECT position FROM cursors").fetchone()[0], 0)
        resumed = self.worker()
        self.until(lambda: resumed.status.delivered and resumed.status.queued == 0, resumed)

    def test_missing_report_sets_alert_and_restoring_it_clears_alert(self):
        exchange = self.worker()
        self.until(lambda: exchange.status.state == "working", exchange)
        report = self.settings.inputs["combined"]
        missing = report.with_suffix(".held")
        self.until(lambda: not exchange.request_pending(), exchange)
        report.rename(missing)
        exchange.request()
        self.until(lambda: exchange.status.alert == "report", exchange)
        self.assertIn(report.name, exchange.status.detail)
        missing.rename(report)
        exchange.request()
        self.until(lambda: exchange.status.state == "working", exchange)
        self.assertIsNone(exchange.status.alert)

    def test_stop_during_request_releases_lock_and_retries_safely(self):
        self.pause_import = True
        exchange = self.worker()
        self.assertTrue(self.entered.wait(4))
        exchange.stop.set()
        with self.assertRaises(AlreadyRunning), exclusive(self.lock_path):
            self.fail("journal released before the request returned")
        self.stop(exchange)
        self.assertEqual(len(self.receiver.events), 1)
        self.pause_import = False
        resumed = self.worker()
        self.until(lambda: resumed.status.delivered and resumed.status.queued == 0, resumed)
        self.assertEqual(len(self.receiver.events), resumed.status.delivered)
        self.assertTrue(all(self.receiver.events[seq] == checksum for seq, checksum in self.receiver.posted))


if __name__ == "__main__":
    unittest.main()
