"""Регрессии обычного и пилотного импорта книги Excel на отдельных SQLite."""
from contextlib import closing
import datetime as dt
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

APP = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(APP), str(APP / 'vendor')]
with tempfile.TemporaryDirectory() as directory:
    with patch.dict(os.environ, TMR_DATA_DIR=directory, TMR_CONFIG_PATH=str(Path(directory) / 'config.json')):
        import build_journal as bj
        from srv import backups, db, excel_io, pilot_xlsx, state, xlsx_times

DAY = '2026-12-22'
GROUP = 'Синтетическая группа'


class ExcelConsistencyImport2312(unittest.TestCase):
    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory(prefix='tmr-xlsx-import-2312-'))
        self.base = Path(tmp)
        self.enterContext(patch.multiple(state, DATA=tmp, DB_PATH=str(self.base / 'tmr.sqlite'), CONFIG={}))
        self.enterContext(patch.object(tempfile, 'tempdir', tmp))
        db.init_db()

    def session(self, rid, weight, stamp=None, **fields):
        data = dict(date=DAY, group=GROUP, loadNo=1, kind='TMR', samples=[dict(type='fresh', w=[weight, 235, 314, 185])],
                    **fields)
        if stamp:
            data['createdAt'] = stamp
        return dict(id=rid, kind='session', data=data)

    def intake(self, milk=None):
        data = dict(date=DAY, group=GROUP, heads=50, fed=1800, dm=50, ref=200)
        if milk is not None:
            data['milk'] = milk
        return dict(id='test-intake', kind='intake', data=data)

    def record(self, rid):
        with db.db_tx() as con:
            return db.rec_json(con.execute('SELECT * FROM rec WHERE id=?', (rid,)).fetchone())

    def workbook(self, name, source):
        book = self.base / name
        bj.build(book, False, source)
        return book

    def cli_import(self, book, *, ok=True):
        env = dict(os.environ, TMR_DATA_DIR=str(self.base), TMR_CONFIG_PATH=str(self.base / 'config.json'),
                   TMR_LOCAL_ONLY='1', TMR_NO_UPDATE_CHECK='1', TMR_NO_PAUSE='1')
        run = subprocess.run([sys.executable, '-I', '-B', '-X', 'utf8', str(APP / 'server.py'), '--import', str(book),
                              '--force'], cwd=self.base, env=env, capture_output=True, text=True, encoding='utf-8',
                             timeout=120)
        self.assertEqual(run.returncode, 0 if ok else 1, run.stdout + run.stderr)
        return run.stdout + run.stderr

    def test_force_replays_filtered_real_book_with_tombstones_and_history(self):
        import openpyxl

        morning = self.session('session-am', 66, DAY + 'T06:00:00Z')
        evening = self.session('session-pm', 99, DAY + 'T17:00:00.123+07:00')
        missing = self.session('session-unknown', 77)
        missing_twin = self.session('session-unknown-twin', 77)
        unrelated = self.session('session-other', 55, DAY + 'T06:00:00Z')
        unrelated['data']['group'] = 'Вторая группа'
        db.push([morning, evening, missing, missing_twin, unrelated])
        db.push([dict(self.record('session-pm'), data=dict(evening['data'], comment='Изменение с историей'))])
        before = {r['id']: r for r in db.all_records('session')}
        filtered = dict(sections=['tmr'], date_from=DAY, date_to=DAY, filter_groups=True, groups=[GROUP])
        full = self.base / 'Фильтр.xlsx'
        full.write_bytes(excel_io.export_xlsx(filtered))
        with closing(openpyxl.load_workbook(full, read_only=True)) as wb:
            self.assertEqual(wb[xlsx_times.SHEET].sheet_state, 'veryHidden')
            self.assertEqual(wb[bj.SH_J]['J4'].data_type, 'f')
            rows = list(wb[xlsx_times.SHEET].values)
            self.assertEqual(rows[0], xlsx_times.SESSION_COLUMNS)
            self.assertCountEqual([r[4] for r in rows[1:]], [None, None, morning['data']['createdAt'], evening['data']['createdAt']])

        db.push([dict(before[rid], deleted=True) for rid in ('session-am', 'session-unknown')])
        remaining = self.base / 'Только действующие.xlsx'
        remaining.write_bytes(excel_io.export_xlsx(filtered))
        self.assertIn('замесов 2', self.cli_import(remaining))
        self.assertTrue(self.record('session-am')['deleted'])
        self.assertTrue(self.record('session-unknown')['deleted'])
        self.assertEqual(before['session-pm'], self.record('session-pm'))
        self.assertEqual(before['session-unknown-twin'], self.record('session-unknown-twin'))
        self.assertIn('замесов 4', self.cli_import(full))
        self.assertEqual({r['id']: r['data'] for r in db.all_records('session')},
                         {rid: r['data'] for rid, r in before.items()})
        self.assertEqual(before['session-other'], self.record('session-other'))
        self.assertEqual(before['session-pm'], self.record('session-pm'))
        self.assertEqual(len(db.record_history('session-am')['versions']), 2)
        self.assertEqual(len(db.record_history('session-pm')['versions']), 1)
        recovered = db.sync_since(0)
        self.assertIn('замесов 4', self.cli_import(full))
        self.assertEqual(db.sync_since(0), recovered)
        self.assertEqual(len(list((self.base / 'backup').glob('tmr-preimport-*.sqlite'))), 3)

        # Ключи того же источника дают разные локальные ID в пустом профиле, включая одинаковые пробы без времени.
        with tempfile.TemporaryDirectory(dir=self.base) as target:
            with patch.multiple(state, DATA=target, DB_PATH=str(Path(target) / 'pilot.sqlite')):
                pilot_xlsx.import_empty(full)
                imported = db.sync_since(0)
                imported_sessions = db.all_records('session')
                self.assertEqual(len(imported_sessions), 4)
                self.assertFalse(set(before) & {r['id'] for r in imported_sessions})
                pilot_xlsx.import_empty(full)
                self.assertEqual(db.sync_since(0), imported)

    def test_legacy_ambiguous_session_and_untrusted_key_do_not_write(self):
        first = self.session('same-first', 66)
        second = self.session('same-second', 66, comment='Другая запись')
        db.push([first, second])
        exported = excel_io.export_source({'sections': ['tmr']})
        source = dict(exported, journal={bj.J0: dict(exported['journal'][bj.J0])})
        legacy = self.workbook('Без ключа.xlsx', source)
        baseline = db.sync_since(0)
        self.assertIn('Неоднозначный замес', self.cli_import(legacy, ok=False))
        self.assertEqual(db.sync_since(0), baseline)

        row = source['journal'][bj.J0]
        row['_session_key'] = exported['journal'][bj.J0 + 1]['_session_key']
        forged = self.workbook('Чужой ключ.xlsx', source)
        forged.write_bytes(excel_io._append_sheet(forged, xlsx_times.SHEET, xlsx_times.SESSION_COLUMNS,
                                                  xlsx_times.export_rows(source, xlsx_times.SESSION_COLUMNS), hidden=True))
        self.assertIn('Неоднозначный замес', self.cli_import(forged, ok=False))
        self.assertEqual(db.sync_since(0), baseline)
        self.assertFalse(list((self.base / 'backup').glob('tmr-preimport-*.sqlite')))

    def test_conflicting_intake_rows_rejected_in_both_orders_before_backup(self):
        db.push([self.intake(35)])
        baseline = db.sync_since(0)
        date = dt.date.fromisoformat(DAY)
        row = dict(date=date, group=GROUP, heads=50, fed=1400, dm=50, ref=200)
        other = dict(row, fed=1575)
        first_valid = dict(row, group='Несвязанная группа', fed=1200)
        for first, second in ((row, other), (other, row)):
            src = dict(journal={}, intake={4: first_valid, 5: first, 6: second})
            book = self.workbook('Дубли.xlsx', src)
            self.assertIn('строки 5 и 6', self.cli_import(book, ok=False))
            self.assertEqual(db.sync_since(0), baseline)
        self.assertFalse(list((self.base / 'backup').glob('tmr-preimport-*.sqlite')))

    def test_explicit_manual_milk_clear_and_missing_or_old_fields(self):
        import openpyxl

        db.push([self.intake()])
        ordinary = self.base / 'Обычная выгрузка.xlsx'
        ordinary.write_bytes(excel_io.export_xlsx({'sections': ['intake']}))
        with closing(openpyxl.load_workbook(io.BytesIO(ordinary.read_bytes()), read_only=True)) as wb:
            meta = json.loads(wb[bj.SH_P].cell(bj.I0, bj.PI['meta'] + 1).value or '{}')
            self.assertNotIn('mlkClear', meta)
            self.assertNotIn('mlk', meta)
        db.push([dict(self.record('test-intake'), data=self.intake(35)['data'])])
        excel_io.import_book(ordinary, force=True)
        self.assertEqual(self.record('test-intake')['data']['milk'], 35)
        row = dict(self.intake()['data'], date=dt.date.fromisoformat(DAY))
        report = [(DAY, GROUP, 1, 1, 'Рабочий', 'Сутки', *([None] * 12), None, 91, 91, 'DairyPlan')]
        for meta in ('', '{"eh":50,"ef":1800}', '{"mlk":null}', '{"mlk":91,"autoMilk":91,"source":"dairyplan"}',
                     '{"mlkClear":true}', '{"mlkClear":"1"}', '{"mlkClear":1,"autoMilk":20}',
                     '{"mlkClear":1,"source":"manual","milkSource":" DairyPlan "}'):
            book = self.workbook('Старая книга.xlsx', dict(journal={}, intake={bj.I0: dict(row, meta=meta)}))
            book.write_bytes(excel_io._with_dairyplan_sheet(book, report))
            excel_io.import_book(book, force=True)
            self.assertEqual(self.record('test-intake')['data']['milk'], 35)
        conflict = self.workbook('Противоречивая очистка.xlsx', dict(journal={}, intake={
            bj.I0: dict(row, meta='{"mlk":20,"mlkClear":1}')},
        ))
        previous = db.sync_since(0)
        with self.assertRaisesRegex(state.HttpError, 'Противоречивый ручной надой'):
            excel_io.import_book(conflict, force=True)
        self.assertEqual(db.sync_since(0), previous)
        clear = self.workbook('Явная очистка.xlsx', dict(journal={}, intake={
            bj.I0: dict(row, meta='{"mlkClear":1}')},
        ))
        with patch.object(backups, 'backup_db', return_value=None), self.assertRaises(RuntimeError):
            excel_io.import_book(clear, force=True)
        self.assertEqual(self.record('test-intake')['data']['milk'], 35)
        excel_io.import_book(clear, force=True)
        self.assertNotIn('milk', self.record('test-intake')['data'])
        snapshot = db.sync_since(0)
        excel_io.import_book(clear, force=True)
        self.assertEqual(db.sync_since(0), snapshot)


if __name__ == '__main__':
    unittest.main()
