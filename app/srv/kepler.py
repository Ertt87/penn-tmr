# -*- coding: utf-8 -*-
"""BFF-клиент интеграции с Kepler External API v1."""
import json
import math
import re
import socket
import threading
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

from srv import state
from srv.validator import _check_iso_date, _is_num

_KEPLER_TAIL_RE = re.compile(r'/(?:admin|api)(?:/.*)?$', re.I)
_SNAPSHOT_CACHE_LOCK = threading.Lock()
_SNAPSHOT_CACHE = {}
_SNAPSHOT_CACHE_MAX = 2000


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
    with _SNAPSHOT_CACHE_LOCK:
        _SNAPSHOT_CACHE.clear()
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


def _kepler_fetch_snapshot_groups(base, token, sid_str):
    if not sid_str:
        return None
    ck = (base, sid_str)
    with _SNAPSHOT_CACHE_LOCK:
        cached = _SNAPSHOT_CACHE.get(ck)
    if cached is not None:
        return cached
    url = '%s/api/external/v1/feeding-snapshots/%s' % (base, urllib.parse.quote(sid_str, safe=''))
    try:
        res = _kepler_request_json(url, token)
    except state.HttpError:
        return None
    data = res.get('data')
    if not isinstance(data, dict):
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
    with _SNAPSHOT_CACHE_LOCK:
        if len(_SNAPSHOT_CACHE) >= _SNAPSHOT_CACHE_MAX:
            oldest_key = next(iter(_SNAPSHOT_CACHE))
            _SNAPSHOT_CACHE.pop(oldest_key, None)
        _SNAPSHOT_CACHE[ck] = gmap_snap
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
    for s in sids:
        if not s or s in snap_maps:
            continue
        with _SNAPSHOT_CACHE_LOCK:
            cached = _SNAPSHOT_CACHE.get((base, s))
        if cached is not None:
            snap_maps[s] = cached
        elif s not in to_fetch:
            to_fetch.append(s)
    if not to_fetch:
        return snap_maps
    if len(to_fetch) == 1:
        s0 = to_fetch[0]
        snap_maps[s0] = _kepler_fetch_snapshot_groups(base, token, s0)
    else:
        with ThreadPoolExecutor(max_workers=8) as ex:
            res_list = list(ex.map(lambda s: _kepler_fetch_snapshot_groups(base, token, s), to_fetch))
        for s, bm in zip(to_fetch, res_list):
            snap_maps[s] = bm
    return snap_maps


def _kepler_resolve_fallback_bodies(date_iso, unresolved_ids, gmap):
    resolved = {}
    sources = {}
    if unresolved_ids:
        try:
            raw_leftovers = _kepler_get_paginated('leftovers', {'date_from': date_iso, 'date_to': date_iso})
        except state.HttpError:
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
    return resolved, sources


def kepler_fetch_daily_unloads(date_iso):
    _check_iso_date(date_iso, 'дата раздачи')
    if not kepler_ready():
        raise state.HttpError('Интеграция с Kepler не настроена: укажите API-ключ в разделе «Настройки».', 400)
    k = state.CONFIG['kepler']
    base = _normalize_kepler_url(k.get('url') or state.KEPLER_DEFAULT_URL)
    token = str(k.get('token') or '').strip()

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
    for idx, u in enumerate(raw_unloads):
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
        if not math.isfinite(w):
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
            w = 0.0
        if not math.isfinite(w) or w <= 0:
            continue
        mid_raw = ld.get('feed_mixer_id')
        mid = str(mid_raw).strip() if mid_raw not in (None, '') else ''
        lb = loads_by_proc.get(pid)
        if lb is None:
            lb = {'loadKg': 0.0, 'mixerId': mid}
            loads_by_proc[pid] = lb
        lb['loadKg'] += w
        if mid and not lb['mixerId']:
            lb['mixerId'] = mid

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

    def _add_effective_unload(u, eff_w, load_kg, plan_kg, est_kind):
        nonlocal total_cnt, estimated_unloads_cnt
        total_cnt += 1
        gid = u['gid']
        pid = u['pid']
        mid = u['mid']
        t_hm = u['t_hm']
        bucket = agg.get(gid)
        if bucket is None:
            bucket = {
                'fedKg': 0.0, 'unloadCount': 0, 'firstAt': '', 'lastAt': '',
                'issuesCount': 0, 'processIds': [],
                'estimatedCount': 0, 'estimatedKg': 0.0, 'estimatedDetails': [],
                'snapObs': [],
            }
            agg[gid] = bucket
        bucket['fedKg'] += eff_w
        bucket['unloadCount'] += 1
        if u['sid'] and eff_w > 0:
            b_obs = _snap_entry_bodies(snap_maps.get(u['sid']), gid)
            if b_obs is not None:
                bucket['snapObs'].append((u['occ'], u['sid'], b_obs, eff_w))
        if est_kind:
            estimated_unloads_cnt += 1
            bucket['estimatedCount'] += 1
            bucket['estimatedKg'] += eff_w
            bucket['estimatedDetails'].append((u['w'], eff_w, load_kg, plan_kg, est_kind))
        if pid not in bucket['processIds']:
            bucket['processIds'].append(pid)
        if t_hm:
            if not bucket['firstAt'] or t_hm < bucket['firstAt']:
                bucket['firstAt'] = t_hm
            if not bucket['lastAt'] or t_hm > bucket['lastAt']:
                bucket['lastAt'] = t_hm
        if u['issues']:
            bucket['issuesCount'] += 1

        pb = proc_unloads.get(pid)
        if pb is None:
            pb = {'unloadedKg': 0.0, 'mixerId': mid, 'groupIds': [], 'firstAt': '', 'lastAt': ''}
            proc_unloads[pid] = pb
        pb['unloadedKg'] += eff_w
        if mid and not pb['mixerId']:
            pb['mixerId'] = mid
        if gid not in pb['groupIds']:
            pb['groupIds'].append(gid)
        if t_hm:
            if not pb['firstAt'] or t_hm < pb['firstAt']:
                pb['firstAt'] = t_hm
            if not pb['lastAt'] or t_hm > pb['lastAt']:
                pb['lastAt'] = t_hm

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
        elif loads_failed:
            for u_b in bad_recs:
                pk = _snap_entry_planned(snap_maps.get(u_b['sid']), u_b['gid'])
                if pk is not None and pk > 0:
                    _add_effective_unload(u_b, pk, 0.0, pk, 'plan')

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
        fill_pct = round(batch_kg / payload_kg * 100.0, 1) if (payload_kg and payload_kg > 0 and batch_kg > 0) else None
        gnames = [(gmap.get(g_id) or {}).get('name') or ('Группа #' + g_id) for g_id in pu['groupIds']]
        b_info = {
            'processId': pid,
            'mixerId': mid,
            'mixerName': mname,
            'payloadKg': payload_kg,
            'batchKg': batch_kg,
            'unloadedKg': round(pu['unloadedKg'], 1),
            'fillPct': fill_pct,
            'source': batch_src,
            'groupIds': list(pu['groupIds']),
            'groupNames': gnames,
            'groupsCount': len(pu['groupIds']),
            'firstAt': pu['firstAt'],
            'lastAt': pu['lastAt'],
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
    for gid in ordered_ids:
        obs = agg[gid].get('snapObs') or []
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

    unresolved_ids = [gid for gid in ordered_ids if gid not in resolved_bodies]
    if unresolved_ids:
        fb_bodies, fb_sources = _kepler_resolve_fallback_bodies(date_iso, unresolved_ids, gmap)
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
        items.append({
            'groupId': gid,
            'keplerName': grp.get('name') or ('Группа #' + gid),
            'bodies': resolved_bodies.get(gid),
            'bodiesSource': b_src,
            'bodiesRange': bodies_ranges.get(gid),
            'bodiesNote': bodies_notes.get(gid, ''),
            'fedKg': round(st_agg['fedKg'], 1),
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
        })
    res = {
        'date': date_iso,
        'totalUnloads': total_cnt,
        'items': items,
        'groups': groups_list,
        'mixers': mixers_list,
        'batches': batches_list,
        'bodiesSummary': bodies_summary,
        'estimatedSummary': {'groups': estimated_groups_cnt, 'unloads': estimated_unloads_cnt},
    }
    if mixer_warning:
        res['mixerWarning'] = mixer_warning
    return res
