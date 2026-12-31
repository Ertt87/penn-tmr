"""Два синтетических выпуска DPCAP1 в новой одноразовой папке."""

from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import threading
import time

from dairyplan_agent.journal import fingerprint
from srv import dairyplan_admin


GROUPS = ('Стенд А', 'Стенд Б')
IDENTITY = dict(sourceId='demo', sourceEpoch='local-demo', streamId='synthetic', scope='demo-hall')
INSTALLATION = 'synthetic-local-installation'
BACKGROUND_SECONDS = 3600


def tsv(*columns):
    return ('\t'.join(columns) + '\r\n').encode('ascii')


def write_json(path, value):
    with path.open('x', encoding='utf-8') as output:
        json.dump(value, output, ensure_ascii=False, indent=2)


class Sample:
    def __init__(self, folder):
        self.folder = folder
        for name in ('data', 'reports', 'evidence'):
            (folder / name).mkdir(parents=True, exist_ok=False)
        self.report = folder / 'reports' / 'Combined.tsv'
        self.report.touch(exist_ok=False)
        self.feed = folder / 'reports' / 'CheckCapture.tsv'
        self.instant = datetime.now(timezone.utc).replace(second=0, microsecond=0)
        cut = (self.instant - timedelta(hours=12)).time()
        self.day = (self.instant.date() - timedelta(days=self.instant.time() < cut)).isoformat()
        self.calendar = dict(
            version=1, **IDENTITY, **{'from': self.day}, offset='+00:00', dayStart=cut.strftime('%H:%M'),
            schedule=1, staleSeconds=7200, graceMinutes=30, toleranceG=0, allowZero=False,
            slots=[dict(id=f'demo-{i}', start=f'{self.at(minutes):%H:%M}', end=f'{self.at(minutes + 8):%H:%M}')
                   for i, minutes in enumerate((-26, -14), 1)],
            mappings=[dict(group=i, groupId=f'demo-{i}', name=name) for i, name in enumerate(GROUPS, 1)],
        )
        self.summaries = []
        self.feed.write_bytes(tsv('DPCAP1', INSTALLATION, *IDENTITY.values()))
        self.capture_record(0, b'', 'BASE', '0', self.at(-27).isoformat(), sha256(b'').hexdigest())

    def at(self, minutes):
        return self.instant + timedelta(minutes=minutes)

    def capture_record(self, index, snapshot, *columns):
        with self.feed.with_name(f'MSes-{index}.tsv').open('xb') as output:
            output.write(snapshot)
        with self.feed.open('ab') as output:
            output.write(tsv(*columns))

    def add(self, index):
        offset = 0 if index == 1 else 12
        start, end, checked = [self.at(minutes + offset) for minutes in (-24, -20, -19)]
        masses = (100, 50) if index == 1 else (120, 60)
        lines = [f'BEGIN\t{checked:%Y-%m-%d}\t{checked:%H:%M:%S}']
        for num, mass in enumerate(masses, 1):
            lines.append(f'G\t{num}\t{mass}.00\t5\t{end:%Y-%m-%d}\t{start:%H:%M:%S}\t{end:%H:%M:%S}\tkg')
        summary = (f'S\t{checked:%Y-%m-%d}\t{checked:%H:%M:%S}\t{start:%Y-%m-%d}\t'
                   f'{start:%H:%M:%S}\t{end:%H:%M:%S}\t1\t{index}\t{sum(masses)}.00\t10\t0\tkg')
        self.summaries.append(summary)
        lines.extend([*self.summaries, f'ROWS\t2\t{index}', '$', ''])
        raw = '\r\n'.join(lines).encode('ascii')
        start_byte = self.report.stat().st_size
        with self.report.open('ab') as output:
            output.write(raw)
        snapshot = ('\r\n'.join(line[2:] for line in self.summaries) + '\r\n').encode('ascii')
        self.capture_record(index, snapshot, 'CHECK', str(index), (checked + timedelta(seconds=1)).isoformat(),
                            self.day, f'demo-{index}', checked.isoformat(), '1', str(index),
                            fingerprint(self.calendar), sha256(snapshot).hexdigest(), str(start_byte),
                            str(start_byte + len(raw)), sha256(raw).hexdigest())


def setup(sample, profile, port, origin):
    from srv import db

    status, state = dairyplan_admin.call(port, None, 'state')
    if status != 200:
        raise ValueError('Не удалось запросить состояние демонстрационного приёмника.')
    file = profile / 'register.json'
    write_json(file, dict(expectedDbId=state['dbId'], expectedEpoch=state['epoch'], expectedRev=state['rev'],
                          author='Оператор стенда', reason='Синтетический календарь', confirm=True,
                          config=sample.calendar))
    status, result = dairyplan_admin.call(port, profile / 'config.json', 'config', file)
    if status != 200:
        raise ValueError(result.get('error', 'Не удалось зарегистрировать источник стенда.'))
    status, result = dairyplan_admin.call(port, None, 'state')
    if status != 200 or result.get('mode') != 'shadow':
        raise ValueError('Стенд не перешёл в режим сверки.')
    db.push([dict(id='settings', kind='settings', data=dict(groups=list(GROUPS)))] + [
        dict(id=f'demo-feed-{i}', kind='intake',
             data=dict(date=sample.day, group=group, heads=5, fed=250, dm=40, ref=0))
        for i, group in enumerate(GROUPS, 1)
    ])
    config = sample.folder / 'agent.json'
    write_json(config, dict(journal='data/agent.sqlite', evidenceDir='evidence',
                            inputs=dict(combined='reports/Combined.tsv'),
                            format=dict(encoding='utf-8', date_format='%Y-%m-%d',
                                        time_format='%H:%M:%S', decimal_mark='.'),
                            receiver=dict(url=origin, dbId=state['dbId'],
                                          epoch=state['epoch'], tokenFile='../receiver/agent.token'),
                            pollSeconds=BACKGROUND_SECONDS, timeoutSeconds=3, maxCheckDelayMinutes=60,
                            versions=[sample.calendar], capture=dict(feed='reports/CheckCapture.tsv',
                            installation=INSTALLATION, maxSealSeconds=90)))
    return config


def browser_demo(folder, url):
    names = ('Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe')
    for key in ('ProgramFiles(x86)', 'ProgramFiles', 'LOCALAPPDATA'):
        root = os.environ.get(key)
        if not root:
            continue
        for name in names:
            exe = Path(root) / name
            if exe.is_file():
                return subprocess.Popen([str(exe), f'--user-data-dir={folder / "browser"}', f'--app={url}',
                                         '--no-first-run', '--no-default-browser-check', '--disable-sync',
                                         '--disable-background-mode', '--disable-background-networking',
                                         '--disable-component-update', '--disable-quic', '--disable-extensions',
                                         '--proxy-server=http://127.0.0.1:1',
                                         '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
                                        cwd=folder, stdin=subprocess.DEVNULL,
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                        creationflags=subprocess.CREATE_NEW_PROCESS_GROUP)
    print('Откройте выведенный адрес в отдельном приватном окне браузера.', flush=True)


def stop_agent(proc):
    if proc.poll() is None:
        try:
            proc.send_signal(signal.CTRL_BREAK_EVENT)
            proc.wait(timeout=8)
        except (OSError, subprocess.TimeoutExpired):
            proc.terminate()
            proc.wait(timeout=8)


def stop_browser(proc):
    if proc is not None and proc.poll() is None:
        system = Path(os.environ['SystemRoot']) / 'System32' / 'taskkill.exe'
        subprocess.run([str(system), '/PID', str(proc.pid), '/T', '/F'],
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       timeout=10, creationflags=subprocess.CREATE_NO_WINDOW)
        proc.wait(timeout=5)


def interact(sample, port, origin, proc, root, no_browser):
    def get_state():
        return dairyplan_admin.call(port, None, 'state')[1]

    deadline = time.monotonic() + 20
    while not get_state().get('fresh'):
        if proc.poll() is not None or time.monotonic() >= deadline:
            raise ValueError(f'Агент стенда не вышел на связь. Журнал: {root / "agent-console.log"}')
        time.sleep(0.2)
    sample.add(1)
    url = f'{origin}/#/settings/integrations'
    print(f'DEMO_URL={url}\nDEMO_DAY={sample.day}', flush=True)
    print('В браузере при первом входе введите имя «Стенд». Нажмите «Запустить обмен».', flush=True)
    print('Повторите через 16 секунд для проверки пустого обмена. Затем введите N для второго выпуска.', flush=True)
    print('Q или Ctrl+C — остановить стенд.', flush=True)
    browser = None
    try:
        if not no_browser:
            try:
                browser = browser_demo(root, url)
            except OSError:
                print('Браузер не открылся. Используйте адрес выше в отдельном приватном окне.', flush=True)
        controls(sample, get_state)
    finally:
        try:
            stop_browser(browser)
        except (OSError, subprocess.TimeoutExpired):
            print('Закройте отдельное окно браузера стенда.', flush=True)


def controls(sample, get_state):
    added = False
    for line in sys.stdin:
        choice = line.strip().lower()
        if choice == 'q':
            return
        if choice == 'n' and not added:
            state = get_state()
            if state.get('contiguousSeq', 0) < 2:
                print('Сначала дождитесь доставки первого выпуска кнопкой в браузере.', flush=True)
                continue
            sample.add(2)
            added = True
            print('Второй выпуск готов. Через 16 секунд после окончания предыдущего обмена нажмите кнопку.', flush=True)
        elif choice == 'n':
            print('Второй выпуск уже создан.', flush=True)
        else:
            print('Введите N для второго выпуска или Q для выхода.', flush=True)


def run_demo(receiver, no_browser):
    agent = Path(sys.executable).resolve().parents[1] / '02-agent' / 'DairyPlanAgent.exe'
    if not agent.is_file():
        raise ValueError('Для стенда распакуйте ZIP целиком вместе с папкой 02-agent.')
    root = Path(tempfile.mkdtemp(prefix='DairyPlan-Pilot-Demo-')).resolve()
    print(f'DEMO_DIR={root}', flush=True)
    profile = root / 'receiver'
    dairyplan_admin.initialize(profile)
    sample = Sample(root / 'agent')
    with receiver(profile, None) as httpd:
        host, port = httpd.server_address
        origin = f'http://{host}:{port}'
        server = threading.Thread(target=httpd.serve_forever, daemon=True)
        server.start()
        try:
            config = setup(sample, profile, port, origin)
            with (root / 'agent-console.log').open('xb') as log:
                command = [str(agent), '--config', str(config)]
                result = subprocess.run([*command, 'capture-admit', '--pilot', 'Изолированная демонстрация'],
                                        cwd=root, stdin=subprocess.DEVNULL, stdout=log, stderr=log, timeout=20)
                if result.returncode:
                    raise ValueError(f'Агент стенда не закрепил начальную границу. Журнал: {log.name}')
                proc = subprocess.Popen([*command, 'run'], cwd=root,
                                        stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                        creationflags=subprocess.CREATE_NEW_PROCESS_GROUP)
                try:
                    interact(sample, port, origin, proc, root, no_browser)
                finally:
                    stop_agent(proc)
        finally:
            httpd.shutdown()
            server.join()
