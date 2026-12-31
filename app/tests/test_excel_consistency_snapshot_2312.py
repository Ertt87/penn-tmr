"""Согласованность настоящей книги Excel при записи в локальную SQLite."""
from contextlib import closing
import datetime as dt
import io
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

import openpyxl

APP = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(APP), str(APP / 'vendor')]
with tempfile.TemporaryDirectory() as directory:
    with patch.dict(os.environ, TMR_DATA_DIR=directory, TMR_CONFIG_PATH=str(Path(directory) / 'config.json')):
        import build_journal as bj
        from srv import dairyplan, db, excel_io, state, xlsx_times

DAY = '2030-01-17'
TOMORROW = '2030-01-18'
GROUP = 'Синтетическая группа'
NOW = dt.datetime.fromisoformat(DAY + 'T07:10:00+07:00')
FILTER = dict(sections=['intake'], date_from=DAY, date_to=DAY)


class ExcelConsistencySnapshot2312(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory(prefix='tmr-xlsx-snapshot-2312-'))
        self.enterContext(patch.multiple(state, DATA=directory, DB_PATH=str(Path(directory) / 'tmr.sqlite'), CONFIG={}))
        self.enterContext(patch.object(tempfile, 'tempdir', directory))
        self.clock = self.enterContext(patch.object(dairyplan, 'now', return_value=NOW))
        db.init_db()
        current = dairyplan.status()
        cfg = dict(sourceId='farm', sourceEpoch='dp1', streamId='log1', scope='hall', version=1,
                   offset='+07:00', dayStart='04:00', schedule=1, graceMinutes=30, staleSeconds=300, toleranceG=0,
                   allowZero=False, slots=[dict(id='am', start='06:00', end='07:00')],
                   mappings=[dict(group=1, groupId='g1', name=GROUP)], **{'from': DAY})
        dairyplan.post('config', dict(expectedDbId=current['dbId'], expectedEpoch=current['epoch'],
                                      expectedRev=current['rev'], confirm=True, author='Оператор',
                                      reason='Синтетический сценарий', config=cfg))

    def write_milk(self, milk, *, day=DAY, **extra):
        rid = 'intake_' + day
        records = db.all_records('intake')
        previous = next((r for r in records if r['id'] == rid), {})
        data = dict(date=day, group=GROUP, heads=50, fed=1800, dm=50, ref=200, milk=milk)
        data.update(extra)
        db.push([dict(id=rid, kind='intake', data=data, rev=previous.get('rev', 0))])

    def inspect(self, payload):
        with closing(openpyxl.load_workbook(io.BytesIO(payload), read_only=True)) as wb:
            ws = wb[bj.SH_P]
            manual = json.loads(ws.cell(bj.I0, bj.PI['meta'] + 1).value)['mlk']
            self.assertEqual(ws.cell(bj.I0, bj.PI['dmi'] + 1).data_type, 'f')
            self.assertIn('Исходная ведомость', ws['D1'].value)
            report = list(wb['DairyPlan'].values)
            self.assertEqual(report[0][22], 'FE, кг молока/кг СВ')
            dairyplan_manual = [r[18] for r in report[1:] if r[5] == 'Сутки']
            times = list(wb[xlsx_times.SHEET].values)
            return manual, dairyplan_manual, times

    def test_write_during_serialization_keeps_worksheet_milk_and_time_in_one_snapshot(self):
        first_stamp = DAY + 'T06:30:00.781+07:00'
        last_stamp = DAY + 'T07:11:00.452+07:00'
        self.write_milk(20, createdAt=first_stamp)
        original = bj.build

        def build(*args):
            for lock in (state.LOCK, state.EXPORT_LOCK):
                self.assertTrue(lock.acquire(blocking=False))
                lock.release()
            self.write_milk(30, createdAt=last_stamp)
            return original(*args)

        with patch.object(bj, 'build', side_effect=build):
            m, dp_m, times = self.inspect(excel_io.export_xlsx(FILTER))
        self.assertEqual((m, dp_m, times[1][4]), (20, [20], first_stamp))
        m, dp_m, times = self.inspect(excel_io.export_xlsx(FILTER))
        self.assertEqual((m, dp_m, times[1][4]), (30, [30], last_stamp))

    def wrap_reader(self, callback):
        original = excel_io._dairyplan_reader

        def make_reader(con, moment):
            real_read = original(con, moment)
            return lambda *dates: callback(real_read, *dates)

        return patch.object(excel_io, '_dairyplan_reader', side_effect=make_reader)

    def test_revision_change_restarts_capture_once_and_never_serializes_under_persistent_changes(self):
        stamp = DAY + 'T06:30:00Z'
        self.write_milk(20, createdAt=stamp)
        changes = []

        def read(real_read, *dates):
            result = real_read(*dates)
            if dates and not changes:
                self.write_milk(21, createdAt=stamp)
                changes.append(21)
                return dairyplan.days(*dates)
            return result

        with self.wrap_reader(read):
            m, dp_m, times = self.inspect(excel_io.export_xlsx(FILTER))
        self.assertEqual((m, dp_m, times[1][4]), (21, [21], stamp))

        def unstable(real_read, *dates):
            result = real_read(*dates)
            if dates:
                changes.append(changes[-1] + 1)
                self.write_milk(changes[-1], createdAt=stamp)
                return dairyplan.days(*dates)
            return result

        with self.wrap_reader(unstable), patch.object(bj, 'build') as build:
            with self.assertRaisesRegex(state.HttpError, 'данные|сутки') as failure:
                excel_io.export_xlsx(FILTER)
            self.assertEqual(failure.exception.status, 409)
            self.assertEqual(changes, [21, 22, 23, 24])
            build.assert_not_called()

    def test_failed_day_does_not_return_a_partial_file(self):
        self.write_milk(20)

        def fail(real_read, *dates):
            if dates:
                raise sqlite3.OperationalError('synthetic day read failure')
            return real_read(*dates)

        with self.wrap_reader(fail), patch.object(bj, 'build') as build:
            with self.assertRaisesRegex(state.HttpError, 'DairyPlan') as failure:
                excel_io.export_xlsx(FILTER)
            self.assertEqual(failure.exception.status, 503)
            build.assert_not_called()

    def test_farm_day_rollover_restarts_export_range(self):
        self.clock.return_value = dt.datetime.fromisoformat(TOMORROW + 'T03:59:59+07:00')
        self.write_milk(20)
        self.write_milk(22, day=TOMORROW)
        captured = []

        def read(real_read, *dates):
            result = real_read(*dates)
            if dates:
                captured.append(dates[-1])
                self.clock.return_value = dt.datetime.fromisoformat(TOMORROW + 'T04:00:00+07:00')
            return result

        with self.wrap_reader(read):
            payload = excel_io.export_xlsx(dict(sections=['intake'], date_from=DAY))
        with closing(openpyxl.load_workbook(io.BytesIO(payload), read_only=True)) as wb:
            self.assertEqual([r[0] for r in wb['DairyPlan'].values if r[5] == 'Сутки'], [DAY, TOMORROW])
        self.assertEqual(captured, [DAY, TOMORROW])

    def test_projection_contract_rejects_snapshot_drift_and_keeps_readonly_wal_consistency(self):
        stamp = DAY + 'T06:30:00Z'
        self.write_milk(20, createdAt=stamp)
        with db.db_tx() as con:
            rev_before = db.current_rev(con)

        # Реальная параллельная запись во время чтения в read-only WAL-транзакции
        # не смешивает ревизии в одной книге и сам экспорт не пишет в базу.
        wrote = []

        def concurrent_write(real_read, *dates):
            result = real_read(*dates)
            if dates and not wrote:
                self.write_milk(30, createdAt=DAY + 'T07:05:00Z')
                wrote.append(True)
            return result

        with self.wrap_reader(concurrent_write):
            m, dp_m, times = self.inspect(excel_io.export_xlsx(FILTER))
        self.assertEqual((m, dp_m, times[1][4]), (20, [20], stamp))
        self.assertEqual(wrote, [True])
        with db.db_tx() as con:
            rev_after_write = db.current_rev(con)
        self.assertEqual(rev_after_write, rev_before + 1)
        m2, dp_m2, _ = self.inspect(excel_io.export_xlsx(FILTER))
        self.assertEqual((m2, dp_m2), (30, [30]))
        with db.db_tx() as con:
            self.assertEqual(db.current_rev(con), rev_after_write)

        # Расхождение ревизии уже на первом чтении проекции -> 409 без сборки книги.
        def wrong_expected(real_read, *dates):
            result = real_read(*dates)
            return dict(result, rev=result['rev'] + 1)

        with self.wrap_reader(wrong_expected), patch.object(bj, 'build') as build:
            with self.assertRaisesRegex(state.HttpError, 'данные|сутки') as failure:
                excel_io.export_xlsx(FILTER)
            self.assertEqual(failure.exception.status, 409)
            build.assert_not_called()

        # Изменение статуса проекции (paused) между чтением дней и финальной сверкой -> 409 без сборки.
        calls = [0]

        def paused_on_final(real_read, *dates):
            result = real_read(*dates)
            if not dates:
                calls[0] += 1
                if calls[0] % 2 == 0:
                    return dict(result, paused=True)
            return result

        with self.wrap_reader(paused_on_final), patch.object(bj, 'build') as build:
            with self.assertRaisesRegex(state.HttpError, 'данные|сутки') as failure:
                excel_io.export_xlsx(FILTER)
            self.assertEqual(failure.exception.status, 409)
            build.assert_not_called()

        # Ошибка SQLite при создании читателя проекции -> 503 без частичной/пустой книги.
        with patch.object(excel_io, '_dairyplan_reader', side_effect=sqlite3.OperationalError('reader init fail')), \
                patch.object(bj, 'build') as build:
            with self.assertRaisesRegex(state.HttpError, 'DairyPlan') as failure:
                excel_io.export_xlsx(FILTER)
            self.assertEqual(failure.exception.status, 503)
            build.assert_not_called()

    def test_fe_uses_same_herd_and_corrects_ration_even_without_kepler_sheet(self):
        self.write_milk(20)
        self.write_milk(20, day=TOMORROW, fed=600, ref=15)
        batch = dict(pid='synthetic', mx='Миксер', loadKg=1500, unlKg=600, effUnlKg=600, t0='08:00', t1='08:00',
                     grps=[dict(g=GROUP, rawKg=600, effKg=600, planKg=1500)])
        db.push([dict(id='kepler_synthetic_day', kind='kepler_day', data=dict(date=TOMORROW, batches=[batch]))])
        filters = dict(FILTER, date_to=TOMORROW)
        payload = excel_io.export_xlsx(filters)
        with closing(openpyxl.load_workbook(io.BytesIO(payload), read_only=True)) as wb:
            rows = [r for r in wb['DairyPlan'].values if r[5] == 'Сутки']
            self.assertEqual((rows[0][0], rows[0][22]), (DAY, 1.25))
            self.assertEqual((rows[1][0], *rows[1][22:26]), (TOMORROW, 1.35, None, 1500, 742.5))
            # Формулы сводки остались взвешены по суткам.
            self.assertIn('AVERAGEIFS', wb[bj.SH_S]['N7'].value)
        self.write_milk(20, headsRange=[40, 50])
        with closing(openpyxl.load_workbook(io.BytesIO(excel_io.export_xlsx(FILTER)), read_only=True)) as wb:
            day = next(r for r in wb['DairyPlan'].values if r[5] == 'Сутки')
            self.assertIsNone(day[22])
            self.assertIn('Охват', day[23])


if __name__ == '__main__':
    unittest.main()
