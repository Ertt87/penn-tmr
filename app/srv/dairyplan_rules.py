"""Протокол DairyPlan v1. Проверки без доступа к БД, массы в целых граммах."""
import datetime as dt
import hashlib
import json
import re
from decimal import Decimal

from srv import state

IDENTITY = ('sourceId', 'sourceEpoch', 'streamId', 'scope')
SIGNALS = ('anomaly', 'gap', 'missing', 'repeat', 'cancel')
ARCHIVE = ('archive_mses', 'archive_group')
MAX_SEQ = 9007199254740991


class Error(state.HttpError):
    def __init__(self, message, code='invalid', status=422):
        super().__init__(message, status)
        self.code = code


def require(condition, message='Неверный формат данных DairyPlan'):
    if not condition:
        raise Error(message)


def keys(obj, required, optional=''):
    need = set(required.split())
    require(isinstance(obj, dict) and need <= obj.keys() <= need.union(optional.split()),
            'Проверьте обязательные и лишние поля')


def integer(value, lo=1, hi=MAX_SEQ):
    require(type(value) is int and lo <= value <= hi, 'Ожидается целое число в допустимом диапазоне')
    return value


def identifier(value):
    require(isinstance(value, str) and state.ID_RE.fullmatch(value), 'Некорректный идентификатор')
    return value


def label(value):
    require(isinstance(value, str) and 0 < len(value) <= 500 and value.strip() == value
            and value.isprintable(), 'Нужен непустой текст без управляющих символов')
    return value


def encode(obj):
    try:
        result = json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
        result.encode('utf-8')
        return result
    except (ValueError, RecursionError):
        raise Error('Некорректное значение JSON')


def digest(obj):
    return hashlib.sha256(encode(obj).encode('utf-8')).hexdigest()


def parse_date(value):
    try:
        if isinstance(value, str) and re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}', value):
            day = dt.date.fromisoformat(value)
            if 1900 <= day.year <= 9998:
                return day
    except ValueError:
        pass
    raise Error('Некорректная хозяйственная дата')


def instant(value, cfg):
    try:
        if (isinstance(value, str) and value.endswith(cfg['offset'])
                and re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[+-][0-9]{2}:[0-9]{2}', value)):
            x = dt.datetime.fromisoformat(value)
            if 1900 <= x.year <= 9998:
                return x
    except ValueError:
        pass
    raise Error('Проверьте время и смещение часового пояса')


def clock(value):
    require(isinstance(value, str) and state.TIME_HM_RE.fullmatch(value), 'Нужны часы и минуты ЧЧ:ММ')
    return int(value[:2]) * 60 + int(value[3:])


def farm_day(moment, cfg):
    local = moment.astimezone(instant('2000-01-01T00:00:00' + cfg['offset'], cfg).tzinfo)
    return (local - dt.timedelta(minutes=clock(cfg['dayStart']))).date().isoformat()


def window(day, cfg, slot):
    base = instant(day + 'T' + cfg['dayStart'] + ':00' + cfg['offset'], cfg)
    start = base + dt.timedelta(minutes=(clock(slot['start']) - clock(cfg['dayStart'])) % 1440)
    end = start + dt.timedelta(minutes=(clock(slot['end']) - clock(slot['start'])) % 1440)
    return start, end


def config_at(configs, day):
    return next((c for c in reversed(configs) if c['from'] <= day), None)


def slot_by_id(cfg, name):
    slot = next((s for s in cfg['slots'] if s['id'] == name), None) if cfg else None
    require(slot, 'Интервал отсутствует в календаре')
    return slot


def validate_config(c, configs):
    keys(c, 'version sourceId sourceEpoch streamId scope from offset dayStart schedule staleSeconds '
            'graceMinutes toleranceG allowZero slots mappings')
    require(integer(c['version']) == len(configs) + 1, 'Нужна следующая версия настроек')
    for key in IDENTITY:
        identifier(c[key])
    parse_date(c['from'])
    require(isinstance(c['offset'], str) and re.fullmatch(r'[+-](?:0[0-9]|1[0-4]):[0-5][0-9]', c['offset']))
    clock(c['dayStart'])
    require(c['offset'] != '-00:00' and c['offset'][1:] <= '14:00')
    integer(c['schedule'], 0, 65535)
    integer(c['staleSeconds'], 10, 86400)
    integer(c['graceMinutes'], 0, 1440)
    integer(c['toleranceG'], 0, 1000000)
    require(type(c['allowZero']) is bool)
    if configs:
        prev = configs[-1]
        require(c['from'] > prev['from'], 'Периоды должны идти в порядке дат')
        require(all(c[k] == prev[k] for k in IDENTITY + ('offset', 'dayStart')),
                'Нельзя переопределять привязку журнала и границу суток')
    require(isinstance(c['slots'], list) and 1 <= len(c['slots']) <= 24)
    names, windows = set(), []
    for slot in c['slots']:
        keys(slot, 'id start end')
        name = identifier(slot['id'])
        start, end = window('2000-01-01', c, slot)
        require(start < end <= instant('2000-01-02T' + c['dayStart'] + ':00' + c['offset'], c))
        require(name not in names and all(end <= a or b <= start for a, b in windows),
                'Повтор или пересечение плановых доек')
        names.add(name)
        windows.append((start, end))
    rows = c['mappings']
    require(isinstance(rows, list) and 1 <= len(rows) <= 500)
    known = {m['groupId'].casefold(): m['groupId'] for cfg in configs for m in cfg['mappings']}
    for row in rows:
        keys(row, 'group groupId name')
        integer(row['group'], 0, 999999)
        gid = identifier(row['groupId'])
        name = label(row['name'])
        require(len(name) <= 200 and known.get(gid.casefold(), gid) == gid,
                'Проверьте длину имени и регистр постоянного кода')
    require(all(len({str(m[k]).casefold() for m in rows}) == len(rows) for k in ('group', 'groupId', 'name')),
            'Привязки должны быть однозначными в обе стороны')


def validate_event(e, cfg):
    keys(e, 'schema sourceId sourceEpoch streamId scope seq configVersion type payload')
    integer(e['schema'], 1, 1)
    seq = integer(e['seq'])
    kind, p = e['type'], e['payload']
    require(isinstance(p, dict))
    if kind == 'mses':
        keys(p, 'schedule session start end checked total unit', 'numMkTotal numReattach factId basis')
        for k in ('schedule', 'session', 'numMkTotal', 'numReattach'):
            if k in p:
                integer(p[k], 0)
        for k in ('start', 'end', 'checked'):
            instant(p[k], cfg)
        require(isinstance(p['total'], str) and isinstance(p['unit'], str))
    elif kind == 'groups':
        keys(p, 'msesSeq dataVersion coverage verified evidence rows', 'factId basis')
        integer(p['msesSeq'], 1, seq - 1)
        identifier(p['dataVersion'])
        identifier(p['coverage'])
        require(type(p['verified']) is bool and isinstance(p['evidence'], str) and len(p['evidence']) <= 500)
        require(isinstance(p['rows'], list) and len(p['rows']) <= 500)
        for row in p['rows']:
            keys(row, 'group mass unit count first last')
            integer(row['group'], 0, 999999)
            integer(row['count'], -10000000, 10000000)
            require(isinstance(row['mass'], str) and isinstance(row['unit'], str))
            instant(row['first'], cfg)
            instant(row['last'], cfg)
        p['rows'] = sorted(p['rows'], key=lambda r: r['group'])
    elif kind in ARCHIVE:
        validate_archive(kind, p, cfg)
    elif kind in SIGNALS:
        keys(p, 'factId reason', 'date slot msesSeq')
        label(p['reason'])
        require(('date' in p) == ('slot' in p) and not ('date' in p and 'msesSeq' in p))
        if 'msesSeq' in p:
            integer(p['msesSeq'], 1, seq - 1)
        elif 'date' in p:
            parse_date(p['date'])
            identifier(p['slot'])
        require(kind != 'repeat' or 'msesSeq' in p or 'date' in p)
    else:
        raise Error('Неизвестный тип события')
    if 'factId' in p or 'basis' in p:
        identifier(p.get('factId'))
        if kind not in SIGNALS:
            label(p.get('basis'))


def validate_archive(kind, p, cfg):
    if kind == 'archive_mses':
        keys(p, 'date schedule session start end checked total unit', 'numMkTotal numReattach endClock')
        for k in ('schedule', 'session', 'numMkTotal', 'numReattach'):
            if k in p:
                integer(p[k], 0)
        instant(p['checked'], cfg)
        times, mass = ('start', 'end'), p['total']
    else:
        keys(p, 'date group mass unit count first last')
        integer(p['group'], 0, 999999)
        integer(p['count'], -10000000, 10000000)
        times, mass = ('first', 'last'), p['mass']
    parse_date(p['date'])
    for k in times:
        if p[k] is not None:
            instant(p[k], cfg)
    if kind == 'archive_mses' and p['start'] is not None:
        require(p['date'] == p['start'][:10], 'Дата сводки должна совпадать с исходной датой начала')
    if 'endClock' in p:
        require(p['endClock'] == '24:00' and p['end'] and p['end'][11:19] == '00:00:00',
                'Ожидается полночь для исходного времени 24:00')
    require(isinstance(mass, str) and isinstance(p['unit'], str))
    try:
        grams(mass, p['unit'])
    except ValueError as exc:
        raise Error('Некорректная масса архивной строки', str(exc)) from exc


def grams(mass, unit):
    if unit not in ('kg', 'g') or not re.fullmatch(r'[0-9]{1,10}(?:\.[0-9]{1,9})?', mass):
        raise ValueError('invalid_mass_or_unit')
    value = Decimal(mass) * (1000 if unit == 'kg' else 1)
    if value != int(value):
        raise ValueError('mass_precision')
    return int(value)


def subject(e, ref=None):
    """Номер доставки и адрес архивного экземпляра не меняют предметную версию."""
    kind = e['type']
    p = dict(e['payload'])
    if kind in ('groups', 'mses'):
        p.pop('basis', None)
        if kind == 'groups':
            p.pop('msesSeq')
            p['evidence'] = bool(p['evidence'].strip())
            p['rows'] = [_normalized(row) for row in p['rows']]
        else:
            try:
                p['total'], p['unit'] = grams(p['total'], p['unit']), 'g'
            except ValueError:
                pass
    return digest([kind, e['configVersion'], ref, p])


def _normalized(row):
    try:
        return dict(row, mass=grams(row['mass'], row['unit']), unit='g')
    except ValueError:
        return row


def pair(cfg, close, batch):
    """Возвращает контроль массы и причину блокировки даже для непригодного комплекта."""
    control = {}
    try:
        rows = batch['rows']
        control['totalG'] = grams(close['total'], close['unit'])
        amounts = [grams(r['mass'], r['unit']) for r in rows]
        control['sumG'] = sum(amounts)
        control['residualG'] = control['totalG'] - control['sumG']
    except ValueError as exc:
        return control, str(exc)
    if not batch['verified'] or not batch['evidence'].strip():
        return control, 'unverified'
    if batch['coverage'] != cfg['scope']:
        return control, 'coverage'
    if [r['group'] for r in rows] != sorted(m['group'] for m in cfg['mappings']):
        return control, 'group_set'
    if any(r['count'] < 0 for r in rows):
        return control, 'negative_count'
    if not all(close['start'] <= r['first'] <= r['last'] <= close['end'] for r in rows):
        return control, 'outside_session'
    if not cfg['allowZero'] and (0 in amounts or not control['totalG']):
        return control, 'zero_unconfirmed'
    if abs(control['residualG']) > cfg['toleranceG']:
        return control, 'balance'
    return control, None
