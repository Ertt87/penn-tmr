# -*- coding: utf-8 -*-
"""Список населённых пунктов для погоды: app/static/places.json. Запускать, только если список пора обновить:
станции Meteostat со временем закрываются.

    python -X utf8 make_places.py ПАПКА        # исходники (около 90 МБ) скачаются в эту папку, если их там нет

Источники: GeoNames (CC BY 4.0) и Meteostat (CC BY 4.0).
"""
import collections
import datetime
import io
import json
import math
import os
import re
import sqlite3
import sys
import urllib.request
import zipfile

ROOT = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(ROOT, 'app', 'static', 'places.json')
COUNTRIES = ('RU', 'BY', 'KZ')
GEO = 'https://download.geonames.org/export/dump/'
SOURCES = {'cities5000.zip': GEO + 'cities5000.zip', 'admin1.txt': GEO + 'admin1CodesASCII.txt', 'timeZones.txt': GEO + 'timeZones.txt',
           'stations.db': 'https://data.meteostat.net/stations.db'}
SOURCES.update({'names-%s.zip' % c: GEO + 'alternatenames/%s.zip' % c for c in COUNTRIES})
CYR = re.compile(r'^[А-ЯЁ][А-Яа-яЁё0-9 .()«»-]*$')
FRESH_DAYS = 3          # у рабочей станции есть данные хотя бы за последние дни
STATION_NAME_KM = 12    # станция называется по самому крупному населённому пункту в этом круге
REGION_FIX = {'Ставрополье': 'Ставропольский край', 'Сахалин': 'Сахалинская область', 'Хакасская республика': 'Республика Хакасия',
              'Ингушская республика': 'Республика Ингушетия', 'Карельская республика': 'Республика Карелия', 'Республика Удмуртия': 'Удмуртская Республика',
              'Республика Чувашия': 'Чувашская Республика', 'Республика Карачаево-Черкессия': 'Карачаево-Черкесская Республика',
              'Республика Кабардино-Балкария': 'Кабардино-Балкарская Республика', 'Кемеровская Область-Кузбасс': 'Кемеровская область',
              'Еврейская АО': 'Еврейская автономная область'}


def km(a, b, c, d):
    r = math.pi / 180
    h = math.sin((c - a) * r / 2) ** 2 + math.cos(a * r) * math.cos(c * r) * math.sin((d - b) * r / 2) ** 2
    return 12742 * math.asin(math.sqrt(h))


def region_name(name):
    name = REGION_FIX.get(name, name)
    for word in ('Область', 'Край', 'Автономный Округ'):
        name = name.replace(word, word.lower())
    return re.sub(r'\bАО$', 'автономный округ', name)


def fetch(folder):
    os.makedirs(folder, exist_ok=True)
    for name, url in SOURCES.items():
        path = os.path.join(folder, name)
        if os.path.exists(path):
            continue
        print('Скачиваю', url, flush=True)
        req = urllib.request.Request(url, headers={'User-Agent': 'make-places/1.0'})
        with urllib.request.urlopen(req, timeout=60) as r, open(path + '.part', 'wb') as f:
            for chunk in iter(lambda: r.read(1 << 20), b''):
                f.write(chunk)
        os.replace(path + '.part', path)


def zip_rows(folder, archive, member):
    with zipfile.ZipFile(os.path.join(folder, archive)) as z:
        with io.TextIOWrapper(z.open(member), encoding='utf-8') as f:
            for line in f:
                yield line.rstrip('\n').split('\t')


def text_rows(folder, name):
    with open(os.path.join(folder, name), encoding='utf-8') as f:
        for line in f:
            yield line.rstrip('\n').split('\t')


def russian_names(folder, wanted):
    """Русское название по номеру GeoNames: сначала помеченное как основное и без сокращений, устаревшие и разговорные не берём."""
    best = {}
    for c in COUNTRIES:
        for r in zip_rows(folder, 'names-%s.zip' % c, c + '.txt'):
            if r[1] not in wanted or r[2] != 'ru' or not CYR.match(r[3]):
                continue
            flags = (r + [''] * 8)[4:8]
            if flags[2] == '1' or flags[3] == '1':
                continue
            rank = ('.' not in r[3], flags[0] == '1', flags[1] != '1')
            if r[1] not in best or rank > best[r[1]][0]:
                best[r[1]] = (rank, r[3])
    return {k: v[1] for k, v in best.items()}


def offsets(folder):
    """Сдвиг от UTC в часах. В этих странах часы не переводят, поэтому хватает одного числа."""
    out = {}
    for r in text_rows(folder, 'timeZones.txt'):
        if r[0] in COUNTRIES:
            if r[2] != r[3] or float(r[2]) != int(float(r[2])):
                raise SystemExit('Пояс %s с переводом часов или нецелым сдвигом: одного числа мало' % r[1])
            out[r[1]] = int(float(r[2]))
    return out


def stations(folder):
    """Станции со свежими почасовыми данными, у которых есть и температура, и влажность, и прошлый год."""
    con = sqlite3.connect(os.path.join(folder, 'stations.db'))
    try:
        last = con.execute("SELECT max(end) FROM inventory WHERE provider = 'hourly' AND parameter = 'temp'").fetchone()[0]
        edge = datetime.date.fromisoformat(last) - datetime.timedelta(days=FRESH_DAYS + 7)       # в каталоге есть и прогноз на неделю
        year_ago = datetime.date.fromisoformat(last) - datetime.timedelta(days=365)
        rows = con.execute(
            "SELECT s.id, s.latitude, s.longitude FROM stations s "
            "JOIN inventory t ON t.station = s.id AND t.provider = 'hourly' AND t.parameter = 'temp' "
            "JOIN inventory h ON h.station = s.id AND h.provider = 'hourly' AND h.parameter = 'rhum' "
            "WHERE t.end >= ? AND h.end >= ? AND t.start <= ? AND s.latitude BETWEEN 38 AND 83 AND (s.longitude >= 17 OR s.longitude < -165)",
            (edge.isoformat(), edge.isoformat(), year_ago.isoformat())).fetchall()
    finally:
        con.close()
    return [(i, float(a), float(b)) for i, a, b in rows if re.match(r'^[0-9A-Z]{5}$', i)]


def main():
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    folder = sys.argv[1]
    fetch(folder)
    towns = [r for r in zip_rows(folder, 'cities5000.zip', 'cities5000.txt') if r[8] in COUNTRIES and r[7] != 'PPLX']     # PPLX — район города
    admin = {r[0]: r[3] for r in text_rows(folder, 'admin1.txt') if r[0].split('.')[0] in COUNTRIES}
    names = russian_names(folder, {r[0] for r in towns} | set(admin.values()))
    utc, near = offsets(folder), stations(folder)
    towns.sort(key=lambda r: -int(r[14] or 0))                                                                           # крупные выше в поиске

    regions, used, places, lost = [], {}, [], collections.Counter()
    for r in towns:
        name = names.get(r[0]) or next((n for n in r[3].split(',') if CYR.match(n)), None)
        region = region_name(names.get(admin.get('%s.%s' % (r[8], r[10])), ''))
        if not name or not region:
            lost['без русского названия' if not name else 'без области'] += 1
            continue
        lat, lon = float(r[4]), float(r[5])
        st = min(near, key=lambda s: km(lat, lon, s[1], s[2]))
        used[st[0]] = st
        if region not in regions:
            regions.append(region)
        places.append([int(r[0]), name, regions.index(region), utc[r[17]], st[0], round(km(lat, lon, st[1], st[2]))])

    called = {}
    for sid, st in used.items():
        called[sid] = next((names[t[0]] for t in towns if t[0] in names and km(float(t[4]), float(t[5]), st[1], st[2]) <= STATION_NAME_KM), '')
    data = {'source': 'Населённые пункты: GeoNames (CC BY 4.0). Станции: Meteostat (CC BY 4.0). Собрано make_places.py %s' % datetime.date.today().isoformat(),
            'regions': regions, 'stations': dict(sorted(called.items())), 'places': places}
    body = json.dumps(data, ensure_ascii=False, separators=(',', ':')).replace('],[', '],\n[')
    with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
        f.write(body + '\n')
    print('Населённых пунктов %d, станций %d, пропущено %s, размер %d КБ' % (len(places), len(called), dict(lost) or 0, len(body.encode()) // 1024))


if __name__ == '__main__':
    main()
