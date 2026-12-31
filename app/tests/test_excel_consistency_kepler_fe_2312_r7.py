"""R7: один синтетический набор для SQLite, настоящего XLSX и Store/Core."""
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

import openpyxl

APP = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(APP), str(APP / 'vendor')]
with tempfile.TemporaryDirectory(prefix='xlsx-kepler-r7-config-') as directory:
    with patch.dict(os.environ, TMR_DATA_DIR=directory, TMR_CONFIG_PATH=str(Path(directory) / 'config.json')):
        import build_journal as bj
        from srv import dairyplan, dairyplan_rules, db, excel_io, state

DAY = '2030-01-19'
SHORT = '2030-01-20'
COMPACT = '2030-01-21'
TODAY = '2030-01-24'
NOW = dt.datetime.fromisoformat(TODAY + 'T12:00:00+07:00')
FILTER = dict(sections=['intake'], date_from=DAY, date_to=TODAY)


def recipient(group, raw, plan=None, **extra):
    return dict(g=group, rawKg=raw, effKg=raw, planKg=plan, **extra)


def batch(load, unloaded, *groups, time='16:00', mixer='Миксер'):
    return dict(mx=mixer, loadKg=load, unlKg=unloaded, t1=time, grps=list(groups))


def ration(group, day=DAY, *, fed=600, ref=15, **extra):
    return dict(date=day, group=group, heads=50, fed=fed, dm=50, ref=ref, **extra)


def sample():
    intakes = [
        ration('Загрузка', fedEstimated=True), ration('Ручной надой', milk=25),
        ration('Другая группа', fed=1800, ref=200, milk=20), ration('Неизвестная раздача', milk=20),
        ration('Оценка'), ration('Неполное стадо', milk=20, headsIncomplete=True),
        ration('Часть снимков', headsPartial=True), ration('Нет подтверждения'), ration('Другая ревизия'),
        ration('Некорректная поправка', fed=2000, ref=1700, milk=20),
        ration('Разделение А'), ration('Разделение Б', fed=400, ref=0),
        ration('Смешанная оценка'), ration('Неполный план'),
        ration('Ручная поправка', fed=1550, ref=30, refdm=25), ration('Без взвешивания', ref=None, refNone=True, milk=20),
        ration('Оценочная ведомость', fedEstimated=True, milk=20),
        ration('Оценочная ручная поправка', fed=1550, fedEstimated=True, milk=20),
        ration('Пограничная выгрузка'),
        ration('История', SHORT, milk=20), ration('Сокращённая сводка', COMPACT, milk=20),
        ration('Другая группа', COMPACT, fed=1800, ref=200, milk=20),
        ration('По графику', TODAY), ration('По графику достаточно', TODAY),
    ]
    batches = [
        batch(1500, 600, recipient('Прежнее имя', 600, 1500, gid='a')),
        batch(1500, 600, recipient('Ручной надой', 600, 1500)),
        batch(7000, 600, recipient('Неизвестная раздача', 600, 1500), mixer='Старый   миксер'),
        batch(600, 600, recipient('Оценка', 600, 600, est=True)),
        batch(1500, 600, recipient('Часть снимков', 600, 1500)),
        batch(1500, 2000, recipient('Некорректная поправка', 2000, 1500)),
        batch(2500, 1000, recipient('Разделение А', 600, 1500), recipient('Разделение Б', 400, 1000)),
        batch(1000, 400, recipient('Смешанная оценка', 400, 1000)),
        batch(200, 200, recipient('Смешанная оценка', 200, 200, est=True)),
        batch(1500, 600, recipient('Неполный план', 600, 1500), recipient('Склад', 0)),
        batch(1500, 600, recipient('Ручная поправка', 600, 1500)),
        batch(1500, 600, recipient('Оценочная ручная поправка', 600, 1500)),
        batch(1200, 600, recipient('Пограничная выгрузка', 600, 1200)),
    ]
    days = [dict(date=f'2030-01-{d}', batches=[batch(600, 600, recipient('История', 600), time='06:00'),
                                             batch(600, 600, recipient('История', 600), time='17:00')]) for d in range(14, 18)]
    days += [
        dict(date=DAY, batches=batches),
        dict(date=SHORT, batches=[batch(600, 600, recipient('История', 600), time='06:00')]),
        dict(date=COMPACT, incomplete=True, batches=[], groups=[dict(g='Сокращённая сводка', fed=600, n=1)]),
        dict(date=TODAY, batches=[batch(600, 600, recipient('По графику', 600), recipient('По графику достаточно', 600))]),
    ]
    settings = dict(groups=list(dict.fromkeys(row['group'] for row in intakes)),
                    keplerGroups={'a': dict(name='Прежнее имя', localGroup='Загрузка')},
                    mixerAliases={'старый миксер': 'Малый'}, mixerSpecs={'Малый': 10},
                    feedingSchedule={'По графику': ['06:00', '16:00'], 'По графику достаточно': ['16:00']})
    return intakes, days, settings


def projection(records, identity):
    cfg = {'version': 1, 'from': DAY, 'offset': '+07:00', 'dayStart': '04:00',
           'slots': [dict(id='am', start='06:00', end='07:00')]}
    days = []
    for number, record in enumerate(records, 1):
        row = record['data']
        group = row['group']
        confirmed = group != 'Нет подтверждения'
        manual = row.get('milk')
        days.append(dict(date=row['date'], group=group, groupNum=number, configVersion=1,
                         complete=True, accepted=1, expected=1, heads=50 if confirmed else None,
                         intakeId=record['id'], intakeRev=record['rev'] - (group == 'Другая ревизия'),
                         reason=None if confirmed else 'heads_unconfirmed', kg=1000,
                         manualMilk=manual, autoMilk=20 if confirmed else None,
                         source='manual' if manual is not None else ('dairyplan' if confirmed else None),
                         sessions=[dict(slot='am', status='accepted', kg=1000)]))
    return dict(zip(('dbId', 'epoch', 'rev'), identity), mode='live', config=cfg, configs=[cfg],
                ok=True, fresh=True, paused=False, ttlSeconds=60, days=days)


def capture(directory):
    """Снимок для теста и воспроизводимый пакет доказательств."""
    intakes, days, settings = sample()
    records = [dict(id=f'feed-{i}', kind='intake', data=row) for i, row in enumerate(intakes)]
    records += [dict(id=f'kp_{day["date"]}', kind='kepler_day', data=day) for day in days]
    records.append(dict(id='settings', kind='settings', data=settings))
    with patch.multiple(state, DATA=str(directory), DB_PATH=str(directory / 'tmr.sqlite'), CONFIG={}), \
            patch.object(tempfile, 'tempdir', str(directory)):
        db.init_db()
        db.push(records)
        saved = db.all_records('intake')
        if len(saved) != len(intakes) or len(db.all_records('kepler_day')) != len(days):
            raise AssertionError('Синтетические записи не прошли запись')
        with db.db_tx() as con:
            snapshot = projection(saved, (db.db_id(con), db.db_epoch(con), db.current_rev(con)))
        with patch.object(excel_io, '_dairyplan_reader', return_value=lambda *dates: snapshot), \
                patch.object(dairyplan, 'now', return_value=NOW):
            workbook = excel_io.export_xlsx(FILTER)
        return workbook, dict(records=saved + db.all_records('kepler_day') + db.all_records('settings'),
                              projection=snapshot, today=TODAY)


def book_results(payload):
    with closing(openpyxl.load_workbook(io.BytesIO(payload), read_only=True)) as book:
        raw = {group: (heads, fed) for _, group, heads, fed, *_ in
               book[bj.SH_P].iter_rows(min_row=bj.I0, values_only=True) if group is not None}
        rows = [dict(date=r[0], group=r[1], kg=r[12], manual=r[18], auto=r[19], milk=r[20],
                     source=r[21], fe=r[22], reason=r[23], fed=r[24] if len(r) > 24 else None,
                     consumed=r[25] if len(r) > 25 else None)
                for r in book['DairyPlan'].values if r[5] == 'Сутки']
        return rows, raw


def js_results(inputs, directory):
    result = subprocess.run(['node', str(Path(__file__).with_name('excel_consistency_kepler_fe_2312_r7.cjs'))],
                            input=json.dumps(inputs, ensure_ascii=False), cwd=directory, capture_output=True,
                            encoding='utf-8', timeout=20)
    if result.returncode:
        raise AssertionError(result.stderr)
    return json.loads(result.stdout)


class ExcelConsistencyKeplerFE2312R7(unittest.TestCase):
    def test_live_projection_requires_confirmed_herd_for_kepler_fe(self):
        sandbox = Path(self.enterContext(tempfile.TemporaryDirectory(prefix='xlsx-live-kepler-r7-')))
        self.enterContext(patch.multiple(state, DATA=str(sandbox), DB_PATH=str(sandbox / 'tmr.sqlite'),
                                         CONFIG={'dairyplan': {'allowLive': True}}))
        self.enterContext(patch.object(tempfile, 'tempdir', str(sandbox)))
        now = dt.datetime.fromisoformat(DAY + 'T07:10:00+07:00')
        self.enterContext(patch.object(dairyplan, 'now', return_value=now))
        db.init_db()
        groups = ('Подтверждаемая группа', 'Неполная группа')
        db.push([dict(id='complete', kind='intake', data=ration(groups[0])),
                 dict(id='partial', kind='intake', data=ration(groups[1], milk=25, headsPartial=True)),
                 dict(id=f'kp_{DAY}', kind='kepler_day', data=dict(date=DAY, batches=[
                     batch(1500, 600, recipient(group, 600, 1500)) for group in groups]))])
        current = dairyplan.status()
        binding = dict(expectedDbId=current['dbId'], expectedEpoch=current['epoch'])
        source = dict(sourceId='synthetic', sourceEpoch='test', streamId='archive', scope='hall')

        def control(op, **fields):
            return dairyplan.post(op, dict(binding, expectedRev=dairyplan.status()['rev'], confirm=True,
                                           author='Оператор', reason='Синтетические данные', **fields))

        def at(time):
            return DAY + 'T' + time + ':00+07:00'

        mappings = [dict(group=num, groupId=f'g{num}', name=name) for num, name in enumerate(groups, 1)]
        control('config', config=dict(source, version=1, offset='+07:00', dayStart='04:00', schedule=1,
                                       graceMinutes=30, staleSeconds=300, toleranceG=0, allowZero=False,
                                       slots=[dict(id='am', start='06:00', end='07:00')],
                                       mappings=mappings, **{'from': DAY}))
        closure = dict(schedule=1, session=2, start=at('06:05'), end=at('06:40'), checked=at('06:55'), total='2000', unit='kg')
        milking = dict(msesSeq=1, dataVersion='v1', coverage='hall', verified=True, evidence='synthetic-archive',
                       rows=[dict(group=i, first=at('06:10'), last=at('06:35'), count=50, mass='1000', unit='kg')
                             for i in (1, 2)])
        for seq, (kind, payload) in enumerate((('mses', closure), ('groups', milking)), 1):
            event = dict(source, seq=seq, schema=1, configVersion=1, type=kind, payload=payload)
            dairyplan.post('import', dict(binding, event=event, hash=dairyplan_rules.digest(event)))
        dairyplan.post('heartbeat', dict(binding, **source, highSeq=2, observedThrough=now.isoformat()))
        control('mode', mode='live', sourceVerified=True, confirmedBy='Зоотехник')
        self.assertIsNone(dairyplan.days(DAY, DAY)['days'][0]['autoMilk'])
        control('heads', date=DAY, groupId='g1', heads=50, sameCoverage=True)
        with self.assertRaisesRegex(state.HttpError, 'полная ведомость'):
            control('heads', date=DAY, groupId='g2', heads=50, sameCoverage=True)
        payload = excel_io.export_xlsx(FILTER)
        rows, _ = book_results(payload)
        complete, partial = rows[:2]
        self.assertEqual((complete['kg'], complete['auto'], complete['milk'], complete['fe']), (1000, 20, 20, 1.35))
        self.assertEqual((partial['kg'], partial['auto'], partial['milk'], partial['fe']), (1000, None, 25, None))
        self.assertIn('Охват', partial['reason'])

    def test_saved_workbook_matches_store_fe_for_confirmed_inputs(self):
        sandbox = Path(self.enterContext(tempfile.TemporaryDirectory(prefix='xlsx-kepler-r7-')))
        payload, inputs = capture(sandbox)
        rows, raw = book_results(payload)
        client_rows = js_results(inputs, sandbox)
        js_rows = {(r['date'], r['group']): r for r in client_rows}
        by_key = {(r['date'], r['group']): r for r in rows}
        self.assertEqual((len(rows), len(by_key), len(client_rows), len(js_rows)), (24, 24, 24, 24))
        self.assertEqual(set(by_key), set(js_rows))
        for key, excel in by_key.items():
            with self.subTest(key=key):
                js = js_rows[key]
                self.assertEqual(excel['milk'], js['milk'])
                self.assertEqual(excel['source'], {None: None, 'manual': 'Вручную', 'dairyplan': 'DairyPlan'}[js['source']])
                if js['fe'] is None:
                    self.assertIsNone(js['pair'])
                    self.assertIsNone(js['fed'])
                    self.assertIsNone(excel['fe'])
                    self.assertIsNone(excel['fed'])
                    self.assertIsNone(excel['consumed'])
                    if js['milk'] is not None:
                        self.assertTrue(excel['reason'])
                else:
                    self.assertAlmostEqual(excel['fe'], js['fe'], delta=0.005)
                    self.assertAlmostEqual(excel['consumed'], js['pair'][1])
                    self.assertEqual(excel['fed'], js['fed'])
                    self.assertIsNone(excel['reason'])
        self.assertEqual(raw['Загрузка'], (50, 600))
        for key, manual, source, fe, fed, consumed, milk_kg in (
            ((DAY, 'Загрузка'), None, 'DairyPlan', 1.35, 1500, 742.5, 1000),
            ((DAY, 'Ручной надой'), 25, 'Вручную', 1.68, 1500, 742.5, 1250),
            ((DAY, 'Другая группа'), 20, 'Вручную', 1.25, 1800, 800, 1000),
            ((COMPACT, 'Другая группа'), 20, 'Вручную', 1.25, 1800, 800, 1000),
        ):
            with self.subTest(confirmed=key):
                self.assertEqual(by_key[key], dict(date=key[0], group=key[1], kg=1000, manual=manual, auto=20,
                                                   milk=manual if manual is not None else 20, source=source,
                                                   fe=fe, reason=None, fed=fed, consumed=consumed))
                self.assertEqual(js_rows[key]['pair'], [milk_kg, consumed])
                self.assertAlmostEqual(js_rows[key]['fe'], milk_kg / consumed)
        for key, source, reason in (
            ((COMPACT, 'Сокращённая сводка'), 'Вручную', 'неполная'),
            ((DAY, 'Смешанная оценка'), 'DairyPlan', 'Часть раздачи группы оценочная'),
            ((DAY, 'Неполный план'), 'DairyPlan', 'нет плана по всем получателям'),
            ((DAY, 'Оценочная ведомость'), 'Вручную', 'оценочный'),
            ((DAY, 'Оценочная ручная поправка'), 'Вручную', 'оценочный'),
            ((DAY, 'Неизвестная раздача'), 'Вручную', 'неизвестен'),
        ):
            with self.subTest(unconfirmed=key):
                excel, js = by_key[key], js_rows[key]
                self.assertEqual((excel['milk'], excel['source'], excel['fe']), (20, source, None))
                self.assertEqual((js['milk'], js['fe'], js['pair']), (20, None, None))
                self.assertIn(reason, excel['reason'])
        for key, fix, why in (
            ((DAY, 'Неизвестная раздача'), 'unknown', 'неизвестен'), ((DAY, 'Оценка'), 'est', 'оценочный'),
            ((DAY, 'Некорректная поправка'), 'bad', 'поправки'), ((SHORT, 'История'), 'part', 'не полностью'),
            ((TODAY, 'По графику'), 'part', 'не полностью'), ((DAY, 'Часть снимков'), 'load', 'Охват'),
        ):
            self.assertEqual(js_rows[key]['fix'], fix)
            self.assertIn(why, by_key[key]['reason'])


if __name__ == '__main__':
    unittest.main()
