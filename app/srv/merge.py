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


def _merge_lists(base, theirs, mine):
    nb, nt, nm = _names(base), _names(theirs), _names(mine)
    if nb is None or nt is None or nm is None or len(set(nt)) != len(nt) or len(set(nm)) != len(nm):
        return mine
    b_by, t_by = dict(zip(nb, base)), dict(zip(nt, theirs))
    out = []
    for name, val in zip(nm, mine):
        if name in t_by:
            out.append(_merge_value(b_by.get(name), t_by[name], val))
        elif name not in b_by or not same(val, b_by[name]):
            out.append(val)                                    # добавлен или изменён здесь; удалённое там не возвращаем
    known = set(nm) | set(nb)
    out.extend(val for name, val in zip(nt, theirs) if name not in known)
    return out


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


def merge_record(kind, base, theirs, mine):
    """Объединить правки двух устройств. Возвращает theirs, если клиент ничего не менял."""
    if kind not in MERGE_KINDS or same(mine, base) or same(mine, theirs):
        return theirs if kind in MERGE_KINDS else mine
    return _merge_dicts(base, theirs, mine, FIELD_GROUPS.get(kind, ()))


def fill_missing_intake(mine, other):
    """Две записи за одни сутки по одной группе созданы независимо: пустые поля новой заполнить из прежней."""
    out = dict(mine)
    groups = FIELD_GROUPS['intake']
    grouped = {k for keys in groups for k in keys}
    for keys in groups:
        carried = mine.get('headsSource') == 'prev' and keys[0] == 'heads'   # поголовье просто перенесено с прошлого дня
        if _norm(other.get(keys[0])) is None and not (keys[0] == 'ref' and other.get('refNone')):
            continue
        mine_empty = all(_norm(mine.get(k)) is None for k in keys[:1]) and not (keys[0] == 'ref' and mine.get('refNone'))
        if mine_empty or (carried and other.get('headsSource') != 'prev'):
            for k in keys:
                out.pop(k, None)
                if k in other:
                    out[k] = other[k]
    for k, v in other.items():
        if k not in grouped and _norm(out.get(k)) is None and _norm(v) is not None:
            out[k] = v
    return out
