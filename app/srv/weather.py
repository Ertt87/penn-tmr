# -*- coding: utf-8 -*-
"""Погода на улице: почасовые данные ближайшей метеостанции (Meteostat), сложенные в сутки по местному времени.

Наружу уходит только номер станции. Населённый пункт выбирают в «Настройках», его номер хранится в config.json,
остальное о нём — в static/places.json (собирает make_places.py). База не меняется: сутки лежат в weather_cache.json.
"""
import csv
import datetime
import gzip
import http.client
import io
import json
import os
import threading
import time
import urllib.error
import urllib.request
import zlib

from srv import state
from srv.validator import _check_iso_date

BASE_URL = 'https://data.meteostat.net'
TIMEOUT_S = 10
REFRESH_S = 6 * 3600         # файл станции обновляют раз в сутки, чаще спрашивать незачем
RETRY_S = 15 * 60            # после неудачи не ждём сеть на каждом открытии экрана
MIN_HOURS = 18               # по половине суток среднюю не считаем
MAX_YEARS = 4
MAX_PACKED, MAX_PLAIN = 4 << 20, 32 << 20
CALCULATED = ('dwd_mosmix', 'metno_forecast')        # расчёт погодной службы для точки станции, а не её термометр

_LOCK = threading.Lock()
_places = None
_cache = None                # {'path': файл, 'body': {station, utc, years: {год: {etag, at, calc, days}}}}
_retry_at = 0.0
_last_error = ''
_now = time.time


def _all_places():
    global _places
    if _places is None:
        with open(os.path.join(state.STATIC, 'places.json'), encoding='utf-8') as f:
            raw = json.load(f)
        _places = {p[0]: {'id': p[0], 'name': p[1], 'region': raw['regions'][p[2]], 'utc': p[3], 'station': p[4],
                          'stationName': raw['stations'].get(p[4]) or '', 'km': p[5]} for p in raw['places']}
    return _places


def _known(place_id):
    return isinstance(place_id, int) and not isinstance(place_id, bool) and place_id in _all_places()


def current_place():
    w = state.CONFIG.get('weather')
    pid = w.get('place') if isinstance(w, dict) else None
    return _all_places()[pid] if pid is not None and _known(pid) else None


def _cache_path():
    return os.path.join(state.DATA, 'weather_cache.json')


def _cache_for(place):
    """Сохранённые сутки этой станции. Другая папка данных, станция или пояс — начинаем заново."""
    global _cache
    path = _cache_path()
    if _cache is None or _cache['path'] != path:
        try:
            with open(path, encoding='utf-8') as f:
                body = json.load(f)
            years = body['years']
            good = {y: e for y, e in years.items() if isinstance(e, dict) and isinstance(e.get('days'), dict) and isinstance(e.get('at'), (int, float))}
            body = {'station': body.get('station'), 'utc': body.get('utc'), 'years': good}
        except (OSError, ValueError, TypeError, KeyError, AttributeError):
            body = {}
        _cache = {'path': path, 'body': body}
    if _cache['body'].get('station') != place['station'] or _cache['body'].get('utc') != place['utc']:
        _cache['body'] = {'station': place['station'], 'utc': place['utc'], 'years': {}}
    return _cache['body']


def _save_cache():
    path = _cache['path']
    tmp = '%s.tmp.%d.%d' % (path, os.getpid(), threading.get_ident())
    try:
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(_cache['body'], f, ensure_ascii=False, separators=(',', ':'))
        os.replace(tmp, path)
    except OSError:
        pass                 # не записалось на диск — до перезапуска хватит памяти


def _download(station, year, etag):
    """Файл станции за год и его метка. None — не изменился, пустой — такого файла нет (год только начался)."""
    req = urllib.request.Request('%s/hourly/%d/%s.csv.gz' % (BASE_URL, year, station), headers={'User-Agent': 'TMRSieve/' + state.VERSION})
    if etag:
        req.add_header('If-None-Match', etag)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_S) as r:
            packed = r.read(MAX_PACKED + 1)
            if len(packed) > MAX_PACKED:
                raise ValueError('слишком большой файл')
            return packed, r.headers.get('ETag') or ''
    except urllib.error.HTTPError as e:
        with e:
            if e.code == 304:
                return None, etag
            if e.code == 404:
                return b'', ''
            raise


def _number(text, lo, hi):
    try:
        v = float(text)
    except (TypeError, ValueError):
        return None
    return v if lo <= v <= hi else None


def _parse(packed, utc):
    """Часы по UTC → местные сутки: [часов, сумма, минимум, максимум, часов с влажностью, её сумма]. И расчёт это или замеры."""
    with gzip.GzipFile(fileobj=io.BytesIO(packed)) as z:
        plain = z.read(MAX_PLAIN + 1)
    if len(plain) > MAX_PLAIN:
        raise ValueError('слишком большой файл')
    rows = csv.DictReader(io.StringIO(plain.decode('utf-8')))
    if not {'year', 'month', 'day', 'hour', 'temp'} <= set(rows.fieldnames or ()):
        raise ValueError('нет нужных столбцов')
    days, hours, calc, shift = {}, 0, 0, datetime.timedelta(hours=utc)
    for r in rows:
        t = _number(r['temp'], -90, 65)
        if t is None:
            continue
        try:
            day = (datetime.datetime(int(r['year']), int(r['month']), int(r['day']), int(r['hour'])) + shift).date().isoformat()
        except (TypeError, ValueError, OverflowError):
            continue
        d = days.setdefault(day, [0, 0.0, t, t, 0, 0.0])
        d[0] += 1
        d[1] += t
        d[2] = min(d[2], t)
        d[3] = max(d[3], t)
        rh = _number(r.get('rhum'), 0, 100)
        if rh is not None:
            d[4] += 1
            d[5] += rh
        hours += 1
        calc += r.get('temp_source') in CALCULATED
    return {k: [v[0], round(v[1], 1), v[2], v[3], v[4], round(v[5], 1)] for k, v in days.items()}, calc * 2 > hours


def _stale(entry, year, now):
    if entry is None:
        return True
    # Прошлый год меняется ещё несколько дней после Нового года, дальше он закрыт навсегда.
    closed = datetime.datetime(year + 1, 1, 8).timestamp()
    return entry['at'] < closed and abs(now - entry['at']) >= REFRESH_S


def _refresh(body, place, years, now):
    """Скачать годы, которых нет или которые устарели. Возвращает текст ошибки или пустую строку."""
    global _retry_at, _last_error
    todo = [y for y in years if _stale(body['years'].get(str(y)), y, now)]
    if not todo:
        return ''
    if now < _retry_at:
        return _last_error
    _last_error, changed = '', False
    for y in todo:
        old = body['years'].get(str(y))
        try:
            packed, etag = _download(place['station'], y, old.get('etag') if old else '')
            if packed:
                days, calc = _parse(packed, place['utc'])
                body['years'][str(y)] = {'etag': etag, 'at': now, 'calc': calc, 'days': days}
            elif old:
                old['at'] = now
            else:
                body['years'][str(y)] = {'etag': '', 'at': now, 'calc': False, 'days': {}}
            changed = True
        except (OSError, http.client.HTTPException) as e:
            _last_error = 'Сервис погоды прислал незнакомые данные' if isinstance(e, gzip.BadGzipFile) else 'Нет связи с сервисом погоды'
        except (ValueError, EOFError, csv.Error, zlib.error):
            _last_error = 'Сервис погоды прислал незнакомые данные'
        if _last_error:
            _retry_at = now + RETRY_S
            break
    if changed:
        _save_cache()
    return _last_error


def weather_info(date_from='', date_to=''):
    """Погода за период (без периода — за вчера и сегодня). Сутки: [средняя, минимум, максимум, влажность]."""
    if date_from or date_to:
        _check_iso_date(date_from, 'начало периода')
        _check_iso_date(date_to, 'конец периода')
    place = current_place()
    if place is None:
        return {'place': None, 'days': {}, 'last': '', 'calculated': False, 'error': ''}
    now = _now()
    today = datetime.date.fromtimestamp(now)
    # Будущие дни в файле — прогноз, их не отдаём.
    b = min(datetime.date.fromisoformat(date_to), today) if date_to else today
    a = max(datetime.date.fromisoformat(date_from), datetime.date(today.year - MAX_YEARS + 1, 1, 1)) if date_from else today - datetime.timedelta(days=1)
    # Год файла — по UTC: ночь на 1 января местного времени лежит в файле прошлого года.
    shift, first = datetime.timedelta(hours=place['utc']), datetime.datetime.min.time()
    years = range((datetime.datetime.combine(a, first) - shift).year, (datetime.datetime.combine(b, first) + datetime.timedelta(hours=23) - shift).year + 1)
    with _LOCK:
        body = _cache_for(place)
        error = _refresh(body, place, years, now)
        sums = {}
        for entry in body['years'].values():
            for d, v in entry['days'].items():
                m = sums.get(d)
                sums[d] = v if m is None else [m[0] + v[0], m[1] + v[1], min(m[2], v[2]), max(m[3], v[3]), m[4] + v[4], m[5] + v[5]]
        calculated = any(e.get('calc') for e in body['years'].values())
    full = {d: v for d, v in sums.items() if v[0] >= MIN_HOURS and d <= today.isoformat()}
    return {
        'place': {k: v for k, v in place.items() if k != 'utc'},
        'days': {d: [round(v[1] / v[0], 1), v[2], v[3], round(v[5] / v[4]) if v[4] else None] for d, v in sorted(full.items()) if a.isoformat() <= d <= b.isoformat()},
        'last': max(full) if full else '',
        'calculated': calculated,
        'error': error,
    }


def configure_weather(place_id, clear=False):
    global _cache, _retry_at
    if not clear and not _known(place_id):
        raise state.HttpError('Такого населённого пункта нет в списке', 422)
    with _LOCK:
        state.save_config_updates({'weather': {} if clear else {'place': place_id}})
        _retry_at = 0.0
        if clear:
            _cache = None
            try:
                os.remove(_cache_path())
            except OSError:
                pass
    return {'place': current_place()}
