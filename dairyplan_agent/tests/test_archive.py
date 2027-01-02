"""Синтетические снимки архива и доставка без рабочего допуска."""

from pathlib import Path
from unittest.mock import patch

from dairyplan_agent import archive, native, reports
from dairyplan_agent.__main__ import archive_head, cycle, cycle_counts
from dairyplan_agent.config import ConfigError, load
from dairyplan_agent.journal import Journal
from dairyplan_agent.tests.test_agent import DAY, Fixture, HTTPFixture, MockReceiver, frame, group, session
from dairyplan_agent.transport import Receiver


class ArchiveTest(Fixture):
    def setUp(self):
        super().setUp()
        self.cfg["archiveDate"] = DAY
        self.persist()

    def test_archive_profile_cannot_share_admission_or_operational_journal(self):
        self.open()
        with self.assertRaises(ConfigError):
            load(self.config, archive_date="2031-11-18")
        self.cfg.pop("archiveDate")
        self.persist()
        with self.assertRaises(ConfigError):
            Journal(self.settings)
        self.cfg["observer"] = {"timedEvents": "reports/timed.dpx"}
        self.persist()
        with self.assertRaises(ConfigError):
            load(self.config, archive_date=DAY)
        self.cfg.pop("observer")
        self.prepare_capture()
        with self.assertRaises(ConfigError):
            load(self.config, archive_date=DAY)

    def test_cli_date_and_ordinary_journal_are_isolated(self):
        self.cfg.pop("archiveDate")
        self.persist()
        self.open()
        with self.assertRaises(ConfigError):
            Journal(load(self.config, archive_date=DAY))
        with self.assertRaises(ConfigError):
            load(self.config, archive_date="20311118")

    def test_structural_failure_keeps_bytes_and_never_queues_rows(self):
        journal = self.open()
        valid = frame()
        for raw in (valid[:-1], valid.replace(b"ROWS\t1", b"ROWS\t9"), valid.replace(b"BEGIN", b"BEGI"),
                    valid.replace(b"$", b" $\t"), valid.replace(b"G\t", b"G\t\t"),
                    valid.replace(b"ROWS", b" ROWS\t1\t1\r\n ROWS"), valid + valid):
            with self.subTest(raw=raw):
                self.file.write_bytes(raw)
                self.assertIsNotNone(archive.poll(journal))
                saved = journal.db.execute("SELECT raw FROM chunks ORDER BY generation DESC LIMIT 1").fetchone()
                self.assertEqual(saved[0], raw)
                self.assertEqual(journal.high(), 0)

    def test_archive_skips_empty_times_and_keeps_errors_for_invalid_times(self):
        self.cfg.update(inputs={"sessions": "reports/s.tsv"})
        self.persist()
        raw = (session() + session(checked="11:10:00", start="", end="") +
               session(checked="11:20:00", start="", end="24:00:00") +
               session(checked="11:30:00", start="12:00:00", end="24:01:00") +
               session(checked="11:40:00", start="24:00:00", end="24:00:00"))
        self.settings.inputs["sessions"].write_bytes(raw)
        strict = reports.parse_snapshot(raw, "sessions", completed=True)
        self.assertEqual(len(strict.sessions), 1)
        self.assertFalse(strict.valid)
        journal = self.open()
        self.assertIsNotNone(archive.poll(journal))
        self.assertEqual(journal.get("archiveScan")["unreadableRows"], 2)
        self.assertEqual(journal.get("archiveScan")["skippedSessions"], 2)
        self.assertEqual(len(self.events(journal, "archive_mses")), 1)

    def test_printed_end_24_with_start_is_next_midnight_without_duplicate(self):
        self.cfg.update(inputs={"sessions": "reports/s.tsv"})
        self.persist()
        printed = session(checked="11:20:00", start="23:00:00", end="24:00:00")
        self.settings.inputs["sessions"].write_bytes(printed)
        strict = reports.parse_snapshot(printed, "sessions", completed=True)
        self.assertTrue(strict.valid)
        self.assertTrue(strict.sessions[0].end_24)
        journal = self.open()
        self.assertIsNone(archive.poll(journal))
        midnight, = (e["payload"] for e in self.events(journal))
        self.assertEqual(midnight["endClock"], "24:00")
        self.assertEqual(midnight["start"], "2026-12-27T23:00:00+07:00")
        self.assertEqual(midnight["end"], "2026-12-28T00:00:00+07:00")
        self.assertEqual(midnight["total"], "150")
        self.settings.inputs["sessions"].write_bytes(printed + printed)
        self.assertIsNone(archive.poll(journal))
        self.assertEqual(journal.high(), 1)

    def test_byte_changes_and_overlapping_inputs_do_not_duplicate_rows(self):
        self.cfg["inputs"].update(groups="reports/g.tsv", sessions="reports/s.tsv")
        self.persist()
        self.file.write_bytes(frame())
        self.settings.inputs["sessions"].write_bytes(session())
        self.settings.inputs["groups"].write_bytes(group())
        journal = self.open()
        self.assertIsNone(archive.poll(journal))
        self.assertEqual(journal.high(), 2)
        self.file.write_bytes(frame().replace(b"150", b" 150.00"))
        self.assertIsNone(archive.poll(journal))
        self.assertEqual(journal.high(), 2)
        self.file.write_bytes(frame().replace(b"150", b"151"))
        self.assertIsNone(archive.poll(journal))
        self.assertEqual(journal.high(), 4)
        self.assertIsNotNone(cycle(journal, MockReceiver(self.settings.binding)))
        self.assertEqual(journal.acknowledged(), 0, "Рабочая квитанция не подтверждает архив")

    def test_even_a_complete_output_does_not_override_a_failed_process(self):
        output = self.file

        def failed(*args, **kwargs):
            output.write_bytes(frame())
            return type("Result", (), {"returncode": 17})

        exe, rfa = Path("DPList.exe"), Path("Synthetic.rfa")
        with patch.object(native.os, "name", "nt"), patch.object(native.subprocess, "run", side_effect=failed):
            with self.assertRaises(ConfigError):
                native.run_report(exe, rfa, 3)


class ArchiveHTTPTest(HTTPFixture):
    def test_disputed_control_and_later_group_window_stay_diagnostic(self):
        self.cfg.update(archiveDate=DAY)
        self.persist()
        tomorrow = "2026-12-28"
        stale = session(day="2026-12-01", start="")
        current = session(checked="06:30:00")
        later = session(day=tomorrow, checked_day="2026-12-30")
        raw = (b" BEGIN\t2026-12-30\t12:00:00\r\n G\t" + group(day=tomorrow) +
               b" G\t8\t0\t0\t\t\t\tkg\r\n S\t" + stale + b" S\t" + current + b" S\t" + later +
               b" ROWS\t  2\t   3\r\n $\r\n")
        self.file.write_bytes(raw)
        journal = self.open()
        receiver = Receiver(self.settings)
        before = archive_head(journal)
        self.handler.remaining = True
        self.assertIsNotNone(cycle(journal, receiver))
        self.assertIsNone(cycle(journal, receiver))
        counts = cycle_counts(journal, before)
        self.assertEqual([counts[k] for k in ("newMses", "newGroups", "newSignals", "errorReports")],
                         [2, 1, 0, 0])
        self.assertEqual(journal.acknowledged(), 3)
        self.assertEqual(journal.get("archiveScan")["strictIssues"], 0)
        self.assertEqual(journal.get("archiveScan")["skippedSessions"], 1)
        self.assertIsNone(journal.get("observedThrough"))
        self.assertTrue(all(e["type"].startswith("archive_") for e in self.events(journal)))
        data = self.dp.history(DAY)
        self.assertEqual(data["totalKg"], 150)
        self.assertIn("check_before_end", data["sessions"][0]["issues"])
        self.assertIsNone(data["groups"])
        self.assertEqual(data["latestGroups"]["date"], tomorrow)
        self.assertIn("late_check", self.dp.history(tomorrow)["sessions"][0]["issues"])
        self.assertIsNone(self.dp.days(DAY, DAY)["days"][0]["kg"])
        before = archive_head(journal)
        self.assertIsNone(cycle(journal, receiver))
        self.assertFalse(any(cycle_counts(journal, before).values()))
