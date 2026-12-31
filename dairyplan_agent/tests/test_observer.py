"""Нативный вход наблюдателя, собственный DPCAP1 и настоящий приёмник loopback."""

import io
import logging
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime
from unittest.mock import patch

from dairyplan_agent import native
from dairyplan_agent.__main__ import cycle, main
from dairyplan_agent.observer import Observer
from dairyplan_agent.transport import Receiver
from dairyplan_agent.tests.test_agent import DAY, HTTPFixture, JournalContext, frame, group, session


def at(clock):
    return datetime.fromisoformat(f"{DAY}T{clock}+07:00")


def timed_line(clock, schedule=1, result="0 Sec"):
    return f"12/27/26 {clock}   Check Missed Animals {schedule}   ({result})\r\n".encode("ascii")


class TestNativeObserver(HTTPFixture):
    def prepare_calendar(self):
        self.cfg["versions"][0]["slots"][1] = {"id": "next", "start": "07:00", "end": "09:00"}
        return super().prepare_calendar()

    def setUp(self):
        super().setUp()
        self.old = session(day="2026-12-26")
        self.base_log = (b"12/26/26 06:55:00   Check Missed Animals 1   (0 Sec)\r\n"
                         b"12/26/26 15:30:00   Run Report FactOrig\\RU\\\xf2\xe5\xf1\xf2   (1 Sec)\r\n")
        self.timed = self.root / "reports" / "TimedEventsLog.dpx"
        self.timed.write_bytes(self.base_log)
        self.cfg["observer"] = {"timedEvents": "reports/TimedEventsLog.dpx"}
        self.prints = {"combined": [], "sessions": []}

    def configure_export(self):
        self.cfg["capture"] = {"feed": "reports/CheckCapture.tsv", "installation": "isolated", "maxSealSeconds": 90}
        self.cfg["observer"]["export"] = {
            "executable": "reports/DPList.exe",
            "combinedReport": "reports/ControlledCombined.rfa",
            "sessionsReport": "reports/ControlledMSes.rfa",
            "combinedOutput": "reports/PrintCombined.tsv",
            "sessionsOutput": "reports/PrintMSes.tsv",
            "logLagSeconds": 1,
            "markSeconds": 120,
        }
        self.persist()
        self.file.unlink()
        self.feed = self.settings.capture["feed"]
        export = self.settings.observer["export"]
        export["executable"].write_bytes(b"Synthetic placeholder. Never executed.")
        for role in self.prints:
            export[role + "Report"].write_bytes(f"Synthetic {role}".encode())
        self.launch = self.stack.enter_context(patch.object(native, "run_report", side_effect=self.print_report))

    def print_report(self, executable, report, timeout):
        export = self.settings.observer["export"]
        self.assertEqual(executable, export["executable"])
        self.assertGreater(timeout, 0)
        role = next(role for role in self.prints if report == export[role + "Report"])
        export[role + "Output"].write_bytes(self.prints[role].pop(0))

    def start(self):
        self.configure_export()
        self.prints["sessions"].append(self.old)
        self.command("06:54:00", "capture-admit", "--pilot", "Акт синтетического стенда")
        self.assertEqual(self.feed.read_bytes().count(b"\n"), 2)
        self.assertEqual(self.feed.with_name("MSes-0.tsv").read_bytes(), self.old)

    def command(self, clock, *command):
        now = at(clock)
        self.clock.return_value = now
        out, err = io.StringIO(), io.StringIO()
        with patch.object(Observer, "now", return_value=now), patch("dairyplan_agent.__main__.datetime") as wall:
            wall.now.return_value = now
            with redirect_stdout(out), redirect_stderr(err):
                code = main(["--config", str(self.config), *command])
        logger = logging.getLogger("dairyplan")
        for handler in logger.handlers[:]:
            handler.close()
            logger.removeHandler(handler)
        self.assertEqual(code, 0, err.getvalue())
        return out.getvalue()

    def tick(self, journal, clock, automatic=True):
        self.clock.return_value = at(clock)
        return cycle(journal, Receiver(self.settings), self.clock.return_value, automatic=automatic)

    def append_timed(self, raw):
        with self.timed.open("ab") as stream:
            stream.write(raw)

    def next_print(self, printed, combined=None, checked="06:55:00"):
        # Такие строки уже формирует DPList. JSON, лента и нумерованные снимки
        # создаются только производителем.
        delta = session(checked=checked)
        self.prints["sessions"].append(self.old + delta)
        raw = (f"BEGIN\t{DAY}\t{printed}\r\n".encode("ascii") + b"G\t" + group() +
               b"S\t" + self.old + b"S\t" + delta + b"ROWS\t1\t2\r\n$\r\n")
        self.prints["combined"].append(raw if combined is None else combined)
        return raw

    def test_native_check_restart_loopback_and_independent_repeat(self):
        self.start()
        launch_count = self.launch.call_count
        check = timed_line("06:55:00")
        self.append_timed(check[:24])
        with JournalContext(self.settings) as journal:
            self.assertIn("Ожидается", self.tick(journal, "06:55:00"))
            self.assertEqual(self.launch.call_count, launch_count)
            self.assertEqual(journal.get("observer")["nativeSeq"], 0)
        self.append_timed(check[24:])
        raw = self.next_print("06:55:01")
        self.command("06:55:01", "sync")
        self.assertEqual(self.launch.call_count, launch_count)
        with JournalContext(self.settings) as journal:
            self.assertIsNone(self.tick(journal, "06:55:01", automatic=False))
            self.assertEqual(self.launch.call_count, launch_count)
            self.assertIsNone(self.tick(journal, "06:55:01"))
            self.assertEqual(self.launch.call_count, launch_count + 2)
            self.assertEqual(journal.get("observer")["nativeSeq"], 1)
            self.assertEqual(self.file.read_bytes(), b"")
        with JournalContext(self.settings) as journal:
            self.assertIsNone(self.tick(journal, "06:55:04"))
            self.assertEqual(self.file.read_bytes(), raw)
            self.assertEqual(self.feed.with_name("MSes-1.tsv").read_bytes(), self.old + session())
            self.assertEqual(journal.get("capture")["historySeq"], 1)
            self.assertEqual(self.dp.status()["contiguousSeq"], journal.high())
            self.assertEqual(journal.high(), journal.acknowledged())
            self.assertEqual([event["payload"]["verified"] for event in self.events(journal, "groups")], [True])
            self.assertEqual(len(self.events(journal, "mses")), 1)
            accepted = self.dp.days(DAY, DAY)["days"][0]
            self.assertEqual((accepted["sessions"][0]["status"], accepted["kg"]), ("accepted", 150))
            seq = journal.high()
            self.assertIsNone(self.tick(journal, "06:55:05"))
            self.assertIsNone(self.tick(journal, "06:55:06", automatic=False))
            self.assertEqual(journal.high(), seq)
            self.assertEqual(self.launch.call_count, launch_count + 2)
            item = journal.db.execute("SELECT raw FROM evidence WHERE id='native-check-1'").fetchone()
            self.assertEqual(item[0], check)
            self.prints["sessions"].append(self.old + session())
            self.prints["combined"].append(raw)
            self.append_timed(timed_line("06:56:00"))
            self.assertIsNone(self.tick(journal, "06:56:01"))
            self.assertIsNone(self.tick(journal, "06:56:04"))
            self.assertEqual(len(self.events(journal, "repeat")), 1)
            self.assertEqual(len(self.events(journal, "groups")), 1)
            self.assertEqual(len(self.events(journal, "mses")), 1)
            self.assertEqual(self.file.read_bytes(), raw)
            fields = self.feed.read_bytes().splitlines()[-1].split(b"\t")
            self.assertEqual((fields[0], fields[7], fields[-1]), (b"CHECK", b"-", b"-"))
            self.assertEqual(journal.get("capture")["seq"], 2)
            self.assertEqual(journal.high(), self.dp.status()["contiguousSeq"])
            self.assertEqual(journal.high(), journal.acknowledged())
            disputed = self.dp.days(DAY, DAY)["days"][0]
            self.assertEqual(disputed["sessions"][0]["status"], "disputed")
            self.assertIsNone(disputed["kg"])

    def test_configured_export_is_inactive_until_local_admission(self):
        self.configure_export()
        self.append_timed(timed_line("06:55:00"))
        with JournalContext(self.settings) as journal:
            self.assertIn("граница", self.tick(journal, "06:55:01"))
            self.assertIn("допуска", self.tick(journal, "06:55:02", automatic=False))
            self.assertEqual(self.launch.call_count, 0)
            self.assertEqual(journal.high(), 0)
            self.assertFalse(self.feed.exists())

    def test_second_planned_check_has_its_own_fresh_release_and_history(self):
        self.start()
        first = self.next_print("06:55:01")
        self.append_timed(timed_line("06:55:00"))
        with JournalContext(self.settings) as journal:
            self.tick(journal, "06:55:01")
            self.tick(journal, "06:55:04")
            self.prints["sessions"].append(self.old + session())
            self.tick(journal, "06:58:00")
            self.tick(journal, "06:58:03")

        second_session = session(checked="07:02:00", start="07:00:00", end="07:01:40")
        history = self.old + session() + second_session
        second = (f"BEGIN\t{DAY}\t07:02:01\r\n".encode() + b"G\t" + group(first="07:00:10", last="07:01:35") +
                  b"".join(b"S\t" + row for row in history.splitlines(keepends=True)) + b"ROWS\t1\t3\r\n$\r\n")
        self.append_timed(timed_line("07:02:00"))
        self.prints["combined"].append(second)
        self.prints["sessions"].append(history)
        with JournalContext(self.settings) as journal:
            self.tick(journal, "07:02:01")
            self.tick(journal, "07:02:04")
            self.assertEqual(self.feed.with_name("MSes-3.tsv").read_bytes(), history)
            self.assertEqual(self.file.read_bytes(), first + second)
            fields = self.feed.read_bytes().splitlines()[-1].split(b"\t")
            self.assertEqual((fields[1], fields[4], int(fields[-3])), (b"3", b"next", len(first)))
            day = self.dp.days(DAY, DAY)["days"][0]
            self.assertEqual([row["status"] for row in day["sessions"]], ["accepted", "accepted"])
            self.assertEqual(day["kg"], 300)

    def test_restart_completes_only_the_journaled_output_suffix(self):
        self.start()
        raw = self.next_print("06:55:01")
        self.append_timed(timed_line("06:55:00"))
        append_file = native.append_file

        def interrupt_append(path, expected, addition):
            if path == self.feed:
                append_file(path, expected, addition[:10])
                raise SystemExit(17)
            return append_file(path, expected, addition)

        with JournalContext(self.settings) as journal:
            self.tick(journal, "06:55:01")
            with patch.object(native, "append_file", side_effect=interrupt_append):
                with self.assertRaises(SystemExit):
                    self.tick(journal, "06:55:04")
            self.assertIsNotNone(journal.get("observer")["publication"])
            self.assertEqual(self.file.read_bytes(), raw)
            self.assertFalse(self.feed.read_bytes().endswith(b"\n"))
            self.assertEqual(self.events(journal, "groups"), [])
        with JournalContext(self.settings) as journal:
            self.assertIn("завершение записи", self.tick(journal, "06:55:05", automatic=False))
            self.assertEqual(self.events(journal, "groups"), [])
            self.assertIsNone(self.tick(journal, "06:55:06"))
            self.assertEqual(self.file.read_bytes(), raw)
            self.assertEqual(self.feed.read_bytes().count(b"CHECK\t1\t"), 1)
            self.assertEqual(len(self.events(journal, "groups")), 1)
            self.assertEqual(journal.acknowledged(), self.dp.status()["contiguousSeq"])
            self.assertEqual(self.launch.call_count, 3)

    def test_restart_inside_report_launch_keeps_bytes_and_never_reruns_check(self):
        self.start()
        self.append_timed(timed_line("06:55:00"))
        path = self.settings.observer["export"]["combinedOutput"]

        def interrupted(*_args):
            path.write_bytes(b"BEGIN\t2026-12-27\t06:55:01\r\n")
            raise SystemExit(17)

        self.launch.side_effect = interrupted
        with JournalContext(self.settings) as journal:
            with self.assertRaises(SystemExit):
                self.tick(journal, "06:55:01")
        with JournalContext(self.settings) as journal:
            self.assertIn("прерван", self.tick(journal, "06:55:04"))
            self.assertTrue(journal.get("capture")["halted"])
            self.assertEqual(self.launch.call_count, 2)
            raw = journal.db.execute("SELECT raw FROM evidence WHERE kind='native-interrupted'").fetchone()[0]
            self.assertEqual(path.read_bytes(), raw)
            self.assertEqual(self.file.read_bytes(), b"")

    def test_interrupted_report_retains_sessions_and_late_copy_is_never_imported(self):
        self.start()
        self.next_print("06:55:01", combined=frame()[:-3])
        self.append_timed(timed_line("06:55:00"))
        with JournalContext(self.settings) as journal:
            self.tick(journal, "06:55:01")
            self.tick(journal, "06:55:04")
            self.assertEqual(len(self.events(journal, "mses")), 1)
            self.assertEqual(self.events(journal, "groups"), [])
            self.assertIn("полный Combined", journal.get("observer")["reason"])
            self.assertEqual(self.file.read_bytes(), b"")
        staging = self.settings.observer["export"]["combinedOutput"]
        staging.write_bytes(frame())
        with JournalContext(self.settings) as journal:
            seq = journal.high()
            self.assertIsNone(self.tick(journal, "06:55:05"))
            self.assertEqual(journal.high(), seq)
            self.assertEqual(self.file.read_bytes(), b"")
            self.assertTrue(staging.exists())

    def test_old_report_from_fresh_process_is_rejected(self):
        self.start()
        self.next_print("06:54:59")
        self.append_timed(timed_line("06:55:00"))
        with JournalContext(self.settings) as journal:
            self.tick(journal, "06:55:01")
            self.tick(journal, "06:55:04")
            self.assertIn("до запуска", journal.get("observer")["reason"])
            self.assertEqual(self.events(journal, "groups"), [])
            self.assertEqual(self.file.read_bytes(), b"")

    def test_new_timestamp_does_not_certify_old_groups_at_same_mass(self):
        self.start()
        raw = self.next_print("06:55:01")
        stale = group(day="2026-12-26")
        self.prints["combined"][0] = raw.replace(group(), stale)
        self.append_timed(timed_line("06:55:00"))
        with JournalContext(self.settings) as journal:
            self.tick(journal, "06:55:01")
            self.tick(journal, "06:55:04")
            self.assertIn("сверку интервала", journal.get("observer")["reason"])
            self.assertEqual(self.events(journal, "groups"), [])

    def test_conflicting_check_during_export_blocks_the_seal(self):
        self.start()
        self.next_print("06:55:01")
        self.append_timed(timed_line("06:55:00"))
        with JournalContext(self.settings) as journal:
            self.tick(journal, "06:55:01")
            self.append_timed(timed_line("06:55:01", schedule=2))
            self.assertIn("пересёкся", self.tick(journal, "06:55:04"))
            self.assertTrue(journal.get("capture")["halted"])
            self.assertEqual(journal.get("observer")["nativeSeq"], 2)
            self.assertEqual(self.events(journal, "groups"), [])

    def test_rotation_with_same_bytes_blocks_export(self):
        self.start()
        self.timed.rename(self.timed.with_suffix(".old"))
        self.timed.write_bytes(self.base_log + timed_line("06:55:00"))
        with JournalContext(self.settings) as journal:
            self.assertIn("заменён", self.tick(journal, "06:55:05"))
            self.assertTrue(journal.get("capture")["halted"])
            self.assertEqual(self.launch.call_count, 1)
            self.assertEqual(len(self.events(journal, "gap")), 1)

    def test_mark_requires_full_unchanged_mses(self):
        self.start()
        self.prints["sessions"].append(self.old)
        with JournalContext(self.settings) as journal:
            self.tick(journal, "06:56:00")
            self.tick(journal, "06:56:03")
            self.assertTrue(self.feed.read_bytes().splitlines()[-1].startswith(b"MARK\t1\t"))
            self.prints["sessions"].append(session())
            self.tick(journal, "06:58:00")
            self.assertIn("изменилась", self.tick(journal, "06:58:03"))
            self.assertTrue(journal.get("capture")["halted"])

    def test_filtered_history_after_check_does_not_seal_or_advance(self):
        self.start()
        self.next_print("06:55:01")
        self.prints["sessions"][0] = session()
        self.append_timed(timed_line("06:55:00"))
        with JournalContext(self.settings) as journal:
            self.tick(journal, "06:55:01")
            self.assertIn("история", self.tick(journal, "06:55:04"))
            self.assertTrue(journal.get("capture")["halted"])
            self.assertEqual(journal.get("capture")["historySeq"], 0)
            self.assertEqual(self.events(journal, "groups"), [])
            self.assertEqual(self.file.read_bytes(), b"")

    def test_observer_2313_rejects_substituted_mses_template(self):
        self.start()
        self.next_print("06:55:01")
        self.settings.observer["export"]["sessionsReport"].write_bytes(b"Substituted MSes template")
        self.append_timed(timed_line("06:55:00"))
        base = self.feed.read_bytes()
        with JournalContext(self.settings) as journal:
            self.assertIn("Шаблон MSes RFA", self.tick(journal, "06:55:01"))
            self.assertTrue(journal.get("capture")["halted"])
            self.assertEqual(len(self.events(journal, "gap")), 1)
            self.assertEqual(self.events(journal, "mses"), [])
            self.assertEqual(self.events(journal, "groups"), [])
        self.assertEqual(self.launch.call_count, 2)  # BASE MSes, then Combined
        self.assertEqual(self.feed.read_bytes(), base)
        self.assertEqual(self.file.read_bytes(), b"")
        self.assertFalse(self.feed.with_name("MSes-1.tsv").exists())

    def test_observer_2313_rejects_substituted_exporter(self):
        self.start()
        self.settings.observer["export"]["executable"].write_bytes(b"Substituted executable")
        self.append_timed(timed_line("06:55:00"))
        base = self.feed.read_bytes()
        with JournalContext(self.settings) as journal:
            self.assertIn("DPList изменился", self.tick(journal, "06:55:01"))
            self.assertTrue(journal.get("capture")["halted"])
            self.assertEqual(len(self.events(journal, "gap")), 1)
            self.assertEqual(self.events(journal, "mses"), [])
            self.assertEqual(self.events(journal, "groups"), [])
        self.assertEqual(self.launch.call_count, 1)
        self.assertEqual(self.feed.read_bytes(), base)
        self.assertEqual(self.file.read_bytes(), b"")
        self.assertFalse(self.feed.with_name("MSes-1.tsv").exists())

    def test_passive_probe_archives_native_check_and_delivers_diagnostic(self):
        self.persist()
        self.command("06:54:00", "observe-start")
        with JournalContext(self.settings) as journal:
            self.append_timed(timed_line("06:55:00"))
            self.append(frame())
            self.tick(journal, "06:56:01")
            self.assertEqual(journal.get("observer")["nativeSeq"], 1)
            self.assertIn("Пассивный", journal.get("observer")["reason"])
            self.assertEqual([row["payload"]["verified"] for row in self.events(journal, "groups")], [False])
            self.assertFalse(self.file.with_name("CheckCapture.tsv").exists())
            self.assertEqual(journal.high(), journal.acknowledged())

    def test_seconds_late_check_and_cutoff_do_not_start_dplist(self):
        self.start()
        self.append_timed(timed_line("06:53:56", result="(Too Late) 2 Sec"))
        with JournalContext(self.settings) as journal:
            self.assertIn("прежней истории", self.tick(journal, "06:55:01"))
            self.assertTrue(journal.get("capture")["halted"])
            self.assertEqual(self.launch.call_count, 1)
