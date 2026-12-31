# -*- coding: utf-8 -*-
"""Конвертация записей БД в книгу Excel (build_journal) и идемпотентный импорт."""
from collections import Counter, defaultdict
from contextlib import closing
import datetime
import hashlib
import json
import os
import re
import shutil
import sqlite3
import sys
import tempfile
import threading
import zipfile
from typing import NamedTuple, Optional
from xml.etree import ElementTree as ET

from srv import backups, db, kepler_fe, merge, state, xlsx_times
from srv.validator import _is_num, milk_dp_value

MARKS = [('grainWhole', 'целое зерно'), ('grainCracked', 'дроблёное зерно'), ('longFiber', 'длинное волокно'),
         ('mucin', 'слизь'), ('gas', 'пузырьки газа')]
DM_TAGS = [('rain', 'после дождя / снега'), ('layer', 'новый слой / срез'),
           ('heating', 'греется край'), ('newPit', 'новая яма / рукав')]
DM_STORAGE_TO_RU = {'bunker': 'Траншея / курган', 'bag': 'Рукав', 'balage': 'Рулоны в плёнке'}
DM_STORAGE_FROM_RU = {v.lower(): k for k, v in DM_STORAGE_TO_RU.items()}

PARAM_ORDER = ['cvTarget', 'cvLimit', 'nMin', 'nRec', 'sortThr', 'pefMin', 'pefMax', 'peMin', 'peMax',
               'wMin', 'wMax', 'topMax', 'dmMin', 'd0', 'd1', 'd2', 'd3', 'refMin', 'refMax']
ALL_EXPORT_SECTIONS = ('tmr', 'forage', 'dm', 'intake', 'walk', 'manure', 'events', 'kepler')
_IMPORT_KINDS = ('session', 'intake', 'manure', 'dm', 'walk', 'event', 'settings')
_EXPORT_KINDS = (*_IMPORT_KINDS, 'shift', 'kepler_day')
_XLSX_BUILD_LOCK = threading.Lock()
SESSION_FIELDS = ('mixer', 'oper', 'dm', 'ndf', 'mixmin', 'loadkg', 'comment')
MIXER_SPECS_SHEET = '_TMR_MixerSpecs'
MIXER_SPECS_MARKER = '_TMR_MixerSpecs_v1'
MIXER_SPECS_COLUMNS = ('mixer', 'maxKg')

DAIRYPLAN_COLUMNS = (
    'Хозяйственная дата', 'Кормовая группа', 'Номер DairyPlan', 'Версия настроек', 'Режим', 'Строка',
    'Дойка', 'Начало по плану', 'Конец по плану', 'Начало по факту', 'Конец по факту', 'Закрытие',
    'Молоко, кг', 'Принято доек', 'Ожидалось доек', 'Состояние', 'Причина', 'Подтверждено голов',
    'Ручной надой, кг/гол', 'DairyPlan, кг/гол', 'Рабочий надой, кг/гол', 'Источник',
    'FE, кг молока/кг СВ', 'Причина отсутствия FE', 'Раздача для FE, кг', 'Потреблено для FE, кг СВ',
    'Вес раздачи для FE',
)
DAIRYPLAN_STATUS = {
    'waiting_mses': 'Ждём сводку', 'waiting_groups': 'Ждём группы', 'overdue': 'Просрочен',
    'missing': 'Пропуск', 'disputed': 'Спор', 'cancelled': 'Отменён', 'accepted': 'Принят', 'stale': 'Вклад снят',
    'heads_unconfirmed': 'Поголовье и охват ведомости не подтверждены', 'shadow': 'Режим сверки',
    'incomplete': 'Неполные сутки', 'coverage': 'Охват не подтверждён', 'sequence_gap': 'Разрыв журнала',
    'unverified': 'Свежесть выгрузки не подтверждена', 'balance': 'Расхождение масс',
    'multiple_mses': 'Несколько закрытий', 'multiple_versions': 'Несколько версий', 'new_evidence': 'Новые данные после решения',
    'archive_only': 'Пришёл архивный отчёт. В автоматический учёт он не входит',
}
DAIRYPLAN_MODE = {'shadow': 'Сверка', 'live': 'Рабочий'}
# Отметки происхождения поголовья: служебное поле книги -> поле ведомости.
_HEADS_MARKS = (('hm', 'headsManual'), ('hs', 'headsSource'), ('hr', 'headsRange'), ('hi', 'headsIncomplete'),
                ('hin', 'headsIncompleteNote'), ('hp', 'headsPartial'), ('hpn', 'headsPartialNote'))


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


def _db_snapshot(con):
    return db.db_id(con), db.db_epoch(con), db.current_rev(con)


def _records_by_kind(con, kinds):
    records = defaultdict(list)
    placeholders = ', '.join('?' for _ in kinds)
    for row in con.execute(f'SELECT * FROM rec WHERE deleted = 0 AND kind IN ({placeholders}) ORDER BY rev', kinds):
        records[row['kind']].append(db.rec_json(row))
    return records


def _manure_row(d):
    """Строка листа «Навоз» или None, если запись в книгу не выгружается."""
    w = d.get('w') or []
    if not d.get('date') or not d.get('group') or len(w) != 3 or any(not _is_num(x) or x < 0 for x in w) or sum(w) <= 0:
        return None
    out = {'date': as_date(d['date']), 'group': d['group'], 'top': w[0], 'mid': w[1], 'bot': w[2]}
    marks = [label for key, label in MARKS if (d.get('marks') or {}).get(key)]
    if marks:
        out['marks'] = ', '.join(marks)
    for k in ('starch', 'cows', 'comment'):
        if d.get(k) not in (None, ''):
            out[k] = d[k]
    return out


def _walk_stage_label(d, gtypes):
    configured = gtypes.get(d['group'])
    recorded = d.get('stage')
    if configured == 'dry':
        configured = 'dry1'
    # Для той же стадии сохраняем старую подпись, чтобы перенос в пустую базу вернул код dry.
    if configured == 'dry1' and recorded == 'dry':
        return state.STAGE_TO_RU['dry']
    stage = configured if configured in state.STAGE_TO_RU else recorded
    return state.STAGE_TO_RU.get(stage, 'Дойные')


def _walk_row(d, gtypes):
    """Строка листа «Обход группы» или None."""
    if not d.get('date') or not d.get('group'):
        return None
    cw = int(round(d['chewing'])) if _is_num(d.get('chewing')) else 0
    rs = int(round(d['resting'])) if _is_num(d.get('resting')) else 0
    has_rum = (_is_num(d.get('chewing')) or _is_num(d.get('resting'))) and (cw + rs > 0)
    sc = d.get('scores') or []
    sc_clean = [int(round(sc[i])) if i < len(sc) and _is_num(sc[i]) else 0 for i in range(5)]
    has_sc = sum(sc_clean) > 0
    if not has_rum and not has_sc:
        return None
    out = {
        'date': as_date(d['date']),
        'group': d['group'],
        'stage': _walk_stage_label(d, gtypes),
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
    return out


def _dm_row(d, feed_years):
    """Строка листа «СВ кормов» или None."""
    if not d.get('date') or not d.get('feed'):
        return None
    method = 'direct' if d.get('method') == 'direct' else 'dry'
    valid_reps = []
    if method == 'dry':
        for rep in d.get('reps') or []:
            t = rep.get('tare') if _is_num(rep.get('tare')) else 0
            w_val, dry_val = rep.get('wet'), rep.get('dry')
            if _is_num(w_val) and _is_num(dry_val) and w_val > t and dry_val > t and dry_val <= w_val:
                valid_reps.append((t, w_val, dry_val, (dry_val - t) / (w_val - t) * 100.0))
        if not valid_reps:
            return None
    else:
        if not (_is_num(d.get('dm')) and 0 < d['dm'] <= 100):
            return None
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
    return out


# Стадия группы по названию: то же, что Core.groupTypeFor, когда тип в настройках не задан.
_STAGE_NAMES = tuple((re.compile(pattern, re.I | re.A if ascii_digits else re.I), stage) for pattern, stage, ascii_digits in (
    (r'новотел|раздой\s*0|fresh', 'fresh', False),
    (r'сух\S*\s*2|поздн\S*\s*сух|предотел|перед\s+от[её]л|транзит|close[\s-]*up|dry\s*2', 'dry2', False),
    (r'(?:^|\D)(?:2\s*[–-]\s*4|3\s*[–-]\s*[456]|4\s*[–-]\s*[56]|5\s*[–-]\s*7)(?:\D|$)|телят', 'heif_3_6', False),
    (r'(?:^|\D)(?:6\s*[–-]\s*(?:8|9|12)|7\s*[–-]\s*[89]|8\s*[–-]\s*9)(?:\D|$)', 'heif_6_9', False),
    (r'(?:^|\D)(?:8\s*[–-]\s*10|9\s*[–-]\s*(?:11|12)|10\s*[–-]\s*(?:11|12))(?:\D|$)', 'heif_9_12', False),
    (r'(?:^|\D)(?:1[2-9]\s*[–-]\s*(?:1[3-9]|2[0-9])|1[2-9]\+|2[0-4]\s*[–-]\s*2[0-9])(?:\D|$)|>\s*12|'
     r'старш\S*\s*(тел|молодн)|т[её]лк\S*\s*1[2-9]|нетел', 'heif_12', False),
    (r'сухост|сух|dry', 'dry1', False),
))
# Пороги остатков по стадиям (Core.intakeRefNormFor): ключи настроек p и значения по умолчанию.
_STAGE_REF = {
    'fresh': ('refFreshMin', 3, 'refFreshMax', 5), 'dry1': ('refDryMin', 0.5, 'refDryMax', 2),
    'dry2': ('refDry2Min', 2, 'refDry2Max', 4), 'heif_3_6': ('refHeif3Min', 2, 'refHeif3Max', 4),
    'heif_6_9': ('refHeif6Min', 1, 'refHeif6Max', 3), 'heif_9_12': ('refHeif9Min', 0.5, 'refHeif9Max', 2),
    'heif_12': ('refHeif12Min', 0.5, 'refHeif12Max', 2),
}


def _group_stage(group, st, recorded=None):
    def known(value):
        value = 'dry1' if value == 'dry' else value
        return value if value == 'lact' or value in _STAGE_REF else None

    explicit = known((st.get('groupTypes') or {}).get(group)) or known(recorded)
    return explicit or next((stage for pattern, stage in _STAGE_NAMES if pattern.search(group)), 'lact')


def _ref_norms(st, intakes, groups):
    """Группы с порогом своей стадии: (группа, стадия, мин, макс). Остальные оцениваются по общему порогу."""
    recorded = {}
    for d in sorted(intakes, key=lambda d: d.get('date') or ''):
        if d.get('group') and d.get('stage'):
            recorded[d['group']] = d['stage']
    p = st.get('p') or {}
    out = []
    for group in groups:
        stage = _group_stage(str(group), st, recorded.get(group))
        if stage in _STAGE_REF:
            low, low_default, high, high_default = _STAGE_REF[stage]
            out.append((group, state.STAGE_TO_RU[stage],
                        p[low] if _is_num(p.get(low)) else low_default,
                        p[high] if _is_num(p.get(high)) else high_default))
    return out


def _milk_dp(value):
    """Перенесённый из DairyPlan надой {kg, heads}: кг всей группы и головы, на которые он рассчитан."""
    if not isinstance(value, dict) or set(value) != {'kg', 'heads'}:
        return None
    return value if milk_dp_value(value['kg'], value['heads']) is not None else None


def _milk_dp_bound(row, dp):
    """Исходные килограммы годятся, только пока голов и кг/гол столько же, сколько при переносе."""
    return bool(dp) and row.get('heads') == dp['heads'] and row.get('milk') == milk_dp_value(dp['kg'], dp['heads'])


def export_source(filters=None, *, records=None, database=None):
    """Перевести записи приложения в структуру, из которой build_journal собирает книгу."""
    import build_journal as bj
    if records is None:
        with db.db_tx() as con:
            database = db.db_id(con)
            records = _records_by_kind(con, _EXPORT_KINDS)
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

    st = next((r['data'] for r in records['settings']), None)
    feed_years = {}
    if st:
        for f in st.get('feeds') or []:
            if isinstance(f, dict) and f.get('name') and f.get('crop') != 'Готовый TMR' and _is_num(f.get('harvestYear')):
                feed_years[str(f['name'])] = int(round(f['harvestYear']))

    sessions = sorted(records['session'], key=lambda r: (r['data'].get('date') or '',
                                                        r['data'].get('createdAt') or '', r['id']))
    journal, row = {}, bj.J0
    session_counts = {}
    if 'tmr' in sections or 'forage' in sections:
        for record in sessions:
            s = record['data']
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
            session_key = (sdate, s['group'], load_no, s_kind)
            token = xlsx_times.session_key(database, record['id'])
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
                    session_counts[session_key] = session_counts.get(session_key, 0) + 1
                    for k in SESSION_FIELDS:
                        if s.get(k) not in (None, ''):
                            d[k] = s[k]
                    first = False
                d['_session'] = session_counts[session_key]
                d['_session_key'] = token
                xlsx_times.copy_created(s, d)
                journal[row] = d
                row += 1
    if row - bj.J0 > bj.N_ROWS:
        raise state.HttpError('В истории %d проб, а книга Excel вмещает %d.' % (row - bj.J0, bj.N_ROWS), 422)
    count = sum(session_counts.values())
    if count > bj.N_SESS:
        raise state.HttpError('В истории %d замесов, а книга Excel вмещает %d.' % (count, bj.N_SESS), 422)
    intake, row = {}, bj.I0
    if 'intake' in sections:
        for d in sorted((r['data'] for r in records['intake']), key=lambda d: (d.get('date') or '', d.get('group') or '')):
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
            if d.get('fedManual') and not d.get('fedEstimated') and _is_num(d.get('fed')) and d['fed'] > 0:
                meta['fm'] = 1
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
            if _is_num(d.get('milk')) and 0 < d['milk'] <= 120:
                dp = _milk_dp(d.get('milkDp'))
                if d.get('milkDp') is None:
                    meta['mlk'] = d['milk']
                elif _milk_dp_bound(d, dp):
                    # Разошедшуюся пару не выдаём даже за ручной надой: сервер такие записи не принимает.
                    meta['mlk'], meta['mdp'] = d['milk'], dp
            if tag_note:
                meta['tn'] = tag_note
            if meta:
                out['meta'] = json.dumps(meta, ensure_ascii=False, separators=(',', ':'))
            xlsx_times.copy_created(d, out)
            intake[row] = out
            row += 1
    if row - bj.I0 > bj.N_INT:
        raise state.HttpError('Строк потребления %d, а книга Excel вмещает %d.' % (row - bj.I0, bj.N_INT), 422)
    def keyed(record, out):
        xlsx_times.copy_created(record['data'], out)
        if database:
            out['_record_key'] = xlsx_times.session_key(database, record['id'])
        return out

    def by_date(kind, name):
        for record in sorted(records[kind], key=lambda r: (r['data'].get('date') or '', r['data'].get(name) or '')):
            d = record['data']
            if d.get('date') and d.get(name) and in_date(d['date']):
                yield record, d

    manure, row = {}, bj.M0
    if 'manure' in sections:
        for record, d in by_date('manure', 'group'):
            out = in_group(d.get('group')) and _manure_row(d)
            if out:
                manure[row] = keyed(record, out)
                row += 1
    if row - bj.M0 > bj.N_MAN:
        raise state.HttpError('Промывок %d, а книга Excel вмещает %d.' % (row - bj.M0, bj.N_MAN), 422)
    dm_rows, row = {}, bj.DM0
    if 'dm' in sections:
        for record, d in by_date('dm', 'feed'):
            if d.get('crop') == 'Готовый TMR' and not in_group(_dm_tmr_group(d)):
                continue
            out = _dm_row(d, feed_years)
            if out:
                dm_rows[row] = keyed(record, out)
                row += 1
    if row - bj.DM0 > bj.N_DM:
        raise state.HttpError('Замеров СВ %d, а книга Excel вмещает %d.' % (row - bj.DM0, bj.N_DM), 422)
    walk_rows, row = {}, bj.W0
    gtypes_map = (st.get('groupTypes') or {}) if st else {}
    if 'walk' in sections:
        for record, d in by_date('walk', 'group'):
            out = in_group(d.get('group')) and _walk_row(d, gtypes_map)
            if out:
                walk_rows[row] = keyed(record, out)
                row += 1
    if row - bj.W0 > bj.N_WALK:
        raise state.HttpError('Обходов %d, а книга Excel вмещает %d.' % (row - bj.W0, bj.N_WALK), 422)

    events_out = []
    if 'events' in sections:
        for r_ev in sorted(records['event'], key=lambda r: ((r.get('data') or {}).get('date') or '', (r.get('data') or {}).get('title') or '')):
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
            xlsx_times.copy_created(d, events_out[-1])

    kepler_out = []
    if 'kepler' in sections:
        # Механизатор из графика смен важнее того, что записано в замесе.
        aliases = {}
        for r_st in records['settings']:
            aliases = (r_st.get('data') or {}).get('mixerAliases') or {}
        crew_by_key = {}
        for r_sh in records['shift']:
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

        for d in sorted((r['data'] for r in records['kepler_day']), key=lambda d: (d.get('date') or '')):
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
            m_max_kg = {}
            for mn, mv in mspecs.items():
                v = mv.get('volumeM3') if isinstance(mv, dict) else mv
                if _is_num(v) and 0 < v <= 200:
                    m_vols[str(mn)] = round(float(v), 1)
                mx = mv.get('maxKg') if isinstance(mv, dict) else None
                if _is_num(mx) and 0 < mx <= 100000:
                    m_max_kg[str(mn)] = int(mx) if float(mx).is_integer() else float(mx)
            if m_vols:
                src['mixer_vols'] = m_vols
            if m_max_kg:
                src['mixer_max_kg'] = m_max_kg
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
    if st:
        src['ref_norms'] = _ref_norms(st, (r['data'] for r in records['intake']), all_g)
    return src


def _dairyplan_fe(row, milk, heads, automatic, delivery):
    """Молоко и потреблённое СВ должны покрывать одних животных за те же сутки."""
    if not row:
        return None, 'Нет однозначной строки ведомости', None, None
    h, fed, dm, ref, refdm = (row.get(k) for k in ('heads', 'fed', 'dm', 'ref', 'refdm'))
    span = row.get('headsRange')
    if (not _is_num(h) or not 1 <= h <= 1000000 or h % 1 or row.get('headsIncomplete') or row.get('headsPartial') or
            row.get('headsSource') == 'current' or (isinstance(span, list) and len(span) == 2 and span[0] != span[1]) or
            (automatic and heads != h)):
        return None, 'Охват молока и корма не подтверждён', None, None
    corrected, reason = delivery
    if reason:
        return None, reason, None, None
    if corrected is not None:
        fed = corrected
    elif row.get('fedEstimated'):
        return None, 'Вес раздачи группы оценочный', None, None
    if (row.get('refNone') or row.get('noFeed') or not all(_is_num(x) for x in (fed, dm, ref)) or
            fed <= 0 or not 0 < dm <= 100 or not 0 <= ref <= fed or
            (refdm is not None and (not _is_num(refdm) or not 0 < refdm <= 100))):
        reason = 'После поправки Kepler потребление СВ не подтверждено' if corrected is not None else 'Нет положительного потребления СВ'
        return None, reason, None, None
    consumed = (fed * dm - ref * (dm if refdm is None else refdm)) / 100
    return (milk / consumed, None, fed, consumed) if consumed > 0 else (None, 'Нет положительного потребления СВ', None, None)


class _SnapshotChanged(state.HttpError):
    def __init__(self):
        super().__init__('Данные или хозяйственные сутки изменились при подготовке Excel. Повторите экспорт.', 409)


def _dairyplan_wanted(filters):
    sections = filters.get('sections')
    return sections is None or any(str(section).strip() == 'intake' for section in sections)


def _dairyplan_reader(con, moment):
    """Тот же ответ, что у dairyplan.days, из уже открытого чтения.

    Просрочка, потеря связи и откат учитываются только в памяти: выгрузка не продвигает
    календарь и не меняет ревизию. Состояние сохранят монитор и обычные запросы.
    """
    from srv import dairyplan_projection as view, dairyplan_store as store

    class ReportJournal(store.Journal):
        def __init__(self):
            self.con, self.now = con, moment
            self.did, self.epoch = db.db_id(con), db.db_epoch(con)
            self.rev, self.dirty = db.get_server_seq(con), False
            self.configs = [json.loads(row[0]) for row in con.execute('SELECT body FROM dp_config ORDER BY version')]
            self.names = {row[0]: row[1] for row in con.execute('SELECT gid,name FROM dp_group')}
            self.has_directory = bool(self.configs and store.directory(con) is not None)
            row = con.execute('SELECT body FROM dp_runtime').fetchone()
            self.rt = json.loads(row[0]) if row else store.initial()
            if row and store._read_marker(strict=True) != [self.did, self.epoch, self.rt['stamp']]:
                store.halt(self.rt, 'rollback')

        def touch(self):
            pass

        def log(self, kind, data, day=None, slot=None):
            pass

        def store_slot(self, day, slot, result):
            pass

        def pause(self, reason):
            store.halt(self.rt, reason)

    # Метку DairyPlan пишут только под state.LOCK: читаем её вместе с первым чтением dp_runtime.
    journal = ReportJournal()
    view.tick(journal)
    return lambda date_from=None, date_to=None: view.days(journal, date_from, date_to)


def _dairyplan_snapshot(filters, *, expected=None, read=None):
    # Лист DairyPlan использует только чтение проекции и не входит в read_source журнала.
    if not _dairyplan_wanted(filters):
        return None
    from srv import dairyplan, dairyplan_rules
    read = read or dairyplan.days
    try:
        current = read()
        identity = ('dbId', 'epoch', 'rev')
        if expected is not None and tuple(current[k] for k in identity) != expected:
            raise _SnapshotChanged()
        if current.get('mode') not in DAIRYPLAN_MODE or not current.get('configs'):
            return None
        cfg = current['config']
        captured_at = dairyplan.now()
        today = as_date(dairyplan_rules.farm_day(captured_at, cfg))
        zone = dairyplan_rules.instant('2000-01-01T00:00:00' + cfg['offset'], cfg).tzinfo
        calendar_day = captured_at.astimezone(zone).date()
        first = as_date(str(filters.get('date_from') or '').strip() or current['configs'][0]['from'])
        last_filter = str(filters.get('date_to') or '').strip()
        last = as_date(last_filter) if last_filter else today
        def same_snapshot(part):
            return all(part.get(k) == current.get(k) for k in (
                *identity, 'mode', 'fresh', 'paused', 'reason', 'configs', 'historyUnavailable',
                'observedThrough', 'highSeq', 'contiguousSeq'))
        projected = []
        while first <= last:
            end = first + datetime.timedelta(days=min(365, (last - first).days))
            part = read(first.isoformat(), end.isoformat())
            if not same_snapshot(part):
                raise _SnapshotChanged()
            projected.extend(part['days'])
            if end == last:
                break
            first = end + datetime.timedelta(days=1)
        final = read()
        finished_at = dairyplan.now()
        if (not same_snapshot(final) or dairyplan_rules.farm_day(finished_at, cfg) != today.isoformat() or
                finished_at.astimezone(zone).date() != calendar_day):
            raise _SnapshotChanged()
        return current, projected, calendar_day.isoformat()
    except sqlite3.Error as exc:
        raise state.HttpError('Не удалось прочитать данные DairyPlan для Excel. Повторите экспорт.', 503) from exc

def _dairyplan_report(filters, *, expected=None, records=None):
    return _dairyplan_rows(filters, _dairyplan_snapshot(filters, expected=expected), records)


def _dairyplan_rows(filters, snapshot, records):
    if snapshot is None or not snapshot[1]:
        return []
    current, projected, calendar_day = snapshot
    intake = {}
    intakes = records['intake'] if records is not None else db.all_records('intake')
    for r in intakes:
        d = r['data']
        key = (d.get('date'), d.get('group'))
        intake[key] = None if key in intake else r
    weights = {}
    if records is not None and records.get('kepler_day'):
        settings = next((r['data'] for r in records.get('settings', ())), {})
        weights = kepler_fe.delivery_weights((r['data'] for r in records['kepler_day']),
                                             {key: r['data'] for key, r in intake.items() if r},
                                             settings, calendar_day)
    allowed = {str(g) for g in filters.get('groups') or [] if str(g).strip()}
    configs = {c['version']: {s['id']: s for s in c['slots']} for c in current['configs']}
    live = (current['mode'] == 'live' and current['fresh'] and not current['paused'] and
            not current.get('reason') and not current.get('historyUnavailable'))
    rows = []
    for d in projected:
        if filters.get('filter_groups') and d['group'] not in allowed:
            continue
        prefix = (d['date'], d['group'], d['groupNum'], d['configVersion'], DAIRYPLAN_MODE[current['mode']])
        status = 'Полные сутки' if d['complete'] else 'Неполные сутки'
        sessions = d.get('sessions') or []
        accepted = [s for s in sessions if s['status'] == 'accepted' and _is_num(s.get('kg'))]
        kg = d.get('kg') if accepted else None
        manual = d.get('manualMilk')
        manual = manual if _is_num(manual) and 0 < manual <= 120 else None
        auto = d.get('autoMilk')
        key = (d['date'], d['group'])
        record = intake.get(key) or {}
        ration = record.get('data') or {}
        verified_ration = ('intakeId' not in d or (d['intakeId'], d.get('intakeRev')) ==
                           (record.get('id'), record.get('rev')))
        if not (live and d['complete'] and _is_num(kg) and kg >= 0 and _is_num(auto) and auto >= 0 and
                verified_ration and d.get('heads') and d['heads'] == ration.get('heads')):
            auto = None
        milk = manual if manual is not None else auto
        src = 'Вручную' if manual is not None else ('DairyPlan' if auto is not None else None)
        total, stale = kg if auto is not None else None, False
        if manual is not None:
            total = manual * ration['heads'] if _is_num(ration.get('heads')) else None
            if ration.get('milkDp') is not None:
                dp = _milk_dp(ration['milkDp'])
                stale = not (ration.get('milk') == manual and _milk_dp_bound(ration, dp))
                total = None if stale else dp['kg']
                # Столбец «Молоко, кг» принадлежит журналу доек: перенесённое ставим, только когда журнал пуст.
                if kg is None:
                    kg = total
        delivery = weights.get(key, (None, None))
        fe, why, fed, consumed = (None, None, None, None)
        if stale:
            why = 'Поголовье или надой изменены после переноса из DairyPlan'
        elif milk is not None:
            fe, why, fed, consumed = _dairyplan_fe(ration, total, d.get('heads'), src == 'DairyPlan', delivery)
        basis = None
        if fed is not None:
            entered = ration.get('fed')
            if delivery[0] is None:
                basis = 'Исходный из ведомости'
            elif _is_num(entered) and abs(entered - delivery[0]) <= 1e-6:
                basis = 'Из ведомости, подтверждён сверкой с Kepler'
            else:
                basis = 'Исправлен по загрузке Kepler'

        reason = DAIRYPLAN_STATUS.get(d.get('reason'), d.get('reason'))
        rows.append(prefix + ('Сутки', None, None, None, None, None, None, kg, d['accepted'], d['expected'], status, reason,
                              d.get('heads'), manual, auto, milk, src, fe, why, fed, consumed, basis))
        for session in sessions:
            slot = configs.get(d['configVersion'], {}).get(session['slot'], {})
            rows.append(prefix + ('Дойка', session['slot'], slot.get('start'), slot.get('end'), session.get('start'),
                                  session.get('end'), session.get('checked'), session.get('kg') if session['status'] == 'accepted' else None,
                                  None, None, DAIRYPLAN_STATUS.get(session['status'], session['status']),
                                  DAIRYPLAN_STATUS.get(session.get('reason'), session.get('reason'))))
    return rows


class _ExtraSheet(NamedTuple):
    title: str
    columns: tuple
    rows: list
    hidden: bool = False
    marker: Optional[str] = None


def _dairyplan_sheet(rows):
    display_rows = [(*row[:22], round(row[22], 2), *row[23:])
                    if len(row) > 22 and _is_num(row[22]) else row for row in rows]
    return _ExtraSheet('DairyPlan', DAIRYPLAN_COLUMNS, display_rows)


def _with_dairyplan_sheet(path, rows):
    return _append_sheets(path, [_dairyplan_sheet(rows)])


def _append_sheet(path, title, columns, rows, *, hidden=False, marker=None):
    return _append_sheets(path, [_ExtraSheet(title, columns, rows, hidden, marker)])


def _append_sheets(path, extra_sheets):
    """Добавить листы за один проход, сохранив формулы, графики и кэш существующей книги."""
    import xlsxwriter
    main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
    rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
    pkg = 'http://schemas.openxmlformats.org/package/2006/relationships'
    types = 'http://schemas.openxmlformats.org/package/2006/content-types'
    props = 'http://schemas.openxmlformats.org/officeDocument/2006/extended-properties'
    vt = 'http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes'
    for spec in extra_sheets:
        if len(spec.rows) >= 1048576:
            raise state.HttpError(f'Лист {spec.title} не помещается в Excel. Выберите меньший период.', 422)
    with tempfile.TemporaryDirectory(prefix='tmr-xlsx-') as tmp:
        sheet_path = os.path.join(tmp, 'projection.xlsx')
        with xlsxwriter.Workbook(sheet_path, {'constant_memory': True, 'tmpdir': tmp,
                                             'strings_to_formulas': False, 'strings_to_urls': False}) as wb:
            for title, columns, rows, hidden, _ in extra_sheets:
                sheet = wb.add_worksheet(title)
                if not hidden:
                    sheet.activate()
                sheet.write_row(0, 0, columns)
                for i, row in enumerate(rows, 1):
                    sheet.write_row(i, 0, row)
                sheet.freeze_panes(1, 2)
                sheet.set_column(0, len(columns) - 1, 22)
                sheet.autofilter(0, 0, len(rows), len(columns) - 1)
                sheet.protect()
            if all(spec.hidden for spec in extra_sheets):
                # Отметка выбранной вкладки останется на листе, который не переносим.
                wb.add_worksheet().activate()
        combined = os.path.join(tmp, 'combined.xlsx')
        wb_xml, rel_xml, ct_xml, app_xml = 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', '[Content_Types].xml', 'docProps/app.xml'
        with zipfile.ZipFile(path) as base, zipfile.ZipFile(sheet_path) as projection, zipfile.ZipFile(combined, 'w', zipfile.ZIP_DEFLATED) as out:
            book, links, content, properties = (ET.fromstring(base.read(name)) for name in (wb_xml, rel_xml, ct_xml, app_xml))
            sheets = book.find('{%s}sheets' % main)
            last_sheet_id = max(int(s.attrib['sheetId']) for s in sheets)
            names = book.find('{%s}definedNames' % main)
            targets = []
            for index, (title, columns, _, hidden, marker) in enumerate(extra_sheets, 1):
                sheet_id = str(last_sheet_id + index)
                rid = 'rId' + title
                target = 'worksheets/' + title.lower() + '.xml'
                targets.append('xl/' + target)
                entry = ET.SubElement(sheets, '{%s}sheet' % main,
                                      {'name': title, 'sheetId': sheet_id, '{%s}id' % rel: rid})
                if hidden:
                    entry.set('state', 'veryHidden')
                    # Даже при удалении листа отличаем неполную выгрузку от прежней книги.
                    marker = marker or (xlsx_times.SESSION_MARKER if columns == xlsx_times.SESSION_COLUMNS
                                        else xlsx_times.MARKER)
                    ET.SubElement(names, '{%s}definedName' % main, name=marker).text = '1'
                ET.SubElement(links, '{%s}Relationship' % pkg, Id=rid, Type=rel + '/worksheet', Target=target)
                ET.SubElement(content, '{%s}Override' % types, PartName='/xl/' + target,
                              ContentType='application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml')
            pairs = properties.find('{%s}HeadingPairs/{%s}vector' % (props, vt))
            titles = properties.find('{%s}TitlesOfParts/{%s}vector' % (props, vt))
            if pairs is not None and titles is not None:
                entries = list(pairs)
                for i in range(0, len(entries) - 1, 2):
                    label, count = entries[i].find('{%s}lpstr' % vt), entries[i + 1].find('{%s}i4' % vt)
                    if label is not None and label.text == 'Worksheets' and count is not None:
                        sheet_count = int(count.text)
                        for index, spec in enumerate(extra_sheets, sheet_count):
                            name = ET.Element('{%s}lpstr' % vt)
                            name.text = spec.title
                            titles.insert(index, name)
                        count.text = str(sheet_count + len(extra_sheets))
                        titles.set('size', str(len(titles)))
                        break
            changed = dict(zip((wb_xml, rel_xml, ct_xml, app_xml), (book, links, content, properties)))
            for name in base.namelist():
                if name in changed:
                    out.writestr(name, ET.tostring(changed[name], encoding='utf-8', xml_declaration=True))
                else:
                    with base.open(name) as src, out.open(name, 'w') as dest:
                        shutil.copyfileobj(src, dest)
            for index, target in enumerate(targets, 1):
                with projection.open(f'xl/worksheets/sheet{index}.xml') as src, out.open(target, 'w') as dest:
                    shutil.copyfileobj(src, dest)
        with open(combined, 'rb') as f:
            return f.read()


def _capture(filters):
    """Записи и проекция DairyPlan из одной читающей транзакции: все листы книги одной ревизии.

    Писатели в WAL не ждут, в базу ничего не пишется. Повтор нужен только при смене суток.
    """
    from srv import dairyplan
    wanted = _dairyplan_wanted(filters)
    for attempt in range(3):
        try:
            with db.db_tx() as con:
                read = None
                with state.LOCK:
                    snapshot = _db_snapshot(con)
                    con.execute('PRAGMA query_only = ON')
                    if wanted:
                        read = _dairyplan_reader(con, dairyplan.now())
                records = _records_by_kind(con, _EXPORT_KINDS)
                projection = _dairyplan_snapshot(filters, expected=snapshot, read=read)
            return snapshot, records, projection
        except _SnapshotChanged:
            if attempt == 2:
                raise
        except sqlite3.Error as exc:
            raise state.HttpError('Не удалось прочитать данные для Excel. Повторите экспорт.'
                                  if not wanted else 'Не удалось прочитать данные DairyPlan для Excel. Повторите экспорт.',
                                  503) from exc


def _needs_keys(src, records):
    """Есть ли строки, которые прежняя версия по дате и названию приняла бы за одну и ту же запись."""
    for kind, name in (('manure', 'group'), ('walk', 'group'), ('dm', 'feed')):
        counts = Counter((r['data'].get('date'), str(r['data'].get(name) or '').strip()) for r in records[kind])
        if any(counts[row['date'].isoformat(), str(row[name]).strip()] > 1 for row in src[kind].values()):
            return True
    return False


def export_xlsx(filters=None):
    import build_journal as bj
    with _XLSX_BUILD_LOCK:
        with state.EXPORT_LOCK:
            snapshot, records, dairyplan_snapshot = _capture(filters or {})
        dairyplan_rows = _dairyplan_rows(filters or {}, dairyplan_snapshot, records)
        src = export_source(filters, database=snapshot[0], records=records)
        keys = xlsx_times.key_rows(src)
        required = _needs_keys(src, records)
        columns = xlsx_times.SESSION_COLUMNS if src['journal'] or required else xlsx_times.COLUMNS
        times = xlsx_times.export_rows(src, columns, required=required)
        marker = (xlsx_times.KEYED_MARKER if required else
                  xlsx_times.SESSION_MARKER if columns == xlsx_times.SESSION_COLUMNS else xlsx_times.MARKER)
        fd, path = tempfile.mkstemp(suffix='.xlsx')
        os.close(fd)
        try:
            bj.build(path, False, src)
            extra_sheets = []
            if times:
                extra_sheets.append(_ExtraSheet(xlsx_times.SHEET, columns, times, hidden=True, marker=marker))
            if keys:
                extra_sheets.append(_ExtraSheet(xlsx_times.KEY_SHEET, xlsx_times.KEY_COLUMNS, keys,
                                                hidden=True, marker=xlsx_times.KEY_MARKER))
            max_kg_rows = sorted((src.get('mixer_max_kg') or {}).items())
            if max_kg_rows:
                extra_sheets.append(_ExtraSheet(MIXER_SPECS_SHEET, MIXER_SPECS_COLUMNS, max_kg_rows,
                                                hidden=True, marker=MIXER_SPECS_MARKER))
            if dairyplan_rows:
                extra_sheets.append(_dairyplan_sheet(dairyplan_rows))
            if extra_sheets:
                return _append_sheets(path, extra_sheets)
            with open(path, 'rb') as f:
                return f.read()
        finally:
            if os.path.exists(path):
                os.remove(path)


def _import_id(prefix, *parts):
    raw = '|'.join([prefix] + [str(p) for p in parts])
    return hashlib.sha256(raw.encode('utf-8')).hexdigest()[:32]


_FED_TOL = 0.05 + 1e-9


def _parse_intake_meta(raw, row):
    if raw in (None, ''):
        return {}
    if not isinstance(raw, str):
        _refuse('Потребление', [row], 'повреждены служебные поля ведомости')
    text = raw.strip()
    if not text:
        return {}
    try:
        parsed = json.loads(text, object_pairs_hook=_unique_intake_fields)
    except ValueError:
        _refuse('Потребление', [row], 'повреждены служебные поля ведомости')
    if not isinstance(parsed, dict):
        _refuse('Потребление', [row], 'повреждены служебные поля ведомости')
    return parsed


def _unique_intake_fields(pairs):
    data = dict(pairs)
    if len(data) != len(pairs):
        raise ValueError('Повтор поля ведомости.')
    return data


def _intake_milk(row_no, row, meta, prev, heads_as_exported):
    """Ручной надой строки книги вместе с его привязкой к килограммам DairyPlan.

    heads_as_exported: поголовье в книге то же, что при выгрузке (подтверждено контрольным eh).
    """
    import build_journal as bj
    automatic = 'autoMilk' in meta or any(str(meta.get(key) or '').strip().casefold() == 'dairyplan'
                                          for key in ('source', 'milkSource'))
    mlk = None if automatic else meta.get('mlk')
    clear = not automatic and type(meta.get('mlkClear')) is int and meta['mlkClear'] == 1
    if clear and 'mlk' in meta:
        raise state.HttpError(f'Противоречивый ручной надой на листе «Потребление», строка {row_no}.', 422)
    mlk = mlk if _is_num(mlk) and 0 < mlk <= 120 else None
    heads = row.get('heads')
    shown = '%g' % heads if _is_num(heads) else 'не указано'

    def unlink():
        # Только явный null снимает привязку: без него сервер вернул бы прежнюю при том же числе кг/гол.
        if prev.get('milkDp') is not None:
            row['milkDp'] = None

    if not automatic and 'mdp' in meta:
        dp = _milk_dp(meta['mdp'])
        if not dp or mlk is None and not clear:
            _refuse(bj.SH_P, [row_no], 'повреждены служебные поля надоя DairyPlan (mdp)')
        if clear:
            unlink()
            return
        row['milk'] = mlk
        if mlk != milk_dp_value(dp['kg'], dp['heads']):
            unlink()  # Иной mlk — явный ручной надой: прежняя привязка к нему не относится.
            return
        if heads != dp['heads']:
            _refuse(bj.SH_P, [row_no], 'надой перенесён из DairyPlan (%g кг на %d гол.), а поголовье в строке — %s. '
                    'Пересчитывать надой без подтверждения нельзя: верните в книге прежнее поголовье, '
                    'а изменение внесите в программе' % (dp['kg'], dp['heads'], shown))
        row['milkDp'] = dp
        return

    kept = prev.get('milk')
    kept = kept if _is_num(kept) and 0 < kept <= 120 else None
    linked = prev.get('milkDp') if kept is not None else None
    if clear:
        unlink()
        return
    if mlk is not None and (linked is None or mlk != kept):
        row['milk'] = mlk
        unlink()
        return
    if kept is None:
        return
    # Дальше надой базы с привязкой: в книге его нет или в ней то же число без килограммов.
    if linked is not None and heads != prev.get('heads'):
        if mlk is not None and heads_as_exported:
            # Книгу не правили: её головы и кг/гол — собственные ручные значения того времени.
            row['milk'] = mlk
            unlink()
            return
        was = prev.get('heads')
        _refuse(bj.SH_P, [row_no], 'в базе надой перенесён из DairyPlan при поголовье %s, а в строке книги — %s. '
                'Связать эти числа без пересчёта нельзя: сначала в программе приведите поголовье в соответствие '
                'или очистите надой' % ('%g' % was if _is_num(was) else 'не указано', shown))
    row['milk'] = kept
    if linked is not None:
        row['milkDp'] = linked


def check_intake_duplicates(src):
    rows = {}
    for index, data in sorted(src['intake'].items()):
        date, group = data.get('date'), data.get('group')
        if not date or not group:
            continue
        key = date, group
        if key in rows:
            previous, old = rows[key]
            old_meta = _parse_intake_meta(old.get('meta'), previous)
            cur_meta = _parse_intake_meta(data.get('meta'), index)
            if dict(old, meta=old_meta) != dict(data, meta=cur_meta):
                raise state.HttpError(f'Расходятся строки {previous} и {index} листа «Потребление» '
                                      f'за {date}, группа «{group}».', 422)
        else:
            rows[key] = index, data


def _read_mixer_specs(book, src):
    has_sheet = MIXER_SPECS_SHEET in book.sheetnames
    has_marker = MIXER_SPECS_MARKER in book.defined_names
    if not has_sheet and not has_marker:
        return
    if (not has_sheet or not has_marker
            or book.defined_names[MIXER_SPECS_MARKER].attr_text != '1'):
        raise state.HttpError('Повреждён служебный лист параметров миксеров (_TMR_MixerSpecs). '
                              'Повторите экспорт из исходной базы. Ничего не загружено.', 422)
    sheet = book[MIXER_SPECS_SHEET]
    if sheet.sheet_state != 'veryHidden' or sheet.max_column != len(MIXER_SPECS_COLUMNS):
        raise state.HttpError('Повреждён служебный лист параметров миксеров (_TMR_MixerSpecs). '
                              'Повторите экспорт из исходной базы. Ничего не загружено.', 422)
    sheet.reset_dimensions()
    rows = sheet.iter_rows(values_only=True)
    if next(rows, None) != MIXER_SPECS_COLUMNS:
        raise state.HttpError('Повреждён служебный лист параметров миксеров (_TMR_MixerSpecs). '
                              'Повторите экспорт из исходной базы. Ничего не загружено.', 422)
    max_kg = {}
    for idx, line in enumerate(rows, 2):
        if len(line) != 2 or not isinstance(line[0], str) or not line[0].strip():
            raise state.HttpError(f'Некорректная строка {idx} на листе параметров миксеров '
                                  f'({MIXER_SPECS_SHEET}). Ничего не загружено.', 422)
        name, val = line[0].strip(), line[1]
        if name in max_kg or not _is_num(val) or not 0 < val <= 100000:
            raise state.HttpError(f'Некорректное значение maxKg в строке {idx} на листе '
                                  f'параметров миксеров ({MIXER_SPECS_SHEET}). Ничего не загружено.', 422)
        max_kg[name] = int(val) if float(val).is_integer() else float(val)
    if max_kg:
        src['mixer_max_kg'] = max_kg


def import_book(path, force=False):
    import build_journal as bj
    try:
        src = bj.read_source(path)
        check_intake_duplicates(src)
        if hasattr(path, 'read') or os.path.isfile(path):
            import openpyxl
            with closing(openpyxl.load_workbook(path, read_only=True, keep_links=False)) as book:
                xlsx_times.read_book(book, src)
                _read_mixer_specs(book, src)
    except ModuleNotFoundError as e:
        if 'openpyxl' in str(e):
            sys.exit('Для импорта из Excel нужен модуль openpyxl.')
        raise
    with db.db_tx() as con:
        snapshot = _db_snapshot(con)
        existing = _records_by_kind(con, _IMPORT_KINDS)
        # Действующие настройки сохраняются даже при импорте с --force.
        if not force and any(kind != 'settings' for kind in existing):
            sys.exit('В базе уже есть действующие записи. Для импорта в эту базу добавьте --force.')
        versions = []
        # Замер из корзины тоже «свой»: по ключу книга находит именно его, а не занимает чужое место.
        for row in con.execute("SELECT * FROM rec WHERE kind IN ('manure', 'walk', 'dm') AND deleted ORDER BY rev"):
            existing[row['kind']].append(db.rec_json(row))
        if src['journal']:
            existing['session'].extend(db.rec_json(row) for row in con.execute(
                "SELECT * FROM rec WHERE kind = 'session' AND deleted ORDER BY rev"))
            versions = [(row['id'], json.loads(row['data'])) for row in con.execute(
                "SELECT h.id, h.data FROM history h JOIN rec r ON r.id = h.id "
                "WHERE r.kind = 'session' AND coalesce(h.deleted, 0) = 0")]
        occupied = {row['id']: (row['kind'], row['rev']) for row in con.execute('SELECT id, kind, rev FROM rec')}
        has_history = con.execute('SELECT 1 FROM history LIMIT 1').fetchone() is not None
    settings = next((r['data'] for r in existing['settings']), {})
    recs = book_records(src, existing['session'], existing['intake'], existing['manure'], existing['dm'],
                        existing['walk'], existing['event'], include_settings=not existing['settings'],
                        database=snapshot[0], session_versions=versions, walk_group_types=settings.get('groupTypes'))
    for record in recs:
        found = occupied.get(record['id'])
        if found is not None:
            if found[0] != record['kind']:
                raise state.HttpError('Идентификатор импорта занят записью другого типа.', 422)
            record['baseRev'] = found[1]
        # Повтор этого импорта проверяется по данным и ревизии, а не по секунде запуска.
        del record['updatedAt']

    def prepare(con):
        if _db_snapshot(con) != snapshot:
            raise state.HttpError('База изменилась во время чтения книги. Повторите импорт.', 409)
        if (occupied or has_history) and not backups.backup_db(prefix='tmr-preimport', force=True):
            raise RuntimeError('Не удалось создать предохранительную копию.')

    db.push(recs, max_records=0, prepare_import=prepare)
    counts = tuple(sum(r['kind'] == kind for r in recs) for kind in ('session', 'intake', 'manure', 'dm', 'walk'))
    print('Загружено: замесов %d, строк потребления %d, промывок %d, замеров СВ %d, обходов %d' % counts)


def _session_base(data):
    return (data.get('date') or '', data.get('group') or '', int(data.get('loadNo') or 1), data.get('kind') or 'TMR')


def _session_samples(data):
    def cell(value):
        return format(value or 0, '.16G') if _is_num(value) else value

    return tuple(('ref' if sample.get('type') == 'ref' else 'fresh',
                  tuple(cell(w) for w in sample.get('w') or []),
                  *(cell(sample.get(k)) for k in ('point', 'hours', 'refpct')))
                 for sample in data.get('samples') or [])


def _session_matches(incoming, other, *, allow_missing_time=False):
    stamp, other_stamp = incoming.get('createdAt') or '', other.get('createdAt') or ''
    return (_session_base(incoming) == _session_base(other)
            and (stamp == other_stamp or (allow_missing_time and not stamp))
            and _session_samples(incoming) == _session_samples(other))


def _session_fields_match(incoming, other):
    for field in SESSION_FIELDS:
        a, b = incoming.get(field), other.get(field)
        if a in (None, '') and b in (None, ''):
            continue
        if _is_num(a) and _is_num(b) and format(a, '.16G') == format(b, '.16G'):
            continue
        if a != b:
            return False
    return True


def _session_ids(sessions, lines, tokens, existing, versions, database):
    by_id = {r['id']: r['data'] for r in existing}
    by_token = {xlsx_times.session_key(database, rid): rid for rid in by_id} if database else {}
    by_key = defaultdict(set)
    history = defaultdict(list)
    for rid, data in list(by_id.items()) + versions:
        by_key[_session_base(data)].add(rid)
    for rid, data in versions:
        history[rid].append(data)

    def ambiguous(key):
        raise state.HttpError(f'Неоднозначный замес на листе «Журнал» (строка {lines[key]}, {key[0]}, '
                              f'{key[1]}, № {key[2]}). Проверьте историю и повторите экспорт.', 422)

    known, assigned = {}, set()
    for key, token in tokens.items():
        candidates = {rid for rid in (by_token.get(token), _import_id('session-origin', token)) if rid in by_id}
        if len(candidates) > 1:
            ambiguous(key)
        if candidates:
            rid = candidates.pop()
            data = sessions[key]
            previous = by_id[rid]
            if rid in assigned or not _session_matches(data, previous) or not _session_fields_match(data, previous):
                ambiguous(key)
            known[key] = rid
            assigned.add(rid)

    known_ids = set(assigned)
    for key, data in sessions.items():
        if key in known:
            rid = known[key]
            # Доказано совпадение видимой части. Сохраняем исходные поля вне XLSX
            # и исходную точность чисел, в том числе при восстановлении из корзины.
            yield rid, by_id[rid]
            continue
        candidates = by_key[key[:-1]]
        token = tokens.get(key)
        if token:
            # Чужой ключ определяет новый локальный ID. При неопределённом совпадении
            # с записью без этого ключа требуем сверку вместо перезаписи.
            if candidates - known_ids:
                ambiguous(key)
            rid = _import_id('session-origin', token)
        elif candidates:
            matches = {rid for rid in candidates
                       if any(_session_matches(data, d, allow_missing_time=True)
                              for d in [by_id[rid], *history[rid]])}
            if len(matches) != 1:
                ambiguous(key)
            rid = matches.pop()
            if not _session_matches(data, by_id[rid], allow_missing_time=True):
                ambiguous(key)
        else:
            # Совместимость со старыми книгами при первом импорте.
            rid = _import_id('session', *(key[:-1] if key[-1] == 1 else key))
            if rid in by_id:
                ambiguous(key)
        if rid in assigned:
            ambiguous(key)
        assigned.add(rid)
        yield rid, data


def _refuse(sheet, rows, why):
    label = 'строка %s' % rows[0] if len(rows) == 1 else 'строки %s' % ', '.join(map(str, rows))
    raise state.HttpError(f'Лист «{sheet}», {label}: {why}. Ничего не загружено.', 422)


def _canon(value):
    if isinstance(value, dict):
        # Ноль — измерение, а не пустое поле.
        return {k: _canon(v) for k, v in value.items()
                if v is not None and v is not False and v != '' and v != {} and v != []}
    if isinstance(value, list):
        return [_canon(v) for v in value]
    if _is_num(value):
        return format(value or 0, '.16G')
    return value.isoformat() if isinstance(value, datetime.date) else value


def _same_measurement(kind, row, data, stored, *, walk_group_types=None):
    """row: строка книги, data: запись из этой строки, stored: данные записи в базе."""
    stamp, other = data.get('createdAt'), stored.get('createdAt')
    if stamp and other and stamp != other:
        return False
    if _canon(dict(data, createdAt=None)) == _canon(dict(stored, createdAt=None)):
        return True
    # В книге видно не всё (например, повторности сушки): сравниваем то, что книга получила бы из записи.
    try:
        shown = (_manure_row(stored) if kind == 'manure' else
                 _walk_row(stored, {}) if kind == 'walk' else _dm_row(stored, {}))
    except (state.HttpError, TypeError, ValueError, AttributeError):
        return False
    if shown is None:
        return False
    skip = {'createdAt', 'harvest_year', '_record_key'}
    if kind == 'walk':
        # Старый экспорт показывал сохранённую стадию. Для ключа своей базы подходит также
        # стадия по действующим настройкам, если остальные поля совпадают.
        if not stored.get('stage') or (
                walk_group_types and row.get('stage') == _walk_stage_label(stored, walk_group_types)):
            skip.add('stage')
    return (_canon({k: v for k, v in shown.items() if k not in skip})
            == _canon({k: v for k, v in row.items() if k not in skip}))


def _match_measurements(kind, name, sheet, items, existing, database, *, walk_group_types=None):
    """Сопоставить строки промывок, обходов и замеров СВ с записями базы до любой записи.

    items: (номер строки, строка книги, запись из неё, ключ или None, ID прежнего импорта).
    Возвращает (ID, данные) по строкам. Совпавшая запись сохраняет свои данные целиком.
    """
    def natural(data):
        return str(data.get('date') or ''), str(data.get(name) or '').strip()

    by_id = {r['id']: r for r in existing}
    by_key = defaultdict(list)
    for record in existing:
        if not record.get('deleted'):
            by_key[natural(record['data'])].append(record)
    by_token = {xlsx_times.session_key(database, rid): rid for rid in by_id} if database else {}
    loose = defaultdict(list)
    for index, _, data, token, _ in items:
        if not token:
            loose[natural(data)].append(index)
    for (day, title), rows in loose.items():
        if len(rows) > 1:
            _refuse(sheet, rows, f'несколько записей за {day} «{title}» без устойчивого ключа, их нельзя различить. '
                                 'Повторите экспорт из исходной базы')

    result, assigned = [None] * len(items), set()

    def take(position, rid, data):
        result[position] = rid, data
        assigned.add(rid)

    for position, (index, row, data, token, _) in enumerate(items):
        if not token:
            continue
        found = {rid for rid in (by_token.get(token), _import_id(kind + '-origin', token)) if rid in by_id}
        if not found:
            continue
        rid = found.pop()
        group_types = walk_group_types if by_token.get(token) == rid else None
        if found or rid in assigned or not _same_measurement(kind, row, data, by_id[rid]['data'],
                                                            walk_group_types=group_types):
            _refuse(sheet, [index], 'эту запись изменили после экспорта. Повторите экспорт из исходной базы')
        take(position, rid, by_id[rid]['data'])
    for position, (index, row, data, token, _) in enumerate(items):
        if result[position] is None:
            for record in by_key.get(natural(data), ()):
                if record['id'] not in assigned and _same_measurement(kind, row, data, record['data']):
                    take(position, record['id'], record['data'])
                    break
    for position, (index, row, data, token, legacy) in enumerate(items):
        if result[position] is not None:
            continue
        others = [r for r in by_key.get(natural(data), ()) if r['id'] not in assigned]
        if token:
            if others:
                _refuse(sheet, [index], 'за эту дату в базе есть другая запись, соответствие не установить')
            take(position, _import_id(kind + '-origin', token), data)
        elif others:
            # Старая книга: заменяем только единственную запись за эти сутки. Замеров СВ в сутки бывает
            # несколько, поэтому изменённый замер принимаем лишь поверх загруженного из такой же книги.
            other = others[0]
            stamp, known = data.get('createdAt'), other['data'].get('createdAt')
            if len(others) > 1 or (stamp and known and stamp != known) or (kind == 'dm' and other['id'] != legacy):
                _refuse(sheet, [index], 'в базе другая запись за эту дату, старая книга не позволяет их различить')
            take(position, other['id'], data)
        else:
            previous = by_id.get(legacy)
            if previous is None:
                take(position, legacy, data)
            elif legacy not in assigned and _same_measurement(kind, row, data, previous['data']):
                take(position, legacy, previous['data'])
            else:
                _refuse(sheet, [index], 'прежнюю запись этой строки удалили или перенесли и изменили')
    return result


def book_records(src, existing_sessions=(), existing_intakes=(), existing_manures=(),
                 existing_dms=(), existing_walks=(), existing_events=(), *, include_settings=False,
                 database=None, session_versions=(), walk_group_types=None):
    """Преобразовать результат read_source без чтения и записи базы."""
    import build_journal as bj

    check_intake_duplicates(src)
    now = db._utc_now()
    int_by_key, int_twins = {}, set()
    for r in existing_intakes:
        key = (r['data'].get('date') or '', r['data'].get('group') or '')
        if key in int_by_key and _canon(int_by_key[key]['data']) != _canon(r['data']):
            int_twins.add(key)
        int_by_key[key] = r
    intake_ids = {r['id'] for r in existing_intakes}
    event_by_id = {r['id']: r for r in existing_events}
    def _ev_grp_key(gl):
        return tuple(sorted(str(x).strip() for x in (gl or []) if str(x).strip()))
    def _ev_key(data):
        return (data.get('date') or '', data.get('eventType') or '', data.get('title') or '',
                _ev_grp_key(data.get('groups')))

    event_by_key = defaultdict(list)
    for r in existing_events:
        event_by_key[_ev_key(r['data'])].append(r)

    sessions, lines, tokens = {}, {}, {}
    for r in sorted(src['journal']):
        d = src['journal'][r]
        w = [d.get(k) for k in ('g19', 'g8', 'g4', 'gpan')]
        if not d.get('date') or not d.get('group') or not d.get('type'):
            continue
        iso_date = d['date'].isoformat()
        kind = 'TMR' if d['type'] in (bj.T_TMR, bj.T_REF) else d['type']
        load_no = int(d.get('load') or 1)
        key = (iso_date, d['group'], load_no, kind, d.get('_session', 1))
        if key not in sessions:
            sessions[key] = {'date': iso_date, 'group': d['group'], 'loadNo': load_no, 'kind': kind,
                             'samples': []}
            xlsx_times.copy_created(d, sessions[key])
            lines[key] = r
            if d.get('_session_key'):
                tokens[key] = d['_session_key']
        s = sessions[key]
        for k in SESSION_FIELDS:
            if d.get(k) not in (None, '') and k not in s:
                s[k] = d[k]
        s['samples'].append({'type': 'ref' if d['type'] == bj.T_REF else 'fresh', 'point': d.get('point'), 'w': w,
                             'hours': d.get('hours'), 'refpct': d.get('refpct')})
    recs = []
    for rid, data in _session_ids(sessions, lines, tokens, existing_sessions, list(session_versions), database):
        recs.append({'id': rid, 'kind': 'session', 'data': data, 'updatedAt': now, 'author': 'импорт из Excel'})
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
        if ik in int_twins:
            _refuse(bj.SH_P, [r], f'в базе несколько разных ведомостей за {ik[0]} «{ik[1]}», сначала объедините их')
        prev_rec = int_by_key.get(ik)
        prev_d = prev_rec['data'] if prev_rec else {}
        if 'stage' in prev_d:
            d['stage'] = prev_d['stage']
        meta = _parse_intake_meta(raw_meta, r)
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
        # Правку в книге видно только по контрольному eh: расхождение с базой может значить,
        # что базу исправили после выгрузки. Без eh поголовье не объявляем подтверждённым вручную.
        heads_changed = exp_heads is not None and imp_heads is not None and imp_heads != exp_heads
        if heads_changed and imp_heads > 0:
            d['headsManual'] = True
            d['headsSource'] = 'manual'
        else:
            # Отметки берём целиком из книги. Из базы — только когда в книге их нет, а число голов то же.
            marks = {key: meta[key] for key, _ in _HEADS_MARKS if key in meta}
            if not marks and (prev_heads is None or imp_heads == prev_heads):
                marks = {key: prev_d[name] for key, name in _HEADS_MARKS if name in prev_d}
            if marks.get('hm'):
                d['headsManual'] = True
                d['headsSource'] = 'manual'
            else:
                if marks.get('hs') in state.VALID_HEADS_SOURCES:
                    d['headsSource'] = marks['hs']
                hr = marks.get('hr')
                if isinstance(hr, list) and len(hr) == 2 and _is_num(hr[0]) and _is_num(hr[1]):
                    d['headsRange'] = [int(round(hr[0])), int(round(hr[1]))]
                if marks.get('hi'):
                    d['headsIncomplete'] = True
                    if marks.get('hin'):
                        d['headsIncompleteNote'] = str(marks['hin'])[:500]
                elif marks.get('hp'):
                    d['headsPartial'] = True
                    if marks.get('hpn'):
                        d['headsPartialNote'] = str(marks['hpn'])[:500]
        imp_fed = float(d['fed']) if _is_num(d.get('fed')) else None
        exp_fed = float(meta['ef']) if _is_num(meta.get('ef')) else None
        prev_fed = float(prev_d['fed']) if _is_num(prev_d.get('fed')) else None
        has_fm = 'fm' in meta
        has_fe = 'fe' in meta
        if has_fm:
            if type(meta['fm']) is not int or meta['fm'] != 1:
                _refuse(bj.SH_P, [r], 'некорректная отметка подтверждения раздачи (fm)')
            if has_fe or 'fen' in meta:
                _refuse(bj.SH_P, [r], 'противоречивые отметки подтверждения и оценки раздачи (fm и fe)')
            if (imp_fed is None or imp_fed <= 0 or exp_fed is None or exp_fed <= 0
                    or abs(imp_fed - exp_fed) > _FED_TOL):
                _refuse(bj.SH_P, [r], 'отметка подтверждения раздачи (fm) не соответствует массе раздачи')
        if has_fe and (type(meta['fe']) is not int or meta['fe'] != 1):
            _refuse(bj.SH_P, [r], 'некорректная отметка оценочной раздачи (fe)')
        if 'ef' in meta and not _is_num(meta['ef']):
            _refuse(bj.SH_P, [r], 'некорректная контрольная масса раздачи (ef)')
        fed_unchanged = (
            imp_fed is not None and (
                (exp_fed is not None and abs(imp_fed - exp_fed) <= _FED_TOL) or
                (exp_fed is None and prev_fed is not None and abs(imp_fed - prev_fed) <= _FED_TOL)
            )
        )
        if fed_unchanged:
            if has_fe or (not meta and prev_d.get('fedEstimated')):
                d['fedEstimated'] = True
                fen = meta.get('fen') or prev_d.get('fedEstimatedNote')
                if fen:
                    d['fedEstimatedNote'] = str(fen)[:500]
        # Подтверждённый вручную вес переезжает вместе с самим весом (docs/kepler-fe-2315.md).
        if imp_fed is not None and imp_fed > 0 and not d.get('fedEstimated'):
            same_mass = prev_fed is not None and abs(imp_fed - prev_fed) <= _FED_TOL
            if fed_unchanged:
                if has_fm or (prev_d.get('fedManual') and same_mass):
                    d['fedManual'] = True
            elif exp_fed is not None or prev_fed is not None:
                d['fedManual'] = True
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
        _intake_milk(r, d, meta, prev_d, exp_heads is not None and imp_heads == exp_heads)
        if d.get('ref') in (None, '') and (meta.get('rn') or (not meta and prev_d.get('refNone'))):
            d['refNone'] = True
        rid = prev_rec['id'] if prev_rec else _import_id('intake', *ik)
        if not prev_rec and rid in intake_ids:
            _refuse(bj.SH_P, [r], 'ведомость этой строки перенесли на другую дату или группу')
        recs.append({'id': rid, 'kind': 'intake', 'data': d, 'updatedAt': now, 'author': 'импорт из Excel'})

    def measurements(kind, name, sheet, items, existing):
        for rid, data in _match_measurements(kind, name, sheet, items, existing, database,
                                             walk_group_types=walk_group_types):
            recs.append({'id': rid, 'kind': kind, 'data': data, 'updatedAt': now, 'author': 'импорт из Excel'})

    manures = []
    for r in sorted(src.get('manure', {})):
        d = src['manure'][r]
        w = [d.get('top'), d.get('mid'), d.get('bot')]
        if not d.get('date') or not d.get('group'):
            continue
        iso_date = d['date'].isoformat()
        text = str(d.get('marks') or '').lower()
        rec = {'date': iso_date, 'group': d['group'], 'w': w,
               'marks': {key: True for key, label in MARKS if label in text}}
        xlsx_times.copy_created(d, rec)
        for k in ('starch', 'cows', 'comment'):
            if d.get(k) not in (None, ''):
                rec[k] = d[k]
        manures.append((r, d, rec, d.get('_record_key'), _import_id('manure', iso_date, d['group'])))
    measurements('manure', 'group', bj.SH_M, manures, existing_manures)
    dms = []
    feed_meta = {}
    for r in sorted(src.get('dm', {})):
        d = src['dm'][r]
        if not d.get('date') or not d.get('feed'):
            continue
        iso_date = d['date'].isoformat()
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
        xlsx_times.copy_created(d, rec)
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
        dms.append((r, d, rec, d.get('_record_key'), _import_id('dm', iso_date, str(d['feed']))))
    measurements('dm', 'feed', bj.SH_DM, dms, existing_dms)
    walks = []
    for r in sorted(src.get('walk', {})):
        d = src['walk'][r]
        if not d.get('date') or not d.get('group'):
            continue
        iso_date = d['date'].isoformat()
        cw = int(round(d['chewing'])) if _is_num(d.get('chewing')) else None
        rs = int(round(d['resting'])) if _is_num(d.get('resting')) else None
        has_rum = (cw is not None or rs is not None) and ((cw or 0) + (rs or 0) > 0)
        sc = [int(round(d[k])) if _is_num(d.get(k)) else 0 for k in ('s1', 's2', 's3', 's4', 's5')]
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
        xlsx_times.copy_created(d, rec)
        if _is_num(d.get('hours')):
            rec['afterFeedHours'] = d['hours']
        if has_rum:
            rec['chewing'] = cw or 0
            rec['resting'] = rs or 0
        if _is_num(d.get('bolus')):
            rec['chewsPerBolus'] = d['bolus']
        if d.get('comment') not in (None, ''):
            rec['comment'] = str(d['comment'])
        walks.append((r, d, rec, d.get('_record_key'), _import_id('walk', iso_date, d['group'])))
    measurements('walk', 'group', bj.SH_W, walks, existing_walks)
    ev_type_from_ru = {v.lower(): k for k, v in state.EVENT_TYPE_TO_RU.items()}
    seen_events = {}
    for ev_row, ev_d in enumerate(src.get('events') or [], 4):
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
        if not title_s:
            continue
        rec = {'date': iso_date, 'eventType': etype, 'title': title_s}
        xlsx_times.copy_created(ev_d, rec)
        if gl:
            rec['groups'] = gl[:100]
        for src_k, dst_k, lim in (('mixer', 'mixer', 200), ('feed', 'feed', 200), ('linked_cause', 'linkedCauseKey', 120), ('note', 'note', 500)):
            sv = str(ev_d.get(src_k) or '').strip()
            if sv:
                rec[dst_k] = sv[:lim]
        if str(ev_d.get('is_fix') or '').strip().lower() in ('да', 'yes', 'true', '1'):
            rec['isFix'] = True
        if dedup_key in seen_events:
            first_row, first = seen_events[dedup_key]
            if _canon(first) != _canon(rec):
                _refuse(bj.SH_EV, [first_row, ev_row], 'два разных события нельзя различить')
            continue
        seen_events[dedup_key] = ev_row, rec
        if raw_ev_id and raw_ev_id in event_by_id:
            rid = raw_ev_id
        elif raw_ev_id and state.ID_RE.match(raw_ev_id):
            rid = raw_ev_id
        elif ek in event_by_key:
            twins = event_by_key[ek]
            exact = [r for r in twins if _canon(dict(r['data'], createdAt=None)) == _canon(dict(rec, createdAt=None))]
            if not exact and len(twins) > 1:
                _refuse(bj.SH_EV, [ev_row], 'в базе несколько событий с такими датой и названием')
            rid = (exact or twins)[0]['id']
        else:
            rid = _import_id('event', iso_date, etype, title_s, *([','.join(gkey)] if gkey else []))
            if rid in event_by_id and _ev_key(event_by_id[rid]['data']) != ek:
                _refuse(bj.SH_EV, [ev_row], 'событие этой строки изменили в базе, соответствие не установить')
        recs.append({'id': rid, 'kind': 'event', 'data': rec, 'updatedAt': now, 'author': 'импорт из Excel'})
    if include_settings:
        st = {'groups': src.get('groups') or [], 'mixers': [str(x) for x in src.get('mixers') or []],
              'opers': [str(x) for x in src.get('opers') or []]}
        m_vols = src.get('mixer_vols') or {}
        m_max_kg = src.get('mixer_max_kg') or {}
        mspecs = {}
        if isinstance(m_vols, dict):
            for k, v in m_vols.items():
                if _is_num(v) and 0 < v <= 200:
                    mspecs.setdefault(str(k), {})['volumeM3'] = round(float(v), 1)
        if isinstance(m_max_kg, dict):
            for k, v in m_max_kg.items():
                if _is_num(v) and 0 < v <= 100000:
                    mspecs.setdefault(str(k), {})['maxKg'] = int(v) if float(v).is_integer() else float(v)
        if mspecs:
            st['mixerSpecs'] = mspecs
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
    # При повторной загрузке старой книги без меток не стираем уже известное время.
    previous = {r['id']: r['data'] for records in (existing_sessions, existing_intakes, existing_manures,
                                                  existing_dms, existing_walks, existing_events) for r in records}
    for record in recs:
        if record['id'] in previous and 'createdAt' not in record['data']:
            xlsx_times.copy_created(previous[record['id']], record['data'])
    if len({r['id'] for r in recs}) != len(recs):
        raise state.HttpError('Совпали идентификаторы записей в книге. Импорт остановлен.', 422)
    return recs
