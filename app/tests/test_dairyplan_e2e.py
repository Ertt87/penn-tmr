"""Synthetic acceptance through the real HTTP handler and the agent CLI.

Run from the repository root: python -I -B -X utf8 app/tests/test_dairyplan_e2e.py -v
Set DP_E2E_CHROME to a Chromium executable to include browser tests. Optionally
set DP_E2E_ARTIFACTS to a writable folder for traffic traces and screenshots.
Set DP_E2E_AGENT_EXE to exercise a packaged agent instead of the source CLI.
"""

import datetime as dt
import hashlib
import http.client
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from unittest.mock import patch
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parents[2]
AGENT = 'synthetic-agent-' + 'a' * 32
ADMIN = 'synthetic-admin-' + 'b' * 32
IDENTITY = dict(sourceId='e2e-farm', sourceEpoch='e2e-install', streamId='e2e-stream', scope='e2e-hall')
GROUPS = ('Синтетическая А', 'Синтетическая Б')
ZONE = dt.timezone(dt.timedelta(hours=7))
PREFIX = '/api/dairyplan/'


def write_json(path, body):
    path.write_text(json.dumps(body, ensure_ascii=False), encoding='utf-8')


def digest(data):
    return hashlib.sha256(data).hexdigest()


def tsv(*fields):
    return ('\t'.join(map(str, fields)) + '\r\n').encode('ascii')


class DairyPlanAcceptance(unittest.TestCase):
    def setUp(self):
        self.artifacts = os.environ.get('DP_E2E_ARTIFACTS')
        if self.artifacts:
            self.artifacts = Path(self.artifacts).resolve() / self._testMethodName
            self.artifacts.mkdir(parents=True, exist_ok=True)
        self.root = Path(tempfile.mkdtemp(dir=self.artifacts))
        cleanup_path = str(self.root)
        if os.name == 'nt' and not cleanup_path.startswith('\\\\?\\'):
            # Chrome can create paths beyond MAX_PATH even though the profile root is short.
            cleanup_path = ('\\\\?\\UNC\\' + cleanup_path[2:] if cleanup_path.startswith('\\\\')
                            else '\\\\?\\' + cleanup_path)
        self.addCleanup(shutil.rmtree, cleanup_path)
        self.receiver_dir = self.root / 'receiver'
        self.source_dir = self.root / 'source'
        self.receiver_dir.mkdir()
        self.source_dir.mkdir()
        for folder in ('reports', 'evidence', 'secrets', 'data'):
            (self.source_dir / folder).mkdir()
        self.report = self.source_dir / 'reports' / 'Combined.tsv'
        self.report.write_bytes(b'')
        (self.source_dir / 'secrets' / 'agent.token').write_text(AGENT, encoding='ascii')
        self.journal = self.source_dir / 'data' / 'agent.sqlite'
        config_path = self.receiver_dir / 'config.json'
        write_json(config_path, dict(telegram={}, backup_dir='', kepler={'token': ''},
                                    dairyplan=dict(agentToken=AGENT, adminToken=ADMIN, allowLive=True)))
        env = dict(TMR_DATA_DIR=str(self.receiver_dir), TMR_CONFIG_PATH=str(config_path),
                   TMR_QUIET='1', TMR_NO_UPDATE_CHECK='1', TMR_NO_BROWSER='1', TMR_NO_TRAY='1')
        self.enter_patch(patch.dict(os.environ, env))
        sys.path[:0] = [str(ROOT / 'app'), str(ROOT)]
        try:
            from dairyplan_agent.tests.windows_job import windows_job
            from srv import dairyplan, dairyplan_http, db, state
            from srv.http_api import Handler, Server
        finally:
            del sys.path[:2]
        self.windows_job = windows_job
        for key, value in (('DATA', str(self.receiver_dir)), ('DB_PATH', str(self.receiver_dir / 'tmr.sqlite')),
                           ('CONFIG', state.load_config())):
            self.enter_patch(patch.object(state, key, value))
        self.real_time = dairyplan.now
        self.time_shift = dt.timedelta()
        self.enter_patch(patch.object(dairyplan, 'now', lambda: self.real_time() + self.time_shift))
        self.instant = dt.datetime.now(ZONE).replace(second=0, microsecond=0)
        self.start = self.instant - dt.timedelta(minutes=16)
        self.end = self.instant - dt.timedelta(minutes=12)
        self.checked = self.instant - dt.timedelta(minutes=11)
        cut = (self.instant - dt.timedelta(hours=12)).time()
        self.day = (self.start.date() - dt.timedelta(days=self.start.time() < cut)).isoformat()
        self.config = dict(version=1, **IDENTITY, **{'from': self.day}, offset='+07:00',
                           dayStart=cut.strftime('%H:%M'), schedule=1, staleSeconds=1800,
                           graceMinutes=30, toleranceG=0, allowZero=False,
                           slots=[dict(id='test-slot', start=self.hm(-20), end=self.hm(-10))],
                           mappings=[dict(group=i, groupId='synthetic-' + str(i), name=name)
                                     for i, name in enumerate(GROUPS, 1)])
        self.traffic = []
        self.traffic_lock = threading.Lock()
        self.drop_seq = None
        test = self
        real_read = dairyplan_http._read

        def observed_read(handler):
            body = real_read(handler)
            handler._observed_request = body
            return body

        self.enter_patch(patch.object(dairyplan_http, '_read', side_effect=observed_read))

        class ObservedHandler(Handler):
            def send_json(self, obj, status=200):
                # Observe the real response. In one test lose a real stored receipt
                # after the handler has committed the original request.
                req = getattr(self, '_observed_request', None)
                self._observed_request = None
                path = urlsplit(self.path).path
                if path.startswith(PREFIX):
                    req_kind = None
                    req_calendar = None
                    if path == PREFIX + 'agent/run' and self.command == 'POST' and isinstance(req, dict):
                        if 'agentCalendarVersion' in req or 'agentCalendarHash' in req:
                            req_kind = 'calendar'
                            req_calendar = dict(
                                version=req.get('agentCalendarVersion'),
                                hash=req.get('agentCalendarHash'),
                                hasRunFields=any(k in req for k in (
                                    'runId', 'status', 'newEvents', 'delivered', 'reasonCode')),
                            )
                        else:
                            req_kind = 'run'
                    with test.traffic_lock:
                        dropped = path == PREFIX + 'import' and test.drop_seq is not None and (
                            obj.get('status') == 'stored' and obj.get('seq') == test.drop_seq)
                        if dropped:
                            test.drop_seq = None
                        test.traffic.append(dict(method=self.command, path=path, status=status,
                                                 dropped=dropped, reqKind=req_kind,
                                                 reqCalendar=req_calendar, body=obj))
                    if dropped:
                        self.close_connection = True
                        return
                return super().send_json(obj, status)

        db.init_db()
        self.server = Server(('127.0.0.1', 0), ObservedHandler)
        self.addCleanup(self.server.server_close)
        thread = threading.Thread(target=self.server.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(thread.join, 5)
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.save_trace)
        self.url = 'http://127.0.0.1:' + str(self.server.server_port)
        self.client_version = self.request('/api/info')['version']
        initial = self.api('state')
        self.binding = dict(expectedDbId=initial['dbId'], expectedEpoch=initial['epoch'])
        self.admin('config', config=self.config)
        self.agent_config = self.source_dir / 'agent.json'
        write_json(self.agent_config, dict(journal='data/agent.sqlite', evidenceDir='evidence',
                   inputs={'combined': 'reports/Combined.tsv'},
                   format=dict(encoding='utf-8', date_format='%Y-%m-%d', time_format='%H:%M:%S', decimal_mark='.'),
                   receiver=dict(url=self.url, dbId=initial['dbId'], epoch=initial['epoch'],
                                 tokenFile='secrets/agent.token'),
                   pollSeconds=1, timeoutSeconds=3, maxCheckDelayMinutes=60, versions=[self.config]))

    def enter_patch(self, manager):
        manager.start()
        self.addCleanup(manager.stop)

    def save_trace(self):
        if self.artifacts:
            write_json(self.artifacts / 'http.json', self.traffic)

    def hm(self, minutes):
        return (self.instant + dt.timedelta(minutes=minutes)).strftime('%H:%M')

    def request(self, path, body=None, expected=200, headers=None):
        connection = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=5)
        try:
            connection.request('POST' if body is not None else 'GET', path,
                               json.dumps(body).encode() if body is not None else None,
                               {'Content-Type': 'application/json', **(headers or {})})
            response = connection.getresponse()
            raw = response.read()
        finally:
            connection.close()
        self.assertEqual(response.status, expected, raw.decode('utf-8', 'replace'))
        self.assertNotIn(AGENT.encode(), raw)
        self.assertNotIn(ADMIN.encode(), raw)
        return json.loads(raw)

    def api(self, operation, *args, **kwargs):
        return self.request(PREFIX + operation, *args, **kwargs)

    def admin(self, operation, expected=200, **fields):
        state = self.api('state')
        return self.api(operation, dict(**self.binding, expectedRev=state['rev'], confirm=True,
                        author='Оператор стенда', reason='Сверено с синтетическим журналом', **fields),
                        expected=expected, headers={'X-DairyPlan-Admin': ADMIN})

    def agent_command(self, *args):
        exe = os.environ.get('DP_E2E_AGENT_EXE')
        program = [exe] if exe else [sys.executable, '-B', '-X', 'utf8', '-m', 'dairyplan_agent']
        return [*program, '--config', str(self.agent_config), *args]

    @contextmanager
    def owned_process(self, command, stdout, stderr):
        if os.name == 'nt':
            env = {**os.environ, 'TMP': str(self.root), 'TEMP': str(self.root)}
            with self.windows_job(command, cwd=ROOT, env=env, stdout=stdout, stderr=stderr) as proc:
                yield proc
            return
        proc = subprocess.Popen(command, cwd=ROOT, stdout=stdout, stderr=stderr)
        try:
            yield proc
        finally:
            if proc.poll() is None:
                proc.terminate()
            proc.wait(timeout=10)

    def capture_process(self, command, timeout):
        with tempfile.TemporaryFile(dir=self.root) as stdout, tempfile.TemporaryFile(dir=self.root) as stderr:
            with self.owned_process(command, stdout, stderr) as proc:
                code = proc.wait(timeout=timeout)
            stdout.seek(0)
            stderr.seek(0)
            return code, stdout.read().decode('utf-8'), stderr.read().decode('utf-8')

    def agent(self, *args, expected=0):
        code, stdout, stderr = self.capture_process(self.agent_command(*args), timeout=20)
        self.assertEqual(code, expected, stdout + stderr)
        self.assertNotIn(AGENT, stdout + stderr)
        return json.loads(stdout) if stdout.startswith('{') else stdout

    def start_agent(self):
        output = (self.artifacts or self.root) / 'agent-process.log'
        self.addCleanup(self.save_agent_log)
        with output.open('w', encoding='utf-8') as log:
            return self.enterContext(self.owned_process(self.agent_command('run'), log, log))

    def save_agent_log(self):
        log = self.journal.with_suffix('.sqlite.log')
        if self.artifacts and log.exists():
            (self.artifacts / 'agent.log').write_bytes(log.read_bytes())

    # Emulate only the external writer. The CLI reads actual input files and
    # independently parses, validates, archives and delivers every event.
    def mses(self, checked=None, start=None):
        checked = checked or self.checked
        start = start or self.start
        return tsv(f'{checked:%Y-%m-%d}', f'{checked:%H:%M:%S}', f'{start:%Y-%m-%d}',
                   f'{start:%H:%M:%S}', f'{self.end:%H:%M:%S}', 1, 2, '150.00', 10, 0, 'kg')

    def frame(self, masses=(100, 50), issued=None, history=None):
        issued = issued or self.checked
        history = (history or self.mses()).splitlines()
        raw = tsv('BEGIN', f'{issued:%Y-%m-%d}', f'{issued:%H:%M:%S}')
        for num, mass in enumerate(masses, 1):
            raw += tsv('G', num, f'{mass}.00', 5, f'{self.end:%Y-%m-%d}',
                       f'{self.start:%H:%M:%S}', f'{self.end:%H:%M:%S}', 'kg')
        return (raw + b''.join(b'S\t' + row + b'\r\n' for row in history)
                + tsv('ROWS', len(masses), len(history)) + tsv('$'))

    def prepare_capture(self, boundary):
        config = json.loads(self.agent_config.read_text(encoding='utf-8'))
        config['capture'] = dict(feed='reports/CheckCapture.tsv', installation='lab', maxSealSeconds=90)
        write_json(self.agent_config, config)
        self.capture = self.report.with_name('CheckCapture.tsv')
        self.capture_seq = 0
        self.boundary = boundary
        self.report.with_name('MSes-0.tsv').write_bytes(b'')
        self.capture.write_bytes(tsv('DPCAP1', 'lab', *IDENTITY.values()) +
                                 tsv('BASE', 0, self.boundary.isoformat(), digest(b'')))

    def baseline(self):
        self.prepare_capture(self.checked - dt.timedelta(minutes=1))
        self.agent('capture-admit', '--pilot', 'Synthetic lab only')
        self.assertEqual(self.agent('once')['counts']['delivered'], 0)
        status = self.api('state')
        self.assertEqual(status['observedThrough'], self.boundary.isoformat())
        self.assertTrue(status['fresh'])

    def capture_record(self, kind, through, history, *fields):
        self.capture_seq += 1
        self.report.with_name(f'MSes-{self.capture_seq}.tsv').write_bytes(history)
        with self.capture.open('ab') as stream:
            stream.write(tsv(kind, self.capture_seq, through.isoformat(), *fields))

    def mark(self, through, history):
        self.capture_record('MARK', through, history, digest(history))

    def release(self, raw, *, checked=None, through=None, history=None, version=None, written=0):
        checked = checked or self.checked
        history = history or self.mses(checked)
        version = json.dumps(version or self.config, ensure_ascii=False, sort_keys=True, separators=(',', ':'))
        with self.report.open('ab') as stream:
            start = stream.tell() - written
            stream.write(raw[written:])
        self.capture_record('CHECK', through or checked, history, self.day, 'test-slot', checked.isoformat(),
                            1, 2, digest(version.encode('utf-8')), digest(history), start, start + len(raw), digest(raw))

    def assert_accepted(self):
        events = self.history()['events']
        self.assertEqual([e['type'] for e in events], ['mses', 'groups'])
        groups = events[1]['payload']
        self.assertEqual((groups['msesSeq'], groups['verified'], groups['evidence']),
                         (events[0]['seq'], True, 'capture-1'))
        self.assertEqual([d['kg'] for d in self.days()], [100, 50])

    def days(self):
        return self.api(f'days?from={self.day}&to={self.day}')['days']

    def history(self):
        return self.api(f'history?date={self.day}&slot=test-slot')

    def feed(self):
        records = [dict(id='synthetic-feed-' + str(i), kind='intake',
                        data=dict(date=self.day, group=group, heads=5, fed=250, dm=40, ref=0,
                                  **({'milk': 18} if i == 1 else {})))
                   for i, group in enumerate(GROUPS, 1)]
        self.request('/api/push', dict(client=self.client_version, records=records), headers={'Origin': self.url})
        return self.feed_snapshot()

    def feed_snapshot(self):
        return sorted((r for r in self.request('/api/sync?since=0')['records'] if r['kind'] == 'intake'),
                      key=lambda row: row['id'])

    def agent_receipts(self):
        with closing(sqlite3.connect(self.journal.as_uri() + '?mode=ro', uri=True)) as conn:
            return [json.loads(row[0]) for row in conn.execute('SELECT body FROM receipts ORDER BY seq')]

    def browser(self, mode):
        chrome = os.environ.get('DP_E2E_CHROME')
        if not chrome:
            self.skipTest('DP_E2E_CHROME отсутствует: нужен Chromium для реального UI.')
        return [os.environ.get('DP_E2E_NODE', 'node'), str(Path(__file__).with_name('dp-integration.e2e.cjs')),
                chrome, self.url, str(self.root), str(self.artifacts or self.root), self.day, mode]

    def capture_browser(self, cmd):
        code, stdout, stderr = self.capture_process(cmd, timeout=55)
        if self.artifacts:
            (self.artifacts / 'browser.log').write_text(stdout + stderr, encoding='utf-8')
        self.assertEqual(code, 0, stdout + stderr)
        self.assertTrue(stdout, 'Chromium harness exited without reporting a result.')
        return json.loads(stdout)

    def completed_run(self, run_id):
        for _ in range(100):
            manual = self.api('state')['manualRun']
            if manual['runId'] == run_id and manual['status'] not in ('queued', 'running'):
                return manual
            time.sleep(0.1)
        self.fail(f'No completed result for {run_id}: {manual}')

    def use_https(self):
        from srv.dairyplan_proxy import Receiver

        openssl = shutil.which('openssl') or r'C:\Program Files\Git\usr\bin\openssl.exe'
        if not Path(openssl).is_file():
            self.skipTest('OpenSSL отсутствует: нужен временный сертификат TLS.')
        cert, key, cfg = (self.root / name for name in ('test.pem', 'test-key.pem', 'openssl.conf'))
        cfg.write_text('[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ext\n[dn]\n'
                       'CN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1\n', encoding='ascii')
        subprocess.run([openssl, 'req', '-newkey', 'rsa:2048', '-nodes', '-x509', '-days', '1',
                        '-config', str(cfg), '-keyout', str(key), '-out', str(cert)],
                       cwd=self.root, check=True, capture_output=True, timeout=20)
        proxy = Receiver(('127.0.0.1', 0), '127.0.0.1', self.server.server_port, cert, key)
        self.addCleanup(proxy.server_close)
        worker = threading.Thread(target=proxy.serve_forever, args=(0.01,), daemon=True)
        worker.start()
        self.addCleanup(worker.join, 5)
        self.addCleanup(proxy.shutdown)
        config = json.loads(self.agent_config.read_text(encoding='utf-8'))
        config['receiver'].update(url='https://127.0.0.1:' + str(proxy.server_port), caFile=str(cert))
        write_json(self.agent_config, config)
        self.assertIn('прошла', self.agent('check'))
        return proxy

    def assert_manual_run_trace(self, run_id, final_status='done', *, expected_calendar_version=1,
                                expected_agent_calendar_version=None, expected_farm_day=None,
                                expected_imports=None):
        with self.traffic_lock:
            snapshot = list(self.traffic)
        agent_runs = [(i, e) for i, e in enumerate(snapshot) if e['path'] == PREFIX + 'agent/run']
        agent_run_pos = {i: idx for idx, (i, _) in enumerate(agent_runs)}
        indexed = [(i, e) for i, e in agent_runs if e['body'].get('runId') == run_id]
        trace = [(e['method'], e.get('reqKind'), e['body']['status']) for _, e in indexed]

        def check_calendar_report(entry):
            report = entry.get('reqCalendar') or {}
            self.assertIs(report.get('hasRunFields'), False, entry)
            self.assertIs(type(report.get('version')), int, entry)
            self.assertRegex(str(report.get('hash') or ''), r'^[0-9a-f]{64}$', entry)
            if expected_agent_calendar_version is not None:
                self.assertEqual(report.get('version'), expected_agent_calendar_version, entry)

        # Порядок V10+manualRun: до захвата — GET queued (и, при новом протоколе, только отдельный
        # POST agentCalendarVersion/agentCalendarHash сразу после GET с calendarReportSupported=True,
        # включая случай, когда заявка создана между GET(runId=None) и POST планового calendar_check),
        # затем ровно один POST running (захват заявки), GET running (сверка календаря V10 в cycle()),
        # при calendarReportSupported=True — ровно один отдельный POST календаря, и затем POST done/error.
        claim_positions = [pos for pos, item in enumerate(trace) if item == ('POST', 'run', 'running')]
        self.assertEqual(len(claim_positions), 1, trace)
        claim_pos = claim_positions[0]
        before_claim = indexed[:claim_pos]
        self.assertGreaterEqual(len(before_claim), 1, trace)
        self.assertEqual(trace[claim_pos - 1], ('GET', None, 'queued'), trace)
        for pos, (snap_idx, entry) in enumerate(before_claim):
            item = trace[pos]
            self.assertIn(item, (('GET', None, 'queued'), ('POST', 'calendar', 'queued')), trace)
            if item == ('POST', 'calendar', 'queued'):
                prev_pos = agent_run_pos[snap_idx] - 1
                self.assertGreaterEqual(prev_pos, 0, trace)
                prev_entry = agent_runs[prev_pos][1]
                self.assertEqual(prev_entry['method'], 'GET', (prev_entry, entry))
                self.assertIn(prev_entry['body'].get('runId'), (None, run_id), (prev_entry, entry))
                self.assertIs(prev_entry['body'].get('calendarReportSupported'), True, (prev_entry, entry))
                check_calendar_report(entry)

        after_claim = indexed[claim_pos:]
        after_trace = trace[claim_pos:]
        self.assertGreaterEqual(len(after_claim), 3, trace)
        self.assertEqual(after_trace[1], ('GET', None, 'running'), trace)
        post_running_idx = after_claim[0][0]
        calendar_idx, calendar_entry = after_claim[1]
        calendar_body = calendar_entry['body']
        self.assertEqual(calendar_body.get('calendarVersion'), expected_calendar_version)
        self.assertRegex(str(calendar_body.get('calendarHash') or ''), r'^[0-9a-f]{64}$')
        if expected_farm_day is not None:
            self.assertEqual(calendar_body.get('farmDay'), expected_farm_day, calendar_body)
        if calendar_body.get('calendarReportSupported') is True:
            self.assertEqual(after_trace, [
                ('POST', 'run', 'running'),
                ('GET', None, 'running'),
                ('POST', 'calendar', 'running'),
                ('POST', 'run', final_status),
            ], trace)
            calendar_gate_idx, report_entry = after_claim[2]
            check_calendar_report(report_entry)
        else:
            self.assertEqual(after_trace, [
                ('POST', 'run', 'running'),
                ('GET', None, 'running'),
                ('POST', 'run', final_status),
            ], trace)
            calendar_gate_idx = calendar_idx
        finish_idx = after_claim[-1][0]
        # Ни один import этого запуска не должен уходить раньше сверки календаря.
        imports = [i for i, e in enumerate(snapshot)
                   if post_running_idx < i < finish_idx and e['path'] == PREFIX + 'import']
        self.assertTrue(all(i > calendar_gate_idx for i in imports), (calendar_gate_idx, imports))
        if expected_imports is not None:
            self.assertEqual(len(imports), expected_imports, imports)
        return indexed

    def test_agent_manual_run_over_https_and_then_no_new_data(self):
        self.use_https()
        self.baseline()
        self.release(self.frame())
        first = self.api('run', {}, headers={'Origin': self.url})
        self.start_agent()
        updated = self.completed_run(first['runId'])
        self.assertEqual((updated['result'], updated['newEvents'], updated['delivered']), ('updated', 2, 2))
        self.assertEqual([d['kg'] for d in self.days()], [100, 50])
        self.assertEqual(self.api('run', {})['runId'], first['runId'])
        self.time_shift = dt.timedelta(seconds=16)
        second = self.api('run', {})
        self.assertNotEqual(second['runId'], first['runId'])
        empty = self.completed_run(second['runId'])
        self.assertEqual((empty['result'], empty['newEvents'], empty['delivered']), ('no_data', 0, 0))
        for run in (first, second):
            self.assert_manual_run_trace(run['runId'], final_status='done', expected_calendar_version=1)
        self.assert_accepted()

    def test_agent_manual_run_keeps_reading_on_future_period_over_https(self):
        self.use_https()
        self.baseline()
        next_day = (dt.date.fromisoformat(self.day) + dt.timedelta(days=1)).isoformat()
        v2 = dict(self.config, version=2, schedule=2, **{'from': next_day})
        self.admin('config', config=v2)
        raw = self.frame()
        self.release(raw)

        first = self.api('run', {}, headers={'Origin': self.url})
        self.assertEqual(first['farmDay'], self.day)
        self.start_agent()
        completed = self.completed_run(first['runId'])
        self.assertEqual(
            (completed['status'], completed['result'], completed['newEvents'],
             completed['delivered'], completed['reasonCode']),
            ('done', 'updated', 2, 2, None),
        )
        self.assert_manual_run_trace(
            first['runId'], final_status='done', expected_calendar_version=2,
            expected_agent_calendar_version=1, expected_farm_day=self.day, expected_imports=2,
        )
        state = self.api('state')
        self.assertEqual((state['highSeq'], state['contiguousSeq']), (2, 2))
        self.assertEqual(
            state['agentCalendar'],
            dict(state='upcoming', agentVersion=1, version=2, **{'from': next_day}),
        )
        self.assert_accepted()
        self.assertEqual([r['seq'] for r in self.agent_receipts()], [1, 2])
        with closing(sqlite3.connect(self.journal.as_uri() + '?mode=ro', uri=True)) as conn:
            cursor = conn.execute("SELECT position FROM cursors WHERE input='combined'").fetchone()
        self.assertEqual(cursor[0] if cursor else 0, len(raw))

        self.time_shift = dt.timedelta(seconds=16)
        second = self.api('run', {}, headers={'Origin': self.url})
        self.assertNotEqual(second['runId'], first['runId'])
        empty = self.completed_run(second['runId'])
        self.assertEqual(
            (empty['status'], empty['result'], empty['newEvents'], empty['delivered'], empty['reasonCode']),
            ('done', 'no_data', 0, 0, None),
        )
        self.assert_manual_run_trace(
            second['runId'], final_status='done', expected_calendar_version=2,
            expected_agent_calendar_version=1, expected_farm_day=self.day, expected_imports=0,
        )
        with self.traffic_lock:
            imports = [e for e in self.traffic if e['path'] == PREFIX + 'import']
        self.assertEqual(
            [(e['status'], e['body']['status'], e['body']['seq']) for e in imports],
            [(200, 'stored', 1), (200, 'stored', 2)],
        )

    def test_agent_manual_run_blocks_reading_on_calendar_mismatch_over_https(self):
        self.use_https()
        self.baseline()
        next_day = (dt.date.fromisoformat(self.day) + dt.timedelta(days=1)).isoformat()
        v2 = dict(self.config, version=2, schedule=2, **{'from': next_day})
        self.admin('config', config=v2)
        raw = self.frame()
        self.release(raw)
        # G3: будущий период не мешает текущим суткам; переводим часы приёмника на сутки вперёд,
        # чтобы зарегистрированный период v2 уже наступил по farmDay приёмника.
        self.time_shift = dt.timedelta(days=1)

        first = self.api('run', {}, headers={'Origin': self.url})
        self.assertEqual(first['farmDay'], next_day)
        log_path = (self.artifacts or self.root) / 'agent-mismatch.log'
        with log_path.open('w', encoding='utf-8') as log:
            with self.owned_process(self.agent_command('run'), log, log):
                failed = self.completed_run(first['runId'])
        self.assertEqual(
            (failed['status'], failed['result'], failed['newEvents'], failed['delivered'], failed['reasonCode']),
            ('error', 'error', 0, 0, 'calendar_outdated'),
        )
        self.assert_manual_run_trace(
            first['runId'], final_status='error', expected_calendar_version=2,
            expected_agent_calendar_version=1, expected_farm_day=next_day, expected_imports=0,
        )
        state = self.api('state')
        self.assertEqual(state['highSeq'], 0)
        self.assertEqual(
            state['agentCalendar'],
            dict(state='required', agentVersion=1, version=2, **{'from': next_day}),
        )
        self.assertEqual([d['kg'] for d in self.days()], [None, None])
        with closing(sqlite3.connect(self.journal.as_uri() + '?mode=ro', uri=True)) as conn:
            cursor = conn.execute("SELECT position FROM cursors WHERE input='combined'").fetchone()
            fragments = conn.execute('SELECT COUNT(*) FROM fragments').fetchone()[0]
            stored_events = conn.execute('SELECT COUNT(*) FROM events').fetchone()[0]
        self.assertEqual(cursor[0] if cursor else 0, 0, 'При расхождении календаря курсор не продвигается')
        self.assertEqual((fragments, stored_events), (0, 0), 'При расхождении календаря отчёты не читаются')

        # После обновления профиля агента следующая ручная заявка читает и доставляет отложенные байты один раз.
        cfg = json.loads(self.agent_config.read_text(encoding='utf-8'))
        cfg['versions'] = [self.config, v2]
        write_json(self.agent_config, cfg)
        self.time_shift = dt.timedelta(days=1, seconds=16)
        second = self.api('run', {}, headers={'Origin': self.url})
        self.assertEqual(second['farmDay'], next_day)
        self.start_agent()
        recovered = self.completed_run(second['runId'])
        self.assertEqual(
            (recovered['status'], recovered['result'], recovered['newEvents'],
             recovered['delivered'], recovered['reasonCode']),
            ('done', 'updated', 2, 2, None),
        )
        self.assert_manual_run_trace(
            second['runId'], final_status='done', expected_calendar_version=2,
            expected_agent_calendar_version=2, expected_farm_day=next_day, expected_imports=2,
        )
        state = self.api('state')
        self.assertEqual((state['highSeq'], state['contiguousSeq']), (2, 2))
        self.assertIsNone(state['agentCalendar'])
        self.assertEqual([r['seq'] for r in self.agent_receipts()], [1, 2])

        # Часы приёмника сдвинуты на сутки, поэтому сводка дня помечена stale.
        # Сверяем события, верификацию и килограммы корректных кандидатов.
        events = self.history()['events']
        self.assertEqual([e['type'] for e in events], ['mses', 'groups'])
        groups = events[1]['payload']
        self.assertEqual((groups['msesSeq'], groups['verified'], groups['evidence']),
                         (events[0]['seq'], True, 'capture-1'))
        rows = self.days()
        self.assertEqual([d['sessions'][0]['status'] for d in rows], ['stale', 'stale'])
        self.assertEqual([len(d['sessions'][0]['candidates']) for d in rows], [1, 1])
        candidates = [d['sessions'][0]['candidates'][0] for d in rows]
        self.assertEqual(
            [(c['valid'], c['reason'], c['version'], c['msesSeq'], c['kg'], c['control']) for c in candidates],
            [
                (True, None, events[1]['seq'], events[0]['seq'], 100, dict(totalG=150000, sumG=150000, residualG=0)),
                (True, None, events[1]['seq'], events[0]['seq'], 50, dict(totalG=150000, sumG=150000, residualG=0)),
            ],
        )
        with closing(sqlite3.connect(self.journal.as_uri() + '?mode=ro', uri=True)) as conn:
            cursor = conn.execute("SELECT position FROM cursors WHERE input='combined'").fetchone()
        self.assertEqual(cursor[0] if cursor else 0, len(raw))

        # Повторная заявка подтверждает, что сохранённые события доставлены ровно один раз.
        self.time_shift = dt.timedelta(days=1, seconds=32)
        third = self.api('run', {}, headers={'Origin': self.url})
        self.assertNotEqual(third['runId'], second['runId'])
        repeated = self.completed_run(third['runId'])
        self.assertEqual(
            (repeated['status'], repeated['result'], repeated['newEvents'],
             repeated['delivered'], repeated['reasonCode']),
            ('done', 'no_data', 0, 0, None),
        )
        self.assert_manual_run_trace(
            third['runId'], final_status='done', expected_calendar_version=2,
            expected_agent_calendar_version=2, expected_farm_day=next_day, expected_imports=0,
        )
        with self.traffic_lock:
            imports = [e for e in self.traffic if e['path'] == PREFIX + 'import']
        self.assertEqual(
            [(e['status'], e['body']['status'], e['body']['seq']) for e in imports],
            [(200, 'stored', 1), (200, 'stored', 2)],
        )

    def test_unverified_report_is_received_and_disputed(self):
        self.assertIn('прошла', self.agent('check'))
        feed = self.feed()
        self.baseline()
        self.report.write_bytes(self.frame())
        cycle = self.agent('once')
        self.assertEqual(cycle['highSeq'], 2)
        self.assertEqual(cycle['acknowledged'], 2)
        events = self.history()['events']
        self.assertEqual([e['type'] for e in events], ['mses', 'groups'])
        self.assertFalse(events[1]['payload']['verified'])
        for row in self.days():
            self.assertIsNone(row['kg'])
            self.assertIsNone(row['autoMilk'])
            self.assertEqual(row['sessions'][0]['status'], 'disputed')
            self.assertEqual(row['sessions'][0]['candidates'][0]['reason'], 'unverified')
        self.assertEqual(self.days()[0]['milk'], 18)
        self.assertEqual(self.feed_snapshot(), feed)

    def test_legacy_json_cannot_establish_history_or_certify_groups(self):
        raw = self.frame()

        def legacy(key, kind, data, **extra):
            origin = dict(input='combined', generation=1, start=0, end=len(data), sha256=digest(data))
            write_json(self.source_dir / 'evidence' / (key + '.json'),
                       dict(id=key, kind=kind, **IDENTITY, basis='Synthetic lab', reports=[origin], **extra))

        legacy('a', 'history', b'', through=(self.checked - dt.timedelta(minutes=1)).isoformat(),
               generations={'combined': 1})
        self.assertIsNone(self.agent('once')['observedThrough'])
        self.report.write_bytes(raw)
        legacy('b', 'release', raw, previous='a', mses=dict(checked=self.checked.isoformat(), schedule=1, session=2))
        legacy('c', 'history', raw, through=self.instant.isoformat(), generations={'combined': 1})
        cycle = self.agent('once')
        self.assertTrue(cycle['needsHistory'])
        self.assertIsNone(cycle['capture'])
        self.assertFalse(self.api('state')['fresh'])
        events = self.history()['events']
        self.assertEqual([e['type'] for e in events], ['anomaly', 'mses', 'groups'])
        signal, control, groups = [e['payload'] for e in events]
        self.assertIn('без подтверждённой границы', signal['reason'])
        self.assertEqual(control['checked'], self.checked.isoformat())
        self.assertEqual(groups['msesSeq'], events[1]['seq'])
        self.assertFalse(groups['verified'])
        self.assertTrue(self.api('state')['needsReview'])
        self.assertEqual([r['seq'] for r in self.agent_receipts()], [e['seq'] for e in events])
        self.assertEqual([d['kg'] for d in self.days()], [None, None])
        self.assertEqual(self.agent('once')['counts']['delivered'], 0)

    def assert_rejected_release(self):
        self.agent('once')
        events = self.history()['events']
        self.assertEqual([e['type'] for e in events], ['mses', 'anomaly', 'groups'])
        self.assertFalse(events[-1]['payload']['verified'])
        self.assertEqual([d['kg'] for d in self.days()], [None, None])
        self.assertTrue(all(d['sessions'][0]['status'] == 'disputed' for d in self.days()))
        return events[1]['payload']['reason']

    def test_old_combined_with_same_balance(self):
        self.baseline()
        self.release(self.frame((90, 60), issued=self.checked - dt.timedelta(seconds=1)))
        self.assertIn('устарел', self.assert_rejected_release())

    def test_calibrated_seal_limit_exceeded(self):
        self.baseline()
        self.release(self.frame(), through=self.checked + dt.timedelta(seconds=91))
        self.assertIn('свежесть', self.assert_rejected_release())

    def test_wrong_calendar_fingerprint(self):
        self.baseline()
        self.release(self.frame(), version=dict(self.config, toleranceG=10))
        self.assertIn('версия настроек', self.assert_rejected_release())

    def test_incomplete_group_set_with_balanced_total(self):
        self.baseline()
        self.release(self.frame((150,)))
        self.assertIn('состава', self.assert_rejected_release())

    def test_admission_refuses_stale_boundary(self):
        self.prepare_capture(self.instant - dt.timedelta(seconds=self.config['staleSeconds'] + 1))
        self.agent('capture-admit', '--pilot', 'stale', expected=2)
        self.assertIsNone(self.agent('inspect')['capture'])
        self.assertIsNone(self.api('state')['observedThrough'])

    def test_changed_boundary_halts_admitted_source(self):
        self.baseline()
        self.agent('capture-admit', '--pilot', 'duplicate', expected=2)
        self.release(self.frame())
        self.agent('once')
        self.assert_accepted()
        # Same bytes in a replacement file still break source continuity.
        copy = self.capture.with_suffix('.replacement')
        copy.write_bytes(self.capture.read_bytes())
        copy.replace(self.capture)
        result = self.agent('once', expected=3)
        self.assertTrue(result['capture']['halted'])
        self.assertTrue(result['needsHistory'])
        self.assertIsNone(self.api('state')['observedThrough'])
        self.assertTrue(self.api('state')['needsReview'])
        self.assertEqual([d['kg'] for d in self.days()], [None, None])
        self.assertEqual(result['counts']['newSignals'], 1)

    def test_delayed_file_and_lost_receipt_are_recovered_once(self):
        self.use_https()
        self.baseline()
        raw = self.frame()
        self.report.write_bytes(raw[:-1])
        partial = self.agent('once', expected=3)
        self.assertEqual(partial['counts'], dict(newReports=0, newMses=1, newGroups=0, newSignals=0,
                                                 delivered=1, queued=0, pendingReports=1, waitingInputs=1,
                                                 overdueInputs=0, errorReports=0))
        pending = partial['files'][0]
        self.assertEqual(pending['status']['code'], 'pending_tail')
        self.assertEqual(pending['position'], len(raw) - 1)
        self.assertIn('Ожидается завершение записи отчёта DPList', partial['warning'])
        self.assertEqual(partial['message'], partial['warning'])
        self.assertFalse(partial['needsHistory'])
        self.assertEqual(partial['capture']['reportEnd'], 0)
        self.assertEqual([(e['seq'], e['type']) for e in self.history()['events']], [(1, 'mses')])
        self.assertEqual([(d['kg'], d['accepted'], d['complete'], d['autoMilk']) for d in self.days()],
                         [(None, 0, False, None), (None, 0, False, None)])

        self.release(raw, written=len(raw) - 1)
        self.drop_seq = 2
        lost = self.agent('once', expected=3)
        complete = lost['files'][0]
        self.assertEqual((complete['status']['code'], complete['position'], complete['generation']),
                         ('ready', len(raw), pending['generation']))
        self.assertEqual(lost['capture']['reportEnd'], len(raw))
        self.assertEqual(lost['counts'], dict(newReports=1, newMses=0, newGroups=1, newSignals=0,
                                              delivered=0, queued=1, pendingReports=0, waitingInputs=0,
                                              overdueInputs=0, errorReports=0))
        self.assertIn('ответ не завершён. Очередь сохранена.', lost['warning'])
        self.assertEqual((lost['highSeq'], lost['acknowledged']), (2, 1))
        self.assertEqual(self.api('state')['contiguousSeq'], 2)
        self.assertEqual([r['seq'] for r in self.agent_receipts()], [1])
        self.assert_accepted()
        before_retry = self.history()['events']

        retried = self.agent('once', expected=0)
        self.assertEqual((retried['highSeq'], retried['acknowledged']), (2, 2))
        self.assertEqual(retried['counts'], dict(newReports=0, newMses=0, newGroups=0, newSignals=0,
                                                 delivered=1, queued=0, pendingReports=0, waitingInputs=0,
                                                 overdueInputs=0, errorReports=0))
        self.assertIsNone(retried['warning'])
        self.assertEqual(retried['message'], 'Обмен завершён.')
        self.assertEqual(self.api('state')['archiveHash'], self.agent('inspect', '--archive')['archiveHash'])
        self.assertEqual(self.history()['events'], before_retry)
        self.assertEqual([(d['kg'], d['accepted'], d['autoMilk']) for d in self.days()],
                         [(100, 1, None), (50, 1, None)])
        imports = [entry for entry in self.traffic if entry['path'] == PREFIX + 'import']
        self.assertEqual([(entry['body']['seq'], entry['status'], entry['dropped']) for entry in imports],
                         [(1, 200, False), (2, 200, True), (2, 200, False)])
        self.assertEqual(imports[1]['body'], imports[2]['body'])
        self.assertEqual(self.agent_receipts(), [imports[0]['body'], imports[2]['body']])

    def test_shadow_close_heads_and_correction(self):
        feed = self.feed()
        self.baseline()
        self.release(self.frame())
        self.agent('once')
        self.assertEqual(self.api('state')['mode'], 'shadow')
        self.assertEqual([(d['kg'], d['complete'], d['autoMilk'], d['milk']) for d in self.days()],
                         [(100, True, None, 18), (50, True, None, None)])
        self.assertEqual(self.feed_snapshot(), feed)
        self.mark(self.checked + dt.timedelta(seconds=15), self.mses())
        self.agent('once')
        self.admin('mode', mode='live', sourceVerified=True, confirmedBy='Зоотехник стенда')
        self.assertIsNone(self.days()[1]['autoMilk'])
        for group_id in ('synthetic-1', 'synthetic-2'):
            self.admin('heads', date=self.day, groupId=group_id, heads=5, sameCoverage=True)
        self.assertEqual([(d['autoMilk'], d['milk'], d['source']) for d in self.days()],
                         [(20, 18, 'manual'), (10, 10, 'dairyplan')])
        checked = self.checked + dt.timedelta(seconds=30)
        history = self.mses() + self.mses(checked)
        self.release(self.frame((90, 60), checked, history), checked=checked, history=history)
        self.agent('once')
        disputed = self.days()
        self.assertEqual([d['sessions'][0]['status'] for d in disputed], ['disputed', 'disputed'])
        self.assertEqual([d['kg'] for d in disputed], [None, None])
        self.assertEqual([d['autoMilk'] for d in disputed], [None, None])
        self.assertEqual([d['milk'] for d in disputed], [18, None])
        events = self.history()['events']
        self.assertIn('repeat', [e['type'] for e in events])
        original, replacement = [e for e in events if e['type'] == 'groups']
        self.assertEqual([r['mass'] for r in replacement['payload']['rows']], ['90', '60'])
        # A second Check never certifies replacement groups by itself.
        self.assertFalse(replacement['payload']['verified'])
        decision = dict(date=self.day, slot='test-slot', action='accept', confirmedBy='Зоотехник стенда')
        self.admin('resolve', **decision, version=replacement['seq'], expected=422)
        self.assertEqual([d['kg'] for d in self.days()], [None, None])
        self.admin('resolve', **decision, version=original['seq'])
        self.assertEqual([(d['kg'], d['autoMilk'], d['milk']) for d in self.days()],
                         [(100, 20, 18), (50, 10, 10)])
        self.assertEqual(self.feed_snapshot(), feed)

    def test_https_outage_then_temporary_off_keeps_queue(self):
        proxy = self.use_https()
        self.baseline()
        self.release(self.frame(), through=self.checked + dt.timedelta(seconds=90))
        proxy.shutdown()
        try:
            offline = self.agent('once', expected=3)
            self.assertEqual((offline['counts']['queued'], offline['acknowledged']), (2, 0))
            self.assertEqual(self.api('state')['highSeq'], 0)
        finally:
            worker = threading.Thread(target=proxy.serve_forever, args=(0.01,), daemon=True)
            worker.start()
            self.addCleanup(worker.join, 5)
            self.addCleanup(proxy.shutdown)
        self.admin('mode', mode='off')
        disabled = self.agent('once', expected=3)
        self.assertEqual((disabled['counts']['queued'], disabled['acknowledged']), (2, 0))
        self.assertIsNone(disabled['pause'])
        self.assertEqual(self.agent_receipts(), [])
        self.assertEqual(self.traffic[-1]['body']['code'], 'dairyplan_disabled')
        self.admin('mode', mode='shadow')
        resumed = self.agent('once')
        self.assertEqual((resumed['counts']['newReports'], resumed['counts']['delivered']), (0, 2))
        self.assert_accepted()
        self.assertEqual(self.agent('once')['counts']['delivered'], 0)
        self.assertEqual([r['seq'] for r in self.agent_receipts()], [1, 2])

    def test_time_edit_after_acceptance_and_group_rename(self):
        before = self.feed()
        self.baseline()
        self.release(self.frame())
        self.agent('once')
        self.assert_accepted()
        self.admin('mode', mode='live', sourceVerified=True, confirmedBy='Зоотехник стенда')
        self.admin('heads', date=self.day, groupId='synthetic-1', heads=5, sameCoverage=True)
        renamed = 'Синтетическая А после переименования'
        record = before[0]
        changes = [dict(id='settings', kind='settings', data=dict(groups=[renamed, GROUPS[1]],
                        groupKeys={renamed: 'legacy:' + GROUPS[0]})),
                   dict(id=record['id'], kind='intake', baseRev=record['rev'],
                        data=dict(record['data'], group=renamed, stage='lact'))]
        self.request('/api/push', dict(self.binding, client=self.client_version, records=changes),
                     headers={'Origin': self.url})
        after = self.feed_snapshot()
        row = self.days()[0]
        self.assertEqual((row['groupId'], row['group'], row['heads'], row['kg'], row['autoMilk'], row['milk']),
                         ('synthetic-1', renamed, 5, 100, 20, 18))
        # Same MSes key and total, earlier start in a new full history snapshot.
        revised = self.start - dt.timedelta(seconds=30)
        self.mark(self.checked + dt.timedelta(seconds=30), self.mses(start=revised))
        result = self.agent('once', expected=3)
        self.assertTrue(result['capture']['halted'])
        self.assertEqual(result['counts']['newSignals'], 1)
        self.assertTrue(self.api('state')['needsReview'])
        controls = [e['payload'] for e in self.history()['events'] if e['type'] == 'mses']
        self.assertEqual([p['start'] for p in controls], [self.start.isoformat(), revised.isoformat()])
        self.assertEqual([p['total'] for p in controls], ['150', '150'])
        self.assertEqual([(d['kg'], d['autoMilk'], d['milk']) for d in self.days()],
                         [(None, None, 18), (None, None, None)])
        self.assertEqual(self.feed_snapshot(), after)

    def setup_observer(self):
        # Compile only a stand-in for the external Windows program. The executable,
        # RFA copies and all I/O live in the temporary source directory.
        compiler = Path(os.environ.get('WINDIR', '')) / 'Microsoft.NET/Framework/v4.0.30319/csc.exe'
        if sys.platform != 'win32' or not compiler.is_file():
            self.skipTest('Для имитации внешнего DPList.exe нужен Windows с компилятором .NET Framework.')
        lab = self.source_dir
        for report in ('Combined.rfa', 'MSes.rfa'):
            shutil.copyfile(ROOT / 'dairyplan_agent/templates' / report, lab / report)
        (lab / 'Fixture.cs').write_text(r'''
using System;
using System.IO;
using System.Globalization;
class Fixture {
    static int Main(string[] args) {
        if (args.Length != 2 || args[0] != "/T") return 10;
        string role = Path.GetFileNameWithoutExtension(args[1]);
        if ((role != "MSes" && role != "Combined") ||
            args[1] != Path.GetFullPath(role + ".rfa")) return 11;
        File.AppendAllText("calls.txt", role + "\n");
        string data = File.ReadAllText(role + ".input");
        if (role == "Combined") {
            string now = DateTime.UtcNow.AddHours(7).ToString("yyyy-MM-dd\tHH:mm:ss", CultureInfo.InvariantCulture);
            data = "BEGIN\t" + now + "\r\n" + data;
        }
        File.WriteAllText(role + ".tsv", data, System.Text.Encoding.ASCII);
        return 0;
    }
}
''', encoding='ascii')
        subprocess.run([str(compiler), '/nologo', '/out:DPList.exe', 'Fixture.cs'], cwd=lab,
                       capture_output=True, check=True, timeout=20)
        self.timed = lab / 'TimedEventsLog.dpx'
        self.timed.write_bytes(b'')
        (lab / 'MSes.input').write_bytes(b'')
        self.report = lab / 'reports' / 'Observed.tsv'
        self.capture = self.report.with_name('CheckCapture.tsv')
        config = json.loads(self.agent_config.read_text(encoding='utf-8'))
        config['inputs']['combined'] = 'reports/Observed.tsv'
        config['capture'] = dict(feed='reports/CheckCapture.tsv', installation='lab', maxSealSeconds=90)
        config['observer'] = dict(timedEvents=self.timed.name, export=dict(
            executable='DPList.exe', combinedReport='Combined.rfa', sessionsReport='MSes.rfa',
            combinedOutput='Combined.tsv', sessionsOutput='MSes.tsv', logLagSeconds=1, markSeconds=120))
        write_json(self.agent_config, config)

    def emit_check(self, checked):
        with self.timed.open('ab') as stream:
            stream.write(f'{checked:%m/%d/%y %H:%M:%S}   Check Missed Animals 1   (1 Sec)\r\n'.encode('ascii'))

    def wait_for_seq(self, proc, seq):
        deadline = time.monotonic() + 18
        while time.monotonic() < deadline and proc.poll() is None:
            state = self.api('state')
            if state['contiguousSeq'] == seq:
                return
            time.sleep(0.25)
        self.fail(f'No delivery through {seq}. Feed: {self.capture.read_bytes()!r}, state: {self.api("state")}')

    def controlled_export(self, change_template=False):
        self.use_https()
        self.setup_observer()
        self.agent('check')
        self.agent('capture-admit', '--pilot', 'Synthetic lab only')
        self.assertEqual(self.capture.read_bytes().splitlines()[0], tsv('DPCAP1', 'lab', *IDENTITY.values()).strip())
        self.assertEqual(self.report.read_bytes(), b'')
        if change_template:
            with (self.source_dir / 'Combined.rfa').open('ab') as stream:
                stream.write(b'\r\n')
        self.checked = dt.datetime.now(ZONE).replace(microsecond=0)
        (self.source_dir / 'MSes.input').write_bytes(self.mses())
        (self.source_dir / 'Combined.input').write_bytes(self.frame().split(b'\n', 1)[1])
        self.emit_check(self.checked)
        # A manual request must only read existing output, even with a pending Check.
        self.assertEqual(self.agent('sync')['counts']['delivered'], 0)
        self.assertEqual((self.source_dir / 'calls.txt').read_text().splitlines(), ['MSes'])
        proc = self.start_agent()
        self.wait_for_seq(proc, 2)
        return proc

    def test_observer_rejects_template_changed_after_admission(self):
        self.controlled_export(change_template=True)
        self.assertEqual((self.source_dir / 'calls.txt').read_text().splitlines(), ['MSes', 'MSes'])
        self.assertEqual(self.report.read_bytes(), b'')
        check = self.capture.read_bytes().splitlines()[2].split(b'\t')
        snapshot = self.capture.with_name('MSes-1.tsv').read_bytes()
        self.assertEqual(snapshot, self.mses())
        self.assertEqual(check[:2], [b'CHECK', b'1'])
        self.assertEqual(check[-4:], [digest(snapshot).encode('ascii'), b'-', b'-', b'-'])
        events = self.history()['events']
        self.assertEqual([(e['seq'], e['type']) for e in events], [(1, 'mses'), (2, 'anomaly')])
        self.assertEqual(events[1]['payload']['msesSeq'], events[0]['seq'])
        self.assertEqual([(d['kg'], d['sessions'][0]['status']) for d in self.days()],
                         [(None, 'disputed'), (None, 'disputed')])
        self.save_observer_artifacts()

    def test_observer_produces_capture_after_single_admission(self):
        proc = self.controlled_export()
        self.assert_accepted()
        self.assertEqual(self.capture.with_name('MSes-1.tsv').read_bytes(), self.mses())
        self.assertEqual(self.capture.read_bytes().splitlines()[2].split(b'\t')[-1].decode(), digest(self.report.read_bytes()))
        # Independent repeat, no new MSes and no new groups.
        self.emit_check(dt.datetime.now(ZONE).replace(microsecond=0))
        self.wait_for_seq(proc, 3)
        self.assertEqual([e['type'] for e in self.history()['events']], ['mses', 'groups', 'repeat'])
        self.assertEqual([d['kg'] for d in self.days()], [None, None])
        self.assertEqual((self.source_dir / 'calls.txt').read_text().splitlines(),
                         ['MSes', 'Combined', 'MSes', 'Combined', 'MSes'])
        self.save_observer_artifacts()

    def save_observer_artifacts(self):
        if self.artifacts:
            for path in (self.timed, self.capture, self.report, self.source_dir / 'calls.txt',
                         *self.report.parent.glob('MSes-*.tsv')):
                shutil.copyfile(path, self.artifacts / path.name)

    def test_offline_request_is_coalesced_and_times_out(self):
        with ThreadPoolExecutor(max_workers=2) as pool:
            jobs = [pool.submit(self.api, 'run', {}, headers={'Origin': self.url}) for _ in range(2)]
            first, second = (job.result() for job in jobs)
        self.assertEqual(first['status'], 'queued')
        self.assertEqual(first['runId'], second['runId'])
        self.assertEqual(self.api('state')['manualRun']['runId'], first['runId'])
        self.assertIsNone(self.api('state')['lastSeen'])
        self.time_shift = dt.timedelta(seconds=301)
        self.assertEqual(self.api('state')['manualRun']['status'], 'timeout')
        self.api('agent/run', dict(**self.binding, **IDENTITY, runId=first['runId'], status='running'),
                 expected=409, headers={'Authorization': 'Bearer ' + AGENT})

    def browser_exchange(self, mode):
        browser = self.browser(mode)
        self.use_https()
        self.feed()
        self.baseline()
        if mode == 'exchange':
            self.release(self.frame())
        else:
            self.report.write_bytes(self.frame())
        # Submit the browser request with the agent offline. Launch the real agent
        # only after observing queued, so its scheduled cycle cannot pre-read the file.
        deadline = time.monotonic() + 43

        def start_after_request():
            while time.monotonic() < deadline:
                with self.traffic_lock:
                    queued = any(e['path'] == PREFIX + 'run' and e['body'].get('status') == 'queued'
                                 for e in self.traffic)
                if queued:
                    return self.start_agent()
                time.sleep(0.05)
            return None

        with ThreadPoolExecutor(max_workers=1) as pool:
            started = pool.submit(start_after_request)
            try:
                browser_result = self.capture_browser(browser)
            finally:
                deadline = 0
            proc = started.result()
        self.assertIsNotNone(proc)
        self.assertEqual(browser_result['postCount'], 1)
        run = self.api('state')['manualRun']
        self.assertEqual((run['status'], run['result'], run['newEvents'], run['delivered']),
                         ('done', 'updated', 2, 2))
        self.assert_manual_run_trace(run['runId'], final_status='done', expected_calendar_version=1)

    def test_browser_manual_exchange(self):
        self.browser_exchange('exchange')
        self.assert_accepted()

    def test_browser_unverified_report(self):
        self.browser_exchange('unverified')
        self.assertFalse(self.history()['events'][1]['payload']['verified'])
        self.assertEqual([(d['kg'], d['milk']) for d in self.days()], [(None, 18), (None, None)])

    def test_browser_no_new_data(self):
        browser = self.browser('no-data')
        self.use_https()
        self.baseline()
        self.start_agent()
        result = self.capture_browser(browser)
        self.assertEqual(result['postCount'], 1)
        run = self.api('state')['manualRun']
        self.assertEqual((run['status'], run['result'], run['newEvents'], run['delivered']),
                         ('done', 'no_data', 0, 0))

    def test_browser_offline(self):
        result = self.capture_browser(self.browser('offline'))
        self.assertEqual(result['postCount'], 1)
        state = self.api('state')
        run = state['manualRun']
        posts = [e for e in self.traffic if e['path'] == PREFIX + 'run' and e['method'] == 'POST']
        self.assertEqual(len(posts), 1)
        self.assertEqual((posts[0]['status'], posts[0]['body']['status'], posts[0]['body']['runId']),
                         (200, 'queued', run['runId']))
        self.assertEqual((run['status'], run['result'], run['startedAt'], run['finishedAt']),
                         ('queued', None, None, None))
        self.assertEqual((run['newEvents'], run['delivered']), (None, None))
        self.assertIsNone(state['lastSeen'])
        self.assertIsNone(state['observedThrough'])
        self.assertIs(state['fresh'], False)
        self.assertIsNone(state['lastAccepted'])


if __name__ == '__main__':
    unittest.main()
