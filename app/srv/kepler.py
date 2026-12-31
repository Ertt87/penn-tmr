# -*- coding: utf-8 -*-
"""BFF-клиент интеграции с Kepler External API v1."""
import datetime
import hashlib
import http.client
import json
import math
import os
import re
import socket
import threading
import urllib.error
import urllib.parse
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextvars import ContextVar, copy_context

from srv import db, state
from srv.kepler_names import _WAREHOUSE_RE, summary_group
from srv.validator import _check_iso_date, _is_num, _validate_kepler_day_data

_KEPLER_TAIL_RE = re.compile(r'/(?:admin|api)(?:/.*)?$', re.I)
_SNAPSHOT_CACHE_LOCK = threading.Lock()
_SNAPSHOT_CACHE = {}
_SNAPSHOT_CACHE_LOADED_DIR = None
_SNAPSHOT_CACHE_MAX = 1500
_KEPLER_CONFIG_REV = uuid.uuid4().hex
_SYNC_SOURCE = ContextVar('kepler_sync_source', default=None)
_CONC_COMP_RE = re.compile(r'комбикорм|концентр|шрот|жмых|премикс|буфер|зерн|дробл|сод|соль|мел|зцм|добав|паток|мелас|жыр|жир|белков|минерал', re.I)


def _cache_file_path():
    return os.path.join(state.DATA, 'kepler_cache.json')


def _ensure_cache_loaded_locked():
    global _SNAPSHOT_CACHE_LOADED_DIR
    cur_dir = os.path.abspath(state.DATA)
    if _SNAPSHOT_CACHE_LOADED_DIR == cur_dir:
        return
    _SNAPSHOT_CACHE.clear()
    _SNAPSHOT_CACHE_LOADED_DIR = cur_dir
    path = _cache_file_path()
    if not os.path.isfile(path):
        return
    try:
        with open(path, 'r', encoding='utf-8') as f:
            raw = json.load(f)
    except (OSError, ValueError):
        return
    if not isinstance(raw, dict):
        return
    cutoff = (datetime.date.today() - datetime.timedelta(days=90)).isoformat()
    for base_k, entries in raw.items():
        if not isinstance(entries, dict):
            continue
        for sid_k, entry in entries.items():
            if not isinstance(entry, dict):
                continue
            ts = str(entry.get('ts') or '')
            if ts and ts < cutoff:
                continue
            gmap_s = entry.get('map')
            if isinstance(gmap_s, dict):
                _SNAPSHOT_CACHE[(str(base_k), str(sid_k))] = {'map': gmap_s, 'ts': ts or datetime.date.today().isoformat()}


def _save_cache_locked():
    path = _cache_file_path()
    cutoff = (datetime.date.today() - datetime.timedelta(days=90)).isoformat()
    out = {}
    items = list(_SNAPSHOT_CACHE.items())[-_SNAPSHOT_CACHE_MAX:]
    for (base_k, sid_k), entry in items:
        if not isinstance(entry, dict):
            continue
        ts = str(entry.get('ts') or '')
        if ts and ts < cutoff:
            continue
        out.setdefault(base_k, {})[sid_k] = {'map': entry.get('map') or {}, 'ts': ts}
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = '%s.tmp.%d.%d' % (path, os.getpid(), threading.get_ident())
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(out, f, ensure_ascii=False, separators=(',', ':'))
        os.replace(tmp, path)
    except OSError:
        pass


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


class KeplerIncomplete(state.HttpError):
    def __init__(self, message):
        super().__init__(message, 422)


class _KeplerAccessError(state.HttpError):
    pass


def _configured_source():
    k = state.CONFIG.get('kepler') or {}
    return (_normalize_kepler_url(k.get('url')), str(k.get('token') or '').strip(), _KEPLER_CONFIG_REV)


def _source():
    return _SYNC_SOURCE.get() or _configured_source()


def _submit(executor, fn, *args):
    return executor.submit(copy_context().run, fn, *args)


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
    global _SNAPSHOT_CACHE_LOADED_DIR, _KEPLER_CONFIG_REV
    with state.LOCK:
        previous = state.CONFIG.get('kepler')
        cur_url, cur_token, _ = _configured_source()
        norm_url = _normalize_kepler_url(url_val if url_val not in (None, '') else cur_url)
        final_tok = ''
        if not clear:
            raw_tok = str(token_val or '').strip()
            if raw_tok.lower().startswith('bearer '):
                raw_tok = raw_tok[7:].strip()
            if not raw_tok and cur_token and not _keeps_key(cur_url, norm_url):
                raise state.HttpError('Адрес сервера Kepler изменился — введите API-ключ заново', 422)
            final_tok = raw_tok or cur_token
            if not final_tok:
                raise state.HttpError('Введите API-ключ Kepler', 422)
        with _SNAPSHOT_CACHE_LOCK:
            try:
                state.save_config_updates({'kepler': {'url': norm_url, 'token': final_tok}})
            except (OSError, ValueError):
                state.CONFIG['kepler'] = previous
                raise
            if (norm_url, final_tok) != (cur_url, cur_token):
                _KEPLER_CONFIG_REV = uuid.uuid4().hex
            _SNAPSHOT_CACHE.clear()
            _SNAPSHOT_CACHE_LOADED_DIR = None
            try:
                os.remove(_cache_file_path())
            except OSError:
                pass
        return kepler_config_public()


def _keeps_key(old_url, new_url):
    """Ключ остаётся на том же сервере и не переходит с https на открытый http."""
    old, new = urllib.parse.urlparse(old_url), urllib.parse.urlparse(new_url)
    return old.netloc.lower() == new.netloc.lower() and not (old.scheme.lower() == 'https' and new.scheme.lower() != 'https')


class _SameHostRedirect(urllib.request.HTTPRedirectHandler):
    """Не отдаёт API-ключ чужому серверу, если Kepler перенаправил запрос."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        next_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if next_req is not None and not _keeps_key(req.full_url, newurl):
            next_req.remove_header('Authorization')
        return next_req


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
    handlers = [_SameHostRedirect()]
    if host in ('127.0.0.1', 'localhost', '::1'):
        handlers.append(urllib.request.ProxyHandler({}))
    opener = urllib.request.build_opener(*handlers)
    try:
        with opener.open(req, timeout=15) as resp:
            raw = resp.read(state.MAX_BODY + 1)
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            raise _KeplerAccessError('Kepler отклонил API-ключ (HTTP %d) — проверьте ключ и права доступа (feeding-references:read, unloads:read)' % e.code, 502)
        raise state.HttpError('Ошибка сервера Kepler (HTTP %d)' % e.code, 502)
    except (urllib.error.URLError, socket.timeout, OSError, http.client.HTTPException):
        raise state.HttpError('Не удалось связаться с сервером Kepler', 502)
    if len(raw) > state.MAX_BODY:
        raise KeplerIncomplete('Размер страницы ответа Kepler превышает %d байт' % state.MAX_BODY)
    try:
        obj = json.loads(raw)
    except ValueError:
        raise state.HttpError('Некорректный JSON-ответ от Kepler', 502)
    if not isinstance(obj, dict):
        raise state.HttpError('Неожиданный формат ответа от Kepler', 502)
    return obj


def _kepler_get_paginated(endpoint_path, params=None):
    base, token, _ = _source()
    if not token:
        raise state.HttpError('Интеграция с Kepler не настроена: укажите API-ключ в разделе «Настройки».', 400)
    rows = []
    cursor = None
    cursors = set()
    for _ in range(30):
        q = dict(params or {})
        q['per_page'] = '200'
        if cursor:
            q['cursor'] = str(cursor)
        url = '%s/api/external/v1/%s?%s' % (base, endpoint_path.lstrip('/'), urllib.parse.urlencode(q))
        res = _kepler_request_json(url, token)
        batch = res.get('data')
        if res.get('success') is False or not isinstance(batch, list) or any(not isinstance(row, dict) for row in batch):
            raise state.HttpError('Kepler вернул некорректный список данных', 502)
        rows.extend(batch)
        meta = res.get('meta') or {}
        if not isinstance(meta, dict):
            raise state.HttpError('Kepler вернул некорректные данные пагинации', 502)
        if not meta.get('has_more'):
            return rows
        next_cur = meta.get('next_cursor')
        if not next_cur or str(next_cur) in cursors:
            break
        cursors.add(str(next_cur))
        cursor = next_cur
    raise KeplerIncomplete('Kepler не вернул все страницы данных (%s, получено строк: %d)' % (endpoint_path, len(rows)))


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


def kepler_fetch_mixers():
    raw = _kepler_get_paginated('feeding-references/feed-mixers')
    mixers = []
    for m in raw:
        if not isinstance(m, dict) or m.get('id') in (None, ''):
            continue
        p_raw = m.get('payload')
        try:
            payload_val = float(p_raw) if _is_num(p_raw) and float(p_raw) > 0 else None
        except (TypeError, ValueError):
            payload_val = None
        mixers.append({
            'id': str(m.get('id')),
            'name': str(m.get('name') or '').strip() or ('Миксер #' + str(m.get('id'))),
            'payload': round(payload_val, 1) if payload_val is not None else None,
            'archived': bool(m.get('archived')),
        })
    return {'mixers': mixers}


def _parse_pos_int(val):
    try:
        if not _is_num(val):
            return None
        iv = int(round(float(val)))
        return iv if iv > 0 else None
    except (TypeError, ValueError):
        return None


def _parse_pos_float(val):
    try:
        if not _is_num(val):
            return None
        fv = float(val)
        return round(fv, 1) if fv > 0 else None
    except (TypeError, ValueError):
        return None


def _fmt_kg(val):
    v = round(float(val), 1)
    return str(int(v)) if v == int(v) else ('%.1f' % v).replace('.', ',')


def _kepler_fetch_snapshot_groups(base, token, sid_str, save=True):
    if not sid_str:
        return None
    ck = (base, sid_str)
    source_rev = _source()[2]
    with _SNAPSHOT_CACHE_LOCK:
        if source_rev == _KEPLER_CONFIG_REV:
            _ensure_cache_loaded_locked()
            cached = _SNAPSHOT_CACHE.get(ck)
            if cached is not None:
                return cached.get('map')
    url = '%s/api/external/v1/feeding-snapshots/%s' % (base, urllib.parse.quote(sid_str, safe=''))
    try:
        res = _kepler_request_json(url, token)
    except _KeplerAccessError:
        raise
    except state.HttpError:
        return None
    data = res.get('data')
    if not isinstance(data, dict) or not isinstance(data.get('groups'), list):
        return None
    gmap_snap = {}
    for g in (data.get('groups') or []):
        if not isinstance(g, dict):
            continue
        gid_raw = g.get('group_id')
        if gid_raw in (None, ''):
            continue
        bval = _parse_pos_int(g.get('bodies'))
        pval = _parse_pos_float(g.get('planned_weight'))
        if bval is not None or pval is not None:
            gmap_snap[str(gid_raw)] = {'bodies': bval, 'plannedKg': pval}
    today_str = datetime.date.today().isoformat()
    with _SNAPSHOT_CACHE_LOCK:
        if source_rev != _KEPLER_CONFIG_REV:
            return gmap_snap
        _ensure_cache_loaded_locked()
        while len(_SNAPSHOT_CACHE) >= _SNAPSHOT_CACHE_MAX:
            oldest_key = next(iter(_SNAPSHOT_CACHE))
            _SNAPSHOT_CACHE.pop(oldest_key, None)
        _SNAPSHOT_CACHE[ck] = {'map': gmap_snap, 'ts': today_str}
        if save:
            _save_cache_locked()
    return gmap_snap


def _snap_entry_bodies(bm, gid):
    if not isinstance(bm, dict) or gid not in bm:
        return None
    val = bm[gid]
    if isinstance(val, dict):
        return val.get('bodies')
    return val if _is_num(val) and val > 0 else None


def _snap_entry_planned(bm, gid):
    if not isinstance(bm, dict) or gid not in bm:
        return None
    val = bm[gid]
    if isinstance(val, dict):
        return val.get('plannedKg')
    return None


def _kepler_fetch_snapshots_batch(base, token, sids):
    snap_maps = {}
    to_fetch = []
    source_rev = _source()[2]
    with _SNAPSHOT_CACHE_LOCK:
        _ensure_cache_loaded_locked()
        for s in sids:
            if not s or s in snap_maps:
                continue
            cached = _SNAPSHOT_CACHE.get((base, s)) if source_rev == _KEPLER_CONFIG_REV else None
            if cached is not None:
                snap_maps[s] = cached.get('map')
            elif s not in to_fetch:
                to_fetch.append(s)
    if not to_fetch:
        return snap_maps
    if len(to_fetch) == 1:
        s0 = to_fetch[0]
        snap_maps[s0] = _kepler_fetch_snapshot_groups(base, token, s0, save=False)
    else:
        with ThreadPoolExecutor(max_workers=8) as ex:
            futures = {s: ex.submit(copy_context().run, _kepler_fetch_snapshot_groups, base, token, s, False) for s in to_fetch}
            for s, future in futures.items():
                snap_maps[s] = future.result()
    if any(snap_maps.get(s) is not None for s in to_fetch):
        with _SNAPSHOT_CACHE_LOCK:
            if source_rev == _KEPLER_CONFIG_REV:
                _save_cache_locked()
    return snap_maps


def _kepler_resolve_fallback_bodies(date_iso, unresolved_ids, gmap):
    resolved = {}
    sources = {}
    incomplete = False
    if unresolved_ids:
        try:
            raw_leftovers = _kepler_get_paginated('leftovers', {'date_from': date_iso, 'date_to': date_iso})
        except state.HttpError as exc:
            incomplete = isinstance(exc, KeplerIncomplete)
            raw_leftovers = []
        leftover_bodies = {}
        for row in raw_leftovers:
            if not isinstance(row, dict):
                continue
            if str(row.get('date') or '')[:10] != date_iso:
                continue
            for it in (row.get('items') or []):
                if not isinstance(it, dict):
                    continue
                igid = it.get('group_id')
                if igid in (None, ''):
                    continue
                bval = _parse_pos_int(it.get('bodies'))
                if bval is not None:
                    leftover_bodies[str(igid)] = bval
        for gid in unresolved_ids:
            if gid in leftover_bodies:
                resolved[gid] = leftover_bodies[gid]
                sources[gid] = 'leftovers'
    for gid in unresolved_ids:
        if gid not in resolved:
            resolved[gid] = (gmap.get(gid) or {}).get('bodies')
            sources[gid] = 'current'
    return resolved, sources, incomplete


def _extract_hm(raw_ts):
    s = str(raw_ts or '').strip()
    hm = s[11:16] if len(s) >= 16 and s[10] in ('T', ' ') else ''
    return hm if (hm and state.TIME_HM_RE.match(hm)) else ''


def _hm_to_min(hm):
    if not hm or not state.TIME_HM_RE.match(hm):
        return None
    h, m = hm.split(':')
    return int(h) * 60 + int(m)


def _minutes_diff(hm_start, hm_end):
    a, b = _hm_to_min(hm_start), _hm_to_min(hm_end)
    if a is None or b is None:
        return None
    d = b - a
    if d < 0:
        d += 1440
    return d if 0 <= d <= 360 else None


def _extract_operator(row):
    if not isinstance(row, dict):
        return ''
    for k in ('operator_name', 'user_name', 'driver_name', 'feeder_name', 'operator', 'user', 'driver'):
        v = row.get(k)
        if isinstance(v, dict):
            v = v.get('name') or v.get('full_name') or v.get('fio')
        if isinstance(v, str) and v.strip():
            return v.strip()
    return ''


def _extract_component_info(row):
    if not isinstance(row, dict):
        return '', None
    cname = ''
    for k in ('feed_name', 'component_name', 'ingredient_name', 'nomenclature_name', 'material_name', 'feed', 'component', 'ingredient', 'nomenclature'):
        v = row.get(k)
        if isinstance(v, dict):
            v = v.get('name') or v.get('title')
        if isinstance(v, str) and v.strip():
            cname = v.strip()
            break
    plan_val = None
    for pk in ('planned_weight', 'plan_weight', 'target_weight', 'norm_weight', 'planned_kg'):
        pv = _parse_pos_float(row.get(pk))
        if pv is not None:
            plan_val = pv
            break
    return cname, plan_val


def _component_tol(name):
    return 2.0 if _CONC_COMP_RE.search(str(name or '')) else 3.5


def kepler_fetch_daily_unloads(date_iso, _prefetched=None):
    _check_iso_date(date_iso, 'дата раздачи')
    base, token, _ = _source()
    if not token:
        raise state.HttpError('Интеграция с Kepler не настроена: укажите API-ключ в разделе «Настройки».', 400)

    if _prefetched is not None:
        groups_list, mixers_list = _prefetched
        mixer_warning = ''
        with ThreadPoolExecutor(max_workers=2) as ex:
            fut_unloads = _submit(ex, _kepler_get_paginated, 'unloads', {'date_from': date_iso, 'date_to': date_iso})
            fut_loads = _submit(ex, _kepler_get_paginated, 'loads', {'date_from': date_iso, 'date_to': date_iso})
            raw_unloads = fut_unloads.result()
            raw_loads = []
            loads_failed = False
            try:
                raw_loads = fut_loads.result()
            except state.HttpError as e:
                if _SYNC_SOURCE.get() is not None:
                    raise
                loads_failed = True
                mixer_warning = str(e)
    else:
        with ThreadPoolExecutor(max_workers=4) as ex:
            fut_groups = ex.submit(kepler_fetch_groups)
            fut_mixers = ex.submit(kepler_fetch_mixers)
            fut_unloads = ex.submit(_kepler_get_paginated, 'unloads', {'date_from': date_iso, 'date_to': date_iso})
            fut_loads = ex.submit(_kepler_get_paginated, 'loads', {'date_from': date_iso, 'date_to': date_iso})

            groups_list = fut_groups.result()['groups']
            mixers_list = []
            mixer_warning = ''
            try:
                mixers_list = fut_mixers.result()['mixers']
            except state.HttpError as e:
                mixer_warning = str(e)
            raw_unloads = fut_unloads.result()
            raw_loads = []
            loads_failed = False
            try:
                raw_loads = fut_loads.result()
            except state.HttpError as e:
                loads_failed = True
                if not mixer_warning:
                    mixer_warning = str(e)

    gmap = {g['id']: g for g in groups_list}
    gorder = [g['id'] for g in groups_list]
    mmap = {m['id']: m for m in mixers_list}

    date_unloads = []
    all_unload_pids = set()
    bad_rows = 0
    for idx, u in enumerate(raw_unloads):
        if not isinstance(u, dict):
            continue
        # В Kepler occurred_at содержит местное время фермы с суффиксом Z — берём дату напрямую без сдвига пояса.
        occ = str(u.get('occurred_at') or u.get('finished_at') or u.get('started_at') or '').strip()
        if len(occ) >= 10 and state.DATE_RE.match(occ[:10]) and occ[:10] != date_iso:
            continue
        gid_raw = u.get('group_id')
        if gid_raw in (None, ''):
            bad_rows += 1
            continue
        gid = str(gid_raw)
        w_raw = u.get('weight')
        try:
            w = float(w_raw) if w_raw is not None else 0.0
        except (TypeError, ValueError):
            bad_rows += 1
            continue
        if not math.isfinite(w):
            bad_rows += 1
            continue
        sid_raw = u.get('snapshot_id')
        sid_str = str(sid_raw).strip() if sid_raw not in (None, '') else ''
        t_hm = occ[11:16] if len(occ) >= 16 and occ[10] in ('T', ' ') else ''
        pid_raw = u.get('process_id')
        pid = str(pid_raw).strip() if pid_raw not in (None, '') else ('u:%s' % (u.get('id') or idx))
        mid_raw = u.get('feed_mixer_id')
        mid = str(mid_raw).strip() if mid_raw not in (None, '') else ''
        all_unload_pids.add(pid)
        date_unloads.append({
            'gid': gid,
            'w': w,
            'occ': occ,
            't_hm': t_hm,
            'pid': pid,
            'mid': mid,
            'sid': sid_str,
            'issues': bool(u.get('data_issues')),
        })

    loads_by_proc = {}
    for ld in raw_loads:
        if not isinstance(ld, dict):
            continue
        pid_raw = ld.get('process_id')
        if pid_raw in (None, ''):
            continue
        pid = str(pid_raw).strip()
        if not pid:
            continue
        occ = str(ld.get('occurred_at') or ld.get('finished_at') or ld.get('started_at') or '').strip()
        if pid not in all_unload_pids and len(occ) >= 10 and state.DATE_RE.match(occ[:10]) and occ[:10] != date_iso:
            continue
        w_raw = ld.get('weight')
        try:
            w = float(w_raw) if w_raw is not None else 0.0
        except (TypeError, ValueError):
            bad_rows += 1
            continue
        if not math.isfinite(w):
            bad_rows += 1
            continue
        if w <= 0:
            continue
        mid_raw = ld.get('feed_mixer_id')
        mid = str(mid_raw).strip() if mid_raw not in (None, '') else ''
        t_ld = _extract_hm(occ)
        op_name = _extract_operator(ld)
        cname, cplan = _extract_component_info(ld)
        lb = loads_by_proc.get(pid)
        if lb is None:
            lb = {'loadKg': 0.0, 'mixerId': mid, 'firstLoadAt': t_ld, 'loadsCount': 0, 'operator': op_name, 'components': {}}
            loads_by_proc[pid] = lb
        lb['loadKg'] += w
        lb['loadsCount'] += 1
        if mid and not lb['mixerId']:
            lb['mixerId'] = mid
        if t_ld and (not lb['firstLoadAt'] or t_ld < lb['firstLoadAt']):
            lb['firstLoadAt'] = t_ld
        if op_name and not lb['operator']:
            lb['operator'] = op_name
        if cname and cplan is not None:
            cb = lb['components'].get(cname)
            if cb is None:
                cb = {'name': cname, 'plan': 0.0, 'fact': 0.0, 'tol': _component_tol(cname)}
                lb['components'][cname] = cb
            cb['plan'] += cplan
            cb['fact'] += w

    # Загружаем все уникальные снимки за сутки сразу (для точного внутрисуточного поголовья и планов).
    proc_raw = {}
    needed_sids = []
    seen_sids = set()
    for u in date_unloads:
        pid = u['pid']
        proc_raw.setdefault(pid, []).append(u)
        load_kg_u = (loads_by_proc.get(pid) or {}).get('loadKg') or 0.0
        if u['sid'] and u['sid'] not in seen_sids and (u['w'] > 0 or load_kg_u > 0 or loads_failed):
            seen_sids.add(u['sid'])
            needed_sids.append(u['sid'])

    snap_maps = _kepler_fetch_snapshots_batch(base, token, needed_sids)

    agg = {}
    proc_unloads = {}
    total_cnt = 0
    estimated_unloads_cnt = 0

    def _ensure_bucket(u):
        gid = u['gid']
        bucket = agg.get(gid)
        if bucket is None:
            bucket = {
                'fedKg': 0.0, 'unloadCount': 0, 'firstAt': '', 'lastAt': '',
                'issuesCount': 0, 'unrecoveredZeroCount': 0, 'processIds': [],
                'estimatedCount': 0, 'estimatedKg': 0.0, 'estimatedDetails': [],
                'snapObs': [],
                'unloadObs': [], 'snapCoveredUnloads': 0, 'snapMissingUnloads': 0,
                'snapCoveredKg': 0.0, 'snapMissingKg': 0.0,
            }
            agg[gid] = bucket
        return bucket

    def _ensure_pb(u, mid):
        pid = u['pid']
        pb = proc_unloads.get(pid)
        if pb is None:
            pb = {
                'unloadedKg': 0.0, 'rawUnloadedKg': 0.0, 'zeroCount': 0, 'issuesCount': 0,
                'unrecoveredZeroCount': 0,
                'mixerId': mid, 'groupIds': [], 'firstAt': '', 'lastAt': '',
                'snapPlans': {}, 'plannedKg': 0.0, 'deliveries': {},
            }
            proc_unloads[pid] = pb
        return pb

    def _record_unrecovered_zero(u, load_kg):
        bucket = _ensure_bucket(u)
        bucket['issuesCount'] += 1
        bucket['unrecoveredZeroCount'] += 1
        if u['pid'] not in bucket['processIds']:
            bucket['processIds'].append(u['pid'])
        if u['t_hm']:
            if not bucket['firstAt'] or u['t_hm'] < bucket['firstAt']:
                bucket['firstAt'] = u['t_hm']
            if not bucket['lastAt'] or u['t_hm'] > bucket['lastAt']:
                bucket['lastAt'] = u['t_hm']
        pb = _ensure_pb(u, u['mid'])
        pb['zeroCount'] += 1
        pb['issuesCount'] += 1
        pb['unrecoveredZeroCount'] += 1
        if u['mid'] and not pb['mixerId']:
            pb['mixerId'] = u['mid']
        if u['gid'] not in pb['groupIds']:
            pb['groupIds'].append(u['gid'])
        if u['t_hm']:
            if not pb['firstAt'] or u['t_hm'] < pb['firstAt']:
                pb['firstAt'] = u['t_hm']
            if not pb['lastAt'] or u['t_hm'] > pb['lastAt']:
                pb['lastAt'] = u['t_hm']
        if u['gid'] not in pb['deliveries']:
            pb['deliveries'][u['gid']] = {
                'gid': u['gid'], 'rawKg': 0.0, 'effKg': 0.0, 'planKg': 0.0,
                'hasPlan': False, 'sids': set(), 'est': False, 't': u['t_hm'], 'zero': True,
            }

    def _add_effective_unload(u, eff_w, load_kg, plan_kg, est_kind):
        nonlocal total_cnt, estimated_unloads_cnt
        total_cnt += 1
        gid = u['gid']
        pid = u['pid']
        mid = u['mid']
        t_hm = u['t_hm']
        bucket = _ensure_bucket(u)
        bucket['fedKg'] += eff_w
        bucket['unloadCount'] += 1
        if eff_w > 0:
            b_obs = _snap_entry_bodies(snap_maps.get(u['sid']), gid) if u['sid'] else None
            bucket['unloadObs'].append((u['occ'], u['sid'], eff_w, b_obs))
            if b_obs is not None:
                bucket['snapObs'].append((u['occ'], u['sid'], b_obs, eff_w))
                bucket['snapCoveredUnloads'] += 1
                bucket['snapCoveredKg'] += eff_w
            else:
                bucket['snapMissingUnloads'] += 1
                bucket['snapMissingKg'] += eff_w
        if est_kind:
            estimated_unloads_cnt += 1
            bucket['estimatedCount'] += 1
            bucket['estimatedKg'] += eff_w
            bucket['estimatedDetails'].append((u['w'], eff_w, load_kg, plan_kg, est_kind))
        if u['sid'] and plan_kg is not None and plan_kg > 0:
            bucket.setdefault('snapPlans', {})
            if u['sid'] not in bucket['snapPlans']:
                bucket['snapPlans'][u['sid']] = plan_kg
                bucket['planSnapKg'] = bucket.get('planSnapKg', 0.0) + plan_kg
                bucket['planSnapCovKg'] = bucket.get('planSnapCovKg', 0.0) + eff_w
        if pid not in bucket['processIds']:
            bucket['processIds'].append(pid)
        if t_hm:
            if not bucket['firstAt'] or t_hm < bucket['firstAt']:
                bucket['firstAt'] = t_hm
            if not bucket['lastAt'] or t_hm > bucket['lastAt']:
                bucket['lastAt'] = t_hm
        if u['issues']:
            bucket['issuesCount'] += 1

        pb = _ensure_pb(u, mid)
        pb['unloadedKg'] += eff_w
        if u['w'] > 0:
            pb['rawUnloadedKg'] += u['w']
        else:
            pb['zeroCount'] += 1
        if u['issues']:
            pb['issuesCount'] += 1
        if mid and not pb['mixerId']:
            pb['mixerId'] = mid
        if gid not in pb['groupIds']:
            pb['groupIds'].append(gid)
        if t_hm:
            if not pb['firstAt'] or t_hm < pb['firstAt']:
                pb['firstAt'] = t_hm
            if not pb['lastAt'] or t_hm > pb['lastAt']:
                pb['lastAt'] = t_hm
        if u['sid'] and plan_kg is not None and plan_kg > 0:
            pk_key = (u['sid'], gid)
            if pk_key not in pb['snapPlans']:
                pb['snapPlans'][pk_key] = plan_kg
                pb['plannedKg'] += plan_kg
        dl = pb['deliveries'].get(gid)
        if dl is None:
            dl = {'gid': gid, 'rawKg': 0.0, 'effKg': 0.0, 'planKg': 0.0, 'hasPlan': False, 'sids': set(), 'est': False, 't': t_hm}
            pb['deliveries'][gid] = dl
        if u['w'] > 0:
            dl['rawKg'] += u['w']
        if est_kind:
            dl['est'] = True
        dl['effKg'] += eff_w
        if u['sid'] and plan_kg is not None and plan_kg > 0 and u['sid'] not in dl['sids']:
            dl['sids'].add(u['sid'])
            dl['planKg'] += plan_kg
            dl['hasPlan'] = True
        if t_hm and (not dl['t'] or t_hm < dl['t']):
            dl['t'] = t_hm

    for pid, urecs in proc_raw.items():
        pos_recs = [u for u in urecs if u['w'] > 0]
        bad_recs = [u for u in urecs if u['w'] <= 0]
        load_kg = (loads_by_proc.get(pid) or {}).get('loadKg') or 0.0
        for u in pos_recs:
            _add_effective_unload(u, u['w'], load_kg, _snap_entry_planned(snap_maps.get(u['sid']), u['gid']), '')
        if not bad_recs:
            continue
        if load_kg > 0:
            if len(pos_recs) == 0 and len(bad_recs) == 1:
                u0 = bad_recs[0]
                _add_effective_unload(u0, load_kg, load_kg, _snap_entry_planned(snap_maps.get(u0['sid']), u0['gid']), 'load_single')
            else:
                rem_kg = load_kg - sum(u['w'] for u in pos_recs)
                if rem_kg > 1.0:
                    plans = [_snap_entry_planned(snap_maps.get(u['sid']), u['gid']) for u in bad_recs]
                    if all(p is not None and p > 0 for p in plans):
                        sum_plan = sum(plans)
                        weights = [rem_kg * (p / sum_plan) for p in plans]
                    else:
                        weights = [rem_kg / len(bad_recs)] * len(bad_recs)
                    for u_b, ew, pk in zip(bad_recs, weights, plans):
                        _add_effective_unload(u_b, ew, load_kg, pk, 'load_split')
                else:
                    for u_b in bad_recs:
                        _record_unrecovered_zero(u_b, load_kg)
        elif loads_failed:
            for u_b in bad_recs:
                pk = _snap_entry_planned(snap_maps.get(u_b['sid']), u_b['gid'])
                if pk is not None and pk > 0:
                    _add_effective_unload(u_b, pk, 0.0, pk, 'plan')
                else:
                    _record_unrecovered_zero(u_b, load_kg)
        else:
            for u_b in bad_recs:
                _record_unrecovered_zero(u_b, load_kg)

    proc_info = {}
    batches_list = []
    for pid, pu in proc_unloads.items():
        lb = loads_by_proc.get(pid) or {}
        load_kg = lb.get('loadKg') or 0.0
        batch_kg = round(load_kg if load_kg > 0 else pu['unloadedKg'], 1)
        batch_src = 'loads' if load_kg > 0 else 'unloads'
        mid = pu['mixerId'] or lb.get('mixerId') or ''
        mobj = mmap.get(mid) or {}
        mname = mobj.get('name') or (('Миксер #' + mid) if mid else '')
        payload_kg = mobj.get('payload')
        fill_pct = min(300.0, round(batch_kg / payload_kg * 100.0, 1)) if (payload_kg and payload_kg > 0 and batch_kg > 0) else None
        gnames = [(gmap.get(g_id) or {}).get('name') or ('Группа #' + g_id) for g_id in pu['groupIds']]
        first_load_at = lb.get('firstLoadAt') or ''
        mix_min = _minutes_diff(first_load_at, pu['firstAt'])
        op_name = lb.get('operator') or ''
        comps_raw = lb.get('components') or {}
        comps_list = [
            {
                'name': cp['name'],
                'plan': round(cp['plan'], 1),
                'fact': round(cp['fact'], 1),
                'tol': cp['tol'],
            }
            for cp in comps_raw.values()
        ]
        deliveries_out = []
        for g_id in pu['groupIds']:
            dl = pu['deliveries'].get(g_id)
            if not dl:
                continue
            deliveries_out.append({
                'groupId': g_id,
                'keplerName': (gmap.get(g_id) or {}).get('name') or ('Группа #' + g_id),
                'rawKg': round(dl['rawKg'], 1),
                'effKg': round(dl['effKg'], 1),
                'plannedKg': round(dl['planKg'], 1) if dl['hasPlan'] else None,
                'estimated': dl['est'],
                'time': dl['t'],
            })
        b_info = {
            'processId': pid,
            'mixerId': mid,
            'mixerName': mname,
            'payloadKg': payload_kg,
            'batchKg': batch_kg,
            'loadKg': round(load_kg, 1),
            'loadsCount': lb.get('loadsCount') or 0,
            'unloadedKg': round(pu['unloadedKg'], 1),
            'rawUnloadedKg': round(pu['rawUnloadedKg'], 1),
            'plannedKg': round(pu['plannedKg'], 1) if pu['plannedKg'] > 0 else None,
            'fillPct': fill_pct,
            'source': batch_src,
            'groupIds': list(pu['groupIds']),
            'groupNames': gnames,
            'groupsCount': len(pu['groupIds']),
            'groupDeliveries': deliveries_out,
            'firstLoadAt': first_load_at,
            'firstAt': pu['firstAt'],
            'lastAt': pu['lastAt'],
            'mixMin': mix_min,
            'zeroCount': pu['zeroCount'],
            'issuesCount': pu['issuesCount'],
            'operator': op_name,
            'operatorSource': 'kepler' if op_name else '',
            'components': comps_list,
        }
        proc_info[pid] = b_info
        batches_list.append(b_info)
    batches_list.sort(key=lambda b: (b['firstAt'] or '99:99', b['processId']))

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

    resolved_bodies = {}
    bodies_sources = {}
    bodies_ranges = {}
    bodies_notes = {}
    bodies_partial = {}
    bodies_partial_notes = {}
    for gid in ordered_ids:
        st_agg_g = agg[gid]
        obs = st_agg_g.get('snapObs') or []
        if not obs:
            continue
        obs_sorted = sorted(obs, key=lambda o: (o[0] or '', int(o[1]) if o[1].isdigit() else 0, o[1]))
        distinct = sorted({o[2] for o in obs_sorted})
        if len(distinct) == 1:
            resolved_bodies[gid] = distinct[0]
            bodies_sources[gid] = 'snapshot'
            bodies_ranges[gid] = None
            bodies_notes[gid] = ''
        else:
            total_w = sum(o[3] for o in obs_sorted)
            denom = sum(o[3] / float(o[2]) for o in obs_sorted)
            h_eff = int(round(total_w / denom)) if denom > 0 else distinct[-1]
            h_eff = max(distinct[0], min(distinct[-1], h_eff))
            seq_vals = []
            for o in obs_sorted:
                if not seq_vals or seq_vals[-1] != o[2]:
                    seq_vals.append(o[2])
            resolved_bodies[gid] = h_eff
            bodies_sources[gid] = 'snapshot'
            bodies_ranges[gid] = [distinct[0], distinct[-1]]
            bodies_notes[gid] = 'За сутки поголовье менялось (%s): средневзв. %d гол.' % (' → '.join(str(x) for x in seq_vals), h_eff)
        if st_agg_g['snapMissingUnloads'] > 0:
            bodies_partial[gid] = True
            bodies_partial_notes[gid] = (
                'Снимки Kepler получены для %d из %d раздач (%s из %s кг) — поголовье оценочное'
                % (st_agg_g['snapCoveredUnloads'], st_agg_g['unloadCount'],
                   _fmt_kg(st_agg_g['snapCoveredKg']), _fmt_kg(st_agg_g['fedKg']))
            )
        else:
            bodies_partial[gid] = False
            bodies_partial_notes[gid] = ''

    ordered_set = set(ordered_ids)
    snapshots_out = {}
    for sid, smap in snap_maps.items():
        if not isinstance(smap, dict):
            continue
        compact = {}
        for gid in ordered_set:
            bv = _snap_entry_bodies(smap, gid)
            if bv is not None:
                compact[gid] = bv
        if compact:
            snapshots_out[sid] = compact

    unresolved_ids = [gid for gid in ordered_ids if gid not in resolved_bodies]
    leftovers_incomplete = False
    if unresolved_ids:
        fb_bodies, fb_sources, leftovers_incomplete = _kepler_resolve_fallback_bodies(date_iso, unresolved_ids, gmap)
        resolved_bodies.update(fb_bodies)
        bodies_sources.update(fb_sources)

    bodies_summary = {'snapshot': 0, 'leftovers': 0, 'current': 0}
    estimated_groups_cnt = 0
    for gid in ordered_ids:
        st_agg = agg[gid]
        grp = gmap.get(gid) or {}
        b_src = bodies_sources.get(gid, 'current')
        bodies_summary[b_src] = bodies_summary.get(b_src, 0) + 1
        est_cnt = st_agg['estimatedCount']
        est_kg = round(st_agg['estimatedKg'], 1) if est_cnt else 0.0
        if est_cnt:
            estimated_groups_cnt += 1
        note_parts = []
        for raw_w, eff_w, ld_kg, pl_kg, e_kind in st_agg['estimatedDetails']:
            u_txt = 'выгрузка %s кг' % _fmt_kg(raw_w)
            if e_kind == 'load_single':
                p = 'В Kepler %s — взята загрузка миксера %s кг' % (u_txt, _fmt_kg(ld_kg))
            elif e_kind == 'load_split':
                p = 'В Kepler %s — доля от загрузки %s кг (%s кг)' % (u_txt, _fmt_kg(ld_kg), _fmt_kg(eff_w))
            else:
                p = 'В Kepler %s — взят план %s кг' % (u_txt, _fmt_kg(eff_w))
            if pl_kg is not None and e_kind != 'plan':
                p += ' (план %s кг)' % _fmt_kg(pl_kg)
            note_parts.append(p)
        unrec_zero_cnt = int(st_agg.get('unrecoveredZeroCount') or 0)
        if unrec_zero_cnt > 0:
            note_parts.append('В Kepler %d выгрузк(а/и) с весом ≤ 0 кг не удалось восстановить — проверьте фактическую раздачу' % unrec_zero_cnt)
        pids = st_agg['processIds']
        b_objs = [proc_info[p] for p in pids if p in proc_info]
        m_names = []
        m_ids = []
        for bo in b_objs:
            if bo['mixerName'] and bo['mixerName'] not in m_names:
                m_names.append(bo['mixerName'])
            if bo['mixerId'] and bo['mixerId'] not in m_ids:
                m_ids.append(bo['mixerId'])
        fills = [bo['fillPct'] for bo in b_objs if bo['fillPct'] is not None]
        bkgs = [bo['batchKg'] for bo in b_objs if bo['batchKg'] > 0]
        single_mid = m_ids[0] if len(m_ids) == 1 else ''
        single_payload = (mmap.get(single_mid) or {}).get('payload') if single_mid else None
        plan_snap_kg = st_agg.get('planSnapKg') or 0.0
        plan_snap_cov = st_agg.get('planSnapCovKg') or 0.0
        bodies_val = resolved_bodies.get(gid)
        norma_val = grp.get('norma')
        if plan_snap_kg > 0:
            item_plan_kg = round(plan_snap_kg, 1)
            item_plan_cov = round(plan_snap_cov, 1)
            item_plan_src = 'snapshot'
        elif bodies_val and norma_val and norma_val > 0:
            item_plan_kg = round(bodies_val * norma_val, 1)
            item_plan_cov = round(st_agg['fedKg'], 1)
            item_plan_src = 'norma'
        else:
            item_plan_kg = None
            item_plan_cov = 0.0
            item_plan_src = ''
        items.append({
            'groupId': gid,
            'keplerName': grp.get('name') or ('Группа #' + gid),
            'bodies': bodies_val,
            'bodiesSource': b_src,
            'bodiesRange': bodies_ranges.get(gid),
            'bodiesNote': bodies_notes.get(gid, ''),
            'bodiesPartial': bodies_partial.get(gid, False),
            'bodiesPartialNote': bodies_partial_notes.get(gid, ''),
            'snapCoveredUnloads': st_agg['snapCoveredUnloads'],
            'snapMissingUnloads': st_agg['snapMissingUnloads'],
            'snapCoveredKg': round(st_agg['snapCoveredKg'], 1),
            'snapMissingKg': round(st_agg['snapMissingKg'], 1),
            'unloadObs': [
                {'occ': o[0], 'sid': o[1], 'fedKg': round(o[2], 1), 'bodies': o[3]}
                for o in (st_agg.get('unloadObs') or [])
            ],
            'fedKg': round(st_agg['fedKg'], 1),
            'plannedKg': item_plan_kg,
            'planCoveredKg': item_plan_cov,
            'planSource': item_plan_src,
            'unloadCount': st_agg['unloadCount'],
            'estimatedCount': est_cnt,
            'estimatedKg': est_kg,
            'estimatedNote': '; '.join(note_parts),
            'batchCount': len(b_objs),
            'processIds': pids,
            'mixer': ', '.join(m_names),
            'mixerId': single_mid,
            'mixerPayloadKg': single_payload,
            'batchKg': round(sum(bkgs) / len(bkgs), 1) if bkgs else None,
            'mixerFillPct': round(sum(fills) / len(fills), 1) if fills else None,
            'mixerFillMinPct': min(fills) if fills else None,
            'mixerFillMaxPct': max(fills) if fills else None,
            'firstAt': st_agg['firstAt'],
            'lastAt': st_agg['lastAt'],
            'issuesCount': st_agg['issuesCount'],
            'unrecoveredZeroCount': unrec_zero_cnt,
            'unloadTimes': sorted({o[0][11:16] for o in (st_agg.get('unloadObs') or []) if len(o[0] or '') >= 16 and state.TIME_HM_RE.match(o[0][11:16])}),
        })
    tier = 'B' if any(b.get('components') for b in batches_list) else 'A'
    res = {
        'date': date_iso,
        'tier': tier,
        'totalUnloads': total_cnt,
        'items': items,
        'groups': groups_list,
        'mixers': mixers_list,
        'batches': batches_list,
        'snapshots': snapshots_out,
        'bodiesSummary': bodies_summary,
        'estimatedSummary': {'groups': estimated_groups_cnt, 'unloads': estimated_unloads_cnt},
    }
    if mixer_warning:
        res['mixerWarning'] = mixer_warning
    if missing_snapshots := sum(snap_maps.get(s) is None for s in needed_sids):
        res['missingSnapshots'] = missing_snapshots
    if bad_rows:
        res['invalidRows'] = bad_rows
    if leftovers_incomplete:
        res['leftoversIncomplete'] = True
    if mixer_warning or missing_snapshots or bad_rows or leftovers_incomplete:
        res['incomplete'] = True
    return res


def _split_unload_slots(unload_obs, first_at, last_at, unload_times=None):
    times = sorted({_extract_hm(o.get('occ')) for o in (unload_obs or []) if _extract_hm(o.get('occ'))})
    if not times and unload_times:
        times = sorted({str(t) for t in unload_times if state.TIME_HM_RE.match(str(t or ''))})
    if not times:
        t1 = first_at if (first_at and state.TIME_HM_RE.match(first_at)) else ''
        t2 = last_at if (last_at and state.TIME_HM_RE.match(last_at) and last_at != t1 and (_hm_to_min(last_at) or 0) >= 720) else ''
        out_times = [t for t in (t1, t2) if t]
        return t1, t2, out_times
    morning = [t for t in times if (_hm_to_min(t) or 0) < 720]
    later = [t for t in times if (_hm_to_min(t) or 0) >= 720]
    t1 = morning[0] if morning else times[0]
    t2 = later[0] if (later and later[0] != t1) else ''
    return t1, t2, times


def build_kepler_day_data(unloads_res, st_data=None, sessions_for_date=None, *, strict=False):
    st_obj = st_data or {}
    kg_map = st_obj.get('keplerGroups') or {}
    shift_op = str((st_obj.get('shiftMap') or {}).get(unloads_res.get('date') or '') or '').strip()
    sift_ops_by_mixer = {}
    for s in (sessions_for_date or []):
        mx = str(s.get('mixer') or '').strip()
        op = str(s.get('oper') or '').strip()
        if mx and op and mx not in sift_ops_by_mixer:
            sift_ops_by_mixer[mx] = op

    incomplete = bool(unloads_res.get('missingSnapshots') or unloads_res.get('mixerWarning') or unloads_res.get('incomplete'))

    def _limit(values, maximum):
        nonlocal incomplete
        if strict or len(values) <= maximum:
            return values
        incomplete = True
        return values[:maximum]

    def _clamp_kg(val):
        try:
            fv = float(val or 0.0)
        except (TypeError, ValueError):
            return 0.0
        if not math.isfinite(fv) or fv < 0:
            return 0.0
        return round(fv if strict else min(100000000.0, fv), 1)

    def _clamp_int(val, hi=1000000):
        try:
            iv = int(val or 0)
        except (TypeError, ValueError):
            return 0
        return max(0, iv if strict else min(hi, iv))

    groups_out = []
    for it in (unloads_res.get('items') or []):
        gid = str(it.get('groupId') or '')
        if strict and len(gid) > 40:
            raise KeplerIncomplete('Идентификатор группы Kepler превышает 40 символов (%d)' % len(gid))
        kn = str(it.get('keplerName') or '')
        loc = summary_group(gid, kn, st_obj)
        if not loc and gid not in kg_map and _WAREHOUSE_RE.search(kn):
            continue
        t1, t2, times_list = _split_unload_slots(it.get('unloadObs'), it.get('firstAt'), it.get('lastAt'), it.get('unloadTimes'))
        ge = {
            'gid': _limit(gid, 40),
            'kn': _limit(kn, 200),
            'g': _limit(loc or kn, 200),
            'fed': _clamp_kg(it.get('fedKg')),
            'n': _clamp_int(it.get('unloadCount')),
            'est': _clamp_int(it.get('estimatedCount')),
            'sCov': _clamp_int(it.get('snapCoveredUnloads')),
            'sTot': _clamp_int(int(it.get('snapCoveredUnloads') or 0) + int(it.get('snapMissingUnloads') or 0)),
            'iss': _clamp_int(it.get('issuesCount')),
        }
        if int(it.get('unrecoveredZeroCount') or 0) > 0:
            ge['unrecZero'] = _clamp_int(it.get('unrecoveredZeroCount'))
        if times_list:
            ge['times'] = _limit(times_list, 12)
        if _is_num(it.get('bodies')) and it['bodies'] > 0:
            ge['bodies'] = _clamp_int(round(it['bodies']))
        if _is_num(it.get('plannedKg')) and it['plannedKg'] > 0:
            ge['plan'] = _clamp_kg(it.get('plannedKg'))
            ge['planCov'] = _clamp_kg(it.get('planCoveredKg'))
            ge['planSrc'] = 'norma' if it.get('planSource') == 'norma' else 'snapshot'
        if t1:
            ge['t1'] = t1
        if t2:
            ge['t2'] = t2
        groups_out.append(ge)

    batches_out = []
    for b in _limit(unloads_res.get('batches') or [], 120):
        pid_raw = str(b.get('processId') or '')
        if strict and len(pid_raw) > 80:
            raise KeplerIncomplete('Идентификатор замеса Kepler превышает 80 символов (%d)' % len(pid_raw))
        mx = str(b.get('mixerName') or '')
        op = str(b.get('operator') or '').strip()
        op_src = 'kepler' if op else ''
        if not op and mx in sift_ops_by_mixer:
            op = sift_ops_by_mixer[mx]
            op_src = 'sift'
        elif not op and shift_op:
            op = shift_op
            op_src = 'shift'
        grps_out = []
        for dl in _limit(b.get('groupDeliveries') or [], 20):
            dg_gid = str(dl.get('groupId') or '')
            if strict and len(dg_gid) > 40:
                raise KeplerIncomplete('Идентификатор группы Kepler превышает 40 символов (%d)' % len(dg_gid))
            dg_kn = str(dl.get('keplerName') or '')
            dg_loc = summary_group(dg_gid, dg_kn, st_obj) or dg_kn
            item_dl = {
                'gid': _limit(dg_gid, 40),
                'kn': _limit(dg_kn, 200),
                'g': _limit(dg_loc, 200),
                'rawKg': _clamp_kg(dl.get('rawKg')),
                'effKg': _clamp_kg(dl.get('effKg')),
                'est': bool(dl.get('estimated')),
            }
            if _is_num(dl.get('plannedKg')) and dl['plannedKg'] > 0:
                item_dl['planKg'] = _clamp_kg(dl.get('plannedKg'))
            if dl.get('time') and state.TIME_HM_RE.match(dl['time']):
                item_dl['t'] = dl['time']
            grps_out.append(item_dl)
        be = {
            'pid': _limit(str(b.get('processId') or ''), 80),
            'mx': _limit(mx, 200),
            'loadKg': _clamp_kg(b.get('loadKg')),
            'unlKg': _clamp_kg(b.get('rawUnloadedKg') if _is_num(b.get('rawUnloadedKg')) else b.get('unloadedKg')),
            'effUnlKg': _clamp_kg(b.get('unloadedKg')),
            'loadsCnt': _clamp_int(b.get('loadsCount'), hi=1000),
            'zeroCnt': _clamp_int(b.get('zeroCount'), hi=1000),
            'iss': _clamp_int(b.get('issuesCount'), hi=1000),
            'grps': grps_out,
        }
        if op:
            be['op'] = _limit(op, 200)
            be['opSrc'] = op_src
        if _is_num(b.get('plannedKg')) and b['plannedKg'] > 0:
            be['planKg'] = _clamp_kg(b.get('plannedKg'))
        if _is_num(b.get('fillPct')) and b['fillPct'] >= 0:
            be['fill'] = round(min(300.0, float(b['fillPct'])), 1)
        if _is_num(b.get('mixMin')) and 0 <= float(b['mixMin']) <= 1440:
            be['mixMin'] = round(float(b['mixMin']), 1)
        if b.get('firstLoadAt') and state.TIME_HM_RE.match(b['firstLoadAt']):
            be['t0'] = b['firstLoadAt']
        if b.get('firstAt') and state.TIME_HM_RE.match(b['firstAt']):
            be['t1'] = b['firstAt']
        if b.get('lastAt') and state.TIME_HM_RE.match(b['lastAt']) and b.get('lastAt') != b.get('firstAt'):
            be['t2'] = b['lastAt']
        if b.get('components'):
            be['comps'] = [
                {
                    'name': _limit(str(cp.get('name') or ''), 200),
                    'plan': _clamp_kg(cp.get('plan')),
                    'fact': _clamp_kg(cp.get('fact')),
                    'tol': round(max(0.0, min(100.0, float(cp.get('tol') or 0.0))), 1) if _is_num(cp.get('tol')) else 2.0,
                }
                for cp in _limit(b['components'], 25)
                if isinstance(cp, dict) and isinstance(cp.get('name'), str)
            ]
        batches_out.append(be)

    out = {
        'date': unloads_res['date'],
        'tier': 'B' if unloads_res.get('tier') == 'B' else 'A',
        'groups': _limit(groups_out, 100),
        'batches': batches_out,
    }
    if strict:
        if unloads_res.get('leftoversIncomplete'):
            raise KeplerIncomplete('Kepler не вернул все страницы данных по остаткам')
        if incomplete:
            raise KeplerIncomplete('Kepler вернул неполные данные за день (недоступные снимки: %d, некорректные строки: %d)' %
                                   (unloads_res.get('missingSnapshots', 0), unloads_res.get('invalidRows', 0)))
        try:
            _validate_kepler_day_data('kp_' + out['date'], out)
        except state.HttpError as exc:
            raise KeplerIncomplete(str(exc)) from exc
        return out

    def _encoded_len():
        return len(json.dumps(out, ensure_ascii=False, separators=(',', ':')).encode('utf-8'))

    # Прежний компактный формат для совместимости при явной отметке сокращения.
    if _encoded_len() > 58000:
        incomplete = True
        for be in out['batches']:
            be.pop('comps', None)
    if _encoded_len() > 58000:
        for be in out['batches']:
            for dg in be['grps']:
                dg.pop('kn', None)
    if _encoded_len() > 60000:
        for ge in out['groups']:
            ge.pop('kn', None)
    if _encoded_len() > 62000:
        for be in out['batches']:
            be['grps'] = be['grps'][:6]
    while _encoded_len() > 63000 and out['batches']:
        cut = max(1, len(out['batches']) // 5)
        out['batches'] = out['batches'][:max(0, len(out['batches']) - cut)]
    while _encoded_len() > 63000 and out['groups']:
        cut_g = max(1, len(out['groups']) // 5)
        out['groups'] = out['groups'][:max(0, len(out['groups']) - cut_g)]
    if incomplete:
        out['incomplete'] = True
    return out


def kepler_detect_capabilities(date_iso=''):
    if not kepler_ready():
        raise state.HttpError('Интеграция с Kepler не настроена: укажите API-ключ в разделе «Настройки».', 400)
    target_date = date_iso or datetime.date.today().isoformat()
    _check_iso_date(target_date, 'дата проверки')
    k = state.CONFIG['kepler']
    base = _normalize_kepler_url(k.get('url') or state.KEPLER_DEFAULT_URL)
    token = str(k.get('token') or '').strip()

    u_url = '%s/api/external/v1/unloads?%s' % (base, urllib.parse.urlencode({'date_from': target_date, 'date_to': target_date, 'per_page': '25'}))
    l_url = '%s/api/external/v1/loads?%s' % (base, urllib.parse.urlencode({'date_from': target_date, 'date_to': target_date, 'per_page': '25'}))

    u_rows = (_kepler_request_json(u_url, token).get('data') or [])
    l_rows = []
    try:
        l_rows = (_kepler_request_json(l_url, token).get('data') or [])
    except state.HttpError:
        l_rows = []

    has_comp = False
    has_plan = False
    has_oper = False
    for row in (l_rows + u_rows):
        if not isinstance(row, dict):
            continue
        if _extract_operator(row):
            has_oper = True
    for row in l_rows:
        if not isinstance(row, dict):
            continue
        cn, pv = _extract_component_info(row)
        if cn:
            has_comp = True
        if pv is not None:
            has_plan = True
    tier = 'B' if (has_comp and has_plan) else 'A'
    return {
        'configured': True,
        'date': target_date,
        'tier': tier,
        'hasComponentNames': has_comp,
        'hasPlannedComponents': has_comp and has_plan,
        'hasOperator': has_oper,
        'hasSnapshots': True,
        'sampleLoads': len(l_rows),
        'sampleUnloads': len(u_rows),
    }


def _sync_settings(con):
    row = con.execute("select data from rec where id='settings' and deleted=0").fetchone()
    settings = json.loads(row['data']) if row is not None else {}
    return {key: settings[key] for key in ('keplerGroups', 'groups', 'groupKeys', 'shiftMap') if settings.get(key)}


def _session_hints(con, dates):
    # Подсказка SQLite: отбор по дате уменьшает выборку перед сортировкой по ревизии.
    rows = con.execute(
        "select data from rec where likely(kind='session') and deleted=0 and json_extract(data, '$.date') in (%s) order by rev" %
        ','.join('?' for _ in dates), dates,
    )
    hints = {d: {} for d in dates}
    for row in rows:
        data = json.loads(row['data'])
        mixer = str(data.get('mixer') or '').strip()
        operator = str(data.get('oper') or '').strip()
        if mixer and operator:
            hints[data['date']].setdefault(mixer, operator)
    return hints


def _fingerprint(data):
    raw = json.dumps(data, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    return hashlib.sha256(raw).hexdigest()


def _range_context(con, settings, sessions, source):
    return {
        'dbId': db.db_id(con), 'epoch': db.db_epoch(con), 'rev': db.get_server_seq(con),
        'settings': _fingerprint(settings), 'source': source[2],
        'sessions': {day: _fingerprint(hints) for day, hints in sessions.items()},
    }


def _matches_context(previous, current):
    return (all(previous.get(k) == current[k] for k in ('dbId', 'epoch', 'settings', 'source')) and
            previous['rev'] <= current['rev'] and
            all(previous['sessions'].get(day) == digest for day, digest in current['sessions'].items()))


def kepler_sync_range(dates, author='', context=None, *, expected_db_id=None, expected_epoch=None, expected_min_rev=None):
    if not isinstance(dates, list) or not dates:
        raise state.HttpError('Передайте список дат для загрузки из Kepler', 422)
    if len(dates) > 31:
        raise state.HttpError('За один цикл можно запланировать не более 31 даты', 422)
    uniq_dates = []
    for raw_d in dates:
        _check_iso_date(raw_d, 'дата периода')
        if raw_d not in uniq_dates:
            uniq_dates.append(raw_d)
    if context is not None and (not isinstance(context, dict) or type(context.get('rev')) is not int or
                                context['rev'] < 0 or not isinstance(context.get('sessions'), dict)):
        raise state.HttpError('Некорректный контекст загрузки Kepler', 422)
    if expected_min_rev is not None and (type(expected_min_rev) is not int or expected_min_rev < 0):
        raise state.HttpError('Некорректная известная ревизия базы', 422)
    todo = uniq_dates[:3]
    with state.LOCK, db.db_tx() as con:
        source = _configured_source()
        ready = kepler_ready()
        settings = _sync_settings(con)
        sessions = _session_hints(con, uniq_dates)
        captured = _range_context(con, settings, sessions, source)

    result = {
        'saved': [], 'rev': None, 'processedDates': [], 'remainingDates': uniq_dates[3:],
        'missingDates': [], 'errors': [], 'tier': 'A', 'conflict': False, 'context': captured,
    }

    def errors(days, exc, code):
        result['missingDates'].extend(days)
        result['errors'].extend({'date': d, 'error': str(exc), 'code': code} for d in days)

    def conflict(days):
        errors(days, 'Во время загрузки изменились база или настройки Kepler. Запустите загрузку заново.', 'conflict')
        result.update(conflict=True, remainingDates=[], context=None)
        return result

    def check_context(con, day):
        live_source = _configured_source()
        current = _range_context(con, _sync_settings(con), _session_hints(con, [day]), live_source)
        if not _matches_context(captured, current) or live_source != source:
            raise state.HttpError('Изменился контекст загрузки Kepler', 409)

    def check_write(con, day, day_data):
        check_context(con, day)
        row = con.execute("select rev, deleted, data from rec where id=?", ('kp_' + day,)).fetchone()
        if row is not None and row['rev'] > captured['rev']:
            raise state.HttpError('Сводка за этот день изменилась во время загрузки Kepler', 409)
        if row is not None and not row['deleted']:
            previous = json.loads(row['data'])
            if not previous.get('incomplete') and (
                (previous.get('tier') == 'B' and day_data['tier'] != 'B') or
                (previous.get('groups') and not day_data['groups']) or
                (previous.get('batches') and not day_data['batches'])
            ):
                raise KeplerIncomplete('Новая сводка Kepler потеряла ранее сохранённые сведения за день')

    if ((expected_db_id and str(expected_db_id) != captured['dbId']) or
            (expected_epoch and str(expected_epoch) != str(captured['epoch'])) or
            captured['rev'] < (expected_min_rev or 0) or
            (context is not None and not _matches_context(context, captured))):
        return conflict(uniq_dates)
    if not ready:
        raise state.HttpError('Интеграция с Kepler не настроена: укажите API-ключ в разделе «Настройки».', 400)

    pinned = _SYNC_SOURCE.set(source)
    try:
        try:
            with ThreadPoolExecutor(max_workers=2) as ex:
                fg = _submit(ex, kepler_fetch_groups)
                fm = _submit(ex, kepler_fetch_mixers)
                prefetched = (fg.result()['groups'], fm.result()['mixers'])
        except state.HttpError as exc:
            with state.LOCK, db.db_tx() as con:
                try:
                    check_context(con, todo[0])
                except state.HttpError:
                    return conflict(uniq_dates)
            result['processedDates'] = todo
            errors(todo, exc, 'incomplete' if isinstance(exc, KeplerIncomplete) else 'upstream')
            return result
        for index, day in enumerate(todo):
            try:
                with state.LOCK, db.db_tx() as con:
                    check_context(con, day)
                result['processedDates'].append(day)
                day_result = kepler_fetch_daily_unloads(day, _prefetched=prefetched)
                if day_result.get('date') != day:
                    raise KeplerIncomplete('Kepler вернул сводку за другую дату')
                day_sessions = [{'mixer': mx, 'oper': op} for mx, op in sessions[day].items()]
                day_data = build_kepler_day_data(day_result, settings, day_sessions, strict=True)
                pushed = db.push([{
                    'id': 'kp_' + day, 'kind': 'kepler_day', 'data': day_data,
                    'author': str(author or 'Kepler API')[:200],
                }], expected_db_id=captured['dbId'], expected_epoch=captured['epoch'],
                    expected_min_rev=captured['rev'], write_guard=lambda con: check_write(con, day, day_data))
                result['saved'].extend(pushed['saved'])
                result['rev'] = pushed['rev']
                if day_data['tier'] == 'B':
                    result['tier'] = 'B'
            except state.HttpError as exc:
                if exc.status == 409:
                    return conflict(uniq_dates[index:])
                errors([day], exc, 'incomplete' if isinstance(exc, KeplerIncomplete) else 'upstream')
        # Загрузка могла завершиться ошибкой уже после восстановления базы.
        with state.LOCK, db.db_tx() as con:
            try:
                check_context(con, todo[-1])
                captured['rev'] = db.get_server_seq(con)
            except state.HttpError:
                if result['remainingDates']:
                    return conflict(result['remainingDates'])
                return conflict([])
        captured['sessions'] = {d: captured['sessions'][d] for d in result['remainingDates']}
        return result
    finally:
        _SYNC_SOURCE.reset(pinned)
