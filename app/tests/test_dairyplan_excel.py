"""Проверки отдельного листа и обратного импорта на синтетических данных."""
import datetime as dt
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

APP = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(APP))
sys.path.insert(0, str(APP / 'vendor'))

with tempfile.TemporaryDirectory(prefix='tmr-dairyplan-test-import-') as sandbox:
    with patch.dict(os.environ, TMR_DATA_DIR=sandbox, TMR_CONFIG_PATH=str(Path(sandbox) / 'config.json')):
        from srv import state, db, dairyplan, excel_io


class DairyPlanExcelTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='tmr-dairyplan-excel-')
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name)
        isolated = patch.multiple(state, DATA=tmp.name, DB_PATH=str(self.path / 'synthetic.sqlite'), CONFIG={})
        isolated.start()
        self.addCleanup(isolated.stop)
        db.init_db()

    def snapshot(self, mode='live'):
        cfg = dict(version=1, from_='2030-01-01', offset='+07:00', dayStart='04:00',
                   slots=[dict(id='am', start='06:00', end='07:00')])
        cfg['from'] = cfg.pop('from_')
        sessions = [dict(slot='am', status='accepted', kg=1000), dict(slot='pm', status='disputed', kg=999)]
        rows = [dict(date='2030-01-17', group='Синтетическая', groupNum=1, configVersion=1, kg=1000,
                     accepted=1, expected=1, complete=True, heads=50, manualMilk=None, autoMilk=20, sessions=sessions[:1]),
                dict(date='2030-01-17', group='Без ведомости', groupNum=2, configVersion=1, kg=None,
                     accepted=0, expected=1, complete=False, heads=None, manualMilk=None, autoMilk=None, sessions=sessions[1:])]
        return dict(ok=True, dbId='synthetic', epoch='1', rev=4, mode=mode, fresh=True, paused=False,
                    config=cfg, configs=[cfg], days=rows)

    def report(self, snap, ration):
        with patch.object(dairyplan, 'days', return_value=snap), patch.object(db, 'all_records', return_value=[{'data': ration}]):
            return excel_io._dairyplan_report({'date_from': '2030-01-17', 'date_to': '2030-01-17'})

    def test_separate_sheet_and_safe_excel_cells(self):
        import openpyxl
        import xlsxwriter
        ration = dict(date='2030-01-17', group='Синтетическая', heads=50, fed=1800, dm=50, ref=200)
        rows = self.report(self.snapshot(), ration)
        self.assertEqual((rows[0][12], rows[0][19], rows[0][21], rows[0][22]), (1000, 20, 'DairyPlan', 1.25))
        self.assertIsNone(rows[2][12])
        self.assertIsNone(rows[3][12])
        file = self.path / 'base.xlsx'
        with xlsxwriter.Workbook(file) as wb:
            original = wb.add_worksheet('Потребление')
            original.write_formula('A1', '=1+1', None, 2)
        malicious_text = ('2030-01-17', '=1+1')
        binary = excel_io._with_dairyplan_sheet(file, rows + [malicious_text])
        with io.BytesIO(binary) as stream:
            wb = openpyxl.load_workbook(stream)
            self.assertEqual(wb.sheetnames, ['Потребление', 'DairyPlan'])
            self.assertEqual(wb['Потребление']['A1'].value, '=1+1')
            self.assertEqual(wb['DairyPlan']['B6'].data_type, 's')
            self.assertEqual(wb['DairyPlan']['B6'].value, '=1+1')
            self.assertIsNone(wb['DairyPlan']['M5'].value)
            wb.close()
        with io.BytesIO(binary) as stream:
            wb = openpyxl.load_workbook(stream, data_only=True)
            self.assertEqual(wb['Потребление']['A1'].value, 2)
            wb.close()

    def test_shadow_manual_priority_and_different_coverage(self):
        ration = dict(date='2030-01-17', group='Синтетическая', heads=50, fed=1800, dm=50, ref=200)
        snap = self.snapshot()
        snap['days'][0].update(heads=40, autoMilk=25)
        self.assertIsNone(self.report(snap, ration)[0][22])
        snap['days'][0].update(manualMilk=32.125)
        report = self.report(snap, ration)[0]
        self.assertEqual((report[20], report[21], report[22]), (32.125, 'Вручную', 32.125 * 50 / 800))
        report = self.report(self.snapshot('shadow'), ration)[0]
        self.assertEqual(report[12], 1000)
        self.assertEqual(report[19:23], (None, None, None, None))

    def test_manual_roundtrip_and_automatic_report_ignored(self):
        import build_journal as bj
        date = dt.date(2030, 1, 17)
        keys = {'date': date.isoformat(), 'group': 'Синтетическая'}
        ration = dict(keys, fed=1800, heads=50, dm=50, ref=200, milk=31.257)
        db.push([dict(id='existing', kind='intake', data=ration)])
        exported = excel_io.export_source({'sections': ['intake']})
        self.assertEqual(json.loads(exported['intake'][bj.I0]['meta'])['mlk'], 31.257)
        source = dict(journal={}, dm={}, manure={}, walk={}, intake={
            bj.I0: dict(date=date, group=keys['group'], heads=50, fed=1800, dm=50, ref=200,
                        meta='{"mlk":150,"autoMilk":25,"source":"dairyplan"}'),
            bj.I0 + 1: dict(date=date, group='Вторая', heads=50, fed=1800, dm=50, ref=200,
                            meta='{"mlk":25,"autoMilk":25,"source":"dairyplan"}'),
        }, dairyplan=[dict(keys, milk=25)])
        with patch.object(bj, 'read_source', return_value=source):
            excel_io.import_book(str(self.path / 'synthetic.xlsx'), force=True)
        stored = {r['data']['group']: r['data'] for r in db.all_records('intake')}
        self.assertEqual(stored[keys['group']]['milk'], 31.257)
        self.assertNotIn('milk', stored['Вторая'])


if __name__ == '__main__':
    unittest.main()
