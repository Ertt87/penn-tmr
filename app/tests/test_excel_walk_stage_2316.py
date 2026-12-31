"""Стадия обхода в Excel и повторный импорт на синтетической базе."""
from contextlib import closing
import datetime as dt
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch


APP = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(APP), str(APP / 'vendor')]
with tempfile.TemporaryDirectory() as directory:
    with patch.dict(os.environ, TMR_DATA_DIR=directory, TMR_CONFIG_PATH=str(Path(directory) / 'config.json')):
        import build_journal as bj
        import openpyxl
        from srv import db, excel_io, state


DAY = '2030-01-17'
GROUP = 'Группа с типом'
UNTYPED = 'Новотельные без заданного типа'
WALK = dict(date=DAY, group=GROUP, stage='dry2', scores=[0, 1, 2, 0, 0])


class ExcelWalkStage2316(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory(prefix='tmr-excel-walk-'))
        self.base = Path(directory)
        self.enterContext(patch.multiple(state, DATA=directory, DB_PATH=str(self.base / 'tmr.sqlite'), CONFIG={}))
        self.enterContext(patch.object(tempfile, 'tempdir', directory))
        db.init_db()
        db.push([dict(id='settings', kind='settings', data=dict(groups=[GROUP, UNTYPED], groupTypes={GROUP: 'dry2'})),
                 dict(id='walk', kind='walk', data=WALK)])
        settings, = db.all_records('settings')
        db.push([dict(settings, baseRev=settings['rev'], data=dict(settings['data'], groupTypes={GROUP: 'fresh'}))])

    def export(self):
        book = self.base / 'walk.xlsx'
        book.write_bytes(excel_io.export_xlsx({'sections': ['walk']}))
        return book

    def test_current_type_is_exported_without_rewriting_record(self):
        db.push([dict(id='untyped', kind='walk', data=dict(WALK, group=UNTYPED, stage='heif_12')),
                 dict(id='no-stage', kind='walk', data=dict(date='2030-01-18', group=UNTYPED, scores=WALK['scores']))])
        book = self.export()
        with closing(openpyxl.load_workbook(book, read_only=True)) as wb:
            rows = wb[bj.SH_W].iter_rows(min_row=bj.W0, max_row=bj.W0 + 2, max_col=3, values_only=True)
            self.assertEqual([(group, stage) for _, group, stage in rows],
                             [(GROUP, 'Новотел'), (UNTYPED, 'Тёлки > 12 мес. / нетели'), (UNTYPED, 'Дойные')])

        before = db.sync_since(0)
        excel_io.import_book(book, force=True)
        self.assertEqual(db.sync_since(0), before)
        walks = {r['id']: r['data'] for r in db.all_records('walk')}
        self.assertEqual(walks['walk']['stage'], 'dry2')
        self.assertEqual(walks['untyped']['stage'], 'heif_12')
        self.assertNotIn('stage', walks['no-stage'])

    def test_stage_edit_in_legacy_book_updates_record(self):
        book = self.base / 'legacy.xlsx'
        walk = dict(date=dt.date.fromisoformat(DAY), group=GROUP, stage='Сух 2', s1=0, s2=1, s3=2, s4=0, s5=0)
        bj.build(book, False, dict(journal={}, intake={}, walk={bj.W0: walk}))
        before, = db.all_records('walk')
        excel_io.import_book(book, force=True)
        self.assertEqual(db.all_records('walk'), [before])

        with closing(openpyxl.load_workbook(book)) as wb:
            wb[bj.SH_W].cell(bj.W0, bj.WI['stage'] + 1).value = 'Новотел'
            wb.save(book)
        excel_io.import_book(book, force=True)
        after, = db.all_records('walk')
        self.assertEqual((after['id'], after['data']['stage']), (before['id'], 'fresh'))
        self.assertGreater(after['rev'], before['rev'])

    def test_reimport_still_refuses_a_changed_walk(self):
        book = self.export()
        walk, = db.all_records('walk')
        db.push([dict(walk, baseRev=walk['rev'], data=dict(walk['data'], scores=[0, 2, 2, 0, 0]))])
        before = db.sync_since(0)
        with self.assertRaisesRegex(state.HttpError, 'Обход группы.*изменили после экспорта'):
            excel_io.import_book(book, force=True)
        self.assertEqual(db.sync_since(0), before)
