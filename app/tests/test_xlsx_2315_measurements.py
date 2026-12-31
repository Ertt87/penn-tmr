"""V03: отдельные замеры не сливаются при переносе через настоящую книгу Excel. Только синтетика."""
from contextlib import closing
import datetime as dt
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import openpyxl

APP = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(APP))
sys.path.append(str(APP / 'vendor'))
with tempfile.TemporaryDirectory() as directory:
    with patch.dict(os.environ, TMR_DATA_DIR=directory, TMR_CONFIG_PATH=str(Path(directory) / 'config.json')):
        import build_journal as bj
        from srv import db, excel_io, pilot_xlsx, state, xlsx_times

DAY = '2030-01-17'
NEXT = '2030-01-18'
FEED = 'Силос синтетический'
GROUP = 'Группа синтетическая'
STAMP = DAY + 'T06:00:00'


def record(rid, kind, **data):
    return dict(id=rid, kind=kind, data=data, author='Оператор')


def dm(rid, value, **extra):
    return record(rid, 'dm', date=DAY, feed=FEED, crop='Кукурузный силос', storage='bunker',
                  method='direct', dm=value, **extra)


class Base(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory(prefix='tmr-xlsx-2315-')))
        self.enterContext(patch.object(tempfile, 'tempdir', str(self.path)))
        self.enterContext(patch('builtins.print'))
        self.use('source')

    def use(self, name):
        """Переключиться на отдельную временную базу."""
        folder = self.path / name
        fresh = not folder.exists()
        self.enterContext(patch.multiple(state, DATA=str(folder), DB_PATH=str(folder / 'tmr.sqlite'), CONFIG={}))
        if fresh:
            db.init_db()

    def export(self, name='book.xlsx', **filters):
        book = self.path / name
        book.write_bytes(excel_io.export_xlsx(filters or None))
        return book

    def values(self, kind, field):
        return sorted(r['data'][field] for r in db.all_records(kind))

    def dump(self, everything=False):
        """Записи с ревизиями. Настройки книга добавляет в базу без настроек — это прежнее поведение."""
        with db.db_tx() as con:
            rows = con.execute('SELECT id,rev,data,deleted,kind FROM rec ORDER BY id')
            return [tuple(r) for r in rows if everything or r['kind'] != 'settings']

    def refused(self, book, pattern, force=True):
        before = self.dump(everything=True)
        with self.assertRaisesRegex(state.HttpError, pattern):
            excel_io.import_book(str(book), force=force)
        self.assertEqual(self.dump(everything=True), before)

    def legacy(self, name='legacy.xlsx'):
        """Книга прежнего формата: те же строки без служебных листов и ключей."""
        src = excel_io.export_source()
        for section in ('manure', 'walk', 'dm'):
            for row in src[section].values():
                row.pop('_record_key', None)
        book = self.path / name
        bj.build(str(book), False, src)
        return book

    def markers(self, book):
        with closing(openpyxl.load_workbook(book, read_only=True)) as wb:
            names = set(wb.defined_names)
        return names & {xlsx_times.MARKER, xlsx_times.SESSION_MARKER, xlsx_times.KEYED_MARKER, xlsx_times.KEY_MARKER}


class DryMatterTwins(Base):
    def roundtrip(self, records):
        db.push(records)
        expected = self.values('dm', 'dm')
        book = self.export()
        before = self.dump()
        excel_io.import_book(str(book), force=True)
        self.assertEqual(self.dump(), before)
        self.use('empty')
        excel_io.import_book(str(book))
        self.assertEqual(self.values('dm', 'dm'), expected)
        first = self.dump()
        excel_io.import_book(str(book), force=True)
        self.assertEqual(self.dump(), first)
        return book

    def test_two_measurements_stay_separate_with_empty_time(self):
        book = self.roundtrip([dm('am', 40), dm('pm', 46)])
        self.assertEqual(self.markers(book), {xlsx_times.KEYED_MARKER, xlsx_times.KEY_MARKER})

    def test_reversed_order_and_equal_time(self):
        self.roundtrip([dm('b', 46, createdAt=STAMP), dm('a', 40, createdAt=STAMP)])

    def test_identical_values_are_still_two_records(self):
        self.roundtrip([dm('one', 40), dm('two', 40)])

    def test_drying_repeats_survive_reimport_into_source(self):
        wet = record('dry', 'dm', date=DAY, feed=FEED, method='dry', storage='bunker', dm=40.0,
                     reps=[dict(tare=0, wet=100, dry=39), dict(tare=0, wet=100, dry=41)])
        db.push([wet, dm('direct', 46)])
        book = self.export()
        before = self.dump()
        excel_io.import_book(str(book), force=True)
        self.assertEqual(self.dump(), before)
        self.use('empty')
        excel_io.import_book(str(book))
        self.assertEqual(self.values('dm', 'dm'), [40.0, 46])
        once = self.dump()
        excel_io.import_book(str(book), force=True)
        self.assertEqual(self.dump(), once)

    def test_period_filter_keeps_identity(self):
        db.push([dm('am', 40), dm('pm', 46), record('later', 'dm', date=NEXT, feed=FEED, method='direct', dm=50)])
        book = self.export(date_from=DAY, date_to=DAY)
        before = self.dump()
        excel_io.import_book(str(book), force=True)
        self.assertEqual(self.dump(), before)
        self.use('empty')
        excel_io.import_book(str(book))
        self.assertEqual(self.values('dm', 'dm'), [40, 46])

    def test_record_changed_after_export_is_not_overwritten(self):
        db.push([dm('am', 40), dm('pm', 46)])
        book = self.export()
        row = next(r for r in db.all_records('dm') if r['id'] == 'pm')
        db.push([dict(row, data=dict(row['data'], dm=47))])
        self.refused(book, 'СВ кормов.*изменили после экспорта')

    def test_deleted_record_returns_to_its_own_place(self):
        db.push([dm('am', 40), dm('pm', 46)])
        book = self.export()
        row = next(r for r in db.all_records('dm') if r['id'] == 'am')
        db.push([dict(row, deleted=True)])
        excel_io.import_book(str(book), force=True)
        self.assertEqual({r['id']: r['data']['dm'] for r in db.all_records('dm')}, {'am': 40, 'pm': 46})

    def test_unrelated_measurement_in_target_blocks_import(self):
        db.push([dm('am', 40)])
        book = self.export()
        self.use('other')
        db.push([dm('foreign', 55)])
        self.refused(book, 'соответствие не установить')

    def test_book_without_keys_sheet_is_rejected(self):
        db.push([dm('am', 40), dm('pm', 46)])
        wb = openpyxl.load_workbook(self.export())
        del wb[xlsx_times.KEY_SHEET]
        cut = self.path / 'cut.xlsx'
        wb.save(cut)
        self.use('empty')
        with self.assertRaisesRegex(ValueError, 'Нарушена связь'):
            excel_io.import_book(str(cut))
        self.assertEqual(db.all_records('dm'), [])

    def test_legacy_book_with_two_rows_names_them_and_writes_nothing(self):
        db.push([dm('am', 40), dm('pm', 46)])
        book = self.legacy()
        self.use('empty')
        self.refused(book, r'СВ кормов», строки 4, 5: несколько записей', force=False)

    def test_legacy_edit_replaces_only_a_record_loaded_from_such_book(self):
        db.push([dm('entered', 40)])
        book = self.legacy()
        row = db.all_records('dm')[0]
        db.push([dict(row, data=dict(row['data'], dm=44))])
        self.refused(book, 'не позволяет их различить')

        self.use('loaded')
        excel_io.import_book(str(book))
        row = db.all_records('dm')[0]
        db.push([dict(row, data=dict(row['data'], dm=44))])
        excel_io.import_book(str(book), force=True)
        self.assertEqual(self.values('dm', 'dm'), [40])

    def test_pilot_receiver_keeps_both(self):
        db.push([dm('am', 40), dm('pm', 46), dict(id='settings', kind='settings', data=dict(groups=[GROUP]))])
        book = self.export()
        self.use('pilot')
        pilot_xlsx.import_empty(book)
        self.assertEqual(self.values('dm', 'dm'), [40, 46])
        once = self.dump()
        pilot_xlsx.import_empty(book)
        self.assertEqual(self.dump(), once)


class OtherSections(Base):
    def twins(self):
        walk = dict(date=DAY, group=GROUP, stage='lact', scores=[0, 0, 0, 0, 0], resting=4)
        db.push([record('m1', 'manure', date=DAY, group=GROUP, w=[10, 20, 70]),
                 record('m2', 'manure', date=DAY, group=GROUP, w=[30, 30, 40]),
                 record('w1', 'walk', chewing=6, **walk),
                 record('w2', 'walk', chewing=0, **walk)])

    def test_manure_and_walk_twins_survive_both_directions(self):
        self.twins()
        book = self.export()
        before = self.dump()
        excel_io.import_book(str(book), force=True)
        self.assertEqual(self.dump(), before)
        self.use('empty')
        excel_io.import_book(str(book))
        self.assertEqual(self.values('manure', 'w'), [[10, 20, 70], [30, 30, 40]])
        self.assertEqual(self.values('walk', 'chewing'), [0, 6])
        once = self.dump()
        excel_io.import_book(str(book), force=True)
        self.assertEqual(self.dump(), once)

    def test_legacy_twins_are_rejected(self):
        self.twins()
        book = self.legacy()
        self.use('empty')
        self.refused(book, 'Навоз», строки 4, 5', force=False)

    def test_ordinary_book_keeps_the_previous_marker(self):
        db.push([record('m1', 'manure', date=DAY, group=GROUP, w=[10, 20, 70], createdAt=STAMP)])
        self.assertEqual(self.markers(self.export()), {xlsx_times.MARKER, xlsx_times.KEY_MARKER})

    def test_legacy_single_row_still_replaces_the_day(self):
        db.push([record('m1', 'manure', date=DAY, group=GROUP, w=[10, 20, 70])])
        book = self.legacy()
        row = db.all_records('manure')[0]
        db.push([dict(row, data=dict(row['data'], w=[1, 2, 3]))])
        excel_io.import_book(str(book), force=True)
        self.assertEqual({r['id']: r['data']['w'] for r in db.all_records('manure')}, {'m1': [10, 20, 70]})

    def test_two_different_events_with_one_id_are_rejected(self):
        event = dict(date=dt.date.fromisoformat(DAY), id='ev1', type='ration', title='Смена рациона')
        src = dict(journal={}, intake={}, events=[event, dict(event, note='другое')])
        with self.assertRaisesRegex(state.HttpError, 'строки 4, 5'):
            excel_io.book_records(src)
        self.assertEqual(len(excel_io.book_records(dict(src, events=[event, event]))), 1)

    def test_moved_ration_is_not_pulled_back(self):
        ration = dict(date=DAY, group=GROUP, heads=10, fed=300, dm=50, ref=10)
        db.push([record('r', 'intake', **ration)])
        book = self.export()
        self.use('empty')
        excel_io.import_book(str(book))
        row = db.all_records('intake')[0]
        db.push([dict(row, data=dict(row['data'], date=NEXT))])
        self.refused(book, 'Потребление.*перенесли')


class ManualDelivery(Base):
    def ration(self, **extra):
        data = dict(date=DAY, group=GROUP, heads=10, fed=300, dm=50, ref=10, **extra)
        db.push([record('r', 'intake', **data), dict(id='settings', kind='settings', data=dict(groups=[GROUP]))])

    def meta(self, book):
        with closing(openpyxl.load_workbook(book, read_only=True)) as wb:
            return json.loads(wb[bj.SH_P].cell(bj.I0, bj.PI['meta'] + 1).value)

    def test_confirmation_travels_with_the_weight(self):
        self.ration(fedManual=True)
        book = self.export()
        self.assertEqual(self.meta(book)['fm'], 1)
        before = self.dump()
        excel_io.import_book(str(book), force=True)
        self.assertEqual(self.dump(), before)
        for name, load in (('empty', excel_io.import_book), ('pilot', pilot_xlsx.import_empty)):
            with self.subTest(name):
                self.use(name)
                load(str(book) if name == 'empty' else book)
                self.assertIs(db.all_records('intake')[0]['data'].get('fedManual'), True)

    def test_estimate_and_plain_weight_are_not_confirmed(self):
        for name, extra in (('plain', {}), ('estimate', dict(fedEstimated=True, fedManual=True))):
            with self.subTest(name):
                self.use('src-' + name)
                self.ration(**extra)
                book = self.export(name + '.xlsx')
                self.assertNotIn('fm', self.meta(book))
                self.use('dst-' + name)
                excel_io.import_book(str(book))
                self.assertNotIn('fedManual', db.all_records('intake')[0]['data'])

    def test_weight_changed_in_the_book_counts_as_confirmed(self):
        src = dict(journal={}, intake={bj.I0: dict(date=dt.date.fromisoformat(DAY), group=GROUP, heads=10, fed=330,
                                                   meta=json.dumps(dict(eh=10, ef=300, fe=1)))})
        data = excel_io.book_records(src)[0]['data']
        self.assertEqual((data.get('fedManual'), data.get('fedEstimated')), (True, None))


if __name__ == '__main__':
    unittest.main()
