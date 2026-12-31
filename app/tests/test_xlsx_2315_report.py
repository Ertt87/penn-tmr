"""V21: выгрузка не пишет в базу. Пороги остатков по стадиям и подписи веса. Только синтетика."""
from contextlib import closing
import datetime as dt
import io
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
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
        from srv import dairyplan, dairyplan_rules, db, excel_io, state

DAY = '2030-01-17'
GROUP = 'Синтетическая группа'
NOW = dt.datetime.fromisoformat(DAY + 'T07:10:00+07:00')
SOURCE = dict(sourceId='synthetic', sourceEpoch='test', streamId='log', scope='hall')


class Base(unittest.TestCase):
    config = {}

    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory(prefix='tmr-xlsx-2315-report-')))
        self.enterContext(patch.object(tempfile, 'tempdir', str(self.path)))
        self.enterContext(patch.multiple(state, DATA=str(self.path), DB_PATH=str(self.path / 'tmr.sqlite'),
                                         CONFIG=self.config))
        self.clock = self.enterContext(patch.object(dairyplan, 'now', return_value=NOW))
        db.init_db()

    def control(self, op, **fields):
        current = dairyplan.status()
        return dairyplan.post(op, dict(expectedDbId=current['dbId'], expectedEpoch=current['epoch'],
                                       expectedRev=current['rev'], confirm=True, author='Оператор',
                                       reason='Синтетический сценарий', **fields))

    def calendar(self):
        self.control('config', config=dict(
            SOURCE, version=1, offset='+07:00', dayStart='04:00', schedule=1, graceMinutes=30, staleSeconds=300,
            toleranceG=0, allowZero=False, slots=[dict(id='am', start='06:00', end='07:00')],
            mappings=[dict(group=1, groupId='g1', name=GROUP)], **{'from': DAY}))

    def stored(self):
        """Всё содержимое базы и контрольные метки."""
        with closing(sqlite3.connect(state.DB_PATH)) as con:
            tables = [r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
            rows = {name: con.execute(f'SELECT * FROM "{name}"').fetchall() for name in tables}
        marks = {p.name: p.read_bytes() for p in self.path.glob('*checkpoint')}
        return rows, marks

    def report(self, payload):
        with closing(openpyxl.load_workbook(io.BytesIO(payload), read_only=True)) as wb:
            head, *rows = wb['DairyPlan'].values
        return [dict(zip(head, row)) for row in rows]


class LaggingCalendar(Base):
    def test_export_160_days_behind_reads_everything_and_writes_nothing(self):
        self.calendar()
        self.clock.return_value = NOW + dt.timedelta(days=160)
        before = self.stored()
        rows = self.report(excel_io.export_xlsx(dict(sections=['intake'])))
        self.assertEqual(self.stored(), before)
        days = [r for r in rows if r['Строка'] == 'Сутки']
        self.assertEqual(len(days), 161)
        self.assertEqual((days[0]['Хозяйственная дата'], days[-1]['Хозяйственная дата']),
                         (DAY, (dt.date.fromisoformat(DAY) + dt.timedelta(days=160)).isoformat()))
        self.assertTrue(all(r['Рабочий надой, кг/гол'] is None and r['DairyPlan, кг/гол'] is None for r in rows))
        sessions = [r['Состояние'] for r in rows if r['Строка'] == 'Дойка']
        self.assertEqual(set(sessions), {'Просрочен', 'Ждём сводку'})

    def test_parallel_write_during_capture_neither_waits_nor_leaks_into_the_book(self):
        self.calendar()
        ration = dict(date=DAY, group=GROUP, heads=50, fed=1800, dm=50, ref=200, milk=20)
        db.push([dict(id='r', kind='intake', data=ration)])
        original = excel_io._records_by_kind

        def write_between(con, kinds):
            records = original(con, kinds)
            row = dict(records['intake'][0])
            with patch.object(excel_io, '_records_by_kind', original):
                db.push([dict(row, data=dict(row['data'], milk=30))])
            return records

        with patch.object(excel_io, '_records_by_kind', side_effect=write_between):
            rows = self.report(excel_io.export_xlsx(dict(sections=['intake'], date_from=DAY, date_to=DAY)))
        self.assertEqual(rows[0]['Ручной надой, кг/гол'], 20)
        self.assertEqual(db.all_records('intake')[0]['data']['milk'], 30)

    def test_changed_marker_is_reported_as_pause_without_repair(self):
        self.calendar()
        marker = Path(state.DB_PATH + '.dairyplan-checkpoint')
        marker.write_text('["other","1","stamp"]', encoding='ascii')
        before = self.stored()
        rows = self.report(excel_io.export_xlsx(dict(sections=['intake'], date_from=DAY, date_to=DAY)))
        self.assertEqual(self.stored(), before)
        self.assertEqual(rows[0]['Режим'], 'Сверка')

    def test_unexpected_write_in_projection_fails_instead_of_changing_data(self):
        from srv import dairyplan_projection as view
        self.calendar()
        before = self.stored()

        def writes(journal):
            journal.con.execute("INSERT OR REPLACE INTO meta VALUES('server_seq','999')")

        with patch.object(view, 'tick', side_effect=writes), patch.object(bj, 'build') as build:
            with self.assertRaisesRegex(state.HttpError, 'DairyPlan') as failure:
                excel_io.export_xlsx(dict(sections=['intake']))
        self.assertEqual(failure.exception.status, 503)
        build.assert_not_called()
        self.assertEqual(self.stored(), before)


class ExpiredLive(Base):
    config = {'dairyplan': {'allowLive': True}}

    def test_lost_contact_is_not_exported_as_live(self):
        self.calendar()
        ration = dict(date=DAY, group=GROUP, heads=50, fed=1800, dm=50, ref=200)
        db.push([dict(id='r', kind='intake', data=ration)])
        at = lambda clock: f'{DAY}T{clock}:00+07:00'
        current = dairyplan.status()
        binding = dict(expectedDbId=current['dbId'], expectedEpoch=current['epoch'])
        closure = dict(schedule=1, session=2, start=at('06:05'), end=at('06:40'), checked=at('06:55'),
                       total='1000', unit='kg')
        groups = dict(msesSeq=1, dataVersion='v1', coverage='hall', verified=True, evidence='synthetic',
                      rows=[dict(group=1, first=at('06:10'), last=at('06:35'), count=50, mass='1000', unit='kg')])
        for seq, (kind, payload) in enumerate((('mses', closure), ('groups', groups)), 1):
            event = dict(SOURCE, seq=seq, schema=1, configVersion=1, type=kind, payload=payload)
            dairyplan.post('import', dict(binding, event=event, hash=dairyplan_rules.digest(event)))
        dairyplan.post('heartbeat', dict(binding, **SOURCE, highSeq=2, observedThrough=NOW.isoformat()))
        self.control('mode', mode='live', sourceVerified=True, confirmedBy='Зоотехник')
        self.control('heads', date=DAY, groupId='g1', heads=50, sameCoverage=True)
        query = dict(sections=['intake'], date_from=DAY, date_to=DAY)
        day = self.report(excel_io.export_xlsx(query))[0]
        self.assertEqual((day['Режим'], day['DairyPlan, кг/гол'], day['FE, кг молока/кг СВ']), ('Рабочий', 20, 1.25))
        self.assertEqual(day['Вес раздачи для FE'], 'Исходный из ведомости')

        self.clock.return_value = NOW + dt.timedelta(hours=2)
        before = self.stored()
        day = self.report(excel_io.export_xlsx(query))[0]
        self.assertEqual((day['Режим'], day['DairyPlan, кг/гол'], day['Рабочий надой, кг/гол']), ('Сверка', None, None))
        self.assertEqual(self.stored(), before)


class ResidueThresholds(Base):
    NAMES = ('Дойные 1', 'Новотельные', 'Раздой 0', 'Сухостой 2', 'Предотел', 'Сухостой', 'Телята 3-6', 'Тёлки 6–9',
             'Молодняк 9-12', 'Нетели', 'Тёлки 12-18', 'Группа 5', 'fresh cows', 'Сух 1')

    def test_book_shows_stage_thresholds_and_labels_the_general_one(self):
        ration = dict(date=DAY, heads=10, fed=300, dm=50, ref=10)
        settings = dict(groups=['Дойные 1', 'Яма', 'Новотельные'], groupTypes={'Яма': 'dry2'},
                        p=dict(refFreshMin=4, refFreshMax=6))
        db.push([dict(id='settings', kind='settings', data=settings),
                 dict(id='r', kind='intake', data=dict(ration, group='Яма'))])
        book = self.path / 'stages.xlsx'
        book.write_bytes(excel_io.export_xlsx())
        source = bj.read_source(str(book))
        self.assertEqual(source['ref_norms'], [('Яма', state.STAGE_TO_RU['dry2'], 2, 4),
                                               ('Новотельные', state.STAGE_TO_RU['fresh'], 4, 6)])
        with closing(openpyxl.load_workbook(book, read_only=True)) as wb:
            sheet = wb[bj.SH_P]
            row = next(sheet.iter_rows(min_row=bj.I0, max_row=bj.I0))
            verdict = row[bj.PI['verdict']].value
            norm = row[bj.PI['refnorm']].value
            self.assertIn(f'{bj.L(bj.PI["reflo"])}{bj.I0}', verdict)
            self.assertIn('общий порог', norm)
            self.assertIn('без поправки Kepler', sheet['D1'].value)
            self.assertIn('без поправки Kepler', wb[bj.SH_S]['A2'].value)
            self.assertIn('общий порог', str(wb[bj.SH_N]['A38'].value))
        # Пересборка книги из прежней сохраняет таблицу стадий.
        again = self.path / 'again.xlsx'
        bj.build(str(again), False, source)
        self.assertEqual(bj.read_source(str(again))['ref_norms'], source['ref_norms'])

    @unittest.skipUnless(shutil.which('node'), 'Требуется Node.js')
    def test_group_stage_and_thresholds_match_the_application(self):
        script = ("const T=require(process.argv[1]);const names=JSON.parse(require('node:fs').readFileSync(0,'utf8'));"
                  "process.stdout.write(JSON.stringify(names.map(n=>{const s=T.groupTypeFor(n,{});"
                  "const st={groups:[n],groupTypes:{},p:{refMin:1,refMax:3}};"
                  "return [s,T.intakeCalc({date:'2030-01-17',group:n,heads:10,fed:100,dm:50,ref:1},st).refNorm];})))")
        result = subprocess.run(['node', '-e', script, str(APP / 'static' / 'core.js')], cwd=self.path,
                                input=json.dumps(self.NAMES), capture_output=True, encoding='utf-8', timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        for name, (stage, norm) in zip(self.NAMES, json.loads(result.stdout)):
            with self.subTest(name):
                self.assertEqual(excel_io._group_stage(name, {}), stage)
                own = excel_io._ref_norms({}, [], [name])
                self.assertEqual(list(own[0][2:]) if own else [1, 3], norm)


if __name__ == '__main__':
    unittest.main()
