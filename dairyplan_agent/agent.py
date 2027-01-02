"""Сопоставление MSes, групп и ожидаемых интервалов."""

from collections import Counter
from datetime import datetime, time, timedelta
from decimal import Decimal
import json

from . import reports
from .config import ConfigError, clock, require
from .journal import canonical, digest, fingerprint
from .source import Source, reference


def decimal_text(value):
    text = format(value, "f")
    return text.rstrip("0").rstrip(".") if "." in text else text


def wire_time(value):
    return value.isoformat(timespec="seconds")


def row_descriptor(row):
    return fingerprint([item.isoformat() if hasattr(item, "isoformat") else
                        decimal_text(item) if isinstance(item, Decimal) else item for item in row.values])


def times(day, first, last, zone, date_basis="start"):
    end_day = start_day = day
    if first > last:
        if date_basis == "end":
            start_day -= timedelta(days=1)
        else:
            end_day += timedelta(days=1)
    return datetime.combine(start_day, first, zone), datetime.combine(end_day, last, zone)


def valid_mass(mass, unit):
    grams = mass * (1000 if unit == "kg" else 1)
    return unit in ("kg", "g") and 0 <= mass < 10**10 and grams == grams.to_integral_value()


class Agent:
    def __init__(self, journal, now):
        self.journal = journal
        self.db = journal.db
        self.settings = journal.settings
        self.now = now
        self.source = Source(self)

    def signal(self, kind, marker, reason, plan=None, mses_seq=None, archive=None):
        key = fingerprint([kind, marker])
        payload = {"factId": key, "reason": reason}
        if mses_seq is not None:
            payload["msesSeq"] = mses_seq
        elif plan is not None:
            payload.update(plan.address)
        version = plan.version if plan else self.settings.versions[-1]
        self.journal.enqueue(key, kind, payload, version["version"], archive or {})

    def source_issue(self, issue, origin):
        if issue.code in ("snapshot_unconfirmed", "no_readable_sessions"):
            return
        marker = [origin["input"], origin["generation"], issue.start, issue.end, issue.code]
        self.signal("anomaly", marker, "DPList: " + issue.message[:460], archive=origin)

    @staticmethod
    def skipped_marker(row, plan):
        return ["skipped_session", row.start_date.isoformat(),
                row.check_date.isoformat(), row.check_time.isoformat(), row.schedule, row.session_num,
                plan.address]

    def skipped_sessions(self, part, origin):
        cut = clock(self.settings.versions[0]["dayStart"])
        for row in part.skipped_sessions:
            day = row.start_date
            start = row.start_time
            # При неизвестном начале Check до границы суток той же даты
            # задаёт верхний предел: начало также относится к предыдущим суткам.
            before_cut = start < cut if start is not None else row.check_date == day and row.check_time < cut
            if before_cut:
                if day <= self.settings.first_day:
                    continue
                day -= timedelta(days=1)
            version = self.settings.version_for(day)
            if not version or not 1900 <= day.year <= 9998 or row.schedule != version["schedule"]:
                continue
            plans = self.settings.plans(day)
            matching = ()
            if start is not None:
                start_at = datetime.combine(row.start_date, start, self.settings.zone)
                matching = tuple(plan for plan in plans if plan.start <= start_at < plan.end)
            for plan in matching or plans:
                self.signal("anomaly", self.skipped_marker(row, plan),
                            "В отчёте DairyPlan у этой дойки не было времени начала или конца. Сверьте дойку вручную.",
                            plan, archive=origin)

    def restore_legacy_midnights(self):
        """Восстанавливает полуночные строки последнего выпуска старого журнала."""
        if self.settings.format.time_format == "%H:%M" and self.journal.get("legacyMidnights") is None:
            with self.journal.tx():
                last = self.db.execute("""SELECT generation,start,end,issues FROM fragments
                    WHERE input='combined' AND kind='combined' ORDER BY generation DESC,start DESC LIMIT 1""").fetchone()
                known = {}
                if last:
                    offsets = {i["start"] for i in json.loads(last["issues"]) if i["code"] == "invalid_field"
                               and i["message"].startswith("Поле MSes_StartTime ")}
                    if offsets:
                        raw = self.source.bytes("combined", last["generation"], last["start"], last["end"])
                        parsed = reports.parse_combined(raw, offset=last["start"], fmt=self.settings.format)
                        for part in parsed.fragments:
                            for row in part.sessions:
                                if row.start in offsets and row.start_time == time.min:
                                    known[row_descriptor(row)] = (part, row)
                self.journal.put("legacyMidnights", list(known))
                for part, row in known.values():
                    if self.describe(row)[0] is not None:
                        self.observe_fragment_row(part, row, "combined", last["generation"])

    def observe_fragment(self, part, name, generation):
        legacy = set(self.journal.get("legacyMidnights", [])) if name == "combined" else set()
        for row in part.sessions:
            if (row.start_time == time.min and legacy and row_descriptor(row) in legacy and
                    self.describe(row)[0] is None):
                continue
            self.observe_fragment_row(part, row, name, generation)

    def observe_fragment_row(self, part, row, name, generation):
        start = row.start - part.start
        end = row.end - part.start
        origin = reference(name, generation, row.start, row.end, part.raw[start:end])
        if self.journal.get("needsHistory", True):
            self.db.execute("INSERT OR IGNORE INTO observations VALUES (?,?)",
                            (fingerprint(origin), canonical(origin)))
        else:
            self.observe(row, origin)

    def flush_observations(self):
        staged = self.db.execute("SELECT * FROM observations ORDER BY rowid LIMIT 1024").fetchall()
        for item in staged:
            origin = json.loads(item["origin"])
            start, end = origin["start"], origin["end"]
            raw = self.source.bytes(origin["input"], origin["generation"], start, end)
            if origin["input"] == "combined":
                parsed = reports.parse_combined(raw, offset=start, fmt=self.settings.format)
                rows = tuple(row for fragment in parsed.fragments for row in fragment.sessions)
            else:
                rows = reports.parse_snapshot(raw, "sessions", offset=start, fmt=self.settings.format).sessions
            with self.journal.tx():
                for row in rows:
                    self.observe(row, origin, diagnostic=True)
                self.db.execute("DELETE FROM observations WHERE key=?", (item["key"],))

    def describe(self, row):
        zone = self.settings.zone
        try:
            start, end = times(row.start_date, row.start_time, row.end_time, zone)
            if row.end_24 and end <= start:
                end += timedelta(days=1)
            checked = datetime.combine(row.check_date, row.check_time, zone)
            plans = [p for p in self.settings.around(start)
                     if p.version["schedule"] == row.schedule and p.start <= start < end <= p.end]
        except OverflowError:
            return None, None, None
        plan = plans[0] if len(plans) == 1 else None
        payload = {"schedule": row.schedule, "session": row.session_num, "start": wire_time(start),
                   "end": wire_time(end), "checked": wire_time(checked),
                   "total": decimal_text(row.total_milk), "unit": row.unit}
        for label, value in (("numMkTotal", row.num_milkings), ("numReattach", row.num_reattach)):
            if value is not None:
                payload[label] = value
        return plan, payload, checked

    def observe(self, row, origin, witnessed=False, fact=None, diagnostic=False):
        identity = fingerprint([row.check_date.isoformat(), row.check_time.isoformat(), row.schedule, row.session_num])
        version = row_descriptor(row)
        existing = self.db.execute("SELECT seq FROM sessions WHERE identity=? AND fingerprint=?",
                                   (identity, version)).fetchone()
        if existing and fact is None:
            return existing[0]
        baseline = self.journal.get("baseline")
        plan, payload, checked = self.describe(row)
        if payload is None or not 1900 <= checked.year <= 9998:
            self.signal("anomaly", ["invalid_time", version], "Недопустимое время MSes.", archive=origin)
            return None
        if row.schedule not in {item["schedule"] for item in self.settings.versions}:
            self.remember_unattributed(row, origin)
            return None
        prior = self.db.execute("SELECT seq FROM sessions WHERE identity=? ORDER BY seq DESC",
                                (identity,)).fetchone()
        cutoff = self.settings.timestamp(baseline) if baseline else None
        horizon = self.journal.get("observedThrough") if not witnessed else None
        late = horizon is not None and checked <= self.settings.timestamp(horizon)
        recovered = False
        if not witnessed and plan is not None and (late or cutoff and checked <= cutoff):
            legacy_midnight = (origin.get("input") == "combined" and row.start_time == time.min and
                               version in (self.journal.get("legacyMidnights") or []))
            recovered = legacy_midnight or self.db.execute(
                "SELECT 1 FROM events WHERE topic=?",
                (fingerprint(["anomaly", self.skipped_marker(row, plan)]),)).fetchone() is not None
        if cutoff and checked <= cutoff and not recovered:
            if version not in self.journal.get("baselineRows", []) and (plan is not None or prior):
                self.signal("anomaly", ["changed_before_baseline", version],
                            "Ранее неизвестная версия MSes до исходной границы.", plan,
                            mses_seq=prior[0] if prior else None, archive=origin)
            return None
        if not witnessed and (self.journal.get("needsHistory", True) or not baseline):
            if plan:
                self.signal("anomaly", ["untrusted_mses", version],
                            "Кандидат MSes без подтверждённой границы истории.", plan, archive=origin)
            if not diagnostic:
                return None
        if (plan is None or not (checked <= self.now + timedelta(seconds=30)) or
                not valid_mass(row.total_milk, row.unit) or
                not timedelta(0) <= checked - datetime.fromisoformat(payload["end"]) <= self.settings.max_check_delay or
                (row.total_milk == 0 and plan is not None and not plan.version["allowZero"])):
            # Сигнал ссылается на прежний MSes, если новые времена перенесли её за интервал.
            self.signal("anomaly", ["invalid_mses", version], "MSes вне допустимого времени, интервала или массы.",
                        plan, mses_seq=prior[0] if prior else None, archive=origin)
            return None
        if late and not recovered:
            self.signal("anomaly", ["history_late", version],
                        "Новая строка MSes внутри ранее подтверждённой границы.", plan,
                        mses_seq=prior[0] if prior else None, archive=origin)
            if not diagnostic:
                return None
        # Предметная версия включает фактическое начало, конец и время Check.
        # Доказанный повтор отличим от повторного вывода прежней строки.
        if fact:
            payload.update(fact)
        seq = self.journal.enqueue(fingerprint(["mses", identity, version, fact]), "mses",
                                   payload, plan.version["version"], origin)
        self.db.execute("INSERT OR IGNORE INTO sessions VALUES (?,?,?,?,?)",
                        (identity, version, seq, plan.day.isoformat(), plan.slot))
        return seq

    def remember_unattributed(self, row, origin):
        """Запоминает диапазон строки незнакомого расписания для спорного повтора после обновления."""
        if not all(key in origin for key in ("input", "generation", "start", "end", "sha256")):
            return
        items = self.journal.get("unattributedRows") or []
        descriptor = row_descriptor(row)
        # Combined повторяет прежние MSes в следующих выпусках: важен первый.
        if any(e["descriptor"] == descriptor and e["origin"]["input"] == origin["input"] for e in items):
            return
        items.append({"origin": origin, "descriptor": descriptor, "schedule": row.schedule})
        if len(items) > 1000:
            # Постоянно чужое расписание не должно вытеснить строки нового периода.
            if not self.journal.get("unattributedOverflow"):
                self.journal.operation("unattributedOverflow", {"limit": 1000})
                self.journal.put("unattributedOverflow", True)
            del items[:-1000]
        self.journal.put("unattributedRows", items)

    def stored_row(self, entry):
        origin = entry["origin"]
        try:
            raw = self.source.bytes(origin["input"], origin["generation"], origin["start"], origin["end"])
        except ConfigError:
            return None
        if digest(raw) != origin["sha256"]:
            return None
        body = raw.split(b"\t", 1)[-1] if origin["input"] == "combined" else raw
        part = reports.parse_snapshot(body, "sessions", completed=True, fmt=self.settings.format)
        return next((row for row in part.sessions if row_descriptor(row) == entry["descriptor"]), None)

    def frame_of(self, origin):
        if origin["input"] != "combined":
            return None
        found = self.db.execute("SELECT start,end FROM fragments WHERE input='combined' AND generation=? "
                                "AND kind='combined' AND start<=? AND end>=?",
                                (origin["generation"], origin["start"], origin["end"])).fetchone()
        return (origin["generation"], found["start"], found["end"]) if found else None

    def flush_unattributed(self):
        """После добавления версии предъявляет запомненные строки только как спорные кандидаты."""
        items = self.journal.get("unattributedRows") or []
        schedules = {version["schedule"] for version in self.settings.versions}
        if not any(entry["schedule"] in schedules for entry in items):
            return
        cut = clock(self.settings.versions[0]["dayStart"])
        offset = timedelta(hours=cut.hour, minutes=cut.minute)
        ready, remaining = [], []
        for entry in items:
            row = self.stored_row(entry) if entry["schedule"] in schedules else None
            version = None
            if row is not None:
                try:
                    version = self.settings.version_for(
                        (datetime.combine(row.start_date, row.start_time) - offset).date())
                except OverflowError:
                    pass
            # Строки суток, где это расписание не действует, по-прежнему чужие: без сигналов приёмнику.
            if version is None or version["schedule"] != row.schedule:
                remaining.append(entry)
            else:
                ready.append((row, entry["origin"]))
        if not ready:
            return
        frames = Counter(self.frame_of(origin) for _, origin in ready)
        with self.journal.tx():
            for row, origin in ready:
                seq = self.observe(row, origin, diagnostic=True)
                frame = self.frame_of(origin)
                # Как при обычном чтении: группы прикладываются, только если в выпуске один новый кандидат.
                if seq is None or frame is None or frames[frame] != 1:
                    continue
                generation, start, end = frame
                raw = self.source.bytes("combined", generation, start, end)
                part = reports.parse_combined(raw, offset=start, fmt=self.settings.format).fragments[0]
                plan = self.describe(row)[0]
                if plan and part.groups:
                    self.package(part, row, plan, seq, [reference("combined", generation, start, end, raw)],
                                 verified=False)
            self.journal.put("unattributedRows", remaining)

    def combined(self, part, origin):
        self.observe_fragment(part, origin["input"], origin["generation"])
        if part.kind != "combined" and part.kind != "orphan":
            self.signal("gap", [origin, part.kind], "Комбинированный выпуск DPList оборван.", archive=origin)
            self.journal.put("needsHistory", True)
        if part.kind == "combined":
            self.stage_preview(part, part, [origin], "combined")
            self.skipped_sessions(part, origin)
        for issue in part.issues:
            self.source_issue(issue, origin)

    def stage_preview(self, groups, sessions, origins, name):
        comparable = set(self.journal.get("historyRows", [])) | set(self.journal.get("seen-" + name, []))
        if name == "combined":
            comparable.update(self.journal.get("legacyMidnights") or [])
        relevant = {row_descriptor(row): row for row in sessions.sessions
                    if row.schedule in {item["schedule"] for item in self.settings.versions} and
                    row_descriptor(row) not in comparable}
        if sessions.complete or (name == "separate" and sessions.raw.endswith(b"\n")):
            self.journal.put("seen-" + name, [row_descriptor(row) for row in sessions.sessions])
        if len(relevant) > 1 and groups.groups:
            self.signal("anomaly", ["multiple_candidate_mses", sorted(relevant)],
                        "В выпуске несколько новых кандидатов MSes.", archive={"reports": origins})
        if len(relevant) == 1:
            stamp = next(iter(relevant))
            self.journal.put("lastCandidate-" + name, stamp)
        elif not relevant:
            stamp = self.journal.get("lastCandidate-" + name)
        else:
            stamp = None
            self.journal.put("lastCandidate-" + name, None)
        if stamp and groups.groups:
            self.db.execute("INSERT OR IGNORE INTO previews VALUES (?,?,?)",
                            (fingerprint(origins), canonical(origins), stamp))

    def previews(self):
        staged = self.db.execute("SELECT * FROM previews ORDER BY rowid LIMIT 256").fetchall()
        capture = self.journal.get("capture")
        for item in staged:
            origins = json.loads(item["reports"])
            with self.journal.tx():
                parts = []
                for origin in origins:
                    raw = self.source.bytes(origin["input"], origin["generation"], origin["start"], origin["end"])
                    if origin["input"] == "combined":
                        result = reports.parse_combined(raw, offset=origin["start"], fmt=self.settings.format)
                        parts.append(result.fragments[0])
                    else:
                        parts.append(reports.parse_snapshot(raw, origin["input"], fmt=self.settings.format))
                groups, sessions = parts[0], parts[-1]
                if (capture and not capture["halted"] and not capture.get("reportBlocked") and groups.report_at and
                        not self.journal.get("certified-" + item["key"]) and
                        self.now <= groups.report_at.replace(tzinfo=self.settings.zone) +
                        timedelta(seconds=capture["profile"]["maxSealSeconds"])):
                    continue
                row = next((r for r in sessions.sessions if row_descriptor(r) == item["row_fingerprint"]), None)
                if row is not None:
                    plan, _, _ = self.describe(row)
                    origin = {"reports": origins, "diagnosticOnly": True}
                    seq = self.observe(row, origin, diagnostic=True)
                    if seq and plan and not self.journal.get("certified-" + item["key"]):
                        self.package(groups, row, plan, seq, origins, verified=False)
                self.db.execute("DELETE FROM previews WHERE key=?", (item["key"],))

    def package(self, groups, control, plan, seq, origins, verified, evidence=None, fact=None, check=None):
        rows = []
        zone = self.settings.zone
        excluded = []
        for row in sorted(groups.groups, key=lambda item: item.group_num):
            if (any(value is None for value in row.values) or not 0 <= row.group_num <= 999999 or
                    not -10000000 <= row.count <= 10000000):
                excluded.append(row.group_num)
                continue
            try:
                first, last = times(row.date, row.first_time, row.last_time, zone, "end")
            except OverflowError:
                excluded.append(row.group_num)
                continue
            if not (1900 <= first.year <= last.year <= 9998):
                excluded.append(row.group_num)
                continue
            rows.append({"group": row.group_num, "mass": decimal_text(row.milk), "unit": row.unit,
                         "count": row.count, "first": wire_time(first), "last": wire_time(last)})
        if excluded or len(rows) > 500:
            verified = False
        rows = rows[:500]
        if not rows:
            self.signal("anomaly", ["empty_group_payload", seq], "В срезе отсутствуют передаваемые строки групп.",
                        plan, mses_seq=seq, archive={"reports": origins})
            return
        topic = fingerprint(["groups", seq, rows, verified, fact])
        link = evidence or "raw-" + fingerprint(origins)
        payload = {"msesSeq": seq, "dataVersion": "v" + fingerprint(rows), "coverage": self.settings.identity["scope"],
                   "verified": verified, "evidence": link, "rows": rows}
        if fact:
            payload.update(fact)
        identity = fingerprint([seq, rows])
        if not verified and self.journal.get("certifiedRows-" + identity):
            return
        archive = {"reports": origins, "excludedRows": excluded, "evidence": evidence}
        if check is not None:
            archive["assessment"] = {"status": check.status, "issues": [issue.code for issue in check.issues],
                                     "groupKg": decimal_text(check.group_kg) if check.group_kg is not None else None,
                                     "controlKg": decimal_text(check.control_kg) if check.control_kg is not None else None,
                                     "outsideKg": "0",
                                     "residualKg": decimal_text(check.residual_kg) if check.residual_kg is not None else None}
        self.journal.enqueue(topic, "groups", payload, plan.version["version"], archive)
        if verified:
            self.journal.put("verified-" + str(seq), True)
            self.journal.put("certified-" + fingerprint(origins), True)
            self.journal.put("certifiedRows-" + identity, True)

    def separate(self):
        if not {"groups", "sessions"} <= self.settings.inputs.keys():
            return
        pair = [self.source.snapshot(name) for name in ("groups", "sessions")]
        if all(item is not None for item in pair):
            (groups, g_ref), (sessions, s_ref) = pair
            self.stage_preview(groups, sessions, [g_ref, s_ref], "separate")

    def baseline_slots(self):
        """Интервалы, дойка которых уже есть в снимке BASE: она не зачитывается, но и не пропущена."""
        item = self.db.execute("SELECT raw,sha256 FROM evidence WHERE id='capture-mses-0'").fetchone()
        if not item or digest(item["raw"]) != item["sha256"]:
            return set()
        part = reports.parse_snapshot(item["raw"], "sessions", completed=True, fmt=self.settings.format)
        plans = (self.describe(row)[0] for row in part.sessions)
        return {(plan.day.isoformat(), plan.slot) for plan in plans if plan}

    def calendar(self):
        through = self.journal.get("observedThrough")
        if through is None or self.journal.get("needsHistory", True):
            return
        deadline = min(self.now, self.settings.timestamp(through))
        baseline = self.journal.get("baseline")
        cutoff = self.settings.timestamp(baseline) if baseline else None
        known = None
        marker = self.journal.get("calendarDay")
        day = datetime.fromisoformat(marker).date() + timedelta(days=1) if marker else self.settings.first_day
        # Ограничиваем объём одной транзакции после долгого простоя.
        for _ in range(31):
            plans = self.settings.plans(day)
            if day > deadline.date() or not plans:
                break
            with self.journal.tx():
                pre_observation = []
                for plan in plans:
                    if plan.deadline > deadline:
                        continue
                    numbers = self.db.execute("SELECT seq FROM sessions WHERE day=? AND slot=?",
                                              (day.isoformat(), plan.slot))
                    seqs = [item[0] for item in numbers]
                    if not any(self.journal.get("verified-" + str(seq)) for seq in seqs):
                        if cutoff is not None and plan.start < cutoff and known is None:
                            known = self.baseline_slots()
                        if cutoff is not None and (plan.end <= cutoff or
                                                   plan.start < cutoff and (day.isoformat(), plan.slot) in known):
                            # Интервал целиком до начала наблюдения либо его MSes уже в BASE: пропуск
                            # не доказан, известная MSes не зачитывается и отмены не требует.
                            pre_observation.append(plan.slot)
                            continue
                        message = ("Пропущен проверенный групповой срез." if seqs else
                                   "В подтверждённой истории отсутствует ожидаемая MSes.")
                        self.signal("missing", plan.address, message, plan, archive={"through": through})
                if pre_observation:
                    record = {"date": day.isoformat(), "slots": pre_observation}
                    if self.journal.get("calendarPreObservation") != record:
                        self.journal.operation("calendarPreObservation", {**record, "baseline": baseline})
                        self.journal.put("calendarPreObservation", record)
                if any(plan.deadline > deadline for plan in plans):
                    break
                self.journal.put("calendarDay", day.isoformat())
            day += timedelta(days=1)
