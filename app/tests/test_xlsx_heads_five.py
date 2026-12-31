"""Поголовье при загрузке книги Excel: расхождение с базой не равно правке в книге. Настоящие XLSX, временные базы."""
from contextlib import closing
import datetime as dt
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

APP = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(APP), str(APP / 'vendor')]
with tempfile.TemporaryDirectory() as _dir:
    with patch.dict(os.environ, TMR_DATA_DIR=_dir, TMR_CONFIG_PATH=str(Path(_dir) / 'config.json')):
        import build_journal as bj
        from srv import db, excel_io, pilot_xlsx, state

DAY = '2030-03-05'
GROUP = 'Группа синтетическая'
ROW = dict(date=DAY, group=GROUP, heads=80, fed=4000, dm=50, ref=200)
INCOMPLETE = dict(ROW, headsSource='snapshot', headsIncomplete=True, headsIncompleteNote='Нет снимка одной секции')
FULL = dict(ROW, heads=100, headsSource='snapshot')
MANUAL = dict(ROW, heads=100, headsSource='manual', headsManual=True)
BY_HAND = dict(headsSource='manual', headsManual=True)


class BookBase(unittest.TestCase):
    def setUp(self):
        self.base = Path(self.enterContext(tempfile.TemporaryDirectory(prefix='tmr-xlsx-heads-five-')))
        self.enterContext(patch.object(tempfile, 'tempdir', str(self.base)))
        self.enterContext(patch('builtins.print'))
        self.books = 0
        self.use('main')

    def use(self, name):
        folder = self.base / name
        fresh = not folder.exists()
        self.enterContext(patch.multiple(state, DATA=str(folder), DB_PATH=str(folder / 'tmr.sqlite'), CONFIG={}))
        if fresh:
            db.init_db()

    def save(self, data):
        """Обычная правка единственной ведомости от её текущей ревизии."""
        old = self.stored()
        record = dict(id='intake-1', kind='intake', data=data, author='Оператор')
        if old:
            record['rev'] = old['rev']
        db.push([record])

    def stored(self):
        rows = db.all_records('intake')
        self.assertLessEqual(len(rows), 1)
        return rows[0] if rows else None

    def data(self):
        return self.stored()['data']

    def path(self):
        self.books += 1
        return self.base / f'book-{self.books}.xlsx'

    def export(self):
        book = self.path()
        book.write_bytes(excel_io.export_xlsx({'sections': ['intake']}))
        return book

    def archive(self, meta=None, **fields):
        """Книга, собранная тем же построителем, но с произвольными служебными полями."""
        row = dict(date=dt.date.fromisoformat(DAY), group=GROUP, heads=80, fed=4000, dm=50, ref=200)
        row.update(fields)
        if meta is not None:
            row['meta'] = json.dumps(meta, ensure_ascii=False)
        book = self.path()
        bj.build(str(book), False, dict(journal={}, intake={bj.I0: row}, manure={}, walk={}, dm={}, events=[],
                                        groups=[GROUP], mixers=[], opers=[]))
        return book

    def meta(self, book):
        import openpyxl
        with closing(openpyxl.load_workbook(book, read_only=True)) as wb:
            return json.loads(wb[bj.SH_P].cell(bj.I0, bj.PI['meta'] + 1).value or '{}')

    def edit(self, book, heads=None, meta=None):
        import openpyxl
        with closing(openpyxl.load_workbook(book)) as wb:
            sheet = wb[bj.SH_P]
            if heads is not None:
                sheet.cell(bj.I0, bj.PI['heads'] + 1).value = heads
            if meta is not None:
                cell = sheet.cell(bj.I0, bj.PI['meta'] + 1)
                changed = meta(json.loads(cell.value or '{}'))
                cell.value = json.dumps(changed, ensure_ascii=False, separators=(',', ':'))
            out = self.path()
            wb.save(out)
        return out

    def load(self, book):
        excel_io.import_book(str(book), force=True)
        return self.data()

    def refused(self, book, pattern):
        def dump():
            with db.db_tx() as con:
                return [tuple(r) for r in con.execute('SELECT id, rev, data, deleted FROM rec ORDER BY id')]

        def copies():
            return sorted((Path(state.DATA) / 'backup').glob('tmr-preimport-*.sqlite'))

        before, saved = dump(), copies()
        with self.assertRaisesRegex(state.HttpError, pattern):
            excel_io.import_book(str(book), force=True)
        self.assertEqual((dump(), copies()), (before, saved))


def heads_of(data):
    return {k: v for k, v in data.items() if k.startswith('heads')}


def fe(data, milk=28):
    """FE листа DairyPlan для ведомости без сводки Kepler."""
    return excel_io._dairyplan_fe(data, milk * data['heads'], data['heads'], False, (None, None))[0]


class HeadsControlValue(BookBase):
    def test_unchanged_book_restores_incomplete_over_later_database_value(self):
        for later in (FULL, MANUAL):
            with self.subTest(later=later.get('headsSource')):
                self.use('later-' + later['headsSource'])
                self.save(INCOMPLETE)
                book = self.export()
                self.assertEqual({k: self.meta(book)[k] for k in ('eh', 'hs', 'hi')},
                                 dict(eh=80, hs='snapshot', hi=1))
                self.save(later)
                self.assertIsNotNone(fe(self.data()))
                got = self.load(book)
                self.assertEqual(heads_of(got), heads_of(INCOMPLETE))
                self.assertIsNone(fe(got))
                self.assertEqual(db.record_history('intake-1')['versions'][0]['data']['heads'], 100)

    def test_same_value_and_empty_database_keep_book_marks(self):
        self.save(INCOMPLETE)
        book = self.export()
        self.assertEqual(heads_of(self.load(book)), heads_of(INCOMPLETE))
        self.use('empty')
        self.assertEqual(heads_of(self.load(book)), heads_of(INCOMPLETE))

    def test_value_edited_in_book_becomes_manual(self):
        self.save(INCOMPLETE)
        book = self.edit(self.export(), heads=85)
        self.assertEqual(heads_of(self.load(book)), dict(BY_HAND, heads=85))
        # Та же книга в пустую базу: правка видна по eh без опоры на прежнюю запись.
        self.use('empty')
        self.assertEqual(heads_of(self.load(book)), dict(BY_HAND, heads=85))

    def test_database_confirmation_is_not_laid_over_book_marks(self):
        self.save(INCOMPLETE)
        book = self.export()
        self.save(dict(ROW, **BY_HAND))
        self.assertEqual(heads_of(self.load(book)), heads_of(INCOMPLETE))

    def test_database_incomplete_is_not_laid_over_book_confirmation(self):
        self.save(MANUAL)
        book = self.export()
        self.save(dict(INCOMPLETE, heads=100))
        self.assertEqual(heads_of(self.load(book)), heads_of(MANUAL))

    def test_book_without_heads_marks_keeps_confirmation_of_the_same_value_only(self):
        self.save(ROW)
        book = self.export()
        self.save(dict(ROW, **BY_HAND))
        self.assertEqual(heads_of(self.load(book)), dict(BY_HAND, heads=80))
        self.save(dict(ROW, heads=100, **BY_HAND))
        self.assertEqual(heads_of(self.load(book)), dict(heads=80))

    def test_range_partial_source_and_notes_survive(self):
        for name, marks in (
            ('partial', dict(headsSource='snapshot', headsPartial=True, headsPartialNote='1 из 2 секций',
                             headsRange=[78, 82])),
            ('current', dict(headsSource='current', headsRange=[80, 80])),
        ):
            with self.subTest(name):
                self.use(name)
                self.save(dict(ROW, **marks))
                book = self.export()
                self.save(MANUAL)
                got = self.load(book)
                self.assertEqual(heads_of(got), dict(marks, heads=80))
                self.assertIsNone(fe(got))


class ArchiveWithoutControlValue(BookBase):
    def test_difference_with_database_is_not_a_confirmation(self):
        marks = dict(hs='snapshot', hi=1, hin='Нет снимка одной секции')
        for name, meta, expected in (('marks', marks, heads_of(INCOMPLETE)), ('empty-meta', None, dict(heads=80))):
            with self.subTest(name):
                self.use(name)
                self.save(MANUAL)
                self.assertEqual(heads_of(self.load(self.archive(meta))), expected)

    def test_same_value_keeps_database_marks(self):
        self.save(INCOMPLETE)
        self.assertEqual(heads_of(self.load(self.archive())), heads_of(INCOMPLETE))


class PilotReceiver(BookBase):
    def test_unchanged_and_edited_books(self):
        self.save(INCOMPLETE)
        book = self.export()
        edited = self.edit(book, heads=85)
        for name, source, expected in (('same', book, heads_of(INCOMPLETE)), ('edited', edited, dict(BY_HAND, heads=85))):
            with self.subTest(name):
                self.use('pilot-' + name)
                pilot_xlsx.import_empty(source)
                self.assertEqual(heads_of(self.data()), expected)


if __name__ == '__main__':
    unittest.main()
