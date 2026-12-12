# -*- coding: utf-8 -*-
"""Граничная валидация входящих записей и числовых/календарных полей."""
import datetime
import math

from srv import state


def _is_num(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)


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
    deleted = bool(r.get('deleted'))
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
            fen = data.get('fedEstimatedNote')
            if fen not in (None, '') and (not isinstance(fen, str) or len(fen) > 500):
                raise state.HttpError('Некорректное примечание fedEstimatedNote', 422)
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
        elif kind == 'settings':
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
    return {
        'id': rid,
        'kind': kind,
        'data': data,
        'deleted': deleted,
        'author': author or '',
        'updatedAt': updated_at or '',
    }
