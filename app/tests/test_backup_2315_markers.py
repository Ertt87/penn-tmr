"""2.3.15: контрольные метки DairyPlan и истории (V14, V23). Только временные папки.

Откат проверяется с вызовом dairyplan_store.marker_guard из db_tx (docs/backup-checkpoint-2315.md).
Пока его нет в srv/db.py, подставляется та же функция отсюда, а test_db_tx_calls_the_guard пропускается.
"""
import builtins
import contextlib
import datetime as dt
import inspect
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, TMR_DATA_DIR=tmp,
        TMR_CONFIG_PATH=str(Path(tmp) / 'config.json'), TMR_LOCAL_ONLY='1', TMR_NO_UPDATE_CHECK='1'):
    from srv import dairyplan_rules as rules, dairyplan_store as store, db, state

HOOKED = 'marker_guard' in inspect.getsource(db.db_tx)


@contextlib.contextmanager
def guarded_db_tx(write=False, durable=None, *, initializing=False):
    """db.db_tx с предлагаемым вызовом."""
    if durable is None:
        durable = write
    con = sqlite3.connect(state.DB_PATH, timeout=15, isolation_level=None)
    con.row_factory = sqlite3.Row
    try:
        con.execute('PRAGMA busy_timeout = 15000')
        con.execute('PRAGMA synchronous = FULL' if durable else 'PRAGMA synchronous = NORMAL')
        con.execute('BEGIN IMMEDIATE' if write else 'BEGIN')
        try:
            with store.marker_guard(con, write) as committing:
                yield con
                if con.in_transaction:
                    if write and not initializing and con.total_changes:
                        db.checkpoint_history(con)
                    committing()
                    con.execute('COMMIT')
        except BaseException:
            if con.in_transaction:
                con.execute('ROLLBACK')
            raise
    finally:
        con.close()


NOW = dt.datetime(2030, 1, 17, 12, tzinfo=dt.timezone.utc)


class Markers(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.live = self.root / 'tmr.sqlite'
        self.enterContext(patch.multiple(state, DATA=str(self.root), DB_PATH=str(self.live), CONFIG={}))
        if not HOOKED:
            self.enterContext(patch.object(db, 'db_tx', guarded_db_tx))
        db.init_db()
        self.write()

    def write(self, after=None):
        """Изменяющая операция DairyPlan: журнал, метка DairyPlan, метка истории, COMMIT."""
        with state.LOCK, db.db_tx(write=True, durable=True) as con:
            j = store.Journal(con, NOW)
            j.log('synthetic', {})
            j.finish()
            if after:
                after()

    def state(self):
        with db.db_tx(write=True) as con:
            j = store.Journal(con, NOW)
            result = (j.epoch, j.rev, j.rt['paused'], j.rt['reason'])
            j.finish()
        return result

    def markers(self):
        return Path(store._marker_path()).read_bytes(), Path(db._history_path()).read_bytes()

    def assert_no_trace(self, action, error):
        before, markers = self.state(), self.markers()
        with self.assertRaises(error):
            action()
        self.assertEqual(self.markers(), markers)
        db.init_db()
        self.assertEqual(self.state(), before)

    def test_db_tx_calls_the_guard(self):
        if not HOOKED:
            self.skipTest('srv/db.py ещё не вызывает marker_guard: см. docs/backup-checkpoint-2315.md')

    def test_history_marker_busy(self):
        real = os.replace

        def busy(src, dst):
            if str(dst).endswith('.history-checkpoint'):
                raise PermissionError('synthetic')
            return real(src, dst)

        def action():
            with patch.object(os, 'replace', busy):
                self.write()

        self.assert_no_trace(action, PermissionError)

    def test_error_after_both_markers_before_commit(self):
        real = db.checkpoint_history

        def interrupt(con):
            real(con)
            raise sqlite3.OperationalError('synthetic')

        def action():
            with patch.object(db, 'checkpoint_history', interrupt):
                self.write()

        self.assert_no_trace(action, sqlite3.OperationalError)

    def test_error_after_dairyplan_marker(self):
        def fail():
            raise RuntimeError('synthetic')

        self.assert_no_trace(lambda: self.write(fail), RuntimeError)

    def test_unknown_commit_outcome_stays_protected(self):
        class CommitFails(sqlite3.Connection):
            def execute(self, sql, *args):
                if sql == 'COMMIT':
                    raise sqlite3.OperationalError('disk I/O error')
                return super().execute(sql, *args)

        before, markers = self.state(), self.markers()
        connect = sqlite3.connect
        with patch.object(sqlite3, 'connect', lambda *a, **k: connect(*a, factory=CommitFails, **k)):
            with self.assertRaises(sqlite3.OperationalError):
                self.write()
        for old, new in zip(markers, self.markers()):
            self.assertNotEqual(old, new)
        epoch, _, paused, reason = self.state()
        self.assertGreater(int(epoch), int(before[0]))
        self.assertEqual((paused, reason), (True, 'rollback'))

    def test_process_death_before_commit_stays_protected(self):
        """Умерший процесс метки не возвращает: по ним нельзя отличить обрыв COMMIT от отката базы."""
        epoch, rev = self.state()[:2]
        child = """
import os, sys
sys.path.insert(0, sys.argv[1])
from srv import db, state
state.DATA, state.DB_PATH = sys.argv[2], os.path.join(sys.argv[2], 'tmr.sqlite')
original = db.checkpoint_history
def die(con):
    original(con)
    os._exit(73)
db.checkpoint_history = die
db.push([dict(id='lost', kind='walk', data={})])
"""
        env = dict(os.environ, TMR_DATA_DIR=str(self.root), TMR_LOCAL_ONLY='1')
        proc = subprocess.run([sys.executable, '-I', '-B', '-c', child, str(HERE.parent), str(self.root)],
                              cwd=self.root, env=env, capture_output=True, timeout=30)
        self.assertEqual(proc.returncode, 73, proc.stderr)
        db.init_db()
        self.assertEqual(db.all_records('walk'), [])
        got = self.state()
        self.assertGreater(int(got[0]), int(epoch))
        self.assertTrue(got[2])

    def test_real_replacement_is_still_detected(self):
        copy = self.root / 'old.sqlite'
        with contextlib.closing(sqlite3.connect(self.live)) as src, contextlib.closing(sqlite3.connect(copy)) as dst:
            src.backup(dst)
        self.write()
        epoch = self.state()[0]
        shutil.copyfile(copy, self.live)
        got = self.state()
        self.assertGreater(int(got[0]), int(epoch))
        self.assertEqual(got[2:], (True, 'rollback'))

    def test_missing_or_damaged_marker_is_a_mismatch(self):
        for damage in (lambda p: p.unlink(), lambda p: p.write_bytes(b'{'), lambda p: p.write_bytes(b'\xff')):
            epoch = self.state()[0]
            damage(Path(store._marker_path()))
            got = self.state()
            self.assertGreater(int(got[0]), int(epoch))
            self.assertEqual(got[3], 'rollback')

    def locked(self, failures):
        real, left = builtins.open, [failures]
        path = store._marker_path()

        def opener(file, mode='r', *args, **kwargs):
            if file == path and 'r' in mode and left[0]:
                left[0] -= 1
                raise PermissionError('synthetic sharing violation')
            return real(file, mode, *args, **kwargs)

        return patch.object(builtins, 'open', opener)

    def test_briefly_busy_marker_is_read_again(self):
        before = self.state()
        with self.locked(2):
            self.assertEqual(self.state(), before)

    def test_unavailable_marker_rejects_without_new_epoch(self):
        before, markers = self.state(), self.markers()
        with self.locked(10 ** 6):
            with self.assertRaises(rules.Error) as caught:
                self.state()
            self.assertIsNone(store._read_marker())
        self.assertEqual((caught.exception.code, caught.exception.status), ('unavailable', 503))
        self.assertEqual((self.state(), self.markers()), (before, markers))

    def test_confirmation_is_not_carried_to_another_group(self):
        """V24: подтверждённое поголовье не переходит на другую группу вместе со строкой."""
        intake = dict(id='row', kind='intake', data=dict(date='2030-01-17', group='A', heads=50))
        db.push([dict(id='settings', kind='settings', data=dict(groups=['A', 'B'], groupKeys={'A': 'new:a', 'B': 'new:b'}))])
        rev = db.push([intake])['rev']
        with db.db_tx(write=True) as con:
            con.execute("INSERT INTO dp_group VALUES('ga','new:a','A')")
            con.execute("INSERT INTO dp_heads VALUES('2030-01-17','ga','row',?,50)", (rev,))
        db.push([dict(intake, rev=rev, data=dict(intake['data'], group='B'))])
        with db.db_tx() as con:
            rows = [tuple(r) for r in con.execute('SELECT gid,intake_rev FROM dp_heads')]
        self.assertEqual(rows, [('ga', rev)])


if __name__ == '__main__':
    unittest.main()
