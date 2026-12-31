"""Изолированный сквозной прогон: временные DPList, очередь и HTTP-приёмник."""

import copy
import http.client
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import ExitStack, contextmanager
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

from dairyplan_agent.__main__ import archive_head, cycle, cycle_counts, inspect_archive, main
from dairyplan_agent.agent import Agent
from dairyplan_agent.capture import admit
from dairyplan_agent.config import ConfigError, load, validate_url
from dairyplan_agent.journal import Journal, digest, exclusive, fingerprint
from dairyplan_agent.manual import ManualRuns
from dairyplan_agent.tests.windows_job import windows_job
from dairyplan_agent.transport import Receiver, deliver

ROOT = Path(__file__).resolve().parents[2]
NOW = datetime.fromisoformat("2026-12-27T06:57:00+07:00")
DAY = "2026-12-27"
TOKEN = "synthetic-agent-" + "x" * 32
ADMIN = "synthetic-admin-" + "y" * 32


def session(day=DAY, checked="06:55:00", start="06:05:00", end="06:40:00", checked_day=None):
    return f"{checked_day or day}\t{checked}\t{day}\t{start}\t{end}\t1\t2\t150\t8\t0\tkg\r\n".encode()


def group(day=DAY, first="06:10:00", last="06:35:00", mass="150"):
    return f"1\t{mass}\t8\t{day}\t{first}\t{last}\tkg\r\n".encode()


def frame(s=None, g=None, day=DAY, at="06:56:00"):
    s = b"S\t" + (session() if s is None else s)
    g = b"G\t" + (group() if g is None else g)
    return f"BEGIN\t{day}\t{at}\r\n".encode() + g + s + b"ROWS\t1\t1\r\n$\r\n"


class MockReceiver:
    def __init__(self, binding):
        self.binding = binding.copy()
        self.events = {}
        self.mutate = None
        self.drop = False
        self.posted = []

    def post(self, operation, body):
        if (body["expectedDbId"], body["expectedEpoch"]) != (self.binding["dbId"], self.binding["epoch"]):
            return 409, None
        if operation == "heartbeat":
            count = len(self.events)
            return 200, {**self.binding, "ok": True, "paused": False, "contiguousSeq": count,
                         "highSeq": max(count, body["highSeq"]), "rev": count}
        event = body["event"]
        seq = event["seq"]
        self.posted.append((seq, body["hash"]))
        old = self.events.setdefault(seq, body["hash"])
        if old != body["hash"]:
            return 409, None
        if self.drop:
            self.drop = False
            return None, None
        receipt = {**self.binding, "ok": True, "status": "stored", "result": "disputed", "rev": seq,
                   "seq": seq, "hash": old, **{key: event[key] for key in ("sourceId", "sourceEpoch", "streamId")}}
        if self.mutate:
            key, value = self.mutate
            receipt[key] = value
        return 200, receipt


class Fixture(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory(prefix="Агент Windows ")))
        for directory in ("data", "evidence", "reports", "secrets"):
            (self.root / directory).mkdir()
        self.file = self.root / "reports" / "Combined.tsv"
        self.file.write_bytes(b"")
        (self.root / "secrets" / "agent.token").write_text(TOKEN, encoding="ascii")
        self.cfg = json.loads((ROOT / "dairyplan_agent/config.example.json").read_text(encoding="utf-8-sig"))
        self.config = self.root / "agent.json"
        self.persist()

    def persist(self):
        self.config.write_text(json.dumps(self.cfg), encoding="utf-8")
        self.settings = load(self.config)

    def open(self):
        journal = Journal(self.settings)
        self.stack.callback(journal.close)
        return journal

    def append(self, raw):
        with self.file.open("ab") as stream:
            stream.write(raw)

    def prepare_capture(self, at=DAY + "T06:54:00+07:00", prior=b""):
        self.cfg["capture"] = {"feed": "reports/CheckCapture.tsv", "installation": "isolated-dp", "maxSealSeconds": 90}
        self.persist()
        self.feed = self.settings.capture["feed"]
        header = ["DPCAP1", "isolated-dp", *self.settings.identity.values()]
        self.feed.write_bytes(("\t".join(header) + "\n").encode("ascii"))
        self.capture_record("BASE", 0, at, prior)

    def capture_record(self, kind, seq, through, snapshot, *fields):
        if snapshot is not None:
            path = self.feed.with_name(f"MSes-{seq}.tsv")
            path.write_bytes(snapshot)
        checksum = digest(snapshot) if snapshot is not None else "-"
        columns = [kind, str(seq), through]
        if kind == "CHECK":
            columns.extend([*fields[:6], checksum, *fields[6:]])
        else:
            columns.append(checksum)
        with self.feed.open("ab") as stream:
            stream.write(("\t".join(columns) + "\n").encode("ascii"))

    def admit_capture(self, journal, now=NOW):
        agent = Agent(journal, now)
        agent.source.poll("combined", self.file)
        admit(agent, "Акт изолированного стенда")

    def emit_check(self, seq=1, raw=None, snapshot=None, *, checked=DAY + "T06:55:00+07:00",
                   through=DAY + "T06:56:05+07:00", day=DAY, slot="am", offset=None, session_number="2"):
        seal = ["-", "-", "-"]
        if raw is not None:
            start = self.file.stat().st_size if offset is None else offset
            if offset is None:
                self.append(raw)
            seal = [str(start), str(start + len(raw)), digest(raw)]
        self.capture_record("CHECK", seq, through, snapshot, day, slot, checked, "1", session_number,
                            fingerprint(self.cfg["versions"][0]), *seal)

    @staticmethod
    def events(journal, kind=None):
        items = [json.loads(row[0]) for row in journal.db.execute("SELECT body FROM events ORDER BY seq")]
        return [item for item in items if kind is None or item["type"] == kind]


class TestAgent(Fixture):
    def test_partial_restart_and_repeated_history(self):
        self.prepare_capture()
        receiver = MockReceiver(self.settings.binding)
        with JournalContext(self.settings) as first:
            self.admit_capture(first)
            self.assertIsNone(cycle(first, receiver, NOW))
            raw = frame()
            self.append(raw[:-1])
            self.assertIn("Ожидается завершение записи", cycle(first, receiver, NOW))
            self.assertEqual(len(self.events(first, "mses")), 1)
            self.assertEqual(self.events(first, "groups"), [])
            self.assertEqual(first.db.execute("PRAGMA synchronous").fetchone()[0], 2)
        second = self.open()
        self.append(raw[-1:] + raw)
        self.assertIsNone(cycle(second, receiver, NOW + timedelta(minutes=2)))
        self.assertEqual([e["type"] for e in self.events(second)], ["mses", "groups"])
        self.assertFalse(self.events(second, "groups")[0]["payload"]["verified"])
        self.assertEqual(len(receiver.events), 2)
        self.assertEqual(Agent(second, NOW).source.bytes("combined", 1, 0, 2 * len(raw)), raw * 2)

    def test_verified_after_midnight_with_preexisting_capture(self):
        self.prepare_capture(at="2026-12-28T00:53:00+07:00")
        receiver = MockReceiver(self.settings.binding)
        journal = self.open()
        now = datetime.fromisoformat("2026-12-28T00:57:00+07:00")
        self.admit_capture(journal, now)
        row = session(checked_day="2026-12-28", checked="00:55:00", start="23:15:00", end="00:40:00")
        g = group(day="2026-12-28", first="23:30:00", last="00:35:00")
        self.emit_check(raw=frame(row, g, day="2026-12-28", at="00:56:00"), snapshot=row,
                        checked="2026-12-28T00:55:00+07:00", through="2026-12-28T00:56:05+07:00", slot="night")
        self.assertIsNone(cycle(journal, receiver, now))
        closes = self.events(journal, "mses")
        groups = self.events(journal, "groups")
        self.assertEqual(len(closes), 1)
        self.assertEqual(len(groups), 1)
        self.assertTrue(groups[0]["payload"]["verified"])
        self.assertEqual(closes[0]["payload"]["end"], "2026-12-28T00:40:00+07:00")
        self.assertEqual(groups[0]["payload"]["rows"][0]["first"], DAY + "T23:30:00+07:00")
        self.assertEqual(journal.db.execute("SELECT day,slot FROM sessions").fetchone()[:], (DAY, "night"))

    def test_time_correction_same_mass_is_dispatched_and_halts_capture(self):
        self.prepare_capture()
        journal = self.open()
        receiver = MockReceiver(self.settings.binding)
        self.admit_capture(journal)
        self.emit_check(raw=frame(), snapshot=session())
        self.assertIsNone(cycle(journal, receiver, NOW))
        corrected = session(start="06:07:00")
        # История изменила прежнюю строку при прежнем ключе и массе.
        self.capture_record("MARK", 2, DAY + "T06:57:00+07:00", corrected)
        self.assertIsNotNone(cycle(journal, receiver, NOW))
        original, revised = self.events(journal, "mses")
        self.assertEqual(original["payload"]["total"], revised["payload"]["total"])
        self.assertNotEqual(original["payload"]["start"], revised["payload"]["start"])
        self.assertTrue(self.events(journal, "gap"))
        self.assertTrue(journal.get("capture")["halted"])
        self.assertEqual(len(self.events(journal, "groups")), 1)

    def test_repeat_check_without_groups_still_sends_signal(self):
        self.prepare_capture()
        journal = self.open()
        receiver = MockReceiver(self.settings.binding)
        self.admit_capture(journal)
        self.emit_check(raw=frame(), snapshot=session())
        self.assertIsNone(cycle(journal, receiver, NOW))
        self.emit_check(seq=2, snapshot=session(), checked=DAY + "T06:57:01+07:00",
                        through=DAY + "T06:57:15+07:00", session_number="-")
        self.assertIsNone(cycle(journal, receiver, NOW + timedelta(seconds=20)))
        self.assertEqual(len(self.events(journal, "groups")), 1)
        self.assertEqual(len(self.events(journal, "repeat")), 1)
        self.assertEqual(journal.high(), journal.acknowledged())

    def test_repeat_from_check_feed_survives_confirmed_truncation_of_combined(self):
        self.prepare_capture()
        journal = self.open()
        receiver = MockReceiver(self.settings.binding)
        self.admit_capture(journal)
        self.emit_check(raw=frame(), snapshot=session())
        self.assertIsNone(cycle(journal, receiver, NOW))
        self.file.write_bytes(b"")
        self.emit_check(seq=2, snapshot=session(), checked=DAY + "T06:57:01+07:00",
                        through=DAY + "T06:57:15+07:00", session_number="-")
        self.assertIsNotNone(cycle(journal, receiver, NOW + timedelta(seconds=20)))
        self.assertEqual(len(self.events(journal, "repeat")), 1)
        self.assertTrue(self.events(journal, "gap"))
        self.assertTrue(journal.get("capture")["reportBlocked"])
        self.assertEqual(journal.high(), journal.acknowledged())

    def test_late_complete_old_group_slice_matches_mass_but_remains_disputed(self):
        self.prepare_capture()
        journal = self.open()
        receiver = MockReceiver(self.settings.binding)
        self.admit_capture(journal)
        # Новая MSes, та же масса, но перенесённые из вчерашнего выпуска строки G.
        old = frame(g=group(day="2026-12-26"))
        self.emit_check(raw=old, snapshot=session())
        self.assertIsNone(cycle(journal, receiver, NOW))
        self.assertEqual(len(self.events(journal, "mses")), 1)
        self.assertTrue(self.events(journal, "anomaly"))
        self.assertFalse(any(e["payload"]["verified"] for e in self.events(journal, "groups")))
        cycle(journal, receiver, NOW + timedelta(minutes=2))
        self.assertEqual(len(self.events(journal, "groups")), 1)
        self.assertFalse(self.events(journal, "groups")[0]["payload"]["verified"])

    def test_replaced_check_feed_reports_gap_even_with_identical_prefix(self):
        self.prepare_capture()
        journal = self.open()
        self.admit_capture(journal)
        receiver = MockReceiver(self.settings.binding)
        self.emit_check(raw=frame(), snapshot=session())
        replacement = self.feed.with_suffix(".tmp")
        replacement.write_bytes(self.feed.read_bytes())
        replacement.replace(self.feed)
        self.assertIsNotNone(cycle(journal, receiver, NOW))
        self.assertTrue(journal.get("capture")["halted"])
        self.assertTrue(self.events(journal, "gap"))
        self.assertFalse(any(e["payload"]["verified"] for e in self.events(journal, "groups")))

    def test_substituted_combined_after_check_seal_does_not_verify(self):
        self.prepare_capture()
        journal = self.open()
        self.admit_capture(journal)
        receiver = MockReceiver(self.settings.binding)
        self.emit_check(raw=frame(), snapshot=session())
        # Длина, итоговая масса и времена MSes прежние, изменены исходные байты группы.
        self.file.write_bytes(frame(g=group(first="06:11:00")))
        self.assertIn("Байты Combined отличаются от запечатанных", cycle(journal, receiver, NOW))
        self.assertTrue(any("отличаются" in e["payload"]["reason"] for e in self.events(journal, "anomaly")))
        self.assertFalse(any(e["payload"]["verified"] for e in self.events(journal, "groups")))

    def test_valid_export_with_late_seal_and_missing_snapshot(self):
        self.prepare_capture()
        journal = self.open()
        self.admit_capture(journal)
        receiver = MockReceiver(self.settings.binding)
        late = NOW + timedelta(minutes=2)
        self.emit_check(raw=frame(), snapshot=session(), through=late.isoformat())
        self.assertIsNone(cycle(journal, receiver, late))
        self.assertTrue(any("свежесть" in e["payload"]["reason"] for e in self.events(journal, "anomaly")))
        self.emit_check(seq=2, checked=late.isoformat(), through=late.isoformat(), session_number="-")
        self.assertIsNotNone(cycle(journal, receiver, late))
        self.assertEqual(len(self.events(journal, "repeat")), 1)
        self.assertTrue(self.events(journal, "gap"))
        self.assertFalse(any(e["payload"]["verified"] for e in self.events(journal, "groups")))

    def test_archive_changes_and_no_queue_without_receipt(self):
        journal = self.open()
        receiver = MockReceiver(self.settings.binding)
        self.append(frame())
        receiver.drop = True
        self.assertIsNotNone(cycle(journal, receiver, NOW))
        self.assertEqual(journal.acknowledged(), 0)
        for key, value in (("streamId", "other"), ("seq", True), ("hash", "other"),
                           ("status", "pending"), ("rev", False), ("sourceEpoch", "other")):
            receiver.mutate = (key, value)
            self.assertIsNotNone(deliver(journal, receiver))
            self.assertEqual(journal.acknowledged(), 0)
        receiver.mutate = None
        self.assertIsNone(deliver(journal, receiver))
        self.assertEqual(journal.acknowledged(), 3)
        self.assertEqual(len(set(receiver.posted)), 3)
        raw = frame()
        self.file.write_bytes(b"\xef\xbb\xbf")
        self.assertIn("обрезан", cycle(journal, receiver, NOW))
        self.assertTrue(journal.get("needsHistory", True))
        self.assertEqual(journal.overview()["files"][0]["generation"], 2)
        self.assertEqual(Agent(journal, NOW).source.bytes("combined", 1, 0, len(raw)), raw)
        self.assertTrue(self.events(journal, "gap"))

    def test_rebind_archive_and_replay(self):
        journal = self.open()
        receiver = MockReceiver(self.settings.binding)
        self.append(frame())
        cycle(journal, receiver, NOW)
        before = self.events(journal)
        old = receiver.binding.copy()
        receiver.binding["epoch"] = "2"
        receiver.events.clear()
        self.assertIsNotNone(deliver(journal, receiver))
        self.assertEqual(journal.get("pause"), "receiver_conflict")
        self.cfg["receiver"]["epoch"] = "2"
        self.persist()
        restored = self.open()
        decision = {**self.settings.identity, "oldBinding": old, "newBinding": receiver.binding,
                    "archiveHighSeq": restored.high(), "archiveHash": fingerprint(restored.manifest()["events"]),
                    "author": "Оператор", "basis": "Сверен синтетический архив"}
        with self.assertRaises(ConfigError):
            restored.reconcile(dict(decision, archiveHash="wrong"))
        restored.reconcile(decision)
        self.assertEqual(restored.acknowledged(), 0)
        self.assertIsNone(deliver(restored, receiver))
        self.assertEqual(self.events(restored), before)
        self.assertEqual(restored.db.execute("SELECT COUNT(*) FROM receipts").fetchone()[0], 2 * len(before))

    def test_missing_check_and_group_never_become_zero(self):
        self.prepare_capture()
        journal = self.open()
        receiver = MockReceiver(self.settings.binding)
        self.admit_capture(journal)
        overdue = datetime.fromisoformat(DAY + "T08:00:00+07:00")
        cycle(journal, receiver, overdue)
        self.assertEqual(self.events(journal, "missing"), [])
        self.capture_record("MARK", 1, overdue.isoformat(), b"")
        cycle(journal, receiver, overdue)
        self.assertEqual(len(self.events(journal, "missing")), 1)
        self.assertEqual(self.events(journal, "groups"), [])
        cycle(journal, receiver, overdue)
        self.assertEqual(len(self.events(journal, "missing")), 1)

    def test_separate_independent_sessions_and_diagnostic_pair(self):
        self.cfg["inputs"] = {"groups": "reports/Groups.tsv", "sessions": "reports/MSes.tsv"}
        self.persist()
        gfile = self.root / "reports" / "Groups.tsv"
        sfile = self.root / "reports" / "MSes.tsv"
        gfile.write_bytes(b"")
        sfile.write_bytes(b"")
        journal = self.open()
        receiver = MockReceiver(self.settings.binding)
        self.assertIsNone(cycle(journal, receiver, NOW))
        sfile.write_bytes(session())
        self.assertIsNone(cycle(journal, receiver, NOW))
        self.assertEqual(len(self.events(journal, "anomaly")), 1)
        self.assertEqual(self.events(journal, "groups"), [])
        gfile.write_bytes(group())
        self.assertIsNone(cycle(journal, receiver, NOW))
        self.assertEqual(len(self.events(journal, "groups")), 1)
        self.assertFalse(self.events(journal, "groups")[0]["payload"]["verified"])

    def test_transactions_paths_and_single_instance(self):
        journal = self.open()
        with self.assertRaises(RuntimeError):
            with journal.tx():
                journal.enqueue("test", "gap", {"factId": "fault", "reason": "synthetic"}, 1, {})
                raise RuntimeError
        self.assertEqual(journal.high(), 0)
        self.assertFalse(journal.db.in_transaction)
        path = self.settings.journal.with_suffix(".lock")
        with exclusive(path), self.assertRaises(ConfigError), exclusive(path):
            self.fail("Запущен второй экземпляр")
        for url in ("http://192.0.2.1", "http://localhost", "https://example.test@x.invalid", "https://x.invalid/path"):
            with self.subTest(url=url), self.assertRaises(ConfigError):
                validate_url(url)

    def test_process_exit_on_each_side_of_commit(self):
        code = """
import os, sys
from pathlib import Path
from dairyplan_agent.config import load
from dairyplan_agent.journal import Journal
journal = Journal(load(Path(sys.argv[1])))
with journal.tx():
    journal.enqueue("crash", "gap", {"factId": "crash", "reason": "synthetic"}, 1, {})
    if sys.argv[2] == "before":
        os._exit(79)
os._exit(79)
"""
        for boundary, high in (("before", 0), ("after", 1)):
            result = subprocess.run([sys.executable, "-B", "-c", code, str(self.config), boundary],
                                    cwd=ROOT, check=False, timeout=20)
            self.assertEqual(result.returncode, 79)
            with JournalContext(self.settings) as journal:
                self.assertEqual(journal.high(), high)
                self.assertEqual(journal.db.execute("PRAGMA integrity_check").fetchone()[0], "ok")

    def test_local_sync_handoff_is_coalesced(self):
        path = self.settings.journal
        with exclusive(path.with_name(path.name + ".lock")):
            with patch("builtins.print"):
                self.assertEqual(main(["--config", str(self.config), "sync"]), 4)
                self.assertEqual(main(["--config", str(self.config), "sync"]), 4)
        self.assertTrue(path.with_name(path.name + ".sync").exists())
        self.assertFalse(path.exists())


class JournalContext:
    def __init__(self, settings):
        self.journal = Journal(settings)

    def __enter__(self):
        return self.journal

    def __exit__(self, *exc):
        self.journal.close()


class HTTPFixture(Fixture):
    @contextmanager
    def background(self, command, frozen):
        if frozen and os.name == "nt":
            env = {**os.environ, "TMP": str(self.root), "TEMP": str(self.root)}
            with windows_job(command, cwd=ROOT, env=env, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL) as runner:
                yield runner
            return

        runner = subprocess.Popen(command, cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            yield runner
        finally:
            if runner.poll() is None:
                runner.terminate()
            runner.wait(timeout=10)

    def prepare_calendar(self):
        return NOW

    def setUp(self):
        super().setUp()
        server_time = self.prepare_calendar()
        srv_root = self.root / "server"
        srv_root.mkdir()
        with patch.dict(os.environ, {"TMR_CONFIG_PATH": str(srv_root / "config.json"), "TMR_DATA_DIR": str(srv_root)}):
            sys.path.insert(0, str(ROOT / "app"))
            try:
                from srv import dairyplan, dairyplan_store, db, state
                from srv.http_api import Handler, Server
            finally:
                sys.path.pop(0)
        self.dp = dairyplan
        self.db = db
        self.dp_store = dairyplan_store
        for key, val in (("DATA", str(srv_root)), ("DB_PATH", str(srv_root / "tmr.sqlite")),
                         ("CONFIG", {"dairyplan": {"agentToken": TOKEN, "adminToken": ADMIN, "allowLive": False}})):
            self.stack.enter_context(patch.object(state, key, val))
        self.clock = self.stack.enter_context(patch.object(dairyplan, "now", return_value=server_time))
        db.init_db()
        initial = self.dp.status()
        self.cfg["receiver"].update(dbId=initial["dbId"], epoch=initial["epoch"])
        self.dp.post("config", {"expectedDbId": initial["dbId"], "expectedEpoch": initial["epoch"],
                                "expectedRev": initial["rev"], "confirm": True, "author": "Оператор",
                                "reason": "Синтетический стенд", "config": copy.deepcopy(self.cfg["versions"][0])})
        class LoseReceiptOnce(Handler):
            remaining = False
            manual = None

            def send_json(self, obj, status=200):
                if self.remaining and obj.get("status") == "stored":
                    type(self).remaining = False
                    self.close_connection = True
                    return
                if obj.get("runId") and obj.get("status") == self.manual:
                    type(self).manual = None
                    self.close_connection = True
                    return
                return super().send_json(obj, status)

        self.handler = LoseReceiptOnce
        self.server = Server(("127.0.0.1", 0), self.handler)
        self.stack.callback(self.server.server_close)
        worker = threading.Thread(target=self.server.serve_forever, daemon=True)
        worker.start()
        self.stack.callback(worker.join, 5)
        self.stack.callback(self.server.shutdown)
        self.cfg["receiver"]["url"] = "http://127.0.0.1:" + str(self.server.server_port)
        self.persist()

    def request_from_app(self):
        client = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        try:
            state = self.dp.status()
            client.request("POST", "/api/dairyplan/run", b"{}", {"Content-Type": "application/json",
                           "X-DairyPlan-DbId": state["dbId"], "X-DairyPlan-Epoch": state["epoch"]})
            response = client.getresponse()
            self.assertEqual(response.status, 200)
            return json.loads(response.read())
        finally:
            client.close()

    def mode(self, mode):
        info = self.dp.status()
        self.dp.post("mode", {"expectedDbId": info["dbId"], "expectedEpoch": info["epoch"],
                              "expectedRev": info["rev"], "confirm": True, "author": "Оператор",
                              "reason": "Синтетическое испытание", "mode": mode})


class TestAgentHTTP(HTTPFixture):
    def test_disabled_poll_and_sync_resume_existing_queue_via_manual_then_auto(self):
        journal = self.open()
        receiver = Receiver(self.settings)
        manual = ManualRuns(journal, receiver)
        self.mode("off")
        self.append(frame())
        self.assertEqual(receiver.get("agent/run", manual.context())[1]["code"], "dairyplan_disabled")
        self.assertIsNone(manual.claim(lambda: self.fail("Запущен обмен в выключенном режиме")))
        self.assertIsNone(journal.get("pause"))
        sync = subprocess.run([sys.executable, "-B", "-m", "dairyplan_agent", "--config", str(self.config), "sync"],
                              cwd=ROOT, capture_output=True, timeout=30)
        self.assertEqual(sync.returncode, 3, sync.stderr)
        queued = self.events(journal)
        self.assertTrue(queued)
        self.assertEqual(journal.acknowledged(), 0)
        self.assertIsNone(journal.get("pause"))

        self.mode("shadow")
        request = self.request_from_app()
        active = manual.claim(lambda: archive_head(journal))
        self.assertEqual(active["runId"], request["runId"])
        self.assertIsNone(cycle(journal, receiver, NOW))
        manual.finish(active, cycle_counts(journal, active["before"]), False)
        self.assertEqual(self.dp.status()["manualRun"]["status"], "done")
        self.assertEqual(self.dp.status()["manualRun"]["delivered"], len(queued))
        self.assertIsNone(cycle(journal, receiver, NOW))
        self.assertEqual(self.events(journal), queued)
        self.assertEqual(self.dp.status()["contiguousSeq"], len(queued))
        self.assertEqual(journal.get("delivery"), 1)

    def test_disabled_between_heartbeat_and_import_resumes_automatically(self):
        journal = self.open()
        receiver = Receiver(self.settings)
        self.append(frame())
        direct_post = receiver.post

        def switch_off(endpoint, data):
            if endpoint == "import":
                self.mode("off")
            return direct_post(endpoint, data)

        with patch.object(receiver, "post", side_effect=switch_off):
            self.assertIsNotNone(cycle(journal, receiver, NOW))
        queued = self.events(journal)
        self.assertTrue(queued)
        self.assertEqual(journal.acknowledged(), 0)
        self.assertIsNone(journal.get("pause"))
        self.mode("shadow")
        self.assertIsNone(cycle(journal, receiver, NOW))
        self.assertIsNone(cycle(journal, receiver, NOW))
        self.assertEqual(self.events(journal), queued)
        self.assertEqual(self.dp.status()["contiguousSeq"], len(queued))

    def test_both_identity_components_require_manual_reconciliation_even_when_off(self):
        journal = self.open()
        receiver = Receiver(self.settings)
        self.mode("off")
        manual = ManualRuns(journal, receiver)
        for component in ("expectedDbId", "expectedEpoch"):
            status, response = receiver.get("agent/run", {**manual.context(), component: "different"})
            self.assertEqual((status, response["code"]), (409, "database_changed"))
        with patch.object(receiver, "get", return_value=(status, response)):
            self.assertIsNone(manual.claim(lambda: None))
        self.mode("shadow")
        self.assertIsNone(ManualRuns(self.open(), receiver).context())
        self.assertEqual(journal.get("pause"), "manual_receiver_conflict")
        self.assertEqual(journal.get("binding"), self.settings.binding)

    def test_agent_remote_request_replayed_receipts_and_no_data(self):
        journal = self.open()
        receiver = Receiver(self.settings)
        runner = ManualRuns(journal, receiver)
        request = self.request_from_app()
        self.assertEqual(self.request_from_app()["runId"], request["runId"])
        self.handler.manual = "running"
        self.assertIsNone(runner.claim(lambda: archive_head(journal)))
        self.assertEqual(self.dp.status()["manualRun"]["status"], "running")
        active = runner.claim(lambda: archive_head(journal))
        self.assertEqual(active["runId"], request["runId"])
        self.append(frame())
        self.assertIsNone(cycle(journal, receiver, NOW))
        counts = cycle_counts(journal, active["before"])
        self.assertEqual(counts["newGroups"], 1)
        self.handler.manual = "done"
        runner.finish(active, counts, False)
        self.assertEqual(journal.get("manualRun")["runId"], request["runId"])
        # После потери ответа повтор передаёт прежний результат и не читает файлы второй раз.
        runner = ManualRuns(self.open(), receiver)
        self.assertIsNone(runner.claim(lambda: self.fail("Повторно запущено завершённое задание")))
        self.assertIsNone(journal.get("manualRun"))
        self.assertEqual(self.dp.status()["manualRun"]["delivered"], counts["delivered"])
        self.clock.return_value = NOW.replace(second=16)
        new = self.request_from_app()
        self.assertNotEqual(new["runId"], request["runId"])
        active = runner.claim(lambda: archive_head(journal))
        self.assertIsNone(cycle(journal, receiver, self.clock.return_value))
        runner.finish(active, cycle_counts(journal, active["before"]), False)
        self.assertEqual(self.dp.status()["manualRun"]["result"], "no_data")

    def test_agent_remote_request_reports_source_failure(self):
        journal = self.open()
        receiver = Receiver(self.settings)
        runner = ManualRuns(journal, receiver)
        request = self.request_from_app()
        self.file.unlink()
        active = runner.claim(lambda: archive_head(journal))
        self.assertEqual(active["runId"], request["runId"])
        self.assertIn("Ожидается первый файл", cycle(journal, receiver, NOW))
        counts = cycle_counts(journal, active["before"])
        self.assertEqual(counts["errorReports"], 0)
        self.assertEqual(counts["waitingInputs"], 1)
        runner.finish(active, counts, False)
        self.assertEqual(self.dp.status()["manualRun"]["result"], "error")
        self.assertFalse(self.dp.status()["needsReview"])

    def test_running_agent_picks_request_without_waiting_for_periodic_read(self):
        self.cfg["pollSeconds"] = 60
        self.persist()
        cmd = [sys.executable, "-B", "-m", "dairyplan_agent", "--config", str(self.config), "run"]
        runner = subprocess.Popen(cmd, cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            until = time.monotonic() + 12
            while time.monotonic() < until and not self.dp.status()["lastSeen"]:
                self.assertIsNone(runner.poll())
                time.sleep(0.05)
            self.assertIsNotNone(self.dp.status()["lastSeen"])
            self.append(frame())
            request = self.request_from_app()
            while time.monotonic() < until:
                state = self.dp.status()["manualRun"]
                if state["status"] == "done":
                    break
                self.assertIsNone(runner.poll())
                time.sleep(0.05)
            self.assertEqual(state["runId"], request["runId"])
            self.assertEqual(state["result"], "updated")
            self.assertGreater(state["newEvents"], 0)
        finally:
            if runner.poll() is None:
                runner.terminate()
            runner.wait(timeout=5)

    def test_receiver_epoch_pause_and_archive_replay_over_http(self):
        journal = self.open()
        receiver = Receiver(self.settings)
        self.append(frame())
        self.assertIsNone(cycle(journal, receiver, NOW))
        before = self.events(journal)
        old = journal.get("binding")
        with self.db.db_tx(write=True, durable=True) as con:
            self.dp_store.prepare_restore(con, old["epoch"])
        self.assertIsNotNone(cycle(journal, receiver, NOW))
        self.assertEqual(journal.get("pause"), "receiver_conflict")
        info = self.dp.status()
        self.cfg["receiver"].update(dbId=info["dbId"], epoch=info["epoch"])
        self.persist()
        archive = inspect_archive(journal)
        self.dp.post("reconcile", {
            "expectedDbId": info["dbId"], "expectedEpoch": info["epoch"], "expectedRev": info["rev"],
            "confirm": True, "author": "Оператор", "confirmedBy": "Зоотехник", "reason": "Сверены события",
            "highSeq": info["highSeq"], "archiveHash": archive["archiveHash"],
        })
        restored = self.open()
        self.assertEqual(restored.acknowledged(), len(before))
        restored.reconcile({
            **self.settings.identity, "oldBinding": old, "newBinding": self.settings.binding,
            "archiveHighSeq": archive["highSeq"], "archiveHash": archive["archiveHash"],
            "author": "Оператор", "basis": "Сверены события",
        })
        self.assertEqual(restored.acknowledged(), 0)
        self.assertIsNone(cycle(restored, Receiver(self.settings), NOW))
        self.assertEqual(self.events(restored), before)
        self.assertEqual(restored.acknowledged(), len(before))
        self.assertEqual({json.loads(row[0])["epoch"] for row in restored.db.execute(
            "SELECT body FROM receipts")}, {old["epoch"], info["epoch"]})

    def test_agent_file_to_real_http_shadow_and_lost_receipt(self):
        self.prepare_capture()
        journal = self.open()
        self.admit_capture(journal)
        receiver = Receiver(self.settings)
        self.emit_check(raw=frame(), snapshot=session())
        self.handler.remaining = True
        self.assertIsNotNone(cycle(journal, receiver, NOW))
        self.assertEqual(journal.acknowledged(), 0)
        self.assertEqual(self.dp.status()["contiguousSeq"], 1)
        self.assertIsNone(cycle(journal, receiver, NOW))
        self.assertEqual(journal.acknowledged(), 2)
        self.assertEqual(self.dp.status()["contiguousSeq"], 2)
        self.assertEqual(self.dp.status()["mode"], "shadow")
        accepted = self.dp.days(DAY, DAY)["days"][0]
        self.assertTrue(accepted["sessions"][0]["candidates"][0]["valid"])
        self.assertEqual(accepted["kg"], 150)
        self.capture_record("MARK", 2, NOW.isoformat(), session())
        self.assertIsNone(cycle(journal, receiver, NOW))
        today = self.dp.days(DAY, DAY)["days"][0]
        self.assertEqual(today["kg"], 150)
        self.assertIsNone(today["autoMilk"])
        self.assertEqual(today["sessions"][0]["status"], "accepted")
        self.assertEqual(inspect_archive(journal)["highSeq"], 2)
        self.emit_check(seq=3, snapshot=session(), checked=DAY + "T06:57:01+07:00",
                        through=DAY + "T06:57:15+07:00", session_number="-")
        self.clock.return_value = NOW + timedelta(seconds=20)
        self.assertIsNone(cycle(journal, receiver, self.clock.return_value))
        today = self.dp.days(DAY, DAY)["days"][0]
        self.assertEqual(today["sessions"][0]["status"], "disputed")
        self.assertIsNone(today["kg"])

    def test_agent_without_witness_creates_disputed_candidate(self):
        journal = self.open()
        receiver = Receiver(self.settings)
        self.append(frame())
        self.assertIsNone(cycle(journal, receiver, NOW))
        today = self.dp.days(DAY, DAY)["days"][0]
        self.assertEqual(today["sessions"][0]["status"], "disputed")
        self.assertFalse(today["sessions"][0]["candidates"][0]["valid"])
        self.assertEqual(today["sessions"][0]["candidates"][0]["reason"], "unverified")
        self.assertIsNone(today["kg"])
        self.assertIsNone(today["autoMilk"])

    @unittest.skipUnless(os.environ.get("DAIRYPLAN_AGENT_TEST_EXE"), "Укажите путь к проверяемому EXE.")
    def test_frozen_exe_check_once_inspect_to_real_http(self):
        exe = os.environ["DAIRYPLAN_AGENT_TEST_EXE"]
        self.cfg["format"]["encoding"] = "cp1252"
        self.persist()
        self.append(frame())
        for command in (["check"], ["once"], ["inspect", "--archive"]):
            result = subprocess.run([exe, "--config", str(self.config), *command], cwd=self.root,
                                    capture_output=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertNotIn(TOKEN.encode(), result.stdout + result.stderr)
        manifest = json.loads(result.stdout)
        self.assertEqual(manifest["acknowledged"], manifest["highSeq"])
        self.assertEqual(manifest["fragments"][0]["kind"], "combined")
        today = self.dp.days(DAY, DAY)["days"][0]
        self.assertEqual(today["sessions"][0]["candidates"][0]["control"]["sumG"], 150000)
        self.assertIsNone(today["sessions"][0]["candidates"][0]["kg"])
        batches = self.dp.history(DAY, "am")["events"]
        self.assertTrue(any(e["type"] == "groups" and e["payload"]["rows"][0]["mass"] == "150" for e in batches))
        self.assertIsNone(today["milk"])


class CaptureHTTPFixture(HTTPFixture):
    def prepare_calendar(self):
        self.wall = datetime.now(self.settings.zone).replace(microsecond=0)
        cut = self.wall - timedelta(hours=2)
        self.day = cut.date().isoformat()
        self.cfg["format"]["encoding"] = "cp1251"
        self.cfg["pollSeconds"] = 60
        self.cfg["versions"][0].update({"from": self.day, "staleSeconds": 7200,
                                       "dayStart": cut.strftime("%H:%M"), "slots": [
            {"id": "before", "start": self.at(-50).strftime("%H:%M"), "end": self.at(-25).strftime("%H:%M")},
            {"id": "after", "start": self.at(-20).strftime("%H:%M"), "end": self.at(-5).strftime("%H:%M")},
        ]})
        return self.wall

    def at(self, minutes, seconds=0):
        return self.wall + timedelta(minutes=minutes, seconds=seconds)

    def emit_milking(self, seq, slot, minute, prior=b""):
        start, end, checked = self.at(minute - 5), self.at(minute - 2), self.at(minute)
        published = self.at(minute, 30)
        time_field = "%H:%M:%S"
        row = session(day=start.date().isoformat(), checked_day=checked.date().isoformat(),
                      checked=checked.strftime(time_field), start=start.strftime(time_field),
                      end=end.strftime(time_field)).replace(b"\t1\t2\t", f"\t1\t{seq}\t".encode())
        g = group(day=end.date().isoformat(), first=self.at(minute - 4).strftime(time_field),
                  last=end.strftime(time_field))
        raw = f"BEGIN\t{published:%Y-%m-%d}\t{published:%H:%M:%S}\r\n".encode()
        raw += b"G\t" + g + b"".join(b"S\t" + line for line in (prior + row).splitlines(keepends=True))
        raw += f"ROWS\t1\t{seq}\r\n$\r\n".encode()
        self.emit_check(seq, raw, prior + row, checked=checked.isoformat(), through=published.isoformat(),
                        day=self.day, slot=slot, session_number=str(seq))
        return row


class TestCaptureRuntime(CaptureHTTPFixture):
    def test_background_and_ui_request_share_actual_capture_cycle(self):
        self.prepare_capture(at=self.at(-55).isoformat())
        exe = os.environ.get("DAIRYPLAN_AGENT_TEST_EXE")
        cmd = [exe] if exe else [sys.executable, "-B", "-X", "utf8", "-m", "dairyplan_agent"]
        cmd.extend(["--config", str(self.config)])
        admission = subprocess.run([*cmd, "capture-admit", "--pilot", "synthetic-only"], cwd=ROOT,
                                   capture_output=True, timeout=30)
        self.assertEqual(admission.returncode, 0, admission.stderr)
        first = self.emit_milking(1, "before", -35)
        with self.background([*cmd, "run"], frozen=bool(exe)) as runner:
            limit = time.monotonic() + 18
            while self.dp.status()["contiguousSeq"] < 2 and time.monotonic() < limit:
                self.assertIsNone(runner.poll())
                time.sleep(0.05)
            before = self.dp.days(self.day, self.day)["days"][0]
            self.assertEqual([s["status"] for s in before["sessions"]], ["accepted", "waiting_mses"])
            self.assertIsNone(self.dp.status()["manualRun"])
            self.emit_milking(2, "after", -10, prior=first)
            request = self.request_from_app()
            while self.dp.status()["manualRun"]["status"] != "done" and time.monotonic() < limit:
                self.assertIsNone(runner.poll())
                time.sleep(0.05)
            run = self.dp.status()["manualRun"]
            self.assertEqual((run["runId"], run["result"], run["newEvents"], run["delivered"]),
                             (request["runId"], "updated", 2, 2))
            after = self.dp.days(self.day, self.day)["days"][0]
            self.assertEqual([s["status"] for s in after["sessions"]], ["accepted", "accepted"])
            self.assertEqual(after["kg"], 300)
            self.assertEqual(self.dp.status()["contiguousSeq"], 4)
            self.assertFalse(list((self.root / "evidence").iterdir()))


if __name__ == "__main__":
    unittest.main()
