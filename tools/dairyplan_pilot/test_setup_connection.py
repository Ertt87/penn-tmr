"""Проверка импорта файла подключения на синтетических данных и loopback."""

from copy import deepcopy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from types import SimpleNamespace
import shutil
import ssl
import subprocess
import sys
import tempfile
from threading import Thread
import unittest
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlsplit

TOOLS = Path(__file__).resolve().parent
sys.path[:0] = [str(TOOLS), str(TOOLS.parents[1])]
import setup_core as core
import setup_entry as gui


TOKEN = 'synthetic-agent-' + 'q' * 48
DAY = '2030-01-17'


class ConnectionImport(unittest.TestCase):
    def test_sync_result_describes_milkings_without_times(self):
        result = SimpleNamespace(stdout=json.dumps({'counts': {'skippedSessions': 2}}), stderr='', returncode=0)
        self.assertIn('Пропущено доек без времени начала или конца: 2.', core.sync_result(result))

    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='DairyPlan test ')
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.reports = self.base / 'Отчёты'
        self.reports.mkdir()
        (self.reports / 'Combined.tsv').write_bytes((
            f'BEGIN\t{DAY}\t06:00:00\r\n'
            f'G\t1\t100.50\t5\t{DAY}\t05:25:00\t05:55:00\tkg\r\n'
            f'S\t{DAY}\t06:00:00\t{DAY}\t05:25:00\t05:55:00\t1\t1\t100.50\t5\t0\tkg\r\n'
            'ROWS\t1\t1\r\n$\r\n').encode('ascii'))
        self.filename = self.base / 'DairyPlan.connection.json'
        self.address = 'https://127.0.0.1:8443'
        self.settings = {'format': 'dairyplan-pilot-setup-1', 'binding': {'dbId': 'test-db', 'epoch': 'test-epoch'},
                         'versions': [json.loads((TOOLS / 'calendar.example.json').read_bytes())]}
        self.options = dict(mode='archive', date=DAY, report_folder=self.reports,
                            filenames={'combined': 'Combined.tsv'}, fmt='iso', encoding='utf-8')

    def payload(self, **fields):
        return dict(schema=1, **self.settings['binding'], versions=deepcopy(self.settings['versions']),
                    agentToken=TOKEN) | fields

    def write(self, payload):
        self.filename.write_bytes(core.json_bytes(payload))
        return self.filename

    def assert_safe_error(self, action, message=None):
        with self.assertRaises(core.ConfigError) as caught:
            action()
        self.assertFalse(TOKEN in str(caught.exception))
        if message is not None:
            self.assertIn(message, str(caught.exception))

    def test_valid_import_and_admin_compatibility(self):
        with patch.object(core, 'request') as network:
            imported = core.read_connection(self.write(self.payload()))
            self.assertFalse(TOKEN in repr(imported))
            self.assert_safe_error(lambda: core.connection_plan(imported, '', '', **self.options), 'HTTPS-адрес')
            plan = core.connection_plan(imported, self.address, '', **self.options)
            self.assertFalse(TOKEN in repr(plan))
            self.assertFalse(TOKEN.encode() in core.json_bytes(plan.config))
            self.assertFalse((self.base / 'Профиль').exists())
            network.assert_not_called()

        package = self.base / core.HANDOFF
        package.write_bytes(core.json_bytes(self.settings))
        bind, versions = core.transferred(package, '', '')
        token = self.base / 'agent.token'
        token.write_bytes(TOKEN.encode('ascii') + b'\r\n')
        legacy = core.make_plan(enabled_binding=bind, versions=versions, address='http://127.0.0.1:8443',
                                token_path=token, ca_path='', **self.options)
        self.assertTrue(legacy.token == plan.token)
        self.assertEqual(legacy.config['versions'], plan.config['versions'])
        binding = self.base / 'binding.json'
        calendar = self.base / 'calendar.json'
        binding.write_bytes(core.json_bytes(bind))
        calendar.write_bytes(core.json_bytes(versions[0]))
        self.assertEqual(core.transferred('', binding, calendar), (bind, versions))

    def test_rejects_invalid_or_secret_bearing_settings_and_accepts_retry(self):
        bad_calendar = deepcopy(self.settings['versions'])
        bad_calendar[0]['slots'] = [{'id': 'am', 'start': '06:00', 'end': '06:00'}]
        for bad in (self.payload(schema=True), self.payload(schema=2), self.payload(adminToken=TOKEN),
                    self.payload(agentToken=TOKEN + '\r\n'), self.payload(epoch=TOKEN),
                    self.payload(versions=bad_calendar), self.payload(versions=bad_calendar[0]),
                    self.payload(versions=[]), self.payload(caPem='certificate'), self.payload(address=self.address)):
            self.assert_safe_error(lambda: core.read_connection(self.write(bad)))
        for raw in (b'\xff', b'{' + b' ' * 1048576,
                    core.json_bytes(self.payload()).replace(b'"schema": 1,', b'"schema": 1, "schema": 1,', 1)):
            self.filename.write_bytes(raw)
            self.assert_safe_error(lambda: core.read_connection(self.filename))
        self.assertEqual(core.read_connection(self.write(self.payload())).binding, self.settings['binding'])

    def test_rejects_unsafe_urls(self):
        imported = core.read_connection(self.write(self.payload()))
        for address in ('http://192.0.2.10:8443', 'http://127.0.0.1:8443', 'https://127.0.0.1:65536',
                        'https://127.0.0.1:0', 'https://127.0.0.1:', 'https://user@example.test',
                        'https://host.test/path', 'https://host.test/?', 'https://host.test/#',
                        'https://host.test\\foo', 'https://host.test%2ffoo', 'https://[::1]extra',
                        'https://host.test/\n', 'https://300.1.1.1'):
            with self.subTest(address=address):
                self.assert_safe_error(lambda: core.connection_plan(imported, address, '', **self.options), 'HTTPS')
        self.assertEqual(core.connection_address('https://[0:0:0::1]:443/'), 'https://[::1]')

    def test_bad_selection_discards_earlier_file_in_the_wizard(self):
        wizard = gui.Setup.__new__(gui.Setup)
        wizard.put = Mock()
        wizard.status = Mock()
        wizard.connection_visibility = Mock()
        wizard.show_error = Mock()
        path = self.write(self.payload())
        wizard.open_connection(path)
        self.assertTrue(wizard.imported.token == TOKEN)
        wizard.open_connection(self.base / 'Нет файла.json')
        self.assertIsNone(wizard.imported)
        wizard.show_error.assert_called_once()
        self.assertFalse(TOKEN in str(wizard.status.mock_calls))
        wizard.open_connection(path)
        self.assertTrue(wizard.imported.token == TOKEN)

    def make_https(self):
        git = shutil.which('git')
        openssl = shutil.which('openssl') or (Path(git).parents[1] / 'usr/bin/openssl.exe' if git else None)
        if openssl is None or not Path(openssl).is_file():
            self.skipTest('Для синтетического сертификата нужен OpenSSL.')
        cert, key = self.base / 'cert.pem', self.base / 'key.pem'
        conf = self.base / 'openssl.conf'
        conf.write_text('[req]\ndistinguished_name=dn\n[dn]\n', encoding='ascii')
        subprocess.run([str(openssl), 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                        '-config', str(conf), '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1',
                        '-keyout', str(key), '-out', str(cert)], capture_output=True, check=True)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_cert_chain(cert, key)
        return context, cert, key

    def test_tls_no_redirect_error_and_retry_before_explicit_save(self):
        context, cert, key = self.make_https()
        binding = self.settings['binding']
        calls = []

        class Receiver(BaseHTTPRequestHandler):
            def do_GET(self):
                url = urlsplit(self.path)
                calls.append((url.path, parse_qs(url.query), self.headers.get('Authorization') == 'Bearer ' + TOKEN))
                self.send_response(self.server.reply)
                if self.server.reply == 307:
                    self.send_header('Location', '/redirect')
                body = core.json_bytes(self.server.body)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_):
                pass

        with ThreadingHTTPServer(('127.0.0.1', 0), Receiver) as server:
            server.socket = context.wrap_socket(server.socket, server_side=True)
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                self.address = f'https://127.0.0.1:{server.server_port}'
                imported = core.read_connection(self.write(self.payload()))
                self.assert_safe_error(lambda: core.connection_plan(imported, self.address, key, **self.options),
                                       'публичный PEM')
                invalid_cert = self.base / 'invalid.pem'
                invalid_cert.write_bytes(b'-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----\n')
                self.assert_safe_error(lambda: core.connection_plan(imported, self.address, invalid_cert, **self.options),
                                       'PEM не читается')
                untrusted_plan = core.connection_plan(imported, self.address, '', **self.options)
                self.assert_safe_error(lambda: core.probe(untrusted_plan), 'сертификат не подтверждён')
                wrong_address = f'https://localhost:{server.server_port}'
                wrong_plan = core.connection_plan(imported, wrong_address, cert, **self.options)
                self.assert_safe_error(lambda: core.probe(wrong_plan), 'сертификат не подтверждён')
                self.assertEqual(calls, [])
                plan = core.connection_plan(imported, self.address, cert, **self.options)

                server.reply, server.body = 307, {}
                self.assert_safe_error(lambda: core.probe(plan), 'перенаправление')
                self.assertEqual(len(calls), 1)
                server.reply, server.body = 403, {'error': TOKEN}
                self.assert_safe_error(lambda: core.probe(plan), 'отклонил токен')
                server.reply, server.body = 200, dict(binding, ok=True, epoch='different')
                self.assert_safe_error(lambda: core.probe(plan), 'не подтвердил привязку')
                self.assertFalse((self.base / 'Профиль').exists())

                server.body = dict(binding, ok=True)
                core.probe(plan)
                self.assertEqual(len(calls), 4)
                for route, query, authorized in calls:
                    self.assertEqual(route, '/api/dairyplan/agent/run')
                    self.assertEqual(query['expectedDbId'], [binding['dbId']])
                    self.assertEqual(query['sourceId'], [self.settings['versions'][0]['sourceId']])
                    self.assertTrue(authorized)
                self.assertFalse((self.base / 'Профиль').exists())
                profile = core.create_profile(self.base, 'Профиль', plan)
                folder = profile.path.parent
                self.assertFalse(TOKEN.encode() in profile.raw)
                self.assertTrue((folder / 'secrets/agent.token').read_bytes() == TOKEN.encode('ascii'))
                self.assertEqual((folder / 'trust/ca.pem').read_bytes(), cert.read_bytes())
                self.assertEqual(list((folder / 'data').iterdir()), [])
                self.assertEqual(list((folder / 'evidence').iterdir()), [])
                self.assert_safe_error(lambda: core.create_profile(self.base, 'Профиль', plan), 'новое имя')
                core.unchanged(profile)
                self.assertEqual(len(calls), 4)
                self.assertEqual(list(self.base.glob('.dairyplan-*')), [])
            finally:
                server.shutdown()
                thread.join()

    def test_local_check_does_not_copy_live_token_or_emit_raw_diagnostics(self):
        imported = core.read_connection(self.write(self.payload()))
        plan = core.connection_plan(imported, self.address, '', **self.options)
        paths = []

        def failed_check(_exe, config, command):
            self.assertEqual(command, 'check')
            paths.append(config.parent)
            self.assertFalse(TOKEN.encode() in config.read_bytes())
            self.assertFalse(TOKEN.encode() in (config.parent / 'token').read_bytes())
            return subprocess.CompletedProcess([], 2, stderr=TOKEN, stdout=TOKEN)

        with patch.object(core, 'call_agent', side_effect=failed_check):
            self.assert_safe_error(lambda: core.check_plan(self.base / 'DairyPlanAgent.exe', plan), 'код 2')
        self.assertFalse(paths[0].exists())

    def test_profile_publish_failure_removes_staging_before_retry(self):
        imported = core.read_connection(self.write(self.payload()))
        plan = core.connection_plan(imported, self.address, '', **self.options)
        target = self.base / 'Профиль'
        with patch.object(Path, 'rename', side_effect=FileExistsError):
            self.assert_safe_error(lambda: core.create_profile(self.base, target.name, plan), 'папка профиля')
        self.assertFalse(target.exists())
        self.assertEqual(list(self.base.glob('.dairyplan-*')), [])
        profile = core.create_profile(self.base, target.name, plan)
        self.assertEqual(profile.path.parent, target)
        self.assertFalse(TOKEN.encode() in profile.raw)

    def test_portable_wizard_saves_only_after_explicit_action_and_checks(self):
        portable = self.base / 'DairyPlan portable'
        portable.mkdir()
        (portable / 'DairyPlanSetup.exe').touch()
        (portable / 'DairyPlanAgent.exe').touch()
        (portable / '_internal').mkdir()
        wizard = gui.Setup.__new__(gui.Setup)
        wizard.kit, wizard.profile, wizard.edit, wizard.legacy, wizard.admin = portable, None, False, False, False
        wizard.imported = core.read_connection(self.write(self.payload()))
        wizard.mode = Mock(return_value='archive')
        wizard.chosen_inputs = Mock(return_value=('combined',))
        wizard.display_profile = Mock()
        wizard.status = Mock()
        wizard.show_error = Mock()
        fields = {'address': self.address, 'ca': '', 'parent': str(self.base),
                  'name': 'Профиль', 'date': DAY, 'reports': str(self.reports), 'encoding': 'utf-8',
                  'format': 'Обычный', 'combined': 'Combined.tsv'}
        wizard.inputs = lambda: fields.copy()
        wizard.val = fields.__getitem__

        def operate(_status, action, done):
            try:
                result = action()
            except core.ConfigError as exc:
                wizard.show_error(exc)
            else:
                done(result)

        wizard.work = operate

        def locally(exe, config, command):
            self.assertEqual(exe, portable / 'DairyPlanAgent.exe')
            self.assertEqual(command, 'check')
            return subprocess.run([sys.executable, '-B', '-m', 'dairyplan_agent', '--config', str(config), command],
                                  cwd=TOOLS.parents[1], capture_output=True, encoding='utf-8', check=True)

        saved_folder = self.base / 'Профиль'
        with (patch.object(core, 'probe', side_effect=[core.ConfigError('Сбой сопряжения'), None, None]) as probe,
              patch.object(core, 'call_agent', side_effect=locally) as cli):
            wizard.save()
            wizard.show_error.assert_called_once()
            wizard.display_profile.assert_not_called()
            self.assertFalse(saved_folder.exists())
            wizard.check()
            self.assertFalse(saved_folder.exists())
            wizard.save()
            wizard.display_profile.assert_called_once()
            self.assertEqual(cli.call_count, 3)
            self.assertEqual(probe.call_count, 3)
        saved = core.open_profile(saved_folder / core.PROFILE)
        self.assertTrue(core.saved_plan(saved).token == TOKEN)
        self.assertEqual(list((saved_folder / 'data').iterdir()), [])
        self.assertEqual(sorted(path.name for path in portable.iterdir()),
                         ['DairyPlanAgent.exe', 'DairyPlanSetup.exe', '_internal'])


if __name__ == '__main__':
    unittest.main()
