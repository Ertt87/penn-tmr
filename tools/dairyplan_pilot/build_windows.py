"""Создаёт новый Windows ZIP пилота из снимка исходников в BB_THREAD_STORAGE."""

import argparse
from datetime import datetime, timezone
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
from zipfile import ZIP_DEFLATED, ZipFile


ROOT = Path(__file__).resolve().parents[2]
TOOLS = Path('tools/dairyplan_pilot')
DOCS = ('dairyplan-agent.md', 'dairyplan-protocol.md', 'dairyplan-source.md', 'dairyplan-acceptance.md',
        'dairyplan-xlsx.md')
TOOL_FILES = ('receiver.py', 'agent_entry.py', 'demo.py', 'build_windows.py',
              'setup_entry.py', 'setup_core.py',
              'Start-Demo.cmd', 'agent.example.json', 'agent-observer.example.json', 'calendar.example.json',
              'New-PilotTls.ps1', 'THIRD-PARTY.txt')
PINNED = {'pyinstaller': '6.22.3', 'pyinstaller-hooks-contrib': '2026.11', 'openpyxl': '3.1.5',
          'et_xmlfile': '2.0.0'}
TEMPLATES = {
    'Combined.rfa': '13734479ab88b8341b6b9d8861aa47928d23d0885f63af50d9575ba1141e0a3a',
    'Groups.rfa': '9636093928196b2bc9ef4db84101315eaf3b5a5342d82e89924a896b40259616',
    'MSes.rfa': '219b55b6517956c878f5ab69d56a40a360c8ea395e18998f3ac4efb1185e4561',
    'CombinedCompact.rfa': 'de2a1ca22876c7ea1b6ec2c7b793844d0bcb7eab29a1e453b70da3fad8180199',
    'GroupsCompact.rfa': '8e4cf04257df75aa2c0ac1ee52868715803db46eca72c8b6e539acd083f0dc74',
    'MSesCompact.rfa': '3f8923d7991be4dadedf4f3952e55bff410cb8688c03ed677cacd4de053fd3ce',
}


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def inputs():
    paths = [Path('app/build_journal.py'), Path('docs/dairyplan-pilot.md')]
    paths.extend(Path('docs', name) for name in DOCS)
    paths.extend(TOOLS / name for name in TOOL_FILES)
    paths.extend(Path('dairyplan_agent/templates', name) for name in TEMPLATES)
    for folder, pattern in (('app/srv', '*.py'), ('app/static', '*'), ('app/vendor/xlsxwriter', '*.py'),
                            ('dairyplan_agent', '*.py')):
        paths.extend(p.relative_to(ROOT) for p in (ROOT / folder).glob(pattern)
                     if p.is_file() and (folder != 'app/static' or p.suffix in {'.js', '.css', '.html', '.json'}))
    return sorted(paths)


def verification_inputs():
    folders = (ROOT / 'dairyplan_agent/tests', ROOT / 'app/tests')
    paths = [Path('dairyplan_agent/config.example.json')]
    paths.extend(p.relative_to(ROOT) for p in (ROOT / TOOLS).glob('test_setup*.py'))
    paths.extend(p.relative_to(ROOT) for folder in folders for p in folder.rglob('*')
                 if p.is_file() and p.suffix in {'.py', '.js', '.cjs', '.tsv', '.json'})
    return sorted(paths)


def verify_current(manifest, verification):
    expected = {**manifest, **verification}
    current = {path.as_posix() for path in (*inputs(), *verification_inputs())}
    changed = current.symmetric_difference(expected)
    changed.update(key for key in current.intersection(expected)
                   if not (ROOT / key).is_file() or digest(ROOT / key) != expected[key])
    if changed:
        raise ValueError('Нужен новый снимок. Изменились исходники: ' + ', '.join(sorted(changed)))


def copy_snapshot(snapshot):
    manifest = {}
    verification = {}
    runtime_inputs = set(inputs())
    for relative in sorted(runtime_inputs | set(verification_inputs())):
        src = ROOT / relative
        if not src.resolve().is_relative_to(ROOT) or src.is_symlink():
            raise ValueError(f'Исходный файл вне проекта: {relative}')
        dest = snapshot / relative
        dest.parent.mkdir(parents=True, exist_ok=True)
        body = src.read_bytes()
        original_hash = hashlib.sha256(body).hexdigest()
        inventory = manifest if relative in runtime_inputs else verification
        inventory[relative.as_posix()] = original_hash
        if relative.parent == Path('dairyplan_agent/templates') and original_hash != TEMPLATES[relative.name]:
            raise ValueError(f'Изменился сверенный шаблон DPList: {relative.name}')
        if relative in (Path('app/srv/state.py'), Path('app/static/views-settings.js')):
            body = body.replace(b'https://farm.gstar.su', b'https://kepler.example.invalid')
        dest.write_bytes(body)
    verify_current(manifest, verification)
    return manifest, verification


def bundle(work, snapshot, name, folder, options, entry, *, setup=False):
    env = {k: v for k, v in os.environ.items()
           if not k.upper().startswith(('PYTHON', 'PYINSTALLER', 'TCL_', 'TK_'))}
    temp = work / 'temp'
    temp.mkdir(exist_ok=True)
    env.update(PYINSTALLER_CONFIG_DIR=str(work / 'cache'), PYTHONDONTWRITEBYTECODE='1', PYTHONNOUSERSITE='1',
               PYTHONUSERBASE=str(work / 'python-user'), TEMP=str(temp), TMP=str(temp))
    layout = ['--onefile', '--windowed'] if setup else ['--onedir', '--console']
    command = [sys.executable, '-I', '-B', '-m', 'PyInstaller', '--noconfirm', '--clean', *layout,
               '--noupx', '--name', name, '--distpath', str(work / 'frozen'),
               '--workpath', str(work / 'build'), '--specpath', str(work), '--paths', str(snapshot)]
    command.extend(options)
    command.append(str(snapshot / TOOLS / entry))
    with (work / f'{name}-build.log').open('xb') as log:
        result = subprocess.run(command, cwd=snapshot, env=env, stdout=log, stderr=subprocess.STDOUT)
    if result.returncode:
        raise RuntimeError(f'PyInstaller завершился с кодом {result.returncode}. Журнал: {log.name}')
    if setup:
        (work / 'frozen' / f'{name}.exe').rename(folder / f'{name}.exe')
    else:
        (work / 'frozen' / name).rename(folder)


def write_documents(snapshot, package_dir):
    replacements = {
        'dairyplan-pilot.md': {
            **{f']({name}': f'](docs/{name}' for name in DOCS},
            '](../tools/dairyplan_pilot/agent.example.json)': '](02-agent/agent.example.json)',
            '](../tools/dairyplan_pilot/agent-observer.example.json)': '](02-agent/agent-observer.example.json)',
            '](../tools/dairyplan_pilot/calendar.example.json)': '](01-receiver/calendar.example.json)',
        },
        'dairyplan-acceptance.md': {
            '[наблюдатель агента](../dairyplan_agent/observer.py)': 'наблюдатель агента (`observer.py`)',
            '[Модуль чтения журнала](../dairyplan_agent/native.py)': 'Модуль чтения журнала (`native.py`)',
            '[Читатель ленты](../dairyplan_agent/capture.py)': 'Читатель ленты (`capture.py`)',
            '](../dairyplan_agent/config.example.json)': '](../02-agent/agent.example.json)',
            '](dairyplan-pilot.md#receiver-pilot)': '](../START-RU.md#receiver-pilot)',
        },
        'dairyplan-agent.md': {
            '](../tools/dairyplan_pilot/agent.example.json)': '](../02-agent/agent.example.json)',
            '](dairyplan-pilot.md#receiver-pilot)': '](../START-RU.md#receiver-pilot)',
        },
        'dairyplan-source.md': {
            f'](../dairyplan_agent/templates/{name})': f'](../02-agent/templates/{name})'
            for name in TEMPLATES if name.endswith('Compact.rfa')
        } | {'](../dairyplan_agent/templates)': '](../02-agent/templates)'},
    }
    (package_dir / 'docs').mkdir(exist_ok=True)
    for name in ('dairyplan-pilot.md', *DOCS):
        body = (snapshot / 'docs' / name).read_bytes()
        for source, target in replacements.get(name, {}).items():
            source = source.encode('utf-8')
            if source not in body:
                raise ValueError(f'Не найдена ссылка для упаковки {name}: {source.decode("utf-8")}')
            body = body.replace(source, target.encode('utf-8'))
        destination = 'START-RU.md' if name == 'dairyplan-pilot.md' else f'docs/{name}'
        (package_dir / destination).write_bytes(body)


def package(work, snapshot, manifest, verification):
    app = snapshot / 'app'
    package_dir = work / 'package'
    package_dir.mkdir()
    receiver = package_dir / '01-receiver'
    agent = package_dir / '02-agent'
    bundle(work, snapshot, 'TMR-Pilot', receiver,
           ['--paths', str(app), '--paths', str(app / 'vendor'), '--add-data', f'{app / "static"}{os.pathsep}static',
            '--hidden-import', 'build_journal', '--collect-submodules', 'xlsxwriter',
            '--collect-submodules', 'openpyxl', '--hidden-import', 'et_xmlfile',
            '--exclude-module', 'numpy', '--exclude-module', 'pandas', '--exclude-module', 'PIL'], 'receiver.py')
    bundle(work, snapshot, 'DairyPlanAgent', agent,
           ['--hidden-import', 'encodings.cp1251', '--hidden-import', 'encodings.cp1252',
            '--hidden-import', 'ctypes.wintypes'], 'agent_entry.py')
    bundle(work, snapshot, 'DairyPlanSetup', agent,
           ['--hidden-import', 'encodings.cp1251', '--hidden-import', 'encodings.cp1252',
            '--hidden-import', 'ctypes.wintypes'], 'setup_entry.py', setup=True)
    for name in ('agent.example.json', 'agent-observer.example.json'):
        shutil.copyfile(snapshot / TOOLS / name, agent / name)
    shutil.copyfile(snapshot / TOOLS / 'calendar.example.json', receiver / 'calendar.example.json')
    shutil.copyfile(snapshot / TOOLS / 'New-PilotTls.ps1', receiver / 'New-PilotTls.ps1')
    shutil.copyfile(snapshot / TOOLS / 'Start-Demo.cmd', package_dir / 'Start-Demo.cmd')
    (agent / 'templates').mkdir()
    for name in TEMPLATES:
        shutil.copyfile(snapshot / 'dairyplan_agent/templates' / name, agent / 'templates' / name)
    write_documents(snapshot, package_dir)

    licenses = package_dir / 'licenses'
    licenses.mkdir()
    shutil.copyfile(Path(sys.base_prefix) / 'LICENSE.txt', licenses / 'Python.txt')
    shutil.copyfile(Path(sys.base_prefix) / 'tcl' / 'tk8.6' / 'license.terms', licenses / 'Tcl-Tk.txt')
    shutil.copyfile(snapshot / TOOLS / 'THIRD-PARTY.txt', licenses / 'THIRD-PARTY.txt')
    etree_source = importlib.metadata.distribution('et_xmlfile').locate_file('et_xmlfile/incremental_tree.py')
    notice = []
    for line in etree_source.read_text(encoding='utf-8').splitlines():
        if line and not line.startswith('#'):
            break
        notice.append(line.removeprefix('#').removeprefix(' '))
    (licenses / 'et_xmlfile-ElementTree.txt').write_text('\n'.join(notice) + '\n', encoding='utf-8')
    for project in ('pyinstaller', 'openpyxl', 'et_xmlfile'):
        dist = importlib.metadata.distribution(project)
        for entry in dist.files or ():
            if '.dist-info/' in entry.as_posix() and (entry.name.upper().startswith(('LICEN', 'COPYING'))):
                shutil.copyfile(entry.locate(), licenses / f'{project}-{entry.name}')
    metadata = dict(pilot='DairyPlan Windows x64 · shadow', python=platform.python_version(),
                    architecture=platform.machine(), dependencies={name: importlib.metadata.version(name)
                    for name in (*PINNED, 'altgraph', 'packaging', 'pefile', 'pywin32-ctypes', 'setuptools')},
                    sourceSHA256=manifest,
                    verificationSourceSHA256=verification,
                    preparedSourceSHA256={key: digest(snapshot / key) for key in manifest},
                    packageChanges=['Замена значения Kepler по умолчанию на адрес example.invalid в снимке.'])
    (package_dir / 'BUILD.json').write_text(json.dumps(metadata, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    checksums = [f'{digest(path)}  {path.relative_to(package_dir).as_posix()}'
                 for path in sorted(package_dir.rglob('*')) if path.is_file()]
    (package_dir / 'SHA256SUMS.txt').write_text('\n'.join(checksums) + '\n', encoding='utf-8')
    return package_dir


def archive_package(work, package_dir, zip_name):
    archive = work / zip_name
    with ZipFile(archive, 'x', compression=ZIP_DEFLATED) as output:
        for path in sorted(package_dir.rglob('*')):
            if path.is_file():
                output.write(path, path.relative_to(package_dir).as_posix())
    (work / (zip_name + '.sha256')).write_text(f'{digest(archive)}  {archive.name}\n', encoding='ascii')
    return archive


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--tag', default=datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%SZ'))
    parser.add_argument('--stage-only', action='store_true', help='собрать папку для проверки без ZIP')
    args = parser.parse_args()
    if os.name != 'nt' or platform.machine() != 'AMD64' or not os.environ.get('BB_THREAD_STORAGE'):
        parser.error('Требуются Windows x64 и переменная BB_THREAD_STORAGE.')
    if not args.tag.isascii() or not args.tag.replace('-', '').replace('_', '').isalnum():
        parser.error('Метка допускает латиницу, цифры, дефис и подчёркивание.')
    for name, version in PINNED.items():
        if importlib.metadata.version(name) != version:
            parser.error(f'Используйте сборочное окружение с {name}=={version}.')
    work = Path(os.environ['BB_THREAD_STORAGE']).resolve(strict=True) / ('dairyplan-pilot-' + args.tag)
    work.mkdir(exist_ok=False)
    snapshot = work / 'snapshot'
    manifest, verification = copy_snapshot(snapshot)
    print(f'Снимок Windows-пилота: {snapshot}', flush=True)
    package_dir = package(work, snapshot, manifest, verification)
    if args.stage_only:
        print(f'Папка для проверки: {package_dir}', flush=True)
        return
    verify_current(manifest, verification)
    output = archive_package(work, package_dir, f'DairyPlan-Pilot-Windows-x64-{args.tag}.zip')
    print(f'{output}\nSHA-256 {digest(output)}', flush=True)


if __name__ == '__main__':
    main()
