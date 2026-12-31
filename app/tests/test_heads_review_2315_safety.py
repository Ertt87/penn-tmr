"""Независимый контроль V01, V14, V20, V23 на временных базах с выдуманными записями.

python -B -X utf8 app/tests/test_heads_review_2315_safety.py
"""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import contextlib
import hashlib
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import types
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_dairyplan_server as fixture
from srv import backups, db, kepler, state, weather

DAY = fixture.DAY


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def intake(rid, fed, group='A'):
    return dict(id=rid, kind='intake', author='op', data=dict(date=DAY, group=group, heads=50, fed=fed, dm=50),
                updatedAt=DAY + 'T06:00:00Z')


def live_rows():
    return {r['id']: r['data']['fed'] for r in db.all_records('intake')}


def identity():
    with db.db_tx() as con:
        return db.db_id(con), db.db_epoch(con), db.get_server_seq(con)


def markers():
    return tuple(Path(p).read_bytes() if os.path.exists(p) else None
                 for p in (db._history_path(), state.DB_PATH + '.dairyplan-checkpoint'))


class Temp(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.config = self.root / 'config.json'
        for ctx in (patch.object(state, 'DATA', tmp.name),
                    patch.object(state, 'DB_PATH', str(self.root / 'tmr.sqlite')),
                    patch.object(state, 'CONFIG', {}),
                    patch.dict(os.environ, {'TMR_CONFIG_PATH': str(self.config)})):
            ctx.start()
            self.addCleanup(ctx.stop)


class TestV01Restore(Temp):
    """Десять копий «перед откатом», восстанавливается самая старая: ротация не должна уничтожить источник."""

    def setUp(self):
        super().setUp()
        db.init_db()
        self.bdir = self.root / 'backup'
        db.push([intake('old', 1800)])
        manual = Path(backups.backup_db(prefix='tmr-manual', force=True))
        self.copies = [self.bdir / ('tmr-prerestore-202001%02d-070000.sqlite' % i) for i in range(1, 11)]
        for path in self.copies:
            shutil.copyfile(manual, path)
        self.source = self.copies[0]
        db.push([intake('fresh', 1900)])
        self.before = identity(), live_rows(), markers()
        self.hashes = {p: sha(p) for p in self.copies}

    def assert_copies_intact(self):
        self.assertEqual({p: sha(p) for p in self.copies}, self.hashes)

    def assert_live_unchanged(self):
        self.assertEqual((identity(), live_rows(), markers()), self.before)
        db.init_db()                                              # перезапуск не объявляет откат
        self.assertEqual(identity(), self.before[0])

    def test_oldest_of_ten(self):
        did, old_epoch, old_rev = self.before[0]
        result = backups.restore_backup_file(self.source.name)
        self.assertTrue(result['ok'])
        self.assertEqual(live_rows(), {'old': 1800})
        self.assertEqual(result['dbId'], did)
        self.assertGreater(int(result['epoch']), int(old_epoch))
        self.assert_copies_intact()
        safety = self.bdir / result['preRestore']
        self.assertNotIn(safety, self.copies)
        with contextlib.closing(sqlite3.connect(safety)) as con:
            self.assertEqual(sorted(r[0] for r in con.execute('SELECT id FROM rec WHERE deleted=0')), ['fresh'])                 # 'old' ушла в корзину: те же сутки и группа
        self.assertIsNone(backups._read_pins() or None)
        with self.assertRaises(state.HttpError) as stale:         # старая эпоха не пишет
            db.push([intake('late', 1)], expected_db_id=did, expected_epoch=old_epoch)
        self.assertEqual(stale.exception.status, 409)
        db.push([intake('new', 2000, 'B')], expected_db_id=did, expected_epoch=result['epoch'])
        db.init_db()
        self.assertEqual((live_rows(), identity()[1]), ({'old': 1800, 'new': 2000}, result['epoch']))

    def test_bad_sources_change_nothing(self):
        garbage = self.bdir / 'tmr-manual-20200101-000001.sqlite'
        garbage.write_bytes(b'not a database' * 100)
        foreign = self.bdir / 'tmr-manual-20200101-000002.sqlite'
        with contextlib.closing(sqlite3.connect(foreign)) as con:
            con.execute('CREATE TABLE t(x)')
            con.commit()
        empty = self.bdir / 'tmr-manual-20200101-000003.sqlite'
        empty.write_bytes(b'')
        missing = self.bdir / 'tmr-manual-20200101-000004.sqlite'
        names = sorted(os.listdir(self.bdir))
        for path, status in ((garbage, 422), (foreign, 422), (empty, 422), (missing, 404)):
            with self.subTest(path.name), self.assertRaises(state.HttpError) as caught:
                backups.restore_backup_file(path.name)
            self.assertEqual(caught.exception.status, status)
        self.assertEqual(sorted(os.listdir(self.bdir)), names)    # ни страховочных копий, ни пустых файлов
        self.assert_copies_intact()
        self.assert_live_unchanged()

    def test_safety_copy_failure_keeps_source_through_later_rotation(self):
        with patch.object(backups, 'backup_db', side_effect=OSError('disk full')), self.assertRaises(OSError):
            backups.restore_backup_file(self.source.name)
        self.assert_copies_intact()
        self.assert_live_unchanged()
        for _ in range(3):
            backups.backup_db(prefix='tmr-prerestore', force=True)
        self.assertEqual(sha(self.source), self.hashes[self.source])

    def test_failures_while_applying_keep_live_base(self):
        for name, target in (('generation', 'srv.dairyplan_store.prepare_restore'),
                             ('copy', 'srv.backups._copy_database')):
            with self.subTest(name):
                with patch(target, side_effect=sqlite3.OperationalError('disk full')), \
                        self.assertRaises(state.HttpError) as caught:
                    backups.restore_backup_file(self.source.name)
                self.assertEqual(caught.exception.status, 500)
                self.assertEqual(sha(self.source), self.hashes[self.source])
                self.assert_live_unchanged()

    def test_failure_after_copy_keeps_both_copies(self):
        with patch.object(db, 'init_db', side_effect=sqlite3.OperationalError('busy')), \
                self.assertRaises(state.HttpError) as caught:
            backups.restore_backup_file(self.source.name)
        self.assertEqual(caught.exception.status, 500)
        self.assertEqual(sha(self.source), self.hashes[self.source])
        self.assertIn(backups._path_key(str(self.source)), backups._read_pins())
        db.init_db()
        self.assertEqual(live_rows(), {'old': 1800})
        self.assertGreater(int(identity()[1]), int(self.before[0][1]))


class TestV20Config(Temp):
    def on_disk(self):
        import json
        return json.loads(self.config.read_text(encoding='utf-8'))

    def test_three_real_settings_paths_at_once(self):
        db.init_db()
        real = state._replace_config

        def slow(tmp_path, path):
            time.sleep(0.1)                # без общей блокировки соседи успели бы прочитать прежний файл
            real(tmp_path, path)

        extra = self.root / 'mirror'
        with patch.object(state, '_replace_config', slow), ThreadPoolExecutor(3) as pool:
            jobs = [pool.submit(weather.configure_weather, None, True),
                    pool.submit(backups.configure_backup_dir, str(extra)),
                    pool.submit(kepler.configure_kepler, '', None, True)]
            for job in jobs:
                job.result(timeout=30)
        saved = self.on_disk()
        self.assertTrue({'weather', 'backup_dir', 'kepler'} <= set(saved))
        for key in ('weather', 'backup_dir', 'kepler'):
            self.assertEqual(saved[key], state.CONFIG[key], key)

    def test_write_failure_changes_neither_memory_nor_file(self):
        state.save_config_updates({'backup_dir': 'before'})
        memory, raw = dict(state.CONFIG), self.config.read_bytes()
        with patch.object(state, '_replace_config', side_effect=OSError('disk full')), self.assertRaises(OSError):
            state.save_config_updates({'backup_dir': 'after'})
        self.assertEqual((state.CONFIG, self.config.read_bytes()), (memory, raw))
        self.assertEqual(sorted(os.listdir(self.root)), ['config.json'])


class Journal(fixture.Fixture):
    def setUp(self):
        super().setUp()
        self.setup_plan()

    def events(self):
        return self.sql('SELECT COUNT(*) FROM dp_event')

    def health(self):
        status = fixture.dp.status()
        return status['epoch'], status['paused'], status['reason']


class TestV14MarkerFailure(Journal):
    def test_failure_of_either_marker_restores_both(self):
        real = os.replace
        for suffix in ('.history-checkpoint', '.dairyplan-checkpoint'):
            with self.subTest(suffix):
                before, health = markers(), self.health()

                def replace(src, dst, suffix=suffix):
                    if str(dst).endswith(suffix):
                        raise PermissionError('busy')
                    return real(src, dst)

                with patch.object(os, 'replace', replace), self.assertRaises(PermissionError):
                    self.send(1)
                self.assertEqual((markers(), self.events()), (before, 0))
                self.assertEqual(self.health(), health)
        self.send(1)
        self.assertEqual(self.events(), 1)


class TestV23CommitPhase(Journal):
    """Настоящее соединение db_tx, отказ именно на COMMIT."""

    def commit_fails(self, *, committed):
        class Failing(sqlite3.Connection):
            def execute(self, sql, *args):
                if sql != 'COMMIT':
                    return super().execute(sql, *args)
                if committed:
                    super().execute(sql, *args)
                raise sqlite3.OperationalError('disk I/O error')

        return patch.object(db, 'sqlite3', types.SimpleNamespace(
            connect=lambda *a, **k: sqlite3.connect(*a, factory=Failing, **k), Row=sqlite3.Row,
            DatabaseError=sqlite3.DatabaseError, Error=sqlite3.Error))

    def test_unfinished_commit_requires_reconcile(self):
        before, epoch = markers(), self.health()[0]
        with self.commit_fails(committed=False), self.assertRaises(sqlite3.OperationalError):
            self.send(1)
        self.assertNotEqual(markers(), before)                    # исход неизвестен: метки не возвращаем
        self.assertEqual(self.events(), 0)
        self.assertEqual(self.health(), (str(int(epoch) + 1), True, 'rollback'))

    def test_finished_commit_with_lost_answer_is_not_a_rollback(self):
        health = self.health()
        with self.commit_fails(committed=True), self.assertRaises(sqlite3.OperationalError):
            self.send(1)
        self.assertEqual(self.events(), 1)
        self.assertEqual(self.health(), health)

    def test_interrupt_before_commit_restores_markers(self):
        before, health = markers(), self.health()
        real = db.checkpoint_history

        def interrupt(con):
            real(con)
            raise KeyboardInterrupt

        with patch.object(db, 'checkpoint_history', interrupt), self.assertRaises(KeyboardInterrupt):
            self.send(1)
        self.assertEqual((markers(), self.health(), self.events()), (before, health, 0))

    def test_process_death_between_marker_and_commit_stays_protected(self):
        epoch = self.health()[0]
        child = ('import os, sys\n'
                 'sys.path.insert(0, sys.argv[1])\n'
                 'from srv import db\n'
                 'real = db.checkpoint_history\n'
                 'def die(con):\n'
                 '    real(con)\n'
                 '    os._exit(7)\n'
                 'db.checkpoint_history = die\n'
                 "db.push([dict(id='x', kind='intake', data=dict(date='2030-01-17', group='A', heads=1))])\n")
        env = dict(os.environ, TMR_DATA_DIR=str(self.root), TMR_CONFIG_PATH=str(self.root / 'none.json'),
                   PYTHONDONTWRITEBYTECODE='1')
        done = subprocess.run([sys.executable, '-X', 'utf8', '-c', child, str(fixture.APP)], env=env,
                              capture_output=True, timeout=60)
        self.assertEqual(done.returncode, 7, done.stderr[-2000:])
        self.assertEqual(live_rows(), {})
        db.init_db()
        self.assertGreater(int(self.health()[0]), int(epoch))
        self.assertTrue(self.health()[1])


if __name__ == '__main__':
    unittest.main()
