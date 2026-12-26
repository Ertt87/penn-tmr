# -*- coding: utf-8 -*-
"""Конвертация записей БД в книгу Excel (build_journal) и идемпотентный импорт."""
import datetime
import hashlib
import json
import os
import sys
import tempfile

from srv import backups, db, merge, state
from srv.validator import _is_num

MARKS = [('grainWhole', 'целое зерно'), ('grainCracked', 'дроблёное зерно'), ('longFiber', 'длинное волокно'),
         ('mucin', 'слизь'), ('gas', 'пузырьки газа')]
DM_TAGS = [('rain', 'после дождя / снега'), ('layer', 'новый слой / срез'),
           ('heating', 'греется край'), ('newPit', 'новая яма / рукав')]
DM_STORAGE_TO_RU = {'bunker': 'Траншея / курган', 'bag': 'Рукав', 'balage': 'Рулоны в плёнке'}
DM_STORAGE_FROM_RU = {v.lower(): k for k, v in DM_STORAGE_TO_RU.items()}

PARAM_ORDER = ['cvTarget', 'cvLimit', 'nMin', 'nRec', 'sortThr', 'pefMin', 'pefMax', 'peMin', 'peMax',
               'wMin', 'wMax', 'topMax', 'dmMin', 'd0', 'd1', 'd2', 'd3', 'refMin', 'refMax']
ALL_EXPORT_SECTIONS = ('tmr', 'forage', 'dm', 'intake', 'walk', 'manure', 'events', 'kepler')


def as_date(iso):
    if not isinstance(iso, str) or not state.DATE_RE.match(iso):
        raise state.HttpError('Некорректная дата: %s' % iso, 422)
    try:
        return datetime.date.fromisoformat(iso)
    except ValueError:
        raise state.HttpError('Некорректная дата: %s' % iso, 422)


def _dm_tmr_group(d):
    if d.get('group'):
        return str(d['group'])
    f = str(d.get('feed') or '')
    for pref in ('TMR · ', 'TMR — ', 'TMR - '):
        if f.startswith(pref):
            return f[len(pref):].strip()
    return ''


def export_source(filters=None):
    """Перевести записи приложения в структуру, из которой build_journal собирает книгу."""
    import build_journal as bj
    flt = filters or {}
    raw_from = str(flt.get('date_from') or '').strip()
    raw_to = str(flt.get('date_to') or '').strip()
    d_from = as_date(raw_from) if raw_from else None
    d_to = as_date(raw_to) if raw_to else None
    if d_from and d_to and d_from > d_to:
        raise state.HttpError('Начальная дата периода не может быть больше конечной', 422)
    from_iso = d_from.isoformat() if d_from else ''
    to_iso = d_to.isoformat() if d_to else ''

    raw_secs = flt.get('sections')
    if raw_secs is None:
        sections = set(ALL_EXPORT_SECTIONS)
    else:
        sections = {str(x).strip() for x in raw_secs if str(x).strip()}
        unknown = sections - set(ALL_EXPORT_SECTIONS)
        if unknown:
            raise state.HttpError('Неизвестный раздел для выгрузки: %s' % ', '.join(sorted(unknown)), 422)
        if not sections:
            raise state.HttpError('Выберите хотя бы один раздел для выгрузки в Excel', 422)

    filter_groups = bool(flt.get('filter_groups'))
    allowed_groups = {str(g) for g in (flt.get('groups') or []) if str(g).strip()}

    def in_date(iso):
        if not iso:
            return False
        if from_iso and iso < from_iso:
            return False
        if to_iso and iso > to_iso:
            return False
        return True

    def in_group(grp):
        return (not filter_groups) or (str(grp or '') in allowed_groups)

    st = next((r['data'] for r in db.all_records('settings')), None)
    feed_years = {}
    if st:
        for f in st.get('feeds') or []:
            if isinstance(f, dict) and f.get('name') and f.get('crop') != 'Готовый TMR' and _is_num(f.get('harvestYear')):
                feed_years[str(f['name'])] = int(round(f['harvestYear']))

    sessions = sorted((r['data'] for r in db.all_records('session')),
                      key=lambda d: (d.get('date') or '', d.get('createdAt') or ''))
    journal, row = {}, bj.J0
    session_keys = set()
    if 'tmr' in sections or 'forage' in sections:
        for s in sessions:
            if not s.get('date') or not s.get('group'):
                continue
            s_kind = s.get('kind') or 'TMR'
            if s_kind == 'TMR':
                if 'tmr' not in sections or not in_group(s.get('group')):
                    continue
            else:
                if 'forage' not in sections:
                    continue
            if not in_date(s.get('date')):
                continue
            first = True
            sdate = as_date(s['date'])
            load_no = s.get('loadNo') or 1
            for smp in s.get('samples') or []:
                w = smp.get('w') or []
                if len(w) != 4 or any(not _is_num(x) or x < 0 for x in w) or sum(w) <= 0:
                    continue
                t_label = bj.T_REF if smp.get('type') == 'ref' else (bj.T_TMR if s_kind == 'TMR' else s_kind)
                tcode = (1 if t_label in (bj.T_TMR, bj.T_REF)
                         else (2 if t_label == bj.T_CS
                               else (3 if t_label == bj.T_HL
                                     else (4 if t_label == getattr(bj, 'T_ST', 'Дроблёная солома') else None))))
                if tcode is None:
                    continue
                d = {'date': sdate, 'group': s['group'],
                     'type': t_label,
                     'g19': w[0], 'g8': w[1], 'g4': w[2], 'gpan': w[3]}
                if load_no not in (None, '', 1):
                    d['load'] = load_no
                for src_key, dst_key in (('point', 'point'), ('hours', 'hours'), ('refpct', 'refpct')):
                    if _is_num(smp.get(src_key)):
                        d[dst_key] = smp[src_key]
                if first:
                    for k in ('mixer', 'oper', 'dm', 'ndf', 'mixmin', 'loadkg', 'comment'):
                        if s.get(k) not in (None, ''):
                            d[k] = s[k]
                    first = False
                journal[row] = d
                session_keys.add((sdate, s['group'], load_no, tcode))
                row += 1
    if row - bj.J0 > bj.N_ROWS:
        raise state.HttpError('В истории %d проб, а книга Excel вмещает %d.' % (row - bj.J0, bj.N_ROWS), 422)
    if len(session_keys) > bj.N_SESS:
        raise state.HttpError('В истории %d замесов, а книга Excel вмещает %d.' % (len(session_keys), bj.N_SESS), 422)
    intake, row = {}, bj.I0
    if 'intake' in sections:
        for d in sorted((r['data'] for r in db.all_records('intake')), key=lambda d: (d.get('date') or '', d.get('group') or '')):
            if not d.get('date') or not d.get('group'):
                continue
            if not in_date(d.get('date')) or not in_group(d.get('group')):
                continue
            out = {'date': as_date(d['date']), 'group': d['group']}
            for k in ('heads', 'fed', 'dm', 'ref', 'refdm', 'comment'):
                if d.get(k) not in (None, ''):
                    out[k] = d[k]
            notes = []
            if d.get('headsIncomplete'):
                notes.append('неполное поголовье секций Kepler')
            if d.get('headsPartial'):
                notes.append('поголовье по части снимков Kepler')
            if d.get('headsSource') == 'current':
                notes.append('поголовье из тек. справочника Kepler')
            hr = d.get('headsRange')
            if isinstance(hr, list) and len(hr) == 2 and _is_num(hr[0]) and _is_num(hr[1]) and int(round(hr[0])) != int(round(hr[1])):
                notes.append('перевод за сутки: %d–%d гол.' % (int(round(hr[0])), int(round(hr[1]))))
            if d.get('fedEstimated'):
                notes.append('раздача оценена по загрузке миксера')
            ref_none = bool(d.get('refNone')) and d.get('ref') in (None, '')
            if ref_none:
                notes.append('остатки не взвешивали')
            tag_note = ''
            if notes:
                base_comment = str(out.get('comment') or '').strip()
                tag_note = '[%s]' % '; '.join(notes)
                out['comment'] = (base_comment + ' ' + tag_note).strip() if base_comment else tag_note
            meta = {}
            if d.get('headsManual'):
                meta['hm'] = 1
            if d.get('headsSource'):
                meta['hs'] = str(d['headsSource'])
            if isinstance(hr, list) and len(hr) == 2 and _is_num(hr[0]) and _is_num(hr[1]):
                meta['hr'] = [int(round(hr[0])), int(round(hr[1]))]
            if d.get('headsIncomplete'):
                meta['hi'] = 1
                if d.get('headsIncompleteNote'):
                    meta['hin'] = str(d['headsIncompleteNote'])[:500]
            if d.get('headsPartial'):
                meta['hp'] = 1
                if d.get('headsPartialNote'):
                    meta['hpn'] = str(d['headsPartialNote'])[:500]
            if d.get('fedEstimated'):
                meta['fe'] = 1
                if d.get('fedEstimatedNote'):
                    meta['fen'] = str(d['fedEstimatedNote'])[:500]
            if ref_none:
                meta['rn'] = 1
            if _is_num(d.get('heads')):
                meta['eh'] = int(round(d['heads']))
            if _is_num(d.get('fed')):
                meta['ef'] = round(float(d['fed']), 1)
            if d.get('mixer'):
                meta['mx'] = str(d['mixer'])[:200]
            for mk_src, mk_dst in (('batchKg', 'bk'), ('batchCount', 'bc'), ('mixerFillPct', 'mf'),
                                   ('mixerFillMinPct', 'mfn'), ('mixerFillMaxPct', 'mfx')):
                if _is_num(d.get(mk_src)):
                    meta[mk_dst] = d[mk_src]
            if _is_num(d.get('milk')) and float(d['milk']) > 0:
                meta['mlk'] = round(float(d['milk']), 2)
            if tag_note:
                meta['tn'] = tag_note
            if meta:
                out['meta'] = json.dumps(meta, ensure_ascii=False, separators=(',', ':'))
            intake[row] = out
            row += 1
    if row - bj.I0 > bj.N_INT:
        raise state.HttpError('Строк потребления %d, а книга Excel вмещает %d.' % (row - bj.I0, bj.N_INT), 422)
    manure, row = {}, bj.M0
    if 'manure' in sections:
        for d in sorted((r['data'] for r in db.all_records('manure')), key=lambda d: (d.get('date') or '', d.get('group') or '')):
            w = d.get('w') or []
            if not d.get('date') or not d.get('group') or len(w) != 3 or any(not _is_num(x) or x < 0 for x in w) or sum(w) <= 0:
                continue
            if not in_date(d.get('date')) or not in_group(d.get('group')):
                continue
            out = {'date': as_date(d['date']), 'group': d['group'], 'top': w[0], 'mid': w[1], 'bot': w[2]}
            marks = [label for key, label in MARKS if (d.get('marks') or {}).get(key)]
            if marks:
                out['marks'] = ', '.join(marks)
            for k in ('starch', 'cows', 'comment'):
                if d.get(k) not in (None, ''):
                    out[k] = d[k]
            manure[row] = out
            row += 1
    if row - bj.M0 > bj.N_MAN:
        raise state.HttpError('Промывок %d, а книга Excel вмещает %d.' % (row - bj.M0, bj.N_MAN), 422)
    dm_rows, row = {}, bj.DM0
    if 'dm' in sections:
        for d in sorted((r['data'] for r in db.all_records('dm')), key=lambda d: (d.get('date') or '', d.get('feed') or '')):
            if not d.get('date') or not d.get('feed'):
                continue
            if not in_date(d.get('date')):
                continue
            if d.get('crop') == 'Готовый TMR' and not in_group(_dm_tmr_group(d)):
                continue
            method = 'direct' if d.get('method') == 'direct' else 'dry'
            valid_reps = []
            if method == 'dry':
                for rep in d.get('reps') or []:
                    t = rep.get('tare') if _is_num(rep.get('tare')) else 0
                    w_val, dry_val = rep.get('wet'), rep.get('dry')
                    if _is_num(w_val) and _is_num(dry_val) and w_val > t and dry_val > t and dry_val <= w_val:
                        valid_reps.append((t, w_val, dry_val, (dry_val - t) / (w_val - t) * 100.0))
                if not valid_reps:
                    continue
            else:
                if not (_is_num(d.get('dm')) and 0 < d['dm'] <= 100):
                    continue
            out = {
                'date': as_date(d['date']),
                'feed': d['feed'],
                'crop': d.get('crop') or 'Кукурузный силос',
                'storage': '' if d.get('crop') in ('Готовый TMR', 'Дроблёная солома') else DM_STORAGE_TO_RU.get(d.get('storage') or 'bunker', 'Траншея / курган'),
                'method': 'Готовый %' if method == 'direct' else ('Сушка (%d повт.)' % len(valid_reps) if len(valid_reps) > 1 else 'Сушка'),
            }
            if method == 'dry' and len(valid_reps) == 1:
                t, w_val, dry_val, _ = valid_reps[0]
                if t:
                    out['tare'] = t
                out['wet'] = w_val
                out['dry'] = dry_val
            elif method == 'dry':
                out['direct_dm'] = round(sum(x[3] for x in valid_reps) / len(valid_reps), 2)
            else:
                out['direct_dm'] = d['dm']
            if _is_num(d.get('rationDm')):
                out['ration_dm'] = d['rationDm']
            if _is_num(d.get('batchKg')):
                out['batch_kg'] = d['batchKg']
            if d.get('applied'):
                out['applied'] = 'Да'
            t_labels = [label for key, label in DM_TAGS if (d.get('tags') or {}).get(key)]
            if t_labels:
                out['tags'] = ', '.join(t_labels)
            if d.get('comment') not in (None, ''):
                out['comment'] = d['comment']
            if d.get('crop') != 'Готовый TMR' and d['feed'] in feed_years:
                out['harvest_year'] = feed_years[d['feed']]
            dm_rows[row] = out
            row += 1
    if row - bj.DM0 > bj.N_DM:
        raise state.HttpError('Замеров СВ %d, а книга Excel вмещает %d.' % (row - bj.DM0, bj.N_DM), 422)
    walk_rows, row = {}, bj.W0
    gtypes_map = (st.get('groupTypes') or {}) if st else {}
    if 'walk' in sections:
        for d in sorted((r['data'] for r in db.all_records('walk')), key=lambda d: (d.get('date') or '', d.get('group') or '')):
            if not d.get('date') or not d.get('group'):
                continue
            if not in_date(d.get('date')) or not in_group(d.get('group')):
                continue
            cw = int(round(d['chewing'])) if _is_num(d.get('chewing')) else 0
            rs = int(round(d['resting'])) if _is_num(d.get('resting')) else 0
            has_rum = (_is_num(d.get('chewing')) or _is_num(d.get('resting'))) and (cw + rs > 0)
            sc = d.get('scores') or []
            sc_clean = [int(round(sc[i])) if i < len(sc) and _is_num(sc[i]) else 0 for i in range(5)]
            has_sc = sum(sc_clean) > 0
            if not has_rum and not has_sc:
                continue
            st_key = d.get('stage') or gtypes_map.get(d['group']) or ''
            out = {
                'date': as_date(d['date']),
                'group': d['group'],
                'stage': state.STAGE_TO_RU.get(st_key, 'Дойные'),
            }
            if _is_num(d.get('afterFeedHours')):
                out['hours'] = d['afterFeedHours']
            if has_rum:
                out['chewing'] = cw
                out['resting'] = rs
            if _is_num(d.get('chewsPerBolus')):
                out['bolus'] = d['chewsPerBolus']
            if has_sc:
                for idx_s, key_s in enumerate(('s1', 's2', 's3', 's4', 's5')):
                    out[key_s] = sc_clean[idx_s]
            if d.get('comment') not in (None, ''):
                out['comment'] = d['comment']
            walk_rows[row] = out
            row += 1
    if row - bj.W0 > bj.N_WALK:
        raise state.HttpError('Обходов %d, а книга Excel вмещает %d.' % (row - bj.W0, bj.N_WALK), 422)

    events_out = []
    if 'events' in sections:
        for r_ev in sorted(db.all_records('event'), key=lambda r: ((r.get('data') or {}).get('date') or '', (r.get('data') or {}).get('title') or '')):
            d = r_ev.get('data') or {}
            if not d.get('date') or not d.get('title'):
                continue
            if not in_date(d.get('date')):
                continue
            ev_groups = [str(x) for x in (d.get('groups') or []) if str(x).strip()]
            if filter_groups and ev_groups and not any(in_group(g) for g in ev_groups):
                continue
            etype = str(d.get('eventType') or 'pit_layer')
            events_out.append({
                'id': r_ev['id'],
                'date': as_date(d['date']),
                'type': etype,
                'type_label': state.EVENT_TYPE_TO_RU.get(etype, etype),
                'title': str(d['title']),
                'groups': ', '.join(ev_groups),
                'mixer': str(d.get('mixer') or ''),
                'feed': str(d.get('feed') or ''),
                'is_fix': 'Да' if d.get('isFix') else '',
                'linked_cause': str(d.get('linkedCauseKey') or ''),
                'note': str(d.get('note') or ''),
            })

    kepler_out = []
    if 'kepler' in sections:
        # Механизатор из графика смен важнее того, что записано в замесе.
        aliases = {}
        for r_st in db.all_records('settings'):
            aliases = (r_st.get('data') or {}).get('mixerAliases') or {}
        crew_by_key = {}
        for r_sh in db.all_records('shift'):
            sh = r_sh.get('data') or {}
            for mx_name, op_name in (sh.get('crew') or {}).items():
                crew_by_key[(sh.get('date'), merge.name_key(mx_name))] = str(op_name)

        def mixer_name(raw):
            # Kepler продолжает присылать прежнее название миксера, переименованного в программе.
            return ', '.join(str(aliases.get(merge.name_key(x)) or x.strip()) for x in str(raw or '').split(',') if x.strip())

        def shift_oper(date_iso, mixer):
            # Замес на двух миксерах относим к человеку, только если на обоих работал он.
            opers = [crew_by_key.get((date_iso, merge.name_key(x)), '') for x in mixer.split(',')]
            return opers[0] if len(set(opers)) == 1 else ''

        for d in sorted((r['data'] for r in db.all_records('kepler_day')), key=lambda d: (d.get('date') or '')):
            if not d.get('date') or not in_date(d.get('date')):
                continue
            d_obj = as_date(d['date'])
            tier = str(d.get('tier') or 'A')
            for b in (d.get('batches') or []):
                grps = b.get('grps') or []
                mixer = mixer_name(b.get('mx'))
                g_names = ', '.join(str(x.get('g') or x.get('kn') or '') for x in grps if x.get('g') or x.get('kn'))
                load_kg = b.get('loadKg') or 0
                unl_kg = b.get('unlKg') or 0
                resid_kg = round(unl_kg - load_kg, 1) if (load_kg and unl_kg is not None) else None
                kepler_out.append({
                    'date': d_obj,
                    'pid': str(b.get('pid') or ''),
                    'tier': tier,
                    'mixer': mixer,
                    'oper': shift_oper(d['date'], mixer) or str(b.get('op') or ''),
                    'groups': g_names,
                    'load_kg': load_kg,
                    'unl_kg': unl_kg,
                    'plan_kg': b.get('planKg'),
                    'resid_kg': resid_kg,
                    'fill_pct': b.get('fill'),
                    't0': str(b.get('t0') or ''),
                    't1': str(b.get('t1') or ''),
                    't2': str(b.get('t2') or ''),
                    'mix_min': b.get('mixMin'),
                    'zero_cnt': b.get('zeroCnt') or 0,
                    'issues': b.get('iss') or 0,
                })

    src = {
        'app_version': state.VERSION,
        'journal': journal, 'intake': intake, 'manure': manure, 'dm': dm_rows, 'walk': walk_rows,
        'events': events_out, 'kepler': kepler_out,
    }
    if d_from:
        src['sum_from'] = d_from
    if d_to:
        src['sum_to'] = d_to
    if st and st.get('m'):
        m = st['m']
        src['manure_norms'] = [m.get('topMax', 10), m.get('midMax', 20), m.get('botMin', 50), m.get('starchMax', 3)]
    if st and st.get('w'):
        w_cfg = st['w']
        src['walk_norms'] = [
            w_cfg.get('rumTarget', 60), w_cfg.get('rumMin', 50),
            w_cfg.get('scoreMin', 2.5), w_cfg.get('scoreMax', 3.2),
            w_cfg.get('scoreDryMin', 3.0), w_cfg.get('scoreDryMax', 3.8),
            w_cfg.get('spreadThr', 15), w_cfg.get('looseMax', 20),
        ]
    if st and st.get('dm'):
        dm_cfg = st['dm']
        src['dm_adj_thr'] = dm_cfg.get('adjThr', 2)
    if st:
        p = dict(st.get('p') or {})
        for i, v in enumerate(p.get('d') or []):
            p['d%d' % i] = v
        src['params'] = [p.get(k) for k in PARAM_ORDER]
        st_groups = list(st.get('groups') or [])
        src['groups'] = [g for g in st_groups if g in allowed_groups] if filter_groups else st_groups
        src['mixers'], src['opers'] = list(st.get('mixers') or []), list(st.get('opers') or [])
        mspecs = st.get('mixerSpecs') or {}
        if isinstance(mspecs, dict):
            m_vols = {}
            for mn, mv in mspecs.items():
                v = mv.get('volumeM3') if isinstance(mv, dict) else mv
                if _is_num(v) and v > 0:
                    m_vols[str(mn)] = round(float(v), 1)
            if m_vols:
                src['mixer_vols'] = m_vols
        src['normset'] = st.get('activeNorm')
        own = (st.get('normSets') or {}).get('TMR — свои нормы')
        if own:
            src['own_norms'] = own
    # Preflight ёмкости справочников книги Excel; ямы основных кормов (силос/сенаж/солома) не считаются группами коров
    all_g = list(src.get('groups') or [])
    all_m = list(src.get('mixers') or [])
    all_o = list(src.get('opers') or [])
    for d in list(journal.values()) + list(intake.values()) + list(manure.values()) + list(walk_rows.values()):
        is_j_forage = ('type' in d) and d.get('type') not in (bj.T_TMR, bj.T_REF)
        if not is_j_forage and d.get('group') and d['group'] not in all_g:
            all_g.append(d['group'])
        if d.get('mixer') and d['mixer'] not in all_m:
            all_m.append(d['mixer'])
        if d.get('oper') and d['oper'] not in all_o:
            all_o.append(d['oper'])
    if len(all_g) > bj.N_GROUPS:
        raise state.HttpError('В базе %d групп, а книга Excel вмещает %d.' % (len(all_g), bj.N_GROUPS), 422)
    if len(all_m) > bj.N_MIXERS:
        raise state.HttpError('В базе %d миксеров, а книга Excel вмещает %d.' % (len(all_m), bj.N_MIXERS), 422)
    if len(all_o) > bj.N_OPERS:
        raise state.HttpError('В базе %d операторов, а книга Excel вмещает %d.' % (len(all_o), bj.N_OPERS), 422)
    return src


def export_xlsx(filters=None):
    import build_journal as bj
    with state.EXPORT_LOCK:
        src = export_source(filters)
        fd, path = tempfile.mkstemp(suffix='.xlsx')
        os.close(fd)
        try:
            bj.build(path, False, src)
            with open(path, 'rb') as f:
                return f.read()
        finally:
            if os.path.exists(path):
                os.remove(path)


def _import_id(prefix, *parts):
    raw = '|'.join([prefix] + [str(p) for p in parts])
    return hashlib.sha256(raw.encode('utf-8')).hexdigest()[:32]


def import_book(path, force=False):
    import build_journal as bj
    existing_sessions = db.all_records('session')
    existing_intakes = db.all_records('intake')
    existing_manures = db.all_records('manure')
    existing_dms = db.all_records('dm')
    existing_walks = db.all_records('walk')
    existing_events = db.all_records('event')
    if existing_sessions and not force:
        sys.exit('В базе уже есть замесы. Чтобы всё равно загрузить книгу, добавьте --force.')
    if existing_sessions or existing_intakes or existing_manures or existing_dms or existing_walks:
        backups.backup_db(prefix='tmr-preimport', force=True)
    try:
        src = bj.read_source(path)
    except ModuleNotFoundError as e:
        if 'openpyxl' in str(e):
            sys.exit('Для импорта из Excel нужен модуль openpyxl.')
        raise
    now = datetime.datetime.now().isoformat(timespec='seconds')
    sess_by_key = {}
    for r in existing_sessions:
        d = r['data']
        k = (d.get('date') or '', d.get('group') or '', int(d.get('loadNo') or 1), d.get('kind') or 'TMR')
        sess_by_key.setdefault(k, r)
    int_by_key = {(r['data'].get('date') or '', r['data'].get('group') or ''): r for r in existing_intakes}
    man_by_key = {(r['data'].get('date') or '', r['data'].get('group') or ''): r for r in existing_manures}
    dm_by_key = {(r['data'].get('date') or '', r['data'].get('feed') or ''): r for r in existing_dms}
    walk_by_key = {(r['data'].get('date') or '', r['data'].get('group') or ''): r for r in existing_walks}
    event_by_id = {r['id']: r for r in existing_events}
    def _ev_grp_key(gl):
        return tuple(sorted(str(x).strip() for x in (gl or []) if str(x).strip()))
    event_by_key = {(r['data'].get('date') or '', r['data'].get('eventType') or '', r['data'].get('title') or '', _ev_grp_key(r['data'].get('groups'))): r for r in existing_events}

    sessions, order = {}, []
    for r in sorted(src['journal']):
        d = src['journal'][r]
        w = [d.get(k) for k in ('g19', 'g8', 'g4', 'gpan')]
        if not d.get('date') or not d.get('group') or not d.get('type'):
            continue
        iso_date = d['date'].isoformat()
        kind = 'TMR' if d['type'] in (bj.T_TMR, bj.T_REF) else d['type']
        load_no = int(d.get('load') or 1)
        key = (iso_date, d['group'], load_no, kind)
        if key not in sessions:
            prev_rec = sess_by_key.get(key)
            created_at = (prev_rec['data'].get('createdAt') if prev_rec else None) or (iso_date + 'T00:00:00')
            sessions[key] = {'date': iso_date, 'group': d['group'], 'loadNo': load_no, 'kind': kind,
                             'samples': [], 'createdAt': created_at}
            order.append(key)
        s = sessions[key]
        for k in ('mixer', 'oper', 'dm', 'ndf', 'mixmin', 'loadkg', 'comment'):
            if d.get(k) not in (None, '') and k not in s:
                s[k] = d[k]
        s['samples'].append({'type': 'ref' if d['type'] == bj.T_REF else 'fresh', 'point': d.get('point'), 'w': w,
                             'hours': d.get('hours'), 'refpct': d.get('refpct')})
    recs = []
    for k in order:
        rid = sess_by_key[k]['id'] if k in sess_by_key else _import_id('session', *k)
        recs.append({'id': rid, 'kind': 'session', 'data': sessions[k], 'updatedAt': now, 'author': 'импорт из Excel'})
    seen_int = set()
    for r in sorted(src['intake']):
        d = dict(src['intake'][r])
        raw_meta = d.pop('meta', None)
        if not d.get('date') or not d.get('group'):
            continue
        d['date'] = d['date'].isoformat()
        ik = (d['date'], d['group'])
        if ik in seen_int:
            continue
        seen_int.add(ik)
        prev_rec = int_by_key.get(ik)
        prev_d = prev_rec['data'] if prev_rec else {}
        meta = {}
        if isinstance(raw_meta, str) and raw_meta.strip():
            try:
                parsed_m = json.loads(raw_meta)
                if isinstance(parsed_m, dict):
                    meta = parsed_m
            except ValueError:
                meta = {}
        tn = str(meta.get('tn') or '').strip()
        if tn and d.get('comment'):
            cmt = str(d['comment']).strip()
            if cmt == tn:
                d.pop('comment', None)
            elif cmt.endswith(' ' + tn):
                d['comment'] = cmt[:-len(tn) - 1].rstrip()
            elif cmt.endswith(tn):
                d['comment'] = cmt[:-len(tn)].rstrip()
        imp_heads = int(round(d['heads'])) if _is_num(d.get('heads')) else None
        prev_heads = int(round(prev_d['heads'])) if _is_num(prev_d.get('heads')) else None
        exp_heads = int(round(meta['eh'])) if _is_num(meta.get('eh')) else None
        heads_changed = (
            (prev_heads is not None and imp_heads is not None and imp_heads != prev_heads) or
            (exp_heads is not None and imp_heads is not None and imp_heads != exp_heads)
        )
        if heads_changed and imp_heads is not None and imp_heads > 0:
            d['headsManual'] = True
            d['headsSource'] = 'manual'
        else:
            hm = bool(meta.get('hm')) or (bool(prev_d.get('headsManual')) and (prev_heads is None or imp_heads == prev_heads))
            hs = meta.get('hs') or (prev_d.get('headsSource') if (prev_heads is None or imp_heads == prev_heads) else '')
            if hm:
                d['headsManual'] = True
                d['headsSource'] = 'manual'
            elif hs in state.VALID_HEADS_SOURCES:
                d['headsSource'] = hs
            if not hm:
                hr = meta.get('hr') if isinstance(meta.get('hr'), list) else prev_d.get('headsRange')
                if isinstance(hr, list) and len(hr) == 2 and _is_num(hr[0]) and _is_num(hr[1]):
                    d['headsRange'] = [int(round(hr[0])), int(round(hr[1]))]
                hi = bool(meta.get('hi')) or (bool(prev_d.get('headsIncomplete')) and not meta)
                if hi:
                    d['headsIncomplete'] = True
                    hin = meta.get('hin') or prev_d.get('headsIncompleteNote')
                    if hin:
                        d['headsIncompleteNote'] = str(hin)[:500]
                hp = (not hi) and (bool(meta.get('hp')) or (bool(prev_d.get('headsPartial')) and not meta))
                if hp:
                    d['headsPartial'] = True
                    hpn = meta.get('hpn') or prev_d.get('headsPartialNote')
                    if hpn:
                        d['headsPartialNote'] = str(hpn)[:500]
        imp_fed = float(d['fed']) if _is_num(d.get('fed')) else None
        exp_fed = float(meta['ef']) if _is_num(meta.get('ef')) else None
        prev_fed = float(prev_d['fed']) if _is_num(prev_d.get('fed')) else None
        fed_unchanged = (
            imp_fed is not None and (
                (exp_fed is not None and abs(imp_fed - exp_fed) <= 0.05) or
                (exp_fed is None and prev_fed is not None and abs(imp_fed - prev_fed) <= 0.05)
            )
        )
        if fed_unchanged:
            if meta.get('fe') or (not meta and prev_d.get('fedEstimated')):
                d['fedEstimated'] = True
                fen = meta.get('fen') or prev_d.get('fedEstimatedNote')
                if fen:
                    d['fedEstimatedNote'] = str(fen)[:500]
        mx = meta.get('mx') or (prev_d.get('mixer') if not meta else '')
        if isinstance(mx, str) and mx.strip():
            d['mixer'] = mx.strip()[:200]
        for mk_dst, mk_src, is_int in (
            ('batchKg', 'bk', False),
            ('batchCount', 'bc', True),
            ('mixerFillPct', 'mf', False),
            ('mixerFillMinPct', 'mfn', False),
            ('mixerFillMaxPct', 'mfx', False),
        ):
            mv = meta.get(mk_src) if mk_src in meta else (prev_d.get(mk_dst) if not meta else None)
            if _is_num(mv) and mv > 0:
                d[mk_dst] = int(round(mv)) if is_int else mv
        mlk = meta.get('mlk') if 'mlk' in meta else (prev_d.get('milk') if not meta else None)
        if _is_num(mlk) and 0 < float(mlk) <= 120:
            d['milk'] = round(float(mlk), 2)
        if d.get('ref') in (None, '') and (meta.get('rn') or (not meta and prev_d.get('refNone'))):
            d['refNone'] = True
        rid = prev_rec['id'] if prev_rec else _import_id('intake', *ik)
        recs.append({'id': rid, 'kind': 'intake', 'data': d, 'updatedAt': now, 'author': 'импорт из Excel'})
    n_manure = 0
    seen_man = set()
    for r in sorted(src.get('manure', {})):
        d = src['manure'][r]
        w = [d.get('top'), d.get('mid'), d.get('bot')]
        if not d.get('date') or not d.get('group'):
            continue
        iso_date = d['date'].isoformat()
        mk = (iso_date, d['group'])
        if mk in seen_man:
            continue
        seen_man.add(mk)
        text = str(d.get('marks') or '').lower()
        rec = {'date': iso_date, 'group': d['group'], 'w': w,
               'marks': {key: True for key, label in MARKS if label in text}}
        for k in ('starch', 'cows', 'comment'):
            if d.get(k) not in (None, ''):
                rec[k] = d[k]
        rid = man_by_key[mk]['id'] if mk in man_by_key else _import_id('manure', *mk)
        recs.append({'id': rid, 'kind': 'manure', 'data': rec, 'updatedAt': now, 'author': 'импорт из Excel'})
        n_manure += 1
    n_dm = 0
    seen_dm = set()
    feed_meta = {}
    for r in sorted(src.get('dm', {})):
        d = src['dm'][r]
        if not d.get('date') or not d.get('feed'):
            continue
        iso_date = d['date'].isoformat()
        dk = (iso_date, str(d['feed']))
        if dk in seen_dm:
            continue
        seen_dm.add(dk)
        crop = str(d.get('crop') or 'Кукурузный силос')
        feed_str = str(d['feed']).strip()
        if crop == 'Готовый TMR':
            st_code = ''
            grp = ''
            for pref in ('TMR · ', 'TMR — ', 'TMR - '):
                if feed_str.startswith(pref):
                    grp = feed_str[len(pref):].strip()
                    break
        elif crop == 'Дроблёная солома':
            raw_st = str(d.get('storage') or '').strip().lower()
            st_code = DM_STORAGE_FROM_RU.get(raw_st, '') if raw_st else ''
            grp = ''
        else:
            st_code = DM_STORAGE_FROM_RU.get(str(d.get('storage') or '').strip().lower(), 'bunker')
            grp = ''
        hy_raw = d.get('harvest_year')
        if crop != 'Готовый TMR' and _is_num(hy_raw) and 2000 <= int(round(hy_raw)) <= 2100:
            feed_meta[feed_str] = {'name': feed_str, 'crop': crop, 'storage': st_code, 'harvestYear': int(round(hy_raw))}
        rec = {'date': iso_date, 'feed': feed_str, 'crop': crop, 'storage': st_code}
        if grp:
            rec['group'] = grp
        has_weights = _is_num(d.get('wet')) and _is_num(d.get('dry'))
        if has_weights:
            t_val = d['tare'] if _is_num(d.get('tare')) else 0
            rec['method'] = 'dry'
            rec['reps'] = [{'tare': t_val, 'wet': d['wet'], 'dry': d['dry']}]
            if d['wet'] > t_val and d['dry'] > t_val and d['dry'] <= d['wet']:
                rec['dm'] = round((d['dry'] - t_val) / (d['wet'] - t_val) * 100.0, 2)
        elif _is_num(d.get('direct_dm')):
            rec['method'] = 'direct'
            rec['dm'] = d['direct_dm']
        else:
            continue
        if _is_num(d.get('ration_dm')):
            rec['rationDm'] = d['ration_dm']
        if _is_num(d.get('batch_kg')):
            rec['batchKg'] = d['batch_kg']
        if str(d.get('applied') or '').strip().lower() in ('да', 'yes', 'true', '1'):
            rec['applied'] = True
        text = str(d.get('tags') or '').lower()
        tags_map = {key: True for key, label in DM_TAGS if label in text}
        if tags_map:
            rec['tags'] = tags_map
        if d.get('comment') not in (None, ''):
            rec['comment'] = str(d['comment'])
        rid = dm_by_key[dk]['id'] if dk in dm_by_key else _import_id('dm', *dk)
        recs.append({'id': rid, 'kind': 'dm', 'data': rec, 'updatedAt': now, 'author': 'импорт из Excel'})
        n_dm += 1
    n_walk = 0
    seen_walk = set()
    for r in sorted(src.get('walk', {})):
        d = src['walk'][r]
        if not d.get('date') or not d.get('group'):
            continue
        iso_date = d['date'].isoformat()
        wk = (iso_date, d['group'])
        if wk in seen_walk:
            continue
        seen_walk.add(wk)
        cw = int(round(d['chewing'])) if _is_num(d.get('chewing')) else None
        rs = int(round(d['resting'])) if _is_num(d.get('resting')) else None
        has_rum = (cw is not None or rs is not None) and ((cw or 0) + (rs or 0) > 0)
        sc = [int(round(d[k])) if _is_num(d[k]) else 0 for k in ('s1', 's2', 's3', 's4', 's5')]
        has_sc = sum(sc) > 0
        if not has_rum and not has_sc:
            continue
        st_raw = str(d.get('stage') or '').strip().lower()
        if 'новотел' in st_raw:
            stage = 'fresh'
        elif '3–6' in st_raw or '3-6' in st_raw or 'телят' in st_raw:
            stage = 'heif_3_6'
        elif '6–9' in st_raw or '6-9' in st_raw:
            stage = 'heif_6_9'
        elif '9–12' in st_raw or '9-12' in st_raw:
            stage = 'heif_9_12'
        elif '12' in st_raw or 'тёлк' in st_raw or 'телк' in st_raw:
            stage = 'heif_12'
        elif 'сух' in st_raw and '2' in st_raw:
            stage = 'dry2'
        elif st_raw == 'сух 1':
            stage = 'dry1'
        elif st_raw.startswith('сухост'):
            stage = 'dry'
        else:
            stage = 'lact'
        rec = {'date': iso_date, 'group': d['group'], 'stage': stage, 'scores': sc}
        if _is_num(d.get('hours')):
            rec['afterFeedHours'] = d['hours']
        if has_rum:
            rec['chewing'] = cw or 0
            rec['resting'] = rs or 0
        if _is_num(d.get('bolus')):
            rec['chewsPerBolus'] = d['bolus']
        if d.get('comment') not in (None, ''):
            rec['comment'] = str(d['comment'])
        rid = walk_by_key[wk]['id'] if wk in walk_by_key else _import_id('walk', *wk)
        recs.append({'id': rid, 'kind': 'walk', 'data': rec, 'updatedAt': now, 'author': 'импорт из Excel'})
        n_walk += 1
    ev_type_from_ru = {v.lower(): k for k, v in state.EVENT_TYPE_TO_RU.items()}
    seen_ev_keys = set()
    for ev_d in (src.get('events') or []):
        if not isinstance(ev_d, dict) or not ev_d.get('date') or not ev_d.get('title'):
            continue
        iso_date = ev_d['date'].isoformat() if hasattr(ev_d['date'], 'isoformat') else str(ev_d['date'])[:10]
        raw_t = str(ev_d.get('type') or '').strip()
        etype = raw_t if raw_t in state.VALID_EVENT_TYPES else ev_type_from_ru.get(raw_t.lower(), 'pit_layer')
        title_s = str(ev_d['title']).strip()[:200]
        gl = [g.strip() for g in str(ev_d.get('groups') or '').split(',') if g.strip()] if ev_d.get('groups') else []
        gkey = _ev_grp_key(gl)
        raw_ev_id = str(ev_d.get('id') or '').strip()
        ek = (iso_date, etype, title_s, gkey)
        dedup_key = ('id', raw_ev_id) if (raw_ev_id and state.ID_RE.match(raw_ev_id)) else ('k', ek)
        if not title_s or dedup_key in seen_ev_keys:
            continue
        seen_ev_keys.add(dedup_key)
        rec = {'date': iso_date, 'eventType': etype, 'title': title_s}
        if gl:
            rec['groups'] = gl[:100]
        for src_k, dst_k, lim in (('mixer', 'mixer', 200), ('feed', 'feed', 200), ('linked_cause', 'linkedCauseKey', 120), ('note', 'note', 500)):
            sv = str(ev_d.get(src_k) or '').strip()
            if sv:
                rec[dst_k] = sv[:lim]
        if str(ev_d.get('is_fix') or '').strip().lower() in ('да', 'yes', 'true', '1'):
            rec['isFix'] = True
        if raw_ev_id and raw_ev_id in event_by_id:
            rid = raw_ev_id
        elif raw_ev_id and state.ID_RE.match(raw_ev_id):
            rid = raw_ev_id
        elif ek in event_by_key:
            rid = event_by_key[ek]['id']
        elif gkey:
            rid = _import_id('event', iso_date, etype, title_s, ','.join(gkey))
        else:
            rid = _import_id('event', iso_date, etype, title_s)
        recs.append({'id': rid, 'kind': 'event', 'data': rec, 'updatedAt': now, 'author': 'импорт из Excel'})
    if not next((r for r in db.all_records('settings')), None):
        st = {'groups': src.get('groups') or [], 'mixers': [str(x) for x in src.get('mixers') or []],
              'opers': [str(x) for x in src.get('opers') or []]}
        m_vols = src.get('mixer_vols') or {}
        if isinstance(m_vols, dict) and m_vols:
            st['mixerSpecs'] = {str(k): {'volumeM3': round(float(v), 1)} for k, v in m_vols.items() if _is_num(v) and v > 0}
        if src.get('normset'):
            st['activeNorm'] = str(src['normset'])
        own = src.get('own_norms')
        if isinstance(own, (list, tuple)) and len(own) == 8:
            st['normSets'] = {'TMR — свои нормы': [x if isinstance(x, (int, float)) else None for x in own]}
        raw_p = src.get('params') or []
        if raw_p:
            p = {}
            d_arr = []
            for idx, key in enumerate(PARAM_ORDER):
                val = raw_p[idx] if idx < len(raw_p) else None
                if key.startswith('d') and key[1:].isdigit():
                    d_arr.append(val)
                elif isinstance(val, (int, float)):
                    p[key] = val
            if len(d_arr) == 4 and all(isinstance(x, (int, float)) for x in d_arr):
                p['d'] = d_arr
            if p:
                st['p'] = p
        mn = src.get('manure_norms')
        if isinstance(mn, (list, tuple)) and len(mn) == 4 and all(isinstance(x, (int, float)) for x in mn):
            st['m'] = {'topMax': mn[0], 'midMax': mn[1], 'botMin': mn[2], 'starchMax': mn[3]}
        if _is_num(src.get('dm_adj_thr')):
            st['dm'] = {'adjThr': src['dm_adj_thr']}
        if feed_meta:
            st['feeds'] = list(feed_meta.values())
        wn = src.get('walk_norms')
        if isinstance(wn, (list, tuple)) and len(wn) == 8 and all(isinstance(x, (int, float)) for x in wn):
            st['w'] = {
                'rumTarget': wn[0], 'rumMin': wn[1],
                'scoreMin': wn[2], 'scoreMax': wn[3],
                'scoreDryMin': wn[4], 'scoreDryMax': wn[5],
                'spreadThr': wn[6], 'looseMax': wn[7],
            }
        recs.append({'id': 'settings', 'kind': 'settings', 'data': st, 'updatedAt': now, 'author': 'импорт из Excel'})
    db.push(recs, max_records=0)
    print('Загружено: замесов %d, строк потребления %d, промывок %d, замеров СВ %d, обходов %d' % (
        len(order), sum(1 for r in recs if r['kind'] == 'intake'), n_manure, n_dm, n_walk))
