"""Сборка отдельного агента в рабочем хранилище этого чата."""

import ast
import os
import re
import subprocess
import sys
from datetime import datetime
from importlib.metadata import version
from pathlib import Path


def release_version(root):
    source = (root / "app" / "srv" / "state.py").read_text(encoding="utf-8-sig")
    value = None
    for statement in ast.parse(source).body:
        if isinstance(statement, ast.Assign) and any(
            isinstance(target, ast.Name) and target.id == "VERSION" for target in statement.targets
        ):
            value = ast.literal_eval(statement.value)
            break
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", value):
        raise ValueError("Не найдена версия TMR в app/srv/state.py в формате N.N.N")
    return value


def write_windows_version(root, work_dir, built=None):
    value = release_version(root)
    version_tuple = (*map(int, value.split(".")), 0)
    if any(part > 65535 for part in version_tuple):
        raise ValueError("Компонент версии TMR превышает предел ресурса Windows")

    path = work_dir / "version.txt"
    if built is None:
        built = datetime.now().astimezone().strftime("%d.%m.%Y %H:%M:%S")
    description = f"Агент обмена данными DairyPlan · сборка {built}"
    path.write_text(f'''VSVersionInfo(
  ffi=FixedFileInfo(filevers={version_tuple}, prodvers={version_tuple}, OS=0x40004, fileType=1),
  kids=[
    StringFileInfo([StringTable('041904b0', [
      StringStruct('FileDescription', {description!r}),
      StringStruct('Comments', {'Сборка ' + built!r}),
      StringStruct('FileVersion', {value!r}),
      StringStruct('InternalName', 'DairyPlanAgent.exe'),
      StringStruct('OriginalFilename', 'DairyPlanAgent.exe'),
      StringStruct('ProductName', 'Анализ кормления'),
      StringStruct('ProductVersion', {value!r})
    ])]),
    VarFileInfo([VarStruct('Translation', [0x0419, 1200])])
  ]
)
''', encoding="utf-8")
    return path


def main():
    storage = os.environ.get("BB_THREAD_STORAGE")
    if (os.name != "nt" or not storage or sys.version_info[:3] != (3, 13, 7) or
            sys.maxsize <= 2**32 or getattr(sys, "_is_gil_enabled", lambda: True)() is False):
        sys.exit("Нужны Windows x64, CPython 3.13.7 с GIL и BB_THREAD_STORAGE.")
    root = Path(__file__).resolve().parents[1]
    requirements = root / "dairyplan_agent" / "build-requirements.txt"
    for line in requirements.read_text(encoding="ascii").splitlines():
        name, expected = line.split("==")
        if version(name) != expected:
            sys.exit(f"Установите {line} в изолированное окружение сборки.")
    target = Path(storage).resolve() / "dairyplan-agent-windows"
    target.mkdir(exist_ok=True)
    built = datetime.now().astimezone().strftime("%d.%m.%Y %H:%M:%S")
    version_file = write_windows_version(root, target, built)
    title_version = target / "agent-version.txt"
    title_version.write_text(release_version(root), encoding="ascii")
    title_build = target / "agent-build.txt"
    title_build.write_text(built, encoding="ascii")
    icon = root / "dairyplan_agent" / "dairyplan.ico"
    env = {**os.environ, "PYINSTALLER_CONFIG_DIR": str(target / "cache"),
           "PYTHONUSERBASE": str(target / "python-user"), "PYTHONNOUSERSITE": "1",
           "PYTHONDONTWRITEBYTECODE": "1", "PYTHONHASHSEED": "0", "SOURCE_DATE_EPOCH": "1798329600"}
    invocation = [
        sys.executable, "-B", "-m", "PyInstaller", "--noconfirm", "--clean", "--onefile", "--windowed", "--noupx",
        "--name", "DairyPlanAgent", "--paths", str(root), "--distpath", str(target),
        "--workpath", str(target / "build"), "--specpath", str(target),
        "--version-file", str(version_file), "--icon", str(icon),
        "--add-data", f"{title_version}:.",
        "--add-data", f"{title_build}:.",
        "--add-data", f"{icon}:.",
        "--add-data", f"{icon.with_name('dairyplan-stopped.ico')}:.",
        "--hidden-import", "dairyplan_agent.capture", "--hidden-import", "ctypes.wintypes",
        "--hidden-import", "encodings.cp1251", "--hidden-import", "encodings.cp1252",
        str(root / "dairyplan_agent" / "windows_entry.py"),
    ]
    subprocess.run(invocation, cwd=str(target), env=env, check=True)
    print(target / "DairyPlanAgent.exe")


if __name__ == "__main__":
    main()
