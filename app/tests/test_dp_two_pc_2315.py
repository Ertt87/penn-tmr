# -*- coding: utf-8 -*-
"""Изолированные синтетические тесты двухкомпьютерного HTTPS-моста в обычном TMR (2.3.15).

Запуск из корня проекта:
    python -I -B -X utf8 app/tests/test_dp_two_pc_2315.py
"""
import ast
from contextlib import closing, contextmanager
import copy
import datetime as dt
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / 'app'
TOOLS = ROOT / 'tools' / 'dairyplan_pilot'
if str(APP) not in sys.path:
    sys.path.insert(0, str(APP))
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from dairyplan_agent.tests.windows_job import windows_job  # noqa: E402

AGENT_TOKEN = 'synthetic-2315-agent-' + 'k' * 32
ADMIN_TOKEN = 'synthetic-2315-admin-' + 'm' * 32
DAY = '2030-01-17'
IDENTITY = dict(sourceId='farm2pc', sourceEpoch='dp2pc', streamId='log2pc', scope='hall2pc')
PLAN = dict(
    IDENTITY,
    version=1,
    offset='+07:00',
    dayStart='04:00',
    schedule=1,
    graceMinutes=30,
    staleSeconds=600,
    toleranceG=0,
    allowZero=False,
    slots=[dict(id='am', start='06:00', end='07:00')],
    mappings=[
        dict(group=1, groupId='g1', name='Дойные'),
        dict(group=2, groupId='g2', name='Вторая'),
    ],
    **{'from': DAY},
)


def _source_version(rel, pattern):
    """Версия из исходника: сервер и клиент сверяются друг с другом, а не с зашитым номером."""
    found = re.findall(pattern, (APP / rel).read_text(encoding='utf-8'), re.M)
    if len(found) != 1:
        raise AssertionError(f'Ожидалось одно объявление версии в {rel}, найдено {len(found)}')
    return found[0]


SERVER_VERSION = _source_version('srv/state.py', r"^VERSION = '(\d+\.\d+\.\d+)'$")
CLIENT_VERSION = _source_version('static/store.js', r"^\s*var NEED_SERVER = '(\d+\.\d+\.\d+)';")


def _storage_base():
    raw = os.environ.get('BB_THREAD_STORAGE')
    if raw:
        base = Path(raw).resolve() / 'tmp-tests-2315'
        base.mkdir(parents=True, exist_ok=True)
        return str(base)
    return None


def _free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def _wait_until(predicate, timeout=20.0, step=0.1):
    deadline = time.monotonic() + timeout
    last_err = None
    while time.monotonic() < deadline:
        try:
            val = predicate()
            if val:
                return val
        except Exception as exc:
            last_err = exc
        time.sleep(step)
    if last_err is not None:
        raise AssertionError(f'Условие не выполнилось за {timeout} с (последняя ошибка: {last_err})')
    raise AssertionError(f'Условие не выполнилось за {timeout} с')


def _pwsh_exe():
    for candidate in (
        shutil.which('pwsh'),
        r'C:\Program Files\PowerShell\7\pwsh.exe',
        shutil.which('powershell.exe'),
    ):
        if candidate and Path(candidate).is_file():
            return str(candidate)
    return None


def _generate_loopback_tls(target_dir, *, encrypted_key_out=None):
    """Создаёт временные тестовые сертификат и ключ на 127.0.0.1 без изменения хранилищ ОС."""
    target = Path(target_dir)
    cert = target / 'server.pem'
    key = target / 'private.pem'

    openssl = shutil.which('openssl') or r'C:\Program Files\Git\usr\bin\openssl.exe'
    if openssl and Path(openssl).is_file():
        cfg = target / 'openssl.cnf'
        target.mkdir(parents=True, exist_ok=True)
        cfg.write_text(
            '[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ext\n'
            '[dn]\nCN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1\n',
            encoding='ascii',
        )
        res = subprocess.run(
            [openssl, 'req', '-newkey', 'rsa:2048', '-nodes', '-x509', '-days', '1',
             '-config', str(cfg), '-keyout', str(key), '-out', str(cert)],
            cwd=target, capture_output=True, timeout=20,
        )
        if res.returncode == 0 and cert.is_file() and key.is_file():
            if encrypted_key_out is not None:
                subprocess.run(
                    [openssl, 'pkcs8', '-topk8', '-v2', 'aes256', '-in', str(key),
                     '-out', str(encrypted_key_out), '-passout', 'pass:synthetic-pass'],
                    cwd=target, check=True, capture_output=True, timeout=20,
                )
            return cert, key
        shutil.rmtree(target, ignore_errors=True)

    pwsh = _pwsh_exe()
    if not pwsh:
        raise unittest.SkipTest('Нет ни рабочего OpenSSL, ни PowerShell для выпуска временного тестового сертификата.')
    script = TOOLS / 'New-PilotTls.ps1'
    target.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [pwsh, '-NoProfile', '-NonInteractive', '-File', str(script),
         '-ReceiverIp', '127.0.0.1', '-OutputDirectory', str(target)],
        check=True, capture_output=True, timeout=30,
        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
    )
    if encrypted_key_out is not None:
        ps_cmd = (
            "$k = [System.Security.Cryptography.RSA]::Create(2048); "
            "try { "
            "$p = [System.Security.Cryptography.PbeParameters]::new("
            "[System.Security.Cryptography.PbeEncryptionAlgorithm]::Aes256Cbc, "
            "[System.Security.Cryptography.HashAlgorithmName]::SHA256, 1000); "
            "$k.ExportEncryptedPkcs8PrivateKeyPem('synthetic-pass', $p) | "
            f"Set-Content -LiteralPath '{encrypted_key_out}' -Encoding ascii "
            "} finally { $k.Dispose() }"
        )
        subprocess.run(
            [pwsh, '-NoProfile', '-NonInteractive', '-Command', ps_cmd],
            check=True, capture_output=True, timeout=20,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
        )
    return cert, key


class TwoPcProxy2315Tests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._class_tmp = tempfile.TemporaryDirectory(dir=_storage_base(), prefix='dp-2pc-certs-')
        cls.tls_root = Path(cls._class_tmp.name)
        cls.encrypted_key = cls.tls_root / 'encrypted-private.pem'
        cls.cert1, cls.key1 = _generate_loopback_tls(
            cls.tls_root / 'pair1', encrypted_key_out=cls.encrypted_key
        )
        cls.cert2, cls.key2 = _generate_loopback_tls(cls.tls_root / 'pair2')

    @classmethod
    def tearDownClass(cls):
        cls._class_tmp.cleanup()

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(dir=_storage_base(), prefix='dp-2pc-case-')
        self.addCleanup(self._tmp.cleanup)
        self.work = Path(self._tmp.name)
        self.temp_dir = self.work / 'temp'
        self.temp_dir.mkdir()

    def isolated_env(self, **extra):
        env = dict(os.environ)
        env.update(
            PYTHONDONTWRITEBYTECODE='1',
            PYTHONNOUSERSITE='1',
            TMR_LOCAL_ONLY='1',
            TMR_NO_BROWSER='1',
            TMR_NO_TRAY='1',
            TMR_NO_PAUSE='1',
            TMR_NO_UPDATE_CHECK='1',
            TMR_QUIET='1',
            TEMP=str(self.temp_dir),
            TMP=str(self.temp_dir),
        )
        env.update({k: str(v) for k, v in extra.items()})
        return env

    @contextmanager
    def spawn_managed(self, cmd, *, cwd=None, env=None, stdout=None, stderr=None):
        run_cwd = cwd or self.work
        run_env = env or self.isolated_env()
        out = stdout if stdout is not None else subprocess.DEVNULL
        err = stderr if stderr is not None else subprocess.DEVNULL
        if os.name == 'nt':
            with windows_job([str(c) for c in cmd], cwd=run_cwd, env=run_env, stdout=out, stderr=err) as proc:
                try:
                    yield proc
                finally:
                    for pipe in (proc.stdout, proc.stderr):
                        if pipe is not None:
                            pipe.close()
            return
        proc = subprocess.Popen([str(c) for c in cmd], cwd=run_cwd, env=run_env, stdout=out, stderr=err)
        try:
            yield proc
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=10)
            for pipe in (proc.stdout, proc.stderr):
                if pipe is not None:
                    pipe.close()

    def run_cmd(self, cmd, *, cwd=None, env=None, timeout=20):
        with tempfile.TemporaryFile(dir=self.temp_dir) as out, tempfile.TemporaryFile(dir=self.temp_dir) as err:
            with self.spawn_managed(cmd, cwd=cwd, env=env, stdout=out, stderr=err) as proc:
                code = proc.wait(timeout=timeout)
            out.seek(0)
            err.seek(0)
            return code, out.read().decode('utf-8', 'replace'), err.read().decode('utf-8', 'replace')

    def http_json(self, port, method, path, body=None, headers=None):
        with closing(http.client.HTTPConnection('127.0.0.1', port, timeout=5)) as conn:
            raw = json.dumps(body, ensure_ascii=False).encode('utf-8') if body is not None else None
            hdrs = {'Content-Type': 'application/json'} if raw is not None else {}
            if headers:
                hdrs.update(headers)
            conn.request(method, path, raw, hdrs)
            resp = conn.getresponse()
            data = resp.read()
            self.assertNotIn(AGENT_TOKEN.encode('ascii'), data)
            self.assertNotIn(ADMIN_TOKEN.encode('ascii'), data)
            parsed = json.loads(data.decode('utf-8')) if resp.headers.get_content_type() == 'application/json' else {}
            return resp.status, parsed

    def https_raw(self, port, method, path, body=None, headers=None, context=None):
        ctx = context or ssl.create_default_context(cafile=str(self.cert1))
        with closing(http.client.HTTPSConnection('127.0.0.1', port, timeout=5, context=ctx)) as conn:
            raw = body
            if body is not None and not isinstance(body, (bytes, bytearray)):
                raw = json.dumps(body, ensure_ascii=False).encode('utf-8')
            hdrs = {}
            if raw is not None:
                hdrs['Content-Type'] = 'application/json'
            if headers:
                hdrs.update(headers)
            conn.request(method, path, raw, hdrs)
            resp = conn.getresponse()
            data = resp.read()
            self.assertNotIn(AGENT_TOKEN.encode('ascii'), data)
            self.assertNotIn(ADMIN_TOKEN.encode('ascii'), data)
            parsed = json.loads(data.decode('utf-8')) if resp.headers.get_content_type() == 'application/json' else {}
            return resp.status, parsed, data

    def test_normal_launch_without_proxy_flag_is_unchanged(self):
        with patch.dict(os.environ, self.isolated_env(
            TMR_DATA_DIR=str(self.work / 'import-data'),
            TMR_CONFIG_PATH=str(self.work / 'import-config.json'),
        )):
            import server
        self.assertIsNone(server._extract_dairyplan_proxy_args([]))
        self.assertIsNone(server._extract_dairyplan_proxy_args(['--port', '8090', '--no-browser']))
        self.assertIsNone(server._extract_dairyplan_proxy_args(['--import', '--dairyplan-proxy']))
        self.assertIsNone(server._extract_dairyplan_proxy_args(['--data', '--dairyplan-proxy']))
        self.assertEqual(
            server._extract_dairyplan_proxy_args(['--dairyplan-proxy', '--help']),
            ['--help'],
        )
        self.assertEqual(
            server._extract_dairyplan_proxy_args(['--no-tray', '--dairyplan-proxy', '--stop']),
            ['--no-tray', '--stop'],
        )

        data_dir = self.work / 'normal-data'
        cfg_path = self.work / 'normal-config.json'
        port = _free_port()
        log_file = self.work / 'normal-server.out'
        env = self.isolated_env(TMR_DATA_DIR=data_dir, TMR_CONFIG_PATH=cfg_path)
        with log_file.open('wb') as out:
            with self.spawn_managed(
                [sys.executable, '-I', '-B', '-X', 'utf8', str(APP / 'server.py'),
                 '--port', str(port), '--no-browser', '--no-tray'],
                cwd=self.work, env=env, stdout=out, stderr=out,
            ):
                info = _wait_until(lambda: self.http_json(port, 'GET', '/api/info')[1])
                self.assertEqual(info['version'], SERVER_VERSION)
                self.assertEqual(CLIENT_VERSION, info['version'])
                self.assertFalse(info['pilotReceiver'])
                self.assertTrue((data_dir / 'tmr.sqlite').is_file())
                self.assertFalse((self.work / 'dairyplan-proxy.log').exists())

    def test_proxy_cli_alongside_running_server_no_user_data_and_clean_stop(self):
        receiver_dir = self.work / 'receiver'
        receiver_dir.mkdir()
        receiver_data = receiver_dir / 'data'
        receiver_cfg = receiver_dir / 'config.json'
        receiver_cfg.write_text(
            json.dumps({'dairyplan': {'agentToken': AGENT_TOKEN, 'adminToken': ADMIN_TOKEN, 'allowLive': False}}),
            encoding='utf-8',
        )
        upstream_port = _free_port()
        srv_env = self.isolated_env(TMR_DATA_DIR=receiver_data, TMR_CONFIG_PATH=receiver_cfg)

        proxy_work = self.work / 'proxy-cwd'
        (proxy_work / 'tls').mkdir(parents=True)
        shutil.copyfile(self.cert1, proxy_work / 'tls' / 'server.pem')
        shutil.copyfile(self.key1, proxy_work / 'tls' / 'private.pem')

        # Намеренно передаём мосту битый TMR_CONFIG_PATH и несуществующий TMR_DATA_DIR:
        # мост не должен ни читать config.json, ни создавать папку data.
        forbidden_data = self.work / 'must-not-be-created-data'
        broken_cfg = self.work / 'broken-config.json'
        broken_cfg.write_text('{not-valid-json', encoding='utf-8')
        proxy_env = self.isolated_env(TMR_DATA_DIR=forbidden_data, TMR_CONFIG_PATH=broken_cfg)

        proxy_port = _free_port()
        while proxy_port == upstream_port:
            proxy_port = _free_port()

        with (self.work / 'srv.out').open('wb') as srv_out, (self.work / 'prx.out').open('wb') as prx_out:
            with self.spawn_managed(
                [sys.executable, '-I', '-B', '-X', 'utf8', str(APP / 'server.py'),
                 '--port', str(upstream_port), '--no-browser', '--no-tray'],
                cwd=receiver_dir, env=srv_env, stdout=srv_out, stderr=srv_out,
            ) as srv_proc:
                info = _wait_until(lambda: self.http_json(upstream_port, 'GET', '/api/info')[1])
                self.assertEqual(info['port'], upstream_port)

                # Тот же server.py запускает HTTPS-мост с относительными путями рядом с работающим сервером.
                with self.spawn_managed(
                    [sys.executable, '-I', '-B', '-X', 'utf8', str(APP / 'server.py'),
                     '--dairyplan-proxy', '--no-tray',
                     '--listen', '127.0.0.1', '--agent-ip', '127.0.0.1',
                     '--port', str(proxy_port), '--upstream-port', str(upstream_port),
                     '--cert', os.path.join('tls', 'server.pem'),
                     '--key', os.path.join('tls', 'private.pem'),
                     '--log', os.path.join('logs', 'proxy.log')],
                    cwd=proxy_work, env=proxy_env, stdout=prx_out, stderr=prx_out,
                ) as prx_proc:
                    log_path = proxy_work / 'logs' / 'proxy.log'
                    _wait_until(lambda: log_path.is_file() and 'Прокси DairyPlan слушает' in log_path.read_text('utf-8'))
                    self.assertFalse(forbidden_data.exists(), 'Мост не должен создавать или трогать папку данных')

                    # Повторный запуск на том же порту даёт понятный русский отказ и не роняет работающий мост.
                    dup_code, _, dup_err = self.run_cmd(
                        [sys.executable, '-I', '-B', '-X', 'utf8', str(APP / 'server.py'),
                         '--dairyplan-proxy', '--no-tray',
                         '--listen', '127.0.0.1', '--agent-ip', '127.0.0.1',
                         '--port', str(proxy_port), '--upstream-port', str(upstream_port),
                         '--cert', os.path.join('tls', 'server.pem'),
                         '--key', os.path.join('tls', 'private.pem')],
                        cwd=proxy_work, env=proxy_env,
                    )
                    self.assertEqual(dup_code, 1)
                    self.assertIn('Порт HTTPS уже занят', dup_err)

                    # Штатная остановка через тот же точку входа (--dairyplan-proxy --stop).
                    stop_code, stop_out, stop_err = self.run_cmd(
                        [sys.executable, '-I', '-B', '-X', 'utf8', str(APP / 'server.py'),
                         '--dairyplan-proxy', '--stop', '--port', str(proxy_port), '--no-tray'],
                        cwd=proxy_work, env=proxy_env,
                    )
                    self.assertEqual(stop_code, 0, stop_err)
                    self.assertIn('остановлен', stop_out)
                    self.assertEqual(prx_proc.wait(timeout=10), 0)

                log_text = (proxy_work / 'logs' / 'proxy.log').read_text(encoding='utf-8')
                self.assertIn(f'https://127.0.0.1:{proxy_port}/', log_text)
                self.assertIn('остановлен', log_text)
                self.assertNotIn(AGENT_TOKEN, log_text)
                self.assertNotIn(ADMIN_TOKEN, log_text)
                self.assertNotIn('PRIVATE KEY', log_text)

                # Основной сервер продолжает работать без сбоев.
                self.assertIsNone(srv_proc.poll())
                self.assertEqual(self.http_json(upstream_port, 'GET', '/api/info')[0], 200)

                # Повторный --stop для уже остановленного порта возвращает код 1 с понятным сообщением.
                again_code, _, again_err = self.run_cmd(
                    [sys.executable, '-I', '-B', '-X', 'utf8', str(APP / 'server.py'),
                     '--dairyplan-proxy', '--stop', '--port', str(proxy_port), '--no-tray'],
                    cwd=proxy_work, env=proxy_env,
                )
                self.assertEqual(again_code, 1)
                self.assertIn('не запущен', again_err)

    def test_https_bridge_routes_tls_keys_and_two_pc_agent_e2e(self):
        from srv import dairyplan_proxy
        sys.path.insert(0, str(TOOLS))
        try:
            import setup_core
        finally:
            sys.path.pop(0)

        # Совместимость модуля srv.dairyplan_proxy и его CLI --help.
        help_code, help_out, help_err = self.run_cmd(
            [sys.executable, '-B', '-X', 'utf8', '-m', 'srv.dairyplan_proxy', '--help'],
            cwd=APP, env=self.isolated_env(),
        )
        self.assertEqual(help_code, 0, help_err)
        self.assertIn('Использование:', help_out)
        self.assertIn('--listen', help_out)

        srv_help_code, srv_help_out, _ = self.run_cmd(
            [sys.executable, '-I', '-B', '-X', 'utf8', str(APP / 'server.py'), '--dairyplan-proxy', '--help'],
            cwd=self.work, env=self.isolated_env(),
        )
        self.assertEqual(srv_help_code, 0)
        self.assertIn('--dairyplan-proxy', srv_help_out)

        # Проверка фильтрации IP на уровне Receiver.verify_request (сопоставление с test_https_proxy).
        unit_proxy = dairyplan_proxy.Receiver(('127.0.0.1', 0), '127.0.0.1', 8090, self.cert1, self.key1)
        try:
            self.assertTrue(unit_proxy.verify_request(None, ('127.0.0.1', 50000)))
            self.assertFalse(unit_proxy.verify_request(None, ('192.0.2.25', 50000)))
        finally:
            unit_proxy.server_close()

        # Поднимаем настоящий приёмник server.py и мост server.py --dairyplan-proxy.
        zone = dt.timezone(dt.timedelta(hours=7))
        instant = dt.datetime.now(zone).replace(second=0, microsecond=0)
        m_start = instant - dt.timedelta(minutes=20)
        m_end = instant - dt.timedelta(minutes=12)
        m_checked = instant - dt.timedelta(minutes=10)
        day_cut = (instant - dt.timedelta(hours=6)).strftime('%H:%M')
        live_day = (instant - dt.timedelta(hours=6)).date().isoformat()
        slot_start = (instant - dt.timedelta(minutes=30)).strftime('%H:%M')
        slot_end = (instant - dt.timedelta(minutes=5)).strftime('%H:%M')
        live_plan = dict(
            copy.deepcopy(PLAN),
            dayStart=day_cut,
            slots=[dict(id='am', start=slot_start, end=slot_end)],
            **{'from': live_day},
        )

        rec_dir = self.work / 'pc1'
        rec_dir.mkdir()
        rec_cfg = rec_dir / 'config.json'
        rec_cfg.write_text(
            json.dumps({'dairyplan': {'agentToken': AGENT_TOKEN, 'adminToken': ADMIN_TOKEN, 'allowLive': False}}),
            encoding='utf-8',
        )
        upstream_port = _free_port()
        proxy_port = _free_port()
        while proxy_port == upstream_port:
            proxy_port = _free_port()

        rec_env = self.isolated_env(TMR_DATA_DIR=rec_dir / 'data', TMR_CONFIG_PATH=rec_cfg)
        prx_env = self.isolated_env(
            TMR_DATA_DIR=self.work / 'unused-data',
            TMR_CONFIG_PATH=self.work / 'unused-config.json',
        )
        proxy_log = self.work / 'bridge.log'

        with (self.work / 'pc1.out').open('wb') as s_out, (self.work / 'bridge.out').open('wb') as p_out:
            with self.spawn_managed(
                [sys.executable, '-I', '-B', '-X', 'utf8', str(APP / 'server.py'),
                 '--port', str(upstream_port), '--no-browser', '--no-tray'],
                cwd=rec_dir, env=rec_env, stdout=s_out, stderr=s_out,
            ), self.spawn_managed(
                [sys.executable, '-I', '-B', '-X', 'utf8', str(APP / 'server.py'),
                 '--dairyplan-proxy', '--no-tray',
                 '--listen', '127.0.0.1', '--agent-ip', '127.0.0.1',
                 '--port', str(proxy_port), '--upstream-port', str(upstream_port),
                 '--cert', str(self.cert1), '--key', str(self.key1), '--log', str(proxy_log)],
                cwd=self.work, env=prx_env, stdout=p_out, stderr=p_out,
            ):
                _wait_until(lambda: self.http_json(upstream_port, 'GET', '/api/info')[0] == 200)
                _wait_until(lambda: proxy_log.is_file() and 'Прокси DairyPlan слушает' in proxy_log.read_text('utf-8'))

                # Регистрируем группы и источник локально на приёмнике (первый ПК).
                st, state0 = self.http_json(upstream_port, 'GET', '/api/dairyplan/state')
                self.assertEqual(st, 200)
                binding = dict(expectedDbId=state0['dbId'], expectedEpoch=state0['epoch'])
                st_push, _ = self.http_json(
                    upstream_port, 'POST', '/api/push',
                    {'client': CLIENT_VERSION, 'records': [
                        {'id': 'settings', 'kind': 'settings', 'data': {'groups': ['Дойные', 'Вторая']}}
                    ]},
                )
                self.assertEqual(st_push, 200)
                rev = self.http_json(upstream_port, 'GET', '/api/dairyplan/state')[1]['rev']
                st_cfg, _ = self.http_json(
                    upstream_port, 'POST', '/api/dairyplan/config',
                    dict(binding, expectedRev=rev, confirm=True, author='Оператор', reason='Стенд 2 ПК',
                         config=copy.deepcopy(live_plan)),
                    headers={'X-DairyPlan-Admin': ADMIN_TOKEN},
                )
                self.assertEqual(st_cfg, 200)

                # 1. Сырой незашифрованный HTTP на порт моста отвергается.
                with self.assertRaises((http.client.HTTPException, OSError)):
                    with closing(http.client.HTTPConnection('127.0.0.1', proxy_port, timeout=3)) as plain:
                        plain.request('GET', '/api/info')
                        plain.getresponse()

                # 2. Недоверенный сертификат (без cafile и при другом доверенном cert2) отвергается TLS.
                wrong_ctx = ssl.create_default_context(cafile=str(self.cert2))
                with self.assertRaises(ssl.SSLCertVerificationError):
                    self.https_raw(proxy_port, 'GET', '/api/dairyplan/state', context=wrong_ctx)

                # 3. Узкие маршруты: все админские, UI и посторонние пути закрыты (404).
                agent_hdr = {'Authorization': 'Bearer ' + AGENT_TOKEN}
                admin_hdr = {'X-DairyPlan-Admin': ADMIN_TOKEN}
                for path in ('/', '/api/info', '/api/sync?since=0', '/api/dairyplan/state',
                             '/api/dairyplan/days', '/api/dairyplan/history?date=' + DAY,
                             '/api/dairyplan/agent/run'):
                    code, _, _ = self.https_raw(proxy_port, 'GET', path, headers=agent_hdr)
                    self.assertEqual(code, 404, path)

                for path in ('/api/push', '/api/dairyplan/config', '/api/dairyplan/mode',
                             '/api/dairyplan/resolve', '/api/dairyplan/heads', '/api/dairyplan/reconcile',
                             '/api/dairyplan/run', '/api/dairyplan/quick/info'):
                    code, _, _ = self.https_raw(proxy_port, 'POST', path, {}, headers=admin_hdr)
                    self.assertEqual(code, 404, path)
                    code_b, _, _ = self.https_raw(proxy_port, 'POST', path, {}, headers=agent_hdr)
                    self.assertEqual(code_b, 404, path)

                # 4. Проверка параметров GET /api/dairyplan/agent/run и запрета чужих ключей/заголовков.
                valid_q = urllib.parse.urlencode(dict(binding, **IDENTITY))
                self.assertEqual(
                    self.https_raw(proxy_port, 'GET', '/api/dairyplan/agent/run?expectedDbId=1', headers=agent_hdr)[0],
                    400,
                )
                self.assertEqual(
                    self.https_raw(
                        proxy_port, 'GET', f'/api/dairyplan/agent/run?{valid_q}&extra=1', headers=agent_hdr
                    )[0],
                    400,
                )
                for bad_headers in (
                    {},
                    admin_hdr,
                    {**agent_hdr, **admin_hdr},
                    {'Authorization': 'Bearer '},
                    {'Authorization': 'Bearer bad token'},
                    {**agent_hdr, 'Origin': f'https://127.0.0.1:{proxy_port}'},
                    {**agent_hdr, 'Sec-Fetch-Site': 'cross-site'},
                    {**agent_hdr, 'Cookie': 'sid=1'},
                    {'Authorization': 'Bearer wrong-' + 'z' * 40},
                ):
                    code, _, _ = self.https_raw(proxy_port, 'POST', '/api/dairyplan/import', {}, headers=bad_headers)
                    self.assertEqual(code, 403, bad_headers)

                # 5. Настоящий HTTPS-probe мастера второго ПК (setup_core.probe).
                pc2 = self.work / 'pc2'
                reports_dir = pc2 / 'reports'
                reports_dir.mkdir(parents=True)
                g1_first = (m_start + dt.timedelta(minutes=1)).strftime('%H:%M:%S')
                g1_last = (m_end - dt.timedelta(minutes=1)).strftime('%H:%M:%S')
                mses_line = (
                    f'{m_checked:%Y-%m-%d}\t{m_checked:%H:%M:%S}\t{m_start:%Y-%m-%d}\t'
                    f'{m_start:%H:%M:%S}\t{m_end:%H:%M:%S}\t1\t2\t150.00\t13\t0\tkg\r\n'
                )
                combined_frame = (
                    f'BEGIN\t{m_checked:%Y-%m-%d}\t{m_checked:%H:%M:%S}\r\n'
                    f'G\t1\t100.00\t8\t{m_end:%Y-%m-%d}\t{g1_first}\t{g1_last}\tkg\r\n'
                    f'G\t2\t50.00\t5\t{m_end:%Y-%m-%d}\t{g1_first}\t{g1_last}\tkg\r\n'
                    f'S\t{mses_line}'
                    'ROWS\t2\t1\r\n$\r\n'
                ).encode('ascii')
                (reports_dir / 'Combined.tsv').write_bytes(combined_frame)

                conn_packet = pc2 / 'DairyPlan.connection.json'
                conn_packet.write_text(
                    json.dumps({
                        'schema': 1,
                        'dbId': binding['expectedDbId'],
                        'epoch': binding['expectedEpoch'],
                        'versions': [copy.deepcopy(live_plan)],
                        'agentToken': AGENT_TOKEN,
                    }),
                    encoding='utf-8',
                )
                imported = setup_core.read_connection(str(conn_packet))
                prepared = setup_core.connection_plan(
                    imported, f'https://127.0.0.1:{proxy_port}', str(self.cert1),
                    mode='passive', date='', report_folder=str(reports_dir),
                    filenames={'combined': 'Combined.tsv'}, fmt='iso', encoding='utf-8',
                )
                setup_core.probe(prepared)
                profile = setup_core.create_profile(str(pc2), 'agent-profile', prepared)

                # 6. Передача GET и POST /api/dairyplan/agent/run (заявка + отчёт календаря V10) и доставка агентом.
                st_run, run_req = self.http_json(upstream_port, 'POST', '/api/dairyplan/run', {})
                self.assertEqual(st_run, 200)
                run_id = run_req['runId']

                cal_hash = run_req['calendarHash']
                st_cal, cal_resp, _ = self.https_raw(
                    proxy_port, 'POST', '/api/dairyplan/agent/run',
                    dict(binding, **IDENTITY, agentCalendarVersion=1, agentCalendarHash=cal_hash),
                    headers=agent_hdr,
                )
                self.assertEqual(st_cal, 200)
                self.assertEqual(cal_resp['runId'], run_id)

                st_get, get_resp, _ = self.https_raw(
                    proxy_port, 'GET', f'/api/dairyplan/agent/run?{valid_q}', headers=agent_hdr
                )
                self.assertEqual(st_get, 200)
                self.assertEqual(get_resp['runId'], run_id)
                self.assertEqual(get_resp['calendarVersion'], 1)

                # Реальный цикл dairyplan_agent через HTTPS-мост обычного TMR:
                # подхватывает ручную заявку, доставляет mses + groups + heartbeat и закрывает заявку.
                agent_log_file = pc2 / 'agent.out'
                with agent_log_file.open('wb') as a_out:
                    with self.spawn_managed(
                        [sys.executable, '-B', '-X', 'utf8', '-m', 'dairyplan_agent',
                         '--config', str(profile.path), 'run'],
                        cwd=ROOT, env=self.isolated_env(), stdout=a_out, stderr=a_out,
                    ) as agent_proc:
                        final_state = _wait_until(
                            lambda: (
                                None if agent_proc.poll() is not None else (
                                    (s := self.http_json(upstream_port, 'GET', '/api/dairyplan/state')[1])
                                    and s.get('manualRun') and s['manualRun']['runId'] == run_id
                                    and s['manualRun']['status'] == 'done' and s['contiguousSeq'] >= 2 and s
                                )
                            ),
                            timeout=20.0,
                        )
                self.assertEqual(final_state['manualRun']['result'], 'updated')
                self.assertIsNone(final_state['agentCalendar'])
                days = self.http_json(upstream_port, 'GET', f'/api/dairyplan/days?from={live_day}&to={live_day}')[1]['days']
                self.assertEqual(len(days), 2)
                self.assertTrue(all(d['sessions'][0]['status'] == 'disputed' for d in days), days)
                slot_hist = self.http_json(
                    upstream_port, 'GET', f'/api/dairyplan/history?date={live_day}&slot=am'
                )[1]['events']
                mses_events = [e for e in slot_hist if e['type'] == 'mses']
                self.assertEqual(len(mses_events), 1, slot_hist)
                self.assertEqual(mses_events[0]['payload']['total'], '150')

                # При регистрации будущего периода № 2 приёмник видит ранее переданный через мост
                # POST /api/dairyplan/agent/run отчёт календаря агента (agentVersion=1 -> upcoming).
                next_day = (dt.date.fromisoformat(live_day) + dt.timedelta(days=2)).isoformat()
                v2_plan = dict(copy.deepcopy(live_plan), version=2, schedule=2, **{'from': next_day})
                rev_after = self.http_json(upstream_port, 'GET', '/api/dairyplan/state')[1]['rev']
                st_v2, _ = self.http_json(
                    upstream_port, 'POST', '/api/dairyplan/config',
                    dict(binding, expectedRev=rev_after, confirm=True, author='Оператор', reason='Новый период',
                         config=v2_plan),
                    headers={'X-DairyPlan-Admin': ADMIN_TOKEN},
                )
                self.assertEqual(st_v2, 200)
                after_v2 = self.http_json(upstream_port, 'GET', '/api/dairyplan/state')[1]
                self.assertEqual(
                    after_v2['agentCalendar'],
                    {'state': 'upcoming', 'agentVersion': 1, 'version': 2, 'from': next_day},
                )

        # 7. Посторонний сервис на --upstream-port (не TMRSieve) отклоняется мостом с 502.
        class _ForeignHandler(BaseHTTPRequestHandler):
            server_version = 'OtherServer/1.0'

            def log_message(self, fmt, *args):
                pass

            def do_GET(self):
                body = b'{"ok":true}'
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        foreign = ThreadingHTTPServer(('127.0.0.1', 0), _ForeignHandler)
        self.addCleanup(foreign.server_close)
        ft = threading.Thread(target=foreign.serve_forever, args=(0.01,), daemon=True)
        ft.start()
        self.addCleanup(foreign.shutdown)
        guard_proxy = dairyplan_proxy.Receiver(
            ('127.0.0.1', 0), '127.0.0.1', foreign.server_port, self.cert1, self.key1
        )
        self.addCleanup(guard_proxy.server_close)
        gt = threading.Thread(target=guard_proxy.serve_forever, args=(0.01,), daemon=True)
        gt.start()
        self.addCleanup(guard_proxy.shutdown)
        valid_q = urllib.parse.urlencode(dict(expectedDbId='d', expectedEpoch='1', **IDENTITY))
        code_502, _, _ = self.https_raw(
            guard_proxy.server_port, 'GET', f'/api/dairyplan/agent/run?{valid_q}',
            headers={'Authorization': 'Bearer ' + AGENT_TOKEN},
        )
        self.assertEqual(code_502, 502)

    def test_tls_and_parameter_rejections_without_secret_leaks_or_hangs(self):
        combined_pem = self.work / 'combined-with-key.pem'
        combined_pem.write_bytes(self.cert1.read_bytes() + b'\n' + self.key1.read_bytes())
        secret_probe = 'TOP-SECRET-PROBE-' + 'S' * 32
        err_log = self.work / 'reject.log'

        cases = [
            # Чужой закрытый ключ (не соответствует сертификату)
            (['--listen', '127.0.0.1', '--agent-ip', '127.0.0.1', '--port', '0',
              '--cert', str(self.cert1), '--key', str(self.key2)],
             1, 'не соответствует сертификату'),
            # Закрытый ключ внутри файла сертификата --cert
            (['--listen', '127.0.0.1', '--agent-ip', '127.0.0.1', '--port', '0',
              '--cert', str(combined_pem), '--key', str(self.key1)],
             1, 'содержит закрытый ключ'),
            # Один и тот же файл для --cert и --key
            (['--listen', '127.0.0.1', '--agent-ip', '127.0.0.1', '--port', '0',
              '--cert', str(self.cert1), '--key', str(self.cert1)],
             1, 'в разных файлах'),
            # Зашифрованный паролем ключ: мгновенный отказ без ожидания ввода пароля
            (['--listen', '127.0.0.1', '--agent-ip', '127.0.0.1', '--port', '0',
              '--cert', str(self.cert1), '--key', str(self.encrypted_key)],
             1, 'зашифрован паролем'),
            # Отсутствующий файл сертификата
            (['--listen', '127.0.0.1', '--agent-ip', '127.0.0.1', '--port', '0',
              '--cert', str(self.work / 'missing.pem'), '--key', str(self.key1)],
             1, 'не найден'),
            # Запрещённый 0.0.0.0 в --listen и --agent-ip
            (['--listen', '0.0.0.0', '--agent-ip', '127.0.0.1', '--port', '0',
              '--cert', str(self.cert1), '--key', str(self.key1)],
             2, '0.0.0.0'),
            (['--listen', '127.0.0.1', '--agent-ip', '0.0.0.0', '--port', '0',
              '--cert', str(self.cert1), '--key', str(self.key1)],
             1, '0.0.0.0'),
            # Совпадение портов --port и --upstream-port
            (['--listen', '127.0.0.1', '--agent-ip', '127.0.0.1', '--port', '8090', '--upstream-port', '8090',
              '--cert', str(self.cert1), '--key', str(self.key1)],
             1, 'должен отличаться'),
            # Совпадение --log с файлом ключа
            (['--listen', '127.0.0.1', '--agent-ip', '127.0.0.1', '--port', '0',
              '--cert', str(self.cert1), '--key', str(self.key1), '--log', str(self.key1)],
             1, 'не должен совпадать'),
            # Секрет в ошибочном аргументе CLI не выводится ни в консоль, ни в журнал
            (['--unknown-flag=' + secret_probe],
             2, 'неизвестный или лишний аргумент'),
        ]

        import io
        from contextlib import redirect_stderr, redirect_stdout
        from srv import dairyplan_proxy_cli

        key_snippet = self.key1.read_text(encoding='ascii').splitlines()[1].strip()
        for idx, (cli_args, expected_code, expected_phrase) in enumerate(cases):
            with self.subTest(expected_phrase=expected_phrase):
                args_with_log = list(cli_args)
                if '--log' not in args_with_log:
                    args_with_log.extend(['--log', str(err_log)])
                if idx in (0, len(cases) - 1):
                    full_args = [
                        sys.executable, '-I', '-B', '-X', 'utf8', str(APP / 'server.py'),
                        '--dairyplan-proxy', '--no-tray', *args_with_log,
                    ]
                    code, out, err = self.run_cmd(full_args, cwd=self.work, env=self.isolated_env(), timeout=10)
                else:
                    buf_out, buf_err = io.StringIO(), io.StringIO()
                    with redirect_stdout(buf_out), redirect_stderr(buf_err):
                        code = dairyplan_proxy_cli.run_from_server(['--no-tray', *args_with_log])
                    out, err = buf_out.getvalue(), buf_err.getvalue()
                self.assertEqual(code, expected_code, out + err)
                self.assertIn(expected_phrase, err)
                combined_output = out + err + (err_log.read_text('utf-8') if err_log.is_file() else '')
                self.assertNotIn(secret_probe, combined_output)
                self.assertNotIn(key_snippet, combined_output)

    def test_bundle_contract_and_no_console_frozen_lifecycle(self):
        # 1. Проверяем контракт включения в bundle из server.py при неизменённом build_exe.py.
        server_tree = ast.parse((APP / 'server.py').read_text(encoding='utf-8-sig'))
        imported_from_srv = {
            alias.name
            for node in ast.walk(server_tree)
            if isinstance(node, ast.ImportFrom) and node.module == 'srv'
            for alias in node.names
        }
        self.assertIn('dairyplan_proxy_cli', imported_from_srv)

        build_src = (ROOT / 'build_exe.py').read_text(encoding='utf-8-sig')
        build_tree = ast.parse(build_src)
        excluded = set()
        for node in ast.walk(build_tree):
            if isinstance(node, ast.For) and isinstance(node.iter, ast.Tuple):
                items = [
                    ast.literal_eval(el) for el in node.iter.elts
                    if isinstance(el, ast.Constant) and isinstance(el.value, str)
                ]
                if 'tkinter' in items:
                    excluded.update(items)
        self.assertIn('srv.dairyplan_proxy', excluded)
        self.assertNotIn('srv.dairyplan_proxy_cli', excluded)
        self.assertNotIn('srv.dairyplan_admin', excluded)

        cli_tree = ast.parse((APP / 'srv' / 'dairyplan_proxy_cli.py').read_text(encoding='utf-8-sig'))
        cli_imports = set()
        for node in ast.walk(cli_tree):
            if isinstance(node, ast.Import):
                cli_imports.update(a.name for a in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                mod = ('srv.' + node.module) if node.level else node.module
                cli_imports.add(mod)
        self.assertTrue(cli_imports.isdisjoint(excluded), cli_imports & excluded)

        # 2. Имитация упакованного --windowed TMR.exe без консоли (sys.frozen=True, stdout/stderr=None)
        # и с заблокированными модулями из --exclude-module build_exe.py (включая srv.dairyplan_proxy).
        exe_dir = self.work / 'frozen-app'
        exe_dir.mkdir()
        proxy_port = _free_port()
        frozen_driver = self.work / 'run_frozen_no_console.py'
        frozen_driver.write_text(
            'import os, sys\n'
            f'for m in {sorted(excluded)!r}:\n'
            '    sys.modules[m] = None\n'
            'sys.frozen = True\n'
            f'sys._MEIPASS = {str(APP)!r}\n'
            f'sys.executable = {str(exe_dir / "TMR.exe")!r}\n'
            'sys.stdout = None\n'
            'sys.stderr = None\n'
            f'sys.path.insert(0, {str(APP)!r})\n'
            'import server\n'
            'sys.argv = [\n'
            '    sys.executable, "--dairyplan-proxy", "--no-tray",\n'
            '    "--listen", "127.0.0.1", "--agent-ip", "127.0.0.1",\n'
            f'    "--port", "{proxy_port}", "--upstream-port", "65530",\n'
            f'    "--cert", {str(self.cert1)!r}, "--key", {str(self.key1)!r},\n'
            ']\n'
            'server.main()\n',
            encoding='utf-8',
        )
        default_log = exe_dir / 'dairyplan-proxy.log'
        with self.spawn_managed(
            [sys.executable, '-I', '-B', '-X', 'utf8', str(frozen_driver)],
            cwd=exe_dir, env=self.isolated_env(TMR_DATA_DIR=exe_dir / 'data'),
        ) as frozen_proc:
            _wait_until(lambda: default_log.is_file() and 'Прокси DairyPlan слушает' in default_log.read_text('utf-8'))
            self.assertFalse((exe_dir / 'data').exists(), 'В режиме без консоли папка data не должна создаваться')
            # HTTPS-рукопожатие проходит (upstream 65530 закрыт -> ожидаемо 502).
            valid_q = urllib.parse.urlencode(dict(expectedDbId='d', expectedEpoch='1', **IDENTITY))
            code_502, _, _ = self.https_raw(
                proxy_port, 'GET', f'/api/dairyplan/agent/run?{valid_q}',
                headers={'Authorization': 'Bearer ' + AGENT_TOKEN},
            )
            self.assertEqual(code_502, 502)

            stop_code, _, _ = self.run_cmd(
                [sys.executable, '-I', '-B', '-X', 'utf8', str(APP / 'server.py'),
                 '--dairyplan-proxy', '--stop', '--port', str(proxy_port), '--no-tray'],
                cwd=self.work, env=self.isolated_env(),
            )
            self.assertEqual(stop_code, 0)
            self.assertEqual(frozen_proc.wait(timeout=10), 0)
        self.assertIn('остановлен', default_log.read_text('utf-8'))

        # 3. На Windows: проверка защиты от бесконтрольного второго процесса в --onefile EXE без консоли.
        # Имитируем пару процессов с одним образом (python.exe): родитель-"bootloader" запускает дочерний
        # рабочий процесс с sys.frozen=True и sys._MEIPASS, после чего убивается ТОЛЬКО родительский PID
        # (без /T и вне Job Object родителя). Дочерний мост должен сам увидеть завершение загрузчика и выйти.
        if os.name == 'nt':
            orphan_port = _free_port()
            orphan_log = self.work / 'orphan-check.log'
            child_script = self.work / 'onefile_worker.py'
            child_script.write_text(
                'import sys\n'
                'sys.frozen = True\n'
                f'sys._MEIPASS = {str(APP)!r}\n'
                'sys.stdout = None\n'
                'sys.stderr = None\n'
                f'sys.path.insert(0, {str(APP)!r})\n'
                'from srv import dairyplan_proxy_cli\n'
                'sys.exit(dairyplan_proxy_cli.run_cli([\n'
                '    "--no-tray", "--listen", "127.0.0.1", "--agent-ip", "127.0.0.1",\n'
                f'    "--port", "{orphan_port}", "--upstream-port", "65530",\n'
                f'    "--cert", {str(self.cert1)!r}, "--key", {str(self.key1)!r},\n'
                f'    "--log", {str(orphan_log)!r},\n'
                ']))\n',
                encoding='utf-8',
            )
            pid_file = self.work / 'worker.pid'
            boot_script = self.work / 'onefile_bootloader.py'
            boot_script.write_text(
                'import pathlib, subprocess, sys, time\n'
                f'child = subprocess.Popen([sys.executable, "-I", "-B", "-X", "utf8", {str(child_script)!r}],\n'
                '                         creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))\n'
                f'pathlib.Path({str(pid_file)!r}).write_text(str(child.pid), encoding="ascii")\n'
                'child.wait()\n',
                encoding='utf-8',
            )
            boot_proc = subprocess.Popen(
                [sys.executable, '-I', '-B', '-X', 'utf8', str(boot_script)],
                cwd=self.work, env=self.isolated_env(),
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
            )
            worker_pid = None
            try:
                _wait_until(
                    lambda: pid_file.is_file() and orphan_log.is_file()
                    and 'Прокси DairyPlan слушает' in orphan_log.read_text('utf-8')
                )
                worker_pid = int(pid_file.read_text('ascii').strip())
                # Убиваем ТОЛЬКО родительский процесс boot_proc (имитация TerminateProcess на bootloader).
                boot_proc.terminate()
                boot_proc.wait(timeout=10)
                # Дочерний рабочий процесс должен сам штатно остановиться и освободить порт.
                _wait_until(lambda: 'остановлен' in orphan_log.read_text('utf-8'), timeout=8.0)

                def _port_free():
                    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
                        probe.bind(('127.0.0.1', orphan_port))
                        return True

                _wait_until(_port_free, timeout=5.0)
            finally:
                if boot_proc.poll() is None:
                    boot_proc.kill()
                    boot_proc.wait(timeout=5)
                if worker_pid is not None:
                    import ctypes
                    from ctypes import wintypes as wt
                    k32 = ctypes.WinDLL('kernel32', use_last_error=True)
                    k32.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
                    k32.OpenProcess.restype = wt.HANDLE
                    k32.WaitForSingleObject.argtypes = [wt.HANDLE, wt.DWORD]
                    k32.WaitForSingleObject.restype = wt.DWORD
                    k32.TerminateProcess.argtypes = [wt.HANDLE, wt.UINT]
                    k32.TerminateProcess.restype = wt.BOOL
                    k32.CloseHandle.argtypes = [wt.HANDLE]
                    k32.CloseHandle.restype = wt.BOOL
                    h_proc = k32.OpenProcess(0x00100001, False, worker_pid)
                    if h_proc:
                        try:
                            if k32.WaitForSingleObject(h_proc, 500) != 0:
                                k32.TerminateProcess(h_proc, 1)
                        finally:
                            k32.CloseHandle(h_proc)


if __name__ == '__main__':
    unittest.main(verbosity=2)
