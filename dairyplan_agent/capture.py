"""Чтение локальной ленты Check и согласованных снимков от допущенного источника."""

import json
import re
import shutil
from datetime import timedelta
from decimal import Decimal

from . import reports
from .agent import row_descriptor, valid_mass, wire_time
from .config import ConfigError, iso_day, require
from .journal import canonical, digest, fingerprint
from .source import reference

CHECKSUM = re.compile(r"[0-9a-f]{64}\Z")
RETRYABLE = {"busy", "missing", "changed", "access_denied", "io_error"}


class Waiting(Exception):
    """Следующий диапазон ещё читается или дописывается."""


def temporary(exc):
    if isinstance(exc, reports.ReportReadError):
        return exc.code in RETRYABLE
    return isinstance(exc, (Waiting, OSError))


def check_wait(settings, state, now):
    wait = state.get("readWait")
    if wait:
        require(settings.timestamp(wait["last"]) <= now < settings.timestamp(wait["until"]),
                "Окно ожидания истекло или часы переведены назад. Требуется сверка источника.")


def defer_read(settings, state, now, *, through=None, until=None, pending=None):
    """Общий срок на все попытки, включая смену вида ошибки и перезапуск."""
    stale = min(v["staleSeconds"] for v in settings.versions)
    seconds = min(stale, settings.capture["maxSealSeconds"]) if settings.capture else stale
    deadline = now + timedelta(seconds=seconds)
    if through:
        deadline = min(deadline, settings.timestamp(through) + timedelta(seconds=stale))
    wait = state.setdefault("readWait", {"since": wire_time(now), "until": wire_time(deadline)})
    if until:
        wait["until"] = wire_time(min(until, settings.timestamp(wait["until"])))
    if pending:
        wait["pending"] = {"size": len(pending), "sha256": digest(pending)}
    wait["last"] = wire_time(now)
    check_wait(settings, state, now)
    return f"Ожидается стабильное чтение до {wait['until']}. Граница захвата сохранена."


def resource_warning(journal):
    settings = journal.settings
    if not (settings.capture or settings.observer):
        return None
    folders = {settings.journal.parent}
    if settings.capture:
        folders.update((settings.capture["feed"].parent, settings.inputs["combined"].parent))
    if settings.observer:
        folders.add(settings.observer["timedEvents"].parent)
    if settings.observer and settings.observer.get("export"):
        export = settings.observer["export"]
        folders.update(export[role + "Output"].parent for role in ("sessions", "combined"))
    for folder in folders:
        try:
            usage = shutil.disk_usage(folder)
        except OSError:
            return "Не удалось проверить свободное место для захвата. Проверьте локальные диски."
        if usage.free < 1024**3 or usage.free < usage.total // 20:
            return "Мало места для захвата (менее 1 ГиБ или 5%). Проверьте диски и сохранность архива."
    if settings.capture and journal.get("historyNearLimit"):
        return "Снимок MSes достиг 80% лимита по байтам или строкам. Заранее согласуйте новую границу."
    return None


def profile(settings):
    capture = settings.capture
    return {**capture, "feed": str(capture["feed"])} if capture else None


def number(text, maximum=2**53 - 1):
    require(re.fullmatch(r"0|[1-9][0-9]{0,15}", text) and int(text) <= maximum,
            "Неверное число в ленте Check.")
    return int(text)


def fields(raw):
    require(len(raw) <= reports.MAX_LINE_BYTES, "Слишком длинная запись в ленте Check.")
    line = raw[:-1] if raw.endswith(b"\n") else raw
    if line.endswith(b"\r"):
        line = line[:-1]
    return line.decode("ascii").split("\t")


def whole_file(path):
    chunk = reports.read_chunk(path, limit=reports.MAX_READ_BYTES)
    require(chunk.stamp.size <= reports.MAX_READ_BYTES, "Вход захвата превышает 1 МиБ.")
    if chunk.end != chunk.stamp.size:
        raise Waiting
    return chunk


def file_identity(chunk):
    return [chunk.stamp.device, chunk.stamp.inode]


def history(agent, raw, through):
    part = reports.parse_snapshot(raw, "sessions", fmt=agent.settings.format, completed=True)
    require(part.trusted, "Полный контрольный снимок MSes непригоден.")
    for row in part.sessions:
        _, _, checked = agent.describe(row)
        require(checked is not None and checked <= through, "В контрольном MSes есть строка за границей.")
    return {row.key: row for row in part.sessions}


def archive(agent, key, raw, kind, summary):
    agent.db.execute("INSERT INTO evidence VALUES (?,?,?,?,?)", (key, raw, digest(raw), kind, canonical(summary)))


def snapshot(agent, seq, checksum, through):
    require(CHECKSUM.fullmatch(checksum), "Нет отпечатка полного снимка MSes.")
    path = agent.settings.capture["feed"].with_name(f"MSes-{seq}.tsv")
    require(path.resolve() == path, "Контрольный снимок MSes должен быть локальным файлом без перенаправления.")
    raw = whole_file(path).data
    return raw, history(agent, raw, through) if digest(raw) == checksum else None


def checkpoint(agent, seq, through, raw, rows, report_blocked=False):
    key = f"capture-mses-{seq}"
    archive(agent, key, raw, "capture-mses", {"through": wire_time(through)})
    journal = agent.journal
    if not journal.get("baseline"):
        journal.put("baseline", wire_time(through))
        journal.put("baselineRows", [row_descriptor(row) for row in rows.values()])
    journal.put("observedThrough", wire_time(through))
    journal.put("historyRows", [row_descriptor(row) for row in rows.values()])
    journal.put("historyId", key)
    near_limit = len(raw) * 5 >= reports.MAX_FRAME_BYTES * 4 or len(rows) * 5 >= reports.MAX_FRAME_LINES * 4
    if near_limit != journal.get("historyNearLimit", False):
        journal.put("historyNearLimit", near_limit)
    journal.put("needsHistory", report_blocked)


def admit(agent, pilot):
    settings, journal = agent.settings, agent.journal
    require(settings.capture and settings.format.time_format == "%H:%M:%S",
            "Для допуска настройте capture и секундную точность отчёта.")
    require(not journal.get("capture") and not journal.get("baseline"),
            "Для допуска после прежней границы нужен новый согласованный поток.")
    require(isinstance(pilot, str) and 1 <= len(pilot.strip()) <= 500 and pilot.isprintable(),
            "Укажите акт проверенного локального пилота.")
    source = agent.source.cursor("combined")
    require(source and source["stamp"] and not source["error"] and not source["blocked"] and
            not source["pending"], "Для допуска требуется целый вход Combined на начальной границе.")
    stamp = reports.FileStamp(**json.loads(source["stamp"]))
    report = reports.read_chunk(settings.inputs["combined"], source["position"], previous=stamp,
                                anchor=source["anchor"])
    require(report.stamp.size == source["position"], "Вход Combined изменился во время допуска.")
    feed = whole_file(settings.capture["feed"])
    lines = feed.data.split(b"\n")
    header = ["DPCAP1", settings.capture["installation"], *settings.identity.values()]
    require(len(lines) == 3 and not lines[-1] and fields(lines[0]) == header,
            "Для допуска нужна новая лента с заголовком установки и одной строкой BASE.")
    record = fields(lines[1])
    require(len(record) == 4 and record[:2] == ["BASE", "0"], "Нет начальной границы BASE 0.")
    through = settings.timestamp(record[2])
    oldest = agent.now - timedelta(seconds=min(version["staleSeconds"] for version in settings.versions))
    require(oldest <= through <= agent.now, "Начальная граница должна быть свежей.")
    raw, rows = snapshot(agent, 0, record[3], through)
    require(rows is not None, "Начальный снимок MSes не соответствует ленте Check.")
    state = {"profile": profile(settings), "file": file_identity(feed), "offset": feed.end,
             "prefix": digest(feed.data), "seq": 0, "historySeq": 0, "reportEnd": report.end,
             "generation": source["generation"], "halted": False}
    with journal.tx():
        archive(agent, "capture-0", feed.data, "capture-base", {"snapshot": "capture-mses-0"})
        checkpoint(agent, 0, through, raw, rows)
        journal.put("capture", state)
        journal.operation("captureAdmit", {"pilot": pilot.strip(), **state})


def prior_history(agent, state):
    key = f"capture-mses-{state['historySeq']}"
    item = agent.db.execute("SELECT raw,sha256 FROM evidence WHERE id=?", (key,)).fetchone()
    require(item and digest(item[0]) == item[1], "Архив контрольной истории повреждён.")
    return history(agent, item[0], agent.settings.timestamp(agent.journal.get("observedThrough")))


def same_history(left, right):
    return left.keys() == right.keys() and all(row.values == right[key].values for key, row in left.items())


def assess_groups(agent, part, previous, rows, plan, checked, through):
    require(part and part.trusted and checked <= part.report_at.replace(tzinfo=agent.settings.zone) <= through and
            same_history(rows, {row.key: row for row in part.sessions}),
            "Выпуск отсутствует, устарел или его MSes расходятся с контрольным снимком.")
    return reports.assess_release(
        part, part, previous_sessions=tuple(previous.values()),
        expected_groups=[row["group"] for row in plan.version["mappings"]], schedule=plan.version["schedule"],
        expected_window=(plan.start.replace(tzinfo=None), plan.end.replace(tzinfo=None)),
        max_duration=plan.end - plan.start, max_check_delay=agent.settings.max_check_delay,
        tolerance_kg=Decimal(plan.version["toleranceG"]) / 1000,
        allow_midnight=True, allow_zero=plan.version["allowZero"], group_date_basis="end",
    )


def groups_match(part, result, control):
    return (result.status == "candidate" and result.control.values == control.values and
            all(valid_mass(row.milk, row.unit) and 0 <= row.count <= 10000000 for row in part.groups))


def frame_for(agent, state, source, through, seal):
    if seal == ["-", "-", "-"]:
        return None, None
    require(not state.get("reportBlocked"), "Нарушена непрерывность входа Combined.")
    start, end = number(seal[0]), number(seal[1])
    require(state["reportEnd"] <= start < end <= start + reports.MAX_FRAME_BYTES and CHECKSUM.fullmatch(seal[2]),
            "В ленте Check указан старый или неверный диапазон Combined.")
    if end > source["position"]:
        on_disk = json.loads(source["stamp"])["size"]
        if on_disk >= end or agent.now <= through + timedelta(seconds=agent.settings.capture["maxSealSeconds"]):
            raise Waiting
        raise ConfigError("Запечатанный диапазон Combined не поступил.")
    raw = agent.source.bytes("combined", state["generation"], start, end)
    origin = reference("combined", state["generation"], start, end, raw)
    require(origin["sha256"] == seal[2], "Байты Combined отличаются от запечатанных.")
    require(agent.db.execute("""SELECT 1 FROM fragments
                            WHERE input='combined' AND generation=? AND start=? AND end=? AND kind='combined'""",
                             (state["generation"], start, end)).fetchone(),
            "Диапазон не совпадает с границей выпуска в архиве Combined.")
    parsed = reports.parse_combined(raw, offset=start, fmt=agent.settings.format)
    require(len(parsed.fragments) == 1 and parsed.fragments[0].kind == "combined" and
            not parsed.pending and not parsed.blocked, "Печать должна охватывать ровно один целый выпуск.")
    state["reportEnd"] = end
    return parsed.fragments[0], origin


def check_event(agent, state, record, seq, through, previous, rows, source, summary):
    day = iso_day(record[3])
    plan = next((p for p in agent.settings.plans(day) if p.slot == record[4]), None)
    require(plan, "Отдельный Check вне известного календаря.")
    checked = agent.settings.timestamp(record[5])
    schedule = number(record[6], 65535)
    session = number(record[7], 9999999999) if record[7] != "-" else None
    key = checked.date(), checked.timetz().replace(tzinfo=None), schedule, session
    capture_id = f"capture-{seq}"
    archive_ref = {"check": capture_id, "before": f"capture-mses-{state['historySeq']}",
                   "after": f"capture-mses-{seq}" if rows is not None else None, "config": record[8],
                   "scope": agent.settings.identity["scope"]}
    summary.update(archive_ref)
    marker = "captureSlot-" + fingerprint(plan.address)
    repeat = agent.journal.get(marker) or any(agent.describe(row)[0] == plan for row in previous.values())
    agent.journal.put(marker, True)
    if repeat:
        agent.signal("repeat", capture_id, "Зарегистрирован отдельный повторный Check того же интервала.",
                     plan, archive=archive_ref)

    control = rows.get(key) if rows is not None else None
    # Продвижение истории требует сохранения всех прежних строк и ровно одной
    # новой MSes. Для доказанного повтора допустима неизменившаяся история.
    without = {k: row for k, row in (rows or {}).items() if k != key}
    added = control is not None and key not in previous and same_history(previous, without)
    unchanged = rows is not None and same_history(previous, rows)
    seq_mses = None
    if rows is not None:
        for k, row in rows.items():
            if k not in previous or previous[k].values != row.values:
                observed = agent.observe(row, archive_ref, witnessed=True)
                if k == key:
                    seq_mses = observed
    horizon = agent.settings.timestamp(agent.journal.get("observedThrough"))
    if not ((added and horizon < checked <= through) or (repeat and unchanged and horizon <= checked <= through)):
        agent.signal("anomaly", capture_id, "После отдельного Check полнота или изменение MSes не доказаны.",
                     plan, archive=archive_ref)
        return False

    seal_read = False
    try:
        part, origin = frame_for(agent, state, source, through, record[10:])
        seal_read = True
        if origin:
            summary["reports"] = archive_ref["reports"] = [origin]
        delay = timedelta(seconds=agent.settings.capture["maxSealSeconds"])
        require(not repeat and seq_mses and agent.describe(control)[0] == plan and
                fingerprint(plan.version) == record[8] and through <= checked + delay,
                "Не доказаны свежесть Check, версия настроек или единственность закрытия.")
        result = assess_groups(agent, part, previous, rows, plan, checked, through)
        summary["issues"] = [issue.code for issue in result.issues]
        require(groups_match(part, result, control),
                "Группы не прошли сверку интервала, состава, единиц или баланса.")
        agent.package(part, control, plan, seq_mses, [origin], verified=True, evidence=capture_id, check=result)
        summary["verified"] = True
        state.pop("reportIssue", None)
    except ConfigError as exc:
        summary["issue"] = str(exc)
        if not seal_read:
            state["reportIssue"] = summary["issue"]
        if not repeat:
            agent.signal("anomaly", capture_id, str(exc), plan, mses_seq=seq_mses, archive=archive_ref)
    return True


def halt(agent, state, message):
    state.pop("readWait", None)
    state["halted"] = True
    state["error"] = message
    agent.journal.put("capture", state)
    agent.journal.put("needsHistory", True)
    agent.signal("gap", ["capture", state["seq"], state["offset"]],
                 "Непрерывность захвата Check не подтверждена. Требуется сверка источника.",
                 archive={"capture": f"capture-{state['seq']}", "offset": state["offset"]})


def poll(agent, *, report_available=True):
    journal = agent.journal
    state = journal.get("capture")
    if not state:
        if journal.get("baseline") and not journal.get("legacyCaptureBlocked"):
            with journal.tx():
                journal.put("legacyCaptureBlocked", True)
                journal.put("needsHistory", True)
                agent.signal("gap", "legacy-json", "История прежнего формата JSON требует сверки источника.")
        return None
    if state["halted"]:
        return state["error"]
    raw_record = pending = until = None
    try:
        require(state["profile"] == profile(agent.settings), "Профиль допущенного источника Check изменился.")
        check_wait(agent.settings, state, agent.now)
        source = agent.source.cursor("combined")
        if (not state.get("reportBlocked") and (not source or source["generation"] != state["generation"] or
                                                source["error"] or source["blocked"] or journal.get("needsHistory"))):
            with journal.tx():
                state["reportBlocked"] = True
                journal.put("capture", state)
                journal.put("needsHistory", True)
                journal.operation("captureReportBlocked", {"seq": state["seq"], "generation": state["generation"]})
        position = state["offset"]
        feed, rolling, _ = reports.read_pinned(agent.settings.capture["feed"], state["file"], position,
                                               state["prefix"])
        pinned = state.get("readWait", {}).get("pending")
        if pinned:
            require(digest(feed.data[:pinned["size"]]) == pinned["sha256"],
                    "Ожидавшая чтения запись Check изменена или обрезана.")
        for tail in feed.data.split(b"\n", 64)[:-1]:
            raw_record = tail + b"\n"
            pending = raw_record
            record = fields(raw_record)
            require((len(record) == 4 and record[0] == "MARK" or len(record) == 13 and record[0] == "CHECK") and
                    number(record[1]) == state["seq"] + 1, "Пропуск или неподдерживаемая запись в ленте Check.")
            seq = number(record[1])
            through = agent.settings.timestamp(record[2])
            prior = agent.settings.timestamp(journal.get("observedThrough"))
            require(prior <= through <= agent.now and (record[0] == "CHECK" or prior < through),
                    "Контрольная граница не продвигается или опережает часы агента.")
            until = through + timedelta(seconds=agent.settings.capture["maxSealSeconds"])
            if state.get("readWait"):
                require(agent.now < until, "Истекло окно ожидания записи Check. Требуется сверка.")
            if not report_available and not state.get("reportBlocked"):
                raise Waiting
            previous = prior_history(agent, state)
            snapshot_issue = None
            try:
                raw, rows = snapshot(agent, seq, record[9] if record[0] == "CHECK" else record[3], through)
                if rows is None:
                    snapshot_issue = "Байты контрольного снимка MSes не соответствуют ленте Check."
            except ConfigError as exc:
                raw, rows = b"", None
                snapshot_issue = str(exc)
            summary = {"position": position, "through": wire_time(through), "verified": False}
            if snapshot_issue:
                summary["snapshotIssue"] = snapshot_issue
            with journal.tx():
                if raw and rows is None:
                    archive(agent, f"capture-mses-{seq}", raw, "capture-rejected-mses", summary)
                if record[0] == "CHECK":
                    complete = check_event(agent, state, record, seq, through, previous, rows, source, summary)
                else:
                    complete = rows is not None and same_history(previous, rows)
                    if rows is not None and not complete:
                        for key, row in rows.items():
                            if key not in previous or previous[key].values != row.values:
                                agent.observe(row, {"check": f"capture-{seq}", "snapshot": f"capture-mses-{seq}"},
                                              witnessed=True)
                archive(agent, f"capture-{seq}", raw_record, "capture-" + record[0].lower(), summary)
                if not complete:
                    if rows is not None:
                        archive(agent, f"capture-mses-{seq}", raw, "capture-rejected-mses", summary)
                    halt(agent, state, "После наблюдения Check непрерывная история MSes не доказана.")
                    return state["error"]
                rolling.update(raw_record)
                position += len(raw_record)
                state.pop("readWait", None)
                state.update(offset=position, seq=seq, prefix=rolling.hexdigest())
                checkpoint(agent, seq, through, raw, rows, report_blocked=state.get("reportBlocked", False))
                state["historySeq"] = seq
                journal.put("capture", state)
            raw_record = pending = until = None
        # Без новой независимой границы связь сама по себе не продлевает свежесть.
        remainder = feed.data[position - feed.start:]
        if remainder and b"\n" not in remainder:
            require(len(remainder) < reports.MAX_LINE_BYTES, "Оборвана слишком длинная запись Check.")
            pending = remainder
            raise Waiting
        if state.pop("readWait", None):
            with journal.tx():
                journal.put("capture", state)
        if state.get("reportBlocked"):
            return "Утрачена непрерывность Combined. Продолжается диагностика Check."
        if state.get("reportIssue"):
            return f"{state['reportIssue']} Требуется сверка исходного выпуска и свидетельства Check."
        return None
    except (Waiting, OSError, ValueError, OverflowError) as exc:
        if temporary(exc):
            state = journal.get("capture")
            try:
                message = defer_read(agent.settings, state, agent.now, through=journal.get("observedThrough"),
                                     until=until, pending=pending)
            except ConfigError as expired:
                exc = expired
            else:
                with journal.tx():
                    journal.put("capture", state)
                return message
        message = str(exc) if isinstance(exc, ConfigError) else "Лента Check недоступна или имеет неверный формат."
        if isinstance(exc, reports.ReportReadError):
            message = "Нарушена целостность файла захвата. Требуется сверка. " + str(exc)
        with journal.tx():
            if raw_record is not None:
                archive(agent, "capture-rejected-" + digest(raw_record), raw_record, "capture-rejected", {})
            halt(agent, journal.get("capture"), message)
        return message
