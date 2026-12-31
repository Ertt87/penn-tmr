"""Регрессии импорта Excel в изолированную базу."""
import datetime as dt
import io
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
GROUP = 'Группа из книги'


class ExcelImport2316(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory(prefix='tmr-excel-import-2316-'))
        self.base = Path(directory)
        self.enterContext(patch.multiple(state, DATA=directory, DB_PATH=str(self.base / 'tmr.sqlite'), CONFIG={}))
        self.enterContext(patch.object(tempfile, 'tempdir', directory))
        db.init_db()

    def test_settings_only_accepts_import_without_force(self):
        db.push([dict(id='settings', kind='settings',
                      data=dict(groups=['Группа из базы'], mixers=['Миксер из базы']))])
        settings, = db.all_records('settings')
        book = self.base / 'legacy.xlsx'
        row = dict(date=dt.date.fromisoformat(DAY), group=GROUP, heads=50, fed=1800, dm=50, ref=200)
        bj.build(book, src=dict(journal={}, intake={bj.I0 + 7: row}, groups=[GROUP], mixers=['Миксер из книги']))

        excel_io.import_book(book)

        intake, = db.all_records('intake')
        self.assertEqual((intake['data']['group'], intake['data']['fed']), (GROUP, 1800))
        self.assertEqual(db.all_records('settings'), [settings])

    def test_two_workbook_opens_and_idempotent_reimport(self):
        stamp = DAY + 'T06:30:00+07:00'
        db.push([dict(id='dm', kind='dm',
                      data=dict(date=DAY, feed='Силос', crop='Кукурузный силос',
                                method='direct', storage='bunker', dm=40, createdAt=stamp)),
                 dict(id='settings', kind='settings',
                      data=dict(mixers=['Миксер'], mixerSpecs={'Миксер': {'maxKg': 6200}}))])
        book = self.base / 'export.xlsx'
        book.write_bytes(excel_io.export_xlsx())

        with tempfile.TemporaryDirectory(dir=self.base) as target:
            with patch.multiple(state, DATA=target, DB_PATH=str(Path(target) / 'tmr.sqlite')):
                db.init_db()
                with patch.object(openpyxl, 'load_workbook', wraps=openpyxl.load_workbook) as load:
                    excel_io.import_book(book)
                self.assertEqual(load.call_count, 2)
                measurement, = db.all_records('dm')
                self.assertEqual((measurement['data']['dm'], measurement['data']['createdAt']), (40, stamp))
                settings, = db.all_records('settings')
                self.assertEqual(settings['data']['mixerSpecs'], {'Миксер': {'maxKg': 6200}})
                before = db.sync_since(0)

                with (io.BytesIO(book.read_bytes()) as stream,
                      patch.object(openpyxl, 'load_workbook', wraps=openpyxl.load_workbook) as load):
                    excel_io.import_book(stream, force=True)
                self.assertEqual(load.call_count, 2)
                self.assertEqual(db.sync_since(0), before)


if __name__ == '__main__':
    unittest.main()
