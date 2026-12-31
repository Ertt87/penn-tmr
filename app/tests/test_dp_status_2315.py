"""Регрессионные тесты DairyPlan 2.3.15 (V10, V13, V16, V17, V24) на синтетических данных."""
import contextlib
import copy
import datetime as dt
import os
from pathlib import Path
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import urllib.parse

APP_TESTS = Path(__file__).resolve().parent
APP_ROOT = APP_TESTS.parent
REPO_ROOT = APP_ROOT.parent
sys.path[:0] = [str(APP_TESTS), str(APP_ROOT), str(REPO_ROOT)]

import test_dairyplan_server as srv_fixture
from dairyplan_agent.journal import fingerprint as agent_fingerprint
from srv import (
    dairyplan as dp,
    dairyplan_desktop as desk,
    dairyplan_local_agent as local,
    dairyplan_quick as quick,
    dairyplan_rules as rules,
    db,
    state,
)

DAY = '2030-01-17'
NEXT_DAY = '2030-01-18'
FUTURE_DAY = '2030-01-20'


def _temp_parent():
    storage = os.environ.get('BB_THREAD_STORAGE')
    if storage and Path(storage).is_dir():
        return storage
    return None


class QuickBase(unittest.TestCase):
    """Синтетический локальный/удалённый быстрый профиль во временной директории."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(dir=_temp_parent())
        self.root = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        self.enterContext(patch.dict(os.environ, {
            'TMR_LOCAL_ONLY': '1',
            'TMR_DATA_DIR': str(self.root),
            'TMR_CONFIG_PATH': str(self.root / 'empty.json'),
            'TMR_NO_UPDATE_CHECK': '1',
            'TMR_QUIET': '1',
        }))
        self.enterContext(patch.multiple(
            state, DATA=str(self.root), DB_PATH=str(self.root / 'tmr.sqlite'),
            CONFIG={}, CONFIG_ERROR=None,
        ))
        db.init_db()
        db.push([dict(id='settings', kind='settings',
                      data=dict(groups=['A'], groupKeys={'A': 'new:1'}))])
        self.fixed = dt.datetime.fromisoformat(DAY + 'T07:04:00+00:00')
        self.clock = self.enterContext(patch.object(dp, 'now', return_value=self.fixed))
        self._vault = {}
        self.enterContext(patch.object(desk, 'protect', side_effect=self._protect))
        self.enterContext(patch.object(desk, 'prompt', return_value=''))
        self.enterContext(patch.object(quick, '_preview', return_value={'schedules': [1], 'dates': [DAY]}))
        def fake_start(**kwargs):
            ev = threading.Event()
            return SimpleNamespace(
                is_alive=lambda: not ev.is_set(),
                stop=ev,
                join=lambda timeout=None: None,
            )

        self.start_mock = self.enterContext(patch.object(local, 'start', side_effect=fake_start))
        self.session = quick.Session(18091, threading.Event())
        self.session._monitor = lambda: None
        self.config = {
            'from': DAY, 'offset': '+00:00', 'dayStart': '00:00', 'schedule': 1,
            'slots': [dict(id='am', start='06:00', end='07:00')],
            'mappings': [dict(group=1, name='A')],
        }

    def _protect(self, data, *, decrypt=False):
        if decrypt:
            return self._vault[data]
        ref = os.urandom(16)
        self._vault[ref] = data
        return ref

    def controls(self):
        info = self.session.request('info', {})
        return dict(expectedDbId=info['dbId'], expectedEpoch=info['epoch'], confirm=True)

    def setup_profile(self, *, local_pc=False):
        extra = dict(combinedPath=str(self.root / 'Combined.tsv')) if local_pc else {}
        return self.session.request('setup', dict(
            **self.controls(), expectedRev=dp.status()['rev'],
            author='Tester', config=self.config, **extra))

    def manage(self, op, **fields):
        return self.session.request('key', dict(operation=op, body=dict(
            **self.controls(), expectedRev=dp.status()['rev'],
            author='Tester', reason='Synthetic test', **fields)))

    def agent_env(self):
        bound = self.controls()
        bound.pop('confirm')
        cfg = dp.status()['config']
        return {**bound, **{k: cfg[k] for k in rules.IDENTITY}}

    def archive_mses(self, seq, kg, checked_hhmm, *, day=DAY, start_hhmm='06:05', end_hhmm='06:40',
                     schedule=1, session=2, end_day=None, checked_day=None):
        cfg = dp.status()['config']
        bound = self.controls()
        bound.pop('confirm')
        payload = dict(
            date=day, schedule=schedule, session=session,
            start=day + 'T' + start_hhmm + ':00+00:00',
            end=(end_day or day) + 'T' + end_hhmm + ':00+00:00',
            checked=(checked_day or day) + 'T' + checked_hhmm + ':00+00:00',
            total=str(kg), unit='kg', numMkTotal=35,
        )
        event = {**{k: cfg[k] for k in rules.IDENTITY}, 'schema': 1, 'configVersion': 1,
                 'seq': seq, 'type': 'archive_mses', 'payload': payload}
        return dp.post('import', dict(**bound, event=event, hash=rules.digest(event)))

    def archive_group(self, seq, group, kg, first_hhmm, last_hhmm, *, day=DAY, first_day=None, last_day=None):
        cfg = dp.status()['config']
        bound = self.controls()
        bound.pop('confirm')
        payload = dict(
            date=last_day or day, group=group, mass=str(kg), unit='kg', count=5,
            first=(first_day or day) + 'T' + first_hhmm + ':00+00:00',
            last=(last_day or day) + 'T' + last_hhmm + ':00+00:00',
        )
        event = {**{k: cfg[k] for k in rules.IDENTITY}, 'schema': 1, 'configVersion': 1,
                 'seq': seq, 'type': 'archive_group', 'payload': payload}
        return dp.post('import', dict(**bound, event=event, hash=rules.digest(event)))


class TestV10CalendarContract(srv_fixture.Fixture):
    """V10: calendarVersion и calendarHash в защищённом GET /api/dairyplan/agent/run."""
    http = srv_fixture.TestHttp.http
    start_server = srv_fixture.TestHttp.start_server

    def test_agent_run_returns_calendar_version_and_canonical_hash_over_http(self):
        from srv.http_api import Handler, Server

        self.setup_plan()
        self.agent = {'Authorization': 'Bearer ' + srv_fixture.AGENT}
        self.admin = {'X-DairyPlan-Admin': srv_fixture.ADMIN}
        self.port = self.start_server(Server(('127.0.0.1', 0), Handler))
        binding = dict(self.binding, **srv_fixture.IDENTITY)
        path = 'agent/run?' + urllib.parse.urlencode(binding)

        # Защищённый маршрут: без ключа, с админ-ключом или из браузера — отказ.
        self.http(path, expected=403)
        self.http(path, auth=self.admin, expected=403)
        self.http(path, auth=dict(self.agent, Origin='http://127.0.0.1'), expected=403)

        # Без активной заявки: ok=True + calendarVersion=1 + calendarHash == fingerprint(configs).
        reply1 = self.http(path, auth=self.agent)
        configs1 = dp.status()['configs']
        self.assertTrue(reply1['ok'])
        self.assertIsNone(reply1['manualRun'])
        self.assertEqual(reply1['calendarVersion'], 1)
        self.assertIs(type(reply1['calendarVersion']), int)
        self.assertEqual(reply1['calendarHash'], rules.digest(configs1))
        self.assertEqual(reply1['calendarHash'], agent_fingerprint(configs1))
        self.assertEqual(len(reply1['calendarHash']), 64)
        self.assertNotIn('config', reply1)
        self.assertNotIn('configs', reply1)
        raw = rules.encode(reply1)
        self.assertNotIn(srv_fixture.AGENT, raw)
        self.assertNotIn(srv_fixture.ADMIN, raw)

        # Регистрация будущего периода обновляет calendarVersion (последний зарегистрированный) и calendarHash.
        cfg2 = dict(configs1[0], version=2, schedule=2, **{'from': FUTURE_DAY})
        self.manage('config', config=cfg2)
        configs2 = dp.status()['configs']
        run = self.http('run', {})
        reply2 = self.http(path, auth=self.agent)
        self.assertEqual(reply2, run)
        self.assertEqual(reply2['calendarVersion'], 2)
        self.assertEqual(reply2['calendarHash'], rules.digest(configs2))
        self.assertEqual(reply2['calendarHash'], agent_fingerprint(configs2))
        self.assertNotEqual(reply2['calendarHash'], reply1['calendarHash'])
        self.assertNotIn('config', reply2)
        self.assertNotIn('configs', reply2)

        # При выключенном приёме защищённый маршрут по-прежнему возвращает 409.
        self.manage('mode', mode='off')
        self.http(path, auth=self.agent, expected=409)


class TestV13RemotePassiveCombined(QuickBase):
    """V13: удалённый быстрый профиль без proved history не зацикливает сверку, но сохраняет защиты."""

    def test_remote_passive_combined_fresh_contact_no_loop_and_real_timeout_requires_reconcile(self):
        self.setup_profile(local_pc=False)
        env = self.agent_env()

        dp.post('heartbeat', {**env, 'highSeq': 0, 'observedThrough': None})
        st1 = dp.status(local=True)
        self.assertFalse(st1['needsReview'])
        self.assertTrue(st1['historyUnavailable'])
        self.assertFalse(st1['fresh'])
        self.assertTrue(st1['contactFresh'])
        self.assertFalse(st1['localAgent'])
        self.assertFalse(st1['allowLive'])
        self.assertIsNone(st1['reason'])

        # После явной сверки и нового свежего сигнала через 3 с — сверка не возвращается.
        self.manage('reconcile', highSeq=0, confirmedBy='Auditor', archiveHash=st1['archiveHash'])
        self.clock.return_value = self.fixed + dt.timedelta(seconds=3)
        dp.post('heartbeat', {**env, 'highSeq': 0, 'observedThrough': None})
        st2 = dp.status(local=True)
        self.assertFalse(st2['needsReview'])
        self.assertTrue(st2['historyUnavailable'])
        self.assertFalse(st2['fresh'])
        self.assertTrue(st2['contactFresh'])
        self.assertFalse(st2['localAgent'])

        # Реальный разрыв связи (> staleSeconds=300) обязательно переводит в review.
        self.clock.return_value = self.fixed + dt.timedelta(seconds=304)
        st_lost = dp.status(local=True)
        self.assertTrue(st_lost['needsReview'])
        self.assertEqual(st_lost['reason'], 'stale')
        self.assertEqual(st_lost['reviewReason'], 'stale')
        self.assertFalse(st_lost['contactFresh'])
        self.assertFalse(st_lost['fresh'])

        # Возврат связи сам по себе НЕ снимает review — требуется ручное подтверждение сверки.
        self.clock.return_value = self.fixed + dt.timedelta(seconds=307)
        dp.post('heartbeat', {**env, 'highSeq': 0, 'observedThrough': None})
        st_back = dp.status(local=True)
        self.assertTrue(st_back['needsReview'])
        self.assertEqual(st_back['reason'], 'stale')
        self.assertEqual(st_back['reviewReason'], 'stale')
        self.assertTrue(st_back['contactFresh'])
        self.assertFalse(st_back['fresh'])

        # После ручной сверки со вторым сотрудником свежий сигнал работает штатно.
        self.manage('reconcile', highSeq=0, confirmedBy='Auditor', archiveHash=st_back['archiveHash'])
        self.clock.return_value = self.fixed + dt.timedelta(seconds=310)
        dp.post('heartbeat', {**env, 'highSeq': 0, 'observedThrough': None})
        st_ok = dp.status(local=True)
        self.assertFalse(st_ok['needsReview'])
        self.assertTrue(st_ok['contactFresh'])
        self.assertFalse(st_ok['fresh'])

        # Рабочий режим и автоматическое начисление закрыты.
        with self.assertRaises(rules.Error):
            self.manage('mode', mode='live', sourceVerified=True, confirmedBy='Auditor')

    def test_remote_quick_dropping_proved_history_triggers_review(self):
        self.setup_profile(local_pc=False)
        env = self.agent_env()

        # Агент сначала передал доказанную историю Check.
        dp.post('heartbeat', {**env, 'highSeq': 0, 'observedThrough': DAY + 'T07:03:00+00:00'})
        st1 = dp.status(local=True)
        self.assertTrue(st1['fresh'])
        self.assertTrue(st1['contactFresh'])
        self.assertFalse(st1['historyUnavailable'])
        self.assertFalse(st1['needsReview'])

        # Потеря доказанной истории (observedThrough -> None) ОБЯЗАНА потребовать сверку.
        self.clock.return_value = self.fixed + dt.timedelta(seconds=5)
        dp.post('heartbeat', {**env, 'highSeq': 0, 'observedThrough': None})
        st2 = dp.status(local=True)
        self.assertTrue(st2['needsReview'])
        self.assertEqual(st2['reason'], 'stale')
        self.assertFalse(st2['fresh'])

    def test_local_quick_marks_local_agent_true(self):
        self.setup_profile(local_pc=True)
        env = self.agent_env()
        dp.post('heartbeat', {**env, 'highSeq': 0, 'observedThrough': None})
        st = dp.status(local=True)
        self.assertTrue(st['localAgent'])
        self.assertTrue(st['historyUnavailable'])
        self.assertTrue(st['contactFresh'])
        self.assertFalse(st['fresh'])
        self.assertFalse(st['needsReview'])


class TestV13PilotProtectionPreserved(srv_fixture.Fixture):
    """V13: для пилота/ручного config.json защита доказуемой истории не ослаблена."""

    def test_pilot_unverified_heartbeat_still_requires_review(self):
        self.setup_plan()
        self.heartbeat(observedThrough=None)
        st = dp.status(local=True)
        self.assertFalse(st['historyUnavailable'])
        self.assertTrue(st['needsReview'])
        self.assertEqual(st['reason'], 'stale')
        self.assertTrue(st['contactFresh'])
        self.assertFalse(st['fresh'])


class TestV16ArchiveConflictsAndDelivery(QuickBase):
    """V16: дубли интервала с другим Check и предупреждение о неполной доставке."""

    def test_duplicate_interval_different_check_disputes_both_and_clears_total(self):
        self.setup_profile(local_pc=False)
        r1 = self.archive_mses(1, 500, '06:55')['result']
        r2 = self.archive_mses(2, 505, '06:56')['result']
        self.archive_group(3, 1, 500, '06:10', '06:35')
        self.assertEqual([r1, r2], ['archive_only', 'archive_only'])

        h = dp.history(DAY)
        self.assertIsNone(h['totalKg'])
        self.assertEqual(len(h['sessions']), 2)
        self.assertEqual([s['kg'] for s in h['sessions']], [500.0, 505.0])
        self.assertEqual([s['status'] for s in h['sessions']], ['disputed', 'disputed'])
        for s in h['sessions']:
            self.assertIn('conflicting_interval', s['issues'])
        # Групповая строка попадает в оба дублирующих окна — неоднозначна и не суммируется.
        self.assertEqual(h['groups']['windows'], [])
        self.assertEqual(h['groups']['unmatched'][0]['reason'], 'group_time_ambiguous')
        self.assertFalse(h['deliveryIncomplete'])
        self.assertEqual(h['deliveryIssues'], [])

    def test_overlapping_interval_same_schedule_and_session_disputed(self):
        self.setup_profile(local_pc=False)
        self.archive_mses(1, 500, '06:55', start_hhmm='06:05', end_hhmm='06:40')
        self.archive_mses(2, 505, '06:56', start_hhmm='06:30', end_hhmm='06:50')
        h = dp.history(DAY)
        self.assertIsNone(h['totalKg'])
        self.assertTrue(all('conflicting_interval' in s['issues'] for s in h['sessions']))

    def test_disjoint_repeated_sessions_and_overnight_groups_preserved(self):
        self.setup_profile(local_pc=False)
        # Штатные непересекающиеся сеансы того же расписания и номера сеанса + ночной переход.
        self.archive_mses(1, 200, '06:55', start_hhmm='06:05', end_hhmm='06:40', schedule=1, session=2)
        self.archive_mses(2, 150, '07:35', start_hhmm='06:40', end_hhmm='07:20', schedule=1, session=2)
        self.archive_mses(3, 100, '00:55', day=DAY, start_hhmm='23:30', end_hhmm='00:40',
                          end_day=NEXT_DAY, checked_day=NEXT_DAY, schedule=1, session=2)
        self.archive_mses(4, 300, '06:55', day=NEXT_DAY, start_hhmm='06:05', end_hhmm='06:40', schedule=1, session=2)
        self.archive_group(5, 1, 100, '23:35', '00:35', day=NEXT_DAY, first_day=DAY, last_day=NEXT_DAY)

        h1 = dp.history(DAY)
        self.assertEqual(h1['totalKg'], 450.0)
        self.assertFalse(any('conflicting_interval' in s['issues'] for s in h1['sessions']))
        self.assertEqual(h1['groups']['windows'][0]['rows'][0]['date'], NEXT_DAY)

        h2 = dp.history(NEXT_DAY)
        self.assertEqual(h2['totalKg'], 300.0)
        self.assertFalse(any('conflicting_interval' in s['issues'] for s in h2['sessions']))
        self.assertIsNone(h2['groups'])

    def test_archive_warns_about_incomplete_delivery_states(self):
        self.setup_profile(local_pc=False)
        env = self.agent_env()
        self.archive_mses(1, 500, '06:55')
        self.assertFalse(dp.history(DAY)['deliveryIncomplete'])

        # 1. sequence_gap (агент объявил highSeq=3, но доставлен только seq=1).
        dp.post('heartbeat', {**env, 'highSeq': 3, 'observedThrough': None})
        h_gap = dp.history(DAY)
        self.assertTrue(h_gap['deliveryIncomplete'])
        self.assertIn('sequence_gap', h_gap['deliveryIssues'])
        self.assertEqual((h_gap['contiguousSeq'], h_gap['highSeq']), (1, 3))

        # 2. Активная заявка обмена (queued -> running).
        run = dp.post('run', {})
        h_active = dp.history(DAY)
        self.assertTrue(h_active['deliveryIncomplete'])
        self.assertIn('delivery_in_progress', h_active['deliveryIssues'])

        # 3. Заявка завершилась с delivery_incomplete.
        dp.post('agent/run', {**env, 'runId': run['runId'], 'status': 'running'})
        dp.post('agent/run', {**env, 'runId': run['runId'], 'status': 'error',
                              'newEvents': 2, 'delivered': 0, 'reasonCode': 'delivery_incomplete'})
        h_err = dp.history(DAY)
        self.assertTrue(h_err['deliveryIncomplete'])
        self.assertIn('delivery_incomplete', h_err['deliveryIssues'])


class TestV17CalendarPreservesOffMode(QuickBase):
    """V17: новый будущий период сохраняет off и не запускает приём сам."""

    def test_remote_off_stays_off_after_future_period_registration(self):
        self.setup_profile(local_pc=False)
        cfg = dp.status()['config']
        self.manage('mode', mode='off')
        self.assertEqual(dp.status()['mode'], 'off')

        cfg2 = {**copy.deepcopy(cfg), 'from': FUTURE_DAY, 'version': 2, 'schedule': 2}
        self.manage('config', config=cfg2)
        after = dp.status()
        self.assertEqual(after['mode'], 'off')
        self.assertEqual(after['config']['version'], 2)

        # Пока владелец явно не включил сверку, маршруты агента остаются закрыты.
        env = self.agent_env()
        with self.assertRaises(rules.Error) as err:
            dp.pending_run(env)
        self.assertEqual(err.exception.code, 'dairyplan_disabled')

        # Явное включение сверки переводит режим в shadow с версией 2.
        self.manage('mode', mode='shadow')
        self.assertEqual(dp.status()['mode'], 'shadow')
        self.assertEqual(dp.pending_run(env)['calendarVersion'], 2)

    def test_local_off_does_not_restart_worker_on_future_period(self):
        self.setup_profile(local_pc=True)
        self.assertEqual(self.start_mock.call_count, 1)
        self.manage('mode', mode='off')
        self.assertEqual(dp.status()['mode'], 'off')

        cfg = dp.status()['config']
        cfg2 = {**copy.deepcopy(cfg), 'from': FUTURE_DAY, 'version': 2, 'schedule': 2}
        with patch.object(local, 'local_journal') as lj:
            lj.return_value.__enter__.return_value = SimpleNamespace(
                db=SimpleNamespace(execute=lambda *a: None, commit=lambda: None),
                check_versions=lambda *a: None,
            )
            self.manage('config', config=cfg2)

        self.assertEqual(dp.status()['mode'], 'off')
        # Встроенный агент не перезапустился при сохранении периода в режиме off.
        self.assertEqual(self.start_mock.call_count, 1)


class TestV17LiveToShadowProtected(srv_fixture.Fixture):
    """V17: защитный переход live -> shadow при новом периоде сохранён."""

    def test_live_drops_to_shadow_and_off_stays_off(self):
        self.setup_plan()
        self.intake()
        self.pair()
        self.manage('heads', date=DAY, groupId='g1', heads=5, sameCoverage=True)
        self.live()
        self.assertEqual(dp.status()['mode'], 'live')

        cfg = dp.status()['config']
        cfg2 = dict(cfg, version=2, schedule=2, **{'from': FUTURE_DAY})
        self.manage('config', config=cfg2)
        self.assertEqual(dp.status()['mode'], 'shadow')

        self.manage('mode', mode='off')
        cfg3 = dict(cfg2, version=3, schedule=3, **{'from': '2030-01-25'})
        self.manage('config', config=cfg3)
        self.assertEqual(dp.status()['mode'], 'off')


class TestV24HeadsExplanationAndGuards(QuickBase):
    """V24: объяснение сброса подтверждения поголовья без переноса на другие строки."""

    def test_comment_edit_and_row_replacement_explain_invalidation_without_transfer(self):
        self.setup_profile(local_pc=False)
        row = dict(id='row-1', author='op', kind='intake',
                   data=dict(date=DAY, group='A', heads=50, fed=1500, dm=50, ref=15, milk=20),
                   updatedAt=DAY + 'T06:00:01Z')
        db.push([row])
        gid = dp.status()['config']['mappings'][0]['groupId']
        self.manage('heads', date=DAY, groupId=gid, heads=50, sameCoverage=True)

        before = dp.days(DAY, DAY)['days'][0]
        self.assertEqual(before['heads'], 50)
        self.assertIsNone(before['headsInvalidated'])
        self.assertEqual(before['manualMilk'], 20)

        # Правка значимого поля (раздача): подтверждение снято (защита сохранена), ручной надой цел, причина явная.
        row.update(rev=before['intakeRev'], updatedAt=DAY + 'T12:00:00Z')
        row['data'] = dict(row['data'], fed=1600)
        db.push([row])
        after_edit = dp.days(DAY, DAY)['days'][0]
        self.assertIsNone(after_edit['heads'])
        self.assertEqual(after_edit['headsInvalidated'], 'intake_revised')
        self.assertEqual(after_edit['manualMilk'], 20)
        self.assertIsNone(after_edit['autoMilk'])

        # Повторное подтверждение снимает предупреждение.
        self.manage('heads', date=DAY, groupId=gid, heads=50, sameCoverage=True)
        reconfirmed = dp.days(DAY, DAY)['days'][0]
        self.assertEqual(reconfirmed['heads'], 50)
        self.assertIsNone(reconfirmed['headsInvalidated'])

        # Удаление и новая строка на ту же дату и группу: подтверждение НЕ переносится.
        db.push([dict(row, rev=reconfirmed['intakeRev'], deleted=True, deleteOpId='del-1')])
        row2 = dict(id='row-2', author='op', kind='intake',
                    data=dict(date=DAY, group='A', heads=50, fed=1500, dm=50, ref=15, milk=20),
                    updatedAt=DAY + 'T13:00:00Z')
        db.push([row2])
        replaced = dp.days(DAY, DAY)['days'][0]
        self.assertIsNone(replaced['heads'])
        self.assertEqual(replaced['headsInvalidated'], 'intake_replaced')


if __name__ == '__main__':
    unittest.main()
