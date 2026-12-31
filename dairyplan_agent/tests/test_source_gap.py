"""Проверка разрыва источника через CLI и временный HTTP-приёмник."""

import json
from datetime import timedelta
from unittest.mock import patch

from dairyplan_agent.__main__ import archive_head, cycle, cycle_counts, cycle_issue
from dairyplan_agent.journal import digest
from dairyplan_agent.manual import SOURCE_GAP, ManualRuns
from dairyplan_agent.tests.test_agent import CaptureHTTPFixture, DAY, NOW, TOKEN, JournalContext, frame, session
from dairyplan_agent.tests.test_windows_input import WindowsCommandFixture
from dairyplan_agent.transport import Receiver


class SourceGapAssertions:
    def assert_gap(self, run, run_id=None):
        self.assertEqual(run["reasonCode"], SOURCE_GAP)
        if run_id is not None:
            self.assertEqual((run["runId"], run["status"], run["result"]), (run_id, "error", "error"))
        for phrase in ("Требуется сверка", "inspect --archive", "Настройки → Интеграции → DairyPlan",
                       "Не удаляйте", "после независимой проверки"):
            self.assertIn(phrase, run["message"])
        value = json.dumps(run, ensure_ascii=False)
        self.assertNotIn(str(self.file), run["message"])
        self.assertNotIn(TOKEN, value)


class TestLiveSourceGap(SourceGapAssertions, WindowsCommandFixture, CaptureHTTPFixture):
    def at(self, minutes, seconds=0):
        # Keep the control boundary within the real CLI process's capture window.
        return super().at(minutes + 34, seconds)

    def test_replaced_admitted_input_with_partial_delivery_and_replay(self):
        self.cfg["pollSeconds"] = 60
        self.prepare_capture(at=self.at(-55).isoformat())
        with JournalContext(self.settings) as journal:
            self.admit_capture(journal, self.wall)
        self.emit_milking(1, "before", -35)
        raw = self.file.read_bytes()
        self.assertIn(b"150\t8", raw)
        saved = self.file.with_suffix(".original")
        self.file.rename(saved)
        missing = self.cli("sync")
        self.assertEqual(missing.returncode, 3, missing.stderr)
        self.assertEqual(json.loads(missing.stdout)["reasonCode"], "source_files_missing")
        self.assertFalse(self.dp.status()["needsReview"])
        self.file.write_bytes(raw.replace(b"150\t8", b"151\t8", 1))
        request = self.request_from_app()

        original_send = self.handler.send_json
        dropped = []

        def drop_second_receipt(handler, obj, status=200):
            if obj.get("status") == "stored" and obj.get("seq") == 2:
                if not dropped:
                    dropped.append(obj["seq"])
                handler.close_connection = True
                return None
            return original_send(handler, obj, status)

        with patch.object(self.handler, "send_json", drop_second_receipt):
            with self.background([*self.command, "run"], frozen=False) as runner:
                self.wait_until(runner, lambda: self.dp.status()["manualRun"]["status"] == "error")
                run = self.dp.status()["manualRun"]
                self.assert_gap(run, request["runId"])
                self.assertEqual(dropped, [2])
                self.assertEqual(run["delivered"], 1)
                self.assertGreater(run["newEvents"], run["delivered"])
                self.assertEqual(self.dp.days(self.day, self.day)["manualRun"], run)
                self.assertEqual(self.request_from_app()["manualRun"], run)
        self.assertEqual(self.dp.status()["contiguousSeq"], 2)
        self.assertEqual(self.dp.status()["reviewReason"], "gap")
        self.assertEqual(saved.read_bytes(), raw)

        with JournalContext(self.settings) as journal:
            ctx = ManualRuns(journal, Receiver(self.settings)).context()
            events = self.events(journal)
            self.assertEqual([item["type"] for item in events[:2]], ["gap", "mses"])
            self.assertTrue(all(not item["payload"]["verified"] for item in events if item["type"] == "groups"))
            report = {"runId": run["runId"], "status": "error", "reasonCode": SOURCE_GAP,
                      "newEvents": run["newEvents"], "delivered": run["delivered"]}
            receiver = Receiver(self.settings)
            status, reply = receiver.post("agent/run", {**ctx, **report})
            self.assertEqual((status, reply["manualRun"]), (200, run))
            self.assertEqual(receiver.post("agent/run", {**ctx, **report, "reasonCode": "delivery_incomplete"})[0], 409)
        for command in ("once", "sync"):
            result = self.cli(command)
            self.assertEqual(result.returncode, 3, result.stderr)
            data = json.loads(result.stdout)
            self.assert_gap(data)
            self.assertEqual(data["counts"]["queued"], 0)
            self.assertNotIn(self.file.name, data["warning"])
            self.assertIsNone(data["files"][0]["path"])
            self.assertEqual(self.dp.status()["contiguousSeq"], data["highSeq"])
        self.assertEqual(self.dp.status()["reviewReason"], "gap")
        for row in self.dp.days(self.day, self.day)["days"]:
            self.assertIsNone(row["autoMilk"])


class TestSourceGap(SourceGapAssertions, WindowsCommandFixture):
    def next_request(self):
        self.clock.return_value += timedelta(seconds=16)
        request = self.request_from_app()
        self.assertEqual(request["status"], "queued")
        self.assertIsNone(request["manualRun"]["reasonCode"])
        return request

    def test_interrupted_terminal_receipt_and_later_success(self):
        self.append(frame())
        with JournalContext(self.settings) as journal:
            receiver = Receiver(self.settings)
            self.assertIsNone(cycle(journal, receiver, NOW))
            old_seq = journal.high()
            self.file.rename(self.file.with_suffix(".original"))
            self.file.write_bytes(frame())
            request = self.request_from_app()
            manual = ManualRuns(journal, receiver)
            active = manual.claim(lambda: archive_head(journal))
            self.assertEqual(active["runId"], request["runId"])
            warning = cycle(journal, receiver, NOW)
            counts = cycle_counts(journal, active["before"])
            self.assertEqual((counts["newSignals"], counts["delivered"]), (1, 1))
            self.handler.manual = "error"
            manual.finish(active, counts, cycle_issue(warning, counts))
            self.assertEqual(journal.get("manualRun")["result"]["reasonCode"], SOURCE_GAP)
            first = self.dp.status()["manualRun"]
            self.assert_gap(first, request["runId"])

        with JournalContext(self.settings) as journal:
            manual = ManualRuns(journal, Receiver(self.settings))
            self.assertIsNone(manual.claim(lambda: self.fail("Завершённая заявка не должна выполняться снова")))
            self.assertIsNone(journal.get("manualRun"))
            self.assertEqual(self.dp.status()["manualRun"], first)
            self.assertEqual(journal.high(), old_seq + 1)
            request = self.next_request()
            active = manual.claim(lambda: archive_head(journal))
            warning = cycle(journal, manual.receiver, NOW)
            counts = cycle_counts(journal, active["before"])
            self.assertFalse(counts["sourceGap"])
            manual.finish(active, counts, cycle_issue(warning, counts))
            result = self.dp.status()["manualRun"]
            self.assertEqual((result["runId"], result["result"], result["reasonCode"]),
                             (request["runId"], "no_data", None))
            self.assertEqual(self.dp.status()["reviewReason"], "gap")

    def test_reason_negotiation_and_validation(self):
        self.append(frame())
        request = self.request_from_app()
        with JournalContext(self.settings) as journal:
            receiver = Receiver(self.settings)
            self.assertIsNone(cycle(journal, receiver, NOW))
            self.file.rename(self.file.with_suffix(".original"))
            self.file.write_bytes(frame())
            ctx = {**ManualRuns(journal, receiver).context(), "runId": request["runId"]}
            self.assertIs(request["sourceGapReasonSupported"], True)
            for status, reason in (("running", SOURCE_GAP), ("done", SOURCE_GAP),
                                   ("error", {"code": SOURCE_GAP}), ("error", "source_history_gap ")):
                rc, reply = receiver.post("agent/run", {**ctx, "status": status, "reasonCode": reason})
                self.assertEqual((rc, reply["code"]), (422, "invalid"))
            self.assertEqual(self.dp.status()["manualRun"]["status"], "queued")

            post = receiver.post

            def previous_server(op, body):
                self.assertNotEqual(body.get("reasonCode"), SOURCE_GAP)
                status, reply = post(op, body)
                if reply:
                    reply.pop("sourceGapReasonSupported", None)
                return status, reply

            with patch.object(receiver, "post", previous_server):
                manual = ManualRuns(journal, receiver)
                active = manual.claim(lambda: archive_head(journal))
                self.assertTrue(manual.supports_reason)
                self.assertFalse(manual.supports_source_gap)
                warning = cycle(journal, receiver, NOW)
                counts = cycle_counts(journal, active["before"])
                self.assertTrue(counts["sourceGap"])
                manual.finish(active, counts, cycle_issue(warning, counts))
            result = self.dp.status()["manualRun"]
            self.assertEqual((result["runId"], result["status"], result["reasonCode"]),
                             (request["runId"], "error", None))

    def test_old_gap_receipted_once_and_network_failure_has_its_own_reason(self):
        self.append(frame())
        with JournalContext(self.settings) as journal:
            receiver = Receiver(self.settings)
            self.assertIsNone(cycle(journal, receiver, NOW))
            self.file.rename(self.file.with_suffix(".original"))
            self.file.write_bytes(frame())

            manual = ManualRuns(journal, receiver)

            def perform(request, expected_reason, new, delivered):
                active = manual.claim(lambda: archive_head(journal))
                warning = cycle(journal, receiver, NOW)
                counts = cycle_counts(journal, active["before"])
                manual.finish(active, counts, cycle_issue(warning, counts))
                run = self.dp.status()["manualRun"]
                self.assertEqual((run["runId"], run["reasonCode"], run["newEvents"], run["delivered"]),
                                 (request["runId"], expected_reason, new, delivered))

            self.handler.remaining = True
            perform(self.request_from_app(), SOURCE_GAP, 1, 0)
            self.assertEqual(journal.high() - journal.acknowledged(), 1)
            # При следующем обрыве тот же старый gap ещё ждёт квитанцию.
            self.handler.remaining = True
            perform(self.next_request(), "delivery_incomplete", 0, 0)
            perform(self.next_request(), SOURCE_GAP, 0, 1)
            perform(self.next_request(), None, 0, 0)
            self.assertEqual(self.dp.status()["manualRun"]["result"], "no_data")
            self.assertEqual(self.dp.status()["contiguousSeq"], journal.high())

    def test_receiver_keeps_gap_review_and_never_uses_signal_as_milk(self):
        with JournalContext(self.settings) as journal:
            receiver = Receiver(self.settings)
            ctx = ManualRuns(journal, receiver).context()

            def signal(seq, kind, payload):
                event = {**self.settings.identity, "schema": 1, "seq": seq,
                         "configVersion": 1, "type": kind, "payload": payload}
                from srv.dairyplan_rules import digest as event_digest

                return receiver.post("import", {
                    "expectedDbId": ctx["expectedDbId"], "expectedEpoch": ctx["expectedEpoch"],
                    "hash": event_digest(event), "event": event,
                })

            case = {"factId": digest(b"local-gap"), "reason": r"C:\synthetic\reports\test.tsv"}
            status, receipt = signal(1, "gap", {**case, "date": DAY, "slot": "am"})
            self.assertEqual((status, receipt["result"]), (200, "disputed"))
            day = self.dp.days(DAY, DAY)["days"][0]
            session_row = next(row for row in day["sessions"] if row["slot"] == "am")
            self.assertEqual((session_row["status"], session_row["reason"], session_row["kg"]),
                             ("disputed", "gap", None))

            self.assertEqual(signal(2, "gap", {**case, "factId": digest(b"global-gap")})[0], 200)
            self.assertEqual(signal(3, "anomaly", {"factId": digest(b"unplaced"), "reason": "Стенд"})[0], 200)
            info = self.dp.status()
            self.assertEqual((info["reviewReason"], info["needsReview"], info["contiguousSeq"]), ("gap", True, 3))
            self.assertIsNone(self.dp.days(DAY, DAY)["days"][0]["autoMilk"])
