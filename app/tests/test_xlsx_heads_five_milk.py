"""Надой, перенесённый из DairyPlan (milkDp), в книге Excel и на листе DairyPlan. Настоящие XLSX, временные базы."""
import json
from pathlib import Path
import shutil
import subprocess
import unittest
from unittest.mock import patch

from test_xlsx_heads_five import APP, DAY, GROUP, ROW, BookBase, bj, excel_io, pilot_xlsx
from srv.validator import milk_dp_value


def bound(kg=150, heads=5, **fields):
    """Ведомость после подтверждённого переноса: кг/гол и исходные килограммы всей группы."""
    milk = milk_dp_value(kg, heads)
    return dict(ROW, heads=heads, fed=300, dm=50, ref=0, milk=milk, milkDp=dict(kg=kg, heads=heads), **fields)


def milk_of(data):
    return {k: data[k] for k in ('heads', 'milk', 'milkDp') if k in data}


PAIR = dict(heads=5, milk=30, milkDp=dict(kg=150, heads=5))


class BoundMilkRoundTrip(BookBase):
    def test_source_kilograms_survive_export_and_import(self):
        self.save(bound())
        book = self.export()
        self.assertEqual({k: self.meta(book)[k] for k in ('mlk', 'mdp')}, dict(mlk=30, mdp=dict(kg=150, heads=5)))
        self.assertEqual(milk_of(self.load(book)), PAIR)
        self.use('empty')
        self.assertEqual(milk_of(self.load(book)), PAIR)
        self.use('pilot')
        pilot_xlsx.import_empty(book)
        self.assertEqual(milk_of(self.data()), PAIR)

    def test_older_book_brings_its_own_consistent_pair_back(self):
        self.save(bound())
        book = self.export()
        self.save(bound(heads=6))
        self.assertEqual(self.data()['milk'], 25)
        self.assertEqual(milk_of(self.load(book)), PAIR)

    def test_heads_edited_in_book_are_refused(self):
        self.save(bound())
        book = self.edit(self.export(), heads=6)
        self.refused(book, 'перенесён из DairyPlan')
        self.assertEqual(milk_of(self.data()), PAIR)
        self.use('empty')
        with self.assertRaisesRegex(excel_io.state.HttpError, '150 кг на 5 гол'):
            excel_io.import_book(str(book), force=True)
        self.assertIsNone(self.stored())

    def test_explicit_milk_and_clear_drop_the_link(self):
        self.save(bound())
        book = self.export()
        self.assertEqual(milk_of(self.load(self.edit(book, meta=lambda m: dict(m, mlk=31)))), dict(heads=5, milk=31))
        self.save(bound())
        both = self.edit(book, heads=6, meta=lambda m: dict(m, mlk=28))
        self.assertEqual(milk_of(self.load(both)), dict(heads=6, milk=28))
        self.save(bound())
        clear = self.edit(book, meta=lambda m: dict({k: v for k, v in m.items() if k != 'mlk'}, mlkClear=1))
        self.assertEqual(milk_of(self.load(clear)), dict(heads=5))

    def test_damaged_link_is_refused(self):
        self.save(bound())
        book = self.export()
        for name, change in (
            ('not-object', lambda m: dict(m, mdp=150)),
            ('zero-kg', lambda m: dict(m, mdp=dict(kg=0, heads=5))),
            ('fraction', lambda m: dict(m, mdp=dict(kg=150, heads=5.5))),
            ('extra', lambda m: dict(m, mdp=dict(kg=150, heads=5, note=1))),
            ('no-milk', lambda m: {k: v for k, v in m.items() if k != 'mlk'}),
        ):
            with self.subTest(name):
                self.refused(self.edit(book, meta=change), 'надоя DairyPlan')

    def test_database_refuses_mismatched_pair_and_book_never_carries_it(self):
        with self.assertRaisesRegex(excel_io.state.HttpError, 'milkDp'):
            self.save(dict(bound(), heads=6))
        # Даже если такая пара окажется на входе выгрузки, ручным надоем она в книгу не попадёт.
        record = dict(id='x', rev=1, data=dict(bound(), heads=6))
        source = excel_io.export_source({'sections': ['intake']},
                                        records={k: [record] if k == 'intake' else [] for k in excel_io._EXPORT_KINDS})
        meta = json.loads(source['intake'][bj.I0]['meta'])
        self.assertFalse({'mlk', 'mdp'} & set(meta))


class BooksWithoutLink(BookBase):
    """Прежние книги: служебного mdp в них нет."""

    def test_empty_row_keeps_foreign_milk_and_its_link(self):
        self.save(bound())
        for meta in (None, dict(eh=5, ef=300.0)):
            self.assertEqual(milk_of(self.load(self.archive(meta, heads=5, fed=300, ref=0))), PAIR)

    def test_same_number_and_heads_keeps_link(self):
        self.save(bound(8000, 300))
        got = self.load(self.archive(dict(eh=300, ef=300.0, mlk=26.67), heads=300, fed=300, ref=0))
        self.assertEqual(got['milkDp'], dict(kg=8000, heads=300))

    def test_empty_row_with_other_heads_is_refused_instead_of_180(self):
        self.save(bound())
        for meta in (None, dict(eh=6, ef=300.0), dict(eh=5, ef=300.0)):
            with self.subTest(meta=meta):
                self.refused(self.archive(meta, heads=6, fed=300, ref=0), 'в базе надой перенесён из DairyPlan')
        self.assertEqual(milk_of(self.data()), PAIR)

    def test_same_number_with_edited_or_unverified_heads_is_refused(self):
        self.save(bound())
        for meta in (dict(mlk=30), dict(eh=5, ef=300.0, mlk=30)):
            with self.subTest(meta=meta):
                self.refused(self.archive(meta, heads=6, fed=300, ref=0), 'без пересчёта нельзя')

    def test_book_own_manual_values_are_restored(self):
        self.save(bound())
        # Книга не правилась: её 6 голов и 30 кг/гол — собственные ручные значения того времени.
        got = self.load(self.archive(dict(eh=6, ef=300.0, mlk=30), heads=6, fed=300, ref=0))
        self.assertEqual(milk_of(got), dict(heads=6, milk=30))
        self.save(bound())
        got = self.load(self.archive(dict(eh=6, ef=300.0, mlk=27), heads=6, fed=300, ref=0))
        self.assertEqual(milk_of(got), dict(heads=6, milk=27))

    def test_unlinked_manual_milk_stays_compatible(self):
        self.save(dict(ROW, heads=5, milk=30))
        got = self.load(self.archive(None, heads=6, fed=300, ref=0))
        self.assertEqual(milk_of(got), dict(heads=6, milk=30))


class DairyPlanSheet(BookBase):
    def rows(self, ration, kg=None, sessions=(), mode='live'):
        cfg = {'version': 1, 'from': DAY, 'offset': '+07:00', 'dayStart': '04:00',
               'slots': [dict(id='am', start='06:00', end='07:00')]}
        day = dict(date=DAY, group=GROUP, groupNum=1, configVersion=1, kg=kg, accepted=len(sessions), expected=1,
                   complete=bool(sessions), heads=None, manualMilk=ration.get('milk'), autoMilk=None,
                   sessions=list(sessions))
        current = dict(mode=mode, fresh=True, paused=False, configs=[cfg], days=[day])
        return excel_io._dairyplan_rows({}, (current, [day], DAY), {'intake': [dict(data=ration)]})

    def core(self, row):
        node = shutil.which('node')
        if not node:
            self.skipTest('Нет Node.js')
        script = ('const T=require(process.argv[1]);const c=T.intakeCalc(JSON.parse(process.argv[2]),T.defaults());'
                  'console.log(JSON.stringify({fe:c.fe??null,kg:c.milkPair?c.milkPair[0]:null}))')
        done = subprocess.run([node, '-e', script, str(APP / 'static' / 'core.js'), json.dumps(row, ensure_ascii=False)],
                              capture_output=True, text=True, encoding='utf-8', timeout=60, check=True)
        return json.loads(done.stdout)

    def test_fe_and_kilograms_match_core_for_indivisible_amount(self):
        for kg, heads in ((8000, 300), (150, 5), (100, 3)):
            with self.subTest(kg=kg, heads=heads):
                ration = dict(bound(kg, heads), fed=4000)
                row = self.rows(ration)[0]
                core = self.core(ration)
                self.assertEqual((row[12], core['kg']), (kg, kg))
                self.assertEqual(row[21], 'Вручную')
                self.assertEqual(row[22], core['fe'])
                self.assertEqual(row[22], kg / 2000)

    def test_typed_milk_keeps_previous_calculation(self):
        ration = dict(bound(8000, 300), fed=4000)
        del ration['milkDp']
        row = self.rows(ration)[0]
        self.assertEqual((row[12], row[22]), (None, 26.67 * 300 / 2000))
        self.assertEqual(row[22], self.core(ration)['fe'])

    def test_journal_kilograms_are_not_replaced(self):
        session = dict(slot='am', status='accepted', kg=7990)
        row = self.rows(dict(bound(8000, 300), fed=4000), kg=7990, sessions=[session])[0]
        self.assertEqual((row[12], row[22]), (7990, 4.0))

    def test_mismatched_link_gives_no_fe(self):
        for ration in (dict(bound(), heads=6), dict(bound(), milk=31), dict(bound(), milkDp=dict(kg=150))):
            with self.subTest(ration=milk_of(ration)):
                row = self.rows(ration)[0]
                self.assertEqual((row[12], row[22], row[24], row[25]), (None, None, None, None))
                self.assertIn('после переноса из DairyPlan', row[23])
                self.assertIsNone(self.core(ration)['fe'])

    def test_kepler_name_without_binding_matches_core(self):
        """Имя Kepler «Группа 26 …» без привязки: поправка веса и FE на листе те же, что в программе."""
        node = shutil.which('node')
        if not node:
            self.skipTest('Нет Node.js')
        local, remote, today = 'гр 26 телки (8-9)', 'Группа 26 телки (8-9)', '2030-03-06'
        ration = dict(bound(8000, 300), group=local, fed=1000)
        who = dict(groupId='7', keplerName=remote)
        unloads = dict(date=DAY, tier='A',
                       items=[dict(who, fedKg=1000, unloadCount=1, bodies=100, firstAt='08:00', lastAt='08:00')],
                       batches=[dict(processId='p1', mixerName='M', loadKg=5000, rawUnloadedKg=1000, unloadedKg=1000,
                                     firstAt='08:00', groupDeliveries=[dict(who, rawKg=1000, effKg=1000,
                                                                            plannedKg=5000, time='08:00')])])
        script = ('const T=require(process.argv[1]);const [row,unloads,today]=JSON.parse(process.argv[2]);'
                  'const st=Object.assign(T.defaults(),{groups:[row.group],mixers:["M"],mixerSpecs:{M:{maxKg:6000}}});'
                  'const day=T.buildKeplerDayData(unloads,st,[]);'
                  'const c=T.intakeFixed([row],[day],st,[],today)[0];'
                  'console.log(JSON.stringify({st:st,day:day,fe:c.fe,kind:c.fix&&c.fix.kind,kg:c.fix&&c.fix.kg}))')
        done = subprocess.run([node, '-e', script, str(APP / 'static' / 'core.js'),
                               json.dumps([ration, unloads, today], ensure_ascii=False)],
                              capture_output=True, text=True, encoding='utf-8', timeout=60, check=True)
        core = json.loads(done.stdout)
        self.assertEqual((core['kind'], core['kg'], core['fe']), ('load', 5000, 3.2))
        cfg = {'version': 1, 'from': DAY, 'slots': []}
        day = dict(date=DAY, group=local, groupNum=1, configVersion=1, kg=None, accepted=0, expected=1,
                   complete=False, heads=None, manualMilk=ration['milk'], autoMilk=None, sessions=[])
        current = dict(mode='live', fresh=True, paused=False, configs=[cfg], days=[day])
        for name in (local, remote):  # новая сводка и сохранённая прежней сборкой под именем Kepler
            with self.subTest(name=name):
                stored = json.loads(json.dumps(core['day']))
                for item in [*stored['groups'], *(g for b in stored['batches'] for g in b['grps'])]:
                    item['g'] = name
                records = dict(intake=[dict(data=ration)], kepler_day=[dict(data=stored)],
                               settings=[dict(data=core['st'])])
                row = excel_io._dairyplan_rows({}, (current, [day], today), records)[0]
                self.assertEqual((row[12], row[22], row[24]), (8000, core['fe'], 5000))

    def test_rounding_matches_core(self):
        # Половина сотой: Math.round округляет вверх, банковское округление Python дало бы 0.12.
        self.assertEqual(milk_dp_value(1, 8), 0.13)
        ration = bound(1, 8)
        self.assertEqual(self.core(ration)['kg'], 1)


if __name__ == '__main__':
    unittest.main()
