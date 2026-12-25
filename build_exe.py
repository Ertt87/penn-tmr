# -*- coding: utf-8 -*-
"""Сборка автономного .exe (вариант B) через PyInstaller в изолированном venv."""
import os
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


def make_icon(path):
    """Сгенерировать .ico в стиле иконки приложения (если установлен Pillow)."""
    try:
        from PIL import Image, ImageDraw
    except ImportError:
        return None
    size = 256
    img = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle((0, 0, size - 1, size - 1), radius=56, fill='#1F4D3A')
    r = 25
    for cx, cy in ((80, 80), (176, 80), (80, 176), (176, 176)):
        draw.ellipse((cx - r, cy - r, cx + r, cy + r), fill='#E3A72F')
    img.save(path, format='ICO', sizes=[(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    return path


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


def main():
    py = ensure_venv()
    work_dir = tempfile.mkdtemp(prefix='tmr-pyinstaller-')
    try:
        ico = make_icon(os.path.join(work_dir, 'tmr.ico'))
        sep = ';' if os.name == 'nt' else ':'
        cmd = [
            py, '-m', 'PyInstaller',
            '--noconfirm',
            '--clean',
            '--onefile',
            '--noconsole',
            '--name', 'TMR',
            '--distpath', DIST_DIR,
            '--workpath', os.path.join(work_dir, 'build'),
            '--specpath', work_dir,
            '--paths', APP_DIR,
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
        if ico:
            cmd.extend(['--icon', ico])
        for mod in ('tkinter', 'unittest', 'pydoc', 'test', 'idlelib', 'turtledemo', 'numpy', 'pandas', 'PIL'):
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
