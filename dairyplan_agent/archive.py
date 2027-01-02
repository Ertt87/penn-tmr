"""Изолированная сверка неизменённых снимков DPList. Не создаёт рабочих фактов."""

from dataclasses import asdict
from datetime import datetime, time, timedelta

from . import reports
from .agent import Agent, decimal_text, valid_mass, wire_time
from .config import ConfigError, require
from .journal import canonical, digest, fingerprint
from .source import reference, source_message


def _stamp(day, clock, zone):
    if clock is None:
        return None
    require(1900 <= day.year <= 9998, "Дата строки архива вне диапазона.")
    return wire_time(datetime.combine(day, clock, zone))


def _session(row, zone):
    day = row.start_date or row.check_date
    end_day = day
    last = row.end_time
    payload = {}
    if row.end_24 and not row.start_date:
        last = None  # Без даты начала неизвестно, какая полночь напечатана.
    elif row.end_24:
        payload["endClock"] = "24:00"
        last = time.min
        end_day += timedelta(days=1)
    elif row.start_time and last and last < row.start_time:
        end_day += timedelta(days=1)
    require(1900 <= day.year <= end_day.year <= 9998 and valid_mass(row.total_milk, row.unit), "Непригодная MSes.")
    payload.update(date=day.isoformat(), schedule=row.schedule, session=row.session_num,
                   start=_stamp(day, row.start_time, zone), end=_stamp(end_day, last, zone),
                   checked=_stamp(row.check_date, row.check_time, zone),
                   total=decimal_text(row.total_milk), unit=row.unit)
    if row.num_milkings is not None:
        payload["numMkTotal"] = row.num_milkings
    if row.num_reattach is not None:
        payload["numReattach"] = row.num_reattach
    return payload


def _group(row, zone):
    require(1900 <= row.date.year <= 9998 and row.group_num <= 999999 and row.count is not None
            and -10000000 <= row.count <= 10000000 and row.milk is not None
            and valid_mass(row.milk, row.unit), "Непригодная строка группы.")
    first_day = row.date
    if row.first_time and row.last_time and row.first_time > row.last_time:
        first_day -= timedelta(days=1)
    return dict(date=row.date.isoformat(), group=row.group_num, count=row.count,
                mass=decimal_text(row.milk), unit=row.unit,
                first=_stamp(first_day, row.first_time, zone), last=_stamp(row.date, row.last_time, zone))


def _read(agent, name, path):
    """У одного сохраняемого снимка одна граница. Не склеиваем его с прежним файлом."""
    try:
        chunk = reports.read_chunk(path, limit=reports.MAX_FRAME_BYTES, opener=agent.settings.report_opener)
    except reports.ReportReadError as exc:
        code = "waiting_file" if exc.code == "missing" and not agent.source.cursor(name) else exc.code
        raise reports.ReportReadError(code, source_message(path, code)) from exc
    require(chunk.end == chunk.stamp.size and chunk.data, "Снимок пуст, дописывается или превышает 1 МиБ.")
    source = agent.source
    cursor = source.cursor(name)
    if cursor and source.bytes(name, cursor["generation"], 0, cursor["position"]) == chunk.data:
        generation = cursor["generation"]
    else:
        generation = cursor["generation"] + 1 if cursor else 1
        source.initialize(name, generation, "archive")
        agent.db.execute("INSERT INTO chunks VALUES (?,?,?,?,?,?)",
                         (name, generation, 0, chunk.end, chunk.data, digest(chunk.data)))
        agent.db.execute("UPDATE cursors SET position=?,stamp=?,anchor=?,pending_start=? WHERE input=?",
                         (chunk.end, canonical(asdict(chunk.stamp)), chunk.anchor, chunk.end, name))
    if name == "combined":
        parts = reports.parse_combined(chunk.data, fmt=source.fmt, final=True).fragments
    else:
        parts = (reports.parse_snapshot(chunk.data, name, fmt=source.fmt, completed=True),)
    for part in parts:
        source.fragment(name, generation, part)
    message = "Ожидается один полный снимок или один кадр Combined."
    require(len(parts) == 1, message)
    part = parts[0]
    pending_snapshot = (name != "combined" and not chunk.data.endswith(b"\n") and
                        not any(issue.code == "snapshot_limit" for issue in part.issues))
    if not part.complete and (part.kind == "interrupted" or pending_snapshot):
        raise reports.ReportReadError("pending_tail", "Ожидается завершение записи отчёта DPList.")
    require(part.complete, message)
    # Плохое поле отдельной строки не отменяет остальные. Повреждение рамки отменяет весь выпуск.
    require(valid_structure(part), "Повреждены секции, столбцы или контрольные строки DPList.")
    return generation, part


def valid_structure(part):
    row_offsets = {s.start for s in part.sections if s.tag in ("G", "S")}
    return part.complete and all(i.start in row_offsets and i.code in {
        "invalid_field", "unknown_unit", "unfinished_group", "duplicate_session", "duplicate_group"
    } for i in part.issues)


def _enqueue(agent, snapshots):
    settings = agent.settings
    dates = {settings.archive_date}
    latest = max((row.date for _, part in snapshots.values() for row in part.groups if row.date), default=None)
    if latest:
        dates.add(latest)
    group_days = {row.date for _, part in snapshots.values() for row in part.groups if row.date}
    selected = set()
    skipped = incomplete_times = undated = strict_issues = 0
    for name, (generation, part) in snapshots.items():
        strict_issues += len(part.issues)
        sessions = list(reports.archive_sessions(part, settings.format))
        incomplete_times += len(part.skipped_sessions)
        skipped += sum(part.observed_counts) - len(part.groups) - len(sessions) - len(part.skipped_sessions)
        for row in sessions + list(part.groups):
            group = isinstance(row, reports.GroupRow)
            if group and row.date is None:
                undated += 1
                continue
            if not group:
                day = row.start_date or row.check_date
                overnight = (row.end_24 or
                             row.start_time and row.end_time and row.end_time < row.start_time)
                # Обе возможные даты начала нужны для обнаружения конкурирующих окон.
                if day not in dates and day not in group_days and not (
                        overnight and day.year < 9999 and day + timedelta(days=1) in group_days):
                    continue
            kind = "archive_group" if group else "archive_mses"
            try:
                payload = (_group if group else _session)(row, settings.zone)
            except (ConfigError, OverflowError):
                skipped += 1
                continue
            topic = fingerprint([kind, payload])
            if not group and payload["date"] == settings.archive_date.isoformat():
                selected.add(topic)
            origin = reference(name, generation, row.start, row.end, part.raw[row.start:row.end])
            agent.journal.enqueue(topic, kind, payload, settings.versions[-1]["version"], origin)
    return {"date": settings.archive_date.isoformat(), "selectedMses": len(selected),
            "latestGroupDate": latest.isoformat() if latest else None, "undatedGroups": undated,
            "strictIssues": strict_issues, "unreadableRows": skipped, "skippedSessions": incomplete_times}


def poll(journal):
    agent = Agent(journal, datetime.now(journal.settings.zone))
    with journal.tx():
        try:
            snapshots = {name: _read(agent, name, path) for name, path in journal.settings.inputs.items()}
        except (reports.ReportReadError, ConfigError) as exc:
            journal.put("archiveScan", {"error": str(exc), "code": getattr(exc, "code", "data_error")})
            return str(exc)
        summary = _enqueue(agent, snapshots)
        journal.put("archiveScan", summary)
        if summary["unreadableRows"]:
            return "Часть строк не читается. Сверьте исходные поля и формат DPList."
        if not summary["selectedMses"]:
            return "В архиве нет читаемых MSes за выбранную дату начала."
    return None
