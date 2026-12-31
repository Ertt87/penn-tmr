"""Сборка отдельного агента в рабочем хранилище этого чата."""

import ast
import os
import re
import subprocess
import sys
from importlib.metadata import version
from pathlib import Path


def write_windows_version(root, work_dir):
    source = (root / "app" / "srv" / "state.py").read_text(encoding="utf-8-sig")
    release_version = None
    for statement in ast.parse(source).body:
        if isinstance(statement, ast.Assign) and any(
            isinstance(target, ast.Name) and target.id == "VERSION" for target in statement.targets
        ):
            release_version = ast.literal_eval(statement.value)
            break
    if not isinstance(release_version, str) or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", release_version):
        raise ValueError("Не найдена версия TMR в app/srv/state.py в формате N.N.N")
    version_tuple = (*map(int, release_version.split(".")), 0)
    if any(part > 65535 for part in version_tuple):
        raise ValueError("Компонент версии TMR превышает предел ресурса Windows")

    path = work_dir / "version.txt"
    path.write_text(f'''VSVersionInfo(
  ffi=FixedFileInfo(filevers={version_tuple}, prodvers={version_tuple}, OS=0x40004, fileType=1),
  kids=[
    StringFileInfo([StringTable('041904b0', [
      StringStruct('FileDescription', 'Агент обмена данными DairyPlan'),
      StringStruct('FileVersion', {release_version!r}),
      StringStruct('InternalName', 'DairyPlanAgent.exe'),
      StringStruct('OriginalFilename', 'DairyPlanAgent.exe'),
      StringStruct('ProductName', 'Анализ кормления'),
      StringStruct('ProductVersion', {release_version!r})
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
    version_file = write_windows_version(root, target)
    env = {**os.environ, "PYINSTALLER_CONFIG_DIR": str(target / "cache"),
           "PYTHONUSERBASE": str(target / "python-user"), "PYTHONNOUSERSITE": "1",
           "PYTHONDONTWRITEBYTECODE": "1", "PYTHONHASHSEED": "0", "SOURCE_DATE_EPOCH": "1798329600"}
    invocation = [
        sys.executable, "-B", "-m", "PyInstaller", "--noconfirm", "--clean", "--onefile", "--console", "--noupx",
        "--name", "DairyPlanAgent", "--paths", str(root), "--distpath", str(target),
        "--workpath", str(target / "build"), "--specpath", str(target),
        "--version-file", str(version_file),
        "--hidden-import", "dairyplan_agent.capture", "--hidden-import", "ctypes.wintypes",
        "--hidden-import", "encodings.cp1251", "--hidden-import", "encodings.cp1252",
        str(root / "dairyplan_agent" / "__main__.py"),
    ]
    subprocess.run(invocation, cwd=str(target), env=env, check=True)
    print(target / "DairyPlanAgent.exe")


if __name__ == "__main__":
    main()
