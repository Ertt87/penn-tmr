"""V10 (2.3.15): сверка календаря приёмника до чтения и HTTPS-путь мастера."""

import copy
import json
import sys
import tempfile
import unittest
from contextlib import ExitStack
from dataclasses import replace
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

from dairyplan_agent import reports
from dairyplan_agent.__main__ import archive_head, cycle, cycle_counts, cycle_issue
from dairyplan_agent.agent import Agent, row_descriptor
from dairyplan_agent.config import load
from dairyplan_agent.journal import exclusive, fingerprint
from dairyplan_agent.manual import ManualRuns
from dairyplan_agent.tests.test_agent import DAY, NOW, TOKEN, Fixture, HTTPFixture, MockReceiver, frame, session
from dairyplan_agent.transport import Receiver

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools" / "dairyplan_pilot"))
import setup_core
from setup_core import Prepared

DAY2 = "2026-12-28"
NOW2 = datetime.fromisoformat(DAY2 + "T07:00:00+07:00")


def version(base, number, schedule, day):
    item = copy.deepcopy(base)
    item.update(version=number, schedule=schedule)
    item["from"] = day
    return item


def row(day, schedule):
    return f"{day}\t06:55:00\t{day}\t06:05:00\t06:40:00\t{schedule}\t2\t150\t8\t0\tkg\r\n".encode()


def frame_for(day, schedule):
    group = f"1\t150\t8\t{day}\t06:10:00\t06:35:00\tkg\r\n".encode()
    return f"BEGIN\t{day}\t06:56:00\r\n".encode() + b"G\t" + group + b"S\t" + row(day, schedule) + b"ROWS\t1\t1\r\n$\r\n"


class CalendarReceiver(MockReceiver):
    def __init__(self, binding, versions=None, fields=None, fail=None, offline=False, periods=None):
        super().__init__(binding)
        self.versions = versions
        self.fields = fields
        self.fail = fail
        self.offline = offline
        self.periods = periods
        self.get_calls = []
        self.reports = []

    def post(self, operation, body):
        if self.offline:
            return None, None
        if operation == "agent/run":
            self.reports.append(body)
            return 200, {**self.binding, "ok": True, "status": None, "manualRun": None, "runId": None}
        return super().post(operation, body)

    def get(self, operation, query):
        self.get_calls.append((operation, query))
        if self.fail is not None:
            return self.fail
        body = {**self.binding, "ok": True, "status": None, "manualRun": None, "runId": None}
        if self.versions is not None:
            body["calendarVersion"] = self.versions[-1]["version"]
            body["calendarHash"] = fingerprint(self.versions)
        if self.periods is not None:
            body["calendarPeriods"] = self.periods
        if self.fields is not None:
            body.update(self.fields)
        return 200, body


def periods_of(versions):
    return [{"version": v["version"], "from": v["from"], "hash": fingerprint(versions[:i + 1])}
            for i, v in enumerate(versions)]


class CalendarGateTest(Fixture):
    def setUp(self):
        super().setUp()
        self.v1 = self.cfg["versions"][0]
        self.v2 = version(self.v1, 2, 2, DAY2)

    def cursor(self, journal):
        row = journal.db.execute("SELECT position FROM cursors WHERE input='combined'").fetchone()
        return row[0] if row else 0

    def fresh_journal(self, name):
        self.cfg["journal"] = "data/" + name + ".sqlite"
        self.persist()
        return self.open()

    def test_stale_calendar_blocks_read_and_updated_profile_recovers(self):
        journal = self.open()
        receiver = CalendarReceiver(self.settings.binding, versions=[self.v1, self.v2])
        raw = frame_for(DAY2, 2)
        self.append(raw)
        warning = cycle(journal, receiver, NOW2)
        self.assertIn("Календарь приёмника обновился", warning)
        self.assertIn("версия 2, в профиле 1", warning)
        self.assertEqual(self.cursor(journal), 0, "Курсор не должен продвигаться при расхождении")
        self.assertEqual(journal.high(), 0)
        self.assertEqual(journal.db.execute("SELECT COUNT(*) FROM fragments").fetchone()[0], 0)
        self.assertEqual(receiver.get_calls[0][0], "agent/run")

        self.cfg["versions"] = [self.v1, self.v2]
        self.persist()
        updated = self.open()
        matched = CalendarReceiver(self.settings.binding, versions=[self.v1, self.v2])
        self.assertIsNone(cycle(updated, matched, NOW2))
        self.assertEqual(self.cursor(updated), len(raw))
        self.assertTrue(self.events(updated, "mses"), "После согласования отчёт нового периода читается")
        self.assertEqual(updated.acknowledged(), updated.high())

    def test_matching_calendar_reads_normally(self):
        journal = self.open()
        receiver = CalendarReceiver(self.settings.binding, versions=[self.v1])
        self.append(frame())
        self.assertIsNone(cycle(journal, receiver, NOW))
        self.assertTrue(self.events(journal, "mses"))
        self.assertEqual(self.cursor(journal), len(frame()))

    def test_network_failure_and_receiver_refusal_are_not_calendar_change(self):
        for index, fail in enumerate(((None, None), (409, {"code": "paused"}), (500, None))):
            with self.subTest(fail=fail):
                self.file.write_bytes(b"")
                journal = self.fresh_journal("net-%d" % index)
                receiver = CalendarReceiver(self.settings.binding, versions=[self.v1, self.v2], fail=fail)
                self.append(frame())
                warning = cycle(journal, receiver, NOW)
                self.assertNotIn("Календарь", warning or "", "Сбой связи не объявляется сменой календаря")
                self.assertTrue(self.events(journal, "mses"), "Сбой связи не блокирует локальное чтение")
                self.assertEqual(self.cursor(journal), len(frame()))

    def test_legacy_receiver_without_get_keeps_behavior(self):
        journal = self.open()
        self.append(frame())
        self.assertIsNone(cycle(journal, MockReceiver(self.settings.binding), NOW))
        self.assertTrue(self.events(journal, "mses"))

    def test_legacy_receiver_without_fields_keeps_behavior(self):
        journal = self.open()
        legacy = CalendarReceiver(self.settings.binding)
        self.append(frame())
        self.assertIsNone(cycle(journal, legacy, NOW))
        self.assertTrue(self.events(journal, "mses"))
        self.assertEqual(self.cursor(journal), len(frame()))

    def test_foreign_schedule_with_matching_calendar_is_not_credited(self):
        journal = self.open()
        receiver = CalendarReceiver(self.settings.binding, versions=[self.v1])
        raw = frame_for(DAY2, 2)
        self.append(raw)
        self.assertIsNone(cycle(journal, receiver, NOW2))
        self.assertEqual(self.events(journal), [], "Чужое расписание не считается своей дойкой")
        self.assertEqual(self.cursor(journal), len(raw))

    def test_partial_or_malformed_calendar_fields_block_reading(self):
        cases = ({"calendarVersion": 2}, {"calendarHash": fingerprint([self.v1])},
                 {"calendarVersion": "2", "calendarHash": fingerprint([self.v1])},
                 {"calendarVersion": 1, "calendarHash": "не-хеш"},
                 {"calendarVersion": None, "calendarHash": None})
        for index, fields in enumerate(cases):
            with self.subTest(fields=fields):
                self.file.write_bytes(b"")
                journal = self.fresh_journal("bad-%d" % index)
                receiver = CalendarReceiver(self.settings.binding, fields=fields)
                self.append(frame())
                warning = cycle(journal, receiver, NOW)
                self.assertIn("неполные сведения о календаре", warning)
                self.assertEqual(self.cursor(journal), 0)
                self.assertEqual(journal.high(), 0)

    def test_manual_sync_cycle_is_gated_too(self):
        journal = self.open()
        receiver = CalendarReceiver(self.settings.binding, versions=[self.v1, self.v2])
        self.append(frame_for(DAY2, 2))
        warning = cycle(journal, receiver, NOW2, full_scan=True, automatic=False)
        self.assertIn("Календарь приёмника обновился", warning)
        self.assertEqual(self.cursor(journal), 0)

    def test_existing_queue_delivers_while_new_bytes_wait(self):
        journal = self.open()
        offline = CalendarReceiver(self.settings.binding, versions=[self.v1], offline=True)
        first = frame()
        self.append(first)
        self.assertIn("Приёмник недоступен", cycle(journal, offline, NOW))
        queued = journal.high()
        self.assertTrue(queued)
        self.assertEqual(journal.acknowledged(), 0)

        mismatched = CalendarReceiver(self.settings.binding, versions=[self.v1, self.v2])
        warning = cycle(journal, mismatched, NOW)
        self.assertIn("Календарь приёмника обновился", warning)
        self.assertEqual(journal.acknowledged(), queued, "Прежняя очередь доставляется при расхождении")
        self.assertEqual(self.cursor(journal), len(first))
        self.assertEqual(journal.high(), queued)


class ProbeCalendarTest(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        root = Path(self.stack.enter_context(tempfile.TemporaryDirectory(prefix="probe-2315-")))
        for directory in ("data", "evidence", "reports", "secrets"):
            (root / directory).mkdir()
        (root / "reports" / "Combined.tsv").write_bytes(b"")
        (root / "secrets" / "agent.token").write_text(TOKEN, encoding="ascii")
        cfg = json.loads((ROOT / "dairyplan_agent/config.example.json").read_text(encoding="utf-8-sig"))
        cfg["receiver"].update(url="https://farm.example.test", dbId="db-1", epoch="1")
        config = root / "agent.json"
        config.write_text(json.dumps(cfg), encoding="utf-8")
        self.settings = load(config)
        self.v1 = cfg["versions"][0]
        self.plan = Prepared(config={"receiver": {"url": "https://farm.example.test", "dbId": "db-1", "epoch": "1"},
                                     "versions": cfg["versions"], "timeoutSeconds": 5}, token=TOKEN, ca=None)
        self.base = {"ok": True, "dbId": "db-1", "epoch": "1"}

    def probe(self, response):
        with patch.object(setup_core, "request", return_value=(200, response)):
            return setup_core.probe(self.plan)

    def test_https_probe_checks_calendar_when_fields_present(self):
        v2 = version(self.v1, 2, 2, DAY2)
        with self.assertRaisesRegex(setup_core.ConfigError, "Календарь приёмника отличается"):
            self.probe({**self.base, "calendarVersion": 2, "calendarHash": fingerprint([self.v1, v2])})
        self.assertIsNone(self.probe({**self.base, "calendarVersion": 1, "calendarHash": fingerprint([self.v1])}))

    def test_https_probe_ignores_period_that_has_not_started(self):
        later = version(self.v1, 2, 2, "2099-01-01")
        self.assertIsNone(self.probe({**self.base, "calendarPeriods": periods_of([self.v1, later])}))
        with self.assertRaisesRegex(setup_core.ConfigError, "Календарь приёмника отличается"):
            self.probe({**self.base, "farmDay": "2099-01-01",
                        "calendarPeriods": periods_of([self.v1, later])})

    def test_https_probe_keeps_legacy_receiver_without_fields(self):
        self.assertIsNone(self.probe(dict(self.base)))

    def test_https_probe_rejects_partial_or_malformed_fields(self):
        for fields in ({"calendarVersion": 1}, {"calendarHash": fingerprint([self.v1])},
                       {"calendarVersion": 1, "calendarHash": "xyz"}):
            with self.subTest(fields=fields):
                with self.assertRaisesRegex(setup_core.ConfigError, "неполные сведения о календаре"):
                    self.probe({**self.base, **fields})


class CalendarHTTPTest(HTTPFixture):
    def test_real_server_calendar_fields_gate_second_pc_flow(self):
        journal = self.open()
        receiver = Receiver(self.settings)
        context = {**self.settings.identity, "expectedDbId": self.settings.binding["dbId"],
                   "expectedEpoch": self.settings.binding["epoch"]}
        status, response = receiver.get("agent/run", context)
        self.assertEqual(status, 200)
        self.assertIs(response["ok"], True)
        self.assertEqual(response["calendarVersion"], 1, "Свежий приёмник обязан отдавать версию календаря")
        self.assertEqual(response["calendarHash"], fingerprint(self.cfg["versions"]),
                         "Хеш приёмника совпадает с каноническим хешем профиля")

        self.append(frame())
        self.assertIsNone(cycle(journal, receiver, NOW))
        first_len = len(frame())
        queued = journal.high()
        self.assertTrue(queued)

        v2 = version(self.cfg["versions"][0], 2, 2, DAY2)
        info = self.dp.status()
        self.dp.post("config", {"expectedDbId": info["dbId"], "expectedEpoch": info["epoch"],
                                "expectedRev": info["rev"], "confirm": True, "author": "Оператор",
                                "reason": "Синтетический новый период", "config": v2})
        raw = frame_for(DAY2, 2)
        self.append(raw)
        warning = cycle(journal, receiver, NOW2)
        self.assertIn("Календарь приёмника обновился", warning)
        self.assertIn("2026-12-28", warning)
        position = journal.db.execute("SELECT position FROM cursors WHERE input='combined'").fetchone()[0]
        self.assertEqual(position, first_len, "Байты нового периода не прочитаны и не потеряны")
        self.assertEqual(journal.high(), queued)

        self.cfg["versions"] = [self.cfg["versions"][0], v2]
        self.persist()
        updated = self.open()
        self.clock.return_value = NOW2
        self.assertIsNone(cycle(updated, receiver, NOW2))
        self.assertTrue(any(e["payload"].get("schedule") == 2 for e in self.events(updated, "mses")))
        self.assertEqual(updated.acknowledged(), updated.high())


class CalendarMemoryTest(Fixture):
    """G2: замеченное расхождение переживает обрыв; чужие строки повторяются как спорные."""

    def setUp(self):
        super().setUp()
        self.v1 = self.cfg["versions"][0]
        self.v2 = version(self.v1, 2, 2, DAY2)

    def cursor(self, journal):
        row = journal.db.execute("SELECT position FROM cursors WHERE input='combined'").fetchone()
        return row[0] if row else 0

    def test_detected_mismatch_survives_offline_and_clears_on_match(self):
        journal = self.open()
        self.append(frame_for(DAY2, 2))
        seen = CalendarReceiver(self.settings.binding, versions=[self.v1, self.v2])
        self.assertIn("Календарь приёмника обновился", cycle(journal, seen, NOW2))
        self.assertTrue(journal.get("calendarMismatch"))
        offline = CalendarReceiver(self.settings.binding, versions=[self.v1, self.v2], fail=(None, None))
        warning = cycle(journal, offline, NOW2)
        self.assertIn("ранее замеченное расхождение не снято", warning)
        self.assertEqual(self.cursor(journal), 0, "Обрыв не снимает расхождение и не теряет строку")
        self.cfg["versions"] = [self.v1, self.v2]
        self.persist()
        updated = self.open()
        matched = CalendarReceiver(self.settings.binding, versions=[self.v1, self.v2])
        self.assertIsNone(cycle(updated, matched, NOW2))
        self.assertIsNone(updated.get("calendarMismatch"))
        self.assertTrue(self.events(updated, "mses"))

    def test_foreign_rows_replay_as_disputed_after_version_added(self):
        journal = self.open()
        matched = CalendarReceiver(self.settings.binding, versions=[self.v1])
        raw = frame_for(DAY2, 2)
        self.append(raw)
        self.assertIsNone(cycle(journal, matched, NOW2))
        self.assertEqual(self.events(journal, "mses"), [])
        self.assertEqual(len(journal.get("unattributedRows")), 1)
        self.cfg["versions"] = [self.v1, self.v2]
        self.persist()
        updated = self.open()
        receiver = CalendarReceiver(self.settings.binding, versions=[self.v1, self.v2])
        self.assertIsNone(cycle(updated, receiver, NOW2))
        mses = self.events(updated, "mses")
        self.assertTrue(any(e["payload"]["schedule"] == 2 for e in mses), "Строка повторена как кандидат")
        self.assertEqual(updated.get("unattributedRows"), [])
        self.assertEqual(len(self.events(updated, "groups")), 1, "Групповой срез повторён вместе со строкой")
        self.assertFalse(any(e["payload"].get("verified") for e in self.events(updated, "groups")))


class FuturePeriodTest(Fixture):
    """G3: заблаговременный период не прерывает действующий учёт."""

    def setUp(self):
        super().setUp()
        self.v1 = self.cfg["versions"][0]
        self.v2 = version(self.v1, 2, 2, "2027-01-01")

    def test_future_period_keeps_current_reading(self):
        journal = self.open()
        receiver = CalendarReceiver(self.settings.binding, periods=periods_of([self.v1, self.v2]))
        self.append(frame())
        self.assertIsNone(cycle(journal, receiver, NOW))
        self.assertTrue(self.events(journal, "mses"), "Действующая дойка читается при будущем периоде")
        self.assertIsNone(journal.get("calendarMismatch"))

    def test_started_unknown_period_blocks_reading(self):
        journal = self.open()
        receiver = CalendarReceiver(self.settings.binding, periods=periods_of([self.v1, self.v2]))
        self.append(frame_for("2027-01-01", 2))
        now = datetime.fromisoformat("2027-01-01T07:00:00+07:00")
        warning = cycle(journal, receiver, now)
        self.assertIn("Календарь приёмника обновился", warning)
        row = journal.db.execute("SELECT position FROM cursors WHERE input='combined'").fetchone()
        self.assertEqual(row[0] if row else 0, 0)

    def test_prefix_mismatch_blocks_reading(self):
        journal = self.open()
        bad = periods_of([self.v1, self.v2])
        bad[0]["hash"] = "0" * 64
        receiver = CalendarReceiver(self.settings.binding, periods=bad)
        self.append(frame())
        warning = cycle(journal, receiver, NOW)
        self.assertIn("расходится с профилем", warning)
        self.assertEqual(self.events(journal), [])


class WizardCalendarTest(Fixture):
    """G1: мастер продлевает календарь существующего профиля без смены журнала и очереди."""

    def setUp(self):
        super().setUp()
        self.v1 = self.cfg["versions"][0]
        self.v2 = version(self.v1, 2, 2, DAY2)
        sys.path.insert(0, str(ROOT / "tools" / "dairyplan_pilot"))
        import setup_core
        self.core = setup_core

    def connection(self, versions, binding=None):
        return self.core.ConnectionFile(binding or self.settings.binding, versions, TOKEN)

    def test_extend_preserves_journal_queue_and_binding(self):
        journal = self.open()
        self.append(frame())
        self.assertIsNone(cycle(journal, MockReceiver(self.settings.binding), NOW))
        queued = journal.high()
        self.assertTrue(queued)
        journal_bytes = self.settings.journal.read_bytes()
        profile = self.core.open_profile(self.config)
        updated = self.core.extend_calendar(profile, self.connection([self.v1, self.v2]))
        self.assertEqual([v["version"] for v in updated.config["versions"]], [1, 2])
        self.assertEqual(updated.config["receiver"], profile.config["receiver"])
        self.assertEqual(self.settings.journal.read_bytes(), journal_bytes, "Журнал не изменён")
        reopened = self.open()
        self.assertEqual(reopened.high(), queued, "Очередь сохранена")
        self.assertEqual(reopened.acknowledged(), journal.acknowledged())

    def test_extend_rejects_changed_history_binding_and_past_dates(self):
        # Обработанные сутки DAY лежат после начала первой версии: новая версия с DAY их пересекает.
        self.cfg["versions"][0]["from"] = "2026-12-26"
        self.persist()
        self.v2 = version(self.cfg["versions"][0], 2, 2, DAY2)
        journal = self.open()
        self.append(frame())
        self.assertIsNone(cycle(journal, MockReceiver(self.settings.binding), NOW))
        profile = self.core.open_profile(self.config)
        changed = copy.deepcopy(self.v1)
        changed["schedule"] = 9
        with self.assertRaisesRegex(self.core.ConfigError, "не изменяет историю"):
            self.core.extend_calendar(profile, self.connection([changed, self.v2]))
        with self.assertRaisesRegex(self.core.ConfigError, "другой базе или эпохе"):
            self.core.extend_calendar(profile, self.connection([self.v1, self.v2],
                                      binding={"dbId": "other", "epoch": "1"}))
        near = version(self.v1, 2, 2, DAY)
        with self.assertRaisesRegex(self.core.ConfigError, "обработанным календарём"):
            self.core.extend_calendar(profile, self.connection([self.v1, near]))
        self.assertEqual([v["version"] for v in self.core.open_profile(self.config).config["versions"]], [1])

    def test_extend_allows_days_read_offline_after_last_confirmation(self):
        journal = self.open()
        self.append(frame())
        confirmed = CalendarReceiver(self.settings.binding, versions=[self.v1])
        self.assertIsNone(cycle(journal, confirmed, NOW))
        self.assertEqual(journal.get("calendarConfirmed"), DAY)
        # Приёмник пропал: следующие сутки прочитаны по прежнему календарю.
        offline = CalendarReceiver(self.settings.binding, fail=(None, None), offline=True)
        self.append(frame_for(DAY2, 1))
        cycle(journal, offline, NOW2)
        queued = journal.high()
        self.core.extend_calendar(self.core.open_profile(self.config), self.connection([self.v1, self.v2]))
        self.settings = load(self.config)
        updated = self.open()
        self.assertEqual(updated.high(), queued, "Очередь сохранена")
        self.assertEqual([v["version"] for v in updated.settings.versions], [1, 2])
        self.assertTrue(updated.db.execute(
            "SELECT 1 FROM operations WHERE type='calendarOverlap'").fetchone())

    def test_extend_refuses_while_agent_is_running(self):
        journal = self.open()
        profile = self.core.open_profile(self.config)
        lock = self.settings.journal.with_name(self.settings.journal.name + ".lock")
        with exclusive(lock):
            with self.assertRaisesRegex(self.core.ConfigError, "ещё работает"):
                self.core.extend_calendar(profile, self.connection([self.v1, self.v2]))
        self.assertEqual(len(self.core.open_profile(self.config).config["versions"]), 1)
        self.assertEqual(journal.high(), 0)


class CalendarOutageTest(Fixture):
    """G2/G4: сбой связи и выключенный приём не теряют кадр и не скрывают начавшийся период."""

    def setUp(self):
        super().setUp()
        self.v1 = self.cfg["versions"][0]
        self.v2 = version(self.v1, 2, 2, DAY2)

    def cursor(self, journal):
        row = journal.db.execute("SELECT position FROM cursors WHERE input='combined'").fetchone()
        return row[0] if row else 0

    def test_known_future_period_blocks_after_start_without_link(self):
        for index, fail in enumerate(((None, None), (409, {"code": "dairyplan_disabled"}))):
            with self.subTest(fail=fail):
                self.file.write_bytes(b"")
                self.cfg["journal"] = "data/outage-%d.sqlite" % index
                self.cfg["versions"] = [self.v1]
                self.persist()
                journal = self.open()
                seen = CalendarReceiver(self.settings.binding, periods=periods_of([self.v1, self.v2]))
                self.assertIsNone(cycle(journal, seen, NOW))
                self.append(frame_for(DAY2, 2))
                lost = CalendarReceiver(self.settings.binding, fail=fail, offline=True)
                warning = cycle(journal, lost, NOW2)
                self.assertIn("Календарь приёмника обновился", warning)
                self.assertEqual(self.cursor(journal), 0, "Кадр новой версии остаётся в файле")
                self.cfg["versions"] = [self.v1, self.v2]
                self.persist()
                updated = self.open()
                cycle(updated, lost, NOW2)
                self.assertIsNone(updated.get("calendarMismatch"))
                self.assertTrue(any(e["payload"]["schedule"] == 2 for e in self.events(updated, "mses")))

    def test_server_farm_day_starts_period_before_local_clock(self):
        journal = self.open()
        receiver = CalendarReceiver(self.settings.binding, periods=periods_of([self.v1, self.v2]),
                                    fields={"farmDay": DAY2})
        self.append(frame())
        self.assertIn("Календарь приёмника обновился", cycle(journal, receiver, NOW))
        self.assertEqual(self.cursor(journal), 0)

    def test_report_only_when_receiver_supports_it(self):
        journal = self.open()
        silent = CalendarReceiver(self.settings.binding, versions=[self.v1])
        self.assertIsNone(cycle(journal, silent, NOW))
        self.assertEqual(silent.reports, [])
        supported = CalendarReceiver(self.settings.binding, versions=[self.v1],
                                     fields={"calendarReportSupported": True})
        self.assertIsNone(cycle(journal, supported, NOW))
        self.assertEqual(supported.reports, [{
            **self.settings.identity, "expectedDbId": self.settings.binding["dbId"],
            "expectedEpoch": self.settings.binding["epoch"], "agentCalendarVersion": 1,
            "agentCalendarHash": fingerprint([self.v1])}])
        self.assertEqual(set(supported.get_calls[-1][1]), set(self.settings.identity) | {
            "expectedDbId", "expectedEpoch"}, "Новых GET-параметров нет")

    def test_foreign_row_outside_its_period_stays_silent(self):
        journal = self.open()
        self.append(frame_for(DAY2, 2))
        self.assertIsNone(cycle(journal, CalendarReceiver(self.settings.binding, versions=[self.v1]), NOW2))
        later = version(self.v1, 2, 2, "2027-01-01")
        self.cfg["versions"] = [self.v1, later]
        self.persist()
        updated = self.open()
        cycle(updated, CalendarReceiver(self.settings.binding, versions=[self.v1, later]), NOW2)
        self.assertEqual(self.events(updated, "anomaly"), [])
        self.assertEqual(self.events(updated, "mses"), [])
        self.assertEqual(len(updated.get("unattributedRows")), 1)

    def test_unattributed_queue_keeps_newest_thousand(self):
        journal = self.open()
        agent = Agent(journal, NOW)
        base = reports.parse_snapshot(row(DAY, 2), "sessions", completed=True, fmt=self.settings.format).sessions[0]
        origin = {"input": "combined", "generation": 1, "start": 0, "end": 1, "sha256": "0" * 64}
        for number in range(1005):
            item = replace(base, total_milk=base.total_milk + number)
            agent.remember_unattributed(item, origin)
        items = journal.get("unattributedRows")
        self.assertEqual(len(items), 1000)
        self.assertTrue(journal.get("unattributedOverflow"))
        self.assertEqual(items[-1]["descriptor"],
                         row_descriptor(replace(base, total_milk=base.total_milk + 1004)))
        agent.remember_unattributed(replace(base, total_milk=base.total_milk + 1004), {**origin, "start": 5})
        self.assertEqual(len(journal.get("unattributedRows")), 1000, "Повтор строки не добавляется")


class BaseSlotTest(Fixture):
    """V15: дойка, напечатанная в BASE внутри окна, не объявляется пропущенной."""

    def run_slot(self, prior):
        # BASE снят после проверки 06:55, но внутри окна дойки 05:00-07:00.
        self.prepare_capture(at=DAY + "T06:56:00+07:00", prior=prior)
        journal = self.open()
        self.admit_capture(journal)
        self.capture_record("MARK", 1, DAY + "T07:45:00+07:00", prior)
        cycle(journal, MockReceiver(self.settings.binding), datetime.fromisoformat(DAY + "T07:46:00+07:00"))
        return journal

    def test_session_already_in_base_is_not_missing(self):
        journal = self.run_slot(session())
        self.assertEqual(self.events(journal, "missing"), [])
        self.assertEqual(journal.get("calendarPreObservation"), {"date": DAY, "slots": ["am"]})

    def test_empty_base_inside_window_still_reports_missing(self):
        journal = self.run_slot(b"")
        self.assertEqual(len(self.events(journal, "missing")), 1)


class CalendarReportHTTPTest(HTTPFixture):
    def test_server_sees_outdated_agent_and_manual_reason(self):
        journal = self.open()
        receiver = Receiver(self.settings)
        self.append(frame())
        self.assertIsNone(cycle(journal, receiver, NOW))
        self.assertIsNone(self.dp.status()["agentCalendar"])

        v2 = version(self.cfg["versions"][0], 2, 2, DAY2)
        info = self.dp.status()
        self.dp.post("config", {"expectedDbId": info["dbId"], "expectedEpoch": info["epoch"],
                                "expectedRev": info["rev"], "confirm": True, "author": "Оператор",
                                "reason": "Синтетический новый период", "config": v2})
        self.assertIsNone(cycle(journal, receiver, NOW), "Будущий период не останавливает чтение")
        self.assertEqual(self.dp.status()["agentCalendar"]["state"], "upcoming")

        self.clock.return_value = NOW2
        self.append(frame_for(DAY2, 2))
        manual = ManualRuns(journal, receiver)
        self.request_from_app()
        active = manual.claim(lambda: archive_head(journal))
        warning = cycle(journal, receiver, NOW2)
        self.assertIn("Календарь приёмника обновился", warning)
        counts = cycle_counts(journal, active["before"])
        manual.finish(active, counts, cycle_issue(warning, counts))
        run = self.dp.status()["manualRun"]
        self.assertEqual((run["status"], run["reasonCode"]), ("error", "calendar_outdated"))
        self.assertEqual(self.dp.status()["agentCalendar"]["state"], "required")

        self.cfg["versions"] = [self.cfg["versions"][0], v2]
        self.persist()
        updated = self.open()
        self.assertIsNone(cycle(updated, receiver, NOW2))
        self.assertIsNone(self.dp.status()["agentCalendar"])
        self.assertTrue(any(e["payload"].get("schedule") == 2 for e in self.events(updated, "mses")))


if __name__ == "__main__":
    unittest.main()
