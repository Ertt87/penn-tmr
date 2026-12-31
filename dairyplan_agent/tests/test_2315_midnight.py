"""V18 (2.3.15): конец сеанса 24:00 и 24:00:00 в строгом и архивном разборе."""

import sys
import tempfile
import unittest
from datetime import datetime, time, timedelta, timezone
from pathlib import Path

from dairyplan_agent import archive, reports
from dairyplan_agent.__main__ import cycle
from dairyplan_agent.config import ConfigError
from dairyplan_agent.tests.test_agent import DAY, Fixture, HTTPFixture, group, session
from dairyplan_agent.transport import Receiver

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools" / "dairyplan_pilot"))
import setup_core

ZONE = timezone(timedelta(hours=7))
ISO = reports.ReportFormat()
COMPACT = reports.ReportFormat(date_format="%Y%m%d", time_format="%H:%M", decimal_mark=",")


def clock(fmt, value):
    return value if fmt.time_format == "%H:%M" else value + ":00"


def day_text(fmt, day=DAY):
    return day.replace("-", "") if fmt.date_format == "%Y%m%d" else day


def mass_text(fmt):
    return "150,00" if fmt.decimal_mark == "," else "150"


def s_row(check_day=DAY, check="06:55:00", start_day=DAY, start="06:05:00", end="06:40:00",
          schedule="1", session_num="2", mass="150", count="8", reattach="0", unit="kg"):
    return (f"{check_day}\t{check}\t{start_day}\t{start}\t{end}\t{schedule}\t{session_num}\t"
            f"{mass}\t{count}\t{reattach}\t{unit}\r\n").encode()


def g_row(day=DAY, first="06:10:00", last="06:35:00", mass="150"):
    return f"1\t{mass}\t8\t{day}\t{first}\t{last}\tkg\r\n".encode()


def frame(s=None, g=None, day=DAY, at="06:56:00"):
    return (f"BEGIN\t{day}\t{at}\r\n".encode() + b"G\t" + (g_row(day) if g is None else g) +
            b"S\t" + (s_row() if s is None else s) + b"ROWS\t1\t1\r\n$\r\n")


def frame_for(fmt, end, start="23:30", day=DAY):
    d = day_text(fmt, day)
    s = s_row(check_day=d, check=clock(fmt, "06:55"), start_day=d, start=clock(fmt, start),
              end=end, mass=mass_text(fmt))
    g = g_row(day=d, first=clock(fmt, "06:10"), last=clock(fmt, "06:35"), mass=mass_text(fmt))
    return frame(s, g, day=d, at=clock(fmt, "06:56"))


def parsed(raw, fmt=ISO):
    return reports.parse_combined(raw, fmt=fmt, final=True).fragments[0]


class StrictMidnightTest(unittest.TestCase):
    def test_working_parser_reads_printed_end_24_as_midnight(self):
        for fmt, end in ((ISO, "24:00:00"), (ISO, "24:00"), (COMPACT, "24:00")):
            with self.subTest(fmt=fmt.time_format, end=end):
                part = parsed(frame_for(fmt, end), fmt)
                self.assertTrue(part.valid)
                row, = part.sessions
                self.assertTrue(row.end_24)
                self.assertEqual(row.end_time, time.min)
                twin, = parsed(frame_for(fmt, clock(fmt, "00:00")), fmt).sessions
                self.assertFalse(twin.end_24)
                self.assertEqual(row.values, twin.values, "24:00 и 00:00 дают один факт")

    def test_working_parser_rejects_other_24_values_and_missing_start(self):
        for kwargs in ({"end": "24:01:00"}, {"end": "24:00:01"}, {"end": "24:30"}, {"end": "25:00:00"},
                       {"end": "24:00:00", "start": ""}, {"end": "24:00:00", "start_day": ""}):
            with self.subTest(kwargs=kwargs):
                part = parsed(frame(s_row(**kwargs)))
                self.assertFalse(part.valid)
                self.assertEqual(part.sessions, ())

    def test_working_parser_rejects_24_in_other_fields(self):
        for field in ("check", "start", "group_first", "group_last", "begin"):
            with self.subTest(field=field):
                kwargs, g, at = {}, None, "06:56:00"
                if field == "check":
                    kwargs = {"check": "24:00:00"}
                elif field == "start":
                    kwargs = {"start": "24:00:00"}
                elif field == "group_first":
                    g = g_row(first="24:00:00")
                elif field == "group_last":
                    g = g_row(last="24:00:00")
                elif field == "begin":
                    at = "24:00:00"
                part = parsed(frame(s_row(**kwargs), g, at=at))
                self.assertFalse(part.valid)
                self.assertTrue(any(i.code == "invalid_field" for i in part.issues))
                if field in ("check", "start"):
                    self.assertEqual(part.sessions, ())
                if field in ("group_first", "group_last"):
                    self.assertEqual(part.groups, ())

    def test_controls_00_and_2359_still_read_in_both_paths(self):
        for end, start in (("00:00:00", "23:30:00"), ("23:59:00", "23:00:00")):
            with self.subTest(end=end):
                part = parsed(frame(s_row(start=start, end=end)))
                self.assertTrue(part.valid)
                self.assertEqual(len(part.sessions), 1)
                rows = list(reports.archive_sessions(part, ISO))
                self.assertEqual(len(rows), 1)
                self.assertFalse(getattr(rows[0], "end_24", False))


class ArchiveMidnightTest(unittest.TestCase):
    def test_archive_accepts_both_spellings_in_both_formats(self):
        for fmt, end in ((ISO, "24:00:00"), (ISO, "24:00"), (COMPACT, "24:00"), (COMPACT, "24:00:00")):
            with self.subTest(fmt=fmt.time_format, end=end):
                part = parsed(frame_for(fmt, end), fmt)
                rows = list(reports.archive_sessions(part, fmt))
                self.assertEqual(len(rows), 1)
                row = rows[0]
                self.assertTrue(row.end_24)
                self.assertEqual(row.end_time, time.min)
                payload = archive._session(row, ZONE)
                self.assertEqual(payload["endClock"], "24:00")
                self.assertEqual(payload["end"], "2026-12-28T00:00:00+07:00")
                self.assertEqual(payload["start"], "2026-12-27T23:30:00+07:00")
                self.assertEqual(payload["total"], "150")

    def test_archive_rejects_24_in_other_fields(self):
        for kwargs in ({"check": "24:00:00"}, {"start": "24:00:00"}, {"check": "24:00"}, {"start": "24:00"}):
            with self.subTest(kwargs=kwargs):
                part = parsed(frame(s_row(**kwargs)))
                self.assertEqual(list(reports.archive_sessions(part, ISO)), [])
        for g in (g_row(first="24:00:00"), g_row(last="24:00:00")):
            part = parsed(frame(g=g))
            self.assertEqual(part.groups, ())
        part = parsed(frame(at="24:00:00"))
        self.assertFalse(archive.valid_structure(part), "Повреждение рамки отменяет весь снимок")

    def test_archive_does_not_guess_day_without_start_date(self):
        part = parsed(frame(s_row(start_day="", start="", end="24:00:00")))
        row, = reports.archive_sessions(part, ISO)
        payload = archive._session(row, ZONE)
        self.assertIsNone(payload["end"])
        self.assertNotIn("endClock", payload)

    def test_day_rollover_and_year_limit(self):
        part = parsed(frame(s_row(start="23:30:00", end="24:00:00")))
        row = next(reports.archive_sessions(part, ISO))
        payload = archive._session(row, ZONE)
        self.assertEqual(payload["date"], DAY)
        self.assertEqual(payload["end"], "2026-12-28T00:00:00+07:00")
        edge = parsed(frame_for(ISO, "24:00:00", day="9998-12-31"))
        row = next(reports.archive_sessions(edge, ISO))
        with self.assertRaises(ConfigError):
            archive._session(row, ZONE)

    def test_archive_keeps_original_bytes_and_printed_time(self):
        raw = frame(s_row(start="23:30:00", end="24:00:00"))
        part = parsed(raw)
        row = next(reports.archive_sessions(part, ISO))
        origin = part.raw[row.start:row.end]
        self.assertIn(b"24:00:00", origin, "Исходное напечатанное время сохраняется в байтах")


class ArchiveProfileMidnightTest(Fixture):
    def setUp(self):
        super().setUp()
        self.cfg["archiveDate"] = DAY
        self.persist()

    def test_archive_profile_normalizes_and_preserves_file(self):
        raw = frame(s_row(start="23:30:00", end="24:00:00"))
        self.file.write_bytes(raw)
        journal = self.open()
        self.assertIsNone(archive.poll(journal))
        events = self.events(journal, "archive_mses")
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["payload"]["endClock"], "24:00")
        self.assertEqual(events[0]["payload"]["end"], "2026-12-28T00:00:00+07:00")
        self.assertEqual(self.file.read_bytes(), raw, "Исходный файл не переписывается")
        saved = journal.db.execute("SELECT raw FROM chunks ORDER BY generation DESC LIMIT 1").fetchone()[0]
        self.assertIn(b"24:00:00", saved)

    def test_year_limit_row_is_skipped_without_crash(self):
        raw = frame_for(ISO, "24:00:00", day="9998-12-31")
        self.file.write_bytes(raw)
        journal = self.open()
        warning = archive.poll(journal)
        self.assertIsNotNone(warning)
        self.assertEqual(journal.get("archiveScan")["unreadableRows"], 1)
        self.assertEqual(self.events(journal, "archive_mses"), [])


class WorkingProfileCheckTest(unittest.TestCase):
    def test_report_status_accepts_end_24_and_rejects_2401(self):
        with tempfile.TemporaryDirectory(prefix="midnight-2315-") as temp:
            path = Path(temp) / "Combined.tsv"
            config = {"inputs": {"combined": str(path)},
                      "format": {"encoding": "utf-8", "date_format": "%Y-%m-%d",
                                 "time_format": "%H:%M:%S", "decimal_mark": "."}}
            path.write_bytes(frame(s_row(start="23:30:00", end="24:00:00")))
            ready, message = setup_core.report_status(config)
            self.assertTrue(ready, message)
            path.write_bytes(frame(s_row(start="23:30:00", end="24:01:00")))
            ready, message = setup_core.report_status(config)
            self.assertFalse(ready)
            self.assertIn("MSes_EndTime", message)


class WorkingMidnightHTTPTest(HTTPFixture):
    """V18: конец 24:00 из рабочего Combined доходит до приёмника как следующая полночь."""

    def test_receiver_accepts_kg_on_slot_day_without_duplicate(self):
        after = "2026-12-28"
        self.prepare_capture(at=after + "T00:02:00+07:00")
        journal = self.open()
        receiver = Receiver(self.settings)
        now = datetime.fromisoformat(after + "T00:06:30+07:00")
        self.clock.return_value = now
        self.admit_capture(journal, now)
        row = session(checked_day=after, checked="00:05:00", start="23:05:00", end="24:00:00")
        rows = group(first="23:30:00", last="23:55:00")
        self.emit_check(raw=frame(row, rows, day=after, at="00:06:00"), snapshot=row,
                        checked=after + "T00:05:00+07:00", through=after + "T00:06:05+07:00", slot="night")
        self.assertIsNone(cycle(journal, receiver, now))
        close, = self.events(journal, "mses")
        self.assertEqual(close["payload"]["start"], DAY + "T23:05:00+07:00")
        self.assertEqual(close["payload"]["end"], after + "T00:00:00+07:00")
        self.assertNotIn("endClock", close["payload"])
        self.assertEqual(close["payload"]["total"], "150")

        day = self.dp.days(DAY, DAY)["days"][0]
        night, = [item for item in day["sessions"] if item["status"] == "accepted"]
        self.assertEqual(day["kg"], 150)
        self.assertEqual(self.dp.status()["contiguousSeq"], journal.high())

        sent = journal.high()
        printed = session(checked_day=after, checked="00:05:00", start="23:05:00", end="00:00:00")
        self.append(frame(printed, rows, day=after, at="00:07:00"))
        self.clock.return_value = now + timedelta(minutes=1)
        self.assertIsNone(cycle(journal, receiver, now + timedelta(minutes=1)))
        self.assertEqual(len(self.events(journal, "mses")), 1, "Повтор с 00:00 не создаёт дубль")
        self.assertEqual(journal.high(), sent)
        self.assertEqual(self.dp.days(DAY, DAY)["days"][0]["kg"], 150)


if __name__ == "__main__":
    unittest.main()
