"""Ручная заявка на временном HTTP-приёмнике и реальные входы агента."""

import http.client
import json
import os
import sqlite3
from contextlib import closing
from datetime import timedelta

from dairyplan_agent.__main__ import archive_head, cycle, cycle_counts
from dairyplan_agent.manual import ManualRuns
from dairyplan_agent.tests.test_agent import DAY, NOW, TOKEN, JournalContext, frame
from dairyplan_agent.tests.test_windows_input import WindowsCommandFixture, exclusive_windows_file
from dairyplan_agent.transport import Receiver


class TestManualReason(WindowsCommandFixture):
    def get_run(self, path):
        with closing(http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)) as conn:
            conn.request("GET", "/api/dairyplan/" + path)
            response = conn.getresponse()
            self.assertEqual(response.status, 200)
            return json.loads(response.read())["manualRun"]

    def assert_run(self, runner, request, status, reason):
        self.wait_until(runner, lambda: self.dp.status()["manualRun"]["status"] == status)
        run = self.get_run("state")
        self.assertEqual((run["runId"], run["status"], run["reasonCode"]), (request["runId"], status, reason))
        self.assertEqual(self.get_run(f"days?from={DAY}&to={DAY}"), run)
        self.assertEqual(self.request_from_app()["manualRun"], run)
        for value in run.values():
            if isinstance(value, str):
                self.assertNotIn(TOKEN, value)
                self.assertNotIn(str(self.file), value)
        return run

    def next_request(self):
        self.clock.return_value += timedelta(seconds=16)
        request = self.request_from_app()
        self.assertEqual(request["status"], "queued")
        self.assertIs(request["reasonCodeSupported"], True)
        self.assertIsNone(request["manualRun"]["reasonCode"])
        return request

    def exercise_inputs(self):
        self.cfg["pollSeconds"] = 60
        self.persist()
        self.file.unlink()
        missing = self.request_from_app()
        with self.background([*self.command, "run"], frozen=bool(self.exe)) as runner:
            run = self.assert_run(runner, missing, "error", "source_first_file_missing")
            self.assertEqual((run["newEvents"], run["delivered"]), (0, 0))
            self.assertFalse(self.dp.status()["needsReview"])
            self.file.write_bytes(frame()[:-2])
            if os.name == "nt":
                with exclusive_windows_file(self.file):
                    busy = self.next_request()
                    run = self.assert_run(runner, busy, "error", "source_files_busy")
                    self.assertEqual((run["newEvents"], run["delivered"]), (0, 0))
                    self.assertFalse(self.dp.status()["needsReview"])
            partial = self.next_request()
            run = self.assert_run(runner, partial, "error", "source_report_pending")
            partial_events = 0 if self.settings.archive_date else 2
            self.assertEqual((run["result"], run["newEvents"], run["delivered"]), ("error", partial_events, partial_events))
            self.append(frame()[-2:])
            recovered = self.next_request()
            run = self.assert_run(runner, recovered, "done", None)
            expected = 2 if self.settings.archive_date else 3
            self.assertEqual((run["result"], run["newEvents"], run["delivered"]),
                             ("updated", expected - partial_events, expected - partial_events))
            self.assertEqual(self.dp.status()["contiguousSeq"], expected)
            again = self.next_request()
            run = self.assert_run(runner, again, "done", None)
            self.assertEqual((run["result"], run["newEvents"], run["delivered"]), ("no_data", 0, 0))
            self.assertNotEqual(again["runId"], recovered["runId"])

    def test_continuous_inputs_over_http(self):
        self.exercise_inputs()

    def test_archive_inputs_over_http(self):
        self.cfg["archiveDate"] = DAY
        self.exercise_inputs()

    def test_rejected_report_is_not_no_data(self):
        request = self.request_from_app()
        self.append(frame(g=b"1\tbad-mass\t8\t2026-12-27\t06:10:00\t06:35:00\tkg\r\n"))
        with self.background([*self.command, "run"], frozen=bool(self.exe)) as runner:
            run = self.assert_run(runner, request, "error", "source_data_rejected")
            self.assertEqual(run["result"], "error")

    def test_receiver_rejects_invalid_event_and_keeps_it_queued(self):
        with JournalContext(self.settings) as journal, journal.tx():
            journal.enqueue("synthetic-invalid", "anomaly", {"factId": "missing-reason"}, 1, {})
        request = self.request_from_app()
        with self.background([*self.command, "run"], frozen=bool(self.exe)) as runner:
            run = self.assert_run(runner, request, "error", "receiver_data_rejected")
            self.assertEqual((run["result"], run["newEvents"], run["delivered"]), ("error", 0, 0))
            self.assertEqual(self.dp.status()["contiguousSeq"], 0)
        # Restart the same agent through its CLI to verify recovery of the on-disk queue.
        inspected = self.cli("inspect")
        self.assertEqual(inspected.returncode, 0, inspected.stderr)
        journal = json.loads(inspected.stdout)
        self.assertEqual((journal["highSeq"], journal["acknowledged"]), (1, 0))

    def test_allowlist_idempotent_progress_and_terminal_report(self):
        request = self.request_from_app()
        with JournalContext(self.settings) as journal:
            receiver = Receiver(self.settings)
            manual = ManualRuns(journal, receiver)
            context = {**manual.context(), "runId": request["runId"]}
            active = manual.claim(lambda: archive_head(journal))
            deadline = self.get_run("state")["expiresAt"]
            self.clock.return_value += timedelta(seconds=20)

            for reason in (str(self.file), "__proto__", ["source_files_busy"], None):
                code, reply = receiver.post("agent/run", {**context, "status": "error", "reasonCode": reason})
                self.assertEqual((code, reply["code"]), (422, "invalid"))
                self.assertEqual(set(reply), {"ok", "code", "error"})
                self.assertNotIn(str(self.file), reply["error"])
            for status, reason in (("done", "source_files_busy"), ("running", "source_data_rejected")):
                code, reply = receiver.post("agent/run", {**context, "status": status, "reasonCode": reason})
                self.assertEqual((code, reply["code"]), (422, "invalid"))
            self.assertIsNone(self.get_run("state")["reasonCode"])

            progress = {**context, "status": "running", "reasonCode": "source_files_busy"}
            code, reply = receiver.post("agent/run", progress)
            self.assertEqual(code, 200)
            self.assertEqual(reply["manualRun"]["expiresAt"], deadline)
            self.assertEqual(reply["manualRun"]["reasonCode"], "source_files_busy")
            self.assertEqual(receiver.post("agent/run", progress), (200, reply))
            self.assertEqual(receiver.get("agent/run", manual.context())[1]["manualRun"], reply["manualRun"])

            self.file.unlink()
            warning = cycle(journal, receiver, NOW)
            self.handler.manual = "error"
            manual.finish(active, cycle_counts(journal, active["before"]), warning)
            result = journal.get("manualRun")["result"]
            self.assertEqual(result["reasonCode"], "source_first_file_missing")

        with JournalContext(self.settings) as journal:
            manual = ManualRuns(journal, receiver)
            self.assertIsNone(manual.claim(lambda: self.fail("Заявка не должна выполняться повторно")))
            self.assertIsNone(journal.get("manualRun"))
            report = {**context, **result}
            code, reply = receiver.post("agent/run", report)
            self.assertEqual(code, 200)
            self.assertEqual(reply["manualRun"], self.get_run("state"))
            self.assertEqual(reply["manualRun"]["reasonCode"], "source_first_file_missing")
            self.assertEqual(receiver.post("agent/run", {**report, "reasonCode": "source_files_busy"})[0], 409)
            report.pop("reasonCode")
            self.assertEqual(receiver.post("agent/run", report), (200, reply))

    def test_saved_row_without_reason_and_standard_backup(self):
        from srv import backups, state

        request = self.request_from_app()
        with self.db.db_tx(write=True) as con:
            original = con.execute("SELECT body FROM dp_run WHERE run_id=?", (request["runId"],)).fetchone()[0]
            legacy = json.loads(original)
            legacy.pop("reasonCode")
            con.execute("UPDATE dp_run SET body=? WHERE run_id=?", (json.dumps(legacy), request["runId"]))
        snapshot = backups.backup_db("tmr-manual", True)
        self.assertIsNone(self.get_run("state")["reasonCode"])
        with closing(sqlite3.connect(snapshot)) as old_db, closing(sqlite3.connect(state.DB_PATH)) as new_db:
            for db in (old_db, new_db):
                self.assertEqual(db.execute("PRAGMA integrity_check").fetchone()[0], "ok")
                self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], state.SCHEMA_VERSION)
                stored = db.execute("SELECT body FROM dp_run WHERE run_id=?", (request["runId"],)).fetchone()[0]
                self.assertEqual(json.loads(stored), legacy)

    def test_previous_release_agent_without_reason(self):
        previous = os.environ.get("DP_REASON_LEGACY_AGENT")
        if not previous:
            self.skipTest("Для проверки EXE нужен DP_REASON_LEGACY_AGENT с путём к отдельной копии из ZIP")
        self.file.unlink()
        request = self.request_from_app()
        with self.background([previous, "--config", str(self.config), "run"], frozen=True) as runner:
            run = self.assert_run(runner, request, "error", None)
            self.assertEqual(run["result"], "error")
            # Предыдущий агент может отправлять диагностические события даже без файла.
            with self.db.db_tx(write=False) as con:
                stored = con.execute("SELECT COUNT(*) FROM dp_event").fetchone()[0]
            self.assertEqual(run["delivered"], stored)
            self.assertEqual(run["newEvents"], stored)
