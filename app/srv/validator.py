# -*- coding: utf-8 -*-
"""Граничная валидация входящих записей и числовых/календарных полей."""
import datetime
import json
import math

from srv import state


def _is_num(x):
    return (isinstance(x, int) and not isinstance(x, bool)) or (isinstance(x, float) and math.isfinite(x))


def milk_dp_value(kg, heads):
    """Ручной надой на голову из исходной массы, с тем же округлением, что в форме."""
    if (not _is_num(kg) or not 0 < kg <= 120_005_000
            or not _is_num(heads) or not 0 < heads <= 1_000_000 or int(heads) != heads):
        return None
    scaled = kg / heads * 100
    lower = math.floor(scaled)
    # Math.round для положительного числа. Сложение scaled + 0.5 может само округлиться.
    value = (lower + (scaled - lower >= 0.5)) / 100
    return value if 0 < value <= 120 else None


def _check_iso_date(val, label='дата'):
    if not isinstance(val, str) or not state.DATE_RE.match(val):
        raise state.HttpError('Некорректная %s: %r' % (label, val), 422)
    try:
        datetime.date.fromisoformat(val)
    except ValueError:
        raise state.HttpError('Некорректная %s: %r' % (label, val), 422)


def _check_num(val, label, lo=None, hi=None, gt=None, integer=False):
    if val is None:
        return
    if not _is_num(val):
        raise state.HttpError('Поле «%s» должно быть числом' % label, 422)
    if integer and int(val) != val:
        raise state.HttpError('Поле «%s» должно быть целым числом' % label, 422)
    if gt is not None and val <= gt:
        raise state.HttpError('Поле «%s» должно быть больше %s' % (label, gt), 422)
    if lo is not None and val < lo:
        raise state.HttpError('Поле «%s» не может быть меньше %s' % (label, lo), 422)
    if hi is not None and val > hi:
        raise state.HttpError('Поле «%s» не может быть больше %s' % (label, hi), 422)


def _check_hhmm(val, label='время'):
    if not isinstance(val, str) or not state.TIME_HM_RE.match(val):
        raise state.HttpError('Поле «%s» должно быть в формате ЧЧ:ММ: %r' % (label, val), 422)


def _validate_event_data(data):
    _check_iso_date(data.get('date'), 'дата события')
    etype = data.get('eventType')
    if not isinstance(etype, str) or etype not in state.VALID_EVENT_TYPES:
        raise state.HttpError('Некорректный тип события: %r' % (etype,), 422)
    title = data.get('title')
    if not isinstance(title, str) or not title.strip() or len(title) > 200:
        raise state.HttpError('Название события должно быть непустой строкой до 200 символов', 422)
    groups = data.get('groups')
    if groups is not None:
        if not isinstance(groups, list) or len(groups) > 100 or any(not isinstance(g, str) or not g.strip() or len(g) > 200 for g in groups):
            raise state.HttpError('Некорректный список групп события', 422)
    for skey, lim in (('mixer', 200), ('feed', 200), ('linkedCauseKey', 120), ('note', 500)):
        sval = data.get(skey)
        if sval not in (None, '') and (not isinstance(sval, str) or len(sval) > lim):
            raise state.HttpError('Некорректное поле %s события' % skey, 422)
    if 'isFix' in data and data.get('isFix') is not None and not isinstance(data.get('isFix'), bool):
        raise state.HttpError('Поле isFix должно быть логическим', 422)


KEPLER_DAY_MAX_BYTES = 65536


def _check_kepler_list(value, maximum, label):
    if not isinstance(value, list):
        raise state.HttpError('Некорректный список в сводке Kepler (%s)' % label, 422)
    if len(value) > maximum:
        raise state.HttpError('Сводка Kepler превышает лимит (%s: %d из %d)' % (label, len(value), maximum), 422)


def _validate_kepler_day_data(rid, data):
    _check_iso_date(data.get('date'), 'дата сводки Kepler')
    if rid.startswith('kp_') and rid != 'kp_' + data['date']:
        raise state.HttpError('Идентификатор %r не соответствует дате %r' % (rid, data['date']), 422)
    tier = data.get('tier', 'A')
    if tier not in ('A', 'B'):
        raise state.HttpError('Некорректный режим Kepler tier: %r' % (tier,), 422)
    encoded = json.dumps(data, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    if len(encoded) > KEPLER_DAY_MAX_BYTES:
        raise state.HttpError('Размер суточной сводки Kepler превышает 64 КиБ (%d байт)' % len(encoded), 422)
    if 'incomplete' in data and type(data['incomplete']) is not bool:
        raise state.HttpError('Некорректная отметка неполной сводки Kepler', 422)
    groups = data.get('groups')
    if groups is not None:
        _check_kepler_list(groups, 100, 'группы')
        for g in groups:
            if not isinstance(g, dict):
                raise state.HttpError('Элемент groups сводки Kepler должен быть объектом', 422)
            for skey, lim in (('gid', 40), ('kn', 200), ('g', 200)):
                sv = g.get(skey)
                if sv not in (None, '') and (not isinstance(sv, str) or len(sv) > lim):
                    raise state.HttpError('Некорректное поле %s группы Kepler' % skey, 422)
            if g.get('planSrc') not in (None, '', 'snapshot', 'norma'):
                raise state.HttpError('Некорректный источник плана группы Kepler', 422)
            for tk in ('t1', 't2'):
                if g.get(tk) not in (None, ''):
                    _check_hhmm(g[tk], tk)
            gtimes = g.get('times')
            if gtimes is not None:
                _check_kepler_list(gtimes, 12, 'время раздач группы')
                for gt_val in gtimes:
                    _check_hhmm(gt_val, 'время раздачи (times)')
            for nk in ('fed', 'plan', 'planCov'):
                _check_num(g.get(nk), nk, lo=0, hi=100000000)
            for ik in ('n', 'est', 'sCov', 'sTot', 'iss', 'bodies', 'unrecZero'):
                _check_num(g.get(ik), ik, lo=0, hi=1000000, integer=True)
    batches = data.get('batches')
    if batches is not None:
        _check_kepler_list(batches, 120, 'замесы')
        for b in batches:
            if not isinstance(b, dict):
                raise state.HttpError('Элемент batches сводки Kepler должен быть объектом', 422)
            for skey, lim in (('pid', 80), ('mx', 200), ('op', 200)):
                sv = b.get(skey)
                if sv not in (None, '') and (not isinstance(sv, str) or len(sv) > lim):
                    raise state.HttpError('Некорректное поле %s замеса Kepler' % skey, 422)
            if b.get('opSrc') not in (None, '', 'kepler', 'sift', 'shift'):
                raise state.HttpError('Некорректный источник оператора замеса Kepler', 422)
            for tk in ('t0', 't1', 't2'):
                if b.get(tk) not in (None, ''):
                    _check_hhmm(b[tk], tk)
            for nk in ('loadKg', 'unlKg', 'effUnlKg', 'planKg'):
                _check_num(b.get(nk), nk, lo=0, hi=100000000)
            _check_num(b.get('fill'), 'fill', lo=0, hi=300)
            _check_num(b.get('mixMin'), 'mixMin', lo=0, hi=1440)
            for ik in ('loadsCnt', 'zeroCnt', 'iss'):
                _check_num(b.get(ik), ik, lo=0, hi=1000, integer=True)
            grps = b.get('grps')
            if grps is not None:
                _check_kepler_list(grps, 20, 'группы замеса')
                for dg in grps:
                    if not isinstance(dg, dict):
                        raise state.HttpError('Элемент grps замеса должен быть объектом', 422)
                    for skey, lim in (('gid', 40), ('kn', 200), ('g', 200)):
                        sv = dg.get(skey)
                        if sv not in (None, '') and (not isinstance(sv, str) or len(sv) > lim):
                            raise state.HttpError('Некорректное поле %s раздачи замеса' % skey, 422)
                    if dg.get('t') not in (None, ''):
                        _check_hhmm(dg['t'], 'время раздачи')
                    for nk in ('rawKg', 'effKg', 'planKg'):
                        _check_num(dg.get(nk), nk, lo=0, hi=100000000)
                    if 'est' in dg and dg.get('est') is not None and not isinstance(dg.get('est'), bool):
                        raise state.HttpError('Поле est раздачи должно быть логическим', 422)
            comps = b.get('comps')
            if comps is not None:
                _check_kepler_list(comps, 25, 'компоненты замеса')
                for cp in comps:
                    if not isinstance(cp, dict) or not isinstance(cp.get('name'), str) or len(cp['name']) > 200:
                        raise state.HttpError('Некорректный компонент замеса Kepler', 422)
                    _check_num(cp.get('plan'), 'plan', lo=0, hi=100000000)
                    _check_num(cp.get('fact'), 'fact', lo=0, hi=100000000)
                    _check_num(cp.get('tol'), 'tol', lo=0, hi=100)


def _validate_shift_data(rid, data):
    """График смен: одна запись на сутки, crew = {миксер: механизатор}."""
    _check_iso_date(data.get('date'), 'дата смены')
    if rid != 'shift_' + data['date']:
        raise state.HttpError('Идентификатор смены не совпадает с датой', 422)
    crew = data.get('crew')
    if not isinstance(crew, dict) or len(crew) > 50:
        raise state.HttpError('Некорректный список механизаторов смены', 422)
    for mixer, oper in crew.items():
        if not isinstance(mixer, str) or not mixer.strip() or len(mixer) > 200:
            raise state.HttpError('Некорректное название миксера в графике смен', 422)
        if not isinstance(oper, str) or not oper.strip() or len(oper) > 200:
            raise state.HttpError('Некорректная фамилия механизатора в графике смен', 422)


def check_manual_fields(kind, data):
    """Серверная проекция никогда не является полем обычного документа."""
    if kind not in state.VALID_KINDS or not isinstance(data, dict) or any(
            not isinstance(k, str) or k.lower().startswith('dairyplan') or k in ('autoMilk', 'milkSource', 'milkKg', 'milkAuto')
            for k in data):
        raise state.HttpError('Автоматические данные DairyPlan доступны только для чтения', 422)
    if kind == 'intake':
        _check_num(data.get('milk'), 'milk', gt=0, hi=120)
        binding = data.get('milkDp')
        if binding is not None:
            if not isinstance(binding, dict) or binding.keys() != {'kg', 'heads'}:
                raise state.HttpError('В привязке DairyPlan нужны исходные килограммы и поголовье (milkDp)', 422)
            milk = milk_dp_value(binding['kg'], binding['heads'])
            heads = data.get('heads')
            if (milk is None or not _is_num(heads) or heads != binding['heads'] or milk != data.get('milk')):
                raise state.HttpError('Привязка DairyPlan не соответствует надою и поголовью ведомости (milkDp)', 422)
    elif 'milkDp' in data:
        raise state.HttpError('Привязка надоя DairyPlan допустима только в ведомости', 422)


def validate_record(r):
    if not isinstance(r, dict):
        raise state.HttpError('Каждая запись должна быть JSON-объектом', 400)
    rid = r.get('id')
    kind = r.get('kind')
    if not isinstance(rid, str) or not state.ID_RE.match(rid):
        raise state.HttpError('Некорректный id записи', 400)
    if not isinstance(kind, str) or kind not in state.VALID_KINDS:
        raise state.HttpError('Некорректный тип записи: %r' % (kind,), 400)
    if kind == 'settings' and rid != 'settings':
        raise state.HttpError('Некорректный id настроек', 400)
    if rid == 'settings' and kind != 'settings':
        raise state.HttpError('Зарезервированный id: settings', 400)
    data = r.get('data')
    if data is None:
        data = {}
    if not isinstance(data, dict):
        raise state.HttpError('Поле data должно быть объектом', 400)
    check_manual_fields(kind, data)
    deleted = bool(r.get('deleted'))
    delete_op_id = r.get('deleteOpId')
    if delete_op_id is not None and (not deleted or not isinstance(delete_op_id, str) or
                                     not state.ID_RE.fullmatch(delete_op_id)):
        raise state.HttpError('Некорректный идентификатор операции удаления', 422)
    op_id = r.get('opId')
    if op_id is not None and (not isinstance(op_id, str) or not state.ID_RE.fullmatch(op_id)):
        raise state.HttpError('Некорректный идентификатор операции', 422)
    replace = r.get('replace', False)
    if type(replace) is not bool:
        raise state.HttpError('Поле replace должно быть логическим', 422)
    protect_intake_draft = r.get('protectIntakeDraft', False)
    if kind == 'intake' and not (replace or deleted) and type(protect_intake_draft) is not bool:
        raise state.HttpError('Поле protectIntakeDraft должно быть логическим', 422)
    if replace and (type(r.get('baseRev')) is not int or r['baseRev'] < 0):
        raise state.HttpError('Для замены из копии нужна ревизия baseRev (0 — записи нет)', 422)
    base_rev = r.get('baseRev', r.get('rev'))
    if isinstance(base_rev, bool) or not isinstance(base_rev, int) or base_rev < 0:
        base_rev = 0
    base = r.get('base')
    sent = r.get('sent')
    if not isinstance(sent, list) or len(sent) > 20 or any(
            not isinstance(x, dict) or not isinstance(x.get('at'), str) or not isinstance(x.get('data'), dict) for x in sent):
        sent = []
    seen_rev = r.get('seenRev')
    if isinstance(seen_rev, bool) or not isinstance(seen_rev, int) or seen_rev < 0:
        seen_rev = 0
    author = r.get('author')
    if author is not None and (not isinstance(author, str) or len(author) > 200):
        raise state.HttpError('Некорректное поле author', 400)
    updated_at = r.get('updatedAt')
    if updated_at is not None and (not isinstance(updated_at, str) or len(updated_at) > 64):
        raise state.HttpError('Некорректное поле updatedAt', 400)
    if not deleted:
        if kind == 'session':
            if data.get('date') not in (None, ''):
                _check_iso_date(data['date'])
            _check_num(data.get('loadNo'), 'loadNo', lo=1, hi=1000, integer=True)
            _check_num(data.get('dm'), 'dm', lo=0, hi=100)
            _check_num(data.get('ndf'), 'ndf', lo=0, hi=100)
            _check_num(data.get('mixmin'), 'mixmin', lo=0, hi=10000)
            _check_num(data.get('loadkg'), 'loadkg', lo=0, hi=1000000)
            samples = data.get('samples')
            if samples is not None:
                if not isinstance(samples, list) or len(samples) > 500:
                    raise state.HttpError('Некорректный список проб', 422)
                for smp in samples:
                    if not isinstance(smp, dict):
                        raise state.HttpError('Каждая проба должна быть объектом', 422)
                    sid = smp.get('id')
                    if sid is not None and (not isinstance(sid, str) or not state.ID_RE.fullmatch(sid)):
                        raise state.HttpError('Некорректный идентификатор пробы', 422)
                    w = smp.get('w')
                    if w is not None:
                        if not isinstance(w, list) or len(w) != 4:
                            raise state.HttpError('В пробе должно быть 4 массы сит', 422)
                        for x in w:
                            _check_num(x, 'масса на сите', lo=0, hi=100000)
                    _check_num(smp.get('point'), 'point', lo=0, hi=1000)
                    _check_num(smp.get('hours'), 'hours', lo=0, hi=1000)
                    _check_num(smp.get('refpct'), 'refpct', lo=0, hi=100)
                    _check_num(smp.get('refdm'), 'refdm', gt=0, hi=100)
        elif kind == 'intake':
            if data.get('date') not in (None, ''):
                _check_iso_date(data['date'])
            if data.get('stage') not in (None, '') and data.get('stage') not in state.VALID_STAGES:
                raise state.HttpError('Некорректная стадия группы', 422)
            _check_num(data.get('heads'), 'heads', gt=0, hi=1000000, integer=True)
            _check_num(data.get('fed'), 'fed', gt=0, hi=100000000)
            _check_num(data.get('dm'), 'dm', gt=0, hi=100)
            _check_num(data.get('ref'), 'ref', lo=0, hi=100000000)
            _check_num(data.get('refdm'), 'refdm', gt=0, hi=100)
            rn = data.get('refNone')
            if rn is not None and not isinstance(rn, bool):
                raise state.HttpError('Поле refNone должно быть логическим', 422)
            if rn and data.get('ref') is not None:
                raise state.HttpError('Остатки отмечены как «не взвешивали», но масса указана', 422)
            if data.get('mixer') not in (None, '') and (not isinstance(data.get('mixer'), str) or len(data['mixer']) > 200):
                raise state.HttpError('Некорректное название миксера', 422)
            _check_num(data.get('batchKg'), 'batchKg', gt=0, hi=1000000)
            _check_num(data.get('mixerFillPct'), 'mixerFillPct', gt=0, hi=300)
            _check_num(data.get('mixerFillMinPct'), 'mixerFillMinPct', gt=0, hi=300)
            _check_num(data.get('mixerFillMaxPct'), 'mixerFillMaxPct', gt=0, hi=300)
            _check_num(data.get('batchCount'), 'batchCount', gt=0, hi=100, integer=True)
            hs = data.get('headsSource')
            if hs not in (None, '') and hs not in state.VALID_HEADS_SOURCES:
                raise state.HttpError('Некорректный источник поголовья', 422)
            hm = data.get('headsManual')
            if hm is not None and not isinstance(hm, bool):
                raise state.HttpError('Поле headsManual должно быть логическим', 422)
            hr = data.get('headsRange')
            if hr is not None:
                if not isinstance(hr, list) or len(hr) != 2:
                    raise state.HttpError('Поле headsRange должно содержать 2 числа', 422)
                _check_num(hr[0], 'headsRange[0]', gt=0, hi=1000000, integer=True)
                _check_num(hr[1], 'headsRange[1]', gt=0, hi=1000000, integer=True)
                if hr[0] > hr[1]:
                    raise state.HttpError('Минимум headsRange не может быть больше максимума', 422)
            fe = data.get('fedEstimated')
            if fe is not None and not isinstance(fe, bool):
                raise state.HttpError('Поле fedEstimated должно быть логическим', 422)
            fm = data.get('fedManual')
            if fm is not None and not isinstance(fm, bool):
                raise state.HttpError('Поле fedManual должно быть логическим', 422)
            fen = data.get('fedEstimatedNote')
            if fen not in (None, '') and (not isinstance(fen, str) or len(fen) > 500):
                raise state.HttpError('Некорректное примечание fedEstimatedNote', 422)
            for bkey in ('headsIncomplete', 'headsPartial'):
                bval = data.get(bkey)
                if bval is not None and not isinstance(bval, bool):
                    raise state.HttpError('Поле %s должно быть логическим' % bkey, 422)
            for skey in ('headsIncompleteNote', 'headsPartialNote'):
                sval = data.get(skey)
                if sval not in (None, '') and (not isinstance(sval, str) or len(sval) > 500):
                    raise state.HttpError('Некорректное примечание %s' % skey, 422)
        elif kind == 'manure':
            if data.get('date') not in (None, ''):
                _check_iso_date(data['date'])
            w = data.get('w')
            if w is not None:
                if not isinstance(w, list) or len(w) != 3:
                    raise state.HttpError('В промывке должно быть 3 массы сит', 422)
                for x in w:
                    _check_num(x, 'масса навоза', lo=0, hi=100000)
            _check_num(data.get('starch'), 'starch', lo=0, hi=100)
            _check_num(data.get('cows'), 'cows', gt=0, hi=100000, integer=True)
        elif kind == 'dm':
            if data.get('date') not in (None, ''):
                _check_iso_date(data['date'])
            method = data.get('method')
            if method not in (None, '', 'dry', 'direct'):
                raise state.HttpError('Некорректный способ замера СВ', 422)
            storage = data.get('storage')
            if storage not in (None, '', 'bunker', 'bag', 'balage'):
                raise state.HttpError('Некорректный тип хранения корма', 422)
            _check_num(data.get('dm'), 'dm', gt=0, hi=100)
            _check_num(data.get('rationDm'), 'rationDm', gt=0, hi=100)
            _check_num(data.get('batchKg'), 'batchKg', gt=0, hi=1000000)
            reps = data.get('reps')
            if reps is not None:
                if not isinstance(reps, list) or len(reps) > 10:
                    raise state.HttpError('Некорректный список повторностей СВ', 422)
                for rep in reps:
                    if not isinstance(rep, dict):
                        raise state.HttpError('Каждая повторность СВ должна быть объектом', 422)
                    _check_num(rep.get('tare'), 'тара', lo=0, hi=100000)
                    _check_num(rep.get('wet'), 'сырая масса', lo=0, hi=100000)
                    _check_num(rep.get('dry'), 'сухая масса', lo=0, hi=100000)
            tags = data.get('tags')
            if tags is not None and not isinstance(tags, dict):
                raise state.HttpError('Поле tags должно быть объектом', 422)
        elif kind == 'walk':
            if data.get('date') not in (None, ''):
                _check_iso_date(data['date'])
            stage = data.get('stage')
            if stage not in (None, '') and stage not in state.VALID_STAGES:
                raise state.HttpError('Некорректная стадия группы', 422)
            _check_num(data.get('afterFeedHours'), 'afterFeedHours', lo=0, hi=24)
            _check_num(data.get('chewing'), 'chewing', lo=0, hi=100000, integer=True)
            _check_num(data.get('resting'), 'resting', lo=0, hi=100000, integer=True)
            _check_num(data.get('chewsPerBolus'), 'chewsPerBolus', lo=1, hi=200)
            scores = data.get('scores')
            if scores is not None:
                if not isinstance(scores, list) or len(scores) != 5:
                    raise state.HttpError('В оценке навоза должно быть 5 баллов (1–5)', 422)
                for x in scores:
                    _check_num(x, 'балл навоза', lo=0, hi=100000, integer=True)
        elif kind == 'event':
            _validate_event_data(data)
        elif kind == 'kepler_day':
            _validate_kepler_day_data(rid, data)
        elif kind == 'shift':
            _validate_shift_data(rid, data)
        elif kind == 'settings':
            group_keys = data.get('groupKeys', {})
            if (not isinstance(group_keys, dict) or len(group_keys) > 500 or
                    any(not isinstance(k, str) or not k or not isinstance(v, str) or
                        not v.startswith(('legacy:', 'new:')) or len(v) > 220 for k, v in group_keys.items()) or
                    len(set(group_keys.values())) != len(group_keys)):
                raise state.HttpError('Некорректные или повторные ключи кормовых групп', 422)
            for lk in ('groups', 'mixers', 'opers', 'users'):
                lv = data.get(lk)
                if lv is not None:
                    if not isinstance(lv, list) or len(lv) > 500 or any(not isinstance(it, str) for it in lv):
                        raise state.HttpError('Список «%s» должен состоять из строк' % lk, 422)
            gtypes = data.get('groupTypes')
            if gtypes is not None:
                if not isinstance(gtypes, dict) or len(gtypes) > 500:
                    raise state.HttpError('Некорректный справочник типов групп', 422)
                for gk, gv in gtypes.items():
                    if not isinstance(gk, str) or gv not in state.VALID_STAGES:
                        raise state.HttpError('Некорректный тип группы для «%s»' % gk, 422)
            mspecs = data.get('mixerSpecs')
            if mspecs is not None:
                if not isinstance(mspecs, dict) or len(mspecs) > 500:
                    raise state.HttpError('Некорректный справочник миксеров', 422)
                for mk, mv in mspecs.items():
                    if not isinstance(mk, str):
                        raise state.HttpError('Некорректное название миксера', 422)
                    if isinstance(mv, dict):
                        _check_num(mv.get('volumeM3'), 'объём миксера %s' % mk, gt=0, hi=200)
                        _check_num(mv.get('maxKg'), 'макс. загрузка миксера %s' % mk, gt=0, hi=100000)
                    else:
                        _check_num(mv, 'объём миксера %s' % mk, gt=0, hi=200)
            aliases = data.get('mixerAliases')
            if aliases is not None:
                if not isinstance(aliases, dict) or len(aliases) > 500 or any(
                        not isinstance(x, str) or len(x) > 200 for kv in aliases.items() for x in kv):
                    raise state.HttpError('Некорректный список прежних названий миксеров', 422)
            feeds = data.get('feeds')
            if feeds is not None:
                if not isinstance(feeds, list) or len(feeds) > 200:
                    raise state.HttpError('Некорректный список основных кормов', 422)
                for f in feeds:
                    if not isinstance(f, dict) or not isinstance(f.get('name'), str):
                        raise state.HttpError('Каждый корм в списке feeds должен быть объектом с полем name', 422)
                    _check_num(f.get('rationDm'), 'rationDm', gt=0, hi=100)
                    _check_num(f.get('targetDmKg'), 'targetDmKg', gt=0, hi=1000000)
                    _check_num(f.get('harvestYear'), 'harvestYear', lo=2000, hi=2100, integer=True)
                    _check_num(f.get('minDm'), 'minDm', gt=0, hi=100)
                    _check_num(f.get('maxDm'), 'maxDm', gt=0, hi=100)
            kgroups = data.get('keplerGroups')
            if kgroups is not None:
                if not isinstance(kgroups, dict) or len(kgroups) > 500:
                    raise state.HttpError('Некорректный справочник групп Kepler', 422)
                for kid, kv in kgroups.items():
                    if not isinstance(kid, str) or not kid.strip() or len(kid) > 40:
                        raise state.HttpError('Некорректный идентификатор группы Kepler', 422)
                    if not isinstance(kv, dict):
                        raise state.HttpError('Запись сопоставления группы Kepler должна быть объектом', 422)
                    for sk in ('name', 'localGroup'):
                        sv = kv.get(sk)
                        if sv is not None and (not isinstance(sv, str) or len(sv) > 200):
                            raise state.HttpError('Некорректное название группы Kepler (%s)' % sk, 422)
                    if 'enabled' in kv and not isinstance(kv.get('enabled'), bool):
                        raise state.HttpError('Поле enabled для группы Kepler должно быть логическим', 422)
            fsched = data.get('feedingSchedule')
            if fsched is not None:
                if not isinstance(fsched, dict) or len(fsched) > 500:
                    raise state.HttpError('Некорректный график раздач feedingSchedule', 422)
                for gk, times in fsched.items():
                    if not isinstance(gk, str) or not gk.strip() or len(gk) > 200:
                        raise state.HttpError('Некорректное название группы в feedingSchedule', 422)
                    if not isinstance(times, list) or not (1 <= len(times) <= 4):
                        raise state.HttpError('График группы «%s» должен содержать от 1 до 4 времён раздачи' % gk, 422)
                    for tv in times:
                        _check_hhmm(tv, 'время раздачи (%s)' % gk)
            fstages = data.get('feedStages')
            if fstages is not None:
                if not isinstance(fstages, dict) or len(fstages) > 200:
                    raise state.HttpError('Некорректный справочник feedStages', 422)
                for fk, stgs in fstages.items():
                    if not isinstance(fk, str) or not fk.strip() or len(fk) > 200:
                        raise state.HttpError('Некорректное название корма в feedStages', 422)
                    if not isinstance(stgs, list) or len(stgs) > 20 or any(s not in state.VALID_STAGES for s in stgs):
                        raise state.HttpError('Некорректный список стадий для корма «%s»' % fk, 422)
            smap = data.get('shiftMap')
            if smap is not None:
                if not isinstance(smap, dict) or len(smap) > 400:
                    raise state.HttpError('Некорректный справочник смен shiftMap', 422)
                for dk, op in smap.items():
                    if not isinstance(dk, str) or not dk.strip() or len(dk) > 40 or not isinstance(op, str) or len(op) > 200:
                        raise state.HttpError('Некорректная запись в shiftMap', 422)
    return {
        'id': rid,
        'kind': kind,
        'data': data,
        'deleted': deleted,
        'deleteOpId': delete_op_id,
        'opId': op_id,
        'replace': replace,                                    # явная замена из копии: без слияния, с проверкой baseRev
        'protectIntakeDraft': kind == 'intake' and not (replace or deleted) and protect_intake_draft,
        'author': author or '',
        'updatedAt': updated_at or '',
        'baseRev': base_rev,                                   # ревизия, с которой начали правку
        'seenRev': seen_rev,                                   # до какой ревизии клиент видел базу, если baseRev неизвестна
        'sent': sent,                                          # прежние правки, на отправку которых не пришёл ответ
        'base': base if isinstance(base, dict) else None,      # с каких данных начали правку, если на сервере их нет
    }
