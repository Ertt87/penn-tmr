"""Регрессии 2.3.15: квитанции операций, конфликты записей, замена из копии. Только синтетика во временной базе."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
with tempfile.TemporaryDirectory() as import_dir, patch.dict(os.environ, {
    'TMR_CONFIG_PATH': str(Path(import_dir) / 'config.json'), 'TMR_DATA_DIR': import_dir,
    'TMR_LOCAL_ONLY': '1', 'TMR_NO_UPDATE_CHECK': '1',
}):
    from srv import db, state
    from srv.http_api import Handler


DAY = '2030-01-17'


def stamp(n):
    return '2030-01-17T06:00:%02d.000Z' % n


def intake(rid='i', fed=1800, group='A', n=None, **extra):
    row = dict(id=rid, kind='intake', author='op', data=dict(date=DAY, group=group, heads=50, fed=fed, dm=50, ref=15, milk=20))
    if n is not None:
        row['updatedAt'] = stamp(n)
    row.update(extra)
    return row


def sample(point, mass=50, **extra):
    return dict(type='fresh', point=point, w=[mass, 200, 200, 240], **extra)


def session(samples, rev=None, n=None, author='op', **extra):
    row = dict(id='s', kind='session', author=author, data=dict(date=DAY, group='A', loadNo=1, kind='TMR', samples=samples))
    if rev is not None:
        row['rev'] = rev
    if n is not None:
        row['updatedAt'] = stamp(n)
    row.update(extra)
    return row


def kepler_day(count, **extra):
    batches = [dict(pid=str(i), loadKg=1000, grps=[]) for i in range(count)]
    return dict(id='kp_' + DAY, kind='kepler_day', data=dict(date=DAY, tier='B', batches=batches, groups=[]), **extra)


class Base(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        folder = Path(temp.name)
        self.enterContext(patch.dict(os.environ, {'TMR_CONFIG_PATH': str(folder / 'config.json')}))
        self.enterContext(patch.multiple(state, DATA=str(folder), DB_PATH=str(folder / 'db.sqlite'),
                                         CONFIG={'port': 8090, 'dairyplan': {}}))
        db.init_db()

    def row(self, rid):
        with db.db_tx() as con:
            return db.rec_json(con.execute('select * from rec where id = ?', (rid,)).fetchone())

    def context(self):
        with db.db_tx() as con:
            return dict(expected_db_id=db.db_id(con), expected_epoch=db.db_epoch(con), expected_min_rev=db.get_server_seq(con))

    def snapshot(self):
        """Всё, что обязано остаться прежним после отказа или повтора."""
        with db.db_tx() as con:
            return [[tuple(r) for r in con.execute('select * from %s' % t)]
                    for t in ('rec', 'history', 'write_receipt', 'delete_receipt', 'conflict_version', 'meta')]

    def post(self, path, body):
        handler = Handler.__new__(Handler)
        handler.path = path
        handler.check_request_security = lambda **_: None
        handler.read_json = lambda: {'client': state.VERSION, **body}
        sent = []
        handler.send_json = lambda obj, status=200: sent.append((status, obj))
        handler._log_internal_error = self.fail
        handler.do_POST()
        return sent[0]

    def body(self, records, **extra):
        ctx = self.context()
        return dict(records=records, expectedDbId=ctx['expected_db_id'], expectedEpoch=ctx['expected_epoch'],
                    expectedRev=ctx['expected_min_rev'], **extra)


class Receipts(Base):
    """V02: принятая без изменения операция тоже оставляет квитанцию."""

    def scenario(self, **op):
        def edit(ref, n, author, rev, **extra):
            row = intake(n=n, author=author, rev=rev, **extra)
            row['data']['ref'] = ref
            return row

        db.push([edit(100, 1, 'A', 0)])
        db.push([edit(120, 2, 'A', 1)])
        late = edit(120, 3, 'B', 1, **op)
        self.assertEqual(db.push([late])['rev'], 2)
        db.push([edit(135, 4, 'A', 2)])
        db.init_db()                                           # перезапуск сервера
        return late

    def check_replay(self, late):
        before = self.snapshot()
        reply = db.push([late])
        item = reply['saved'][0]
        self.assertEqual((reply['rev'], item['rev'], item['replayed']), (3, 3, True))
        self.assertEqual((item['record']['data']['ref'], item['data']['ref']), (135, 135))
        self.assertEqual(self.snapshot(), before)

    def test_replay_of_unchanged_write_keeps_newer_value_for_old_client(self):
        self.check_replay(self.scenario())

    def test_replay_by_operation_id_and_reuse_with_other_data(self):
        late = self.scenario(opId='op-late')
        self.check_replay(late)
        before = self.snapshot()
        status, reply = self.post('/api/push', self.body([dict(late, data=dict(late['data'], ref=1))]))
        self.assertEqual(status, 422, reply)
        self.assertEqual(self.snapshot(), before)

    def test_receipt_and_data_share_one_transaction(self):
        first = intake(n=1, opId='one')
        with patch.object(db, '_keep_receipt', side_effect=OSError('синтетический сбой')):
            with self.assertRaises(OSError):
                db.push([first])
        self.assertEqual((db.all_records('intake'), self.snapshot()[2]), ([], []))
        with self.assertRaises(state.HttpError):               # вторая запись пакета отклонена — квитанции первой нет
            db.push([first, dict(session([]), id='i')])
        self.assertEqual(self.snapshot()[2], [])
        self.assertEqual(db.push([first])['rev'], 1)
        self.assertEqual(len(self.snapshot()[2]), 2)           # по opId и по отметке времени

    def test_conflict_note_and_code_are_repeated_after_lost_response(self):
        first = db.push([session([sample(1)])])['rev']
        db.push([session([sample(1, 60)], rev=first, n=1)])
        mine = session([sample(1, 70)], rev=first, n=2, author='B')
        lost = db.push([mine])['saved'][0]
        again = db.push([mine])['saved'][0]
        self.assertEqual((again['note'], again['conflict']), (lost['note'], lost['conflict']))


class Samples(Base):
    """V06: пробы и повторности не перетираются молча."""

    def setUp(self):
        super().setUp()
        self.base = db.push([session([sample(1)])])['rev']

    def points(self):
        return [(x['point'], x['w'][0]) for x in self.row('s')['data']['samples']]

    def test_two_parallel_additions_both_stay(self):
        db.push([session([sample(1), sample(2, 60)], rev=self.base)])
        item = db.push([session([sample(1), sample(3, 70)], rev=self.base, author='B')])['saved'][0]
        self.assertEqual(self.points(), [(1, 50), (2, 60), (3, 70)])
        self.assertNotIn('conflict', item)
        self.assertEqual(item['data'], self.row('s')['data'])

    def test_same_point_number_from_two_devices_keeps_both_and_warns(self):
        db.push([session([sample(1), sample(2, 60)], rev=self.base)])
        item = db.push([session([sample(1), sample(2, 70)], rev=self.base, author='B')])['saved'][0]
        self.assertEqual(self.points(), [(1, 50), (2, 60), (2, 70)])
        self.assertIn('один номер точки', item['note'])

    def test_both_edit_one_sample_is_explicit_and_restorable(self):
        db.push([session([sample(1, 55), sample(2, 60)], rev=self.base)])
        item = db.push([session([sample(1, 77), sample(3, 70)], rev=self.base, author='B')])['saved'][0]
        self.assertEqual(self.points(), [(1, 55), (2, 60), (3, 70)])
        self.assertEqual((item['conflict']['code'], item['record']['data']), ('samples', self.row('s')['data']))
        versions = {v['rev']: v for v in db.record_history('s')['versions']}
        self.assertTrue(versions[item['conflict']['rev']]['conflict'])
        restored = db.restore_record('s', item['conflict']['rev'])['record']
        self.assertEqual([x['w'][0] for x in restored['data']['samples']], [77, 60, 70])

    def test_delete_against_edit_keeps_the_edited_sample_in_both_orders(self):
        for delete_first in (True, False):
            with self.subTest(delete_first=delete_first):
                rid = 's%d' % delete_first
                rev = db.push([dict(session([sample(1), sample(2)]), id=rid)])['rev']
                removed, edited = [sample(1)], [sample(1), sample(2, 90)]
                first, second = (removed, edited) if delete_first else (edited, removed)
                db.push([dict(session(first, rev=rev), id=rid)])
                item = db.push([dict(session(second, rev=rev, author='B'), id=rid)])['saved'][0]
                self.assertEqual([x['w'][0] for x in self.row(rid)['data']['samples']], [50, 90])
                self.assertEqual(item['conflict']['code'], 'samples')

    def test_ordinary_delete_and_stable_sample_id(self):
        rev = db.push([session([sample(1, id='a'), sample(2, id='b')], rev=self.base)])['rev']
        db.push([session([sample(1, id='a'), sample(5, 61, id='b')], rev=rev)])
        item = db.push([session([sample(2, id='b')], rev=rev, author='B')])['saved'][0]
        self.assertEqual(self.points(), [(5, 61)])              # «a» удалена, «b» переименована другим устройством
        self.assertNotIn('conflict', item)

    def test_own_unanswered_send_is_not_a_conflict(self):
        """Пробу дописали на экране между сохранением и отправкой: сервер получил больше, чем записано в sent."""
        db.push([session([sample(1), sample(2, 10)], rev=self.base, n=1)])
        next_edit = session([sample(1), sample(2, 99)], rev=self.base, n=2,
                            sent=[{'at': stamp(1), 'by': 'op', 'data': session([sample(1), sample(2, None)])['data']}])
        item = db.push([next_edit])['saved'][0]
        self.assertEqual(self.points(), [(1, 50), (2, 99)])
        self.assertNotIn('conflict', item)

    def test_rejected_variant_is_never_a_merge_base(self):
        db.push([session([sample(1, 55)], rev=self.base)])
        rejected = db.push([session([sample(1, 77)], rev=self.base, author='B')])['saved'][0]['conflict']['rev']
        newer = db.push([session([sample(1, 55), sample(2)], rev=self.row('s')['rev'])])['rev']
        self.assertGreater(newer, rejected)
        late = session([sample(1, 50), sample(4)], seenRev=rejected)   # видел 55 и вернул 50: это правка
        item = db.push([late])['saved'][0]
        self.assertEqual(self.points(), [(1, 50), (2, 50), (4, 50)])     # с основой из отклонённого (77) был бы конфликт
        self.assertNotIn('conflict', item)

    def test_replicates_changed_on_two_devices(self):
        def dm(value, rev=None, comment='', author='op'):
            row = dict(id='d', kind='dm', author=author, data=dict(date=DAY, feed='Силос', method='dry', dm=value,
                       reps=[dict(tare=0, wet=100, dry=value)], comment=comment))
            if rev:
                row['rev'] = rev
            return row

        rev = db.push([dm(40)])['rev']
        db.push([dm(41, rev)])
        item = db.push([dm(42, rev, 'из коровника', 'B')])['saved'][0]
        stored = self.row('d')['data']
        self.assertEqual((stored['dm'], stored['reps'][0]['dry'], stored['comment']), (41, 41, 'из коровника'))
        self.assertEqual(item['conflict']['code'], 'reps')
        self.assertEqual(db.restore_record('d', item['conflict']['rev'])['record']['data']['dm'], 42)


class KeplerDay(Base):
    """V07: старая полная сводка не заменяет свежую."""

    def count(self):
        return len(self.row('kp_' + DAY)['data']['batches'])

    def test_stale_packet_keeps_fresh_day_and_explicit_correction_works(self):
        a = kepler_day(2, author='A', updatedAt=stamp(1))
        db.push([a])
        newest = db.push([kepler_day(3, author='B', updatedAt=stamp(2), rev=1)])['rev']
        self.assertEqual(db.push([a])['saved'][0]['replayed'], True)
        self.assertEqual(self.count(), 3)
        for stale in (kepler_day(2, author='A', updatedAt=stamp(3), rev=1), kepler_day(2)):
            status, reply = self.post('/api/push', self.body([stale]))
            item = reply['saved'][0]
            self.assertEqual((status, item['conflict']['code'], len(item['data']['batches'])), (200, 'kepler_stale', 3))
            self.assertEqual(self.count(), 3)
        db.push([kepler_day(2, rev=self.row('kp_' + DAY)['rev'], updatedAt=stamp(4))])
        self.assertEqual(self.count(), 2)
        self.assertGreater(self.row('kp_' + DAY)['rev'], newest)

    def test_server_loader_still_replaces_without_revision(self):
        db.push([kepler_day(3)])
        db.push([kepler_day(2)], write_guard=lambda con: None, **self.context())
        self.assertEqual(self.count(), 2)


class Trash(Base):
    """V08: восстановление не вытесняет то, чего пользователь не видел."""

    def setUp(self):
        super().setUp()
        db.push([intake('old')])
        db.push([intake('old', deleted=True, rev=1, deleteOpId='drop')])
        self.seen = db.trash_records()

    def request(self, **extra):
        return dict(id='old', author='op', expectedDbId=self.seen['dbId'], expectedEpoch=self.seen['epoch'],
                    expectedRev=self.seen['rev'], **extra)

    def test_newer_competitor_is_not_silently_replaced(self):
        db.push([intake('new', 1900)])
        before = self.snapshot()
        status, reply = self.post('/api/restore', self.request())
        self.assertEqual((status, reply['code']), (422, 'restore_conflict'))
        self.assertEqual([(c['id'], c['reason'], c['record']['data']['fed']) for c in reply['conflicts']],
                         [('new', 'same_day', 1900)])
        self.assertEqual(self.snapshot(), before)

        shown = reply['conflicts'][0]
        db.push([intake('new', 1950, rev=shown['rev'])])        # изменили уже после показа конфликта
        status, again = self.post('/api/restore', self.request(replace=[{'id': 'new', 'rev': shown['rev']}]))
        self.assertEqual((status, again['conflicts'][0]['record']['data']['fed']), (422, 1950))
        status, done = self.post('/api/restore', self.request(
            replace=[{'id': 'new', 'rev': again['conflicts'][0]['rev']}], opId='back'))
        self.assertEqual((status, done['record']['data']['fed']), (200, 1800))
        self.assertTrue(self.row('new')['deleted'])
        state_after = self.snapshot()
        self.assertTrue(self.post('/api/restore', self.request(opId='back'))[1]['replayed'])
        self.assertEqual(self.snapshot(), state_after)

    def test_unrelated_changes_do_not_block_and_empty_replace_asks_about_old_competitor(self):
        db.push([intake('other', group='B')])
        self.assertEqual(self.post('/api/restore', self.request())[0], 200)
        db.push([intake('old', deleted=True, rev=self.row('old')['rev'], deleteOpId='drop2')])
        db.push([intake('new', 1900)])
        self.seen = db.trash_records()                          # конкурент уже был, когда открывали корзину
        status, reply = self.post('/api/restore', self.request(replace=[]))
        self.assertEqual((status, reply['conflicts'][0]['id']), (422, 'new'))

    def test_history_version_does_not_override_later_edit(self):
        db.push([intake('h', 100, 'H')])
        first = self.row('h')['rev']
        db.push([intake('h', 200, 'H', rev=first)])
        seen = db.record_history('h')
        db.push([intake('h', 300, 'H', rev=self.row('h')['rev'])])
        with self.assertRaises(db.ConflictError):
            db.restore_record('h', first, expected_min_rev=seen['rev'])
        self.assertEqual(self.row('h')['data']['fed'], 300)


class OldPageRestore(Base):
    """Страница без новых полей (replace, opId) не может вытеснить конкурента из корзины или истории."""

    def setUp(self):
        super().setUp()
        db.push([intake('old')])
        db.push([intake('old', deleted=True, rev=1, deleteOpId='drop')])
        db.push([intake('new', 1900)])                          # конкурент уже был, когда открывали корзину
        self.seen = db.trash_records()

    def test_competitor_needs_explicit_confirmation(self):
        full = dict(id='old', author='op', expectedDbId=self.seen['dbId'], expectedEpoch=self.seen['epoch'],
                    expectedRev=self.seen['rev'])
        before = self.snapshot()
        for body in (full, {'id': 'old', 'author': 'op'}, dict(full, replace=None), dict(full, rev=1)):
            with self.subTest(body=body):
                status, reply = self.post('/api/restore', body)
                self.assertEqual((status, reply.get('code')), (422, 'restore_conflict'), reply)
                self.assertIn('Ничего не изменено', reply['error'])
                self.assertEqual(self.snapshot(), before)
        shown = reply['conflicts'][0]
        status, done = self.post('/api/restore', dict(full, replace=[{'id': shown['id'], 'rev': shown['rev']}]))
        self.assertEqual((status, done['record']['data']['fed']), (200, 1800))


class ConflictVariantRestore(Base):
    """Возврат своего варианта не стирает того, что изменили уже после конфликта."""

    def check(self, mine_adds):
        base = db.push([session([sample(1)])])['rev']
        db.push([session([sample(1, 55)], rev=base)])
        sent = [sample(1, 77)] + ([sample(3, 70)] if mine_adds else [])
        item = db.push([session(sent, rev=base, author='B')])['saved'][0]
        alt, current = item['conflict']['rev'], self.row('s')
        db.push([session(current['data']['samples'] + [sample(4)], rev=current['rev'])])
        before = self.snapshot()
        body = self.body([], id='s', rev=alt, replace=[])        # клиент прислал самую свежую ревизию базы
        status, reply = self.post('/api/restore', body)
        self.assertEqual((status, reply['code'], reply['conflicts'][0]['reason']), (422, 'restore_conflict', 'changed'))
        self.assertEqual(self.snapshot(), before)
        shown = reply['conflicts'][0]
        status, done = self.post('/api/restore', dict(body, replace=[{'id': 's', 'rev': shown['rev']}]))
        self.assertEqual((status, [x['w'][0] for x in done['record']['data']['samples']]), (200, [x['w'][0] for x in sent]))

    def test_after_merged_conflict(self):
        self.check(True)

    def test_after_conflict_that_changed_nothing(self):
        self.check(False)


class JsonReplace(Base):
    """V09: замена из копии — точная и от увиденной ревизии, иначе ничего."""

    def setUp(self):
        super().setUp()
        original = intake('i', 1800, n=1)
        original['data']['comment'] = 'лишнее'
        db.push([original])
        self.exported = intake('i', 1800, n=1)                  # копия с отметкой уже принятой правки
        db.push([intake('i', 9000, n=2, rev=1)])

    def replace(self, rev, **extra):
        return dict(self.exported, replace=True, baseRev=rev, **extra)

    def test_stale_replace_writes_nothing_then_confirmed_replace_is_exact(self):
        other = intake('j', 700, 'B', replace=True, baseRev=0)
        before = self.snapshot()
        status, reply = self.post('/api/push', self.body([other, self.replace(1)]))
        self.assertEqual((status, reply['code']), (422, 'replace_conflict'))
        self.assertEqual([(c['id'], c['reason'], c['rev'], c['record']['data']['fed']) for c in reply['conflicts']],
                         [('i', 'changed', 2, 9000)])
        self.assertEqual(self.snapshot(), before)
        status, done = self.post('/api/push', self.body([other, self.replace(2, opId='json-1')]))
        self.assertEqual(status, 200, done)
        self.assertEqual(self.row('i')['data'], self.exported['data'])      # без слияния: комментария нет
        self.assertIn(9000, [v['data']['fed'] for v in db.record_history('i')['versions']])
        db.push([intake('i', 2000, rev=self.row('i')['rev'])])
        replay = db.push([self.replace(2, opId='json-1')], **self.context())['saved'][0]
        self.assertEqual((replay['replayed'], replay['record']['data']['fed']), (True, 2000))

    def test_equal_record_needs_no_revision_and_missing_context_is_refused(self):
        self.assertEqual(self.post('/api/push', {'records': [self.replace(2)]})[0], 422)
        db.push([self.replace(2)], **self.context())
        rev = self.row('i')['rev']
        item = db.push([self.replace(0)], **self.context())['saved'][0]
        self.assertEqual((item['unchanged'], item['rev']), (True, rev))
        for bad in (dict(self.exported, replace=True), self.replace('2'), dict(self.exported, replace='yes')):
            with self.assertRaises(state.HttpError):
                db.push([bad], **self.context())

    def test_replay_of_removal_of_a_record_the_server_never_had(self):
        body = self.body([intake('never', deleted=True, replace=True, baseRev=0, opId='json-never')])
        self.assertEqual(self.post('/api/push', body)[0], 200)
        before = self.snapshot()
        status, reply = self.post('/api/push', body)
        self.assertEqual((status, reply['saved']), (200, [{'id': 'never', 'rev': 0, 'replayed': True, 'deleted': True}]))
        self.assertEqual(self.snapshot(), before)

    def test_missing_record_duplicate_day_and_new_epoch(self):
        status, reply = self.post('/api/push', self.body([intake('gone', group='C', replace=True, baseRev=5)]))
        self.assertEqual((status, reply['conflicts'][0]['reason']), (422, 'missing'))
        before = self.snapshot()
        status, reply = self.post('/api/push', self.body([intake('twin', replace=True, baseRev=0)]))
        self.assertEqual((status, reply['conflicts'][0]['reason'], reply['conflicts'][0]['record']['id']), (422, 'same_day', 'i'))
        self.assertEqual(self.snapshot(), before)
        swap = [intake('i', deleted=True, replace=True, baseRev=2), intake('twin', replace=True, baseRev=0)]
        self.assertEqual(self.post('/api/push', self.body(swap))[0], 200)
        body = self.body([self.replace(2)])
        body['expectedEpoch'] = '999'
        self.assertEqual(self.post('/api/push', body)[0], 409)


class EditAfterDelete(Base):
    """V12: отставшее устройство не оживляет удалённое и не теряет свои данные."""

    def setUp(self):
        super().setUp()
        self.rev = db.push([intake()])['rev']
        self.deleted = db.push([intake(n=2, deleted=True, rev=self.rev, deleteOpId='gone')])['rev']

    def stale(self, **extra):
        return intake(fed=1900, n=3, rev=self.rev, author='B', **extra)

    def test_stale_edit_stays_in_trash_and_explicit_restore_returns_it(self):
        body = self.body([self.stale()])
        body['expectedRev'] = self.rev                          # устройство не видело удаления
        status, reply = self.post('/api/push', body)
        item = reply['saved'][0]
        self.assertEqual((status, item['deleted'], item['conflict']['code']), (200, True, 'deleted'))
        self.assertIn('осталась удалённой', item['note'])
        self.assertEqual(db.all_records('intake'), [])
        self.assertEqual([r['data']['fed'] for r in db.trash_records()['records']], [1900])
        before = self.snapshot()
        self.assertTrue(db.push([self.stale()])['saved'][0]['deleted'])
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(db.restore_record('i')['record']['data']['fed'], 1900)

    def test_record_without_revision_does_not_revive(self):
        item = db.push([intake(fed=2000, n=4, author='B')], **self.context())['saved'][0]
        self.assertEqual((item['deleted'], db.all_records('intake')), (True, []))

    def test_undo_by_the_one_who_deleted(self):
        typed = intake(fed=1850, n=4, rev=self.rev)             # дописали в открытой форме: это не «Вернуть»
        self.assertTrue(db.push([typed], **self.context())['saved'][0]['deleted'])
        db.push([intake(n=5, deleted=True, rev=self.rev, deleteOpId='gone-2')])
        self.assertEqual(db.all_records('intake'), [])
        back = intake(fed=1850, n=6, rev=self.rev)
        item = db.push([back], **self.context())['saved'][0]
        self.assertNotIn('deleted', item)
        self.assertEqual(len(db.all_records('intake')), 1)

    def test_excel_import_and_new_shift_after_delete_still_work(self):
        db.push([intake(fed=2100, rev=self.rev)], prepare_import=lambda con: None)
        self.assertEqual(db.all_records('intake')[0]['data']['fed'], 2100)
        shift = dict(id='shift_' + DAY, kind='shift', author='A', data=dict(date=DAY, crew={'М1': 'Иван'}))
        rev = db.push([shift])['rev']
        db.push([dict(shift, deleted=True, rev=rev)])
        db.push([dict(shift, author='B')], **self.context())
        self.assertEqual(len(db.all_records('shift')), 1)

    def test_stale_edit_moved_into_live_record_is_announced(self):
        db.push([intake('new', 1700)])
        item = db.push([self.stale()])['saved'][-1]
        self.assertEqual(item['id'], 'new')
        self.assertIn('перенесли в действующую запись', item['note'])


class LostConflictAnswer(Base):
    """Ответ о конфликте не дошёл: следующее сохранение не должно выглядеть принятым."""

    def resend(self, data, n=3, **extra):
        return dict(data, updatedAt=stamp(n), sent=[{'at': data['updatedAt'], 'by': data['author'], 'data': data['data']}],
                    **extra)

    def test_sample_conflict_is_announced_again(self):
        base = db.push([session([sample(1)])])['rev']
        db.push([session([sample(1, 55)], rev=base, n=1)])
        mine = session([sample(1, 77), sample(3, 70)], rev=base, n=2, author='B')
        lost = db.push([mine])['saved'][0]
        second = self.resend(mine)
        second['data'] = dict(mine['data'], comment='дописано позже')
        status, reply = self.post('/api/push', self.body([second]))
        item = reply['saved'][0]
        self.assertEqual((status, item['conflict'], item['note']), (200, lost['conflict'], lost['note']))
        self.assertEqual([x['w'][0] for x in item['record']['data']['samples']], [55, 70])
        self.assertEqual(item['record']['data']['comment'], 'дописано позже')
        before = self.snapshot()
        self.assertEqual(db.push([second])['saved'][0]['conflict'], lost['conflict'])
        self.assertEqual(self.snapshot(), before)

    def test_edit_of_deleted_is_announced_again(self):
        rev = db.push([intake()])['rev']
        db.push([intake(n=1, deleted=True, rev=rev, deleteOpId='gone')])
        mine = intake(fed=1900, n=2, rev=rev, author='B')
        lost = db.push([mine], **self.context())['saved'][0]
        item = db.push([self.resend(mine)], **self.context())['saved'][0]
        self.assertEqual((item['deleted'], item['conflict'], item['record']['data']['fed']), (True, lost['conflict'], 1900))
        self.assertEqual(db.all_records('intake'), [])

    def test_rejected_variant_does_not_swallow_a_write_without_stamp(self):
        """Импорт книги не ставит updatedAt: совпадение с непринятым вариантом не считается уже записанным."""
        base = db.push([session([sample(1)])])['rev']
        head = db.push([session([sample(1, 55)], rev=base, n=1)])['rev']
        db.push([session([sample(1, 77)], rev=base, n=2, author='B')])
        db.push([session([sample(1, 77)], rev=head)], prepare_import=lambda con: None)
        self.assertEqual(self.row('s')['data']['samples'][0]['w'][0], 77)


class ManualWeight(Base):
    """Подтверждение веса (fedManual, docs/kepler-fe-2315.md) переезжает вместе с самим весом."""

    def test_flag_is_boolean_and_travels_with_weight(self):
        def row(fed, rev=None, author='op', **data):
            out = intake(fed=fed, author=author, **({'rev': rev} if rev else {}))
            out['data'].update(data)
            return out

        with self.assertRaises(state.HttpError):
            db.push([row(1800, fedManual='yes')])
        rev = db.push([row(900, fedEstimated=True)])['rev']
        db.push([row(1050, rev, fedManual=True)])
        db.push([row(900, rev, 'B', fedEstimated=True, comment='другое поле')])   # вес не менял
        stored = self.row('i')['data']
        self.assertEqual((stored['fed'], stored.get('fedManual'), stored.get('fedEstimated'), stored['comment']),
                         (1050, True, None, 'другое поле'))


class Migration(Base):
    def test_database_without_new_tables_upgrades_and_keeps_data(self):
        db.push([intake(n=1)])
        with db.db_tx(write=True) as con:
            con.execute('drop table write_receipt')
            con.execute('drop table conflict_version')
        db.init_db()
        before = self.context()
        item = db.push([intake(n=1)])['saved'][0]               # принято до квитанций: узнаётся как прежде
        self.assertEqual((item['rev'], self.context()), (1, before))


if __name__ == '__main__':
    unittest.main()
