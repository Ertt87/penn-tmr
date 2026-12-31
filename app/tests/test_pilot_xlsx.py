"""Проверка реального приёмника. TMR_TEST_PILOT_EXE указывает на временную сборку."""
from contextlib import contextmanager
import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import unittest


@unittest.skipUnless(os.environ.get('TMR_TEST_PILOT_EXE'), 'Нужна временная сборка TMR_TEST_PILOT_EXE')
class PilotExcelExe(unittest.TestCase):
    def setUp(self):
        self.exe = Path(os.environ['TMR_TEST_PILOT_EXE']).resolve(strict=True)
        tmp = tempfile.TemporaryDirectory(prefix='Проверка книги ')
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.env = dict(os.environ, PATH='', TEMP=tmp.name, TMP=tmp.name,
                        TMR_DATA_DIR=str(self.base / 'forbidden'), TMR_CONFIG_PATH=str(self.base / 'unused'))

    def cli(self, *args, code=0):
        result = subprocess.run([self.exe, *args], cwd=self.base, env=self.env, capture_output=True,
                                encoding='utf-8', timeout=120)
        text = result.stdout + result.stderr
        self.assertEqual(result.returncode, code, text)
        self.assertNotIn('Traceback', text)
        return text

    @contextmanager
    def serve(self, profile):
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            self.port = sock.getsockname()[1]
        log = self.base / f'{self.port}.log'
        with log.open('wb') as out:
            process = subprocess.Popen([self.exe, 'serve', '--profile', profile, '--port', str(self.port)],
                                       cwd=self.base, env=self.env, stdout=out, stderr=subprocess.STDOUT)
            try:
                deadline = time.monotonic() + 20
                while f'127.0.0.1:{self.port}/' not in log.read_text(encoding='utf-8'):
                    if process.poll() is not None or time.monotonic() >= deadline:
                        self.fail(log.read_text(encoding='utf-8'))
                    time.sleep(.05)
                info = self.api('info')
                self.assertIs(info['pilotReceiver'], True)
                self.assertEqual(info['port'], self.port)
                self.assertRegex(info['version'], r'^\d+\.\d+\.\d+$')
                yield info['version']
            finally:
                if process.poll() is None:
                    process.terminate()
                process.wait(timeout=10)

    def api(self, route, payload=None, status=200):
        connection = http.client.HTTPConnection('127.0.0.1', self.port, timeout=120)
        try:
            connection.request('GET' if payload is None else 'POST', '/api/' + route,
                               None if payload is None else json.dumps(payload), {'Content-Type': 'application/json'})
            response = connection.getresponse()
            body = response.read()
            self.assertEqual(response.status, status, body[:300])
            return body if route == 'export.xlsx' else json.loads(body)
        finally:
            connection.close()

    def test_export_import_restart_history_and_restore(self):
        self.assertIn('--import', self.cli('--help'))
        source, target, book = (self.base / name for name in ('Источник', 'Приёмник', 'Моя книга.xlsx'))
        groups = ['Стенд А', 'Стенд Б']
        base = dict(group=groups[0], date='2026-11-23', heads=10, fed=500, dm=40)
        intakes = [dict(base, ref=20, refdm=30, milk=31.257, headsManual=True, headsSource='manual'),
                   dict(base, ref=0, group=groups[1], milk=25.5),
                   dict(base, date='2026-11-24', refNone=True)]
        records = [dict(id='settings', kind='settings', data=dict(groups=groups, users=['Синтетика'])),
                   dict(id='s', kind='session', data=dict(group=groups[0], date=base['date'], kind='TMR',
                        samples=[dict(type='fresh', w=[50, 200, 150, 100])], ndf=30)),
                   dict(id='dry', kind='dm', data=dict(date=base['date'], feed='Силос', method='dry',
                        reps=[dict(tare=20, wet=120, dry=60)], dm=40))]
        records.extend(dict(id=f'i{i}', kind='intake', data=d) for i, d in enumerate(intakes))
        self.cli('admin', 'init', source)
        self.cli('admin', 'init', target)
        with self.serve(source) as version:
            original = self.api('push', dict(client=version, records=records))
            book.write_bytes(self.api('export.xlsx'))
        self.cli('--import', book, code=2)
        self.cli('--import', book, '--profile', target, '--profile', source, code=2)
        self.cli('--import', book, '--profile', target, '--force', code=2)
        self.cli('--import', book, '--profile', source, code=1)
        self.cli('--import', book, '--profile', self.base, code=1)
        new = self.base / 'Сразу после init'
        self.cli('admin', 'init', new)
        self.assertIn('tmr-preimport-', self.cli('--import', book, '--profile', new))
        with self.serve(new):
            self.assertEqual(len(self.api('sync')['records']), len(records))
        forbidden = self.base / 'Запрещённый режим'
        self.cli('admin', 'init', forbidden)
        config = forbidden / 'config.json'
        options = json.loads(config.read_text(encoding='utf-8'))
        options['dairyplan']['allowLive'] = True
        config.write_text(json.dumps(options), encoding='utf-8')
        self.assertIn('allowLive', self.cli('--import', book, '--profile', forbidden, code=1))
        self.assertFalse((forbidden / 'data').exists())
        secret_files = [target / name for name in ('agent.token', 'config.json')]
        before = [f.read_bytes() for f in secret_files]
        with self.serve(target):
            empty = self.api('sync')
            self.assertEqual(empty['records'], [])
            self.assertNotEqual(empty['dbId'], original['dbId'])
            self.assertIn('уже открыт', self.cli('--import', book, '--profile', target, code=1))
            for route in ('import', 'import.xlsx'):
                self.api(route, {}, status=404)
        broken = self.base / 'обрыв.xlsx'
        broken.write_bytes(book.read_bytes()[:256])
        self.assertIn('Повреждённая', self.cli('--import', broken, '--profile', target, code=1))
        self.assertIn('tmr-preimport-', self.cli('--import', book, '--profile', target))
        with self.serve(target):
            first = self.api('sync')
            self.assertEqual((first['dbId'], first['epoch']), (empty['dbId'], empty['epoch']))
            self.assertEqual(len(first['records']), len(records))
            saved = first['records']
            settings = next(r['data'] for r in saved if r['kind'] == 'settings')
            self.assertEqual(settings, dict(groups=groups, mixers=[], opers=[]))
            self.assertEqual(next(r['data']['dm'] for r in saved if r['kind'] == 'dm'), 40)
            session = next(r['data'] for r in saved if r['kind'] == 'session')
            self.assertEqual(session['samples'][0]['w'], [50, 200, 150, 100])
            self.assertCountEqual([r['data'] for r in saved if r['kind'] == 'intake'], intakes)
            state = self.api('dairyplan/state')
            self.assertEqual((state['mode'], state['allowLive'], state['configs'], state['highSeq']),
                             ('off', False, [], 0))
        self.assertIn('уже загружены', self.cli('--profile', target, '--import', book))
        backup, = (target / 'data/backup').glob('tmr-preimport-*.sqlite')
        with self.serve(target) as version:
            self.assertEqual(self.api('sync'), first)
            row = next(r for r in saved if r['data'].get('milk') == 31.257)
            history = 'history?id=' + row['id']
            self.assertEqual(self.api(history)['versions'], [])
            self.api('push', dict(client=version, records=[dict(row, data=dict(row['data'], milk=33))]))
            edited = self.api('sync')
            self.assertEqual(self.api(history)['versions'][0]['data'], row['data'])
        self.cli('--import', book, '--profile', target, code=1)
        with self.serve(target):
            self.assertEqual(self.api('sync'), edited)
            self.assertEqual(len(self.api(history)['versions']), 1)
            self.api('backup/restore', dict(name=backup.name))
            restored = self.api('sync')
            self.assertEqual(restored['records'], [])
            self.assertEqual(restored['dbId'], empty['dbId'])
            self.assertNotEqual(restored['epoch'], empty['epoch'])
        self.assertEqual(before, [f.read_bytes() for f in secret_files])
        self.assertFalse((self.base / 'forbidden').exists())


if __name__ == '__main__':
    unittest.main()
