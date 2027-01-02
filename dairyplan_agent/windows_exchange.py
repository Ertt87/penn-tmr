"""Состояние окна, автозапуск и обвязка штатного цикла обмена."""

from contextlib import contextmanager
from dataclasses import dataclass, replace
from datetime import datetime
import json
import os
from pathlib import Path
import sqlite3
from tempfile import NamedTemporaryFile
from threading import Event, Thread

from dairyplan_agent import reports
from dairyplan_agent.__main__ import configure_log, local_trigger, run_background
from dairyplan_agent.config import ConfigError
from dairyplan_agent.journal import AlreadyRunning, Journal, exclusive
from dairyplan_agent.source import SOURCE_MESSAGES, skipped_session_count
from dairyplan_agent.transport import DISABLED, Receiver
from dairyplan_agent.windows_text import REVIEW_ACTION, for_worker


RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
RUN_NAME = "DairyPlanAgent"


class Preferences:
    def __init__(self, path):
        self.path = path
        self.recovery_message = ""
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                raise ValueError("settings")
        except FileNotFoundError:
            data = {}
        except (OSError, ValueError, RecursionError):
            self.recovery_message = "Не удалось прочитать настройки окна. Откройте сохранённый профиль."
            data = {}
        value = data.get("profile")
        self.profile = Path(value) if isinstance(value, str) and Path(value).is_absolute() else None
        self.hide_explained = data.get("hideExplained") is True

    def save(self):
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with NamedTemporaryFile(dir=self.path.parent, delete=False) as stream:
            staged = Path(stream.name)
            try:
                stream.write(json.dumps({"profile": str(self.profile) if self.profile else None,
                                         "hideExplained": self.hide_explained}).encode("utf-8"))
            except BaseException:
                stream.close()
                staged.unlink(missing_ok=True)
                raise
        try:
            staged.replace(self.path)
        finally:
            staged.unlink(missing_ok=True)


class Startup:
    def __init__(self, exe, key=RUN_KEY):
        self.key = key
        self.command = f'"{exe}" --tray'

    def value(self):
        import winreg

        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, self.key) as key:
                return winreg.QueryValueEx(key, RUN_NAME)[0]
        except FileNotFoundError:
            return None

    def refresh(self):
        value = self.value()
        if value is not None and value != self.command:
            self.set(True)
        return value is not None

    def set(self, enabled):
        import winreg

        if enabled:
            with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, self.key, access=winreg.KEY_SET_VALUE) as key:
                winreg.SetValueEx(key, RUN_NAME, 0, winreg.REG_SZ, self.command)
        else:
            try:
                with winreg.OpenKey(winreg.HKEY_CURRENT_USER, self.key, 0, winreg.KEY_SET_VALUE) as key:
                    winreg.DeleteValue(key, RUN_NAME)
            except FileNotFoundError:
                pass


@dataclass(frozen=True)
class Status:
    heading: str
    detail: str = ""
    at: datetime | None = None
    delivered: int | None = None
    queued: int | None = None
    state: str = "stopped"
    alert: str | None = None


class Cancelled(Exception):
    pass


class ExchangeJournal(Journal):
    def __init__(self, settings, stop):
        self.stop = stop
        super().__init__(settings)

    @contextmanager
    def tx(self):
        if self.stop.is_set():
            raise Cancelled()
        with super().tx():
            yield
            if self.stop.is_set():
                raise Cancelled()


class ExchangeStop(Event):
    """Будит цикл для локальной заявки. Снимок, когда штатный цикл ждёт следующий опрос."""

    def __init__(self):
        super().__init__()
        self.wake = Event()
        self.idle = None

    def set(self):
        super().set()
        self.wake.set()

    def wait(self, timeout=None):
        if self.idle:
            self.idle()
        self.wake.wait(timeout)
        self.wake.clear()
        return self.is_set()


class ExchangeReceiver(Receiver):
    def __init__(self, settings, stop):
        super().__init__(settings, stop=stop)
        self.responses = {}
        self.activity = 0
        self.heartbeats = 0
        self.link = None

    def request(self, method, endpoint, data=None):
        if self.stop.is_set():
            raise Cancelled()
        status, response = super().request(method, endpoint, data)
        # Квитанцию завершившегося запроса можно обработать. Следующий запрос отменяется.
        route = endpoint.split("?", 1)[0]
        self.link = status
        if not (status == 409 and (response or {}).get("code") == "run_closed"):
            self.responses[method, route] = (status, response)
        self.activity += 1
        self.heartbeats += route == "heartbeat"
        return status, response

    def connection_issue(self):
        responses = self.responses.values()
        if any(status in (401, 403) for status, _ in responses):
            return ("Ключ подключения не подходит",
                    "Получите свежий файл подключения. В «Настройках» откройте «Изменить подключение» "
                    "и укажите действующий ключ.", None)
        if any(status == "tls_untrusted" for status, _ in responses):
            return ("Не удалось проверить сертификат",
                    "Проверьте адрес и сертификат в «Настройках» или обратитесь к администратору.", None)
        if self.link is None or self.link in (502, 503, 504):
            return ("Нет связи с программой «Анализ кормления»",
                    "Запустите «Анализ кормления» и проверьте адрес. Обмен возобновится сам.", "connection")
        if any(status == 409 and (reply or {}).get("code") == DISABLED for status, reply in responses):
            return ("Приём DairyPlan выключен",
                    "Включите приём DairyPlan в программе «Анализ кормления». Очередь сохранена.", None)
        if any(status not in (None, 200, 502, 503, 504) or status == 200 and reply is None
               for status, reply in responses):
            return ("«Анализ кормления» не подтвердил обмен",
                    "Проверьте подключение и откройте журнал. Очередь сохранена.", None)
        return None


class Exchange(Thread):
    def __init__(self, settings, previous=None):
        super().__init__(name="Обмен DairyPlan")
        self.stop = ExchangeStop()
        self.settings = settings
        self.status = replace(previous or Status(""), heading="Запускается обмен", detail="",
                              state="checking", alert=None)
        self.trigger = settings.journal.with_name(settings.journal.name + ".sync")
        self.log_path = settings.journal.with_name(settings.journal.name + ".log")
        self.reads = 0

    def request(self):
        local_trigger(self.trigger)
        self.stop.wake.set()

    def request_pending(self):
        return self.trigger.exists() or self.trigger.with_suffix(".sync.active").exists()

    def open_report(self, path):
        if self.stop.is_set():
            raise Cancelled()
        self.reads += 1
        return (self.settings.report_opener or reports._open_shared)(path)

    def watch(self, journal, receiver):
        activity = (self.reads, receiver.activity)
        if activity == self.activity:
            return
        self.activity = activity
        attempt = (self.reads, receiver.heartbeats)
        previous = self.attempt
        self.attempt = attempt
        ack = journal.acknowledged()
        self.status = replace(self.result(journal, receiver), at=datetime.now() if attempt != previous else self.status.at,
                              delivered=ack, queued=journal.high() - ack)

    def result(self, journal, receiver):
        if journal.get("pause"):
            return Status("Доставка приостановлена", REVIEW_ACTION, state="fault")
        mismatch = journal.get("calendarMismatch")
        if mismatch:
            message = for_worker(mismatch["message"].replace("через DairyPlanSetup", "через «Настройки»"))
            return Status("Нужно обновить расписание доек", message, state="fault")
        trouble = receiver.connection_issue()
        if trouble:
            heading, detail, alert = trouble
            return Status(heading, detail, state="fault", alert=alert)
        scan = journal.get("archiveScan") or {}
        if scan.get("error") or scan.get("unreadableRows") or scan.get("selectedMses") == 0:
            return Status("Проверьте архивный отчёт", "Откройте журнал и проверьте исходный отчёт и дату сверки.",
                          state="fault")
        for name, path in (() if journal.settings.archive_date else journal.settings.inputs.items()):
            status = journal.input_status(name)
            code = status["code"]
            if code != "ready":
                if code == "missing":
                    return Status("Файл отчёта не найден",
                                  f"Файл {path.name} пропал из папки отчётов. Восстановите выгрузку отчёта.",
                                  state="fault", alert="report")
                if code == "waiting_file":
                    return Status("Файл отчёта не найден", f"Дождитесь появления {path.name} в папке отчётов.",
                                  state="fault")
                heading, action = {
                    "busy": ("Файл отчёта занят", "Закройте программу, которая удерживает файл, или дождитесь окончания записи."),
                    "pending_tail": ("Ожидается готовый отчёт", "Дождитесь окончания выгрузки DPList."),
                    "scanning": ("Идёт чтение отчёта", "Чтение продолжится при следующем опросе."),
                }.get(code, ("Проверьте отчёт DPList", "Подробности есть в журнале обмена."))
                return Status(heading, f"{SOURCE_MESSAGES[code]} «{path.name}». {action}",
                              state="checking" if code in ("pending_tail", "scanning") else "fault")
        acknowledged = journal.acknowledged()
        if journal.high() > acknowledged:
            detail = "Часть данных ещё ждёт отправки."
        elif acknowledged:
            detail = "Данные из отчёта переданы."
        else:
            detail = "Новых данных для отправки нет."
        skipped = scan.get("skippedSessions", 0)
        if not journal.settings.archive_date:
            for name in journal.settings.inputs:
                row = journal.db.execute("""SELECT f.issues FROM fragments f JOIN cursors c
                    ON f.input=c.input AND f.generation=c.generation
                    WHERE f.input=? ORDER BY f.start DESC LIMIT 1""", (name,)).fetchone()
                if row:
                    skipped += skipped_session_count(row[0])
        if skipped:
            detail += f" Пропущено доек без времени начала или конца: {skipped}."
        return Status("Работает", detail, state="working")

    def run(self):
        log = None
        try:
            with exclusive(self.settings.journal.with_name(self.settings.journal.name + ".lock")):
                journal = ExchangeJournal(replace(self.settings, report_opener=self.open_report), self.stop)
                try:
                    receiver = ExchangeReceiver(journal.settings, self.stop)
                    log = configure_log(self.log_path)
                    log.info("Запущен агент DairyPlan.")
                    ack = journal.acknowledged()
                    self.activity = (0, 0)
                    self.attempt = (0, 0)
                    self.status = replace(self.status, heading="Проверяем подключение", detail="Проверяем отчёты и связь.",
                                          delivered=ack, queued=journal.high() - ack)
                    self.stop.idle = lambda: self.watch(journal, receiver)
                    run_background(journal, receiver, log, stop=self.stop, trigger=self.trigger)
                finally:
                    self.stop.idle = None
                    journal.close()
        except Cancelled:
            pass
        except AlreadyRunning as exc:
            self.status = replace(self.status, heading=str(exc),
                                  detail="Остановите другой экземпляр агента или его задание. Затем нажмите «Запустить обмен».",
                                  state="fault", alert=None)
        except (ConfigError, OSError, sqlite3.Error, ValueError) as exc:
            if log:
                log.exception("Обмен остановлен.")
            message = for_worker(str(exc)) if isinstance(exc, ConfigError) else "Проверьте доступ к профилю, журналу и отчётам."
            self.status = replace(self.status, heading="Обмен остановлен", detail=message, state="fault", alert=None)
        except Exception:
            if log:
                log.exception("Обмен остановлен.")
            self.status = replace(self.status, heading="Обмен остановлен",
                                  detail="Откройте журнал. Если обмен не запускается, обратитесь к администратору.",
                                  state="fault", alert=None)
        finally:
            if log:
                for handler in list(log.handlers):
                    log.removeHandler(handler)
                    handler.close()
            if self.stop.is_set():
                self.status = replace(self.status, heading="Обмен остановлен", detail="Нажмите «Запустить обмен».",
                                      state="stopped", alert=None)
