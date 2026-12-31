"""Синтетические входы, временный журнал и настоящий HTTP-приёмник на loopback."""

import ctypes
import errno
import json
import os
import sqlite3
import subprocess
import sys
import time
import unittest
from contextlib import ExitStack, closing, contextmanager
from datetime import timedelta
from unittest.mock import patch

from dairyplan_agent.__main__ import archive_head, cycle, cycle_counts
from dairyplan_agent.agent import Agent
from dairyplan_agent.manual import ManualRuns
from dairyplan_agent.reports import ReportReadError
from dairyplan_agent.tests.test_agent import (
    DAY, NOW, ROOT, TOKEN, CaptureHTTPFixture, Fixture, HTTPFixture, JournalContext, MockReceiver, frame, session,
)
from dairyplan_agent.transport import Receiver


@contextmanager
def exclusive_windows_file(path):
    from ctypes import wintypes

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                                   wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    kernel.CreateFileW.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel.CreateFileW(str(path), 0x40000000, 0, None, 3, 0x80, None)
    if handle == wintypes.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        yield
    finally:
        kernel.CloseHandle(handle)


class TestInputStatus(Fixture):
    def test_missing_checkpoint_survives_restarts_and_expires_without_gap(self):
        receiver = MockReceiver(self.settings.binding)
        raw = frame()[:-2]
        self.append(raw)
        with JournalContext(self.settings) as first:
            self.assertIn("Ожидается завершение", cycle(first, receiver, NOW))
            checkpoint = dict(Agent(first, NOW).source.cursor("combined"))
            expected = self.events(first)
        held = self.file.with_suffix(".held")
        self.file.rename(held)
        with JournalContext(self.settings) as first:
            self.assertIn("Ранее доступный файл", cycle(first, receiver, NOW))
            since = first.input_status("combined")["since"]
        journal = self.open()
        time_later = NOW + timedelta(seconds=301)
        for _ in range(5):
            self.assertIn("Просрочка источника", cycle(journal, receiver, time_later))
        self.assertEqual(journal.input_status("combined"), {"code": "missing", "since": since, "overdue": True})
        self.assertEqual(dict(Agent(journal, NOW).source.cursor("combined")), checkpoint)
        self.assertEqual(self.events(journal), expected)
        held.rename(self.file)
        self.append(frame()[-2:])
        self.assertIsNone(cycle(journal, receiver, time_later))
        source = Agent(journal, NOW).source
        self.assertEqual(source.cursor("combined")["generation"], 1)
        self.assertEqual(source.bytes("combined", 1, 0, len(frame())), frame())
        self.assertFalse(self.events(journal, "gap"))

    def test_access_and_generic_io_errors_are_distinct_from_loss(self):
        journal = self.open()
        receiver = MockReceiver(self.settings.binding)
        before = archive_head(journal)
        for error, code in ((PermissionError(errno.EACCES, "synthetic"), "access_denied"),
                            (OSError(errno.EIO, "synthetic"), "io_error")):
            with self.subTest(code=code), patch("dairyplan_agent.reports._open_shared", side_effect=error):
                self.assertIsNotNone(cycle(journal, receiver, NOW))
                self.assertEqual(journal.input_status("combined")["code"], code)
                self.assertEqual(cycle_counts(journal, before)["errorReports"], 1)
        self.assertEqual(journal.high(), 0)
        self.append(frame())
        self.assertIsNone(cycle(journal, receiver, NOW))
        self.assertFalse(self.events(journal, "gap"))

    def test_bounded_unstable_read_keeps_checkpoint(self):
        journal = self.open()
        receiver = MockReceiver(self.settings.binding)
        self.append(frame())
        self.assertIsNone(cycle(journal, receiver, NOW))
        head = archive_head(journal)
        with patch("dairyplan_agent.source.reports.read_chunk", side_effect=ReportReadError("changed", "synthetic")) as read:
            for _ in range(6):
                self.assertIsNotNone(cycle(journal, receiver, NOW))
            self.assertEqual(read.call_count, 6)
        self.assertEqual(head, archive_head(journal))
        self.assertEqual(journal.input_status("combined")["code"], "changed")

    def test_rewrite_outside_anchor_and_replacement_are_confirmed(self):
        journal = self.open()
        receiver = MockReceiver(self.settings.binding)
        raw = frame() * 40
        self.append(raw)
        self.assertIsNone(cycle(journal, receiver, NOW))
        self.file.write_bytes(raw.replace(b"150", b"151", 1) + frame())
        self.assertIn("Прочитанные байты", cycle(journal, receiver, NOW))
        self.assertEqual(len(self.events(journal, "gap")), 1)
        old = self.file.with_suffix(".old")
        self.file.rename(old)
        self.file.write_bytes(old.read_bytes())
        self.assertIn("подменён", cycle(journal, receiver, NOW))
        source = Agent(journal, NOW).source
        self.assertEqual(source.cursor("combined")["generation"], 3)
        self.assertEqual(source.bytes("combined", 1, 0, len(raw)), raw)
        self.assertEqual(len(self.events(journal, "gap")), 2)

    def test_capture_recovers_if_the_original_feed_reappears(self):
        self.prepare_capture()
        journal = self.open()
        receiver = MockReceiver(self.settings.binding)
        self.admit_capture(journal)
        self.emit_check(raw=frame(), snapshot=session())
        held = self.feed.with_suffix(".held")
        self.feed.rename(held)
        self.assertIsNotNone(cycle(journal, receiver, NOW))
        self.assertFalse(journal.get("capture")["halted"])
        self.assertEqual(journal.get("capture")["seq"], 0)
        held.rename(self.feed)
        self.assertIsNone(cycle(journal, receiver, NOW))
        self.assertEqual(journal.get("capture")["seq"], 1)
        self.assertFalse(self.events(journal, "gap"))
        self.assertEqual(sum(event["payload"]["verified"] for event in self.events(journal, "groups")), 1)


class WindowsCommandFixture(HTTPFixture):
    def setUp(self):
        super().setUp()
        self.exe = os.environ.get("DAIRYPLAN_AGENT_TEST_EXE")
        program = [self.exe] if self.exe else [sys.executable, "-B", "-X", "utf8", "-m", "dairyplan_agent"]
        self.command = [*program, "--config", str(self.config)]
        self.cfg["pollSeconds"] = 1
        self.cfg["timeoutSeconds"] = 2
        self.persist()

    def cli(self, *args):
        env = {**os.environ, "TMP": str(self.root), "TEMP": str(self.root)}
        if not self.exe:
            env["PYTHONPATH"] = str(ROOT)
        result = subprocess.run([*self.command, *args], cwd=self.root, capture_output=True, timeout=30, env=env)
        self.assertNotIn(TOKEN.encode(), result.stderr + result.stdout)
        return result

    def read_local_status(self):
        if self.settings.journal.is_file():
            with closing(sqlite3.connect(self.settings.journal.as_uri() + "?mode=ro", uri=True)) as db:
                row = db.execute("SELECT value FROM meta WHERE key='inputStatus-combined'").fetchone()
                return json.loads(row[0])["code"] if row else None
        return None

    def wait_until(self, runner, predicate):
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            self.assertIsNone(runner.poll())
            if predicate():
                return
            time.sleep(0.1)
        self.fail(f"Истёк срок ожидания. Приёмник: {self.dp.status()['highSeq']}; вход: {self.read_local_status()}")


class TestWindowsCommands(WindowsCommandFixture):
    def test_cold_missing_source_and_manual_request_recover_in_background(self):
        self.file.unlink()
        self.assertEqual(self.cli("check").returncode, 3)
        self.assertFalse(self.settings.journal.exists())
        once = self.cli("once")
        self.assertEqual(once.returncode, 3, once.stderr)
        self.assertEqual(json.loads(once.stdout)["highSeq"], 0)
        self.assertEqual(self.cli("sync").returncode, 3)
        self.assertFalse(self.dp.status()["needsReview"])
        with self.background([*self.command, "run"], frozen=bool(self.exe)) as runner:
            request = self.request_from_app()
            self.wait_until(runner, lambda: self.dp.status()["manualRun"]["status"] == "error")
            self.assertEqual(self.dp.status()["manualRun"]["runId"], request["runId"])
            self.assertEqual(self.dp.status()["highSeq"], 0)
            self.assertFalse(self.dp.status()["needsReview"])
            self.assertEqual(self.cli("sync").returncode, 4)
            self.append(frame())
            self.wait_until(runner, lambda: self.dp.status()["contiguousSeq"] == 3)
            self.clock.return_value += timedelta(seconds=16)
            self.request_from_app()
            self.wait_until(runner, lambda: self.dp.status()["manualRun"]["result"] == "no_data")
        manifest = json.loads(self.cli("inspect", "--archive").stdout)
        self.assertEqual((manifest["highSeq"], manifest["acknowledged"]), (3, 3))
        self.assertEqual(manifest["files"][0]["generation"], 1)
        self.assertNotEqual(self.dp.status().get("reviewReason"), "gap")
        self.assertIsNone(self.dp.days(DAY, DAY)["days"][0]["milk"])

    @unittest.skipUnless(os.name == "nt", "Нужен дескриптор Windows без разрешения совместного доступа.")
    def test_win32_lock_before_and_after_first_read_with_outbox(self):
        self.append(frame())
        with exclusive_windows_file(self.file):
            self.assertEqual(self.cli("check").returncode, 3)
            result = self.cli("sync")
            self.assertEqual(result.returncode, 3, result.stderr)
            self.assertEqual(json.loads(result.stdout)["files"][0]["status"]["code"], "busy")
            self.assertEqual(self.dp.status()["highSeq"], 0)
            self.assertFalse(self.dp.status()["needsReview"])
        self.mode("off")
        self.assertEqual(self.cli("once").returncode, 3)
        manifest = json.loads(self.cli("inspect", "--archive").stdout)
        self.assertEqual((manifest["highSeq"], manifest["acknowledged"]), (3, 0))
        self.mode("shadow")
        with ExitStack() as hold:
            hold.enter_context(exclusive_windows_file(self.file))
            with self.background([*self.command, "run"], frozen=bool(self.exe)) as runner:
                self.wait_until(runner, lambda: self.dp.status()["contiguousSeq"] == 3)
                self.assertEqual(self.read_local_status(), "busy")
                self.request_from_app()
                self.wait_until(runner, lambda: self.dp.status()["manualRun"]["status"] == "error")
                self.assertEqual(self.cli("sync").returncode, 4)
                hold.close()
                self.wait_until(runner, lambda: self.read_local_status() == "ready")
        self.assertEqual(self.cli("once").returncode, 0)
        final = json.loads(self.cli("inspect", "--archive").stdout)
        self.assertEqual(final["events"], manifest["events"])
        self.assertEqual(final["files"][0]["position"], len(frame()))
        self.assertNotEqual(self.dp.status().get("reviewReason"), "gap")

    def test_error_report_is_not_reported_as_success_on_repeat(self):
        self.append(frame().replace(b"ROWS\t1", b"ROWS\t9"))
        for command in ("once", "sync"):
            result = self.cli(command)
            self.assertEqual(result.returncode, 3, result.stderr)
            self.assertGreater(json.loads(result.stdout)["counts"]["errorReports"], 0)
        self.append(frame())
        self.assertEqual(self.cli("once").returncode, 0)

    def test_mismatched_receipt_cannot_close_manual_result(self):
        journal = self.open()
        receiver = Receiver(self.settings)
        manual = ManualRuns(journal, receiver)
        request = self.request_from_app()
        active = manual.claim(lambda: archive_head(journal))
        self.assertEqual(active["runId"], request["runId"])
        self.assertIsNone(cycle(journal, receiver, NOW))
        post = receiver.post

        def different_counts(endpoint, body):
            status, response = post(endpoint, body)
            response["manualRun"]["delivered"] += 1
            return status, response

        with patch.object(receiver, "post", side_effect=different_counts):
            manual.finish(active, cycle_counts(journal, active["before"]), None)
        self.assertIsNotNone(journal.get("manualRun"))
        manual.send_result(journal.get("manualRun"))
        self.assertIsNone(journal.get("manualRun"))
        self.assertEqual(self.dp.status()["manualRun"]["result"], "no_data")

    def test_process_replays_same_outbox_after_receiver_commits_and_drops_reply(self):
        self.append(frame())
        self.handler.remaining = True
        first = self.cli("once")
        self.assertEqual(first.returncode, 3, first.stderr)
        queued = json.loads(first.stdout)
        self.assertEqual((queued["highSeq"], queued["acknowledged"], queued["counts"]["queued"]), (3, 0, 3))
        self.assertEqual(self.dp.status()["contiguousSeq"], 1)
        initial = json.loads(self.cli("inspect", "--archive").stdout)
        self.assertEqual(self.cli("sync").returncode, 0)
        settled = json.loads(self.cli("inspect", "--archive").stdout)
        self.assertEqual(settled["events"], initial["events"])
        self.assertEqual((settled["delivery"], settled["acknowledged"], self.dp.status()["contiguousSeq"]), (1, 3, 3))

    def test_correct_input_path_only_before_first_successful_read(self):
        self.cfg["inputs"]["combined"] = "reports/Опечатка.tsv"
        self.persist()
        self.assertEqual(self.cli("sync").returncode, 3)
        self.assertEqual(self.dp.status()["highSeq"], 0)
        self.cfg["inputs"]["combined"] = "reports/Combined.tsv"
        self.persist()
        self.append(frame())
        self.assertEqual(self.cli("check").returncode, 0)
        self.assertEqual(self.cli("inspect").returncode, 0)
        with closing(sqlite3.connect(self.settings.journal.as_uri() + "?mode=ro", uri=True)) as db:
            original = json.loads(db.execute("SELECT value FROM meta WHERE key='source'").fetchone()[0])
            self.assertTrue(original["inputs"]["combined"].endswith("Опечатка.tsv"))
        self.assertEqual(self.cli("sync").returncode, 0)
        manifest = json.loads(self.cli("inspect", "--archive").stdout)
        self.assertEqual((manifest["binding"], manifest["delivery"], manifest["highSeq"]), (self.settings.binding, 1, 3))
        self.file.with_name("Другой файл.tsv").write_bytes(frame())
        self.cfg["inputs"]["combined"] = "reports/Другой файл.tsv"
        self.persist()
        for command in ("check", "sync", "inspect"):
            result = self.cli(command)
            self.assertEqual(result.returncode, 2, result.stderr)
            self.assertIn("Для просмотра укажите исходные пути", result.stderr.decode("utf-8"))
        self.cfg["inputs"]["combined"] = "reports/Combined.tsv"
        self.persist()
        self.assertEqual(json.loads(self.cli("inspect", "--archive").stdout)["events"], manifest["events"])

    def test_archive_compact_cli_and_background_manual_request(self):
        self.cfg.update(archiveDate=DAY)
        self.cfg["format"].update(encoding="cp1252", date_format="%Y%m%d", time_format="%H:%M", decimal_mark=",")
        self.persist()
        self.file.unlink()
        self.assertEqual(self.cli("archive", "--date", DAY).returncode, 3)
        compact = (
            b" BEGIN \t 20261227 \t 06:56 \r\n"
            b" G\t    1\t     150,00\t     8\t 20261227 \t 06:10 \t 06:35 \t Kg\r\n"
            b" S\t 20261227 \t 06:55 \t 20261227 \t 06:05 \t 06:40 \t"
            b"       1\t       2\t     150,00\t       8\t       0\t Kg\r\n"
            b" ROWS\t         1\t         1\r\n $ \r\n"
        )
        self.file.write_bytes(compact)
        if os.name == "nt":
            with exclusive_windows_file(self.file):
                locked = self.cli("once")
                self.assertEqual(locked.returncode, 3, locked.stderr)
                self.assertEqual(json.loads(locked.stdout)["archiveScan"]["code"], "busy")
                self.assertEqual(self.dp.status()["highSeq"], 0)
        self.assertEqual(self.cli("check").returncode, 0)
        self.assertEqual(self.cli("once").returncode, 0)
        self.assertEqual(self.cli("sync").returncode, 0)
        self.assertEqual(self.cli("archive", "--date", DAY).returncode, 0)
        self.assertEqual(self.cli("archive", "--date", "2031-02-30").returncode, 2)
        self.assertEqual(self.dp.status()["contiguousSeq"], 2)
        self.assertIsNone(self.dp.days(DAY, DAY)["days"][0]["milk"])
        request = self.request_from_app()
        with self.background([*self.command, "run"], frozen=bool(self.exe)) as runner:
            self.wait_until(runner, lambda: self.dp.status()["manualRun"]["status"] == "done")
        manual = self.dp.status()["manualRun"]
        self.assertEqual((manual["runId"], manual["result"], manual["delivered"]), (request["runId"], "no_data", 0))


@unittest.skipUnless(os.name == "nt", "Нужен дескриптор Windows без разрешения совместного доступа.")
class TestWindowsCapture(WindowsCommandFixture, CaptureHTTPFixture):
    def at(self, minutes, seconds=0):
        # Put the closed Check within 90 s of the real subprocess clock.
        return super().at(minutes + 34, seconds)

    def setUp(self):
        super().setUp()
        self.prepare_capture(at=self.at(-55).isoformat())
        admission = self.cli("capture-admit", "--pilot", "Синтетическая проверка DPCAP1")
        self.assertEqual(admission.returncode, 0, admission.stderr)
        self.baseline = json.loads(self.cli("inspect").stdout)["capture"]

    def test_admitted_release_resumes_after_win32_lock_and_restart(self):
        self.emit_milking(1, "before", -35)
        with ExitStack() as hold:
            hold.enter_context(exclusive_windows_file(self.file))
            request = self.request_from_app()
            with self.background([*self.command, "run"], frozen=bool(self.exe)) as runner:
                self.wait_until(runner, lambda: self.dp.status()["manualRun"]["status"] == "error")
                self.assertEqual(self.dp.status()["manualRun"]["runId"], request["runId"])
                self.assertEqual(self.dp.status()["highSeq"], 0)
            pending = json.loads(self.cli("inspect").stdout)
            self.assertEqual(pending["capture"], self.baseline)
            self.assertEqual(pending["files"][0]["status"]["code"], "busy")
            self.clock.return_value += timedelta(seconds=16)
            with self.background([*self.command, "run"], frozen=bool(self.exe)) as runner:
                hold.close()
                self.wait_until(runner, lambda: self.dp.status()["contiguousSeq"] == 2)
                new = self.request_from_app()
                self.wait_until(runner, lambda: self.dp.status()["manualRun"]["result"] == "no_data")
        self.assertNotEqual(request["runId"], new["runId"])
        final = json.loads(self.cli("inspect", "--archive").stdout)
        self.assertEqual((final["capture"]["seq"], final["highSeq"], final["acknowledged"]), (1, 2, 2))
        self.assertFalse(final["capture"]["reportBlocked"])
        self.assertFalse(self.dp.status()["needsReview"])
        data = self.dp.days(self.day, self.day)["days"][0]
        self.assertEqual(data["sessions"][0]["status"], "accepted")
        self.assertEqual(data["kg"], 150)

    def test_changed_bytes_after_win32_lock_cannot_pass_the_seal(self):
        self.emit_milking(1, "before", -35)
        with exclusive_windows_file(self.file):
            self.assertEqual(self.cli("once").returncode, 3)
        source = self.file.read_bytes()
        first = self.at(-39).strftime("%H:%M:%S").encode()
        moved = self.at(-38).strftime("%H:%M:%S").encode()
        self.assertIn(first, source)
        self.file.write_bytes(source.replace(first, moved, 1))
        for command in ("sync", "once"):
            result = self.cli(command)
            self.assertEqual(result.returncode, 3, result.stderr)
            data = json.loads(result.stdout)
            self.assertIn("Байты Combined отличаются от запечатанных", data["capture"]["reportIssue"])
        day = self.dp.days(self.day, self.day)["days"][0]
        self.assertIsNone(day["milk"])
        self.assertNotEqual(day["sessions"][0]["status"], "accepted")
