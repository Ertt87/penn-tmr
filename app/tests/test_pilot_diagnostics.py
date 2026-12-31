"""Регрессии пилота. Для проверок EXE задайте TMR_TEST_PILOT_EXE на временную сборку."""
import http.client
import json
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_dairyplan_server as fixture
import test_dairyplan_pilot_ui as ui
import test_pilot_xlsx as xlsx
from srv import dairyplan as dp, dairyplan_rules as rules, db, pilot_xlsx, state
from srv.http_api import Handler, Server


class Diagnostics(fixture.Fixture):
    def test_regular_launch_metadata(self):
        with Server(('127.0.0.1', 0), Handler) as server, ui.serve(server):
            for frozen in (False, True):
                with patch.object(state, 'FROZEN', frozen):
                    client = http.client.HTTPConnection('127.0.0.1', server.server_port, timeout=5)
                    try:
                        client.request('GET', '/api/info')
                        info = json.loads(client.getresponse().read())
                    finally:
                        client.close()
                    self.assertEqual(info['launchMode'], 'exe' if frozen else 'source')
                    self.assertIs(info['pilotReceiver'], False)

    def test_book_access_and_other_errors(self):
        book = self.root / 'Книга.xlsx'
        book.write_bytes(b'broken')
        for method in ('stat', 'read_bytes'):
            with patch.object(Path, method, side_effect=PermissionError('Permission denied')):
                with self.assertRaisesRegex(ValueError, 'Закройте книгу.*чтение'):
                    pilot_xlsx.read_book(book)
        with patch.object(Path, 'read_bytes', side_effect=OSError('disk error')):
            with self.assertRaisesRegex(OSError, 'disk error'):
                pilot_xlsx.read_book(book)
        with self.assertRaisesRegex(ValueError, 'Повреждённая'):
            pilot_xlsx.read_book(book)
        with self.assertRaisesRegex(ValueError, 'существующий файл'):
            pilot_xlsx.read_book(self.root / 'Нет.xlsx')

    def test_regression_preserves_records_and_blocks_until_review(self):
        self.setup_plan()
        self.intake(milk=21)
        self.pair()
        self.heartbeat()
        start = dp.post('run', self.binding)
        dp.post('agent/run', dict(self.binding, **fixture.IDENTITY, runId=start['runId'],
                                  status='running', reasonCode='source_files_busy'))
        before = dp.status()
        records = db.sync_since(0)['records']
        with self.assertRaises(rules.Error) as exc:
            self.heartbeat(1)
        self.assertEqual((exc.exception.status, exc.exception.code), (409, 'checkpoint_regressed'))
        for after in (dp.status(), dp.days()):
            for key in ('dbId', 'epoch', 'highSeq', 'contiguousSeq'):
                self.assertEqual(after[key], before[key])
            self.assertTrue(after['paused'])
            self.assertEqual(after['reportedHighSeq'], 1)
            run = after['manualRun']
            self.assertEqual((run['status'], run['cancelReason']), ('cancelled', 'checkpoint_regressed'))
            self.assertIsNone(run['reasonCode'])
            self.assertIn('Архивы расходятся', run['message'])
            self.assertNotIn('смене базы', run['message'])
        self.assertEqual(dp.status()['archiveHash'], before['archiveHash'])
        self.assertEqual(db.sync_since(0)['records'], records)
        with self.assertRaises(rules.Error):
            dp.post('run', self.binding)
        for person, digest in [('Оператор', before['archiveHash']), ('Второй', '0' * 64)]:
            with self.assertRaises(rules.Error):
                self.manage('reconcile', highSeq=2, confirmedBy=person, archiveHash=digest)
            self.assertTrue(dp.status()['paused'])
        self.manage('reconcile', highSeq=2, confirmedBy='Второй', archiveHash=before['archiveHash'])
        self.assertFalse(dp.status()['paused'])
        self.assertNotIn('reportedHighSeq', dp.status())
        self.assertEqual(dp.status()['mode'], 'shadow')
        self.assertEqual(dp.status()['manualRun'], run)

    def test_time_regression(self):
        self.setup_plan()
        self.pair()
        self.heartbeat()
        dp.post('run', self.binding)
        with self.assertRaises(rules.Error):
            self.heartbeat(2, observedThrough=fixture.at('07:09'))
        self.assertEqual(dp.status()['reportedHighSeq'], dp.status()['highSeq'])
        self.assertEqual(dp.status()['manualRun']['cancelReason'], 'checkpoint_regressed')

    def test_sequence_conflict(self):
        self.setup_plan()
        self.send(1)
        dp.post('run', self.binding)
        with self.assertRaises(rules.Error):
            self.send(1, fixture.close(total='151'))
        run = dp.status()['manualRun']
        self.assertEqual(run['cancelReason'], 'sequence_conflict')
        self.assertIn('разные события', run['message'])

    def test_off_and_legacy_cancellation(self):
        self.setup_plan()
        dp.post('run', self.binding)
        self.manage('mode', mode='off')
        run = dp.status()['manualRun']
        self.assertEqual(run.pop('cancelReason'), 'off')
        self.assertIn('выключен', run['message'])
        run['message'] = 'Запрос отменён при остановке или смене базы'
        with db.db_tx(write=True) as con:
            con.execute('UPDATE dp_run SET body=?', (json.dumps(run),))
        self.assertEqual(dp.days()['manualRun']['message'], 'Запрос отменён')

    def test_restore_and_wrong_binding(self):
        self.setup_plan()
        dp.post('run', self.binding)
        backup = fixture.backups.backup_db('tmr-manual', True)
        fixture.backups.restore_backup_file(os.path.basename(backup))
        self.assertEqual(dp.status()['manualRun']['cancelReason'], 'restore')
        with self.assertRaises(rules.Error) as exc:
            dp.post('run', self.binding)
        self.assertEqual(exc.exception.code, 'database_changed')


@unittest.skipUnless(os.name == 'nt' and os.environ.get('TMR_TEST_PILOT_EXE'), 'Нужен временный EXE Windows')
class ReceiverExe(unittest.TestCase):
    setUp = xlsx.PilotExcelExe.setUp
    cli = xlsx.PilotExcelExe.cli
    serve = xlsx.PilotExcelExe.serve
    api = xlsx.PilotExcelExe.api

    def test_launch_and_exclusive_book_lock(self):
        import _winapi
        source, target, book = (self.base / name for name in ('Источник', 'Получатель', 'Книга.xlsx'))
        for profile in (source, target):
            self.cli('admin', 'init', profile)
        with self.serve(source):
            info = self.api('info')
            self.assertEqual(info['launchMode'], 'exe')
            self.assertIs(info['pilotReceiver'], True)
            self.assertIs(info['canSelfUpdate'], False)
            self.assertIsNone(info['updateHint'])
            self.api('update/check', status=404)
            self.api('update/apply', {}, status=404)
            self.assertIs(self.api('dairyplan/state')['allowLive'], False)
            self.api('push', dict(client=info['version'], records=[
                dict(id='settings', kind='settings', data=dict(groups=['Стенд'])),
                dict(id='i1', kind='intake', data=dict(group='Стенд', date='2026-11-23',
                                                       heads=10, fed=500, dm=40, ref=0, milk=21))]))
            book.write_bytes(self.api('export.xlsx'))
        with self.serve(target):
            self.assertEqual(self.api('sync')['rev'], 0)

        def files():
            return {p.relative_to(target): p.read_bytes() for p in target.rglob('*') if p.is_file()}

        before = files()
        args = ('--import', book, '--profile', target)
        for locked, expected in [(book, 'Закройте книгу'), (target / 'config.json', 'доступа к профилю')]:
            handle = _winapi.CreateFile(str(locked), 0x80000000, 0, 0, 3, 0, 0)
            try:
                with self.assertRaises(PermissionError):
                    locked.read_bytes()
                message = self.cli(*args, code=1)
                self.assertIn(expected, message)
                self.assertNotIn('Permission denied', message)
                self.assertNotIn('Errno', message)
            finally:
                _winapi.CloseHandle(handle)
            self.assertEqual(files(), before)
        self.assertIn('Импорт завершён', self.cli(*args))


if __name__ == '__main__':
    unittest.main()
