"""Суточная ведомость и отложенные правки на вымышленных данных."""
import unittest

from test_push_2315 import Base, intake
from srv import db, state


class IntakeDraftConflicts(Base):
    def row_to_write(self, data, step, rev=0, *, rid='i', **extra):
        row = intake(rid=rid, rev=rev, n=step, protectIntakeDraft=True, **extra)
        row['data'].update(data)
        return row

    def write(self, *args, **kwargs):
        return db.push([self.row_to_write(*args, **kwargs)])['saved'][-1]

    def alternative(self, answer):
        return next(v for v in db.record_history(answer['id'])['versions'] if v['rev'] == answer['conflict']['rev'])

    def test_stale_ref_preserves_server_and_client(self):
        initial = self.write({'ref': 40}, 1)
        self.write({'ref': 80}, 2, initial['rev'])
        late = self.row_to_write({'ref': 120}, 3, initial['rev'], opId='stale-120')
        answer = db.push([late])['saved'][0]
        self.assertEqual(self.row('i')['data']['ref'], 80)
        self.assertEqual(answer['conflict']['fields'], ['ref', 'refNone'])
        self.assertEqual(answer['record']['data']['ref'], 80)
        self.assertIn('80 кг', answer['note'])
        self.assertIn('120 кг', answer['note'])
        self.assertNotIn('protectIntakeDraft', answer['record']['data'])
        alt = self.alternative(answer)
        self.assertEqual((alt['data']['ref'], alt['conflict']), (120, True))
        before = self.snapshot()
        db.init_db()
        replay = db.push([late])['saved'][0]
        self.assertTrue(replay['replayed'])
        self.assertEqual(replay['conflict'], answer['conflict'])
        self.assertEqual(self.snapshot(), before)

    def test_linked_ref_and_other_fields(self):
        initial = self.write({'ref': 40, 'dm': 41, 'refdm': 55, 'comment': 'исходный'}, 1)
        changes = dict(ref=None, refNone=True, dm=42, refdm=56, comment='с сервера')
        self.write(changes, 2, initial['rev'])
        draft = dict(ref=120, dm=43, refdm=None, comment='', fed=2400)
        answer = self.write(draft, 3, initial['rev'])
        self.assertEqual(answer['conflict']['fields'], ['ref', 'refNone', 'dm', 'refdm', 'comment'])
        active = answer['record']['data']
        self.assertEqual([active.get(k) for k in changes], list(changes.values()))
        self.assertEqual(active['fed'], 2400)
        alt = self.alternative(answer)['data']
        self.assertEqual([alt.get(k) for k in ('ref', 'refNone', 'dm', 'refdm', 'comment', 'fed')],
                         [120, None, 43, None, '', 2400])
        restored = db.restore_record('i', answer['conflict']['rev'], replace=[], **self.context())
        self.assertEqual(restored['record']['data'], alt)

    def test_independent_and_equal_changes(self):
        base = self.write({'ref': 40}, 1)['rev']
        self.write({'ref': 80}, 2, base)
        result = self.write({'ref': 40, 'comment': 'черновик'}, 3, base)
        self.assertNotIn('conflict', result)
        self.assertEqual((result['data']['ref'], result['data']['comment']), (80, 'черновик'))
        rev = result['rev']
        same = self.write({'ref': 80}, 4, base)
        self.assertNotIn('conflict', same)
        self.assertEqual(same['rev'], rev)

    def test_own_ack_and_merged_alternative_keep_milk_binding(self):
        initial_data = dict(ref=40, heads=5, milk=30, milkDp={'kg': 150, 'heads': 5})
        initial = self.write(initial_data, 1)['rev']
        first = self.row_to_write(dict(initial_data, ref=50), 2, initial, author='A')
        db.push([first])
        sent = [dict(at=first['updatedAt'], by='A', data=first['data'])]
        second = self.write(dict(initial_data, ref=60), 3, initial, author='A', sent=sent)
        self.assertNotIn('conflict', second)
        server_data = dict(ref=80, heads=6, milk=25, milkDp={'kg': 150, 'heads': 6})
        self.write(server_data, 4, second['rev'], author='B')
        result = self.write(dict(initial_data, ref=120, comment='мой'), 5, second['rev'], author='A')
        for variant, ref in ((result['record']['data'], 80), (self.alternative(result)['data'], 120)):
            self.assertEqual((variant['ref'], variant['heads'], variant['milk'], variant['milkDp'], variant['comment']),
                             (ref, 6, 25, {'kg': 150, 'heads': 6}, 'мой'))

    def test_restore_after_concurrent_edits_checks_exact_confirmation(self):
        base = self.write({'ref': 40}, 1)['rev']
        server = self.write({'ref': 80}, 2, base)['rev']
        conflict = self.write({'ref': 120}, 3, base)
        target = conflict['conflict']['rev']
        ctx = dict(self.context(), expected_min_rev=server)
        newest = self.write({'ref': 90}, 4, server)['rev']
        with self.assertRaises(db.ConflictError) as caught:
            db.restore_record('i', target, replace=[], **ctx)
        self.assertEqual(caught.exception.payload['conflicts'][0]['rev'], newest)
        newer = self.write({'ref': 100}, 5, newest)['rev']
        with self.assertRaises(db.ConflictError):
            db.restore_record('i', target, replace=[dict(id='i', rev=newest)], **ctx)
        self.assertEqual(self.row('i')['data']['ref'], 100)
        confirmed = db.restore_record('i', target, replace=[dict(id='i', rev=newer)], op_id='confirmed', **ctx)
        self.assertEqual(confirmed['record']['data']['ref'], 120)
        before = self.snapshot()
        self.assertTrue(db.restore_record('i', target, op_id='confirmed', **ctx)['replayed'])
        self.assertEqual(self.snapshot(), before)

    def test_historical_api_and_explicit_replace_remain_available(self):
        base = self.write({'ref': 40}, 1)['rev']
        self.write({'ref': 80}, 2, base)
        old_api = self.row_to_write({'ref': 120}, 3, base)
        del old_api['protectIntakeDraft']
        current = db.push([old_api])['saved'][0]
        self.assertNotIn('conflict', current)
        self.assertEqual(self.row('i')['data']['ref'], 120)
        replaced = self.row_to_write({'ref': 45}, 4, baseRev=current['rev'], replace=True)
        self.assertNotIn('conflict', db.push([replaced], **self.context())['saved'][0])
        self.assertEqual(self.row('i')['data']['ref'], 45)
        excel = self.row_to_write({'ref': 50}, 5, base)
        result = db.push([excel], prepare_import=lambda con: None)['saved'][0]
        self.assertNotIn('conflict', result)
        self.assertEqual(self.row('i')['data']['ref'], 50)

    def test_unknown_old_revision_still_protects_ref(self):
        base = self.write({'ref': 40}, 1)['rev']
        self.write({'ref': 80}, 2, base)
        late = self.row_to_write({'ref': 120}, 3)
        answer = db.push([late])['saved'][0]
        self.assertEqual(answer['record']['data']['ref'], 80)
        self.assertEqual(self.alternative(answer)['data']['ref'], 120)

    def test_stale_edit_follows_same_day_record_after_join(self):
        base = self.write({'ref': 40}, 1)['rev']
        self.write({'ref': 80}, 2, rid='live')
        self.assertTrue(self.row('i')['deleted'])
        late = self.row_to_write({'ref': 120, 'comment': 'для той же ведомости'}, 3, base, opId='late-join')
        source, answer = db.push([late])['saved']
        self.assertEqual((source['id'], source['deleted'], answer['id']), ('i', True, 'live'))
        self.assertEqual(answer['record']['data']['ref'], 80)
        self.assertEqual(answer['record']['data']['comment'], 'для той же ведомости')
        self.assertEqual(self.alternative(answer)['data']['ref'], 120)
        self.assertEqual(db.push([late])['saved'][-1]['conflict'], answer['conflict'])

    def test_separately_created_draft_with_known_base_keeps_live_ref(self):
        base = self.write({'ref': 40}, 1)['rev']
        previous = self.row('i')['data']
        self.write({'ref': 80}, 2, base)
        late = self.row_to_write({'ref': 120}, 3, rid='draft', base=previous, opId='draft-new-id')
        source, answer = db.push([late])['saved']
        self.assertEqual((source['id'], source['deleted'], answer['id']), ('draft', True, 'i'))
        self.assertEqual(answer['record']['data']['ref'], 80)
        self.assertEqual(self.alternative(answer)['data']['ref'], 120)

    def test_bad_operation_marker_is_rejected(self):
        attempt = self.row_to_write({'ref': 40}, 1)
        attempt['protectIntakeDraft'] = 'true'
        with self.assertRaises(state.HttpError) as caught:
            db.push([attempt])
        self.assertEqual(caught.exception.status, 422)


if __name__ == '__main__':
    unittest.main()
