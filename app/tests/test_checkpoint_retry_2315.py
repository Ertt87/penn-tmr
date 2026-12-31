"""2.3.15: ограниченный повтор os.replace в db.checkpoint_history при временном PermissionError.

Только изолированные синтетические данные и временные каталоги (BB_THREAD_STORAGE / tmpdir).
"""
import datetime as dt
import errno
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))


def _temp_root():
    base = os.environ.get('BB_THREAD_STORAGE')
    if base:
        os.makedirs(base, exist_ok=True)
        return base
    return None


with tempfile.TemporaryDirectory(prefix='checkpoint-retry-init-', dir=_temp_root()) as _tmp, patch.dict(
    os.environ,
    TMR_DATA_DIR=_tmp,
    TMR_CONFIG_PATH=str(Path(_tmp) / 'config.json'),
    TMR_LOCAL_ONLY='1',
    TMR_NO_UPDATE_CHECK='1',
):
    from srv import dairyplan_store as store, db, state


NOW = dt.datetime(2030, 1, 17, 12, tzinfo=dt.timezone.utc)
ALLOWED_DB_FILES = {
    'tmr.sqlite',
    'tmr.sqlite-wal',
    'tmr.sqlite-shm',
    'tmr.sqlite.history-checkpoint',
    'tmr.sqlite.dairyplan-checkpoint',
}


def walk(rid, chewing=10):
    return dict(id=rid, kind='walk', data=dict(date='2030-01-17', group='A', chewing=chewing))


class CheckpointHistoryRetry(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix='checkpoint-retry-2315-', dir=_temp_root())))
        self.live = self.root / 'tmr.sqlite'
        self.enterContext(patch.dict(
            os.environ,
            TMR_DATA_DIR=str(self.root),
            TMR_CONFIG_PATH=str(self.root / 'config.json'),
            TMR_LOCAL_ONLY='1',
            TMR_NO_UPDATE_CHECK='1',
        ))
        self.enterContext(patch.multiple(state, DATA=str(self.root), DB_PATH=str(self.live), CONFIG={}))
        db.init_db()
        self._dp_write()

    def _dp_write(self):
        with state.LOCK, db.db_tx(write=True, durable=True) as con:
            j = store.Journal(con, NOW)
            j.log('synthetic', {})
            j.finish()

    def _dp_state(self):
        with db.db_tx(write=True) as con:
            j = store.Journal(con, NOW)
            res = (j.epoch, j.rev, j.rt['paused'], j.rt['reason'])
            j.finish()
        return res

    def _markers(self):
        return Path(store._marker_path()).read_bytes(), Path(db._history_path()).read_bytes()

    def _assert_no_temp_files(self):
        actual = {p.name for p in self.root.iterdir()}
        extra = actual - ALLOWED_DB_FILES
        self.assertEqual(extra, set(), f'Обнаружены лишние временные файлы: {sorted(extra)}')

    def _patch_history_replace(self, fail_count, exc_factory=lambda: PermissionError(13, 'WinError 5 simulated lock')):
        real_replace = os.replace
        calls = []

        def fake_replace(src, dst):
            if str(dst).endswith('.history-checkpoint'):
                calls.append((src, dst))
                if len(calls) <= fail_count:
                    raise exc_factory()
            return real_replace(src, dst)

        return patch.object(os, 'replace', fake_replace), calls

    def test_transient_permission_error_recovers_after_one_two_and_five_failures(self):
        for fail_count in (1, 2, 5):
            with self.subTest(fail_count=fail_count):
                before_epoch = db.sync_since(0)['epoch']
                sleeps = []
                replace_patch, calls = self._patch_history_replace(fail_count)
                with replace_patch, patch.object(db.time, 'sleep', sleeps.append):
                    res = db.push([walk(f'ok_{fail_count}', chewing=10 + fail_count)])
                self.assertEqual(len(calls), fail_count + 1)
                self.assertEqual(sleeps, [0.05] * fail_count)
                self.assertLessEqual(sum(sleeps), 0.25)
                self.assertEqual(res['epoch'], before_epoch)
                self.assertTrue(any(r['id'] == f'ok_{fail_count}' for r in db.all_records('walk')))
                with db.db_tx(write=False) as con:
                    expected_marker = db._history_identity(con)
                actual_marker = json.loads(Path(db._history_path()).read_text(encoding='ascii'))
                self.assertEqual(actual_marker, expected_marker)
                self._assert_no_temp_files()
                db.init_db()
                self.assertEqual(db.sync_since(0)['epoch'], before_epoch)

    def test_consecutive_writes_with_transient_lock_succeed(self):
        """Сценарий из client-late-2315: запись сразу после push с краткой блокировкой .history-checkpoint."""
        res1 = db.push([walk('seq_1', chewing=12)])
        sleeps = []
        replace_patch, calls = self._patch_history_replace(2)
        with replace_patch, patch.object(db.time, 'sleep', sleeps.append):
            with state.LOCK, db.db_tx(write=True) as con:
                con.execute('delete from rec where rev > ?', (res1['rev'],))
                db.set_server_seq(con, res1['rev'])
                con.execute("insert or replace into meta(k, v) values('test_touch', '1')")
        self.assertEqual(len(calls), 3)
        self.assertEqual(sleeps, [0.05, 0.05])
        self._assert_no_temp_files()
        db.init_db()
        self.assertEqual(db.sync_since(0)['epoch'], res1['epoch'])

    def test_persistent_permission_error_fails_bounded_and_cleanly(self):
        before_sync = db.sync_since(0)
        before_dp = self._dp_state()
        before_markers = self._markers()
        sleeps = []
        replace_patch, calls = self._patch_history_replace(100)
        with replace_patch, patch.object(db.time, 'sleep', sleeps.append):
            with self.assertRaises(PermissionError):
                self._dp_write()
        self.assertEqual(len(calls), 6)
        self.assertEqual(sleeps, [0.05] * 5)
        self.assertLessEqual(sum(sleeps), 0.25)
        self._assert_no_temp_files()
        # Отказ до COMMIT: marker_guard вернул метку DairyPlan, метка истории не испорчена, поколение прежнее.
        self.assertEqual(self._markers(), before_markers)
        db.init_db()
        self.assertEqual(self._dp_state(), before_dp)
        self.assertEqual(db.sync_since(0), before_sync)

    def test_persistent_permission_error_real_wall_clock_is_short(self):
        replace_patch, calls = self._patch_history_replace(100)
        start = time.monotonic()
        with replace_patch:
            with self.assertRaises(PermissionError):
                db.push([walk('timed_fail')])
        elapsed = time.monotonic() - start
        self.assertEqual(len(calls), 6)
        self.assertLess(elapsed, 2.0)
        self._assert_no_temp_files()

    def test_non_permission_errors_are_not_retried_or_hidden(self):
        for exc_cls, factory in (
            (OSError, lambda: OSError(errno.EIO, 'synthetic I/O failure')),
            (RuntimeError, lambda: RuntimeError('synthetic unexpected failure')),
        ):
            with self.subTest(exc=exc_cls.__name__):
                before_dp = self._dp_state()
                before_markers = self._markers()
                sleeps = []
                replace_patch, calls = self._patch_history_replace(10, exc_factory=factory)
                with replace_patch, patch.object(db.time, 'sleep', sleeps.append):
                    with self.assertRaises(exc_cls):
                        self._dp_write()
                self.assertEqual(len(calls), 1)
                self.assertEqual(sleeps, [])
                self._assert_no_temp_files()
                self.assertEqual(self._markers(), before_markers)
                db.init_db()
                self.assertEqual(self._dp_state(), before_dp)

    def test_definite_rollback_after_retried_checkpoint_restores_markers(self):
        before_dp = self._dp_state()
        before_markers = self._markers()
        orig_checkpoint = db.checkpoint_history
        sleeps = []
        replace_patch, calls = self._patch_history_replace(2)
        calls_after_checkpoint = []

        def checkpoint_then_fail(con):
            orig_checkpoint(con)
            calls_after_checkpoint.append(len(calls))
            raise sqlite3.OperationalError('synthetic pre-commit abort')

        with replace_patch, patch.object(db.time, 'sleep', sleeps.append), \
                patch.object(db, 'checkpoint_history', checkpoint_then_fail):
            with self.assertRaises(sqlite3.OperationalError):
                self._dp_write()

        # 3 попытки в checkpoint_history (2 сбоя + успех) и 1 замена в marker_guard._undo_history для возврата метки.
        self.assertEqual(calls_after_checkpoint, [3])
        self.assertEqual(len(calls), 4)
        self.assertEqual(sleeps, [0.05, 0.05])
        self._assert_no_temp_files()
        # Определённый откат до COMMIT: marker_guard вернул обе метки, поколение не изменилось.
        self.assertEqual(self._markers(), before_markers)
        db.init_db()
        self.assertEqual(self._dp_state(), before_dp)

    def test_unknown_commit_after_retried_checkpoint_bumps_epoch_fail_closed(self):
        before_dp = self._dp_state()
        before_markers = self._markers()
        sleeps = []
        replace_patch, calls = self._patch_history_replace(2)

        class CommitFails(sqlite3.Connection):
            def execute(self, sql, *args):
                if sql == 'COMMIT':
                    raise sqlite3.OperationalError('synthetic disk I/O on COMMIT')
                return super().execute(sql, *args)

        real_connect = sqlite3.connect
        with replace_patch, patch.object(db.time, 'sleep', sleeps.append), \
                patch.object(sqlite3, 'connect', lambda *a, **k: real_connect(*a, factory=CommitFails, **k)):
            with self.assertRaises(sqlite3.OperationalError):
                self._dp_write()

        self.assertEqual(len(calls), 3)
        self.assertEqual(sleeps, [0.05, 0.05])
        self._assert_no_temp_files()
        # После committing() исход COMMIT неизвестен: обе метки остаются новыми, срабатывает смена поколения и пауза.
        after_markers = self._markers()
        self.assertNotEqual(after_markers[0], before_markers[0])
        self.assertNotEqual(after_markers[1], before_markers[1])
        epoch, _, paused, reason = self._dp_state()
        self.assertGreater(int(epoch), int(before_dp[0]))
        self.assertEqual((paused, reason), (True, 'rollback'))


if __name__ == '__main__':
    unittest.main()
