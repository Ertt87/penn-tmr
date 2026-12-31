# -*- coding: utf-8 -*-
"""
Генератор книги «Журнал просевов TMR» (Пенсильванское сито 19 / 8 / 4 мм).

Запуск:
    python -X utf8 build_journal.py             # демо-книга; рабочая - только если её ещё нет
    python -X utf8 build_journal.py --from "Журнал просевов TMR.xlsx" --out "Журнал просевов TMR 1.1.xlsx"
                                                # новая версия с переносом всего введённого из прежней
    python -X utf8 build_journal.py --force     # пересобрать рабочую книгу с нуля (ВНЕСЁННЫЕ ДАННЫЕ ПРОПАДУТ)
    python -X utf8 build_journal.py --no-recalc # без пересчёта через Excel

Рабочая книга хранит внесённые данные, поэтому без --force существующий файл не трогается.
При доработке формул данные переносятся ключом --from: читаются жёлтые ячейки журнала,
листа «Потребление» и «Настроек» прежней книги (последнее сохранённое состояние).

Книга рассчитана на Excel 2016 и новее: без макросов, без динамических массивов,
только функции уровня Excel 2007-2010 (SUMIFS, COUNTIFS, AVERAGEIFS, INDEX, MATCH).
Вся логика - в формулах; этот скрипт только раскладывает их по листам.
"""
import datetime
import json
import os
import random
import re
import sys
import warnings

import xlsxwriter
from xlsxwriter.worksheet import Worksheet
from xlsxwriter.utility import xl_col_to_name as L

HERE = os.path.dirname(os.path.abspath(__file__))
# Ряды графиков ссылаются на именованные диапазоны (dynCvMid и т.п.), а не на ячейки -
# xlsxwriter об этом предупреждает, но записывает формулу как есть.
warnings.filterwarnings('ignore', message='Invalid cell reference')

N_ROWS = 5000   # строк (проб) в журнале
N_SESS = 600    # замесов в истории
J0 = 4          # первая строка данных журнала
J1 = J0 + N_ROWS - 1
Z0 = 4          # первая строка данных листа «Замесы»
Z1 = Z0 + N_SESS - 1
RPT_PTS = 12    # проб в отчёте
RPT_REF = 4     # проб остатков в отчёте
DYN_N = 30      # замесов на листе «Динамика»

SH_I, SH_J, SH_R, SH_Z, SH_D, SH_S, SH_N = (
    'Инструкция', 'Журнал', 'Отчёт', 'Замесы', 'Динамика', 'Сводка', 'Настройки')
SH_EV, SH_KP = 'События и меры', 'Кормоцех Kepler'

T_TMR, T_REF, T_CS, T_HL, T_ST = 'Свежий TMR', 'Остатки', 'Кукурузный силос', 'Сенаж', 'Дроблёная солома'

# ---- столбцы журнала -------------------------------------------------------
JC = ['date', 'group', 'load', 'type', 'point', 'g19', 'g8', 'g4', 'gpan',
      'total', 'p19', 'p8', 'p4', 'ppan', 'pbot', 'pef', 'dgm', 'verdict', 'check',
      'hours', 'refpct', 'mixer', 'oper', 'dm', 'ndf', 'mixmin', 'loadkg', 'comment',
      'valid', 'tcode', 'key', 'firstpos', 'sidx', 'main', 'ref', 'ord', 'skey',
      'fl19', 'fl8', 'fl4', 'flpan', 'sq8', 'sqbot', 'sq19']
JI = {n: i for i, n in enumerate(JC)}

# ---- столбцы листа «Замесы» ------------------------------------------------
ZC = ['k', 'date', 'group', 'load', 'type', 'mixer', 'oper', 'dm', 'ndf', 'mixmin',
      'loadkg', 'n', 'm19', 'm8', 'm4', 'mpan', 'pef', 'pendf', 'dgm', 'cv19', 'cv8',
      'cvbot', 'struct', 'unif', 'nref', 'r19', 'r8', 'r4', 'rpan', 'd19', 'd8', 'd4',
      'dpan', 'sort', 'comment',
      'firstpos', 'tcode', 'label', 'labelrev', 'tmr', 'gord', 'aord', 'gkey',
      'fl19', 'fl8', 'fl4', 'flpan', 'cvok', 'mbot', 'worst', 'sortdet']
ZI = {n: i for i, n in enumerate(ZC)}


def jx(name, r):
    return f"${L(JI[name])}{r}"


def JR(name):
    c = L(JI[name])
    return f"'{SH_J}'!${c}${J0}:${c}${J1}"


def zx(name, r):
    return f"${L(ZI[name])}{r}"


def ZR(name):
    c = L(ZI[name])
    return f"'{SH_Z}'!${c}${Z0}:${c}${Z1}"


def S(addr):
    return f"'{SH_N}'!{addr}"


# ---- лист «Потребление»: одна строка = одна группа за сутки ------------------
SH_P = 'Потребление'
N_INT = 4000
I0 = 4
I1 = I0 + N_INT - 1
PC = ['date', 'group', 'heads', 'fed', 'dm', 'ref', 'refdm',
      'refpct', 'feddm', 'asfed', 'dmi', 'avg7', 'dev', 'verdict', 'check', 'comment',
      'valid', 'full', 'gord', 'gkey', 'meta',
      'reflo', 'refhi', 'refnorm']    # только в конец: по номеру «meta» читаются прежние книги
PI = {n: i for i, n in enumerate(PC)}
P_INPUT = ['date', 'group', 'heads', 'fed', 'dm', 'ref', 'refdm', 'comment']
J_INPUT = ['date', 'group', 'load', 'type', 'point', 'g19', 'g8', 'g4', 'gpan', 'hours', 'refpct',
           'mixer', 'oper', 'dm', 'ndf', 'mixmin', 'loadkg', 'comment']


def px(name, r):
    return f"${L(PI[name])}{r}"


def PR(name):
    c = L(PI[name])
    return f"'{SH_P}'!${c}${I0}:${c}${I1}"


# ---- лист «Навоз»: одна строка = одна промывка (сборная проба группы) ----------
SH_M = 'Навоз'
N_MAN = 2000
M0 = 4
M1 = M0 + N_MAN - 1
MC = ['date', 'group', 'top', 'mid', 'bot', 'starch', 'marks', 'cows', 'comment',
      'total', 'ptop', 'pmid', 'pbot', 'verdict', 'check']
MI = {n: i for i, n in enumerate(MC)}
M_INPUT = ['date', 'group', 'top', 'mid', 'bot', 'starch', 'marks', 'cows', 'comment']
M_NORMS = [10, 20, 50, 3]           # верхнее до, среднее до, нижнее от, крахмал до

# ---- лист «СВ кормов»: замеры сухого вещества основных кормов (Penn State Extension) ----
SH_DM = 'СВ кормов'
N_DM = 2000
DM0 = 4
DM1 = DM0 + N_DM - 1
DMC = ['date', 'feed', 'crop', 'storage', 'method', 'tare', 'wet', 'dry', 'direct_dm',
       'ration_dm', 'batch_kg', 'applied', 'tags', 'comment',
       'dm', 'moisture', 'delta', 'factor', 'new_kg', 'op_status', 'psu_norm', 'norm_status', 'check',
       'harvest_year']
DMI = {n: i for i, n in enumerate(DMC)}
DM_INPUT = ['date', 'feed', 'crop', 'storage', 'method', 'tare', 'wet', 'dry', 'direct_dm',
            'ration_dm', 'batch_kg', 'applied', 'tags', 'comment', 'harvest_year']
DM_ADJ_THR = 2.0                    # рабочий порог корректировки навески в миксере, ±п.п.

# ---- лист «Обход группы»: подсчёт жвачки + балл навоза (1–5) -------------------
SH_W = 'Обход группы'
N_WALK = 2000
W0 = 4
W1 = W0 + N_WALK - 1
WC = ['date', 'group', 'stage', 'hours', 'chewing', 'resting', 'bolus',
      's1', 's2', 's3', 's4', 's5', 'comment',
      'rum_n', 'rum_pct', 'rum_verdict', 'sc_n', 'sc_avg', 'loose_pct', 'firm_pct', 'sc_verdict', 'check']
WI = {n: i for i, n in enumerate(WC)}
W_INPUT = ['date', 'group', 'stage', 'hours', 'chewing', 'resting', 'bolus', 's1', 's2', 's3', 's4', 's5', 'comment']
W_NORMS = [60, 50, 2.5, 3.2, 3.0, 3.8, 15, 20]


# ---- адреса на листе «Настройки» ------------------------------------------
NORM = S('$B$15:$I$18')      # действующие нормы: строки = код типа 1..4, 8 границ
NORMSET = S('$B$11')
CV_T, CV_L = S('$B$21'), S('$B$22')
N_MIN, N_REC = S('$B$23'), S('$B$24')
SORT_THR = S('$B$25')
PEF_MIN, PEF_MAX = S('$B$26'), S('$B$27')
PE_MIN, PE_MAX = S('$B$28'), S('$B$29')
W_MIN, W_MAX = S('$B$30'), S('$B$31')
TOP_MAX, DM_MIN = S('$B$32'), S('$B$33')
D1, D2, D3, D4 = S('$B$34'), S('$B$35'), S('$B$36'), S('$B$37')
LIST0 = 42                   # первая строка списков
N_GROUPS, N_MIXERS, N_OPERS = 120, 30, 50
SRV_ROW = LIST0 + max(N_GROUPS, N_MIXERS, N_OPERS) + 1
NSESS = S(f'$B${SRV_ROW + 1}')
NFILLED = S(f'$B${SRV_ROW + 2}')
REF_MIN, REF_MAX = S('$B$38'), S('$B$39')   # общий порог: дойные и группы без известной стадии
# Пороги остатков групп со своей стадией: таблица под блоком «Служебное».
REF_HEAD = SRV_ROW + 4
REF_ROW0 = REF_HEAD + 2
REF_GRP, REF_STAGE, REF_LO, REF_HI = (S(f'${c}${REF_ROW0}:${c}${REF_ROW0 + N_GROUPS - 1}') for c in 'ABCD')
REF_TITLE = 'ПОРОГИ ОСТАТКОВ ПО СТАДИЯМ ГРУПП, % от раздачи'


def NI(code, j):
    return f"INDEX({NORM},{code},{j})"


def flag(val, code, jmin, jmax):
    """-1 ниже нормы, 1 выше, 0 в норме; пустая граница не проверяется."""
    return (f"IF(AND(ISNUMBER({NI(code, jmin)}),{val}<{NI(code, jmin)}),-1,"
            f"IF(AND(ISNUMBER({NI(code, jmax)}),{val}>{NI(code, jmax)}),1,0))")


def devtxt(f19, f8, f4, fp):
    return (f'TRIM(IF({f19}<0,"19 мм ↓ ",IF({f19}>0,"19 мм ↑ ",""))'
            f'&IF({f8}<0,"8 мм ↓ ",IF({f8}>0,"8 мм ↑ ",""))'
            f'&IF({f4}<0,"4 мм ↓ ",IF({f4}>0,"4 мм ↑ ",""))'
            f'&IF({fp}<0,"поддон ↓",IF({fp}>0,"поддон ↑","")))')


def dgm_expr(a, b, c, d):
    return f"10^(({a}*LOG10({D1})+{b}*LOG10({D2})+{c}*LOG10({D3})+{d}*LOG10({D4}))/100)"


def ddmmyyyy(cell):
    return f'RIGHT("0"&DAY({cell}),2)&"."&RIGHT("0"&MONTH({cell}),2)&"."&YEAR({cell})'


# ---- данные ----------------------------------------------------------------
LEGACY = [
    dict(date=datetime.date(2023, 5, 13), group='ВР гр 6', type=T_TMR, point=1,
         w=(26, 212, 67, 178),
         comment='Перенесено из старого файла «Пенсельванское сито.xlsx» (проба 1)'),
    dict(date=datetime.date(2023, 5, 13), group='ВР гр 6', type=T_TMR, point=2,
         w=(25, 210, 70, 180),
         comment='Перенесено из старого файла (проба 2)'),
]

# Таблица 1 из Oelberg & Stone (2014): 10 проб вдоль стола, % верх / середина / низ.
# В опубликованной таблице CV = 26.96 / 1.32 / 2.90 %.
OELBERG_T1 = [(4.5, 56.2, 39.2), (5.6, 55.8, 38.6), (5.6, 55.5, 38.9), (6.8, 55.2, 38.0),
              (3.4, 57.1, 39.5), (3.8, 56.6, 39.6), (5.0, 55.5, 39.5), (4.2, 55.4, 40.4),
              (2.6, 55.9, 41.5), (3.9, 54.5, 41.5)]


def demo_rows():
    rnd = random.Random(20261123)
    rows = []
    g1, g2 = 'Группа 1 (демо)', 'Группа 2 (демо)'

    def tmr(date, group, n, sd, drift, mixer, oper, mixmin, loadkg, top=5.2, mid=44.0,
            low_share=0.27, dm=46.5, ndf=30.5, load=None, comment=None):
        out = []
        for i in range(1, n + 1):
            t = max(1.5, rnd.gauss(top, top * 0.18))
            m = rnd.gauss(mid, sd) - drift * (i - (n + 1) / 2)
            bot = 100 - t - m
            low = bot * low_share + rnd.gauss(0, 0.4)
            pan = bot - low
            tot = rnd.uniform(440, 520)
            w = tuple(round(tot * x / 100) for x in (t, m, low, pan))
            d = dict(date=date, group=group, type=T_TMR, point=i, w=w)
            if load:
                d['load'] = load
            if i == 1:
                d.update(mixer=mixer, oper=oper, dm=dm, ndf=ndf, mixmin=mixmin,
                         loadkg=loadkg)
                if comment:
                    d['comment'] = comment
            out.append(d)
        return out

    def refusal(date, group, hours, refpct, w, load=None):
        d = dict(date=date, group=group, type=T_REF, hours=hours, refpct=refpct, w=w)
        if load:
            d['load'] = load
        return d

    D = datetime.date
    # Группа 1: сначала неоднородно (мало времени смешивания), потом лучше
    rows += tmr(D(2026, 9, 7), g1, 10, 2.3, 0.55, 'Миксер 1', 'Оператор 1', 3, 9800,
                comment='Демо: 3 мин смешивания, перегруз')
    rows.append(refusal(D(2026, 9, 7), g1, 24, 3.0, (52, 188, 58, 142)))
    rows += tmr(D(2026, 9, 14), g1, 10, 1.9, 0.40, 'Миксер 1', 'Оператор 2', 3, 9600)
    rows += tmr(D(2026, 9, 21), g1, 10, 1.3, 0.15, 'Миксер 1', 'Оператор 1', 4, 9000)
    # Замес по таблице Oelberg & Stone - контрольный пример для сверки CV
    for i, (t, m, b) in enumerate(OELBERG_T1, start=1):
        d = dict(date=D(2026, 9, 28), group=g1, type=T_TMR, point=i,
                 w=(t * 5, m * 5, 75.0, b * 5 - 75.0))
        if i == 1:
            d.update(mixer='Миксер 1', oper='Оператор 1', dm=47.0, ndf=30.0, mixmin=5,
                     loadkg=8500,
                     comment='Демо: данные табл. 1 Oelberg & Stone (2014), CV 1,32 / 2,90 %')
        rows.append(d)
    rows += tmr(D(2026, 10, 5), g1, 10, 0.75, 0.0, 'Миксер 1', 'Оператор 2', 5, 8500)
    rows += tmr(D(2026, 10, 12), g1, 10, 0.7, 0.0, 'Миксер 1', 'Оператор 1', 5, 8400)
    rows.append(refusal(D(2026, 10, 12), g1, 12, 4.0, (27, 206, 68, 181)))
    rows.append(refusal(D(2026, 10, 12), g1, 24, 2.5, (31, 204, 66, 176)))
    rows += tmr(D(2026, 10, 19), g1, 10, 0.8, 0.05, 'Миксер 1', 'Оператор 1', 5, 8500)
    rows += tmr(D(2026, 10, 26), g1, 10, 0.65, 0.0, 'Миксер 1', 'Оператор 2', 5, 8450)
    # Группа 2: другой миксер, структура мельче
    rows += tmr(D(2026, 9, 9), g2, 10, 1.1, 0.10, 'Миксер 2', 'Оператор 3', 4, 6200,
                top=3.2, mid=40.0, dm=48.0, ndf=32.0)
    rows += tmr(D(2026, 9, 23), g2, 10, 0.9, 0.0, 'Миксер 2', 'Оператор 3', 4, 6100,
                top=3.0, mid=41.0, dm=48.5, ndf=32.0)
    rows += tmr(D(2026, 10, 7), g2, 3, 0.9, 0.0, 'Миксер 2', 'Оператор 3', 4, 6100,
                top=3.4, mid=41.5, dm=48.0, ndf=32.5,
                comment='Демо: только 3 пробы - однородность не оценивается')
    rows += tmr(D(2026, 10, 21), g2, 10, 0.8, 0.0, 'Миксер 2', 'Оператор 3', 4, 6000,
                top=3.1, mid=42.0, dm=48.0, ndf=32.0)
    rows.append(refusal(D(2026, 10, 21), g2, 24, 2.0, (16, 205, 64, 205)))
    # Объёмистые корма
    for i, w in enumerate([(22, 262, 118, 38), (25, 255, 121, 41), (19, 268, 115, 36)], 1):
        d = dict(date=D(2026, 10, 16), group='Траншея 1 (демо)', type=T_CS, point=i, w=w)
        if i == 1:
            d['comment'] = 'Демо: кукурузный силос, 3 пробы со среза'
        rows.append(d)
    for i, w in enumerate([(48, 176, 102, 24), (55, 170, 98, 27), (44, 181, 105, 22)], 1):
        d = dict(date=D(2026, 10, 16), group='Траншея 2 (демо)', type=T_HL, point=i, w=w)
        if i == 1:
            d['comment'] = 'Демо: сенаж'
        rows.append(d)
    return rows


def demo_intake():
    """Демо: суточное потребление двух групп за сентябрь-октябрь 2026."""
    rnd = random.Random(7)
    out = []
    day = datetime.date(2026, 9, 1)
    while day <= datetime.date(2026, 10, 31):
        for group, heads, per_head, dm in (('Группа 1 (демо)', 182, 52.0, 46.5),
                                           ('Группа 2 (демо)', 148, 47.5, 48.0)):
            h = heads + rnd.randint(-3, 3)
            fed = round(h * rnd.gauss(per_head, 1.0) / 10) * 10
            d = dict(date=day, group=group, heads=h, fed=fed, dm=round(rnd.gauss(dm, 0.4), 1))
            if day.weekday() != 6:                      # по воскресеньям остатки не взвешивали
                d['ref'] = round(fed * rnd.uniform(0.012, 0.042) / 5) * 5
                if rnd.random() < 0.3:
                    d['refdm'] = round(d['dm'] + rnd.uniform(0.5, 2.0), 1)
            else:
                d['comment'] = 'Демо: остатки не взвешены'
            out.append(d)
        day += datetime.timedelta(days=1)
    return out


def demo_manure():
    """Демо: три промывки."""
    D = datetime.date
    return [dict(date=D(2026, 9, 8), group='Группа 1 (демо)', top=44, mid=50, bot=106, starch=4.5, cows=12,
                 marks='дроблёное зерно, длинное волокно', comment='Демо: после неоднородного замеса'),
            dict(date=D(2026, 10, 22), group='Группа 2 (демо)', top=16, mid=40, bot=144, cows=10, marks='слизь'),
            dict(date=D(2026, 10, 27), group='Группа 1 (демо)', top=14, mid=34, bot=152, starch=2.1, cows=12)]


def demo_dm():
    """Демо: замеры сухого вещества силоса и сенажа."""
    D = datetime.date
    return [
        dict(date=D(2026, 10, 12), feed='Траншея 1 (кук. силос)', crop='Кукурузный силос', storage='Траншея / курган',
             method='Сушка', wet=100, dry=34.2, ration_dm=34.0, batch_kg=3200, comment='Демо: Костер, норма Penn State 30–35 %'),
        dict(date=D(2026, 10, 19), feed='Траншея 1 (кук. силос)', crop='Кукурузный силос', storage='Траншея / курган',
             method='Сушка', wet=100, dry=31.4, ration_dm=34.0, batch_kg=3200, tags='после дождя / снега',
             comment='Демо: сдвиг > 2 п.п., нужна корректировка в миксере'),
        dict(date=D(2026, 10, 15), feed='Траншея 2 (сенаж люцерна)', crop='Сенаж (люцерна / бобовые)', storage='Траншея / курган',
             method='Сушка', tare=140, wet=240, dry=174.5, ration_dm=35.0, batch_kg=1800, comment='Демо: с учётом тары сита'),
    ]


def read_source(path):
    """Прочитать введённые данные из уже работающей книги (любой версии), чтобы перенести их в новую."""
    import openpyxl
    warnings.filterwarnings('ignore', category=UserWarning)
    wb = openpyxl.load_workbook(path)
    src = {'journal': {}, 'intake': {}}

    def val(v):
        if isinstance(v, datetime.datetime) and v.time() == datetime.time(0, 0):
            return v.date()
        return v

    ws = wb[SH_J]
    for r in range(J0, min(ws.max_row, J1) + 1):
        d = {n: val(ws.cell(r, JI[n] + 1).value) for n in J_INPUT}
        d = {k: v for k, v in d.items() if v is not None and v != ''}
        if d:
            src['journal'][r] = d
    if SH_P in wb.sheetnames:
        ws = wb[SH_P]
        has_meta = PI['meta'] + 1 <= ws.max_column
        for r in range(I0, min(ws.max_row, I1) + 1):
            d = {n: val(ws.cell(r, PI[n] + 1).value) for n in P_INPUT}
            if has_meta:
                mv = ws.cell(r, PI['meta'] + 1).value
                if mv not in (None, ''):
                    d['meta'] = str(mv)
            d = {k: v for k, v in d.items() if v is not None and v != ''}
            if d:
                src['intake'][r] = d
    src['manure'] = {}
    if SH_M in wb.sheetnames:
        ws = wb[SH_M]
        for r in range(M0, min(ws.max_row, M1) + 1):
            d = {n: val(ws.cell(r, MI[n] + 1).value) for n in M_INPUT}
            d = {k: v for k, v in d.items() if v is not None and v != ''}
            if d:
                src['manure'][r] = d
        norms = [ws['C2'].value, ws['E2'].value, ws['G2'].value, ws['I2'].value]
        if all(isinstance(x, (int, float)) for x in norms):
            src['manure_norms'] = norms
    src['dm'] = {}
    if SH_DM in wb.sheetnames:
        ws = wb[SH_DM]
        dm_max_col = ws.max_column
        for r in range(DM0, min(ws.max_row, DM1) + 1):
            d = {n: val(ws.cell(r, DMI[n] + 1).value) for n in DM_INPUT if DMI[n] + 1 <= dm_max_col}
            d = {k: v for k, v in d.items() if v is not None and v != ''}
            if d:
                src['dm'][r] = d
        if isinstance(ws['C2'].value, (int, float)):
            src['dm_adj_thr'] = ws['C2'].value
    src['walk'] = {}
    if SH_W in wb.sheetnames:
        ws = wb[SH_W]
        for r in range(W0, min(ws.max_row, W1) + 1):
            d = {n: val(ws.cell(r, WI[n] + 1).value) for n in W_INPUT}
            d = {k: v for k, v in d.items() if v is not None and v != ''}
            if d:
                src['walk'][r] = d
        wnorms = [ws[c].value for c in ('C2', 'E2', 'G2', 'I2', 'K2', 'M2', 'O2', 'Q2')]
        if all(isinstance(x, (int, float)) for x in wnorms):
            src['walk_norms'] = wnorms
    ws = wb[SH_N]
    col = lambda c, n: [ws.cell(LIST0 + i, c).value for i in range(n) if ws.cell(LIST0 + i, c).value not in (None, '')]
    src['groups'], src['mixers'], src['opers'] = col(1, N_GROUPS), col(3, N_MIXERS), col(5, N_OPERS)
    mixer_vols = {}
    for i in range(N_MIXERS):
        mname = ws.cell(LIST0 + i, 3).value
        mvol = ws.cell(LIST0 + i, 4).value
        if mname not in (None, '') and isinstance(mvol, (int, float)) and mvol > 0:
            mixer_vols[str(mname)] = round(float(mvol), 1)
    src['mixer_vols'] = mixer_vols
    src['normset'] = ws['B11'].value
    src['own_norms'] = [ws.cell(7, c).value for c in range(2, 10)]
    src['params'] = [ws.cell(r, 2).value for r in range(21, 40)]
    src['rpt_sel'] = wb[SH_R]['B3'].value
    src['dyn_sel'] = wb[SH_D]['B3'].value
    src['sum_from'], src['sum_to'] = val(wb[SH_S]['B3'].value), val(wb[SH_S]['D3'].value)
    if ws.cell(REF_HEAD, 1).value == REF_TITLE:
        src['ref_norms'] = [row for row in (tuple(ws.cell(r, c).value for c in (1, 2, 3, 4))
                                            for r in range(REF_ROW0, REF_ROW0 + N_GROUPS))
                            if row[0] not in (None, '') and _is_num_xl(row[2]) and _is_num_xl(row[3])]
    src['events'] = []
    if SH_EV in wb.sheetnames:
        ws = wb[SH_EV]
        ev_max_col = ws.max_column
        for r in range(4, ws.max_row + 1):
            dt = val(ws.cell(r, 1).value)
            ttl = val(ws.cell(r, 3).value)
            if not dt or not ttl:
                continue
            ev_obj = {
                'date': dt,
                'type': val(ws.cell(r, 2).value) or 'pit_layer',
                'title': str(ttl),
                'groups': str(val(ws.cell(r, 4).value) or ''),
                'mixer': str(val(ws.cell(r, 5).value) or ''),
                'feed': str(val(ws.cell(r, 6).value) or ''),
                'is_fix': str(val(ws.cell(r, 7).value) or ''),
                'note': str(val(ws.cell(r, 8).value) or ''),
            }
            if ev_max_col >= 9:
                raw_ev_meta = val(ws.cell(r, 9).value)
                if isinstance(raw_ev_meta, str) and raw_ev_meta.strip():
                    try:
                        parsed_em = json.loads(raw_ev_meta)
                        if isinstance(parsed_em, dict):
                            if parsed_em.get('id'):
                                ev_obj['id'] = str(parsed_em['id'])
                            if parsed_em.get('lc'):
                                ev_obj['linked_cause'] = str(parsed_em['lc'])
                    except ValueError:
                        pass
            src['events'].append(ev_obj)
    return src


def _is_num_xl(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


# ============================================================================
# Функции Excel 365, которым xlsxwriter добавляет префикс _xlfn. (список из Worksheet._prepare_formula).
_DYNAMIC_FUNC_RE = re.compile(
    r'(?:ANCHORARRAY|BYCOL|BYROW|CHOOSECOLS|CHOOSEROWS|DROP|EXPAND|FILTER|HSTACK|LAMBDA|MAKEARRAY|MAP|RANDARRAY|REDUCE|'
    r'SCAN|INGLE|SEQUENCE|SORT|SORTBY|SWITCH|TAKE|TEXTSPLIT|TOCOL|TOROW|UNIQUE|VSTACK|WRAPCOLS|WRAPROWS|XLOOKUP)\(')


class FastWorksheet(Worksheet):
    """В книге 260 тысяч формул, и штатный xlsxwriter прогоняет каждую через 29 замен: 15 секунд из 20.

    Если в формуле нет ни одной новой функции, замены ничего не меняют — пропускаем их.
    """

    def _prepare_formula(self, formula, expand_future_functions=False):
        if self.use_future_functions or expand_future_functions or _DYNAMIC_FUNC_RE.search(formula):
            return super()._prepare_formula(formula, expand_future_functions)
        # Срезы, а не removeprefix: программа запускается и на Python 3.8.
        for prefix in ('{', '='):
            if formula.startswith(prefix):
                formula = formula[1:]
        return formula[:-1] if formula.endswith('}') else formula


def build(path, demo=False, src=None):
    wb = xlsxwriter.Workbook(path, {'strings_to_formulas': False, 'strings_to_urls': False})
    wb.worksheet_class = FastWorksheet
    wb.formats[0].set_font_name('Arial')
    wb.formats[0].set_font_size(10)
    wb.set_properties({
        'title': 'Анализ кормления' + (' (демо)' if demo else ''),
        'subject': 'Пенсильванское сито 19 / 8 / 4 мм: структура, однородность, сортировка, СВ кормов',
        'comments': 'Версия %s. Сгенерировано build_journal.py' % ((src or {}).get('app_version') or 'для самостоятельной сборки'),
    })
    wb.set_calc_mode('auto')

    cache = {}

    def F(**kw):
        kw.setdefault('font_name', 'Arial')
        kw.setdefault('font_size', 10)
        kw.setdefault('valign', 'vcenter')
        key = tuple(sorted(kw.items()))
        if key not in cache:
            cache[key] = wb.add_format(kw)
        return cache[key]

    BLUE = '#1F4E78'
    INP = dict(bg_color='#FFF9DB', border=1, border_color='#BFBFBF', locked=False)
    CALC = dict(bg_color='#F2F2F2', border=1, border_color='#BFBFBF')
    HDR = dict(bold=True, font_color='#FFFFFF', bg_color=BLUE, align='center',
               text_wrap=True, border=1, border_color='#FFFFFF')
    GRP = dict(bold=True, bg_color='#D9E1F2', align='center', border=1,
               border_color='#FFFFFF')
    title = F(bold=True, font_size=14, font_color=BLUE)
    hint = F(italic=True, font_color='#595959')
    sec = F(bold=True, font_size=11, font_color='#FFFFFF', bg_color=BLUE)
    lbl = F(bold=True, bg_color='#D9E1F2', border=1, border_color='#BFBFBF')
    good = F(bg_color='#C6EFCE', font_color='#006100')
    warn = F(bg_color='#FFEB9C', font_color='#9C5700')
    bad = F(bg_color='#FFC7CE', font_color='#9C0006')
    PROT = {'select_locked_cells': True, 'select_unlocked_cells': True}

    sI = wb.add_worksheet(SH_I)
    sJ = wb.add_worksheet(SH_J)
    sP = wb.add_worksheet(SH_P)
    sM = wb.add_worksheet(SH_M)
    sW = wb.add_worksheet(SH_W)
    sDM = wb.add_worksheet(SH_DM)
    sR = wb.add_worksheet(SH_R)
    sZ = wb.add_worksheet(SH_Z)
    sD = wb.add_worksheet(SH_D)
    sS = wb.add_worksheet(SH_S)
    sEV = wb.add_worksheet(SH_EV)
    sKP = wb.add_worksheet(SH_KP)
    sN = wb.add_worksheet(SH_N)

    src = src or {}
    if src:
        journal = src['journal']                    # {номер строки Excel: введённые значения}
        intake = src.get('intake', {})
        manure = src.get('manure', {})
        walk = src.get('walk', {})
        dm_rows = src.get('dm', {})
    else:
        manure = {M0 + i: d for i, d in enumerate(demo_manure())} if demo else {}
        walk = {}
        dm_rows = {DM0 + i: d for i, d in enumerate(demo_dm())} if demo else {}
        journal = {J0 + i: d for i, d in enumerate(list(LEGACY) + (demo_rows() if demo else []))}
        intake = {I0 + i: d for i, d in enumerate(demo_intake())} if demo else {}
    groups = list(src.get('groups', []))
    mixers = list(src.get('mixers', []))
    opers = list(src.get('opers', []))
    for d in list(journal.values()) + list(intake.values()) + list(manure.values()) + list(walk.values()):
        is_j_forage = ('type' in d) and d.get('type') not in (T_TMR, T_REF)
        if not is_j_forage and d.get('group') and d['group'] not in groups:
            groups.append(d['group'])
        if d.get('mixer') and d['mixer'] not in mixers:
            mixers.append(d['mixer'])
        if d.get('oper') and d['oper'] not in opers:
            opers.append(d['oper'])

    # ======================================================================
    # НАСТРОЙКИ
    # ======================================================================
    ws = sN
    ws.set_column('A:A', 58)
    ws.set_column('B:B', 11)
    ws.set_column('C:C', 16)
    ws.set_column('D:I', 11)
    ws.set_column('J:J', 100)
    ws.write('A1', 'НАСТРОЙКИ', title)
    ws.write('A2', 'Жёлтые ячейки можно менять. Остальное — справочные значения и расчёт.', hint)
    ws.merge_range('A3:J3', 'НОРМЫ РАСПРЕДЕЛЕНИЯ ЧАСТИЦ, % массы пробы на сите', sec)
    heads = ['Набор норм', '19 мм, мин', '19 мм, макс', '8 мм, мин', '8 мм, макс',
             '4 мм, мин', '4 мм, макс', 'Поддон, мин', 'Поддон, макс', 'Источник']
    for c, h in enumerate(heads):
        ws.write(3, c, h, F(**HDR))
    ws.set_row(3, 30)
    src_psu = ('Penn State Extension, «Penn State Particle Separator», табл. 1 (обновлено 06.10.2025): '
               'https://extension.psu.edu/penn-state-particle-separator')
    norm_rows = [
        ('TMR — Penn State', (2, 8, 30, 50, 10, 20, 30, 40), src_psu, False),
        ('TMR — Miner Institute', (2, 5, 50, 60, 10, 20, None, None),
         'Grant R., «Ruminations on ration particle size», Hoard\'s Dairyman, 18.04.2022; поддон не нормируется: '
         'https://hoards.com/article-31849-ruminations-on-ration-particle-size.html', False),
        ('TMR — свои нормы', (2, 8, 30, 50, 10, 20, 30, 40),
         'Ваш набор: по умолчанию скопирован с Penn State, меняйте под рекомендации своего рационщика', True),
        (T_CS, (3, 8, 45, 65, 20, 30, None, 10),
         src_psu + '. Если силос — единственный объёмистый корм, на сите 19 мм нужно не менее 8 %', False),
        (T_HL, (10, 20, 45, 75, 30, 40, None, 10), src_psu, False),
        (T_ST, (5, 25, 30, 50, 20, 35, None, 20),
         'Univ. of Guelph (Coon et al., J. Dairy Sci. 2018, 101:6375; Havekes et al., J. Dairy Sci. 2020, 103:254) '
         '& Cornell PRO-DAIRY (Overton): цель ~2,5–5 см (до 20 % на сите 19 мм, основная масса на 8 и 4 мм)', False),
    ]
    for i, (name, vals, src_txt, editable) in enumerate(norm_rows):
        r = 4 + i
        src_ = src_txt
        if editable and src.get('own_norms'):
            vals = src['own_norms']
        ws.write(r, 0, name, lbl)
        base = INP if editable else CALC
        for c, v in enumerate(vals):
            fmt = F(num_format='0.0', align='center', **base)
            if v is None:
                ws.write_blank(r, 1 + c, None, fmt)
            else:
                ws.write_number(r, 1 + c, v, fmt)
        ws.write(r, 9, src_, F(font_color='#595959', text_wrap=True))
        if len(src_) > 110:
            ws.set_row(r, 27 if len(src_) < 220 else 40)
    ws.write('A11', 'Действующий набор норм для TMR:', lbl)
    ws.merge_range('B11:D11', src.get('normset') or 'TMR — Penn State', F(bold=True, **INP))
    ws.data_validation('B11', {'validate': 'list', 'source': "='Настройки'!$A$5:$A$7",
                               'error_title': 'Набор норм',
                               'error_message': 'Выберите набор из списка.'})
    ws.merge_range('A13:J13', 'ДЕЙСТВУЮЩИЕ НОРМЫ (расчёт, по ним считаются все оценки)', sec)
    for c, h in enumerate(['Тип пробы'] + heads[1:9]):
        ws.write(13, c, h, F(**HDR))
    ws.set_row(13, 30)
    for i, name in enumerate(['TMR', T_CS, T_HL, T_ST]):
        r = 14 + i          # 0-based: строки 15..18
        ws.write(r, 0, name, lbl)
        for c in range(8):
            col = L(1 + c)
            if i == 0:
                src_cell = f"INDEX({col}$5:{col}$7,MATCH($B$11,$A$5:$A$7,0))"
            else:
                src_cell = f"{col}{8 + i - 1}"
            ws.write_formula(r, 1 + c, f'=IF({src_cell}="","",{src_cell})',
                             F(num_format='0.0', align='center', **CALC))
    ws.merge_range('A19:J19', 'ПОРОГИ И ПАРАМЕТРЫ РАСЧЁТА', sec)
    for c, h in enumerate(['Параметр', 'Значение', 'Ед.']):
        ws.write(19, c, h, F(**HDR))
    ws.merge_range('D20:J20', 'Источник / пояснение', F(**HDR))
    src_oel14 = ('Oelberg T., Stone W. Monitoring Total Mixed Rations and Feed Delivery Systems. '
                 'Vet Clin Food Anim. 2014; 30: 721–744')
    params = [
        ('Цель CV между пробами замеса (однородно), не более', 2.5, '%',
         'Oelberg T. What Can Be Learned From TMR Audits? WCDS Advances in Dairy Technology. 2016; 28: 273–286: '
         '«CV 2,5 % и менее для среднего и нижнего сита по 10 пробам». В статье 2014 г. цель — 2 %'),
        ('Допустимый CV, не более', 5, '%',
         'Рабочий порог, в источниках не задан — настройте под себя. В примерах Oelberg плохие замесы дают 3–7 %'),
        ('Минимум проб для оценки однородности', 5, 'шт.',
         'Допущение: при меньшем числе проб CV ненадёжен, оценка не выводится'),
        ('Рекомендуемое число проб на замес', 10, 'шт.',
         src_oel14 + ': 10 равноудалённых проб вдоль кормового стола'),
        ('Порог сортировки: разница остатков и свежего корма', 5, 'п.п.',
         'Penn State Extension: распределение частиц в остатках не должно отличаться от исходного TMR более чем на 3–5 %'),
        ('Доля частиц крупнее 4 мм (pef) в TMR, мин', 60, '%',
         'Penn State Extension: физически эффективными должны быть 60–70 % TMR'),
        ('Доля частиц крупнее 4 мм (pef) в TMR, макс', 70, '%', 'То же'),
        ('peNDF, мин', 19, '% СВ',
         'Miner Institute: 19–21 % СВ (Grant, 2022) и 21–23 % СВ (Farm Report, 2026); взят общий диапазон'),
        ('peNDF, макс', 23, '% СВ', 'То же'),
        ('Навеска пробы TMR, мин', 350, 'г', src_oel14 + ': 350–550 г (около 1,4 л)'),
        ('Навеска пробы TMR, макс', 550, 'г', 'То же'),
        ('Предел доли на сите 19 мм для расчёта среднего размера', 8, '%',
         'Penn State: при доле выше 8 % размер 30 мм для верхнего сита неточен, средний размер нужно мерить вручную'),
        ('Минимальное СВ пробы для корректного просева', 45, '%',
         'Penn State Extension: очень влажные пробы (СВ ниже 45 %) могут разделяться неточно'),
        ('Средний размер частиц на сите 19 мм', 30, 'мм',
         'Таблица Penn State (версия с ситом 4 мм): принятое значение для частиц длиннее 19 мм'),
        ('Средний размер частиц на сите 8 мм', 12.33, 'мм', 'Таблица Penn State: √(19 × 8)'),
        ('Средний размер частиц на сите 4 мм', 5.66, 'мм', 'Таблица Penn State: √(8 × 4)'),
        ('Средний размер частиц в поддоне', 2, 'мм', 'Таблица Penn State: √(4 × 1)'),
        ('Остатки, общий порог (без стадии): не менее', 1, '% от раздачи',
         'Penn State Extension, «TMR Management – Ensuring Formulated Rations Make it to the Bunk» (обновлено 03.12.2024): '
         'для высокопродуктивных коров 1–3 % остатков, для низкопродуктивных и сухостойных 0,5–3 %'),
        ('Остатки, общий порог (без стадии): не более', 3, '% от раздачи', 'То же'),
    ]
    old_params = src.get('params', [])
    for i, (name, val, unit, src_txt) in enumerate(params):
        r = 20 + i          # строки 21..39
        if i < len(old_params) and isinstance(old_params[i], (int, float)):
            val = old_params[i]                     # значение, которое уже настроили в прежней книге
        ws.write(r, 0, name, lbl)
        ws.write_number(r, 1, val, F(align='center', **INP))
        ws.write(r, 2, unit, F(align='center', **CALC))
        ws.merge_range(r, 3, r, 9, src_txt, F(font_color='#595959', text_wrap=True))
        if len(src_txt) > 170:
            ws.set_row(r, 27)
    ws.merge_range('A40:J40', 'СПИСКИ (вносите сверху вниз, без пустых строк между значениями)', sec)
    ws.write(40, 0, 'Группы / объекты', F(**HDR))
    ws.write(40, 2, 'Миксеры', F(**HDR))
    ws.write(40, 3, 'Объём, м³', F(**HDR))
    ws.merge_range(40, 4, 40, 5, 'Операторы', F(**HDR))
    mixer_vols = src.get('mixer_vols') or {}
    mvol_fmt = F(num_format='0.0', align='center', **INP)
    for i in range(N_GROUPS):
        v = groups[i] if i < len(groups) else None
        ws.write(LIST0 - 1 + i, 0, v, F(**INP)) if v else ws.write_blank(LIST0 - 1 + i, 0, None, F(**INP))
    for i in range(N_MIXERS):
        v = mixers[i] if i < len(mixers) else ''
        ws.write(LIST0 - 1 + i, 2, v, F(**INP)) if v else ws.write_blank(LIST0 - 1 + i, 2, None, F(**INP))
        mv = mixer_vols.get(v) if v else None
        if isinstance(mv, (int, float)) and mv > 0:
            ws.write_number(LIST0 - 1 + i, 3, mv, mvol_fmt)
        else:
            ws.write_blank(LIST0 - 1 + i, 3, None, mvol_fmt)
    for i in range(N_OPERS):
        v = opers[i] if i < len(opers) else ''
        ws.merge_range(LIST0 - 1 + i, 4, LIST0 - 1 + i, 5, v, F(**INP))
    ws.merge_range(f'A{SRV_ROW}:J{SRV_ROW}', 'СЛУЖЕБНОЕ', sec)
    ws.write(f'A{SRV_ROW + 1}', 'Замесов в журнале', lbl)
    ws.write_formula(f'B{SRV_ROW + 1}', f"=MAX({JR('sidx')})", F(num_format='0', align='center', **CALC))
    ws.write(f'C{SRV_ROW + 1}', f'из {N_SESS}', F(**CALC))
    ws.write(f'A{SRV_ROW + 2}', 'Заполнено строк журнала', lbl)
    ws.write_formula(f'B{SRV_ROW + 2}', f"=SUM({JR('valid')})", F(num_format='0', align='center', **CALC))
    ws.write(f'C{SRV_ROW + 2}', f'из {N_ROWS}', F(**CALC))
    ws.merge_range(f'A{REF_HEAD}:J{REF_HEAD}', REF_TITLE, sec)
    for c, h in enumerate(('Группа', 'Стадия', 'Не менее', 'Не более')):
        ws.write(REF_HEAD, c, h, F(**HDR))
    ws.merge_range(REF_HEAD, 4, REF_HEAD, 9, 'Групп, которых здесь нет, оценивает общий порог из строк 38–39.', hint)
    ref_norms = list(src.get('ref_norms') or [])[:N_GROUPS]
    for i in range(N_GROUPS):
        row = ref_norms[i] if i < len(ref_norms) else (None, None, None, None)
        for c, v in enumerate(row):
            fmt = F(align='center', **INP) if c > 1 else F(**INP)
            if v in (None, ''):
                ws.write_blank(REF_ROW0 - 1 + i, c, None, fmt)
            else:
                ws.write(REF_ROW0 - 1 + i, c, v, fmt)
    ws.freeze_panes(2, 1)
    ws.protect('', PROT)

    g_last = LIST0 + N_GROUPS - 1
    wb.define_name('lstGroups', f"=OFFSET('{SH_N}'!$A${LIST0},0,0,MAX(1,COUNTA('{SH_N}'!$A${LIST0}:$A${g_last})),1)")
    wb.define_name('lstMixers', f"=OFFSET('{SH_N}'!$C${LIST0},0,0,MAX(1,COUNTA('{SH_N}'!$C${LIST0}:$C${LIST0 + N_MIXERS - 1})),1)")
    wb.define_name('lstOpers', f"=OFFSET('{SH_N}'!$E${LIST0},0,0,MAX(1,COUNTA('{SH_N}'!$E${LIST0}:$E${LIST0 + N_OPERS - 1})),1)")
    wb.define_name('lstSessions', f"=OFFSET('{SH_Z}'!${L(ZI['labelrev'])}${Z0},0,0,MAX(1,{NSESS}),1)")

    # ======================================================================
    # ЖУРНАЛ
    # ======================================================================
    ws = sJ
    widths = dict(date=11, group=17, load=8, type=18, point=9, g19=8, g8=8, g4=8, gpan=8,
                  total=8, p19=8, p8=8, p4=8, ppan=8, pbot=9, pef=8, dgm=9, verdict=22,
                  check=30, hours=10, refpct=10, mixer=14, oper=14, dm=7, ndf=7, mixmin=14,
                  loadkg=10, comment=42)
    for n, w in widths.items():
        ws.set_column(JI[n], JI[n], w)
    ws.set_column(JI['valid'], JI['sq19'], 9, None, {'hidden': True})
    ws.write(0, 0, 'ЖУРНАЛ ПРОСЕВОВ', title)
    dc = L(JI['date'])
    ws.write_formula(0, 3, (
        f'=HYPERLINK("#{SH_J}!A"&(IFERROR(LOOKUP(2,1/(${dc}${J0}:${dc}${J1}<>""),ROW(${dc}${J0}:${dc}${J1})),{J0 - 1})+1),'
        f'"↓ К первой пустой строке")'), F(bold=True, underline=1, font_color='#0563C1'))
    ws.write(0, 5, 'Одна строка = одна проба. Жёлтые ячейки — ввод, серые считаются сами. '
                   'Пробы одного замеса: одинаковые дата, группа и № замеса.', hint)
    ws.write_formula(0, JI['hours'], f'="Заполнено строк: "&{NFILLED}&" из {N_ROWS}"',
                     F(bold=True, font_color=BLUE))
    ws.merge_range(1, JI['date'], 1, JI['point'], 'Проба', F(**GRP))
    ws.merge_range(1, JI['g19'], 1, JI['gpan'], 'Масса на сите, г', F(**GRP))
    ws.merge_range(1, JI['total'], 1, JI['check'], 'Результат (считается сам)', F(**GRP))
    ws.merge_range(1, JI['hours'], 1, JI['refpct'], 'Только для остатков', F(**GRP))
    ws.merge_range(1, JI['mixer'], 1, JI['comment'], 'Параметры замеса — в первой строке замеса', F(**GRP))
    heads = dict(date='Дата раздачи', group='Группа / объект', load='№ замеса за день',
                 type='Тип пробы', point='Точка (1 = начало)', g19='19 мм', g8='8 мм',
                 g4='4 мм', gpan='Поддон', total='Всего, г', p19='19 мм, %', p8='8 мм, %',
                 p4='4 мм, %', ppan='Поддон, %', pbot='4 мм + поддон, %', pef='> 4 мм, %',
                 dgm='Ср. размер, мм', verdict='Оценка по нормам', check='Проверка',
                 hours='Часов после раздачи', refpct='Остаток, % от раздачи', mixer='Миксер',
                 oper='Оператор', dm='СВ, %', ndf='NDF, % СВ', mixmin='Смешивание после '
                 'последнего компонента, мин', loadkg='Загрузка миксера, кг',
                 comment='Комментарий')
    for n in JC:
        ws.write(2, JI[n], heads.get(n, n), F(**HDR))
    ws.set_row(2, 66)
    ws.freeze_panes(3, JI['g19'])

    in_fmt = dict(
        date=F(num_format='dd.mm.yyyy', align='center', **INP),
        group=F(**INP), load=F(num_format='0', align='center', **INP), type=F(**INP),
        point=F(num_format='0', align='center', **INP),
        g19=F(align='center', **INP), g8=F(align='center', **INP),
        g4=F(align='center', **INP), gpan=F(align='center', **INP),
        hours=F(align='center', **INP), refpct=F(num_format='0.0', align='center', **INP),
        mixer=F(**INP), oper=F(**INP), dm=F(num_format='0.0', align='center', **INP),
        ndf=F(num_format='0.0', align='center', **INP), mixmin=F(align='center', **INP),
        loadkg=F(num_format='0', align='center', **INP), comment=F(**INP))
    c1 = F(num_format='0.0', align='center', **CALC)
    c0 = F(num_format='0', align='center', **CALC)
    cg = F(align='center', **CALC)
    ct = F(**CALC)
    plain = F()
    input_cols = list(in_fmt.keys())

    for i in range(N_ROWS):
        r = J0 + i            # номер строки Excel
        r0 = r - 1            # индекс для xlsxwriter
        d = journal.get(r, {})
        vals = dict(d)
        if 'w' in d:
            vals.update(g19=d['w'][0], g8=d['w'][1], g4=d['w'][2], gpan=d['w'][3])
        for n in input_cols:
            v = vals.get(n)
            if v is None:
                ws.write_blank(r0, JI[n], None, in_fmt[n])
            elif n == 'date':
                ws.write_datetime(r0, JI[n], v, in_fmt[n])
            else:
                ws.write(r0, JI[n], v, in_fmt[n])
        g = f"{jx('g19', r)}:{jx('gpan', r)}"
        A, B, C, Dt = jx('date', r), jx('group', r), jx('load', r), jx('type', r)
        V, TC, K = jx('valid', r), jx('tcode', r), jx('key', r)
        P19, P8, P4, PP = jx('p19', r), jx('p8', r), jx('p4', r), jx('ppan', r)
        SI, MN = jx('sidx', r), jx('main', r)
        sic = L(JI['sidx'])
        f = {}
        f['total'] = (f'=IF(COUNT({g})=0,"",SUM({g}))', cg)
        f['p19'] = (f'=IF({V}=1,{jx("g19", r)}/{jx("total", r)}*100,"")', c1)
        f['p8'] = (f'=IF({V}=1,{jx("g8", r)}/{jx("total", r)}*100,"")', c1)
        f['p4'] = (f'=IF({V}=1,{jx("g4", r)}/{jx("total", r)}*100,"")', c1)
        f['ppan'] = (f'=IF({V}=1,{jx("gpan", r)}/{jx("total", r)}*100,"")', c1)
        f['pbot'] = (f'=IF({V}=1,{P4}+{PP},"")', c1)
        f['pef'] = (f'=IF({V}=1,{P19}+{P8}+{P4},"")', c1)
        f['dgm'] = (f'=IF({V}=1,{dgm_expr(P19, P8, P4, PP)},"")', c1)
        fl = [jx(x, r) for x in ('fl19', 'fl8', 'fl4', 'flpan')]
        f['verdict'] = (f'=IF({V}<>1,"",IF({TC}=0,"—",IF(AND({fl[0]}=0,{fl[1]}=0,{fl[2]}=0,{fl[3]}=0),'
                        f'"В норме",{devtxt(*fl)})))', ct)
        f['check'] = (
            f'=IF(AND(COUNT({g})=0,{A}="",{B}="",{Dt}=""),"",'
            f'IF(COUNT({g})=0,"Введите массы",'
            f'IF(COUNT({g})<4,"Нужны все 4 массы (пустое сито = 0)",'
            f'IF(MIN({g})<0,"Массы не могут быть отрицательными",'
            f'IF({A}="","Нет даты",IF({B}="","Нет группы",IF({Dt}="","Нет типа пробы",'
            f'IF(NOT(ISNUMBER({TC})),"Неизвестный тип пробы",'
            f'IF(SUM({g})<=0,"Сумма масс = 0",'
            f'IF(AND({TC}=1,OR({jx("total", r)}<{W_MIN},{jx("total", r)}>{W_MAX})),'
            f'"Навеска вне "&{W_MIN}&"–"&{W_MAX}&" г","ОК"))))))))))', ct)
        f['tcode'] = (f'=IF({Dt}="{T_TMR}",1,IF({Dt}="{T_CS}",2,IF({Dt}="{T_HL}",3,'
                      f'IF({Dt}="{T_ST}",4,IF({Dt}="{T_REF}",0,"")))))', plain)
        f['valid'] = (f'=IF(AND(COUNT({g})=4,MIN({g})>=0,SUM({g})>0,{A}<>"",{B}<>"",ISNUMBER({TC})),1,0)', plain)
        f['key'] = (f'=IF({V}=1,{A}&"|"&{B}&"|"&IF({C}="",1,{C})&"|"&IF({TC}=0,1,{TC}),"")', plain)
        kc = L(JI['key'])
        f['firstpos'] = (f'=IF({K}="","",MATCH({K},${kc}${J0}:${kc}${J1},0))', plain)
        f['sidx'] = (f'=IF({K}="","",IF({jx("firstpos", r)}=ROW()-{J0 - 1},'
                     f'MAX(${sic}${J0 - 1}:${sic}{r - 1})+1,'
                     f'INDEX(${sic}${J0 - 1}:${sic}{r - 1},{jx("firstpos", r)}+1)))', plain)
        f['main'] = (f'=IF({K}="","",IF({TC}>=1,1,0))', plain)
        f['ref'] = (f'=IF({K}="","",IF({TC}=0,1,0))', plain)
        mc, rc = L(JI['main']), L(JI['ref'])
        f['ord'] = (f'=IF({K}="","",IF({MN}=1,'
                    f'COUNTIFS(${sic}${J0}:${sic}{r},{SI},${mc}${J0}:${mc}{r},1),'
                    f'COUNTIFS(${sic}${J0}:${sic}{r},{SI},${rc}${J0}:${rc}{r},1)))', plain)
        f['skey'] = (f'=IF({K}="","",{SI}*1000+IF({MN}=1,0,500)+{jx("ord", r)})', plain)
        ok = f'AND({V}=1,ISNUMBER({TC}),{TC}>=1)'
        f['fl19'] = (f'=IF({ok},{flag(P19, TC, 1, 2)},"")', plain)
        f['fl8'] = (f'=IF({ok},{flag(P8, TC, 3, 4)},"")', plain)
        f['fl4'] = (f'=IF({ok},{flag(P4, TC, 5, 6)},"")', plain)
        f['flpan'] = (f'=IF({ok},{flag(PP, TC, 7, 8)},"")', plain)
        f['sq8'] = (f'=IF({MN}=1,{P8}^2,"")', plain)
        f['sqbot'] = (f'=IF({MN}=1,{jx("pbot", r)}^2,"")', plain)
        f['sq19'] = (f'=IF({MN}=1,{P19}^2,"")', plain)
        for n, (formula, fmt) in f.items():
            ws.write_formula(r0, JI[n], formula, fmt)

    rng = lambda n: (J0 - 1, JI[n], J1 - 1, JI[n])
    ws.data_validation(*rng('date'), {
        'validate': 'date', 'criteria': 'between',
        'minimum': datetime.date(2015, 1, 1), 'maximum': datetime.date(2100, 1, 1),
        'error_title': 'Дата', 'error_message': 'Введите дату раздачи, например 23.11.2026.'})
    ws.data_validation(*rng('group'), {
        'validate': 'list', 'source': '=lstGroups', 'show_error': False, 'error_title': 'Группа',
        'error_message': 'Такой группы нет в списке. Добавьте её на листе «Настройки» (блок «Списки»).'})
    ws.data_validation(*rng('load'), {
        'validate': 'integer', 'criteria': 'between', 'minimum': 1, 'maximum': 20,
        'error_title': '№ замеса', 'error_message': 'Целое число от 1 до 20. Если замес за день один — оставьте пустым.'})
    ws.data_validation(*rng('type'), {
        'validate': 'list', 'source': [T_TMR, T_REF, T_CS, T_HL, T_ST], 'error_title': 'Тип пробы',
        'error_message': 'Выберите тип пробы из списка.'})
    ws.data_validation(*rng('point'), {
        'validate': 'integer', 'criteria': 'between', 'minimum': 1, 'maximum': 50,
        'error_title': 'Точка', 'error_message': 'Номер точки вдоль кормового стола: 1 — начало раздачи.'})
    ws.data_validation(J0 - 1, JI['g19'], J1 - 1, JI['gpan'], {
        'validate': 'decimal', 'criteria': 'between', 'minimum': 0, 'maximum': 5000,
        'error_title': 'Масса', 'error_message': 'Масса на сите в граммах, от 0 до 5000.'})
    ws.data_validation(*rng('hours'), {
        'validate': 'decimal', 'criteria': 'between', 'minimum': 0, 'maximum': 48,
        'error_title': 'Часы', 'error_message': 'Сколько часов прошло после раздачи: от 0 до 48.'})
    ws.data_validation(*rng('refpct'), {
        'validate': 'decimal', 'criteria': 'between', 'minimum': 0, 'maximum': 50,
        'error_title': 'Остаток', 'error_message': 'Остаток корма в % от розданного: от 0 до 50.'})
    ws.data_validation(*rng('mixer'), {
        'validate': 'list', 'source': '=lstMixers', 'error_title': 'Миксер',
        'error_message': 'Такого миксера нет в списке. Добавьте его на листе «Настройки».'})
    ws.data_validation(*rng('oper'), {
        'validate': 'list', 'source': '=lstOpers', 'error_title': 'Оператор',
        'error_message': 'Такого оператора нет в списке. Добавьте его на листе «Настройки».'})
    ws.data_validation(*rng('dm'), {
        'validate': 'decimal', 'criteria': 'between', 'minimum': 10, 'maximum': 100,
        'error_title': 'СВ', 'error_message': 'Сухое вещество TMR в %, от 10 до 100.'})
    ws.data_validation(*rng('ndf'), {
        'validate': 'decimal', 'criteria': 'between', 'minimum': 5, 'maximum': 90,
        'error_title': 'NDF', 'error_message': 'NDF рациона в % от сухого вещества, от 5 до 90.'})
    ws.data_validation(*rng('mixmin'), {
        'validate': 'decimal', 'criteria': 'between', 'minimum': 0, 'maximum': 120,
        'error_title': 'Смешивание', 'error_message': 'Минуты смешивания после последнего компонента: от 0 до 120.'})
    ws.data_validation(*rng('loadkg'), {
        'validate': 'decimal', 'criteria': 'between', 'minimum': 0, 'maximum': 60000,
        'error_title': 'Загрузка', 'error_message': 'Масса замеса в кг, от 0 до 60000.'})

    # условное форматирование журнала
    first = J0
    band = F(bg_color='#FFEFB0')
    sidx1 = f"${L(JI['sidx'])}{first}"
    for a, b in (('date', 'gpan'), ('hours', 'comment')):
        ws.conditional_format(J0 - 1, JI[a], J1 - 1, JI[b], {
            'type': 'formula', 'criteria': f'=AND(ISNUMBER({sidx1}),MOD({sidx1},2)=0)', 'format': band})
    for pcol, fcol in (('p19', 'fl19'), ('p8', 'fl8'), ('p4', 'fl4'), ('ppan', 'flpan')):
        fc = f"${L(JI[fcol])}{first}"
        ws.conditional_format(*rng(pcol), {'type': 'formula', 'criteria': f'=AND(ISNUMBER({fc}),{fc}<>0)', 'format': bad})
        ws.conditional_format(*rng(pcol), {'type': 'formula', 'criteria': f'=AND(ISNUMBER({fc}),{fc}=0)', 'format': good})
    vc = f"${L(JI['verdict'])}{first}"
    ws.conditional_format(*rng('verdict'), {'type': 'formula', 'criteria': f'={vc}="В норме"', 'format': good})
    ws.conditional_format(*rng('verdict'), {'type': 'formula', 'criteria': f'=AND({vc}<>"",{vc}<>"—",{vc}<>"В норме")', 'format': bad})
    cc = f"${L(JI['check'])}{first}"
    ws.conditional_format(*rng('check'), {'type': 'formula', 'criteria': f'={cc}="ОК"', 'format': good})
    ws.conditional_format(*rng('check'), {'type': 'formula', 'criteria': f'=LEFT({cc},7)="Навеска"', 'format': warn})
    ws.conditional_format(*rng('check'), {'type': 'formula', 'criteria': f'=AND({cc}<>"",{cc}<>"ОК")', 'format': bad})
    ws.autofilter(2, 0, J1 - 1, JI['comment'])
    ws.protect('', dict(PROT, autofilter=True))

    # ======================================================================
    # ПОТРЕБЛЕНИЕ
    # ======================================================================
    ws = sP
    pw = dict(date=11, group=17, heads=8, fed=11, dm=8, ref=10, refdm=12, refpct=10, feddm=10, asfed=10,
              dmi=12, avg7=11, dev=11, verdict=17, check=38, comment=42)
    for n, w in pw.items():
        ws.set_column(PI[n], PI[n], w)
    ws.set_column(PI['valid'], PI['meta'], 9, None, {'hidden': True})
    ws.set_column(PI['reflo'], PI['refhi'], 9, None, {'hidden': True})
    ws.set_column(PI['refnorm'], PI['refnorm'], 34)
    ws.write(0, 0, 'ПОТРЕБЛЕНИЕ КОРМА', title)
    ws.write(0, 3, 'Исходная ведомость за сутки: «Роздано, кг» — вес как внесён, без поправки Kepler. '
                   'FE по исправленному весу — на листе DairyPlan и в приложении.', hint)
    ws.merge_range(1, PI['date'], 1, PI['group'], 'Сутки и группа', F(**GRP))
    ws.merge_range(1, PI['heads'], 1, PI['refdm'], 'Корм за сутки (все раздачи вместе)', F(**GRP))
    ws.merge_range(1, PI['refpct'], 1, PI['check'], 'Результат (считается сам)', F(**GRP))
    ws.write(1, PI['comment'], '', F(**GRP))
    ph = dict(date='Дата', group='Группа', heads='Голов', fed='Роздано, кг', dm='СВ корма, %', ref='Остатки, кг',
              refdm='СВ остатков, % (пусто — как у корма)', refpct='Остаток, % от раздачи',
              feddm='Роздано СВ, кг на голову', asfed='Съедено корма, кг на голову',
              dmi='Потребление СВ, кг на голову', avg7='Среднее СВ за 7 дней', dev='Отклонение от среднего, %',
              verdict='Оценка остатков', check='Проверка', comment='Комментарий',
              refnorm='Порог оценки остатков, %')
    for n in PC:
        ws.write(2, PI[n], ph.get(n, n), F(**HDR))
    ws.set_row(2, 54)
    ws.freeze_panes(3, PI['heads'])
    pin = dict(date=F(num_format='dd.mm.yyyy', align='center', **INP), group=F(**INP),
               heads=F(num_format='0', align='center', **INP), fed=F(align='center', **INP),
               dm=F(num_format='0.0', align='center', **INP), ref=F(align='center', **INP),
               refdm=F(num_format='0.0', align='center', **INP), comment=F(**INP))
    pdev = F(num_format='+0.0;-0.0;0.0', align='center', **CALC)
    pd_, pg_ = L(PI['date']), L(PI['group'])
    pk_, pf_ = L(PI['dmi']), L(PI['full'])
    for i in range(N_INT):
        r = I0 + i
        r0 = r - 1
        d = intake.get(r, {})
        for n in P_INPUT:
            v = d.get(n)
            if v is None:
                ws.write_blank(r0, PI[n], None, pin[n])
            elif n == 'date':
                ws.write_datetime(r0, PI[n], v, pin[n])
            else:
                ws.write(r0, PI[n], v, pin[n])
        A, B, C, D_, E, Fr, G = (px(n, r) for n in ('date', 'group', 'heads', 'fed', 'dm', 'ref', 'refdm'))
        V, K, Hp = px('valid', r), px('dmi', r), px('refpct', r)
        nums = f'{C}:{G}'
        dup = f'COUNTIFS(${pd_}${I0}:${pd_}${I1},{A},${pg_}${I0}:${pg_}${I1},{B})>1'
        dmi_expr = f'({D_}*{E}-{Fr}*IF(ISNUMBER({G}),{G},{E}))/100/{C}'
        f = {}
        f['valid'] = (
            f'=IF(AND({A}<>"",{B}<>"",ISNUMBER({C}),{C}>0,ISNUMBER({D_}),{D_}>0,'
            f'ISNUMBER({E}),{E}>0,{E}<=100,NOT({dup}),'
            f'OR(NOT(ISNUMBER({Fr})),AND({Fr}>=0,{Fr}<={D_})),'
            f'OR(NOT(ISNUMBER({G})),AND({G}>0,{G}<=100)),'
            f'OR(NOT(ISNUMBER({Fr})),{dmi_expr}>=0)),1,0)', plain)
        f['refpct'] = (f'=IF(AND({V}=1,ISNUMBER({Fr})),{Fr}/{D_}*100,"")', c1)
        f['feddm'] = (f'=IF({V}=1,{D_}*{E}/100/{C},"")', c1)
        f['asfed'] = (f'=IF(AND({V}=1,ISNUMBER({Fr})),({D_}-{Fr})/{C},"")', c1)
        f['dmi'] = (f'=IF(AND({V}=1,ISNUMBER({Fr})),{dmi_expr},"")',
                    F(bold=True, num_format='0.0', align='center', **CALC))
        # Как на экране: семь предыдущих суток; пока их меньше двух — вместе с текущими.
        grp = f'${pg_}${I0}:${pg_}${I1},{B},${pd_}${I0}:${pd_}${I1}'
        f['avg7'] = (f'=IF(ISNUMBER({K}),IF(COUNTIFS({grp},">="&({A}-7),${pd_}${I0}:${pd_}${I1},"<"&{A},${pk_}${I0}:${pk_}${I1},">=0")>1,'
                     f'AVERAGEIFS(${pk_}${I0}:${pk_}${I1},{grp},">="&({A}-7),${pd_}${I0}:${pd_}${I1},"<"&{A}),'
                     f'AVERAGEIFS(${pk_}${I0}:${pk_}${I1},{grp},">="&({A}-6),${pd_}${I0}:${pd_}${I1},"<="&{A})),"")', c1)
        f['dev'] = (f'=IF(AND(ISNUMBER({K}),ISNUMBER({px("avg7", r)})),IF({px("avg7", r)}>0,({K}/{px("avg7", r)}-1)*100,""),"")', pdev)
        lo, hi = px('reflo', r), px('refhi', r)
        own = f'MATCH({B},{REF_GRP},0)'
        f['reflo'] = (f'=IF({B}="","",IFERROR(INDEX({REF_LO},{own}),{REF_MIN}))', c1)
        f['refhi'] = (f'=IF({B}="","",IFERROR(INDEX({REF_HI},{own}),{REF_MAX}))', c1)
        f['refnorm'] = (f'=IF({B}="","",{lo}&"–"&{hi}&" · "&IFERROR(INDEX({REF_STAGE},{own}),"общий порог"))', ct)
        f['verdict'] = (f'=IF(NOT(ISNUMBER({Hp})),"",IF({Hp}<{lo},"Мало остатков",IF({Hp}>{hi},"Много остатков","В норме")))', ct)
        f['check'] = (
            f'=IF(AND({A}="",{B}="",COUNT({nums})=0),"",IF({A}="","Нет даты",IF({B}="","Нет группы",'
            f'IF(NOT(AND(ISNUMBER({C}),{C}>0)),"Укажите поголовье",'
            f'IF(NOT(AND(ISNUMBER({D_}),{D_}>0)),"Укажите, сколько корма роздано",'
            f'IF(NOT(ISNUMBER({E})),"Укажите СВ корма",'
            f'IF(OR({E}<=0,{E}>100),"СВ корма должно быть от 0 до 100 %",'
            f'IF({dup},"Повтор: эта группа за эту дату уже внесена",'
            f'IF(AND(ISNUMBER({Fr}),{Fr}<0),"Остатки не могут быть отрицательными",'
            f'IF(AND(ISNUMBER({Fr}),{Fr}>{D_}),"Остатков больше, чем роздано",'
            f'IF(AND(ISNUMBER({G}),OR({G}<=0,{G}>100)),"СВ остатков должно быть от 0 до 100 %",'
            f'IF(NOT(ISNUMBER({Fr})),"Нет остатков — потребление не считается",'
            f'IF({dmi_expr}<0,"Потребление СВ меньше нуля — проверьте массу и СВ остатков","ОК")))))))))))))', ct)
        f['full'] = (f'=IF(ISNUMBER({K}),1,0)', plain)
        f['gord'] = (f'=IF({px("full", r)}=1,COUNTIFS(${pg_}${I0}:${pg_}{r},{B},${pf_}${I0}:${pf_}{r},1),"")', plain)
        f['gkey'] = (f'=IF({px("full", r)}=1,{B}&"|"&{px("gord", r)},"")', plain)
        for n, (formula, fmt) in f.items():
            ws.write_formula(r0, PI[n], formula, fmt)
        meta_v = d.get('meta')
        if meta_v not in (None, ''):
            ws.write_string(r0, PI['meta'], str(meta_v), plain)
        else:
            ws.write_blank(r0, PI['meta'], None, plain)
    prng = lambda n: (I0 - 1, PI[n], I1 - 1, PI[n])
    ws.data_validation(*prng('date'), {
        'validate': 'date', 'criteria': 'between', 'minimum': datetime.date(2015, 1, 1),
        'maximum': datetime.date(2100, 1, 1), 'error_title': 'Дата', 'error_message': 'Введите дату, например 24.11.2026.'})
    ws.data_validation(*prng('group'), {
        'validate': 'list', 'source': '=lstGroups', 'error_title': 'Группа',
        'error_message': 'Такой группы нет в списке. Добавьте её на листе «Настройки» (блок «Списки»).'})
    ws.data_validation(*prng('heads'), {
        'validate': 'integer', 'criteria': 'between', 'minimum': 1, 'maximum': 5000,
        'error_title': 'Поголовье', 'error_message': 'Число голов в группе за эти сутки: от 1 до 5000.'})
    ws.data_validation(*prng('fed'), {
        'validate': 'decimal', 'criteria': 'between', 'minimum': 0, 'maximum': 500000,
        'error_title': 'Роздано', 'error_message': 'Масса розданного корма за сутки в кг.'})
    ws.data_validation(*prng('ref'), {
        'validate': 'decimal', 'criteria': 'between', 'minimum': 0, 'maximum': 500000,
        'error_title': 'Остатки', 'error_message': 'Масса остатков в кг. Если остатков нет — 0.'})
    for n in ('dm', 'refdm'):
        ws.data_validation(*prng(n), {
            'validate': 'decimal', 'criteria': 'between', 'minimum': 10, 'maximum': 100,
            'error_title': 'Сухое вещество', 'error_message': 'Сухое вещество в %, от 10 до 100.'})
    vc = f"${L(PI['verdict'])}{I0}"
    ws.conditional_format(*prng('verdict'), {'type': 'formula', 'criteria': f'={vc}="В норме"', 'format': good})
    ws.conditional_format(*prng('verdict'), {'type': 'formula', 'criteria': f'={vc}<>""', 'format': warn})
    cc = f"${L(PI['check'])}{I0}"
    ws.conditional_format(*prng('check'), {'type': 'formula', 'criteria': f'={cc}="ОК"', 'format': good})
    ws.conditional_format(*prng('check'), {'type': 'formula', 'criteria': f'=LEFT({cc},12)="Нет остатков"', 'format': warn})
    ws.conditional_format(*prng('check'), {'type': 'formula', 'criteria': f'=AND({cc}<>"",{cc}<>"ОК")', 'format': bad})
    ws.autofilter(2, 0, I1 - 1, PI['comment'])
    ws.protect('', dict(PROT, autofilter=True))

    # ======================================================================
    # НАВОЗ
    # ======================================================================
    ws = sM
    mw = dict(date=11, group=17, top=10, mid=10, bot=10, starch=10, marks=34, cows=8, comment=40,
              total=9, ptop=10, pmid=10, pbot=10, verdict=24, check=34)
    for n, w in mw.items():
        ws.set_column(MI[n], MI[n], w)
    ws.write(0, 0, 'ПРОМЫВКА НАВОЗА', title)
    ws.write(0, 3, 'Одна строка = одна сборная проба группы (навоз от 10–12 коров). Остаток с каждого сита отжать и взвесить.', hint)
    norms = src.get('manure_norms') or M_NORMS
    ws.write(1, 0, 'Нормы:', lbl)
    for col, text, val in ((1, 'верхнее сито, не более, %', norms[0]), (3, 'среднее, не более, %', norms[1]),
                           (5, 'нижнее, не менее, %', norms[2]), (7, 'крахмал, до, %', norms[3])):
        ws.write(1, col, text, F(align='right', **CALC))
        ws.write_number(1, col + 1, val, F(bold=True, align='center', **INP))
    ws.write(1, 9, 'Стандарт Nasco: сита 4,76 / 3,18 / 1,59 мм. Дойные и мол. 3–9 мес.: 10 / 20 / 50 %; '
                   'новотел: верх до 20 %; сухостой 1 и тёлки ≥ 9 мес.: верх до 15 %, ср. до 25 %; '
                   'крахмал ≤ 3 % — UW-Madison. Жёлтые ячейки можно менять.', hint)
    NT, NM, NB, NS = '$C$2', '$E$2', '$G$2', '$I$2'
    mh = dict(date='Дата', group='Группа', top='Верхнее сито, г', mid='Среднее сито, г', bot='Нижнее сито, г', starch='Крахмал, %',
              marks='Что видно на ситах', cows='Коров в пробе', comment='Комментарий', total='Всего, г', ptop='Верхнее, %',
              pmid='Среднее, %', pbot='Нижнее, %', verdict='Оценка', check='Проверка')
    for n in MC:
        ws.write(2, MI[n], mh[n], F(**HDR))
    ws.set_row(2, 42)
    ws.freeze_panes(3, 2)
    min_ = dict(date=F(num_format='dd.mm.yyyy', align='center', **INP), group=F(**INP), top=F(align='center', **INP),
                mid=F(align='center', **INP), bot=F(align='center', **INP), starch=F(num_format='0.0', align='center', **INP),
                marks=F(**INP), cows=F(num_format='0', align='center', **INP), comment=F(**INP))
    for i in range(N_MAN):
        r = M0 + i
        r0 = r - 1
        d = manure.get(r, {})
        for n in M_INPUT:
            v = d.get(n)
            if v is None or v == '':
                ws.write_blank(r0, MI[n], None, min_[n])
            elif n == 'date':
                ws.write_datetime(r0, MI[n], v, min_[n])
            else:
                ws.write(r0, MI[n], v, min_[n])
        A, B = f'$A{r}', f'$B{r}'
        w3 = f'$C{r}:$E{r}'
        ok = (f'AND({A}<>"",{B}<>"",COUNT({w3})=3,MIN({w3})>=0,SUM({w3})>0,'
              f'OR(NOT(ISNUMBER($F{r})),AND($F{r}>=0,$F{r}<=100)),'
              f'OR(NOT(ISNUMBER($H{r})),$H{r}>0))')
        Kp, Lp, Mp = f'$K{r}', f'$L{r}', f'$M{r}'
        ws.write_formula(r0, MI['total'], f'=IF(COUNT({w3})=0,"",SUM({w3}))', F(align='center', **CALC))
        for n, col in (('ptop', 'C'), ('pmid', 'D'), ('pbot', 'E')):
            ws.write_formula(r0, MI[n], f'=IF({ok},${col}{r}/SUM({w3})*100,"")', c1)
        ws.write_formula(r0, MI['verdict'], (
            f'=IF(NOT({ok}),"",IF(AND({Kp}<={NT},{Lp}<={NM},{Mp}>={NB}),"В норме",'
            f'TRIM(IF({Kp}>{NT},"верхнее ↑ ","")&IF({Lp}>{NM},"среднее ↑ ","")&IF({Mp}<{NB},"нижнее ↓",""))))'), ct)
        ws.write_formula(r0, MI['check'], (
            f'=IF(AND({A}="",{B}="",COUNT({w3})=0),"",IF({A}="","Нет даты",IF({B}="","Нет группы",'
            f'IF(COUNT({w3})<3,"Нужны все три массы (пустое сито = 0)",'
            f'IF(MIN({w3})<0,"Массы не могут быть отрицательными",'
            f'IF(SUM({w3})<=0,"Сумма масс = 0",'
            f'IF(AND(ISNUMBER($F{r}),OR($F{r}<0,$F{r}>100)),"Крахмал должен быть от 0 до 100 %",'
            f'IF(AND(ISNUMBER($H{r}),$H{r}<=0),"Число коров должно быть больше нуля",'
            f'IF(AND(ISNUMBER($F{r}),$F{r}>{NS}),"Крахмал выше ориентира","ОК")))))))))'), ct)
    mrng = lambda n: (M0 - 1, MI[n], M1 - 1, MI[n])
    ws.data_validation(*mrng('date'), {
        'validate': 'date', 'criteria': 'between', 'minimum': datetime.date(2015, 1, 1),
        'maximum': datetime.date(2100, 1, 1), 'error_title': 'Дата', 'error_message': 'Введите дату, например 24.11.2026.'})
    ws.data_validation(*mrng('group'), {
        'validate': 'list', 'source': '=lstGroups', 'error_title': 'Группа',
        'error_message': 'Такой группы нет в списке. Добавьте её на листе «Настройки» (блок «Списки»).'})
    ws.data_validation(M0 - 1, MI['top'], M1 - 1, MI['bot'], {
        'validate': 'decimal', 'criteria': 'between', 'minimum': 0, 'maximum': 5000,
        'error_title': 'Масса', 'error_message': 'Масса остатка на сите в граммах, от 0 до 5000.'})
    ws.data_validation(*mrng('starch'), {
        'validate': 'decimal', 'criteria': 'between', 'minimum': 0, 'maximum': 40,
        'error_title': 'Крахмал', 'error_message': 'Крахмал в навозе в %, от 0 до 40.'})
    for n, lim, cmp_ in (('ptop', NT, '>'), ('pmid', NM, '>'), ('pbot', NB, '<')):
        cell = f"${L(MI[n])}{M0}"
        ws.conditional_format(*mrng(n), {'type': 'formula', 'criteria': f'=AND(ISNUMBER({cell}),{cell}{cmp_}{lim})', 'format': bad})
        ws.conditional_format(*mrng(n), {'type': 'formula', 'criteria': f'=ISNUMBER({cell})', 'format': good})
    vc = f"${L(MI['verdict'])}{M0}"
    ws.conditional_format(*mrng('verdict'), {'type': 'formula', 'criteria': f'={vc}="В норме"', 'format': good})
    ws.conditional_format(*mrng('verdict'), {'type': 'formula', 'criteria': f'={vc}<>""', 'format': bad})
    cc = f"${L(MI['check'])}{M0}"
    ws.conditional_format(*mrng('check'), {'type': 'formula', 'criteria': f'={cc}="ОК"', 'format': good})
    ws.conditional_format(*mrng('check'), {'type': 'formula', 'criteria': f'=LEFT({cc},7)="Крахмал"', 'format': warn})
    ws.conditional_format(*mrng('check'), {'type': 'formula', 'criteria': f'=AND({cc}<>"",{cc}<>"ОК")', 'format': bad})
    ws.autofilter(2, 0, M1 - 1, MI['check'])
    ws.protect('', dict(PROT, autofilter=True))

    # ======================================================================
    # ОБХОД ГРУППЫ (жвачка + балльная оценка навоза 1–5)
    # ======================================================================
    ws = sW
    ww = dict(date=11, group=17, stage=11, hours=10, chewing=10, resting=10, bolus=11,
              s1=8, s2=8, s3=8, s4=8, s5=8, comment=34,
              rum_n=10, rum_pct=10, rum_verdict=16, sc_n=10, sc_avg=10,
              loose_pct=10, firm_pct=10, sc_verdict=22, check=34)
    for n, w in ww.items():
        ws.set_column(WI[n], WI[n], w)
    ws.write(0, 0, 'ОБХОД ГРУППЫ', title)
    ws.write(0, 3, 'Подсчёт жвачки (лежащие коровы) и оценка консистенции навоза (1–5 баллов) за один проход через 1,5–2 ч после раздачи.', hint)
    wnorms = src.get('walk_norms') or W_NORMS
    ws.write(1, 0, 'Пороги:', lbl)
    for col, text, val, nf in (
        (1, 'жвачка цель, %', wnorms[0], '0'),
        (3, 'тревога <, %', wnorms[1], '0'),
        (5, 'дойные от', wnorms[2], '0.0'),
        (7, 'дойные до', wnorms[3], '0.0'),
        (9, 'сухост. от', wnorms[4], '0.0'),
        (11, 'сухост. до', wnorms[5], '0.0'),
        (13, 'разброс, %', wnorms[6], '0'),
        (15, 'жидкие макс, %', wnorms[7], '0'),
    ):
        ws.write(1, col, text, F(align='right', **CALC))
        ws.write_number(1, col + 1, val, F(bold=True, align='center', num_format=nf, **INP))
    WR_T, WR_M, WS_LO, WS_HI, WD_LO, WD_HI, W_SPR, W_LSE = (
        '$C$2', '$E$2', '$G$2', '$I$2', '$K$2', '$M$2', '$O$2', '$Q$2'
    )
    wh = dict(
        date='Дата', group='Группа', stage='Стадия', hours='Ч. после раздачи',
        chewing='Жуют, гол.', resting='Не жуют, гол.', bolus='Жеваний/ком',
        s1='1 б.', s2='2 б.', s3='3 б.', s4='4 б.', s5='5 б.', comment='Комментарий',
        rum_n='Осмотрено, гол.', rum_pct='Жвачка, %', rum_verdict='Оценка жвачки',
        sc_n='Лепёшек, шт.', sc_avg='Ср. балл', loose_pct='1–2 б., %', firm_pct='4–5 б., %',
        sc_verdict='Оценка навоза', check='Проверка'
    )
    for n in WC:
        ws.write(2, WI[n], wh[n], F(**HDR))
    ws.set_row(2, 42)
    ws.freeze_panes(3, 2)
    win_ = dict(
        date=F(num_format='dd.mm.yyyy', align='center', **INP), group=F(**INP), stage=F(align='center', **INP),
        hours=F(num_format='0.0', align='center', **INP),
        chewing=F(num_format='0', align='center', **INP), resting=F(num_format='0', align='center', **INP),
        bolus=F(num_format='0', align='center', **INP),
        s1=F(num_format='0', align='center', **INP), s2=F(num_format='0', align='center', **INP),
        s3=F(num_format='0', align='center', **INP), s4=F(num_format='0', align='center', **INP),
        s5=F(num_format='0', align='center', **INP), comment=F(**INP)
    )
    w_c2 = F(num_format='0.00', align='center', **CALC)
    for i in range(N_WALK):
        r = W0 + i
        r0 = r - 1
        d = walk.get(r, {})
        for n in W_INPUT:
            v = d.get(n)
            if v is None or v == '':
                ws.write_blank(r0, WI[n], None, win_[n])
            elif n == 'date':
                ws.write_datetime(r0, WI[n], v, win_[n])
            else:
                ws.write(r0, WI[n], v, win_[n])
        A, B, C, D_ = f'$A{r}', f'$B{r}', f'$C{r}', f'$D{r}'
        E_, F_, G_ = f'$E{r}', f'$F{r}', f'$G{r}'
        H_, I_, J_, K_, L_ = f'$H{r}', f'$I{r}', f'$J{r}', f'$K{r}', f'$L{r}'
        sc5 = f'{H_}:{L_}'
        cw = f'IF(ISNUMBER({E_}),{E_},0)'
        rs = f'IF(ISNUMBER({F_}),{F_},0)'
        has_rum = f'AND(OR(ISNUMBER({E_}),ISNUMBER({F_})),{cw}+{rs}>0)'
        s1, s2, s3, s4, s5 = (f'IF(ISNUMBER({x}),{x},0)' for x in (H_, I_, J_, K_, L_))
        sc_sum = f'({s1}+{s2}+{s3}+{s4}+{s5})'
        has_sc = f'({sc_sum}>0)'
        row_ok = (f'AND({A}<>"",{B}<>"",'
                  f'OR(NOT(ISNUMBER({D_})),AND({D_}>=0,{D_}<=24)),'
                  f'OR(NOT(ISNUMBER({E_})),{E_}>=0),OR(NOT(ISNUMBER({F_})),{F_}>=0),'
                  f'OR(NOT(ISNUMBER({G_})),AND({G_}>=10,{G_}<=150)),'
                  f'OR(COUNT({sc5})=0,MIN({sc5})>=0),'
                  f'OR({has_rum},{has_sc}))')
        RN, RP = f'$N{r}', f'$O{r}'
        SN, SA, LP, FP = f'$Q{r}', f'$R{r}', f'$S{r}', f'$T{r}'
        ws.write_formula(r0, WI['rum_n'], f'=IF(AND({row_ok},{has_rum}),{cw}+{rs},"")', c0)
        ws.write_formula(r0, WI['rum_pct'], f'=IF(ISNUMBER({RN}),{cw}/{RN}*100,"")', c1)
        rt_ = f'IF({C}="Новотел",55,IF({C}="Телята 3–6 мес.",50,IF({C}="Молодняк 6–9 мес.",55,{WR_T})))'
        rm_ = f'IF({C}="Новотел",45,IF({C}="Телята 3–6 мес.",40,IF({C}="Молодняк 6–9 мес.",45,{WR_M})))'
        ws.write_formula(r0, WI['rum_verdict'], (
            f'=IF(NOT(ISNUMBER({RP})),"",IF({RP}<{rm_},"Низкая жвачка",'
            f'IF({RP}<{rt_},"Ниже цели","В норме")))'), ct)
        ws.write_formula(r0, WI['sc_n'], f'=IF(AND({row_ok},{has_sc}),{sc_sum},"")', c0)
        ws.write_formula(r0, WI['sc_avg'], f'=IF(ISNUMBER({SN}),({s1}+2*{s2}+3*{s3}+4*{s4}+5*{s5})/{SN},"")', w_c2)
        ws.write_formula(r0, WI['loose_pct'], f'=IF(ISNUMBER({SN}),({s1}+{s2})/{SN}*100,"")', c1)
        ws.write_formula(r0, WI['firm_pct'], f'=IF(ISNUMBER({SN}),({s4}+{s5})/{SN}*100,"")', c1)
        lo = f'IF({C}="Новотел",2.2,IF({C}="Сух 2",2.8,IF(OR(LEFT({C},3)="Сух",{C}="Молодняк 9–12 мес.",{C}="Тёлки > 12 мес. / нетели"),{WD_LO},IF({C}="Молодняк 6–9 мес.",2.8,{WS_LO}))))'
        hi = f'IF({C}="Новотел",3.0,IF({C}="Сух 2",3.5,IF(OR(LEFT({C},3)="Сух",{C}="Молодняк 9–12 мес.",{C}="Тёлки > 12 мес. / нетели"),{WD_HI},IF({C}="Молодняк 6–9 мес.",3.5,{WS_HI}))))'
        chk_loose = f'OR(AND({C}="Новотел",{LP}>MAX({W_LSE},35)),AND(OR({C}="Дойные",{C}="Телята 3–6 мес.",{C}="Молодняк 6–9 мес."),{LP}>{W_LSE}))'
        ws.write_formula(r0, WI['sc_verdict'], (
            f'=IF(NOT(ISNUMBER({SN})),"",'
            f'IF(OR({s1}/{SN}*100>=10,{SA}<{lo}-0.3),"Жидкий навоз",'
            f'IF(OR({s5}/{SN}*100>=15,{SA}>{hi}+0.4),"Плотный навоз",'
            f'IF(AND({LP}>={W_SPR},{FP}>={W_SPR}),"Разброс баллов",'
            f'IF({SA}<{lo},"Ниже нормы (жидковат)",'
            f'IF({SA}>{hi},"Выше нормы (густоват)",'
            f'IF({chk_loose},"Много жидких (1–2 б.)","В норме")))))))'), ct)
        ws.write_formula(r0, WI['check'], (
            f'=IF(AND({A}="",{B}="",COUNT({D_}:{L_})=0),"",'
            f'IF({A}="","Нет даты",IF({B}="","Нет группы",'
            f'IF(AND(ISNUMBER({D_}),OR({D_}<0,{D_}>24)),"Часы после раздачи 0–24",'
            f'IF(OR(AND(ISNUMBER({E_}),{E_}<0),AND(ISNUMBER({F_}),{F_}<0)),"Число коров < 0",'
            f'IF(AND(ISNUMBER({G_}),OR({G_}<10,{G_}>150)),"Жеваний на ком 10–150",'
            f'IF(AND(COUNT({sc5})>0,MIN({sc5})<0),"Число лепёшек < 0",'
            f'IF(AND(NOT({has_rum}),NOT({has_sc})),"Укажите жвачку или балл навоза 1–5","ОК"))))))))'), ct)
    wrng = lambda n: (W0 - 1, WI[n], W1 - 1, WI[n])
    ws.data_validation(*wrng('date'), {
        'validate': 'date', 'criteria': 'between', 'minimum': datetime.date(2015, 1, 1),
        'maximum': datetime.date(2100, 1, 1), 'error_title': 'Дата', 'error_message': 'Введите дату обхода.'})
    ws.data_validation(*wrng('group'), {
        'validate': 'list', 'source': '=lstGroups', 'error_title': 'Группа',
        'error_message': 'Такой группы нет в списке. Добавьте её на листе «Настройки» (блок «Списки»).'})
    ws.data_validation(*wrng('stage'), {
        'validate': 'list',
        'source': ['Новотел', 'Дойные', 'Сух 1', 'Сух 2', 'Сухостой',
                   'Телята 3–6 мес.', 'Молодняк 6–9 мес.', 'Молодняк 9–12 мес.', 'Тёлки > 12 мес. / нетели'],
    })
    ws.data_validation(*wrng('hours'), {
        'validate': 'decimal', 'criteria': 'between', 'minimum': 0, 'maximum': 24,
        'error_title': 'Часы', 'error_message': 'Часов после раздачи, от 0 до 24.'})
    ws.data_validation(W0 - 1, WI['chewing'], W1 - 1, WI['resting'], {
        'validate': 'integer', 'criteria': 'between', 'minimum': 0, 'maximum': 100000})
    ws.data_validation(W0 - 1, WI['s1'], W1 - 1, WI['s5'], {
        'validate': 'integer', 'criteria': 'between', 'minimum': 0, 'maximum': 100000})
    rvc = f"${L(WI['rum_verdict'])}{W0}"
    ws.conditional_format(*wrng('rum_verdict'), {'type': 'formula', 'criteria': f'={rvc}="В норме"', 'format': good})
    ws.conditional_format(*wrng('rum_verdict'), {'type': 'formula', 'criteria': f'={rvc}="Низкая жвачка"', 'format': bad})
    ws.conditional_format(*wrng('rum_verdict'), {'type': 'formula', 'criteria': f'={rvc}<>""', 'format': warn})
    svc = f"${L(WI['sc_verdict'])}{W0}"
    ws.conditional_format(*wrng('sc_verdict'), {'type': 'formula', 'criteria': f'={svc}="В норме"', 'format': good})
    ws.conditional_format(*wrng('sc_verdict'), {'type': 'formula', 'criteria': f'=OR({svc}="Жидкий навоз",{svc}="Плотный навоз")', 'format': bad})
    ws.conditional_format(*wrng('sc_verdict'), {'type': 'formula', 'criteria': f'={svc}<>""', 'format': warn})
    wcc = f"${L(WI['check'])}{W0}"
    ws.conditional_format(*wrng('check'), {'type': 'formula', 'criteria': f'={wcc}="ОК"', 'format': good})
    ws.conditional_format(*wrng('check'), {'type': 'formula', 'criteria': f'=AND({wcc}<>"",{wcc}<>"ОК")', 'format': bad})
    ws.autofilter(2, 0, W1 - 1, WI['check'])
    ws.protect('', dict(PROT, autofilter=True))

    # ======================================================================
    # СВ КОРМОВ (нормы: Penn State Extension)
    # ======================================================================
    ws = sDM
    dmw = dict(date=11, feed=24, crop=24, storage=18, method=14, tare=9, wet=10, dry=10, direct_dm=11,
               ration_dm=11, batch_kg=12, applied=11, tags=26, comment=34,
               dm=10, moisture=11, delta=11, factor=10, new_kg=12, op_status=22,
               psu_norm=14, norm_status=22, check=32, harvest_year=13)
    for n, w in dmw.items():
        ws.set_column(DMI[n], DMI[n], w)
    ws.write(0, 0, 'СУХОЕ ВЕЩЕСТВО КОРМОВ', title)
    ws.write(0, 3, 'Учёт СВ силоса, сенажа и TMR: сушка (тара / сырая / сухая) или готовый % (БИК / лаб). '
                   'Нормы заготовки — Penn State Extension (From Harvest to Feed, табл. 4).', hint)
    dm_thr = src.get('dm_adj_thr') if isinstance(src.get('dm_adj_thr'), (int, float)) else DM_ADJ_THR
    ws.write(1, 0, 'Порог:', lbl)
    ws.write(1, 1, 'корректировка в миксере, ±п.п.', F(align='right', **CALC))
    ws.write_number(1, 2, dm_thr, F(bold=True, align='center', num_format='0.0', **INP))
    ws.write(1, 4, 'Penn State / NASEM: траншея — силос/сенаж 30–35 %, зерносенаж 30–40 %; рукав — 30–40 %; '
                   'рулоны в плёнке — 40–55 %; солома — 84–92 %; готовый TMR — 45–55 %. Порог ±2 п.п. — рабочий, можно менять в C2.', hint)
    DM_THR = '$C$2'
    dmh = dict(
        date='Дата', feed='Корм / траншея', crop='Вид корма', storage='Хранение', method='Способ',
        tare='Тара, г', wet='Сырая, г', dry='Сухая, г', direct_dm='Готовый СВ, %',
        ration_dm='СВ в рационе, %', batch_kg='Загрузка, кг', applied='Внесено в рацион',
        tags='Отметки', comment='Комментарий',
        dm='СВ факт, %', moisture='Влажность, %', delta='Откл., п.п.', factor='Коэф. массы',
        new_kg='Новая загрузка, кг', op_status='Решение по миксеру',
        psu_norm='Норма Penn State', norm_status='По норме Penn State', check='Проверка',
        harvest_year='Год закладки'
    )
    for n in DMC:
        ws.write(2, DMI[n], dmh[n], F(**HDR))
    ws.set_row(2, 42)
    ws.freeze_panes(3, 2)
    dmin = dict(
        date=F(num_format='dd.mm.yyyy', align='center', **INP), feed=F(**INP), crop=F(**INP),
        storage=F(**INP), method=F(align='center', **INP),
        tare=F(align='center', **INP), wet=F(align='center', **INP), dry=F(align='center', **INP),
        direct_dm=F(num_format='0.0', align='center', **INP), ration_dm=F(num_format='0.0', align='center', **INP),
        batch_kg=F(num_format='0', align='center', **INP), applied=F(align='center', **INP),
        tags=F(**INP), comment=F(**INP), harvest_year=F(num_format='0', align='center', **INP)
    )
    dm_dev = F(num_format='+0.0;-0.0;0.0', align='center', **CALC)
    dm_fac = F(num_format='0.000', align='center', **CALC)
    for i in range(N_DM):
        r = DM0 + i
        r0 = r - 1
        d = dm_rows.get(r, {})
        for n in DM_INPUT:
            v = d.get(n)
            if v is None or v == '':
                ws.write_blank(r0, DMI[n], None, dmin[n])
            elif n == 'date':
                ws.write_datetime(r0, DMI[n], v, dmin[n])
            else:
                ws.write(r0, DMI[n], v, dmin[n])
        A, B, C, D_ = f'$A{r}', f'$B{r}', f'$C{r}', f'$D{r}'
        Tf, Wf, Df, Dir = f'$F{r}', f'$G{r}', f'$H{r}', f'$I{r}'
        Rat, Bkg, App = f'$J{r}', f'$K{r}', f'$L{r}'
        DMc, Del, Fac = f'$O{r}', f'$Q{r}', f'$R{r}'
        t0 = f'IF(ISNUMBER({Tf}),{Tf},0)'
        w_ok = f'AND(ISNUMBER({Wf}),ISNUMBER({Df}),{t0}>=0,{Wf}>{t0},{Df}>{t0},{Df}<={Wf})'
        dir_ok = f'AND(ISNUMBER({Dir}),{Dir}>0,{Dir}<=100)'
        # СВ факт, % (приоритет: прямой % если указан, иначе расчёт по массам сушки)
        ws.write_formula(r0, DMI['dm'], f'=IF(OR({A}="",{B}=""),"",IF({dir_ok},{Dir},IF({w_ok},({Df}-{t0})/({Wf}-{t0})*100,"")))',
                         F(bold=True, num_format='0.0', align='center', **CALC))
        ws.write_formula(r0, DMI['moisture'], f'=IF(ISNUMBER({DMc}),100-{DMc},"")', c1)
        ws.write_formula(r0, DMI['delta'], f'=IF(AND(ISNUMBER({DMc}),ISNUMBER({Rat}),{Rat}>0),{DMc}-{Rat},"")', dm_dev)
        ws.write_formula(r0, DMI['factor'], f'=IF(AND(ISNUMBER({DMc}),ISNUMBER({Rat}),{Rat}>0,{DMc}>0),{Rat}/{DMc},"")', dm_fac)
        ws.write_formula(r0, DMI['new_kg'], f'=IF(AND(ISNUMBER({Fac}),ISNUMBER({Bkg}),{Bkg}>0),{Bkg}*{Fac},"")', c0)
        ws.write_formula(r0, DMI['op_status'], (
            f'=IF(NOT(ISNUMBER({DMc})),"",IF(NOT(ISNUMBER({Del})),"СВ рациона не задано",'
            f'IF(ABS({Del})<={DM_THR},"В допуске",IF({App}="Да","Скорректировано","Нужна корректировка"))))'), ct)
        # Справочная норма Penn State Extension (табл. 4 From Harvest to Feed + Baleage 40-55 %, солома 84-92 %, TMR 45-55 %)
        lo_expr = (f'IF({C}="Готовый TMR",45,IF({C}="Дроблёная солома",84,'
                   f'IF(AND(OR({C}="Сенаж (люцерна / бобовые)",{C}="Сенаж (злаки / травы)",{C}="Зерносенаж (однолетние)"),'
                   f'{D_}="Рулоны в плёнке"),40,IF(OR({C}="Кукурузный силос",{C}="Сенаж (люцерна / бобовые)",'
                   f'{C}="Сенаж (злаки / травы)",{C}="Зерносенаж (однолетние)"),30,""))))')
        hi_expr = (f'IF({C}="Готовый TMR",55,IF({C}="Дроблёная солома",92,'
                   f'IF(AND(OR({C}="Сенаж (люцерна / бобовые)",{C}="Сенаж (злаки / травы)",{C}="Зерносенаж (однолетние)"),'
                   f'{D_}="Рулоны в плёнке"),55,IF(OR({C}="Зерносенаж (однолетние)",'
                   f'AND({D_}="Рукав",OR({C}="Кукурузный силос",{C}="Сенаж (люцерна / бобовые)",{C}="Сенаж (злаки / травы)"))),40,'
                   f'IF(OR({C}="Кукурузный силос",{C}="Сенаж (люцерна / бобовые)",{C}="Сенаж (злаки / травы)"),35,"")))))')
        ws.write_formula(r0, DMI['psu_norm'], f'=IF(NOT(ISNUMBER({DMc})),"",IF({lo_expr}="","—",{lo_expr}&"–"&{hi_expr}&" %"))', cg)
        ws.write_formula(r0, DMI['norm_status'], (
            f'=IF(NOT(ISNUMBER({DMc})),"",IF({lo_expr}="","—",'
            f'IF({DMc}<{lo_expr},"Ниже нормы (влажный)",IF({DMc}>{hi_expr},"Выше нормы (сухой)","В норме"))))'), ct)
        ws.write_formula(r0, DMI['check'], (
            f'=IF(AND({A}="",{B}="",COUNT({Tf}:{Dir})=0),"",'
            f'IF({A}="","Нет даты",IF({B}="","Нет названия корма",'
            f'IF(AND(ISNUMBER({Tf}),{Tf}<0),"Тара не может быть отрицательной",'
            f'IF(AND(ISNUMBER({Dir}),OR({Dir}<=0,{Dir}>100)),"СВ должно быть от 0 до 100 %",'
            f'IF(AND(NOT(ISNUMBER({Dir})),OR(NOT(ISNUMBER({Wf})),NOT(ISNUMBER({Df})))),"Введите сырую и сухую массу или готовый %",'
            f'IF(AND(NOT(ISNUMBER({Dir})),OR({Wf}<={t0},{Df}<={t0},{Df}>{Wf})),"Проверьте массы (сухая ≤ сырой, обе > тары)",'
            f'"ОК")))))))'), ct)
    dmrng = lambda n: (DM0 - 1, DMI[n], DM1 - 1, DMI[n])
    ws.data_validation(*dmrng('date'), {
        'validate': 'date', 'criteria': 'between', 'minimum': datetime.date(2015, 1, 1),
        'maximum': datetime.date(2100, 1, 1), 'error_title': 'Дата', 'error_message': 'Введите дату замера.'})
    ws.data_validation(*dmrng('crop'), {
        'validate': 'list', 'source': ['Кукурузный силос', 'Сенаж (люцерна / бобовые)', 'Сенаж (злаки / травы)',
                                       'Зерносенаж (однолетние)', 'Дроблёная солома', 'Готовый TMR', 'Другой корм'],
        'error_title': 'Вид корма', 'error_message': 'Выберите вид корма из списка.'})
    ws.data_validation(*dmrng('storage'), {
        'validate': 'list', 'source': ['Траншея / курган', 'Рукав', 'Рулоны в плёнке'],
        'error_title': 'Хранение', 'error_message': 'Выберите тип хранения.'})
    ws.data_validation(*dmrng('applied'), {'validate': 'list', 'source': ['Да', 'Нет']})
    ws.data_validation(*dmrng('harvest_year'), {
        'validate': 'integer', 'criteria': 'between', 'minimum': 2000, 'maximum': 2100,
        'error_title': 'Год закладки', 'error_message': 'Укажите год закладки от 2000 до 2100.'})
    opc = f"${L(DMI['op_status'])}{DM0}"
    ws.conditional_format(*dmrng('op_status'), {'type': 'formula', 'criteria': f'=OR({opc}="В допуске",{opc}="Скорректировано")', 'format': good})
    ws.conditional_format(*dmrng('op_status'), {'type': 'formula', 'criteria': f'={opc}="Нужна корректировка"', 'format': bad})
    nsc = f"${L(DMI['norm_status'])}{DM0}"
    ws.conditional_format(*dmrng('norm_status'), {'type': 'formula', 'criteria': f'={nsc}="В норме"', 'format': good})
    ws.conditional_format(*dmrng('norm_status'), {'type': 'formula', 'criteria': f'=AND({nsc}<>"",{nsc}<>"—",{nsc}<>"В норме")', 'format': warn})
    cc = f"${L(DMI['check'])}{DM0}"
    ws.conditional_format(*dmrng('check'), {'type': 'formula', 'criteria': f'={cc}="ОК"', 'format': good})
    ws.conditional_format(*dmrng('check'), {'type': 'formula', 'criteria': f'=AND({cc}<>"",{cc}<>"ОК")', 'format': bad})
    ws.autofilter(2, 0, DM1 - 1, DMI['harvest_year'])
    ws.protect('', dict(PROT, autofilter=True))

    # ======================================================================
    # ЗАМЕСЫ
    # ======================================================================
    ws = sZ
    zw = dict(k=6, date=11, group=17, load=7, type=15, mixer=13, oper=13, dm=7, ndf=7,
              mixmin=10, loadkg=9, n=6, m19=8, m8=8, m4=8, mpan=8, pef=8, pendf=8, dgm=8,
              cv19=8, cv8=8, cvbot=9, struct=22, unif=18, nref=8, r19=8, r8=8, r4=8, rpan=8,
              d19=7, d8=7, d4=7, dpan=8, sort=40, comment=42)
    for n, w in zw.items():
        ws.set_column(ZI[n], ZI[n], w)
    ws.set_column(ZI['firstpos'], ZI['sortdet'], 9, None, {'hidden': True})
    ws.write(0, 0, 'ЗАМЕСЫ — ИСТОРИЯ', title)
    ws.write(0, 4, 'Одна строка = один замес. Лист заполняется сам из журнала; его можно фильтровать.', hint)
    ws.merge_range(1, ZI['k'], 1, ZI['loadkg'], 'Замес', F(**GRP))
    ws.merge_range(1, ZI['n'], 1, ZI['dgm'], 'Свежий корм: среднее по пробам', F(**GRP))
    ws.merge_range(1, ZI['cv19'], 1, ZI['cvbot'], 'CV между пробами, %', F(**GRP))
    ws.merge_range(1, ZI['struct'], 1, ZI['unif'], 'Оценка', F(**GRP))
    ws.merge_range(1, ZI['nref'], 1, ZI['rpan'], 'Остатки: среднее, %', F(**GRP))
    ws.merge_range(1, ZI['d19'], 1, ZI['sort'], 'Остатки − свежий, п.п.', F(**GRP))
    ws.write(1, ZI['comment'], '', F(**GRP))
    zh = dict(k='№', date='Дата раздачи', group='Группа / объект', load='№ замеса', type='Тип',
              mixer='Миксер', oper='Оператор', dm='СВ, %', ndf='NDF, % СВ', mixmin='Смешивание, мин',
              loadkg='Загрузка, кг', n='Проб', m19='19 мм, %', m8='8 мм, %', m4='4 мм, %',
              mpan='Поддон, %', pef='> 4 мм, %', pendf='peNDF, % СВ', dgm='Ср. размер, мм',
              cv19='19 мм (справочно)', cv8='8 мм', cvbot='4 мм + поддон', struct='Структура',
              unif='Однородность', nref='Проб остатков', r19='19 мм', r8='8 мм', r4='4 мм',
              rpan='Поддон', d19='19 мм', d8='8 мм', d4='4 мм', dpan='Поддон', sort='Сортировка',
              comment='Комментарий')
    for n in ZC:
        ws.write(2, ZI[n], zh.get(n, n), F(**HDR))
    ws.set_row(2, 42)
    ws.freeze_panes(3, ZI['load'])
    zd = F(num_format='dd.mm.yyyy', align='center', **CALC)
    z2 = F(num_format='0.00', align='center', **CALC)
    zs = F(num_format='+0.0;-0.0;0.0', align='center', **CALC)
    lc, lr = L(ZI['label']), L(ZI['tmr'])
    gc = L(ZI['group'])
    for i in range(N_SESS):
        r = Z0 + i
        r0 = r - 1
        K = zx('k', r)
        FP = zx('firstpos', r)
        Nn, TC = zx('n', r), zx('tcode', r)
        M19, M8, M4, MP, MB = (zx(x, r) for x in ('m19', 'm8', 'm4', 'mpan', 'mbot'))

        def first(col):
            return f"INDEX({JR(col)},{FP})"

        def avg_main(col):
            return f'=IF(OR({K}="",{Nn}=0),"",AVERAGEIFS({JR(col)},{JR("sidx")},{K},{JR("main")},1))'

        def avg_ref(col):
            return f'=IF(OR({K}="",{zx("nref", r)}=0),"",AVERAGEIFS({JR(col)},{JR("sidx")},{K},{JR("ref")},1))'

        def avg_any(col):
            return f'=IF({K}="","",IFERROR(AVERAGEIFS({JR(col)},{JR("sidx")},{K}),""))'

        def cv(sq, mean):
            return (f'=IF(OR({mean}="",{Nn}<2),"",IF({mean}=0,"",SQRT(MAX(0,(SUMIFS({JR(sq)},{JR("sidx")},{K},'
                    f'{JR("main")},1)-{Nn}*{mean}^2)/({Nn}-1)))/{mean}*100))')

        def delta(a, b):
            return f'=IF(OR({a}="",{b}=""),"",{a}-{b})'

        def sd_part(name, cell):
            return (f'IF({cell}>{SORT_THR},"{name} +"&ROUND({cell},1)&";",'
                    f'IF({cell}<-{SORT_THR},"{name} −"&ROUND(-{cell},1)&";",""))')

        fl = [zx(x, r) for x in ('fl19', 'fl8', 'fl4', 'flpan')]
        dl = [zx(x, r) for x in ('d19', 'd8', 'd4', 'dpan')]
        f = {}
        f['k'] = (f'=IF(ROW()-{Z0 - 1}<={NSESS},ROW()-{Z0 - 1},"")', c0)
        f['firstpos'] = (f'=IF({K}="","",MATCH({K},{JR("sidx")},0))', plain)
        f['date'] = (f'=IF({K}="","",{first("date")})', zd)
        f['group'] = (f'=IF({K}="","",{first("group")})', ct)
        f['load'] = (f'=IF({K}="","",IF({first("load")}="",1,{first("load")}))', c0)
        f['n'] = (f'=IF({K}="","",COUNTIFS({JR("sidx")},{K},{JR("main")},1))', c0)
        f['tcode'] = (f'=IF({K}="","",IF({Nn}>0,ROUND(SUMIFS({JR("tcode")},{JR("sidx")},{K},{JR("main")},1)/{Nn},0),1))', plain)
        f['type'] = (f'=IF({K}="","",CHOOSE({TC},"TMR","{T_CS}","{T_HL}","{T_ST}"))', ct)
        f['mixer'] = (f'=IF({K}="","",IF({first("mixer")}="","",{first("mixer")}))', ct)
        f['oper'] = (f'=IF({K}="","",IF({first("oper")}="","",{first("oper")}))', ct)
        f['dm'] = (avg_any('dm'), c1)
        f['ndf'] = (avg_any('ndf'), c1)
        f['mixmin'] = (avg_any('mixmin'), c1)
        f['loadkg'] = (avg_any('loadkg'), c0)
        f['m19'] = (avg_main('p19'), c1)
        f['m8'] = (avg_main('p8'), c1)
        f['m4'] = (avg_main('p4'), c1)
        f['mpan'] = (avg_main('ppan'), c1)
        f['mbot'] = (avg_main('pbot'), plain)
        f['pef'] = (f'=IF({M19}="","",{M19}+{M8}+{M4})', c1)
        f['pendf'] = (f'=IF(OR({zx("pef", r)}="",{zx("ndf", r)}=""),"",{zx("pef", r)}*{zx("ndf", r)}/100)', c1)
        f['dgm'] = (f'=IF({M19}="","",{dgm_expr(M19, M8, M4, MP)})', c1)
        f['cv19'] = (cv('sq19', M19), z2)
        f['cv8'] = (cv('sq8', M8), z2)
        f['cvbot'] = (cv('sqbot', MB), z2)
        f['fl19'] = (f'=IF({M19}="","",{flag(M19, TC, 1, 2)})', plain)
        f['fl8'] = (f'=IF({M19}="","",{flag(M8, TC, 3, 4)})', plain)
        f['fl4'] = (f'=IF({M19}="","",{flag(M4, TC, 5, 6)})', plain)
        f['flpan'] = (f'=IF({M19}="","",{flag(MP, TC, 7, 8)})', plain)
        f['struct'] = (f'=IF({M19}="","",IF(AND({fl[0]}=0,{fl[1]}=0,{fl[2]}=0,{fl[3]}=0),"В норме",{devtxt(*fl)}))', ct)
        f['worst'] = (f'=IF(OR({zx("cv8", r)}="",{zx("cvbot", r)}=""),"",MAX({zx("cv8", r)},{zx("cvbot", r)}))', plain)
        W = zx('worst', r)
        f['unif'] = (f'=IF(OR({K}="",{Nn}=0),"",IF({TC}<>1,"—",IF(OR({Nn}<{N_MIN},{W}=""),"Мало проб (n="&{Nn}&")",'
                     f'IF({W}<={CV_T},"Однородно",IF({W}<={CV_L},"Допустимо","Неоднородно")))))', ct)
        f['nref'] = (f'=IF({K}="","",COUNTIFS({JR("sidx")},{K},{JR("ref")},1))', c0)
        f['r19'] = (avg_ref('p19'), c1)
        f['r8'] = (avg_ref('p8'), c1)
        f['r4'] = (avg_ref('p4'), c1)
        f['rpan'] = (avg_ref('ppan'), c1)
        f['d19'] = (delta(zx('r19', r), M19), zs)
        f['d8'] = (delta(zx('r8', r), M8), zs)
        f['d4'] = (delta(zx('r4', r), M4), zs)
        f['dpan'] = (delta(zx('rpan', r), MP), zs)
        f['sortdet'] = (f'=IF({dl[0]}="","",TRIM({sd_part("19 мм", dl[0])}&" "&{sd_part("8 мм", dl[1])}&" "'
                        f'&{sd_part("4 мм", dl[2])}&" "&{sd_part("поддон", dl[3])}))', plain)
        SDt = zx('sortdet', r)
        f['sort'] = (f'=IF({dl[0]}="","",IF({SDt}="","Нет сортировки","Сортировка: "&LEFT({SDt},LEN({SDt})-1)))', ct)
        f['comment'] = (f'=IF({K}="","",IF({first("comment")}="","",{first("comment")}))', ct)
        f['label'] = (f'=IF({K}="","",{K}&" | "&{ddmmyyyy(zx("date", r))}&" | "&{zx("group", r)}&" | замес "&{zx("load", r)})', plain)
        f['labelrev'] = (f'=IF(ROW()-{Z0 - 1}<={NSESS},INDEX(${lc}${Z0}:${lc}${Z1},{NSESS}+1-(ROW()-{Z0 - 1})),"")', plain)
        f['tmr'] = (f'=IF({K}="",0,IF(AND({TC}=1,{Nn}>0),1,0))', plain)
        T = zx('tmr', r)
        f['gord'] = (f'=IF({T}=1,COUNTIFS(${gc}${Z0}:${gc}{r},{zx("group", r)},${lr}${Z0}:${lr}{r},1),"")', plain)
        f['aord'] = (f'=IF({T}=1,SUM(${lr}${Z0}:${lr}{r}),"")', plain)
        f['gkey'] = (f'=IF({T}=1,{zx("group", r)}&"|"&{zx("gord", r)},"")', plain)
        f['cvok'] = (f'=IF({T}=1,IF({Nn}>={N_MIN},1,0),0)', plain)
        for n in ZC:
            ws.write_formula(r0, ZI[n], f[n][0], f[n][1])

    zrng = lambda n: (Z0 - 1, ZI[n], Z1 - 1, ZI[n])
    for n in ('cv8', 'cvbot'):
        cell = f"${L(ZI[n])}{Z0}"
        tm = f"${L(ZI['tmr'])}{Z0}"
        ws.conditional_format(*zrng(n), {'type': 'formula', 'criteria': f'=AND({tm}=1,ISNUMBER({cell}),{cell}<={CV_T})', 'format': good})
        ws.conditional_format(*zrng(n), {'type': 'formula', 'criteria': f'=AND({tm}=1,ISNUMBER({cell}),{cell}>{CV_L})', 'format': bad})
        ws.conditional_format(*zrng(n), {'type': 'formula', 'criteria': f'=AND({tm}=1,ISNUMBER({cell}))', 'format': warn})
    for pcol, fcol in (('m19', 'fl19'), ('m8', 'fl8'), ('m4', 'fl4'), ('mpan', 'flpan')):
        fc = f"${L(ZI[fcol])}{Z0}"
        ws.conditional_format(*zrng(pcol), {'type': 'formula', 'criteria': f'=AND(ISNUMBER({fc}),{fc}<>0)', 'format': bad})
    sc, uc, oc = (f"${L(ZI[x])}{Z0}" for x in ('struct', 'unif', 'sort'))
    ws.conditional_format(*zrng('struct'), {'type': 'formula', 'criteria': f'={sc}="В норме"', 'format': good})
    ws.conditional_format(*zrng('struct'), {'type': 'formula', 'criteria': f'={sc}<>""', 'format': bad})
    ws.conditional_format(*zrng('unif'), {'type': 'formula', 'criteria': f'={uc}="Однородно"', 'format': good})
    ws.conditional_format(*zrng('unif'), {'type': 'formula', 'criteria': f'={uc}="Неоднородно"', 'format': bad})
    ws.conditional_format(*zrng('unif'), {'type': 'formula', 'criteria': f'=OR({uc}="Допустимо",LEFT({uc},4)="Мало")', 'format': warn})
    ws.conditional_format(*zrng('sort'), {'type': 'formula', 'criteria': f'={oc}="Нет сортировки"', 'format': good})
    ws.conditional_format(*zrng('sort'), {'type': 'formula', 'criteria': f'=LEFT({oc},10)="Сортировка"', 'format': bad})
    ws.autofilter(2, 0, Z1 - 1, ZI['comment'])
    ws.protect('', dict(PROT, autofilter=True))

    # ======================================================================
    # ОТЧЁТ
    # ======================================================================
    ws = sR
    for c, w in enumerate([24, 9, 11, 10, 10, 10, 10, 13, 10, 24]):
        ws.set_column(c, c, w)
    ws.set_column(10, 10, 2)
    HC = 23                               # служебный столбец X
    ws.set_column(HC, HC, 12, None, {'hidden': True})
    KR = '$I$3'
    ws.write('A1', 'ОТЧЁТ ПО ЗАМЕСУ', title)
    ws.write('A2', 'Выберите замес в жёлтой ячейке. Если она пустая — показан последний внесённый замес.', hint)
    ws.write('A3', 'Замес:', lbl)
    ws.merge_range('B3:G3', src.get('rpt_sel') or '', F(bold=True, **INP))
    ws.data_validation('B3', {'validate': 'list', 'source': '=lstSessions', 'error_title': 'Замес',
                              'error_message': 'Выберите замес из списка или очистите ячейку.'})
    ws.write('H3', '№ в истории:', lbl)
    ws.write_formula('I3', f'=IF({NSESS}=0,"",IF($B$3="",{NSESS},IFERROR(MATCH($B$3,{ZR("label")},0),{NSESS})))',
                     F(bold=True, num_format='0', align='center', **CALC))

    def zget(col, blank_zero=False):
        e = f"INDEX({ZR(col)},{KR})"
        if blank_zero:
            return f'=IF({KR}="","",IF({e}="","",{e}))'
        return f'=IF({KR}="","",{e})'

    info = [
        (5, 'Дата раздачи', 'date', F(num_format='dd.mm.yyyy', align='left', **CALC), 'Миксер', 'mixer', ct, 'СВ, %', 'dm', c1),
        (6, 'Группа / объект', 'group', ct, 'Оператор', 'oper', ct, 'NDF, % СВ', 'ndf', c1),
        (7, '№ замеса за день', 'load', F(num_format='0', align='left', **CALC), 'Смешивание, мин', 'mixmin', c1, 'Загрузка, кг', 'loadkg', c0),
        (8, 'Тип пробы', 'type', ct, 'Проб в замесе', 'n', c0, 'Проб остатков', 'nref', c0),
    ]
    for r, l1, k1, f1, l2, k2, f2, l3, k3, f3 in info:
        ws.write(r - 1, 0, l1, lbl)
        ws.merge_range(r - 1, 1, r - 1, 2, '', f1)
        ws.write_formula(r - 1, 1, zget(k1, True), f1)
        ws.merge_range(r - 1, 3, r - 1, 4, l2, lbl)
        ws.merge_range(r - 1, 5, r - 1, 6, '', f2)
        ws.write_formula(r - 1, 5, zget(k2, True), f2)
        ws.write(r - 1, 7, l3, lbl)
        ws.write_formula(r - 1, 8, zget(k3, True), f3)
    ws.write('A9', 'Комментарий', lbl)
    ws.merge_range('B9:J9', '', ct)
    ws.write_formula('B9', zget('comment', True), ct)
    NN, NREF, DMc, NDFc = '$F$8', '$I$8', '$I$5', '$I$6'
    TCc, DGMc, SGMc, REMc = f'${L(HC)}$3', f'${L(HC)}$4', f'${L(HC)}$5', f'${L(HC)}$6'
    ws.write_formula(2, HC, f'=IF({KR}="","",INDEX({ZR("tcode")},{KR}))')

    P0, P1 = 21, 21 + RPT_PTS - 1          # строки проб 21..32
    RM, RSD, RCV, RMIN, RMAX, RDR = P1 + 1, P1 + 2, P1 + 3, P1 + 4, P1 + 5, P1 + 6
    m = {c: f'${c}${RM}' for c in 'CDEFGHI'}
    ws.write_formula(3, HC, f'=IF(ISNUMBER({m["D"]}),{dgm_expr(m["D"], m["E"], m["F"], m["G"])},"")')
    ws.write_formula(4, HC, (
        f'=IF(ISNUMBER({DGMc}),10^SQRT(({m["D"]}*(LOG10({D1})-LOG10({DGMc}))^2+{m["E"]}*(LOG10({D2})-LOG10({DGMc}))^2'
        f'+{m["F"]}*(LOG10({D3})-LOG10({DGMc}))^2+{m["G"]}*(LOG10({D4})-LOG10({DGMc}))^2)/100),"")'))
    ws.write_formula(5, HC, (
        f'=IF({KR}="","",'
        f'IF(AND({TCc}=1,ISNUMBER({NN}),{NN}<{N_REC}),"Проб меньше "&{N_REC}&" — оценка однородности ориентировочная. ","")'
        f'&IF(AND({TCc}=1,ISNUMBER({DMc}),{DMc}<{DM_MIN}),"СВ ниже "&{DM_MIN}&" % — просев может быть неточным. ","")'
        f'&IF(AND(ISNUMBER({m["D"]}),{m["D"]}>{TOP_MAX}),"На сите 19 мм больше "&{TOP_MAX}&" % — средний размер частиц неточен. ","")'
        f'&IF(AND(ISNUMBER({NN}),{NN}>{RPT_PTS}),"Показаны первые {RPT_PTS} проб из "&{NN}&". ","")'
        f'&IF(AND(ISNUMBER({NREF}),{NREF}>{RPT_REF}),"Показаны первые {RPT_REF} пробы остатков из "&{NREF}&". ",""))'))

    ICNT, IDMI, IHEADS, IREF, IFED = (f'${L(HC)}${n}' for n in (7, 8, 9, 10, 11))
    same_day = f'{PR("date")},$B$5,{PR("group")},$B$6'
    ws.write_formula(6, HC, f'=IF({KR}="","",COUNTIFS({same_day},{PR("valid")},1))')
    for row0, col in ((7, 'dmi'), (8, 'heads'), (9, 'refpct'), (10, 'feddm')):
        ws.write_formula(row0, HC, f'=IF({KR}="","",IFERROR(AVERAGEIFS({PR(col)},{same_day},{PR("valid")},1),""))')

    ws.merge_range('A11:J11', 'ИТОГ', sec)
    big = F(bold=True, text_wrap=True, **CALC)
    rows_sum = [
        (12, 'Структура',
         f'=IF({KR}="","Нет данных",IF({NN}=0,"Нет проб свежего корма",INDEX({ZR("struct")},{KR})'
         f'&IF({TCc}=1," (нормы: "&{NORMSET}&")","")))'),
        (13, 'Однородность',
         f'=IF({KR}="","",IF({TCc}<>1,"Для объёмистых кормов не оценивается",IF({NN}<2,"Мало проб (n="&{NN}&"). '
         f'Нужно "&{N_REC}&" проб вдоль кормового стола.",INDEX({ZR("unif")},{KR})&": CV 8 мм "&IFERROR(ROUND($E${RCV},2),"—")'
         f'&" %, CV 4 мм + поддон "&IFERROR(ROUND($H${RCV},2),"—")&" % (цель ≤ "&{CV_T}&" %, допустимо ≤ "&{CV_L}&" %)")))'),
        (14, 'Сортировка',
         f'=IF({KR}="","",IF({NREF}=0,"Остатки не просеивались",IF({NN}=0,"Нет проб свежего корма для сравнения",'
         f'INDEX({ZR("sort")},{KR})&" (порог "&{SORT_THR}&" п.п.)")))'),
        (15, 'Эффективная клетчатка',
         f'=IF(NOT(ISNUMBER({m["I"]})),"","Доля частиц крупнее 4 мм: "&ROUND({m["I"]},1)&" %"'
         f'&IF({TCc}=1," (цель "&{PEF_MIN}&"–"&{PEF_MAX}&")","")'
         f'&IF(ISNUMBER({NDFc}),"; peNDF "&ROUND({m["I"]}*{NDFc}/100,1)&" % СВ (цель "&{PE_MIN}&"–"&{PE_MAX}&")",'
         f'". Для peNDF укажите NDF рациона"))'),
        (16, 'Средний размер частиц',
         f'=IF(NOT(ISNUMBER({DGMc})),"","Геометрическое среднее "&ROUND({DGMc},1)&" мм; '
         f'геометрическое стандартное отклонение "&ROUND({SGMc},2)&" (безразмерное)")'),
        (17, 'Потребление',
         f'=IF({KR}="","",IF(N({ICNT})=0,"Нет записи за эту дату и группу на листе «{SH_P}»",'
         f'IF(ISNUMBER({IDMI}),"СВ "&ROUND({IDMI},1)&" кг на голову ("&ROUND({IHEADS},0)&" гол.); остаток "'
         f'&ROUND({IREF},1)&" % от раздачи"&IF(AND(ISNUMBER({m["I"]}),ISNUMBER({NDFc})),"; peNDF "'
         f'&ROUND({IDMI}*{m["I"]}*{NDFc}/10000,2)&" кг на голову",""),'
         f'"Роздано СВ "&ROUND({IFED},1)&" кг на голову ("&ROUND({IHEADS},0)&" гол.); остатки не взвешены")))'),
        (18, 'Замечания', f'=IF({KR}="","",IF({REMc}="","Нет",{REMc}))'),
    ]
    for r, name, formula in rows_sum:
        ws.write(r - 1, 0, name, lbl)
        ws.merge_range(r - 1, 1, r - 1, 9, '', big)
        ws.write_formula(r - 1, 1, formula, big)
        ws.set_row(r - 1, 22)
    ws.set_row(17, 34)

    ws.merge_range('A19:J19', 'ПРОБЫ ВДОЛЬ КОРМОВОГО СТОЛА', sec)
    for c, h in enumerate(['№ п/п', 'Точка', 'Навеска, г', '19 мм, %', '8 мм, %', '4 мм, %', 'Поддон, %',
                           '4 мм + поддон, %', '> 4 мм, %', 'Оценка по нормам']):
        ws.write(19, c, h, F(**HDR))
    ws.set_row(19, 30)
    src_cols = ['total', 'p19', 'p8', 'p4', 'ppan', 'pbot', 'pef']
    for j in range(1, RPT_PTS + 1):
        r = P0 + j - 1
        X = f'${L(HC)}{r}'
        ws.write_formula(r - 1, HC, f'=IF({KR}="","",IFERROR(MATCH({KR}*1000+{j},{JR("skey")},0),""))')
        ws.write_formula(r - 1, 0, f'=IF({X}="","",{j})', c0)
        ws.write_formula(r - 1, 1, f'=IF({X}="","",IF(INDEX({JR("point")},{X})="",{j},INDEX({JR("point")},{X})))', c0)
        for c, n in enumerate(src_cols):
            ws.write_formula(r - 1, 2 + c, f'=IF({X}="","",INDEX({JR(n)},{X}))', cg if n == 'total' else c1)
        ws.write_formula(r - 1, 9, f'=IF({X}="","",INDEX({JR("verdict")},{X}))', ct)
    bold1 = F(bold=True, num_format='0.0', align='center', **CALC)
    bold2 = F(bold=True, num_format='0.00', align='center', **CALC)
    for r, name in ((RM, 'Среднее'), (RSD, 'Ст. отклонение'), (RCV, 'CV, %'), (RMIN, 'Норма, мин'), (RMAX, 'Норма, макс')):
        ws.merge_range(r - 1, 0, r - 1, 1, name, lbl)
        ws.write_blank(r - 1, 9, None, ct)
    # Средние, CV и ст. откл. считаются по всем пробам замеса (из листа «Замесы» / «Журнал»),
    # а не только по первым RPT_PTS (12) видимым строкам — чтобы 13+ проб не расходились с оценкой.
    z_mean_cols = {3: 'm19', 4: 'm8', 5: 'm4', 6: 'mpan', 7: 'mbot', 8: 'pef'}
    z_cv_cols = {3: 'cv19', 4: 'cv8', 7: 'cvbot'}
    for c in range(2, 9):
        col = L(c)
        pr = f'{col}{P0}:{col}{P1}'
        if c == 2:
            ws.write_formula(RM - 1, c, f'=IF(OR({KR}="",{NN}=0),"",IFERROR(AVERAGEIFS({JR("total")},{JR("sidx")},{KR},{JR("main")},1),""))', bold1)
        else:
            ws.write_formula(RM - 1, c, zget(z_mean_cols[c], True), bold1)
        if c in z_cv_cols:
            ws.write_formula(RCV - 1, c, zget(z_cv_cols[c], True), bold2)
            ws.write_formula(RSD - 1, c, f'=IF(OR(NOT(ISNUMBER({col}{RCV})),NOT(ISNUMBER({col}{RM}))),"",{col}{RCV}*{col}{RM}/100)',
                             F(num_format='0.00', align='center', **CALC))
        else:
            ws.write_formula(RSD - 1, c, f'=IF(AND(ISNUMBER({NN}),{NN}<={RPT_PTS}),IFERROR(STDEV({pr}),""),"")',
                             F(num_format='0.00', align='center', **CALC))
            ws.write_formula(RCV - 1, c, f'=IF(NOT(ISNUMBER({col}{RSD})),"",IFERROR({col}{RSD}/{col}{RM}*100,""))', bold2)
    ws.write_blank(RMIN - 1, 2, None, ct)
    ws.write_blank(RMAX - 1, 2, None, ct)
    for c, jmin in ((3, 1), (4, 3), (5, 5), (6, 7)):
        for r, j in ((RMIN, jmin), (RMAX, jmin + 1)):
            e = NI(TCc, j)
            ws.write_formula(r - 1, c, f'=IF(NOT(ISNUMBER({TCc})),"",IF(ISNUMBER({e}),{e},""))', c1)
    ws.write_blank(RMIN - 1, 7, None, ct)
    ws.write_blank(RMAX - 1, 7, None, ct)
    ws.write_formula(RMIN - 1, 8, f'=IF({TCc}=1,{PEF_MIN},"")', c1)
    ws.write_formula(RMAX - 1, 8, f'=IF({TCc}=1,{PEF_MAX},"")', c1)
    ws.merge_range(RDR - 1, 0, RDR - 1, 6, 'Дрейф доли «4 мм + поддон» от первой точки к последней, п.п.', lbl)
    ws.write_formula(RDR - 1, 7, f'=IFERROR(SLOPE($H${P0}:$H${P1},$B${P0}:$B${P1})*(MAX($B${P0}:$B${P1})-MIN($B${P0}:$B${P1})),"")',
                     F(bold=True, num_format='+0.0;-0.0;0.0', align='center', **CALC))
    ws.merge_range(RDR - 1, 8, RDR - 1, 9, 'рост или спад — проверьте миксер', F(italic=True, font_color='#595959', **CALC))

    R0 = RDR + 2                           # заголовок блока остатков
    ws.merge_range(R0 - 1, 0, R0 - 1, 9, 'ОСТАТКИ И СОРТИРОВКА', sec)
    for c, h in enumerate(['Проба остатков', 'Часов после раздачи', 'Остаток, % от раздачи', '19 мм, %', '8 мм, %', '4 мм, %', 'Поддон, %']):
        ws.write(R0, c, h, F(**HDR))
    ws.merge_range(R0, 7, R0, 9, 'Как читать', F(**HDR))
    ws.set_row(R0, 44)
    RA = R0 + 2                            # первая строка состава остатков
    RB = RA + RPT_REF + 1                  # первая строка разниц
    RC = RB + RPT_REF + 1                  # первая строка индексов
    note = F(italic=True, font_color='#595959', text_wrap=True, valign='top', **CALC)
    ws.merge_range(RA - 1, 7, RA + RPT_REF - 2, 9, 'Состав остатков, %. Пробы берут через 4, 8, 12 и 24 часа после раздачи.', note)
    ws.merge_range(RB - 2, 0, RB - 2, 6, 'Разница с исходным кормом, п.п. (остатки − свежий)', lbl)
    ws.merge_range(RB - 2, 7, RB + RPT_REF - 2, 9, 'Плюс — фракции в остатках больше, чем в свежем корме: её оставляют. Минус — её выедают.', note)
    ws.merge_range(RC - 2, 0, RC - 2, 6, 'Индекс сортировки, %', lbl)
    ws.merge_range(RC - 2, 7, RC + RPT_REF - 2, 9, '100 — сортировки нет; меньше 100 — фракцию оставляют; больше 100 — выбирают. Нужен «Остаток, % от раздачи».', note)
    for j in range(1, RPT_REF + 1):
        ra, rb, rcx = RA + j - 1, RB + j - 1, RC + j - 1
        X = f'${L(HC)}{ra}'
        ws.write_formula(ra - 1, HC, f'=IF({KR}="","",IFERROR(MATCH({KR}*1000+500+{j},{JR("skey")},0),""))')
        ws.write_formula(ra - 1, 0, f'=IF({X}="","","Проба {j}")', ct)
        for c, n, fm in ((1, 'hours', cg), (2, 'refpct', c1)):
            e = f'INDEX({JR(n)},{X})'
            ws.write_formula(ra - 1, c, f'=IF({X}="","",IF({e}="","",{e}))', fm)
        for c, n in ((3, 'p19'), (4, 'p8'), (5, 'p4'), (6, 'ppan')):
            col = L(c)
            ws.write_formula(ra - 1, c, f'=IF({X}="","",INDEX({JR(n)},{X}))', c1)
            ws.write_formula(rb - 1, c, f'=IF(OR({X}="",NOT(ISNUMBER({col}${RM}))),"",{col}{ra}-{col}${RM})',
                             F(num_format='+0.0;-0.0;0.0', align='center', **CALC))
            ws.write_formula(rcx - 1, c, (
                f'=IF(OR({X}="",NOT(ISNUMBER($C{ra})),NOT(ISNUMBER({col}${RM}))),"",IF(OR({col}${RM}=0,$C{ra}>=100),"",'
                f'100*({col}${RM}-$C{ra}/100*{col}{ra})/((1-$C{ra}/100)*{col}${RM})))'), c0)
        for rr in (rb, rcx):
            ws.write_formula(rr - 1, 0, f'=IF({X}="","","Проба {j}")', ct)
            ws.write_blank(rr - 1, 1, None, ct)
            ws.write_blank(rr - 1, 2, None, ct)
    REND = RC + RPT_REF - 1

    # условное форматирование отчёта
    for c in (3, 4, 5, 6):
        col = L(c)
        cell = f'{col}{P0}'
        crit = (f'=AND(ISNUMBER({cell}),OR(AND(ISNUMBER({col}${RMIN}),{cell}<{col}${RMIN}),'
                f'AND(ISNUMBER({col}${RMAX}),{cell}>{col}${RMAX})))')
        ws.conditional_format(P0 - 1, c, RM - 1, c, {'type': 'formula', 'criteria': crit, 'format': bad})
    for c in (4, 7):
        cell = f'${L(c)}${RCV}'
        ws.conditional_format(RCV - 1, c, RCV - 1, c, {'type': 'formula', 'criteria': f'=AND({TCc}=1,ISNUMBER({cell}),{cell}<={CV_T})', 'format': good})
        ws.conditional_format(RCV - 1, c, RCV - 1, c, {'type': 'formula', 'criteria': f'=AND({TCc}=1,ISNUMBER({cell}),{cell}>{CV_L})', 'format': bad})
        ws.conditional_format(RCV - 1, c, RCV - 1, c, {'type': 'formula', 'criteria': f'=AND({TCc}=1,ISNUMBER({cell}))', 'format': warn})
    ws.conditional_format('B12', {'type': 'formula', 'criteria': '=LEFT($B$12,7)="В норме"', 'format': good})
    ws.conditional_format('B12', {'type': 'formula', 'criteria': '=AND($B$12<>"",LEFT($B$12,3)<>"Нет")', 'format': bad})
    ws.conditional_format('B13', {'type': 'formula', 'criteria': '=LEFT($B$13,9)="Однородно"', 'format': good})
    ws.conditional_format('B13', {'type': 'formula', 'criteria': '=LEFT($B$13,11)="Неоднородно"', 'format': bad})
    ws.conditional_format('B13', {'type': 'formula', 'criteria': '=OR(LEFT($B$13,9)="Допустимо",LEFT($B$13,4)="Мало")', 'format': warn})
    ws.conditional_format('B14', {'type': 'formula', 'criteria': '=LEFT($B$14,14)="Нет сортировки"', 'format': good})
    ws.conditional_format('B14', {'type': 'formula', 'criteria': '=LEFT($B$14,10)="Сортировка"', 'format': bad})
    for c in (3, 4, 5, 6):
        cell = f'{L(c)}{RB}'
        ws.conditional_format(RB - 1, c, RB + RPT_REF - 2, c, {
            'type': 'formula', 'criteria': f'=AND(ISNUMBER({cell}),ABS({cell})>{SORT_THR})', 'format': bad})

    # графики отчёта
    wb.define_name(f"'{SH_R}'!rptPts", f"=OFFSET('{SH_R}'!$B${P0},0,0,MAX(1,MIN({RPT_PTS},N('{SH_R}'!{NN}))),1)")
    for nm, col in (('rptTop', 'D'), ('rptMid', 'E'), ('rptBot', 'H')):
        wb.define_name(f"'{SH_R}'!{nm}", f"=OFFSET('{SH_R}'!${col}${P0},0,0,MAX(1,MIN({RPT_PTS},N('{SH_R}'!{NN}))),1)")
    font = {'name': 'Arial', 'size': 9}
    ch = wb.add_chart({'type': 'line'})
    for nm, ttl, color in (('rptMid', '8 мм, %', '#2E75B6'), ('rptBot', '4 мм + поддон, %', '#C55A11'), ('rptTop', '19 мм, %', '#7F7F7F')):
        ch.add_series({'name': ttl, 'categories': f"='{SH_R}'!rptPts", 'values': f"='{SH_R}'!{nm}",
                       'line': {'color': color, 'width': 2.25},
                       'marker': {'type': 'circle', 'size': 6, 'fill': {'color': color}, 'border': {'color': color}}})
    ch.set_title({'name': 'Распределение вдоль кормового стола', 'name_font': {'name': 'Arial', 'size': 11}})
    ch.set_x_axis({'name': 'Точка отбора (1 — начало раздачи)', 'name_font': font, 'num_font': font})
    ch.set_y_axis({'name': '% массы пробы', 'name_font': font, 'num_font': font, 'min': 0,
                   'major_gridlines': {'visible': True, 'line': {'color': '#D9D9D9'}}})
    ch.set_legend({'position': 'bottom', 'font': font})
    ch.set_size({'width': 620, 'height': 330})
    ws.insert_chart('L2', ch)
    ch2 = wb.add_chart({'type': 'column'})
    cats = [SH_R, 19, 3, 19, 6]
    for ttl, rr, color in (('Норма, мин', RMIN, '#BFBFBF'), ('Среднее по замесу', RM, '#2E75B6'), ('Норма, макс', RMAX, '#7F7F7F')):
        ch2.add_series({'name': ttl, 'categories': cats, 'values': [SH_R, rr - 1, 3, rr - 1, 6],
                        'fill': {'color': color}, 'border': {'none': True}, 'gap': 80})
    ch2.set_title({'name': 'Среднее распределение и нормы', 'name_font': {'name': 'Arial', 'size': 11}})
    ch2.set_x_axis({'num_font': font})
    ch2.set_y_axis({'name': '% массы пробы', 'name_font': font, 'num_font': font, 'min': 0,
                    'major_gridlines': {'visible': True, 'line': {'color': '#D9D9D9'}}})
    ch2.set_legend({'position': 'bottom', 'font': font})
    ch2.set_size({'width': 620, 'height': 330})
    ws.insert_chart('L20', ch2)
    ws.set_landscape()
    ws.set_paper(9)
    ws.fit_to_pages(1, 1)
    ws.print_area(0, 0, REND, 20)
    ws.protect('', PROT)

    # ======================================================================
    # ДИНАМИКА
    # ======================================================================
    ws = sD
    for c, w in enumerate([8, 9, 11, 18, 10, 7, 8, 8, 8, 9, 9, 10, 9, 12, 8, 9, 8, 8, 9, 9, 22, 18, 40]):
        ws.set_column(c, c, w)
    DH = 24
    ws.set_column(DH, DH, 10, None, {'hidden': True})
    ws.write('A1', 'ДИНАМИКА ПО ГРУППЕ', title)
    ws.write('A2', f'Последние {DYN_N} замесов и {DYN_N} суток потребления выбранной группы. Пустая жёлтая ячейка — '
                   'замесы всех групп вместе; потребление показывается только по одной группе.', hint)
    ws.write('A3', 'Группа:', lbl)
    ws.merge_range('B3:D3', src.get('dyn_sel') or '', F(bold=True, **INP))
    ws.data_validation('B3', {'validate': 'list', 'source': '=lstGroups', 'error_title': 'Группа',
                              'error_message': 'Выберите группу из списка или очистите ячейку.'})
    ws.merge_range('F3:H3', 'Найдено замесов TMR:', lbl)
    ws.write_formula('I3', f'=IF($B$3="",SUM({ZR("tmr")}),COUNTIFS({ZR("group")},$B$3,{ZR("tmr")},1))', F(bold=True, num_format='0', align='center', **CALC))
    ws.merge_range('F4:H4', 'Показано на графиках:', lbl)
    ws.write_formula('I4', f'=MIN({DYN_N},$I$3)', F(bold=True, num_format='0', align='center', **CALC))
    ws.merge_range('K3:M3', 'Суток с потреблением:', lbl)
    ws.write_formula('N3', f'=IF($B$3="",0,COUNTIFS({PR("group")},$B$3,{PR("full")},1))', F(bold=True, num_format='0', align='center', **CALC))
    ws.merge_range('K4:M4', 'Показано на графиках:', lbl)
    ws.write_formula('N4', f'=MIN({DYN_N},$N$3)', F(bold=True, num_format='0', align='center', **CALC))
    T0 = 60                                # строка заголовка таблицы (1-based)
    dh = ['№ п/п', '№ в истории', 'Дата раздачи', 'Группа', 'Метка', 'Проб', '19 мм, %', '8 мм, %', '4 мм, %', 'Поддон, %',
          '> 4 мм, %', 'peNDF, % СВ', 'CV 8 мм, %', 'CV 4 мм + поддон, %', 'Цель CV', 'Допуст. CV', 'pef мин', 'pef макс',
          'peNDF мин', 'peNDF макс', 'Структура', 'Однородность', 'Сортировка']
    ws.merge_range(T0 - 2, 0, T0 - 2, len(dh) - 1, 'ДАННЫЕ ГРАФИКОВ', sec)
    for c, h in enumerate(dh):
        ws.write(T0 - 1, c, h, F(**HDR))
    ws.set_row(T0 - 1, 42)
    DT0 = T0 + 1
    for j in range(1, DYN_N + 1):
        r = DT0 + j - 1
        O = f'${L(DH)}{r}'
        Bk = f'$B{r}'
        ws.write_formula(r - 1, DH, f'=IF({j}<=$I$4,MAX(0,$I$3-{DYN_N})+{j},"")')
        ws.write_formula(r - 1, 0, f'=IF({O}="","",{j})', c0)
        ws.write_formula(r - 1, 1, f'=IF({O}="","",IF($B$3="",MATCH({O},{ZR("aord")},0),MATCH($B$3&"|"&{O},{ZR("gkey")},0)))', c0)

        def dz(col, fmt, c):
            e = f'INDEX({ZR(col)},{Bk})'
            ws.write_formula(r - 1, c, f'=IF({Bk}="","",IF({e}="","",{e}))', fmt)

        dz('date', zd, 2)
        dz('group', ct, 3)
        ws.write_formula(r - 1, 4, f'=IF({Bk}="","",RIGHT("0"&DAY($C{r}),2)&"."&RIGHT("0"&MONTH($C{r}),2)&"."&RIGHT(YEAR($C{r}),2))', ct)
        dz('n', c0, 5)
        for c, col in ((6, 'm19'), (7, 'm8'), (8, 'm4'), (9, 'mpan'), (10, 'pef'), (11, 'pendf')):
            dz(col, c1, c)
        dz('cv8', z2, 12)
        dz('cvbot', z2, 13)
        for c, ref in ((14, CV_T), (15, CV_L), (16, PEF_MIN), (17, PEF_MAX), (18, PE_MIN), (19, PE_MAX)):
            ws.write_formula(r - 1, c, f'=IF({Bk}="","",{ref})', c1)
        dz('struct', ct, 20)
        dz('unif', ct, 21)
        dz('sort', ct, 22)
    DT1 = DT0 + DYN_N - 1
    for c in (12, 13):
        cell = f'{L(c)}{DT0}'
        ws.conditional_format(DT0 - 1, c, DT1 - 1, c, {'type': 'formula', 'criteria': f'=AND(ISNUMBER({cell}),{cell}<={CV_T})', 'format': good})
        ws.conditional_format(DT0 - 1, c, DT1 - 1, c, {'type': 'formula', 'criteria': f'=AND(ISNUMBER({cell}),{cell}>{CV_L})', 'format': bad})
        ws.conditional_format(DT0 - 1, c, DT1 - 1, c, {'type': 'formula', 'criteria': f'=ISNUMBER({cell})', 'format': warn})
    dyn = dict(dynLbl='E', dynP19='G', dynP8='H', dynP4='I', dynPan='J', dynPef='K', dynPeNDF='L', dynCvMid='M',
               dynCvBot='N', dynCvT='O', dynCvL='P', dynPefMin='Q', dynPefMax='R', dynPeMin='S', dynPeMax='T')
    for nm, col in dyn.items():
        wb.define_name(f"'{SH_D}'!{nm}", f"=OFFSET('{SH_D}'!${col}${DT0},0,0,MAX(1,'{SH_D}'!$I$4),1)")
    dn = lambda nm: f"='{SH_D}'!{nm}"
    catd = ['01.01.26']
    tfont = {'name': 'Arial', 'size': 11}
    xax = {'num_font': {'name': 'Arial', 'size': 8, 'rotation': -45}}
    grid = {'visible': True, 'line': {'color': '#D9D9D9'}}

    def line_series(chart, name, vals, color, dash='dash'):
        chart.add_series({'name': name, 'categories': dn('dynLbl'), 'categories_data': catd, 'values': dn(vals),
                          'line': {'color': color, 'width': 1.5, 'dash_type': dash}, 'marker': {'type': 'none'}})

    cA = wb.add_chart({'type': 'column'})
    for nm, ttl, color in (('dynCvMid', 'CV 8 мм, %', '#2E75B6'), ('dynCvBot', 'CV 4 мм + поддон, %', '#C55A11')):
        cA.add_series({'name': ttl, 'categories': dn('dynLbl'), 'categories_data': catd, 'values': dn(nm),
                       'fill': {'color': color}, 'border': {'none': True}, 'gap': 60})
    lA = wb.add_chart({'type': 'line'})
    line_series(lA, 'Цель', 'dynCvT', '#00B050')
    line_series(lA, 'Допустимо', 'dynCvL', '#C00000')
    cA.combine(lA)
    cA.set_title({'name': 'Однородность смешивания: CV между пробами замеса, %', 'name_font': tfont})
    cA.set_x_axis(xax)
    cA.set_y_axis({'min': 0, 'num_font': font, 'major_gridlines': grid})
    cA.set_legend({'position': 'bottom', 'font': font})
    cA.set_size({'width': 690, 'height': 340})
    ws.insert_chart('A6', cA)

    cB = wb.add_chart({'type': 'column', 'subtype': 'percent_stacked'})
    for nm, ttl, color in (('dynPan', 'Поддон', '#BFBFBF'), ('dynP4', '4 мм', '#9DC3E6'), ('dynP8', '8 мм', '#2E75B6'), ('dynP19', '19 мм', '#1F4E78')):
        cB.add_series({'name': ttl, 'categories': dn('dynLbl'), 'categories_data': catd, 'values': dn(nm),
                       'fill': {'color': color}, 'border': {'none': True}, 'gap': 40})
    cB.set_title({'name': 'Структура: распределение по ситам, %', 'name_font': tfont})
    cB.set_x_axis(xax)
    cB.set_y_axis({'num_font': font, 'major_gridlines': grid})
    cB.set_legend({'position': 'bottom', 'font': font})
    cB.set_size({'width': 690, 'height': 340})
    ws.insert_chart('K6', cB)

    cC = wb.add_chart({'type': 'line'})
    cC.add_series({'name': 'Доля частиц > 4 мм, %', 'categories': dn('dynLbl'), 'categories_data': catd, 'values': dn('dynPef'),
                   'line': {'color': '#2E75B6', 'width': 2.25},
                   'marker': {'type': 'circle', 'size': 6, 'fill': {'color': '#2E75B6'}, 'border': {'color': '#2E75B6'}}})
    line_series(cC, 'Цель, мин', 'dynPefMin', '#00B050')
    line_series(cC, 'Цель, макс', 'dynPefMax', '#00B050', 'long_dash')
    cC.set_title({'name': 'Доля частиц крупнее 4 мм (pef), %', 'name_font': tfont})
    cC.set_x_axis(xax)
    cC.set_y_axis({'num_font': font, 'major_gridlines': grid, 'min': 40, 'max': 90})
    cC.set_legend({'position': 'bottom', 'font': font})
    cC.set_size({'width': 690, 'height': 340})
    ws.insert_chart('A24', cC)

    cD = wb.add_chart({'type': 'column'})
    cD.add_series({'name': 'peNDF, % СВ', 'categories': dn('dynLbl'), 'categories_data': catd, 'values': dn('dynPeNDF'),
                   'fill': {'color': '#70AD47'}, 'border': {'none': True}, 'gap': 60})
    lD = wb.add_chart({'type': 'line'})
    line_series(lD, 'Цель, мин', 'dynPeMin', '#7F7F7F')
    line_series(lD, 'Цель, макс', 'dynPeMax', '#7F7F7F', 'long_dash')
    cD.combine(lD)
    cD.set_title({'name': 'peNDF, % СВ (считается, если указан NDF рациона)', 'name_font': tfont})
    cD.set_x_axis(xax)
    cD.set_y_axis({'min': 0, 'num_font': font, 'major_gridlines': grid})
    cD.set_legend({'position': 'bottom', 'font': font})
    cD.set_size({'width': 690, 'height': 340})
    ws.insert_chart('K24', cD)

    # потребление СВ и остатки по суткам
    IT0 = T0 + DYN_N + 3                   # строка заголовка второй таблицы
    ih = ['№ п/п', 'Строка листа', 'Дата', 'Метка', 'Голов', 'СВ, кг на голову', 'Среднее за 7 дней', 'Остаток, %',
          'Цель, мин', 'Цель, макс']
    ws.merge_range(IT0 - 2, 0, IT0 - 2, len(dh) - 1, 'ДАННЫЕ ГРАФИКОВ ПОТРЕБЛЕНИЯ', sec)
    for c, h in enumerate(ih):
        ws.write(IT0 - 1, c, h, F(**HDR))
    ws.set_row(IT0 - 1, 42)
    ID0 = IT0 + 1
    for j in range(1, DYN_N + 1):
        r = ID0 + j - 1
        O = f'${L(DH)}{r}'
        Bk = f'$B{r}'
        ws.write_formula(r - 1, DH, f'=IF({j}<=$N$4,MAX(0,$N$3-{DYN_N})+{j},"")')
        ws.write_formula(r - 1, 0, f'=IF({O}="","",{j})', c0)
        ws.write_formula(r - 1, 1, f'=IF({O}="","",MATCH($B$3&"|"&{O},{PR("gkey")},0)+{I0 - 1})', c0)
        pos = f'{Bk}-{I0 - 1}'
        ws.write_formula(r - 1, 2, f'=IF({Bk}="","",INDEX({PR("date")},{pos}))', zd)
        ws.write_formula(r - 1, 3, f'=IF({Bk}="","",RIGHT("0"&DAY($C{r}),2)&"."&RIGHT("0"&MONTH($C{r}),2)&"."&RIGHT(YEAR($C{r}),2))', ct)
        ws.write_formula(r - 1, 4, f'=IF({Bk}="","",INDEX({PR("heads")},{pos}))', c0)
        for c, col in ((5, 'dmi'), (6, 'avg7'), (7, 'refpct')):
            ws.write_formula(r - 1, c, f'=IF({Bk}="","",INDEX({PR(col)},{pos}))', c1)
        ws.write_formula(r - 1, 8, f'=IF({Bk}="","",INDEX({PR("reflo")},{pos}))', c1)
        ws.write_formula(r - 1, 9, f'=IF({Bk}="","",INDEX({PR("refhi")},{pos}))', c1)
    for nm, col in (('dynIntLbl', 'D'), ('dynDmi', 'F'), ('dynDmiAvg', 'G'), ('dynRefPct', 'H'), ('dynRefMin', 'I'), ('dynRefMax', 'J')):
        wb.define_name(f"'{SH_D}'!{nm}", f"=OFFSET('{SH_D}'!${col}${ID0},0,0,MAX(1,'{SH_D}'!$N$4),1)")
    cE = wb.add_chart({'type': 'line'})
    cE.add_series({'name': 'Потребление СВ, кг на голову', 'categories': dn('dynIntLbl'), 'categories_data': catd,
                   'values': dn('dynDmi'), 'line': {'color': '#2E75B6', 'width': 2.25},
                   'marker': {'type': 'circle', 'size': 5, 'fill': {'color': '#2E75B6'}, 'border': {'color': '#2E75B6'}}})
    cE.add_series({'name': 'Среднее за 7 дней', 'categories': dn('dynIntLbl'), 'categories_data': catd,
                   'values': dn('dynDmiAvg'), 'line': {'color': '#C55A11', 'width': 1.75, 'dash_type': 'dash'},
                   'marker': {'type': 'none'}})
    cE.set_title({'name': 'Потребление сухого вещества, кг на голову в сутки', 'name_font': tfont})
    cE.set_x_axis(xax)
    cE.set_y_axis({'num_font': font, 'major_gridlines': grid})
    cE.set_legend({'position': 'bottom', 'font': font})
    cE.set_size({'width': 690, 'height': 340})
    ws.insert_chart('A42', cE)
    cF = wb.add_chart({'type': 'column'})
    cF.add_series({'name': 'Остаток, % от раздачи', 'categories': dn('dynIntLbl'), 'categories_data': catd,
                   'values': dn('dynRefPct'), 'fill': {'color': '#70AD47'}, 'border': {'none': True}, 'gap': 60})
    lF = wb.add_chart({'type': 'line'})
    for nm, ttl, dash in (('dynRefMin', 'Цель, мин', 'dash'), ('dynRefMax', 'Цель, макс', 'long_dash')):
        lF.add_series({'name': ttl, 'categories': dn('dynIntLbl'), 'categories_data': catd, 'values': dn(nm),
                       'line': {'color': '#7F7F7F', 'width': 1.5, 'dash_type': dash}, 'marker': {'type': 'none'}})
    cF.combine(lF)
    cF.set_title({'name': 'Остатки корма, % от раздачи', 'name_font': tfont})
    cF.set_x_axis(xax)
    cF.set_y_axis({'min': 0, 'num_font': font, 'major_gridlines': grid})
    cF.set_legend({'position': 'bottom', 'font': font})
    cF.set_size({'width': 690, 'height': 340})
    ws.insert_chart('K42', cF)
    ws.set_landscape()
    ws.set_paper(9)
    ws.fit_to_pages(1, 0)
    ws.protect('', PROT)

    # ======================================================================
    # СВОДКА
    # ======================================================================
    ws = sS
    for c, w in enumerate([24, 10, 12, 12, 12, 12, 12, 11, 11, 13, 13, 13, 13, 14, 13]):
        ws.set_column(c, c, w)
    SHC = 23
    ws.set_column(SHC, SHC, 12, None, {'hidden': True})
    ws.write('A1', 'СВОДКА ЗА ПЕРИОД', title)
    ws.write('A2', 'Сравнение групп, миксеров и операторов. Пустые даты — весь журнал. '
                   'Корм — по исходной ведомости, без поправки Kepler.', hint)
    ws.write('A3', 'Период с:', lbl)
    for cell, key in (('B3', 'sum_from'), ('D3', 'sum_to')):
        dfmt = F(num_format='dd.mm.yyyy', align='center', **INP)
        if isinstance(src.get(key), datetime.date):
            ws.write_datetime(cell, src[key], dfmt)
        else:
            ws.write_blank(cell, None, dfmt)
    ws.write('C3', 'по:', lbl)
    for cell in ('B3', 'D3'):
        ws.data_validation(cell, {'validate': 'date', 'criteria': 'between', 'minimum': datetime.date(2015, 1, 1),
                                  'maximum': datetime.date(2100, 1, 1), 'error_title': 'Дата',
                                  'error_message': 'Введите дату, например 01.11.2026, или очистите ячейку.'})
    ws.write_formula(2, SHC, '=IF($B$3="",0,$B$3)')
    ws.write_formula(3, SHC, '=IF($D$3="",2958465,$D$3)')
    DFROM, DTO = f'${L(SHC)}$3', f'${L(SHC)}$4'
    pct0 = F(num_format='0', align='center', **CALC)

    def crit(keycol, a, extra=''):
        return (f'{ZR(keycol)},{a},{ZR("tmr")},1,{ZR("date")},">="&{DFROM},{ZR("date")},"<="&{DTO}{extra}')

    def avgif(col, keycol, a, extra=''):
        return f'IFERROR(AVERAGEIFS({ZR(col)},{crit(keycol, a, extra)}),"")'

    def share(keycol, a, col, val, denom_extra):
        den = f'COUNTIFS({crit(keycol, a, denom_extra)})'
        return f'IF({den}=0,"",COUNTIFS({crit(keycol, a)},{ZR(col)},"{val}")/{den}*100)'

    ws.merge_range('A5:O5', 'ПО ГРУППАМ', sec)
    gh = ['Группа', 'Замесов', '19 мм, %', '8 мм, %', '4 мм, %', 'Поддон, %', '> 4 мм, %', 'peNDF, % СВ', 'Средний CV 8 мм, %',
          'Средний CV 4 мм + поддон, %', 'Однородных замесов, %', 'В норме по структуре, %', 'С сортировкой, % от проверенных',
          'Потребление СВ, кг на голову', 'Остаток корма, % от раздачи']
    for c, h in enumerate(gh):
        ws.write(5, c, h, F(**HDR))
    ws.set_row(5, 54)
    for i in range(N_GROUPS):
        r = 7 + i
        a = f'$A{r}'
        ws.write_formula(r - 1, 0, f'=IF({S(f"$A${LIST0 + i}")}="","",{S(f"$A${LIST0 + i}")})', lbl)
        ws.write_formula(r - 1, 1, f'=IF({a}="","",COUNTIFS({crit("group", a)}))', c0)
        for c, col in ((2, 'm19'), (3, 'm8'), (4, 'm4'), (5, 'mpan'), (6, 'pef'), (7, 'pendf')):
            ws.write_formula(r - 1, c, f'=IF({a}="","",{avgif(col, "group", a)})', c1)
        cvx = f',{ZR("cvok")},1'
        ws.write_formula(r - 1, 8, f'=IF({a}="","",{avgif("cv8", "group", a, cvx)})', z2)
        ws.write_formula(r - 1, 9, f'=IF({a}="","",{avgif("cvbot", "group", a, cvx)})', z2)
        ws.write_formula(r - 1, 10, f'=IF({a}="","",{share("group", a, "unif", "Однородно", cvx)})', pct0)
        ws.write_formula(r - 1, 11, f'=IF({a}="","",{share("group", a, "struct", "В норме", "")})', pct0)
        nrx = f',{ZR("nref")},">0"'
        ws.write_formula(r - 1, 12, f'=IF({a}="","",{share("group", a, "sort", "Сортировка*", nrx)})', pct0)
        for c, col in ((13, 'dmi'), (14, 'refpct')):
            ws.write_formula(r - 1, c, (
                f'=IF({a}="","",IFERROR(AVERAGEIFS({PR(col)},{PR("group")},{a},{PR("date")},">="&{DFROM},'
                f'{PR("date")},"<="&{DTO}),""))'), c1)
    r_m = 7 + N_GROUPS + 1                 # заголовок блока миксеров
    mh = ['Миксер', 'Замесов', 'Средний CV 8 мм, %', 'Средний CV 4 мм + поддон, %', 'Однородных замесов, %',
          'Среднее время смешивания, мин', 'Средняя загрузка, кг']

    def block(row, title_text, keycol, listcol, count, head0):
        ws.merge_range(row - 1, 0, row - 1, 12, title_text, sec)
        heads_ = [head0] + mh[1:]
        for c, h in enumerate(heads_):
            ws.write(row, c, h, F(**HDR))
        ws.set_row(row, 54)
        for i in range(count):
            r = row + 2 + i
            a = f'$A{r}'
            src = S(f"${listcol}${LIST0 + i}")
            ws.write_formula(r - 1, 0, f'=IF({src}="","",{src})', lbl)
            ws.write_formula(r - 1, 1, f'=IF({a}="","",COUNTIFS({crit(keycol, a)}))', c0)
            cvx = f',{ZR("cvok")},1'
            ws.write_formula(r - 1, 2, f'=IF({a}="","",{avgif("cv8", keycol, a, cvx)})', z2)
            ws.write_formula(r - 1, 3, f'=IF({a}="","",{avgif("cvbot", keycol, a, cvx)})', z2)
            ws.write_formula(r - 1, 4, f'=IF({a}="","",{share(keycol, a, "unif", "Однородно", cvx)})', pct0)
            ws.write_formula(r - 1, 5, f'=IF({a}="","",{avgif("mixmin", keycol, a)})', c1)
            ws.write_formula(r - 1, 6, f'=IF({a}="","",{avgif("loadkg", keycol, a)})', c0)
        return row + 2 + count

    nxt = block(r_m, 'ПО МИКСЕРАМ', 'mixer', 'C', N_MIXERS, 'Миксер')
    block(nxt + 1, 'ПО ОПЕРАТОРАМ', 'oper', 'E', N_OPERS, 'Оператор')
    ws.freeze_panes(3, 1)
    ws.set_landscape()
    ws.set_paper(9)
    ws.fit_to_pages(1, 0)
    ws.protect('', PROT)

    # ======================================================================
    # ИНСТРУКЦИЯ
    # ======================================================================
    ws = sI
    ws.set_column('A:A', 3)
    ws.set_column('B:B', 128)
    ws.hide_gridlines(2)
    h1 = F(bold=True, font_size=16, font_color=BLUE)
    h2 = F(bold=True, font_size=11, font_color='#FFFFFF', bg_color=BLUE)
    tx = F(text_wrap=True, valign='top')
    yl = F(text_wrap=True, valign='top', bg_color='#FFF9DB', border=1, border_color='#BFBFBF')
    gr = F(text_wrap=True, valign='top', bg_color='#F2F2F2', border=1, border_color='#BFBFBF')
    lines = [
        (h1, 'Анализ кормления — Пенсильванское сито 19 / 8 / 4 мм' + (' (ДЕМО-ДАННЫЕ)' if demo else '')),
        (hint, 'Версия 2.2.5 от 13.12.2026. Заменяет файл «Пенсельванское сито.xlsx»: те же расчёты Penn State, '
               'плюс журнал, однородность смешивания, сортировка, потребление, обход группы (жвачка и навоз 1–5), промывка навоза и контроль СВ кормов.'),
        (None, ''),
        (h2, 'ЦВЕТА'),
        (yl, 'Жёлтые ячейки — заполняете вы.'),
        (gr, 'Серые ячейки считаются сами, менять их не нужно. Листы защищены от случайной правки без пароля: '
             'Рецензирование → Снять защиту листа.'),
        (None, ''),
        (h2, 'ЛИСТЫ'),
        (tx, 'Журнал — ввод просевов: одна строка = одна проба.'),
        (tx, 'Потребление — ввод суточного потребления: одна строка = одна группа за сутки. Считает сухое вещество на голову и остатки.'),
        (tx, 'Обход группы — подсчёт жвачки у лежащих коров (%) и оценка консистенции навоза целыми баллами 1–5 за один проход по секции.'),
        (tx, 'Навоз — промывка навоза через три сита: одна строка = одна сборная проба группы. Считает доли остатка и сравнивает с нормами в шапке листа.'),
        (tx, 'СВ кормов — контроль сухого вещества кукурузного силоса, сенажа и TMR (сушка или готовый %): отклонение от рациона, поправка навески в миксере и нормы Penn State Extension.'),
        (tx, 'Отчёт — результат по одному замесу: нормы, однородность, сортировка, графики. По умолчанию показан последний внесённый замес.'),
        (tx, 'Замесы — история: одна строка на замес, можно фильтровать по группе, миксеру, оценке.'),
        (tx, f'Динамика — графики по группе: последние {DYN_N} замесов и {DYN_N} суток потребления.'),
        (tx, 'Сводка усредняет потреблённое СВ на голову и долю остатков по заполненным суткам исходной ведомости. '
             'В приложении удельные показатели за период '
             'считаются по суммам (например, потреблённое СВ делится на сумму суточного поголовья).'),
        (tx, 'DairyPlan — суточная сверка молока. FE считается, если подтверждены молоко и потребление СВ. Если '
             'раздача подтверждена по загрузке Kepler, взят исправленный вес — он и его источник указаны в столбцах '
             '«Раздача для FE» и «Вес раздачи для FE»; на листах «Потребление» и «Сводка» остаётся исходный вес. '
             'FE за период в приложении равна сумме молока, делённой на сумму потреблённого СВ по тем же суткам '
             'с учётом отбора нулевых остатков.'),
        (tx, 'Настройки — нормы, пороги, списки групп, миксеров и операторов.'),
        (None, ''),
        (h2, 'ПЕРВЫЙ ЗАПУСК'),
        (tx, '1. На листе «Настройки» внесите свои группы, миксеры и операторов в блок «Списки» — сверху вниз, без пустых строк.'),
        (tx, '2. Там же выберите набор норм для TMR (Penn State, Miner Institute или свои) и при необходимости поправьте пороги.'),
        (tx, '3. В журнале уже есть две пробы из старого файла (ВР гр 6, 13.05.2023) — как пример заполнения. '
             'Если они не нужны, очистите в этих строках жёлтые ячейки.'),
        (None, ''),
        (h2, 'КАК ВНОСИТЬ ПРОСЕВ'),
        (tx, '1. На листе «Журнал» в первой пустой строке укажите дату раздачи, группу, тип пробы, номер точки и четыре массы в граммах. Пустое сито — 0.'),
        (tx, '2. У всех проб одного замеса одинаковые дата, группа и № замеса. Если замес за день один, № можно не заполнять. '
             'Повторяющиеся ячейки копируйте вниз: выделите их вместе с пустыми строками ниже и нажмите Ctrl+D.'),
        (tx, '3. Миксер, оператора, СВ, NDF, время смешивания и загрузку достаточно указать в первой строке замеса.'),
        (tx, '4. Остатки вносите строками с типом «Остатки» с теми же датой раздачи, группой и № замеса. '
             'Укажите, через сколько часов после раздачи взята проба, и остаток в % от розданного.'),
        (tx, '5. В столбце «Проверка» должно быть «ОК». Ошибочную строку не удаляйте — очистите в ней жёлтые ячейки клавишей Delete.'),
        (tx, '6. Откройте лист «Отчёт».'),
        (None, ''),
        (h2, 'ПОТРЕБЛЕНИЕ СУХОГО ВЕЩЕСТВА НА ГОЛОВУ'),
        (tx, '1. На листе «Потребление» одна строка — одна группа за сутки: дата, группа, число голов, сколько корма роздано за сутки '
             '(все раздачи вместе, кг), сухое вещество корма в % и масса остатков в кг.'),
        (tx, '2. Потребление СВ на голову = (роздано × СВ корма − остатки × СВ остатков) : голов. Если СВ остатков не измеряли, '
             'оно принимается равным СВ корма; остатки обычно суше, поэтому потребление тогда слегка завышено.'),
        (tx, '3. Без массы остатков потребление не считается — показывается только розданное СВ на голову. Остатков нет — впишите 0.'),
        (tx, '4. «Среднее за 7 дней» — по семи предыдущим суткам; «Отклонение» показывает, насколько сегодняшнее потребление группы отличается от него. '
             'Остаток сравнивается с целью из «Настроек» (1–3 % от раздачи).'),
        (tx, '5. Если за дату и группу замеса есть строка на листе «Потребление», в отчёте по замесу появится потребление СВ и peNDF в кг на голову.'),
        (None, ''),
        (h2, 'ОТБОР ПРОБ ДЛЯ ОЦЕНКИ ОДНОРОДНОСТИ (ПРОТОКОЛ TMR AUDIT)'),
        (tx, '• 10 проб одного замеса на равных расстояниях вдоль кормового стола, сразу после раздачи, пока коровы не начали есть.'),
        (tx, '• Точка 1 — начало выгрузки, точка 10 — конец. Так по графику видно, меняется ли корм от начала к концу.'),
        (tx, '• Объём каждой пробы одинаковый, около 1,4 л (350–550 г). Пробы не сушить.'),
        (None, ''),
        (h2, 'ТЕХНИКА ПРОСЕВА (PENN STATE)'),
        (tx, '• Сита сверху вниз: 19 мм, 8 мм, 4 мм, поддон. Ровная гладкая поверхность.'),
        (tx, '• 5 движений в одну сторону, поворот на четверть оборота. Всего 8 серий — 40 движений.'),
        (tx, '• Ход около 17 см, не реже 1,1 движения в секунду, без вертикальных встряхиваний.'),
        (tx, '• При сухом веществе пробы ниже 45 % разделение может быть неточным.'),
        (None, ''),
        (h2, 'КАК ЧИТАТЬ РЕЗУЛЬТАТ'),
        (tx, 'Структура. Доля на каждом сите сравнивается с нормами из «Настроек». Стрелка ↑ — больше нормы, ↓ — меньше.'),
        (tx, 'Однородность. Коэффициент вариации (CV) между пробами одного замеса по ситу 8 мм и по сумме «4 мм + поддон». '
             'Цель — не более 2,5 %. CV по ситу 19 мм всегда высокий и в оценку не входит.'),
        (tx, 'Дрейф. Если доля «4 мм + поддон» устойчиво растёт или падает от первой точки к последней — проверьте, '
             'ровно ли стоит миксер, куда загружают компоненты и сколько длится смешивание.'),
        (tx, 'Сортировка. Разница между остатками и свежим кормом по каждому ситу. Больше 5 п.п. — коровы сортируют корм.'),
        (tx, 'Индекс сортировки. 100 — сортировки нет, меньше 100 — фракцию оставляют, больше 100 — выбирают. '
             'Считается, если указан остаток в % от раздачи. Расчёт по натуральной массе, без поправки на СВ фракций.'),
        (tx, 'peNDF = доля частиц крупнее 4 мм × NDF рациона. Зерно и гранулы на сите 4 мм завышают оценку.'),
        (None, ''),
        (h2, 'ОГРАНИЧЕНИЯ'),
        (tx, f'• Журнал рассчитан на {N_ROWS} проб и {N_SESS} замесов, лист «Потребление» — на {N_INT} строк. Потом начните новую книгу.'),
        (tx, '• Замесы нумеруются в порядке внесения. Вносите их по порядку дат, иначе графики динамики пойдут не по времени.'),
        (tx, '• Средний размер частиц считается с допущением 30 мм для сита 19 мм. При доле больше 8 % на верхнем сите он неточен.'),
        (tx, '• Оценка однородности выводится при 5 и более пробах; протокол требует 10.'),
        (None, ''),
        (h2, 'ИСТОЧНИКИ'),
        (tx, 'Penn State Extension. Penn State Particle Separator (обновлено 06.10.2025). https://extension.psu.edu/penn-state-particle-separator'),
        (tx, 'Penn State Extension. From Harvest to Feed: Understanding Silage Management (табл. 4 — рекомендуемая влажность / СВ силоса и сенажа по типу хранилища).'),
        (tx, 'Penn State Extension. TMR Management – Ensuring Formulated Rations Make it to the Bunk (обновлено 03.12.2024). '
             'https://extension.psu.edu/tmr-management-ensuring-formulated-rations-make-it-to-the-bunk'),
        (tx, 'Oelberg T., Stone W. Monitoring Total Mixed Rations and Feed Delivery Systems. Vet Clin Food Anim. 2014; 30: 721–744.'),
        (tx, 'Oelberg T. What Can Be Learned From TMR Audits? WCDS Advances in Dairy Technology. 2016; 28: 273–286 (в т.ч. заполнение бункера вертикального миксера 40–85 %, оптимум 60–85 %).'),
        (tx, 'Purdue Extension / Kuhn / Trioliet: рекомендации по загрузке вертикальных шнековых TMR-миксеров (20 % свободного объёма, недогруз < 30–40 %, перегруз > 90–95 %).'),
        (tx, 'Grant R. Ruminations on ration particle size. Hoard\'s Dairyman, 18.04.2022. https://hoards.com/article-31849-ruminations-on-ration-particle-size.html'),
        (tx, 'Coon R.E., Duffield T.F., DeVries T.J. Effect of straw particle size on sorting behavior, ruminal fermentation, and milk production. J. Dairy Sci. 2018; 101: 6375–6387 (солома).'),
        (tx, 'Havekes C.D., Duffield T.F., Carpenter A.J., DeVries T.J. Effects of wheat straw chop length in high-straw dry cow diets. J. Dairy Sci. 2020; 103: 254–271 (солома).'),
        (tx, 'Leonardi C., Armentano L. Effect of quantity, quality, and length of alfalfa hay on selective consumption by dairy cows. J. Dairy Sci. 2003; 86: 557–564 (индекс сортировки).'),
    ]
    for i, (fmt, text) in enumerate(lines):
        if fmt is None:
            continue
        ws.write(i, 1, text, fmt)
        if fmt in (tx, yl, gr) and len(text) > 138:
            ws.set_row(i, 27 if len(text) < 250 else 40)
    ws.set_row(0, 26)
    ws.set_portrait()
    ws.set_paper(9)
    ws.fit_to_pages(1, 0)
    ws.protect('', PROT)

    # ======================================================================
    # СОБЫТИЯ И МЕРЫ
    # ======================================================================
    ws = sEV
    for c, w in enumerate([13, 22, 36, 26, 18, 22, 12, 42]):
        ws.set_column(c, c, w)
    ws.set_column(8, 8, 1, None, {'hidden': True})
    ws.write('A1', 'СОБЫТИЯ ФЕРМЫ И КОРРЕКТИРУЮЩИЕ МЕРЫ', title)
    ws.write('A2', 'Маркеры смен корма, погоды, техники и проверенные меры «До → После».', hint)
    ev_heads = ['Дата', 'Тип события', 'Описание', 'Группы', 'Миксер', 'Корм / яма', 'Мера (До→После)', 'Примечание', 'Служебные данные']
    for c, h in enumerate(ev_heads):
        ws.write(2, c, h, F(**HDR))
    ws.set_row(2, 28)
    ev_dfmt = F(num_format='dd.mm.yyyy', align='center', **CALC)
    ev_txt = F(**CALC)
    for idx_e, ev in enumerate(src.get('events') or []):
        rr = 3 + idx_e
        if isinstance(ev.get('date'), datetime.date):
            ws.write_datetime(rr, 0, ev['date'], ev_dfmt)
        else:
            ws.write_string(rr, 0, str(ev.get('date') or ''), ev_txt)
        ws.write_string(rr, 1, str(ev.get('type_label') or ev.get('type') or ''), ev_txt)
        ws.write_string(rr, 2, str(ev.get('title') or ''), ev_txt)
        ws.write_string(rr, 3, str(ev.get('groups') or ''), ev_txt)
        ws.write_string(rr, 4, str(ev.get('mixer') or ''), ev_txt)
        ws.write_string(rr, 5, str(ev.get('feed') or ''), ev_txt)
        ws.write_string(rr, 6, str(ev.get('is_fix') or ''), F(align='center', **CALC))
        ws.write_string(rr, 7, str(ev.get('note') or ''), ev_txt)
        ev_meta = {}
        if ev.get('id'):
            ev_meta['id'] = str(ev['id'])[:80]
        if ev.get('linked_cause'):
            ev_meta['lc'] = str(ev['linked_cause'])[:120]
        if ev_meta:
            ws.write_string(rr, 8, json.dumps(ev_meta, ensure_ascii=False, separators=(',', ':')), ev_txt)
    ws.freeze_panes(3, 0)
    ws.set_landscape()
    ws.set_paper(9)
    ws.protect('', PROT)

    # ======================================================================
    # КОРМОЦЕХ KEPLER
    # ======================================================================
    ws = sKP
    for c, w in enumerate([13, 18, 9, 18, 16, 28, 12, 12, 12, 12, 12, 10, 10, 10, 11, 10, 10]):
        ws.set_column(c, c, w)
    ws.write('A1', 'ДИСЦИПЛИНА КОРМОЦЕХА (KEPLER)', title)
    ws.write('A2', 'Суточные сводки замесов process_id: баланс бункера, заполнение и время раздач.', hint)
    kp_heads = [
        'Дата', 'Замес (process_id)', 'Режим', 'Миксер', 'Оператор', 'Группы',
        'Загружено, кг', 'Выгружено, кг', 'План снимка, кг', 'Баланс, кг', 'Бункер, %',
        'Загр.', '1-я разд.', '2-я разд.', 'Цикл, мин', 'Нулевых выгр.', 'Ошибок датчика',
    ]
    for c, h in enumerate(kp_heads):
        ws.write(2, c, h, F(**HDR))
    ws.set_row(2, 30)
    kp_n0 = F(num_format='#,##0', align='right', **CALC)
    kp_n1 = F(num_format='0.0', align='right', **CALC)
    for idx_k, kb in enumerate(src.get('kepler') or []):
        rr = 3 + idx_k
        if isinstance(kb.get('date'), datetime.date):
            ws.write_datetime(rr, 0, kb['date'], ev_dfmt)
        else:
            ws.write_string(rr, 0, str(kb.get('date') or ''), ev_txt)
        ws.write_string(rr, 1, str(kb.get('pid') or ''), ev_txt)
        ws.write_string(rr, 2, str(kb.get('tier') or 'A'), F(align='center', **CALC))
        ws.write_string(rr, 3, str(kb.get('mixer') or ''), ev_txt)
        ws.write_string(rr, 4, str(kb.get('oper') or ''), ev_txt)
        ws.write_string(rr, 5, str(kb.get('groups') or ''), ev_txt)
        ws.write_number(rr, 6, float(kb.get('load_kg') or 0), kp_n0)
        ws.write_number(rr, 7, float(kb.get('unl_kg') or 0), kp_n0)
        if _is_num_xl(kb.get('plan_kg')):
            ws.write_number(rr, 8, float(kb['plan_kg']), kp_n0)
        else:
            ws.write_blank(rr, 8, None, kp_n0)
        if _is_num_xl(kb.get('resid_kg')):
            ws.write_number(rr, 9, float(kb['resid_kg']), kp_n0)
        else:
            ws.write_blank(rr, 9, None, kp_n0)
        if _is_num_xl(kb.get('fill_pct')):
            ws.write_number(rr, 10, float(kb['fill_pct']), kp_n1)
        else:
            ws.write_blank(rr, 10, None, kp_n1)
        ws.write_string(rr, 11, str(kb.get('t0') or ''), F(align='center', **CALC))
        ws.write_string(rr, 12, str(kb.get('t1') or ''), F(align='center', **CALC))
        ws.write_string(rr, 13, str(kb.get('t2') or ''), F(align='center', **CALC))
        if _is_num_xl(kb.get('mix_min')):
            ws.write_number(rr, 14, float(kb['mix_min']), kp_n0)
        else:
            ws.write_blank(rr, 14, None, kp_n0)
        ws.write_number(rr, 15, int(kb.get('zero_cnt') or 0), kp_n0)
        ws.write_number(rr, 16, int(kb.get('issues') or 0), kp_n0)
    ws.freeze_panes(3, 0)
    ws.set_landscape()
    ws.set_paper(9)
    ws.protect('', PROT)

    sJ.activate()
    wb.close()
    return path


EXCEL_PATHS = [
    r"C:\Program Files\Microsoft Office\root\Office16\EXCEL.EXE",
    r"C:\Program Files (x86)\Microsoft Office\root\Office16\EXCEL.EXE",
    r"C:\Program Files\Microsoft Office\Office16\EXCEL.EXE",
    r"C:\Program Files (x86)\Microsoft Office\Office16\EXCEL.EXE",
]


def start_excel():
    """Запустить именно Microsoft Excel.

    Если на компьютере стоит WPS Office, он перехватывает COM-имя Excel.Application.
    Поэтому Excel запускается явно как сервер автоматизации, и только потом к нему
    подключаемся. Возвращает (приложение, процесс) или (None, None).
    """
    import subprocess
    import time
    import win32com.client as win32
    exe = next((p for p in EXCEL_PATHS if os.path.exists(p)), None)
    if not exe:
        return None, None
    proc = subprocess.Popen([exe, '/automation', '-Embedding'])
    for wait in (4, 4, 6):
        time.sleep(wait)
        try:
            xl = win32.DispatchEx('Excel.Application')
        except Exception:
            continue
        try:
            if 'Microsoft Office' in xl.Path:
                return xl, proc
            xl.Quit()
        except Exception:
            pass
    proc.kill()
    return None, None


def recalc_with_excel(paths):
    """Пересчитать и пересохранить книги в Excel, чтобы в файлах лежали готовые значения.

    Без этого шага книга тоже рабочая: Excel пересчитает её сам при открытии.
    """
    import time
    xl, proc = start_excel()
    if xl is None:
        print('Microsoft Excel не найден - книги оставлены без пересчёта')
        return False
    try:
        xl.Visible = False
        xl.DisplayAlerts = False
        for path in paths:
            wb = xl.Workbooks.Open(os.path.abspath(path))
            xl.CalculateFull()
            wb.Worksheets(SH_J).Activate()
            wb.Save()
            wb.Close(False)
            print('recalculated', path, os.path.getsize(path))
    finally:
        xl.Quit()
        time.sleep(1)
        if proc.poll() is None:
            proc.kill()
    return True


def arg_value(flag):
    if flag in sys.argv and sys.argv.index(flag) + 1 < len(sys.argv):
        return sys.argv[sys.argv.index(flag) + 1]
    return None


if __name__ == '__main__':
    work = os.path.join(HERE, 'Журнал просевов TMR.xlsx')
    demo = os.path.join(HERE, 'Журнал просевов TMR (демо).xlsx')
    built = []
    source, target = arg_value('--from'), arg_value('--out')
    if source:
        # Перенос: прочитать введённое из работающей книги и собрать новую версию рядом.
        if not target:
            sys.exit('Укажите, куда собрать новую книгу: --out "имя.xlsx"')
        if os.path.exists(target) and '--force' not in sys.argv:
            sys.exit(f'Файл уже есть: {target}. Добавьте --force, чтобы перезаписать.')
        data = read_source(source)
        build(target, False, data)
        built.append(target)
        print(f'перенесено из {source}: проб {len(data["journal"])}, строк потребления {len(data["intake"])}, промывок {len(data["manure"])}')
    else:
        # Рабочая книга хранит внесённые данные, поэтому существующий файл
        # перезаписывается только с ключом --force.
        if os.path.exists(work) and '--force' not in sys.argv:
            print('ПРОПУЩЕНО (файл уже есть, в нём могут быть внесённые данные):', work)
            print('  новая версия с переносом данных: --from "старая.xlsx" --out "новая.xlsx"')
        else:
            build(work, False)
            built.append(work)
    if '--no-demo' not in sys.argv:
        build(demo, True)
        built.append(demo)
    for p in built:
        print('built', p, os.path.getsize(p))
    if built and '--no-recalc' not in sys.argv:
        recalc_with_excel(built)
