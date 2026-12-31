"""Доработки 2.3.15: спорные архивные интервалы соседних дат (V16) и календарь агента второго ПК (V10).

Только синтетические данные и временные БД (в BB_THREAD_STORAGE, если он задан).
"""
import datetime as dt
import json
from pathlib import Path
import sys
import unittest

APP_TESTS = Path(__file__).resolve().parent
sys.path[:0] = [str(APP_TESTS), str(APP_TESTS.parent), str(APP_TESTS.parent.parent)]

import test_dp_status_2315 as status_fixture
from dairyplan_agent.journal import fingerprint
from srv import dairyplan as dp, dairyplan_rules as rules, db

D0, D1, D2 = '2030-01-17', '2030-01-18', '2030-01-19'
FUTURE = '2030-01-22'


class NightArchive(status_fixture.QuickBase):
    """Ночная дойка хозяйственных суток D0: сводка может начаться и в D0 23:59, и в D1 00:00."""

    def setUp(self):
        super().setUp()
        self.config.update(dayStart='04:00', slots=[dict(id='night', start='23:00', end='02:00'),
                                                     dict(id='am', start='06:00', end='07:00')])
        self.clock.return_value = dt.datetime.fromisoformat(D2 + 'T12:00:00+00:00')
        self.setup_profile(local_pc=False)

    def late(self, seq, kg=500, checked='00:45', **kw):
        return self.archive_mses(seq, kg, checked, start_hhmm=kw.pop('start', '23:59'),
                                 end_hhmm=kw.pop('end', '00:40'), end_day=D1, checked_day=D1, **kw)

    def early(self, seq, kg=505, checked='00:46', **kw):
        return self.archive_mses(seq, kg, checked, day=D1, start_hhmm=kw.pop('start', '00:00'),
                                 end_hhmm=kw.pop('end', '00:40'), **kw)

    def assert_clean(self, day, total):
        h = dp.history(day)
        self.assertEqual([(s['status'], s['issues']) for s in h['sessions']],
                         [('archive_only', [])] * len(h['sessions']))
        self.assertEqual(h['totalKg'], total)

    def assert_both_disputed(self, issue):
        for day, kg, other in ((D0, 500.0, D1), (D1, 505.0, D0)):
            h = dp.history(day)
            # Строка соседней даты в итог и список выбранных суток не попадает.
            self.assertEqual([s['kg'] for s in h['sessions']], [kg])
            self.assertEqual(h['sessions'][0]['status'], 'disputed')
            self.assertEqual(h['sessions'][0]['issues'], [issue])
            self.assertIsNone(h['totalKg'])
            self.assertEqual([r['date'] for r in h['sessions'][0]['conflictsWith']], [other])
            self.assertEqual(h['sessions'][0]['conflictsWith'][0]['kg'], 505.0 if kg == 500.0 else 500.0)


class TestV16AdjacentDates(NightArchive):
    def test_start_2359_and_0000_disputes_both_sides(self):
        self.late(1)
        self.early(2)
        self.assert_both_disputed('conflicting_interval')

    def test_arrival_order_does_not_matter(self):
        self.early(1)
        self.late(2)
        self.assert_both_disputed('conflicting_interval')

    def test_same_check_on_adjacent_dates_is_a_conflicting_closure(self):
        self.late(1, checked='00:45')
        self.early(2, checked='00:45')
        self.assert_both_disputed('conflicting_closure')

    def test_touching_boundary_is_not_a_conflict(self):
        self.late(1, checked='00:05', start='23:00', end='00:00')
        self.early(2, checked='00:45')
        self.assert_clean(D0, 500.0)
        self.assert_clean(D1, 505.0)

    def test_other_session_is_not_a_conflict(self):
        self.late(1, session=1)
        self.early(2, session=2)
        self.assert_clean(D0, 500.0)
        self.assert_clean(D1, 505.0)

    def test_same_clock_on_neighbour_days_is_not_a_conflict(self):
        for seq, day, kg in ((1, D0, 500), (2, D1, 505)):
            self.archive_mses(seq, kg, '06:55', day=day)
        self.assert_clean(D0, 500.0)
        self.assert_clean(D1, 505.0)

    def test_unrelated_session_of_the_day_stays_clean_but_total_waits(self):
        self.archive_mses(1, 300, '06:55', session=3)
        self.late(2)
        self.early(3)
        h = dp.history(D0)
        self.assertEqual({s['kg']: s['status'] for s in h['sessions']},
                         {300.0: 'archive_only', 500.0: 'disputed'})
        self.assertIsNone(h['totalKg'])


class CalendarBase(status_fixture.QuickBase):
    def setUp(self):
        super().setUp()
        self.setup_profile(local_pc=False)

    def add_period(self, day=FUTURE, schedule=2):
        cfg = dp.status()['config']
        self.manage('config', config=dict(cfg, version=cfg['version'] + 1, schedule=schedule, **{'from': day}))

    def pending(self):
        env = self.agent_env()
        return dp.pending_run({k: env[k] for k in ('expectedDbId', 'expectedEpoch') + rules.IDENTITY})

    def report(self, versions, **extra):
        return dp.post('agent/run', dict(self.agent_env(), agentCalendarVersion=versions[-1]['version'],
                                         agentCalendarHash=fingerprint(versions), **extra))

    def day(self, day):
        self.clock.return_value = dt.datetime.fromisoformat(day + 'T07:04:00+00:00')

    def rows(self, table):
        with db.db_tx() as con:
            return [tuple(r) for r in con.execute('SELECT * FROM ' + table)]


class TestV10ServerContract(CalendarBase):
    def test_periods_let_agent_keep_reading_current_day(self):
        old = dp.status()['configs']
        self.add_period()
        reply = self.pending()
        chain = dp.status()['configs']
        self.assertIs(reply['calendarReportSupported'], True)
        self.assertEqual(reply['farmDay'], D0)
        self.assertEqual(reply['calendarPeriods'],
                         [dict(version=n, **{'from': chain[n - 1]['from']}, hash=fingerprint(chain[:n]))
                          for n in (1, 2)])
        # Старый профиль: его цепочка остаётся префиксом, а новый период ещё не начался.
        self.assertEqual(reply['calendarPeriods'][len(old) - 1]['hash'], fingerprint(old))
        self.assertGreater(reply['calendarPeriods'][len(old)]['from'], reply['farmDay'])
        # Прежние поля по-прежнему описывают весь список, настроек и ключей в ответе нет.
        self.assertEqual((reply['calendarVersion'], reply['calendarHash']), (2, fingerprint(chain)))
        raw = rules.encode(reply)
        for hidden in ('"config"', '"configs"', '"mappings"', 'agentToken', 'adminToken'):
            self.assertNotIn(hidden, raw)
        self.day(FUTURE)
        self.assertEqual(self.pending()['farmDay'], FUTURE)

    def test_later_connection_export_carries_full_chain_without_rewriting_history(self):
        first = self.session.request('connection', self.controls())
        stored = self.rows('dp_config')
        self.add_period()
        later = self.session.request('connection', self.controls())
        self.assertEqual([c['version'] for c in later['versions']], [1, 2])
        self.assertEqual(rules.encode(later['versions'][:1]), rules.encode(first['versions']))
        self.assertEqual(self.rows('dp_config')[:1], stored)
        self.assertEqual(later['agentToken'], first['agentToken'])
        self.assertNotIn('adminToken', later)

    def test_reported_old_profile_is_visible_until_matching_report(self):
        old = dp.status()['configs']
        self.assertEqual(self.report(old)['status'], None)
        self.assertIsNone(dp.status()['agentCalendar'])
        self.add_period()
        before = dp.status()
        self.assertEqual(before['agentCalendar'],
                         dict(state='upcoming', agentVersion=1, version=2, **{'from': FUTURE}))
        # Повтор того же отчёта не меняет ревизию. Отчёт не считается сигналом связи и не меняет историю.
        events, configs = self.rows('dp_event'), self.rows('dp_config')
        self.report(old)
        after = dp.status()
        self.assertEqual((after['rev'], after['lastSeen'], after['highSeq']),
                         (before['rev'], before['lastSeen'], before['highSeq']))
        self.day(FUTURE)
        self.assertEqual(dp.status()['agentCalendar']['state'], 'required')
        self.assertEqual(dp.days()['agentCalendar']['state'], 'required')
        self.report(dp.status()['configs'])
        self.assertIsNone(dp.status()['agentCalendar'])
        self.assertEqual((self.rows('dp_event'), self.rows('dp_config')), (events, configs))

    def test_foreign_calendar_is_a_mismatch(self):
        cfg = dp.status()['configs']
        self.report([dict(cfg[0], schedule=9)])
        self.assertEqual(dp.status()['agentCalendar'],
                         dict(state='mismatch', agentVersion=1, version=1, **{'from': None}))
        self.report(cfg + [dict(cfg[0], version=2)])
        self.assertEqual(dp.status()['agentCalendar']['state'], 'mismatch')

    def test_report_while_off_is_accepted_and_does_not_enable_reception(self):
        old = dp.status()['configs']
        self.add_period()
        self.manage('mode', mode='off')
        self.assertTrue(self.report(old)['ok'])
        state = dp.status()
        self.assertEqual((state['mode'], state['paused'], state['agentCalendar']['state']),
                         ('off', False, 'upcoming'))

    def test_report_is_strictly_bound_and_typed(self):
        versions = dp.status()['configs']
        rev = dp.status()['rev']
        for extra, code in ((dict(sourceEpoch='other'), 'source_mismatch'),
                            (dict(expectedEpoch='999'), 'database_changed'),
                            (dict(runId='a'), 'invalid'),
                            (dict(agentCalendarHash='x' * 64), 'invalid'),
                            (dict(agentCalendarVersion='1'), 'invalid')):
            body = dict(self.agent_env(), agentCalendarVersion=1, agentCalendarHash=fingerprint(versions))
            body.update(extra)
            with self.assertRaises(rules.Error) as caught:
                dp.post('agent/run', body)
            self.assertEqual(caught.exception.code, code, extra)
        self.assertEqual(dp.status()['rev'], rev)

    def test_manual_run_shows_calendar_reason(self):
        run = dp.post('run', {})['manualRun']
        env = self.agent_env()
        dp.post('agent/run', dict(env, runId=run['runId'], status='running'))
        done = dp.post('agent/run', dict(env, runId=run['runId'], status='error', newEvents=0, delivered=0,
                                         reasonCode='calendar_outdated'))['manualRun']
        self.assertEqual(done['reasonCode'], 'calendar_outdated')
        self.assertIn('Обновите профиль агента', done['message'])
        self.assertEqual(dp.status()['manualRun'], done)


class TestV10LocalAgentProfile(status_fixture.QuickBase):
    def test_embedded_agent_is_never_asked_to_update_profile(self):
        self.setup_profile(local_pc=True)
        versions = dp.status()['configs']
        env = self.agent_env()
        dp.post('agent/run', dict(env, agentCalendarVersion=1,
                                  agentCalendarHash=fingerprint([dict(versions[0], schedule=9)])))
        self.assertIsNone(dp.status()['agentCalendar'])


if __name__ == '__main__':
    unittest.main()
