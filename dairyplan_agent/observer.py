"""Производитель DPCAP1 с исходными байтами и границей в журнале агента."""

import hashlib
import subprocess
from datetime import datetime, timedelta

from . import capture, native, reports
from .agent import Agent, wire_time
from .config import ConfigError, require
from .journal import digest, fingerprint


class CombinedTemplateChanged(ConfigError):
    """Шаблон групп изменён до запуска, независимая MSes ещё доступна."""


def record(*values):
    return ("\t".join(map(str, values)) + "\n").encode("ascii")


def file_hash(path):
    native.local_file(path)
    result = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(65536), b""):
            result.update(block)
    return result.hexdigest()


class Observer:
    def __init__(self, journal, clock=None):
        self.journal = journal
        self.settings = journal.settings
        self.config = self.settings.observer
        self.export = self.config.get("export") if self.config else None
        self.state = journal.get("observer")
        self.clock = clock or (lambda: datetime.now(self.settings.zone))

    def now(self):
        return self.clock().replace(microsecond=0)

    def agent(self):
        return Agent(self.journal, self.now())

    def profile(self):
        data = {"timedEvents": str(self.config["timedEvents"]), "capture": capture.profile(self.settings)}
        if self.export:
            data["export"] = {key: str(value) if hasattr(value, "resolve") else value
                              for key, value in self.export.items()}
        return data

    def save(self):
        self.journal.put("observer", self.state)

    def archive(self, key, raw, kind, **summary):
        capture.archive(self.agent(), key, raw, kind, summary)
        return key

    def raw(self, key):
        result = self.journal.db.execute("SELECT raw,sha256 FROM evidence WHERE id=?", (key,)).fetchone()
        require(result and digest(result[0]) == result[1], "Повреждены исходные байты наблюдателя.")
        return result[0]

    def stage(self, role, key, deadline):
        export = self.export
        exe, rfa, out = export["executable"], export[role + "Report"], export[role + "Output"]
        files = self.state["files"]
        require(file_hash(exe) == files["executable"], "DPList изменился после допуска.")
        if file_hash(rfa) != files[role + "Report"]:
            if role == "combined":
                raise CombinedTemplateChanged("Шаблон Combined RFA изменился после допуска.")
            raise ConfigError("Шаблон MSes RFA изменился после допуска.")
        native.local_file(out)
        require(not out.exists(), "В промежуточном TSV остались байты вне текущего запуска DPList.")
        started = self.now()
        timeout = min(self.settings.timeout, (deadline - started).total_seconds())
        require(timeout >= 1, "Для свежего запуска DPList закончилось выделенное окно.")
        try:
            native.run_report(exe, rfa, timeout)
        except (OSError, ValueError, subprocess.TimeoutExpired):
            if out.is_file():
                try:
                    failed = native.read(out)
                except (OSError, ValueError):
                    pass
                else:
                    with self.journal.tx():
                        self.archive(key, failed.data, "native-rejected-" + role, file=native.pin(failed),
                                     path=str(out), started=wire_time(started))
            raise
        saved = native.read(out)
        with self.journal.tx():
            self.archive(key, saved.data, "native-" + role, started=wire_time(started),
                         finished=wire_time(self.now()), file=native.pin(saved), path=str(out))
        require(native.pin(native.read(out)) == native.pin(saved) and
                file_hash(rfa) == self.state["files"][role + "Report"] and
                file_hash(exe) == self.state["files"]["executable"],
                "Программа, шаблон или промежуточный TSV изменились при запуске DPList.")
        out.unlink()
        return started

    def baseline(self, pilot=None):
        require(self.config, "Укажите observer.timedEvents.")
        require(bool(self.export) == bool(pilot),
                "Управляемый экспорт запускается только при capture-admit с актом стенда.")
        if pilot:
            require(not self.journal.get("capture") and not self.journal.get("baseline"),
                    "Для управляемого допуска нужен новый согласованный поток.")
        if self.state:
            work = self.state.get("work") or {}
            staged = work.get("kind") == "BASE" and work.get("finished")
            require(pilot and self.state["pilot"] == pilot and self.state["profile"] == self.profile() and
                    not self.state.get("error") and
                    (staged or self.state.get("publication") or self.state.get("feed")),
                    "Начальная граница наблюдателя уже задана или прервана. Требуется сверка.")
            self.finish_baseline()
            return

        started = self.now()
        self.state = {"profile": self.profile(), "pilot": pilot, "log": None, "lineEnd": 0,
                      "nativeSeq": 0, "seq": 0, "pending": [], "error": None, "feed": None, "combined": None}
        if not pilot:
            self.state["reason"] = "Пассивное наблюдение. Свежий выпуск после Check не подтверждён."
            self.scan()
            return

        require(all(not path.exists() for path in (self.feed_path, self.combined_path, self.snapshot_path(0))),
                "Для наблюдателя нужны новые выходы Combined, CheckCapture и MSes-0.")
        through = started - self.lag
        self.state["files"] = {name: file_hash(self.export[name])
                               for name in ("executable", "combinedReport", "sessionsReport")}
        self.state["work"] = {"kind": "BASE"}
        self.scan(baseline_through=through)
        try:
            key = "native-base-sessions"
            self.stage("sessions", key, started + timedelta(seconds=self.settings.capture["maxSealSeconds"]))
            capture.history(self.agent(), self.raw(key), through)
        except (OSError, ValueError, subprocess.TimeoutExpired) as exc:
            self.fail(self.error_text(exc))
            raise ConfigError(self.state["error"]) from None
        with self.journal.tx():
            self.state["work"].update(finished=wire_time(self.now()), through=wire_time(through))
            self.save()
        self.finish_baseline()

    def finish_baseline(self):
        try:
            capture.check_wait(self.settings, self.state, self.now())
            self.scan()
            require(not self.state["pending"] and self.state["lineEnd"] == self.state["log"]["end"],
                    "Во время начального снимка появился новый или незавершённый Check.")
            if self.state.get("work"):
                key = "native-base-sessions"
                through = self.settings.timestamp(self.state["work"]["through"])
                header = record("DPCAP1", self.settings.capture["installation"], *self.settings.identity.values())
                base = record("BASE", 0, wire_time(through), digest(self.raw(key)))
                self.prepare(0, through, header + base, key)
            self.publish()
        except (capture.Waiting, OSError, ValueError) as exc:
            raise ConfigError(self.read_problem(exc)) from None

    @property
    def feed_path(self):
        return self.settings.capture["feed"]

    @property
    def combined_path(self):
        return self.settings.inputs["combined"]

    @property
    def lag(self):
        return timedelta(seconds=self.export["logLagSeconds"])

    def snapshot_path(self, seq):
        return self.feed_path.with_name(f"MSes-{seq}.tsv")

    def scan(self, baseline_through=None):
        """Блоки, номера и граница одного чтения фиксируются одной транзакцией."""
        try:
            self.scan_log(baseline_through)
        except (reports.ReportReadError, ValueError) as exc:
            if self.state["log"] and not capture.temporary(exc):
                self.save_rejected_log()
            raise

    def save_rejected_log(self):
        """Сохранить доступные байты разрыва отдельно от подтверждённой цепочки."""
        path = self.config["timedEvents"]
        try:
            native.local_file(path)
            with self.journal.tx():
                chunk = reports.read_chunk(path, limit=256 * 1024)
                end = chunk.stamp.size
                while True:
                    self.archive(f"native-break-{chunk.start}", chunk.data, "native-discontinuity",
                                 file=capture.file_identity(chunk), start=chunk.start, end=chunk.end,
                                 previous=self.state["log"])
                    if chunk.end >= end:
                        break
                    chunk = reports.read_chunk(path, chunk.end, previous=chunk.stamp, anchor=chunk.anchor,
                                               limit=min(256 * 1024, end - chunk.end))
        except (OSError, ValueError):
            # Ошибка чтения диагностической копии не отменяет уже доказанный разрыв.
            pass

    def scan_log(self, baseline_through):
        path = self.config["timedEvents"]
        previous = self.state["log"]
        state = {**self.state, "pending": list(self.state["pending"])}
        with self.journal.tx():
            for chunk, stamp, raw, start in native.log_blocks(path, previous, state["lineEnd"]):
                if chunk.data or not previous:
                    key = "native-base-log" if not previous and not chunk.start else f"native-log-{chunk.start}"
                    self.archive(key, chunk.data, "native-log" if previous else "native-base-log",
                                 start=chunk.start, end=chunk.end, file=stamp, observedAt=wire_time(self.now()))
                items, end = native.timed_checks(raw, start, self.settings.zone)
                if not previous:
                    require(not baseline_through or all(self.settings.timestamp(i["checked"]) <= baseline_through
                                                        for i in items),
                            "Для начального снимка выберите паузу без свежих Check.")
                    continue
                for item in items:
                    state["nativeSeq"] += 1
                    item.update(nativeSeq=state["nativeSeq"], observedAt=wire_time(self.now()))
                    line = raw[item["start"] - start:item["end"] - start]
                    self.archive(f"native-check-{item['nativeSeq']}", line, "native-check", **item)
                    if self.export:
                        require(len(state["pending"]) < 2, "В журнале несколько конфликтующих Check.")
                        state["pending"].append(item)
                    else:
                        state["reason"] = "Check сохранён. Пассивный выпуск не связан с ним независимо."
            require(previous or end == stamp["end"], "TimedEventsLog.dpx содержит незавершённую исходную строку.")
            capture.check_wait(self.settings, state, self.now())
            partial = None
            if end < stamp["end"]:
                partial = state.get("partialSince") or state.get("readWait", {}).get("since") or wire_time(self.now())
            state.update(log=stamp, lineEnd=end, partialSince=partial)
            state.pop("readWait", None)
            if state != self.state:
                self.journal.put("observer", state)
        self.state = state

    def prepare(self, seq, through, line, mses, combined=None, source=None, reason=None):
        work = self.state.get("work", {})
        with self.journal.tx():
            key = self.archive(f"native-dpcap-{seq}", line, "native-dpcap", seq=seq, source=source,
                               through=wire_time(through), before=self.state.get("history"), sessions=mses,
                               combined=combined, issue=reason, export=work)
            self.state["publication"] = {"line": key, "mses": mses, "combined": combined, "seq": seq,
                                         "through": wire_time(through), "source": source, "issue": reason}
            self.state["work"] = None
            self.save()

    def publish(self):
        pending = self.state.get("publication")
        if not pending:
            return
        state = self.state
        seq = pending["seq"]
        line = self.raw(pending["line"])
        combined = self.raw(pending["combined"]) if pending["combined"] else b""
        combined_pin = native.append_file(self.combined_path, state["combined"], combined)
        if pending["mses"]:
            native.write_snapshot(self.snapshot_path(seq), self.raw(pending["mses"]))
        feed_pin = native.append_file(self.feed_path, state["feed"], line)
        with self.journal.tx():
            if pending["source"] is not None:
                state["pending"].pop(0)
            state.update(feed=feed_pin, combined=combined_pin, seq=seq, through=pending["through"],
                         history=pending["mses"], publication=None, reason=pending["issue"])
            self.save()

    def verify_outputs(self):
        """Ручной обмен читает только законченные собственные выпуски."""
        if not self.state or not self.state.get("feed"):
            return
        for name, path in (("feed", self.feed_path), ("combined", self.combined_path)):
            native.verify_stream(path, self.state[name])

    def begin_export(self, item, deadline):
        state = self.state
        attempt, started = state.get("attempt", 0) + 1, self.now()
        work = {"kind": "CHECK" if item else "MARK", "started": wire_time(started)}
        with self.journal.tx():
            state.update(work=work, attempt=attempt)
            self.save()
        roles = ("combined", "sessions") if item else ("sessions",)
        for role in roles:
            key = f"native-print-{attempt}-{role}"
            try:
                launch = self.stage(role, key, deadline)
            except CombinedTemplateChanged as exc:
                # Отказ группового отчёта не отменяет независимый снимок MSes.
                work["combinedIssue"] = str(exc)
            except reports.ReportReadError as exc:
                # Только штатно завершившийся процесс без доступного TSV.
                # Ошибка запуска или подмена во время печати требуют остановки.
                if not capture.temporary(exc):
                    raise
                work[role + "Issue"] = self.error_text(exc)
            else:
                work[role] = key
                work[role + "Started"] = wire_time(launch)
        work["finished"] = wire_time(self.now())
        with self.journal.tx():
            self.save()

    def fallback_plan(self, checked):
        plans = [plan for day in (checked.date() - timedelta(days=2), checked.date() - timedelta(days=1),
                                 checked.date()) for plan in self.settings.plans(day)
                 if plan.start <= checked <= plan.end + self.settings.max_check_delay]
        require(len(plans) == 1, "Без новой MSes строка Check не адресуется однозначно одному интервалу.")
        return plans[0]

    def check_record(self, work, item, previous, rows, through):
        agent = self.agent()
        checked = self.settings.timestamp(item["checked"])
        added = [row for key, row in (rows or {}).items() if key not in previous]
        matches = [row for row in added if row.schedule == item["schedule"] and agent.describe(row)[2] == checked]
        control = matches[0] if len(matches) == 1 else None
        plan = (agent.describe(control)[0] if control else None) or self.fallback_plan(checked)
        previous_slot = any(agent.describe(row)[0] == plan for row in previous.values())
        seal = ["-", "-", "-"]
        combined = work.get("combined")
        issue = work.get("combinedIssue") or work.get("sessionsIssue")
        try:
            require(not issue, issue)
            require(not item["late"] and not previous_slot and control and len(added) == 1 and
                    capture.same_history(previous, {key: row for key, row in rows.items() if key != control.key}),
                    "Новая MSes или единственность Check не подтверждена.")
            require(through <= checked + timedelta(seconds=self.settings.capture["maxSealSeconds"]),
                    "Завершение экспорта за допустимым окном Check.")
            raw = self.raw(combined)
            require(raw.partition(b"\t")[0].strip(b" ") == b"BEGIN",
                    "Управляемый выпуск должен начинаться с BEGIN без BOM.")
            start = self.state["combined"]["end"]
            parsed = reports.parse_combined(raw, offset=start, fmt=self.settings.format)
            require(len(parsed.fragments) == 1 and not parsed.pending and not parsed.blocked and
                    parsed.fragments[0].kind == "combined" and parsed.fragments[0].trusted,
                    "DPList не выпустил ровно один полный Combined.")
            part = parsed.fragments[0]
            require(self.settings.timestamp(work["combinedStarted"]) <=
                    part.report_at.replace(tzinfo=self.settings.zone),
                    "В промежуточном TSV найден выпуск, сформированный до запуска DPList.")
            result = capture.assess_groups(agent, part, previous, rows, plan, checked, through)
            require(capture.groups_match(part, result, control),
                    "Группы не прошли сверку интервала, состава, единиц или баланса.")
            seal = [start, start + len(raw), digest(raw)]
        except ConfigError as exc:
            issue = str(exc)
            combined = None
        seq = self.state["seq"] + 1
        snapshot = work.get("sessions") if rows is not None else None
        line = record("CHECK", seq, wire_time(through), plan.day, plan.slot, item["checked"], item["schedule"],
                      control.session_num if control else "-", fingerprint(plan.version),
                      digest(self.raw(snapshot)) if snapshot else "-", *seal)
        self.prepare(seq, through, line, snapshot, combined, item["nativeSeq"], issue)

    def finish_export(self, work):
        state = self.state
        through = self.settings.timestamp(work["finished"])
        require(through >= self.settings.timestamp(work["started"]), "Часы перевелись во время запуска DPList.")
        if self.now() <= through + self.lag:
            return
        pending = state["pending"]
        mark = work["kind"] == "MARK"
        if mark and pending:
            with self.journal.tx():
                state["work"] = None
                self.save()
            return
        if not mark:
            require(all(self.settings.timestamp(item["checked"]) > through for item in pending[1:]),
                    "С экспортом пересёкся другой Check. Принадлежность групп неоднозначна.")
        prior_through = self.settings.timestamp(state["through"])
        require(through > prior_through, "Контрольная граница не продвинулась.")
        agent = self.agent()
        previous = capture.history(agent, self.raw(state["history"]), prior_through)
        try:
            key = work.get("sessions")
            rows = capture.history(agent, self.raw(key), through) if key else None
        except ConfigError as exc:
            work["sessionsIssue"] = str(exc)
            rows = None
        if mark:
            require(rows is not None and capture.same_history(previous, rows),
                    "Полная MSes недоступна или изменилась без штатного Check.")
            seq = state["seq"] + 1
            self.prepare(seq, through, record("MARK", seq, wire_time(through), digest(self.raw(key))), key)
        else:
            self.check_record(work, pending[0], previous, rows, through)
        self.publish()

    @staticmethod
    def error_text(exc):
        if isinstance(exc, (ConfigError, reports.ReportReadError)):
            return str(exc)
        if isinstance(exc, subprocess.TimeoutExpired):
            return "DPList не завершился в выделенном окне."
        return "Локальный файл наблюдателя недоступен или имеет неверный формат."

    def fail(self, message):
        with self.journal.tx():
            self.state.pop("readWait", None)
            self.state["error"] = message
            self.save()
            self.journal.operation("observerHalt", {"message": message, "nativeSeq": self.state["nativeSeq"]})
            admitted = self.journal.get("capture")
            if admitted and self.export and not admitted["halted"]:
                capture.halt(self.agent(), admitted, message)

    def save_interrupted_outputs(self):
        for role in ("combined", "sessions"):
            path = self.export[role + "Output"]
            try:
                chunk = native.read(path)
            except (OSError, ValueError):
                continue
            with self.journal.tx():
                self.archive(f"native-aborted-{role}-{fingerprint(native.pin(chunk))}", chunk.data,
                             "native-interrupted", file=native.pin(chunk), path=str(path))

    def read_problem(self, exc):
        if capture.temporary(exc):
            until = None
            if self.export:
                state = self.state
                if state.get("pending"):
                    origin = state["pending"][0]["checked"]
                else:
                    origin = (state.get("publication") or {}).get("through") or (state.get("work") or {}).get("finished")
                if origin:
                    until = self.settings.timestamp(origin) + timedelta(seconds=self.settings.capture["maxSealSeconds"])
            try:
                message = capture.defer_read(self.settings, self.state, self.now(),
                                             through=self.state.get("through"), until=until)
            except ConfigError as expired:
                exc = expired
            else:
                with self.journal.tx():
                    self.save()
                return message
        self.fail(self.error_text(exc))
        return self.state["error"]

    def tick(self):
        if not self.config:
            return None
        if not self.state:
            return "Начальная граница наблюдателя ещё не задана."
        if self.state["error"]:
            return self.state["error"]
        try:
            require(self.state["profile"] == self.profile(), "Профиль наблюдателя изменён после старта.")
            work = self.state.get("work")
            if work and "finished" not in work:
                self.save_interrupted_outputs()
                raise ConfigError("Агент прерван во время запуска DPList. Связь с выпуском потеряна.")
            capture.check_wait(self.settings, self.state, self.now())
            if self.state.get("partialSince"):
                partial = self.settings.timestamp(self.state["partialSince"])
                window = (self.settings.capture["maxSealSeconds"] if self.export else
                          min(v["staleSeconds"] for v in self.settings.versions))
                require(partial <= self.now() < partial + timedelta(seconds=window),
                        "Оборванная строка TimedEventsLog.dpx не завершилась в окне захвата.")
            if not self.export:
                self.scan()
                return "Ожидается завершение строки TimedEventsLog.dpx." if self.state["partialSince"] else None
            admitted = self.journal.get("capture")
            if not admitted and self.state.get("pilot") and not self.journal.get("baseline"):
                return "Для завершения допуска повторите capture-admit с исходным актом."
            require(admitted and not admitted["halted"] and not admitted.get("reportBlocked"),
                    "Нет действующего допуска управляемого захвата.")
            capture.check_wait(self.settings, admitted, self.now())
            self.publish()
            self.verify_outputs()
            if not admitted.get("readWait") or self.state.get("readWait"):
                self.scan()
            if self.state.get("partialSince"):
                return "Ожидается завершение строки TimedEventsLog.dpx."
            if admitted.get("readWait"):
                return None
        except (capture.Waiting, OSError, ValueError) as exc:
            return self.read_problem(exc)
        try:
            if work:
                self.finish_export(work)
                return None
            pending = self.state["pending"]
            now = self.now()
            latest = self.settings.timestamp(self.state["through"])
            require(now >= latest, "Часы перевелись за контрольную границу.")
            if pending:
                item = pending[0]
                checked = self.settings.timestamp(item["checked"])
                require(len(pending) == 1 and item["schedule"] == self.settings.versions[0]["schedule"]
                        and latest < checked <= now and not item["late"],
                        "У Check конфликт расписания, времени, прежней истории или нескольких новых Check.")
                deadline = checked + timedelta(seconds=self.settings.capture["maxSealSeconds"])
                require(now < deadline, "Штатный Check найден после окна свежего выпуска.")
                self.begin_export(item, deadline)
            elif now >= latest + timedelta(seconds=self.export["markSeconds"]):
                self.begin_export(None, now + timedelta(seconds=self.settings.timeout))
        except (capture.Waiting, OSError, ValueError, subprocess.TimeoutExpired) as exc:
            if self.state.get("publication"):
                return self.read_problem(exc)
            self.fail(self.error_text(exc))
            return self.state["error"]
        return None
