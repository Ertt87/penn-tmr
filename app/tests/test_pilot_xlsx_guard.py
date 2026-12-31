"""Синтетические книги и отказы локального импорта пилота."""
import datetime
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch


APP = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(APP), str(APP / 'vendor')]
with tempfile.TemporaryDirectory() as temp:
    with patch.dict(os.environ, TMR_DATA_DIR=temp, TMR_CONFIG_PATH=str(Path(temp) / 'config.json')):
        from srv import backups, db, excel_io, pilot_xlsx, state


class PilotExcelGuards(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        isolated = patch.multiple(state, DATA=tmp.name, DB_PATH=str(self.base / 'tmr.sqlite'), CONFIG={})
        isolated.start()
        self.addCleanup(isolated.stop)
        db.init_db()
        self.empty = db.sync_since(0)
        self.book = self.base / 'Стенд.xlsx'
        self.row = dict(group='Стенд', date=datetime.date(2026, 11, 23), heads=10, fed=500, dm=40, ref=0,
                        meta='{"eh":10,"ef":500,"mlk":20}')
        self.src = dict(journal={}, intake={4: self.row}, manure={}, walk={}, dm={}, events=[],
                        groups=['Стенд'], mixers=[], opers=[])

    def test_dairyplan_sheet_is_only_a_report(self):
        import build_journal as bj
        self.src['intake'][5] = dict(self.row, date=datetime.date(2026, 11, 24), meta='{"eh":10,"ef":500}')
        bj.build(self.book, False, self.src)
        rows = [(day, 'Стенд', 1, 1, 'live', 'Сутки', *([None] * 12), None, 91, 91, 'DairyPlan')
                for day in ('2026-11-23', '2026-11-24')]
        self.book.write_bytes(excel_io._with_dairyplan_sheet(self.book, rows))
        pilot_xlsx.import_empty(self.book)
        data = [r['data'] for r in db.all_records('intake')]
        self.assertEqual([r.get('milk') for r in data], [20, None])
        self.assertEqual([r['ref'] for r in data], [0, 0])
        with db.db_tx() as con:
            pilot_xlsx._check_target(con)

    def test_corrupt_or_automatic_metadata(self):
        for meta in ('{', '{}', '{"eh":10,"ef":500,"mlk":25,"mlk":30}',
                     *[json.dumps(dict(eh=10, ef=500, **extra)) for extra in (
                         dict(mlk=0), dict(mlk=121), dict(mlk=True), dict(mlk=30, source='dairyplan'),
                         dict(autoMilk=23), dict(milkSource='DairyPlan'), dict(rn=1))]):
            with self.subTest(meta=meta), self.assertRaises(ValueError):
                self.row['meta'] = meta
                pilot_xlsx._records(self.src)

    def test_duplicate_and_invalid_rows_are_not_skipped(self):
        self.src['intake'][5] = dict(self.row)
        with self.assertRaises(ValueError):
            pilot_xlsx._records(self.src)
        self.src['intake'][5].update(date=datetime.date(2026, 11, 24), heads=0)
        with self.assertRaises(state.HttpError):
            pilot_xlsx._records(self.src)
        self.assertEqual(db.sync_since(0), self.empty)

    def test_event_cannot_replace_settings(self):
        self.src['events'].append(dict(id='settings', date=self.row['date'], title='Событие', type='fix'))
        with self.assertRaises(ValueError):
            pilot_xlsx._records(self.src)

    def test_nonempty_dairyplan_without_manual_records(self):
        with db.db_tx(write=True) as con:
            con.execute("INSERT INTO dp_config VALUES(1,'{}')")
        with self.assertRaisesRegex(ValueError, 'пустой профиль'):
            pilot_xlsx.import_empty(self.book)
        self.assertEqual(db.sync_since(0), self.empty)

    def test_failed_backup_prevents_writes(self):
        with patch.object(pilot_xlsx, 'read_book', return_value=pilot_xlsx._records(self.src)), \
                patch.object(backups, 'backup_db', return_value=None), self.assertRaises(RuntimeError):
            pilot_xlsx.import_empty(self.book)
        self.assertEqual(db.sync_since(0), self.empty)

    def test_rollback_after_first_record(self):
        with db.db_tx(write=True) as con:
            con.execute("""CREATE TRIGGER fail_second BEFORE INSERT ON rec WHEN NEW.id='settings'
                           BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END""")
        with patch.object(pilot_xlsx, 'read_book', return_value=pilot_xlsx._records(self.src)), \
                self.assertRaisesRegex(sqlite3.IntegrityError, 'synthetic failure'):
            pilot_xlsx.import_empty(self.book)
        self.assertEqual(db.sync_since(0), self.empty)
        self.assertEqual(len(list((self.base / 'backup').glob('tmr-preimport-*.sqlite'))), 1)


if __name__ == '__main__':
    unittest.main()
