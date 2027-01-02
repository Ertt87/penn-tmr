"""Изолированная проверка обычного TMR. TMR_TEST_DPAPI=1 включает настоящий Windows DPAPI."""
from concurrent.futures import ThreadPoolExecutor
import copy
import datetime as dt
import http.client
import json
import os
from pathlib import Path
import socket
import sys
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_dairyplan_server as fixture
from test_dairyplan_server import DAY, batch, close, db, dp, rules, state
from srv import dairyplan_desktop as desktop, dairyplan_quick as quick, dairyplan_store as store
from srv.http_api import Handler, Server


class Quick(fixture.Fixture):
    http = fixture.TestHttp.http

    def setUp(self):
        super().setUp()
        self.config_file = self.root / 'config.json'
        self.swap(patch.dict(os.environ, TMR_CONFIG_PATH=str(self.config_file), TMR_DATA_DIR=str(self.root)))
        state.CONFIG.clear()
        state.CONFIG.update(state.load_config())
        self.prompt = self.swap(patch.object(desktop, 'prompt', return_value=''))
        if os.environ.get('TMR_TEST_DPAPI') != '1':
            # Изолированный CI без профиля Windows. Ключей в файлах тестовой БД нет.
            vault = {}

            def protect(value, *, decrypt=False):
                if decrypt:
                    return vault[value]
                handle = os.urandom(32)
                vault[handle] = value
                return handle

            self.swap(patch.object(desktop, 'protect', side_effect=protect))
        db.push([dict(id='settings', kind='settings', data=dict(groups=['Дойные', 'Вторая'],
                                                                groupKeys={'Дойные': 'new:1'}))])
        self.server = Server(('127.0.0.1', 0), Handler)
        self.port = fixture.TestHttp.start_server(self, self.server)
        self.restart()
        self.control = dict(self.binding, confirm=True)
        self.body = dict(self.control, author='Оператор', expectedRev=dp.status()['rev'], config={
            'from': DAY, 'offset': '+07:00', 'dayStart': '04:00', 'schedule': 1,
            'slots': [dict(id='am', start='06:00', end='07:00')],
            'mappings': [dict(group=1, name='Дойные'), dict(group=2, name='Вторая')]})

    def swap(self, ctx):
        result = ctx.start()
        self.addCleanup(ctx.stop)
        return result

    def restart(self):
        if hasattr(self, 'session'):
            self.stop(self.session)
        state.CONFIG.clear()
        state.CONFIG.update(state.load_config())
        self.session = self.server.dairyplan_quick = quick.Session(self.port, threading.Event())
        self.addCleanup(self.stop, self.session)
        self.session.startup()

    def stop(self, session):
        session.stop.set()
        for thread in (session.worker, session.monitor):
            if thread:
                thread.join(6)
                self.assertFalse(thread.is_alive())

    def owner(self, operation='mode', **fields):
        with db.db_tx() as con:
            rev = db.get_server_seq(con)
        return dict(operation=operation, body=dict(self.control, expectedRev=rev, author='Оператор',
                    reason='Сверено по архиву', **(fields or {'mode': 'off'})))

    def call(self, action, data=None, *, headers=None, duplicate=None, method='POST', expected=200):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=10)
        host = 'localhost:' + str(self.port)
        raw = data if isinstance(data, bytes) else json.dumps(data if data is not None else {}).encode()
        h = {'Host': host, 'Content-Type': 'application/json', 'Origin': 'http://' + host,
             'Content-Length': str(len(raw)), 'Sec-Fetch-Site': 'same-origin', 'X-DairyPlan-Quick': '1'}
        h.update(headers or {})
        try:
            conn.putrequest(method, '/api/dairyplan/quick/' + action, skip_host=True)
            for key, value in h.items():
                if value is not None:
                    conn.putheader(key, value)
            if duplicate:
                conn.putheader(duplicate, h[duplicate])
            conn.endheaders(raw)
            response = conn.getresponse()
            body = response.read()
            self.assertIn('no-store', response.getheader('Cache-Control'))
            self.assertEqual(response.status, expected)
            if expected == 200 and action == 'connection':
                self.assertEqual(response.getheader('Content-Disposition'), 'attachment; filename="DairyPlan.connection.json"')
            value = json.loads(body)
            if expected != 200:
                self.assertEqual(set(value), {'ok', 'code', 'error'})
                self.assertFalse(value['ok'])
            return value
        finally:
            conn.close()

    def test_clean_restart_and_regular_import(self):
        original = b'\xef\xbb\xbf{"port":8800, "kepler":{"token":"test"}, "extra":{"k":[1,2]}}'
        self.config_file.write_bytes(original)
        self.restart()
        self.intake(milk=17)
        before = self.call('info')
        self.assertEqual(before['status'], 'new')
        self.assertEqual(before['groups'], ['Дойные', 'Вторая'])
        self.assertNotIn('dairyplan', state.CONFIG)
        self.assertFalse(quick._path().exists())
        result = self.call('setup', dict(self.body, expectedRev=before['rev']))
        self.assertEqual(result['status'], 'ready')
        self.assertFalse(result['local'])
        self.assertTrue(self.session.monitor.is_alive())
        self.assertEqual(original, self.config_file.read_bytes())
        packet = self.call('connection', self.control)
        self.call('key', self.control, expected=422)
        self.assertEqual(set(packet), {'schema', 'dbId', 'epoch', 'versions', 'agentToken'})
        agent, admin = packet['agentToken'], state.CONFIG['dairyplan']['adminToken']
        self.assertTrue(len(agent) >= 48 and len(admin) >= 48 and agent != admin)
        cfg, = packet['versions']
        rules.validate_config(cfg, [])
        self.assertEqual(len({cfg[k] for k in rules.IDENTITY}), len(rules.IDENTITY))
        self.assertEqual(self.sql("SELECT local_key FROM dp_group WHERE name='Дойные'"), 'new:1')
        self.assertEqual(self.http('state')['mode'], 'shadow')
        self.assertFalse(self.http('state')['allowLive'])
        identity = {k: cfg[k] for k in rules.IDENTITY}

        def send(seq, payload, token, expected=200):
            e = dict(fixture.event(seq, payload), **identity)
            return self.http('import', self.request(e), {'Authorization': 'Bearer ' + token}, expected)

        send(1, close(), admin, 403)
        send(1, close(), agent)
        self.assertEqual(send(2, batch(coverage=cfg['scope']), agent)['result'], 'accepted')
        self.assertEqual(self.row()['kg'], 100)
        self.assertEqual(self.row()['milk'], 17)
        self.assertIsNone(self.row()['autoMilk'])
        send(3, batch(coverage=cfg['scope'], rows=batch()['rows'][:1]), agent)
        self.assertEqual(self.row()['sessions'][0]['status'], 'disputed')
        self.assertIsNone(self.row()['kg'])
        self.call('setup', self.body, expected=409)
        self.restart()
        self.assertEqual(self.call('info')['status'], 'ready')
        self.assertTrue(state.CONFIG['dairyplan']['adminToken'] == admin)
        self.assertEqual(self.call('connection', self.control), packet)
        self.assertEqual(self.row()['sessions'][0]['status'], 'disputed')
        self.assertEqual(original, self.config_file.read_bytes())
        public = rules.encode([self.http('state'), self.call('info'), self.http('history?date=' + DAY + '&slot=am'),
                               before, result, self.http('days?from=' + DAY + '&to=' + DAY)]).encode()
        for token in (agent, admin):
            self.assertFalse(token.encode() in public)
            for file in self.root.rglob('*'):
                if file.is_file():
                    self.assertFalse(token.encode() in file.read_bytes())
        self.assertFalse(admin in rules.encode(packet))

    def test_reject_remote_proxy_cross_site_duplicates_and_pilot(self):
        for headers in ({'Host': 'localhost:1', 'Origin': 'http://localhost:1'}, {'Host': None},
                        {'Host': '10.0.0.1', 'Origin': 'http://10.0.0.1'}, {'Origin': None}, {'Origin': 'null'},
                        {'Origin': 'https://localhost:' + str(self.port)}, {'Sec-Fetch-Site': 'same-site'},
                        {'Sec-Fetch-Site': None}, {'Sec-Fetch-Site': 'cross-site'}, {'X-DairyPlan-Quick': None},
                        {'Via': '1.1 test'}, {'X-Forwarded-For': '127.0.0.1'}, {'Forwarded': 'for=127.0.0.1'},
                        {'X-Real-IP': '127.0.0.1'}, {'X-Forwarded-Host': 'localhost'}):
            with self.subTest(headers=headers):
                self.call('setup', self.body, headers=headers, expected=403)
                self.call('key', self.owner(), headers=headers, expected=403)
        for name in ('Host', 'Origin', 'Sec-Fetch-Site', 'Content-Type', 'X-DairyPlan-Quick'):
            self.call('setup', self.body, duplicate=name, expected=403)
        self.call('setup', self.body, duplicate='Content-Length', expected=400)
        self.call('info', headers={'Content-Type': 'text/plain'}, expected=415)
        self.call('info', b'{"a":1,"a":2}', expected=400)
        self.call('info?x=1', expected=403)
        self.call('info', method='GET', expected=403)
        with patch.object(Handler, 'pilot_receiver', True):
            self.call('info', expected=403)
        with patch.object(Handler, 'setup', self.remote_setup(Handler.setup)):
            self.call('setup', self.body, expected=403)
        with patch.object(socket.socket, 'getpeername', return_value=('192.0.2.9', 1234)):
            self.call('setup', self.body, expected=403)
        self.prompt.assert_not_called()
        self.assertFalse(quick._path().exists())

    @staticmethod
    def remote_setup(original):
        def setup(handler):
            original(handler)
            handler.client_address = ('192.0.2.5', 1234)
        return setup

    def test_no_override_legacy_or_corrupt_files(self):
        for raw in ('[]', 'null', '{', '{"x":NaN}', '{"x":1e999}', '{"DairyPlan":{}}', '{"dairyplan":null}',
                    '{"dairyplan":false}', '{"dairyplan":{}}', '{"dairyplan":1,"dairyplan":0}', '{"agentToken":"x"}',
                    json.dumps({'dairyplan': dict(agentToken=fixture.AGENT, adminToken=fixture.ADMIN, allowLive=True)})):
            self.config_file.write_text(raw, encoding='utf-8')
            self.assertIn(self.call('info')['status'], ('blocked', 'existing'))
            for action in ('setup', 'connection', 'key'):
                data = {'setup': self.body, 'connection': self.control, 'key': self.owner()}[action]
                self.call(action, data, expected=409)
            self.assertEqual(self.config_file.read_text(encoding='utf-8'), raw)
        self.config_file.unlink()
        state.CONFIG['dairyplan'] = None
        self.call('setup', self.body, expected=409)
        del state.CONFIG['dairyplan']
        quick._path().write_bytes(b'broken')
        self.call('setup', self.body, expected=409)
        self.assertEqual(quick._path().read_bytes(), b'broken')
        self.prompt.assert_not_called()
        self.assertEqual(dp.status()['mode'], 'off')

    def test_invalid_binding_stale_form_and_cancel(self):
        for update in (dict(confirm=False), dict(confirm=1), dict(author=''), dict(mode='live'), dict(archiveDate=DAY),
                       dict(config=dict(self.body['config'], mappings=[dict(group=1, name='Нет в справочнике')])),
                       dict(config=dict(self.body['config'], slots=self.body['config']['slots'] * 2))):
            self.call('setup', dict(self.body, **update), expected=422)
        for update in (dict(expectedDbId='old'), dict(expectedEpoch='0'), dict(expectedRev=999)):
            self.call('setup', dict(self.body, **update), expected=409)
        self.prompt.side_effect = rules.Error('Отменено', 'forbidden', 403)
        self.call('setup', self.body, expected=403)
        self.assertFalse(quick._path().exists())
        self.prompt.side_effect = None
        self.call('setup', self.body)
        self.prompt.side_effect = rules.Error('Отменено', 'forbidden', 403)
        self.call('connection', self.control, expected=403)
        self.call('key', self.owner(), expected=403)

    def test_concurrent_setup_and_disk_change_during_confirmation(self):
        def change(*args):
            self.config_file.write_text('{"dairyplan":{}}', encoding='utf-8')

        self.prompt.side_effect = change
        self.call('setup', self.body, expected=409)
        self.assertFalse(quick._path().exists())
        self.config_file.unlink()
        barrier = threading.Barrier(2)
        self.prompt.side_effect = lambda *args: barrier.wait(5)

        def register(_):
            try:
                return self.session.request('setup', copy.deepcopy(self.body))['status']
            except rules.Error as exc:
                return exc.code

        with ThreadPoolExecutor(max_workers=2) as pool:
            self.assertEqual(sorted(pool.map(register, range(2))), ['already_configured', 'ready'])
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_config'), 1)
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_log WHERE kind="config"'), 1)

    def test_profile_race_and_process_interruption(self):
        publish = store.publish_new

        def race(path, data):
            Path(path).write_bytes(b'foreign')
            publish(path, data)

        with patch.object(store, 'publish_new', side_effect=race):
            self.call('setup', self.body, expected=409)
        self.assertEqual(quick._path().read_bytes(), b'foreign')
        quick._path().unlink()
        finish = store.Journal.finish

        def interrupt(j, **kwargs):
            finish(j, **kwargs)
            raise OSError('interrupted')

        with patch.object(store.Journal, 'finish', interrupt):
            self.call('setup', self.body, expected=500)
        original = quick._path().read_bytes()
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_config'), 0)
        self.assertNotIn('dairyplan', state.CONFIG)
        self.restart()
        self.assertEqual(self.call('info')['status'], 'new')
        self.call('setup', self.body)
        self.assertEqual(original, quick._path().read_bytes())
        self.assertEqual(dp.status()['mode'], 'shadow')
        self.assertFalse(dp.status()['paused'])

    def test_existing_database_without_settings_file(self):
        state.CONFIG['dairyplan'] = dict(agentToken=fixture.AGENT, adminToken=fixture.ADMIN, allowLive=False)
        self.setup_plan()
        self.pair()
        self.live()
        del state.CONFIG['dairyplan']
        before = self.sql('SELECT body FROM dp_runtime')
        self.call('setup', self.body, expected=409)
        self.call('key', self.owner(), expected=409)
        self.assertEqual(self.sql('SELECT body FROM dp_runtime'), before)
        self.assertFalse(quick._path().exists())

    def test_capability_and_private_profile_recovery(self):
        def capability(headers):
            conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
            try:
                conn.request('GET', '/api/info', headers=headers)
                return json.loads(conn.getresponse().read())['dairyplanQuick']
            finally:
                conn.close()

        with patch('srv.win_net.get_cached_phone_addresses', return_value=([], False)):
            self.assertTrue(capability({}))
            self.assertFalse(capability({'X-Forwarded-Host': 'localhost'}))
            self.assertFalse(capability({'Host': '192.0.2.5'}))
        with patch.object(desktop, 'protect', side_effect=OSError('DPAPI unavailable')):
            self.call('setup', self.body, expected=409)
            self.assertFalse(quick._path().exists())
        self.call('setup', self.body)
        original = quick._path().read_bytes()
        with patch.object(desktop, 'protect', side_effect=OSError('other Windows account')):
            self.restart()
            self.assertEqual(self.call('info')['status'], 'blocked')
            self.assertNotIn('dairyplan', state.CONFIG)
            self.call('key', self.owner(), expected=409)
            self.call('setup', self.body, expected=409)
        self.restart()
        self.assertEqual(self.call('info')['status'], 'ready')
        self.assertEqual(quick._path().read_bytes(), original)

    def test_restore_preserves_review_and_credentials(self):
        self.call('setup', self.body)
        packet = self.call('connection', self.control)
        snapshot = fixture.backups.backup_db('tmr-manual', True)
        restored = fixture.backups.restore_backup_file(os.path.basename(snapshot))
        self.call('connection', self.control, expected=409)
        self.restart()
        info = self.call('info')
        self.assertEqual(info['epoch'], restored['epoch'])
        fresh = dict(self.control, expectedEpoch=info['epoch'])
        self.call('setup', dict(self.body, **fresh), expected=409)
        self.assertEqual(self.call('connection', fresh), dict(packet, epoch=info['epoch']))
        self.assertTrue(dp.status()['paused'])
        self.assertTrue(dp.status()['needsReview'])
        self.assertEqual(dp.status()['reason'], 'restore')

    def test_transfer_compatible_with_separate_setup_reader(self):
        with patch.object(sys, 'path', [str(fixture.APP.parent / 'tools' / 'dairyplan_pilot')] + sys.path):
            from setup_core import read_connection
        self.call('setup', self.body)
        packet = self.call('connection', self.control)
        file = self.root / 'DairyPlan.connection.json'
        file.write_bytes(rules.encode(packet).encode('utf-8'))
        received = read_connection(file)
        self.assertEqual(received.versions, dp.status()['configs'])
        self.assertEqual(received.binding, dict(dbId=packet['dbId'], epoch=packet['epoch']))
        self.assertTrue(received.token == state.CONFIG['dairyplan']['agentToken'])

    def test_connection_cannot_include_arbitrary_restored_fields(self):
        self.call('setup', self.body)
        with db.db_tx(write=True) as con:
            con.execute("UPDATE dp_config SET body=json_set(body, '$.unrelated', 'do not disclose')")
        self.call('connection', self.control, expected=422)

    def test_owner_modes_off_restart_shadow_and_replay(self):
        self.call('setup', self.body)
        profile = quick._path().read_bytes()
        self.assertTrue(self.http('state')['quickProfile'])
        self.assertTrue(self.http('state')['canManage'])
        self.call('key', self.owner(mode='live', sourceVerified=True, confirmedBy='Другой'), expected=422)
        secret = state.CONFIG['dairyplan']['adminToken']
        forbidden = self.owner()
        forbidden['body']['reason'] = 'В журнал попадёт ' + secret
        self.call('key', forbidden, expected=400)
        off = self.owner()
        outcome = self.call('key', off)
        self.assertEqual(set(outcome), {'ok', 'dbId', 'epoch', 'rev'})
        self.prompt.assert_called_with('manage', 'Выключить приём DairyPlan?')
        self.call('key', off, expected=409)
        self.assertEqual(self.http('state')['mode'], 'off')
        self.clock.return_value += dt.timedelta(hours=12)
        self.restart()
        self.assertEqual(self.http('state')['mode'], 'off')
        self.call('key', self.owner(mode='shadow'))
        self.prompt.assert_called_with('manage', 'Включить режим сверки DairyPlan?')
        snapshot = self.http('state')
        self.assertEqual(snapshot['mode'], 'shadow')
        self.assertFalse(snapshot['allowLive'] or snapshot['needsReview'])
        self.assertEqual(self.sql("SELECT COUNT(*) FROM dp_log WHERE kind='mode'"), 2)
        self.assertEqual(quick._path().read_bytes(), profile)
        self.assertFalse(self.config_file.exists())

    def test_owner_other_management_uses_existing_rules(self):
        self.intake()
        self.body['expectedRev'] = dp.status()['rev']
        self.call('setup', self.body)
        cfg = dp.status()['config']
        group = cfg['mappings'][0]['groupId']
        self.call('key', self.owner('heads', date=DAY, groupId=group, heads=5, sameCoverage=True))
        self.assertEqual(self.sql('SELECT heads FROM dp_heads'), 5)
        self.call('key', self.owner('heads', date=DAY, groupId=group, heads=None))
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_heads'), 0)
        self.call('key', self.owner('resolve', date=DAY, slot='am', action='accept', version=1,
                                    confirmedBy='Другой'), expected=422)
        self.call('key', self.owner('resolve', date=DAY, slot='am', action='missing', confirmedBy='Другой'))
        self.assertEqual(self.row()['sessions'][0]['status'], 'missing')
        self.call('key', self.owner('reconcile', highSeq=0, confirmedBy='Оператор'), expected=422)
        self.call('key', self.owner('reconcile', highSeq=0, confirmedBy='Другой'))
        self.call('key', self.owner('config', config=dict(cfg, version=2, **{'from': '2030-01-18'})))
        self.assertEqual(dp.status()['config']['version'], 2)

    def test_owner_pending_no_commit_after_disconnect_or_epoch_change(self):
        self.call('setup', self.body)
        original = self.session
        approved = threading.Event()
        waiting = threading.Event()

        def wait_for_approval(*_):
            waiting.set()
            self.assertTrue(approved.wait(4))

        self.prompt.side_effect = wait_for_approval
        raw = rules.encode(self.owner()).encode()
        with socket.create_connection(('127.0.0.1', self.port), timeout=5) as client:
            host = f'localhost:{self.port}'
            client.sendall((f'POST /api/dairyplan/quick/key HTTP/1.1\r\nHost: {host}\r\nOrigin: http://{host}\r\n'
                            f'Sec-Fetch-Site: same-origin\r\nX-DairyPlan-Quick: 1\r\nContent-Type: application/json\r\n'
                            f'Content-Length: {len(raw)}\r\n\r\n').encode() + raw)
            self.assertTrue(waiting.wait(4))
            self.call('key', self.owner(), expected=409)
            client.shutdown(socket.SHUT_RDWR)
        approved.set()
        with original.management:
            self.assertEqual(self.sql("SELECT COUNT(*) FROM dp_log WHERE kind='mode'"), 0)
        self.assertEqual(self.http('state')['mode'], 'shadow')

        def change_epoch(*_):
            with state.LOCK, db.db_tx(write=True) as con:
                con.execute("INSERT OR REPLACE INTO meta VALUES('epoch','99')")

        self.prompt.side_effect = change_epoch
        self.call('key', self.owner(), expected=409)
        self.assertEqual(self.sql("SELECT COUNT(*) FROM dp_log WHERE kind='mode'"), 0)

    def test_owner_confirmation_cannot_cross_databases_or_commit_after_stop(self):
        self.call('setup', self.body)
        marker = Path(store._marker_path()).read_bytes()
        original = state.DB_PATH
        alternate = str(self.root / 'second.sqlite')
        with patch.object(state, 'DB_PATH', alternate):
            db.init_db()

        def switch(*_):
            with state.LOCK:
                state.DB_PATH = alternate

        self.prompt.side_effect = switch
        try:
            self.assertEqual(self.call('key', self.owner(), expected=409)['code'], 'database_changed')
            self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_log'), 0)
        finally:
            state.DB_PATH = original
        self.assertEqual(self.sql("SELECT COUNT(*) FROM dp_log WHERE kind='mode'"), 0)

        self.prompt.side_effect = None
        manage = dp._manage

        def stop_after_change(j, op, body):
            reply = manage(j, op, body)
            self.session.stop.set()
            return reply

        with patch.object(dp, '_manage', side_effect=stop_after_change):
            self.assertEqual(self.call('key', self.owner(), expected=409)['code'], 'interrupted')
        self.assertEqual(self.sql("SELECT COUNT(*) FROM dp_log WHERE kind='mode'"), 0)
        self.assertEqual(Path(store._marker_path()).read_bytes(), marker)
        self.assertEqual(self.http('state')['mode'], 'shadow')

    def test_preview_requires_local_selection_or_confirmation(self):
        report = self.combined()
        self.prompt.side_effect = rules.Error('Отменено', 'forbidden', 403)
        self.call('preview', {'combinedPath': report}, expected=403)
        self.prompt.assert_called_with('preview', report)
        self.prompt.side_effect = None
        self.prompt.return_value = report
        self.call('pick')
        self.call('preview', {'combinedPath': report})
        self.prompt.assert_called_with('pick')

    def test_preview_counts_the_latest_report_and_keeps_schedules(self):
        from dairyplan_agent import reports

        report = Path(self.combined())
        complete = report.read_bytes()
        session = next(line for line in complete.splitlines(keepends=True) if line.startswith(b' S\t'))
        skipped = session.replace(b'06:40', b'     ')
        frame = complete.replace(b' ROWS', skipped + skipped.replace(b'       2\t', b'       3\t') + b' ROWS')
        frame = frame.replace(b' ROWS\t         1\t         1', b' ROWS\t         1\t         3')
        body = {'combinedPath': str(report), 'archive': False}
        self.prompt.return_value = str(report)
        self.call('pick')
        report.write_bytes(frame * 3)
        preview = self.call('preview', body)
        self.assertEqual((preview['skippedSessions'], preview['schedules'], preview['schedulesComplete']), (2, [1], True))

        report.write_bytes(complete * 2 + frame + frame[:-5])
        with patch.object(reports, 'MAX_READ_BYTES', len(complete) * 2 + 30):
            preview = self.call('preview', body)
        self.assertEqual((preview['skippedSessions'], preview['schedules'], preview['schedulesComplete']), (2, [1], False))

    def combined(self):
        report = self.root / 'Combined.tsv'
        report.write_bytes(
            b" BEGIN \t 20300117 \t 06:56 \r\n"
            b" G\t    1\t     150,00\t     8\t 20300117 \t 06:10 \t 06:35 \t Kg\r\n"
            b" S\t 20300117 \t 06:55 \t 20300117 \t 06:05 \t 06:40 \t"
            b"       1\t       2\t     150,00\t       8\t       0\t Kg\r\n"
            b" ROWS\t         1\t         1\r\n $ \r\n")
        return str(report)

    def test_local_start_retry_real_unverified_report(self):
        from srv import dairyplan_local_agent as agent
        report = self.combined()
        self.prompt.return_value = report
        self.assertEqual(self.call('pick')['combinedPath'], report)
        with patch.object(agent, 'start', side_effect=OSError('unavailable')):
            info = self.call('setup', dict(self.body, combinedPath=report))
            self.assertTrue(info['local'] and not info['running'])
            self.call('start', self.control, expected=409)
        with patch('dairyplan_agent.__main__.datetime') as clock:
            clock.now.return_value = fixture.NOW
            ready = self.call('start', self.control)
            self.assertTrue(ready['running'])
            self.assertIsNone(ready['archiveDate'])
            deadline = time.monotonic() + 10
            while self.sql('SELECT COUNT(*) FROM dp_receipt') < 2 and time.monotonic() < deadline:
                time.sleep(.05)
            self.session.close()
        self.assertGreaterEqual(self.sql('SELECT COUNT(*) FROM dp_receipt'), 2)
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_archive'), 0)
        self.assertEqual(self.sql("SELECT COUNT(*) FROM dp_event WHERE json_extract(body,'$.payload.verified')=1"), 0)
        self.assertIsNone(self.row()['autoMilk'])
        self.assertEqual(dp.status()['mode'], 'shadow')

    def test_local_archive_real_agent_restart(self):
        report = self.combined()
        local = dict(combinedPath=report, archiveDate=DAY)
        self.call('setup', dict(self.body, combinedPath=r'\\remote\farm\Combined.tsv'), expected=422)
        self.call('setup', dict(self.body, combinedPath=str(report), archiveDate='2030-01-01'), expected=422)
        self.assertFalse(quick._path().exists())
        self.assertEqual(self.call('preview', local), dict(ok=True, dates=[DAY], schedules=[1]))
        wrong = dict(self.body, config=dict(self.body['config'], schedule=9), **local)
        self.call('setup', wrong, expected=422)
        self.assertFalse(quick._path().exists())
        result = self.call('setup', dict(self.body, **local))
        self.assertTrue(result['local'] and result['running'])
        self.assertEqual(result['archiveDate'], DAY)
        self.assertNotIn('combinedPath', result)
        self.call('connection', self.control, expected=409)
        self.call('start', self.control)
        deadline = time.monotonic() + 10
        while self.sql('SELECT COUNT(*) FROM dp_receipt') < 2 and time.monotonic() < deadline:
            time.sleep(.05)
        self.assertEqual(dp.history(DAY)['totalKg'], 150)
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_receipt'), 2)
        self.assertIsNone(self.row()['kg'])
        self.restart()
        self.assertTrue(self.call('info')['running'])
        self.assertEqual(self.call('info')['archiveDate'], DAY)
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_config'), 1)


if __name__ == '__main__':
    unittest.main()
