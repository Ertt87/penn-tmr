"""Порядок чтения Combined.tsv при локальных действиях мастера."""
import json
import os
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import call, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_dairyplan_server as fixture
from test_dairyplan_server import DAY, db, dp, rules, state
from srv import dairyplan_desktop as desktop, dairyplan_local_agent as agent, dairyplan_quick as quick
from srv import dairyplan_store as store


REPORT = (
    b' BEGIN \t 20300117 \t 06:56 \r\n'
    b' G\t 1\t 150,00\t 8\t 20300117 \t 06:10 \t 06:35 \t Kg\r\n'
    b' S\t 20300117 \t 06:55 \t 20300117 \t 06:05 \t 06:40 \t 1\t 2\t 150,00\t 8\t 0\t Kg\r\n'
    b' ROWS\t 1\t 1\r\n $ \r\n'
)


class TestLocalConsent(fixture.Fixture):
    def setUp(self):
        super().setUp()
        self.config = self.root / 'config.json'
        self.enterContext(patch.dict(os.environ, TMR_CONFIG_PATH=str(self.config)))
        self.enterContext(patch.object(state, 'CONFIG_ERROR', None))
        state.CONFIG.clear()
        db.push([dict(id='settings', kind='settings', data=dict(groups=['Дойные', 'Вторая']))])
        self.control = dict(self.binding, confirm=True)
        config = {key: fixture.CONFIG[key] for key in ('from', 'offset', 'dayStart', 'schedule', 'slots')}
        config['mappings'] = [dict(group=1, name='Дойные'), dict(group=2, name='Вторая')]
        self.setup = dict(self.control, author='Оператор', expectedRev=dp.status()['rev'], config=config)
        self.session = quick.Session(12345, threading.Event())
        self.path = str(self.root / 'Ручной путь' / 'Combined.tsv')
        self.picked_path = str(self.root / 'Выбранный путь' / 'Combined.tsv')
        self.order = []
        self.reject = False
        self.prompt = self.enterContext(patch.object(desktop, 'prompt', side_effect=self.answer))
        self.enterContext(patch.object(agent.reports, 'read_chunk', side_effect=self.read))
        self.start = self.enterContext(patch.object(agent, 'start', return_value=None))
        self.enterContext(patch.object(quick.Session, '_monitor'))
        self.keys = self.enterContext(patch.object(quick.secrets, 'token_urlsafe',
                                                  side_effect=[fixture.AGENT, fixture.ADMIN]))
        self.protected = b'synthetic protected profile'
        vault = {}

        def protect(data, *, decrypt=False):
            if decrypt:
                return vault[data]
            vault[self.protected] = data
            return self.protected

        self.protect = self.enterContext(patch.object(desktop, 'protect', side_effect=protect))

    def answer(self, action, detail=''):
        self.order.append(action)
        if self.reject:
            raise rules.Error('Действие отменено', 'forbidden', 403)
        if action == 'pick':
            return self.picked_path

    def read(self, path, **_):
        self.order.append(('read', str(path)))
        size = len(REPORT)
        return agent.reports.FileChunk(0, size, REPORT, agent.reports.FileStamp(0, 0, size, 0), b'')

    def assert_unregistered(self):
        self.keys.assert_not_called()
        self.protect.assert_not_called()
        self.start.assert_not_called()
        self.assertNotIn('dairyplan', state.CONFIG)
        self.assertFalse(quick._path().exists())
        self.assertFalse(Path(store._marker_path()).exists())
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_config'), 0)
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_runtime'), 0)
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_log'), 0)
        self.assertEqual(dp.status()['rev'], self.setup['expectedRev'])

    def test_manual_setup_refusal_precedes_all_reads(self):
        self.reject = True
        with self.assertRaises(rules.Error) as error:
            self.session.request('setup', dict(self.setup, combinedPath=self.path))
        self.assertEqual(error.exception.code, 'forbidden')
        self.assertEqual(self.order, ['setup'])
        self.assertIn(self.path, self.prompt.call_args.args[1].splitlines())
        self.assert_unregistered()

    def test_manual_setup_confirmation_precedes_both_reads(self):
        self.session.request('pick', {})
        self.order.clear()
        result = self.session.request('setup', dict(self.setup, combinedPath=self.path, archiveDate=DAY))
        self.assertEqual(self.order, ['setup', ('read', self.path), ('read', self.path)])
        self.assertIn(self.path, self.prompt.call_args.args[1].splitlines())
        self.assertEqual(result['status'], 'ready')
        self.assertEqual(self.start.call_args.kwargs['combined_path'], self.path)

    def test_preview_requires_permission_for_changed_full_path(self):
        self.session.request('pick', {})
        before = self.session.picked
        picked = self.session.request('preview', {'combinedPath': self.picked_path})
        self.assertEqual(picked, dict(ok=True, dates=[DAY], schedules=[1]))
        self.assertEqual(self.order, ['pick', ('read', self.picked_path), ('read', self.picked_path)])
        self.order.clear()
        self.reject = True
        with self.assertRaises(rules.Error) as error:
            self.session.request('preview', {'combinedPath': self.path})
        self.assertEqual(error.exception.code, 'forbidden')
        self.assertEqual(self.order, ['preview'])
        self.prompt.assert_called_with('preview', self.path)
        self.assertEqual(self.session.picked, before)
        self.assert_unregistered()

    def test_wizard_keeps_one_setup_prompt_after_pick_or_confirmed_preview(self):
        for picked in (True, False):
            with self.subTest(picked=picked):
                path = self.picked_path if picked else self.path
                if picked:
                    self.session.request('pick', {})
                self.order.clear()
                preview = self.session.request('preview', {'combinedPath': path})
                self.assertEqual(preview['schedules'], [1])
                self.assertEqual(self.order, ([] if picked else ['preview']) + [('read', path)] * 2)
                self.order.clear()
                self.reject = True
                with self.assertRaises(rules.Error) as error:
                    self.session.request('setup', dict(self.setup, combinedPath=path))
                self.assertEqual(error.exception.code, 'forbidden')
                self.assertEqual(self.order, ['setup'])
                self.assert_unregistered()

                self.order.clear()
                self.reject = False
                config = dict(self.setup['config'], schedule=2)
                with self.assertRaises(rules.Error) as error:
                    self.session.request('setup', dict(self.setup, config=config, combinedPath=path))
                self.assertEqual(error.exception.status, 422)
                self.assertEqual(self.order, ['setup', ('read', path), ('read', path)])
                self.assert_unregistered()

    def test_interrupted_request_cannot_start_reading(self):
        for action in ('preview', 'setup'):
            with self.subTest(action=action):
                self.order.clear()
                body = self.setup if action == 'setup' else {}
                with self.assertRaises(rules.Error) as error:
                    self.session.request(action, dict(body, combinedPath=self.path), pending=lambda: not self.order)
                self.assertEqual(error.exception.code, 'interrupted')
                self.assertEqual(self.order, [action])
                self.assert_unregistered()

    def test_epoch_change_during_confirmation_prevents_setup_read(self):
        def restore_epoch(action, detail):
            self.answer(action, detail)
            with state.LOCK, db.db_tx(write=True) as con:
                con.execute("INSERT OR REPLACE INTO meta VALUES('epoch', '99')")

        self.prompt.side_effect = restore_epoch
        with self.assertRaises(rules.Error) as error:
            self.session.request('setup', dict(self.setup, combinedPath=self.path))
        self.assertEqual(error.exception.code, 'database_changed')
        self.assertEqual(self.order, ['setup'])
        self.assert_unregistered()

    def test_request_ending_during_read_returns_no_result_and_keeps_state(self):
        for action in ('preview', 'setup'):
            with self.subTest(action=action):
                self.order.clear()
                body = self.setup if action == 'setup' else {}
                with self.assertRaises(rules.Error) as error:
                    self.session.request(action, dict(body, combinedPath=self.path),
                                         pending=lambda: len(self.order) <= 1)
                self.assertEqual(error.exception.code, 'interrupted')
                self.assertEqual(self.order, [action, ('read', self.path), ('read', self.path)])
                self.assert_unregistered()

    def test_ready_protected_profile_restarts_and_retries_with_saved_path(self):
        self.session.request('setup', dict(self.setup, combinedPath=self.path))
        self.assertEqual(quick._path().read_bytes(), self.protected)
        state.CONFIG.clear()
        restarted = quick.Session(12345, threading.Event())
        self.order.clear()
        self.start.reset_mock()
        restarted.startup()
        self.assertEqual(self.order, [])
        restarted.request('start', self.control)
        self.assertEqual(self.order, ['start'])
        self.assertEqual(self.start.call_count, 2)
        for start in self.start.call_args_list:
            self.assertEqual(start.kwargs['combined_path'], self.path)
            self.assertTrue(start.kwargs['prevalidated'])
        self.assertEqual(self.keys.call_args_list, [call(48), call(48)])
        self.assertEqual(quick._path().read_bytes(), self.protected)

        state.CONFIG.clear()
        blocked = quick.Session(12345, threading.Event())
        self.order.clear()
        self.protect.side_effect = OSError('wrong Windows user')
        self.start.reset_mock()
        blocked.startup()
        with self.assertRaises(rules.Error):
            blocked.request('start', self.control)
        self.assertEqual(self.order, [])
        self.start.assert_not_called()
        self.assertEqual(quick._path().read_bytes(), self.protected)

    def test_legacy_configuration_blocks_preview_and_setup(self):
        self.config.write_text(json.dumps(dict(dairyplan=dict(agentToken=fixture.AGENT,
                                                             adminToken=fixture.ADMIN))), encoding='utf-8')
        for action in ('preview', 'setup'):
            with self.subTest(action=action):
                body = self.setup if action == 'setup' else {}
                with self.assertRaises(rules.Error) as error:
                    self.session.request(action, dict(body, combinedPath=self.path))
                self.assertEqual(error.exception.status, 409)
        self.assertEqual(self.order, [])
        self.assert_unregistered()


if __name__ == '__main__':
    unittest.main()
