"""HTTP-граница. Импорт и управление принимаются только локально, с разными ключами."""
import hmac
import ipaddress
import json
import select
import time
import urllib.parse

from srv import dairyplan, state
from srv.dairyplan_rules import Error, encode


def tokens_for(options):
    if isinstance(options, dict):
        agent, admin = options.get('agentToken'), options.get('adminToken')
        if agent != admin and all(isinstance(v, str) and 32 <= len(v) <= 512 and
                                  v.isascii() and v.isprintable() and ' ' not in v for v in (agent, admin)):
            return agent, admin
    return None


def _tokens():
    return tokens_for(state.CONFIG.get('dairyplan'))


def quick_available(handler):
    """Строгий локальный канал обычного TMR. Никогда не доверять адресу из заголовков."""
    h = handler.headers
    if (handler.pilot_receiver or getattr(handler, 'dairyplan_shadow_only', False)
            or not getattr(handler.server, 'dairyplan_quick', None)):
        return False
    port = handler.server.server_address[1]
    hosts = {name + (':' + str(port) if port != 80 else '') for name in ('localhost', '127.0.0.1', '[::1]')}
    host = h.get('Host', '')
    return (host in hosts and h.get_all('Host') == [host] and local(handler)
            and ipaddress.ip_address(handler.connection.getpeername()[0]).is_loopback
            and ipaddress.ip_address(handler.connection.getsockname()[0]).is_loopback
            and not any(k.lower().replace('_', '-').startswith(
                ('forwarded', 'x-forwarded', 'proxy-', 'x-original-', 'x-real-', 'via', 'true-client-ip',
                 'cf-connecting-ip', 'x-proxy-', 'x-client-ip', 'x-cluster-client-ip')) for k in h))


def _quick(handler, op, write):
    h = handler.headers
    if (not write or handler.path != '/api/dairyplan/' + op or not quick_available(handler)
            or h.get_all('Origin') != ['http://' + h.get('Host')]
            or h.get_all('Sec-Fetch-Site') != ['same-origin'] or h.get_all('X-DairyPlan-Quick') != ['1']
            or len(h.get_all('Content-Type', [])) != 1):
        raise Error('Откройте приложение на компьютере с базой через localhost.', 'forbidden', 403)
    body = _read(handler)
    encode(body)
    action = op[len('quick/'):]
    deadline = time.monotonic() + (120 if action in ('key', 'start') else 180)

    def pending():
        # HTTP/1.0: после тела запроса читаемость сокета означает прерывание
        # или недопустимые дополнительные данные. Подтверждение тогда истекло.
        try:
            return time.monotonic() < deadline and not select.select([handler.connection], [], [], 0)[0]
        except (OSError, ValueError):
            return False

    result = handler.server.dairyplan_quick.request(action, body, pending=pending)
    # Без сжатия, промежуточных файлов на сервере и публичного кэширования.
    data = encode(result).encode('utf-8')
    handler.send_response(200)
    if action == 'connection':
        handler.send_header('Content-Disposition', 'attachment; filename="DairyPlan.connection.json"')
    handler.send_header('Content-Type', 'application/json; charset=utf-8')
    handler.send_header('Content-Length', str(len(data)))
    handler.send_header('Cache-Control', 'private, no-store')
    handler.send_header('Pragma', 'no-cache')
    handler.send_header('Cross-Origin-Resource-Policy', 'same-origin')
    handler.send_security_headers()
    handler.end_headers()
    handler.wfile.write(data)


def local(handler):
    return ipaddress.ip_address(handler.client_address[0]).is_loopback


def _access(handler, op):
    tokens = _tokens()
    if not tokens or not local(handler):
        raise Error('Нет доступа к приёмнику', 'forbidden', 403)
    if op in dairyplan.AGENT:
        if handler.headers.get('Origin') is not None or handler.headers.get('Sec-Fetch-Site') is not None:
            raise Error('Браузерный импорт запрещён', 'forbidden', 403)
        key, expected = 'Authorization', 'Bearer ' + tokens[0]
    elif op in dairyplan.ADMIN:
        key, expected = 'X-DairyPlan-Admin', tokens[1]
    else:
        raise Error('Нет такого адреса', 'not_found', 404)
    values = handler.headers.get_all(key, [])
    if len(values) != 1 or not values[0].isascii() or not hmac.compare_digest(values[0], expected):
        raise Error('Нет доступа к приёмнику', 'forbidden', 403)
    return tokens


def _unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError()
    return result


def reject_secret(body, tokens):
    raw = encode(body)
    if any(encode(token)[1:-1] in raw for token in tokens):
        raise Error('Секрет не должен попадать в данные', 'invalid', 400)


def _read(handler):
    lengths = handler.headers.get_all('Content-Length', [])
    if len(lengths) != 1 or not lengths[0].isascii() or not lengths[0].isdigit() or 'Transfer-Encoding' in handler.headers:
        raise Error('Требуется один Content-Length', 'invalid', 400)
    if len(lengths[0]) > 8 or int(lengths[0]) > 1024 * 1024:
        raise Error('Слишком большой запрос', 'too_large', 413)
    size = int(lengths[0])
    raw = handler.rfile.read(size)
    try:
        body = json.loads(raw.decode('utf-8'), object_pairs_hook=_unique)
        if len(raw) == size and isinstance(body, dict):
            return body
    except (ValueError, RecursionError):
        pass
    raise Error('Нужен корректный JSON в UTF-8', 'invalid', 400)


def dispatch(handler, url, write):
    op = url.path[len('/api/dairyplan/'):]
    try:
        handler.check_request_security(is_write=write)
        if op.startswith('quick/'):
            return _quick(handler, op, write)
        if write:
            tokens = _tokens() if op == 'run' else _access(handler, op)
            if not tokens:
                raise Error('Не настроен приём DairyPlan', 'paused', 409)
            if url.query or url.params or url.fragment:
                raise Error('Не передавайте параметры в URL', 'invalid', 400)
            body = _read(handler)
            if op == 'run':
                if body:
                    raise Error('Запуск не принимает аргументов', 'invalid', 400)
                if 'X-DairyPlan-DbId' in handler.headers or 'X-DairyPlan-Epoch' in handler.headers:
                    body = dict(expectedDbId=handler.headers.get('X-DairyPlan-DbId'),
                                expectedEpoch=handler.headers.get('X-DairyPlan-Epoch'))
            reject_secret(body, tokens)
            result = dairyplan.post(op, body)
        else:
            qs = urllib.parse.parse_qs(url.query, keep_blank_values=True)
            quick = getattr(handler.server, 'dairyplan_quick', None)
            quick_profile = bool(quick and op in ('state', 'days') and quick.owns_profile())
            manage = bool(_tokens()) and (quick_available(handler) if quick_profile else local(handler))
            if op == 'agent/run':
                _access(handler, op)
                if any(len(values) != 1 for values in qs.values()):
                    raise Error('Повтор параметра', 'invalid', 400)
                result = dairyplan.pending_run({k: values[0] for k, values in qs.items()})
            elif op == 'state':
                result = dairyplan.status(manage)
            elif op == 'days':
                result = dairyplan.days(qs.get('from', [None])[0], qs.get('to', [None])[0], manage)
            elif op == 'history':
                if any(len(values) != 1 for values in qs.values()):
                    raise Error('Повтор параметра', 'invalid', 400)
                result = dairyplan.history(qs.get('date', [''])[0], qs.get('slot', [None])[0])
            else:
                raise Error('Нет такого адреса', 'not_found', 404)
            if op in ('state', 'days') and getattr(handler, 'dairyplan_shadow_only', False):
                result['shadowOnly'] = True
            if quick_profile:
                result['quickProfile'] = True
    except state.HttpError as exc:
        return handler.send_json(dict(ok=False, error=str(exc), code=getattr(exc, 'code', 'invalid')), exc.status)
    except Exception:
        # В журнал сервера не должны попасть сырые параметры или заголовки агента.
        return handler.send_json(dict(ok=False, error='Не удалось выполнить операцию DairyPlan', code='internal'), 500)
    return handler.send_json(result)
