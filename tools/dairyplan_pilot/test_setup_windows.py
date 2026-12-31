"""Испытание мастера с распакованными EXE, отдельными портами и синтетикой."""

import argparse
from contextlib import closing, contextmanager
from copy import deepcopy
import ctypes
from ctypes import wintypes
from datetime import date, timedelta
import http.client
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import setup_core as core
from dairyplan_agent.config import ConfigError


@contextmanager
def running(command, folder, name):
    with (folder / f'{name}.log').open('xb') as output:
        child = subprocess.Popen([str(part) for part in command], cwd=folder, stdin=subprocess.DEVNULL,
                                 stdout=output, stderr=subprocess.STDOUT,
                                 creationflags=subprocess.CREATE_NEW_PROCESS_GROUP)
        try:
            yield child
        finally:
            if child.poll() is None:
                try:
                    child.send_signal(signal.CTRL_BREAK_EVENT)
                    child.wait(timeout=5)
                except (OSError, subprocess.TimeoutExpired):
                    child.terminate()
                    child.wait(timeout=10)


def wait_for(child, check, label):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        if child.poll() is not None:
            raise RuntimeError(f'{label}: процесс завершился с кодом {child.returncode}.')
        if check():
            return
        time.sleep(.15)
    raise RuntimeError(f'Истекло время ожидания: {label}.')


def free_port():
    with socket.socket() as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def request(port, endpoint, value=None):
    with closing(http.client.HTTPConnection('127.0.0.1', port, timeout=5)) as conn:
        if value is None:
            conn.request('GET', endpoint)
        else:
            conn.request('POST', endpoint, core.json_bytes(value), {'Content-Type': 'application/json'})
        response = conn.getresponse()
        result = json.loads(response.read())
        if response.status != 200:
            raise RuntimeError(f'{endpoint}: HTTP {response.status}, {result}')
        return result


def frame(day, compact=False):
    stamp = day.strftime('%Y%m%d') if compact else day.isoformat()
    times = [t if compact else t + ':00' for t in ('06:00', '05:25', '05:55')]
    checked, start, end = times
    mass = '100,50' if compact else '100.50'
    groups = f'1\t{mass}\t5\t{stamp}\t{start}\t{end}\tkg\r\n'
    sessions = f'{stamp}\t{checked}\t{stamp}\t{start}\t{end}\t1\t1\t{mass}\t5\t0\tkg\r\n'
    combined = f'BEGIN\t{stamp}\t{checked}\r\nG\t{groups}S\t{sessions}ROWS\t1\t1\r\n$\r\n'
    return combined.encode('ascii'), groups.encode('ascii'), sessions.encode('ascii')


@contextmanager
def exclusively_open(path):
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.CreateFileW.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                                   wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE)
    kernel.CreateFileW.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    handle = kernel.CreateFileW(str(path), 0x40000000, 0, None, 3, 0x80, None)
    if handle == wintypes.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        yield
    finally:
        kernel.CloseHandle(handle)


# Значения задаёт только явный запуск с --kit и --work.
KIT = WORK = POWERSHELL = None


class WindowsSetup(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if KIT is None:
            raise unittest.SkipTest('Нужны распакованные EXE: запустите файл с --kit и --work.')

    def setUp(self):
        self.base = WORK / self._testMethodName
        self.base.mkdir()
        self.report_folder = self.base / 'Отчёты стенда'
        self.report_folder.mkdir()
        self.day = date.today() - timedelta(days=2)
        self.agent = core.agent_exe(KIT / '02-agent')
        self.tmr = KIT / '01-receiver/TMR-Pilot.exe'
        self.settings = self.base / 'Пакет оператора.json'
        self.receiver_profile = self.base / 'Приёмник пилота'
        self.token = self.receiver_profile / 'agent.token'

    def cli(self, *args):
        result = subprocess.run([str(self.tmr), *(str(arg) for arg in args)], cwd=self.base, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, encoding='utf-8', timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr or result.stdout)
        return result.stdout

    @contextmanager
    def receiver(self):
        self.cli('admin', 'init', self.receiver_profile)
        port = free_port()
        url = f'http://127.0.0.1:{port}'
        with running((self.tmr, 'serve', '--profile', self.receiver_profile, '--port', port), self.base, 'receiver') as child:
            log = self.base / 'receiver.log'
            wait_for(child, lambda: f'127.0.0.1:{port}/' in log.read_text(encoding='utf-8'), 'приёмник')
            yield port, url

    def register(self, port, url, *, version=1):
        calendar = {'version': version, 'sourceId': 'wizard-test', 'sourceEpoch': 'origin-1', 'streamId': 'report-1',
                    'scope': 'test-area', 'from': (self.day if version == 1 else date.today() + timedelta(days=3)).isoformat(),
                    'offset': '+07:00', 'dayStart': '04:00', 'schedule': 1, 'staleSeconds': 60,
                    'graceMinutes': 30, 'toleranceG': 0, 'allowZero': False,
                    'slots': [{'id': 'am', 'start': '05:00', 'end': '07:00'}],
                    'mappings': [{'group': 1, 'groupId': 'test-1', 'name': 'Группа стенда'}]}
        if version == 1:
            info = request(port, '/api/info')
            self.assertIs(info['pilotReceiver'], True)
            self.assertEqual(info['port'], port)
            self.assertRegex(info['version'], r'^\d+\.\d+\.\d+$')
            request(port, '/api/push', {'client': info['version'], 'records': [
                {'id': 'settings', 'kind': 'settings', 'data': {'groups': ['Группа стенда']}}]})
        _, state = core.request(url, 'state')
        req = self.base / f'calendar-{version}-registration.json'
        req.write_bytes(core.json_bytes(dict(expectedDbId=state['dbId'], expectedEpoch=state['epoch'],
                                             expectedRev=state['rev'], confirm=True, author='Администратор стенда',
                                             reason='Календарь испытаний', config=calendar)))
        self.cli('admin', '--port', port, '--config', self.receiver_profile / 'config.json', 'config', req)
        return calendar

    def prepare(self, url, **overrides):
        bind, versions = core.transferred(str(self.settings), '', '')
        args = dict(enabled_binding=bind, versions=versions, address=url, mode='archive',
                    date=self.day.isoformat(), report_folder=str(self.report_folder), filenames={'combined': 'Combined.tsv'},
                    fmt='iso', encoding='utf-8', token_path=str(self.token), ca_path='')
        args.update(overrides)
        return core.make_plan(**args)

    def synchronize(self, profile):
        core.before_launch(self.agent, profile)
        result = core.call_agent(self.agent, profile.path, 'sync')
        self.assertEqual(result.returncode, 0, core.sync_result(result))
        counts = json.loads(result.stdout.splitlines()[-1])['counts']
        self.assertEqual((counts['errorReports'], counts['queued']), (0, 0))
        return counts

    def test_local_archive_and_pending_request(self):
        with self.receiver() as (port, url):
            with self.assertRaisesRegex(ConfigError, 'администратор должен зарегистрировать'):
                core.export_handoff(str(port), self.settings)
            calendars = [self.register(port, url, version=i) for i in (1, 2)]
            core.export_handoff(str(port), self.settings)
            bind, versions = core.transferred(str(self.settings), '', '')
            self.assertEqual(calendars, versions)
            self.assertNotIn(self.token.read_bytes(), self.settings.read_bytes())
            with self.assertRaisesRegex(ConfigError, 'уже существует'):
                core.export_handoff(str(port), self.settings)
            binding_file, calendar_file = self.base / 'binding.json', self.base / 'calendar.json'
            binding_file.write_text(json.dumps(bind), encoding='utf-8-sig')
            calendar_file.write_text(json.dumps(versions[0], ensure_ascii=False), encoding='utf-8-sig')
            self.assertEqual(core.transferred('', str(binding_file), str(calendar_file)), (bind, versions[:1]))
            calendar_file.write_bytes(core.json_bytes(versions))
            self.assertEqual(core.transferred('', str(binding_file), str(calendar_file)), (bind, versions))
            plan = self.prepare(url)
            core.check_plan(self.agent, plan)
            run = request(port, '/api/dairyplan/run', {})['manualRun']
            self.assertEqual(run['status'], 'queued')
            for _ in range(3):
                core.probe(plan)
            state = core.request(url, 'state')[1]
            self.assertEqual(state['manualRun'], run)
            self.assertEqual((state['lastSeen'], state['highSeq']), (None, 0))
            name = 'Профиль архива'
            report = self.report_folder / 'Combined.tsv'
            with self.assertRaisesRegex(ConfigError, 'нет Combined.tsv'):
                core.create_profile(self.base, name, plan)
            self.assertFalse((self.base / name).exists())
            report.touch()
            with self.assertRaisesRegex(ConfigError, 'пуст'):
                core.create_profile(self.base, name, plan)
            report.write_bytes(frame(self.day)[0][:-3])
            with self.assertRaisesRegex(ConfigError, 'закрытый кадр'):
                core.create_profile(self.base, name, plan)
            report.write_bytes(frame(self.day + timedelta(days=1))[0])
            with self.assertRaisesRegex(ConfigError, 'Нет читаемых MSes'):
                core.create_profile(self.base, name, plan)
            report.write_bytes(frame(self.day)[0])
            profile = core.create_profile(self.base, name, plan)
            self.assertNotIn(self.token.read_bytes(), profile.raw)
            original = profile.raw
            with self.assertRaisesRegex(ConfigError, 'новое имя'):
                core.create_profile(self.base, name, plan)
            self.assertEqual(profile.path.read_bytes(), original)
            with exclusively_open(report):
                with self.assertRaisesRegex(ConfigError, 'дождитесь освобождения файла'):
                    core.before_launch(self.agent, profile)
            self.assertFalse((profile.path.parent / 'data/archive.sqlite').exists())
            profile = core.open_profile(profile.path)
            counts = self.synchronize(profile)
            self.assertEqual((counts['newMses'], counts['newGroups'], counts['delivered']), (1, 1, 2))
            self.assertEqual(self.synchronize(profile)['delivered'], 0)
            self.assertEqual(core.request(url, 'state')[1]['highSeq'], 2)
            with sqlite3.connect(self.receiver_profile / 'data/tmr.sqlite') as db:
                self.assertEqual(db.execute('SELECT kind FROM dp_archive ORDER BY kind').fetchall(),
                                 [('archive_group',), ('archive_mses',)])
                self.assertEqual(db.execute('SELECT COUNT(*) FROM dp_link').fetchone()[0], 0)
                self.assertEqual(db.execute('SELECT COUNT(*) FROM dp_slot WHERE version IS NOT NULL OR closure IS NOT NULL')
                                 .fetchone()[0], 0)

    def test_https_compact_and_reopen(self):
        with self.receiver() as (port, url):
            self.register(port, url)
            core.export_handoff(str(port), self.settings)
            certs = self.base / 'Ключи стенда'
            subprocess.run([POWERSHELL, '-NoProfile', '-NonInteractive', '-File',
                            str(KIT / '01-receiver/New-PilotTls.ps1'), '-ReceiverIp', '127.0.0.1',
                            '-OutputDirectory', str(certs)], cwd=self.base, check=True, stdout=subprocess.PIPE, timeout=30)
            tls_port = free_port()
            tls_url = f'https://127.0.0.1:{tls_port}'
            cert, key = certs / 'server.pem', certs / 'private.pem'
            command = (self.tmr, 'proxy', '--listen', '127.0.0.1', '--agent-ip', '127.0.0.1', '--port', tls_port,
                       '--upstream-port', port, '--cert', cert, '--key', key)
            with running(command, self.base, 'https-proxy') as proxy:
                def tls_ready():
                    try:
                        return core.request(tls_url, 'state', context=core.make_context(cert.read_bytes()))[0] == 404
                    except ConfigError:
                        return False

                wait_for(proxy, tls_ready, 'HTTPS-прокси с одноразовым сертификатом')
                _, groups, sessions = frame(self.day, compact=True)
                (self.report_folder / 'Группы.tsv').write_bytes(groups)
                (self.report_folder / 'Сеансы.tsv').write_bytes(sessions)
                values = dict(fmt='compact', encoding='cp1251', filenames={'sessions': 'Сеансы.tsv', 'groups': 'Группы.tsv'})
                plan = self.prepare(tls_url, ca_path=str(cert), **values)
                core.check_plan(self.agent, plan)
                core.probe(plan)
                with self.assertRaisesRegex(ConfigError, 'сертификат не подтверждён'):
                    core.probe(self.prepare(tls_url, **values))
                with self.assertRaisesRegex(ConfigError, 'имя/IP в SAN'):
                    core.probe(self.prepare(f'https://localhost:{tls_port}', ca_path=str(cert), **values))
                with self.assertRaisesRegex(ConfigError, 'Закрытый ключ'):
                    self.prepare(tls_url, ca_path=str(key), **values)
                profile = core.create_profile(self.base, 'Профиль HTTPS', plan)
                self.assertEqual((profile.path.parent / 'trust/ca.pem').read_bytes(), cert.read_bytes())
                counts = self.synchronize(profile)
                self.assertEqual((counts['newMses'], counts['newGroups'], counts['delivered']), (1, 1, 2))
                self.assertEqual(core.request(url, 'state')[1]['highSeq'], 2)

    def test_passive_rejections_and_background_sync(self):
        with self.receiver() as (port, url):
            self.register(port, url)
            core.export_handoff(str(port), self.settings)
            wrong = self.base / 'Неверный агент.token'
            wrong.write_bytes(b'A' * 64)
            with self.assertRaisesRegex(ConfigError, 'отклонил токен'):
                core.probe(self.prepare(url, mode='passive', token_path=str(wrong)))
            with self.assertRaisesRegex(ConfigError, 'Для двух ПК нужен HTTPS'):
                self.prepare('http://localhost', mode='passive')
            with self.assertRaisesRegex(ConfigError, 'действительную дату'):
                self.prepare(url, date='2030-02-30')
            bind, _ = core.transferred(str(self.settings), '', '')
            with self.assertRaisesRegex(ConfigError, 'Не совпали база или эпоха'):
                core.probe(self.prepare(url, mode='passive', enabled_binding={**bind, 'epoch': 'different'}))
            plan = self.prepare(url, mode='passive')
            (self.report_folder / 'Combined.tsv').write_bytes(frame(self.day)[0])
            profile = core.create_profile(self.base, 'Пассивный профиль', plan)
            core.before_launch(self.agent, profile)
            with running((self.agent, '--config', profile.path, 'run'), self.base, 'agent') as agent:
                wait_for(agent, lambda: core.request(url, 'state')[1]['highSeq'] > 0, 'фоновая доставка')
                pending = core.call_agent(self.agent, profile.path, 'sync')
                self.assertIn(pending.returncode, (0, 4), pending.stderr)
                self.assertIn('Заявка передана', core.sync_result(pending))
                with self.assertRaisesRegex(ConfigError, 'Журнал уже открыт'):
                    core.update_connection(profile, core.saved_plan(profile))
            previous = deepcopy(profile.config)
            original_secret = (profile.path.parent / previous['receiver']['tokenFile']).read_bytes()
            journal = profile.path.parent / previous['journal']
            journal_bytes = journal.read_bytes()
            update = core.saved_plan(profile, address=url + '/')
            core.probe(update)
            profile = core.update_connection(profile, update)
            self.assertEqual(previous, profile.config)
            self.assertEqual(journal_bytes, journal.read_bytes())
            self.assertEqual(original_secret, (profile.path.parent / previous['receiver']['tokenFile']).read_bytes())
            self.assertFalse(core.request(url, 'state')[1].get('reviewReason') == 'gap')
            target = self.base / 'Скопированный комплект'
            shutil.copytree(self.agent.parent, target)
            self.agent = core.agent_exe(target)
            self.assertEqual(self.synchronize(profile)['delivered'], 0)
            # Существующий агент закрепляет абсолютные пути в журнале. При переносе
            # самого начатого профиля остаётся прежний журнал и понятная диагностика.
            copy = self.base / 'Копия начатого профиля'
            shutil.copytree(profile.path.parent, copy)
            moved = core.open_profile(copy / core.PROFILE)
            result = core.call_agent(self.agent, moved.path, 'sync')
            self.assertEqual(result.returncode, 2, core.sync_result(result))
            self.assertIn('Восстановите прежние пути', core.sync_result(result))
            self.assertEqual(journal_bytes, (copy / previous['journal']).read_bytes())


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--kit', required=True, type=Path)
    parser.add_argument('--work', required=True, type=Path)
    opts = parser.parse_args()
    KIT = opts.kit.resolve(strict=True)
    WORK = opts.work.resolve()
    POWERSHELL = shutil.which('pwsh')
    storage = Path(os.environ['BB_THREAD_STORAGE']).resolve(strict=True)
    if os.name != 'nt' or not POWERSHELL or WORK == storage or not WORK.is_relative_to(storage):
        parser.error('Нужны Windows, доступный pwsh и новый каталог внутри BB_THREAD_STORAGE.')
    WORK.mkdir()
    process_temp = WORK / 'Временные файлы'
    process_temp.mkdir()
    for key in list(os.environ):
        if key.upper().startswith(('PYTHON', 'PYINSTALLER', 'TMR_')):
            del os.environ[key]
    os.environ.update(PATH=str(Path(os.environ['SystemRoot']) / 'System32'), TMP=str(process_temp), TEMP=str(process_temp))
    if shutil.which('python') or shutil.which('py'):
        parser.error('Python должен отсутствовать в PATH проверяемых EXE.')
    unittest.main(argv=[sys.argv[0]], verbosity=2)
