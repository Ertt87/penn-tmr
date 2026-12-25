# -*- coding: utf-8 -*-
"""Исходящая отправка отчётов и карточек в Telegram Bot API."""
import json
import urllib.error
import urllib.parse
import urllib.request
import uuid

from srv import state


def telegram_ready():
    t = state.CONFIG.get('telegram') or {}
    token = str(t.get('token') or '').strip()
    chat_id = str(t.get('chat_id') or '').strip()
    if not token or not chat_id:
        return False
    if token.startswith('СЮДА_') or chat_id.startswith('СЮДА_'):
        return False
    return True


def telegram_send(text, png):
    """Отправить итог в чат от имени бота. Ключ бота берётся из config.json и никуда не выводится."""
    t = state.CONFIG['telegram']
    base = (t.get('api_base') or 'https://api.telegram.org').rstrip('/')
    if png:
        boundary = uuid.uuid4().hex
        caption = text if len(text) <= 1000 else text[:997] + '…'
        parts = []
        for name, value in (('chat_id', str(t['chat_id'])), ('caption', caption)):
            parts.append(('--%s\r\nContent-Disposition: form-data; name="%s"\r\n\r\n%s\r\n' % (boundary, name, value)).encode('utf-8'))
        parts.append(('--%s\r\nContent-Disposition: form-data; name="photo"; filename="report.png"\r\n'
                      'Content-Type: image/png\r\n\r\n' % boundary).encode('utf-8'))
        parts.append(png)
        parts.append(('\r\n--%s--\r\n' % boundary).encode('utf-8'))
        req = urllib.request.Request('%s/bot%s/sendPhoto' % (base, t['token']), data=b''.join(parts),
                                     headers={'Content-Type': 'multipart/form-data; boundary=' + boundary})
    else:
        body = urllib.parse.urlencode({'chat_id': t['chat_id'], 'text': text}).encode('utf-8')
        req = urllib.request.Request('%s/bot%s/sendMessage' % (base, t['token']), data=body)
    try:
        with urllib.request.urlopen(req, timeout=25) as resp:
            return json.loads(resp.read().decode('utf-8'))
    except urllib.error.HTTPError as e:
        desc = ''
        try:
            body = json.loads(e.read().decode('utf-8', 'replace'))
            desc = body.get('description') or ''
        except Exception:
            pass
        raise RuntimeError('Telegram: %s' % (desc or ('HTTP %s' % e.code)))
    except (OSError, ValueError):
        raise RuntimeError('Нет связи с Telegram — проверьте интернет на компьютере фермы.')
