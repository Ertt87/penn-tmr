"""Регрессии серверного хранения и обмена на временных данных."""
from contextlib import redirect_stderr
from datetime import timedelta
from io import StringIO
import json
import unittest
from unittest.mock import patch

import test_backup_2315 as backup_fixture
import test_dairyplan_server as dp_fixture
import test_push_2315 as push_fixture
from srv import backups, dairyplan as dp, db, state


DAY = push_fixture.DAY
NEXT_DAY = '2030-01-18'
INTAKE = dict(date=DAY, group='X', heads=5, fed=140, dm=50)


class TestBackupMirror(backup_fixture.Lab):
    def test_force_mirror_refuses_overwrite_when_pins_unreadable(self):
        self.copies.mkdir(exist_ok=True)
        self.extra.mkdir()
        local = self.copies / 'tmr-20300117.sqlite'
        external = self.extra / local.name
        local.write_bytes(b'new local backup')
        original = b'external restore source'
        external.write_bytes(original)
        status = {'ok': None, 'error': '', 'at': ''}
        with (patch.dict(state.CONFIG, backup_dir=str(self.extra)),
              patch.object(state, 'EXT_BACKUP_STATUS', status),
              patch.object(backups, '_read_pins', return_value=None)):
            backups._mirror_backup_to_external(str(local), force=True)

        self.assertEqual((external.read_bytes(), status['ok'], bool(status['error'])),
                         (original, False, True), status)

    def test_mirror_creates_missing_file_when_pins_unreadable(self):
        self.copies.mkdir(exist_ok=True)
        local = self.copies / 'tmr-20300117.sqlite'
        local.write_bytes(b'local backup')
        status = {}
        with (patch.dict(state.CONFIG, backup_dir=str(self.extra)),
              patch.object(state, 'EXT_BACKUP_STATUS', status),
              patch.object(backups, '_read_pins', return_value=None)):
            external = backups._mirror_backup_to_external(str(local), force=True)
        self.assertEqual(external, str(self.extra / local.name))
        self.assertEqual((self.extra / local.name).read_bytes(), local.read_bytes())
        self.assertTrue(status['ok'], status)

    def test_restore_refuses_when_pin_file_stays_unavailable(self):
        db.push([backup_fixture.walk('old')])
        backups.backup_db(prefix='tmr-manual', force=True)
        source, = self.copies.glob('tmr-manual-*.sqlite')
        db.push([backup_fixture.walk('fresh')])
        before = db.sync_since(0)
        pin_file = self.copies / 'restore-source.pin'
        pin_file.write_text(json.dumps([backups._path_key(str(source))]), encoding='utf-8')
        copies = {file.name: file.read_bytes() for file in self.copies.iterdir()}

        with (patch.object(backups, 'open', create=True, side_effect=PermissionError('busy')) as reader,
              patch.object(backups.time, 'sleep') as sleep,
              self.assertRaisesRegex(state.HttpError, 'занят или недоступен.*Повторите восстановление') as error):
            backups.restore_backup_file(source.name)
        self.assertEqual(error.exception.status, 500)
        reader.assert_called_with(str(pin_file), encoding='utf-8')
        self.assertEqual(reader.call_count, 3)
        self.assertEqual(sleep.call_count, 2)
        self.assertEqual(db.sync_since(0), before)
        self.assertEqual({file.name: file.read_bytes() for file in self.copies.iterdir()}, copies)

    def test_restore_archives_corrupt_pins_and_protects_source(self):
        db.push([backup_fixture.walk('old')])
        backups.backup_db(prefix='tmr-manual', force=True)
        source, = self.copies.glob('tmr-manual-*.sqlite')
        source_pin = backups._path_key(str(source))
        pin_file = self.copies / 'restore-source.pin'
        apply_copy = backups._apply_copy
        archives = {}

        def check_pins_and_apply(*args):
            self.assertEqual(json.loads(pin_file.read_text(encoding='utf-8')), [source_pin])
            return apply_copy(*args)

        for broken in (b'{invalid pin list', b'{}', b'["path", 42]', b'\xff'):
            with self.subTest(broken=broken):
                db.push([backup_fixture.walk('fresh')])
                pin_file.write_bytes(broken)

                with (redirect_stderr(StringIO()) as log,
                      patch.object(backups, '_apply_copy', side_effect=check_pins_and_apply)):
                    result = backups.restore_backup_file(source.name)

                self.assertTrue(result['ok'])
                self.assertEqual(result['restored'], source.name)
                self.assertEqual([r['id'] for r in db.all_records('walk')], ['old'])
                self.assertFalse(pin_file.exists())
                archived, = set(self.copies.glob('restore-source.pin.corrupt.*')) - archives.keys()
                self.assertRegex(archived.name, r'^restore-source\.pin\.corrupt\.\d{8}-\d{6}-')
                self.assertEqual(archived.read_bytes(), broken)
                self.assertIn(str(archived), log.getvalue())
                archives[archived] = broken

        for day in range(1, 32):
            (self.copies / f'tmr-202601{day:02}.sqlite').write_bytes(b'rotation fixture')
        backups._rotate_backups(str(self.copies))
        self.assertFalse((self.copies / 'tmr-20260101.sqlite').exists())
        listed = {item['name'] for item in backups.backups_info()['backups']}
        self.assertIn(source.name, listed)
        for archived, original in archives.items():
            self.assertEqual(archived.read_bytes(), original)
            self.assertNotIn(archived.name, listed)
            with self.assertRaises(state.HttpError) as error:
                backups._find_backup_file(archived.name)
            self.assertEqual(error.exception.status, 400)


class TestIntakeMerge(push_fixture.Base):
    def _assert_separate_date_and_milk_edits(self, *, transfer_first):
        record = dict(id='sheet', kind='intake', protectIntakeDraft=True)
        seeded = db.push([dict(record, data=INTAKE)])
        rev = seeded['saved'][0]['rev']
        binding = dict(expected_db_id=seeded['dbId'], expected_epoch=seeded['epoch'],
                       expected_min_rev=seeded['rev'])
        transferred = dict(INTAKE, milk=30, milkDp={'kg': 150, 'heads': 5})
        moved = dict(INTAKE, date=NEXT_DAY)
        transfer = dict(record, rev=rev, data=transferred, author='DairyPlan', opId='transfer-milk')
        move = dict(record, rev=rev, data=moved, author='Date editor', opId='move-date')
        first, second = (transfer, move) if transfer_first else (move, transfer)
        db.push([first], **binding)
        self.assertEqual(self.row('sheet')['data'], first['data'])
        result = db.push([second], **binding)['saved'][-1]

        active = self.row('sheet')['data']
        conflict = result.get('conflict')
        self.assertIn(active, (transferred, moved),
                      f'Правки даты и надоя смешались. Действующая строка {active!r}, конфликт {conflict!r}')
        self.assertIsNotNone(conflict, result)
        alternate = moved if active == transferred else transferred
        versions = db.record_history('sheet')['versions']
        self.assertIn(alternate, [v['data'] for v in versions
                                  if v['rev'] == conflict['rev'] and v.get('conflict') and not v['deleted']])

    def test_milk_transfer_then_date_move_preserves_both_variants(self):
        self._assert_separate_date_and_milk_edits(transfer_first=True)

    def test_date_move_then_milk_transfer_preserves_both_variants(self):
        self._assert_separate_date_and_milk_edits(transfer_first=False)

    def test_group_rename_and_milk_transfer_merge_in_both_orders(self):
        for transfer_first in (False, True):
            with self.subTest(transfer_first=transfer_first):
                record = dict(id=f'sheet-{transfer_first}', kind='intake', protectIntakeDraft=True)
                base = dict(INTAKE, group=f'X-{transfer_first}')
                rev = db.push([dict(record, data=base)])['saved'][0]['rev']
                transferred = dict(base, milk=30, milkDp={'kg': 150, 'heads': 5})
                renamed = dict(base, group=f'Y-{transfer_first}')
                first, second = (transferred, renamed) if transfer_first else (renamed, transferred)
                db.push([dict(record, rev=rev, data=first)])
                saved = db.push([dict(record, rev=rev, data=second)])['saved'][-1]
                self.assertNotIn('conflict', saved)
                self.assertEqual(self.row(record['id'])['data'], dict(transferred, group=renamed['group']))

    def test_date_move_can_merge_with_unrelated_edit_when_milk_already_matches(self):
        for bound in (False, True):
            with self.subTest(bound=bound):
                record = dict(id=f'sheet-{bound}', kind='intake', protectIntakeDraft=True)
                base = dict(INTAKE, group=f'X-{bound}', milk=30)
                if bound:
                    base['milkDp'] = {'kg': 150, 'heads': 5}
                rev = db.push([dict(record, data=base)])['saved'][0]['rev']
                db.push([dict(record, rev=rev, data=dict(base, comment='проверено'))])
                saved = db.push([dict(record, rev=rev, data=dict(base, date=NEXT_DAY))])['saved'][-1]
                self.assertNotIn('conflict', saved)
                self.assertEqual(self.row(record['id'])['data'], dict(base, date=NEXT_DAY, comment='проверено'))

    def test_date_move_with_binding_and_latest_revision_saves_without_conflict(self):
        record = dict(id='sheet', kind='intake', protectIntakeDraft=True)
        bound = dict(INTAKE, milk=30, milkDp={'kg': 150, 'heads': 5})
        rev = db.push([dict(record, data=bound)])['saved'][0]['rev']
        moved = dict(bound, date=NEXT_DAY)
        saved = db.push([dict(record, rev=rev, data=moved)])['saved'][-1]
        self.assertNotIn('conflict', saved)
        self.assertEqual(self.row(record['id'])['data'], moved)

    @unittest.expectedFailure  # Поиск дубля сравнивает имена, которые разошлись после переименования.
    def test_offline_intake_under_old_group_name_does_not_silently_duplicate(self):
        settings = dict(id='settings', kind='settings')
        key = 'new:synthetic-group'
        old_settings = db.push([dict(settings, data=dict(groups=['X'], groupKeys={'X': key}))])
        record = dict(id='sheet', kind='intake', protectIntakeDraft=True)
        seeded = db.push([dict(record, data=INTAKE)])

        # Переименование пришло отдельными записями, справочник первым.
        db.push([dict(settings, rev=old_settings['saved'][0]['rev'],
                      data=dict(groups=['Y'], groupKeys={'Y': key}))])
        db.push([dict(record, rev=seeded['saved'][0]['rev'], data=dict(INTAKE, group='Y'))])
        self.assertEqual(self.row('sheet')['data']['group'], 'Y')

        offline = dict(record, id='offline-sheet', seenRev=old_settings['rev'], data=dict(INTAKE, fed=145))
        try:
            result = db.push([offline], expected_db_id=seeded['dbId'], expected_epoch=seeded['epoch'],
                             expected_min_rev=old_settings['rev'])
        except state.HttpError as error:
            if error.status != 409:
                raise
            self.assertEqual(len(db.all_records('intake')), 1)
        else:
            active = db.all_records('intake')
            self.assertTrue(len(active) == 1 or any(item.get('conflict') for item in result['saved']),
                            f'Действующие ведомости {active!r}, ответ сервера {result["saved"]!r}')


class TestDairyPlanDelivery(dp_fixture.Fixture):
    def _start_run(self):
        run = dp.post('run', {})
        report = dict(self.binding, **dp_fixture.IDENTITY, runId=run['runId'])
        started = dp.post('agent/run', dict(report, status='running'))
        self.assertIs(started['queueHighSeqSupported'], True)
        return report

    def _run_with_tail(self, **extra):
        self.clock.return_value += timedelta(days=1)
        self.setup_plan()
        report = self._start_run()
        self.send(1, dp_fixture.close(date=dp_fixture.DAY), 'archive_mses')
        return dp.post('agent/run', dict(report, status='error', newEvents=0, delivered=0,
                                         reasonCode='delivery_incomplete', **extra))['manualRun']

    def _send_tail(self):
        row = dict(date=dp_fixture.DAY, group=1, mass='150', unit='kg', count=5,
                   first=dp_fixture.at('06:10'), last=dp_fixture.at('06:30'))
        self.heartbeat(2, observedThrough=None)
        self.send(2, row, 'archive_group')

    def test_delivery_warning_clears_when_automatic_cycle_sends_tail(self):
        finished = self._run_with_tail(queueHighSeq=2)
        before = dp.history(dp_fixture.DAY)
        self.assertEqual((before['contiguousSeq'], before['highSeq']), (1, 1))
        self.assertEqual(before['deliveryIssues'], ['delivery_incomplete'])
        self.assertEqual(before['milkTransfer']['deliveryReason'], 'delivery_incomplete')

        self._send_tail()

        after = dp.history(dp_fixture.DAY)
        self.assertEqual((after['contiguousSeq'], after['highSeq']), (2, 2))
        self.assertEqual(after['totalKg'], 150)
        self.assertEqual((finished['status'], finished['reasonCode'], finished['queueHighSeq']),
                         ('error', 'delivery_incomplete', 2))
        self.assertEqual(dp.status()['manualRun'], finished)
        milk = after['milkTransfer']
        self.assertEqual((after['deliveryIncomplete'], after['deliveryIssues'], milk['status'], milk['reason'],
                          [(r['group'], r['kg']) for r in milk['rows']]),
                         (False, [], 'ready', None, [('Дойные', 150)]))
        self.assertNotIn('deliveryReason', milk)
        self.assertIsNone(milk['message'])

    def test_legacy_delivery_warning_stays_until_new_run(self):
        finished = self._run_with_tail()
        self._send_tail()
        history = dp.history(dp_fixture.DAY)
        self.assertEqual((history['contiguousSeq'], history['highSeq']), (2, 2))
        self.assertEqual(history['deliveryIssues'], ['delivery_incomplete'])
        self.assertEqual(history['milkTransfer']['deliveryReason'], 'delivery_incomplete')
        self.assertEqual(dp.status()['manualRun'], finished)
        self.assertNotIn('queueHighSeq', finished)

        self.clock.return_value += timedelta(seconds=16)
        report = self._start_run()
        dp.post('agent/run', dict(report, status='done', newEvents=0, delivered=0))
        self.assertEqual(dp.history(dp_fixture.DAY)['milkTransfer']['status'], 'ready')

    def _ready_archive(self):
        self.clock.return_value += timedelta(days=1)
        self.setup_plan()
        self.send(1, dp_fixture.close(date=dp_fixture.DAY), 'archive_mses')
        self.send(2, dict(date=dp_fixture.DAY, group=1, mass='150', unit='kg', count=5,
                          first=dp_fixture.at('06:10'), last=dp_fixture.at('06:30')), 'archive_group')
        self.heartbeat(2, observedThrough=None)
        self.assertEqual(dp.history(dp_fixture.DAY)['milkTransfer']['status'], 'ready')

    def test_delivery_warning_stays_before_agent_announces_new_upper_bound(self):
        self._ready_archive()
        report = self._start_run()
        dp.post('agent/run', dict(report, status='error', newEvents=1, delivered=0,
                                  reasonCode='delivery_incomplete'))

        history = dp.history(dp_fixture.DAY)
        self.assertEqual((history['contiguousSeq'], history['highSeq']), (2, 2))
        self.assertEqual(history['deliveryIssues'], ['delivery_incomplete'])
        self.assertEqual(history['milkTransfer']['reason'], 'delivery_incomplete')

    def test_unconfirmed_boundary_blocks_even_without_delivery_reason(self):
        self._ready_archive()
        report = self._start_run()
        dp.post('agent/run', dict(report, status='error', reasonCode='source_files_busy', queueHighSeq=3))
        history = dp.history(dp_fixture.DAY)
        self.assertEqual((history['contiguousSeq'], history['highSeq']), (2, 2))
        self.assertEqual(history['deliveryIssues'], ['delivery_incomplete'])
        self.assertEqual((history['milkTransfer']['status'], history['milkTransfer']['rows']), ('review', []))

    def test_new_manual_run_blocks_transfer_with_complete_sequence(self):
        self._ready_archive()
        report = self._start_run()
        dp.post('agent/run', dict(report, status='error', reasonCode='delivery_incomplete', queueHighSeq=2))
        self.assertEqual(dp.history(dp_fixture.DAY)['deliveryIssues'], [])
        self.clock.return_value += timedelta(seconds=16)
        run = dp.post('run', {})
        for status in ('queued', 'running'):
            with self.subTest(status=status):
                if status == 'running':
                    dp.post('agent/run', dict(self.binding, **dp_fixture.IDENTITY,
                                              runId=run['runId'], status=status))
                history = dp.history(dp_fixture.DAY)
                self.assertEqual(history['deliveryIssues'], ['delivery_in_progress'])
                self.assertEqual(history['milkTransfer']['deliveryReason'], 'delivery_in_progress')

    def test_confirmed_boundary_does_not_override_new_gap(self):
        self._ready_archive()
        report = self._start_run()
        dp.post('agent/run', dict(report, status='done', newEvents=1, delivered=0, queueHighSeq=2))
        self.assertEqual(dp.history(dp_fixture.DAY)['milkTransfer']['status'], 'ready')

        duplicate = dp_fixture.close(date=dp_fixture.DAY)
        self.send(4, duplicate, 'archive_mses')
        history = dp.history(dp_fixture.DAY)
        self.assertEqual((history['contiguousSeq'], history['highSeq']), (2, 4))
        self.assertEqual(history['deliveryIssues'], ['sequence_gap'])
        self.assertEqual(history['milkTransfer']['deliveryReason'], 'sequence_gap')

        self.send(3, duplicate, 'archive_mses')
        history = dp.history(dp_fixture.DAY)
        self.assertEqual((history['contiguousSeq'], history['highSeq']), (4, 4))
        self.assertEqual(history['deliveryIssues'], [])
        self.assertEqual(history['milkTransfer']['status'], 'ready')

    def test_confirmed_boundary_does_not_override_pause(self):
        self._ready_archive()
        report = self._start_run()
        dp.post('agent/run', dict(report, status='error', reasonCode='delivery_incomplete', queueHighSeq=2))
        dp.pause_local((self.binding['expectedDbId'], self.binding['expectedEpoch']), dp_fixture.IDENTITY)
        history = dp.history(dp_fixture.DAY)
        self.assertEqual(history['deliveryIssues'], ['paused'])
        self.assertEqual(history['milkTransfer']['reason'], 'paused')

    def test_malformed_boundary_is_rejected_without_unlocking_transfer(self):
        self._ready_archive()
        report = self._start_run()
        error = dict(report, status='error', reasonCode='delivery_incomplete')
        for body in [dict(error, queueHighSeq=value) for value in (-1, True, '2', 2.0, None,
                                                                 dp_fixture.rules.MAX_SEQ + 1)] + [
                     dict(report, status='running', queueHighSeq=2)]:
            with self.subTest(body=body), self.assertRaises(dp_fixture.rules.Error) as failure:
                dp.post('agent/run', body)
            self.assertEqual(failure.exception.status, 422)
        self.assertEqual(dp.history(dp_fixture.DAY)['deliveryIssues'], ['delivery_in_progress'])
        self.assertEqual(dp.status()['manualRun']['status'], 'running')

    def test_boundary_below_known_high_stays_blocked_even_after_gap_closes(self):
        self._ready_archive()
        self.heartbeat(3, observedThrough=None)
        report = dict(self._start_run(), status='error', reasonCode='delivery_incomplete', queueHighSeq=2)
        finished = dp.post('agent/run', report)['manualRun']
        self.assertIsNone(finished['queueHighSeq'])
        self.send(3, dp_fixture.close(date=dp_fixture.DAY), 'archive_mses')
        history = dp.history(dp_fixture.DAY)
        self.assertEqual((history['contiguousSeq'], history['highSeq']), (3, 3))
        self.assertEqual(history['deliveryIssues'], ['delivery_incomplete'])
        self.assertEqual(history['milkTransfer']['deliveryReason'], 'delivery_incomplete')
        self.assertEqual(dp.post('agent/run', report)['manualRun'], finished)
        with self.assertRaises(dp_fixture.rules.Error) as failure:
            dp.post('agent/run', dict(report, queueHighSeq=3))
        self.assertEqual((failure.exception.status, failure.exception.code), (409, 'run_closed'))


if __name__ == '__main__':
    unittest.main()
