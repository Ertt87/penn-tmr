"""2.3.15: восстановление из копии (V01) и общая запись config.json (V20). Только временные папки."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import datetime
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, TMR_DATA_DIR=tmp,
        TMR_CONFIG_PATH=str(Path(tmp) / 'config.json'), TMR_LOCAL_ONLY='1', TMR_NO_UPDATE_CHECK='1'):
    from srv import backups, db, state


def walk(key):
    return dict(id=key, kind='walk', data=dict(date='2030-01-17', group='A', chewing=1))


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


class Lab(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.data = self.root / 'data'
        self.copies = self.data / 'backup'
        self.live = self.data / 'tmr.sqlite'
        self.extra = self.root / 'extra'
        self.enterContext(patch.dict(os.environ, TMR_CONFIG_PATH=str(self.root / 'config.json')))
        self.enterContext(patch.multiple(state, DATA=str(self.data), DB_PATH=str(self.live),
                                         CONFIG={'port': 8090, 'backup_dir': ''}))
        db.init_db()


class Restore(Lab):
    def archive(self, total):
        """В копии только old, в рабочей базе ещё и fresh. Рядом total копий «перед откатом»."""
        db.push([walk('old')])
        manual = Path(backups.backup_db(prefix='tmr-manual', force=True))
        rotating = [self.copies / ('tmr-prerestore-202601%02d-070000.sqlite' % i) for i in range(1, total + 1)]
        for path in rotating:
            shutil.copyfile(manual, path)
        db.push([walk('fresh')])
        return manual, rotating

    def ids(self, path=None):
        if path is None:
            return [r['id'] for r in db.all_records('walk')]
        with closing(sqlite3.connect(path)) as con:
            return [r[0] for r in con.execute('SELECT id FROM rec WHERE deleted=0 ORDER BY rev')]

    def names(self, folder=None):
        return sorted(p.name for p in (folder or self.copies).iterdir())

    def assert_released(self, path):
        moved = path.with_suffix('.moved')
        os.replace(path, moved)  # В Windows не проходит, пока открыт хоть один дескриптор.
        os.replace(moved, path)

    def test_oldest_and_second_of_nine_and_ten(self):
        for total, pick in ((9, 0), (10, 0), (10, 1), (10, None)):
            with self.subTest(total=total, pick=pick):
                self.setUp()
                manual, rotating = self.archive(total)
                source = manual if pick is None else rotating[pick]
                before, old_id = digest(source), db.sync_since(0)['dbId']
                result = backups.restore_backup_file(source.name)
                self.assertEqual(self.ids(), ['old'])
                self.assertEqual(result['dbId'], old_id)
                self.assertEqual(result['epoch'], '2')
                self.assertEqual(self.ids(self.copies / result['preRestore']), ['old', 'fresh'])
                self.assertEqual(digest(source), before)
                self.assert_released(source)
                for tail in ('-wal', '-shm'):
                    self.assertFalse(Path(str(source) + tail).exists(), tail)
                self.assertNotIn('restore-source.pin', self.names())

    def test_external_source_is_not_replaced_by_a_namesake(self):
        db.push([walk('old')])
        self.extra.mkdir()
        state.CONFIG['backup_dir'] = str(self.extra)
        moment = datetime.datetime(2030, 1, 2, 3, 4, 5)

        class Frozen(datetime.datetime):
            @classmethod
            def now(cls, tz=None):
                return moment

        source = self.extra / 'tmr-prerestore-20300102-030405.sqlite'
        shutil.copyfile(backups.backup_db(prefix='tmr-manual', force=True), source)
        db.push([walk('fresh')])
        before = digest(source)
        with patch.object(backups, 'datetime', SimpleNamespace(datetime=Frozen, date=datetime.date)):
            result = backups.restore_backup_file(source.name)
        self.assertEqual(self.ids(), ['old'])
        self.assertEqual(result['preRestore'], 'tmr-prerestore-20300102-030405-1.sqlite')
        self.assertFalse((self.copies / source.name).exists())
        self.assertEqual(digest(source), before)
        self.assert_released(source)

    def test_broken_local_copy_does_not_fall_back_to_external(self):
        db.push([walk('old')])
        self.extra.mkdir()
        state.CONFIG['backup_dir'] = str(self.extra)
        good = Path(backups.backup_db(prefix='tmr-manual', force=True))
        (good.parent / good.name).write_bytes(b'')
        db.push([walk('fresh')])
        head = db.sync_since(0)
        with self.assertRaises(state.HttpError):
            backups.restore_backup_file(good.name)
        self.assertEqual(db.sync_since(0), head)
        item = next(x for x in backups.backups_info()['backups'] if x['name'] == good.name)
        self.assertEqual((item['inLocal'], item['inExtra'], item['size']), (True, True, 0))

    def make(self, name, *statements, raw=None):
        path = self.copies / name
        self.copies.mkdir(exist_ok=True)
        if raw is not None:
            path.write_bytes(raw)
        else:
            with closing(sqlite3.connect(path)) as con:
                for sql in statements:
                    con.execute(sql)
                con.commit()
        return path

    def assert_refused(self, name, status):
        head, names, marker = db.sync_since(0), self.names(), Path(db._history_path()).read_bytes()
        with self.assertRaises(state.HttpError) as caught:
            backups.restore_backup_file(name)
        self.assertEqual(caught.exception.status, status)
        self.assertEqual((db.sync_since(0), self.names(), Path(db._history_path()).read_bytes()),
                         (head, names, marker))

    def test_bad_sources_change_nothing(self):
        _, rotating = self.archive(10)
        self.make('tmr-manual-20200101-000001.sqlite', raw=b'')
        self.make('tmr-manual-20200101-000002.sqlite', raw=b'not a database' * 100)
        self.make('tmr-manual-20200101-000003.sqlite', 'CREATE TABLE other(x)')
        self.make('tmr-manual-20200101-000004.sqlite', 'CREATE TABLE rec(x)')
        newer = self.copies / 'tmr-manual-20200101-000005.sqlite'
        shutil.copyfile(rotating[0], newer)
        with closing(sqlite3.connect(newer)) as con:
            con.execute('PRAGMA user_version=%d' % (state.SCHEMA_VERSION + 1))
        for n in range(1, 6):
            with self.subTest(n=n):
                self.assert_refused('tmr-manual-20200101-00000%d.sqlite' % n, 422)
        self.assert_refused('tmr-manual-20200101-999999.sqlite', 404)

    def test_source_that_vanished_is_not_created(self):
        self.archive(1)
        gone = self.copies / 'tmr-manual-20200101-000000.sqlite'
        with patch.object(backups, '_find_backup_file', return_value=str(gone)):
            self.assert_refused(gone.name, 404)
        self.assertFalse(gone.exists())

    def test_failed_safety_copy_stops_the_restore(self):
        _, rotating = self.archive(10)
        head, marker = db.sync_since(0), Path(db._history_path()).read_bytes()
        with patch.object(backups, 'backup_db', return_value=None), self.assertRaises(state.HttpError):
            backups.restore_backup_file(rotating[0].name)
        self.assertEqual((db.sync_since(0), Path(db._history_path()).read_bytes()), (head, marker))
        self.assertTrue(rotating[0].is_file())

    def rotate_again(self):
        backups.backup_db(prefix='tmr-prerestore', force=True)

    def test_failed_copy_keeps_base_source_and_generation(self):
        _, rotating = self.archive(10)
        head, marker = db.sync_since(0), Path(db._history_path()).read_bytes()
        with patch.object(backups, '_copy_database', side_effect=sqlite3.OperationalError('disk I/O error')):
            with self.assertRaisesRegex(state.HttpError, 'Текущая база не изменена'):
                backups.restore_backup_file(rotating[0].name)
        self.assertEqual(Path(db._history_path()).read_bytes(), marker)
        db.init_db()
        self.assertEqual(db.sync_since(0), head)  # ни ложного отката, ни смены эпохи
        self.rotate_again()
        self.assertTrue(rotating[0].is_file(), 'источник неудавшегося восстановления удалён ротацией')
        self.assert_released(rotating[0])
        backups.restore_backup_file(rotating[0].name)
        self.assertEqual(self.ids(), ['old'])
        self.assertNotIn('restore-source.pin', self.names())

    def test_error_after_the_copy_keeps_new_markers(self):
        _, rotating = self.archive(1)
        real = backups._copy_database

        def copied_then_failed(src, dst):
            real(src, dst)
            raise sqlite3.OperationalError('after commit')

        with patch.object(backups, '_copy_database', copied_then_failed):
            with self.assertRaisesRegex(state.HttpError, 'неизвестно'):
                backups.restore_backup_file(rotating[0].name)
        db.init_db()
        self.assertEqual((self.ids(), db.sync_since(0)['epoch']), (['old'], '2'))

    def test_crash_before_the_copy_stays_protected(self):
        _, rotating = self.archive(10)
        epoch = db.sync_since(0)['epoch']
        child = """
import os, sys
sys.path.insert(0, sys.argv[1])
from srv import backups, state
state.DATA, state.DB_PATH = sys.argv[2], os.path.join(sys.argv[2], 'tmr.sqlite')
backups._copy_database = lambda src, dst: os._exit(73)
backups.restore_backup_file(sys.argv[3])
"""
        env = dict(os.environ, TMR_DATA_DIR=str(self.data), TMR_LOCAL_ONLY='1')
        proc = subprocess.run([sys.executable, '-I', '-B', '-c', child, str(HERE.parent), str(self.data),
                               rotating[0].name], cwd=self.root, env=env, capture_output=True, timeout=30)
        self.assertEqual(proc.returncode, 73, proc.stderr)
        db.init_db()
        self.assertEqual(self.ids(), ['old', 'fresh'])
        self.assertGreater(int(db.sync_since(0)['epoch']), int(epoch))  # исход неизвестен процессу — сверка
        self.rotate_again()
        self.assertTrue(rotating[0].is_file())

    def test_open_failure_after_copy_keeps_source(self):
        _, rotating = self.archive(10)
        with patch.object(db, 'init_db', side_effect=PermissionError('synthetic')):
            with self.assertRaisesRegex(state.HttpError, 'уже перенесена'):
                backups.restore_backup_file(rotating[0].name)
        self.rotate_again()
        self.assertTrue(rotating[0].is_file())

    def test_new_copy_survives_clock_set_back(self):
        db.push([walk('old')])
        source = Path(backups.backup_db(prefix='tmr-manual', force=True))
        for i in range(1, 11):
            shutil.copyfile(source, self.copies / ('tmr-prerestore-209901%02d-070000.sqlite' % i))
        db.push([walk('fresh')])
        result = backups.restore_backup_file(source.name)
        self.assertEqual(self.ids(self.copies / result['preRestore']), ['old', 'fresh'])

    def test_unreadable_pin_list_deletes_nothing(self):
        _, rotating = self.archive(10)
        (self.copies / 'restore-source.pin').write_text('{', encoding='utf-8')
        self.rotate_again()
        self.assertTrue(all(p.is_file() for p in rotating))


class Config(Lab):
    def setUp(self):
        super().setUp()
        self.file = self.root / 'config.json'
        self.file.write_text('{"port": 8090}', encoding='utf-8')

    def disk(self):
        return json.loads(self.file.read_text('utf-8'))

    def test_second_writer_waits_and_both_sections_survive(self):
        entered, release = threading.Event(), threading.Event()
        real = os.replace

        def slow(src, dst):
            if not entered.is_set():
                entered.set()
                release.wait(10)
            return real(src, dst)

        with patch.object(os, 'replace', slow), ThreadPoolExecutor(2) as pool:
            first = pool.submit(state.save_config_updates, {'weather': {'place': 22}})
            self.assertTrue(entered.wait(10))
            second = pool.submit(state.save_config_updates, {'backup_dir': 'X'})
            with self.assertRaises(TimeoutError):
                second.result(0.3)
            release.set()
            first.result(10)
            second.result(10)
        self.assertEqual(self.disk(), {'port': 8090, 'weather': {'place': 22}, 'backup_dir': 'X'})

    def test_many_writers(self):
        with ThreadPoolExecutor(8) as pool:
            list(pool.map(lambda i: state.save_config_updates({'k%d' % i: i}), range(40)))
        self.assertEqual({k: v for k, v in self.disk().items() if k != 'port'}, {'k%d' % i: i for i in range(40)})

    def test_failed_write_leaves_memory_and_file(self):
        state.CONFIG['kepler'] = {'token': 'old'}
        before = self.file.read_bytes()
        for target, error in (('replace', PermissionError('busy')), ('fsync', OSError('full'))):
            with self.subTest(target=target), patch.object(os, target, side_effect=error), self.assertRaises(OSError):
                state.save_config_updates({'kepler': {'token': 'new'}, 'weather': {'place': 1}})
            self.assertEqual(state.CONFIG['kepler'], {'token': 'old'})
            self.assertNotIn('weather', state.CONFIG)
            self.assertEqual(self.file.read_bytes(), before)
            self.assertEqual(list(self.root.glob('config.json.tmp*')), [])

    def test_brief_windows_lock_is_retried(self):
        real, calls = os.replace, []

        def once_busy(src, dst):
            calls.append(1)
            if len(calls) == 1:
                raise PermissionError('busy')
            return real(src, dst)

        with patch.object(os, 'replace', once_busy):
            state.save_config_updates({'backup_dir': 'Y'})
        self.assertEqual(self.disk()['backup_dir'], 'Y')

    def test_runtime_secrets_are_never_dumped(self):
        state.CONFIG['dairyplan'] = dict(agentToken='synthetic-agent', adminToken='synthetic-admin')
        for exists in (True, False):
            if not exists:
                self.file.unlink()
            state.save_config_updates({'backup_dir': 'Z'})
            self.assertNotIn('synthetic-', self.file.read_text('utf-8'))
            self.assertNotIn('dairyplan', self.disk())


if __name__ == '__main__':
    unittest.main()
