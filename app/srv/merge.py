# -*- coding: utf-8 -*-
"""Слияние записи, которую одновременно правили на двух устройствах.

Клиент присылает ревизию, с которой начинал правку. Если на сервере уже новее, сравниваются три версии:
base (с чего начинали), theirs (что сейчас на сервере) и mine (что прислали). Поле, которое клиент не менял,
остаётся таким, как на сервере; поле, которое менял только клиент, берётся у него. Если одно и то же поле
изменили оба, побеждает присланное последним — прежняя версия остаётся в истории.
Пробы просева, повторности СВ и защищённые поля черновика ведомости требуют явного выбора.
"""

from srv.validator import milk_dp_value

MERGE_KINDS = ('session', 'intake', 'manure', 'dm', 'walk', 'event', 'shift', 'settings')

# Поля, которые имеют смысл только вместе: берутся целиком из одной версии.
FIELD_GROUPS = {
    'intake': (
        ('heads', 'headsManual', 'headsSource', 'headsRange', 'headsIncomplete', 'headsIncompleteNote',
         'headsPartial', 'headsPartialNote'),
        ('fed', 'fedManual', 'fedEstimated', 'fedEstimatedNote'),
        ('mixer', 'batchKg', 'batchCount', 'mixerFillPct', 'mixerFillMinPct', 'mixerFillMaxPct'),
        ('ref', 'refNone'),
    ),
    'dm': (('method', 'reps', 'dm'),),
    'walk': (('chewing', 'resting'),),
}

INTAKE_DRAFT_GROUPS = (FIELD_GROUPS['intake'][3], ('dm',), ('refdm',), ('comment',))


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


def intake_draft_fields(base, theirs, mine):
    """Связку массы и отметки «не взвешивали» сравниваем как одно поле."""
    fields = []
    for keys in INTAKE_DRAFT_GROUPS:
        before, server, draft = ({k: row.get(k) for k in keys} for row in (base or {}, theirs, mine))
        if not same(server, draft) and (base is None or not (same(server, before) or same(draft, before))):
            fields.extend(keys)
    return fields


def with_fields(data, source, fields):
    return {**{k: v for k, v in data.items() if k not in fields}, **{k: source[k] for k in fields if k in source}}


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


class MilkConflict(Exception):
    """Два варианта надоя нельзя объединить. Оба должны остаться доступны оператору."""


def has_milk_binding(*rows):
    return any(row is not None and row.get('milkDp') is not None for row in rows)


def without_empty_milk_dp(data):
    """null явно снимает привязку в запросе. В сохранённых данных поле тогда отсутствует."""
    return {k: v for k, v in data.items() if k != 'milkDp'} if 'milkDp' in data and data['milkDp'] is None else data


def check_milk_omission(base, mine, *, verified):
    """В старой ведомости единственный пропуск относительно известной строки означает очистку надоя."""
    if 'milk' in mine or 'milkDp' in mine or base.get('milk') is None:
        return
    if verified and same({k: v for k, v in base.items() if k not in ('milk', 'milkDp')}, mine):
        return
    raise MilkConflict('Неясно, был ли надой очищен в старой форме.')


def _milk_edit(base, mine):
    if 'milkDp' not in mine and has_milk_binding(base) and same(mine.get('milk'), base['milk']):
        # Старый клиент не знает milkDp. Если число не изменилось, привязка остаётся.
        return dict(mine, milkDp=base['milkDp'])
    return mine


def _milk_choice(data):
    binding = data.get('milkDp')
    # Смена знаменателя не считается отдельной правкой самого перенесённого надоя.
    return ('dp', binding['kg']) if binding is not None else ('manual', data.get('milk'))


def _put_milk(out, source, conflicts, *, preserve_manual_heads=False):
    out.pop('milkDp', None)
    if 'milk' in source:
        out['milk'] = source['milk']
    else:
        out.pop('milk', None)
    binding = source.get('milkDp')
    if binding is not None:
        kg, heads = binding['kg'], out.get('heads')
        value = milk_dp_value(kg, heads)
        if value is None:
            raise MilkConflict()
        out.update(milk=value, milkDp={'kg': kg, 'heads': heads})
        if heads != binding['heads'] and conflicts is not None:
            conflicts.append({'milkDp': {'kg': kg, 'heads': heads}})
    elif preserve_manual_heads and source.get('milk') is not None and source.get('heads') != out.get('heads'):
        # Ручная замена привязанного надоя была сделана при другом поголовье. Это отдельный вариант целиком.
        raise MilkConflict()
    return out


def save_intake_milk(base, mine, conflicts=None):
    """Обычная запись известной версии: сохранить привязку при несвязанной правке."""
    return _put_milk(dict(mine), _milk_edit(base, mine), conflicts)


def _merge_intake_milk(base, theirs, mine, out, conflicts):
    mine = _milk_edit(base, mine)
    b, t, m = (_milk_choice(row) for row in (base, theirs, mine))
    if m == b or m == t:
        chosen = theirs
    elif t == b:
        chosen = mine
    else:
        raise MilkConflict()
    if has_milk_binding(chosen):
        # Выбранные дата и перенесённый надой должны встречаться вместе в одной из правок.
        date_and_milk = out.get('date'), _milk_choice(chosen)
        if date_and_milk not in ((theirs.get('date'), t), (mine.get('date'), m)):
            raise MilkConflict('Дата ведомости и перенесённый надой взяты из разных правок.')
    return _put_milk(out, chosen, conflicts, preserve_manual_heads=has_milk_binding(base, theirs, mine))


_GONE = object()                                               # элемент списка удалён этой стороной


def _weights_related(a, b):
    """Та же проба после правки: совпала хотя бы одна внесённая масса сита или её ещё не вносили."""
    wa, wb = a.get('w') or [], b.get('w') or []
    if wa == wb or all(x is None for x in wa):
        return True
    return any(x is not None and x == y for x, y in zip(wa, wb))


def _pair_items(base, side):
    """Что стало на стороне side с каждым элементом base и какие элементы там добавлены.

    Пробы сопоставляются по содержимому, затем по постоянному id, а без него — по виду и номеру точки.
    """
    match, used = [_GONE] * len(base), set()

    def pair(fits):
        for i, b in enumerate(base):
            if match[i] is _GONE:
                for j, x in enumerate(side):
                    if j not in used and fits(b, x):
                        match[i] = x
                        used.add(j)
                        break

    pair(same)
    pair(lambda b, x: b.get('id') is not None and b.get('id') == x.get('id'))
    pair(lambda b, x: b.get('id') is None and x.get('id') is None and b.get('type') == x.get('type')
         and b.get('point') == x.get('point') and _weights_related(b, x))
    return match, [x for j, x in enumerate(side) if j not in used]


def merge_samples(base, theirs, mine):
    """Пробы двух устройств. Возвращает (действующий список, вариант с моими спорными пробами или None).

    Добавленные обеими сторонами остаются все. Если одну пробу изменили по-разному или изменили и удалили,
    в действующем списке остаётся серверная (или изменённая, а не удалённая) — мой вариант идёт вторым списком.
    """
    if same(mine, theirs) or same(mine, base):
        return theirs, None
    if same(theirs, base):
        return mine, None
    their_match, their_new = _pair_items(base, theirs)
    my_match, my_new = _pair_items(base, mine)
    safe, alt, clash = [], [], False

    def put(current, other):
        if current is not _GONE:
            safe.append(current)
        if other is not _GONE:
            alt.append(other)

    for b, t, m in zip(base, their_match, my_match):
        if m is not _GONE and same(m, b):
            put(t, t)
        elif t is not _GONE and same(t, b):
            put(m, m)
        elif (t is _GONE and m is _GONE) or (t is not _GONE and m is not _GONE and same(t, m)):
            put(t, t)
        else:
            clash = True
            put(m if t is _GONE else t, m)
    rest = list(my_new)
    for t in their_new:
        twin = next((m for m in rest if same(m, t) or (t.get('id') is not None and m.get('id') == t.get('id'))), None)
        if twin is None:
            put(t, t)
        else:
            rest.remove(twin)
            clash = clash or not same(twin, t)
            put(t, twin)
    for m in rest:
        put(m, m)
    return safe, alt if clash else None


def _samples_of(data):
    value = data.get('samples') or []
    return value if isinstance(value, list) and all(isinstance(x, dict) for x in value) else None


def merge_record(kind, base, theirs, mine, conflicts=None, clashes=None):
    """Объединить правки двух устройств. Возвращает theirs, если клиент ничего не менял.

    В conflicts попадают несовместимые раздача и остаток, а также пересчёт перенесённого надоя.
    В clashes — {'field': 'samples'|'reps', 'values': мои значения}, если вместо моих оставлены серверные.
    """
    if kind not in MERGE_KINDS:
        return mine
    if kind == 'shift':
        base, theirs = _align_crew(base, mine), _align_crew(theirs, mine)
    linked_milk = kind == 'intake' and (has_milk_binding(base, theirs, mine) or 'milkDp' in mine)
    if not linked_milk and (same(mine, base) or same(mine, theirs)):
        return theirs
    out = _merge_dicts(base, theirs, mine, FIELD_GROUPS.get(kind, ()))
    if kind == 'session':
        lists = [_samples_of(x) for x in (base, theirs, mine)]
        if all(x is not None for x in lists) and any(lists):
            out['samples'], alt = merge_samples(*lists)
            if alt is not None and clashes is not None:
                clashes.append({'field': 'samples', 'values': {'samples': alt}})
    if kind == 'dm':
        keys = FIELD_GROUPS['dm'][0]
        part_b, part_t, part_m = ({k: src[k] for k in keys if k in src} for src in (base, theirs, mine))
        if not same(part_m, part_b) and not same(part_t, part_b) and not same(part_t, part_m):
            for k in keys:
                out.pop(k, None)
            out.update(part_t)
            if clashes is not None:
                clashes.append({'field': 'reps', 'values': {k: part_m.get(k) for k in keys}})
    if kind == 'intake' and _impossible_intake(out) and not _impossible_intake(mine):
        # Раздачу исправили на одном устройстве, остаток на другом, и вместе они не сходятся: берём пару из присланного.
        if conflicts is not None:
            conflicts.append({'fed': theirs.get('fed'), 'ref': theirs.get('ref')})
        for k in FIELD_GROUPS['intake'][1] + FIELD_GROUPS['intake'][3] + ('dm', 'refdm'):
            out.pop(k, None)
            if k in mine:
                out[k] = mine[k]
    if linked_milk:
        _merge_intake_milk(base, theirs, mine, out, conflicts)
    return out


def fill_missing_intake(mine, other, conflicts=None, *, joined=False):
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
    linked_milk = has_milk_binding(mine, other) or 'milkDp' in mine
    if linked_milk or joined:
        grouped.update(('milk', 'milkDp'))
        if not joined and mine.get('milk') is None and 'milkDp' not in mine:
            chosen = other
        else:
            chosen = mine
            if not joined and other.get('milk') is not None and _milk_choice(mine) != _milk_choice(other):
                raise MilkConflict()
        _put_milk(out, chosen, conflicts, preserve_manual_heads=linked_milk or joined)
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
    linked_milk = has_milk_binding(base, other, mine) or 'milkDp' in mine
    if linked_milk:
        check_milk_omission(base, mine, verified=False)
    return fill_missing_intake(merge_record('intake', base, other, mine, conflicts), mine, conflicts, joined=linked_milk)
