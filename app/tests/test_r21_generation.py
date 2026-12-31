"""R21/R17. Temporary profiles only, Handler and Store over pipes without sockets."""
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from contextlib import closing
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent)]
with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, TMR_DATA_DIR=tmp,
        TMR_CONFIG_PATH=str(Path(tmp) / 'config.json'), TMR_LOCAL_ONLY='1', TMR_NO_UPDATE_CHECK='1'):
    from srv import backups, db, state
    from srv.http_api import Handler


def walk(key, count=10):
    return dict(id=key, kind='walk', data=dict(date='2030-01-17', group='A', chewing=count))


def http(url, body=None):
    h = Handler.__new__(Handler)
    h.server = SimpleNamespace(server_port=12345)
    h.headers, h.path, h.pilot_receiver = {}, url, True
    h.check_request_security = lambda **_: None
    h.read_json = lambda: body
    reply = []
    h.send_json = lambda obj, status=200: reply.append((status, obj))
    (h.do_GET if body is None else h.do_POST)()
    return reply[0]


class Generation(unittest.TestCase):
    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(tmp)
        self.file = self.root / 'tmr.sqlite'
        self.enterContext(patch.dict(os.environ, TMR_DATA_DIR=tmp, TMR_CONFIG_PATH=str(self.root / 'config.json'),
                                    TMR_LOCAL_ONLY='1', TMR_NO_UPDATE_CHECK='1'))
        self.enterContext(patch.multiple(state, DATA=tmp, DB_PATH=str(self.file), CONFIG={}))
        for action in ('connect', 'connect_ex', 'bind'):
            self.enterContext(patch.object(socket.socket, action, side_effect=AssertionError('Unexpected socket')))
        db.init_db()

    def manual(self, path):
        self.assertFalse(Path(str(self.file) + '-wal').exists())
        shutil.copyfile(path, self.file)
        db.init_db()

    def clients(self, extra):
        db.push([walk('common')])
        copy = backups.backup_db('tmr-manual', True)
        db.push([walk('gone'), walk('shared', 11)])
        old = db.sync_since(0)
        statuses = []
        with subprocess.Popen(['node', str(HERE / 'r21_generation_client.cjs')], cwd=self.root,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding='utf-8') as p:
            for line in p.stdout:
                url, body = json.loads(line)
                if url == 'done':
                    results = body
                    break
                if url == 'replace':
                    self.manual(copy)
                    db.push([walk('other'), walk('shared', 22)] + [walk('later')] * extra)
                    head = db.sync_since(0)
                    reply = (200, {})
                else:
                    reply = http(url, body)
                    if url == '/api/push':
                        statuses.append(reply[0])
                p.stdin.write(json.dumps(reply) + '\n')
                p.stdin.flush()
            self.assertEqual(p.wait(timeout=10), 0)
        print(json.dumps(dict(old=old['rev'], head=head['rev'], epochChanged=head['epoch'] != old['epoch'],
                              push=statuses, clients=results)))
        self.assertEqual(head['dbId'], old['dbId'])
        self.assertEqual(head['rev'], old['rev'] + extra)
        self.assertNotEqual(head['epoch'], old['epoch'])
        self.assertEqual(statuses, [409])
        self.assertEqual(db.sync_since(0), head)
        self.assertEqual(len(results), 5)
        for outcome in results:
            wanted = sorted(r['id'] for r in head['records'])
            self.assertEqual(outcome['ids'], wanted)
            self.assertEqual(outcome['afterRestart'], wanted)
            self.assertEqual(outcome['queue'], 0)
            self.assertEqual(outcome['quarantined'], [] if outcome['name'] == 'clean' else [outcome['name']])
            self.assertEqual(outcome['archived'], ['gone', 'shared'])
            self.assertEqual((outcome['prior'], outcome['shared']), (11, 22))
            self.assertEqual(outcome['drafts'], [111])
            self.assertTrue(outcome['notice'])

    def test_equal_rev(self):
        self.clients(0)

    def test_higher_rev(self):
        self.clients(1)

    def test_normal_restart_delete_restore_and_previous_epochs(self):
        old = db.push([walk('a')])
        copy = backups.backup_db('tmr-manual', True)
        deleted = dict(walk('a'), rev=1, deleted=True, deleteOpId='remove')
        self.assertEqual(db.push([deleted])['saved'][0]['deleteStatus'], 'applied')
        db.restore_record('a')
        marker = Path(db._history_path()).read_bytes()
        os.utime(self.file, (1000000000, 1000000000))
        db.init_db()
        self.assertEqual(Path(db._history_path()).read_bytes(), marker)
        replay = db.push([deleted])
        self.assertEqual((replay['epoch'], replay['rev'], replay['saved'][0]['deleteStatus']), ('1', 3, 'replayed'))
        self.assertFalse(replay['saved'][0]['record']['deleted'])
        status, restored = http('/api/backup/restore', dict(name=Path(copy).name))
        self.assertEqual((status, restored['epoch'], restored['rev']), (200, '2', 1))
        self.assertTrue(restored['preRestore'].startswith('tmr-prerestore-'))
        db.init_db()
        self.assertEqual(db.sync_since(0)['epoch'], '2')
        for expected in ('3', '4'):
            self.manual(copy)
            head = db.sync_since(0)
            self.assertEqual(head['epoch'], expected)
            for ep in [None, '1', '2', str(int(expected)-1)]:
                body = dict(client=state.VERSION, records=[walk('stale')], expectedDbId=old['dbId'], expectedEpoch=ep)
                self.assertEqual(http('/api/push', body)[0], 409)
                self.assertEqual(http('/api/restore', dict(body, id='a', rev=1))[0], 409)
            self.assertEqual(db.sync_since(0), head)
            body = dict(client=state.VERSION, records=[walk('new')], expectedDbId=head['dbId'],
                        expectedEpoch=expected, expectedRev=head['rev'])
            self.assertEqual(http('/api/push', body)[0], 200)

    def test_legacy_first_open_without_marker_and_missing_or_broken_marker_later(self):
        db.push([walk('v2')])
        old = db.sync_since(0)
        path = Path(db._history_path())
        path.unlink()
        with closing(sqlite3.connect(self.file)) as con, con:
            con.execute("DELETE FROM meta WHERE k='history_stamp'")
            con.execute('DROP TABLE delete_receipt')
            con.execute('PRAGMA user_version=2')
        legacy = backups.backup_db('tmr-manual', True)
        db.init_db()
        self.assertEqual(db.sync_since(0), old)
        self.assertTrue(path.is_file())
        self.assertTrue(list(self.root.rglob('tmr-premigrate-*.sqlite')))
        db.push([walk('new')])
        self.manual(legacy)
        self.assertEqual(db.sync_since(0)['epoch'], '2')
        for missing in (True, False):
            old = db.sync_since(0)
            if missing:
                path.unlink()
            else:
                path.write_bytes(b'{invalid')
            db.init_db()
            new = db.sync_since(0)
            self.assertGreater(int(new['epoch']), int(old['epoch']))
            self.assertEqual(new['records'], old['records'])
            db.init_db()
            self.assertEqual(db.sync_since(0), new)

    def test_different_branch_with_identical_id_epoch_and_rev_at_startup(self):
        first = db.push([walk('same')])
        copy = backups.backup_db('tmr-manual', True)
        branch = self.root / 'branch'
        branch.mkdir()
        other = branch / self.file.name
        shutil.copyfile(copy, other)
        shutil.copyfile(db._history_path(), str(other) + '.history-checkpoint')
        with patch.multiple(state, DATA=str(branch), DB_PATH=str(other)):
            db.init_db()
            side = db.push([walk('fork')])
        here = db.push([walk('mine')])
        self.assertEqual((side['dbId'], side['epoch'], side['rev']), (first['dbId'], here['epoch'], here['rev']))
        self.manual(other)
        self.assertEqual(db.sync_since(0)['epoch'], '2')
        self.assertEqual([r['id'] for r in db.all_records('walk')], ['same', 'fork'])

    def test_checkpoint_io_failure_and_interrupted_commit(self):
        old = db.push([walk('a')])
        with patch.object(os, 'replace', side_effect=PermissionError('synthetic')), self.assertRaises(PermissionError):
            db.push([walk('failed')])
        db.init_db()
        self.assertEqual(db.sync_since(0)['rev'], 1)
        self.assertEqual(db.sync_since(0)['epoch'], old['epoch'])
        original = db.checkpoint_history

        def interrupt(con):
            original(con)
            raise RuntimeError('before commit')

        with patch.object(db, 'checkpoint_history', interrupt), self.assertRaisesRegex(RuntimeError, 'before commit'):
            db.push([walk('interrupted')])
        db.init_db()
        head = db.sync_since(0)
        # Отказ до COMMIT — гарантированный откат: метки возвращены, поколение прежнее.
        self.assertEqual((head['rev'], head['epoch']), (1, old['epoch']))
        self.assertEqual([r['id'] for r in head['records']], ['a'])
        db.init_db()
        self.assertEqual(db.sync_since(0), head)

        class CommitFails(sqlite3.Connection):
            def execute(self, sql, *args):
                if sql == 'COMMIT':
                    raise sqlite3.OperationalError('synthetic disk I/O error')
                return super().execute(sql, *args)

        # Исход самого COMMIT неизвестен: расхождение меток обязано сменить поколение.
        connect = sqlite3.connect
        with patch.object(sqlite3, 'connect', lambda *a, **k: connect(*a, factory=CommitFails, **k)), \
                self.assertRaises(sqlite3.OperationalError):
            db.push([walk('unknown')])
        db.init_db()
        unknown = db.sync_since(0)
        self.assertGreater(int(unknown['epoch']), int(head['epoch']))
        self.assertEqual(unknown['records'], head['records'])

    def test_local_agent_manual_replace_after_operator_only_change(self):
        import test_dp_recovery_local as local_test
        lab = local_test.LocalRecovery()
        self.addCleanup(lab.doCleanups)
        lab.setUp()

        def loop(journal, receiver, log, stop):
            return local_test.run_background(journal, local_test.InProcess(), log, stop=stop)

        def wait_for_receipts(expected):
            lab.wait()
            path = lab.session.worker.settings.journal
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline:
                if lab.sql('SELECT COUNT(*) FROM dp_receipt') == expected:
                    with closing(sqlite3.connect(path)) as con:
                        if con.execute('SELECT COUNT(*) FROM receipts').fetchone()[0] == expected:
                            return path
                time.sleep(.02)
            self.fail('Agent did not confirm the synthetic events')

        lab.background.side_effect = loop
        lab.setup(archiveDate=local_test.DAY)
        journal_path = wait_for_receipts(2)
        lab.session.close()
        copy = backups.backup_db('tmr-manual', True)
        old = db.push([walk('a')])
        dp_path = Path(local_test.store._marker_path())
        dp_stamp = dp_path.read_bytes()
        db.init_db()
        self.assertEqual(db.sync_since(0)['epoch'], old['epoch'])
        self.assertEqual(dp_path.read_bytes(), dp_stamp)
        self.assertFalse(Path(state.DB_PATH + '-wal').exists())
        shutil.copyfile(copy, state.DB_PATH)
        db.init_db()
        db.push([walk('b'), walk('c')])
        lab.restart()
        lab.bind()
        self.assertTrue(local_test.dp.status()['paused'])
        self.assertFalse(lab.info()['running'])
        self.assertNotEqual(lab.binding['expectedEpoch'], old['epoch'])
        self.assertEqual(lab.sql('SELECT COUNT(*) FROM dp_receipt'), 2)
        self.assertEqual(local_test.quick._read_profile()['epoch'], old['epoch'])
        lab.reconcile()
        self.assertEqual(wait_for_receipts(4), journal_path)
        self.assertEqual(local_test.quick._read_profile()['epoch'], lab.binding['expectedEpoch'])
        self.assertEqual(lab.sql('SELECT COUNT(*) FROM dp_receipt'), 4)
        self.assertEqual(lab.sql('SELECT COUNT(*) FROM dp_event'), 2)

    def test_full_crash_with_reader(self):
        old = db.push([walk('a')])
        child = """
import os, sys
sys.path.insert(0, sys.argv[1])
from srv import db
original = db.set_server_seq
def check(con, seq):
    assert con.execute('pragma synchronous').fetchone()[0] == 2
    assert con.execute('pragma journal_mode').fetchone()[0] == 'wal'
    original(con, seq)
db.set_server_seq = check
assert db.push([dict(id='a', kind='walk', data={}, deleted=True, rev=1, deleteOpId='op')])['rev'] == 2
assert db.restore_record('a')['rev'] == 3
assert db.push([dict(id='b', kind='walk', data={'chewing': 20})])['rev'] == 4
os._exit(73)
"""
        with db.db_tx() as reader:
            sql = 'select count(*) from rec'
            self.assertEqual(reader.execute(sql).fetchone()[0], 1)
            proc = subprocess.run([sys.executable, '-I', '-B', '-c', child, str(HERE.parent)], cwd=self.root,
                                  capture_output=True, timeout=20)
            self.assertEqual(proc.returncode, 73, proc.stderr)
            self.assertEqual(reader.execute(sql).fetchone()[0], 1)
            wal = Path(str(self.file) + '-wal').stat().st_size
            self.assertGreater(wal, 32)
            self.assertEqual(db.sync_since(0)['rev'], 4)
        db.init_db()
        new = db.sync_since(0)
        self.assertEqual((new['epoch'], new['rev']), (old['epoch'], 4))
        self.assertEqual([(r['id'], r['rev']) for r in new['records']], [('a', 3), ('b', 4)])
        self.assertEqual(len(db.record_history('a')['versions']), 2)
        with db.db_tx() as con:
            self.assertEqual(con.execute('pragma integrity_check').fetchone()[0], 'ok')
            self.assertEqual(con.execute('select count(*) from delete_receipt').fetchone()[0], 1)
        print(f'WAL FULL exit=73 reader=1 walBytes={wal} reopened=4 history=2 receipts=1 integrity=ok')

    def test_write_sample(self):
        samples = []
        with db.db_tx() as reader:
            reader.execute('select * from rec').fetchall()
            for i in range(60):
                start = time.perf_counter()
                db.push([walk(str(i))])
                samples.append((time.perf_counter() - start) * 1000)
        samples.sort()
        print(f'60 synthetic single-row FULL pushes, reader open, ms median={samples[30]:.2f} p95={samples[56]:.2f}')


if __name__ == '__main__':
    unittest.main()
