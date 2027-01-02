"""Минутный вывод DPList с пропусками, рабочая очередь и доверенный Check."""

import io
import json
import subprocess
import sys
from contextlib import redirect_stdout
from dataclasses import asdict
from datetime import time, timedelta

from dairyplan_agent import archive, preflight, reports
from dairyplan_agent.__main__ import archive_head, cycle, cycle_counts
from dairyplan_agent.agent import Agent
from dairyplan_agent.tests.test_agent import DAY, NOW, ROOT, Fixture, HTTPFixture, MockReceiver
from dairyplan_agent.tests.test_agent import frame as seconds_frame, session as seconds_session
from tools.dairyplan_pilot.setup_core import report_status


MINUTES = reports.ReportFormat(date_format="%Y%m%d", time_format="%H:%M", decimal_mark=",")
SKIPPED_REASON = "В отчёте DairyPlan у этой дойки не было времени начала или конца. Сверьте дойку вручную."


def session(day="20261227", *, checked="06:55", start="06:05", end="06:40", number=2, mass="137,25"):
    return f"S\t{day}\t{checked}\t{day}\t{start}\t{end}\t1\t{number}\t{mass}\t8\t0\tKg\r\n".encode()


def frame(*rows, at="06:56"):
    return (f"BEGIN\t20261227\t{at}\r\nG\t1\t137,25\t8\t20261227\t06:10\t06:30\tKg\r\n".encode() +
            b"".join(rows) + f"ROWS\t1\t{len(rows)}\r\n$\r\n".encode())


def parse(raw, fmt=MINUTES):
    return reports.parse_combined(raw, fmt=fmt, final=True).fragments[0]


class MissingTimeTest(Fixture):
    def setUp(self):
        super().setUp()
        self.cfg["format"] = asdict(MINUTES)
        self.persist()

    def test_preflight_and_setup_count_skips_and_read_midnight(self):
        night = session("20261228", checked="01:18", start="", end="01:05")
        missing = session(checked="07:05", end="")
        part = parse(frame(night, missing))
        self.assertTrue(part.valid)
        self.assertFalse(part.trusted)
        self.assertEqual([row.start_time for row in part.sessions], [time.min])
        self.assertEqual(part.observed_counts, (1, 2))
        self.assertEqual(list(reports.archive_sessions(part, MINUTES)), list(part.sessions))
        journal = self.open()
        payload = Agent(journal, NOW).describe(part.sessions[0])
        self.assertEqual(payload[0].slot, "night")
        self.assertEqual(payload[1]["start"], "2026-12-28T00:00:00+07:00")
        self.file.write_bytes(frame(night, missing))
        ready, message = report_status(self.cfg | {"inputs": {"combined": str(self.file)}})
        self.assertTrue(ready, message)
        self.assertIn("Пропущено доек без времени начала или конца: 1.", message)
        with redirect_stdout(io.StringIO()) as output:
            code = preflight.main(["combined", str(self.file), "--date-format", "compact",
                                   "--minutes-only", "--decimal-mark", ","])
        self.assertEqual(code, 0)
        fragment = json.loads(output.getvalue())["fragments"][0]
        self.assertEqual(fragment["issues"], [])
        self.assertEqual(fragment["skipped_sessions"][0]["missing"], ["MSes_EndTime"])

    def test_seconds_do_not_infer_midnight_and_all_skipped_are_an_error(self):
        fmt = reports.ReportFormat(date_format="%Y%m%d", decimal_mark=",")
        good = session(checked="06:55:00", start="06:05:00", end="06:40:00")
        missing = session(checked="07:10:00", start="", end="07:00:00", number=3)
        part = parse(frame(good, missing, at="07:12:00").replace(b"06:10\t06:30", b"06:10:00\t06:30:00"), fmt)
        self.assertTrue(part.valid)
        self.assertFalse(part.trusted)
        self.assertIsNone(part.skipped_sessions[0].start_time)
        raw = frame(session(end=""))
        part = parse(raw)
        self.assertEqual([issue.code for issue in part.issues], ["no_readable_sessions"])
        self.assertFalse(archive.valid_structure(part))
        self.file.write_bytes(raw)
        self.assertFalse(report_status(self.cfg | {"inputs": {"combined": str(self.file)}})[0])
        journal = self.open()
        self.assertIsNotNone(cycle(journal, MockReceiver(self.settings.binding), NOW))
        self.assertEqual(journal.input_status("combined")["code"], "data_error")

    def test_other_errors_are_not_hidden_by_missing_time(self):
        missing = session(checked="07:05", end="", number=3)
        for bad_row, expected in (
            (session(checked="07:05", start="bad", end=""), "invalid_field"),
            (missing.replace(b"20261227", b"20261299"), "invalid_field"),
            (missing.replace(b"137,25", b"x"), "invalid_field"),
            (missing.replace(b"Kg", b"help"), "unknown_unit"),
            (missing.replace(b"\tKg", b""), "field_count"),
        ):
            with self.subTest(expected=expected, row=bad_row):
                part = parse(frame(session(), bad_row))
                self.assertFalse(part.valid)
                self.assertFalse(part.skipped_sessions)
                self.assertEqual(part.issues[0].code, expected)
        raw = frame(session(), missing)
        for broken in (raw.replace(b"ROWS\t1\t2", b"ROWS\t1\t1"), raw[:-4],
                       raw.replace(missing, b"").replace(b"$", missing + b"$")):
            self.assertFalse(parse(broken).valid)

    def test_legacy_journal_delivers_scheduled_midnight_and_groups_for_first_new_session(self):
        self.cfg["versions"][0]["dayStart"] = "00:00"
        self.cfg["versions"][0]["slots"][1] = {"id": "night", "start": "00:00", "end": "02:00"}
        self.persist()
        legacy_night = session(checked="01:18", start="", end="01:05", number=4)
        outside_night = session(checked="06:50", start="", end="02:20", number=5)
        yesterday = session("20261226")
        old = frame(yesterday, legacy_night, outside_night)
        self.file.write_bytes(old)
        journal = self.open()
        agent = Agent(journal, NOW)
        with self.patch_legacy_parser(legacy_night, outside_night):
            agent.source.poll("combined", self.file)
        with journal.tx():
            journal.put("legacyMidnights", None)
            journal.put("baseline", (NOW - timedelta(minutes=10)).isoformat())
            journal.put("needsHistory", False)
            journal.put("legacyCaptureBlocked", True)
        receiver = MockReceiver(self.settings.binding)
        before = archive_head(journal)
        cycle(journal, receiver, NOW)
        midnight, = self.events(journal, "mses")
        self.assertEqual(midnight["payload"]["start"], DAY + "T00:00:00+07:00")
        self.assertIn(midnight["seq"], receiver.events)
        counts = cycle_counts(journal, before)
        self.assertEqual([counts[k] for k in ("newMses", "newGroups", "newSignals")], [1, 0, 0])

        before = archive_head(journal)
        self.append(frame(yesterday, legacy_night, outside_night, session()))
        self.assertIsNone(cycle(journal, receiver, NOW))
        counts = cycle_counts(journal, before)
        self.assertEqual([counts[k] for k in ("newMses", "newGroups", "newSignals")], [1, 1, 0],
                         [event for event in self.events(journal) if event["seq"] > before["seq"]])
        _, mses = self.events(journal, "mses")
        groups, = self.events(journal, "groups")
        self.assertEqual(groups["payload"]["msesSeq"], mses["seq"])
        self.assertIn(groups["seq"], receiver.events)
        self.assertFalse(groups["payload"]["verified"])

    @staticmethod
    def patch_legacy_parser(*legacy_rows):
        from dataclasses import replace
        from unittest.mock import patch

        parse_current = reports.parse_combined

        def parse_old(*args, **kwargs):
            parsed = parse_current(*args, **kwargs)
            fragments = []
            for part in parsed.fragments:
                old = {section.start: section for section in part.sections if section.raw in legacy_rows}
                issues = tuple(reports.Issue("invalid_field",
                                             "Поле MSes_StartTime должно содержать время в выбранном 24-часовом формате",
                                             section.start, section.end) for section in old.values())
                fragments.append(replace(part, sessions=tuple(row for row in part.sessions if row.start not in old),
                                         issues=part.issues + issues))
            return replace(parsed, fragments=tuple(fragments))

        return patch.object(reports, "parse_combined", side_effect=parse_old)

    def test_completed_row_arrives_after_the_previous_history_boundary(self):
        missing = session(checked="06:56", end="")
        self.file.write_bytes(frame(session(), missing))
        journal = self.open()
        receiver = MockReceiver(self.settings.binding)
        self.assertIsNone(cycle(journal, receiver, NOW))
        with journal.tx():
            journal.put("baseline", NOW.isoformat())
            journal.put("observedThrough", NOW.isoformat())
            journal.put("needsHistory", False)
        corrected = session(checked="06:56", end="06:42")
        self.append(frame(session(), corrected, at="06:57"))
        self.assertIsNone(cycle(journal, receiver, NOW))
        self.assertIn(DAY + "T06:42:00+07:00", [e["payload"]["end"] for e in self.events(journal, "mses")])
        self.assertFalse(any(e["payload"]["verified"] for e in self.events(journal, "groups")))

    def test_completed_row_recovers_from_signal_with_unknown_start(self):
        journal = self.open()
        receiver = MockReceiver(self.settings.binding)
        with journal.tx():
            journal.put("baseline", NOW.isoformat())
            journal.put("observedThrough", NOW.isoformat())
            journal.put("needsHistory", False)
        missing = session(checked="06:56", start="", end="", number=3)
        self.file.write_bytes(frame(session(), missing))
        self.assertIsNone(cycle(journal, receiver, NOW))
        skips = [e for e in self.events(journal, "anomaly") if e["payload"]["reason"] == SKIPPED_REASON]
        self.assertCountEqual([e["payload"]["slot"] for e in skips], ["am", "night"])

        corrected = session(checked="06:56", end="06:42", number=3)
        self.append(frame(session(), corrected, at="06:57"))
        self.assertIsNone(cycle(journal, receiver, NOW))
        mses, = self.events(journal, "mses")
        self.assertEqual(mses["payload"]["end"], DAY + "T06:42:00+07:00")
        self.assertIn(mses["seq"], receiver.events)
        self.assertTrue(all(signal["seq"] in receiver.events for signal in skips))

    def test_cycle_counts_only_the_last_finished_report(self):
        missing = (session(end="", number=3), session(end="", number=4))
        raw = frame(session(), *missing)
        self.file.write_bytes(raw * 3 + raw[:-3])
        journal = self.open()
        receiver = MockReceiver(self.settings.binding)
        before = archive_head(journal)
        cycle(journal, receiver, NOW)
        counts = cycle_counts(journal, before)
        self.assertEqual((counts["newReports"], counts["skippedSessions"]), (3, 2))
        before = archive_head(journal)
        self.append(frame(session(), at="06:57"))
        cycle(journal, receiver, NOW)
        self.assertEqual(cycle_counts(journal, before)["skippedSessions"], 0)

    def test_skipped_start_between_slots_signals_each_slot_for_the_day(self):
        self.cfg["versions"][0]["slots"] = [
            {"id": "am", "start": "08:00", "end": "15:00"},
            {"id": "night", "start": "16:00", "end": "23:00"},
        ]
        self.persist()
        gap = session(start="15:30", checked="15:55", end="", number=3)
        other_schedule = gap.replace(b"\t1\t3\t", b"\t2\t3\t")
        part = parse(frame(session(start="08:05", end="08:40", checked="08:55"), gap, other_schedule))
        journal = self.open()
        agent = Agent(journal, NOW)

        for _ in range(2):
            with journal.tx():
                agent.skipped_sessions(part, {})
            addresses = [(event["payload"]["date"], event["payload"]["slot"])
                         for event in self.events(journal, "anomaly")]
            self.assertCountEqual(addresses, [(DAY, "am"), (DAY, "night")])

    def test_check_cannot_verify_combined_with_skips_or_use_incomplete_snapshot(self):
        self.cfg["format"] = asdict(reports.ReportFormat())
        self.prepare_capture()
        journal = self.open()
        self.admit_capture(journal)
        current = seconds_session()
        missing = seconds_session("2026-12-26", end="")
        snapshots = (current, current + missing)
        raw = seconds_frame().replace(b"ROWS\t1\t1", b"S\t" + missing + b"ROWS\t1\t2")
        self.emit_check(raw=raw, snapshot=snapshots[0])
        self.assertIsNone(cycle(journal, MockReceiver(self.settings.binding), NOW + timedelta(minutes=2)))
        self.assertTrue(all(not e["payload"]["verified"] for e in self.events(journal, "groups")))
        check = journal.db.execute("SELECT summary FROM evidence WHERE id='capture-1'").fetchone()
        self.assertFalse(json.loads(check[0]).get("verified", False))
        self.assertFalse(parse(raw, reports.ReportFormat()).trusted)
        self.assertFalse(reports.parse_snapshot(snapshots[1], "sessions", completed=True).trusted)


class MissingTimeHTTPTest(HTTPFixture):
    def prepare_calendar(self):
        self.cfg["versions"][0]["from"] = "2026-12-25"
        return NOW

    def test_once_delivers_addressed_anomalies_and_the_events_behind_them(self):
        self.cfg["format"] = asdict(MINUTES)
        self.persist()
        missing = session("20261226", end="", checked="06:45", number=5)
        unknown_start = session("20261226", start="", end="", checked="01:20", number=6)
        between_slots = session("20261226", start="04:30", end="", checked="04:55", number=7)
        other_schedule = missing.replace(b"\t1\t5\t", b"\t2\t5\t")
        old = session("20260815", end="")
        skipped = (old, missing, unknown_start, between_slots, other_schedule)
        self.file.write_bytes(frame(session("20261225"), *skipped) + frame(session(), *skipped))
        command = [sys.executable, "-B", "-X", "utf8", "-m", "dairyplan_agent",
                   "--config", str(self.config), "once"]
        for ordinal, reports_added in enumerate((2, 1), start=1):
            with self.subTest(ordinal=ordinal):
                result = subprocess.run(command, cwd=ROOT, capture_output=True, encoding="utf-8", timeout=15)
                self.assertEqual(result.returncode, 0, result.stderr)
                result = json.loads(result.stdout)
                self.assertIsNone(result["warning"])
                self.assertEqual(result["counts"]["newReports"], reports_added)
                self.assertEqual(result["counts"]["skippedSessions"], len(skipped))
                self.assertEqual(result["counts"]["errorReports"], 0)
                self.assertEqual(result["files"][0]["status"]["code"], "ready")
                self.assertIn(f"Пропущено доек без времени начала или конца: {len(skipped)}.", result["message"])
                if ordinal == 1:
                    self.append(frame(*skipped, session(), at="06:57"))
        journal = self.open()
        skips = [e for e in self.events(journal, "anomaly") if e["payload"]["reason"] == SKIPPED_REASON]
        addresses = [(e["payload"]["date"], e["payload"]["slot"]) for e in skips]
        self.assertCountEqual(addresses, [("2026-12-26", "am"), ("2026-12-25", "am"), ("2026-12-25", "night"),
                                          ("2026-12-26", "am"), ("2026-12-26", "night")])
        self.assertEqual(len({e["payload"]["factId"] for e in skips}), len(skips))
        # Правила validate_event совпадают с версией 2.3.17. Проверяем также прежний отказ для date без slot.
        rules = self.dp.rules
        for event in skips:
            rules.validate_event(event, self.cfg["versions"][0])
        bad_event = {**skips[0], "payload": {key: val for key, val in skips[0]["payload"].items() if key != "slot"}}
        with self.assertRaises(rules.Error):
            rules.validate_event(bad_event, self.cfg["versions"][0])
        with self.db.db_tx() as con:
            for event, address in zip(skips, addresses):
                links = con.execute("SELECT day,slot FROM dp_link WHERE seq=?", (event["seq"],)).fetchall()
                self.assertEqual([tuple(row) for row in links], [address])
            received = [json.loads(row[0]) for row in con.execute("SELECT body FROM dp_event ORDER BY seq")]
        self.assertEqual(received, self.events(journal))
        self.assertTrue(any(e["type"] == "mses" and e["seq"] > skips[-1]["seq"] for e in received))
        self.assertEqual(journal.acknowledged(), journal.high())
