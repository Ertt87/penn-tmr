"""V15 (2.3.15): интервалы до допуска не объявляются пропущенными."""

import unittest
from datetime import datetime

from dairyplan_agent.__main__ import cycle
from dairyplan_agent.tests.test_agent import DAY, NOW, Fixture, MockReceiver, frame, session


def at(clock):
    return datetime.fromisoformat(DAY + "T" + clock + "+07:00")


class PreObservationTest(Fixture):
    def admit_at(self, clock, prior=b""):
        self.prepare_capture(at=DAY + "T" + clock + "+07:00", prior=prior)
        journal = self.open()
        self.admit_capture(journal, now=at(clock))
        return journal

    def operations(self, journal, kind):
        return [row[0] for row in journal.db.execute(
            "SELECT data FROM operations WHERE type=? ORDER BY id", (kind,))]

    def test_admission_after_window_with_known_mses_does_not_claim_missing(self):
        # Допуск в 10:00: утренняя MSes 06:55 заведомо есть в снимке BASE.
        journal = self.admit_at("10:00:00", prior=session())
        receiver = MockReceiver(self.settings.binding)
        self.assertIsNone(cycle(journal, receiver, at("10:00:00")))
        self.assertEqual(self.events(journal, "missing"), [])
        self.assertEqual(self.events(journal, "mses"), [], "Молоко до допуска не зачитывается")
        self.assertEqual(self.events(journal, "groups"), [])
        self.assertEqual(len(journal.get("baselineRows")), 1)
        records = self.operations(journal, "calendarPreObservation")
        self.assertTrue(records, "Пропуск до наблюдения фиксируется локально")
        self.assertIn('"am"', records[0])
        self.assertEqual(journal.get("baseline"), DAY + "T10:00:00+07:00")

    def test_admission_before_window_observes_normally(self):
        journal = self.admit_at("04:30:00")
        receiver = MockReceiver(self.settings.binding)
        self.emit_check(raw=frame(), snapshot=session())
        self.assertIsNone(cycle(journal, receiver, NOW))
        groups = self.events(journal, "groups")
        self.assertEqual(len(groups), 1)
        self.assertTrue(groups[0]["payload"]["verified"])
        self.assertEqual(self.events(journal, "missing"), [])
        # После срока окна проверенный срез по-прежнему закрывает интервал без missing.
        self.capture_record("MARK", 2, DAY + "T08:00:00+07:00", session())
        self.assertIsNone(cycle(journal, receiver, at("08:00:00")))
        self.assertEqual(self.events(journal, "missing"), [])

    def test_admission_inside_window_observes_normally(self):
        journal = self.admit_at("06:30:00")
        receiver = MockReceiver(self.settings.binding)
        self.emit_check(raw=frame(), snapshot=session())
        self.assertIsNone(cycle(journal, receiver, NOW))
        groups = self.events(journal, "groups")
        self.assertEqual(len(groups), 1)
        self.assertTrue(groups[0]["payload"]["verified"])
        self.assertEqual(self.events(journal, "missing"), [])

    def test_missed_window_after_admission_still_requires_review(self):
        journal = self.admit_at("04:30:00")
        receiver = MockReceiver(self.settings.binding)
        self.capture_record("MARK", 1, DAY + "T08:00:00+07:00", b"")
        self.assertIsNone(cycle(journal, receiver, at("08:00:00")))
        missing = self.events(journal, "missing")
        self.assertEqual(len(missing), 1, "Защита от реального пропуска после допуска сохранена")
        self.assertEqual(missing[0]["payload"]["reason"],
                         "В подтверждённой истории отсутствует ожидаемая MSes.")
        self.assertEqual(missing[0]["payload"]["slot"], "am")
        self.assertEqual(self.operations(journal, "calendarPreObservation"), [])

    def test_pre_observation_record_is_not_rewritten_every_cycle(self):
        journal = self.admit_at("10:00:00", prior=session())
        receiver = MockReceiver(self.settings.binding)
        now = at("10:00:00")
        for _ in range(100):
            cycle(journal, receiver, now)
        count = journal.db.execute(
            "SELECT COUNT(*) FROM operations WHERE type='calendarPreObservation'").fetchone()[0]
        self.assertEqual(count, 1, "Запись о пропуске до наблюдения пишется один раз на сутки")
        self.assertEqual(self.events(journal, "missing"), [])

    def test_pre_observation_skip_does_not_cancel_later_days(self):
        journal = self.admit_at("10:00:00", prior=session())
        receiver = MockReceiver(self.settings.binding)
        self.assertIsNone(cycle(journal, receiver, at("10:00:00")))
        # Ночной интервал тех же суток ещё не наступил: календарь не перескакивает его.
        self.assertIsNone(journal.get("calendarDay"))
        self.assertEqual(self.events(journal, "missing"), [])


if __name__ == "__main__":
    unittest.main()
