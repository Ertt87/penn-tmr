"""Команды агента DairyPlan."""

import json
import logging
import os
import sqlite3
import sys
import time
from collections import Counter
from datetime import datetime
from logging.handlers import RotatingFileHandler
from pathlib import Path

from dairyplan_agent.agent import Agent
from dairyplan_agent import archive, capture, reports
from dairyplan_agent.config import ConfigError, load, read_json, read_token, require
from dairyplan_agent.journal import AlreadyRunning, Journal, exclusive, fingerprint
from dairyplan_agent.manual import SOURCE_GAP, SOURCE_GAP_MESSAGE, ManualRuns, reason_code
from dairyplan_agent.observer import Observer
from dairyplan_agent.preflight import _Parser
from dairyplan_agent.source import UNAVAILABLE, WAITING, has_report_issue, reference, skipped_session_count, source_message
from dairyplan_agent.transport import Receiver, calendar_check, deliver, tls_context

INCOMPLETE = 3
REQUESTED = 4


class AgentParser(_Parser):
    def error(self, message):
        if message.startswith('the following arguments are required: '):
            required = message.partition(': ')[2]
            message = 'Укажите команду.' if required == 'command' else f'Укажите обязательные параметры: {required}.'
        elif message.startswith('unrecognized arguments:'):
            message = 'Передан неизвестный или лишний аргумент.'
        elif message.startswith('ambiguous option:'):
            message = 'Укажите полное имя параметра. Сокращение неоднозначно.'
        elif message.startswith('argument '):
            name, _, detail = message[len('argument '):].partition(': ')
            if name == 'command' and detail.startswith('invalid choice:'):
                message = 'Неизвестная команда.'
            elif detail.startswith('expected '):
                message = f'Укажите значение для {name}.'
            else:
                message = f'Недопустимое значение для {name}.'
        else:
            message = 'Проверьте параметры команды.'
        self.exit(2, f'{message} Справка: --help.\n')


def configure_log(path):
    logger = logging.getLogger("dairyplan")
    logger.handlers.clear()
    logger.setLevel(logging.INFO)
    handler = RotatingFileHandler(path, maxBytes=2 * 1024 * 1024, backupCount=3, encoding="utf-8")
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
    logger.addHandler(handler)
    return logger


def cycle(journal, receiver, now=None, limit=None, full_scan=False, automatic=False, *, rejected=None):
    def send():
        return deliver(journal, receiver, limit, rejected=rejected)

    if journal.settings.archive_date:
        warning = archive.poll(journal)
        delivery = send() if not warning or journal.high() else None
        return "\n".join(filter(None, (warning, delivery))) or None
    mismatch, calendar_warning = calendar_check(journal, receiver, now)
    if mismatch:
        # Курсоры и поколения не продвигаются: материал нового периода остаётся в файле.
        # Сигнал связи идёт даже при пустой очереди, чтобы приёмник видел контакт.
        delivery = send()
        return "\n".join(filter(None, (calendar_warning, delivery))) or None
    observer = Observer(journal, (lambda: now) if now is not None else None)
    observer_warning = observer.tick() if automatic else None
    state = observer.state or {}
    if observer.export and (not state.get("pilot") or not journal.get("capture")):
        delivery = send() if journal.high() else None
        return "\n".join(filter(None, ("Управляемый захват ожидает допуска.", observer_warning, delivery)))
    if state.get("pilot"):
        if not state["error"]:
            try:
                require(observer.config and state["profile"] == observer.profile(),
                        "Профиль управляемого захвата исчез или изменился.")
                capture.check_wait(journal.settings, state, observer.now())
                if state.get("publication") or state.get("readWait"):
                    return "\n".join(filter(None, (observer_warning or "Ожидается завершение записи наблюдателем.",
                                                   capture.resource_warning(journal), send())))
                observer.verify_outputs()
            except (OSError, ValueError) as exc:
                observer_warning = observer.read_problem(exc)
                if not state["error"]:
                    return "\n".join(filter(None, (observer_warning, capture.resource_warning(journal), send())))
    agent = Agent(journal, now or datetime.now(journal.settings.zone))
    agent.flush_unattributed()
    warnings = []
    before = journal.db.execute("SELECT COALESCE(MAX(rowid),0) FROM fragments").fetchone()[0]
    combined_available = True
    for name, path in journal.settings.inputs.items():
        agent.source.poll(name, path, max_chunks=None if full_scan else 32)
        status = journal.input_status(name)
        code = status["code"]
        if code != "ready":
            warnings.append(source_message(path, code, status["overdue"]))
        if name == "combined" and code in UNAVAILABLE | {"scanning"}:
            combined_available = False
    if not warnings and any(has_report_issue(row[0]) for row in journal.db.execute(
            "SELECT issues FROM fragments WHERE rowid>?", (before,))):
        warnings.append("Обнаружены ошибки в новых отчётах DPList. Проверьте исходные поля и формат.")
    with journal.tx():
        agent.separate()
    capture_warning = capture.poll(agent, report_available=combined_available)
    agent.flush_observations()
    if not (journal.get("capture") or {}).get("readWait"):
        agent.previews()
    agent.calendar()
    # До первого доступного источника и при пустой очереди heartbeat без истории
    # вызвал бы на приёмнике преждевременную сверку stale.
    delivery = send() if not warnings or journal.high() or journal.get("observedThrough") else None
    return "\n".join(filter(None, (*warnings, capture_warning, observer_warning,
                                    capture.resource_warning(journal), delivery))) or None


def inspect_archive(journal):
    data = journal.manifest()
    data["archiveHash"] = fingerprint(data["events"])
    data["fragments"] = [dict(row) for row in journal.db.execute(
        "SELECT input,generation,start,end,kind,sha256 FROM fragments ORDER BY rowid DESC LIMIT 100")]
    data["captureRecords"] = [{**dict(row), "summary": json.loads(row["summary"])} for row in journal.db.execute(
        "SELECT id,kind,sha256,summary FROM evidence ORDER BY rowid DESC LIMIT 100")]
    agent = Agent(journal, datetime.now(journal.settings.zone))
    data["snapshots"] = []
    for cur in data["files"]:
        name = cur["input"]
        if name == "combined":
            if cur["position"] == 0 and not cur["error"] and cur["status"]["code"] == "ready":
                data["snapshots"].append(reference(name, cur["generation"], 0, 0, b""))
        else:
            snapshot = agent.source.snapshot(name)
            if snapshot:
                data["snapshots"].append(snapshot[1])
    return data


def check(settings):
    read_token(settings.token_file)
    tls_context(settings)
    if settings.capture:
        require(settings.capture["feed"].parent.is_dir(), "Папка локального захвата Check недоступна.")
    require(all(path.parent.is_dir() for path in settings.inputs.values()), "Папка отчётов недоступна.")
    require(settings.journal.parent.is_dir(), "Папка журнала недоступна.")
    if settings.journal.exists():
        journal = Journal(settings, read_only=True)
        journal.close()
    if settings.observer:
        require(settings.observer["timedEvents"].is_file(), "Локальный TimedEventsLog.dpx недоступен.")
        export = settings.observer.get("export")
        if export:
            require(all(export[key].is_file() for key in ("executable", "sessionsReport", "combinedReport")) and
                    all(export[key].parent.is_dir() for key in ("sessionsOutput", "combinedOutput")),
                    "Отсутствуют фиксированные файлы или каталоги управляемого DPList.")
    else:
        export = None
    warnings = []
    for name, path in settings.inputs.items():
        try:
            reports.read_chunk(path, limit=1)
        except reports.ReportReadError as exc:
            if exc.code != "missing":
                warnings.append(source_message(path, exc.code))
            elif not (export and name == "combined" and not settings.journal.is_file()):
                warnings.append(f"Файл DPList отсутствует: {str(path)!r}. Проверьте путь и готовность выгрузки.")
    return "\n".join(warnings) or None


def local_trigger(path):
    try:
        with path.open("xb") as marker:
            marker.flush()
            os.fsync(marker.fileno())
    except FileExistsError:
        pass


def archive_head(journal):
    return {
        "seq": journal.high(),
        "ack": journal.acknowledged(),
        "fragment": journal.db.execute("SELECT COALESCE(MAX(rowid),0) FROM fragments").fetchone()[0],
    }


def cycle_counts(journal, before):
    events = journal.db.execute("SELECT body FROM events WHERE seq>?", (before["seq"],))
    by_kind = Counter(json.loads(row[0])["type"] for row in events)
    overview = journal.overview()
    files = overview["files"]
    ack = overview["acknowledged"]
    capture_status = overview["capture"] or {}
    # Квитанция могла прийти в этой заявке на gap, созданный предыдущим циклом.
    # Уже подтверждённые события в следующих заявках не учитываем.
    retried = journal.db.execute("SELECT body FROM events WHERE seq>? AND seq<=?",
                                 (before["ack"], min(ack, before["seq"])))
    delivered_gap = any(json.loads(row[0])["type"] == "gap" for row in retried)
    source_gap = bool(by_kind["gap"] or delivered_gap or capture_status.get("halted") or
                      capture_status.get("reportBlocked") or any(row["blocked"] for row in files))
    fragments = journal.db.execute("SELECT input,kind,issues FROM fragments WHERE rowid>? ORDER BY rowid",
                                   (before["fragment"],)).fetchall()
    parse_errors = sum(has_report_issue(row["issues"]) for row in fragments)
    if journal.settings.archive_date:
        scan = journal.get("archiveScan", {})
        parse_errors = int(bool(scan.get("error") or scan.get("unreadableRows")))
        skipped_sessions = scan.get("skippedSessions", 0) if fragments else 0
    else:
        latest = {row["input"]: row["issues"] for row in fragments
                  if row["input"] != "combined" or row["kind"] == "combined"}
        skipped_sessions = sum(skipped_session_count(issues) for issues in latest.values())
    return {"newReports": len(fragments), "newMses": by_kind["mses"] + by_kind["archive_mses"],
            "newGroups": by_kind["groups"] + by_kind["archive_group"], "newSignals": sum(
                n for kind, n in by_kind.items() if kind not in ("mses", "groups", "archive_mses", "archive_group")
            ), "delivered": ack - before["ack"],
            "queued": overview["highSeq"] - ack,
            "sourceGap": source_gap,
            "pendingReports": sum(row["position"] > row["pending_start"] for row in files),
            "waitingInputs": sum(row["status"]["code"] in WAITING and not row["status"]["overdue"] for row in files),
            "overdueInputs": sum(row["status"]["overdue"] for row in files),
            "skippedSessions": skipped_sessions,
            "errorReports": parse_errors + sum(row["error"] is not None or row["blocked"] != 0 or
                row["status"]["code"] not in WAITING | {"ready"} for row in files)}


def cycle_issue(warning, counts):
    if counts["sourceGap"]:
        return SOURCE_GAP_MESSAGE
    if warning:
        return warning
    if counts["errorReports"]:
        return "Обнаружены ошибки в отчётах DPList. Проверьте журнал агента."
    if counts["waitingInputs"] or counts["overdueInputs"] or counts["pendingReports"]:
        return "Ожидаются готовые отчёты DPList. Проверьте журнал агента."
    if counts["queued"]:
        return "Доставка не завершена. Очередь сохранена."
    return None


def cycle_output(journal, counts, issue, reason):
    data = journal.overview()
    if reason == SOURCE_GAP:
        for row in data["files"]:
            row["path"] = None
        for section, fields in (("capture", ("error", "reportIssue")), ("observer", ("error", "reason"))):
            if data[section]:
                for field in fields:
                    data[section][field] = None
    public_counts = {key: value for key, value in counts.items()
                     if key != "sourceGap" and (key != "skippedSessions" or value)}
    return {**data, "counts": public_counts, "warning": issue, "message": issue or success_message(counts),
            "reasonCode": reason}


def success_message(counts):
    if counts["skippedSessions"]:
        return f"Обмен завершён. Пропущено доек без времени начала или конца: {counts['skippedSessions']}."
    if any(counts[key] for key in ("newReports", "newMses", "newGroups", "newSignals", "delivered")):
        return "Обмен завершён."
    return "Новых данных нет."


def run_background(journal, receiver, log, *, stop=None, trigger=None):
    """Обслуживает обычный опрос и заявки авторизованного приёмника."""
    settings = journal.settings
    processing = trigger.with_suffix(".sync.active") if trigger is not None else None
    last = None
    previous_log = 0.0
    last_detail = None
    next_poll = 0.0
    next_request = 0.0
    manual = ManualRuns(journal, receiver)
    try:
        while stop is None or not stop.is_set():
            started = time.monotonic()
            active = None
            if started >= next_request:
                active = manual.claim(lambda: archive_head(journal))
                next_request = time.monotonic() + min(3, settings.poll)
            if trigger is not None and not processing.exists() and trigger.exists():
                trigger.replace(processing)
            requested = processing is not None and processing.exists()
            if not (requested or active) and started < next_poll:
                delay = max(0.05, min(1, min(next_poll, next_request) - time.monotonic()))
                if stop is None:
                    time.sleep(delay)
                else:
                    stop.wait(delay)
                continue
            before = archive_head(journal)
            rejected = [] if active else None
            detail = cycle(journal, receiver, limit=60 if active else settings.poll,
                           automatic=not (active or requested), rejected=rejected)
            if stop is not None and stop.is_set():
                break
            counts = cycle_counts(journal, before)
            warning = cycle_issue(detail, counts)
            if active:
                counts = cycle_counts(journal, active["before"])
                issue = cycle_issue(warning, counts)
                manual.finish(active, counts, issue, import_rejected=bool(rejected))
                log.info("Заявка приёмника %s обработана. %s %s", active["runId"],
                         issue or success_message(counts), json.dumps(counts))
            if requested:
                log.info("Локальный запрос обработан. %s%s %s",
                         f"[{SOURCE_GAP}] " if counts["sourceGap"] else "",
                         warning or success_message(counts), json.dumps(counts))
                processing.unlink()
            if warning and (warning != last or detail != last_detail or started - previous_log >= 300):
                log.warning("%s%s", f"[{SOURCE_GAP}] " if counts["sourceGap"] else "", warning)
                if detail and detail != warning:
                    log.warning("%s", detail)
                previous_log = started
            if last and not warning:
                log.info("Цикл обмена завершён без предупреждений.")
            last = warning
            last_detail = detail
            if not (active or requested):
                next_poll = started + settings.poll
    except KeyboardInterrupt:
        pass
    return last


def main(argv=None):
    args_list = sys.argv[1:] if argv is None else argv
    if args_list[:1] == ["preflight"]:
        from dairyplan_agent.preflight import main as preflight

        return preflight(args_list[1:])
    parser = AgentParser(description="Файловый агент DairyPlan для «Анализа кормления».",
                         epilog="Для проверки копий отчётов без конфигурации вызовите preflight --help.")
    parser.add_argument("--config", type=Path, required=True, help="путь к локальной конфигурации JSON")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("check", help="проверить настройки без сети и изменения журнала")
    commands.add_parser("once", help="однократное чтение и доставка очереди")
    historical = commands.add_parser("archive", help="диагностическая сверка снимка без допуска к расчёту")
    historical.add_argument("--date", required=True, help="дата начала MSes в виде YYYY-MM-DD")
    commands.add_parser("sync", help="ручной запуск обмена, включая уже работающий фоновый агент")
    commands.add_parser("run", help="постоянный опрос для Планировщика Windows")
    inspect = commands.add_parser("inspect", help="показать состояние локального журнала")
    inspect.add_argument("--archive", action="store_true", help="показать хеши событий и диапазоны отчётов")
    reconcile = commands.add_parser("reconcile", help="применить проверенное оператором решение о возобновлении")
    reconcile.add_argument("--decision", required=True, type=Path)
    commands.add_parser("observe-start", help="закрепить исходную позицию пассивного наблюдателя")
    admission = commands.add_parser("capture-admit", help="закрепить установленный источник Check после пилота")
    admission.add_argument("--pilot", required=True, help="ссылка на акт приёмки локального источника")
    args = parser.parse_args(args_list)
    log = None
    settings = None
    last = None
    try:
        settings = load(args.config.resolve(), archive_date=getattr(args, "date", None))
        if args.command == "check":
            warning = check(settings)
            if warning:
                print(warning, file=sys.stderr)
                return INCOMPLETE
            if settings.observer and settings.observer.get("export"):
                print("Настройки управляемого профиля проверены. Файлы захвата создаются при допуске.")
            else:
                print("Конфигурация прошла локальную проверку.")
            return 0
        if args.command in ("inspect", "reconcile"):
            require(settings.journal.is_file(), "Архив агента не найден.")
        trigger = settings.journal.with_name(settings.journal.name + ".sync")
        with exclusive(settings.journal.with_name(settings.journal.name + ".lock")):
            journal = Journal(settings, maintenance=args.command in ("inspect", "reconcile"))
            try:
                if args.command == "inspect":
                    value = inspect_archive(journal) if args.archive else journal.overview()
                    print(json.dumps(value, ensure_ascii=True, indent=2))
                    return 0
                if args.command == "reconcile":
                    decision, _ = read_json(args.decision)
                    journal.reconcile(decision)
                    print("Сверка сохранена. Архив будет повторён с прежними ключами событий.")
                    return 0
                if args.command == "observe-start":
                    Observer(journal).baseline()
                    print("Начальная позиция пассивного наблюдателя закреплена в журнале.")
                    return 0
                if args.command == "capture-admit":
                    require(settings.capture, "Укажите профиль capture.")
                    require(1 <= len(args.pilot.strip()) <= 500 and args.pilot.isprintable(),
                            "Укажите акт проверенного локального пилота.")
                    try:
                        observer = Observer(journal)
                        if observer.export:
                            observer.baseline(args.pilot.strip())
                        agent = Agent(journal, datetime.now(settings.zone))
                        agent.source.poll("combined", settings.inputs["combined"], max_chunks=None)
                        capture.admit(agent, args.pilot)
                    except capture.Waiting:
                        raise ConfigError("Входы захвата изменились во время допуска.") from None
                    print("Начальная граница захвата Check закреплена в журнале.")
                    return 0
                receiver = Receiver(settings)
                log = configure_log(settings.journal.with_name(settings.journal.name + ".log"))
                log.info("Запущен агент DairyPlan.")
                if args.command in ("once", "sync", "archive"):
                    before = archive_head(journal)
                    rejected = []
                    warning = cycle(journal, receiver, full_scan=True, rejected=rejected)
                    counts = cycle_counts(journal, before)
                    issue = cycle_issue(warning, counts)
                    reason = reason_code(journal, counts, bool(rejected)) if issue else None
                    if issue:
                        log.warning("%s%s", f"[{SOURCE_GAP}] " if reason == SOURCE_GAP else "", issue)
                        if warning and warning != issue:
                            log.warning("%s", warning)
                        print(issue, file=sys.stderr)
                    print(json.dumps(cycle_output(journal, counts, issue, reason), ensure_ascii=True))
                    return INCOMPLETE if issue else 0
                last = run_background(journal, receiver, log, trigger=trigger)
                return INCOMPLETE if last else 0
            finally:
                journal.close()
    except KeyboardInterrupt:
        return INCOMPLETE if last else 0
    except AlreadyRunning as exc:
        if args.command == "sync" and settings is not None:
            try:
                local_trigger(settings.journal.with_name(settings.journal.name + ".sync"))
            except OSError:
                message = "Не удалось передать запрос фоновому агенту."
            else:
                print("Локальный запрос сохранён. Результат обмена появится в журнале фонового агента.")
                return REQUESTED
        else:
            message = str(exc)
    except ConfigError as exc:
        message = str(exc)
    except (OSError, sqlite3.Error, ValueError, RecursionError):
        message = "Ошибка файла настроек, локального журнала или сертификата. Проверьте доступ и целостность файлов."
    if log:
        log.error("%s", message)
    print(message, file=sys.stderr)
    return 2


if __name__ == "__main__":
    if os.name == "nt":
        for output in (sys.stdout, sys.stderr):
            output.reconfigure(encoding="utf-8", errors="backslashreplace")
    sys.exit(main())
