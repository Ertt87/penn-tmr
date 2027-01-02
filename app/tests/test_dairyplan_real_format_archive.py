"""Синтетический архив. DP_ARCHIVE_CHROME добавляет проверку журнала в Chromium."""
import datetime as dt
import os
import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_dairyplan_server as fixture
from test_dairyplan_server import AGENT, DAY, Fixture, at, batch, close, db, dp, event, rules

PAST = '2030-01-14'
GROUP_DAY = '2030-01-15'
LATE = '2030-01-16'


def archive_close(day, first, last, checked, kg, **extra):
    p = dict(date=day, schedule=1, session=2, start=at(first, day), end=at(last, day),
             checked=checked, total=kg, unit='kg', numMkTotal=9)
    return dict(p, **extra)


def archive_group(number, first, last, mass, **extra):
    p = dict(date=GROUP_DAY, group=number, mass=mass, unit='kg', count=4,
             first=at(first, GROUP_DAY) if first else None, last=at(last, GROUP_DAY) if last else None)
    return dict(p, **extra)


class TestArchive(Fixture):
    http = fixture.TestHttp.http
    start_server = fixture.TestHttp.start_server

    def setUp(self):
        super().setUp()
        self.setup_plan(staleSeconds=86400)

    def test_reimport_of_legacy_null_start_keeps_one_midnight_row(self):
        midnight = archive_close(DAY, '00:00', '01:15', at('01:25'), '127.25')
        legacy = dict(midnight, start=None, total='127250', unit='g')
        self.send(1, legacy, 'archive_mses')
        self.assertIsNone(dp.history(DAY)['sessions'][0]['start'])
        self.send(2, midnight, 'archive_mses')
        self.send(3, legacy, 'archive_mses')
        self.send(4, midnight, 'archive_mses')
        row, = dp.history(DAY)['sessions']
        self.assertEqual(row['start'], at('00:00'))
        self.assertNotIn('conflicting_closure', row['issues'])
        self.assertEqual(dp.history(DAY)['totalKg'], 127.25)
        self.assertEqual(self.sql("SELECT COUNT(*) FROM dp_event"), 4)
        self.send(5, dict(midnight, total='128'), 'archive_mses')
        self.assertTrue(all('conflicting_closure' in item['issues'] for item in dp.history(DAY)['sessions']))

    def test_protected_http_receipt_and_overlapping_inputs(self):
        from srv.http_api import Handler, Server

        self.port = self.start_server(Server(('127.0.0.1', 0), Handler))
        headers = {'Authorization': 'Bearer ' + AGENT}
        morning = archive_close(PAST, '05:00', '07:02', at('06:54', PAST), '502.05', numReattach=0)
        first = self.request(event(1, morning, 'archive_mses'))
        self.http('import', first, expected=403)
        self.http('import', first, dict(headers, Origin='http://127.0.0.1'), expected=403)
        self.http('import', dict(first, hash='0' * 64), headers, expected=422)
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_receipt'), 0)
        receipt = self.http('import', first, headers)
        self.assertEqual((receipt['seq'], receipt['hash'], receipt['result']), (1, first['hash'], 'archive_only'))
        self.assertEqual(self.http('import', first, headers), receipt)

        for seq, row in enumerate([
            archive_close(PAST, '13:25', '14:15', at('14:30', PAST), '442.12', numMkTotal=14),
            archive_close(PAST, '21:10', '22:20', at('22:51', PAST), '303.89', numMkTotal=3),
            dict(morning, total='502050', unit='g'),
            archive_close(GROUP_DAY, '05:00', '06:00', at('06:30', GROUP_DAY), '97'),
            archive_close(GROUP_DAY, '08:25', '09:50', at('23:27', LATE), '72.30', numMkTotal=12),
        ], 2):
            self.send(seq, row, 'archive_mses')
        for seq, row in enumerate([
            archive_group(4, '05:25', '05:50', '97'),
            archive_group(7, '08:35', '09:20', '50.1'),
            archive_group(8, '08:40', '09:38', '22.20', count=5),
            archive_group(8, '08:40', '09:38', '22200', unit='g', count=5),
            archive_group(9, '09:50', '09:15', '0.07', count=-4),
        ], 7):
            self.send(seq, row, 'archive_group')

        h = self.http('history?date=' + PAST)
        self.assertEqual(dp.status()['contiguousSeq'], 11)
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_receipt'), 11)
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_link'), 0)
        self.assertEqual([s['seq'] for s in h['sessions']], [1, 2, 3])
        self.assertEqual(h['totalKg'], 1248.06)
        self.assertEqual(h['sessions'][0]['checked'], at('06:54', PAST))
        self.assertEqual(h['sessions'][0]['end'], at('07:02', PAST))
        self.assertEqual(h['sessions'][0]['numMkTotal'], 9)
        self.assertEqual(h['sessions'][0]['numReattach'], 0)
        self.assertIn('check_before_end', h['sessions'][0]['issues'])
        self.assertIsNone(h['groups'])
        latest = h['latestGroups']
        self.assertEqual(latest['date'], GROUP_DAY)
        self.assertEqual([w['totalKg'] for w in latest['windows']], [97, 72.3])
        self.assertEqual([[r['group'] for r in w['rows']] for w in latest['windows']], [[4], [7, 8]])
        self.assertEqual(latest['windows'][1]['checked'], at('23:27', LATE))
        self.assertEqual(latest['windows'][1]['observation'], 'mass_matches')
        self.assertEqual(latest['unmatched'][0]['count'], -4)
        same_day = self.http('history?date=' + GROUP_DAY)
        self.assertIn('late_check', same_day['sessions'][1]['issues'])
        self.assertIsNone(same_day['latestGroups'])
        self.assertEqual(self.http('history?date=' + LATE)['latestGroups']['date'], GROUP_DAY)
        self.assertEqual(self.http('history?date=' + DAY + '&slot=am')['events'], [])
        self.assertEqual(self.http('days?from=' + PAST + '&to=' + DAY)['days'][0]['date'], DAY)
        db.init_db()
        self.assertEqual(self.http('history?date=' + PAST), h)
        chrome = os.environ.get('DP_ARCHIVE_CHROME')
        if chrome:
            runner = Path(__file__).with_name('dairyplan-real-archive.js')
            subprocess.run(['node', str(runner), chrome, str(self.port), str(self.root / 'chrome'), PAST],
                           check=True, timeout=45, env=dict(os.environ, TMR_QUIET='1'))

    def test_archive_stays_out_of_work_and_live_keeps_accepting(self):
        self.intake()
        self.pair()
        self.manage('heads', date=DAY, groupId='g1', heads=5, sameCoverage=True)
        self.live()
        current = self.row()
        status = dp.status()
        self.assertEqual(current['autoMilk'], 20)
        self.assertEqual(self.send(3, dict(close(), date=DAY), 'archive_mses')['result'], 'archive_only')
        with self.assertRaises(rules.Error):
            self.resolve(version=3)
        with self.assertRaisesRegex(rules.Error, 'Архивная строка'):
            self.send(4, batch(ref=3))
        with self.assertRaises(rules.Error):
            self.send(4, dict(close(), date=DAY, verified=True), 'archive_mses')
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_receipt'), 3)
        self.assertEqual(dp.status()['mode'], 'live')
        self.assertEqual(dp.status()['observedThrough'], status['observedThrough'])
        self.assertEqual(dp.status()['lastAccepted'], status['lastAccepted'])
        self.assertEqual(self.row(), current)

        next_day = '2030-01-18'
        self.clock.return_value += dt.timedelta(hours=12)
        self.heartbeat(3)
        self.clock.return_value += dt.timedelta(hours=12)
        self.heartbeat(3)
        self.send(4, close(start=at('06:05', next_day), end=at('06:40', next_day), checked=at('06:55', next_day)))
        rows = batch(ref=4)['rows']
        later_rows = [dict(r, first=r['first'].replace(DAY, next_day), last=r['last'].replace(DAY, next_day))
                      for r in rows]
        self.assertEqual(self.send(5, batch(ref=4, rows=later_rows))['result'], 'accepted')
        self.heartbeat(5)
        self.assertEqual(dp.status()['mode'], 'live')
        self.assertEqual([r['kg'] for r in dp.days(next_day, next_day)['days']], [100, 50])

    def test_incomplete_and_conflicting_source_rows(self):
        unknown_time = archive_close(PAST, '05:00', '06:00', at('06:30', PAST), '100', start=None, end=None)
        with self.assertRaises(rules.Error):
            self.send(1, dict(unknown_time, total='100.0001'), 'archive_mses')
        with self.assertRaises(rules.Error):
            self.send(1, dict(unknown_time, endClock='24:00', end=8), 'archive_mses')
        self.send(1, unknown_time, 'archive_mses')
        self.send(2, dict(unknown_time, total='103'), 'archive_mses')
        g = dp.history(PAST)
        self.assertEqual([r['kg'] for r in g['sessions']], [100, 103])
        self.assertIsNone(g['totalKg'])
        self.assertEqual(g['sessions'][0]['issues'], ['incomplete_time', 'conflicting_closure'])
        midnight = archive_close(GROUP_DAY, '22:00', '23:59', at('00:15', LATE), '100', end=at('00:00', LATE),
                                 endClock='24:00')
        self.send(3, midnight, 'archive_mses')
        self.assertEqual(dp.history(GROUP_DAY)['sessions'][0]['endClock'], '24:00')
        self.send(4, archive_group(1, '22:15', '23:30', '100'), 'archive_group')
        self.send(5, archive_group(1, '22:15', '23:30', '98'), 'archive_group')
        w = dp.history(GROUP_DAY)['groups']['windows'][0]
        self.assertEqual(w['observation'], 'conflicting_groups')
        self.assertIsNone(w['totalKg'])
        self.assertEqual([r['mass'] for r in w['rows']], ['100', '98'])


if __name__ == '__main__':
    unittest.main()
