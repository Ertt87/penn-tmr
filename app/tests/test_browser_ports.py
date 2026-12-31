"""Локальные проверки выбора порта. TMR_PORT_TEST_PACKAGE включает проверку EXE."""

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
from queue import Empty, Queue
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, build_opener

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from srv import browser_ports as ports


CHROMIUM_ERRORS = (6000, 6667)
OPENER = build_opener(ProxyHandler({}))
PACKAGE = os.environ.get('TMR_PORT_TEST_PACKAGE')
CHROME = os.environ.get('TMR_PORT_TEST_CHROME')


class OtherHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'other service')

    def log_message(self, *args):
        pass


class TestServer(ThreadingHTTPServer):
    allow_reuse_address = False


def open_server(port=None, factory=TestServer):
    return ports.open_browser_server(factory, OtherHandler, ports.LOOPBACK, port)


@contextmanager
def other_service():
    with open_server() as server:
        worker = threading.Thread(target=server.serve_forever)
        worker.start()
        try:
            yield server.server_port
        finally:
            server.shutdown()
            worker.join(timeout=5)


def read_url(url):
    with OPENER.open(url, timeout=5) as response:
        return response.read()


class BrowserPortsTest(unittest.TestCase):
    def test_skips_blocked_candidates_retries_busy_and_keeps_other_service(self):
        with other_service() as busy:
            with open_server() as reserve:
                free = reserve.server_port
            other_url = f'http://127.0.0.1:{busy}/'
            factory = Mock(side_effect=TestServer)
            with patch.object(ports.random, 'sample', return_value=[*CHROMIUM_ERRORS, busy, free]):
                with open_server(factory=factory) as server:
                    self.assertEqual(server.server_address, (ports.LOOPBACK, free))
                    self.assertEqual(read_url(other_url), b'other service')
            self.assertEqual([c.args[0][1] for c in factory.call_args_list], [busy, free])
            with self.assertRaises(OSError):
                socket.create_connection((ports.LOOPBACK, free), timeout=2)
            self.assertEqual(read_url(other_url), b'other service')

    def test_refuses_unexpected_bound_address_before_listening(self):
        with open_server() as first, open_server() as second:
            candidates = [first.server_port, second.server_port]
        for blocked in CHROMIUM_ERRORS:
            unsafe = Mock(server_address=(ports.LOOPBACK, blocked))
            def factory(address, handler, **kwargs):
                if address[1] == candidates[0]:
                    return unsafe
                return TestServer(address, handler, **kwargs)

            with patch.object(ports.random, 'sample', return_value=candidates):
                with open_server(factory=factory) as server:
                    self.assertEqual(server.server_address, (ports.LOOPBACK, candidates[1]))
            unsafe.server_close.assert_called_once_with()
            unsafe.server_activate.assert_not_called()

    def test_exhaustion_stops_and_keeps_other_service(self):
        with other_service() as busy:
            factory = Mock(side_effect=TestServer)
            with patch.object(ports.random, 'sample', return_value=[busy] * ports.MAX_DYNAMIC_ATTEMPTS):
                with self.assertRaisesRegex(ValueError, '32 попыток'):
                    open_server(factory=factory)
            self.assertEqual(factory.call_count, ports.MAX_DYNAMIC_ATTEMPTS)
            self.assertEqual(read_url(f'http://127.0.0.1:{busy}/'), b'other service')

    def test_explicit_invalid_or_busy_port_does_not_fall_back(self):
        with other_service() as busy, patch.object(ports.random, 'sample') as sample:
            for blocked in CHROMIUM_ERRORS:
                with self.assertRaisesRegex(ValueError, f'Браузер блокирует HTTP на порту {blocked}'):
                    open_server(blocked)
            for invalid in (0, -1, 65536):
                with self.assertRaisesRegex(ValueError, 'от 1 до 65535'):
                    open_server(invalid)
            with self.assertRaisesRegex(ValueError, f'{busy}.*Порт занят или недоступен'):
                open_server(busy)
            sample.assert_not_called()
            self.assertEqual(read_url(f'http://127.0.0.1:{busy}/'), b'other service')

    def test_real_automatic_choices_stay_in_high_range(self):
        for _ in range(64):
            with open_server() as server:
                host, port = server.server_address
                self.assertEqual(host, ports.LOOPBACK)
                self.assertIn(port, ports.DYNAMIC_PORTS)
                self.assertNotIn(port, ports.BLOCKED_PORTS)

    def test_serve_zero_reports_listening_port(self):
        root = Path(__file__).resolve().parents[2]
        receiver = root / 'tools' / 'dairyplan_pilot' / 'receiver.py'
        env = {key: value for key, value in os.environ.items() if not key.upper().startswith('TMR_')}
        env['PYTHONPATH'] = os.pathsep.join(str(root / part) for part in ('app', 'app/vendor', '.'))
        with tempfile.TemporaryDirectory(prefix='pilot-port-') as temp, other_service() as busy:
            profile = str(Path(temp) / 'receiver')
            command = [sys.executable, '-B', '-s', str(receiver)]
            created = subprocess.run([*command, 'admin', 'init', profile], cwd=temp, env=env,
                                     capture_output=True, encoding='utf-8', timeout=15)
            self.assertEqual(created.returncode, 0, created.stderr)
            other_url = f'http://127.0.0.1:{busy}/'
            self.assertEqual(read_url(other_url), b'other service')
            with subprocess.Popen([*command, 'serve', '--profile', profile, '--port', '0'],
                                  cwd=temp, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                  stderr=subprocess.STDOUT, encoding='utf-8') as proc:
                lines = Queue()
                reader = threading.Thread(target=lambda: lines.put(proc.stdout.readline().strip()), daemon=True)
                reader.start()
                try:
                    try:
                        startup = lines.get(timeout=15)
                    except Empty:
                        self.fail('Приёмник не вывел адрес запуска.')
                    self.assertRegex(startup, r'http://127\.0\.0\.1:[1-9][0-9]*/$')
                    url = startup.split()[-1]
                    port = urlsplit(url).port
                    self.assertIn(port, ports.DYNAMIC_PORTS)
                    self.assertNotIn(port, ports.BLOCKED_PORTS)
                    self.assertNotEqual(port, busy)
                    for query in ('', '?refresh=0', '?refresh=1', '', '?refresh=1'):
                        info = json.loads(read_url(url + 'api/info' + query))
                        self.assertEqual((info['port'], info['addrs'], info['vpn'], info['pilotReceiver']),
                                         (port, [], False, True))
                    self.assertEqual(read_url(other_url), b'other service')
                finally:
                    if proc.poll() is None:
                        proc.terminate()
                    proc.wait(timeout=5)
                    reader.join(timeout=5)
            self.assertEqual(read_url(other_url), b'other service')


@unittest.skipUnless(os.name == 'nt' and PACKAGE, 'нужен временный Windows-комплект TMR_PORT_TEST_PACKAGE')
class WindowsPilotPortsTest(unittest.TestCase):
    def setUp(self):
        self.package = Path(PACKAGE).resolve(strict=True)
        self.stand = Path(tempfile.mkdtemp(prefix='Стенд портов ', dir=os.environ['BB_THREAD_STORAGE']))
        self.tmr = self.package / '01-receiver' / 'TMR-Pilot.exe'
        root = Path(os.environ['SystemRoot'])
        self.env = {name: str(self.stand) for name in ('TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA')}
        self.env.update(SystemRoot=str(root), WINDIR=str(root), PATH=f'{root / "System32"};{root}',
                        COMSPEC=str(root / 'System32' / 'cmd.exe'), TMR_QUIET='1')

    def run_receiver(self, *args):
        return subprocess.run([self.tmr, *args], cwd=self.stand, env=self.env, capture_output=True,
                              encoding='utf-8', timeout=20)

    def test_exe_rejects_blocked_and_busy_without_replacing_address(self):
        profile = self.stand / 'Профиль приёмника'
        created = self.run_receiver('admin', 'init', profile)
        self.assertEqual(created.returncode, 0, created.stderr)
        with other_service() as busy:
            for port, message in [(6000, 'Браузер блокирует HTTP'), (6667, 'Браузер блокирует HTTP'),
                                  (busy, 'Порт занят')]:
                result = self.run_receiver('serve', '--profile', profile, '--port', str(port))
                self.assertEqual(result.returncode, 1 if port == busy else 2, result.stderr)
                self.assertIn(str(port), result.stderr)
                self.assertIn(message, result.stderr)
                self.assertNotIn('http://', result.stdout)
                self.assertEqual(read_url(f'http://127.0.0.1:{busy}/'), b'other service')

    def test_demo_url_agent_and_q_then_restart(self):
        first = self.demo_once()
        second = self.demo_once()
        self.assertNotEqual(first, second)

    @unittest.skipUnless(CHROME, 'укажите TMR_PORT_TEST_CHROME для запуска Chrome')
    def test_chrome_loads_demo_directly(self):
        self.demo_once(try_chrome=True)

    def demo_once(self, *, try_chrome=False):
        starter = self.package / 'Start-Demo.cmd'
        args = f'"{self.env["COMSPEC"]}" /d /s /c ""{starter}""'
        proc = subprocess.Popen(args, cwd=self.stand, env=self.env, stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, encoding='utf-8')
        lines = Queue()

        def read_lines():
            for line in proc.stdout:
                lines.put(line.strip())
            lines.put(None)

        reader = threading.Thread(target=read_lines, daemon=True)
        reader.start()
        demo = {}
        try:
            deadline = time.monotonic() + 40
            while 'DEMO_DAY' not in demo:
                try:
                    line = lines.get(timeout=max(0, deadline - time.monotonic()))
                except Empty:
                    self.fail(f'Время запуска демо истекло. Каталог: {self.stand}')
                self.assertIsNotNone(line, f'Демо завершилось при запуске. Каталог: {self.stand}')
                print(line, flush=True)
                if line.startswith('DEMO_'):
                    name, value = line.split('=', 1)
                    demo[name] = value
            directory = Path(demo['DEMO_DIR'])
            self.assertEqual(directory.parent, self.stand)
            url = urlsplit(demo['DEMO_URL'])
            self.assertEqual((url.scheme, url.hostname, url.fragment), ('http', ports.LOOPBACK, '/settings/integrations'))
            self.assertIn(url.port, ports.DYNAMIC_PORTS)
            origin = f'{url.scheme}://{url.netloc}'
            cfg = json.loads((directory / 'agent' / 'agent.json').read_text(encoding='utf-8'))['receiver']
            info = json.loads(read_url(origin + '/api/info'))
            state = json.loads(read_url(origin + '/api/dairyplan/state'))
            self.assertEqual((cfg['url'], cfg['dbId'], cfg['epoch']), (origin, info['dbId'], info['epoch']))
            self.assertEqual((info['port'], info['addrs'], state['fresh']), (url.port, [], True))
            print(f'API и агент подтверждены, порт {url.port}', flush=True)
            if try_chrome:
                self.open_chrome(demo['DEMO_URL'])
            proc.stdin.write('Q\n')
            proc.stdin.flush()
            self.assertEqual(proc.wait(timeout=25), 0)
            with self.assertRaises(OSError):
                socket.create_connection((ports.LOOPBACK, url.port), timeout=2)
            print(f'Q завершил демо, порт {url.port} закрыт', flush=True)
            return directory
        finally:
            if proc.poll() is None:
                try:
                    proc.stdin.write('Q\n')
                    proc.stdin.flush()
                    proc.wait(timeout=25)
                except (OSError, subprocess.TimeoutExpired):
                    subprocess.run([Path(self.env['SystemRoot']) / 'System32' / 'taskkill.exe',
                                    '/PID', str(proc.pid), '/T', '/F'], env=self.env, timeout=10, capture_output=True)
                    proc.wait(timeout=5)
            reader.join(timeout=5)
            proc.stdin.close()
            proc.stdout.close()

    def open_chrome(self, url):
        chrome = Path(CHROME).resolve(strict=True)
        # Любые фоновые HTTP-запросы браузера получают локальный ответ без выхода в сеть.
        with other_service() as local_stub:
            result = subprocess.run([chrome, '--headless', '--dump-dom', '--no-first-run', '--disable-sync',
                                     '--disable-background-networking', '--disable-component-update',
                                     '--disable-extensions', '--disable-quic', '--no-default-browser-check',
                                     '--disable-gpu',
                                     f'--user-data-dir={self.stand / "Профиль Chrome"}',
                                     f'--proxy-server=http://127.0.0.1:{local_stub}',
                                     '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', url],
                                    cwd=self.stand, env=self.env, capture_output=True, timeout=35)
        self.assertEqual(result.returncode, 0, result.stderr.decode('utf-8', errors='replace'))
        self.assertNotIn(b'ERR_UNSAFE_PORT', result.stdout)
        self.assertIn('<title>Анализ кормления</title>'.encode(), result.stdout)
        print(f'Chrome загрузил {url} напрямую', flush=True)


if __name__ == '__main__':
    unittest.main(verbosity=2)
