# -*- coding: utf-8 -*-
"""BFF-клиент интеграции с Kepler External API v1."""
import json
import math
import re
import socket
import urllib.error
import urllib.parse
import urllib.request

from srv import state
from srv.validator import _check_iso_date, _is_num

_KEPLER_TAIL_RE = re.compile(r'/(?:admin|api)(?:/.*)?$', re.I)


def _normalize_kepler_url(raw_url):
    val = str(raw_url or '').strip() or state.KEPLER_DEFAULT_URL
    parsed = urllib.parse.urlparse(val)
    if parsed.scheme not in ('http', 'https') or not parsed.netloc:
        raise state.HttpError('Некорректный адрес сервера Kepler (укажите https://...)', 422)
    path = _KEPLER_TAIL_RE.sub('', (parsed.path or '').rstrip('/')).rstrip('/')
    return urllib.parse.urlunparse((parsed.scheme, parsed.netloc, path, '', '', ''))


def kepler_ready():
    k = state.CONFIG.get('kepler') or {}
    return bool(str(k.get('url') or '').strip() and str(k.get('token') or '').strip())


def kepler_config_public():
    k = state.CONFIG.get('kepler') or {}
    url = str(k.get('url') or state.KEPLER_DEFAULT_URL).strip() or state.KEPLER_DEFAULT_URL
    tok = str(k.get('token') or '').strip()
    mask = ('…' + tok[-6:]) if len(tok) > 8 else ('••••' if tok else '')
    return {
        'configured': bool(url and tok),
        'url': url,
        'tokenMask': mask,
    }


def configure_kepler(url_val, token_val=None, clear=False):
    cur = state.CONFIG.get('kepler') or {}
    cur_url = str(cur.get('url') or state.KEPLER_DEFAULT_URL).strip() or state.KEPLER_DEFAULT_URL
    norm_url = _normalize_kepler_url(url_val if url_val not in (None, '') else cur_url)
    if clear:
        state.save_config_updates({'kepler': {'url': norm_url, 'token': ''}})
        return kepler_config_public()
    raw_tok = str(token_val or '').strip()
    if raw_tok.lower().startswith('bearer '):
        raw_tok = raw_tok[7:].strip()
    final_tok = raw_tok or str(cur.get('token') or '').strip()
    if not final_tok:
        raise state.HttpError('Введите API-ключ Kepler', 422)
    state.save_config_updates({'kepler': {'url': norm_url, 'token': final_tok}})
    return kepler_config_public()


def _kepler_request_json(full_url, token):
    req = urllib.request.Request(
        full_url,
        headers={
            'Authorization': 'Bearer ' + token,
            'Accept': 'application/json',
            'User-Agent': 'TMRSieve/' + state.VERSION,
        },
    )
    host = (urllib.parse.urlparse(full_url).hostname or '').lower()
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({})) if host in ('127.0.0.1', 'localhost', '::1') else urllib.request.build_opener()
    try:
        with opener.open(req, timeout=15) as resp:
            raw = resp.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            raise state.HttpError('Kepler отклонил API-ключ (HTTP %d) — проверьте ключ и права доступа (feeding-references:read, unloads:read)' % e.code, 502)
        desc = ''
        try:
            err_obj = json.loads(e.read().decode('utf-8', 'replace'))
            desc = err_obj.get('message') or err_obj.get('error') or ''
        except Exception:
            pass
        raise state.HttpError('Ошибка сервера Kepler (HTTP %d)%s' % (e.code, (': ' + desc) if desc else ''), 502)
    except (urllib.error.URLError, socket.timeout, OSError) as e:
        raise state.HttpError('Не удалось связаться с сервером Kepler: %s' % e, 502)
    try:
        obj = json.loads(raw or '{}')
    except ValueError:
        raise state.HttpError('Некорректный JSON-ответ от Kepler', 502)
    if not isinstance(obj, dict):
        raise state.HttpError('Неожиданный формат ответа от Kepler', 502)
    return obj


def _kepler_get_paginated(endpoint_path, params=None):
    if not kepler_ready():
        raise state.HttpError('Интеграция с Kepler не настроена: укажите API-ключ в разделе «Настройки».', 400)
    k = state.CONFIG['kepler']
    base = _normalize_kepler_url(k.get('url') or state.KEPLER_DEFAULT_URL)
    token = str(k.get('token') or '').strip()
    rows = []
    cursor = None
    for _ in range(30):
        q = dict(params or {})
        q['per_page'] = '200'
        if cursor:
            q['cursor'] = str(cursor)
        url = '%s/api/external/v1/%s?%s' % (base, endpoint_path.lstrip('/'), urllib.parse.urlencode(q))
        res = _kepler_request_json(url, token)
        batch = res.get('data')
        if isinstance(batch, list):
            rows.extend(batch)
        meta = res.get('meta') or {}
        next_cur = meta.get('next_cursor')
        if not meta.get('has_more') or not next_cur or next_cur == cursor:
            break
        cursor = next_cur
    return rows


def kepler_fetch_groups():
    raw = _kepler_get_paginated('feeding-references/groups')
    groups = []
    for g in raw:
        if not isinstance(g, dict) or g.get('id') in (None, ''):
            continue
        bodies = g.get('bodies')
        try:
            bodies_val = int(round(float(bodies))) if _is_num(bodies) else None
        except (TypeError, ValueError):
            bodies_val = None
        norma = g.get('norma')
        norma_val = float(norma) if _is_num(norma) else None
        groups.append({
            'id': str(g.get('id')),
            'name': str(g.get('name') or '').strip() or ('Группа #' + str(g.get('id'))),
            'bodies': bodies_val,
            'norma': norma_val,
            'archived': bool(g.get('archived')),
        })
    return {'groups': groups}


def kepler_fetch_daily_unloads(date_iso):
    _check_iso_date(date_iso, 'дата раздачи')
    groups_list = kepler_fetch_groups()['groups']
    gmap = {g['id']: g for g in groups_list}
    gorder = [g['id'] for g in groups_list]
    raw_unloads = _kepler_get_paginated('unloads', {'date_from': date_iso, 'date_to': date_iso})
    agg = {}
    total_cnt = 0
    for u in raw_unloads:
        if not isinstance(u, dict):
            continue
        # В Kepler occurred_at содержит местное время фермы с суффиксом Z — берём дату напрямую без сдвига пояса.
        occ = str(u.get('occurred_at') or u.get('finished_at') or u.get('started_at') or '').strip()
        if len(occ) >= 10 and state.DATE_RE.match(occ[:10]) and occ[:10] != date_iso:
            continue
        gid_raw = u.get('group_id')
        if gid_raw in (None, ''):
            continue
        gid = str(gid_raw)
        w_raw = u.get('weight')
        try:
            w = float(w_raw) if w_raw is not None else 0.0
        except (TypeError, ValueError):
            w = 0.0
        if not math.isfinite(w) or w <= 0:
            continue
        total_cnt += 1
        bucket = agg.get(gid)
        if bucket is None:
            bucket = {'fedKg': 0.0, 'unloadCount': 0, 'firstAt': '', 'lastAt': '', 'issuesCount': 0}
            agg[gid] = bucket
        bucket['fedKg'] += w
        bucket['unloadCount'] += 1
        t_hm = occ[11:16] if len(occ) >= 16 and occ[10] in ('T', ' ') else ''
        if t_hm:
            if not bucket['firstAt'] or t_hm < bucket['firstAt']:
                bucket['firstAt'] = t_hm
            if not bucket['lastAt'] or t_hm > bucket['lastAt']:
                bucket['lastAt'] = t_hm
        if u.get('data_issues'):
            bucket['issuesCount'] += 1

    seen = set()
    items = []
    ordered_ids = []
    for gid in gorder:
        if gid in agg and gid not in seen:
            seen.add(gid)
            ordered_ids.append(gid)
    for gid in sorted(agg.keys()):
        if gid not in seen:
            ordered_ids.append(gid)
    for gid in ordered_ids:
        st_agg = agg[gid]
        grp = gmap.get(gid) or {}
        items.append({
            'groupId': gid,
            'keplerName': grp.get('name') or ('Группа #' + gid),
            'bodies': grp.get('bodies'),
            'fedKg': round(st_agg['fedKg'], 1),
            'unloadCount': st_agg['unloadCount'],
            'firstAt': st_agg['firstAt'],
            'lastAt': st_agg['lastAt'],
            'issuesCount': st_agg['issuesCount'],
        })
    return {
        'date': date_iso,
        'totalUnloads': total_cnt,
        'items': items,
        'groups': groups_list,
    }
