"""Контракт /days и /state пилота и штатного HTTP-обработчика на временном профиле."""
from contextlib import contextmanager
import http.client
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest


@contextmanager
def serve(server):
    thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
    thread.start()
    try:
        yield
    finally:
        server.shutdown()
        thread.join()


def read(port, method):
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=5)
    try:
        conn.request('GET', '/api/dairyplan/' + method)
        response = conn.getresponse()
        if response.status != 200:
            raise AssertionError((method, response.status))
        return json.loads(response.read())
    finally:
        conn.close()


class PilotApi(unittest.TestCase):
    def test_shadow_only(self):
        # Настройки и каталог базы выбираются при импорте srv.state.
        # Отдельный процесс не оставляет их другим тестам.
        subprocess.run([sys.executable, '-I', '-B', '-X', 'utf8', str(Path(__file__).resolve()),
                        '--probe'], timeout=30, check=True)

    def probe(self, temp):
        root = Path(__file__).resolve().parents[2]
        sys.path[:0] = [str(root / part) for part in ('app', 'app/vendor', 'tools/dairyplan_pilot', '.')]
        from srv import dairyplan_admin
        import receiver
        profile = Path(temp).resolve() / 'Профиль 1'
        dairyplan_admin.initialize(profile)
        with receiver.receiver(profile, 0) as pilot, serve(pilot):
            for method in ('state', 'days'):
                result = read(pilot.server_port, method)
                self.assertIs(result['shadowOnly'], True)
                self.assertIs(result['allowLive'], False)

        from srv import state
        from srv.http_api import Handler, Server
        with Server(('127.0.0.1', 0), Handler) as normal, serve(normal):
            state.NET_INFO['port'] = normal.server_port
            for method in ('state', 'days'):
                result = read(normal.server_port, method)
                self.assertNotIn('shadowOnly', result)
                self.assertIs(result['allowLive'], False)

        config = profile / 'config.json'
        data = json.loads(config.read_text(encoding='utf-8'))
        data['dairyplan']['allowLive'] = True
        config.write_text(json.dumps(data), encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'allowLive: false'):
            receiver.read_profile(profile)


if __name__ == '__main__':
    if sys.argv[1:] == ['--probe']:
        with tempfile.TemporaryDirectory(prefix='Приёмник для сверки ') as temp:
            PilotApi().probe(temp)
    else:
        unittest.main()

