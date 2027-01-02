"""Встроенный агент готового Combined для локального приёмника TMR."""

from contextlib import ExitStack, contextmanager
from datetime import timedelta
import errno
import logging
from logging.handlers import RotatingFileHandler
import os
from pathlib import Path
import re
import sqlite3
import stat
from tempfile import NamedTemporaryFile
import threading

from dairyplan_agent import archive, reports
from dairyplan_agent.__main__ import run_background
from dairyplan_agent.agent import valid_mass
from dairyplan_agent.config import Settings, decode_json, fixed_zone, iso_day, read_json, validate_version
from dairyplan_agent.journal import AlreadyRunning, Journal, canonical, digest, exclusive, fingerprint
from dairyplan_agent.transport import Receiver


FORMAT = reports.ReportFormat(date_format="%Y%m%d", time_format="%H:%M", decimal_mark=",")
_BEGIN = re.compile(rb"(?:\xef\xbb\xbf)? *BEGIN *\t *[0-9]{8} *\t *[0-9]{2}:[0-9]{2} *\r?\n")
_DEVICE = re.compile(r"(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)(?:\..*)?", re.I)
_GUARD = threading.Lock()
_WORKERS = {}


class LocalAgentError(ValueError):
    def __init__(self, message, code="invalid"):
        super().__init__(message)
        self.code = code


def _path(value):
    message = "Укажите полный локальный путь к готовому файлу Combined.tsv."
    if not isinstance(value, str) or not 1 <= len(value) <= 240 or not value.isprintable():
        raise LocalAgentError(message)
    if os.name == "nt":
        if not re.match(r"^[A-Za-z]:[\\/]", value):
            raise LocalAgentError(message)
        parts = re.split(r"[\\/]", value[3:])
        if any(not part or part in (".", "..") or part.endswith((" ", ".")) or
               re.search(r'[<>:"|?*]', part) or _DEVICE.fullmatch(part) for part in parts):
            raise LocalAgentError(message)
    elif not value.startswith("/") or value.startswith("//") or any(
            part in ("", ".", "..") or ":" in part or "\\" in part for part in value[1:].split("/")):
        raise LocalAgentError(message)
    path = Path(value)
    if path.name.casefold() != "combined.tsv":
        raise LocalAgentError(message)
    return path


def _unsafe_file():
    return reports.ReportReadError("not_local", "Combined.tsv должен быть обычным файлом на локальном диске.")


@contextmanager
def _windows_file(path):
    import ctypes
    import msvcrt
    from ctypes import wintypes as win

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    drive_type = kernel.GetDriveTypeW
    drive_type.argtypes = [win.LPCWSTR]
    drive_type.restype = win.UINT
    query_drive = kernel.QueryDosDeviceW
    query_drive.argtypes = [win.LPCWSTR, win.LPWSTR, win.DWORD]
    query_drive.restype = win.DWORD
    target = ctypes.create_unicode_buffer(4096)
    if drive_type(path.anchor) != 3 or not query_drive(path.drive, target, len(target)) or not re.fullmatch(
            r"\\Device\\HarddiskVolume[0-9]+", target.value, re.IGNORECASE):
        raise _unsafe_file()

    class UnicodeString(ctypes.Structure):
        _fields_ = [("length", win.USHORT), ("maximum_length", win.USHORT), ("buffer", win.LPWSTR)]

    class ObjectAttributes(ctypes.Structure):
        _fields_ = [("length", win.ULONG), ("root", win.HANDLE), ("name", ctypes.POINTER(UnicodeString)),
                    ("flags", win.ULONG), ("security", win.LPVOID), ("quality", win.LPVOID)]

    class IoStatusBlock(ctypes.Structure):
        _fields_ = [("status", win.LPVOID), ("information", ctypes.c_size_t)]

    ntdll = ctypes.WinDLL("ntdll")
    open_file = ntdll.NtOpenFile
    open_file.argtypes = [ctypes.POINTER(win.HANDLE), win.DWORD, ctypes.POINTER(ObjectAttributes),
                          ctypes.POINTER(IoStatusBlock), win.ULONG, win.ULONG]
    open_file.restype = win.LONG
    dos_error = ntdll.RtlNtStatusToDosError
    dos_error.argtypes = [win.LONG]
    dos_error.restype = win.ULONG
    close = kernel.CloseHandle
    close.argtypes = [win.HANDLE]
    close.restype = win.BOOL
    attributes = kernel.GetFileInformationByHandleEx
    attributes.argtypes = [win.HANDLE, ctypes.c_int, win.LPVOID, win.DWORD]
    attributes.restype = win.BOOL
    final_path = kernel.GetFinalPathNameByHandleW
    final_path.argtypes = [win.HANDLE, win.LPWSTR, win.DWORD, win.DWORD]
    final_path.restype = win.DWORD

    absolute = target.value + str(path)[2:]
    name_buffer = ctypes.create_unicode_buffer(absolute)
    name = UnicodeString(len(absolute.encode("utf-16-le")), ctypes.sizeof(name_buffer),
                         ctypes.cast(name_buffer, win.LPWSTR))
    # OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE отклоняет ссылки в любом компоненте за одно открытие.
    obj = ObjectAttributes(ctypes.sizeof(ObjectAttributes), None, ctypes.pointer(name), 0x1040)
    handle = win.HANDLE()
    # GENERIC_READ | SYNCHRONIZE. Обычный файл, синхронное чтение, без отзыва облачного объекта.
    status = open_file(ctypes.byref(handle), 0x80100000, ctypes.byref(obj), ctypes.byref(IoStatusBlock()), 7, 0x400060)
    if status < 0:
        if status & 0xFFFFFFFF == 0xC000050B:  # STATUS_REPARSE_POINT_ENCOUNTERED
            raise _unsafe_file()
        raise ctypes.WinError(dos_error(status))
    try:
        info = (win.DWORD * 2)()
        if not attributes(handle, 9, info, ctypes.sizeof(info)):
            raise ctypes.WinError(ctypes.get_last_error())
        # DEVICE, REPARSE_POINT, OFFLINE и два атрибута облачного отзыва.
        if info[0] & 0x441440:
            raise _unsafe_file()
        actual = ctypes.create_unicode_buffer(1024)
        count = final_path(handle, actual, len(actual), 0)
        if not 0 < count < len(actual) or os.path.normcase(actual.value) != os.path.normcase("\\\\?\\" + str(path)):
            raise _unsafe_file()
        fd = msvcrt.open_osfhandle(handle.value, os.O_RDONLY | os.O_BINARY | os.O_NOINHERIT)
    except BaseException:
        close(handle)
        raise
    try:
        with os.fdopen(fd, "rb", buffering=0, closefd=False) as stream:
            yield stream
    finally:
        os.close(fd)


@contextmanager
def _posix_file(path):
    # Изолированные тесты также работают с обычными путями POSIX.
    with ExitStack() as stack:
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        parent = os.open(path.anchor, flags)
        stack.callback(os.close, parent)
        for part in path.parts[1:-1]:
            parent = os.open(part, flags, dir_fd=parent)
            stack.callback(os.close, parent)
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        stack.callback(os.close, fd)
        with os.fdopen(fd, "rb", buffering=0, closefd=False) as stream:
            yield stream


@contextmanager
def _open_combined(path):
    opener = _windows_file if os.name == "nt" else _posix_file
    with opener(path) as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise _unsafe_file()
        # До архивации должен читаться заголовок отчёта, в том числе после подмены пути.
        first = stream.read(reports.MAX_LINE_BYTES).partition(b"\n")
        if not first[1]:
            code = "changed" if info.st_size < reports.MAX_LINE_BYTES else "data_error"
            raise reports.ReportReadError(code, "Ожидается готовый заголовок Combined.tsv.")
        if not _BEGIN.fullmatch(first[0] + first[1]):
            raise reports.ReportReadError("data_error", "Неверный заголовок Combined.tsv.")
        stream.seek(0)
        yield stream


def _archive_day(value):
    if value is not None:
        try:
            return iso_day(value)
        except ValueError:
            raise LocalAgentError("Укажите календарную дату сверки в формате YYYY-MM-DD.") from None
    return None


def preview(combined_path, *, archive_date=None, archive_mode=False, details=False):
    """Проверяет готовый Combined. Дополнительные сведения нужны для повторной проверки выборки."""
    selected = _archive_day(archive_date)
    path = _path(combined_path)
    try:
        chunk = reports.read_chunk(path, limit=reports.MAX_READ_BYTES, opener=_open_combined)
    except reports.ReportReadError as exc:
        messages = {
            "missing": "Файл Combined.tsv не найден. Проверьте путь и завершение выгрузки.",
            "busy": "Файл Combined.tsv занят. Повторите после завершения выгрузки.",
            "changed": "Дождитесь завершения записи Combined.tsv и повторите проверку.",
            "not_local": "Выберите обычный Combined.tsv на локальном диске, без ссылок и сетевых папок.",
            "data_error": "Файл не соответствует формату готового Combined.tsv.",
        }
        raise LocalAgentError(messages.get(exc.code, "Не удалось открыть Combined.tsv. Проверьте путь и права доступа.")) from None
    full = chunk.end == chunk.stamp.size
    parsed = reports.parse_combined(chunk.data, fmt=FORMAT, final=full)
    frames = [part for part in parsed.fragments if archive.valid_structure(part)]
    if not frames or frames[0].start != 0:
        raise LocalAgentError("В Combined.tsv нужен завершённый отчёт в UTF-8 с датами YYYYMMDD, временем до минут и десятичной запятой.")
    if (selected or archive_mode) and (not full or len(parsed.fragments) != 1):
        raise LocalAgentError("Для архивной сверки выберите Combined.tsv с одним завершённым отчётом размером до 1 МиБ.")
    dates = {(row.start_date or row.check_date).isoformat() for part in frames
             for row in reports.archive_sessions(part, FORMAT)
             if valid_mass(row.total_milk, row.unit) and 1900 <= (row.start_date or row.check_date).year <= 9998}
    if selected and archive_date not in dates:
        raise LocalAgentError("В Combined.tsv нет читаемых строк MSes за выбранную дату начала.")
    result = {"dates": sorted(dates, reverse=True)[:366]}
    if details:
        latest = frames[-1]
        # Даты и расписания берём из первого МиБ, счётчик — из последней закрытой порции.
        tail = chunk
        while tail.end < chunk.stamp.size:
            pending = parsed.pending
            try:
                tail = reports.read_chunk(path, tail.end, previous=chunk.stamp, anchor=tail.anchor,
                                          limit=reports.MAX_READ_BYTES, opener=_open_combined)
            except reports.ReportReadError:
                raise LocalAgentError("Дождитесь завершения записи Combined.tsv и повторите проверку.") from None
            if tail.stamp != chunk.stamp or not tail.data:
                raise LocalAgentError("Дождитесь завершения записи Combined.tsv и повторите проверку.")
            parsed = reports.parse_combined((pending.raw if pending else b"") + tail.data,
                                            offset=pending.start if pending else tail.start,
                                            fmt=FORMAT, final=tail.end == chunk.stamp.size)
            latest = next((part for part in reversed(parsed.fragments) if archive.valid_structure(part)), latest)
        result.update(previewBytes=chunk.end, fileBytes=chunk.stamp.size, checksum=digest(chunk.data),
                      schedulesComplete=full and len(frames) == len(parsed.fragments),
                      skippedSessions=len(latest.skipped_sessions))
    return result


def _profile_dir(data_dir, db_id, epoch):
    if any(not isinstance(value, str) or not value.strip() or len(value) > 200 for value in (db_id, epoch)):
        raise LocalAgentError("Приёмник DairyPlan не сообщил базу и эпоху.")
    root = Path(data_dir).resolve() / "dairyplan-local"
    return root, root / fingerprint([db_id, epoch])


def _load_profile(directory):
    try:
        document, _ = read_json(directory / "profile.json")
        if not isinstance(document, dict) or document.keys() != {"schema", "combinedPath", "archiveDate", "identity"}:
            raise ValueError()
        if type(document["schema"]) is not int or document["schema"] != 1:
            raise ValueError()
        _path(document["combinedPath"])
        _archive_day(document["archiveDate"])
        return document
    except FileNotFoundError:
        return None
    except (OSError, ValueError, RecursionError):
        raise LocalAgentError("Не удалось прочитать профиль локального агента DairyPlan.", "unavailable") from None


def _write_profile(directory, document):
    directory.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=directory, delete=False) as temp:
        name = Path(temp.name)
        try:
            temp.write(canonical(document).encode("utf-8"))
            temp.flush()
            os.fsync(temp.fileno())
        except BaseException:
            temp.close()
            name.unlink(missing_ok=True)
            raise
    try:
        name.replace(directory / "profile.json")
    finally:
        name.unlink(missing_ok=True)


def has_profile(*, data_dir, db_id, epoch):
    _, directory = _profile_dir(data_dir, db_id, epoch)
    return (directory / "profile.json").is_file()


def _versions(values):
    if not isinstance(values, list) or not values:
        raise LocalAgentError("Нет зарегистрированного расписания DairyPlan.", "unavailable")
    try:
        versions = decode_json(canonical(values).encode("utf-8"))
        for index, version in enumerate(versions, 1):
            validate_version(version, index)
            if index > 1:
                previous = versions[index - 2]
                if version["from"] <= previous["from"] or any(version[key] != previous[key] for key in (
                        "sourceId", "sourceEpoch", "streamId", "scope", "dayStart", "offset")):
                    raise ValueError()
    except (ValueError, TypeError, RecursionError):
        raise LocalAgentError("Расписание приёмника несовместимо с локальным профилем DairyPlan.", "conflict") from None
    return versions


def _settings(directory, profile, versions, port, db_id, epoch):
    day = _archive_day(profile["archiveDate"])
    work = directory / (f"archive-{day}" if day else "combined")
    return Settings(journal=work / "agent.sqlite3", evidence=work / "evidence",
                    inputs={"combined": _path(profile["combinedPath"])}, format=FORMAT,
                    versions=versions, zone=fixed_zone(versions[0]["offset"]),
                    receiver=f"http://127.0.0.1:{port}", binding={"dbId": db_id, "epoch": epoch},
                    token_file=None, ca_file=None, poll=3, timeout=2, max_check_delay=timedelta(minutes=30),
                    archive_date=day, report_opener=_open_combined)


def _safe_local(path, *, directory=False):
    info = path.lstat()
    if (getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT or
            not (stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode) and info.st_nlink == 1)):
        raise LocalAgentError("Проверьте исходный каталог журнала DairyPlan.", "conflict")


def _validate_files(root, directory, settings):
    for folder in (root, directory, settings.journal.parent):
        _safe_local(folder, directory=True)
    _safe_local(directory / "profile.json")
    _safe_local(settings.journal)
    for suffix in ("-wal", "-shm", "-journal"):
        path = Path(str(settings.journal) + suffix)
        if os.path.lexists(path):
            _safe_local(path)


@contextmanager
def local_journal(data_dir, profile, versions, port, epoch, *, initialize=False):
    """Зафиксированный при первичной регистрации каталог переживает смену эпохи."""
    db_id = profile["dbId"]
    root, directory = _profile_dir(data_dir, db_id, profile.get("journalEpoch") or profile["epoch"])
    versions = _versions(versions)
    settings = _settings(directory, profile, versions, port, db_id, epoch)
    expected = dict(schema=1, combinedPath=str(settings.inputs["combined"]),
                    archiveDate=profile["archiveDate"], identity=settings.identity)
    if initialize:
        root.mkdir(parents=True, exist_ok=True)
    _safe_local(root, directory=True)
    if os.path.lexists(root / "agent.lock"):
        _safe_local(root / "agent.lock")
    with exclusive(root / "agent.lock"):
        if initialize and not os.path.lexists(directory):
            _write_profile(directory, expected)
        _safe_local(directory, directory=True)
        _safe_local(directory / "profile.json")
        if _load_profile(directory) != expected:
            raise LocalAgentError("Источник журнала изменился.", "conflict")
        create = initialize and not os.path.lexists(settings.journal.parent)
        if create:
            settings.journal.parent.mkdir()
        else:
            _validate_files(root, directory, settings)
        journal = Journal(settings, existing=not create, maintenance=not create)
        try:
            journal.check_versions(versions)
            yield journal
        finally:
            journal.close()


def interrupt(data_dir):
    root = Path(data_dir).resolve() / "dairyplan-local"
    with _GUARD:
        worker = _WORKERS.get(root)
        if worker:
            worker.stop.set()


class _Stop(threading.Event):
    def __init__(self, shutdown):
        super().__init__()
        self.shutdown = shutdown

    def is_set(self):
        return super().is_set() or self.shutdown.is_set()


class _LocalJournal(Journal):
    @contextmanager
    def tx(self):
        with super().tx():
            yield
            if getattr(self, "stop", None) and self.stop.is_set():
                raise InterruptedError()

    def pause(self, code):
        super().pause(code)
        raise LocalAgentError("Доставка приостановлена. Сверьте журнал с архивом.", "conflict")


def _temporary(exc):
    return (isinstance(exc, sqlite3.OperationalError) and
            (getattr(exc, "sqlite_errorcode", 0) & 255) in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED)
            or isinstance(exc, OSError) and (exc.errno in (errno.EBUSY, errno.EAGAIN, errno.EINTR, errno.ETIMEDOUT)
                                             or getattr(exc, "winerror", None) in (32, 33)))


class _Worker(threading.Thread):
    def __init__(self, settings, token, stop, lock, directory, root, on_conflict):
        super().__init__(name="DairyPlan local agent", daemon=True)
        self.settings = settings
        self.stop = _Stop(stop)
        self.lock = lock
        self.root = root
        self.on_conflict = on_conflict
        self.receiver = Receiver(settings, token=token, stop=self.stop)
        self.error = None
        self.state = "starting"
        self.loaded = None
        self.log = logging.Logger("DairyPlan local agent", logging.INFO)
        self.handler = RotatingFileHandler(directory / "agent.log", maxBytes=2 * 1024 * 1024,
                                           backupCount=3, encoding="utf-8")
        self.handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
        self.log.addHandler(self.handler)

    def run(self):
        try:
            for attempt in range(4):
                if self.stop.is_set():
                    return
                try:
                    journal = _LocalJournal(self.settings, existing=True)
                    try:
                        journal.stop = self.stop
                        if journal.get("pause"):
                            raise LocalAgentError("Требуется сверка журнала.", "conflict")
                        self.loaded = self.settings.versions[-1]["version"]
                        self.state, self.error = "running", None
                        self.log.info("Локальный агент DairyPlan запущен.")
                        run_background(journal, self.receiver, self.log, stop=self.stop)
                        if not self.stop.is_set():
                            self.error = "Цикл обмена завершён. Повторите запуск агента."
                        return
                    finally:
                        journal.close()
                except Exception as exc:
                    if self.stop.is_set():
                        return
                    temporary = _temporary(exc)
                    if temporary and attempt < 3:
                        self.state, self.error = "retrying", "Журнал временно занят. Повторяем запуск."
                        self.stop.wait(2 ** attempt)
                        continue
                    if not temporary and self.on_conflict and not self.stop.is_set():
                        try:
                            self.on_conflict()
                        except Exception:
                            self.log.error("Не удалось записать приостановку на приёмнике.")
                    self.error = ("Журнал занят. Освободите его и повторите запуск." if temporary else
                                  "Обмен остановлен. Сверьте исходный журнал, профиль и календарь DairyPlan с копией базы.")
                    self.state = "stopped" if temporary else "blocked"
                    self.log.error(self.error)
                    return
        finally:
            if self.state != "blocked":
                self.state = "stopped"
            self.close()
            with _GUARD:
                if _WORKERS.get(self.root) is self:
                    del _WORKERS[self.root]

    def close(self):
        self.handler.close()
        self.lock.close()


def start(*, data_dir, port, db_id, epoch, versions, agent_token,
          combined_path=None, archive_date=None, stop=None, prevalidated=False, journal_epoch=None, on_conflict=None):
    """Возвращает поток либо None. prevalidated предназначен для уже проверенного профиля сервера."""
    root, directory = _profile_dir(data_dir, db_id, journal_epoch or epoch)
    if combined_path is None and archive_date is not None:
        raise LocalAgentError("Дата сверки указывается при настройке отчёта Combined.tsv.")
    _archive_day(archive_date)
    if combined_path is None and not has_profile(data_dir=data_dir, db_id=db_id, epoch=journal_epoch or epoch):
        return None
    if type(port) is not int or not 1 <= port <= 65535 or not isinstance(agent_token, str) or not (
            32 <= len(agent_token) <= 512 and all(33 <= ord(char) <= 126 for char in agent_token)):
        raise LocalAgentError("Не удалось подключить локальный агент к приёмнику DairyPlan.", "unavailable")
    if stop is None:
        stop = threading.Event()
    if stop.is_set():
        raise LocalAgentError("Локальный приёмник DairyPlan останавливается.", "unavailable")
    versions = _versions(versions)
    identity = {key: versions[0][key] for key in ("sourceId", "sourceEpoch", "streamId", "scope")}
    requested = None if combined_path is None else {
        "schema": 1, "combinedPath": str(_path(combined_path)), "archiveDate": archive_date, "identity": identity,
    }
    with _GUARD:
        active = _WORKERS.get(root)
        if active and active.is_alive():
            old = active.settings
            if (old.binding == {"dbId": db_id, "epoch": epoch} and old.identity == identity and
                    old.versions == versions and old.receiver == f"http://127.0.0.1:{port}" and
                    not active.stop.is_set() and
                    (requested is None or requested == _load_profile(directory))):
                return active
            raise LocalAgentError("Другой локальный профиль DairyPlan уже запущен.", "conflict")
        lock = ExitStack()
        handed_off = False
        try:
            root.mkdir(parents=True, exist_ok=True)
            _safe_local(root, directory=True)
            if os.path.lexists(root / "agent.lock"):
                _safe_local(root / "agent.lock")
            lock.enter_context(exclusive(root / "agent.lock"))
            if journal_epoch:
                _safe_local(directory, directory=True)
                _safe_local(directory / "profile.json")
            profile = _load_profile(directory)
            if requested is not None:
                if profile is not None and requested != profile:
                    raise LocalAgentError("Готовый профиль DairyPlan уже закреплён. Смена источника требует отдельной сверки.", "conflict")
                if profile is None:
                    if not prevalidated:
                        preview(combined_path, archive_date=archive_date)
                    _write_profile(directory, requested)
                    profile = requested
            if profile is None or profile["identity"] != identity:
                raise LocalAgentError("Источник приёмника отличается от сохранённого локального профиля DairyPlan.", "conflict")
            settings = _settings(directory, profile, versions, port, db_id, epoch)
            work = settings.journal.parent
            if journal_epoch:
                _validate_files(root, directory, settings)
            if not journal_epoch and not work.exists():
                work.mkdir()
                Journal(settings).close()
            worker = _Worker(settings, agent_token, stop, lock, work, root, on_conflict)
            try:
                worker.start()
            except RuntimeError:
                worker.close()
                raise LocalAgentError("Не удалось запустить локальный агент DairyPlan.", "unavailable") from None
            _WORKERS[root] = worker
            handed_off = True
            return worker
        except AlreadyRunning:
            raise LocalAgentError("Другой экземпляр локального агента DairyPlan уже запущен.", "conflict") from None
        except FileNotFoundError:
            raise LocalAgentError("Не найден исходный профиль или журнал DairyPlan.", "conflict") from None
        except OSError:
            raise LocalAgentError("Не удалось открыть локальный профиль DairyPlan в папке данных.", "unavailable") from None
        finally:
            if not handed_off:
                lock.close()
