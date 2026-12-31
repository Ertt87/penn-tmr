"""Долговечный локальный архив, очередь и исключительный запуск."""

import hashlib
import json
import os
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone

from .config import ConfigError, require

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS versions (version INTEGER PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS generations (
    input TEXT NOT NULL, generation INTEGER NOT NULL, reason TEXT NOT NULL,
    started TEXT NOT NULL, PRIMARY KEY (input, generation)
);
CREATE TABLE IF NOT EXISTS cursors (
    input TEXT PRIMARY KEY, generation INTEGER NOT NULL, position INTEGER NOT NULL,
    stamp TEXT, anchor BLOB NOT NULL, pending_start INTEGER NOT NULL,
    pending BLOB NOT NULL, blocked INTEGER NOT NULL, error TEXT
);
CREATE TABLE IF NOT EXISTS chunks (
    input TEXT NOT NULL, generation INTEGER NOT NULL, start INTEGER NOT NULL,
    end INTEGER NOT NULL, raw BLOB NOT NULL, sha256 TEXT NOT NULL,
    PRIMARY KEY (input, generation, start)
);
CREATE TABLE IF NOT EXISTS fragments (
    input TEXT NOT NULL, generation INTEGER NOT NULL, start INTEGER NOT NULL,
    end INTEGER NOT NULL, kind TEXT NOT NULL, sha256 TEXT NOT NULL, issues TEXT NOT NULL,
    PRIMARY KEY (input, generation, start, end)
);
CREATE TABLE IF NOT EXISTS evidence (
    id TEXT PRIMARY KEY, raw BLOB NOT NULL, sha256 TEXT NOT NULL,
    kind TEXT NOT NULL, summary TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS previews (
    key TEXT PRIMARY KEY, reports TEXT NOT NULL, row_fingerprint TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS observations (
    key TEXT PRIMARY KEY, origin TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    identity TEXT NOT NULL, fingerprint TEXT NOT NULL, seq INTEGER NOT NULL,
    day TEXT NOT NULL, slot TEXT NOT NULL, PRIMARY KEY (identity, fingerprint),
    FOREIGN KEY (seq) REFERENCES events(seq)
);
CREATE INDEX IF NOT EXISTS sessions_slot ON sessions(day, slot);
CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY, topic TEXT NOT NULL UNIQUE, body BLOB NOT NULL, hash TEXT NOT NULL,
    archive TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS receipts (
    delivery INTEGER NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY (delivery, seq), FOREIGN KEY (seq) REFERENCES events(seq)
);
CREATE TABLE IF NOT EXISTS operations (
    id INTEGER PRIMARY KEY, at TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL
);
"""


def canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def fingerprint(value):
    return digest(canonical(value).encode("utf-8"))


def utc_now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class AlreadyRunning(ConfigError):
    pass


@contextmanager
def exclusive(path):
    """Блокировка снимается ОС даже при аварийном завершении."""
    with path.open("a+b") as lock:
        lock.seek(0, os.SEEK_END)
        if not lock.tell():
            lock.write(b"\0")
            lock.flush()
        lock.seek(0)
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise AlreadyRunning("Журнал уже открыт другим экземпляром агента.") from None
        yield


class Journal:
    def __init__(self, settings, *, maintenance=False, read_only=False, existing=False):
        self.settings = settings
        path = str(settings.journal)
        if read_only or existing:
            path = settings.journal.as_uri() + ("?mode=ro" if read_only else "?mode=rw")
        self.db = sqlite3.connect(path, uri=read_only or existing, timeout=5, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        try:
            if read_only:
                self.validate_source(maintenance)
                require(self.get("binding") == settings.binding,
                        "Привязка приёмника расходится с журналом. Требуется сверка базы и эпохи.")
                return
            mode = self.db.execute("PRAGMA journal_mode=WAL").fetchone()[0]
            self.db.execute("PRAGMA synchronous=FULL")
            self.db.execute("PRAGMA foreign_keys=ON")
            require(mode == "wal" and self.db.execute("PRAGMA synchronous").fetchone()[0] == 2,
                    "В журнале не удалось включить SQLite WAL и synchronous=FULL.")
            version = self.db.execute("PRAGMA user_version").fetchone()[0]
            require(version in (0, 1), "Версия схемы журнала не поддерживается.")
            if existing:
                require(version == 1 and self.get("source") is not None and self.get("binding") is not None,
                        "У существующего журнала нет привязки.")
                require(self.db.execute("SELECT 1 FROM versions WHERE version=1").fetchone()
                        and type(self.get("delivery")) is int and self.get("delivery") > 0,
                        "У существующего журнала нет календаря или номера доставки.")
                source, registered = self.validate_source()
                require(source == registered, "Требуется исходный профиль журнала.")
                if maintenance:
                    return
                require(self.get("binding") == settings.binding, "Привязка журнала изменилась.")
            if version == 0:
                self.db.executescript("BEGIN IMMEDIATE;\n" + SCHEMA + "\nPRAGMA user_version=1;\nCOMMIT;")
            self.setup(maintenance)
        except BaseException:
            self.db.close()
            raise

    def close(self):
        self.db.close()

    @contextmanager
    def tx(self):
        self.db.execute("BEGIN IMMEDIATE")
        try:
            yield
            self.db.commit()
        except BaseException:
            self.db.rollback()
            raise

    def get(self, key, default=None):
        row = self.db.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
        return json.loads(row[0]) if row else default

    def put(self, key, value):
        self.db.execute("""INSERT INTO meta VALUES (?,?) ON CONFLICT(key) DO UPDATE
                           SET value=excluded.value WHERE meta.value<>excluded.value""", (key, canonical(value)))

    def input_status(self, name):
        return self.get("inputStatus-" + name, {"code": "ready", "since": None, "overdue": False})

    def validate_source(self, maintenance=False):
        settings = self.settings
        source = {"identity": settings.identity, "inputs": {key: str(path) for key, path in settings.inputs.items()},
                  "format": vars(settings.format), "evidence": str(settings.evidence),
                  "maxCheckDelay": int(settings.max_check_delay.total_seconds())}
        registered = self.get("source")
        if settings.archive_date or (maintenance and registered and registered.get("archiveOnly")):
            source["archiveOnly"] = True
        if registered is None or registered == source:
            return source, registered
        old_inputs = registered.get("inputs", {})
        paths_only = (old_inputs.keys() == source["inputs"].keys() and {**registered, "inputs": source["inputs"]} == source)
        if paths_only:
            unopened = (self.get("binding") == settings.binding and not self.high() and not any(
                self.get(key) for key in ("capture", "observer", "baseline", "manualRun", "pause")) and
                not self.db.execute("SELECT 1 FROM cursors WHERE stamp IS NOT NULL OR position<>0 OR generation<>1").fetchone() and
                not self.db.execute("SELECT 1 FROM evidence LIMIT 1").fetchone())
            require(unopened, "Пути входов расходятся с журналом. Для просмотра укажите исходные пути. "
                              "Для других файлов подготовьте отдельный журнал и согласуйте идентификаторы потока.")
            return source, registered
        raise ConfigError("Параметры источника расходятся с архивом этого потока.")

    def setup(self, maintenance=False):
        settings = self.settings
        with self.tx():
            source, registered = self.validate_source(maintenance)
            if registered is None:
                self.put("source", source)
                self.put("binding", settings.binding)
                self.put("delivery", 1)
            elif registered != source and not maintenance:
                self.put("source", source)
                for name in source["inputs"]:
                    if source["inputs"][name] != registered["inputs"][name]:
                        self.db.execute("DELETE FROM meta WHERE key=?", ("inputStatus-" + name,))
                self.operation("correctUnopenedInputs", {"old": registered["inputs"], "new": source["inputs"]})
                if source.get("archiveOnly"):
                    self.db.execute("DELETE FROM meta WHERE key='archiveScan'")
            self.check_versions(settings.versions, append=True, profile_update=True)

    def check_versions(self, versions, *, append=False, profile_update=False):
        old = list(self.db.execute("SELECT version,data FROM versions ORDER BY version"))
        require(len(versions) >= len(old), "Настройки содержат не все архивные версии календаря.")
        for row, version in zip(old, versions):
            require(row[0] == version["version"] and row[1] == canonical(version), "Архивную версию календаря нельзя изменять.")
        for version in versions[len(old):]:
            if old:
                last_session = self.db.execute("SELECT MAX(day) FROM sessions").fetchone()[0]
                last_missing = self.get("calendarDay")
                known_day = max(filter(None, (last_session, last_missing)), default="")
                if version["from"] <= known_day:
                    # Период начался позже последней сверки календаря: без связи агент читал его по
                    # прежнему профилю. Отправленные события не меняются, приёмник держит их спорными.
                    confirmed = self.get("calendarConfirmed")
                    require(profile_update and confirmed and version["from"] > confirmed,
                            "Новая версия пересекается с уже обработанным календарём.")
                    if append:
                        self.operation("calendarOverlap", {"version": version["version"], "from": version["from"],
                                                           "processed": known_day, "confirmed": confirmed})
            if append:
                self.db.execute("INSERT INTO versions VALUES (?,?)", (version["version"], canonical(version)))

    def high(self):
        return self.db.execute("SELECT COALESCE(MAX(seq),0) FROM events").fetchone()[0]

    def acknowledged(self):
        return self.db.execute("SELECT COALESCE(MAX(seq),0) FROM receipts WHERE delivery=?",
                               (self.get("delivery"),)).fetchone()[0]

    def waiting(self):
        return self.db.execute("""
            SELECT events.* FROM events
            LEFT JOIN receipts ON receipts.delivery=? AND receipts.seq=events.seq
            WHERE receipts.seq IS NULL ORDER BY events.seq LIMIT 1
        """, (self.get("delivery"),)).fetchone()

    def enqueue(self, topic, kind, payload, version, archive):
        previous = self.db.execute("SELECT seq FROM events WHERE topic=?", (topic,)).fetchone()
        if previous:
            return previous[0]
        seq = self.high() + 1
        event = {**self.settings.identity, "schema": 1, "seq": seq, "configVersion": version,
                 "type": kind, "payload": payload}
        body = canonical(event).encode("utf-8")
        self.db.execute("INSERT INTO events VALUES (?,?,?,?,?)", (seq, topic, body, digest(body), canonical(archive)))
        return seq

    def operation(self, kind, data):
        self.db.execute("INSERT INTO operations (at,type,data) VALUES (?,?,?)",
                        (utc_now(), kind, canonical(data)))

    def pause(self, code):
        with self.tx():
            if not self.get("pause"):
                self.put("pause", code)
                self.operation("pause", {"code": code, "binding": self.get("binding"), "highSeq": self.high()})

    def save_receipt(self, receipt):
        with self.tx():
            self.db.execute("INSERT INTO receipts VALUES (?,?,?)",
                            (self.get("delivery"), receipt["seq"], canonical(receipt)))

    def overview(self):
        capture = self.get("capture")
        observer = self.get("observer")
        source = self.get("source")
        return {
            **self.settings.identity, "binding": self.get("binding"), "delivery": self.get("delivery"),
            **({"archiveScan": self.get("archiveScan")} if source.get("archiveOnly") else {}),
            "highSeq": self.high(), "acknowledged": self.acknowledged(), "pause": self.get("pause"),
            "observedThrough": self.get("observedThrough"), "needsHistory": self.get("needsHistory", True),
            "capture": {key: capture.get(key) for key in (
                "seq", "offset", "historySeq", "reportEnd", "halted", "reportBlocked", "reportIssue", "error")}
            if capture else None,
            "observer": {**{key: observer.get(key) for key in (
                            "nativeSeq", "seq", "lineEnd", "partialSince", "through", "reason", "error")},
                         "position": observer["log"]["end"], "pending": len(observer["pending"]),
                         "mode": "controlled" if observer.get("pilot") else "passive"}
            if observer else None,
            "files": [{**dict(row), "path": source["inputs"][row["input"]],
                       "status": self.input_status(row["input"])} for row in self.db.execute(
                "SELECT input,generation,position,pending_start,blocked,error FROM cursors ORDER BY input")],
        }

    def manifest(self):
        return {**self.overview(), "events": [
            dict(row) for row in self.db.execute("SELECT seq,hash FROM events ORDER BY seq")
        ]}

    def reconcile(self, decision):
        with self.tx():
            self.stage_reconcile(decision)

    def verify_archive(self):
        require(self.db.in_transaction and self.db.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
                and not self.db.execute("PRAGMA foreign_key_check").fetchone(),
                "Проверка целостности SQLite завершилась ошибкой.")
        for number, row in enumerate(self.db.execute("SELECT seq,body,hash FROM events ORDER BY seq"), 1):
            require(row["seq"] == number and digest(row["body"]) == row["hash"] and
                    json.loads(row["body"])["seq"] == number,
                    "Обнаружено повреждённое событие.")
        positions = {}
        for row in self.db.execute("SELECT * FROM chunks ORDER BY input,generation,start"):
            key = (row["input"], row["generation"])
            require(row["start"] == positions.get(key, 0) and row["end"] - row["start"] == len(row["raw"])
                    and digest(row["raw"]) == row["sha256"], "Обнаружен разрыв байтового архива.")
            positions[key] = row["end"]
        for row in self.db.execute("SELECT input,generation,position FROM cursors"):
            require(positions.get((row["input"], row["generation"]), 0) == row["position"],
                    "Позиция чтения расходится с байтовым архивом.")

    def stage_reconcile(self, decision):
        self.verify_archive()
        # При возобновлении вся последовательность повторяется с прежними ключами.
        # Архив старых квитанций остаётся доступен независимо от новой доставки.
        required = {"sourceId", "sourceEpoch", "streamId", "scope", "oldBinding", "newBinding",
                    "archiveHighSeq", "archiveHash", "author", "basis"}
        require(isinstance(decision, dict) and decision.keys() == required, "Неверные поля решения о сверке.")
        require(all(decision[key] == value for key, value in self.settings.identity.items()) and
                decision["oldBinding"] == self.get("binding") and decision["newBinding"] == self.settings.binding
                and type(decision["archiveHighSeq"]) is int and decision["archiveHighSeq"] == self.high()
                and decision["archiveHash"] == fingerprint(self.manifest()["events"]),
                "Решение не соответствует текущему архиву и привязкам.")
        require(all(isinstance(decision[key], str) and 1 <= len(decision[key].strip()) <= 500
                    for key in ("author", "basis")), "Для сверки укажите ответственного и основание.")
        require(self.get("pause") or self.get("binding") != self.settings.binding,
                "Поток уже действует с указанной привязкой.")
        self.operation("reconcile", decision)
        if self.get("manualRun"):
            self.operation("manualRunReset", self.get("manualRun"))
            self.put("manualRun", None)
        self.put("binding", self.settings.binding)
        self.put("delivery", self.get("delivery") + 1)
        self.put("pause", None)
