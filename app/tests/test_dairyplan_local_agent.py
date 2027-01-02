"""Изолированная проверка встроенного агента и штатной HTTP-доставки."""

import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from contextlib import closing
from datetime import timedelta
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_dairyplan_server as receiver_fixture
from test_dairyplan_server import AGENT, DAY, NOW, Fixture, Handler, Server, dp
from srv import dairyplan_local_agent as local
from dairyplan_agent.journal import exclusive


def combined(day=DAY, *, start="06:05", end="06:40", checked="06:55", session=2):
    compact = day.replace("-", "")
    return (f"BEGIN \t{compact}\t06:56\r\n"
            f"G \t1\t100,25\t8\t{compact}\t06:10\t06:30\tкг\r\n"
            f"G \t2\t49,75\t5\t{compact}\t06:15\t06:35\tкг\r\n"
            f"S \t{compact}\t{checked}\t{compact}\t{start}\t{end}\t1\t{session}\t150,00\t13\t0\tкг\r\n"
            "ROWS \t2\t1\r\n$\r\n").encode("utf-8")


class PreviewTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="Отчёт Combined ")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.report = self.root / "Combined.tsv"

    def test_preview_returns_only_dates_and_checks_archive_snapshot(self):
        self.report.write_bytes(b"\xef\xbb\xbf" + combined(end="24:00"))
        self.assertEqual(local.preview(str(self.report), archive_date=DAY), {"dates": [DAY]})
        with self.assertRaisesRegex(local.LocalAgentError, "выбранную дату"):
            local.preview(str(self.report), archive_date="2030-01-16")
        self.report.write_bytes(combined() + combined("2030-01-18"))
        self.assertEqual(local.preview(str(self.report)), {"dates": ["2030-01-18", DAY]})
        with self.assertRaisesRegex(local.LocalAgentError, "одним завершённым отчётом"):
            local.preview(str(self.report), archive_date=DAY)

    def test_rejects_paths_and_bad_reports_without_disclosing_data(self):
        rejected = ["Combined.tsv", "\\\\network.invalid\\share\\Combined.tsv", "//network.invalid/share/Combined.tsv",
                    str(self.report) + ":stream", str(self.root / "app.exe"), str(self.root) + "/../Combined.tsv"]
        with patch.object(local.reports, "read_chunk") as read:
            for candidate in rejected:
                with self.subTest(candidate=candidate), self.assertRaises(local.LocalAgentError):
                    local.preview(candidate)
            read.assert_not_called()
        self.report.write_bytes(b"Private report contents\r\n")
        with self.assertRaises(local.LocalAgentError) as failure:
            local.preview(str(self.report))
        self.assertNotIn("Private", str(failure.exception))
        self.assertNotIn(str(self.root), str(failure.exception))
        self.report.write_bytes(combined().replace(b"ROWS \t2\t1", b"ROWS \t0\t0"))
        with self.assertRaises(local.LocalAgentError):
            local.preview(str(self.report))

    def test_rejects_directory_and_hardlink(self):
        self.report.mkdir()
        with self.assertRaises(local.LocalAgentError):
            local.preview(str(self.report))
        self.report.rmdir()
        target = self.root / "other.tsv"
        target.write_bytes(combined())
        os.link(target, self.report)
        with self.assertRaises(local.LocalAgentError):
            local.preview(str(self.report))

    def test_rejects_redirected_parent(self):
        directory = self.root / "Reports"
        directory.mkdir()
        (directory / "Combined.tsv").write_bytes(combined())
        alias = self.root / "Redirect"
        try:
            alias.symlink_to(directory, target_is_directory=True)
        except OSError:
            self.skipTest("Нет права создать тестовую символьную ссылку Windows")
        with self.assertRaises(local.LocalAgentError):
            local.preview(str(alias / "Combined.tsv"))


class LocalHTTPTest(Fixture):
    http = receiver_fixture.TestHttp.http
    start_server = receiver_fixture.TestHttp.start_server

    def setUp(self):
        super().setUp()
        self.setup_plan()
        self.data = self.root / "data"
        self.data.mkdir()
        self.report = self.root / "Combined.tsv"
        self.report.write_bytes(combined())
        clock = patch("dairyplan_agent.__main__.datetime")
        clock.start().now.return_value = NOW
        self.addCleanup(clock.stop)

    def serve(self, handler=Handler):
        self.port = self.start_server(Server(("127.0.0.1", 0), handler))

    def launch(self, **options):
        kwargs = dict(port=self.port, db_id=self.binding["expectedDbId"], epoch=self.binding["expectedEpoch"],
                      data_dir=self.data, versions=[self.config], agent_token=AGENT, stop=threading.Event())
        kwargs.update(options)
        handle = local.start(**kwargs)
        if handle is not None:
            self.addCleanup(self.stop, handle)
        return handle

    def stop(self, handle):
        handle.stop.set()
        handle.join(6)
        self.assertFalse(handle.is_alive())
        self.assertIsNone(handle.error)

    def until(self, fetch, condition):
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            value = fetch()
            if condition(value):
                return value
            time.sleep(0.05)
        self.fail(f"Последнее состояние: {value}")

    def request_run(self):
        headers = {"X-DairyPlan-DbId": self.binding["expectedDbId"], "X-DairyPlan-Epoch": self.binding["expectedEpoch"]}
        run = self.http("run", {}, headers)["runId"]
        return self.until(lambda: dp.status()["manualRun"], lambda result: result and result["runId"] == run and
                          result["status"] not in ("queued", "running"))

    def journal(self, handle, query):
        with closing(sqlite3.connect(f"{handle.settings.journal.as_uri()}?mode=ro", uri=True)) as conn:
            return conn.execute(query).fetchall()

    def test_ready_combined_manual_recovery_and_resume_on_new_port(self):
        self.serve()
        self.assertIsNone(self.launch())
        handle = self.launch(combined_path=str(self.report))
        self.assertIs(self.launch(), handle)
        self.until(lambda: dp.status()["contiguousSeq"], lambda seq: seq == 3)
        self.until(lambda: self.journal(handle, "SELECT COUNT(*) FROM receipts")[0][0], lambda count: count == 3)
        self.assertEqual(self.sql("SELECT COUNT(*) FROM dp_archive"), 0)
        self.assertEqual(self.sql("SELECT COUNT(*) FROM dp_event WHERE json_extract(body, '$.payload.verified') = 1"), 0)
        count = self.sql("SELECT COUNT(*) FROM dp_event")
        self.stop(handle)
        saved = self.root / "hold.tsv"
        self.report.rename(saved)
        former_port = self.port
        self.serve()
        self.assertNotEqual(self.port, former_port)
        resumed = self.launch()
        self.assertEqual(resumed.settings.journal, handle.settings.journal)
        self.assertEqual(resumed.settings.receiver, f"http://127.0.0.1:{self.port}")
        run = self.request_run()
        self.assertEqual((run["status"], run["reasonCode"]), ("error", "source_files_missing"))
        saved.rename(self.report)
        self.clock.return_value += timedelta(seconds=16)
        run = self.request_run()
        self.assertEqual((run["status"], run["result"]), ("done", "no_data"))
        self.assertEqual(self.sql("SELECT COUNT(*) FROM dp_event"), count)
        profile = next(self.data.glob("dairyplan-local/*/profile.json"))
        self.assertNotIn(AGENT, profile.read_text(encoding="utf-8"))
        self.assertEqual(set(json.loads(profile.read_text(encoding="utf-8"))),
                         {"schema", "combinedPath", "archiveDate", "identity"})
        self.assertIsNone(self.launch(epoch="new-receiver-epoch"))

    def test_embedded_agent_exchanges_frame_with_a_skipped_session(self):
        self.serve()
        older = combined("2030-01-16", end="")
        skipped = next(line for line in older.splitlines(keepends=True) if line.startswith(b"S "))
        raw = combined().replace(b"ROWS \t2\t1", skipped + b"ROWS \t2\t2")
        self.report.write_bytes(raw)
        preview = local.preview(str(self.report), details=True)
        self.assertEqual(preview["skippedSessions"], 1)
        self.assertEqual(preview["dates"], [DAY])
        handle = self.launch(combined_path=str(self.report))
        self.until(lambda: dp.status()["contiguousSeq"], lambda seq: seq == 3)
        run = self.request_run()
        self.assertEqual(run["status"], "done")
        issues, = self.journal(handle, "SELECT issues FROM fragments")
        self.assertEqual([item["code"] for item in json.loads(issues[0])], ["skipped_session"])

    def test_archive_journal_only_and_replays_dropped_receipt(self):
        class DropReceipt(Handler):
            dropped = False

            def send_json(self, result, status=200):
                if result.get("status") == "stored" and not type(self).dropped:
                    type(self).dropped = True
                    self.close_connection = True
                    return None
                return super().send_json(result, status)

        self.serve(DropReceipt)
        handle = self.launch(combined_path=str(self.report), archive_date=DAY)
        self.until(lambda: dp.status()["contiguousSeq"], lambda seq: seq == 3)
        self.assertTrue(DropReceipt.dropped)
        self.assertEqual(self.sql("SELECT COUNT(*) FROM dp_archive"), 3)
        self.assertEqual(self.sql("SELECT COUNT(*) FROM dp_link"), 0)
        self.assertEqual(self.sql("SELECT COUNT(*) FROM dp_receipt"), 3)
        self.assertEqual(handle.settings.journal.parent.name, f"archive-{DAY}")
        self.assertEqual({row[0] for row in self.journal(handle, "SELECT json_extract(body,'$.type') FROM events")},
                         {"archive_group", "archive_mses"})
        self.stop(handle)
        with self.assertRaisesRegex(local.LocalAgentError, "закреплён"):
            self.launch(combined_path=str(self.report))
        self.assertFalse(list(self.data.glob("dairyplan-local/*/combined")))

    def test_invalid_report_never_saves_profile_and_process_lock_is_required(self):
        self.serve()
        self.report.write_bytes(b"unrelated\n")
        with self.assertRaises(local.LocalAgentError):
            self.launch(combined_path=str(self.report))
        self.assertFalse(list(self.data.glob("dairyplan-local/*/profile.json")))
        self.report.write_bytes(combined())
        with exclusive(self.data / "dairyplan-local" / "agent.lock"):
            with self.assertRaises(local.LocalAgentError) as failure:
                self.launch(combined_path=str(self.report))
            self.assertEqual(failure.exception.code, "conflict")
        self.assertTrue(self.launch(combined_path=str(self.report)).is_alive())

    def test_prevalidated_profile_recovers_if_first_file_is_temporarily_missing(self):
        self.serve()
        self.assertEqual(local.preview(str(self.report)), {"dates": [DAY]})
        saved = self.root / "hold.tsv"
        self.report.rename(saved)
        handle = self.launch(combined_path=str(self.report), prevalidated=True)
        self.assertTrue(handle.is_alive())
        run = self.request_run()
        self.assertEqual((run["status"], run["reasonCode"]), ("error", "source_first_file_missing"))
        saved.rename(self.report)
        self.until(lambda: dp.status()["contiguousSeq"], lambda seq: seq == 3)


if __name__ == "__main__":
    unittest.main()
