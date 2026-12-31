"""Настройки агента и календарь зарегистрированного приёмником источника."""

import json
import re
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit

from .reports import ReportFormat

ID = re.compile(r"[A-Za-z0-9_.-]{1,80}\Z")
OFFSET = re.compile(r"([+-])(0[0-9]|1[0-4]):([0-5][0-9])\Z")
CLOCK = re.compile(r"([01][0-9]|2[0-3]):[0-5][0-9]\Z")


class ConfigError(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise ConfigError(message)


def identifier(value):
    return isinstance(value, str) and ID.fullmatch(value) is not None


def integer(value, minimum, maximum):
    return type(value) is int and minimum <= value <= maximum


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "Повтор поля JSON.")
        result[key] = value
    return result


def read_json(path, limit=262144):
    with path.open("rb") as stream:
        raw = stream.read(limit + 1)
    require(len(raw) <= limit, "Превышен размер JSON.")
    return decode_json(raw), raw


def decode_json(raw):
    def invalid_constant(_value):
        raise ConfigError("Недопустимое число JSON.")
    return json.loads(raw.decode("utf-8-sig"), object_pairs_hook=unique_object,
                      parse_constant=invalid_constant)


def iso_day(value):
    require(isinstance(value, str) and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value),
            "Ожидается дата YYYY-MM-DD.")
    day = date.fromisoformat(value)
    require(1900 <= day.year <= 9998, "Дата вне поддерживаемого диапазона.")
    return day


def clock(value):
    require(isinstance(value, str) and CLOCK.fullmatch(value), "Ожидается время HH:mm.")
    return time.fromisoformat(value)


def fixed_zone(value):
    match = OFFSET.fullmatch(value) if isinstance(value, str) else None
    require(match and value != "-00:00", "Ожидается фиксированное смещение ±HH:MM.")
    sign, hours, minutes = match.groups()
    delta = timedelta(hours=int(hours), minutes=int(minutes))
    require(delta <= timedelta(hours=14), "Смещение выходит за пределы 14 часов.")
    return timezone(delta if sign == "+" else -delta)


@dataclass(frozen=True)
class Plan:
    version: dict
    day: date
    slot: str
    start: datetime
    end: datetime

    @property
    def deadline(self):
        return self.end + timedelta(minutes=self.version["graceMinutes"])

    @property
    def address(self):
        return {"date": self.day.isoformat(), "slot": self.slot}


@dataclass(frozen=True)
class Settings:
    journal: Path
    evidence: Path
    inputs: dict
    format: ReportFormat
    versions: list
    zone: timezone
    receiver: str
    binding: dict
    token_file: Path
    ca_file: object
    poll: int
    timeout: int
    max_check_delay: timedelta
    capture: object = None
    observer: object = None
    archive_date: date = None
    report_opener: object = None

    @property
    def identity(self):
        cfg = self.versions[0]
        return {key: cfg[key] for key in ("sourceId", "sourceEpoch", "streamId", "scope")}

    @property
    def first_day(self):
        return iso_day(self.versions[0]["from"])

    def timestamp(self, value):
        require(isinstance(value, str), "Ожидается время источника со смещением.")
        stamp = datetime.fromisoformat(value)
        require(stamp.tzinfo is not None and stamp.astimezone(self.zone).isoformat(timespec="seconds") == value,
                "Время не соответствует фиксированному смещению источника.")
        return stamp

    def version_for(self, day):
        return next((version for version in reversed(self.versions)
                     if iso_day(version["from"]) <= day), None)

    def plans(self, day):
        version = self.version_for(day)
        if version is None:
            return ()
        cut = clock(version["dayStart"])
        plans = []
        for slot in version["slots"]:
            start = clock(slot["start"])
            end = clock(slot["end"])
            midnight = day + timedelta(days=start < cut)
            start_at = datetime.combine(midnight, start, self.zone)
            end_at = datetime.combine(midnight + timedelta(days=end <= start), end, self.zone)
            plans.append(Plan(version, day, slot["id"], start_at, end_at))
        return tuple(plans)

    def around(self, start):
        return self.plans(start.date() - timedelta(days=1)) + self.plans(start.date())


def validate_version(version, index):
    fields = {"version", "sourceId", "sourceEpoch", "streamId", "scope", "from", "offset", "dayStart",
              "schedule", "staleSeconds", "graceMinutes", "toleranceG", "allowZero", "slots", "mappings"}
    require(isinstance(version, dict) and version.keys() == fields, "Неверные поля версии календаря.")
    require(type(version["version"]) is int and version["version"] == index, "Нарушен порядок версий.")
    require(all(identifier(version[key]) for key in ("sourceId", "sourceEpoch", "streamId", "scope")),
            "Неверный идентификатор источника.")
    iso_day(version["from"])
    fixed_zone(version["offset"])
    cut = clock(version["dayStart"])
    for key, lower, upper in (("schedule", 0, 65535), ("staleSeconds", 10, 86400),
                              ("graceMinutes", 0, 1440), ("toleranceG", 0, 1000000)):
        require(integer(version[key], lower, upper), "Число вне диапазона в календаре.")
    require(type(version["allowZero"]) is bool, "allowZero должно быть логическим значением.")

    def minutes(value):
        return value.hour * 60 + value.minute

    windows = []
    require(isinstance(version["slots"], list) and 1 <= len(version["slots"]) <= 24,
            "Укажите от 1 до 24 плановых интервалов.")
    for row in version["slots"]:
        require(isinstance(row, dict) and row.keys() == {"id", "start", "end"} and identifier(row["id"]),
                "Неверные поля планового интервала.")
        start = (minutes(clock(row["start"])) - minutes(cut)) % 1440
        end = (minutes(clock(row["end"])) - minutes(cut)) % 1440 or 1440
        require(start < end and row["start"] != row["end"], "Интервал выходит за хозяйственные сутки.")
        require(all(row["id"] != label and (end <= left or start >= right)
                    for left, right, label in windows), "Интервалы пересекаются или имеют одинаковое имя.")
        windows.append((start, end, row["id"]))

    groups = set()
    group_ids = set()
    names = set()
    require(isinstance(version["mappings"], list) and 1 <= len(version["mappings"]) <= 500,
            "Укажите от 1 до 500 групп.")
    for row in version["mappings"]:
        require(isinstance(row, dict) and row.keys() == {"group", "groupId", "name"} and
                integer(row["group"], 0, 999999) and identifier(row["groupId"]) and
                isinstance(row["name"], str) and 1 <= len(row["name"]) <= 200 and
                row["name"].strip() == row["name"] and row["name"].isprintable(), "Неверное соответствие группы.")
        name = row["name"].casefold()
        gid = row["groupId"].casefold()
        require(row["group"] not in groups and gid not in group_ids and name not in names,
                "Соответствия групп должны быть однозначными.")
        groups.add(row["group"])
        group_ids.add(gid)
        names.add(name)


def validate_url(value):
    require(isinstance(value, str) and not re.search(r"[\s\x00-\x1f]", value), "Неверный адрес сервера.")
    url = urlsplit(value)
    require(url.scheme in ("http", "https") and url.hostname and url.port != 0 and
            not url.username and url.password is None and "@" not in url.netloc and
            url.path in ("", "/") and not url.query and not url.fragment, "Неверный адрес сервера.")
    require(url.scheme == "https" or url.hostname in ("127.0.0.1", "::1"),
            "Открытый HTTP разрешён только для 127.0.0.1 и ::1.")
    return value.rstrip("/")


def load(path, *, archive_date=None):
    try:
        data, _ = read_json(path)
    except OSError:
        raise ConfigError(f"Не удалось прочитать файл настроек {str(path)!r}.") from None
    except (ValueError, RecursionError):
        raise ConfigError(f"Некорректный JSON в файле настроек {str(path)!r}. Проверьте синтаксис и UTF-8.") from None
    fields = {"journal", "evidenceDir", "inputs", "format", "receiver", "versions",
              "pollSeconds", "timeoutSeconds", "maxCheckDelayMinutes"}
    require(isinstance(data, dict) and fields <= data.keys() <= fields | {"capture", "observer", "archiveDate"},
            "Неверный набор полей конфигурации.")
    if "archiveDate" in data or archive_date is not None:
        require("archiveDate" not in data or archive_date is None or archive_date == data["archiveDate"],
                "Дата команды расходится с archiveDate в настройках.")
        try:
            archive_date = iso_day(data.get("archiveDate", archive_date))
        except ValueError:
            field = "archiveDate" if "archiveDate" in data else "--date"
            raise ConfigError(f"Укажите действительную календарную дату YYYY-MM-DD в {field}.") from None
    if archive_date:
        require("capture" not in data and "observer" not in data,
                "Для сверки архива нужен отдельный профиль без capture и observer.")

    def local(value):
        require(isinstance(value, str) and value.strip(), "Пустой путь в конфигурации.")
        entry = Path(value)
        path_value = (path.parent / entry).resolve()
        require(not str(path_value).startswith(("\\\\", "//")), "Требуются локальные пути.")
        return path_value

    versions = data["versions"]
    require(isinstance(versions, list) and versions, "Нет версий расписания.")
    for i, version in enumerate(versions, 1):
        validate_version(version, i)
        if i > 1:
            prior = versions[i - 2]
            require(version["from"] > prior["from"], "Даты версий должны строго возрастать.")
            for field in ("sourceId", "sourceEpoch", "streamId", "scope", "dayStart", "offset"):
                require(version[field] == prior[field], "Смена постоянных параметров требует отдельного потока.")
    inputs = data["inputs"]
    require(isinstance(inputs, dict) and inputs and inputs.keys() <= {"combined", "groups", "sessions"}
            and ("combined" in inputs or "sessions" in inputs), "Нет источника строк MSes.")
    inputs = {key: local(value) for key, value in inputs.items()}
    fmt = data["format"]
    require(isinstance(fmt, dict) and {"encoding", "date_format", "decimal_mark"} <= fmt.keys() <=
            {"encoding", "date_format", "decimal_mark", "time_format"},
            "Укажите формат DPList.")
    require(all(isinstance(value, str) for value in fmt.values()), "Неверные значения формата DPList.")
    receiver = data["receiver"]
    mandatory = {"url", "dbId", "epoch", "tokenFile"}
    require(isinstance(receiver, dict) and mandatory <= receiver.keys() <= mandatory | {"caFile"},
            "Неверные поля приёмника.")
    for field in ("dbId", "epoch"):
        value = receiver[field]
        require(isinstance(value, str) and value.strip() and len(value) <= 200,
                "Укажите dbId и epoch приёмника.")
    require(integer(data["pollSeconds"], 1, min(v["staleSeconds"] for v in versions) - 1) and
            integer(data["timeoutSeconds"], 1, 30) and
            data["pollSeconds"] + data["timeoutSeconds"] < min(v["staleSeconds"] for v in versions) and
            integer(data["maxCheckDelayMinutes"], 1, 1439), "Неверный интервал опроса или ожидания.")
    journal = local(data["journal"])
    evidence = local(data["evidenceDir"])
    token = local(receiver["tokenFile"])
    url = validate_url(receiver["url"])
    ca = local(receiver["caFile"]) if "caFile" in receiver else None
    paths = [journal, evidence, token, path.resolve(), *inputs.values()]
    capture = None
    if "capture" in data:
        capture = data["capture"]
        require(isinstance(capture, dict) and capture.keys() == {"feed", "installation", "maxSealSeconds"} and
                identifier(capture["installation"]) and integer(capture["maxSealSeconds"], 1, 300) and
                set(inputs) == {"combined"}, "Захват требует единственного входа Combined и профиля установки.")
        capture = {**capture, "feed": local(capture["feed"])}
        paths.append(capture["feed"])
    if ca is not None:
        paths.append(ca)
    observer = None
    if "observer" in data:
        observer = data["observer"]
        require(isinstance(observer, dict) and {"timedEvents"} <= observer.keys() <= {"timedEvents", "export"},
                "Укажите observer.timedEvents и, для проверенного стенда, observer.export.")
        timed_events = local(observer["timedEvents"])
        paths.append(timed_events)
        observer = {**observer, "timedEvents": timed_events}
        if "export" in observer:
            export = observer["export"]
            file_fields = {"executable", "combinedReport", "sessionsReport", "combinedOutput", "sessionsOutput"}
            require(capture and fmt.get("time_format", "%H:%M:%S") == "%H:%M:%S" and
                    len({version["schedule"] for version in versions}) == 1 and
                    isinstance(export, dict) and export.keys() == file_fields | {"logLagSeconds", "markSeconds"},
                    "Управляемый экспорт требует capture, секундной точности и одного расписания.")
            lag, mark = export["logLagSeconds"], export["markSeconds"]
            require(integer(lag, 1, 30) and integer(mark, data["pollSeconds"], 86400) and
                    data["pollSeconds"] + lag < capture["maxSealSeconds"] and
                    mark + lag + data["pollSeconds"] + data["timeoutSeconds"] < min(v["staleSeconds"] for v in versions),
                    "Периоды управляемого экспорта не укладываются в окно свежести.")
            export = {**export, **{key: local(export[key]) for key in file_fields}}
            require(export["executable"].name.lower() == "dplist.exe" and
                    all(export[key].suffix.lower() == ".rfa" for key in ("combinedReport", "sessionsReport")) and
                    all(export[key].suffix.lower() == ".tsv" for key in ("combinedOutput", "sessionsOutput")),
                    "Укажите DPList.exe, два фиксированных RFA и два отдельных временных TSV.")
            paths.extend(export[key] for key in file_fields)
            observer["export"] = export
    if capture:
        feed_dir = capture["feed"].parent
        require(not any(entry.parent == feed_dir and re.fullmatch(r"MSes-[0-9]+\.tsv", entry.name, re.I)
                        for entry in paths), "Имена MSes-<seq>.tsv зарезервированы для захвата.")
    require(len(set(paths)) == len(paths), "Пути файлов и папок должны различаться.")
    require(all(evidence not in entry.parents for entry in paths if entry != evidence),
            "Папка свидетельств должна быть отдельной.")
    return Settings(journal, evidence, inputs, ReportFormat(**fmt), versions, fixed_zone(versions[0]["offset"]),
                    url, {"dbId": receiver["dbId"], "epoch": receiver["epoch"]}, token, ca,
                    data["pollSeconds"], data["timeoutSeconds"], timedelta(minutes=data["maxCheckDelayMinutes"]),
                    capture, observer, archive_date)


def read_token(path):
    try:
        with path.open("rb") as stream:
            value = stream.read(513).strip(b"\r\n")
    except OSError:
        raise ConfigError(f"Не удалось прочитать файл токена агента {str(path)!r}. Проверьте receiver.tokenFile и права.") from None
    require(32 <= len(value) <= 512 and all(33 <= char <= 126 for char in value),
            "В отдельном файле требуется ASCII-токен агента длиной 32–512 знаков.")
    return value.decode("ascii")
