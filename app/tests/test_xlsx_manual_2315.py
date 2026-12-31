"""Регрессии 2.3.15: строгая проверка fm/fe/веса в excel_io и pilot_xlsx, отказ приёмника и mixerSpecs.maxKg."""
from contextlib import closing
import datetime as dt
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
REPO = APP.parent
RECEIVER = REPO / 'tools' / 'dairyplan_pilot' / 'receiver.py'
sys.path[:0] = [str(APP), str(APP / 'vendor')]
with tempfile.TemporaryDirectory() as _dir:
    with patch.dict(os.environ, TMR_DATA_DIR=_dir, TMR_CONFIG_PATH=str(Path(_dir) / 'config.json')):
        import build_journal as bj
        from srv import db, excel_io, pilot_xlsx, state

DAY = '2030-02-10'
GROUP = 'Группа синтетическая'
FEED = 'Силос синтетический'


def _rec(rid, kind, **data):
    return dict(id=rid, kind=kind, data=data, author='Оператор')


class XlsxManualBase(unittest.TestCase):
    def setUp(self):
        self.base = Path(self.enterContext(tempfile.TemporaryDirectory(prefix='tmr-xlsx-manual-2315-')))
        self.enterContext(patch.object(tempfile, 'tempdir', str(self.base)))
        self.enterContext(patch('builtins.print'))
        self.use('source')

    def use(self, name):
        folder = self.base / name
        fresh = not folder.exists()
        self.enterContext(patch.multiple(state, DATA=str(folder), DB_PATH=str(folder / 'tmr.sqlite'), CONFIG={}))
        if fresh:
            db.init_db()
        return folder

    def dump(self):
        with db.db_tx() as con:
            return con.execute('SELECT id, rev, kind, data, deleted FROM rec ORDER BY id').fetchall()

    def backups_list(self):
        bdir = Path(state.DATA) / 'backup'
        return list(bdir.glob('tmr-preimport-*.sqlite')) if bdir.exists() else []

    def build_intake_book(self, name, *, fed=300, meta=None, extra_row=None):
        row = dict(date=dt.date.fromisoformat(DAY), group=GROUP, heads=10, dm=50, ref=10)
        if fed is not None:
            row['fed'] = fed
        if meta is not None:
            row['meta'] = meta if isinstance(meta, str) else json.dumps(meta, ensure_ascii=False, separators=(',', ':'))
        if extra_row:
            row.update(extra_row)
        src = dict(journal={}, intake={bj.I0: row}, manure={}, walk={}, dm={}, events=[],
                   groups=[GROUP], mixers=[], opers=[])
        book = self.base / name
        bj.build(str(book), False, src)
        return book


class FmValidationBothPaths(XlsxManualBase):
    def _assert_rejected_both(self, book, excel_pattern, pilot_pattern):
        # 1. Обычный путь (excel_io.import_book) в непустой и пустой БД: без записей и копий.
        self.use('excel-existing')
        db.push([_rec('keep', 'intake', date=DAY, group=GROUP, heads=10, fed=300, dm=50, ref=10)])
        before = self.dump()
        with self.assertRaisesRegex(state.HttpError, excel_pattern):
            excel_io.import_book(str(book), force=True)
        self.assertEqual(self.dump(), before)
        self.assertEqual(self.backups_list(), [])

        self.use('excel-empty')
        before_empty = self.dump()
        with self.assertRaisesRegex(state.HttpError, excel_pattern):
            excel_io.import_book(str(book))
        self.assertEqual(self.dump(), before_empty)
        self.assertEqual(self.backups_list(), [])

        # 2. Пилотный путь (pilot_xlsx.import_empty): без записей и копий.
        self.use('pilot-empty')
        before_pilot = self.dump()
        with self.assertRaisesRegex(ValueError, pilot_pattern):
            pilot_xlsx.import_empty(book)
        self.assertEqual(self.dump(), before_pilot)
        self.assertEqual(self.backups_list(), [])

    def test_malformed_fm_types_and_values_rejected_before_db_and_backup(self):
        bad_values = [
            ('str-zero', '0'),
            ('str-one', '1'),
            ('bool-true', True),
            ('bool-false', False),
            ('int-zero', 0),
            ('int-two', 2),
            ('float-one', 1.0),
            ('none', None),
            ('list', [1]),
        ]
        for label, val in bad_values:
            with self.subTest(label=label, val=val):
                book = self.build_intake_book(f'bad-fm-{label}.xlsx', fed=300, meta={'eh': 10, 'ef': 300, 'fm': val})
                self._assert_rejected_both(book, r'Потребление.*строка 4.*fm', r'строке 4')

    def test_duplicate_or_corrupt_meta_json_rejected_before_db_and_backup(self):
        for label, raw in (
            ('dup-fm', '{"eh":10,"ef":300,"fm":1,"fm":"0"}'),
            ('broken-json', '{"eh":10,"ef":300,"fm":1'),
            ('array-json', '[1,2]'),
        ):
            with self.subTest(label=label):
                book = self.build_intake_book(f'corrupt-{label}.xlsx', fed=300, meta=raw)
                self._assert_rejected_both(book, r'Потребление.*строка 4.*служебные поля', r'строке 4')

    def test_fm_combined_with_fe_or_fen_rejected_in_both_paths(self):
        combos = [
            ('fm-fe-1', {'eh': 10, 'ef': 300, 'fm': 1, 'fe': 1}, 300),
            ('fm-fe-0', {'eh': 10, 'ef': 300, 'fm': 1, 'fe': 0}, 300),
            ('fm-fe-str0', {'eh': 10, 'ef': 300, 'fm': 1, 'fe': '0'}, 300),
            ('fm-fe-1-changed-fed', {'eh': 10, 'ef': 300, 'fm': 1, 'fe': 1}, 350),
            ('fm-fen', {'eh': 10, 'ef': 300, 'fm': 1, 'fen': 'оценка'}, 300),
        ]
        for label, meta, fed in combos:
            with self.subTest(label=label):
                book = self.build_intake_book(f'conflict-{label}.xlsx', fed=fed, meta=meta)
                self._assert_rejected_both(book, r'Потребление.*строка 4.*(fm|оценк)', r'строке 4')

    def test_malformed_fe_rejected_in_both_paths(self):
        for label, val in (('str-zero', '0'), ('bool-true', True), ('int-zero', 0)):
            with self.subTest(label=label):
                book = self.build_intake_book(f'bad-fe-{label}.xlsx', fed=300, meta={'eh': 10, 'ef': 300, 'fe': val})
                self._assert_rejected_both(book, r'Потребление.*строка 4.*fe', r'строке 4')

    def test_fm_weight_mismatch_and_missing_weight_rejected_in_both_paths(self):
        cases = [
            ('fed-mismatch', 350, {'eh': 10, 'ef': 300, 'fm': 1}),
            ('fed-outside-tol', 300.1, {'eh': 10, 'ef': 300, 'fm': 1}),
            ('missing-ef', 300, {'eh': 10, 'fm': 1}),
            ('bad-ef-str', 300, {'eh': 10, 'ef': '300', 'fm': 1}),
            ('bad-ef-zero', 300, {'eh': 10, 'ef': 0, 'fm': 1}),
            ('missing-fed-with-ef', None, {'eh': 10, 'ef': 300, 'fm': 1}),
            ('missing-fed-no-ef', None, {'eh': 10, 'fm': 1}),
        ]
        for label, fed, meta in cases:
            with self.subTest(label=label):
                book = self.build_intake_book(f'weight-{label}.xlsx', fed=fed, meta=meta)
                self._assert_rejected_both(book, r'Потребление.*строка 4.*масс', r'строке 4')

    def test_pilot_rejects_edited_weight_without_fm_no_trust_escalation(self):
        for label, meta in (
            ('plain-edited', {'eh': 10, 'ef': 300}),
            ('estimated-edited', {'eh': 10, 'ef': 300, 'fe': 1}),
        ):
            with self.subTest(label=label):
                book = self.build_intake_book(f'pilot-edited-{label}.xlsx', fed=350, meta=meta)
                self.use(f'pilot-{label}')
                before = self.dump()
                with self.assertRaisesRegex(ValueError, r'Масса раздачи не совпадает.*строке 4'):
                    pilot_xlsx.import_empty(book)
                self.assertEqual(self.dump(), before)
                self.assertEqual(self.backups_list(), [])

    def test_export_never_emits_orphan_fm_without_positive_fed(self):
        db.push([_rec('r-nofed', 'intake', date=DAY, group=GROUP, heads=10, fedManual=True)])
        src = excel_io.export_source({'sections': ['intake']})
        meta = json.loads(src['intake'][bj.I0].get('meta', '{}'))
        self.assertNotIn('fm', meta)


class PositiveScenarios(XlsxManualBase):
    def test_legacy_books_without_fm_keep_plain_unconfirmed_weight(self):
        # Старая книга без meta вообще (обычный импорт) и книга 2.3.7 с eh/ef без fm (оба пути).
        no_meta = self.build_intake_book('legacy-nometa.xlsx', fed=300, meta=None)
        self.use('legacy-excel-nometa')
        excel_io.import_book(str(no_meta))
        rec = db.all_records('intake')[0]['data']
        self.assertEqual(rec['fed'], 300)
        self.assertNotIn('fedManual', rec)
        self.assertNotIn('fedEstimated', rec)

        v237 = self.build_intake_book('legacy-237.xlsx', fed=300, meta={'eh': 10, 'ef': 300})
        for mode in ('excel', 'pilot'):
            with self.subTest(mode=mode):
                self.use('legacy-237-' + mode)
                if mode == 'excel':
                    excel_io.import_book(str(v237))
                else:
                    pilot_xlsx.import_empty(v237)
                rec = db.all_records('intake')[0]['data']
                self.assertEqual(rec['fed'], 300)
                self.assertNotIn('fedManual', rec)
                self.assertNotIn('fedEstimated', rec)

    def test_manual_estimated_roundtrip_and_two_dm_per_day(self):
        db.push([
            _rec('settings', 'settings', groups=[GROUP, 'Группа 2']),
            _rec('i-manual', 'intake', date=DAY, group=GROUP, heads=10, fed=300.05, dm=50, ref=10,
                 fedManual=True, milk=24.5),
            _rec('i-est', 'intake', date=DAY, group='Группа 2', heads=12, fed=420, dm=48, ref=15,
                 fedEstimated=True, fedEstimatedNote='по загрузке'),
            _rec('dm-am', 'dm', date=DAY, feed=FEED, crop='Кукурузный силос', storage='bunker',
                 method='direct', dm=40),
            _rec('dm-pm', 'dm', date=DAY, feed=FEED, crop='Кукурузный силос', storage='bunker',
                 method='direct', dm=46),
        ])
        book = self.base / 'roundtrip.xlsx'
        book.write_bytes(excel_io.export_xlsx())

        with closing(openpyxl.load_workbook(book, read_only=True)) as wb:
            ws = wb[bj.SH_P]
            metas = {ws.cell(r, 2).value: json.loads(ws.cell(r, bj.PI['meta'] + 1).value) for r in (4, 5)}
        self.assertEqual(metas[GROUP].get('fm'), 1)
        self.assertNotIn('fe', metas[GROUP])
        self.assertEqual(metas['Группа 2'].get('fe'), 1)
        self.assertNotIn('fm', metas['Группа 2'])

        # Повторный импорт в источник идемпотентен.
        before = self.dump()
        excel_io.import_book(str(book), force=True)
        self.assertEqual(self.dump(), before)

        # Импорт в пустую БД обоими путями.
        for mode in ('excel', 'pilot'):
            with self.subTest(mode=mode):
                self.use('rt-' + mode)
                if mode == 'excel':
                    excel_io.import_book(str(book))
                else:
                    pilot_xlsx.import_empty(book)
                intakes = {r['data']['group']: r['data'] for r in db.all_records('intake')}
                self.assertIs(intakes[GROUP].get('fedManual'), True)
                self.assertNotIn('fedEstimated', intakes[GROUP])
                self.assertEqual(intakes[GROUP].get('milk'), 24.5)
                self.assertIs(intakes['Группа 2'].get('fedEstimated'), True)
                self.assertNotIn('fedManual', intakes['Группа 2'])
                self.assertEqual(sorted(r['data']['dm'] for r in db.all_records('dm')), [40, 46])

    def test_mlk_clear_protection_intact(self):
        self.use('mlk-clear')
        db.push([_rec('i1', 'intake', date=DAY, group=GROUP, heads=10, fed=300, dm=50, ref=10, milk=28)])

        # Некорректный mlkClear не очищает надой в обычном пути и отклоняется в пилотном.
        for label, meta in (
            ('str1', {'eh': 10, 'ef': 300, 'mlkClear': '1'}),
            ('bool', {'eh': 10, 'ef': 300, 'mlkClear': True}),
        ):
            book = self.build_intake_book(f'mlk-{label}.xlsx', fed=300, meta=meta)
            excel_io.import_book(str(book), force=True)
            self.assertEqual(db.all_records('intake')[0]['data'].get('milk'), 28)
            self.use(f'pilot-mlk-{label}')
            with self.assertRaisesRegex(ValueError, r'очистки ручного надоя'):
                pilot_xlsx.import_empty(book)
            self.use('mlk-clear')

        # Противоречие mlk + mlkClear: 1 отклоняется до записи и копий в обоих путях.
        conflict = self.build_intake_book('mlk-conflict.xlsx', fed=300, meta={'eh': 10, 'ef': 300, 'mlk': 22, 'mlkClear': 1})
        before = self.dump()
        backups_before = self.backups_list()
        with self.assertRaisesRegex(state.HttpError, r'Противоречивый ручной надой'):
            excel_io.import_book(str(conflict), force=True)
        self.assertEqual(self.dump(), before)
        self.assertEqual(self.backups_list(), backups_before)

        # Явный целочисленный mlkClear: 1 очищает надой.
        clear = self.build_intake_book('mlk-clear-ok.xlsx', fed=300, meta={'eh': 10, 'ef': 300, 'mlkClear': 1})
        excel_io.import_book(str(clear), force=True)
        self.assertNotIn('milk', db.all_records('intake')[0]['data'])


class PilotReceiverCliAndMixerSpecs(XlsxManualBase):
    def _run_receiver(self, *args, expected_code):
        env = dict(
            os.environ,
            PYTHONPATH=os.pathsep.join([str(APP), str(APP / 'vendor'), str(REPO)]),
            TEMP=str(self.base),
            TMP=str(self.base),
            TMR_DATA_DIR=str(self.base / 'forbidden'),
            TMR_CONFIG_PATH=str(self.base / 'unused.json'),
        )
        run = subprocess.run(
            [sys.executable, str(RECEIVER), *args],
            cwd=self.base,
            env=env,
            capture_output=True,
            text=True,
            encoding='utf-8',
            timeout=60,
        )
        out = run.stdout + run.stderr
        self.assertEqual(run.returncode, expected_code, out)
        self.assertNotIn('Traceback', out)
        return out

    def test_receiver_handles_indistinguishable_legacy_twins_without_traceback(self):
        profile = self.base / 'pilot-profile-twins'
        self._run_receiver('admin', 'init', str(profile), expected_code=0)

        # Старая книга без _TMR_Keys с двумя одинаковыми неразличимыми замерами СВ за день.
        dm_row = dict(date=dt.date.fromisoformat(DAY), feed=FEED, crop='Кукурузный силос',
                      storage='Траншея / курган', method='Готовый %', direct_dm=40)
        dm_book = self.base / 'legacy-identical-dm.xlsx'
        bj.build(str(dm_book), False, dict(
            journal={}, intake={}, manure={}, walk={}, events=[],
            dm={bj.DM0: dm_row, bj.DM0 + 1: dict(dm_row)},
            groups=[GROUP], mixers=[], opers=[],
        ))
        out = self._run_receiver('--import', str(dm_book), '--profile', str(profile), expected_code=1)
        self.assertIn('СВ кормов', out)
        self.assertIn('строки 4, 5', out)
        self.assertIn('без устойчивого ключа', out)
        self.assertFalse((profile / 'data' / 'tmr.sqlite').exists())
        self.assertFalse((profile / 'data' / 'backup').exists())

        # Аналогично для malformed fm="0" через CLI приёмника: чистый отказ без трассировки.
        bad_fm = self.build_intake_book('receiver-bad-fm.xlsx', fed=300, meta={'eh': 10, 'ef': 300, 'fm': '0'})
        out_fm = self._run_receiver('--import', str(bad_fm), '--profile', str(profile), expected_code=1)
        self.assertIn('fm', out_fm)
        self.assertFalse((profile / 'data' / 'tmr.sqlite').exists())
        self.assertFalse((profile / 'data' / 'backup').exists())

    def test_mixer_specs_maxkg_preserved_in_empty_db_without_breaking_pilot_or_legacy(self):
        db.push([
            _rec('settings', 'settings',
                 groups=[GROUP],
                 mixers=['Миксер 18', 'Миксер без м3', 'Миксер дробный'],
                 opers=['Иванов'],
                 mixerSpecs={
                     'Миксер 18': {'volumeM3': 18.0, 'maxKg': 6000},
                     'Миксер без м3': {'maxKg': 12000},
                     'Миксер дробный': {'volumeM3': 14.5, 'maxKg': 5250.5},
                 }),
            _rec('i1', 'intake', date=DAY, group=GROUP, heads=10, fed=300, dm=50, ref=10),
        ])
        book = self.base / 'mixer-specs.xlsx'
        book.write_bytes(excel_io.export_xlsx())

        # Обычный импорт в пустую БД сохраняет и volumeM3, и maxKg (включая миксер только с maxKg).
        self.use('empty-excel-specs')
        excel_io.import_book(str(book))
        st_excel = db.all_records('settings')[0]['data']
        self.assertEqual(st_excel.get('mixerSpecs'), {
            'Миксер 18': {'volumeM3': 18.0, 'maxKg': 6000},
            'Миксер без м3': {'maxKg': 12000},
            'Миксер дробный': {'volumeM3': 14.5, 'maxKg': 5250.5},
        })

        # Пилотный импорт читает эту же книгу без ошибок и не расширяет доверие: только groups/mixers/opers.
        self.use('empty-pilot-specs')
        pilot_xlsx.import_empty(book)
        st_pilot = db.all_records('settings')[0]['data']
        self.assertEqual(st_pilot, {
            'groups': [GROUP],
            'mixers': ['Миксер 18', 'Миксер без м3', 'Миксер дробный'],
            'opers': ['Иванов'],
        })
        self.assertNotIn('mixerSpecs', st_pilot)

        # Старая книга без _TMR_MixerSpecs по-прежнему загружается и переносит volumeM3.
        self.use('source')
        legacy_src = excel_io.export_source()
        legacy_src.pop('mixer_max_kg', None)
        legacy_book = self.base / 'legacy-no-maxkg.xlsx'
        bj.build(str(legacy_book), False, legacy_src)
        self.use('empty-legacy-specs')
        excel_io.import_book(str(legacy_book))
        st_legacy = db.all_records('settings')[0]['data']
        self.assertEqual(st_legacy.get('mixerSpecs'), {
            'Миксер 18': {'volumeM3': 18.0},
            'Миксер дробный': {'volumeM3': 14.5},
        })

        # Повреждённый _TMR_MixerSpecs (удалённый лист при оставшейся метке) отклоняется до записи и копий.
        wb = openpyxl.load_workbook(book)
        del wb[excel_io.MIXER_SPECS_SHEET]
        broken = self.base / 'broken-mixer-specs.xlsx'
        wb.save(broken)
        self.use('empty-broken-specs')
        before = self.dump()
        with self.assertRaisesRegex(state.HttpError, r'_TMR_MixerSpecs'):
            excel_io.import_book(str(broken))
        self.assertEqual(self.dump(), before)
        self.assertEqual(self.backups_list(), [])

    def test_dairyplan_archive_only_status_translated_to_russian(self):
        label = excel_io.DAIRYPLAN_STATUS.get('archive_only')
        self.assertIsInstance(label, str)
        self.assertIn('архив', label.lower())
        current = dict(
            mode='shadow', fresh=True, paused=False, reason=None, historyUnavailable=False,
            configs=[dict(version=1, slots=[dict(id='am', start='06:00', end='07:00')])],
        )
        projected = [dict(
            date=DAY, group=GROUP, groupNum=1, configVersion=1, complete=False,
            kg=None, accepted=0, expected=1, reason='archive_only', heads=None,
            manualMilk=None, autoMilk=None,
            sessions=[dict(slot='am', status='overdue', reason='archive_only',
                           start=None, end=None, checked=None, kg=None)],
        )]
        rows = excel_io._dairyplan_rows({}, (current, projected, DAY), {'intake': [], 'kepler_day': []})
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0][16], label)
        self.assertEqual(rows[1][15], 'Просрочен')
        self.assertEqual(rows[1][16], label)
        self.assertNotIn('archive_only', (rows[0][16], rows[1][16]))


if __name__ == '__main__':
    unittest.main()
