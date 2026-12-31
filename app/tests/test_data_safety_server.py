"""Synthetic tests for server data safety. No network sockets or working data."""
import os
import socket
import sqlite3
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
with tempfile.TemporaryDirectory() as import_dir, patch.dict(os.environ, {
    'TMR_CONFIG_PATH': str(Path(import_dir) / 'config.json'), 'TMR_DATA_DIR': import_dir,
    'TMR_LOCAL_ONLY': '1', 'TMR_NO_UPDATE_CHECK': '1',
}):
    from srv import backups, db, kepler, state
    from srv.http_api import Handler


DAY = '2030-01-17'
DATES = [DAY, '2030-01-18', '2030-01-19', '2030-01-20']


def intake(rid='intake-1', **overrides):
    row = dict(id=rid, kind='intake', data=dict(date=DAY, group='A', heads=50, headsSource='manual', fed=1800))
    row.update(overrides)
    return row


def day_result(day, **overrides):
    result = dict(date=day, tier='A', items=[dict(groupId=1, keplerName='A', fedKg=1800, unloadCount=1)], batches=[])
    result.update(overrides)
    return result


class ServerDataSafety(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.enterContext(patch.dict(os.environ, {'TMR_CONFIG_PATH': str(self.folder / 'config.json')}))
        self.enterContext(patch.multiple(
            state, DATA=str(self.folder), DB_PATH=str(self.folder / 'db.sqlite'),
            CONFIG={'port': 8090, 'kepler': {'url': 'https://kepler.invalid', 'token': 'synthetic'},
                    'dairyplan': {}},
        ))
        self.enterContext(patch.object(kepler, '_KEPLER_CONFIG_REV', 'test-source'))
        for action in ('connect', 'connect_ex', 'bind'):
            self.enterContext(patch.object(socket.socket, action, side_effect=AssertionError('Unexpected socket operation')))
        db.init_db()

    def post(self, path, body):
        handler = Handler.__new__(Handler)
        handler.path = path
        handler.check_request_security = lambda **_: None
        handler.read_json = lambda: {'client': state.VERSION, **body}
        sent = []
        handler.send_json = lambda obj, status=200: sent.append((status, obj))
        handler._log_internal_error = self.fail
        handler.do_POST()
        self.assertEqual(len(sent), 1)
        return sent[0]

    def stub_kepler(self, fetch):
        groups = self.enterContext(patch.object(kepler, 'kepler_fetch_groups', return_value={'groups': []}))
        self.enterContext(patch.object(kepler, 'kepler_fetch_mixers', return_value={'mixers': []}))
        days = self.enterContext(patch.object(kepler, 'kepler_fetch_daily_unloads', side_effect=fetch))
        return groups, days

    def kepler_range(self, dates, context=None):
        status, result = self.post('/api/kepler/sync-range', {'dates': dates, 'context': context})
        self.assertEqual(status, 200)
        return result

    def test_delete_receipt_after_lost_response_restore_and_foreign_edit(self):
        original = db.push([intake()])['rev']
        request = intake(data={}, deleted=True, rev=original, deleteOpId='delete-a',
                         updatedAt='2030-01-17T12:00:00.001Z', author='A')
        status, first = self.post('/api/push', {'records': [request]})
        self.assertEqual(status, 200)
        self.assertEqual(first['saved'][0]['deleteStatus'], 'applied')
        immediate = db.push([request])
        self.assertEqual(immediate['rev'], first['rev'])
        self.assertEqual(immediate['saved'][0]['deleteStatus'], 'replayed')
        self.assertTrue(immediate['saved'][0]['record']['deleted'])
        restored = db.restore_record('intake-1')
        newer = db.push([intake(rev=restored['rev'], data=dict(intake()['data'], fed=1900), author='B')])
        history = db.record_history('intake-1')
        status, replay = self.post('/api/push', {'records': [request]})
        final = replay['saved'][0]
        self.assertEqual((status, replay['rev'], final['rev'], final['deleteStatus']),
                         (200, newer['rev'], newer['rev'], 'replayed'))
        self.assertEqual((final['record']['deleted'], final['record']['data']['fed']), (False, 1900))
        self.assertEqual(db.record_history('intake-1'), history)

    def test_stale_first_delete_keeps_latest_data_and_new_operation_can_delete_again(self):
        first = db.push([intake()])['rev']
        db.push([intake(rev=first, data=dict(intake()['data'], fed=1900))])
        stale_delete = intake(data=dict(intake()['data']), deleted=True, rev=first,
                              updatedAt='2030-01-17T12:00:00.000Z')
        deleted = db.push([stale_delete])['saved'][0]
        self.assertEqual((deleted['deleteStatus'], deleted['record']['data']['fed']), ('applied', 1900))
        restored = db.restore_record('intake-1')['rev']
        old_window = dict(stale_delete, deleteOpId='other-stale-operation', updatedAt='2030-01-17T12:01:00.000Z')
        self.assertEqual(db.push([old_window])['saved'][0]['deleteStatus'], 'noop')
        self.assertEqual(db.push([old_window])['saved'][0]['deleteStatus'], 'replayed')
        self.assertEqual(db.push([stale_delete])['saved'][0]['deleteStatus'], 'replayed')
        new_window = dict(stale_delete, rev=restored, deleteOpId='new-operation')
        self.assertEqual(db.push([new_window])['saved'][0]['deleteStatus'], 'applied')

    def test_delete_already_deleted_by_another_request_survives_restart_and_restore(self):
        rev = db.push([intake()])['rev']
        first = intake(data={}, deleted=True, rev=rev, deleteOpId='before')
        other = dict(first, deleteOpId='other')
        db.push([first])
        self.assertEqual(db.push([other])['saved'][0]['deleteStatus'], 'noop')
        db.init_db()
        restored = db.restore_record('intake-1')
        self.assertEqual(db.push([other])['saved'][0]['record'], restored['record'])
        unrelated = intake('intake-2', data=dict(intake()['data'], group='B'))
        other_rev = db.push([unrelated])['rev']
        other_row = dict(other, id='intake-2', rev=other_rev)
        self.assertEqual(db.push([other_row])['saved'][0]['deleteStatus'], 'applied')

    def test_duplicate_intake_tombstone_and_parallel_delete_do_not_create_revisions(self):
        original = db.push([intake()])['rev']
        survivor = db.push([intake('same-day', data=dict(intake()['data'], fed=1900))])['rev']
        obsolete = intake(data={}, deleted=True, rev=original, deleteOpId='missing-form')
        result = db.push([obsolete])
        self.assertEqual((result['rev'], result['saved'][0]['deleteStatus']), (survivor, 'noop'))
        self.assertEqual([r['id'] for r in db.all_records('intake')], ['same-day'])
        request = dict(obsolete, id='same-day', rev=survivor, deleteOpId='delete-survivor')
        with ThreadPoolExecutor(max_workers=4) as pool:
            receipts = list(pool.map(db.push, [[request]] * 4))
        self.assertEqual({p['rev'] for p in receipts}, {survivor + 1})
        self.assertCountEqual([p['saved'][0]['deleteStatus'] for p in receipts], ['applied', 'replayed', 'replayed', 'replayed'])

    def test_operator_writes_and_migration_use_wal_full(self):
        before = db.sync_since(0)
        with db.db_tx() as reader:
            self.assertEqual(reader.execute('pragma synchronous').fetchone()[0], 1)
            with db.db_tx(write=True) as writer:
                self.assertEqual(writer.execute('pragma synchronous').fetchone()[0], 2)
                self.assertEqual(writer.execute('pragma journal_mode').fetchone()[0], 'wal')
        checks = []
        history = db._to_history

        def capture(con, *args):
            checks.append(con.execute('pragma synchronous').fetchone()[0])
            return history(con, *args)

        with patch.object(db, '_to_history', side_effect=capture):
            db.push([intake()])
            db.push([intake(data={}, deleted=True)])
            db.restore_record('intake-1')
        self.assertEqual(checks, [2, 2])
        with db.db_tx(write=True) as con:
            con.execute('drop table delete_receipt')
            con.execute('pragma user_version = 2')
        db.init_db()
        after = db.sync_since(0)
        self.assertEqual((before['dbId'], before['epoch']), (after['dbId'], after['epoch']))
        self.assertEqual(after['records'][0]['data']['fed'], 1800)
        self.assertTrue(list(self.folder.rglob('tmr-premigrate*.sqlite')))
        with db.db_tx() as con:
            self.assertEqual(con.execute('pragma user_version').fetchone()[0], state.SCHEMA_VERSION)
            self.assertEqual(con.execute('select count(*) from delete_receipt').fetchone()[0], 0)
        after_old_delete = db.push([intake(data={}, deleted=True, rev=1)])['saved'][0]
        self.assertEqual((after_old_delete['deleteStatus'], after_old_delete['record']['deleted']), ('noop', False))

    def test_push_rejects_same_identity_lower_revision_before_any_write(self):
        db.push([intake()])
        copy = backups.backup_db(prefix='tmr-manual', force=True)
        db.push([intake(data=dict(intake()['data'], fed=1900))])
        observed = db.sync_since(0)
        with closing(sqlite3.connect(copy)) as source, closing(sqlite3.connect(state.DB_PATH)) as dest:
            source.backup(dest)
        body = {'records': [intake(data=dict(intake()['data'], fed=2000))],
                'expectedDbId': observed['dbId'], 'expectedEpoch': observed['epoch'], 'expectedRev': observed['rev']}
        self.assertEqual(self.post('/api/push', body)[0], 409)
        rolled_back = db.sync_since(0)
        self.assertEqual((rolled_back['dbId'], rolled_back['epoch'], rolled_back['rev']),
                         (observed['dbId'], observed['epoch'], observed['rev'] - 1))
        self.assertEqual(rolled_back['records'][0]['data']['fed'], 1800)
        restore_body = {name: body[name] for name in ('expectedDbId', 'expectedEpoch', 'expectedRev')}
        self.assertEqual(self.post('/api/restore', dict(restore_body, id='intake-1', rev=1))[0], 409)
        del body['expectedRev']
        body['records'][0]['rev'] = observed['rev']
        self.assertEqual(self.post('/api/push', body)[0], 409)
        del body['records'][0]['rev']
        body['expectedRev'] = 0
        self.assertEqual(self.post('/api/push', body)[0], 200)

    def test_settings_restore_keeps_manual_heads_and_confirmation_bound_to_the_same_intake(self):
        def setting(groups, keys):
            return dict(id='settings', kind='settings', data=dict(groups=groups, groupKeys=keys))

        original = db.push([setting(['A'], {'A': 'new:a'})])['rev']
        own = db.push([intake()])['rev']
        with db.db_tx(write=True) as con:
            con.execute('insert into dp_group values (?,?,?)', ('gid-a', 'new:a', 'A'))
            con.execute('insert into dp_heads values (?,?,?,?,?)', (DAY, 'gid-a', 'intake-1', own, 50))
        renamed = setting(['Renamed', 'B'], {'Renamed': 'new:a', 'B': 'new:b'})
        db.push([dict(renamed, rev=original), intake('other', data=dict(intake()['data'], group='B'))])
        db.restore_record('settings', original)
        with db.db_tx() as con:
            self.assertEqual(con.execute('select name from dp_group where gid=?', ('gid-a',)).fetchone()[0], 'A')
            self.assertEqual(tuple(con.execute('select rid,intake_rev,heads from dp_heads').fetchone()),
                             ('intake-1', own, 50))
        self.assertEqual({r['id']: (r['data']['heads'], r['data']['headsSource']) for r in db.all_records('intake')},
                         {'intake-1': (50, 'manual'), 'other': (50, 'manual')})
        db.push([intake('replacement')])
        with db.db_tx() as con:
            confirmed = con.execute('select r.id from dp_heads h join rec r on r.id=h.rid and r.rev=h.intake_rev where r.deleted=0')
            self.assertEqual(confirmed.fetchall(), [])
        self.assertEqual(db.all_records('intake')[-1]['data']['heads'], 50)

    def test_kepler_restore_during_fetch_leaves_new_epoch_unmodified(self):
        backup = Path(backups.backup_db(prefix='tmr-manual', force=True))
        db.push([dict(id='settings', kind='settings', data={'keplerGroups': {'1': {'localGroup': 'Farm A'}}})])

        def fetch(day, **_):
            self.assertTrue(state.LOCK.acquire(blocking=False))
            state.LOCK.release()
            with db.db_tx(write=True):
                pass
            backups.restore_backup_file(backup.name)
            return day_result(day)

        _, fetches = self.stub_kepler(fetch)
        result = self.kepler_range(DATES)
        self.assertEqual((result['conflict'], result['missingDates'], result['remainingDates']), (True, DATES, []))
        self.assertTrue(all(e['code'] == 'conflict' for e in result['errors']))
        self.assertEqual(fetches.call_count, 1)
        self.assertEqual(db.all_records('kepler_day'), [])

    def test_kepler_rejects_a_stale_client_before_fetching_references(self):
        groups, _ = self.stub_kepler(day_result)
        known = db.sync_since(0)
        for stale in ({'expectedEpoch': '0'}, {'expectedDbId': 'old-db'}, {'expectedRev': known['rev'] + 1}):
            with self.subTest(stale=stale):
                status, result = self.post('/api/kepler/sync-range', {'dates': DATES, **stale})
                self.assertEqual((status, result['conflict'], result['missingDates']), (200, True, DATES))
        groups.assert_not_called()

    def test_kepler_stops_after_relevant_settings_change_between_days(self):
        def fetch(day, **_):
            if day == DATES[1]:
                db.push([dict(id='settings', kind='settings', data={'shiftMap': {day: 'Operator B'}})])
            return day_result(day)

        self.stub_kepler(fetch)
        result = self.kepler_range(DATES)
        self.assertEqual([s['id'] for s in result['saved']], ['kp_' + DAY])
        self.assertEqual((result['processedDates'], result['missingDates'], result['conflict']),
                         (DATES[:2], DATES[1:], True))

    def test_kepler_context_keeps_source_pinned_and_stops_on_config_change(self):
        def fetch(day, **_):
            kepler.configure_kepler('https://other.invalid', 'synthetic-other')
            self.assertEqual(kepler._source()[0], 'https://kepler.invalid')
            return day_result(day)

        self.stub_kepler(fetch)
        result = self.kepler_range(DATES)
        self.assertTrue(result['conflict'])
        self.assertEqual(result['saved'], [])

    def test_kepler_continuation_and_all_failed_first_batch(self):
        def fetch(day, **_):
            if day in DATES[:3]:
                raise state.HttpError('Synthetic upstream error', 503)
            return day_result(day)

        groups, _ = self.stub_kepler(fetch)
        first = self.kepler_range(DATES)
        self.assertEqual((first['processedDates'], first['missingDates'], first['remainingDates']),
                         (DATES[:3], DATES[:3], DATES[3:]))
        self.assertEqual([e['code'] for e in first['errors']], ['upstream'] * 3)
        db.push([dict(id='settings', kind='settings', data={'unrelated': True})])
        second = self.kepler_range(first['remainingDates'], first['context'])
        self.assertEqual([s['id'] for s in second['saved']], ['kp_' + DATES[-1]])
        db.push([dict(id='settings', kind='settings', data={'keplerGroups': {'1': {'localGroup': 'B'}}})])
        stale = self.kepler_range(first['remainingDates'], first['context'])
        self.assertEqual((stale['conflict'], stale['missingDates'], groups.call_count), (True, DATES[3:], 2))

    def test_kepler_partial_day_failure_reports_missing_date_and_preserves_existing_data(self):
        self.stub_kepler(lambda day, **_: day_result(day, missingSnapshots=1) if day == DATES[1] else day_result(day))
        kept = dict(day_result(DATES[1]), items=[dict(groupId=1, keplerName='A', fedKg=1900)])
        old = db.push([dict(id='kp_' + DATES[1], kind='kepler_day', data=kepler.build_kepler_day_data(kept, strict=True))])
        result = self.kepler_range(DATES[:3])
        self.assertEqual([s['id'] for s in result['saved']], ['kp_' + DAY, 'kp_' + DATES[2]])
        self.assertEqual((result['missingDates'], result['remainingDates']), ([DATES[1]], []))
        self.assertEqual(result['errors'][0]['code'], 'incomplete')
        self.assertEqual(db.all_records('kepler_day')[0]['rev'], old['rev'])

    def test_kepler_reports_all_size_limits_and_preserves_old_record(self):
        group = lambda n: dict(groupId=n, keplerName='Г' + str(n), fedKg=100, unloadCount=1)
        batch = lambda n, **extra: dict(processId='test-' + str(n), unloadedKg=100, **extra)
        limits = (
            (day_result(DAY, items=[group(n) for n in range(1, 102)]), '101'),
            (day_result(DAY, batches=[batch(n) for n in range(121)]), '121'),
            (day_result(DAY, batches=[batch(1, groupDeliveries=[group(n) for n in range(1, 22)])]), '21'),
            (day_result(DAY, batches=[batch(1, components=[{'name': str(n)} for n in range(26)])]), '26'),
            (day_result(DAY, items=[dict(group(1), unloadTimes=['01:%02d' % m for m in range(13)])]), '13'),
            (day_result(DAY, batches=[batch(n, mixerName='Г' * 200, operator='А' * 200) for n in range(72)]), 'байт'),
        )
        old = db.push([dict(id='kp_' + DAY, kind='kepler_day', data=kepler.build_kepler_day_data(day_result(DAY), strict=True))])
        _, fetch = self.stub_kepler(lambda *_args, **_kwargs: None)
        fetch.side_effect = None
        for payload, excerpt in limits:
            with self.subTest(limit=excerpt):
                fetch.return_value = payload
                result = self.kepler_range([DAY])
                self.assertEqual((result['saved'], result['missingDates']), ([], [DAY]))
                self.assertEqual(result['errors'][0]['code'], 'incomplete')
                self.assertIn(excerpt, result['errors'][0]['error'])
                self.assertEqual(db.all_records('kepler_day')[0]['rev'], old['rev'])
        preview = kepler.build_kepler_day_data(limits[0][0])
        self.assertTrue(preview['incomplete'])
        self.assertEqual(self.post('/api/push', {'records': [dict(id='kp_' + DAY, kind='kepler_day', data=preview)]})[0], 422)

    def test_kepler_pagination_rejects_repeated_cursor_and_page_limit(self):
        for more in ('repeat', 'distinct'):
            with self.subTest(more=more):
                pages = iter(range(1, 31))
                def page(_url, _token):
                    return {'data': [{}], 'meta': {'has_more': True, 'next_cursor': next(pages) if more == 'distinct' else 'repeat'}}
                with patch.object(kepler, '_kepler_request_json', side_effect=page) as request:
                    with self.assertRaises(kepler.KeplerIncomplete):
                        kepler._kepler_get_paginated('unloads')
                    self.assertEqual(request.call_count, 2 if more == 'repeat' else 30)

    def test_kepler_full_protocol_keeps_components_and_snapshot_then_rejects_missing_loads(self):
        complete = True

        def page(url, token):
            self.assertEqual(token, 'synthetic')
            self.assertTrue(url.startswith('https://kepler.invalid/'))
            path = url.split('?')[0].rsplit('/', 1)[-1]
            if path == 'groups':
                payload = [{'id': 1, 'name': 'A', 'bodies': 50}]
            elif path == 'feed-mixers':
                payload = [{'id': 1, 'name': 'M', 'payload': 2000}]
            elif path == 'unloads':
                payload = [{'process_id': 'P', 'group_id': 1, 'feed_mixer_id': 1, 'weight': 1800,
                            'snapshot_id': 1, 'occurred_at': DAY + 'T07:00:00Z'}]
            elif path == 'loads':
                if not complete:
                    raise state.HttpError('Synthetic loads failure', 502)
                payload = [{'process_id': 'P', 'feed_mixer_id': 1, 'weight': 1800, 'planned_weight': 1750,
                            'feed_name': 'Component A', 'occurred_at': DAY + 'T06:50:00Z'}]
            else:
                self.assertEqual(path, '1')
                return {'data': {'groups': [{'group_id': 1, 'bodies': 50, 'planned_weight': 1750}]}}
            return {'data': payload, 'meta': {'has_more': False}}

        with patch.object(kepler, '_kepler_request_json', side_effect=page):
            success = self.kepler_range([DAY])
            saved = db.all_records('kepler_day')[0]
            self.assertEqual((success['missingDates'], saved['data']['tier']), ([], 'B'))
            self.assertEqual(saved['data']['batches'][0]['comps'][0]['name'], 'Component A')
            self.assertEqual(saved['data']['groups'][0]['sCov'], 1)
            complete = False
            failure = self.kepler_range([DAY])
            self.assertEqual((failure['saved'], failure['missingDates'], failure['errors'][0]['code']), ([], [DAY], 'upstream'))
            self.assertEqual(db.all_records('kepler_day')[0], saved)
            preview = kepler.kepler_fetch_daily_unloads(DAY)
            self.assertTrue(preview['incomplete'])


if __name__ == '__main__':
    unittest.main()
