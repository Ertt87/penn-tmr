"""Исходящий опрос заявок ручного запуска, с восстановлением после сбоя."""

from .config import identifier
from .transport import DISABLED, bound

SOURCE_GAP = "source_history_gap"
CALENDAR_OUTDATED = "calendar_outdated"
SOURCE_GAP_MESSAGE = (
    "Нарушена непрерывность источника DairyPlan. Требуется сверка. "
    "Проверьте исходные отчёты DPList и журнал агента (inspect --archive), "
    "а на приёмнике откройте «Настройки → Интеграции → DairyPlan». "
    "Сохраните исходные отчёты, свидетельства Check и журнал агента. Не удаляйте их и очередь. "
    "Закрывайте спор только после независимой проверки."
)


def reason_code(journal, counts, rejected):
    if counts["sourceGap"]:
        return SOURCE_GAP
    if rejected:
        return "receiver_data_rejected"
    # Пока календарь расходится, входы не читаются и их прежние статусы ничего не объясняют.
    if journal.get("calendarMismatch"):
        return CALENDAR_OUTDATED
    if journal.settings.archive_date:
        codes = {journal.get("archiveScan", {}).get("code", "ready")}
    else:
        codes = {journal.input_status(name)["code"] for name in journal.settings.inputs}
    for code, reason in (
        ("busy", "source_files_busy"),
        ("waiting_file", "source_first_file_missing"),
        ("missing", "source_files_missing"),
        ("pending_tail", "source_report_pending"),
    ):
        if code in codes:
            return reason
    if counts["errorReports"] and codes <= {"ready", "scanning", "data_error", "parser_blocked"}:
        return "source_data_rejected"
    if counts["pendingReports"] and codes <= {"ready", "scanning"}:
        return "source_report_pending"
    if counts["queued"]:
        return "delivery_incomplete"
    return None


class ManualRuns:
    def __init__(self, journal, receiver):
        self.journal = journal
        self.receiver = receiver
        self.supports_reason = False
        self.supports_source_gap = False
        self.supports_calendar = False
        self.supports_queue_high_seq = False

    def context(self):
        settings = self.journal.settings
        binding = self.journal.get("binding")
        if self.journal.get("pause") or settings.binding != binding:
            return None
        return {**settings.identity, "expectedDbId": binding["dbId"], "expectedEpoch": binding["epoch"]}

    def save(self, request):
        with self.journal.tx():
            self.journal.put("manualRun", request)

    def valid(self, status, response):
        if status == 409:
            if (response or {}).get("code") not in (DISABLED, "run_closed"):
                self.journal.pause("manual_receiver_conflict")
            return False
        if status != 200 or not response or response.get("ok") is not True:
            return False
        binding = self.journal.get("binding")
        if not bound(response, binding):
            if {"dbId", "epoch"} <= response.keys():
                self.journal.pause("manual_receiver_changed")
            return False
        return True

    def claim(self, before):
        context = self.context()
        if context is None:
            return None
        active = self.journal.get("manualRun")
        if active is None:
            status, response = self.receiver.get("agent/run", context)
            if (not self.valid(status, response) or response.get("status") not in ("queued", "running") or
                    not identifier(response.get("runId"))):
                return None
            active = {"runId": response["runId"]}
            self.save(active)
        if "result" in active:
            self.send_result(active)
            return None
        body = {**context, "status": "running", "runId": active["runId"]}
        status, response = self.receiver.post("agent/run", body)
        if self.valid(status, response) and response.get("runId") == active["runId"]:
            if response.get("status") == "running":
                self.supports_reason = response.get("reasonCodeSupported") is True
                self.supports_source_gap = response.get("sourceGapReasonSupported") is True
                self.supports_calendar = response.get("calendarReportSupported") is True
                self.supports_queue_high_seq = response.get("queueHighSeqSupported") is True
                if "before" not in active:
                    active["before"] = before()
                    self.save(active)
                return active
            if response.get("status") in ("done", "error", "timeout", "cancelled"):
                self.save(None)
        elif status == 409 and (response or {}).get("code") == "run_closed":
            self.save(None)
        return None

    def finish(self, active, counts, issue, *, import_rejected=False):
        status = "error" if issue or any(counts.get(key) for key in (
            "sourceGap", "errorReports", "queued", "pendingReports", "waitingInputs", "overdueInputs")) else "done"
        active["result"] = {"status": status,
                            "newEvents": counts["newMses"] + counts["newGroups"] + counts["newSignals"],
                            "delivered": counts["delivered"]}
        if status == "error" and self.supports_reason:
            reason = reason_code(self.journal, counts, import_rejected)
            if (reason is not None and (reason != SOURCE_GAP or self.supports_source_gap) and
                    (reason != CALENDAR_OUTDATED or self.supports_calendar)):
                active["result"]["reasonCode"] = reason
        active["counts"] = counts
        if isinstance(issue, str):
            active["warning"] = issue
        with self.journal.tx():
            if self.supports_queue_high_seq:
                active["result"]["queueHighSeq"] = self.journal.high()
            self.journal.put("manualRun", active)
            self.journal.operation("manualRun", active)
        self.send_result(active, queue_high_seq_supported=self.supports_queue_high_seq)

    def send_result(self, active, *, queue_high_seq_supported=None):
        context = self.context()
        if context is None:
            return
        result = active["result"].copy()
        if "queueHighSeq" in result:
            if queue_high_seq_supported is None:
                # При повторе сервер мог сменить версию после сохранения результата.
                status, response = self.receiver.get("agent/run", context)
                if not self.valid(status, response):
                    return
                queue_high_seq_supported = response.get("queueHighSeqSupported") is True
            if not queue_high_seq_supported:
                del result["queueHighSeq"]
        body = {**context, "runId": active["runId"], **result}
        status, response = self.receiver.post("agent/run", body)
        if self.valid(status, response) and response.get("runId") == active["runId"]:
            run = response.get("manualRun")
            if response.get("status") == result["status"] and isinstance(run, dict) and (
                run.get("runId") == active["runId"] and all(
                    (type(run.get(key)) is type(value) and run[key] == value)
                    # null подтверждает приём отчёта с границей ниже уже известной серверу.
                    or (key == "queueHighSeq" and key in run and run[key] is None)
                    for key, value in result.items()
                )
            ):
                self.save(None)
        elif status == 409 and (response or {}).get("code") == "run_closed":
            self.save(None)
