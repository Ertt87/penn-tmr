"""Байтовый архив DPList и восстановление положения наблюдения."""

import json
from dataclasses import asdict
from datetime import datetime

from . import reports
from .config import require
from .journal import canonical, digest, utc_now

DISCONTINUITY = {"replaced", "truncated", "rewritten"}
UNAVAILABLE = {"waiting_file", "missing", "busy", "changed", "access_denied", "io_error", "not_file", "not_local"}
WAITING = {"waiting_file", "missing", "busy", "changed", "pending_tail", "scanning"}
CAN_EXPIRE = UNAVAILABLE | {"pending_tail"}
SOURCE_MESSAGES = {
    "waiting_file": "Ожидается первый файл DPList",
    "missing": "Ранее доступный файл DPList отсутствует",
    "busy": "Файл DPList временно занят",
    "changed": "Файл DPList меняется во время чтения",
    "access_denied": "Нет доступа к файлу DPList. Проверьте права учётной записи агента",
    "not_file": "Источник DPList должен быть обычным файлом",
    "not_local": "Источник DPList должен иметь обычный локальный путь",
    "io_error": "Ошибка чтения файла DPList. Проверьте доступ и состояние диска",
    "pending_tail": "Ожидается завершение записи отчёта DPList",
    "scanning": "Чтение файла DPList будет продолжено в следующем цикле",
    "data_error": "В отчёте DPList есть ошибки. Проверьте исходные поля и формат",
    "parser_blocked": "Превышен предел незавершённого отчёта DPList. Требуется сверка источника",
    "replaced": "Файл DPList подменён. Требуется сверка источника",
    "truncated": "Файл DPList обрезан. Требуется сверка источника",
    "rewritten": "Прочитанные байты файла DPList изменены. Требуется сверка источника",
}


def source_message(path, code, overdue=False):
    prefix = "Просрочка источника. " if overdue else ""
    return f"{prefix}{SOURCE_MESSAGES[code]}: {str(path)!r}."


def has_report_issue(issues):
    return any(issue["code"] not in ("snapshot_unconfirmed", "skipped_session") for issue in json.loads(issues))


def skipped_session_count(issues):
    return sum(issue["code"] == "skipped_session" for issue in json.loads(issues))


def reference(name, generation, start, end, raw):
    return {"input": name, "generation": generation, "start": start, "end": end, "sha256": digest(raw)}


class Source:
    def __init__(self, agent):
        self.agent = agent
        self.journal = agent.journal
        self.db = self.journal.db
        self.fmt = agent.settings.format

    def cursor(self, name):
        return self.db.execute("SELECT * FROM cursors WHERE input=?", (name,)).fetchone()

    def initialize(self, name, generation, reason):
        self.db.execute("INSERT INTO generations VALUES (?,?,?,?)", (name, generation, reason, utc_now()))
        self.db.execute("INSERT OR REPLACE INTO cursors VALUES (?,?,0,NULL,X'',0,X'',0,NULL)", (name, generation))

    def set_status(self, name, code):
        old = self.journal.input_status(name)
        if code == "ready":
            since = None
        elif old["code"] == code or old["code"] in CAN_EXPIRE and code in CAN_EXPIRE:
            since = old["since"]
        else:
            since = self.agent.now.isoformat()
        version = self.agent.settings.version_for(self.agent.now.date()) or self.agent.settings.versions[0]
        overdue = code in CAN_EXPIRE and (self.agent.now - datetime.fromisoformat(since)).total_seconds() >= version["staleSeconds"]
        status = {"code": code, "since": since, "overdue": overdue}
        if old != status:
            self.journal.put("inputStatus-" + name, status)

    def verify_prefix(self, stream, name, generation, end):
        stream.seek(0)
        position = 0
        for row in self.db.execute("SELECT start,end,raw,sha256 FROM chunks WHERE input=? AND generation=? "
                                   "AND start<? ORDER BY start", (name, generation, end)):
            raw = row["raw"]
            require(row["start"] == position and row["end"] == position + len(raw) and digest(raw) == row["sha256"],
                    "Нарушена целостность прочитанного префикса в локальном архиве.")
            if stream.read(len(raw)) != raw:
                return False
            position = row["end"]
        require(position == end, "Прочитанный префикс отсутствует в локальном архиве.")
        return True

    def bytes(self, name, generation, start, end):
        output = bytearray()
        position = start
        for row in self.db.execute("""
            SELECT start,end,raw,sha256 FROM chunks
            WHERE input=? AND generation=? AND end>? AND start<? ORDER BY start
        """, (name, generation, start, end)):
            require(digest(row["raw"]) == row["sha256"] and row["start"] <= position < row["end"],
                    "Нарушена целостность диапазона в архиве.")
            stop = min(row["end"], end)
            output.extend(row["raw"][position - row["start"]:stop - row["start"]])
            position = stop
        require(position == end, "Диапазон ещё не сохранён в архиве.")
        return bytes(output)

    def fragment(self, name, generation, part):
        origin = reference(name, generation, part.start, part.end, part.raw)
        issues = [asdict(issue) for issue in part.issues]
        issues.extend({"code": "skipped_session", "start": row.start, "end": row.end}
                      for row in part.skipped_sessions)
        self.db.execute("INSERT OR IGNORE INTO fragments VALUES (?,?,?,?,?,?,?)",
                        (name, generation, part.start, part.end, part.kind, origin["sha256"], canonical(issues)))
        return origin

    def gap(self, name, cursor, reason, restart=False):
        generation = cursor["generation"]
        if name == "combined" and cursor["pending"] and (restart or reason == "parser_blocked"):
            result = reports.parse_combined(cursor["pending"], offset=cursor["pending_start"],
                                            fmt=self.fmt, final=True)
            for part in result.fragments:
                self.fragment(name, generation, part)
        old = cursor["error"]
        if not old or old != reason:
            incident = self.journal.get("incident", 0) + 1
            self.journal.put("incident", incident)
            self.agent.signal("gap", [name, generation, cursor["position"], reason, incident],
                              "Разрыв источника DPList (%s, %s)." % (name, reason),
                              archive={"input": name, "generation": generation, "position": cursor["position"]})
            self.journal.put("needsHistory", True)
        if restart:
            self.initialize(name, generation + 1, reason)
        else:
            self.db.execute("UPDATE cursors SET error=?,blocked=? WHERE input=?",
                            (reason, reason == "parser_blocked" or cursor["blocked"], name))
        self.set_status(name, reason)

    def read_status(self, name, horizon, discontinuity):
        cursor = self.cursor(name)
        if cursor["blocked"]:
            return "parser_blocked"
        if discontinuity:
            return discontinuity
        if cursor["position"] < horizon:
            return "scanning"
        last = self.db.execute("SELECT issues FROM fragments WHERE input=? AND generation=? ORDER BY start DESC LIMIT 1",
                               (name, cursor["generation"])).fetchone()
        if last and has_report_issue(last[0]):
            return "data_error"
        return "pending_tail" if cursor["pending"] else "ready"

    def poll(self, name, path, max_chunks=32):
        if name == "combined":
            self.agent.restore_legacy_midnights()
        if self.cursor(name) is None:
            with self.journal.tx():
                self.initialize(name, 1, "first")
        reads = 0
        restarts = 0
        horizon = None
        discontinuity = None
        recheck = self.journal.input_status(name)["code"] in UNAVAILABLE
        while max_chunks is None or reads < max_chunks:
            reads += 1
            cursor = self.cursor(name)
            position = cursor["position"]
            generation = cursor["generation"]
            stamp = reports.FileStamp(**json.loads(cursor["stamp"])) if cursor["stamp"] else None
            try:
                chunk = reports.read_chunk(
                    path, position, previous=stamp, anchor=cursor["anchor"], recheck=recheck,
                    verify_prefix=lambda stream, end: self.verify_prefix(stream, name, generation, end),
                    opener=self.agent.settings.report_opener)
            except reports.ReportReadError as exc:
                with self.journal.tx():
                    if exc.code in DISCONTINUITY:
                        discontinuity = exc.code
                        self.gap(name, cursor, exc.code, restart=True)
                    else:
                        seen = bool(stamp or generation > 1)
                        code = "waiting_file" if exc.code == "missing" and not seen else exc.code
                        self.set_status(name, code)
                if discontinuity == exc.code and restarts < 3:
                    restarts += 1
                    horizon = None
                    continue
                return
            recheck = False
            if horizon is None:
                horizon = chunk.stamp.size
            with self.journal.tx():
                if cursor["error"] and not cursor["blocked"]:
                    self.db.execute("UPDATE cursors SET error=NULL WHERE input=?", (name,))
                if chunk.data:
                    self.db.execute("INSERT INTO chunks VALUES (?,?,?,?,?,?)",
                                    (name, generation, chunk.start, chunk.end, chunk.data, digest(chunk.data)))
                start = cursor["pending_start"]
                pending = cursor["pending"]
                blocked = cursor["blocked"]
                became_blocked = False
                if chunk.data and not blocked:
                    data = pending + chunk.data
                    if name == "combined":
                        result = reports.parse_combined(data, offset=start, fmt=self.fmt)
                        for part in result.fragments:
                            origin = self.fragment(name, generation, part)
                            self.agent.combined(part, origin)
                        if result.pending:
                            self.agent.observe_fragment(result.pending, name, generation)
                        start = result.consumed_end
                        pending = result.pending.raw if result.pending else b""
                        became_blocked = result.blocked
                    else:
                        lf = data.rfind(b"\n") + 1
                        if lf:
                            fragment = reports.parse_snapshot(data[:lf], name, offset=start, fmt=self.fmt)
                            origin = self.fragment(name, generation, fragment)
                            if name == "sessions":
                                self.agent.observe_fragment(fragment, name, generation)
                                self.agent.skipped_sessions(fragment, origin)
                            for issue in fragment.issues:
                                self.agent.source_issue(issue, origin)
                        start += lf
                        pending = data[lf:]
                        became_blocked = len(pending) > reports.MAX_LINE_BYTES
                if chunk.data or stamp != chunk.stamp:
                    self.db.execute("""
                        UPDATE cursors SET position=?,stamp=?,anchor=?,pending_start=?,pending=? WHERE input=?
                    """, (chunk.end, canonical(asdict(chunk.stamp)), chunk.anchor, start, pending, name))
                if became_blocked:
                    self.gap(name, self.cursor(name), "parser_blocked")
                self.set_status(name, self.read_status(name, max(horizon, chunk.stamp.size), discontinuity))
            if chunk.end >= horizon:
                break

    def snapshot(self, name):
        cursor = self.cursor(name)
        if (not cursor or not cursor["stamp"] or cursor["error"] or cursor["blocked"] or
                self.journal.input_status(name)["code"] != "ready" or
                cursor["position"] > reports.MAX_FRAME_BYTES or
                json.loads(cursor["stamp"])["size"] != cursor["position"]):
            return None
        end = cursor["position"]
        raw = self.bytes(name, cursor["generation"], 0, end)
        origin = reference(name, cursor["generation"], 0, end, raw)
        return reports.parse_snapshot(raw, name, fmt=self.fmt), origin
