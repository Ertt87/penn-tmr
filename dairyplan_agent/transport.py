"""Прямая доставка событий по договору /api/dairyplan."""

import http.client
import json
import re
import ssl
import time
from datetime import date, datetime, timedelta
from urllib.parse import urlencode, urlsplit

from .config import ConfigError, clock, decode_json, fixed_zone, integer, read_token
from .journal import canonical, digest, fingerprint

RESPONSE_LIMIT = 65536
DISABLED = "dairyplan_disabled"
CALENDAR_HASH = re.compile(r"[0-9a-f]{64}\Z")


def tls_context(settings):
    if urlsplit(settings.receiver).scheme == "https":
        try:
            return ssl.create_default_context(cafile=str(settings.ca_file) if settings.ca_file else None)
        except (OSError, ValueError):
            raise ConfigError("Не удалось загрузить доверенные сертификаты TLS. Проверьте receiver.caFile и доступ к файлу.") from None
    return None


class Receiver:
    def __init__(self, settings, *, token=None, stop=None):
        self.url = urlsplit(settings.receiver)
        self.token = read_token(settings.token_file) if token is None else token
        self.context = tls_context(settings)
        self.timeout = settings.timeout
        self.stop = stop

    def post(self, endpoint, data):
        return self.request("POST", endpoint, data)

    def get(self, endpoint, query):
        return self.request("GET", endpoint + "?" + urlencode(query))

    def request(self, method, endpoint, data=None):
        if self.stop is not None and self.stop.is_set():
            return None, None
        if self.context is None:
            conn = http.client.HTTPConnection(self.url.hostname, self.url.port, timeout=self.timeout)
        else:
            conn = http.client.HTTPSConnection(self.url.hostname, self.url.port, timeout=self.timeout,
                                               context=self.context)
        raw = canonical(data).encode("utf-8") if data is not None else None
        headers = {"Authorization": "Bearer " + self.token, "Accept": "application/json"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        try:
            conn.request(method, "/api/dairyplan/" + endpoint, raw, headers)
            response = conn.getresponse()
            body = response.read(RESPONSE_LIMIT + 1)
            if len(body) <= RESPONSE_LIMIT:
                try:
                    value = decode_json(body)
                except (ValueError, RecursionError):
                    return response.status, None
                if isinstance(value, dict):
                    return response.status, value
            return response.status, None
        except ssl.SSLCertVerificationError:
            return "tls_untrusted", None
        except (OSError, http.client.HTTPException, ValueError, RecursionError):
            return None, None
        finally:
            conn.close()


def bound(response, binding):
    return all(response.get(key) == value for key, value in binding.items())


def farm_day(versions, now=None, reported=None):
    """Хозяйственные сутки. Берём более позднюю из своей даты и даты приёмника."""
    zone = fixed_zone(versions[0]["offset"])
    cut = clock(versions[0]["dayStart"])
    moment = (now or datetime.now(zone)).astimezone(zone)
    day = (moment - timedelta(hours=cut.hour, minutes=cut.minute)).date()
    try:
        return max(day, date.fromisoformat(reported))
    except (TypeError, ValueError):
        return day


def calendar_fields(response):
    """Сведения о календаре из ответа приёмника. None, если приёмник их не отдаёт."""
    periods = response.get("calendarPeriods")
    if isinstance(periods, list) and periods:
        return {"periods": periods}
    if "calendarVersion" not in response and "calendarHash" not in response:
        return None
    return {"version": response.get("calendarVersion"), "hash": response.get("calendarHash")}


def calendar_issue(versions, seen, day):
    """None, если читать можно. Иначе пара (вид, сообщение)."""
    incomplete = ("incomplete",
                  "Приёмник вернул неполные сведения о календаре. Новые отчёты не читаются. "
                  "Обновите приёмник и получите свежий файл подключения у администратора. Очередь сохранена.")
    periods = seen.get("periods")
    if periods is None:
        version, checksum = seen.get("version"), seen.get("hash")
        if type(version) is not int or not isinstance(checksum, str) or not CALENDAR_HASH.fullmatch(checksum):
            return incomplete
        expected = versions[-1]["version"]
        if version != expected or checksum != fingerprint(versions):
            return ("outdated",
                    f"Календарь приёмника обновился (версия {version}, в профиле {expected}). "
                    "Новые отчёты не читаются, чтобы не потерять данные нового расписания. "
                    "Получите свежий файл подключения у администратора и обновите профиль. Очередь сохранена.")
        return None
    different = ("different",
                 "Календарь приёмника расходится с профилем в прежних версиях. "
                 "Новые отчёты не читаются. Требуется сверка и свежий файл подключения.")
    if len(periods) < len(versions):
        return different
    for index, version in enumerate(versions):
        item = periods[index]
        if (not isinstance(item, dict) or item.get("version") != version["version"] or
                item.get("from") != version["from"] or item.get("hash") != fingerprint(versions[:index + 1])):
            return different
    if len(periods) == len(versions):
        return None
    first = periods[len(versions)]
    if not isinstance(first, dict) or type(first.get("version")) is not int:
        return incomplete
    try:
        start = date.fromisoformat(first["from"])
    except (KeyError, TypeError, ValueError):
        return incomplete
    # Заблаговременная регистрация будущего периода не прерывает действующий учёт.
    if start > day:
        return None
    return ("outdated",
            f"Календарь приёмника обновился: период {first['version']} с {first['from']}. "
            "Новые отчёты не читаются, чтобы не потерять данные нового расписания. "
            "Получите свежий файл подключения и обновите профиль через DairyPlanSetup. Очередь сохранена.")


def calendar_check(journal, receiver, now=None):
    """Сверяет действующий календарь приёмника до чтения новых данных.

    Последние полученные сведения хранятся в журнале. Сетевой сбой, таймаут и
    выключенный приём сами не доказывают смену календаря, но и не отменяют уже
    известное: замеченное расхождение и заранее объявленный период, который успел
    начаться. Возвращает (расхождение, сообщение).
    """
    settings = journal.settings
    get = getattr(receiver, "get", None)
    response = seen = context = None
    if get is not None:
        binding = journal.get("binding") or settings.binding
        context = {**settings.identity, "expectedDbId": binding["dbId"], "expectedEpoch": binding["epoch"]}
        status, reply = get("agent/run", context)
        if status == 200 and isinstance(reply, dict) and reply.get("ok") is True:
            response, seen = reply, calendar_fields(reply)
    live = seen is not None
    if live:
        journal.put("calendarSeen", seen)
    else:
        seen = journal.get("calendarSeen")
    message = None
    if seen is not None:
        day = farm_day(settings.versions, now, response.get("farmDay") if live else None)
        issue = calendar_issue(settings.versions, seen, day)
        if issue:
            message = issue[1]
            if not live:
                message += " Связь с приёмником недоступна; ранее замеченное расхождение не снято."
        elif live:
            journal.put("calendarConfirmed", day.isoformat())
        journal.put("calendarMismatch", {"message": message} if message else None)
    if response is not None and response.get("calendarReportSupported") is True:
        # Только для предупреждения оператору: отказ не меняет чтение, очередь и паузу.
        receiver.post("agent/run", {**context, "agentCalendarVersion": settings.versions[-1]["version"],
                                    "agentCalendarHash": fingerprint(settings.versions)})
    return message is not None, message


def failure(journal, status, response):
    if status == "tls_untrusted":
        return "Не удалось подтвердить сертификат TLS приёмника. Проверьте имя сервера и доверенные сертификаты. Очередь сохранена."
    if status == 409:
        if (response or {}).get("code") == DISABLED:
            return "Приём DairyPlan временно выключен. Очередь сохранена."
        journal.pause("receiver_conflict")
        return "Приёмник вернул 409. Требуется сверка с архивом."
    if status in (400, 403, 404, 413, 415, 422):
        return "Приёмник отклонил запрос (%d). Проверьте настройки, доступ и версию приёмника." % status
    return "Приёмник недоступен или ответ не завершён. Очередь сохранена."


def deliver(journal, receiver, seconds=None, *, rejected=None):
    settings = journal.settings
    binding = journal.get("binding")
    if binding != settings.binding:
        journal.pause("binding_changed")
    if journal.get("pause"):
        return "Доставка приостановлена до сверки с архивом."
    envelope = {"expectedDbId": binding["dbId"], "expectedEpoch": binding["epoch"]}
    high = journal.high()
    heartbeat = {**envelope, **settings.identity, "highSeq": high,
                 "observedThrough": (None if journal.get("needsHistory", True)
                                     else journal.get("observedThrough"))}
    status, response = receiver.post("heartbeat", heartbeat)
    if status != 200:
        return failure(journal, status, response)
    if response is None:
        return "Некорректная квитанция heartbeat. Очередь сохранена."
    if ({"dbId", "epoch"} <= response.keys()) and not bound(response, binding):
        journal.pause("receiver_changed")
        return "Изменилась база или эпоха приёмника. Требуется сверка с архивом."
    contiguous = response.get("contiguousSeq")
    remote_high = response.get("highSeq")
    if (response.get("ok") is not True or not bound(response, binding) or
            type(response.get("paused")) is not bool or not integer(contiguous, 0, 2**63 - 1) or
            not integer(remote_high, 0, 2**63 - 1) or contiguous > remote_high):
        return "Некорректная квитанция heartbeat. Очередь сохранена."
    if response["paused"] or contiguous < journal.acknowledged() or remote_high > high:
        journal.pause("receiver_sequence")
        return "Приёмник приостановлен или расходится с архивом. Требуется сверка."
    deadline = time.monotonic() + seconds if seconds is not None else None
    while True:
        item = journal.waiting()
        if item is None:
            return None
        event = json.loads(item["body"])
        if digest(item["body"]) != item["hash"] or event.get("seq") != item["seq"]:
            journal.pause("archive_integrity")
            return "Повреждено событие в локальном архиве."
        status, receipt = receiver.post("import", {**envelope, "hash": item["hash"], "event": event})
        if status != 200:
            if rejected is not None and status in (400, 413, 415, 422):
                rejected.append(status)
            return failure(journal, status, receipt)
        if receipt and ({"dbId", "epoch"} <= receipt.keys()) and not bound(receipt, binding):
            journal.pause("receiver_changed")
            return "Изменилась база или эпоха приёмника. Требуется сверка с архивом."
        if (not receipt or receipt.get("ok") is not True or receipt.get("status") != "stored" or
                not bound(receipt, binding) or type(receipt.get("seq")) is not int or
                receipt["seq"] != item["seq"] or receipt.get("hash") != item["hash"] or
                any(receipt.get(key) != event[key] for key in ("sourceId", "sourceEpoch", "streamId")) or
                not integer(receipt.get("rev"), 0, 2**63 - 1) or not isinstance(receipt.get("result"), str)
                or (settings.archive_date and receipt["result"] != "archive_only")):
            return "Квитанция не соответствует событию. Очередь сохранена."
        journal.save_receipt(receipt)
        if deadline is not None and time.monotonic() >= deadline and journal.waiting() is not None:
            return "Часть очереди сохранена. Доставка продолжится в следующем цикле."
