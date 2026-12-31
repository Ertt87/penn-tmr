"""Регрессии импорта и экспорта Excel на временной базе с синтетическими данными."""
from contextlib import closing
import datetime as dt
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from xml.etree import ElementTree as ET
from zipfile import ZipFile

APP = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(APP), str(APP / 'vendor')]
with tempfile.TemporaryDirectory() as directory:
    with patch.dict(os.environ, TMR_DATA_DIR=directory, TMR_CONFIG_PATH=str(Path(directory) / 'config.json')):
        import build_journal as bj
        import openpyxl
        from srv import db, excel_io, state, xlsx_times

DAY = '2030-01-17'
GROUP = 'Синтетическая группа'


class ExcelIo2316(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory(prefix='tmr-excel-io-2316-'))
        self.base = Path(directory)
        self.enterContext(patch.multiple(state, DATA=directory, DB_PATH=str(self.base / 'tmr.sqlite'), CONFIG={}))
        self.enterContext(patch.object(tempfile, 'tempdir', directory))
        db.init_db()

    def intake(self, **extra):
        return dict(date=DAY, group=GROUP, heads=50, fed=1800, dm=50, ref=200, **extra)

    def test_reimport_preserves_intake_stage_and_revision(self):
        db.push([dict(id='intake', kind='intake', data=self.intake(stage='dry1')),
                 dict(id='settings', kind='settings', data=dict(groups=[GROUP]))])
        before, = db.all_records('intake')
        book = self.base / 'export.xlsx'
        book.write_bytes(excel_io.export_xlsx({'sections': ['intake']}))

        excel_io.import_book(book, force=True)
        after, = db.all_records('intake')
        self.assertEqual(after['data']['stage'], 'dry1')
        self.assertEqual(after, before)

        with tempfile.TemporaryDirectory(dir=self.base) as target:
            with patch.multiple(state, DATA=target, DB_PATH=str(Path(target) / 'tmr.sqlite')):
                db.init_db()
                excel_io.import_book(book)
                imported, = db.all_records('intake')
                self.assertNotIn('stage', imported['data'])

    def test_cli_requires_force_with_active_intake_and_no_sessions(self):
        db.push([dict(id='intake', kind='intake', data=self.intake())])
        row = dict(self.intake(), date=dt.date.fromisoformat(DAY), fed=1500)
        book = self.base / 'changed.xlsx'
        bj.build(book, False, dict(journal={}, intake={bj.I0: row}))
        before = db.sync_since(0)
        self.assertEqual(db.all_records('session'), [])

        args = [sys.executable, '-I', '-B', '-X', 'utf8', str(APP / 'server.py'), '--import', str(book)]
        env = dict(os.environ, TMR_DATA_DIR=str(self.base), TMR_CONFIG_PATH=str(self.base / 'config.json'),
                   TMR_LOCAL_ONLY='1', TMR_NO_UPDATE_CHECK='1', TMR_NO_PAUSE='1')
        refused = subprocess.run(args, cwd=self.base, env=env, capture_output=True, text=True,
                                 encoding='utf-8', timeout=120)
        message = refused.stdout + refused.stderr
        self.assertEqual(refused.returncode, 1, message)
        self.assertIn('действующие записи', message)
        self.assertIn('--force', message)
        self.assertEqual(db.sync_since(0), before)
        self.assertFalse(list((self.base / 'backup').glob('tmr-preimport-*.sqlite')))

        accepted = subprocess.run([*args, '--force'], cwd=self.base, env=env, capture_output=True, text=True,
                                  encoding='utf-8', timeout=120)
        self.assertEqual(accepted.returncode, 0, accepted.stdout + accepted.stderr)
        updated, = db.all_records('intake')
        self.assertEqual((updated['id'], updated['data']['fed']), ('intake', 1500))

    def test_export_with_all_four_extra_sheets_repacks_once(self):
        stamp = DAY + 'T06:30:00+07:00'
        db.push([dict(id='dm', kind='dm', data=dict(date=DAY, feed='Силос', crop='Кукурузный силос',
                                                   method='direct', storage='bunker', dm=40, createdAt=stamp)),
                 dict(id='settings', kind='settings', data=dict(mixers=['Миксер'],
                                                                 mixerSpecs={'Миксер': {'maxKg': 6200}}))])
        report_row = (DAY, GROUP, 1, 1, 'Рабочий', 'Сутки', *([None] * 16), 1.23456)
        with (patch.object(excel_io, '_dairyplan_rows', return_value=[report_row]),
              patch.object(excel_io.zipfile, 'ZipFile', wraps=ZipFile) as archives):
            payload = excel_io.export_xlsx()
        writes = [call for call in archives.call_args_list if call.args[1:2] == ('w',)]
        self.assertEqual(len(writes), 1)

        source = excel_io.export_source()
        titles = [bj.SH_I, bj.SH_J, bj.SH_P, bj.SH_M, bj.SH_W, bj.SH_DM, bj.SH_R, bj.SH_Z,
                  bj.SH_D, bj.SH_S, bj.SH_EV, bj.SH_KP, bj.SH_N, xlsx_times.SHEET, xlsx_times.KEY_SHEET,
                  excel_io.MIXER_SPECS_SHEET, 'DairyPlan']
        with closing(openpyxl.load_workbook(io.BytesIO(payload), read_only=True)) as wb:
            self.assertEqual(wb.sheetnames, titles)
            self.assertEqual([wb[title].sheet_state for title in titles[-4:]], ['veryHidden'] * 3 + ['visible'])
            for marker in (xlsx_times.MARKER, xlsx_times.KEY_MARKER, excel_io.MIXER_SPECS_MARKER):
                self.assertEqual(wb.defined_names[marker].attr_text, '1')
            self.assertEqual(list(wb[xlsx_times.SHEET].values), [xlsx_times.COLUMNS, *xlsx_times.export_rows(source)])
            self.assertEqual(list(wb[xlsx_times.KEY_SHEET].values), [xlsx_times.KEY_COLUMNS, *xlsx_times.key_rows(source)])
            self.assertEqual(list(wb[excel_io.MIXER_SPECS_SHEET].values), [excel_io.MIXER_SPECS_COLUMNS, ('Миксер', 6200)])
            expected_report = (*report_row[:22], 1.23, None, None, None, None)
            self.assertEqual(list(wb['DairyPlan'].values), [excel_io.DAIRYPLAN_COLUMNS, expected_report])

        ns = {'p': 'http://schemas.openxmlformats.org/officeDocument/2006/extended-properties',
              'v': 'http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes'}
        with ZipFile(io.BytesIO(payload)) as archive:
            properties = ET.fromstring(archive.read('docProps/app.xml'))
        headings = properties.find('p:HeadingPairs/v:vector', ns)
        self.assertEqual((headings[0][0].text, headings[1][0].text), ('Worksheets', str(len(titles))))
        parts = properties.find('p:TitlesOfParts/v:vector', ns)
        self.assertEqual([name.text for name in parts[:len(titles)]], titles)
        self.assertEqual(int(parts.get('size')), len(parts))

    def test_intake_import_still_rejects_duplicate_metadata_fields(self):
        book = self.base / 'duplicate-meta.xlsx'
        row = dict(self.intake(), date=dt.date.fromisoformat(DAY), meta='{"eh":50,"eh":51}')
        bj.build(book, False, dict(journal={}, intake={bj.I0: row}))
        before = db.sync_since(0)

        with self.assertRaisesRegex(state.HttpError, 'повреждены служебные поля ведомости'):
            excel_io.import_book(book)
        self.assertEqual(db.sync_since(0), before)


if __name__ == '__main__':
    unittest.main()
