# -*- coding: utf-8 -*-
"""Изолированные тесты сервера «Анализ кормления»: синхронизация, гонки, валидация, безопасность, Excel, бэкап, импорт.
Запуск:  python -X utf8 app/tests/test_server.py
"""
import base64
import datetime
import gzip
import hashlib
import io
import json
import os
import shutil
import sqlite3
import struct
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
import warnings
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..'))
os.environ['TMR_QUIET'] = '1'
import server  # noqa: E402

NO_PROXY = urllib.request.build_opener(urllib.request.ProxyHandler({}))
DEMO_BOOK = os.path.join(HERE, '..', '..', 'Журнал просевов TMR (демо).xlsx')


class ServerTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='tmr-test-')
        self.orig_data = server.DATA
        self.orig_db = server.DB_PATH
        self.orig_cfg = dict(server.CONFIG)
        self.orig_tg = dict(server.CONFIG.get('telegram') or {})
        self.orig_kp = dict(server.CONFIG.get('kepler') or {})
        self.orig_upd = dict(server.CONFIG.get('update') or {})
        self.orig_cfg_path = os.environ.get('TMR_CONFIG_PATH')
        os.environ['TMR_CONFIG_PATH'] = os.path.join(self.tmp, 'config.json')
        server.DATA = self.tmp
        server.DB_PATH = os.path.join(self.tmp, 'tmr.sqlite')
        server.CONFIG['telegram'] = {}
        server.CONFIG['kepler'] = {'url': 'https://farm.gstar.su', 'token': ''}
        server.CONFIG['update'] = {'repo': 'Ertt87/penn-tmr', 'api_base': 'https://api.github.com', 'token': ''}
        server.init_db()
        self.httpd = server.Server(('127.0.0.1', 0), server.Handler)
        self.port = self.httpd.server_address[1]
        self.base = 'http://127.0.0.1:%d' % self.port
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self._cleanup)

    def _cleanup(self):
        try:
            self.httpd.shutdown()
            self.httpd.server_close()
        finally:
            server.DATA = self.orig_data
            server.DB_PATH = self.orig_db
            server.CONFIG.clear()
            server.CONFIG.update(self.orig_cfg)
            server.CONFIG['telegram'] = self.orig_tg
            server.CONFIG['kepler'] = self.orig_kp
            server.CONFIG['update'] = self.orig_upd
            if self.orig_cfg_path is None:
                os.environ.pop('TMR_CONFIG_PATH', None)
            else:
                os.environ['TMR_CONFIG_PATH'] = self.orig_cfg_path
            shutil.rmtree(self.tmp, ignore_errors=True)

    def req(self, path, data=None, headers=None, method=None):
        hdrs = dict(headers or {})
        raw = None
        if data is not None:
            if isinstance(data, (bytes, bytearray)):
                raw = bytes(data)
            elif isinstance(data, str):
                raw = data.encode('utf-8')
            else:
                raw = json.dumps(data).encode('utf-8')
            hdrs.setdefault('Content-Type', 'application/json')
        r = urllib.request.Request(self.base + path, data=raw, headers=hdrs, method=method)
        return NO_PROXY.open(r, timeout=60)

    def get_bytes(self, path, headers=None):
        with self.req(path, headers=headers) as resp:
            return resp.read(), resp.headers

    def get_json(self, path, headers=None):
        raw, _ = self.get_bytes(path, headers=headers)
        return json.loads(raw.decode('utf-8'))

    def post_json(self, path, obj, headers=None):
        if path == '/api/push' and isinstance(obj, dict):
            obj = dict({'client': server.VERSION}, **obj)
        with self.req(path, data=obj, headers=headers) as resp:
            return json.loads(resp.read().decode('utf-8'))

    def assertHttpError(self, expected_code, fn, *args, **kwargs):
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            fn(*args, **kwargs)
        body = ctx.exception.read().decode('utf-8', 'replace')
        self.assertEqual(ctx.exception.code, expected_code, body)
        return body


class TestStaticAndSecurity(ServerTestBase):
    def test_static_traversal_and_security_headers(self):
        body, hdrs = self.get_bytes('/')
        self.assertIn(b'core.js', body)
        self.assertIn(b'views-common.js', body)
        self.assertEqual(hdrs.get('X-Content-Type-Options'), 'nosniff')
        self.assertEqual(hdrs.get('X-Frame-Options'), 'DENY')
        csp = hdrs.get('Content-Security-Policy') or ''
        self.assertIn("script-src 'self'", csp)
        self.assertNotIn("'unsafe-inline'; style", csp)  # unsafe-inline только для style-src

        import re
        html_text = body.decode('utf-8')
        refs = re.findall(r'(?:src|href)="([^"?#]+\.(?:js|css))(?:\?[^"]*)?"', html_text)
        self.assertGreaterEqual(len(refs), 10)
        for asset in refs:
            asset_body, asset_hdrs = self.get_bytes('/' + asset.lstrip('/'))
            self.assertGreater(len(asset_body), 20, asset)
            self.assertEqual(asset_hdrs.get('X-Content-Type-Options'), 'nosniff')
            self.assertEqual(asset_hdrs.get('Cache-Control'), 'no-store')

        js_body, js_hdrs = self.get_bytes('/core.js')
        self.assertIn(b'sessionCalc', js_body)
        self.assertEqual(js_hdrs.get('X-Content-Type-Options'), 'nosniff')
        sw_body, sw_hdrs = self.get_bytes('/sw.js')
        self.assertIn(b'unregister', sw_body)
        self.assertEqual(sw_hdrs.get('Cache-Control'), 'no-store')
        self.assertIn('javascript', sw_hdrs.get('Content-Type') or '')
        self.assertHttpError(404, self.get_bytes, '/../server.py')

    def test_csrf_origin_host_and_content_type(self):
        payload = {'records': []}
        # Same-origin проходит
        res = self.post_json('/api/push', payload, headers={'Origin': self.base})
        self.assertEqual(res['rev'], 0)
        # Чужой Origin блокируется
        self.assertHttpError(403, self.post_json, '/api/push', payload, headers={'Origin': 'https://evil.example'})
        # Sec-Fetch-Site: cross-site блокируется
        self.assertHttpError(403, self.post_json, '/api/push', payload, headers={'Sec-Fetch-Site': 'cross-site'})
        # Не-JSON Content-Type (например form/text) блокируется
        self.assertHttpError(415, self.req, '/api/push', data='{"records":[]}', headers={'Content-Type': 'text/plain'})
        # Чужой Host (DNS rebinding) блокируется
        self.assertHttpError(403, self.get_bytes, '/api/info', headers={'Host': 'evil.example:%d' % self.port})

    def test_validation_rejects_bad_inputs_with_4xx_never_500(self):
        # Некорректный since
        self.assertHttpError(400, self.get_bytes, '/api/sync?since=abc')
        self.assertHttpError(400, self.get_bytes, '/api/sync?since=-5')
        # Некорректный JSON и не-объект
        self.assertHttpError(400, self.req, '/api/push', data='{bad json')
        self.assertHttpError(400, self.req, '/api/push', data='[1, 2, 3]')
        # NaN / Infinity запрещены
        self.assertHttpError(400, self.req, '/api/push', data='{"records":[{"id":"a1","kind":"session","data":{"dm":NaN}}]}')
        self.assertHttpError(400, self.req, '/api/push', data='{"records":[{"id":"a1","kind":"session","data":{"dm":Infinity}}]}')
        # Вредоносный id (XSS)
        self.assertHttpError(400, self.post_json, '/api/push', {'records': [{'id': '" onclick="alert(1)', 'kind': 'session', 'data': {}}]})
        self.assertHttpError(400, self.get_bytes, '/api/history?id=%22%3E%3Cscript%3E')
        # Неизвестный kind
        self.assertHttpError(400, self.post_json, '/api/push', {'records': [{'id': 'x1', 'kind': 'чужое', 'data': {}}]})
        # Невалидная дата
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [{'id': 's1', 'kind': 'session', 'data': {'date': '2026-02-30'}}]})
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [{'id': 's2', 'kind': 'session', 'data': {'date': '2026-01-<img/src=x>'}}]})
        # Отрицательная масса и СВ > 100
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [{'id': 's3', 'kind': 'session', 'data': {'samples': [{'w': [-5, 10, 10, 10]}]}}]})
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [{'id': 'i1', 'kind': 'intake', 'data': {'date': '2026-11-24', 'group': 'Г1', 'heads': 100, 'fed': 5000, 'dm': 150}}]})
        # Валидация kind=dm
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [{'id': 'dm1', 'kind': 'dm', 'data': {'date': '2026-11-28', 'feed': 'Т1', 'method': 'bad'}}]})
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [{'id': 'dm2', 'kind': 'dm', 'data': {'date': '2026-11-28', 'feed': 'Т1', 'storage': 'tower'}}]})
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [{'id': 'dm3', 'kind': 'dm', 'data': {'date': '2026-11-28', 'feed': 'Т1', 'dm': 120}}]})
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [{'id': 'dm4', 'kind': 'dm', 'data': {'date': '2026-11-28', 'feed': 'Т1', 'reps': [{'tare': -5, 'wet': 100, 'dry': 30}]}}]})
        # Валидация kind=walk
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [{'id': 'w1', 'kind': 'walk', 'data': {'date': '2026-11-30', 'group': 'Г1', 'stage': 'bad'}}]})
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [{'id': 'w2', 'kind': 'walk', 'data': {'date': '2026-11-30', 'group': 'Г1', 'chewing': -1}}]})
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [{'id': 'w3', 'kind': 'walk', 'data': {'date': '2026-11-30', 'group': 'Г1', 'resting': 1.5}}]})
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [{'id': 'w4', 'kind': 'walk', 'data': {'date': '2026-11-30', 'group': 'Г1', 'scores': [1, 2]}}]})
        # Валидация v1.8 и v1.9: refdm, stage, targetDmKg, groupTypes, harvestYear
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [{'id': 's4', 'kind': 'session', 'data': {'samples': [{'type': 'ref', 'w': [10, 10, 10, 10], 'refdm': 120}]}}]})
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [{'id': 's5', 'kind': 'session', 'data': {'samples': [{'type': 'ref', 'w': [10, 10, 10, 10], 'refdm': 0}]}}]})
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [{'id': 'i2', 'kind': 'intake', 'data': {'date': '2026-11-30', 'group': 'Г1', 'stage': 'bad'}}]})
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [{'id': 'w5', 'kind': 'walk', 'data': {'date': '2026-11-30', 'group': 'Г1', 'stage': 'bad2'}}]})
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [{'id': 'settings', 'kind': 'settings', 'data': {'feeds': [{'name': 'Т1', 'targetDmKg': -10}]}}]})
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [{'id': 'settings', 'kind': 'settings', 'data': {'groupTypes': {'Г1': 'wrong'}}}]})
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [{'id': 'settings', 'kind': 'settings', 'data': {'feeds': [{'name': 'Т1', 'harvestYear': 1800}]}}]})
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [{'id': 'settings', 'kind': 'settings', 'data': {'feeds': [{'name': 'Т1', 'harvestYear': 2025.5}]}}]})
        # Смена kind у существующей записи запрещена
        self.post_json('/api/push', {'records': [{'id': 'k1', 'kind': 'session', 'data': {'date': '2026-11-24'}}]})
        self.assertHttpError(400, self.post_json, '/api/push', {'records': [{'id': 'k1', 'kind': 'intake', 'data': {'date': '2026-11-24'}}]})


class TestSyncHistoryBackupAndLock(ServerTestBase):
    def test_sync_push_history_trash_and_tombstone_preservation(self):
        s0 = self.get_json('/api/sync?since=0')
        self.assertEqual(s0['rev'], 0)
        self.assertEqual(s0['records'], [])
        self.assertGreaterEqual(len(s0['dbId']), 16)
        self.assertEqual(s0['epoch'], '1')

        info = self.get_json('/api/info')
        self.assertEqual(info['version'], server.VERSION)
        self.assertEqual(info['dbId'], s0['dbId'])
        self.assertEqual(info['epoch'], '1')

        ses = {
            'date': '2026-11-24', 'group': 'ВР гр 6', 'loadNo': 1, 'kind': 'TMR', 'mixer': 'Миксер 1',
            'dm': 46.5, 'ndf': 30, 'createdAt': '2026-11-24T08:00:00',
            'samples': [
                {'type': 'fresh', 'point': 1, 'w': [26, 212, 67, 178]},
                {'type': 'fresh', 'point': 2, 'w': [25, 210, 70, 180]},
                {'type': 'ref', 'hours': 24, 'refpct': 3, 'w': [60, 190, 55, 150]},
                {'type': 'fresh', 'point': 3, 'w': [10, None, 5, 5]},
            ],
        }
        r = self.post_json('/api/push', {
            'expectedDbId': s0['dbId'],
            'expectedEpoch': s0['epoch'],
            'records': [
                {'id': 'a1', 'kind': 'session', 'data': ses, 'author': 'Тест'},
                {'id': 'i1', 'kind': 'intake', 'data': {'date': '2026-11-24', 'group': 'ВР гр 6', 'heads': 180, 'fed': 9400, 'dm': 46.5, 'ref': 250}},
                {'id': 'settings', 'kind': 'settings', 'data': {'groups': ['ВР гр 6'], 'mixers': ['Миксер 1'], 'opers': [], 'activeNorm': 'TMR — Miner Institute', 'p': {'cvTarget': 3}}},
            ],
        })
        self.assertEqual(r['rev'], 3)
        self.assertEqual(len(r['saved']), 3)

        # Повтор без изменений не увеличивает rev
        r_dup = self.post_json('/api/push', {'records': [{'id': 'a1', 'kind': 'session', 'data': ses}]})
        self.assertEqual(r_dup['rev'], 3)

        # Правка создаёт новую ревизию, старая уходит в history
        ses2 = dict(ses, comment='правка')
        r_upd = self.post_json('/api/push', {'records': [{'id': 'a1', 'kind': 'session', 'data': ses2}]})
        self.assertEqual(r_upd['rev'], 4)
        self.assertEqual([x['id'] for x in self.get_json('/api/sync?since=3')['records']], ['a1'])

        hist = self.get_json('/api/history?id=a1')
        self.assertEqual(len(hist['versions']), 1)
        self.assertEqual(hist['versions'][0]['rev'], 1)
        self.assertNotIn('comment', hist['versions'][0]['data'])

        res_hist = self.post_json('/api/restore', {'id': 'a1', 'rev': 1, 'author': 'Редактор'})
        self.assertTrue(res_hist['ok'])
        self.assertNotIn('comment', res_hist['record']['data'])

        # Удаление с пустым data: {} НЕ должно затирать прежние данные записи
        self.post_json('/api/push', {'records': [{'id': 'i1', 'kind': 'intake', 'data': {}, 'deleted': True}]})
        self.assertEqual(server.all_records('intake'), [])
        trash = self.get_json('/api/trash')
        i1_trash = next(x for x in trash['records'] if x['id'] == 'i1')
        self.assertEqual(i1_trash['data'].get('heads'), 180)
        restored = self.post_json('/api/restore', {'id': 'i1', 'author': 'Админ'})
        self.assertTrue(restored['ok'])
        self.assertEqual(restored['record']['data'].get('heads'), 180)

    def test_expected_db_id_and_epoch_conflict_409(self):
        self.assertHttpError(409, self.post_json, '/api/push', {
            'expectedDbId': '0000000000000000',
            'records': [{'id': 'a1', 'kind': 'session', 'data': {'date': '2026-11-24'}}],
        })
        self.assertHttpError(409, self.post_json, '/api/push', {
            'expectedEpoch': '999',
            'records': [{'id': 'a1', 'kind': 'session', 'data': {'date': '2026-11-24'}}],
        })

    def test_concurrent_sync_and_push_never_skips_revisions(self):
        errors = []
        stop = threading.Event()
        total_writes = 35

        def writer():
            try:
                for i in range(1, total_writes + 1):
                    self.post_json('/api/push', {
                        'records': [{'id': 'rec_%03d' % i, 'kind': 'session', 'data': {'date': '2026-11-24', 'group': 'Г1', 'loadNo': i}}]
                    })
            except Exception as e:
                errors.append(e)
            finally:
                stop.set()

        seen_ids = set()
        cursor = [0]

        def reader():
            try:
                while not stop.is_set():
                    res = self.get_json('/api/sync?since=%d' % cursor[0])
                    if res['rev'] > cursor[0] and not res['records']:
                        errors.append(AssertionError('Пропущена ревизия: cursor=%d -> rev=%d с пустым records' % (cursor[0], res['rev'])))
                        return
                    for r in res['records']:
                        seen_ids.add(r['id'])
                    cursor[0] = res['rev']
                # Финальный добор
                res = self.get_json('/api/sync?since=%d' % cursor[0])
                for r in res['records']:
                    seen_ids.add(r['id'])
                cursor[0] = res['rev']
            except Exception as e:
                errors.append(e)

        tw = threading.Thread(target=writer)
        tr = threading.Thread(target=reader)
        tr.start()
        tw.start()
        tw.join(timeout=30)
        tr.join(timeout=30)
        self.assertEqual(errors, [])
        self.assertEqual(cursor[0], total_writes)
        self.assertEqual(len(seen_ids), total_writes)

    def test_migration_from_v13_db_preserves_data_and_sets_user_version(self):
        legacy_dir = tempfile.mkdtemp(prefix='tmr-v13-')
        self.addCleanup(lambda: shutil.rmtree(legacy_dir, ignore_errors=True))
        legacy_db = os.path.join(legacy_dir, 'tmr.sqlite')
        con = sqlite3.connect(legacy_db)
        con.executescript('''
            create table rec (id text primary key, kind text not null, data text not null,
                rev integer not null, updated_at text, author text, deleted integer not null default 0);
            create table history (id text not null, rev integer not null, data text not null,
                updated_at text, author text, deleted integer, replaced_at text not null);
            create table meta (k text primary key, v text);
            insert into meta values ('db_id', 'legacy1234567890');
            insert into rec values ('r1', 'session', '{"date":"2026-11-20"}', 5, '2026-11-20T10:00:00', 'Тест', 0);
            insert into history values ('r1', 7, '{"date":"2026-11-20"}', '2026-11-20T10:00:00', 'Тест', 0, '2026-11-21T10:00:00');
        ''')
        con.commit()
        con.close()

        server.DATA = legacy_dir
        server.DB_PATH = legacy_db
        server.init_db()

        con = sqlite3.connect(legacy_db)
        try:
            ver = con.execute('PRAGMA user_version').fetchone()[0]
            seq = int(con.execute("select v from meta where k='server_seq'").fetchone()[0])
            ep = con.execute("select v from meta where k='epoch'").fetchone()[0]
            did = con.execute("select v from meta where k='db_id'").fetchone()[0]
        finally:
            con.close()
        self.assertEqual(ver, server.SCHEMA_VERSION)
        self.assertEqual(did, 'legacy1234567890')
        self.assertEqual(ep, '1')
        self.assertEqual(seq, 7)
        backups = os.listdir(os.path.join(legacy_dir, 'backup'))
        self.assertTrue(any(f.startswith('tmr-premigrate-') for f in backups), backups)

    def test_backup_integrity_and_safe_rotation(self):
        bdir = os.path.join(self.tmp, 'backup')
        os.makedirs(bdir, exist_ok=True)
        keep_foreign = os.path.join(bdir, 'manual_keep.txt')
        with open(keep_foreign, 'w', encoding='utf-8') as f:
            f.write('important')
        for day in range(1, 35):
            with open(os.path.join(bdir, 'tmr-202501%02d.sqlite' % (day if day <= 31 else day - 31)), 'w') as f:
                f.write('old')
        for m in range(1, 33):
            with open(os.path.join(bdir, 'tmr-2024%02d01.sqlite' % ((m - 1) % 12 + 1)), 'w') as f:
                f.write('old')
        path = server.backup_db()
        self.assertTrue(path and os.path.isfile(path))
        self.assertTrue(os.path.isfile(keep_foreign), 'ротация не должна трогать чужие файлы')
        con = sqlite3.connect(path)
        try:
            self.assertEqual(con.execute('PRAGMA integrity_check').fetchone()[0], 'ok')
        finally:
            con.close()
        daily = [f for f in os.listdir(bdir) if server.BACKUP_NAME_RE.match(f)]
        self.assertLessEqual(len(daily), 30)

    def test_db_lock_prevents_second_writer(self):
        h1 = server.acquire_db_lock(server.DB_PATH)
        self.assertIsNotNone(h1)
        try:
            h2 = server.acquire_db_lock(server.DB_PATH)
            self.assertIsNone(h2, 'второй захват блокировки на ту же БД должен отказать')
        finally:
            server.release_db_lock(h1)
        h3 = server.acquire_db_lock(server.DB_PATH)
        self.assertIsNotNone(h3)
        server.release_db_lock(h3)


class TwoDevicesBase(ServerTestBase):
    INTAKE = {'date': '2026-12-20', 'group': 'Гр 1', 'heads': 100, 'fed': 4000, 'dm': 45}

    def push(self, rid, kind, data, rev=None, **extra):
        rec = dict({'id': rid, 'kind': kind, 'data': data}, **extra)
        if rev is not None:
            rec['rev'] = rev
        res = self.post_json('/api/push', {'records': [rec]})
        return next(s for s in res['saved'] if s['id'] == rid)

    def stored(self, rid):
        return next(r for r in self.get_json('/api/sync?since=0')['records'] if r['id'] == rid)


class TestTwoDevices(TwoDevicesBase):
    """Одну и ту же запись правят с двух устройств: ни одна правка не должна пропасть молча."""

    def test_v234_different_fields_are_merged(self):
        base = self.push('i1', 'intake', self.INTAKE)['rev']
        self.push('i1', 'intake', dict(self.INTAKE, ref=120, comment='с компьютера'), base)
        got = self.push('i1', 'intake', dict(self.INTAKE, milk=31.5), base)
        self.assertEqual((got['data']['ref'], got['data']['comment'], got['data']['milk']), (120, 'с компьютера', 31.5))
        self.assertEqual(self.stored('i1')['data'], got['data'])

        # Одно и то же поле изменили оба: остаётся последнее, прежнее — в истории.
        rev = self.stored('i1')['rev']
        self.push('i1', 'intake', dict(got['data'], fed=4100), rev)
        last = self.push('i1', 'intake', dict(got['data'], fed=4200), rev)
        self.assertNotIn('data', last)
        self.assertEqual(self.stored('i1')['data']['fed'], 4200)
        hist = self.get_json('/api/history?id=i1')['versions']
        self.assertIn(4100, [v['data']['fed'] for v in hist])

    def test_v234_cleared_field_and_linked_fields(self):
        full = dict(self.INTAKE, ref=100, comment='старое', headsSource='snapshot')
        base = self.push('i1', 'intake', full)['rev']
        self.push('i1', 'intake', dict(full, heads=110, headsSource='manual', headsManual=True), base)
        got = self.push('i1', 'intake', dict(full, comment='', ref=None, refNone=True), base)['data']
        self.assertEqual((got['heads'], got['headsSource'], got['headsManual']), (110, 'manual', True))
        self.assertTrue(got['refNone'])
        self.assertIsNone(got.get('ref'))
        self.assertFalse(got.get('comment'))

    def test_v234_settings_lists_from_two_devices(self):
        st = {'groups': ['Гр 1', 'Гр 2'], 'opers': ['Иван', 'Пётр'], 'p': {'a': 1, 'b': 2},
              'feeds': [{'name': 'Траншея 1', 'crop': 'Сенаж', 'rationDm': 35}]}
        base = self.push('settings', 'settings', st)['rev']
        self.push('settings', 'settings', dict(st, opers=['Иван', 'Пётр', 'Олег'], p={'a': 5, 'b': 2}), base)
        self.push('settings', 'settings', dict(st, opers=['Пётр', 'Анна'], p={'a': 1, 'b': 7},
                                               feeds=[{'name': 'Траншея 1', 'crop': 'Сенаж', 'rationDm': 33}]), base)
        got = self.stored('settings')['data']
        self.assertEqual(sorted(got['opers']), ['Анна', 'Олег', 'Пётр'])
        self.assertEqual((got['p']['a'], got['p']['b']), (5, 7))
        self.assertEqual(got['feeds'][0]['rationDm'], 33)

    def test_v234_shift_from_devices_that_never_met(self):
        self.push('shift_2026-12-20', 'shift', {'date': '2026-12-20', 'crew': {'Миксер 1': 'Иван'}})
        got = self.push('shift_2026-12-20', 'shift', {'date': '2026-12-20', 'crew': {'Миксер 2': 'Пётр'}})
        self.assertEqual(got['data']['crew'], {'Миксер 1': 'Иван', 'Миксер 2': 'Пётр'})

    def test_v234_repeated_and_unchanged_push(self):
        base = self.push('i1', 'intake', self.INTAKE)['rev']
        mine = dict(self.INTAKE, fed=4100)
        first = self.push('i1', 'intake', mine, base)
        self.assertEqual(self.push('i1', 'intake', mine, base)['rev'], first['rev'], 'повтор не создаёт новую версию')
        now = self.push('i1', 'intake', dict(mine, fed=4300), first['rev'])
        late = self.push('i1', 'intake', mine, base)
        self.assertEqual((late['rev'], late['data']['fed']), (now['rev'], 4300), 'опоздавший повтор не откатывает чужую правку')
        same = self.push('i1', 'intake', self.INTAKE, base)
        self.assertEqual((same['rev'], same['data']['fed']), (now['rev'], 4300), 'форма без изменений ничего не откатывает')

    def test_v234_delete_and_unknown_revision(self):
        base = self.push('w1', 'walk', {'date': '2026-12-20', 'group': 'Гр 1', 'chewing': 60, 'resting': 40})['rev']
        self.push('w1', 'walk', {'date': '2026-12-20', 'group': 'Гр 1', 'chewing': 50, 'resting': 50}, base)
        self.push('w1', 'walk', {}, base, deleted=True)
        self.assertTrue(self.stored('w1')['deleted'])
        self.push('i1', 'intake', self.INTAKE)
        self.push('i1', 'intake', dict(self.INTAKE, fed=5000), 99999)
        self.assertEqual(self.stored('i1')['data']['fed'], 5000)

    def test_v234_two_new_records_for_one_day(self):
        self.push('pc', 'intake', dict(self.INTAKE, ref=130, comment='остатки'))
        got = self.push('phone', 'intake', dict(self.INTAKE, heads=98, headsSource='prev', milk=30))
        self.assertEqual((got['data']['ref'], got['data']['comment'], got['data']['milk']), (130, 'остатки', 30))
        self.assertEqual(got['data']['heads'], 100, 'перенесённое с прошлого дня поголовье уступает внесённому')
        self.assertTrue(self.stored('pc')['deleted'])

        # Восстановление из корзины не должно вытеснять активную запись без явного подтверждения (id, rev)
        # и не должно оставить две записи за сутки.
        phone_before = self.stored('phone')
        pc_before = self.stored('pc')
        phone_rev = phone_before['rev']
        for payload in ({'id': 'pc'}, {'id': 'pc', 'replace': []},
                        {'id': 'pc', 'replace': [{'id': 'phone', 'rev': phone_rev - 1}]}):
            conflict = json.loads(self.assertHttpError(422, self.post_json, '/api/restore', payload))
            self.assertEqual(conflict.get('code'), 'restore_conflict')
            self.assertEqual([(c['id'], c['rev'], c['reason']) for c in conflict['conflicts']],
                             [('phone', phone_rev, 'same_day')])
            self.assertEqual(self.stored('phone'), phone_before)
            self.assertEqual(self.stored('pc'), pc_before)

        self.post_json('/api/restore', {'id': 'pc', 'replace': [{'id': 'phone', 'rev': phone_rev}]})
        alive = [r['id'] for r in self.get_json('/api/sync?since=0')['records'] if r['kind'] == 'intake' and not r['deleted']]
        self.assertEqual(alive, ['pc'])
        self.assertTrue(self.stored('phone')['deleted'])

    def test_v234_merged_record_stays_valid(self):
        import itertools
        from srv import merge, validator
        kinds = {
            'walk': {'date': '2026-12-20', 'group': 'Гр 1', 'chewing': 60, 'resting': 40, 'scores': [0, 1, 5, 1, 0]},
            'manure': {'date': '2026-12-20', 'group': 'Гр 1', 'w': [10, 20, 30], 'marks': {'corn': True}},
            'intake': dict(self.INTAKE, mixer='М1', batchKg=5000, batchCount=2),
        }
        for kind, base in kinds.items():
            for a, b in itertools.product(list(base)[2:], repeat=2):
                theirs, mine = ({k: v for k, v in base.items() if k != drop} for drop in (a, b))
                out = merge.merge_record(kind, base, theirs, mine)
                validator.validate_record({'id': 'x', 'kind': kind, 'data': out})
                linked = any(a in g and b in g for g in merge.FIELD_GROUPS.get(kind, ()))   # связанные поля берутся вместе
                if not linked:
                    self.assertNotIn(a, out, (kind, a, b))


class TestTwoDevices235(TwoDevicesBase):
    """Потери данных, найденные независимой проверкой версии 2.3.4."""

    def alive(self, kind='intake'):
        return {r['id']: r['data'] for r in self.get_json('/api/sync?since=0')['records'] if r['kind'] == kind and not r['deleted']}

    def test_old_page_is_asked_to_reload(self):
        for client in (None, '2.3.4'):
            body = self.assertHttpError(426, self.post_json, '/api/push',
                                        {'client': client, 'records': [{'id': 'i1', 'kind': 'intake', 'data': self.INTAKE}]})
            self.assertIn('обновите страницу', body)
        self.assertEqual(self.alive(), {})

    def test_login_from_new_phone_keeps_settings(self):
        self.push('settings', 'settings', {'groups': ['Д1', 'Д2'], 'mixers': ['М1'], 'users': ['Зоотехник'], 'p': {'a': 5}})
        empty = {'groups': [], 'mixers': [], 'users': [], 'p': {'a': 1, 'b': 2}}
        self.push('settings', 'settings', dict(empty, users=['Новый']), base=empty)
        got = self.stored('settings')['data']
        self.assertEqual((got['groups'], got['mixers'], got['p']['a']), (['Д1', 'Д2'], ['М1'], 5))
        self.assertEqual(sorted(got['users']), ['Зоотехник', 'Новый'])

    def test_edit_of_record_that_was_joined_with_another(self):
        rev = self.push('pc', 'intake', self.INTAKE)['rev']
        self.push('phone', 'intake', dict(self.INTAKE, ref=130, comment='телефон'))
        res = self.post_json('/api/push', {'records': [{'id': 'pc', 'kind': 'intake', 'data': dict(self.INTAKE, fed=4200), 'rev': rev,
                                                        'updatedAt': '2026-12-20T10:00:00.000Z', 'author': 'ПК'}]})
        self.assertTrue(next(s for s in res['saved'] if s['id'] == 'pc')['deleted'])
        live = self.alive()
        self.assertEqual(list(live), ['phone'])
        self.assertEqual((live['phone']['fed'], live['phone']['ref'], live['phone']['comment']), (4200, 130, 'телефон'))
        # Тот же пакет пришёл ещё раз, когда раздачу уже исправили на телефоне.
        self.push('phone', 'intake', dict(live['phone'], fed=4300), self.stored('phone')['rev'])
        self.push('pc', 'intake', dict(self.INTAKE, fed=4200), rev, updatedAt='2026-12-20T10:00:00.000Z', author='ПК')
        self.assertEqual(self.alive()['phone']['fed'], 4300)

    def test_new_record_does_not_take_foreign_batch_weight(self):
        self.push('pc', 'intake', dict(self.INTAKE, mixer='М1', batchKg=4800, batchCount=2))
        got = self.push('phone', 'intake', dict(self.INTAKE, batchKg=5000))
        self.assertEqual((got['data']['mixer'], got['data']['batchKg']), ('М1', 5000))
        self.assertNotIn('batchCount', got['data'])
        self.push('pc2', 'intake', dict(self.INTAKE, group='Гр 2', batchKg=4800))
        self.assertEqual(self.push('phone2', 'intake', dict(self.INTAKE, group='Гр 2'))['data']['batchKg'], 4800)

    def test_untouched_autofilled_row_yields_to_entered_data(self):
        self.push('pc', 'intake', dict(self.INTAKE, heads=105, headsManual=True, headsSource='manual', fed=4800, dm=48))
        auto = dict(self.INTAKE, fed=4500, headsSource='snapshot')
        self.push('phone', 'intake', dict(auto, ref=90), base=auto)
        got = self.alive()['phone']
        self.assertEqual((got['heads'], got['headsManual'], got['fed'], got['dm'], got['ref']), (105, True, 4800, 48, 90))

    def test_merge_never_gives_more_refusals_than_feed(self):
        rev = self.push('i1', 'intake', dict(self.INTAKE, fed=5000, ref=300))['rev']
        self.push('i1', 'intake', dict(self.INTAKE, fed=250, ref=20, comment='опечатка'), rev)
        self.push('i1', 'intake', dict(self.INTAKE, fed=5000, ref=350), rev)
        got = self.stored('i1')['data']
        self.assertEqual((got['fed'], got['ref'], got['comment']), (5000, 350, 'опечатка'))

    def test_renamed_feed_is_neither_lost_nor_doubled(self):
        base = {'feeds': [{'name': 'Т1', 'rationDm': 35}, {'name': 'Т2', 'rationDm': 40}]}
        renamed = {'feeds': [{'name': 'Т1а', 'rationDm': 35}, {'name': 'Т2', 'rationDm': 40}]}
        edited = {'feeds': [{'name': 'Т1', 'rationDm': 33}, {'name': 'Т2', 'rationDm': 40}, {'name': 'Т3'}]}
        for first, second in ((renamed, edited), (edited, renamed)):
            old = self.stored('settings')['rev'] if self.alive('settings') else None
            rev = self.push('settings', 'settings', base, old)['rev']
            self.push('settings', 'settings', first, rev)
            self.push('settings', 'settings', second, rev)
            feeds = self.stored('settings')['data']['feeds']
            self.assertEqual([(f['name'], f.get('rationDm')) for f in feeds], [('Т1а', 33), ('Т2', 40), ('Т3', None)])

    def test_mixer_written_in_two_ways_is_one_shift(self):
        self.push('shift_2026-12-20', 'shift', {'date': '2026-12-20', 'crew': {'миксер  1': 'Иван', 'Миксер 2': 'Олег'}})
        self.push('shift_2026-12-20', 'shift', {'date': '2026-12-20', 'crew': {'Миксер 1': 'Пётр'}})
        self.assertEqual(self.alive('shift')['shift_2026-12-20']['crew'], {'Миксер 1': 'Пётр', 'Миксер 2': 'Олег'})

    def test_return_to_previous_value_is_not_a_repeat(self):
        at = '2026-12-20T10:00:0%d.000Z'
        rev = self.push('i1', 'intake', dict(self.INTAKE, ref=100), updatedAt=at % 0, author='А')['rev']
        self.push('i1', 'intake', dict(self.INTAKE, ref=200), rev, updatedAt=at % 1, author='А')
        last = self.push('i1', 'intake', dict(self.INTAKE, ref=300), self.stored('i1')['rev'], updatedAt=at % 2, author='А')['rev']
        self.push('i1', 'intake', dict(self.INTAKE, ref=200), rev, updatedAt=at % 3, author='Б')
        self.assertEqual(self.stored('i1')['data']['ref'], 200)
        # А вот правка, которую сервер уже принимал, второй раз не применяется — даже слитая с чужой или первая для записи.
        self.push('i1', 'intake', dict(self.INTAKE, ref=300), rev, updatedAt=at % 2, author='А')
        self.push('i1', 'intake', dict(self.INTAKE, ref=100), updatedAt=at % 0, author='А')
        self.assertEqual(self.stored('i1')['data']['ref'], 200)
        self.assertGreater(self.stored('i1')['rev'], last)

    def test_lost_answer_then_return_to_previous_value(self):
        """Правку приняли, ответ не дошёл, пользователь вернул прежнее значение: должно остаться прежнее."""
        at = '2026-12-20T10:0%d:00.000Z'
        st = {'groups': ['Д1'], 'p': {'a': 1}}
        for kind, was, new in (('intake', self.INTAKE, dict(self.INTAKE, fed=4600)), ('settings', st, {'groups': ['Д1', 'Д2'], 'p': {'a': 2}})):
            for base in (None, was):
                rid = 'settings' if kind == 'settings' else 'i%d' % bool(base)
                was = dict(was, group=rid) if kind == 'intake' else was
                new = dict(new, group=rid) if kind == 'intake' else new
                rev = self.push(rid, kind, was, *([self.stored(rid)['rev']] if base and kind == 'settings' else []))['rev']
                extra = {'base': was} if base else {}
                self.push(rid, kind, new, rev, updatedAt=at % 1, author='А', **extra)
                self.push(rid, kind, was, rev, updatedAt=at % 2, author='А', sent=[{'at': at % 1, 'by': 'А', 'data': new}], **extra)
                self.assertEqual(self.stored(rid)['data'], was)

    def test_lost_answer_of_new_record_joined_with_another(self):
        auto = dict(self.INTAKE)
        self.push('pc', 'intake', dict(self.INTAKE, comment='ПК'))
        self.push('phone', 'intake', dict(auto, fed=4600), base=auto, updatedAt='2026-12-20T10:01:00.000Z', author='Т')
        self.push('phone', 'intake', auto, base=auto, updatedAt='2026-12-20T10:02:00.000Z', author='Т',
                  sent=[{'at': '2026-12-20T10:01:00.000Z', 'by': 'Т', 'data': dict(auto, fed=4600)}])
        got = self.alive()['phone']
        self.assertEqual((got['fed'], got['comment']), (4000, 'ПК'))

    def test_unanswered_edit_that_never_arrived_changes_nothing(self):
        rev = self.push('i1', 'intake', self.INTAKE)['rev']
        self.push('i1', 'intake', dict(self.INTAKE, fed=5000), rev)
        for sent in ([{'at': '2026-12-20T10:01:00.000Z', 'by': 'А', 'data': dict(self.INTAKE, fed=4600)}], 'мусор', [1], [{'at': 1}]):
            self.push('i1', 'intake', dict(self.INTAKE, comment='x'), rev, sent=sent, updatedAt='2026-12-20T10:02:00.000Z', author='А')
            self.assertEqual(self.stored('i1')['data']['fed'], 5000)

    def test_dropped_feed_is_reported(self):
        rev = self.push('i1', 'intake', dict(self.INTAKE, fed=5000, ref=300))['rev']
        self.push('i1', 'intake', dict(self.INTAKE, fed=1000, ref=300), rev)
        note = self.push('i1', 'intake', dict(self.INTAKE, fed=5000, ref=1200), rev)['note']
        for part in ('Гр 1, 20.12.2026', 'раздача 1000 кг', 'остаток 1200 кг', 'проверьте'):
            self.assertIn(part, note)
        self.assertNotIn('note', self.push('i1', 'intake', dict(self.INTAKE, fed=5000, ref=1200, milk=30), self.stored('i1')['rev']))
        # Обе записи новые: остаток с телефона больше раздачи, внесённой на компьютере.
        self.push('pc', 'intake', dict(self.INTAKE, group='Гр 2', fed=900))
        got = self.push('phone', 'intake', dict(self.INTAKE, group='Гр 2', fed=4000, ref=1000), base=dict(self.INTAKE, group='Гр 2'))
        self.assertIn('раздача 900 кг', got['note'])

    def test_joined_record_moved_to_another_day_is_reported(self):
        rev = self.push('pc', 'intake', self.INTAKE)['rev']
        self.push('phone', 'intake', dict(self.INTAKE, ref=130))
        got = self.push('pc', 'intake', dict(self.INTAKE, date='2026-12-19'), rev, updatedAt='2026-12-20T10:00:00.000Z', author='ПК')
        self.assertIn('перенесена на 19.12.2026, но за 20.12.2026 осталась', got['note'])
        self.assertEqual(sorted(d['date'] for d in self.alive().values()), ['2026-12-19', '2026-12-20'])

    def test_server_stamps_are_utc_like_client_ones(self):
        self.push('pc', 'intake', self.INTAKE)
        self.push('phone', 'intake', dict(self.INTAKE, ref=130))
        phone_before = self.stored('phone')
        pc_before = self.stored('pc')
        phone_rev = phone_before['rev']
        conflict = json.loads(self.assertHttpError(422, self.post_json, '/api/restore', {'id': 'pc'}))
        self.assertEqual(conflict.get('code'), 'restore_conflict')
        self.assertEqual([(c['id'], c['rev'], c['reason']) for c in conflict['conflicts']],
                         [('phone', phone_rev, 'same_day')])
        self.assertEqual(self.stored('phone'), phone_before)
        self.assertEqual(self.stored('pc'), pc_before)

        self.post_json('/api/restore', {'id': 'pc', 'replace': [{'id': 'phone', 'rev': phone_rev}]})
        self.assertFalse(self.stored('pc')['deleted'])
        self.assertTrue(self.stored('phone')['deleted'])
        for rid in ('pc', 'phone'):
            at = self.stored(rid)['updatedAt']
            self.assertRegex(at, r'^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z$')
            age = datetime.datetime.now(datetime.timezone.utc) - datetime.datetime.fromisoformat(at.replace('Z', '+00:00'))
            self.assertLess(abs(age.total_seconds()), 60)

    def test_edit_without_revision_from_old_queue(self):
        seen = self.push('i1', 'intake', dict(self.INTAKE, ref=100))['rev']
        self.push('w1', 'walk', {'date': '2026-12-20', 'group': 'Гр 1', 'chewing': 60, 'resting': 40})
        self.push('i1', 'intake', dict(self.INTAKE, ref=100, comment='с компьютера'), seen)
        got = self.push('i1', 'intake', dict(self.INTAKE, ref=150), seenRev=seen)
        self.assertEqual((got['data']['ref'], got['data']['comment']), (150, 'с компьютера'))

    def test_invalid_merge_keeps_what_it_can(self):
        base = {'groups': ['a'], 'opers': ['Иван']}
        rev = self.push('settings', 'settings', base)['rev']
        self.push('settings', 'settings', {'groups': ['a'] + ['x%d' % i for i in range(300)], 'opers': ['Иван', 'Олег']}, rev)
        self.push('settings', 'settings', dict(base, groups=['a'] + ['y%d' % i for i in range(300)]), rev)
        got = self.stored('settings')['data']
        self.assertEqual((len(got['groups']), got['opers']), (301, ['Иван', 'Олег']))

    def test_mixer_aliases_are_checked_and_used_in_excel(self):
        self.assertHttpError(422, self.push, 'settings', 'settings', {'mixerAliases': {'м1': 5}})
        self.push('settings', 'settings', {'mixers': ['Большой', 'М2'], 'mixerAliases': {'миксер 1': 'Большой'}})
        self.push('shift_2026-12-20', 'shift', {'date': '2026-12-20', 'crew': {'Большой': 'Иван', 'М2': 'Иван'}})
        self.push('shift_2026-12-21', 'shift', {'date': '2026-12-21', 'crew': {'Большой': 'Иван', 'М2': 'Олег'}})
        for day in ('20', '21'):
            self.push('kp_2026-12-' + day, 'kepler_day', {'date': '2026-12-' + day, 'tier': 'A', 'groups': [], 'batches': [
                {'pid': 'p1', 'mx': 'Миксер  1', 'op': 'Оператор', 'loadKg': 100, 'unlKg': 100, 'grps': []},
                {'pid': 'p2', 'mx': 'Миксер 1, М2', 'op': 'Оператор', 'loadKg': 100, 'unlKg': 100, 'grps': []}]})
        import io
        import openpyxl
        raw, _ = self.get_bytes('/api/export.xlsx')
        cells = [[c.value for c in row] for ws in openpyxl.load_workbook(io.BytesIO(raw), data_only=False) for row in ws.iter_rows()]
        rows = [r for r in cells if 'p1' in r or 'p2' in r]
        self.assertEqual(len(rows), 4)
        self.assertEqual(sum('Иван' in r for r in rows), 3, 'двойной замес 21-го — без графика: на миксерах были разные люди')
        self.assertTrue(all('Большой' in r or 'Большой, М2' in r for r in rows))


class TestAssetsAndConnections(ServerTestBase):
    def test_v234_assets_are_cached_until_changed(self):
        import re
        html, hdrs = self.get_bytes('/')
        self.assertEqual(hdrs.get('Cache-Control'), 'no-store')
        refs = re.findall(r'(?:src|href)="([\w.-]+\.(?:js|css))\?v=([0-9a-f]{16})"', html.decode('utf-8'))
        self.assertGreaterEqual(len(refs), 18)
        for name, digest in refs:
            body, h = self.get_bytes('/%s?v=%s' % (name, digest))
            self.assertIn('immutable', h.get('Cache-Control'), name)
            self.assertEqual(hashlib.sha256(body).hexdigest()[:16], digest, name)
        self.assertEqual(self.get_bytes('/app.js?v=0000000000000000')[1].get('Cache-Control'), 'no-store')

    def test_v234_kepler_key_stays_with_its_server(self):
        from srv import kepler, state
        state.CONFIG['kepler'] = {'url': 'https://farm.gstar.su', 'token': 'demo-key-1234567890'}
        with self.assertRaises(state.HttpError) as ctx:
            kepler.configure_kepler('https://other.example')
        with self.assertRaises(state.HttpError):
            kepler.configure_kepler('http://farm.gstar.su')            # тот же сервер, но без шифрования
        self.assertEqual(ctx.exception.status, 422)
        self.assertEqual(state.CONFIG['kepler']['url'], 'https://farm.gstar.su')

        same = urllib.request.Request('https://farm.gstar.su/a', headers={'Authorization': 'Bearer x'})
        redirect = kepler._SameHostRedirect()
        for target, kept in (('https://farm.gstar.su/b', True), ('https://other.example/b', False),
                             ('http://farm.gstar.su/b', False)):
            new = redirect.redirect_request(same, None, 302, 'Found', {}, target)
            self.assertEqual(new.has_header('Authorization'), kept, target)

    def test_v234_telegram_without_network(self):
        server.CONFIG['telegram'] = {'token': '1:x', 'chat_id': '1', 'api_base': 'http://127.0.0.1:9'}
        msg = self.assertHttpError(502, self.post_json, '/api/telegram', {'text': 'проверка'})
        self.assertIn('Нет связи с Telegram', msg)

    def test_v234_intake_day_lookup_uses_index(self):
        from srv import db
        with db.db_tx(write=False) as con:
            plan = con.execute("explain query plan select * from rec where kind = 'intake' and deleted = 0 and id != 'x' "
                               "and json_extract(data, '$.date') = 'd' and json_extract(data, '$.group') = 'g'").fetchall()
        self.assertIn('rec_intake_day', ' '.join(str(tuple(p)) for p in plan))


class TestExcelTelegramAndImport(ServerTestBase):
    def test_export_excel_formula_injection_13_samples_and_preflight(self):
        import openpyxl
        warnings.filterwarnings('ignore')

        # 13 проб свежего корма + опасный комментарий "=1+1" и "+10 кг"
        samples_13 = [{'type': 'fresh', 'point': i, 'w': [25 + (i % 3), 210, 68, 178]} for i in range(1, 14)]
        samples_13.append({'type': 'ref', 'hours': 24, 'refpct': 3, 'w': [60, 190, 55, 150]})
        samples_13.append({'type': 'fresh', 'point': 14, 'w': [10, None, 5, 5]})  # неполная проба — должна отсеяться

        self.post_json('/api/push', {'records': [
            {'id': 's13', 'kind': 'session', 'data': {
                'date': '2026-11-24', 'group': 'ВР гр 6', 'loadNo': 1, 'kind': 'TMR',
                'mixer': 'Миксер 1', 'dm': 46.5, 'ndf': 30, 'comment': '=1+1', 'samples': samples_13,
            }},
            {'id': 's_straw', 'kind': 'session', 'data': {
                'date': '2026-11-27', 'group': 'Солома ячменная', 'loadNo': 1, 'kind': 'Дроблёная солома',
                'samples': [{'type': 'fresh', 'point': 1, 'w': [30, 80, 56, 34]}],
            }},
            {'id': 'i1', 'kind': 'intake', 'data': {
                'date': '2026-11-24', 'group': 'ВР гр 6', 'heads': 180, 'fed': 9400, 'dm': 46.5, 'ref': 250, 'comment': '+10 кг сена',
            }},
            {'id': 'm1', 'kind': 'manure', 'data': {
                'date': '2026-11-25', 'group': 'ВР гр 6', 'w': [30, 50, 120], 'starch': 4.2, 'cows': 12,
                'marks': {'grainWhole': True, 'mucin': True},
            }},
            {'id': 'm2', 'kind': 'manure', 'data': {'date': '2026-11-26', 'group': 'ВР гр 6', 'w': [10, None, 100]}},
            {'id': 'dm1', 'kind': 'dm', 'data': {
                'date': '2026-11-25', 'feed': 'Траншея 1 (кук. силос)', 'crop': 'Кукурузный силос', 'storage': 'bunker',
                'method': 'dry', 'reps': [{'tare': 140, 'wet': 240, 'dry': 171.8}], 'dm': 31.8, 'rationDm': 35.0,
                'batchKg': 3200, 'tags': {'rain': True}, 'comment': '=1+1',
            }},
            {'id': 'dm2', 'kind': 'dm', 'data': {
                'date': '2026-11-26', 'feed': 'Рукав 2 (сенаж)', 'crop': 'Сенаж (люцерна / бобовые)', 'storage': 'bag',
                'method': 'direct', 'dm': 38.5, 'rationDm': 37.0, 'applied': True,
            }},
            {'id': 'dm3', 'kind': 'dm', 'data': {
                'date': '2026-11-27', 'feed': 'TMR · ВР гр 6', 'crop': 'Готовый TMR', 'storage': '', 'group': 'ВР гр 6',
                'method': 'direct', 'dm': 47.2, 'rationDm': 48.0,
            }},
            {'id': 'dm4', 'kind': 'dm', 'data': {
                'date': '2026-11-28', 'feed': 'Солома ячменная', 'crop': 'Дроблёная солома', 'storage': '',
                'method': 'direct', 'dm': 87.5,
            }},
            {'id': 'w1', 'kind': 'walk', 'data': {
                'date': '2026-11-28', 'group': 'ВР гр 6', 'stage': 'lact', 'afterFeedHours': 2.0,
                'chewing': 21, 'resting': 9, 'chewsPerBolus': 62, 'scores': [0, 2, 15, 3, 0], 'comment': '=1+1',
            }},
            {'id': 'w2', 'kind': 'walk', 'data': {
                'date': '2026-11-29', 'group': 'Сухостой 1', 'stage': 'dry',
                'scores': [0, 1, 9, 10, 0],
            }},
            {'id': 'settings', 'kind': 'settings', 'data': {
                'groups': ['ВР гр 6'], 'mixers': ['Миксер 1'], 'opers': [],
                'groupTypes': {'ВР гр 6': 'lact', 'Сухостой 1': 'dry1'},
                'feeds': [{'name': 'Траншея 1 (кук. силос)', 'crop': 'Кукурузный силос', 'storage': 'bunker', 'harvestYear': 2025}],
                'activeNorm': 'TMR — Miner Institute', 'p': {'cvTarget': 3}, 'dm': {'adjThr': 1.5}, 'w': {'rumTarget': 62},
            }},
        ]})

        raw_xlsx, _ = self.get_bytes('/api/export.xlsx')
        wb = openpyxl.load_workbook(io.BytesIO(raw_xlsx))

        # СВ кормов (Penn State Extension) + год закладки (столбец 24)
        Dm = wb['СВ кормов']
        self.assertEqual(Dm['C2'].value, 1.5)
        self.assertEqual(Dm.cell(4, 2).value, 'Траншея 1 (кук. силос)')
        self.assertEqual(Dm.cell(4, 24).value, 2025)
        self.assertEqual(Dm.cell(4, 3).value, 'Кукурузный силос')
        self.assertEqual(Dm.cell(4, 4).value, 'Траншея / курган')
        self.assertEqual([Dm.cell(4, 6).value, Dm.cell(4, 7).value, Dm.cell(4, 8).value], [140, 240, 171.8])
        self.assertEqual(Dm.cell(4, 14).value, '=1+1')
        self.assertEqual(Dm.cell(4, 14).data_type, 's')
        self.assertEqual(Dm.cell(5, 9).value, 38.5)
        self.assertEqual(Dm.cell(5, 12).value, 'Да')
        self.assertIn('Рулоны в плёнке', str(Dm.cell(4, 21).value))

        # Обход группы (жвачка + балл навоза 1–5)
        Wk = wb['Обход группы']
        self.assertEqual(Wk['C2'].value, 62)
        self.assertEqual(Wk.cell(4, 2).value, 'ВР гр 6')
        self.assertEqual(Wk.cell(4, 3).value, 'Дойные')
        self.assertEqual([Wk.cell(4, 5).value, Wk.cell(4, 6).value, Wk.cell(4, 7).value], [21, 9, 62])
        self.assertEqual([Wk.cell(4, c).value for c in range(8, 13)], [0, 2, 15, 3, 0])
        self.assertEqual(Wk.cell(4, 13).value, '=1+1')
        self.assertEqual(Wk.cell(4, 13).data_type, 's')
        self.assertEqual(Wk.cell(5, 2).value, 'Сухостой 1')
        self.assertEqual(Wk.cell(5, 3).value, 'Сухостой')

        # Проверка roundtrip: экспорт -> импорт -> повторный импорт без дубликатов СВ кормов и Обхода группы
        rt_dir = tempfile.mkdtemp(prefix='tmr-rt-')
        self.addCleanup(lambda: shutil.rmtree(rt_dir, ignore_errors=True))
        rt_xlsx = os.path.join(rt_dir, 'out.xlsx')
        with open(rt_xlsx, 'wb') as f:
            f.write(raw_xlsx)
        orig_data, orig_db = server.DATA, server.DB_PATH
        try:
            server.DATA, server.DB_PATH = rt_dir, os.path.join(rt_dir, 'tmr.sqlite')
            server.init_db()
            server.import_book(rt_xlsx)
            dms1 = server.all_records('dm')
            self.assertEqual(len(dms1), 4)
            self.assertEqual(dms1[0]['data']['feed'], 'Траншея 1 (кук. силос)')
            self.assertEqual(dms1[0]['data']['reps'], [{'tare': 140, 'wet': 240, 'dry': 171.8}])
            self.assertEqual(dms1[1]['data']['applied'], True)
            self.assertEqual(dms1[2]['data']['feed'], 'TMR · ВР гр 6')
            self.assertEqual(dms1[2]['data']['storage'], '')
            self.assertEqual(dms1[2]['data'].get('group'), 'ВР гр 6')
            self.assertEqual(dms1[3]['data']['feed'], 'Солома ячменная')
            self.assertEqual(dms1[3]['data']['crop'], 'Дроблёная солома')
            self.assertEqual(dms1[3]['data']['storage'], '')
            walks1 = server.all_records('walk')
            self.assertEqual(len(walks1), 2)
            self.assertEqual(walks1[0]['data']['stage'], 'lact')
            self.assertEqual(walks1[0]['data']['chewing'], 21)
            self.assertEqual(walks1[0]['data']['scores'], [0, 2, 15, 3, 0])
            self.assertEqual(walks1[1]['data']['stage'], 'dry')
            self.assertEqual(walks1[1]['data']['scores'], [0, 1, 9, 10, 0])
            rt_st = server.all_records('settings')[0]['data']
            self.assertEqual(rt_st.get('w', {}).get('rumTarget'), 62)
            self.assertEqual(next(f for f in rt_st.get('feeds', []) if f['name'] == 'Траншея 1 (кук. силос)').get('harvestYear'), 2025)
            server.import_book(rt_xlsx, force=True)
            self.assertEqual(len(server.all_records('dm')), 4)
            self.assertEqual(len(server.all_records('walk')), 2)
        finally:
            server.DATA, server.DB_PATH = orig_data, orig_db

        # Навоз
        Mn = wb['Навоз']
        self.assertEqual([Mn.cell(4, c).value for c in (2, 3, 4, 5, 6, 7, 8)], ['ВР гр 6', 30, 50, 120, 4.2, 'целое зерно, слизь', 12])
        self.assertIsNone(Mn.cell(5, 2).value)
        self.assertEqual([Mn['C2'].value, Mn['E2'].value, Mn['G2'].value, Mn['I2'].value], [10, 20, 50, 3])
        self.assertIn('4,76 / 3,18 / 1,59 мм', str(Mn['J2'].value))

        # Проверка обновлённых формул v2.1.3 в Excel (рулоны 40-55, солома 84-92, Новотел в обходе, DM_MIN только для TMR)
        self.assertIn('55', str(Dm.cell(4, 21).value))
        self.assertIn('92', str(Dm.cell(4, 21).value))
        self.assertIn('Новотел', str(Wk.cell(4, 16).value))
        self.assertIn('Новотел', str(Wk.cell(4, 21).value))
        self.assertIn('$X$3=1', str(wb['Отчёт']['X6'].value))

        # Журнал + защита от формул из пользовательских строк
        J = wb['Журнал']
        self.assertEqual(J.cell(4, 2).value, 'ВР гр 6')
        self.assertEqual(J.cell(4, 4).value, 'Свежий TMR')
        self.assertEqual(J.cell(4, 28).value, '=1+1')
        self.assertEqual(J.cell(4, 28).data_type, 's', 'пользовательский комментарий =1+1 должен оставаться строкой, не формулой')
        self.assertEqual(J.cell(17, 4).value, 'Остатки')
        self.assertEqual(J.cell(18, 4).value, 'Дроблёная солома')
        self.assertIsNone(J.cell(19, 1).value, 'неполная 14-я проба не должна попасть в книгу')

        # Потребление + формула валидации отрицательного DMI
        P = wb['Потребление']
        self.assertEqual([P.cell(4, c).value for c in (2, 3, 4, 5, 6)], ['ВР гр 6', 180, 9400, 46.5, 250])
        self.assertEqual(P.cell(4, 16).value, '+10 кг сена')
        self.assertEqual(P.cell(4, 16).data_type, 's')
        self.assertIn('Потребление СВ меньше нуля', str(P.cell(4, 15).value))
        self.assertIn('>=0', str(P.cell(4, 17).value))

        # Отчёт: средние и CV должны ссылаться на «Замесы» (все 13 проб), а не на AVERAGE(D21:D32)
        R = wb['Отчёт']
        self.assertIn("'Замесы'", str(R['D33'].value))
        self.assertIn("'Замесы'", str(R['E35'].value))
        self.assertIn("'Замесы'", str(R['H35'].value))
        self.assertNotIn('AVERAGE(D21:D32)', str(R['D33'].value))

        # Настройки
        N = wb['Настройки']
        self.assertEqual(N['B11'].value, 'TMR — Miner Institute')
        self.assertEqual(N['B21'].value, 3)

        # Фильтрованная выгрузка Excel (только TMR и Потребление за 24–25.11.2026)
        flt_xlsx, _ = self.get_bytes('/api/export.xlsx?from=2026-11-24&to=2026-11-25&sections=tmr,intake&filterGroups=1&g=' + urllib.parse.quote('ВР гр 6'))
        fwb = openpyxl.load_workbook(io.BytesIO(flt_xlsx))
        self.assertEqual(fwb['Журнал'].cell(4, 2).value, 'ВР гр 6')
        self.assertIsNone(fwb['Навоз'].cell(4, 1).value)
        self.assertIsNone(fwb['СВ кормов'].cell(4, 1).value)
        self.assertIsNone(fwb['Обход группы'].cell(4, 1).value)

        # Регрессия «33 при 30 группах»: 30 групп + ямы силоса/сенажа/соломы должны успешно выгружаться, и до 120 групп тоже
        self.post_json('/api/push', {'records': [
            {'id': 'settings', 'kind': 'settings', 'data': {'groups': ['Г%d' % i for i in range(30)]}},
        ]})
        ok30_xlsx, _ = self.get_bytes('/api/export.xlsx')
        self.assertGreater(len(ok30_xlsx), 5000)

        # Preflight лимита групп (>120) должен давать 422
        self.post_json('/api/push', {'records': [
            {'id': 'settings', 'kind': 'settings', 'data': {'groups': ['Г%d' % i for i in range(121)]}},
        ]})
        self.assertHttpError(422, self.get_bytes, '/api/export.xlsx')

    def test_telegram_stub_and_error_handling(self):
        self.assertHttpError(400, self.post_json, '/api/telegram', {'text': 'x'})

        seen = {}

        class Stub(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                seen['path'] = self.path
                seen['ctype'] = self.headers.get('Content-Type')
                seen['body'] = self.rfile.read(int(self.headers['Content-Length']))
                if b'trigger-400' in seen['body']:
                    out = b'{"ok": false, "description": "Bad Request: chat not found"}'
                    self.send_response(400)
                else:
                    out = b'{"ok": true}'
                    self.send_response(200)
                self.send_header('Content-Length', str(len(out)))
                self.end_headers()
                self.wfile.write(out)

        stub = ThreadingHTTPServer(('127.0.0.1', 0), Stub)
        threading.Thread(target=stub.serve_forever, daemon=True).start()
        self.addCleanup(lambda: (stub.shutdown(), stub.server_close()))

        server.CONFIG['telegram'] = {
            'token': 'TEST-KEY', 'chat_id': '-100123',
            'api_base': 'http://127.0.0.1:%d' % stub.server_address[1],
        }
        png = bytes([137, 80, 78, 71, 13, 10, 26, 10]) + b'0' * 64
        res_photo = self.post_json('/api/telegram', {
            'text': 'Просев TMR · итог',
            'png': 'data:image/png;base64,' + base64.b64encode(png).decode(),
        })
        self.assertEqual(res_photo, {'ok': True})
        self.assertEqual(seen['path'], '/botTEST-KEY/sendPhoto')
        self.assertTrue(seen['ctype'].startswith('multipart/form-data'))
        self.assertIn(png, seen['body'])

        res_txt = self.post_json('/api/telegram', {'text': 'только текст'})
        self.assertEqual(res_txt, {'ok': True})
        self.assertEqual(seen['path'], '/botTEST-KEY/sendMessage')

        err_body = self.assertHttpError(502, self.post_json, '/api/telegram', {'text': 'trigger-400'})
        self.assertIn('chat not found', json.loads(err_body)['error'])
        self.assertTrue(self.get_json('/api/info')['telegram'])

    def test_build_journal_copies_identical(self):
        root_gen = os.path.join(HERE, '..', '..', 'build_journal.py')
        app_gen = os.path.join(HERE, '..', 'build_journal.py')
        if os.path.exists(root_gen) and os.path.exists(app_gen):
            with open(root_gen, 'rb') as f1, open(app_gen, 'rb') as f2:
                self.assertEqual(f1.read(), f2.read(), 'app/build_journal.py отличается от ../build_journal.py')

    def test_import_book_is_idempotent(self):
        demo_path = DEMO_BOOK
        if not os.path.exists(demo_path):
            import build_journal as bj
            demo_path = os.path.join(self.tmp, 'demo.xlsx')
            bj.build(demo_path, True)
        server.import_book(demo_path)
        ss = server.all_records('session')
        self.assertEqual(len(ss), 15)
        self.assertEqual(len(server.all_records('intake')), 122)
        mm = server.all_records('manure')
        self.assertEqual(len(mm), 3)
        self.assertEqual(mm[0]['data']['w'], [44, 50, 106])
        self.assertEqual(mm[0]['data']['marks'], {'grainCracked': True, 'longFiber': True})
        imp_st = server.all_records('settings')[0]['data']
        self.assertEqual(imp_st.get('activeNorm'), 'TMR — Penn State')
        self.assertEqual(len(imp_st.get('p', {}).get('d', [])), 4)
        self.assertEqual(imp_st.get('m', {}).get('botMin'), 50)
        first = [x['data'] for x in ss if x['data']['date'] == '2026-09-07'][0]
        self.assertEqual(len(first['samples']), 11)
        self.assertEqual(first['samples'][-1]['type'], 'ref')
        self.assertEqual(first['mixer'], 'Миксер 1')

        rev_after_first = self.get_json('/api/sync?since=0')['rev']
        # Повторный импорт с force=True не должен плодить дубликаты и лишние ревизии
        server.import_book(demo_path, force=True)
        self.assertEqual(len(server.all_records('session')), 15)
        self.assertEqual(len(server.all_records('intake')), 122)
        self.assertEqual(len(server.all_records('manure')), 3)
        self.assertEqual(self.get_json('/api/sync?since=0')['rev'], rev_after_first)
        backups = os.listdir(os.path.join(self.tmp, 'backup'))
        self.assertTrue(any(f.startswith('tmr-preimport-') for f in backups), backups)

    def test_phone_addresses_fast(self):
        import time
        t0 = time.monotonic()
        addrs, vpn = server.phone_addresses()
        dt = time.monotonic() - t0
        self.assertLess(dt, 1.0, f'phone_addresses() работал слишком долго: {dt:.2f}s')
        self.assertIsInstance(addrs, list)
        self.assertIsInstance(vpn, bool)
        c_addrs, c_vpn = server.get_cached_phone_addresses()
        self.assertIsInstance(c_addrs, list)
        self.assertIsInstance(c_vpn, bool)


    def test_v20_validation_and_heifer_excel(self):
        import io
        import openpyxl

        self.post_json('/api/push', {'records': [
            {'id': 'settings', 'kind': 'settings', 'data': {
                'groups': ['Телята 1', 'Дойная 1'],
                'groupTypes': {'Телята 1': 'heif_3_6', 'Дойная 1': 'lact'},
                'mixers': ['Миксер 1'],
                'mixerSpecs': {'Миксер 1': {'volumeM3': 24.5}},
            }},
            {'id': 'w-heif', 'kind': 'walk', 'data': {
                'date': '2026-11-30', 'group': 'Телята 1', 'stage': 'heif_3_6',
                'chewing': 13, 'resting': 12, 'scores': [0, 2, 14, 4, 0],
            }},
            {'id': 'int-heif', 'kind': 'intake', 'data': {
                'date': '2026-11-30', 'group': 'Телята 1', 'stage': 'heif_9_12',
                'heads': 40, 'fed': 800, 'dm': 50, 'ref': 16,
            }},
        ]})

        # Некорректный объём миксера (<= 0 или > 200) должен отклоняться с 422
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [
            {'id': 'settings', 'kind': 'settings', 'data': {'mixerSpecs': {'Миксер 1': {'volumeM3': -5}}}},
        ]})
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [
            {'id': 'settings', 'kind': 'settings', 'data': {'groupTypes': {'Г1': 'invalid_stage'}}},
        ]})

        raw_xlsx, _ = self.get_bytes('/api/export.xlsx')
        wb = openpyxl.load_workbook(io.BytesIO(raw_xlsx))
        N = wb['Настройки']
        self.assertEqual(N.cell(42, 3).value, 'Миксер 1')
        self.assertEqual(N.cell(42, 4).value, 24.5)
        Wk = wb['Обход группы']
        self.assertEqual(Wk.cell(4, 3).value, 'Телята 3–6 мес.')

        rt_dir = tempfile.mkdtemp(prefix='tmr-v20-rt-')
        self.addCleanup(lambda: shutil.rmtree(rt_dir, ignore_errors=True))
        rt_xlsx = os.path.join(rt_dir, 'book.xlsx')
        with open(rt_xlsx, 'wb') as f:
            f.write(raw_xlsx)
        orig_data, orig_db = server.DATA, server.DB_PATH
        try:
            server.DATA, server.DB_PATH = rt_dir, os.path.join(rt_dir, 'tmr.sqlite')
            server.init_db()
            server.import_book(rt_xlsx)
            imp_w = server.all_records('walk')
            self.assertEqual(imp_w[0]['data']['stage'], 'heif_3_6')
            imp_st = server.all_records('settings')[0]['data']
            self.assertEqual(imp_st.get('mixerSpecs', {}).get('Миксер 1', {}).get('volumeM3'), 24.5)
        finally:
            server.DATA, server.DB_PATH = orig_data, orig_db

    def test_v20_backups_external_dir_and_restore(self):
        orig_root = server.ROOT
        orig_cfg = dict(server.CONFIG)
        orig_ext = dict(server.EXT_BACKUP_STATUS)
        root_tmp = tempfile.mkdtemp(prefix='tmr-cfg-')
        ext_dir = tempfile.mkdtemp(prefix='tmr-extbk-')
        self.addCleanup(lambda: (
            setattr(server, 'ROOT', orig_root),
            server.CONFIG.clear(),
            server.CONFIG.update(orig_cfg),
            server.EXT_BACKUP_STATUS.clear(),
            server.EXT_BACKUP_STATUS.update(orig_ext),
            shutil.rmtree(root_tmp, ignore_errors=True),
            shutil.rmtree(ext_dir, ignore_errors=True),
        ))
        server.ROOT = root_tmp

        # Исходная запись №1
        self.post_json('/api/push', {'records': [
            {'id': 's-before', 'kind': 'session', 'data': {'date': '2026-11-29', 'group': 'Г1', 'kind': 'TMR', 'samples': []}},
        ]})

        # Подключаем внешнюю папку и проверяем зеркалирование
        cfg_res = self.post_json('/api/backup/config', {'extraDir': ext_dir})
        self.assertEqual(cfg_res['extraDir'], os.path.normpath(ext_dir))
        self.assertTrue(cfg_res['extraOk'])
        self.assertTrue(any(b['inExtra'] for b in cfg_res['backups']))

        # Ошибка на выбор папки внутри каталога данных
        self.assertHttpError(422, self.post_json, '/api/backup/config', {'extraDir': os.path.join(self.tmp, 'backup')})

        # Создаём ручную точку восстановления
        cr_res = self.post_json('/api/backup/create', {})
        snap_name = cr_res['created']
        self.assertTrue(snap_name.startswith('tmr-manual-'))
        self.assertTrue(os.path.isfile(os.path.join(ext_dir, snap_name)))

        # Добавляем запись №2 уже ПОСЛЕ снимка
        push2 = self.post_json('/api/push', {'records': [
            {'id': 's-after', 'kind': 'session', 'data': {'date': '2026-11-30', 'group': 'Г1', 'kind': 'TMR', 'samples': []}},
        ]})
        old_epoch = push2['epoch']

        # Скачивание текущей базы и архивной копии + защита от path traversal
        cur_bytes, _ = self.get_bytes('/api/backup/download?current=1')
        self.assertTrue(cur_bytes.startswith(b'SQLite format 3\x00'))
        snap_bytes, _ = self.get_bytes('/api/backup/download?name=' + urllib.parse.quote(snap_name))
        self.assertTrue(snap_bytes.startswith(b'SQLite format 3\x00'))
        self.assertHttpError(400, self.get_bytes, '/api/backup/download?name=../tmr.sqlite')

        # Откат на снимок snap_name: запись s-after исчезает, создаётся tmr-prerestore, epoch растёт
        rest = self.post_json('/api/backup/restore', {'name': snap_name})
        self.assertTrue(rest['ok'])
        self.assertTrue(rest['preRestore'].startswith('tmr-prerestore-'))
        self.assertNotEqual(str(rest['epoch']), str(old_epoch))

        ids_after = {r['id'] for r in self.get_json('/api/sync?since=0')['records']}
        self.assertIn('s-before', ids_after)
        self.assertNotIn('s-after', ids_after)

        # Пуш со старым epoch от несинхронизированного телефона должен вернуть 409 Conflict
        self.assertHttpError(409, self.post_json, '/api/push', {
            'expectedEpoch': old_epoch,
            'records': [{'id': 's-stale', 'kind': 'session', 'data': {'date': '2026-11-30', 'group': 'Г1', 'samples': []}}],
        })

    def test_kepler_integration_stub_and_pagination(self):
        # Сначала Kepler не настроен
        info0 = self.get_json('/api/info')
        self.assertFalse(info0['kepler'])
        self.assertHttpError(400, self.get_json, '/api/kepler/groups')

        req_log = []
        valid_secret = '2|KP-TEST-99'

        class KeplerStub(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                auth = self.headers.get('Authorization') or ''
                req_log.append((self.path, auth))
                if auth != 'Bearer ' + valid_secret:
                    body = b'{"message": "Unauthenticated"}'
                    self.send_response(401)
                    self.send_header('Content-Type', 'application/json')
                    self.send_header('Content-Length', str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                parsed = urllib.parse.urlparse(self.path)
                qs = urllib.parse.parse_qs(parsed.query)
                if parsed.path == '/api/external/v1/feeding-references/groups':
                    payload = {
                        'success': True,
                        'data': [
                            {'id': 2070, 'name': 'гр 2 ВР', 'bodies': 102, 'norma': 52, 'archived': False},
                            {'id': 2099, 'name': 'ВР Склад', 'bodies': 0, 'norma': None, 'archived': False},
                            {'id': 2082, 'name': 'Гр 25 телки (8-9)', 'bodies': 64, 'norma': 18, 'archived': False},
                        ],
                        'meta': {'per_page': 200, 'count': 3, 'next_cursor': None, 'has_more': False},
                    }
                elif parsed.path == '/api/external/v1/feeding-references/feed-mixers':
                    payload = {
                        'success': True,
                        'data': [
                            {'id': 189, 'name': 'Koblik 18', 'payload': 6000, 'archived': False},
                        ],
                        'meta': {'per_page': 200, 'count': 1, 'next_cursor': None, 'has_more': False},
                    }
                elif parsed.path == '/api/external/v1/loads':
                    payload = {
                        'success': True,
                        'data': [
                            {'id': 10, 'process_id': 'p-shared', 'feed_mixer_id': 189, 'weight': 3000, 'occurred_at': '2026-11-29T08:00:00Z'},
                            {'id': 11, 'process_id': 'p-shared', 'feed_mixer_id': 189, 'weight': 1800, 'occurred_at': '2026-11-29T08:05:00Z'},
                            {'id': 12, 'process_id': 'p-single', 'feed_mixer_id': 189, 'weight': 1500, 'occurred_at': '2026-11-29T16:00:00Z'},
                        ],
                        'meta': {'per_page': 200, 'count': 3, 'next_cursor': None, 'has_more': False},
                    }
                elif parsed.path == '/api/external/v1/unloads':
                    cur = qs.get('cursor', [''])[0]
                    if not cur:
                        payload = {
                            'success': True,
                            'data': [
                                {'id': 1, 'process_id': 'p-shared', 'feed_mixer_id': 189, 'group_id': 2070, 'weight': 2534.4, 'occurred_at': '2026-11-29T08:15:00Z', 'data_issues': []},
                                {'id': 2, 'process_id': 'p-wh', 'feed_mixer_id': 189, 'group_id': 2099, 'weight': 900, 'occurred_at': '2026-11-29T09:00:00Z', 'data_issues': []},
                                {'id': 3, 'process_id': 'p-old', 'feed_mixer_id': 189, 'group_id': 2070, 'weight': 1000, 'occurred_at': '2026-11-28T23:50:00Z', 'data_issues': []},  # чужая дата
                            ],
                            'meta': {'per_page': 200, 'count': 3, 'next_cursor': 'p2', 'has_more': True},
                        }
                    else:
                        payload = {
                            'success': True,
                            'data': [
                                {'id': 4, 'process_id': 'p-single', 'feed_mixer_id': 189, 'group_id': 2070, 'weight': 1500.6, 'occurred_at': '2026-11-29T16:20:00Z', 'data_issues': []},
                                {'id': 5, 'process_id': 'p-shared', 'feed_mixer_id': 189, 'group_id': 2082, 'weight': 1152, 'occurred_at': '2026-11-29T08:20:00Z', 'data_issues': ['late']},
                            ],
                            'meta': {'per_page': 200, 'count': 2, 'next_cursor': None, 'has_more': False},
                        }
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                raw = json.dumps(payload, ensure_ascii=False).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        stub = ThreadingHTTPServer(('127.0.0.1', 0), KeplerStub)
        threading.Thread(target=stub.serve_forever, daemon=True).start()
        self.addCleanup(lambda: (stub.shutdown(), stub.server_close()))
        stub_admin_url = 'http://127.0.0.1:%d/admin/api-tokens' % stub.server_address[1]

        # Сохранение конфига: нормализация URL + маскирование токена (сырой токен не утекает!)
        cfg_res = self.post_json('/api/kepler/config', {'url': stub_admin_url, 'token': 'Bearer ' + valid_secret})
        self.assertTrue(cfg_res['configured'])
        self.assertEqual(cfg_res['url'], 'http://127.0.0.1:%d' % stub.server_address[1])
        self.assertNotIn(valid_secret, json.dumps(cfg_res))
        self.assertEqual(self.get_json('/api/kepler/config')['tokenMask'], '…EST-99')
        self.assertTrue(self.get_json('/api/info')['kepler'])

        # Загрузка справочника групп и миксеров Kepler
        grps = self.get_json('/api/kepler/groups')['groups']
        self.assertEqual([g['id'] for g in grps], ['2070', '2099', '2082'])
        self.assertEqual(grps[0]['bodies'], 102)
        mxs = self.get_json('/api/kepler/mixers')['mixers']
        self.assertEqual(len(mxs), 1)
        self.assertEqual(mxs[0]['name'], 'Koblik 18')
        self.assertEqual(mxs[0]['payload'], 6000.0)

        # Двухстраничная загрузка суточных раздач + агрегация замесов и % загрузки миксеров
        unloads = self.get_json('/api/kepler/unloads?date=2026-11-29')
        self.assertEqual(unloads['date'], '2026-11-29')
        self.assertEqual(unloads['totalUnloads'], 4)
        self.assertEqual(len(unloads['mixers']), 1)
        batches_by_pid = {b['processId']: b for b in unloads['batches']}
        self.assertEqual(batches_by_pid['p-shared']['batchKg'], 4800.0)
        self.assertEqual(batches_by_pid['p-shared']['fillPct'], 80.0)
        self.assertEqual(batches_by_pid['p-shared']['groupsCount'], 2)
        by_id = {it['groupId']: it for it in unloads['items']}
        self.assertEqual(by_id['2070']['fedKg'], 4035.0)
        self.assertEqual(by_id['2070']['unloadCount'], 2)
        self.assertEqual(by_id['2070']['batchCount'], 2)
        self.assertEqual(by_id['2070']['mixer'], 'Koblik 18')
        self.assertEqual(by_id['2070']['mixerFillPct'], 52.5)
        self.assertEqual(by_id['2070']['mixerFillMinPct'], 25.0)
        self.assertEqual(by_id['2070']['mixerFillMaxPct'], 80.0)
        self.assertEqual(by_id['2082']['mixerFillPct'], 80.0)
        self.assertEqual(by_id['2082']['batchKg'], 4800.0)
        self.assertEqual(by_id['2070']['firstAt'], '08:15')
        self.assertEqual(by_id['2070']['lastAt'], '16:20')
        self.assertEqual(by_id['2082']['issuesCount'], 1)
        self.assertHttpError(422, self.get_json, '/api/kepler/unloads?date=29.11.2026')

        # Валидация settings.mixerSpecs (maxKg) и intake.mixerFillPct при /api/push
        ok_mx_push = self.post_json('/api/push', {'records': [
            {'id': 'settings', 'kind': 'settings', 'data': {
                'groups': ['гр 2 ВР'],
                'mixers': ['Koblik 18'],
                'mixerSpecs': {'Koblik 18': {'volumeM3': 18, 'maxKg': 6000}},
                'keplerGroups': {'2070': {'name': 'гр 2 ВР', 'localGroup': 'гр 2 ВР', 'enabled': True}},
            }},
            {'id': 'int-mx-1', 'kind': 'intake', 'data': {
                'date': '2026-11-29', 'group': 'гр 2 ВР', 'heads': 102, 'fed': 4035, 'dm': 48,
                'mixer': 'Koblik 18', 'batchKg': 4800, 'mixerFillPct': 80, 'batchCount': 1,
            }},
        ]})
        self.assertEqual(len(ok_mx_push['saved']), 2)
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [
            {'id': 'settings', 'kind': 'settings', 'data': {'mixerSpecs': {'Koblik 18': {'maxKg': -10}}}},
        ]})
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [
            {'id': 'int-bad-mx', 'kind': 'intake', 'data': {
                'date': '2026-11-29', 'group': 'гр 2 ВР', 'heads': 102, 'fed': 4035, 'dm': 48, 'mixerFillPct': 500,
            }},
        ]})

        # Валидация settings.keplerGroups при /api/push
        ok_push = self.post_json('/api/push', {'records': [
            {'id': 'settings', 'kind': 'settings', 'data': {
                'groups': ['гр 2 ВР'],
                'keplerGroups': {'2070': {'name': 'гр 2 ВР', 'localGroup': 'гр 2 ВР', 'enabled': True}},
            }},
        ]})
        self.assertEqual(len(ok_push['saved']), 1)
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [
            {'id': 'settings', 'kind': 'settings', 'data': {
                'keplerGroups': {'2070': {'enabled': 'yes'}},
            }},
        ]})

        # Обработка 401 от Kepler -> 502 для клиента
        self.post_json('/api/kepler/config', {'url': stub_admin_url, 'token': 'bad-secret'})
        err_401 = self.assertHttpError(502, self.get_json, '/api/kepler/groups')
        self.assertIn('отклонил API-ключ', json.loads(err_401)['error'])

        # Отключение ключа
        cleared = self.post_json('/api/kepler/config', {'url': stub_admin_url, 'clear': True})
        self.assertFalse(cleared['configured'])
        self.assertFalse(self.get_json('/api/info')['kepler'])

    def test_kepler_dated_headcount_snapshots_and_leftovers(self):
        secret = '3|KP-DATED-HEADS'
        snap_calls = []

        class DatedKeplerStub(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                auth = self.headers.get('Authorization') or ''
                if auth != 'Bearer ' + secret:
                    self.send_response(401)
                    self.end_headers()
                    return
                parsed = urllib.parse.urlparse(self.path)
                path = parsed.path
                if path == '/api/external/v1/feeding-references/groups':
                    payload = {
                        'success': True,
                        'data': [
                            {'id': 2070, 'name': 'гр 2 ВР', 'bodies': 98, 'norma': 52, 'archived': False},
                            {'id': 2071, 'name': 'гр 3 ВР', 'bodies': 101, 'norma': 63, 'archived': False},
                            {'id': 2082, 'name': 'гр 10 СУХ2', 'bodies': 60, 'norma': 124, 'archived': False},
                            {'id': 2090, 'name': 'гр 22 телки', 'bodies': 120, 'norma': 96, 'archived': False},
                        ],
                        'meta': {'per_page': 200, 'count': 4, 'next_cursor': None, 'has_more': False},
                    }
                elif path == '/api/external/v1/feeding-references/feed-mixers':
                    payload = {'success': True, 'data': [], 'meta': {'per_page': 200, 'count': 0, 'next_cursor': None, 'has_more': False}}
                elif path == '/api/external/v1/loads':
                    payload = {'success': True, 'data': [], 'meta': {'per_page': 200, 'count': 0, 'next_cursor': None, 'has_more': False}}
                elif path == '/api/external/v1/unloads':
                    payload = {
                        'success': True,
                        'data': [
                            # 2070: утренний снимок 501 (104 гол.) и дневной 502 (102 гол.) -> должен победить более поздний 502
                            {'id': 1, 'process_id': 'p1', 'group_id': 2070, 'snapshot_id': 501, 'weight': 1800, 'occurred_at': '2026-12-02T08:00:00Z', 'data_issues': []},
                            {'id': 2, 'process_id': 'p2', 'group_id': 2070, 'snapshot_id': 502, 'weight': 2200, 'occurred_at': '2026-12-02T15:00:00Z', 'data_issues': []},
                            # 2071: поздний снимок 503 вернёт 404 -> откат на ранний снимок 501 (82 гол.)
                            {'id': 3, 'process_id': 'p3', 'group_id': 2071, 'snapshot_id': 501, 'weight': 1500, 'occurred_at': '2026-12-02T08:10:00Z', 'data_issues': []},
                            {'id': 4, 'process_id': 'p4', 'group_id': 2071, 'snapshot_id': 503, 'weight': 1600, 'occurred_at': '2026-12-02T16:00:00Z', 'data_issues': []},
                            # 2082: без snapshot_id -> должен взяться из leftovers (67 гол.)
                            {'id': 5, 'process_id': 'p5', 'group_id': 2082, 'snapshot_id': None, 'weight': 2100, 'occurred_at': '2026-12-02T09:00:00Z', 'data_issues': []},
                            # 2090: нет ни снимка, ни leftovers -> fallback на текущий справочник (120 гол., current)
                            {'id': 6, 'process_id': 'p6', 'group_id': 2090, 'weight': 1900, 'occurred_at': '2026-12-02T09:30:00Z', 'data_issues': []},
                        ],
                        'meta': {'per_page': 200, 'count': 6, 'next_cursor': None, 'has_more': False},
                    }
                elif path == '/api/external/v1/feeding-snapshots/501':
                    snap_calls.append('501')
                    payload = {
                        'success': True,
                        'data': {'id': 501, 'groups': [
                            {'group_id': 2070, 'bodies': 104},
                            {'group_id': 2071, 'bodies': 82},
                        ]},
                    }
                elif path == '/api/external/v1/feeding-snapshots/502':
                    snap_calls.append('502')
                    payload = {
                        'success': True,
                        'data': {'id': 502, 'groups': [
                            {'group_id': 2070, 'bodies': 102},
                        ]},
                    }
                elif path == '/api/external/v1/feeding-snapshots/503':
                    snap_calls.append('503')
                    self.send_response(404)
                    self.end_headers()
                    return
                elif path == '/api/external/v1/leftovers':
                    payload = {
                        'success': True,
                        'data': [
                            {'id': 90, 'date': '2026-12-01', 'items': [{'group_id': 2082, 'bodies': 70}]},
                            {'id': 91, 'date': '2026-12-02', 'items': [{'group_id': 2082, 'bodies': 67}]},
                        ],
                        'meta': {'per_page': 200, 'count': 2, 'next_cursor': None, 'has_more': False},
                    }
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                raw = json.dumps(payload, ensure_ascii=False).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        stub = ThreadingHTTPServer(('127.0.0.1', 0), DatedKeplerStub)
        threading.Thread(target=stub.serve_forever, daemon=True).start()
        self.addCleanup(lambda: (stub.shutdown(), stub.server_close()))
        stub_url = 'http://127.0.0.1:%d' % stub.server_address[1]
        self.post_json('/api/kepler/config', {'url': stub_url, 'token': secret})

        res1 = self.get_json('/api/kepler/unloads?date=2026-12-02')
        by_id = {it['groupId']: it for it in res1['items']}
        # 2070: 1800 @ 104 + 2200 @ 102 -> взвешенное гармоническое 102.89 -> 103
        self.assertEqual(by_id['2070']['bodies'], 103)
        self.assertEqual(by_id['2070']['bodiesSource'], 'snapshot')
        self.assertEqual(by_id['2070']['bodiesRange'], [102, 104])
        self.assertIn('104 → 102', by_id['2070']['bodiesNote'])
        self.assertEqual(by_id['2071']['bodies'], 82)
        self.assertEqual(by_id['2071']['bodiesSource'], 'snapshot')
        self.assertEqual(by_id['2082']['bodies'], 67)
        self.assertEqual(by_id['2082']['bodiesSource'], 'leftovers')
        self.assertEqual(by_id['2090']['bodies'], 120)
        self.assertEqual(by_id['2090']['bodiesSource'], 'current')
        self.assertEqual(res1['bodiesSummary'], {'snapshot': 2, 'leftovers': 1, 'current': 1})
        self.assertEqual(snap_calls.count('502'), 1)

        # Повторный запрос: снимки 501 и 502 берутся из кэша (503 не кэшировался, т.к. 404)
        snap_calls.clear()
        res2 = self.get_json('/api/kepler/unloads?date=2026-12-02')
        self.assertEqual({it['groupId']: it['bodies'] for it in res2['items']}, {'2070': 103, '2071': 82, '2082': 67, '2090': 120})
        self.assertNotIn('501', snap_calls)
        self.assertNotIn('502', snap_calls)

        # После перенастройки конфига кэш сбрасывается
        self.post_json('/api/kepler/config', {'url': stub_url, 'token': secret})
        snap_calls.clear()
        self.get_json('/api/kepler/unloads?date=2026-12-02')
        self.assertIn('502', snap_calls)

    def test_kepler_zero_and_negative_unload_recovery_from_loads(self):
        secret = '4|KP-RECOVER-LOADS'

        class RecoverKeplerStub(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                if (self.headers.get('Authorization') or '') != 'Bearer ' + secret:
                    self.send_response(401)
                    self.end_headers()
                    return
                path = urllib.parse.urlparse(self.path).path
                if path == '/api/external/v1/feeding-references/groups':
                    payload = {
                        'success': True,
                        'data': [
                            {'id': 2084, 'name': 'Гр 15', 'bodies': 100, 'archived': False},
                            {'id': 2089, 'name': 'Гр 21', 'bodies': 110, 'archived': False},
                            {'id': 2093, 'name': 'Гр 25', 'bodies': 80, 'archived': False},
                            {'id': 2130, 'name': 'Гр 26', 'bodies': 75, 'archived': False},
                            {'id': 2070, 'name': 'Гр 2', 'bodies': 98, 'archived': False},
                            {'id': 2071, 'name': 'Гр 3', 'bodies': 85, 'archived': False},
                            {'id': 2083, 'name': 'Гр 11', 'bodies': 23, 'archived': False},
                            {'id': 2099, 'name': 'Гр 32', 'bodies': 60, 'archived': False},
                        ],
                        'meta': {'per_page': 200, 'count': 8, 'next_cursor': None, 'has_more': False},
                    }
                elif path == '/api/external/v1/feeding-references/feed-mixers':
                    payload = {'success': True, 'data': [{'id': 189, 'name': 'Koblik 18', 'payload': 6000, 'archived': False}], 'meta': {'per_page': 200, 'count': 1, 'next_cursor': None, 'has_more': False}}
                elif path == '/api/external/v1/loads':
                    payload = {
                        'success': True,
                        'data': [
                            {'id': 1, 'process_id': 'p-zero', 'feed_mixer_id': 189, 'weight': 2292, 'occurred_at': '2026-12-10T12:00:00Z'},
                            {'id': 2, 'process_id': 'p-neg', 'feed_mixer_id': 189, 'weight': 1875, 'occurred_at': '2026-12-10T13:50:00Z'},
                            {'id': 3, 'process_id': 'p-pair', 'feed_mixer_id': 189, 'weight': 2182, 'occurred_at': '2026-12-10T10:42:00Z'},
                            {'id': 4, 'process_id': 'p-trio', 'feed_mixer_id': 189, 'weight': 5494, 'occurred_at': '2026-12-10T08:20:00Z'},
                        ],
                        'meta': {'per_page': 200, 'count': 4, 'next_cursor': None, 'has_more': False},
                    }
                elif path == '/api/external/v1/unloads':
                    payload = {
                        'success': True,
                        'data': [
                            # Одиночный замес 0 кг при загрузке 2292 кг
                            {'id': 11, 'process_id': 'p-zero', 'feed_mixer_id': 189, 'group_id': 2084, 'snapshot_id': 601, 'weight': 0, 'occurred_at': '2026-12-10T12:08:00Z', 'data_issues': []},
                            # Одиночный замес -66 кг при загрузке 1875 кг
                            {'id': 12, 'process_id': 'p-neg', 'feed_mixer_id': 189, 'group_id': 2089, 'snapshot_id': 602, 'weight': -66, 'occurred_at': '2026-12-10T13:55:00Z', 'data_issues': []},
                            # Совместный замес на 2 группы, обе <= 0, загрузка 2182 кг, план 1000 и 2000 (1:2) -> ~727.3 и ~1454.7
                            {'id': 13, 'process_id': 'p-pair', 'feed_mixer_id': 189, 'group_id': 2093, 'snapshot_id': 603, 'weight': -6, 'occurred_at': '2026-12-10T10:48:00Z', 'data_issues': []},
                            {'id': 14, 'process_id': 'p-pair', 'feed_mixer_id': 189, 'group_id': 2130, 'snapshot_id': 603, 'weight': -73, 'occurred_at': '2026-12-10T10:49:00Z', 'data_issues': []},
                            # Совместный замес на 3 группы: 2070 положительная (2902), остаток 5494-2902=2592 делится между 2071 и 2083 в пропорции 3:1 (1944 и 648)
                            {'id': 15, 'process_id': 'p-trio', 'feed_mixer_id': 189, 'group_id': 2070, 'snapshot_id': 604, 'weight': 2902, 'occurred_at': '2026-12-10T08:27:00Z', 'data_issues': []},
                            {'id': 16, 'process_id': 'p-trio', 'feed_mixer_id': 189, 'group_id': 2071, 'snapshot_id': 604, 'weight': -1072, 'occurred_at': '2026-12-10T08:35:00Z', 'data_issues': []},
                            {'id': 17, 'process_id': 'p-trio', 'feed_mixer_id': 189, 'group_id': 2083, 'snapshot_id': 604, 'weight': -315, 'occurred_at': '2026-12-10T08:26:00Z', 'data_issues': []},
                            # Пустой отменённый замес (нет load, weight=-5) не должен попадать в items
                            {'id': 18, 'process_id': 'p-empty', 'feed_mixer_id': 189, 'group_id': 2099, 'snapshot_id': 605, 'weight': -5, 'occurred_at': '2026-12-10T15:00:00Z', 'data_issues': []},
                        ],
                        'meta': {'per_page': 200, 'count': 8, 'next_cursor': None, 'has_more': False},
                    }
                elif path.startswith('/api/external/v1/feeding-snapshots/'):
                    sid = path.rsplit('/', 1)[-1]
                    snaps = {
                        '601': [{'group_id': 2084, 'bodies': 111, 'planned_weight': 2405}],
                        '602': [{'group_id': 2089, 'bodies': 117, 'planned_weight': 1502}],
                        '603': [{'group_id': 2093, 'bodies': 85, 'planned_weight': 1000}, {'group_id': 2130, 'bodies': 78, 'planned_weight': 2000}],
                        '604': [{'group_id': 2070, 'bodies': 98, 'planned_weight': 1600}, {'group_id': 2071, 'bodies': 85, 'planned_weight': 1500}, {'group_id': 2083, 'bodies': 23, 'planned_weight': 500}],
                        '605': [{'group_id': 2099, 'bodies': 68, 'planned_weight': 1700}],
                    }
                    payload = {'success': True, 'data': {'id': int(sid), 'groups': snaps.get(sid, [])}}
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                raw = json.dumps(payload, ensure_ascii=False).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        stub = ThreadingHTTPServer(('127.0.0.1', 0), RecoverKeplerStub)
        threading.Thread(target=stub.serve_forever, daemon=True).start()
        self.addCleanup(lambda: (stub.shutdown(), stub.server_close()))
        self.post_json('/api/kepler/config', {'url': 'http://127.0.0.1:%d' % stub.server_address[1], 'token': secret})

        res = self.get_json('/api/kepler/unloads?date=2026-12-10')
        by_id = {it['groupId']: it for it in res['items']}

        # Невосстановимый пустой/отрицательный замес (2099) фиксируется в контроле качества как проблема, не завышая вес
        self.assertIn('2099', by_id)
        self.assertEqual(by_id['2099']['fedKg'], 0.0)
        self.assertEqual(by_id['2099']['unloadCount'], 0)
        self.assertEqual(by_id['2099']['unrecoveredZeroCount'], 1)
        self.assertEqual(by_id['2099']['issuesCount'], 1)

        # Одиночные непровешенные замесы берут массу из loads
        self.assertEqual(by_id['2084']['fedKg'], 2292.0)
        self.assertEqual(by_id['2084']['bodies'], 111)
        self.assertEqual(by_id['2084']['estimatedCount'], 1)
        self.assertIn('2292', by_id['2084']['estimatedNote'])
        self.assertIn('2405', by_id['2084']['estimatedNote'])

        self.assertEqual(by_id['2089']['fedKg'], 1875.0)
        self.assertEqual(by_id['2089']['bodies'], 117)
        self.assertEqual(by_id['2089']['estimatedCount'], 1)

        # Совместный замес (1:2 от 2182 кг)
        self.assertAlmostEqual(by_id['2093']['fedKg'] + by_id['2130']['fedKg'], 2182.0, delta=0.2)
        self.assertAlmostEqual(by_id['2093']['fedKg'], 727.3, delta=0.1)
        self.assertAlmostEqual(by_id['2130']['fedKg'], 1454.7, delta=0.1)
        self.assertEqual(by_id['2093']['estimatedCount'], 1)
        self.assertEqual(by_id['2130']['estimatedCount'], 1)

        # Трио: 2070 штатно 2902 кг, остаток 2592 делён 3:1 -> 1944 и 648
        self.assertEqual(by_id['2070']['fedKg'], 2902.0)
        self.assertEqual(by_id['2070']['estimatedCount'], 0)
        self.assertEqual(by_id['2071']['fedKg'], 1944.0)
        self.assertEqual(by_id['2071']['estimatedCount'], 1)
        self.assertEqual(by_id['2083']['fedKg'], 648.0)
        self.assertEqual(by_id['2083']['estimatedCount'], 1)
        self.assertEqual(res['estimatedSummary'], {'groups': 6, 'unloads': 6})

    def test_kepler_intraday_transfer_and_intake_metadata_validation(self):
        import openpyxl
        secret = '5|KP-INTRADAY-META'

        class TransferStub(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                if (self.headers.get('Authorization') or '') != 'Bearer ' + secret:
                    self.send_response(401)
                    self.end_headers()
                    return
                path = urllib.parse.urlparse(self.path).path
                if path == '/api/external/v1/feeding-references/groups':
                    payload = {'success': True, 'data': [{'id': 2071, 'name': 'Гр 3', 'bodies': 100, 'archived': False}], 'meta': {'has_more': False}}
                elif path == '/api/external/v1/feeding-references/feed-mixers':
                    payload = {'success': True, 'data': [], 'meta': {'has_more': False}}
                elif path == '/api/external/v1/loads':
                    payload = {'success': True, 'data': [], 'meta': {'has_more': False}}
                elif path == '/api/external/v1/unloads':
                    payload = {
                        'success': True,
                        'data': [
                            {'id': 1, 'process_id': 't1', 'group_id': 2071, 'snapshot_id': 701, 'weight': 2199, 'occurred_at': '2026-12-07T08:35:00Z', 'data_issues': []},
                            {'id': 2, 'process_id': 't2', 'group_id': 2071, 'snapshot_id': 702, 'weight': 2691, 'occurred_at': '2026-12-07T14:43:00Z', 'data_issues': []},
                        ],
                        'meta': {'has_more': False},
                    }
                elif path == '/api/external/v1/feeding-snapshots/701':
                    payload = {'success': True, 'data': {'id': 701, 'groups': [{'group_id': 2071, 'bodies': 85}]}}
                elif path == '/api/external/v1/feeding-snapshots/702':
                    payload = {'success': True, 'data': {'id': 702, 'groups': [{'group_id': 2071, 'bodies': 98}]}}
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                raw = json.dumps(payload, ensure_ascii=False).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        stub = ThreadingHTTPServer(('127.0.0.1', 0), TransferStub)
        threading.Thread(target=stub.serve_forever, daemon=True).start()
        self.addCleanup(lambda: (stub.shutdown(), stub.server_close()))
        self.post_json('/api/kepler/config', {'url': 'http://127.0.0.1:%d' % stub.server_address[1], 'token': secret})

        res = self.get_json('/api/kepler/unloads?date=2026-12-07')
        it = res['items'][0]
        # 4890 / (2199/85 + 2691/98) = 4890 / 53.3296 = 91.69 -> 92
        self.assertEqual(it['bodies'], 92)
        self.assertEqual(it['bodiesSource'], 'snapshot')
        self.assertEqual(it['bodiesRange'], [85, 98])
        self.assertIn('85 → 98', it['bodiesNote'])

        # Валидация новых полей intake при /api/push
        ok_push = self.post_json('/api/push', {'records': [
            {'id': 'settings', 'kind': 'settings', 'data': {'groups': ['Гр 3']}},
            {'id': 'int-meta-ok', 'kind': 'intake', 'data': {
                'date': '2026-12-07', 'group': 'Гр 3', 'heads': 92, 'fed': 4890, 'dm': 45, 'ref': 300,
                'headsSource': 'current', 'headsManual': False, 'headsRange': [85, 98],
                'fedEstimated': True, 'fedEstimatedNote': 'вес взят из загрузки',
            }},
        ]})
        self.assertEqual(len(ok_push['saved']), 2)

        for bad_patch in (
            {'headsSource': 'bad'},
            {'headsManual': 'yes'},
            {'headsRange': [100, 80]},
            {'headsRange': [100]},
            {'fedEstimated': 1},
        ):
            rec_data = {'date': '2026-12-07', 'group': 'Гр 3', 'heads': 92, 'fed': 4890, 'dm': 45}
            rec_data.update(bad_patch)
            self.assertHttpError(422, self.post_json, '/api/push', {'records': [
                {'id': 'int-meta-bad', 'kind': 'intake', 'data': rec_data},
            ]})

        # Экспорт в Excel добавляет оценочные/переводные пометки в комментарий листа «Потребление»
        raw_xlsx, _ = self.get_bytes('/api/export.xlsx?sections=intake')
        wb = openpyxl.load_workbook(io.BytesIO(raw_xlsx))
        comment_val = str(wb['Потребление'].cell(4, 16).value or '')
        self.assertIn('тек. справочника Kepler', comment_val)
        self.assertIn('перевод за сутки: 85–98 гол.', comment_val)
        self.assertIn('раздача оценена по загрузке миксера', comment_val)

    def test_kepler_partial_snapshots_combined_and_excel_roundtrip(self):
        import openpyxl
        from srv import db, excel_io
        secret = '6|KP-PARTIAL-EXCEL'

        class PartialStub(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                if (self.headers.get('Authorization') or '') != 'Bearer ' + secret:
                    self.send_response(401)
                    self.end_headers()
                    return
                path = urllib.parse.urlparse(self.path).path
                if path == '/api/external/v1/feeding-references/groups':
                    payload = {'success': True, 'data': [
                        {'id': 301, 'name': 'Секция А', 'bodies': 100, 'archived': False},
                        {'id': 302, 'name': 'Секция Б', 'bodies': 100, 'archived': False},
                        {'id': 303, 'name': 'Группа 404', 'bodies': 120, 'archived': False},
                    ], 'meta': {'has_more': False}}
                elif path == '/api/external/v1/feeding-references/feed-mixers':
                    payload = {'success': True, 'data': [], 'meta': {'has_more': False}}
                elif path == '/api/external/v1/loads':
                    payload = {'success': True, 'data': [], 'meta': {'has_more': False}}
                elif path == '/api/external/v1/unloads':
                    payload = {'success': True, 'data': [
                        {'id': 1, 'process_id': 'u1', 'group_id': 301, 'snapshot_id': 801, 'weight': 2500, 'occurred_at': '2026-12-12T08:00:00Z', 'data_issues': []},
                        {'id': 2, 'process_id': 'u1', 'group_id': 302, 'snapshot_id': 801, 'weight': 2500, 'occurred_at': '2026-12-12T08:00:00Z', 'data_issues': []},
                        {'id': 3, 'process_id': 'u2', 'group_id': 301, 'snapshot_id': 802, 'weight': 2500, 'occurred_at': '2026-12-12T18:00:00Z', 'data_issues': []},
                        {'id': 4, 'process_id': 'u2', 'group_id': 302, 'snapshot_id': 802, 'weight': 2500, 'occurred_at': '2026-12-12T18:00:00Z', 'data_issues': []},
                        {'id': 5, 'process_id': 'u3', 'group_id': 303, 'snapshot_id': 801, 'weight': 2500, 'occurred_at': '2026-12-12T08:05:00Z', 'data_issues': []},
                        {'id': 6, 'process_id': 'u4', 'group_id': 303, 'snapshot_id': 803, 'weight': 2500, 'occurred_at': '2026-12-12T18:05:00Z', 'data_issues': []},
                    ], 'meta': {'has_more': False}}
                elif path == '/api/external/v1/feeding-snapshots/801':
                    payload = {'success': True, 'data': {'id': 801, 'groups': [
                        {'group_id': 301, 'bodies': 100},
                        {'group_id': 302, 'bodies': 100},
                        {'group_id': 303, 'bodies': 100},
                    ]}}
                elif path == '/api/external/v1/feeding-snapshots/802':
                    payload = {'success': True, 'data': {'id': 802, 'groups': [
                        {'group_id': 301, 'bodies': 50},
                        {'group_id': 302, 'bodies': 150},
                    ]}}
                elif path == '/api/external/v1/feeding-snapshots/803':
                    self.send_response(404)
                    self.end_headers()
                    return
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                raw = json.dumps(payload, ensure_ascii=False).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        stub = ThreadingHTTPServer(('127.0.0.1', 0), PartialStub)
        threading.Thread(target=stub.serve_forever, daemon=True).start()
        self.addCleanup(lambda: (stub.shutdown(), stub.server_close()))
        self.post_json('/api/kepler/config', {'url': 'http://127.0.0.1:%d' % stub.server_address[1], 'token': secret})

        res = self.get_json('/api/kepler/unloads?date=2026-12-12')
        by_id = {it['groupId']: it for it in res['items']}
        # Группа 303: вечерний снимок 803 вернул 404 -> bodiesPartial=True, покрытие 1 из 2 раздач (2500 из 5000 кг)
        self.assertEqual(by_id['303']['bodies'], 100)
        self.assertEqual(by_id['303']['bodiesSource'], 'snapshot')
        self.assertTrue(by_id['303']['bodiesPartial'])
        self.assertEqual(by_id['303']['snapCoveredUnloads'], 1)
        self.assertEqual(by_id['303']['snapMissingUnloads'], 1)
        self.assertEqual(by_id['303']['snapCoveredKg'], 2500.0)
        self.assertEqual(by_id['303']['snapMissingKg'], 2500.0)
        self.assertIn('1 из 2 раздач', by_id['303']['bodiesPartialNote'])
        # Для объединённых секций отдаются снимки и наблюдения раздач
        self.assertEqual(res['snapshots']['801']['301'], 100)
        self.assertEqual(res['snapshots']['802']['302'], 150)
        self.assertEqual(len(by_id['301']['unloadObs']), 2)
        self.assertFalse(by_id['301']['bodiesPartial'])

        # Валидация новых полей headsIncomplete / headsPartial
        ok_flags = self.post_json('/api/push', {'records': [
            {'id': 'settings', 'kind': 'settings', 'data': {'groups': ['Дойные АБ', 'Группа 404', 'Группа Неполн']}},
            {'id': 'int-rt-manual', 'kind': 'intake', 'data': {
                'date': '2026-12-12', 'group': 'Дойные АБ', 'heads': 100, 'fed': 5000, 'dm': 50, 'ref': 100,
                'headsManual': True, 'headsSource': 'manual', 'fedEstimated': True, 'fedEstimatedNote': 'из загрузки',
                'mixer': 'Koblik 18', 'batchKg': 5000, 'mixerFillPct': 83.3, 'comment': 'Ручная правка',
            }},
            {'id': 'int-rt-part', 'kind': 'intake', 'data': {
                'date': '2026-12-12', 'group': 'Группа 404', 'heads': 100, 'fed': 5000, 'dm': 50, 'ref': 100,
                'headsSource': 'snapshot', 'headsPartial': True, 'headsPartialNote': 'Снимки 1 из 2 раздач',
            }},
            {'id': 'int-rt-inc', 'kind': 'intake', 'data': {
                'date': '2026-12-12', 'group': 'Группа Неполн', 'heads': 90, 'fed': 7500, 'dm': 50, 'ref': 100,
                'headsSource': 'snapshot', 'headsIncomplete': True, 'headsIncompleteNote': 'Нет по Секции Б',
            }},
        ]})
        self.assertEqual(len(ok_flags['saved']), 4)

        for bad_f in (
            {'headsIncomplete': 'yes'},
            {'headsPartial': 1},
            {'headsIncompleteNote': 123},
            {'headsPartialNote': 'x' * 501},
        ):
            rec = {'date': '2026-12-12', 'group': 'Группа 404', 'heads': 100, 'fed': 5000, 'dm': 50}
            rec.update(bad_f)
            self.assertHttpError(422, self.post_json, '/api/push', {'records': [
                {'id': 'int-rt-bad', 'kind': 'intake', 'data': rec},
            ]})

        # Экспорт и обратный импорт Excel: проверка сохранения headsManual, headsSource, headsPartial, headsIncomplete
        raw_xlsx, _ = self.get_bytes('/api/export.xlsx')
        tmp_xlsx = os.path.join(self.tmp, 'roundtrip.xlsx')
        with open(tmp_xlsx, 'wb') as f:
            f.write(raw_xlsx)

        # 1) Повторный импорт без изменений сохраняет метаданные и не дублирует теги в comment
        excel_io.import_book(tmp_xlsx, force=True)
        recs_after_same = {r['data']['group']: r['data'] for r in db.all_records('intake')}
        self.assertTrue(recs_after_same['Дойные АБ'].get('headsManual'))
        self.assertEqual(recs_after_same['Дойные АБ'].get('headsSource'), 'manual')
        self.assertTrue(recs_after_same['Дойные АБ'].get('fedEstimated'))
        self.assertEqual(recs_after_same['Дойные АБ'].get('mixer'), 'Koblik 18')
        self.assertEqual(recs_after_same['Дойные АБ'].get('comment'), 'Ручная правка')
        self.assertTrue(recs_after_same['Группа 404'].get('headsPartial'))
        self.assertIn('1 из 2', recs_after_same['Группа 404'].get('headsPartialNote', ''))
        self.assertTrue(recs_after_same['Группа Неполн'].get('headsIncomplete'))
        self.assertIn('Секции Б', recs_after_same['Группа Неполн'].get('headsIncompleteNote', ''))
        self.assertFalse(recs_after_same['Группа 404'].get('comment'))

        # 2) Оператор исправил поголовье прямо в Excel для «Группа 404» (100 -> 112): должно стать manual, partial снят
        wb = openpyxl.load_workbook(tmp_xlsx)
        ws_p = wb['Потребление']
        for r in range(4, 10):
            if ws_p.cell(r, 2).value == 'Группа 404':
                ws_p.cell(r, 3).value = 112
                break
        edited_xlsx = os.path.join(self.tmp, 'roundtrip_edited.xlsx')
        wb.save(edited_xlsx)
        excel_io.import_book(edited_xlsx, force=True)
        recs_after_edit = {r['data']['group']: r['data'] for r in db.all_records('intake')}
        self.assertEqual(recs_after_edit['Группа 404']['heads'], 112)
        self.assertTrue(recs_after_edit['Группа 404'].get('headsManual'))
        self.assertEqual(recs_after_edit['Группа 404'].get('headsSource'), 'manual')
        self.assertFalse(recs_after_edit['Группа 404'].get('headsPartial'))

        # 3) Импорт оригинальной выгрузки в чистую БД также восстанавливает headsManual без опоры на prev_rec
        with db.db_tx(write=True) as con:
            con.execute('delete from rec')
        excel_io.import_book(tmp_xlsx, force=True)
        recs_clean = {r['data']['group']: r['data'] for r in db.all_records('intake')}
        self.assertTrue(recs_clean['Дойные АБ'].get('headsManual'))
        self.assertEqual(recs_clean['Дойные АБ'].get('headsSource'), 'manual')
        self.assertEqual(recs_clean['Дойные АБ'].get('comment'), 'Ручная правка')

    def test_v230_events_kepler_day_validation_and_excel(self):
        import openpyxl

        # Валидный event + kepler_day + обновлённые поля settings (feedingSchedule, feedStages, shiftMap)
        ok_push = self.post_json('/api/push', {'records': [
            {'id': 'settings', 'kind': 'settings', 'data': {
                'groups': ['Д1', 'Д2'],
                'feedingSchedule': {'Д1': ['06:30', '16:00']},
                'feedStages': {'Яма 1': ['lact', 'fresh']},
                'shiftMap': {'2026-12-13': 'Петров'},
            }},
            {'id': 'ev_1', 'kind': 'event', 'data': {
                'date': '2026-12-12', 'eventType': 'pit_layer', 'title': 'Новый слой Ямы 1',
                'groups': ['Д1'], 'feed': 'Яма 1', 'note': '=1+1',
            }},
            {'id': 'ev_fix_1', 'kind': 'event', 'data': {
                'date': '2026-12-13', 'eventType': 'fix', 'title': 'Обновили СВ в Kepler',
                'groups': ['Д1'], 'isFix': True, 'linkedCauseKey': 'rc-feed-sync',
            }},
            {'id': 'kp_2026-12-13', 'kind': 'kepler_day', 'data': {
                'date': '2026-12-13', 'tier': 'A',
                'groups': [{'gid': '1', 'kn': 'K-Д1', 'g': 'Д1', 'fed': 5000.0, 'plan': 4950.0, 'n': 2, 't1': '06:35', 't2': '16:10', 'bodies': 100}],
                'batches': [{'pid': 'P-77', 'mx': 'RMH 14', 'op': 'Петров', 'opSrc': 'shift', 'loadKg': 5050.0, 'unlKg': 5000.0, 'effUnlKg': 5000.0, 'planKg': 4950.0, 'fill': 82.0, 'mixMin': 32, 't0': '06:00', 't1': '06:35', 'grps': [{'gid': '1', 'g': 'Д1', 'rawKg': 5000.0, 'effKg': 5000.0, 'planKg': 4950.0, 'est': False, 't': '06:35'}]}],
            }},
        ]})
        self.assertEqual(len(ok_push['saved']), 4)

        # Отказы валидатора (422)
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [
            {'id': 'ev_bad1', 'kind': 'event', 'data': {'date': '2026-12-13', 'eventType': 'unknown_type', 'title': 'X'}},
        ]})
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [
            {'id': 'kp_2026-12-13', 'kind': 'kepler_day', 'data': {'date': '2026-12-14', 'tier': 'A'}},
        ]})
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [
            {'id': 'kp_2026-12-13', 'kind': 'kepler_day', 'data': {
                'date': '2026-12-13', 'tier': 'A',
                'groups': [{'gid': '1', 'kn': 'Y' * 200, 'g': 'X' * 200}] * 100,
                'batches': [{'pid': 'p1', 'mx': 'M' * 200, 'grps': [{'gid': '1', 'kn': 'K' * 200, 'g': 'G' * 200}] * 2}] * 40,
            }},
        ]})
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [
            {'id': 'settings', 'kind': 'settings', 'data': {'feedingSchedule': {'Д1': ['99:99']}}},
        ]})

        # Экспорт Excel с новыми листами и защита от инъекции формул (=1+1)
        raw_xlsx, _ = self.get_bytes('/api/export.xlsx')
        wb = openpyxl.load_workbook(io.BytesIO(raw_xlsx))
        self.assertIn('События и меры', wb.sheetnames)
        self.assertIn('Кормоцех Kepler', wb.sheetnames)
        ws_ev = wb['События и меры']
        self.assertEqual(ws_ev.cell(4, 3).value, 'Новый слой Ямы 1')
        self.assertEqual(ws_ev.cell(4, 8).value, '=1+1')
        self.assertEqual(ws_ev.cell(4, 8).data_type, 's')
        ws_kp = wb['Кормоцех Kepler']
        self.assertEqual(ws_kp.cell(4, 2).value, 'P-77')
        self.assertEqual(ws_kp.cell(4, 7).value, 5050)

        # Round-trip импорт событий в чистую БД
        rt_dir = tempfile.mkdtemp(prefix='tmr-v230-rt-')
        self.addCleanup(lambda: shutil.rmtree(rt_dir, ignore_errors=True))
        rt_xlsx = os.path.join(rt_dir, 'book.xlsx')
        with open(rt_xlsx, 'wb') as f:
            f.write(raw_xlsx)
        orig_data, orig_db = server.DATA, server.DB_PATH
        try:
            server.DATA, server.DB_PATH = rt_dir, os.path.join(rt_dir, 'tmr.sqlite')
            server.init_db()
            server.import_book(rt_xlsx)
            imp_ev = server.all_records('event')
            self.assertEqual(len(imp_ev), 2)
        finally:
            server.DATA, server.DB_PATH = orig_data, orig_db

    def test_v230_kepler_capabilities_sync_range_and_disk_cache(self):
        secret = '5|KP-SECRET-V230'
        snap_calls = []
        mode = {'with_comps': False}

        class DiagKeplerStub(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                if (self.headers.get('Authorization') or '') != 'Bearer ' + secret:
                    self.send_response(401)
                    self.end_headers()
                    return
                parsed = urllib.parse.urlparse(self.path)
                if parsed.path == '/api/external/v1/feeding-references/groups':
                    payload = {'success': True, 'data': [
                        {'id': 1, 'name': 'Д2 Основная', 'bodies': 100, 'norma': 40, 'archived': False},
                        {'id': 2, 'name': 'Д3 Первотёлки', 'bodies': 80, 'norma': 38, 'archived': False},
                    ], 'meta': {'has_more': False}}
                elif parsed.path == '/api/external/v1/feeding-references/feed-mixers':
                    payload = {'success': True, 'data': [{'id': 9, 'name': 'RMH 14', 'payload': 5500}], 'meta': {'has_more': False}}
                elif parsed.path == '/api/external/v1/loads':
                    qdate = urllib.parse.parse_qs(parsed.query).get('date_from', ['2026-12-10'])[0]
                    if mode['with_comps']:
                        rows = [{'id': 1, 'process_id': 'pr-' + qdate, 'feed_mixer_id': 9, 'feed_name': 'Комбикорм', 'planned_weight': 1000, 'weight': 1060, 'operator_name': 'Сидоров', 'occurred_at': qdate + 'T06:20:00Z'}]
                    else:
                        rows = [{'id': 1, 'process_id': 'pr-' + qdate, 'feed_mixer_id': 9, 'weight': 5000, 'occurred_at': qdate + 'T06:20:00Z'}]
                    payload = {'success': True, 'data': rows, 'meta': {'has_more': False}}
                elif parsed.path == '/api/external/v1/unloads':
                    qdate = urllib.parse.parse_qs(parsed.query).get('date_from', ['2026-12-10'])[0]
                    payload = {'success': True, 'data': [
                        {'id': 11, 'process_id': 'pr-' + qdate, 'feed_mixer_id': 9, 'group_id': 1, 'snapshot_id': 901, 'weight': 2800, 'occurred_at': qdate + 'T07:05:00Z', 'data_issues': []},
                        {'id': 12, 'process_id': 'pr-' + qdate, 'feed_mixer_id': 9, 'group_id': 2, 'snapshot_id': 901, 'weight': 2100, 'occurred_at': qdate + 'T07:15:00Z', 'data_issues': []},
                    ], 'meta': {'has_more': False}}
                elif parsed.path.startswith('/api/external/v1/feeding-snapshots/'):
                    sid = parsed.path.rsplit('/', 1)[-1]
                    snap_calls.append(sid)
                    payload = {'success': True, 'data': {'id': int(sid), 'groups': [
                        {'group_id': 1, 'bodies': 100, 'planned_weight': 2850},
                        {'group_id': 2, 'bodies': 80, 'planned_weight': 2150},
                    ]}}
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                raw = json.dumps(payload, ensure_ascii=False).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        stub = ThreadingHTTPServer(('127.0.0.1', 0), DiagKeplerStub)
        threading.Thread(target=stub.serve_forever, daemon=True).start()
        self.addCleanup(lambda: (stub.shutdown(), stub.server_close()))
        self.post_json('/api/kepler/config', {'url': 'http://127.0.0.1:%d' % stub.server_address[1], 'token': secret})

        # 1. Capabilities Tier A -> затем Tier B, без утечки секрета
        cap_a = self.get_json('/api/kepler/capabilities?date=2026-12-10')
        self.assertEqual(cap_a['tier'], 'A')
        self.assertNotIn(secret, json.dumps(cap_a))
        mode['with_comps'] = True
        cap_b = self.get_json('/api/kepler/capabilities?date=2026-12-10')
        self.assertEqual(cap_b['tier'], 'B')
        self.assertTrue(cap_b['hasPlannedComponents'])
        self.assertTrue(cap_b['hasOperator'])
        mode['with_comps'] = False

        # 2. Пакетная догрузка sync-range: лимит <= 3 дат за запрос + сохранение в БД + файловый кэш снимков
        sr = self.post_json('/api/kepler/sync-range', {
            'dates': ['2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13'],
            'author': 'Зоотехник',
        })
        self.assertEqual(sr['processedDates'], ['2026-12-10', '2026-12-11', '2026-12-12'])
        self.assertEqual(sr['remainingDates'], ['2026-12-13'])
        self.assertEqual(len(server.all_records('kepler_day')), 3)
        self.assertTrue(os.path.isfile(os.path.join(self.tmp, 'kepler_cache.json')))

        # Повторный запрос использует кэш снимков — лишнего GET feeding-snapshots/901 нет
        calls_before = len(snap_calls)
        self.post_json('/api/kepler/sync-range', {'dates': sr['remainingDates'], 'author': 'Зоотехник'})
        self.assertEqual(len(snap_calls), calls_before)
        self.assertEqual(len(server.all_records('kepler_day')), 4)

        kp0 = server.all_records('kepler_day')[0]['data']
        self.assertEqual(kp0['batches'][0]['loadKg'], 5000.0)
        self.assertEqual(kp0['batches'][0]['unlKg'], 4900.0)
        self.assertEqual(kp0['batches'][0]['planKg'], 5000.0)
        self.assertEqual(kp0['batches'][0]['mixMin'], 45)

    def test_v230_github_updater_check_validation_and_staging(self):
        from srv import state, updater

        # 1. Semver parsing and comparison
        self.assertEqual(updater.parse_version('v2.3.0'), (2, 3, 0))
        self.assertEqual(updater.parse_version('2.10.1'), (2, 10, 1))
        self.assertIsNone(updater.parse_version('v2.3.1-beta1'))
        self.assertFalse(updater.is_newer_version('v2.2.5', '2.3.0'))
        self.assertFalse(updater.is_newer_version('v2.3.0', '2.3.0'))
        self.assertTrue(updater.is_newer_version('v2.3.1', '2.3.0'))
        self.assertTrue(updater.is_newer_version('v2.10.0', '2.3.0'))

        # Synthetic valid 2.1 MB PE64 executable (MZ + e_lfanew=0x80 + PE\0\0 + AMD64 0x8664)
        pe_buf = bytearray(2 * 1024 * 1024 + 65536)
        pe_buf[0:2] = b'MZ'
        struct.pack_into('<I', pe_buf, 0x3C, 0x80)
        pe_buf[0x80:0x84] = b'PE\x00\x00'
        struct.pack_into('<H', pe_buf, 0x84, 0x8664)
        valid_exe_bytes = bytes(pe_buf)
        valid_sha = hashlib.sha256(valid_exe_bytes).hexdigest()

        stub_state = {
            'mode': 'old',
            'api_calls': 0,
        }
        stub_port_box = [0]

        class GitHubReleaseStub(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                base_url = 'http://127.0.0.1:%d' % stub_port_box[0]
                m = stub_state['mode']
                if self.path == '/repos/Ertt87/penn-tmr/releases/latest':
                    stub_state['api_calls'] += 1
                    if m == 'old':
                        payload = {
                            'tag_name': 'v2.2.5',
                            'name': 'Анализ кормления v2.2.5',
                            'body': 'Предыдущий релиз',
                            'html_url': 'https://github.com/Ertt87/penn-tmr/releases/tag/v2.2.5',
                            'published_at': '2026-12-12T19:01:08Z',
                            'draft': False,
                            'prerelease': False,
                            'assets': [{'name': 'TMR.exe', 'size': len(valid_exe_bytes), 'browser_download_url': base_url + '/dl/good.exe'}],
                        }
                    elif m == 'prerelease':
                        payload = {'tag_name': 'v9.9.9', 'draft': False, 'prerelease': True, 'assets': []}
                    elif m == 'untrusted_host':
                        payload = {
                            'tag_name': 'v2.9.9',
                            'name': 'v2.9.9',
                            'html_url': 'https://github.com/Ertt87/penn-tmr/releases/tag/v2.9.9',
                            'draft': False,
                            'prerelease': False,
                            'assets': [{'name': 'TMR.exe', 'size': len(valid_exe_bytes), 'browser_download_url': 'https://evil.example/TMR.exe'}],
                        }
                    else:
                        dl_map = {
                            'bad_pe': ('/dl/bad_pe.exe', len(b'<html>oops</html>'), ''),
                            'wrong_sha': ('/dl/good.exe', len(valid_exe_bytes), 'sha256:' + ('0' * 64)),
                            'good': ('/dl/good.exe', len(valid_exe_bytes), 'sha256:' + valid_sha),
                        }
                        dl_path, dl_sz, dl_dig = dl_map[m]
                        asset_obj = {'name': 'TMR.exe', 'size': dl_sz, 'browser_download_url': base_url + dl_path}
                        if dl_dig:
                            asset_obj['digest'] = dl_dig
                        payload = {
                            'tag_name': 'v2.9.9',
                            'name': 'Анализ кормления v2.9.9',
                            'body': 'Новые возможности',
                            'html_url': 'https://github.com/Ertt87/penn-tmr/releases/tag/v2.9.9',
                            'published_at': '2026-12-14T10:00:00Z',
                            'draft': False,
                            'prerelease': False,
                            'assets': [asset_obj],
                        }
                    raw = json.dumps(payload, ensure_ascii=False).encode('utf-8')
                    self.send_response(200)
                    self.send_header('Content-Type', 'application/json')
                    self.send_header('Content-Length', str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                elif self.path == '/dl/good.exe':
                    self.send_response(200)
                    self.send_header('Content-Type', 'application/octet-stream')
                    self.send_header('Content-Length', str(len(valid_exe_bytes)))
                    self.end_headers()
                    self.wfile.write(valid_exe_bytes)
                elif self.path == '/dl/bad_pe.exe':
                    bad_raw = b'<html>oops</html>'
                    self.send_response(200)
                    self.send_header('Content-Type', 'text/html')
                    self.send_header('Content-Length', str(len(bad_raw)))
                    self.end_headers()
                    self.wfile.write(bad_raw)
                else:
                    self.send_response(404)
                    self.end_headers()

        stub = ThreadingHTTPServer(('127.0.0.1', 0), GitHubReleaseStub)
        stub_port_box[0] = stub.server_address[1]
        threading.Thread(target=stub.serve_forever, daemon=True).start()
        self.addCleanup(lambda: (stub.shutdown(), stub.server_close()))
        self.addCleanup(updater.clear_cache)

        state.CONFIG['update'] = {
            'repo': 'Ertt87/penn-tmr',
            'api_base': 'http://127.0.0.1:%d' % stub.server_address[1],
            'token': '',
        }
        updater.clear_cache()

        # 2. Check /api/info includes update capabilities without calling GitHub
        info = self.get_json('/api/info')
        self.assertEqual(info['repo'], 'Ertt87/penn-tmr')
        self.assertFalse(info['canSelfUpdate'])
        self.assertEqual(stub_state['api_calls'], 0)

        # 3. Check older tag (v2.2.5 <= 2.3.0) + cache behavior vs force=1
        c1 = self.get_json('/api/update/check?force=1')
        self.assertFalse(c1['updateAvailable'])
        self.assertEqual(c1['latestVersion'], '2.2.5')
        self.assertEqual(stub_state['api_calls'], 1)
        self.get_json('/api/update/check')
        self.assertEqual(stub_state['api_calls'], 1)
        stub_state['mode'] = 'good'
        c3 = self.get_json('/api/update/check?force=1')
        self.assertTrue(c3['updateAvailable'])
        self.assertEqual(c3['latestVersion'], '2.9.9')
        self.assertTrue(c3['hasSha256'])
        self.assertEqual(stub_state['api_calls'], 2)

        # 4. Security checks: cross-origin CSRF POST rejected with 403; source mode POST returns 400
        with self.assertRaises(urllib.error.HTTPError) as ctx_csrf:
            self.post_json('/api/update/apply', {'expectedVersion': '2.9.9'}, headers={'Origin': 'https://evil.example'})
        self.assertEqual(ctx_csrf.exception.code, 403)

        with self.assertRaises(urllib.error.HTTPError) as ctx_src:
            self.post_json('/api/update/apply', {'expectedVersion': '2.9.9'})
        self.assertEqual(ctx_src.exception.code, 400)

        # 5. Pre-release & untrusted download host & corrupt PE & wrong SHA-256 rejections
        stub_state['mode'] = 'prerelease'
        with self.assertRaises(urllib.error.HTTPError) as ctx_pre:
            self.get_json('/api/update/check?force=1')
        self.assertEqual(ctx_pre.exception.code, 502)

        stub_state['mode'] = 'untrusted_host'
        with self.assertRaises(urllib.error.HTTPError) as ctx_host:
            self.get_json('/api/update/check?force=1')
        self.assertEqual(ctx_host.exception.code, 502)

        stage_dir = tempfile.mkdtemp(prefix='tmr-upd-stage-')
        self.addCleanup(lambda: shutil.rmtree(stage_dir, ignore_errors=True))
        fake_exe = os.path.join(stage_dir, 'TMR.exe')
        with open(fake_exe, 'wb') as f:
            f.write(b'MZ' + b'\x00' * 128)

        stub_state['mode'] = 'bad_pe'
        with self.assertRaises(state.HttpError):
            updater.stage_verified_update(fake_exe, expected_version='2.9.9')
        self.assertEqual([n for n in os.listdir(stage_dir) if '.download.' in n], [])

        stub_state['mode'] = 'wrong_sha'
        with self.assertRaises(state.HttpError):
            updater.stage_verified_update(fake_exe, expected_version='2.9.9')
        self.assertEqual([n for n in os.listdir(stage_dir) if '.download.' in n], [])

        # 6. Happy path staging: valid PE + matching SHA-256 + automatic tmr-premigrate SQLite backup
        self.post_json('/api/push', {'records': [
            {'id': 'upd-s1', 'kind': 'session', 'data': {'date': '2026-12-10', 'group': 'Д1', 'samples': [{'type': 'fresh', 'point': 1, 'w': [30, 210, 80, 180]}]}},
        ]})
        stub_state['mode'] = 'good'
        staged = updater.stage_verified_update(fake_exe, expected_version='2.9.9')
        self.assertEqual(staged['sha256'], valid_sha)
        self.assertTrue(os.path.isfile(fake_exe + '.new'))
        with open(fake_exe + '.new', 'rb') as f:
            self.assertEqual(f.read(), valid_exe_bytes)
        self.assertTrue(staged['backupName'].startswith('tmr-premigrate-'))
        bk_full = os.path.join(self.tmp, 'backup', staged['backupName'])
        self.assertTrue(os.path.isfile(bk_full))
        with sqlite3.connect(bk_full) as con:
            self.assertEqual(con.execute('PRAGMA integrity_check').fetchone()[0], 'ok')

    def test_v230_wal_gzip_milk_and_update_hint(self):
        from srv import db, excel_io

        # 1. SQLite WAL mode and composite index rec_kind_del_rev
        with sqlite3.connect(server.DB_PATH) as con:
            jm = con.execute('PRAGMA journal_mode').fetchone()[0]
            self.assertEqual(str(jm).lower(), 'wal')
            idx = con.execute("SELECT name FROM sqlite_master WHERE type='index' AND name='rec_kind_del_rev'").fetchone()
            self.assertIsNotNone(idx)

        # 2. /api/info includes updateHint
        info = self.get_json('/api/info')
        self.assertIn('updateHint', info)

        # 3. Milk validation & Excel export/import round-trip
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [
            {'id': 'mlk-bad-0', 'kind': 'intake', 'data': {'date': '2026-12-10', 'group': 'Д1', 'heads': 100, 'fed': 4600, 'dm': 50, 'ref': 160, 'milk': 0}},
        ]})
        self.assertHttpError(422, self.post_json, '/api/push', {'records': [
            {'id': 'mlk-bad-hi', 'kind': 'intake', 'data': {'date': '2026-12-10', 'group': 'Д1', 'heads': 100, 'fed': 4600, 'dm': 50, 'ref': 160, 'milk': 150}},
        ]})

        res = self.post_json('/api/push', {'records': [
            {'id': 'mlk-ok-1', 'kind': 'intake', 'data': {'date': '2026-12-10', 'group': 'Д1', 'heads': 100, 'fed': 4600, 'dm': 50, 'ref': 160, 'milk': 35.0}},
            {'id': 'mlk-pad-2', 'kind': 'session', 'data': {'date': '2026-12-10', 'group': 'Д1', 'comment': 'Тест gzip ' + ('x' * 900), 'samples': [{'type': 'fresh', 'point': 1, 'w': [30, 210, 80, 180]}]}},
            {'id': 'mlk-pad-3', 'kind': 'dm', 'data': {'date': '2026-12-10', 'feed': 'Силос 1', 'dm': 34.5}},
            {'id': 'mlk-pad-4', 'kind': 'walk', 'data': {'date': '2026-12-10', 'group': 'Д1', 'chewing': 30, 'resting': 20, 'scores': [0, 3, 14, 3, 0]}},
        ]})
        self.assertEqual(len(res.get('saved', [])), 4)

        # 4. Transparent gzip compression on /api/sync?since=0 (>= 1024 B) and static /core.js
        with self.req('/api/sync?since=0', headers={'Accept-Encoding': 'gzip'}) as resp:
            self.assertEqual(resp.headers.get('Content-Encoding'), 'gzip')
            self.assertEqual(resp.headers.get('Vary'), 'Accept-Encoding')
            raw_sync = gzip.decompress(resp.read())
            sync_data = json.loads(raw_sync.decode('utf-8'))
            recs = sync_data.get('records', [])
            self.assertTrue(any(r['id'] == 'mlk-ok-1' and r['data'].get('milk') == 35.0 for r in recs))

        with self.req('/core.js', headers={'Accept-Encoding': 'gzip'}) as resp:
            self.assertEqual(resp.headers.get('Content-Encoding'), 'gzip')
            self.assertEqual(resp.headers.get('Vary'), 'Accept-Encoding')
            raw_js = gzip.decompress(resp.read()).decode('utf-8')
            self.assertIn('feStatus', raw_js)

        # 5. Excel export -> import round-trip preserves milk == 35.0
        xlsx_bytes, _ = self.get_bytes('/api/export.xlsx')
        self.assertGreater(len(xlsx_bytes), 1000)
        tmp_xlsx = os.path.join(self.tmp, 'mlk_roundtrip.xlsx')
        with open(tmp_xlsx, 'wb') as f:
            f.write(xlsx_bytes)

        with db.db_tx(write=True) as con:
            con.execute('delete from rec')
        with warnings.catch_warnings():
            warnings.simplefilter('ignore')
            excel_io.import_book(tmp_xlsx, force=True)
        recs_clean = {r['data']['group']: r['data'] for r in db.all_records('intake')}
        self.assertIn('Д1', recs_clean)
        self.assertEqual(recs_clean['Д1'].get('milk'), 35.0)

    def test_v231_kepler_slots_zero_size_db_dedupe_excel_2001_and_updater(self):
        from srv import db, excel_io, kepler, updater
        import build_journal as bj

        # 1. Выравнивание _split_unload_slots при единственной выгрузке в 18:00
        t1, t2, times = kepler._split_unload_slots([{'occ': '2026-12-10 18:00:00'}], '18:00', '18:00')
        self.assertEqual((t1, t2, times), ('18:00', '', ['18:00']))

        # 2. Нулевая невосстановимая выгрузка учитывается в unrecoveredZeroCount и issuesCount, а кэш снимков пишется 1 раз на партию
        stub_data = {
            'unloads': [
                {'id': 1, 'process_id': 'pz1', 'group_id': 10, 'feeding_snapshot_id': 'sn1', 'weight': 2500, 'occurred_at': '2026-12-10 08:00:00'},
                {'id': 2, 'process_id': 'pz2', 'group_id': 10, 'feeding_snapshot_id': 'sn2', 'weight': 0, 'occurred_at': '2026-12-10 18:00:00'},
            ],
            'loads': [],
            'snaps': {
                'sn1': [{'group_id': 10, 'bodies': 100, 'planned_weight': 2500}],
                'sn2': [{'group_id': 10, 'bodies': 100, 'planned_weight': 2500}],
                'sn3': [{'group_id': 10, 'bodies': 100, 'planned_weight': 2500}],
            },
        }
        save_calls = [0]
        orig_req = kepler._kepler_request_json
        orig_save = kepler._save_cache_locked
        try:
            kepler._SNAPSHOT_CACHE.clear()
            kepler._SNAPSHOT_CACHE_LOADED = True

            def fake_req(url, token, timeout=15):
                if '/unloads' in url:
                    return {'data': stub_data['unloads'], 'meta': {'current_page': 1, 'last_page': 1}}
                if '/loads' in url:
                    return {'data': stub_data['loads'], 'meta': {'current_page': 1, 'last_page': 1}}
                if '/leftovers' in url:
                    return {'data': [], 'meta': {'current_page': 1, 'last_page': 1}}
                if '/feeding-snapshots/' in url:
                    sid = url.rsplit('/', 1)[-1]
                    return {'data': {'groups': stub_data['snaps'].get(sid, [])}}
                if '/groups' in url:
                    return {'data': [{'id': 10, 'name': 'Д1', 'bodies': 100}]}
                if '/feed-mixers' in url:
                    return {'data': []}
                return {'data': []}

            def spy_save():
                save_calls[0] += 1

            kepler._kepler_request_json = fake_req
            kepler._save_cache_locked = spy_save
            server.CONFIG['kepler'] = {'url': 'https://farm.gstar.su', 'token': 'stub-tok'}

            kepler._kepler_fetch_snapshots_batch('https://farm.gstar.su', 'stub-tok', ['sn1', 'sn2', 'sn3'])
            self.assertEqual(save_calls[0], 1)

            res_u = kepler.kepler_fetch_daily_unloads('2026-12-10')
            it10 = [x for x in res_u['items'] if x['groupId'] == '10'][0]
            self.assertEqual(it10['unrecoveredZeroCount'], 1)
            self.assertGreaterEqual(it10['issuesCount'], 1)
            self.assertEqual(it10['unloadTimes'], ['08:00'])

            # 3. kepler_day до 64 КБ (крупный набор из 24 групп проходит валидацию)
            big_groups = [{'gid': str(i), 'kn': 'Группа Kepler %02d высокопродуктивные' % i, 'g': 'Г%02d' % i, 'fed': 5000, 'n': 2, 't1': '08:00', 't2': '18:00', 'times': ['08:00', '18:00']} for i in range(1, 25)]
            big_batches = [{'pid': 'P%02d' % i, 'mx': 'М1', 'loadKg': 15000, 'unlKg': 15000, 'effUnlKg': 15000, 'grps': [{'gid': str(g), 'kn': 'Группа Kepler %02d высокопродуктивные' % g, 'g': 'Г%02d' % g, 'rawKg': 5000, 'effKg': 5000} for g in range(i, min(i + 3, 25))]} for i in range(1, 25, 3)]
            r_big = self.post_json('/api/push', {'records': [{'id': 'kp_2026-12-11', 'kind': 'kepler_day', 'data': {'date': '2026-12-11', 'tier': 'A', 'groups': big_groups, 'batches': big_batches}}]})
            self.assertEqual(len(r_big['saved']), 1)
        finally:
            kepler._kepler_request_json = orig_req
            kepler._save_cache_locked = orig_save

        # 4. Серверная дедупликация (group, date) в db.push
        self.post_json('/api/push', {'records': [{'id': 'dedup-a', 'kind': 'intake', 'data': {'date': '2026-12-12', 'group': 'Д1', 'heads': 100, 'fed': 4600, 'dm': 50, 'ref': 100}}]})
        self.post_json('/api/push', {'records': [{'id': 'dedup-b', 'kind': 'intake', 'data': {'date': '2026-12-12', 'group': 'Д1', 'heads': 105, 'fed': 4700, 'dm': 50, 'ref': 100}}]})
        d12_recs = [r for r in db.all_records('intake') if r['data'].get('date') == '2026-12-12' and r['data'].get('group') == 'Д1']
        self.assertEqual(len(d12_recs), 1)
        self.assertEqual(d12_recs[0]['id'], 'dedup-b')

        # 5. Импорт книги Excel с 2 001 строкой потребления + 2 одноимёнными событиями в разных группах + linkedCauseKey
        import datetime as _dt
        big_src = {
            'journal': {},
            'intake': {},
            'manure': {},
            'dm': {},
            'walk': {},
            'groups': ['Д1', 'Д2'],
            'mixers': ['Миксер 1'],
            'opers': ['Тест'],
            'events': [
                {'id': 'ev_dup_1', 'date': _dt.date(2026, 12, 10), 'type': 'ration', 'title': 'Проверка раздачи', 'groups': 'Д1', 'linked_cause': 'MIXER_DOSING'},
                {'id': 'ev_dup_2', 'date': _dt.date(2026, 12, 10), 'type': 'ration', 'title': 'Проверка раздачи', 'groups': 'Д2', 'linked_cause': 'PEN_LOCAL'},
            ],
        }
        for i in range(2001):
            day_i = _dt.date(2020, 1, 1) + _dt.timedelta(days=i // 2)
            g_i = 'Д1' if (i % 2 == 0) else 'Д2'
            big_src['intake'][bj.I0 + i] = {'date': day_i, 'group': g_i, 'heads': 100, 'fed': 4500, 'dm': 50, 'ref': 100}

        big_xlsx = os.path.join(self.tmp, 'big_2001.xlsx')
        bj.build(big_xlsx, demo=False, src=big_src)
        with db.db_tx(write=True) as con:
            con.execute('delete from rec')
        with warnings.catch_warnings():
            warnings.simplefilter('ignore')
            excel_io.import_book(big_xlsx, force=True)
        self.assertEqual(len(db.all_records('intake')), 2001)
        evs_imp = db.all_records('event')
        self.assertEqual(len(evs_imp), 2)
        self.assertEqual({e['data'].get('linkedCauseKey') for e in evs_imp}, {'MIXER_DOSING', 'PEN_LOCAL'})

        # 6. Updater PS-скрипт проверяет /api/info и умеет откатывать .old
        ps_txt = updater._powershell_helper_script()
        self.assertIn('/api/info', ps_txt)
        self.assertIn('Rolled back to previous TMR.exe', ps_txt)

    def test_v232_kepler_day_sanitization_and_size_budget(self):
        from srv import kepler, validator

        items = [
            {
                'groupId': str(i),
                'keplerName': 'Очень длинное наименование группы Kepler №%02d высокопродуктивные' % i,
                'fedKg': -10.0 if i == 1 else 4500.0,
                'unloadCount': 2,
                'firstAt': '08:00',
                'lastAt': '18:00',
            }
            for i in range(1, 35)
        ]
        batches = [
            {
                'processId': 'PROC_%03d' % bi,
                'mixerName': 'Миксер %d' % (bi % 4 + 1),
                'loadKg': 12000.0,
                'rawUnloadedKg': -50.0,
                'unloadedKg': 12000.0,
                'loadsCount': 1500,
                'zeroCount': 0,
                'issuesCount': 0,
                'fillPct': 420.5 if bi == 0 else 72.0,
                'mixMin': 2000.0 if bi == 0 else 35.0,
                'firstLoadAt': '07:10',
                'firstAt': '08:00',
                'lastAt': '18:00',
                'groupDeliveries': [
                    {
                        'groupId': str(gi),
                        'keplerName': 'Очень длинное наименование группы Kepler №%02d высокопродуктивные' % gi,
                        'rawKg': -20.0,
                        'effKg': 1500.0,
                        'estimated': False,
                        'time': '08:00',
                    }
                    for gi in range(1, 10)
                ],
                'components': [
                    {
                        'name': 'Компонент кормоцеха №%02d силос кукурузный' % ci,
                        'plan': 500.0,
                        'fact': 510.0,
                        'tol': 120.0,
                    }
                    for ci in range(1, 25)
                ],
            }
            for bi in range(100)
        ]
        kd = kepler.build_kepler_day_data({'date': '2026-12-19', 'tier': 'B', 'items': items, 'batches': batches}, {}, [])
        encoded = json.dumps(kd, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        self.assertLessEqual(len(encoded), 65536)
        self.assertEqual(kd['groups'][0]['fed'], 0.0)
        if kd['batches']:
            self.assertEqual(kd['batches'][0]['fill'], 300.0)
            self.assertEqual(kd['batches'][0]['unlKg'], 0.0)
            self.assertEqual(kd['batches'][0]['loadsCnt'], 1000)
            self.assertNotIn('mixMin', kd['batches'][0])
        validated = validator.validate_record({'id': 'kp_2026-12-19', 'kind': 'kepler_day', 'data': kd})
        self.assertEqual(validated['kind'], 'kepler_day')
        pushed = self.post_json('/api/push', {'records': [{'id': 'kp_2026-12-19', 'kind': 'kepler_day', 'data': kd}]})
        self.assertEqual(len(pushed['saved']), 1)

        # Аномальный замес Kepler (25 000 кг при payload 5 000 кг -> 500%) зажимается до 300%
        orig_req = kepler._kepler_request_json
        orig_save = kepler._save_cache_locked
        try:
            kepler._SNAPSHOT_CACHE.clear()
            kepler._SNAPSHOT_CACHE_LOADED = True

            def fake_anom(url, token, timeout=15):
                if '/unloads' in url:
                    return {'data': [{'id': 1, 'process_id': 'panom', 'group_id': 10, 'weight': 4500, 'occurred_at': '2026-12-19 08:00:00'}], 'meta': {'current_page': 1, 'last_page': 1}}
                if '/loads' in url:
                    return {'data': [{'id': 2, 'process_id': 'panom', 'feed_mixer_id': 1, 'weight': 25000, 'occurred_at': '2026-12-19 07:30:00'}], 'meta': {'current_page': 1, 'last_page': 1}}
                if '/leftovers' in url:
                    return {'data': [], 'meta': {'current_page': 1, 'last_page': 1}}
                if '/groups' in url:
                    return {'data': [{'id': 10, 'name': 'Д1', 'bodies': 100}]}
                if '/feed-mixers' in url:
                    return {'data': [{'id': 1, 'name': 'М1', 'payload': 5000}]}
                return {'data': []}

            kepler._kepler_request_json = fake_anom
            kepler._save_cache_locked = lambda: None
            server.CONFIG['kepler'] = {'url': 'https://farm.gstar.su', 'token': 'stub-tok'}
            res_anom = kepler.kepler_fetch_daily_unloads('2026-12-19')
            self.assertEqual(res_anom['batches'][0]['fillPct'], 300.0)
            it_anom = res_anom['items'][0]
            self.assertEqual(it_anom['mixerFillPct'], 300.0)
            pushed_in = self.post_json('/api/push', {'records': [{
                'id': 'in-anom-1', 'kind': 'intake',
                'data': {'date': '2026-12-19', 'group': 'Д1', 'heads': 100, 'fed': 4500, 'dm': 50, 'ref': 100, 'mixerFillPct': it_anom['mixerFillPct'], 'batchKg': it_anom['batchKg']},
            }]})
            self.assertEqual(len(pushed_in['saved']), 1)
        finally:
            kepler._kepler_request_json = orig_req
            kepler._save_cache_locked = orig_save

    def test_v233_shift_schedule_ref_none_and_excel(self):
        import openpyxl
        from srv import db, excel_io

        batch = {'pid': 'P-1', 'mx': 'Хозяин 18', 'op': 'Из Kepler', 'loadKg': 5050.0, 'unlKg': 5000.0, 'effUnlKg': 5000.0,
                 'grps': [{'gid': '1', 'g': 'Д1', 'rawKg': 5000.0, 'effKg': 5000.0, 'est': False, 't': '06:35'}]}
        intake = {'date': '2026-12-12', 'heads': 100, 'fed': 5000, 'dm': 50}
        records = [
            {'id': 'settings', 'kind': 'settings', 'data': {'groups': ['Д1', 'Д2', 'Д3']}},
            {'id': 'shift_2026-12-12', 'kind': 'shift', 'data': {'date': '2026-12-12', 'crew': {'хозяин  18': 'Петров', 'Koblik 18': 'Сидоров'}}},
            {'id': 'shift_2026-12-14', 'kind': 'shift', 'data': {'date': '2026-12-14', 'crew': {}}},
            {'id': 'in-none', 'kind': 'intake', 'data': dict(intake, group='Д1', refNone=True, comment='Дождь')},
            {'id': 'in-zero', 'kind': 'intake', 'data': dict(intake, group='Д2', ref=0)},
            {'id': 'in-empty', 'kind': 'intake', 'data': dict(intake, group='Д3')},
        ]
        for d in ('2026-12-12', '2026-12-13'):
            records.append({'id': 'kp_' + d, 'kind': 'kepler_day', 'data': {
                'date': d, 'tier': 'A', 'batches': [dict(batch, pid='P-' + d)],
                'groups': [{'gid': '1', 'g': 'Д1', 'fed': 5000.0, 'n': 1, 't1': '06:35', 'bodies': 100}]}})
        self.assertEqual(len(self.post_json('/api/push', {'records': records})['saved']), len(records))
        synced = {r['id']: r for r in self.get_json('/api/sync?since=0')['records']}
        self.assertEqual(synced['shift_2026-12-12']['data']['crew']['Koblik 18'], 'Сидоров')

        # Отказы валидатора
        for rid, data in (
            ('shift_2026-12-11', {'date': '2026-12-12', 'crew': {}}),
            ('shift_2026-12-12', {'date': '2026-12-12'}),
            ('shift_2026-12-12', {'date': '2026-12-12', 'crew': ['Петров']}),
            ('shift_2026-12-12', {'date': '2026-12-12', 'crew': {'М1': ''}}),
            ('shift_2026-12-12', {'date': '2026-12-12', 'crew': {'М1': 5}}),
            ('shift_2026-12-12', {'date': '2026-12-12', 'crew': {' ': 'Петров'}}),
            ('shift_2026-12-12', {'date': '2026-12-12', 'crew': {'М%d' % i: 'П' for i in range(51)}}),
            ('shift_2026-13-40', {'date': '2026-13-40', 'crew': {}}),
        ):
            self.assertHttpError(422, self.post_json, '/api/push', {'records': [{'id': rid, 'kind': 'shift', 'data': data}]})
        for bad in ({'refNone': 'да'}, {'refNone': True, 'ref': 0}):
            self.assertHttpError(422, self.post_json, '/api/push', {'records': [
                {'id': 'in-bad', 'kind': 'intake', 'data': dict(intake, group='Д1', **bad)}]})

        # В Excel механизатор берётся из графика смен, а где графика нет — из замеса
        raw_xlsx, _ = self.get_bytes('/api/export.xlsx')
        wb = openpyxl.load_workbook(io.BytesIO(raw_xlsx))
        cells = {str(c.value): row for row in wb['Кормоцех Kepler'].iter_rows() for c in row if str(c.value).startswith('P-2026')}
        self.assertIn('Петров', [c.value for c in cells['P-2026-12-12']])
        self.assertNotIn('Из Kepler', [c.value for c in cells['P-2026-12-12']])
        self.assertIn('Из Kepler', [c.value for c in cells['P-2026-12-13']])

        # «Не взвешивали» видно в примечании и переживает импорт в чистую базу; 0 и пустое поле остаются собой
        path = os.path.join(self.tmp, 'v233.xlsx')
        with open(path, 'wb') as f:
            f.write(raw_xlsx)
        self.assertTrue(any('остатки не взвешивали' in str(c.value) for row in wb['Потребление'].iter_rows() for c in row))
        with db.db_tx(write=True) as con:
            con.execute('delete from rec')
        excel_io.import_book(path, force=True)
        got = {r['data']['group']: r['data'] for r in db.all_records('intake')}
        self.assertTrue(got['Д1'].get('refNone'))
        self.assertIsNone(got['Д1'].get('ref'))
        self.assertEqual(got['Д1'].get('comment'), 'Дождь')
        self.assertEqual(got['Д2'].get('ref'), 0)
        self.assertNotIn('refNone', got['Д2'])
        self.assertNotIn('refNone', got['Д3'])

        # Массу остатков дописали прямо в Excel — отметка снимается
        ws = wb['Потребление']
        ref_col = [c.column for row in ws.iter_rows(max_row=4) for c in row if str(c.value or '').lower().startswith('остатки, кг')]
        self.assertTrue(ref_col, 'не найден столбец остатков')
        row_d1 = [r for r in range(4, 10) if ws.cell(r, 2).value == 'Д1'][0]
        ws.cell(row_d1, ref_col[0]).value = 120
        wb.save(path)
        excel_io.import_book(path, force=True)
        d1 = [r['data'] for r in db.all_records('intake') if r['data']['group'] == 'Д1'][0]
        self.assertEqual(d1.get('ref'), 120)
        self.assertNotIn('refNone', d1)


class TestWeather(ServerTestBase):
    """Погода: поддельный сервис отдаёт почасовые файлы по UTC, время «сейчас» задаёт тест."""
    TOWN = 1496747

    def setUp(self):
        super().setUp()
        from srv import weather
        self.w, self.log, self.files, self.broken = weather, [], {}, None
        test = self

        class Stub(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                tag = self.headers.get('If-None-Match') or ''
                test.log.append((self.path, tag))
                body = test.files.get(self.path)
                etag = '"%s"' % hashlib.sha256(body or b'').hexdigest()[:12]
                code = 503 if test.broken == 503 else (404 if body is None else (304 if tag == etag else 200))
                out = (test.broken if isinstance(test.broken, bytes) else body) if code == 200 else b''
                self.send_response(code)
                self.send_header('ETag', etag)
                self.send_header('Content-Length', str(len(out)))
                self.end_headers()
                self.wfile.write(out)

        self.stub = ThreadingHTTPServer(('127.0.0.1', 0), Stub)
        threading.Thread(target=self.stub.serve_forever, daemon=True).start()
        keep = (weather.BASE_URL, weather._now)
        weather.BASE_URL = 'http://127.0.0.1:%d' % self.stub.server_address[1]
        self.now(2026, 12, 27, 12)
        weather._cache, weather._retry_at, weather._last_error = None, 0.0, ''
        server.CONFIG.pop('weather', None)

        def undo():
            weather.BASE_URL, weather._now = keep
            weather._cache, weather._retry_at, weather._last_error = None, 0.0, ''
            self.stub.shutdown()
            self.stub.server_close()
        self.addCleanup(undo)

    def now(self, *a):
        ts = datetime.datetime(*a).timestamp()
        self.w._now = lambda: ts

    def year(self, year, temp, first=None, last=None, source='metno_forecast', head='year,month,day,hour,temp,temp_source,rhum'):
        """Файл станции за год: temp(час UTC) → температура или None."""
        t, end, rows = first or datetime.datetime(year, 1, 1), last or datetime.datetime(year, 12, 31, 23), [head]
        while t <= end:
            v = temp(t)
            rows.append('%d,%d,%d,%d,%s,%s,70' % (t.year, t.month, t.day, t.hour, '' if v is None else v, source))
            t += datetime.timedelta(hours=1)
        self.files['/hourly/%d/29634.csv.gz' % year] = gzip.compress('\n'.join(rows).encode('utf-8'))

    def test_place_is_chosen_and_forgotten(self):
        off = self.get_json('/api/weather?from=2026-12-01&to=2026-12-05')
        self.assertEqual((off['place'], off['days'], self.log), (None, {}, []))            # город не выбран — наружу ни одного запроса
        for bad in (1, str(self.TOWN), True, None, self.TOWN + 0.5):
            self.assertHttpError(422, self.post_json, '/api/weather/config', {'place': bad})
        got = self.post_json('/api/weather/config', {'place': self.TOWN})['place']
        self.assertEqual((got['name'], got['region'], got['station'], got['stationName']), ('Новосибирск', 'Новосибирская область', '29634', 'Новосибирск'))
        with open(os.environ['TMR_CONFIG_PATH'], encoding='utf-8') as f:
            self.assertEqual(json.load(f)['weather'], {'place': self.TOWN})
        self.year(2026, lambda t: -10)
        self.assertEqual(self.get_json('/api/weather')['days'], {'2026-12-26': [-10.0, -10.0, -10.0, 70], '2026-12-27': [-10.0, -10.0, -10.0, 70]})
        cache = os.path.join(self.tmp, 'weather_cache.json')
        self.assertTrue(os.path.isfile(cache))
        self.assertIsNone(self.post_json('/api/weather/config', {'clear': True})['place'])
        self.assertFalse(os.path.exists(cache))
        self.assertIsNone(self.get_json('/api/weather')['place'])
        for q in ('from=2026-12-01', 'from=x&to=2026-12-05', 'from=2026-12-01&to=2026-13-05'):
            self.assertHttpError(422, self.get_json, '/api/weather?' + q)

    def test_local_days_new_year_gaps_and_future(self):
        self.post_json('/api/weather/config', {'place': self.TOWN})
        # Местные сутки 2 января (UTC+7) начинаются 1 января в 17:00 UTC.
        cold = datetime.datetime(2027, 1, 1, 17)
        self.year(2026, lambda t: -5 if t < datetime.datetime(2026, 12, 31, 17) else -15)
        self.year(2027, lambda t: -15 if t < cold else (-30 if t < cold + datetime.timedelta(hours=12) else -40), last=datetime.datetime(2027, 1, 8))
        self.now(2027, 1, 3, 9)
        got = self.get_json('/api/weather?from=2026-12-30&to=2027-01-06')
        self.assertEqual(got['days']['2026-12-31'][0], -5.0)
        self.assertEqual(got['days']['2027-01-01'], [-15.0, -15.0, -15.0, 70])              # 7 часов из файла 2026 года и 17 — из 2027-го
        self.assertEqual(got['days']['2027-01-02'], [-35.0, -40.0, -30.0, 70])
        self.assertEqual((max(got['days']), got['last']), ('2027-01-03', '2027-01-03'))      # дальше — прогноз
        self.assertTrue(got['calculated'])
        self.assertEqual(sorted(p for p, _ in self.log), ['/hourly/2026/29634.csv.gz', '/hourly/2027/29634.csv.gz'])

        # Полсуток без данных — дня нет; мусор в строке пропускается.
        self.now(2027, 1, 4, 9)
        self.year(2027, lambda t: None if t.day == 2 and t.hour < 12 else (999 if t.day == 3 and t.hour == 2 else -8), last=datetime.datetime(2027, 1, 8), source='metar')
        got = self.get_json('/api/weather?from=2027-01-01&to=2027-01-04')
        self.assertEqual(sorted(got['days']), ['2027-01-01', '2027-01-03', '2027-01-04'])
        self.assertEqual(got['days']['2027-01-03'][:3], [-8.0, -8.0, -8.0])
        self.assertEqual(self.get_json('/api/weather?from=2030-01-01&to=2030-01-09')['days'], {})

    def test_refresh_is_rare_and_conditional(self):
        self.post_json('/api/weather/config', {'place': self.TOWN})
        self.year(2026, lambda t: -10)
        ask = '/api/weather?from=2026-12-01&to=2026-12-27'
        first = self.get_json(ask)
        self.get_json(ask)
        self.now(2026, 12, 27, 17)
        self.get_json(ask)
        self.assertEqual(len(self.log), 1)                                                  # шесть часов не прошло
        self.w._cache = None                                                                # перезапуск программы: сутки берутся с диска
        self.assertEqual(self.get_json(ask), first)
        self.assertEqual(len(self.log), 1)
        self.now(2026, 12, 27, 19)
        self.assertEqual(self.get_json(ask), first)
        self.assertEqual((len(self.log), bool(self.log[1][1])), (2, True))                  # спросили с меткой, файл не изменился
        self.get_json(ask)
        self.assertEqual(len(self.log), 2)
        # Прошлый год после 8 января закрыт: скачали последний раз и больше не спрашиваем.
        for day in (9, 10, 20):
            self.now(2027, 1, day, 12)
            self.get_json(ask)
        self.assertEqual(len(self.log), 3)

    def test_no_network_and_strange_answers_keep_saved_days(self):
        self.post_json('/api/weather/config', {'place': self.TOWN})
        ask, good = '/api/weather?from=2026-12-20&to=2026-12-27', gzip.compress(b'year,month,day,hour,temp\n2026,12,25,1,-7')
        self.broken = 503
        empty = self.get_json(ask)
        self.assertEqual((empty['days'], empty['error']), ({}, 'Нет связи с сервисом погоды'))
        self.assertEqual((self.get_json(ask)['error'], len(self.log)), ('Нет связи с сервисом погоды', 1))        # сразу не повторяем
        self.broken = None
        self.year(2026, lambda t: -10)
        self.now(2026, 12, 27, 13)
        saved = self.get_json(ask)
        self.assertEqual((len(saved['days']), saved['error']), (8, ''))
        for hour, junk in ((20, b'<html>'), (21, good[:-9]), (22, gzip.compress(b'a,b\n1,2')), (23, gzip.compress(b'\xff\xfe'))):
            self.broken = junk
            self.files['/hourly/2026/29634.csv.gz'] += b'x'                                  # метка другая — придёт новое тело
            self.now(2026, 12, 27, hour)
            got = self.get_json(ask)
            self.assertEqual((got['days'], got['error']), (saved['days'], 'Сервис погоды прислал незнакомые данные'), junk)
        self.stub.shutdown()
        self.stub.server_close()
        self.now(2026, 12, 28, 12)
        off = self.get_json(ask)
        self.assertEqual((off['days'], off['error']), (saved['days'], 'Нет связи с сервисом погоды'))

    def test_places_file(self):
        body, _ = self.get_bytes('/places.json')
        raw = json.loads(body.decode('utf-8'))
        self.assertGreater(len(raw['places']), 2500)
        self.assertEqual(len({p[0] for p in raw['places']}), len(raw['places']))
        for p in raw['places']:
            self.assertTrue(p[1] and raw['regions'][p[2]] and -12 <= p[3] <= 14 and p[4] in raw['stations'] and p[5] >= 0, p)
            self.assertRegex(p[4], r'^[0-9A-Z]{5}$')


if __name__ == '__main__':
    unittest.main(verbosity=2)
