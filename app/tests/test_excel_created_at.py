"""Перенос времени. Для полного цикла задайте TMR_TEST_PILOT_EXE, как в test_pilot_xlsx."""
from contextlib import closing
import datetime as dt
import http.client
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import urlencode
import zipfile

APP = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(APP), str(APP / 'vendor'), str(APP / 'tests')]
import test_pilot_xlsx as d5
with tempfile.TemporaryDirectory() as temp:
    with patch.dict(os.environ, TMR_DATA_DIR=temp, TMR_CONFIG_PATH=str(Path(temp) / 'config.json')):
        import build_journal as bj
        from srv import excel_io, state, xlsx_times


DAY = '2026-12-26'
STAMP = '2026-12-27T00:23:54.987+07:00'


def sample(n):
    return dict(type='fresh', w=[n, 200, 150, 100])


def journal(n):
    return dict(date=dt.date.fromisoformat(DAY), group='А', type=bj.T_TMR,
                g19=n, g8=200, g4=150, gpan=100)


class TimeFields(unittest.TestCase):
    def test_optional_creation_fields_do_not_become_import_times(self):
        day = dt.date.fromisoformat(DAY)
        src = dict(journal={}, intake={4: dict(date=day, group='А', heads=10, fed=440, meta='{"mlk":22}')},
                   manure={4: dict(date=day, group='А', top=1, mid=3, bot=10)},
                   dm={4: dict(date=day, feed='Корм', direct_dm=41)},
                   walk={4: dict(date=day, group='А', chewing=5, resting=4)},
                   events=[dict(date=day, title='Опыт', type='pit_layer')])
        stamps = dict(intake=DAY+'T08:30', manure=DAY+'T14:02:38.000123-03:30',
                      dm=DAY+'T07:01:32', walk=STAMP, event=DAY+'T17:21:00.000Z')
        for kind, stamp in stamps.items():
            row = src['events'][0] if kind == 'event' else src[kind][4]
            row['createdAt'] = stamp
        lines = xlsx_times.export_rows(src)
        for section in ('intake', 'manure', 'dm', 'walk'):
            del src[section][4]['createdAt']
        del src['events'][0]['createdAt']
        xlsx_times._attach(src, lines)
        records = excel_io.book_records(src)
        self.assertEqual({r['kind']: r['data']['createdAt'] for r in records}, stamps)
        self.assertTrue(all(r['updatedAt'] != r['data']['createdAt'] for r in records))
        self.assertEqual(next(r['data']['milk'] for r in records if r['kind'] == 'intake'), 22)

    def test_legacy_and_real_midnight(self):
        src = dict(journal={4: journal(65), 5: journal(66)}, intake={})
        first, = excel_io.book_records(src)
        self.assertNotIn('createdAt', first['data'])
        self.assertEqual(len(first['data']['samples']), 2)
        first['data']['createdAt'] = DAY + 'T00:00:00'
        again, = excel_io.book_records(src, [first])
        self.assertEqual(again['data'], first['data'])

    def test_distinct_sessions_with_equal_or_unknown_times_and_repeat(self):
        rows = {4 + i: dict(journal(65 + i), _session=i + 1) for i in range(4)}
        for i in (6, 7):
            rows[i]['createdAt'] = STAMP
        src = dict(journal=rows, intake={})
        first = excel_io.book_records(src)
        self.assertEqual(len({r['id'] for r in first}), 4)
        second = excel_io.book_records(src, first)
        self.assertEqual([(r['id'], r['data']) for r in first], [(r['id'], r['data']) for r in second])

    def test_invalid_dates_offsets_formulas_and_unexpected_fields(self):
        for stamp in ('2026-02-29T09:00Z', DAY+'T00:66:00', STAMP[:-6]+'+24:00',
                      STAMP[:-6]+'-07:61', '=NOW()', True, {'autoMilk': 97}):
            with self.subTest(stamp=stamp), self.assertRaises(state.HttpError):
                xlsx_times.copy_created(dict(createdAt=stamp), {})
        src = dict(journal={4: dict(journal(65), _session=1, createdAt=STAMP),
                            5: dict(journal(66), _session=2, createdAt=STAMP)})
        a, b = xlsx_times.export_rows(src)
        for lines in ([a], [b, a], [a, a], [a, b, b], [a + ('autoMilk',), b],
                      [a[:4] + ('=NOW()', a[-1]), b], [a[:4] + (None, a[-1]), b]):
            with self.subTest(lines=lines), self.assertRaises(ValueError):
                xlsx_times._attach(dict(journal={4: journal(65), 5: journal(66)}), lines)
        with self.assertRaises(ValueError):
            xlsx_times._attach(dict(journal={4: journal(66), 5: journal(65)}), [a, b])


@unittest.skipUnless(os.environ.get('TMR_TEST_PILOT_EXE'), 'Нужна временная сборка TMR_TEST_PILOT_EXE')
class ReceiverTime(unittest.TestCase):
    setUp = d5.PilotExcelExe.setUp
    cli = d5.PilotExcelExe.cli
    serve = d5.PilotExcelExe.serve
    api = d5.PilotExcelExe.api

    def test_filtered_export_import_conflict_and_restore(self):
        import openpyxl
        source, target, book = (self.base / name for name in ('Источник', 'Цель', 'Книга.xlsx'))
        base = dict(group='А', date=DAY)
        times = [STAMP, '2026-12-26T00:00:00', '2026-12-25T23:59:59.123456-04:30', STAMP]
        sessions = [dict(base, loadNo=1, kind='TMR', createdAt=t, samples=[sample(65+i)])
                    for i, t in enumerate(times)]
        sessions[0]['samples'].append(dict(sample(70), type='ref', hours=7))
        milk = dict(base, heads=12, fed=300, dm=40, ref=0, milk=22, headsManual=True, headsSource='manual')
        excluded = '2026-12-24T18:32:41Z'
        data = [('settings', dict(groups=['А', 'Б'])), *(('session', s) for s in sessions),
                ('intake', milk), ('walk', dict(base, chewing=15, resting=7, createdAt=DAY+'T01:02:03.001Z')),
                ('session', dict(sessions[0], group='Б', createdAt=excluded)),
                ('session', dict(sessions[0], date='2026-12-27', createdAt=excluded)),
                ('manure', dict(base, w=[1, 2, 3], createdAt=excluded))]
        records = [dict(kind=k, id=k+str(i) if i else 'settings', data=d, updatedAt=excluded)
                   for i, (k, d) in enumerate(data)]
        self.cli('admin', 'init', source)
        self.cli('admin', 'init', target)
        with self.serve(source) as version:
            self.api('push', dict(client=version, records=records))
            original = self.api('sync?since=0')
            query = urlencode({'from': DAY, 'to': DAY, 'sections': 'tmr,intake,walk', 'filterGroups': 1, 'g': 'А'})
            with closing(http.client.HTTPConnection('127.0.0.1', self.port, timeout=120)) as conn:
                conn.request('GET', '/api/export.xlsx?' + query)
                response = conn.getresponse()
                self.assertEqual(response.status, 200)
                book.write_bytes(response.read())
            self.assertEqual(original, self.api('sync?since=0'))

        with closing(openpyxl.load_workbook(book, read_only=True)) as wb:
            self.assertEqual(wb['_TMR_Time'].sheet_state, 'veryHidden')
            rows = list(wb['_TMR_Time'].values)[1:]
            self.assertEqual([r[0] for r in rows], ['journal'] * 5 + ['intake', 'walk'])
            self.assertCountEqual([r[4] for r in rows[:5]], times + [STAMP])
            self.assertEqual(wb['Журнал']['A4'].value, dt.datetime(2026, 12, 26))
            self.assertEqual(wb['Журнал']['J4'].data_type, 'f')
        with zipfile.ZipFile(book) as z:
            self.assertIsNone(z.testzip())
            self.assertFalse(any(excluded.encode() in z.read(n) for n in z.namelist()))
            damaged = self.base / 'Изменённая.xlsx'
            with zipfile.ZipFile(damaged, 'w', zipfile.ZIP_DEFLATED) as out:
                for name in z.namelist():
                    raw = z.read(name)
                    if name == 'xl/worksheets/sheet2.xml':
                        self.assertIn(b'<v>200</v>', raw)
                        raw = raw.replace(b'<v>200</v>', b'<v>201</v>', 1)
                    out.writestr(name, raw)
        self.assertIn('связь времени', self.cli('--import', damaged, '--profile', target, code=1))
        self.assertFalse(list((target / 'data/backup').glob('tmr-preimport-*')))
        # Соседний отчёт даже с числом в колонке автоматического надоя не даёт права записи.
        report = [(DAY, 'А', 1, 1, 'live', 'Сутки', *([None] * 12), None, 91, 91, 'DairyPlan')]
        book.write_bytes(excel_io._with_dairyplan_sheet(book, report))
        self.assertIn('tmr-preimport-', self.cli('--import', book, '--profile', target))
        with self.serve(target):
            first = self.api('sync?since=0')
            self.assertNotEqual(first['dbId'], original['dbId'])
            saved = first['records']
            self.assertCountEqual([r['kind'] for r in saved], ['session'] * 4 + ['walk', 'settings', 'intake'])
            def signature(d):
                return d['date'], d['group'], d['createdAt'], [s['w'] for s in d['samples']]
            self.assertCountEqual([signature(r['data']) for r in saved if r['kind'] == 'session'],
                                  [signature(d) for d in sessions])
            self.assertTrue(all(r['author'] == 'импорт из Excel' and r['updatedAt'] != excluded for r in saved))
            self.assertEqual(next(r['data']['groups'] for r in saved if r['kind'] == 'settings'), ['А'])
            walk = next(r['data'] for r in saved if r['kind'] == 'walk')
            self.assertEqual((walk['chewing'], walk['resting'], walk['createdAt']), (15, 7, DAY+'T01:02:03.001Z'))
            intake = next(r for r in saved if r['kind'] == 'intake')
            self.assertEqual(intake['data'], milk)
            dp = self.api('dairyplan/state')
            self.assertEqual((dp['mode'], dp['highSeq'], dp['allowLive'], dp['configs']), ('off', 0, False, []))
        self.assertIn('уже загружены', self.cli('--import', book, '--profile', target))
        backup, = (target / 'data/backup').glob('tmr-preimport-*.sqlite')
        with self.serve(target) as version:
            self.assertEqual(self.api('sync?since=0'), first)
            self.api('push', dict(client=version, records=[dict(intake, data=dict(milk, milk=33))]))
            edited = self.api('sync?since=0')
            self.assertEqual(next(r['data']['milk'] for r in edited['records'] if r['kind'] == 'intake'), 33)
        self.cli('--import', book, '--profile', target, code=1)
        with self.serve(target):
            self.assertEqual(self.api('sync?since=0'), edited)
            self.api('backup/restore', dict(name=backup.name))
            self.assertEqual(self.api('sync?since=0')['records'], [])
            recovery, = (target / 'data/backup').glob('tmr-prerestore-*.sqlite')
            self.api('backup/restore', dict(name=recovery.name))
            self.assertEqual(self.api('sync?since=0')['records'], edited['records'])


if __name__ == '__main__':
    unittest.main()
