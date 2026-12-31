"""R8/R9. Только временная SQLite, локальные синтетические файлы и MockReceiver."""

import hashlib
import os
import subprocess
import unittest
from datetime import timedelta
from unittest.mock import patch

from dairyplan_agent import capture, native, reports
from dairyplan_agent.__main__ import cycle
from dairyplan_agent.agent import Agent
from dairyplan_agent.config import ConfigError
from dairyplan_agent.journal import digest
from dairyplan_agent.observer import Observer, record
from dairyplan_agent.tests import test_observer as examples
from dairyplan_agent.tests.test_agent import Fixture, JournalContext, MockReceiver, NOW, frame, session
from dairyplan_agent.tests.test_windows_input import exclusive_windows_file


class LongCaptureInput(Fixture):
    def setUp(self):
        super().setUp()
        self.prepare_capture()
        self.receiver = MockReceiver(self.settings.binding)
        with JournalContext(self.settings) as journal:
            self.admit_capture(journal)
            self.base = journal.get("capture")
            self.through = journal.get("observedThrough")

    def poll(self, journal, seconds=0):
        return cycle(journal, self.receiver, NOW + timedelta(seconds=seconds))

    def unchanged(self, journal):
        state = journal.get("capture")
        for key in ("seq", "offset", "prefix", "historySeq", "reportEnd", "halted"):
            self.assertEqual(state[key], self.base[key], key)
        self.assertFalse(journal.get("needsHistory"))
        self.assertEqual(journal.get("observedThrough"), self.through)
        self.assertFalse(self.events(journal, "gap"))
        self.assertFalse(self.events(journal, "groups"))

    def test_mark_busy_changed_and_waiting_share_deadline(self):
        self.capture_record("MARK", 1, NOW.isoformat(), b"")
        until = (NOW + timedelta(seconds=90)).isoformat()
        for seconds, error in enumerate((reports.ReportReadError("busy", "test"),
                                         reports.ReportReadError("changed", "test"), capture.Waiting(),
                                         FileNotFoundError(), PermissionError())):
            with JournalContext(self.settings) as journal, patch.object(capture, "snapshot", side_effect=error):
                self.assertIn(until, self.poll(journal, seconds * 20))
                self.unchanged(journal)
        journal = self.open()
        self.assertIsNone(self.poll(journal, 89))
        self.assertIsNone(self.poll(journal, 91))
        self.assertEqual(journal.get("capture")["seq"], 1)
        self.assertNotIn("readWait", journal.get("capture"))
        self.assertEqual(journal.high(), 0)

    @unittest.skipUnless(os.name == "nt", "Проверка режима общего доступа Win32")
    def test_mark_lock_preserves_position_and_detects_clock_rollback(self):
        self.capture_record("MARK", 1, NOW.isoformat(), b"")
        with exclusive_windows_file(self.feed.with_name("MSes-1.tsv")), JournalContext(self.settings) as journal:
            self.assertIn("Ожидается", self.poll(journal, 5))
            self.unchanged(journal)
        journal = self.open()
        self.assertIn("часы", self.poll(journal, 4))
        self.assertTrue(journal.get("capture")["halted"])
        self.assertEqual(len(self.events(journal, "gap")), 1)

    def test_snapshot_warning_before_limit_without_halting(self):
        journal = self.open()
        agent = Agent(journal, NOW)
        rows = capture.history(agent, session(), NOW)
        with journal.tx(), patch.object(reports, "MAX_FRAME_LINES", 1):
            capture.checkpoint(agent, 1, NOW, session(), rows)
        self.assertIn("80%", capture.resource_warning(journal))
        self.assertFalse(journal.get("capture")["halted"])

    @unittest.skipUnless(os.name == "nt", "Проверка режима общего доступа Win32")
    def test_check_locked_on_windows_reopens_once_without_duplicate(self):
        self.emit_check(raw=frame(), snapshot=session())
        with exclusive_windows_file(self.feed.with_name("MSes-1.tsv")):
            for seconds in (0, 5):
                with JournalContext(self.settings) as journal:
                    self.assertIn("Ожидается", self.poll(journal, seconds))
                    self.unchanged(journal)
        journal = self.open()
        self.assertIsNone(self.poll(journal, 10))
        self.assertIsNone(self.poll(journal, 45))
        self.assertEqual(journal.get("capture")["seq"], 1)
        self.assertEqual(len(self.events(journal, "mses")), 1)
        self.assertEqual([e["payload"]["verified"] for e in self.events(journal, "groups")], [True])

    def test_substitution_of_waiting_record_and_matching_snapshot_fails(self):
        self.capture_record("MARK", 1, NOW.isoformat(), b"")
        self.feed.with_name("MSes-1.tsv").unlink()
        with JournalContext(self.settings) as journal:
            self.assertIsNotNone(self.poll(journal))
            self.unchanged(journal)
        self.feed.write_bytes(self.feed.read_bytes()[:self.base["offset"]])
        self.capture_record("MARK", 1, (NOW + timedelta(seconds=1)).isoformat(), b"")
        journal = self.open()
        self.assertIn("изменена", self.poll(journal, 2))
        self.assertTrue(journal.get("capture")["halted"])
        self.assertEqual(journal.get("capture")["offset"], self.base["offset"])
        self.assertEqual(len(self.events(journal, "gap")), 1)

    def test_wrong_snapshot_bytes_after_wait_cannot_verify(self):
        self.emit_check(raw=frame(), snapshot=session())
        path = self.feed.with_name("MSes-1.tsv")
        path.unlink()
        journal = self.open()
        self.assertIsNotNone(self.poll(journal))
        self.unchanged(journal)
        path.write_bytes(session(start="06:06:01"))
        self.assertIsNotNone(self.poll(journal, 1))
        self.assertTrue(journal.get("capture")["halted"])
        self.assertEqual(journal.get("capture")["seq"], 0)
        self.assertFalse(any(item["payload"]["verified"] for item in self.events(journal, "groups")))
        self.assertTrue(self.events(journal, "gap"))

    def test_expiry_precedes_recovered_check_after_restart(self):
        self.emit_check(raw=frame(), snapshot=session())
        with JournalContext(self.settings) as journal, patch.object(capture, "snapshot", side_effect=capture.Waiting):
            self.assertIn("06:57:35", self.poll(journal))
            self.unchanged(journal)
        journal = self.open()
        self.assertIn("истекло", self.poll(journal, 36))
        self.poll(journal, 38)
        self.assertTrue(journal.get("capture")["halted"])
        self.assertEqual(journal.get("capture")["seq"], 0)
        self.assertEqual(len(self.events(journal, "gap")), 1)
        self.assertFalse(any(e["payload"]["verified"] for e in self.events(journal, "groups")))

    def test_unfinished_record_cannot_extend_wait_by_growing(self):
        journal = self.open()
        for seconds in (0, 60, 91):
            with self.feed.open("ab") as stream:
                stream.write(b"M")
            self.assertIsNotNone(self.poll(journal, seconds))
        self.assertTrue(journal.get("capture")["halted"])
        self.assertEqual(len(self.events(journal, "gap")), 1)

    def test_sequence_hole_is_not_a_temporary_read_error(self):
        self.capture_record("MARK", 2, NOW.isoformat(), b"")
        journal = self.open()
        self.assertIn("Пропуск", self.poll(journal))
        self.assertTrue(journal.get("capture")["halted"])
        self.assertEqual(journal.get("capture")["offset"], self.base["offset"])

    def test_feed_beyond_one_mib_consumes_only_ready_records(self):
        self.capture_record("MARK", 1, NOW.isoformat(), b"")
        first_end = self.feed.stat().st_size
        with self.feed.open("ab") as stream:
            for seq in range(2, 10401):
                stamp = NOW + timedelta(seconds=120 * (seq - 1))
                stream.write(record("MARK", seq, stamp.isoformat(), digest(b"")))
        self.assertGreater(self.feed.stat().st_size, 1024**2)
        journal = self.open()
        agent = Agent(journal, stamp)
        self.assertIsNotNone(capture.poll(agent))
        self.assertEqual(journal.get("capture")["offset"], first_end)
        self.assertEqual(journal.get("capture")["seq"], 1)
        self.assertTrue(journal.get("capture")["halted"])  # MSes-2 просрочен

    def test_full_snapshot_limit_and_low_space_warning(self):
        path = self.feed.with_name("MSes-1.tsv")
        path.write_bytes(b"x" * (1024**2 + 1))
        with self.assertRaises(ConfigError):
            capture.whole_file(path)
        with patch("shutil.disk_usage") as usage:
            usage.return_value.free = 10
            usage.return_value.total = 100
            self.assertIn("Мало места", self.poll(self.open()))


class LongCaptureProducer(Fixture):
    configure_export = examples.TestNativeObserver.configure_export
    print_report = examples.TestNativeObserver.print_report
    append_timed = examples.TestNativeObserver.append_timed
    next_print = examples.TestNativeObserver.next_print
    noise = b"12/26/26 10:15:00   Synthetic Other Task   (1 Sec)\r\n"

    def configure(self, initial=b""):
        self.timed = self.root / "reports" / "TimedEventsLog.dpx"
        self.timed.write_bytes(initial)
        self.cfg["observer"] = {"timedEvents": "reports/TimedEventsLog.dpx"}
        self.prints = {"sessions": [], "combined": []}
        self.old = session(day="2026-12-26")
        self.configure_export()
        self.prints["sessions"].append(self.old)
        self.receiver = MockReceiver(self.settings.binding)

    def start(self, initial=b""):
        self.configure(initial)
        now = examples.at("06:54:00")
        with JournalContext(self.settings) as journal:
            Observer(journal, lambda: now).baseline("Synthetic")
            self.admit_capture(journal, now)
            self.base = journal.get("observer")

    def tick(self, journal, seconds):
        now = examples.at("06:55:00") + timedelta(seconds=seconds)
        return cycle(journal, self.receiver, now, automatic=True)

    def test_known_base_export_survives_second_dpx_read_failure(self):
        self.configure()
        now = examples.at("06:54:00")
        original = reports.read_chunk

        def busy_after_print(path, *args, **kwargs):
            if path == self.timed and self.launch.called:
                raise reports.ReportReadError("busy", "test")
            return original(path, *args, **kwargs)

        with JournalContext(self.settings) as journal, patch.object(reports, "read_chunk", busy_after_print):
            with self.assertRaisesRegex(ConfigError, "Ожидается"):
                Observer(journal, lambda: now).baseline("Synthetic")
            self.assertFalse(journal.get("observer")["error"])
            self.assertFalse(journal.get("capture"))
        journal = self.open()
        Observer(journal, lambda: now + timedelta(seconds=2)).baseline("Synthetic")
        self.admit_capture(journal, now + timedelta(seconds=2))
        self.assertEqual(self.launch.call_count, 1)
        self.assertEqual(journal.get("capture")["seq"], 0)

    def test_mark_publication_crosses_mib_then_consumes_after_restart(self):
        self.start()
        # Синтетическая граница длинного потока. Обе стороны используют прежний формат позиций.
        with JournalContext(self.settings) as journal:
            state = journal.get("observer")
            admitted = journal.get("capture")
            first = self.settings.timestamp(state["through"])
            seq = 0
            with self.feed.open("ab") as stream:
                while True:
                    through = first + timedelta(seconds=120 * (seq + 1))
                    line = record("MARK", seq + 1, through.isoformat(), digest(self.old))
                    if stream.tell() + len(line) > 1024**2:
                        break
                    stream.write(line)
                    seq += 1
            prior = through - timedelta(seconds=120)
            size = self.feed.stat().st_size
            checksum = digest(self.feed.read_bytes())
            state["feed"].update(end=size, sha256=checksum)
            state.update(seq=seq, through=prior.isoformat())
            admitted.update(offset=size, prefix=checksum, seq=seq, historySeq=seq)
            with journal.tx():
                capture.checkpoint(Agent(journal, prior), seq, prior, self.old,
                                   capture.history(Agent(journal, prior), self.old, prior))
                journal.put("observer", state)
                journal.put("capture", admitted)
            self.prints["sessions"].append(self.old)
            self.assertIsNone(Observer(journal, lambda: through).tick())
        journal = self.open()
        now = through + timedelta(seconds=2)
        self.assertIsNone(Observer(journal, lambda: now).tick())
        self.assertGreater(self.feed.stat().st_size, 1024**2)
        self.assertIsNone(capture.poll(Agent(journal, now)))
        self.assertEqual(journal.get("capture")["seq"], seq + 1)
        self.assertEqual(journal.get("capture")["prefix"], digest(self.feed.read_bytes()))
        self.assertEqual(journal.get("observer")["seq"], seq + 1)
        self.assertFalse(self.events(journal, "gap"))

    def test_error_in_second_dpx_block_rolls_back_all_new_blocks(self):
        self.start()
        check = examples.timed_line("06:55:00")
        self.append_timed(check + self.noise * 7000)
        original = reports.read_chunk

        def interrupt(path, offset=0, **kwargs):
            if path == self.timed and offset:
                raise reports.ReportReadError("changed", "test")
            return original(path, offset, **kwargs)

        with JournalContext(self.settings) as journal, patch.object(reports, "read_chunk", interrupt):
            self.assertIn("Ожидается", self.tick(journal, 1))
            self.assertEqual(journal.get("observer")["log"], self.base["log"])
            self.assertEqual(journal.get("observer")["nativeSeq"], 0)
            self.assertIsNone(journal.db.execute("SELECT 1 FROM evidence WHERE kind='native-check'").fetchone())
        self.next_print("06:55:02")
        journal = self.open()
        self.assertIsNone(self.tick(journal, 2))
        self.assertIsNone(self.tick(journal, 5))
        self.assertEqual(journal.get("observer")["nativeSeq"], 1)
        self.assertEqual(len(self.events(journal, "groups")), 1)

    def test_delayed_check_after_read_wait_never_runs_dplist(self):
        self.start()
        self.append_timed(examples.timed_line("06:55:00"))
        with JournalContext(self.settings) as journal, patch.object(
                reports, "read_chunk", side_effect=reports.ReportReadError("busy", "test")):
            self.assertIn("Ожидается", self.tick(journal, 75))
        journal = self.open()
        self.assertIn("после окна", self.tick(journal, 91))
        self.assertTrue(journal.get("capture")["halted"])
        self.assertEqual(self.launch.call_count, 1)

    def test_unknown_export_result_is_fatal_even_with_dpx_busy(self):
        self.start()
        self.append_timed(examples.timed_line("06:55:00"))
        self.launch.side_effect = SystemExit(17)
        with JournalContext(self.settings) as journal, self.assertRaises(SystemExit):
            self.tick(journal, 1)
        journal = self.open()
        with patch.object(reports, "read_chunk", side_effect=reports.ReportReadError("busy", "test")):
            self.assertIn("прерван", self.tick(journal, 2))
        self.assertTrue(journal.get("capture")["halted"])
        self.assertFalse(self.events(journal, "groups"))
        self.assertEqual(self.launch.call_count, 2)

    @unittest.skipUnless(os.name == "nt", "Проверка режима общего доступа Win32")
    def test_dpx_lock_then_check_after_restart(self):
        self.start(self.noise)
        self.append_timed(examples.timed_line("06:55:00"))
        self.next_print("06:55:06")
        with exclusive_windows_file(self.timed):
            for seconds in (1, 3):
                with JournalContext(self.settings) as journal:
                    self.assertIn("Ожидается", self.tick(journal, seconds))
                    self.assertEqual(journal.get("observer")["log"], self.base["log"])
                    self.assertEqual(journal.get("observer")["nativeSeq"], 0)
                    self.assertFalse(journal.get("capture")["halted"])
                    self.assertEqual(journal.high(), 0)
        journal = self.open()
        for seconds in (6, 9, 10):
            self.assertIsNone(self.tick(journal, seconds))
        self.assertEqual(journal.get("observer")["nativeSeq"], 1)
        self.assertEqual(journal.get("capture")["seq"], 1)
        self.assertEqual(self.launch.call_count, 3)
        self.assertEqual([e["payload"]["verified"] for e in self.events(journal, "groups")], [True])

    def test_dpx_busy_deadline_persists_after_restart(self):
        self.start()
        for seconds in (0, 85):
            with JournalContext(self.settings) as journal, patch.object(
                    reports, "read_chunk", side_effect=reports.ReportReadError("changed", "test")):
                self.assertIn("06:56:30", self.tick(journal, seconds))
        journal = self.open()
        self.assertIn("истекло", self.tick(journal, 91))
        self.assertTrue(journal.get("capture")["halted"])
        self.assertEqual(len(self.events(journal, "gap")), 1)
        self.assertEqual(self.launch.call_count, 1)

    def test_dpx_baseline_growth_restart_and_early_rewrite(self):
        initial = self.noise * 22000
        self.assertGreater(len(initial), 1024**2)
        self.start(initial)
        check = examples.timed_line("06:55:00")
        self.append_timed(initial + check[:25])
        with JournalContext(self.settings) as journal:
            self.assertIn("Ожидается", self.tick(journal, 1))
            self.assertEqual(journal.get("observer")["lineEnd"], 2 * len(initial))
            self.assertEqual(journal.get("observer")["nativeSeq"], 0)
            blocks = journal.db.execute("SELECT raw FROM evidence WHERE kind IN ('native-base-log','native-log') "
                                        "ORDER BY rowid")
            self.assertEqual(b"".join(row[0] for row in blocks), initial * 2 + check[:25])
        self.append_timed(check[25:])
        self.next_print("06:55:02")
        journal = self.open()
        self.assertIsNone(self.tick(journal, 2))
        self.assertIsNone(self.tick(journal, 5))
        self.assertEqual(journal.get("observer")["log"]["sha256"], digest(initial * 2 + check))
        self.assertEqual(journal.get("observer")["nativeSeq"], 1)
        with self.timed.open("r+b") as stream:
            stream.write(b"11")
        self.append_timed(self.noise)
        self.assertIsNotNone(self.tick(journal, 6))
        self.assertTrue(journal.get("capture")["halted"])
        self.assertEqual(len(self.events(journal, "gap")), 1)

    def test_dpx_rotation_requires_reconciliation(self):
        self.start(self.noise)
        self.timed.rename(self.timed.with_suffix(".old"))
        self.timed.write_bytes(self.noise)
        journal = self.open()
        self.assertIn("заменён", self.tick(journal, 1))
        self.assertEqual(len(self.events(journal, "gap")), 1)
        self.assertEqual(self.launch.call_count, 1)

    def test_timeout_during_launch_cannot_be_retried(self):
        self.start()
        self.append_timed(examples.timed_line("06:55:00"))
        self.launch.side_effect = subprocess.TimeoutExpired("synthetic", 1)
        journal = self.open()
        self.assertIn("не завершился", self.tick(journal, 1))
        self.assertIsNotNone(self.tick(journal, 2))
        self.assertTrue(journal.get("capture")["halted"])
        self.assertEqual(self.launch.call_count, 2)
        self.assertFalse(self.events(journal, "groups"))

    def test_combined_past_64_mib_resume_only_prepared_suffix(self):
        block = b"z" * 1024**2
        checksum = hashlib.sha256()
        with self.file.open("wb") as stream:
            for _ in range(64):
                stream.write(block)
                checksum.update(block)
        info = self.file.stat()
        pin = {"file": [info.st_dev, info.st_ino], "end": info.st_size, "sha256": checksum.hexdigest()}
        raw = frame()
        self.append(raw[:12])
        saved = native.append_file(self.file, pin, raw)
        self.assertEqual(native.append_file(self.file, pin, raw), saved)
        self.assertEqual(saved["end"], 64 * 1024**2 + len(raw))
        with self.file.open("r+b") as stream:
            stream.write(b"x")
        with self.assertRaises(ConfigError):
            native.verify_stream(self.file, saved)
