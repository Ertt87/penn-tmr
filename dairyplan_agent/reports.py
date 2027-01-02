"""Чтение Data only из DPList и проверка кандидатов на закрытие."""

from __future__ import annotations

import errno
import hashlib
import os
import re
import stat
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from decimal import Decimal, localcontext
from typing import Collection, Optional, Sequence, Tuple


MAX_READ_BYTES = 1024 * 1024
MAX_FRAME_BYTES = 1024 * 1024
MAX_LINE_BYTES = 4096
MAX_FRAME_LINES = 10000
ANCHOR_BYTES = 4096
_BOM = b"\xef\xbb\xbf"
_DATE_PATTERNS = {
    "%Y-%m-%d": r"[0-9]{4}-[0-9]{2}-[0-9]{2}",
    "%Y%m%d": r"[0-9]{8}",
    "%d.%m.%Y": r"[0-9]{2}\.[0-9]{2}\.[0-9]{4}",
    "%d/%m/%Y": r"[0-9]{2}/[0-9]{2}/[0-9]{4}",
    "%m/%d/%Y": r"[0-9]{2}/[0-9]{2}/[0-9]{4}",
}
_TIME_PATTERNS = {"%H:%M:%S": r"[0-9]{2}:[0-9]{2}:[0-9]{2}",
                  "%H:%M": r"[0-9]{2}:[0-9]{2}"}
_UNIT_KG = {"kg": Decimal("1"), "g": Decimal("0.001"), "lb": Decimal("0.45359237")}
_TAGS = {tag.encode("ascii"): tag for tag in ("BEGIN", "G", "S", "ROWS", "$")}
_PREVIOUS_TAGS = {"BEGIN": ("BEGIN",), "G": ("BEGIN", "G"), "S": ("BEGIN", "G", "S"),
                  "ROWS": ("BEGIN", "G", "S"), "$": ("ROWS",)}


@dataclass(frozen=True)
class ReportFormat:
    encoding: str = "utf-8"
    date_format: str = "%Y-%m-%d"
    time_format: str = "%H:%M:%S"
    decimal_mark: str = "."

    def __post_init__(self):
        if self.encoding not in ("utf-8", "cp1251", "cp1252"):
            raise ValueError("Кодировка должна быть utf-8, cp1251 или cp1252")
        if self.date_format not in _DATE_PATTERNS or self.time_format not in _TIME_PATTERNS:
            raise ValueError("Укажите поддерживаемый формат даты с годом и времени")
        if self.decimal_mark not in (".", ","):
            raise ValueError("Десятичный разделитель должен быть точкой или запятой")


@dataclass(frozen=True)
class Issue:
    code: str
    message: str
    start: int
    end: int


@dataclass(frozen=True)
class Section:
    tag: str
    start: int
    end: int
    raw: bytes


@dataclass(frozen=True)
class GroupRow:
    group_num: int
    milk: Optional[Decimal]
    count: Optional[int]
    date: Optional[date]
    first_time: Optional[time]
    last_time: Optional[time]
    unit: Optional[str]
    start: int
    end: int

    @property
    def values(self):
        return (self.group_num, self.milk, self.count, self.date, self.first_time,
                self.last_time, self.unit)


@dataclass(frozen=True)
class SessionRow:
    check_date: date
    check_time: time
    start_date: date
    start_time: time
    end_time: time
    schedule: int
    session_num: int
    total_milk: Decimal
    num_milkings: Optional[int]
    num_reattach: Optional[int]
    unit: str
    start: int
    end: int
    # Напечатано «24:00»: конец в полночь следующих за началом суток.
    end_24: bool = False

    @property
    def key(self):
        return self.check_date, self.check_time, self.schedule, self.session_num

    @property
    def values(self):
        return (*self.key, self.start_date, self.start_time, self.end_time,
                self.total_milk, self.num_milkings, self.num_reattach, self.unit)


@dataclass(frozen=True)
class ArchiveSessionRow(SessionRow):
    """Строка с возможными пропусками для диагностики и архивной сверки."""
    start_date: Optional[date]
    start_time: Optional[time]
    end_time: Optional[time]


@dataclass(frozen=True)
class Fragment:
    kind: str
    start: int
    end: int
    raw: bytes
    complete: bool
    groups: Tuple[GroupRow, ...]
    sessions: Tuple[SessionRow, ...]
    sections: Tuple[Section, ...]
    issues: Tuple[Issue, ...]
    report_at: Optional[datetime]
    declared_counts: Optional[Tuple[int, int]]
    observed_counts: Tuple[int, int]
    skipped_sessions: Tuple[ArchiveSessionRow, ...] = ()

    @property
    def valid(self):
        return self.complete and not self.issues

    @property
    def trusted(self):
        return self.valid and not self.skipped_sessions


@dataclass(frozen=True)
class ParseResult:
    fragments: Tuple[Fragment, ...]
    consumed_end: int
    pending: Optional[Fragment]
    blocked: bool = False


@dataclass(frozen=True)
class FileStamp:
    device: int
    inode: int
    size: int
    mtime_ns: int


@dataclass(frozen=True)
class FileChunk:
    start: int
    end: int
    data: bytes
    stamp: FileStamp
    anchor: bytes


class ReportReadError(OSError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def read_error_code(exc):
    winerror = getattr(exc, "winerror", None)
    if winerror in (32, 33):
        return "busy"
    if winerror in (2, 3) or exc.errno == errno.ENOENT:
        return "missing"
    if winerror == 5 or exc.errno in (errno.EACCES, errno.EPERM):
        return "access_denied"
    return "io_error"


def _open_shared(path):
    if os.name != "nt":
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    else:
        import ctypes
        import msvcrt
        from ctypes import wintypes

        name = os.path.normpath(os.fsdecode(path))
        if name.startswith(("\\\\.\\", "\\\\?\\", "\\\\")):
            raise ReportReadError("not_local", "Требуется обычный локальный путь к файлу DPList")
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        create = kernel.CreateFileW
        create.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
                           wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
        create.restype = wintypes.HANDLE
        handle = create(name, 0x80000000, 0x7, None, 3, 0x80, None)
        if handle == wintypes.HANDLE(-1).value:
            raise ctypes.WinError(ctypes.get_last_error())
        close = kernel.CloseHandle
        close.argtypes = [wintypes.HANDLE]
        close.restype = wintypes.BOOL
        get_type = kernel.GetFileType
        get_type.argtypes = [wintypes.HANDLE]
        get_type.restype = wintypes.DWORD
        try:
            if get_type(handle) != 1:  # FILE_TYPE_DISK
                raise ReportReadError("not_file", "Источник DPList должен быть обычным файлом")
            fd = msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY | os.O_NOINHERIT)
        except BaseException:
            close(handle)
            raise
    try:
        return os.fdopen(fd, "rb", buffering=0)
    except BaseException:
        os.close(fd)
        raise


def _stamp(stream):
    info = os.fstat(stream.fileno())
    if not stat.S_ISREG(info.st_mode) or not info.st_ino:
        raise ReportReadError("not_file", "Нужен обычный файл DPList с доступным идентификатором")
    return FileStamp(info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns)


def _generation(stamp):
    return stamp.device, stamp.inode


def _at(stream, offset, size):
    stream.seek(offset)
    return stream.read(size)


def read_pinned(path, identity, offset, checksum, *, limit=256 * 1024, tail_size=0):
    """Проверить весь использованный префикс и вернуть хеш для продолжения."""
    rolling = hashlib.sha256()
    tail = b""

    def verify(stream, remaining):
        nonlocal tail
        stream.seek(0)
        while remaining:
            block = stream.read(min(remaining, 256 * 1024))
            if not block:
                raise ReportReadError("changed", "Префикс файла не удалось прочитать полностью.")
            rolling.update(block)
            if tail_size:
                tail = (tail + block[-tail_size:])[-tail_size:]
            remaining -= len(block)
        return rolling.hexdigest() == checksum

    previous = FileStamp(*identity, offset, 0) if identity else None
    chunk = read_chunk(path, offset, limit=limit, previous=previous, verify_prefix=verify, recheck=True)
    return chunk, rolling, tail


def read_chunk(path, offset=0, *, limit=65536, previous=None, anchor=b"", verify_prefix=None,
               recheck=False, opener=None) -> FileChunk:
    """Читает ограниченный срез открытого файла, не захватывая блокировок."""
    if (type(offset) is not int or offset < 0 or type(limit) is not int
            or not 1 <= limit <= MAX_READ_BYTES or not isinstance(anchor, bytes)
            or len(anchor) > min(offset, ANCHOR_BYTES)):
        raise ValueError("Недопустимая позиция, размер чтения или контрольный префикс")
    open_file = opener or _open_shared
    try:
        with open_file(path) as stream:
            before = _stamp(stream)
            if previous and _generation(before) != _generation(previous):
                raise ReportReadError("replaced", "Файл DPList заменён")
            if before.size < offset or (previous and before.size < previous.size):
                raise ReportReadError("truncated", "Файл DPList обрезан")
            if not verify_prefix and previous and before.size == previous.size and before.mtime_ns != previous.mtime_ns:
                raise ReportReadError("rewritten", "Файл DPList изменён без дописывания")
            if verify_prefix and offset and (recheck or before != previous):
                matches = verify_prefix(stream, offset)
                if not matches:
                    if _stamp(stream).size < before.size:
                        raise ReportReadError("truncated", "Файл DPList обрезан во время чтения")
                    raise ReportReadError("rewritten", "Архивный префикс DPList изменился")

            start = offset - len(anchor)
            size = min(before.size - offset, limit)
            sample = _at(stream, start, len(anchor) + size)
            if not sample.startswith(anchor):
                raise ReportReadError("rewritten", "Байты перед позицией чтения DPList изменились")
            repeated = _at(stream, start, len(sample))
            after = _stamp(stream)
            if after.size < before.size:
                raise ReportReadError("truncated", "Файл DPList обрезан во время чтения")
            if (len(sample) != len(anchor) + size or repeated != sample
                    or (after.size == before.size and after.mtime_ns != before.mtime_ns)):
                raise ReportReadError("changed", "Файл DPList изменился во время чтения")
            with open_file(path) as current:
                named = _stamp(current)
            if _generation(named) != _generation(before):
                raise ReportReadError("replaced", "Файл DPList заменён во время чтения")
            if named.size < after.size:
                raise ReportReadError("truncated", "Файл DPList обрезан во время чтения")
            if named.size == after.size and named.mtime_ns != after.mtime_ns:
                raise ReportReadError("changed", "Файл DPList изменился во время чтения")
            # Следующий опрос проверит дописывание, которое произошло после начала этого чтения.
            stamp = before if verify_prefix else named
            return FileChunk(offset, offset + size, sample[len(anchor):], stamp, sample[-ANCHOR_BYTES:])
    except ReportReadError:
        raise
    except OSError as exc:
        raise ReportReadError(read_error_code(exc), f"Ошибка чтения файла DPList {os.fsdecode(path)!r} "
                              f"(код ОС {getattr(exc, 'winerror', None) or exc.errno})") from exc


class _FieldError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _field_error(field, detail, code="invalid_field"):
    return _FieldError(code, f"Поле {field} {detail}")


def _integer(value, field, *, optional=False, signed=False):
    if not value and optional:
        return None
    pattern = r"-?[0-9]{1,10}" if signed else r"[0-9]{1,10}"
    if not re.fullmatch(pattern, value):
        raise _field_error(field, "должно содержать целое число допустимой длины")
    number = int(value)
    if number == 0 and value.startswith("-"):
        raise _field_error(field, "содержит неоднозначный отрицательный ноль")
    return number


def _mass(value, field, fmt, *, optional=False):
    if not value and optional:
        return None
    mark = re.escape(fmt.decimal_mark)
    if not re.fullmatch(rf"[0-9]{{1,12}}(?:{mark}[0-9]{{1,6}})?", value):
        raise _field_error(field, "должно содержать неотрицательную массу в выбранном формате")
    return Decimal(value.replace(fmt.decimal_mark, "."))


def _date(value, field, fmt, *, optional=False):
    if not value and optional:
        return None
    if re.fullmatch(_DATE_PATTERNS[fmt.date_format], value):
        try:
            return datetime.strptime(value, fmt.date_format).date()
        except ValueError:
            pass
    raise _field_error(field, "должно содержать календарную дату с четырёхзначным годом")


def _time(value, field, fmt, *, optional=False):
    if not value and optional:
        return None
    if re.fullmatch(_TIME_PATTERNS[fmt.time_format], value):
        try:
            return datetime.strptime(value, fmt.time_format).time()
        except ValueError:
            pass
    raise _field_error(field, "должно содержать время в выбранном 24-часовом формате")


def _unit(value, *, optional=False):
    if not value and optional:
        return None
    key = value.lower()
    aliases = {"кг": "kg", "г": "g"}
    key = aliases.get(key, key)
    if key not in _UNIT_KG:
        raise _field_error("Units", "содержит неизвестную либо пустую единицу массы", "unknown_unit")
    return key


def _columns(fields, count):
    if len(fields) != count:
        raise _FieldError("field_count", f"Ожидалось полей TSV: {count}, получено: {len(fields)}")


def _group(fields, section, fmt):
    _columns(fields, 7)
    num, milk, count, day, first, last, unit = fields
    return GroupRow(_integer(num, "GroupNum"), _mass(milk, "GroupLastMilk", fmt, optional=True),
                    _integer(count, "GroupLastCount", optional=True, signed=True),
                    _date(day, "GroupLastDate", fmt, optional=True),
                    _time(first, "GroupFirstTime", fmt, optional=True),
                    _time(last, "GroupLastTime", fmt, optional=True), _unit(unit, optional=True),
                    section.start, section.end)


def _session(fields, section, fmt, *, archive=False):
    _columns(fields, 11)
    check_day, check, start_day, start, end, sched, num, milk, count, reattach, unit = fields
    # DPList в минутном формате печатает нулевое начало пустым полем.
    if fmt.time_format == "%H:%M" and not start and start_day and end:
        start = "00:00"
    # Конец 24:00 относится к следующей дате. В остальных полях 24:00 недопустимо.
    end_24 = end in ("24:00", "24:00:00")
    values = (_date(check_day, "MSes_Date", fmt), _time(check, "MSes_Time", fmt),
              _date(start_day, "MSes_StartDate", fmt, optional=archive),
              _time(start, "MSes_StartTime", fmt, optional=True),
              time.min if end_24 else _time(end, "MSes_EndTime", fmt, optional=True),
              _integer(sched, "MSes_SchedNum"), _integer(num, "MSes_SessNum"),
              _mass(milk, "MSes_TotalMilk", fmt), _integer(count, "MSes_NumMkTotal", optional=True),
              _integer(reattach, "MSes_NumReattach", optional=True), _unit(unit), section.start, section.end)
    return (ArchiveSessionRow if archive or not (start and end) else SessionRow)(*values, end_24)


def archive_sessions(part, fmt):
    """Строгие строки повторно не разбираем. Допускаем только известные особенности печати."""
    parsed = {row.start: row for row in part.sessions}
    skipped = {row.start for row in part.skipped_sessions}
    for section in part.sections:
        if section.tag != "S" or section.start in skipped:
            continue
        if section.start in parsed:
            yield parsed[section.start]
            continue
        try:
            fields = _fields(section, fmt, tagged=part.kind == "combined")
            yield _session(fields, section, fmt, archive=True)
        except _FieldError:
            # Исходная ошибка с диапазоном байтов уже сохранена в part.issues.
            continue


def _line_body(raw, start, fmt):
    body = raw[:-1]
    if body.endswith(b"\r"):
        body = body[:-1]
    if start == 0 and fmt.encoding == "utf-8" and body.startswith(_BOM):
        body = body[len(_BOM):]
    return body


def _section(raw, start, fmt, tag=None):
    if tag is None:
        body = _line_body(raw, start, fmt)
        # DPList дополняет пробелами и текстовые константы. TAB остаётся границей поля.
        tag = _TAGS.get(body.partition(b"\t")[0].strip(b" "), "unknown")
    return Section(tag, start, start + len(raw), raw)


def _fields(section, fmt, *, tagged):
    if len(section.raw) > MAX_LINE_BYTES:
        raise _FieldError("line_limit", "Строка DPList превышает предел 4096 байтов")
    body = _line_body(section.raw, section.start, fmt)
    try:
        line = body.decode(fmt.encoding, errors="strict")
    except UnicodeError as exc:
        raise _FieldError("encoding", "Строка не читается в выбранной кодировке") from exc
    if any(ch != "\t" and (not ch.isprintable()) for ch in line):
        raise _FieldError("control_character", "В строке есть недопустимый управляющий символ")
    fields = line.split("\t")
    return tuple(value.strip(" ") for value in (fields[1:] if tagged else fields))


def _fragment(kind, sections, fmt, *, complete=False):
    start, end = sections[0].start, sections[-1].end
    issues, groups, sessions, skipped = [], [], [], []
    group_nums, session_keys = set(), set()
    report_at, counts = None, None
    observed_g = observed_s = 0
    phase = "BEGIN"
    framed = kind not in ("groups", "sessions")
    if kind == "orphan":
        issues.append(Issue("orphan", "Строки вне кадра BEGIN…$", start, end))
    if kind == "interrupted":
        issues.append(Issue("interrupted", "Выпуск оборван до конечной строки $", start, end))
    if kind == "overflow":
        issues.append(Issue("frame_limit", "Превышен предел кадра или незаконченной строки", start, end))
    if not framed and not complete:
        issues.append(Issue("snapshot_unconfirmed", "Граница снимка не подтверждена", start, end))

    for section in sections:
        tag = section.tag
        if tag == "G":
            observed_g += 1
        if tag == "S":
            observed_s += 1
        if framed and kind != "orphan" and tag in _PREVIOUS_TAGS:
            if phase not in _PREVIOUS_TAGS[tag]:
                issues.append(Issue("section_order", f"Нарушен порядок секций возле {tag}",
                                    section.start, section.end))
            phase = tag
        try:
            if tag == "tail":
                if kind != "pending":
                    raise _FieldError("partial_line", "Последняя строка оборвана до LF")
                continue
            fields = _fields(section, fmt, tagged=framed)
            if tag == "G":
                row = _group(fields, section, fmt)
                groups.append(row)
                if row.count is not None and row.count < 0:
                    issues.append(Issue("unfinished_group", f"Группа {row.group_num} ещё доится, счётчик отрицательный",
                                        row.start, row.end))
                if row.group_num in group_nums:
                    raise _FieldError("duplicate_group", "Номер группы повторяется в выпуске")
                group_nums.add(row.group_num)
            elif tag == "S":
                row = _session(fields, section, fmt)
                (skipped if isinstance(row, ArchiveSessionRow) else sessions).append(row)
                if row.key in session_keys:
                    raise _FieldError("duplicate_session", "Ключ MSes повторяется в выпуске")
                session_keys.add(row.key)
            elif tag == "BEGIN":
                _columns(fields, 2)
                report_at = datetime.combine(_date(fields[0], "FileDate", fmt),
                                             _time(fields[1], "FileTime", fmt))
            elif tag == "ROWS":
                _columns(fields, 2)
                counts = (_integer(fields[0], "ROWS G"), _integer(fields[1], "ROWS S"))
            elif tag == "$":
                _columns(fields, 0)
            else:
                raise _FieldError("unknown_section", "Неизвестная строка формата DPList")
        except _FieldError as exc:
            issues.append(Issue(exc.code, str(exc), section.start, section.end))

    if kind == "combined" and counts != (observed_g, observed_s):
        issues.append(Issue("row_counts", "ROWS не совпадает с количеством строк G и S", start, end))
    if kind in ("combined", "sessions") and skipped and not sessions:
        issues.append(Issue("no_readable_sessions", "В выпуске нет читаемых строк MSes", start, end))
    return Fragment(kind, start, end, b"".join(part.raw for part in sections), complete,
                    tuple(groups), tuple(sessions), tuple(sections), tuple(issues),
                    report_at, counts, (observed_g, observed_s), tuple(skipped))


def parse_combined(data, *, offset=0, fmt=ReportFormat(), final=False) -> ParseResult:
    """Выделяет закрытые кадры, обрывы, строки вне кадра и недочитанный хвост."""
    if type(offset) is not int or offset < 0:
        raise ValueError("Позиция разбора должна быть неотрицательным целым числом")
    fragments, sections = [], []
    cursor, open_frame = 0, False

    def finish(kind):
        fragments.append(_fragment(kind, sections, fmt, complete=kind == "combined"))
        sections.clear()

    while cursor < len(data):
        newline = data.find(b"\n", cursor)
        if newline < 0:
            break
        section = _section(data[cursor:newline + 1], offset + cursor, fmt)
        cursor = newline + 1
        if section.tag == "BEGIN":
            if sections:
                finish("interrupted" if open_frame else "orphan")
            open_frame = True
        sections.append(section)
        if section.end - sections[0].start > MAX_FRAME_BYTES or len(sections) > MAX_FRAME_LINES:
            finish("overflow")
            open_frame = False
        elif open_frame and section.tag == "$" and b"\t" not in section.raw:
            finish("combined")
            open_frame = False

    if cursor < len(data):
        sections.append(_section(data[cursor:], offset + cursor, fmt, "tail"))
        if len(data) - cursor > MAX_LINE_BYTES:
            finish("overflow")
            return ParseResult(tuple(fragments), offset + len(data), None, blocked=True)
        if sections[-1].end - sections[0].start > MAX_FRAME_BYTES or len(sections) > MAX_FRAME_LINES:
            if final:
                finish("overflow")
                return ParseResult(tuple(fragments), offset + len(data), None)
            tail = sections.pop()
            finish("overflow")
            sections.append(tail)
            open_frame = False

    if sections:
        if final:
            finish("interrupted" if open_frame else "orphan")
        elif open_frame or sections[-1].tag == "tail":
            if not open_frame and len(sections) > 1:
                tail = sections.pop()
                finish("orphan")
                sections.append(tail)
            pending = _fragment("pending", sections, fmt)
            return ParseResult(tuple(fragments), pending.start, pending)
        else:
            finish("orphan")
    return ParseResult(tuple(fragments), offset + len(data), None)


def parse_snapshot(data, kind, *, offset=0, fmt=ReportFormat(), completed=False) -> Fragment:
    """Читает одну раздельную таблицу. Завершённость подтверждается вызывающей стороной."""
    if kind not in ("groups", "sessions") or type(offset) is not int or offset < 0:
        raise ValueError("Ожидается таблица groups или sessions и неотрицательное смещение")
    if completed and offset != 0:
        raise ValueError("Завершённый раздельный снимок читается с нулевой позиции")
    if len(data) > MAX_FRAME_BYTES or data.count(b"\n") + (not data.endswith(b"\n")) > MAX_FRAME_LINES:
        issue = Issue("snapshot_limit", "Снимок DPList превышает предел 1 МиБ или 10 000 строк",
                      offset, offset + len(data))
        return Fragment(kind, offset, issue.end, data, False, (), (),
                        (Section("tail", offset, issue.end, data),), (issue,), None, None, (0, 0))
    if not data:
        issues = () if completed else (Issue("snapshot_unconfirmed", "Граница снимка не подтверждена",
                                             offset, offset),)
        return Fragment(kind, offset, offset, data, completed, (), (), (), issues, None, None, (0, 0))
    tag = "G" if kind == "groups" else "S"
    sections = []
    cursor = 0
    for line in data.split(b"\n")[:-1]:
        raw = line + b"\n"
        sections.append(_section(raw, offset + cursor, fmt, tag))
        cursor += len(raw)
    if cursor < len(data):
        sections.append(_section(data[cursor:], offset + cursor, fmt, "tail"))
    return _fragment(kind, sections, fmt, complete=completed and cursor == len(data))


@dataclass(frozen=True)
class Assessment:
    status: str
    issues: Tuple[Issue, ...]
    new_sessions: Tuple[SessionRow, ...]
    repeated_sessions: Tuple[SessionRow, ...]
    control: Optional[SessionRow] = None
    session_start: Optional[datetime] = None
    session_end: Optional[datetime] = None
    group_kg: Optional[Decimal] = None
    control_kg: Optional[Decimal] = None
    residual_kg: Optional[Decimal] = None


def _history(observed, previous, issues):
    if previous is None:
        return (), (), False
    known, new, repeated = {}, [], []
    conflict = False
    for row in previous:
        versions = known.setdefault(row.key, set())
        versions.add(row.values)
        if len(versions) > 1:
            conflict = True
            issues.append(Issue("history_conflict", "У ключа MSes несколько известных версий",
                                row.start, row.end))
    seen = set()
    for row in observed:
        if row.values in seen:
            continue
        seen.add(row.values)
        versions = known.get(row.key, set())
        if row.values in versions:
            repeated.append(row)
        else:
            new.append(row)
            if versions:
                conflict = True
                issues.append(Issue("session_revision", "Изменилось содержимое прежнего ключа MSes",
                                    row.start, row.end))
    return tuple(new), tuple(repeated), conflict


def _local_interval(day, first, last, allow_midnight, *, date_basis="start"):
    start_day = end_day = day
    if last < first:
        if not allow_midnight:
            return None
        try:
            if date_basis == "end":
                start_day -= timedelta(days=1)
            else:
                end_day += timedelta(days=1)
        except OverflowError:
            return None
    return datetime.combine(start_day, first), datetime.combine(end_day, last)


def _check_policy(expected_window, max_duration, max_check_delay, tolerance_kg, outside_kg, group_date_basis):
    if expected_window is not None and (
        len(expected_window) != 2 or any(not isinstance(bound, datetime) or bound.tzinfo is not None
                                         for bound in expected_window)
        or expected_window[0] >= expected_window[1]
        or expected_window[1] - expected_window[0] >= timedelta(days=1)
    ):
        raise ValueError("Ожидается локальный плановый интервал меньше суток без часового пояса")
    for value in (max_duration, max_check_delay):
        if value is not None and (not isinstance(value, timedelta) or not timedelta(0) < value < timedelta(days=1)):
            raise ValueError("Пределы длительности и задержки должны быть больше нуля и меньше суток")
    for value in (tolerance_kg, outside_kg):
        if value is not None and (not isinstance(value, Decimal) or not value.is_finite() or value < 0
                                  or value > Decimal("1e16") or value.as_tuple().exponent < -14):
            raise ValueError("Допуск и масса вне охвата должны быть конечными неотрицательными Decimal в кг "
                             "до 10^16 с точностью до 14 знаков после разделителя")
    if outside_kg is None or group_date_basis not in ("start", "end"):
        raise ValueError("Укажите массу вне охвата и правило даты группы start или end")


def _assess_groups(rows, expected_groups, bounds, allow_midnight, allow_zero, date_basis, add):
    ids = {row.group_num for row in rows}
    if expected_groups != ids:
        missing = sorted(expected_groups - ids)
        extra = sorted(ids - expected_groups)
        add("group_coverage", f"Состав групп расходится. Отсутствуют {missing}, лишние {extra}")
    if len({row.unit for row in rows if row.unit is not None}) > 1:
        add("mixed_units", "В одном групповом срезе несколько единиц массы")
    for row in rows:
        if any(value is None for value in row.values[1:]):
            add("empty_group_field", f"У группы {row.group_num} есть пустые поля", row)
            continue
        if row.count == 0 and (not allow_zero or row.milk != 0):
            add("unconfirmed_zero", f"Для группы {row.group_num} нулевой счётчик не подтверждён", row)
        elif row.milk == 0 and not allow_zero:
            add("unconfirmed_zero", f"Для группы {row.group_num} нулевая масса не подтверждена", row)
        interval = _local_interval(row.date, row.first_time, row.last_time, allow_midnight, date_basis=date_basis)
        if interval is None:
            add("group_time_ambiguous", f"У группы {row.group_num} неоднозначна дата конца", row)
        elif bounds is not None and not (bounds[0] <= interval[0] <= interval[1] <= bounds[1]):
            add("group_outside_session", f"Времена группы {row.group_num} вне контрольного сеанса", row)


def assess_release(
    groups: Optional[Fragment], sessions: Optional[Fragment] = None, *,
    previous_sessions: Optional[Sequence[SessionRow]] = None,
    expected_groups: Optional[Collection[int]] = None,
    schedule: Optional[int] = None, expected_window=None, max_duration=None, max_check_delay=None,
    tolerance_kg=None, outside_kg=Decimal("0"), allow_midnight=False, allow_zero=False,
    group_date_basis="end",
) -> Assessment:
    """Проверяет состав, интервалы и баланс, сохраняя самостоятельный сигнал MSes."""
    _check_policy(expected_window, max_duration, max_check_delay, tolerance_kg, outside_kg, group_date_basis)
    if sessions is None and groups is not None and groups.kind != "groups":
        sessions = groups
    origins = tuple(fragment for fragment in (groups, sessions) if fragment is not None)
    start = origins[0].start if origins else 0
    end = origins[0].end if origins else 0
    issues = list(groups.issues if groups else ())
    if sessions is not None and sessions is not groups:
        issues.extend(sessions.issues)
    if sessions:
        issues.extend(Issue("skipped_session", "В строке MSes отсутствует время начала или конца", row.start, row.end)
                      for row in sessions.skipped_sessions)
    new, repeated, conflict = _history(sessions.sessions if sessions else (), previous_sessions, issues)
    control = new[0] if len(new) == 1 else None
    session_start = session_end = group_kg = control_kg = residual = None

    def add(code, message, row=None):
        issues.append(Issue(code, message, row.start if row else start, row.end if row else end))

    def result(status):
        return Assessment(status, tuple(issues), new, repeated, control, session_start, session_end,
                          group_kg, control_kg, residual)

    if conflict or len(new) > 1 or any(issue.code == "duplicate_session" for issue in issues):
        add("ambiguous_session", "Нельзя однозначно выбрать контрольную запись MSes")
        return result("ambiguous")
    if previous_sessions is None:
        add("baseline_missing", "Нет подтверждённой исходной истории MSes")
    if sessions is None or not sessions.sessions:
        invalid = any(issue.code not in ("baseline_missing", "snapshot_unconfirmed") for issue in issues)
        add("session_missing", "Нет читаемой контрольной записи MSes")
        return result("invalid" if invalid else "awaiting_session")
    if control is None:
        if not sessions.trusted or (groups is not None and not groups.trusted):
            return result("invalid")
        return result("diagnostic" if previous_sessions is None else "repeat")
    if schedule is not None and control.schedule != schedule:
        add("wrong_schedule", "MSes относится к другому расписанию", control)
    bounds = _local_interval(control.start_date, control.start_time, control.end_time, allow_midnight)
    if bounds is None or bounds[0] >= bounds[1]:
        bounds = None
        add("session_time_ambiguous", "Не удалось однозначно определить границы фактического сеанса", control)
    else:
        session_start, session_end = bounds
        checked = datetime.combine(control.check_date, control.check_time)
        if groups is not None and groups.report_at is not None and groups.report_at < checked:
            add("report_before_check", "Время формирования отчёта предшествует контрольной проверке", control)
        if max_duration is not None and session_end - session_start > max_duration:
            add("session_duration", "Фактический сеанс длиннее подтверждённого предела", control)
        if checked < session_end or (max_check_delay is not None and checked - session_end > max_check_delay):
            add("check_time", "Время проверки несовместимо с концом фактического сеанса", control)
        if expected_window is not None and not (expected_window[0] <= session_start < session_end <= expected_window[1]):
            add("session_outside_plan", "MSes вне ожидаемого планового интервала", control)

    if groups is None or not groups.groups:
        add("groups_missing", "Для наблюдения MSes отсутствует читаемый групповой срез", control)
        return result("missing_groups")
    if not groups.trusted or not sessions.trusted:
        return result("invalid")
    actual = {row.group_num for row in groups.groups}
    expected = actual if expected_groups is None else set(expected_groups)
    _assess_groups(groups.groups, expected, bounds, allow_midnight, allow_zero, group_date_basis, add)
    if control.total_milk == 0 and not allow_zero:
        add("unconfirmed_zero", "Нулевая контрольная масса MSes не подтверждена", control)
    if any(row.milk is None or row.unit is None for row in groups.groups):
        return result("invalid")
    with localcontext() as ctx:
        ctx.prec = 48
        group_kg = sum((row.milk * _UNIT_KG[row.unit] for row in groups.groups), Decimal("0"))
        control_kg = control.total_milk * _UNIT_KG[control.unit]
        residual = control_kg - outside_kg - group_kg
        if outside_kg > control_kg or (tolerance_kg is not None and abs(residual) > tolerance_kg):
            add("mass_balance", "Остаток баланса масс в кг выходит за установленный допуск", control)
    if issues:
        return result("invalid")
    if (not expected_groups or schedule is None or expected_window is None or max_duration is None
            or max_check_delay is None or tolerance_kg is None):
        add("policy_missing", "Не заданы все условия сверки состава, расписания, времени и баланса")
        return result("diagnostic")
    return result("candidate")
