# -*- coding: utf-8 -*-
"""Регрессионные тесты 2.3.15: паритет FE и расхода СВ (V04), подтверждённый вес (V19), длинные ID и склады Kepler (V22)."""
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
for _p in (str(APP / 'vendor'), str(APP)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

STORAGE_ROOT = Path(os.environ.get('BB_THREAD_STORAGE') or tempfile.gettempdir())
STORAGE_ROOT.mkdir(parents=True, exist_ok=True)

with tempfile.TemporaryDirectory(prefix='fe-2315-import-', dir=str(STORAGE_ROOT)) as _boot_dir:
    with patch.dict(os.environ, TMR_DATA_DIR=_boot_dir, TMR_CONFIG_PATH=str(Path(_boot_dir) / 'config.json'),
                    TMR_LOCAL_ONLY='1', TMR_NO_UPDATE_CHECK='1', TMR_QUIET='1'):
        import build_journal as bj
        from srv import dairyplan, dairyplan_rules, db, excel_io, kepler, kepler_fe, state

DAY = '2030-02-10'
TODAY = '2030-02-11'
NOW = dt.datetime.fromisoformat(TODAY + 'T12:00:00+07:00')
BRIDGE = Path(__file__).with_name('fe-2315.cjs')


def _run_bridge(payload, cwd):
    proc = subprocess.run(
        ['node', str(BRIDGE), '--bridge'],
        input=json.dumps(payload, ensure_ascii=False),
        cwd=str(cwd),
        capture_output=True,
        encoding='utf-8',
        timeout=30,
    )
    if proc.returncode != 0:
        raise AssertionError(f'Node bridge failed:\n{proc.stderr}')
    return json.loads(proc.stdout)


def _book_dairyplan_rows(xlsx_bytes):
    with closing(openpyxl.load_workbook(io.BytesIO(xlsx_bytes), read_only=True)) as book:
        intake_raw = {
            group: (heads, fed)
            for _, group, heads, fed, *_ in book[bj.SH_P].iter_rows(min_row=bj.I0, values_only=True)
            if group is not None
        }
        dp_rows = {
            (r[0], r[1]): dict(
                date=r[0], group=r[1], kg=r[12], manual=r[18], auto=r[19], milk=r[20],
                source=r[21], fe=r[22], reason=r[23],
                fed=r[24] if len(r) > 24 else None,
                consumed=r[25] if len(r) > 25 else None,
            )
            for r in book['DairyPlan'].values
            if r[5] == 'Сутки'
        }
        return dp_rows, intake_raw


class KeplerFeParity2315Tests(unittest.TestCase):
    def _sandbox(self, prefix, config=None):
        tmp = self.enterContext(tempfile.TemporaryDirectory(prefix=prefix, dir=str(STORAGE_ROOT)))
        directory = Path(tmp)
        self.enterContext(patch.multiple(
            state,
            DATA=str(directory),
            DB_PATH=str(directory / 'tmr.sqlite'),
            CONFIG=dict(config or {}),
        ))
        self.enterContext(patch.object(tempfile, 'tempdir', str(directory)))
        db.init_db()
        return directory

    def test_v04_and_v19_full_parity_across_all_ui_screens_and_dairyplan_excel(self):
        sandbox = self._sandbox('fe-2315-v04-v19-', config={'dairyplan': {'allowLive': True}})
        moment = dt.datetime.fromisoformat(DAY + 'T07:10:00+07:00')
        self.enterContext(patch.object(dairyplan, 'now', return_value=moment))
        groups = [
            'V04 Коррекция ручн.',
            'V04 Коррекция авто',
            'V04 Неизвестный ручн.',
            'V04 Неизвестный авто',
            'V19 Доля А измер.',
            'V19 Оценка без подтв.',
            'V19 Доля А2 измер.',
            'V19 Подтв. 1050',
            'V19 Вне коридора',
        ]
        intakes = [
            # V04: 600 -> 1500 при 50 голов / 15 остаток / 50% СВ / 20 кг/гол -> 742,5 кг СВ, FE 1,35
            dict(date=DAY, group='V04 Коррекция ручн.', heads=50, fed=600, dm=50, ref=15, milk=20),
            dict(date=DAY, group='V04 Коррекция авто', heads=50, fed=600, dm=50, ref=15),
            # V04: неизвестный вес (load 7000 > предела 6300) -> FE отсутствует
            dict(date=DAY, group='V04 Неизвестный ручн.', heads=50, fed=1800, dm=50, ref=200, milk=20),
            dict(date=DAY, group='V04 Неизвестный авто', heads=50, fed=1800, dm=50, ref=200),
            # V19: замес 5000 / 4100 (доля А 4100 измер., доля Б оценена в 900, в ведомости 1050 БЕЗ fedManual)
            dict(date=DAY, group='V19 Доля А измер.', heads=100, fed=4100, dm=50, ref=100, milk=28),
            dict(date=DAY, group='V19 Оценка без подтв.', heads=50, fed=1050, dm=50, ref=20, milk=28),
            # V19: тот же замес 5000 / 4100, но доля второй группы явно подтверждена вручную (fed=1050, fedManual=True)
            dict(date=DAY, group='V19 Доля А2 измер.', heads=100, fed=4100, dm=50, ref=100, milk=28),
            dict(date=DAY, group='V19 Подтв. 1050', heads=50, fed=1050, dm=50, ref=20, milk=28, fedManual=True),
            # V19 контроль: fedManual=True, но масса 450 вне 60–140% плана 1000 -> не принимается
            dict(date=DAY, group='V19 Вне коридора', heads=50, fed=450, dm=50, ref=20, milk=28, fedManual=True),
        ]
        kepler_day = dict(
            date=DAY,
            batches=[
                dict(mx='M6', loadKg=1500, unlKg=600, t1='08:00',
                     grps=[dict(g='V04 Коррекция ручн.', rawKg=600, effKg=600, planKg=1500, est=False)]),
                dict(mx='M6', loadKg=1500, unlKg=600, t1='08:15',
                     grps=[dict(g='V04 Коррекция авто', rawKg=600, effKg=600, planKg=1500, est=False)]),
                dict(mx='M6', loadKg=7000, unlKg=1800, t1='08:30',
                     grps=[dict(g='V04 Неизвестный ручн.', rawKg=1800, effKg=1800, planKg=1800, est=False)]),
                dict(mx='M6', loadKg=7000, unlKg=1800, t1='08:45',
                     grps=[dict(g='V04 Неизвестный авто', rawKg=1800, effKg=1800, planKg=1800, est=False)]),
                dict(mx='M20', loadKg=5000, unlKg=4100, t1='09:00', grps=[
                    dict(g='V19 Доля А измер.', rawKg=4100, effKg=4100, planKg=4000, est=False),
                    dict(g='V19 Оценка без подтв.', rawKg=0, effKg=900, planKg=1000, est=True),
                ]),
                dict(mx='M20', loadKg=5000, unlKg=4100, t1='09:30', grps=[
                    dict(g='V19 Доля А2 измер.', rawKg=4100, effKg=4100, planKg=4000, est=False),
                    dict(g='V19 Подтв. 1050', rawKg=0, effKg=900, planKg=1000, est=True),
                ]),
                dict(mx='M20', loadKg=1000, unlKg=900, t1='10:00', grps=[
                    dict(g='V19 Вне коридора', rawKg=0, effKg=900, planKg=1000, est=True),
                ]),
            ],
        )
        settings = dict(
            groups=groups,
            groupTypes={g: 'lact' for g in groups},
            mixers=['M6', 'M20'],
            mixerSpecs={'M6': {'maxKg': 6000}, 'M20': {'maxKg': 18000}},
        )
        records = [dict(id=f'in-{i}', kind='intake', data=row) for i, row in enumerate(intakes)]
        records.append(dict(id=f'kp_{DAY}', kind='kepler_day', data=kepler_day))
        records.append(dict(id='settings', kind='settings', data=settings))
        db.push(records)

        saved_intakes = db.all_records('intake')
        self.assertEqual(len(saved_intakes), len(intakes))

        # Настоящая серверная проекция DairyPlan в SQLite без подмены чтения
        cur_status = dairyplan.status()
        binding = dict(expectedDbId=cur_status['dbId'], expectedEpoch=cur_status['epoch'])
        source = dict(sourceId='synthetic-2315', sourceEpoch='e1', streamId='archive', scope='hall')

        def control(op, **fields):
            return dairyplan.post(op, dict(
                binding, expectedRev=dairyplan.status()['rev'], confirm=True,
                author='Оператор', reason='Синтетический контроль 2.3.15', **fields
            ))

        def at_clock(hm):
            return DAY + 'T' + hm + ':00+07:00'

        mappings = [dict(group=idx, groupId=f'g{idx}', name=name) for idx, name in enumerate(groups, 1)]
        control('config', config=dict(
            source, version=1, offset='+07:00', dayStart='04:00', schedule=1,
            graceMinutes=30, staleSeconds=300, toleranceG=0, allowZero=False,
            slots=[dict(id='am', start='06:00', end='07:00')],
            mappings=mappings, **{'from': DAY}
        ))
        group_rows = []
        total_kg = 0
        for idx, rec in enumerate(saved_intakes, 1):
            h = rec['data']['heads']
            mass = 20 * h
            total_kg += mass
            group_rows.append(dict(group=idx, first=at_clock('06:10'), last=at_clock('06:35'), count=h, mass=str(mass), unit='kg'))
        closure = dict(schedule=1, session=1, start=at_clock('06:05'), end=at_clock('06:40'),
                       checked=at_clock('06:55'), total=str(total_kg), unit='kg')
        milking = dict(msesSeq=1, dataVersion='v1', coverage='hall', verified=True,
                       evidence='synthetic-2315', rows=group_rows)
        for seq, (etype, payload) in enumerate((('mses', closure), ('groups', milking)), 1):
            ev = dict(source, seq=seq, schema=1, configVersion=1, type=etype, payload=payload)
            dairyplan.post('import', dict(binding, event=ev, hash=dairyplan_rules.digest(ev)))
        dairyplan.post('heartbeat', dict(binding, **source, highSeq=2, observedThrough=moment.isoformat()))
        control('mode', mode='live', sourceVerified=True, confirmedBy='Зоотехник')
        for idx, rec in enumerate(saved_intakes, 1):
            control('heads', date=DAY, groupId=f'g{idx}', heads=rec['data']['heads'], sameCoverage=True)

        snapshot = dairyplan.days(DAY, DAY)
        xlsx_bytes = excel_io.export_xlsx(dict(sections=['intake'], date_from=DAY, date_to=DAY))

        excel_rows, raw_sheet = _book_dairyplan_rows(xlsx_bytes)
        all_db_recs = saved_intakes + db.all_records('kepler_day') + db.all_records('settings')
        ui_list = _run_bridge(dict(records=all_db_recs, projection=snapshot, today=DAY), sandbox)
        ui_rows = {(r['date'], r['group']): r for r in ui_list}

        # На листе Потребление введённые оператором значения не затёрты
        self.assertEqual(raw_sheet['V04 Коррекция ручн.'], (50, 600))
        self.assertEqual(raw_sheet['V04 Неизвестный ручн.'], (50, 1800))
        self.assertEqual(raw_sheet['V19 Подтв. 1050'], (50, 1050))

        # Сквозная проверка совпадения Excel DairyPlan и всех 6 экранов UI по каждой группе
        for key, excel in excel_rows.items():
            ui = ui_rows[key]
            with self.subTest(group=key[1]):
                self.assertEqual(excel['fe'], ui['storeFe'])
                for screen_name in ('sheet', 'recent', 'single', 'journal', 'card', 'compare'):
                    self.assertEqual(ui[screen_name]['fe'], excel['fe'], f'{key[1]} screen={screen_name} FE')
                if excel['fe'] is not None:
                    self.assertAlmostEqual(excel['consumed'], ui['storeConsumed'], places=4)
                else:
                    self.assertIsNone(excel['consumed'])
                    self.assertTrue(excel['reason'])

        # Точные контрольные точки из задания
        for g_corr in ('V04 Коррекция ручн.', 'V04 Коррекция авто'):
            ex = excel_rows[(DAY, g_corr)]
            self.assertEqual((ex['fe'], ex['fed'], ex['consumed'], ex['reason']), (1.35, 1500, 742.5, None))

        for g_unk in ('V04 Неизвестный ручн.', 'V04 Неизвестный авто'):
            ex = excel_rows[(DAY, g_unk)]
            self.assertIsNone(ex['fe'])
            self.assertIn('неизвестен', ex['reason'])

        ex_unconf = excel_rows[(DAY, 'V19 Оценка без подтв.')]
        self.assertIsNone(ex_unconf['fe'])
        self.assertIn('оценочный', ex_unconf['reason'])
        self.assertEqual(ui_rows[(DAY, 'V19 Оценка без подтв.')]['storeDmi1'], 8.8)

        ex_conf = excel_rows[(DAY, 'V19 Подтв. 1050')]
        self.assertEqual((ex_conf['fe'], ex_conf['fed'], ex_conf['consumed'], ex_conf['reason']), (2.72, 1050, 515.0, None))
        self.assertEqual(ui_rows[(DAY, 'V19 Подтв. 1050')]['storeDmi1'], 10.3)

        ex_out = excel_rows[(DAY, 'V19 Вне коридора')]
        self.assertIsNone(ex_out['fe'])
        self.assertIn('оценочный', ex_out['reason'])

    def test_v22_long_kepler_identifiers_rejected_before_truncation_and_warehouses_aligned(self):
        sandbox = self._sandbox('fe-2315-v22-')
        prefix = 'D' * 40
        raw_long_gid = dict(
            date='2026-12-29',
            items=[dict(groupId=prefix + s, keplerName=s, unloadCount=1, fedKg=1300) for s in ('A', 'B')],
        )
        with self.assertRaisesRegex(kepler.KeplerIncomplete, '40 символов'):
            kepler.build_kepler_day_data(raw_long_gid, {}, strict=True)

        js_gid = _run_bridge(dict(mode='kepler_day', raw=raw_long_gid, settings={}), sandbox)
        self.assertIsNone(js_gid['built'])
        self.assertIn('40 символов', js_gid['issue'])

        raw_long_pid = dict(
            date='2026-12-29',
            items=[dict(groupId='G' * 40, keplerName='A', unloadCount=1, fedKg=1300)],
            batches=[dict(processId='P' * 81, mixerName='M1', loadKg=1300, unloadedKg=1300, groupDeliveries=[])],
        )
        with self.assertRaisesRegex(kepler.KeplerIncomplete, '80 символов'):
            kepler.build_kepler_day_data(raw_long_pid, {}, strict=True)

        js_pid = _run_bridge(dict(mode='kepler_day', raw=raw_long_pid, settings={}), sandbox)
        self.assertIsNone(js_pid['built'])
        self.assertIn('80 символов', js_pid['issue'])

        # Пограничные допустимые длины 40 и 80 проходят одинаково на сервере и клиенте и сохраняются в БД
        raw_boundary = dict(
            date='2026-12-29',
            items=[dict(groupId='G' * 40, keplerName='A', unloadCount=1, fedKg=1300)],
            batches=[dict(
                processId='P' * 80, mixerName='M1', loadKg=1300, unloadedKg=1300,
                groupDeliveries=[dict(groupId='G' * 40, keplerName='A', rawKg=1300, effKg=1300)],
            )],
        )
        srv_ok = kepler.build_kepler_day_data(raw_boundary, {}, strict=True)
        js_ok = _run_bridge(dict(mode='kepler_day', raw=raw_boundary, settings={}), sandbox)['built']
        self.assertEqual(srv_ok, js_ok)
        self.assertEqual(js_ok['groups'][0]['gid'], 'G' * 40)
        self.assertEqual(js_ok['batches'][0]['pid'], 'P' * 80)
        pushed = db.push([dict(id='kp_2026-12-29', kind='kepler_day', data=js_ok)])
        self.assertEqual(len(pushed['saved']), 1)

        # Классификация складов согласована во всех трёх модулях: kepler.py, kepler_fe.py и core.js
        sample_names = [
            'ВР Склад', 'Сух 1 Склад', 'ВР-Склад', 'Склад1', 'Склад к/к',
            'Комбикорм', 'Зерно', 'Шрот', 'Премикс', 'Цех (премикс)', 'Комбикорм №2',
            'гр 2 ВР', 'Дойные 1', 'Сухостой', 'Секция 14-1', 'Зерносенаж', 'Тёлки 6-9',
        ]
        js_wh = _run_bridge(dict(mode='warehouse', names=sample_names), sandbox)
        for name in sample_names:
            py_kepler = bool(kepler._WAREHOUSE_RE.search(name))
            py_fe = kepler_fe._is_warehouse_name(name)
            self.assertEqual(py_kepler, py_fe, f'Python mismatch on {name!r}')
            self.assertEqual(py_kepler, js_wh[name], f'JS/Python mismatch on {name!r}')


if __name__ == '__main__':
    unittest.main()
