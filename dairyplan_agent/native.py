"""Локальные форматы и файловые операции наблюдателя DairyPlan."""

import hashlib
import os
import re
import subprocess
import tempfile
from datetime import datetime

from . import capture, reports
from .agent import wire_time
from .config import ConfigError, require
from .journal import digest

TIMED_LINE = re.compile(
    rb"([0-9]{2})/([0-9]{2})/([0-9]{2}) ([0-9]{2}):([0-9]{2}):([0-9]{2})"
    rb" {3}([^\x00-\x1f]+?) {3}\(([^()\r\n]+|\(Too Late\) [0-9]+ Sec)\)"
)
CHECK = re.compile(rb"Check Missed Animals (0|[1-9][0-9]{0,4})")


def timed_checks(raw, offset, zone):
    checks = []
    for item in raw.split(b"\n")[:-1]:
        line = TIMED_LINE.fullmatch(item.rstrip(b"\r"))
        require(line and len(item) <= reports.MAX_LINE_BYTES, "Неизвестная строка TimedEventsLog.dpx.")
        month, day, year, hour, minute, second = map(int, line.groups()[:6])
        checked = datetime(2000 + year, month, day, hour, minute, second, tzinfo=zone)
        name, duration = line.groups()[6:]
        if b"check missed" in name.lower():
            match = CHECK.fullmatch(name)
            require(match, "Неизвестный вариант Check в TimedEventsLog.dpx.")
            schedule = int(match[1])
            require(schedule <= 65535 and re.fullmatch(rb"(?:\(Too Late\) )?[0-9]+ Sec", duration),
                    "Неизвестный номер или результат Check в TimedEventsLog.dpx.")
            checks.append({"start": offset, "end": offset + len(item) + 1, "checked": wire_time(checked),
                           "schedule": schedule, "late": duration.startswith(b"("),
                           "durationSeconds": int(duration.split()[-2])})
        offset += len(item) + 1
    return checks, offset


def local_file(path):
    require(path.resolve() == path and (not path.exists() or path.stat().st_nlink == 1),
            "Файлы наблюдателя должны быть локальными, без перенаправлений и жёстких ссылок.")


def read(path):
    local_file(path)
    try:
        return capture.whole_file(path)
    except capture.Waiting:
        raise ConfigError("Файл наблюдателя ещё дописывается.") from None


def pin(chunk):
    return {"file": capture.file_identity(chunk), "end": chunk.end, "sha256": digest(chunk.data)}


def log_blocks(path, previous, line_end):
    """Один проход до исходной длины DPX. Старый хвост входит в проверенный префикс."""
    local_file(path)
    end = previous["end"] if previous else 0
    size = end - line_end
    require(0 <= size <= reports.MAX_LINE_BYTES, "Повреждена граница строки TimedEventsLog.dpx.")
    chunk, rolling, carry = reports.read_pinned(path, previous and previous["file"], end,
                                                previous and previous["sha256"], tail_size=size)
    horizon = chunk.stamp.size
    while True:
        rolling.update(chunk.data)
        stamp = {"file": capture.file_identity(chunk), "end": chunk.end, "sha256": rolling.hexdigest()}
        raw = carry + chunk.data
        stop = raw.rfind(b"\n") + 1
        carry = raw[stop:]
        require(len(carry) <= reports.MAX_LINE_BYTES, "Слишком длинный хвост TimedEventsLog.dpx.")
        yield chunk, stamp, raw[:stop], line_end
        line_end += stop
        if chunk.end == horizon:
            break
        chunk = reports.read_chunk(path, chunk.end, limit=min(horizon - chunk.end, 256 * 1024),
                                   previous=chunk.stamp, anchor=chunk.anchor)
    if horizon - end > 256 * 1024:
        # После чтения через несколько дескрипторов перепроверяем общую границу.
        reports.read_pinned(path, stamp["file"], horizon, stamp["sha256"], limit=1)


def stream_state(stream, expected=None, addition=b""):
    info = os.fstat(stream.fileno())
    stamp = [info.st_dev, info.st_ino]
    end = expected["end"] if expected else 0
    require(end <= info.st_size <= end + len(addition) and
            (not expected or stamp == expected["file"]), "Выходной файл наблюдателя заменён или изменён.")
    checksum = hashlib.sha256()
    stream.seek(0)
    left = end
    while left:
        block = stream.read(min(left, 256 * 1024))
        require(block, "Выходной файл наблюдателя обрезан.")
        checksum.update(block)
        left -= len(block)
    require(not expected or checksum.hexdigest() == expected["sha256"],
            "Переписан префикс выходного файла наблюдателя.")
    tail = stream.read(len(addition) + 1)
    require(len(tail) == info.st_size - end and addition.startswith(tail),
            "В выходном файле наблюдателя найден посторонний суффикс.")
    checksum.update(tail)
    return stamp, tail, checksum


def verify_stream(path, expected):
    local_file(path)
    with path.open("rb") as stream:
        stream_state(stream, expected)


def append_file(path, expected, addition):
    """Восстановить только записанный в SQLite суффикс собственного файла."""
    local_file(path)
    if expected is None and not path.exists():
        with path.open("xb") as stream:
            stream.flush()
            os.fsync(stream.fileno())
    end = (expected["end"] if expected else 0) + len(addition)
    with path.open("r+b") as stream:
        stamp, tail, checksum = stream_state(stream, expected, addition)
        remainder = addition[len(tail):]
        stream.write(remainder)
        stream.flush()
        os.fsync(stream.fileno())
        checksum.update(remainder)
    latest = path.stat()
    require([latest.st_dev, latest.st_ino] == stamp and latest.st_size == end,
            "Выходной файл изменился при записи.")
    return {"file": stamp, "end": end, "sha256": checksum.hexdigest()}


def write_snapshot(path, raw):
    local_file(path)
    if path.exists():
        require(capture.whole_file(path).data == raw, "Контрольный снимок уже занят другими байтами.")
        return
    temp = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".capture-", delete=False) as stream:
            temp = path.with_name(os.path.basename(stream.name))
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        # Каталог закрыт для сторонних писателей. Снимок появляется до записи в ленте.
        require(not path.exists(), "Контрольный снимок уже существует.")
        os.replace(temp, path)
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)


def run_report(executable, report, timeout):
    """Единственное место запуска штатной программы. Выход задан в RFA."""
    require(os.name == "nt", "Запуск штатного DPList поддерживается только на Windows.")
    result = subprocess.run([str(executable), "/T", str(report)], executable=str(executable), cwd=str(executable.parent),
                            shell=False, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, timeout=timeout, check=False)
    require(result.returncode == 0, "DPList завершился с ошибкой.")
