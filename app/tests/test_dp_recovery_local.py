"""Временные базы и файлы, транспорт без сокетов, имитация Windows DPAPI и согласия."""
from contextlib import closing
from datetime import timedelta
import errno
import json
import os
from pathlib import Path
import sqlite3
import sys
import threading
import time
import unittest
from unittest.mock import patch

sys.path[:0] = [str(Path(__file__).resolve().parents[2]), str(Path(__file__).resolve().parent)]
from test_dairyplan_server import DAY, NOW, Fixture, backups, db, dp, rules, state
from srv import dairyplan_local_agent as local, dairyplan_quick as quick, dairyplan_store as store
from dairyplan_agent import archive
from dairyplan_agent.__main__ import cycle, run_background
from dairyplan_agent.journal import Journal
from dairyplan_agent.transport import deliver


def frame(day=DAY, schedule=1, hour='06'):
    d = day.replace('-', '')
    return (f'BEGIN\t{d}\t{hour}:56\r\n'
            f'G\t1\t100,00\t5\t{d}\t{hour}:10\t{hour}:35\tKg\r\n'
            f'S\t{d}\t{hour}:55\t{d}\t{hour}:05\t{hour}:40\t{schedule}\t2\t100,00\t5\t0\tKg\r\n'
            'ROWS\t1\t1\r\n$\r\n').encode()


class InProcess:
    def __init__(self, lose=None):
        self.lose = lose

    def post(self, op, data):
        reply = dp.post(op, data)
        if op == 'import' and reply['seq'] == self.lose:
            return None, None
        return 200, reply

    def get(self, op, params):
        return 200, dp.pending_run(params)


class LocalRecovery(Fixture):
    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, TMR_DATA_DIR=str(self.root),
                                     TMR_CONFIG_PATH=str(self.root / 'config.json')))
        self.enterContext(patch.object(state, 'CONFIG_ERROR', None))
        self.enterContext(patch.object(backups, '_mirror_backup_to_external'))
        self.enterContext(patch.object(quick.Session, '_monitor'))
        self.enterContext(patch.object(local.Receiver, 'request', side_effect=AssertionError('offline')))
        self.background = self.enterContext(patch.object(local, 'run_background', side_effect=self.idle))
        self.prompt = self.enterContext(patch.object(quick.desktop, 'prompt', return_value=''))
        vault = {}

        def protect(data, *, decrypt=False):
            if decrypt:
                return vault[data]
            key = os.urandom(16)
            vault[key] = data
            return key

        self.enterContext(patch.object(quick.desktop, 'protect', side_effect=protect))
        self.path = self.root / 'Combined.tsv'
        self.path.write_bytes(frame())
        self.restart()
        db.push([dict(id='settings', kind='settings', data=dict(groups=['A'], groupKeys={'A': 'new:1'}))])
        self.config = {'from': DAY, 'offset': '+07:00', 'dayStart': '04:00', 'schedule': 1,
                       'slots': [dict(id='am', start='06:00', end='07:00')],
                       'mappings': [dict(group=1, name='A')]}

    @staticmethod
    def idle(*args, stop):
        while not stop.wait(.02):
            pass

    def restart(self):
        if hasattr(self, 'session'):
            self.session.close()
        state.CONFIG.clear()
        self.session = quick.Session(12345, threading.Event())
        self.addCleanup(self.session.close)
        self.session.startup()

    def info(self):
        return self.session.request('info', {})

    def wait(self, status='running'):
        until = time.monotonic() + 6
        while time.monotonic() < until:
            info = self.info()
            if info['agentState'] == status:
                return info
            time.sleep(.01)
        self.fail('Состояние агента: ' + self.info()['agentState'])

    def setup(self, **kw):
        body = dict(self.binding, expectedRev=dp.status()['rev'], author='A', confirm=True,
                    combinedPath=str(self.path), config=self.config)
        return self.session.request('setup', dict(body, **kw))

    def manage_local(self, op, **kw):
        self.bind()
        return self.session.request('key', dict(operation=op, body=self.command(**kw)))

    def reconcile(self, **kw):
        status = dp.status()
        fields = dict(highSeq=status['highSeq'], archiveHash=status['archiveHash'], confirmedBy='B')
        return self.manage_local('reconcile', **dict(fields, **kw))

    def backup(self):
        return Path(backups.backup_db('tmr-manual', True)).name

    def restore(self, name):
        backups.restore_backup_file(name)
        self.bind()
        self.assertTrue(dp.status()['paused'])
        self.assertFalse(self.info()['running'])

    def journal(self):
        self.wait()
        return closing(Journal(self.session.worker.settings, existing=True))

    def test_prefix_lost_receipt_unseen_tail_and_restart(self):
        self.setup(archiveDate=DAY)
        with self.journal() as j:
            path = j.settings.journal
            self.assertIsNone(archive.poll(j))
            self.assertIsNotNone(deliver(j, InProcess(lose=2)))
            self.assertEqual((j.high(), j.acknowledged()), (2, 1))
            name = self.backup()
            self.path.write_bytes(frame().replace(b'100,00', b'101,00'))
            self.assertIsNone(archive.poll(j))
            self.assertEqual(j.high(), 4)
            cursor = tuple(j.db.execute('SELECT * FROM cursors').fetchone())
        self.restore(name)
        self.restart()
        self.reconcile()
        self.assertFalse(dp.status()['paused'])
        self.assertEqual(quick._read_profile()['epoch'], self.binding['expectedEpoch'])
        with self.journal() as j:
            self.assertEqual((j.settings.journal, j.get('delivery'), j.waiting()['seq']), (path, 2, 1))
            self.assertEqual(tuple(j.db.execute('SELECT * FROM cursors').fetchone()), cursor)
            self.assertIsNone(deliver(j, InProcess()))
            self.assertEqual((j.high(), j.acknowledged()), (4, 4))
            self.assertEqual(j.db.execute('SELECT COUNT(*) FROM receipts').fetchone()[0], 5)
        self.assertEqual((self.sql('SELECT COUNT(*) FROM dp_event'), self.sql('SELECT COUNT(*) FROM dp_receipt')), (4, 6))
        self.restart()
        with self.journal() as j:
            self.assertEqual((j.settings.journal, j.get('delivery'), j.waiting()), (path, 2, None))

    def test_server_high_is_announced_before_any_receipt(self):
        self.setup(archiveDate=DAY)
        with self.journal() as j:
            archive.poll(j)
            dp.post('heartbeat', dict(self.binding, **j.settings.identity, highSeq=j.high(), observedThrough=None))
        self.restore(self.backup())
        self.assertEqual(dp.status()['contiguousSeq'], 0)
        self.reconcile()
        with self.journal() as j:
            self.assertIsNone(deliver(j, InProcess()))
        self.assertEqual(dp.status()['contiguousSeq'], 2)

    def test_real_background_replays_legacy_directory_and_receipts(self):
        def loop(journal, receiver, log, stop):
            return run_background(journal, InProcess(), log, stop=stop)

        self.background.side_effect = loop
        self.setup(archiveDate=DAY)
        for expected in (2, 4):
            if expected == 4:
                self.session.close()
                profile = quick._read_profile()
                quick._replace_profile(profile, {k: v for k, v in profile.items() if k != 'journalEpoch'})
                self.restore(self.backup())
                self.restart()
                self.reconcile()
            end = time.monotonic() + 5
            while self.sql('SELECT COUNT(*) FROM dp_receipt') < expected and time.monotonic() < end:
                time.sleep(.02)
            self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_receipt'), expected)
            self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_event'), 2)
        self.assertEqual(self.wait()['loadedVersion'], 1)
        self.assertEqual(quick._read_profile()['journalEpoch'], '1')

    def test_restored_calendar_cannot_drop_known_version(self):
        self.setup()
        self.wait()
        snapshot = self.backup()
        cfg = dict(dp.status()['config'], version=2, **{'from': '2030-01-18'})
        self.manage_local('config', config=cfg)
        self.assertEqual(self.wait()['loadedVersion'], 2)
        self.restore(snapshot)
        with self.assertRaisesRegex(rules.Error, 'календар'):
            self.reconcile()
        self.assertTrue(dp.status()['paused'])
        self.assertFalse(self.info()['running'])

    def test_corrupt_receipt_and_concurrent_database_change_cancel_rebind(self):
        self.setup(archiveDate=DAY)
        with self.journal() as j:
            archive.poll(j)
            deliver(j, InProcess())
            path = j.settings.journal
        self.restore(self.backup())
        original = dp.post

        def concurrent(*args, **kwargs):
            with db.db_tx(write=True) as con:
                con.execute("INSERT INTO meta VALUES ('concurrent','1')")
            return original(*args, **kwargs)

        with patch.object(dp, 'post', side_effect=concurrent), self.assertRaises(rules.Error):
            self.reconcile()
        self.assertTrue(dp.status()['paused'])
        with closing(sqlite3.connect(path)) as con:
            con.execute("UPDATE receipts SET body=json_set(body, '$.hash', 'bad') WHERE seq=1")
            con.commit()
        with self.assertRaises(rules.Error):
            self.reconcile()
        self.assertTrue(dp.status()['paused'])
        self.assertEqual(quick._read_profile()['epoch'], '1')

    def test_empty_restore_interruption_between_journal_and_profile(self):
        self.setup()
        self.wait()
        self.restore(self.backup())
        with patch.object(quick, '_replace_profile', side_effect=OSError()), self.assertRaises(rules.Error):
            self.reconcile()
        self.assertTrue(dp.status()['paused'])
        self.restart()
        self.reconcile()
        with self.journal() as j:
            self.assertEqual((j.get('delivery'), j.high()), (2, 0))

    def interrupted_r5_transitions(self):
        self.setup(archiveDate=DAY)
        with self.journal() as j:
            self.assertIsNone(archive.poll(j))
            self.assertIsNotNone(deliver(j, InProcess(lose=2)))
            self.assertEqual((j.high(), j.acknowledged()), (2, 1))
            path = j.settings.journal
        backup = self.backup()
        for epoch in ('2', '3'):
            self.restore(backup)
            self.assertEqual(self.binding['expectedEpoch'], epoch)
            with patch.object(quick, '_replace_profile', side_effect=OSError()), self.assertRaises(rules.Error):
                self.reconcile()
            self.assertTrue(dp.status()['paused'])
            self.assertEqual(quick._read_profile()['epoch'], '1')
            with closing(sqlite3.connect(path)) as con:
                bound = con.execute("SELECT value FROM meta WHERE key='binding'").fetchone()[0]
                self.assertEqual(json.loads(bound)['epoch'], epoch)
        return path

    def test_r5_2313_resumes_two_interrupted_epoch_changes_with_lost_receipt(self):
        path = self.interrupted_r5_transitions()
        self.restart()
        self.reconcile()
        self.assertFalse(dp.status()['paused'])
        self.assertEqual(quick._read_profile()['epoch'], '3')
        with self.journal() as j:
            self.assertEqual((j.settings.journal, j.get('delivery'), j.waiting()['seq']), (path, 3, 1))
            self.assertIsNone(deliver(j, InProcess()))
            self.assertEqual((j.high(), j.acknowledged()), (2, 2))
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_event'), 2)
        self.assertEqual(self.sql("SELECT COUNT(*) FROM dp_receipt WHERE epoch='3'"), 2)

    def test_r5_2313_rejects_broken_intermediate_epoch_transition(self):
        path = self.interrupted_r5_transitions()
        with closing(sqlite3.connect(path)) as con:
            con.execute("UPDATE operations SET data=json_set(data,'$.newBinding.epoch','9') "
                        "WHERE type='reconcile' AND json_extract(data,'$.oldBinding.epoch')='1'")
            con.commit()
        self.restart()
        with self.assertRaisesRegex(rules.Error, 'Сверка остановлена'):
            self.reconcile()
        self.assertTrue(dp.status()['paused'])
        self.assertFalse(self.info()['running'])
        self.assertEqual(quick._read_profile()['epoch'], '1')

    def test_interruption_after_profile_before_server_finish(self):
        self.setup()
        self.wait()
        self.restore(self.backup())
        finish = store.Journal.finish

        def interrupt(j, **kw):
            if not j.rt['paused']:
                raise OSError()
            finish(j, **kw)

        with patch.object(store.Journal, 'finish', interrupt), self.assertRaises(rules.Error):
            self.reconcile()
        self.restart()
        self.assertTrue(dp.status()['paused'])
        self.reconcile()
        with self.journal() as j:
            self.assertEqual(j.get('delivery'), 2)

    def test_mismatch_stays_paused_and_preserves_delivery(self):
        self.setup(archiveDate=DAY)
        with self.journal() as j:
            archive.poll(j)
            deliver(j, InProcess())
            path = j.settings.journal
        self.restore(self.backup())
        with self.assertRaises(rules.Error):
            self.reconcile(archiveHash='0' * 64)
        with db.db_tx(write=True) as con:
            con.execute("UPDATE dp_event SET hash='bad' WHERE seq=1")
        with self.assertRaisesRegex(rules.Error, 'копию'):
            self.reconcile()
        self.assertTrue(dp.status()['paused'])
        with closing(sqlite3.connect(path)) as con:
            self.assertEqual(con.execute("SELECT value FROM meta WHERE key='delivery'").fetchone()[0], '1')

    def test_remote_ahead_or_missing_journal_never_reinitialized(self):
        self.setup()
        with self.journal() as j:
            path = j.settings.journal
            dp.post('heartbeat', dict(self.binding, **j.settings.identity, highSeq=9, observedThrough=None))
        self.restore(self.backup())
        with self.assertRaises(rules.Error):
            self.reconcile()
        path.rename(path.with_suffix('.kept'))
        with self.assertRaises(rules.Error):
            self.reconcile()
        self.assertFalse(path.exists())
        self.assertTrue(dp.status()['paused'])

    def test_calendar_new_number_then_new_window_without_restart(self):
        self.setup()
        for n, (day, schedule, hour) in enumerate(((DAY, 1, '06'), ('2030-01-18', 2, '06'),
                                                     ('2030-01-19', 2, '08')), 1):
            if n > 1:
                cfg = dict(dp.status()['config'], version=n, schedule=schedule, **{'from': day})
                cfg['slots'] = [dict(id='am', start=hour + ':00', end=f'{int(hour)+1:02d}:00')]
                self.manage_local('config', config=cfg)
                with self.path.open('ab') as out:
                    out.write(frame(day, schedule, hour))
            self.clock.return_value = NOW + timedelta(days=n-1, hours=int(hour)-6)
            self.assertEqual(self.wait()['loadedVersion'], n)
            with self.journal() as j:
                cycle(j, InProcess(), now=self.clock.return_value)
                self.assertEqual(j.db.execute('SELECT position FROM cursors').fetchone()[0], self.path.stat().st_size)
                self.assertEqual(len(j.settings.versions), n)
        self.restart()
        self.assertEqual(self.wait()['loadedVersion'], 3)
        with db.db_tx() as con:
            rows = con.execute("SELECT json_extract(body,'$.configVersion') FROM dp_event "
                               "WHERE json_extract(body,'$.type')='mses' ORDER BY seq")
            self.assertEqual([r[0] for r in rows], [1, 2, 3])

    def test_inflight_transaction_cancelled_without_server_lock(self):
        started, acquired = threading.Event(), threading.Event()

        def run(j, *args, stop):
            if len(j.settings.versions) > 1:
                return self.idle(stop=stop)
            with j.tx():
                j.put('oldCursor', 99)
                started.set()
                stop.wait(5)
                with state.LOCK:
                    acquired.set()

        self.background.side_effect = run
        self.setup()
        self.assertTrue(started.wait(3))
        cfg = dict(dp.status()['config'], version=2, **{'from': '2030-01-18'})
        self.manage_local('config', config=cfg)
        self.assertTrue(acquired.is_set())
        with self.journal() as j:
            self.assertIsNone(j.get('oldCursor'))
            self.assertEqual(len(j.settings.versions), 2)

    def test_retry_then_conflict_does_not_reveal_failure_text(self):
        def run(j, *args, stop):
            if self.background.call_count == 1:
                raise OSError(errno.EBUSY, 'private path')
            j.pause('receiver_conflict')

        self.background.side_effect = run
        self.setup()
        self.assertFalse(self.wait('retrying')['running'])
        blocked = self.wait('blocked')
        self.assertFalse(blocked['running'])
        self.assertNotIn('private', blocked['agentMessage'])
        self.assertTrue(dp.status()['paused'])
        self.assertEqual(self.background.call_count, 2)
        self.background.side_effect = self.idle
        self.reconcile()
        self.assertEqual(self.wait()['loadedVersion'], 1)

    def test_busy_retries_are_bounded_and_manual_restart_works(self):
        self.background.side_effect = OSError(errno.EBUSY, 'private')
        with patch.object(local._Stop, 'wait', return_value=False) as delay:
            self.setup()
            self.session.worker.join(3)
            self.assertFalse(self.info()['running'])
            self.assertEqual([c.args[0] for c in delay.call_args_list], [1, 2, 4])
            self.assertEqual(self.background.call_count, 4)
        self.background.side_effect = self.idle
        self.session.request('start', dict(self.binding, confirm=True))
        self.assertEqual(self.wait()['loadedVersion'], 1)

    def test_history_absence_does_not_reopen_review_but_stale_does(self):
        self.setup()
        with self.journal() as j:
            deliver(j, InProcess())
        self.reconcile()
        with self.journal() as j:
            self.clock.return_value += timedelta(seconds=3)
            deliver(j, InProcess())
        status = dp.status()
        self.assertTrue(status['historyUnavailable'])
        self.assertFalse(status['fresh'] or status['needsReview'] or status['allowLive'])
        self.clock.return_value += timedelta(minutes=10)
        self.assertTrue(dp.status()['needsReview'])

    def test_interrupted_owner_replaces_lost_path_only_if_empty(self):
        finish = store.Journal.finish

        def interrupt(j, **kw):
            finish(j, **kw)
            if kw.get('initial_stamp'):
                raise OSError()

        with patch.object(store.Journal, 'finish', interrupt), self.assertRaises(OSError):
            self.setup()
        self.assertTrue(self.info()['setupInterrupted'])
        self.assertNotIn(str(self.path), json.dumps(self.info()))
        other = self.root / 'other' / 'Combined.tsv'
        other.parent.mkdir()
        self.path.rename(other)
        with self.assertRaises(rules.Error):
            self.setup(combinedPath=str(other))
        evidence = self.root / 'dairyplan-local' / 'prior'
        evidence.parent.mkdir()
        evidence.write_bytes(b'x')
        with self.assertRaises(rules.Error):
            self.setup(combinedPath=str(other), replaceInterrupted=True)
        evidence.rename(self.root / 'prior')
        self.setup(combinedPath=str(other), replaceInterrupted=True)
        self.assertIn(str(self.path), self.prompt.call_args.args[1])
        self.assertEqual(quick._read_profile()['combinedPath'], str(other))

    def test_early_archive_preview_and_partial_schedule_list(self):
        full = self.session.request('preview', dict(combinedPath=str(self.path), archive=True))
        self.assertTrue(full['schedulesComplete'])
        self.path.write_bytes(frame() * 2)
        with self.assertRaisesRegex(rules.Error, 'одним завершённым'):
            self.session.request('preview', dict(combinedPath=str(self.path), archive=True))
        self.path.write_bytes(frame() + b'BEGIN\t20300117\t06:56\r\n' + b'x' * (1024 * 1024))
        result = self.session.request('preview', dict(combinedPath=str(self.path), archive=False))
        self.assertFalse(result['schedulesComplete'])
        self.assertLess(result['previewBytes'], result['fileBytes'])
        self.assertEqual(result['schedules'], [1])

    def test_manual_schedule_must_exist_beyond_preview_boundary(self):
        self.path.write_bytes(frame() + frame(schedule=7))
        with patch.object(local.reports, 'MAX_READ_BYTES', len(frame()) + 15):
            details = self.session.request('preview', dict(combinedPath=str(self.path), archive=False))
            self.assertEqual(details['schedules'], [1])
            self.assertFalse(details['schedulesComplete'])
            with self.assertRaisesRegex(rules.Error, 'расписания'):
                self.setup(config=dict(self.config, schedule=8))
            self.setup(config=dict(self.config, schedule=7))
        self.assertEqual(dp.status()['config']['schedule'], 7)

    def test_archive_agent_includes_previous_overnight_start(self):
        tomorrow = '2030-01-18'
        self.path.write_bytes(
            b'BEGIN\t20300118\t07:00\r\n'
            b'G\t1\t100,00\t5\t20300118\t23:35\t00:35\tKg\r\n'
            b'S\t20300118\t00:55\t20300117\t23:30\t00:40\t1\t1\t100,00\t5\t0\tKg\r\n'
            b'S\t20300118\t06:55\t20300118\t06:05\t06:40\t1\t2\t150,00\t5\t0\tKg\r\n'
            b'ROWS\t1\t2\r\n$\r\n')
        self.setup(archiveDate=tomorrow)
        with self.journal() as j:
            self.assertIsNone(archive.poll(j))
            self.assertIsNone(deliver(j, InProcess()))
        self.assertEqual(dp.history(DAY)['groups']['windows'][0]['rows'][0]['date'], tomorrow)
        self.assertIsNone(dp.history(tomorrow)['groups'])
        self.assertEqual(dp.history(tomorrow)['totalKg'], 150)

    def test_overnight_group_keeps_source_date_and_ambiguous_stays_disputed(self):
        self.setup(archiveDate=DAY)
        tomorrow = '2030-01-18'
        start = DAY + 'T23:30:00+07:00'
        end = tomorrow + 'T00:40:00+07:00'
        p = dict(date=DAY, schedule=1, session=1, start=start, end=end, checked=end, total='100', unit='kg')
        g = dict(date=tomorrow, group=1, count=5, mass='100', unit='kg',
                 first=DAY + 'T23:35:00+07:00', last=tomorrow + 'T00:35:00+07:00')
        with self.journal() as j:
            with j.tx():
                j.enqueue('s', 'archive_mses', p, 1, {})
                j.enqueue('g', 'archive_group', g, 1, {})
            deliver(j, InProcess())
            result = dp.history(DAY)
            self.assertEqual(result['groups']['windows'][0]['rows'][0]['date'], tomorrow)
            self.assertIsNone(result['latestGroups'])
            self.assertIsNone(dp.history(tomorrow)['groups'])
            with j.tx():
                j.enqueue('s2', 'archive_mses', dict(p, session=2, start=DAY + 'T23:29:00+07:00'), 1, {})
            deliver(j, InProcess())
            self.assertIsNone(dp.history(DAY)['groups'])
            self.assertEqual(dp.history(tomorrow)['groups']['unmatched'][0]['reason'], 'group_time_ambiguous')
            self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_link'), 0)


if __name__ == '__main__':
    unittest.main()
