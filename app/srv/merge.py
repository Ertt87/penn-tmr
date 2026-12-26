# -*- coding: utf-8 -*-
"""Слияние записи, которую одновременно правили на двух устройствах.

Клиент присылает ревизию, с которой начинал правку. Если на сервере уже новее, сравниваются три версии:
base (с чего начинали), theirs (что сейчас на сервере) и mine (что прислали). Поле, которое клиент не менял,
остаётся таким, как на сервере; поле, которое менял только клиент, берётся у него. Если одно и то же поле
изменили оба, побеждает присланное последним — прежняя версия остаётся в истории.
"""

MERGE_KINDS = ('session', 'intake', 'manure', 'dm', 'walk', 'event', 'shift', 'settings')

# Поля, которые имеют смысл только вместе: берутся целиком из одной версии.
FIELD_GROUPS = {
    'intake': (
        ('heads', 'headsManual', 'headsSource', 'headsRange', 'headsIncomplete', 'headsIncompleteNote',
         'headsPartial', 'headsPartialNote'),
        ('fed', 'fedEstimated', 'fedEstimatedNote'),
        ('mixer', 'batchKg', 'batchCount', 'mixerFillPct', 'mixerFillMinPct', 'mixerFillMaxPct'),
        ('ref', 'refNone'),
    ),
    'dm': (('method', 'reps', 'dm'),),
    'walk': (('chewing', 'resting'),),
}


def _norm(val):
    """Пустые значения (нет ключа, null, '', false, []) считаются одним и тем же."""
    if isinstance(val, dict):
        out = {k: _norm(v) for k, v in val.items()}
        return {k: v for k, v in out.items() if v is not None} or None
    if isinstance(val, list):
        return [_norm(v) for v in val] or None
    if val is False or val == '':
        return None
    return val


def same(a, b):
    return _norm(a) == _norm(b)


def _names(lst):
    """Имена элементов списка справочника: строки или объекты с полем name; иначе None."""
    if all(isinstance(x, str) for x in lst):
        return list(lst)
    if all(isinstance(x, dict) and isinstance(x.get('name'), str) for x in lst):
        return [x['name'] for x in lst]
    return None


def _original_names(nb, names):
    """Имена, под которыми элементы были в base: переименованный элемент стоит на том же месте под новым именем."""
    if len(nb) != len(names):
        return names
    return [b if n != b and b not in names and n not in nb else n for b, n in zip(nb, names)]


def _merge_lists(base, theirs, mine):
    nb, nt, nm = _names(base), _names(theirs), _names(mine)
    if nb is None or nt is None or nm is None or len(set(nt)) != len(nt) or len(set(nm)) != len(nm):
        return mine
    nt, nm = _original_names(nb, nt), _original_names(nb, nm)
    b_by, t_by = dict(zip(nb, base)), dict(zip(nt, theirs))
    out = []
    for name, val in zip(nm, mine):
        if name in t_by:
            out.append(_merge_value(b_by.get(name), t_by[name], val))
        elif name not in b_by or not same(val, b_by[name]):
            out.append(val)                                    # добавлен или изменён здесь; удалённое там не возвращаем
    known = set(nm) | set(nb)
    out.extend(val for name, val in zip(nt, theirs) if name not in known)
    names = _names(out)
    return out if len(set(names)) == len(names) else [v for i, v in enumerate(out) if names[i] not in names[:i]]


def _merge_value(base, theirs, mine):
    if same(mine, base) or same(mine, theirs):
        return theirs
    if same(theirs, base):
        return mine
    if isinstance(theirs, dict) and isinstance(mine, dict):
        return _merge_dicts(base if isinstance(base, dict) else {}, theirs, mine)
    if isinstance(theirs, list) and isinstance(mine, list):
        return _merge_lists(base if isinstance(base, list) else [], theirs, mine)
    return mine


def _merge_dicts(base, theirs, mine, groups=()):
    out, done = {}, set()
    for keys in groups:
        done.update(keys)
        part_b, part_t, part_m = ({k: src[k] for k in keys if k in src} for src in (base, theirs, mine))
        out.update(part_t if same(part_m, part_b) else part_m)
    for key in list(mine) + [k for k in theirs if k not in mine]:
        if key in done:
            continue
        val = _merge_value(base.get(key), theirs.get(key), mine.get(key))
        if val is None and key not in (theirs if same(mine.get(key), base.get(key)) else mine):
            continue                                           # ключ удалён — не оставляем вместо него null
        out[key] = val
    return out


def name_key(name):
    """Название без учёта регистра и лишних пробелов — как mixerKey в core.js."""
    return ' '.join(str(name or '').lower().split())


def _align_crew(data, mine):
    """Один и тот же миксер могли записать по-разному («миксер 1» и «Миксер 1») — берём написание из mine."""
    crew = data.get('crew')
    if not isinstance(crew, dict) or not isinstance(mine.get('crew'), dict):
        return data
    spelling = {name_key(k): k for k in mine['crew']}
    return dict(data, crew={spelling.get(name_key(k), k): v for k, v in crew.items()})


def _is_num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _impossible_intake(d):
    """Остатков больше, чем роздано (по массе или по сухому веществу)."""
    fed, ref, dm = d.get('fed'), d.get('ref'), d.get('dm')
    if not _is_num(fed) or not _is_num(ref):
        return False
    refdm = d.get('refdm') if _is_num(d.get('refdm')) else dm
    return ref > fed or (_is_num(dm) and fed * dm < ref * refdm)


def merge_record(kind, base, theirs, mine, conflicts=None):
    """Объединить правки двух устройств. Возвращает theirs, если клиент ничего не менял.

    В conflicts попадают раздача и остаток с другого устройства, если их пришлось отбросить.
    """
    if kind not in MERGE_KINDS:
        return mine
    if kind == 'shift':
        base, theirs = _align_crew(base, mine), _align_crew(theirs, mine)
    if same(mine, base) or same(mine, theirs):
        return theirs
    out = _merge_dicts(base, theirs, mine, FIELD_GROUPS.get(kind, ()))
    if kind == 'intake' and _impossible_intake(out) and not _impossible_intake(mine):
        # Раздачу исправили на одном устройстве, остаток на другом, и вместе они не сходятся: берём пару из присланного.
        if conflicts is not None:
            conflicts.append({'fed': theirs.get('fed'), 'ref': theirs.get('ref')})
        for k in FIELD_GROUPS['intake'][1] + FIELD_GROUPS['intake'][3] + ('dm', 'refdm'):
            out.pop(k, None)
            if k in mine:
                out[k] = mine[k]
    return out


def fill_missing_intake(mine, other, conflicts=None):
    """Две записи за одни сутки по одной группе созданы независимо: пустые поля новой заполнить из прежней."""
    out = dict(mine)
    groups = FIELD_GROUPS['intake']
    grouped = {k for keys in groups for k in keys}
    filled = lambda d, k: _norm(d.get(k)) is not None                         # noqa: E731
    for keys in groups:
        main = keys[0]
        if main == 'mixer':
            # Масса замеса имеет смысл и без названия миксера: внесённую не меняем на чужую.
            if any(filled(mine, k) for k in keys):
                if not filled(mine, main) and filled(other, main):
                    out[main] = other[main]
                continue
            take = any(filled(other, k) for k in keys)
        else:
            carried = main == 'heads' and mine.get('headsSource') == 'prev'   # поголовье просто перенесено с прошлого дня
            mine_empty = not filled(mine, main) and not (main == 'ref' and mine.get('refNone'))
            has_other = filled(other, main) or (main == 'ref' and bool(other.get('refNone')))
            take = has_other and (mine_empty or (carried and other.get('headsSource') != 'prev'))
        if take:
            for k in keys:
                out.pop(k, None)
                if k in other:
                    out[k] = other[k]
    for k, v in other.items():
        if k not in grouped and not filled(out, k) and _norm(v) is not None:
            out[k] = v
    if _impossible_intake(out) and not _impossible_intake(mine):
        if conflicts is not None:
            conflicts.append({'fed': other.get('fed'), 'ref': other.get('ref')})
        for k in ('ref', 'refNone', 'refdm'):
            out.pop(k, None)
            if k in mine:
                out[k] = mine[k]
    return out


def join_new_intake(base, other, mine, conflicts=None):
    """Новая запись за сутки, по которым уже есть другая. base — то, что форма подставила сама (раздачи Kepler,
    вчерашние поголовье и СВ): эти поля пользователь не вносил, и они уступают внесённому на другом устройстве."""
    if not base:
        return fill_missing_intake(mine, other, conflicts)
    return fill_missing_intake(merge_record('intake', base, other, mine, conflicts), mine, conflicts)
