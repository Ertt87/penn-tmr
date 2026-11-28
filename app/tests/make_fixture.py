# -*- coding: utf-8 -*-
"""Собирает tests/fixture.json из демо-книги Excel: входные данные и значения, посчитанные Excel.

Тест tests/core.test.js сверяет с ними расчётное ядро приложения (static/core.js).
Запуск:  python -X utf8 tests/make_fixture.py
"""
import collections
import json
import os
import warnings

import openpyxl

HERE = os.path.dirname(os.path.abspath(__file__))
BOOK = os.path.join(HERE, '..', '..', 'Журнал просевов TMR (демо).xlsx')
warnings.filterwarnings('ignore')
wb = openpyxl.load_workbook(BOOK, data_only=True)
J, Z, P = wb['Журнал'], wb['Замесы'], wb['Потребление']


def iso(v):
    return v.strftime('%Y-%m-%d')


def num(v):
    return v if isinstance(v, (int, float)) else None


sessions = collections.OrderedDict()
for r in range(4, 5004):
    date, group, load, typ, point = (J.cell(r, c).value for c in range(1, 6))
    w = [J.cell(r, c).value for c in range(6, 10)]
    if date is None or w[0] is None:
        continue
    kind = 'TMR' if typ in ('Свежий TMR', 'Остатки') else typ
    key = (iso(date), group, load or 1, kind)
    s = sessions.setdefault(key, dict(date=key[0], group=group, loadNo=key[2], kind=kind, samples=[]))
    s['samples'].append(dict(type='ref' if typ == 'Остатки' else 'fresh', point=point, w=w,
                             hours=num(J.cell(r, 20).value), refpct=num(J.cell(r, 21).value)))
    for name, col in (('dm', 24), ('ndf', 25), ('mixmin', 26), ('loadkg', 27)):
        v = num(J.cell(r, col).value)
        if v is not None and name not in s:
            s[name] = v

out_sessions = []
for k, s in enumerate(sessions.values(), start=1):
    zr = 3 + k
    g = lambda c: Z.cell(zr, c).value
    assert g(1) == k and g(3) == s['group'], (k, g(1), g(3))
    exp = dict(n=g(12), mean=[num(g(c)) for c in range(13, 17)], pef=num(g(17)), pendf=num(g(18)), dgm=num(g(19)),
               cv19=num(g(20)), cv8=num(g(21)), cvBot=num(g(22)), struct=g(23), unif=g(24), nref=g(25),
               refMean=[num(g(c)) for c in range(26, 30)], delta=[num(g(c)) for c in range(30, 34)],
               sort=g(34) or None)
    out_sessions.append(dict(session=s, expected=exp))

intake = []
for r in range(4, 4004):
    v = [P.cell(r, c).value for c in range(1, 16)]
    if v[0] is None:
        continue
    row = dict(date=iso(v[0]), group=v[1], heads=v[2], fed=v[3], dm=v[4], ref=num(v[5]), refdm=num(v[6]))
    exp = dict(refpct=num(v[7]), feddm=num(v[8]), asfed=num(v[9]), dmi=num(v[10]), avg7=num(v[11]), dev=num(v[12]),
               verdict=v[13] or None, check=v[14])
    intake.append(dict(row=row, expected=exp))

with open(os.path.join(HERE, 'fixture.json'), 'w', encoding='utf-8') as f:
    json.dump(dict(sessions=out_sessions, intake=intake), f, ensure_ascii=False, indent=1)
print('sessions:', len(out_sessions), 'intake rows:', len(intake))
