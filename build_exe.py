# -*- coding: utf-8 -*-
"""Сборка автономного .exe (вариант B) через PyInstaller в изолированном venv."""
import ast
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.abspath(__file__))
APP_DIR = os.path.join(ROOT, 'app')
DIST_DIR = os.path.join(ROOT, 'dist')
VENV_DIR = os.path.join(tempfile.gettempdir(), 'tmr-build-venv')
PYINSTALLER_SPEC = 'pyinstaller==6.22.3'
OPENPYXL_SPEC = 'openpyxl==3.1.5'


def venv_python():
    return os.path.join(VENV_DIR, 'Scripts', 'python.exe') if os.name == 'nt' else os.path.join(VENV_DIR, 'bin', 'python')


def ensure_venv():
    py = venv_python()
    if not os.path.exists(py):
        print('Создаю сборочное окружение:', VENV_DIR, flush=True)
        subprocess.check_call([sys.executable, '-m', 'venv', VENV_DIR])
    # Чистка Temp удаляет часть файлов окружения, а «import PyInstaller» при этом проходит — проверяем глубже.
    if subprocess.run([py, '-c', 'import pip.__main__'], capture_output=True).returncode != 0:
        print('Сборочное окружение повреждено, создаю заново:', VENV_DIR, flush=True)
        subprocess.check_call([sys.executable, '-m', 'venv', '--clear', VENV_DIR])
    check = subprocess.run([py, '-c', 'import PyInstaller.__main__, PyInstaller.building.build_main, openpyxl'], capture_output=True)
    if check.returncode != 0:
        print('Устанавливаю %s и %s в сборочное окружение…' % (PYINSTALLER_SPEC, OPENPYXL_SPEC), flush=True)
        subprocess.check_call([py, '-m', 'pip', 'install', '--upgrade', 'pip'])
        subprocess.check_call([py, '-m', 'pip', 'install', PYINSTALLER_SPEC, OPENPYXL_SPEC])
    return py


def write_windows_version(work_dir):
    # Версию берём из исходника, не загружая конфигурацию сервера при сборке.
    source = Path(APP_DIR, 'srv', 'state.py').read_text(encoding='utf-8-sig')
    version = None
    for statement in ast.parse(source).body:
        if isinstance(statement, ast.Assign) and any(
            isinstance(target, ast.Name) and target.id == 'VERSION' for target in statement.targets
        ):
            version = ast.literal_eval(statement.value)
            break
    if not isinstance(version, str) or not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', version):
        raise ValueError('Не найдена версия TMR в app/srv/state.py')
    version_tuple = (*map(int, version.split('.')), 0)
    if any(part > 65535 for part in version_tuple):
        raise ValueError('Компонент версии TMR превышает предел ресурса Windows')
    path = Path(work_dir, 'version.txt')
    path.write_text(f'''VSVersionInfo(
  ffi=FixedFileInfo(filevers={version_tuple}, prodvers={version_tuple}, OS=0x40004, fileType=1),
  kids=[
    StringFileInfo([StringTable('041904b0', [
      StringStruct('FileDescription', 'Анализ кормления'),
      StringStruct('FileVersion', {version!r}),
      StringStruct('InternalName', 'TMR'),
      StringStruct('OriginalFilename', 'TMR.exe'),
      StringStruct('ProductName', 'Анализ кормления'),
      StringStruct('ProductVersion', {version!r})
    ])]),
    VarFileInfo([VarStruct('Translation', [0x0419, 1200])])
  ]
)
''', encoding='utf-8')
    return str(path)


def main():
    py = ensure_venv()
    work_dir = tempfile.mkdtemp(prefix='tmr-pyinstaller-')
    try:
        sep = ';' if os.name == 'nt' else ':'
        cmd = [
            py, '-m', 'PyInstaller',
            '--noconfirm',
            '--clean',
            '--onefile',
            '--windowed',
            '--noupx',
            '--icon', os.path.join(APP_DIR, 'tmr.ico'),
            '--name', 'TMR',
            '--distpath', DIST_DIR,
            '--workpath', os.path.join(work_dir, 'build'),
            '--specpath', work_dir,
            '--paths', APP_DIR,
            '--paths', ROOT,
            '--paths', os.path.join(APP_DIR, 'vendor'),
            '--add-data', os.path.join(APP_DIR, 'static') + sep + 'static',
            '--hidden-import', 'build_journal',
            '--hidden-import', 'tray',
            '--collect-submodules', 'srv',
            '--collect-submodules', 'xlsxwriter',
            '--hidden-import', 'openpyxl',
            '--collect-submodules', 'openpyxl',
            '--hidden-import', 'et_xmlfile',
        ]
        if os.name == 'nt':
            cmd.extend(['--version-file', write_windows_version(work_dir)])
        for mod in (
            'tkinter', 'unittest', 'pydoc', 'test', 'idlelib', 'turtledemo', 'numpy', 'pandas', 'PIL',
            'srv.pilot_xlsx', 'srv.dairyplan_proxy',
        ):
            cmd.extend(['--exclude-module', mod])
        cmd.append(os.path.join(APP_DIR, 'server.py'))
        print('Собираю TMR.exe…', flush=True)
        subprocess.check_call(cmd, cwd=ROOT)
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)
    out_exe = os.path.join(DIST_DIR, 'TMR.exe' if os.name == 'nt' else 'TMR')
    size_mb = os.path.getsize(out_exe) / (1024 * 1024)
    print(f'Готово: {out_exe} ({size_mb:.1f} МБ)', flush=True)


if __name__ == '__main__':
    main()
