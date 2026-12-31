"""Изолированная синтетическая приёмка. python -I -B -X utf8 app/tests/test_dairyplan_server.py"""
import copy
import datetime as dt
import hashlib
import http.client
import io
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stderr
from pathlib import Path
from unittest.mock import patch

APP = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(APP))
with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, {
        'TMR_CONFIG_PATH': str(Path(root, 'config.json')), 'TMR_DATA_DIR': root}):
    from srv import backups, dairyplan as dp, dairyplan_rules as rules, db, state
    from srv.http_api import Handler, Server

DAY = '2030-01-17'
IDENTITY = dict(sourceId='farm', sourceEpoch='dp1', streamId='log1', scope='hall')
CONFIG = dict(IDENTITY, version=1, offset='+07:00', dayStart='04:00', schedule=1,
              graceMinutes=30, staleSeconds=300, toleranceG=0, allowZero=False,
              slots=[dict(id='am', start='06:00', end='07:00')],
              mappings=[dict(group=1, groupId='g1', name='Дойные'), dict(group=2, groupId='g2', name='Вторая')],
              **{'from': DAY})
NOW = dt.datetime.fromisoformat('2030-01-17T07:10:00+07:00')
AGENT = 'synthetic-agent-' + 'x' * 32
ADMIN = 'synthetic-admin-' + 'y' * 32


def at(hm, day=DAY):
    return day + 'T' + hm + ':00+07:00'


def close(**extra):
    p = dict(schedule=1, session=2, start=at('06:05'), end=at('06:40'), checked=at('06:55'), total='150', unit='kg')
    p.update(extra)
    return p


def batch(ref=1, a='100', b='50000', **extra):
    p = dict(msesSeq=ref, dataVersion='v1', coverage='hall', verified=True, evidence='archive-102',
             rows=[dict(group=1, first=at('06:10'), last=at('06:30'), count=8, mass=a, unit='kg'),
                   dict(group=2, first=at('06:15'), last=at('06:35'), count=5, mass=b, unit='g')])
    p.update(extra)
    return p


def event(seq, payload=None, kind=None, version=1):
    payload = payload if payload is not None else close()
    return dict(IDENTITY, schema=1, seq=seq, configVersion=version, payload=payload,
                type=kind or ('groups' if 'rows' in payload else 'mses'))


def checksum(e):
    return hashlib.sha256(json.dumps(e, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


class Fixture(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        for attr, val in (('DATA', tmp.name), ('DB_PATH', str(self.root / 'tmr.sqlite')),
                          ('CONFIG', {'dairyplan': dict(agentToken=AGENT, adminToken=ADMIN, allowLive=False)})):
            ctx = patch.object(state, attr, val)
            ctx.start()
            self.addCleanup(ctx.stop)
        clock = patch.object(dp, 'now', return_value=NOW)
        self.clock = clock.start()
        self.addCleanup(clock.stop)
        db.init_db()
        self.bind()

    def bind(self):
        info = dp.status()
        self.binding = dict(expectedDbId=info['dbId'], expectedEpoch=info['epoch'])

    def command(self, **kwargs):
        return dict(self.binding, expectedRev=dp.status()['rev'], confirm=True, author='Оператор',
                    reason='Сверено по архиву', **kwargs)

    def manage(self, op, **kwargs):
        return dp.post(op, self.command(**kwargs))

    def setup_plan(self, **kwargs):
        self.config = copy.deepcopy(CONFIG)
        self.config.update(kwargs)
        self.manage('config', config=self.config)

    def request(self, e):
        return dict(self.binding, event=e, hash=checksum(e))

    def send(self, *args, **kwargs):
        return dp.post('import', self.request(event(*args, **kwargs)))

    def pair(self):
        self.send(1)
        return self.send(2, batch())

    def heartbeat(self, high=2, **extra):
        body = dict(self.binding, **IDENTITY, highSeq=high, observedThrough=self.clock.return_value.isoformat())
        body.update(extra)
        return dp.post('heartbeat', body)

    def live(self):
        state.CONFIG['dairyplan']['allowLive'] = True
        self.heartbeat(dp.status()['highSeq'])
        self.manage('mode', mode='live', sourceVerified=True, confirmedBy='Зоотехник')

    def resolve(self, version=2, slot='am', action='accept'):
        extra = {'version': version} if action == 'accept' else {}
        self.manage('resolve', date=DAY, slot=slot, action=action, confirmedBy='Зоотехник', **extra)

    def intake(self, **extra):
        data = dict(date=DAY, group='Дойные', heads=5, fed=1000, dm=45)
        data.update(extra)
        db.push([dict(id='feed', kind='intake', data=data)])

    def row(self):
        return dp.days(DAY, DAY)['days'][0]

    def sql(self, query):
        with db.db_tx() as con:
            return con.execute(query).fetchone()[0]


class TestJournal(Fixture):
    def setUp(self):
        super().setUp()
        self.setup_plan()

    def test_contract_and_lost_receipt(self):
        self.assertEqual(checksum(event(1)), 'd57ec60709e1f0d425055c976c5c967674f6cab9aaf8b1abce2d964216da0ef9')
        self.assertEqual(self.send(1)['result'], 'waiting_groups')
        receipt = self.send(2, batch())
        self.assertEqual(receipt['status'], 'stored')
        self.assertEqual(receipt['result'], 'accepted')
        db.init_db()
        self.assertEqual(receipt, self.send(2, batch()))
        self.assertEqual(dp.status()['rev'], receipt['rev'])
        self.assertEqual(db.sync_since(0)['records'], [])
        self.assertEqual([d['kg'] for d in dp.days()['days']], [100, 50])
        self.assertIsNone(self.row()['milk'])
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_event'), 2)
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_receipt'), 2)

    def test_binding_checked_before_duplicate(self):
        self.pair()
        for key in ('expectedDbId', 'expectedEpoch', 'sourceEpoch', 'scope', 'streamId', 'sourceId'):
            with self.subTest(key=key), self.assertRaises(rules.Error) as captured:
                body = self.request(event(1))
                (body if key in body else body['event'])[key] = 'other'
                dp.post('import', body)
            self.assertEqual(captured.exception.status, 409)
        self.assertFalse(dp.status()['paused'])

    def test_integrity_pause_committed(self):
        self.pair()
        with self.assertRaisesRegex(rules.Error, 'Занятый'):
            self.send(1, close(total='149'))
        self.assertTrue(dp.status()['paused'])
        self.assertIsNone(self.row()['kg'])
        with self.assertRaises(rules.Error):
            self.send(1)
        self.assertEqual(self.sql("SELECT COUNT(*) FROM dp_log WHERE kind='conflict'"), 1)

    def test_heartbeat_does_not_void_open_form(self):
        self.pair()
        self.heartbeat()
        form = self.command(date=DAY, slot='am', action='accept', version=2, confirmedBy='Зоотехник')
        self.clock.return_value += dt.timedelta(seconds=15)
        self.heartbeat()
        dp.post('resolve', form)
        self.assertEqual(self.row()['kg'], 100)
        self.clock.return_value += dt.timedelta(seconds=287)
        self.assertEqual(dp.status()['ttlSeconds'], 13)

    def test_unverified_heartbeat_and_real_changes(self):
        self.pair()
        self.heartbeat(observedThrough=None)
        form = self.command(date=DAY, slot='am', action='accept', version=2, confirmedBy='Зоотехник')
        for _ in range(3):
            self.clock.return_value += dt.timedelta(seconds=10)
            reply = self.heartbeat(observedThrough=None)
            self.assertEqual(reply['rev'], form['expectedRev'])
        self.assertTrue(dp.status()['needsReview'])
        dp.post('resolve', form)
        self.assertIsNone(self.row()['kg'])
        for change in (lambda: self.heartbeat(), lambda: self.heartbeat(3), lambda: self.send(3)):
            form['expectedRev'] = dp.status()['rev']
            change()
            with self.assertRaises(rules.Error) as err:
                dp.post('resolve', form)
            self.assertEqual(err.exception.code, 'revision_changed')

    def test_sort_rows_and_late_same_signal(self):
        self.send(1)
        first = self.request(event(2, batch()))
        first['event']['payload']['rows'].reverse()
        self.assertEqual(dp.post('import', first), self.send(2, batch()))
        signal = dict(factId='broken', reason='Потерян диапазон')
        self.send(3, signal, 'gap')
        self.assertEqual(dp.status()['reviewReason'], 'gap')
        self.assertIsNone(self.row()['kg'])
        self.manage('reconcile', highSeq=3, confirmedBy='Зоотехник')
        self.send(4, signal, 'gap')
        self.assertEqual(self.row()['kg'], 100)

    def test_same_mass_different_split_race(self):
        self.send(1)
        with ThreadPoolExecutor(max_workers=2) as pool:
            a = pool.submit(self.send, 2, batch())
            b = pool.submit(self.send, 3, batch(a='50', b='100000'))
            self.assertEqual([x.result()['status'] for x in (a, b)], ['stored', 'stored'])
        self.assertIsNone(self.row()['kg'])
        self.assertEqual(self.row()['sessions'][0]['reason'], 'multiple_versions')
        self.resolve(3)
        self.assertEqual([d['kg'] for d in dp.days()['days']], [50, 100])

    def test_group_arrives_first_and_gap(self):
        self.assertEqual(self.send(2, batch())['result'], 'waiting_mses')
        self.assertEqual(dp.status()['reason'], 'sequence_gap')
        self.assertIsNone(self.row()['kg'])
        self.send(1)
        self.assertEqual(self.row()['kg'], 100)

        self.assertEqual(self.heartbeat(4)['contiguousSeq'], 2)
        self.assertIsNone(self.row()['kg'])
        self.send(4, batch())
        with self.assertRaises(rules.Error):
            self.resolve()
        self.send(3)
        self.assertEqual(dp.status()['contiguousSeq'], 4)
        self.assertEqual(self.row()['kg'], 100)

    def test_duplicate_evidence_time_and_aba(self):
        self.pair()
        self.send(3, close(total='150.00'))
        self.send(4, batch(3, evidence='other-copy'))
        self.assertEqual(self.row()['kg'], 100)
        self.send(5, close(checked=at('06:56')))
        self.assertIsNone(self.row()['kg'])
        self.send(6, batch(5, a='90', b='60000'))
        stale_command = self.command(date=DAY, slot='am', action='accept', confirmedBy='Зоотехник', version=6)
        self.send(7, batch(5, a='90', b='60000'))
        with self.assertRaisesRegex(rules.Error, 'изменились'):
            dp.post('resolve', stale_command)
        self.resolve(6)
        self.assertEqual(self.row()['kg'], 90)
        self.send(8)
        self.send(9, batch())
        self.assertEqual(self.row()['kg'], 90)
        self.send(10, close(factId='check-3', basis='Новая проверка'))
        self.assertIsNone(self.row()['kg'])
        self.send(11, batch(10))
        self.resolve(11)
        self.assertEqual(self.row()['kg'], 100)
        self.assertEqual(self.sql("SELECT COUNT(*) FROM dp_slot WHERE version IS NOT NULL"), 1)
        history = dp.history(DAY, 'am')
        self.assertEqual(len(history['events']), 11)
        self.assertEqual(history['decisions'][1]['reviewed'], list(range(1, 12)))

    def test_repeat_no_groups_and_control_time_only(self):
        self.pair()
        signal = dict(factId='again', reason='Второй Check', msesSeq=1)
        self.send(3, signal, 'repeat')
        self.assertIsNone(self.row()['kg'])
        self.resolve()
        self.send(4, signal, 'repeat')
        self.assertEqual(self.row()['kg'], 100)
        self.send(5, close(end=at('06:41')))
        self.assertEqual(self.row()['sessions'][0]['status'], 'disputed')
        self.assertIsNone(self.row()['kg'])

    def test_invalid_sets_and_units_are_saved_but_never_counted(self):
        self.send(1)
        errors = [batch(verified=False), batch(coverage='other'), batch(rows=[]),
                  batch(a='-1'), batch(a='99.9999'), batch(a='99'),
                  batch(a='0', b='150000')]
        for changes in (dict(count=-1), dict(group=2), dict(first=at('05:59')), dict(unit='lb')):
            item = batch()
            item['rows'][0].update(changes)
            errors.append(item)
        for seq, b in enumerate(errors, 2):
            self.assertEqual(self.send(seq, b)['status'], 'stored')
            self.assertIsNone(self.row()['kg'])
            with self.assertRaises(rules.Error):
                self.resolve(seq)
        self.assertEqual({c['reason'] for c in self.row()['sessions'][0]['candidates']},
                         {'unverified', 'coverage', 'group_set', 'invalid_mass_or_unit', 'mass_precision',
                          'balance', 'zero_unconfirmed', 'negative_count', 'outside_session'})

    def test_priority_manual_intake_and_denominator_invalidation(self):
        self.pair()
        self.intake()
        with self.assertRaises(rules.Error):
            self.manage('mode', mode='live', sourceVerified=True, confirmedBy='Зоотехник')
        self.live()
        self.assertIsNone(self.row()['milk'])
        with self.assertRaises(rules.Error):
            self.manage('heads', groupId='g1', date=DAY, heads=4, sameCoverage=True)
        self.manage('heads', groupId='g1', date=DAY, heads=5, sameCoverage=True)
        self.assertEqual(self.row()['autoMilk'], 20)
        self.intake(milk=18)
        self.assertIsNone(self.row()['autoMilk'])
        self.manage('heads', groupId='g1', date=DAY, heads=5, sameCoverage=True)
        self.assertEqual(self.row()['milk'], 18)
        self.assertEqual(self.row()['autoMilk'], 20)
        self.send(3, close(start=at('06:06')))
        self.assertIsNone(self.row()['autoMilk'])
        self.assertEqual(self.row()['milk'], 18)
        self.assertEqual(db.all_records('intake')[0]['data']['fed'], 1000)

    def test_stale_heartbeat_independent_recheck(self):
        self.pair()
        self.live()
        self.clock.return_value += dt.timedelta(seconds=301)
        dp.monitor()
        self.assertIsNone(self.row()['kg'])
        self.assertEqual(dp.status()['reason'], 'stale')
        self.heartbeat()
        self.assertIsNone(self.row()['kg'])
        self.manage('reconcile', highSeq=2, confirmedBy='Зоотехник')
        self.assertEqual(dp.status()['mode'], 'shadow')
        self.assertEqual(self.row()['kg'], 100)
        self.heartbeat(observedThrough=None)
        self.assertIsNone(self.row()['kg'])

    def test_overdue_and_late_after_cancel(self):
        self.clock.return_value += dt.timedelta(hours=1)
        dp.monitor()
        self.assertEqual(self.row()['sessions'][0]['status'], 'overdue')
        self.resolve(action='cancel')
        self.assertEqual(self.row()['expected'], 0)
        self.send(1)
        self.assertEqual(self.row()['sessions'][0]['status'], 'disputed')
        self.resolve(action='missing')
        self.assertIsNone(self.row()['kg'])
        self.assertEqual(self.row()['sessions'][0]['status'], 'missing')

    def test_crash_before_commit_and_parallel_retries(self):
        with patch.object(dp, '_receipt', side_effect=RuntimeError('crash')):
            with self.assertRaises(RuntimeError):
                self.send(1)
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_event'), 0)
        with ThreadPoolExecutor(max_workers=4) as pool:
            result = list(pool.map(lambda _: self.send(1), range(8)))
        self.assertTrue(all(x == result[0] for x in result))
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_receipt'), 1)
        with db.db_tx(write=True, durable=True) as con:
            self.assertEqual(con.execute('PRAGMA synchronous').fetchone()[0], 2)

    def test_real_restore_and_receipt_in_new_epoch(self):
        self.pair()
        self.live()
        src = backups.backup_db('tmr-manual', True)
        self.send(3, close(total='145'))
        restored = backups.restore_backup_file(os.path.basename(src))
        self.assertNotEqual(restored['epoch'], self.binding['expectedEpoch'])
        with self.assertRaisesRegex(rules.Error, 'эпоха'):
            self.send(1)
        self.bind()
        self.assertTrue(dp.status()['paused'])
        self.assertIsNone(self.row()['kg'])
        self.manage('reconcile', confirmedBy='Зоотехник', highSeq=2)
        self.assertEqual(self.send(1)['epoch'], restored['epoch'])
        self.assertEqual(dp.status()['mode'], 'shadow')
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_receipt'), 3)

    def test_process_termination_before_and_after_commit(self):
        script = """
import os, sys, json, datetime as dt
sys.path.insert(0, sys.argv[1])
from srv import dairyplan as dp
dp.now = lambda: dt.datetime.fromisoformat(sys.argv[2])
if sys.argv[3] == 'before':
    dp._receipt = lambda *args: os._exit(73)
dp.post('import', json.loads(sys.stdin.read()))
os._exit(74)
"""
        env = dict(os.environ, TMR_CONFIG_PATH=str(self.root / 'no-config.json'), TMR_DATA_DIR=str(self.root))
        for phase, expected in [('before', 73), ('after', 74)]:
            child = subprocess.run([sys.executable, '-I', '-B', '-c', script, str(APP), NOW.isoformat(), phase],
                                   input=json.dumps(self.request(event(1))), cwd=self.root, env=env,
                                   text=True, capture_output=True, timeout=15)
            self.assertEqual(child.returncode, expected, child.stderr)
            self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_receipt'), int(phase == 'after'))
        rev = dp.status()['rev']
        self.assertEqual(self.send(1)['rev'], rev)
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_event'), 1)

    def test_changed_coverage_and_denominator(self):
        self.pair()
        self.live()
        for extra in [dict(headsSource='current'), dict(headsRange=[4, 5]), dict(headsIncomplete=True),
                      dict(headsPartial=True)]:
            self.intake(**extra)
            with self.assertRaises(rules.Error):
                self.manage('heads', date=DAY, groupId='g1', heads=5, sameCoverage=True)
        self.assertIsNone(self.row()['autoMilk'])

    def test_diagnostic_without_verified_link(self):
        self.send(1)
        self.send(2, batch(verified=False))
        self.assertEqual(self.row()['sessions'][0]['reason'], 'unverified')
        self.assertIsNone(self.row()['kg'])
        with self.assertRaises(rules.Error):
            self.resolve(2)
        self.send(3, batch())
        self.resolve(3)
        self.assertEqual(self.row()['kg'], 100)
        self.send(4, batch(dataVersion='v2'))
        self.assertIsNone(self.row()['kg'])

    def test_archive_check_and_recovery(self):
        self.pair()
        with self.assertRaises(rules.Error):
            self.manage('reconcile', highSeq=2, archiveHash='wrong', confirmedBy='Зоотехник')
        self.heartbeat()
        with self.assertRaises(rules.Error):
            self.heartbeat(1)
        self.assertTrue(dp.status()['paused'])
        self.manage('reconcile', highSeq=2, archiveHash=dp.status()['archiveHash'], confirmedBy='Зоотехник')
        self.assertFalse(dp.status()['paused'])

    def test_raw_file_rollback_without_epoch_bump(self):
        self.pair()
        self.live()
        src = backups.backup_db('tmr-manual', True)
        self.send(3, close(checked=at('06:56')))
        shutil.copyfile(src, state.DB_PATH)
        self.assertTrue(dp.status()['paused'])
        self.assertIsNone(self.row()['kg'])
        self.assertNotEqual(dp.status()['epoch'], self.binding['expectedEpoch'])

    def test_push_and_restore_cannot_replace_projection(self):
        self.pair()
        for kind, data in [('dairyplan', {}), ('intake', {'autoMilk': 4}), ('settings', {'dairyplan': {}}),
                           ('intake', {'milk': 0}), ('intake', {'milk': 121})]:
            with self.assertRaises(state.HttpError):
                db.push([dict(id='settings' if kind == 'settings' else 'feed', kind=kind, data=data)])
        self.intake()
        with db.db_tx(write=True) as con:
            con.execute("""INSERT INTO history VALUES('feed',0,'{"autoMilk":12}',NULL,NULL,0,'')""")
        with self.assertRaises(state.HttpError):
            db.restore_record('feed', 0)
        self.assertEqual(self.row()['kg'], 100)


class TestRetiming(Fixture):
    def setUp(self):
        super().setUp()
        self.setup_plan(slots=CONFIG['slots'] + [dict(id='next', start='07:00', end='08:00'),
                                                 dict(id='pm', start='18:00', end='19:00')])
        self.clock.return_value = dt.datetime.fromisoformat(at('19:00'))
        self.items = [close(checked=at('07:55')), batch(),
                      close(start=at('07:05'), end=at('07:40'), checked=at('07:55')), batch(3),
                      close(start=at('18:05'), end=at('18:40'), checked=at('18:55')), batch(5)]
        for payload, hour in [(self.items[3], '07'), (self.items[5], '18')]:
            for row in payload['rows']:
                row.update(first=at(hour + ':10'), last=at(hour + ':30'))

    def test_both_orders(self):
        self.check_order([1, 2, 3, 4, 5, 6], 'am', 2, 'next', 4)

    def test_reverse(self):
        self.check_order([6, 5, 4, 3, 2, 1], 'next', 4, 'am', 2)

    def test_database_guard_and_migration_of_previously_double_approved_slots(self):
        for i, payload in enumerate(self.items, 1):
            self.send(i, payload)
        self.resolve(2)
        with db.db_tx(write=True) as con:
            for closure in (1, 3, None):
                with self.assertRaises(sqlite3.IntegrityError):
                    con.execute("UPDATE dp_slot SET status='accepted',version=4,closure=? WHERE slot='next'", (closure,))
            # Воссоздаём схему 2 с двумя действующими решениями до установки ограничений.
            con.execute('DROP TRIGGER dp_check_INSERT')
            con.execute('DROP TRIGGER dp_check_UPDATE')
            con.execute('DROP INDEX dp_one_closure')
            con.execute('ALTER TABLE dp_slot DROP COLUMN closure')
            con.execute('DROP TABLE dp_close')
            con.execute('DROP TABLE dp_group')
            con.execute('PRAGMA user_version=2')
            con.execute("UPDATE dp_slot SET status='accepted',version=4 WHERE slot='next'")
            con.execute("""INSERT INTO dp_log(rev,at,kind,day,slot,body)
                       SELECT rev,at,kind,day,'next',json_set(body,'$.version',4,'$.slot','next')
                       FROM dp_log WHERE kind='resolve'""")
        db.init_db()
        self.assertEqual(len(list((self.root / 'backup').glob('tmr-premigrate-*.sqlite'))), 1)
        self.assertEqual(self.row()['kg'], 100)
        for name in ('am', 'next'):
            history = dp.history(DAY, name)
            self.assertEqual(len(history['decisions']), 1)
            self.assertIn('reopen', [entry['kind'] for entry in history['history']])
        self.resolve(4, 'next')
        self.assertEqual(self.row()['kg'], 200)
        with self.assertRaises(rules.Error):
            self.resolve(2)

    def test_new_fact_returning_to_a_reopens_both_slots(self):
        for i, payload in enumerate(self.items, 1):
            self.send(i, payload)
        self.resolve(4, 'next')
        self.send(7, dict(self.items[0], factId='return-to-a', basis='Отдельная проверка'))
        self.assertEqual(self.row()['kg'], 100)
        self.send(8, batch(7))
        self.resolve(8)
        self.assertEqual(self.row()['kg'], 200)
        self.resolve(action='missing')
        self.resolve(4, 'next')
        self.assertEqual(self.row()['kg'], 200)

    def check_order(self, order, chosen, version, rejected, other):
        self.intake(milk=18)
        for i in order:
            self.send(i, self.items[i - 1])
            if i == 3 and order[0] == 1:
                self.assertEqual([s['status'] for s in self.row()['sessions'][:2]], ['disputed'] * 2)
        self.assertEqual(self.row()['kg'], 100)
        self.assertEqual(self.row()['milk'], 18)
        self.resolve(version, chosen)
        hidden = next(s for s in self.row()['sessions'] if s['slot'] == rejected)
        self.assertFalse(any(c['valid'] for c in hidden['candidates']))
        with self.assertRaises(rules.Error) as err:
            self.resolve(other, rejected)
        self.assertEqual(err.exception.code, 'closure_in_use')
        self.assertEqual(dp.history(DAY, rejected)['decisions'], [])
        self.assertEqual([r['slot'] for r in dp.history(DAY, rejected)['history']
                          if r['kind'] == 'related_resolve'], [chosen])
        self.assertEqual(dp.history(DAY, chosen)['decisions'][0]['reviewed'], [1, 2, 3, 4])
        self.assertEqual(self.row()['kg'], 200)
        self.assertEqual(self.sql("SELECT COUNT(*) FROM dp_slot WHERE status='accepted'"), 2)
        # Повтор уже разобранных A и B, с новыми номерами доставки.
        self.send(7, self.items[0])
        self.send(8, batch(7))
        self.send(9, self.items[2])
        self.send(10, dict(self.items[3], msesSeq=9))
        self.assertEqual(self.row()['kg'], 200)
        self.assertEqual(self.sql("SELECT version FROM dp_slot WHERE slot='%s'" % chosen), version)
        self.send(11, dict(self.items[0], start=at('06:06')))
        self.assertEqual(self.row()['kg'], 100)
        self.assertEqual(self.row()['milk'], 18)
        self.resolve(other, rejected)
        self.assertEqual(self.row()['kg'], 200)


class TestCalendar(Fixture):
    def test_split_rename_then_delete_does_not_adopt_other_intake(self):
        def save(groups, keys):
            previous = db.all_records('settings')
            db.push([dict(id='settings', kind='settings', baseRev=previous[0]['rev'] if previous else 0,
                          data=dict(groups=groups, groupKeys=keys))])
        save(['Дойные', 'Вторая', 'Чужая'], {})
        self.setup_plan()
        self.pair()
        self.intake()
        self.manage('heads', date=DAY, groupId='g1', heads=5, sameCoverage=True)
        with self.assertRaises(state.HttpError):
            save(['Вторая', 'Чужая'], {'Чужая': 'legacy:Дойные'})
        with self.assertRaises(state.HttpError):
            save(['Дойные', 'Вторая'], {'Дойные': 'new:x', 'Вторая': 'new:x'})
        save(['Новая', 'Вторая'], {'Новая': 'legacy:Дойные'})
        self.assertIsNone(self.row()['heads'])
        self.intake(group='Новая')
        self.assertEqual(self.row()['heads'], 5)
        save(['Вторая'], {})
        save(['Новая', 'Вторая'], {'Новая': 'new:x'})
        self.intake(group='Новая', milk=22)
        self.assertFalse(self.row()['groupBound'])
        self.assertIsNone(self.row()['manualMilk'])
        self.assertEqual(db.all_records('intake')[0]['data']['milk'], 22)
        with self.assertRaises(rules.Error):
            self.manage('heads', date=DAY, groupId='g1', heads=5, sameCoverage=True)

    def test_identical_heads_cannot_authorize_another_group(self):
        self.setup_plan()
        self.pair()
        self.live()
        self.intake()
        db.push([dict(id='second', kind='intake', data=dict(date=DAY, group='Вторая', heads=5, milk=17))])
        self.manage('heads', groupId='g1', date=DAY, heads=5, sameCoverage=True)
        first, second = dp.days()['days']
        self.assertEqual((first['autoMilk'], second['autoMilk'], second['milk']), (20, None, 17))
        with self.assertRaises(rules.Error):
            self.manage('heads', groupId='g2', date=DAY, heads=5, sameCoverage=False)
        self.manage('heads', groupId='g2', date=DAY, heads=5, sameCoverage=True)
        self.assertEqual([d['autoMilk'] for d in dp.days()['days']], [20, 10])
        self.assertEqual([d['milk'] for d in dp.days()['days']], [20, 17])

    def test_rename_keeps_history_without_reusing_old_name(self):
        def settings(groups, **extra):
            previous = db.all_records('settings')
            return dict(id='settings', kind='settings', baseRev=previous[0]['rev'] if previous else 0,
                        data=dict(groups=groups, **extra))
        db.push([settings(['Дойные', 'Вторая'])])
        self.setup_plan()
        self.pair()
        self.live()
        self.intake(milk=18)
        self.manage('heads', groupId='g1', date=DAY, heads=5, sameCoverage=True)
        data = db.all_records('intake')[0]['data']
        db.push([settings(['Новая', 'Вторая'], groupKeys={'Новая': 'legacy:Дойные'}),
                 dict(id='feed', kind='intake', data=dict(data, group='Новая', stage='lact'))])
        row = self.row()
        self.assertEqual((row['groupId'], row['group'], row['heads'], row['autoMilk'], row['milk']),
                         ('g1', 'Новая', 5, 20, 18))
        db.push([settings(['Новая', 'Вторая', 'Дойные'], groupKeys={'Новая': 'legacy:Дойные', 'Дойные': 'new:1'}),
                 dict(id='other', kind='intake', data=dict(data, milk=25))])
        db.init_db()
        self.assertEqual((self.row()['group'], self.row()['milk'], self.row()['heads']), ('Новая', 18, 5))
        future = dict(self.config, version=2, **{'from': '2030-01-18'})
        for name, gid in [('Новая', 'other'), ('Дойные', 'g1'), ('Новая', 'G1')]:
            future['mappings'] = [dict(group=1, groupId=gid, name=name)]
            with self.assertRaises(rules.Error):
                self.manage('config', config=future)
        future['mappings'] = [dict(group=1, groupId='g1', name='Новая'),
                              dict(group=2, groupId='g3', name='Дойные')]
        self.manage('config', config=future)
        self.assertEqual(self.row()['configVersion'], 1)
        self.assertEqual(self.row()['milk'], 18)
        self.intake(group='Новая', milk=19)
        self.assertEqual(self.row()['milk'], 19)
        self.assertIsNone(self.row()['autoMilk'])

    def test_balance_limit_and_fixed_day_boundary(self):
        self.setup_plan(toleranceG=10)
        self.send(1)
        self.send(2, batch(a='100.010'))
        self.assertEqual(self.row()['kg'], 100.01)
        for change in ({'dayStart': '03:00'}, {'offset': '+06:00'}, {'sourceEpoch': 'dp2'}):
            future = dict(self.config, version=2, **{'from': '2030-01-18'}, **change)
            with self.assertRaisesRegex(rules.Error, 'границу суток'):
                self.manage('config', config=future)
            self.assertEqual(self.row()['kg'], 100.01)
        self.send(3, batch(a='100.011'))
        self.assertIsNone(self.row()['kg'])
        candidates = self.row()['sessions'][0]['candidates']
        self.assertEqual([(v['valid'], v['reason']) for v in candidates], [(True, None), (False, 'balance')])
        with self.assertRaises(rules.Error):
            self.resolve(3)
        self.resolve(2)
        self.assertEqual(self.row()['kg'], 100.01)

    def test_periods_and_midnight(self):
        self.setup_plan(slots=[dict(id='night', start='23:00', end='01:00')])
        tomorrow = '2030-01-18'
        edited = dict(self.config, version=2, **{'from': tomorrow})
        edited['mappings'] = [dict(group=3, groupId='g1', name='После переименования')]
        self.manage('config', config=edited)
        p = close(start=at('23:50'), end=at('00:30', tomorrow), checked=at('00:40', tomorrow))
        b = batch()
        for row in b['rows']:
            row.update(first=at('23:51'), last=at('00:20', tomorrow))
        self.clock.return_value = dt.datetime.fromisoformat(at('01:15', tomorrow))
        self.send(1, p)
        self.send(2, b)
        self.assertEqual([r['kg'] for r in dp.days()['days']], [100, 50])
        self.assertEqual(dp.days(tomorrow, tomorrow)['days'][0]['group'], 'После переименования')
        self.assertEqual(self.row()['configVersion'], 1)
        self.assertEqual(self.row()['groupId'], dp.days(tomorrow, tomorrow)['days'][0]['groupId'])

    def test_ambiguity(self):
        self.assertEqual(dp.status()['mode'], 'off')
        self.assertEqual(dp.days()['days'], [])
        for field, value in [('name', 'дойные'), ('groupId', 'g1'), ('group', 1)]:
            cfg = copy.deepcopy(CONFIG)
            cfg['mappings'][1][field] = value
            with self.assertRaises(rules.Error):
                self.manage('config', config=cfg)
        with self.assertRaises(rules.Error):
            self.setup_plan(slots=CONFIG['slots'] + [dict(id='bad', start='06:30', end='07:40')])
        self.assertEqual(dp.status()['mode'], 'off')

    def test_zero_not_missing(self):
        self.setup_plan(allowZero=True)
        self.send(1)
        self.assertIsNone(self.row()['kg'])
        self.send(2, batch(a='0', b='150000'))
        self.assertEqual(self.row()['kg'], 0)
        self.assertTrue(self.row()['complete'])

    def test_other_milking_remains_after_anomaly(self):
        self.setup_plan(slots=CONFIG['slots'] + [dict(id='pm', start='18:00', end='19:00')])
        # Доставляем оба выпуска из архива за один цикл, без 12-часового обрыва связи.
        self.clock.return_value = dt.datetime.fromisoformat(at('19:00'))
        self.pair()
        self.assertFalse(self.row()['complete'])
        self.assertEqual(self.row()['kg'], 100)
        self.send(3, close(start=at('18:05'), end=at('18:40'), checked=at('18:55')))
        b = batch(3)
        for row in b['rows']:
            row.update(first=at('18:15'), last=at('18:30'))
        self.send(4, b)
        self.assertEqual(self.row()['kg'], 200)
        self.send(5, dict(date=DAY, slot='am', reason='Обрыв', factId='lost'), 'gap')
        self.assertEqual(self.row()['kg'], 100)
        self.assertFalse(self.row()['complete'])
        self.send(6, dict(reason='Неизвестна граница', factId='unknown'), 'anomaly')
        self.assertIsNone(self.row()['kg'])

    def test_overlap_suspends_both(self):
        self.setup_plan(slots=CONFIG['slots'] + [dict(id='next', start='07:00', end='08:00')])
        self.pair()
        self.send(3, close(start=at('06:50'), end=at('07:01'), checked=at('07:05')))
        self.assertEqual([s['status'] for s in self.row()['sessions']], ['disputed', 'disputed'])
        self.assertIsNone(self.row()['kg'])

    def test_migration_backup_from_version_one(self):
        self.intake(milk=16)
        with db.db_tx(write=True) as con:
            con.execute('DROP TABLE dp_config')
            con.execute('PRAGMA user_version=1')
        db.init_db()
        old, = (self.root / 'backup').glob('tmr-premigrate-*.sqlite')
        conn = sqlite3.connect(old)
        try:
            self.assertEqual(conn.execute('PRAGMA user_version').fetchone()[0], 1)
        finally:
            conn.close()
        self.assertEqual(db.all_records('intake')[0]['data']['milk'], 16)
        self.assertEqual(dp.status()['mode'], 'off')


class TestHttp(Fixture):
    def setUp(self):
        super().setUp()
        self.server = Server(('127.0.0.1', 0), Handler)
        self.port = self.start_server(self.server)
        self.agent = {'Authorization': 'Bearer ' + AGENT}
        self.admin = {'X-DairyPlan-Admin': ADMIN}

    def start_server(self, server):
        thread = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(thread.join, 5)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server.server_port

    def http(self, op, body=None, auth=None, expected=200, connection=None):
        conn = connection or http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        headers = {'Content-Type': 'application/json'}
        headers.update(auth or {})
        try:
            raw = json.dumps(body).encode() if body is not None and not isinstance(body, bytes) else body
            conn.request('GET' if body is None else 'POST', '/api/dairyplan/' + op, raw, headers)
            response = conn.getresponse()
            data = response.read()
            self.assertEqual(response.status, expected, data[:250])
            self.assertNotIn(AGENT.encode(), data)
            self.assertNotIn(ADMIN.encode(), data)
            return json.loads(data) if response.headers.get_content_type() == 'application/json' else {}
        finally:
            conn.close()

    def open_agent(self):
        with patch.object(sys, 'path', [str(APP.parent)] + sys.path):
            from dairyplan_agent import __main__ as agent
        self.setup_plan(staleSeconds=5400)
        path = self.root / 'agent.json'
        (self.root / 'token').write_text(AGENT, encoding='ascii')
        path.write_text(json.dumps({
            'journal': 'log.sqlite', 'inputs': {'combined': 'report.tsv'}, 'evidenceDir': 'evidence',
            'capture': {'feed': 'capture.tsv', 'installation': 'isolated', 'maxSealSeconds': 90},
            'receiver': {'url': 'http://127.0.0.1:%d' % self.port, 'dbId': self.binding['expectedDbId'],
                         'epoch': self.binding['expectedEpoch'], 'tokenFile': 'token'},
            'format': {'encoding': 'utf-8', 'date_format': '%Y-%m-%d', 'decimal_mark': '.', 'time_format': '%H:%M:%S'},
            'versions': [self.config], 'pollSeconds': 15, 'timeoutSeconds': 5, 'maxCheckDelayMinutes': 60,
        }), encoding='utf-8')
        settings = agent.load(path)
        journal = agent.Journal(settings)
        self.addCleanup(journal.close)
        return agent, journal, agent.Receiver(settings)

    def test_agent_keeps_queue_during_off_and_resumes(self):
        agent, journal, receiver = self.open_agent()
        with journal.tx():
            journal.enqueue('control', 'mses', close(), 1, {})
            journal.enqueue('rows', 'groups', batch(), 1, {})
        self.manage('mode', mode='off')
        self.assertIsNone(agent.ManualRuns(journal, receiver).claim(lambda: {}))
        self.assertIsNotNone(agent.deliver(journal, receiver))
        self.assertIsNone(journal.get('pause'))
        self.assertEqual(journal.acknowledged(), 0)
        self.manage('mode', mode='shadow')
        self.assertIsNone(agent.deliver(journal, receiver))
        self.assertEqual(journal.acknowledged(), 2)
        self.assertTrue(dp.status()['needsReview'])
        self.assertIsNone(self.row()['kg'])
        self.assertIsNone(agent.deliver(journal, receiver))
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_event'), 2)

    def capture_fixture(self):
        agent, journal, receiver = self.open_agent()
        report = journal.settings.inputs['combined']
        report.write_bytes(b'')
        feed = journal.settings.capture['feed']
        digest = lambda raw: hashlib.sha256(raw).hexdigest()
        with feed.open('w', encoding='ascii', newline='') as stream:
            stream.write('\t'.join(['DPCAP1', 'isolated', *journal.settings.identity.values()]) + '\n')
            stream.write('BASE\t0\t' + at('06:54') + '\t' + digest(b'') + '\n')
        (self.root / 'MSes-0.tsv').write_bytes(b'')
        source = agent.Agent(journal, NOW)
        source.source.poll('combined', report)
        agent.capture.admit(source, 'Синтетический стенд')
        mses = b'2030-01-17\t06:55:00\t2030-01-17\t06:05:00\t06:40:00\t1\t2\t150\t13\t0\tkg\n'
        raw = (b'BEGIN\t2030-01-17\t06:56:00\nG\t1\t100\t8\t2030-01-17\t06:10:00\t06:30:00\tkg\n'
               b'G\t2\t50\t5\t2030-01-17\t06:15:00\t06:35:00\tkg\nS\t' + mses + b'ROWS\t2\t1\n$\n')
        return agent, journal, receiver, mses, raw

    def test_capture_and_repeat_without_new_groups(self):
        agent, journal, receiver, mses, raw = self.capture_fixture()
        journal.settings.inputs['combined'].write_bytes(raw)
        feed = journal.settings.capture['feed']
        for i, seal in [(1, ['0', str(len(raw)), hashlib.sha256(raw).hexdigest()]), (2, ['-', '-', '-'])]:
            (self.root / ('MSes-%d.tsv' % i)).write_bytes(mses)
            fields = ['CHECK', str(i), at('06:56' if i == 1 else '06:58'), DAY, 'am',
                      at('06:55' if i == 1 else '06:57'), '1', '2' if i == 1 else '-',
                      checksum(self.config), hashlib.sha256(mses).hexdigest(), *seal]
            with feed.open('ab') as stream:
                stream.write(('\t'.join(fields) + '\n').encode('ascii'))
            self.assertIsNone(agent.cycle(journal, receiver, now=NOW))
            self.assertIsNone(agent.cycle(journal, receiver, now=NOW))
            self.assertEqual(journal.acknowledged(), i + 1)
            self.assertEqual(self.http('state')['archiveHash'], agent.fingerprint(journal.manifest()['events']))
            self.assertEqual([d['kg'] for d in self.http('days')['days']], [100, 50] if i == 1 else [None, None])
        self.assertEqual([e['type'] for e in dp.history(DAY, 'am')['events']], ['mses', 'groups', 'repeat'])
        self.assertEqual(self.row()['sessions'][0]['status'], 'disputed')

    def test_disabled_is_not_a_binding_change(self):
        self.setup_plan()
        run = self.http('run', {})
        self.manage('mode', mode='off')
        binding = dict(self.binding, **IDENTITY)
        path = 'agent/run?' + urllib.parse.urlencode(binding)
        heartbeat = dict(binding, highSeq=1, observedThrough=NOW.isoformat())
        for op, body in [('heartbeat', heartbeat), ('import', self.request(event(1))), (path, None),
                         ('agent/run', dict(binding, runId=run['runId'], status='running'))]:
            self.assertEqual(self.http(op, body, self.agent, 409)['code'], 'dairyplan_disabled')
        for field in ('expectedDbId', 'expectedEpoch', 'sourceEpoch'):
            reply = self.http('heartbeat', dict(heartbeat, **{field: 'old'}), self.agent, 409)
            self.assertEqual(reply['code'], 'database_changed' if field.startswith('expected') else 'source_mismatch')
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_event'), 0)
        self.manage('mode', mode='shadow')
        self.assertIsNone(self.http(path, auth=self.agent)['runId'])
        self.http('heartbeat', heartbeat, self.agent)
        self.http('import', self.request(event(1)), self.agent)
        self.assertEqual(dp.status()['contiguousSeq'], 1)

    def test_http_full_path(self):
        self.assertEqual(self.http('state')['mode'], 'off')
        self.http('config', self.command(config=CONFIG), self.admin)
        ack = self.http('import', self.request(event(1)), self.agent)
        self.assertEqual(ack['result'], 'waiting_groups')
        ack2 = self.http('import', self.request(event(2, batch())), self.agent)
        self.assertEqual(ack2, self.http('import', self.request(event(2, batch())), self.agent))
        self.assertEqual([row['kg'] for row in self.http('days')['days']], [100, 50])
        self.http('import', self.request(event(3, close(checked=at('06:56')))), self.agent)
        self.assertEqual([row['kg'] for row in self.http('days')['days']], [None, None])
        resolution = self.command(date=DAY, slot='am', action='accept', version=2, confirmedBy='Зоотехник')
        self.http('resolve', resolution, self.admin)
        self.assertEqual(self.http('days')['days'][0]['kg'], 100)
        self.assertEqual(len(self.http('history?date=' + DAY + '&slot=am')['decisions']), 1)
        self.assertNotIn(AGENT.encode(), backups.export_sqlite_snapshot_bytes())

    def test_verified_revision_at_receiver_contract(self):
        # This is a receiver-only contract test. A repeat DPCAP1 Check cannot
        # provide a verified revision, as covered by the CLI acceptance suite.
        self.setup_plan()
        self.intake(milk=18)
        db.push([dict(id='second', kind='intake', data=dict(date=DAY, group='Вторая', heads=5))])
        self.pair()
        self.live()
        for gid in ('g1', 'g2'):
            self.manage('heads', groupId=gid, date=DAY, heads=5, sameCoverage=True)
        original = db.all_records('intake')
        self.http('import', self.request(event(3, close(checked=at('06:56')))), self.agent)
        replacement = batch(3, a='90', b='60000', dataVersion='v2', evidence='archive-104')
        self.http('import', self.request(event(4, replacement)), self.agent)
        self.heartbeat(4)
        self.assertEqual([(r['kg'], r['autoMilk'], r['milk']) for r in self.http('days')['days']],
                         [(None, None, 18), (None, None, None)])
        self.http('resolve', self.command(date=DAY, slot='am', action='accept', version=4,
                                           confirmedBy='Зоотехник'), self.admin)
        self.assertEqual([(r['kg'], r['autoMilk'], r['milk']) for r in self.http('days')['days']],
                         [(90, 18, 18), (60, 12, 12)])
        self.assertEqual(db.all_records('intake'), original)

    def test_access_and_strict_json(self):
        with patch.dict(os.environ, {'TMR_QUIET': ''}), redirect_stderr(io.StringIO()) as log:
            self.http('config', self.command(config=CONFIG), self.agent, 403)
            self.http('import', {}, self.admin, 403)
            self.http('import', {}, None, 403)
            self.http('import', {}, dict(self.agent, Origin='http://127.0.0.1:%d' % self.port), 403)
            self.http('import', b'{"a":1,"a":2}', self.agent, 400)
            self.http('import?' + AGENT, {}, self.agent, 400)
            self.http('config', dict(self.command(config=CONFIG), reason=AGENT), self.admin, 400)
            self.http('config', dict(self.command(config=CONFIG), confirm=False), self.admin, 422)
            with patch('srv.dairyplan_http.local', return_value=False):
                self.http('import', {}, dict(self.agent, **{'X-Forwarded-Proto': 'https'}), 403)
                self.assertFalse(self.http('state')['canManage'])
            self.assertNotIn(AGENT, log.getvalue())
        self.setup_plan()
        self.http('import', dict(self.request(event(1)), hash='bad'), self.agent, 422)
        self.http('import', dict(self.request(event(1)), expectedEpoch='2'), self.agent, 409)
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_event'), 0)

    def test_admin_cli_without_browser(self):

        from srv import dairyplan_admin
        folder = self.root / 'private'
        dairyplan_admin.initialize(folder)
        config = folder / 'config.json'
        opts = json.loads(config.read_text())['dairyplan']
        self.assertNotEqual(opts['agentToken'], opts['adminToken'])
        self.assertEqual((folder / 'agent.token').read_text(), opts['agentToken'])
        state.CONFIG['dairyplan'] = opts
        path = folder / 'registration.json'
        path.write_text(json.dumps(self.command(config=CONFIG)), encoding='utf-8')
        status, result = dairyplan_admin.call(self.port, config, 'config', path)
        self.assertEqual(status, 200)
        self.assertTrue(result['ok'])
        self.assertEqual(dairyplan_admin.call(self.port, config, 'state')[1]['mode'], 'shadow')

    def test_run_full_protocol(self):
        self.http('run', {}, expected=409)
        self.setup_plan()
        self.assertIsNone(self.http('state')['manualRun'])
        self.http('run', {'command': 'not-supported'}, expected=400)
        self.http('run', {}, {'X-DairyPlan-DbId': 'another', 'X-DairyPlan-Epoch': '1'}, 409)
        self.http('run', {}, {'Origin': 'https://other.example'}, 403)
        with ThreadPoolExecutor(max_workers=4) as pool:
            runs = list(pool.map(lambda _: self.http('run', {}), range(8)))
        self.assertEqual(len({r['runId'] for r in runs}), 1)
        self.assertEqual(len({r['rev'] for r in runs}), 1)
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_run'), 1)
        binding = dict(self.binding, **IDENTITY)
        path = 'agent/run?' + urllib.parse.urlencode(binding)
        self.http(path, auth=self.admin, expected=403)
        self.http(path + '&scope=other', auth=self.agent, expected=400)
        self.http('agent/run?' + urllib.parse.urlencode(dict(binding, sourceEpoch='other')),
                  auth=self.agent, expected=409)
        db.init_db()
        self.assertEqual(self.http(path, auth=self.agent), runs[0])
        progress = dict(binding, runId=runs[0]['runId'], status='running')
        self.http('agent/run', dict(progress, expectedEpoch='old'), self.agent, 409)
        start = self.http('agent/run', progress, self.agent)
        self.assertEqual(start['status'], 'running')
        self.assertEqual(start, self.http('agent/run', progress, self.agent))
        self.assertEqual(start['manualRun'], self.http('days')['manualRun'])
        done = dict(progress, status='done', delivered=0, newEvents=0)
        self.http('agent/run', dict(done, delivered=True), self.agent, 422)
        finished = self.http('agent/run', done, self.agent)
        self.assertEqual(finished['manualRun']['result'], 'no_data')
        self.assertEqual(finished, self.http('agent/run', done, self.agent))
        self.assertEqual(finished, self.http('run', {}))
        self.assertEqual(finished, self.http('agent/run', progress, self.agent))
        self.http('agent/run', dict(done, delivered=1), self.agent, 409)
        self.assertIsNone(self.http(path, auth=self.agent)['manualRun'])
        self.assertEqual(self.http('days')['mode'], 'shadow')

    @unittest.skipUnless(shutil.which('node') and (APP / 'static' / 'dairyplan.js').exists(),
                         'Требуются клиент и Node.js')
    def test_http_projection_in_client_and_excel(self):
        from srv import excel_io
        if not hasattr(excel_io, '_dairyplan_report'):
            self.skipTest('Требуется модуль отчёта Excel')
        self.setup_plan()
        self.pair()
        self.intake(fed=180, dm=50, ref=20)
        self.live()
        self.manage('heads', date=DAY, groupId='g1', heads=5, sameCoverage=True)
        record = db.all_records('intake')[0]
        data = []
        query = dict(date_from=DAY, date_to=DAY)
        for step in ('accepted', 'disputed', 'resolved'):
            if step == 'disputed':
                self.send(3, close(end=at('06:41')))
            elif step == 'resolved':
                self.heartbeat(3)
                self.resolve()
            data.append(self.http('days'))
            report = excel_io._dairyplan_report(query)
            self.assertEqual(report[0][12], None if step == 'disputed' else 100)
            self.assertEqual(report[0][22], None if step == 'disputed' else 1.25)
        script = """
const assert = require('node:assert/strict');
const [rec, snaps] = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
const T = require(process.argv[1]), create = require(process.argv[2]);
const state = {dbId:snaps[0].dbId, epoch:snaps[0].epoch, outbox:[]};
let apiReply;
const D = create({state, invalidateDairyPlan(){}, api(){return Promise.resolve(apiReply)}}, T,
                 {setTimeout(){return 1}, clearTimeout(){}});
(async () => {
  for (let i=0; i<snaps.length; i++) {
    apiReply = snaps[i];
    state.rev = apiReply.rev;
    await D.refresh();
    assert.equal(D.day(rec.data.date, rec.data.group).kg, i === 1 ? null : 100);
    const calc = D.apply(T.intakeCalc(rec.data), rec.data, rec, true);
    if (i === 1) assert.ok(calc.milk == null && calc.fe == null);
    else assert.ok(calc.milk === 20 && calc.fe === 1.25);
  }
})().catch(e => { console.error(e); process.exitCode=1; });
"""
        proc = subprocess.run(['node', '-e', script, str(APP / 'static' / 'core.js'), str(APP / 'static' / 'dairyplan.js')],
                              input=json.dumps([record, data]), cwd=self.root, capture_output=True, text=True, timeout=10)
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_run_deadlines_error_and_new_data(self):
        self.setup_plan()
        for outcome in ('queued', 'running', 'error', 'updated'):
            request = self.http('run', {})
            progress = dict(self.binding, **IDENTITY, runId=request['runId'], status='running')
            if outcome != 'queued':
                self.clock.return_value += dt.timedelta(seconds=200)
                self.http('agent/run', progress, self.agent)
            if outcome in ('queued', 'running'):
                self.clock.return_value += dt.timedelta(seconds=301)
                dp.monitor()
                self.http('agent/run', progress, self.agent, 409)
                self.assertEqual(self.http('state')['manualRun']['result'], 'timeout')
            else:
                report = dict(progress, status='error' if outcome == 'error' else 'done', delivered=2, newEvents=1)
                response = self.http('agent/run', report, self.agent)
                self.assertEqual(response['manualRun']['result'], outcome)
            self.clock.return_value += dt.timedelta(seconds=16)
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_run'), 4)
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_event'), 0)

    def test_run_cancel_on_restore(self):
        self.setup_plan()
        run = self.http('run', {})
        backup = backups.backup_db('tmr-manual', True)
        backups.restore_backup_file(os.path.basename(backup))
        self.assertEqual(self.http('days')['manualRun']['status'], 'cancelled')
        self.http('agent/run', dict(self.binding, **IDENTITY, status='running', runId=run['runId']), self.agent, 409)
        self.http('run', {}, expected=409)

    def test_agent_file_to_projection(self):
        agent, journal, receiver, mses, raw = self.capture_fixture()
        self.assertIsNone(agent.cycle(journal, receiver, now=NOW))
        self.assertEqual(self.http('state')['observedThrough'], at('06:54'))
        journal.settings.inputs['combined'].write_bytes(raw)
        digest = hashlib.sha256(mses).hexdigest()
        for seq in (1, 2):
            (self.root / f'MSes-{seq}.tsv').write_bytes(mses)
        with journal.settings.capture['feed'].open('ab') as stream:
            stream.write(('\t'.join(['CHECK', '1', at('06:56'), DAY, 'am', at('06:55'), '1', '2',
                                     checksum(self.config), digest, '0', str(len(raw)),
                                     hashlib.sha256(raw).hexdigest()]) + '\n').encode('ascii'))
            stream.write(f'MARK\t2\t{NOW.isoformat()}\t{digest}\n'.encode('ascii'))
        self.assertIsNone(agent.cycle(journal, receiver, now=NOW))
        events = self.http('history?date=' + DAY + '&slot=am')['events']
        self.assertEqual([e['type'] for e in events], ['mses', 'groups'])
        group = events[1]['payload']
        self.assertTrue(group['verified'])
        self.assertEqual((group['msesSeq'], group['evidence']), (events[0]['seq'], 'capture-1'))
        self.assertEqual(journal.acknowledged(), 2, journal.manifest())
        status = self.http('state')
        self.assertEqual(status['observedThrough'], NOW.isoformat())
        self.assertEqual(status['archiveHash'], agent.fingerprint(journal.manifest()['events']))
        self.assertEqual([d['kg'] for d in self.http('days')['days']], [100, 50])
        # A second export of the same history is not an independent Check.
        with journal.settings.inputs['combined'].open('ab') as stream:
            stream.write(raw)
        self.assertIsNone(agent.cycle(journal, receiver, now=NOW))
        self.assertEqual(journal.high(), 2)
        self.assertEqual(self.http('state')['archiveHash'], status['archiveHash'])
        self.assertEqual([d['kg'] for d in self.http('days')['days']], [100, 50])

    def test_https_proxy(self):
        import ssl
        from srv import dairyplan_proxy
        openssl = shutil.which('openssl') or r'C:\Program Files\Git\usr\bin\openssl.exe'
        if not Path(openssl).is_file():
            self.skipTest('Нет OpenSSL для синтетического сертификата')
        cert, key = self.root / 'cert.pem', self.root / 'key.pem'
        cfg = self.root / 'test.cnf'
        cfg.write_text('[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ext\n[dn]\n'
                       'CN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1\n', encoding='ascii')
        subprocess.run([openssl, 'req', '-newkey', 'rsa:2048', '-nodes', '-x509', '-days', '1',
                        '-config', str(cfg), '-keyout', str(key), '-out', str(cert)],
                       cwd=self.root, check=True, capture_output=True)
        context = ssl.create_default_context(cafile=str(cert))
        proxy = dairyplan_proxy.Receiver(('127.0.0.1', 0), '127.0.0.1', self.port, cert, key)
        port = self.start_server(proxy)
        self.assertFalse(proxy.verify_request(None, ('192.0.2.1', 123)))
        self.setup_plan()

        def tls():
            return http.client.HTTPSConnection('127.0.0.1', port, timeout=5, context=context)

        self.http('config', {}, self.admin, 404, tls())
        self.http('import', {}, None, 403, tls())
        run = self.http('run', {})
        query = urllib.parse.urlencode(dict(self.binding, **IDENTITY))
        pending = self.http('agent/run?' + query, auth=self.agent, connection=tls())
        self.assertEqual(pending['runId'], run['runId'])
        started = self.http('agent/run', dict(self.binding, **IDENTITY, runId=run['runId'], status='running'),
                            self.agent, connection=tls())
        self.assertEqual(started['status'], 'running')
        ack = self.http('import', self.request(event(1)), self.agent, connection=tls())
        self.assertEqual(ack['result'], 'waiting_groups')
        self.http('import', self.request(event(2, batch())), self.agent, connection=tls())
        result = self.http('heartbeat', dict(self.binding, **IDENTITY, highSeq=2, observedThrough=NOW.isoformat()),
                           self.agent, connection=tls())
        self.assertEqual(result['contiguousSeq'], 2)
        self.assertEqual(self.row()['kg'], 100)


if __name__ == '__main__':
    unittest.main(verbosity=2)
