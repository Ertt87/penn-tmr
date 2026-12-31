"""Испытания помощника Windows на текстовых файлах и моделируемых процессах."""
import hashlib
import hmac
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
with tempfile.TemporaryDirectory(prefix='tmr-update-import-') as _isolated:
    with patch.dict(os.environ, TMR_DATA_DIR=_isolated, TMR_CONFIG_PATH=str(Path(_isolated) / 'config.json')):
        from srv import state, updater

POWERSHELL = shutil.which('powershell.exe')
VERSION = '8.4.12'
FIXTURE_KEY = 'a5' * 32


class ReleaseUpdateStartupProof(unittest.TestCase):
    def test_release_update_proof_is_bound_to_this_launch_and_challenge(self):
        challenge = '0123456789abcdef' * 2
        with patch.object(updater, '_STARTUP_KEY', FIXTURE_KEY):
            expected = hmac.new(FIXTURE_KEY.encode(), challenge.encode(), hashlib.sha256).hexdigest()
            self.assertEqual(updater.startup_proof('127.0.0.1', challenge), expected)
            self.assertNotEqual(updater.startup_proof('127.0.0.1', '0' * 32), expected)
            self.assertEqual(updater.startup_proof('192.0.2.4', challenge), '')
            self.assertEqual(updater.startup_proof('127.0.0.1', None), '')
        with patch.object(updater, '_STARTUP_KEY', ''):
            self.assertEqual(updater.startup_proof('127.0.0.1', challenge), '')

    def test_release_update_offline_retry_preserves_target_and_old(self):
        storage = os.environ.get('BB_THREAD_STORAGE')
        with tempfile.TemporaryDirectory(dir=storage, prefix='tmr-update-offline-') as work:
            target = Path(work) / 'TMR-fixture.exe'
            old = target.with_suffix('.exe.old')
            target.write_bytes(b'version currently in use')
            old.write_bytes(b'known good binary')
            offline = state.HttpError('offline fixture', 502)
            with patch.object(updater, '_fetch_latest_release', side_effect=offline) as fetch:
                for _ in range(2):
                    with self.assertRaisesRegex(state.HttpError, 'offline fixture'):
                        updater.stage_verified_update(target)
            self.assertEqual(fetch.call_count, 2)
            self.assertEqual(target.read_bytes(), b'version currently in use')
            self.assertEqual(old.read_bytes(), b'known good binary')
            self.assertCountEqual(Path(work).iterdir(), [target, old])


@unittest.skipUnless(os.name == 'nt' and POWERSHELL, 'Нужен Windows PowerShell')
class ReleaseUpdateWindowsHelper(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir=os.environ.get('BB_THREAD_STORAGE'), prefix='tmr-update-helper-')
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)
        self.target = self.work / 'TMR-fixture.exe'
        self.old = self.work / 'TMR-fixture.exe.old'
        self.staged = self.work / 'TMR-fixture.exe.new'
        self.target.write_text('installed binary', encoding='ascii')
        self.staged.write_text('staged binary', encoding='ascii')

    def run_helper(self, scenario):
        source, call = updater._powershell_helper_script().rsplit('\n', 1)
        self.assertEqual(call, 'Invoke-Update')
        script = self.work / 'helper.ps1'
        script.write_text(source + '\n' + r"""
$shape = $env:RELEASE_TEST_SCENARIO
$calls = [Collections.Generic.List[object]]::new()
function Get-Process {
    param($Id, $ErrorAction)
    if ($shape -eq 'previous-running') {
        $process = [PSCustomObject]@{}
        Add-Member -InputObject $process -MemberType ScriptMethod -Name WaitForExit -Value { return $false }
        return $process
    }
}
function Test-TargetRunning {
    return ($shape -eq 'other-before' -or ($shape -eq 'other-after' -and $calls.Count -gt 0))
}
function Start-Sleep { param($Milliseconds) }
function Start-Process {
    param($FilePath, $ArgumentList, $WorkingDirectory, $WindowStyle, [switch]$PassThru)
    if ($FilePath -ne $target -or $WorkingDirectory -ne $workDir -or -not $PassThru) {
        throw 'Unexpected launch path'
    }
    $keySet = $env:TMR_UPDATE_STARTUP_KEY -ceq $startupKey
    $calls.Add(@{ binary = [IO.File]::ReadAllText($FilePath); hasKey = $keySet })
    if ($shape -eq 'start-failed' -and $keySet) { throw 'synthetic start failure' }
    return [PSCustomObject]@{ HasExited = $keySet -and $shape -in @('early-exit', 'other-after') }
}
function Read-UpdateInfo($port, $challenge) {
    if ($shape -eq 'unreachable') { throw 'synthetic timeout' }
    if ($shape -eq 'actual-port' -and $port -ne 29092) { throw 'wrong port' }
    $key = $startupKey
    if ($shape -eq 'foreign-version-match') { $key = 'f' * 64 }
    $v = $expectedVersion
    if ($shape -eq 'own-version-mismatch') { $v = '8.4.11' }
    $ascii = [Text.Encoding]::ASCII
    $hmac = [Security.Cryptography.HMACSHA256]::new($ascii.GetBytes($key))
    try { $proof = [BitConverter]::ToString($hmac.ComputeHash($ascii.GetBytes($challenge))).Replace('-', '').ToLowerInvariant() }
    finally { $hmac.Dispose() }
    return [PSCustomObject]@{ port = $port; version = $v; updateStartupProof = $proof }
}
if ($shape -eq 'actual-port') {
    [IO.File]::WriteAllText((Join-Path $dataDir '.instance.json'), '{"pid": 12, "port": 29092}')
}
$lock = $null
try {
    if ($shape -eq 'swap-blocked') { $lock = [IO.File]::Open($staged, 'Open', 'Read', 'None') }
    if ($shape -eq 'helper-locked') { $lock = [IO.File]::Open("$target.update.lock", 'OpenOrCreate', 'ReadWrite', 'None') }
    Invoke-Update -readyTimeout 0 -imageExitTimeout 0
} finally {
    if ($lock) { $lock.Dispose() }
}
ConvertTo-Json -Compress -InputObject @($calls.ToArray())
""", encoding='utf-8-sig')
        env = {key: os.environ[key] for key in ('SystemRoot', 'WINDIR', 'PATH') if key in os.environ}
        env.update(TEMP=str(self.work), TMP=str(self.work), RELEASE_TEST_SCENARIO=scenario,
                   TMR_UPD_TARGET=str(self.target), TMR_UPD_STAGED=str(self.staged),
                   TMR_UPD_DATA=str(self.work), TMR_UPD_PID='120000', TMR_UPD_PORT='29091',
                   TMR_UPD_ARGS='--no-browser', TMR_UPD_VERSION=VERSION, TMR_UPD_KEY=FIXTURE_KEY)
        result = subprocess.run(
            [POWERSHELL, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', str(script)],
            cwd=self.work, env=env, capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def assert_retained(self, binary):
        self.assertEqual(self.target.read_text(encoding='ascii'), binary)
        self.assertTrue(self.old.is_file())

    def test_release_update_waits_for_previous_process_and_other_target_users(self):
        self.old.write_bytes(b'known good')
        for scenario in ('previous-running', 'other-before', 'helper-locked'):
            with self.subTest(scenario=scenario):
                self.assertEqual(self.run_helper(scenario), [])
                self.assert_retained('installed binary')
                self.assertEqual(self.old.read_bytes(), b'known good')
                self.assertEqual(self.staged.read_bytes(), b'staged binary')

    def test_release_update_only_genuine_target_version_clears_backups(self):
        launches = [{'binary': 'staged binary', 'hasKey': True}]
        self.assertEqual(self.run_helper('actual-port'), launches)
        self.assertEqual(self.target.read_bytes(), b'staged binary')
        self.assertFalse(self.old.exists())

    def test_release_update_preserves_old_across_unconfirmed_retries(self):
        cases = ('unreachable', 'foreign-version-match', 'own-version-mismatch')
        previous = 'installed binary'
        for i, scenario in enumerate(cases):
            staged = f'pending binary {i}'
            self.staged.write_text(staged, encoding='ascii')
            self.assertEqual(self.run_helper(scenario), [{'binary': staged, 'hasKey': True}])
            self.assert_retained(staged)
            self.assertEqual(self.old.read_text(encoding='ascii'), 'installed binary')
            if i > 0:
                pending = [p.read_text(encoding='ascii') for p in self.work.glob('*.old.pending.*')]
                self.assertIn(previous, pending)
            previous = staged
        self.staged.write_bytes(b'confirmed binary')
        self.assertEqual(self.run_helper('ready'), [{'binary': 'confirmed binary', 'hasKey': True}])
        self.assertEqual(self.target.read_bytes(), b'confirmed binary')
        self.assertEqual(list(self.work.glob('*.old*')), [])

    def test_release_update_restores_previous_binary_after_exit_or_launch_failure(self):
        launches = [{'binary': 'staged binary', 'hasKey': True}, {'binary': 'installed binary', 'hasKey': False}]
        for scenario, old_bytes in (('early-exit', b'installed binary'), ('start-failed', b'older known good')):
            with self.subTest(scenario=scenario):
                if scenario == 'start-failed':
                    self.old.write_bytes(old_bytes)
                self.staged.write_bytes(b'staged binary')
                self.assertEqual(self.run_helper(scenario), launches)
                self.assert_retained('installed binary')
                self.assertEqual(self.old.read_bytes(), old_bytes)

    def test_release_update_leaves_live_binary_in_place_even_after_bootloader_exit(self):
        self.assertEqual(self.run_helper('other-after'), [{'binary': 'staged binary', 'hasKey': True}])
        self.assert_retained('staged binary')
        self.assertEqual(self.old.read_bytes(), b'installed binary')

    def test_release_update_swap_failure_restarts_unchanged_binary_and_keeps_backup(self):
        self.old.write_bytes(b'older known good')
        self.assertEqual(self.run_helper('swap-blocked'), [{'binary': 'installed binary', 'hasKey': False}])
        self.assert_retained('installed binary')
        self.assertEqual(self.old.read_bytes(), b'older known good')
        self.assertEqual(self.staged.read_bytes(), b'staged binary')


if __name__ == '__main__':
    unittest.main()
