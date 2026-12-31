"""Проверки фактического /api/info и Windows-помощника на изолированной модели."""
import hashlib
import hmac
import http.client
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
with tempfile.TemporaryDirectory(prefix='tmr-instance-import-') as _import_dir:
    with patch.dict(os.environ, TMR_DATA_DIR=_import_dir,
                    TMR_CONFIG_PATH=str(Path(_import_dir) / 'config.json'), TMR_LOCAL_ONLY='1'):
        from srv import db, http_api, state, updater


FIXTURE_KEY = '6f' * 32
CHALLENGE = '1234567890abcdef' * 2
PROOF_FIELD = 'updateStartupProof'
POWERSHELL = shutil.which('powershell.exe')


class UpdateInstanceHandshake(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory(prefix='tmr-update-instance-')
        self.addCleanup(work.cleanup)
        self.work = Path(work.name)
        self.enterContext(patch.multiple(
            state, DATA=work.name, DB_PATH=str(self.work / 'test.sqlite'),
            LOCAL_ONLY=True, CONFIG={'telegram': {}, 'kepler': {}, 'update': {}},
        ))
        self.enterContext(patch.object(http_api.win_net, 'get_cached_phone_addresses', return_value=([], False)))
        self.enterContext(patch.object(updater, '_STARTUP_KEY', FIXTURE_KEY))
        db.init_db()
        self.server = http_api.Server(('127.0.0.1', 0), http_api.Handler)
        self.addCleanup(self.server.server_close)
        self.worker = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.worker.start()
        self.addCleanup(self.worker.join, 5)
        self.addCleanup(self.server.shutdown)
        self.port = self.server.server_port

    def get_info(self, headers=None):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        try:
            conn.request('GET', '/api/info', headers=headers or {})
            response = conn.getresponse()
            self.assertEqual(response.status, 200)
            body = response.read()
            self.assertNotIn(FIXTURE_KEY.encode(), body)
            self.assertEqual(response.getheader('Cache-Control'), 'no-store')
            return json.loads(body)
        finally:
            conn.close()

    def test_update_instance_info_requires_private_handshake_shape(self):
        headers = {'X-TMR-Update-Challenge': CHALLENGE, 'X-TMR-Update-Version': state.VERSION}
        ordinary = self.get_info()
        self.assertNotIn(PROOF_FIELD, ordinary)
        cases = (
            {'X-TMR-Update-Challenge': CHALLENGE},
            {**headers, 'X-TMR-Update-Challenge': 'invalid'},
            {**headers, 'X-TMR-Update-Version': '0.0.0'},
            {**headers, 'Host': f'192.0.2.1:{self.port}'},
            {**headers, 'Origin': f'http://127.0.0.1:{self.port}'},
            {**headers, 'Sec-Fetch-Site': 'same-origin'},
        )
        for request_headers in cases:
            with self.subTest(headers=tuple(request_headers)):
                self.assertEqual(self.get_info(request_headers), ordinary)
        self.assertEqual(updater.startup_proof('192.0.2.1', CHALLENGE), '')
        expected = hmac.new(FIXTURE_KEY.encode(), CHALLENGE.encode(), hashlib.sha256).hexdigest()
        with patch('sys.stderr') as log:
            confirmed = self.get_info(headers)
        self.assertTrue(hmac.compare_digest(confirmed.pop(PROOF_FIELD, ''), expected),
                        'Local updater did not receive a valid startup proof')
        self.assertEqual(confirmed, ordinary)
        logged = str(log.write.call_args_list)
        for item in (FIXTURE_KEY, CHALLENGE, expected, *headers):
            self.assertFalse(item in logged, 'Startup handshake metadata appeared in the HTTP log')
        with patch.object(updater, '_STARTUP_KEY', ''):
            self.assertEqual(self.get_info(headers), ordinary)

    def run_helper(self, work, port, version, shape):
        target = work / 'fixture.exe'
        staged = work / 'fixture.exe.new'
        target.write_bytes(b'previous')
        staged.write_bytes(b'candidate')
        neighbor = work / 'another.exe.old'
        neighbor.write_bytes(b'unrelated')
        script = work / 'helper.ps1'
        source, call = updater._powershell_helper_script().rsplit('\n', 1)
        self.assertEqual(call, 'Invoke-Update')
        script.write_text(source + '\n' + r"""
function Get-Process { param($Id, $ErrorAction) }
function Test-TargetRunning { return ($env:INSTANCE_TEST_SHAPE -eq 'busy') }
function Start-Process {
    param($FilePath, $ArgumentList, $WorkingDirectory, $WindowStyle, [switch]$PassThru)
    if ($FilePath -ne $target -or $env:TMR_UPDATE_STARTUP_KEY -cne $startupKey) {
        throw 'Unexpected fixture launch'
    }
    return [PSCustomObject]@{ HasExited = $false }
}
Invoke-Update -readyTimeout 0 -imageExitTimeout 0
""", encoding='utf-8-sig')
        env = {name: os.environ[name] for name in ('SystemRoot', 'WINDIR', 'PATH') if name in os.environ}
        env.update(
            TEMP=str(work), TMP=str(work), TMR_UPD_DATA=str(work), TMR_UPD_TARGET=str(target),
            TMR_UPD_STAGED=str(staged), TMR_UPD_PID='120000', TMR_UPD_PORT=str(port),
            TMR_UPD_ARGS='--no-browser', TMR_UPD_VERSION=version, TMR_UPD_KEY=FIXTURE_KEY,
            INSTANCE_TEST_SHAPE=shape,
        )
        result = subprocess.run(
            [POWERSHELL, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', str(script)],
            cwd=work, env=env, capture_output=True, timeout=20,
        )
        self.assertEqual(result.returncode, 0)
        self.assertEqual(neighbor.read_bytes(), b'unrelated')
        log = (work / 'update.log').read_text(encoding='utf-8-sig')
        for item in (FIXTURE_KEY, 'Update-Challenge', 'Update-Version', PROOF_FIELD):
            self.assertFalse(item in log or item.encode() in result.stdout + result.stderr,
                             'Startup handshake metadata appeared in helper output')
        backup = target.with_suffix('.exe.old')
        return target.read_bytes(), backup.read_bytes() if backup.exists() else None, log

    @unittest.skipUnless(os.name == 'nt' and POWERSHELL, 'Нужен Windows PowerShell')
    def test_update_instance_real_powershell_and_loopback_info(self):
        cases = (
            ('genuine', FIXTURE_KEY, state.VERSION, b'candidate', None, 'is ready'),
            ('foreign', '4a' * 32, state.VERSION, b'candidate', b'previous', 'timed out'),
            ('wrong-version', FIXTURE_KEY, '0.0.0', b'candidate', b'previous', 'timed out'),
            ('hung', '', state.VERSION, b'candidate', b'previous', 'timed out'),
            ('busy', FIXTURE_KEY, state.VERSION, b'previous', b'known good', 'still using'),
        )
        with socket.socket() as no_api:
            no_api.bind(('127.0.0.1', 0))
            cases += (('no-api', FIXTURE_KEY, state.VERSION, b'candidate', b'previous', 'timed out'),)
            for shape, instance_key, version, expected_target, expected_backup, message in cases:
                with self.subTest(shape=shape), patch.object(updater, '_STARTUP_KEY', instance_key):
                    work = self.work / shape
                    work.mkdir()
                    if shape == 'busy':
                        (work / 'fixture.exe.old').write_bytes(b'known good')
                    port = no_api.getsockname()[1] if shape == 'no-api' else self.port
                    target, backup, log = self.run_helper(work, port, version, shape)
                    self.assertEqual((target, backup), (expected_target, expected_backup))
                    self.assertIn(message, log)
