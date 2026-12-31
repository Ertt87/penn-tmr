"""Группы Kepler без явной привязки: сервер, выгрузка и совпадение правил с Core. Все данные выдуманы."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

APP = Path(__file__).resolve().parents[1]
for _p in (str(APP / 'vendor'), str(APP)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

_ROOT = Path(os.environ.get('BB_THREAD_STORAGE') or tempfile.gettempdir())
with tempfile.TemporaryDirectory(prefix='kepler-five-', dir=str(_ROOT)) as _boot:
    with patch.dict(os.environ, TMR_DATA_DIR=_boot, TMR_CONFIG_PATH=str(Path(_boot) / 'config.json'),
                    TMR_LOCAL_ONLY='1', TMR_NO_UPDATE_CHECK='1', TMR_QUIET='1'):
        from srv import excel_io, kepler, kepler_fe, kepler_names

DATE, TODAY = '2026-12-25', '2026-12-26'
PAIRS = (('гр 26 телки (8-9)', 'Группа 26 телки (8-9)'), ('ВР гр 6', 'гр 6 ВР'))


def settings(groups, rules=None):
    return dict(groups=groups, mixers=['M'], mixerSpecs={'M': {'maxKg': 6000}}, keplerGroups=rules or {})


def unloads(kn, load=5000):
    who = dict(groupId='7', keplerName=kn)
    return dict(date=DATE, tier='A', items=[dict(who, fedKg=1000, unloadCount=1, bodies=100, firstAt='08:00')], batches=[
        dict(processId='p1', mixerName='M', loadKg=load, rawUnloadedKg=1000, unloadedKg=1000, firstAt='08:00',
             groupDeliveries=[dict(who, rawKg=1000, effKg=1000, plannedKg=5000, time='08:00')])])


def names(day):
    return [g['g'] for g in day['groups']], [[g['g'] for g in b['grps']] for b in day['batches']]


def old_day(kn, st, load=5000):
    """Сводка прежней сборки: имя как в Kepler."""
    day = kepler.build_kepler_day_data(unloads(kn, load), st, [], strict=True)
    for item in day['groups'] + [g for b in day['batches'] for g in b['grps']]:
        item['g'] = item['kn']
    return day


def row(group, **extra):
    return dict(dict(date=DATE, group=group, heads=100, fed=1000, dm=50, ref=0, milk=35), **extra)


def weights(day, st, *rows, today=TODAY):
    return kepler_fe.delivery_weights([day], {(r['date'], r['group']): r for r in rows}, st, today)


def book_fe(r, result):
    delivery = result.get((DATE, r['group']), (None, None))
    return excel_io._dairyplan_fe(r, r['milk'] * r['heads'], r['heads'], False, delivery)[0]


class KeplerNameTests(unittest.TestCase):
    def test_new_and_stored_summaries(self):
        for local, kn in PAIRS:
            with self.subTest(kn=kn):
                st = settings([local])
                fresh = kepler.build_kepler_day_data(unloads(kn), st, [], strict=True)
                self.assertEqual(names(fresh), ([local], [[local]]))
                for day in (fresh, old_day(kn, st)):
                    result = weights(day, st, row(local))
                    self.assertEqual(result, {(DATE, local): (5000, None)})
                    self.assertAlmostEqual(book_fe(row(local), result), 1.4)

    def test_mapping_disabled_and_warehouse(self):
        local, kn = PAIRS[0]
        groups = [local, 'Другая']
        mapped = {'7': dict(name=kn, localGroup='Другая', enabled=True)}
        self.assertEqual(names(kepler.build_kepler_day_data(unloads(kn), settings(groups, mapped), [])),
                         (['Другая'], [['Другая']]))
        day = old_day(kn, settings(groups))
        self.assertEqual(list(weights(day, settings(groups, mapped))), [(DATE, 'Другая')])
        off = {'7': dict(name=kn, localGroup=local, enabled=False)}
        self.assertEqual(weights(day, settings(groups, off)), {})
        store = kepler.build_kepler_day_data(unloads('гр 6 склад'), settings(['склад гр 6']), [])
        self.assertEqual(store['groups'], [])
        self.assertEqual(weights(store, settings(['склад гр 6'])), {})

    def test_ambiguous_name_is_not_linked_or_confirmed(self):
        groups = ['ВР гр 6', 'гр ВР 6', 'ВР гр 7']
        st = settings(groups)
        day = kepler.build_kepler_day_data(unloads('гр 6 ВР'), st, [], strict=True)
        self.assertEqual(names(day), (['гр 6 ВР'], [['гр 6 ВР']]))
        result = weights(day, st, *(row(g, fed=5000) for g in groups))
        for group in groups[:2]:
            self.assertIsNone(result[DATE, group][0])
            self.assertIn('неоднозначна', result[DATE, group][1])
            self.assertIsNone(book_fe(row(group, fed=5000), result))
        self.assertAlmostEqual(book_fe(row('ВР гр 7', fed=5000), result), 1.4)
        confirmed = row(groups[0], fed=5000, fedManual=True)
        self.assertAlmostEqual(book_fe(confirmed, weights(day, st, confirmed)), 1.4)

    def test_unknown_part_and_manual_weight(self):
        local, kn = PAIRS[1]
        st = settings([local])
        unknown = weights(old_day(kn, st, 30000), st, row(local))
        self.assertIn('неизвестен', unknown[DATE, local][1])
        manual = row(local, fed=4800, fedManual=True)
        self.assertEqual(weights(old_day(kn, st), st, manual), {(DATE, local): (4800, None)})
        scheduled = dict(st, feedingSchedule={local: ['08:00', '16:00']})
        part = weights(old_day(kn, st), scheduled, row(local), today=DATE)
        self.assertIn('не полностью', part[DATE, local][1])
        broken = dict(old_day(kn, st), incomplete=True)
        self.assertIn('неполная', weights(broken, st, row(local))[DATE, local][1])

    def test_python_and_core_resolve_the_same(self):
        groups = ['гр 26 телки (8-9)', 'ВР гр 6', 'гр ВР 8', 'ВР гр 8', 'Тёлки 7', 'склад гр 9', 'Другая']
        kepler_names_in = ['Группа 26 телки (8-9)', 'гр 6 ВР', 'гр 8 ВР', 'ТЕЛКИ 7', 'гр 9 склад', 'вр гр 6',
                           'Новая секция', '  гр 6  ВР ', 'Комбикорм']
        rules = [None, dict(name='x', localGroup='Другая'), dict(name='x', localGroup=''),
                 dict(name='x', localGroup='Другая', enabled=False), dict(name='Склад', localGroup='')]
        cases = []
        for kn in kepler_names_in:
            for rule in rules:
                cases.append(dict(kn=kn, st=settings(groups, {'7': rule} if rule else {})))
        script = (
            'const T=require(process.argv[1]);const cases=JSON.parse(require("fs").readFileSync(0,"utf8"));'
            'process.stdout.write(JSON.stringify(cases.map(c=>{const st=Object.assign(T.defaults(),c.st);'
            'const day=T.buildKeplerDayData(c.raw,st,[]);'
            'const fe=T.intakeFixed(st.groups.map(g=>Object.assign({group:g},c.row)),[c.stored],st,[],c.today);'
            'return {names:[day.groups.map(g=>g.g),day.batches.map(b=>b.grps.map(g=>g.g))],'
            'fe:fe.map(x=>x.fe===undefined?null:x.fe)};})));'
        )
        for case in cases:
            raw = unloads(case['kn'])
            stored = kepler.build_kepler_day_data(raw, {}, [])
            # Сводка без настроек хранит имя Kepler — так выглядят прежние дни.
            stored['groups'] = [dict(gid='7', kn=case['kn'], g=case['kn'])]
            stored['batches'][0]['grps'] = [dict(gid='7', kn=case['kn'], g=case['kn'], effKg=1000, planKg=5000,
                                                 rawKg=1000, est=False, t='08:00')]
            case.update(raw=raw, stored=stored, today=TODAY,
                        row=dict(date=DATE, heads=100, fed=5000, dm=50, ref=0, milk=35))
        done = subprocess.run(['node', '-e', script, str(APP / 'static' / 'core.js')], input=json.dumps(cases),
                              capture_output=True, text=True, encoding='utf-8', timeout=120)
        self.assertEqual(done.returncode, 0, done.stderr)
        for case, js in zip(cases, json.loads(done.stdout)):
            st = case['st']
            with self.subTest(kn=case['kn'], rules=st['keplerGroups']):
                server = kepler.build_kepler_day_data(case['raw'], st, [])
                self.assertEqual(list(names(server)), js['names'])
                rows = [dict(case['row'], group=g) for g in st['groups']]
                result = weights(case['stored'], st, *rows)
                fe = [book_fe(r, result) for r in rows]
                self.assertEqual([x is None for x in fe], [x is None for x in js['fe']])
                for a, b in zip(fe, js['fe']):
                    if a is not None:
                        self.assertAlmostEqual(a, b)


if __name__ == '__main__':
    unittest.main()
