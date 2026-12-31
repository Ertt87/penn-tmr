# -*- coding: utf-8 -*-
"""Ручной перенос DairyPlan и слияние ведомости на синтетической SQLite."""
import unittest

from test_push_2315 import Base, DAY, intake
import test_heads_review_2315 as heads_tests
from srv import db, merge, state, validator


SHEET = dict(date=DAY, group='A', heads=5, headsSource='snapshot', fed=140, dm=50, ref=10, refdm=50)
TRANSFER = dict(SHEET, milk=30, milkDp={'kg': 150, 'heads': 5})
NEW_HEADS = dict(SHEET, heads=6, headsSource='manual', headsManual=True)


class MilkBinding(Base):
    def save(self, data, n, *, rid='i', rev=0, **kwargs):
        record = intake(rid, n=n, data=data, baseRev=rev, **kwargs)
        return db.push([record])['saved'][-1]

    def check_binding(self, data, kg, heads, milk):
        self.assertEqual((data['heads'], data['milk'], data['milkDp']), (heads, milk, {'kg': kg, 'heads': heads}))

    def test_two_devices_in_both_orders(self):
        for reverse in (False, True):
            with self.subTest(reverse=reverse):
                rid = 'i' if reverse else 'j'
                group = 'B' if reverse else 'A'
                rev = self.save(dict(SHEET, group=group), 1, rid=rid)['rev']
                first, second = (TRANSFER, NEW_HEADS) if reverse else (NEW_HEADS, TRANSFER)
                self.save(dict(first, group=group), 2, rid=rid, rev=rev, author='A')
                result = self.save(dict(second, group=group), 3, rid=rid, rev=rev, author='B')
                self.check_binding(self.row(rid)['data'], 150, 6, 25)
                self.check_binding(result['data'], 150, 6, 25)
                self.assertIn('Надой пересчитан', result['note'])
                self.assertNotIn('conflict', result)
                self.assertTrue(self.row(rid)['data']['headsManual'])
                self.assertEqual(len(db.record_history(rid)['versions']), 2)

    def test_reload_keeps_exact_mass_and_unrelated_changes_keep_binding(self):
        value = dict(TRANSFER, milk=30.01, milkDp={'kg': 150.04, 'heads': 5})
        rev = self.save(value, 1)['rev']
        db.init_db()
        data = db.sync_since(0)['records'][-1]['data']
        self.check_binding(data, 150.04, 5, 30.01)
        self.assertNotEqual(data['heads'] * data['milk'], data['milkDp']['kg'])
        legacy = dict(SHEET, milk=30.01, comment='пометка')
        rev = self.save(legacy, 2, rev=rev)['rev']
        self.check_binding(self.row('i')['data'], 150.04, 5, 30.01)
        self.assertEqual(self.row('i')['data']['comment'], 'пометка')
        self.save(dict(NEW_HEADS, comment='пометка', milk=25.01, milkDp={'kg': 150.04, 'heads': 6}), 3, rev=rev)
        self.check_binding(self.row('i')['data'], 150.04, 6, 25.01)

    def test_manual_replacement_clear_and_explicit_detachment(self):
        rev = 0
        changes = ({'milk': 31}, {'milk': None}, {'milk': 30, 'milkDp': None})
        for n, manual in enumerate(changes):
            with self.subTest(manual=manual):
                rev = self.save(TRANSFER, 2 * n + 1, rev=rev)['rev']
                result = self.save(dict(SHEET, **manual), 2 * n + 2, rev=rev)
                rev = result['rev']
                data = self.row('i')['data']
                self.assertNotIn('milkDp', data)
                self.assertEqual(data.get('milk'), manual['milk'])
                self.assertNotIn('conflict', result)

    def test_same_day_duplicate_both_orders(self):
        for reverse in (False, True):
            with self.subTest(reverse=reverse):
                suffix = str(int(reverse))
                group = 'B' if reverse else 'A'
                first, second = (TRANSFER, NEW_HEADS) if reverse else (NEW_HEADS, TRANSFER)
                self.save(dict(first, group=group), 1, rid='i' + suffix)
                result = self.save(dict(second, group=group), 2, rid='j' + suffix, base=dict(SHEET, group=group))
                self.check_binding(self.row('j' + suffix)['data'], 150, 6, 25)
                self.assertTrue(self.row('i' + suffix)['deleted'])
                self.assertIn('Надой пересчитан', result['note'])

    def test_unbased_duplicate_fills_heads_without_separating_milk_and_mass(self):
        carried = dict(TRANSFER, headsSource='prev')
        self.save(NEW_HEADS, 1)
        result = self.save(carried, 2, rid='next')
        self.check_binding(self.row('next')['data'], 150, 6, 25)
        self.assertIn('Надой пересчитан', result['note'])

    def test_competing_duplicate_remains_resolvable_under_live_id(self):
        self.save(TRANSFER, 1)
        own = dict(NEW_HEADS, milk=33)
        result = self.save(own, 2, rid='other', opId='other')
        self.assertEqual(result['id'], 'i')
        self.assertEqual(result['conflict']['code'], 'milk')
        self.check_binding(self.row('i')['data'], 150, 5, 30)
        with db.db_tx() as con:
            self.assertIsNone(con.execute("select id from rec where id = 'other'").fetchone())
        replay = self.save(own, 2, rid='other', opId='other')
        self.assertEqual(replay['conflict'], result['conflict'])
        self.assertEqual(db.restore_record('i', result['conflict']['rev'])['record']['data'], own)

    def test_old_queue_with_unchanged_manual_number_rebases_current_binding(self):
        old = dict(SHEET, milk=30)
        rev = self.save(old, 1)['rev']
        self.save(TRANSFER, 2, rev=rev)
        queued = dict(NEW_HEADS, milk=30)
        result = self.save(queued, 3, rev=rev, author='старый клиент', base=old, opId='legacy')
        self.check_binding(self.row('i')['data'], 150, 6, 25)
        self.assertIn('Надой пересчитан', result['note'])
        replay = self.save(queued, 3, rev=rev, author='старый клиент', base=old, opId='legacy')
        self.assertEqual(replay['note'], result['note'])

    def test_old_queue_without_a_binding_keeps_manual_input(self):
        old = dict(SHEET, milk=30)
        rev = self.save(old, 1)['rev']
        self.save(dict(old, comment='с другого устройства'), 2, rev=rev)
        result = self.save(dict(NEW_HEADS, milk=30), 3, rev=rev, author='старый клиент', base=old)
        data = self.row('i')['data']
        self.assertEqual((data['heads'], data['milk'], data['comment']), (6, 30, 'с другого устройства'))
        self.assertNotIn('milkDp', data)
        self.assertNotIn('conflict', result)

    def test_legacy_clear_uses_history_and_keeps_foreign_edits(self):
        rev = self.save(TRANSFER, 1)['rev']
        resized = dict(NEW_HEADS, milk=25, milkDp={'kg': 150, 'heads': 6}, comment='с другого устройства')
        self.save(resized, 2, rev=rev, author='A')
        result = self.save(SHEET, 3, rev=rev, author='B', opId='clear')
        self.assertNotIn('conflict', result)
        self.assertEqual(self.row('i')['data'], dict(NEW_HEADS, comment=resized['comment']))
        self.assertEqual(self.save(SHEET, 3, rev=rev, author='B', opId='clear')['rev'], result['rev'])

    def test_legacy_clear_conflicts_with_new_manual_milk(self):
        rev = self.save(TRANSFER, 1)['rev']
        current = dict(SHEET, milk=31)
        self.save(current, 2, rev=rev, author='A')
        result = self.save(SHEET, 3, rev=rev, author='B', base=dict(SHEET, milk=30))
        self.assertEqual(result['conflict']['code'], 'milk')
        self.assertEqual(self.row('i')['data'], current)
        self.assertEqual(db.record_history('i')['versions'][0]['data'], SHEET)

    def test_legacy_omission_with_uncertain_base_is_a_conflict(self):
        rev = self.save(TRANSFER, 1)['rev']
        for n, kwargs in enumerate(({'seenRev': rev}, {'rev': rev, 'base': SHEET}), start=2):
            with self.subTest(kwargs=kwargs):
                result = self.save(SHEET, n, **kwargs)
                self.assertEqual(result['conflict']['code'], 'milk')
                self.assertIn('Неясно, был ли надой очищен', result['note'])
                self.assertEqual(self.row('i')['data'], TRANSFER)
                self.assertEqual(db.record_history('i')['versions'][0]['data'], SHEET)

    def test_current_clear_with_null_in_either_field_and_another_edit(self):
        for n, cleared in enumerate(({'milk': None}, {'milkDp': None}, {'milk': None, 'milkDp': None})):
            with self.subTest(cleared=cleared):
                rid, group = 'i' + str(n), 'Группа ' + str(n)
                rev = self.save(dict(TRANSFER, group=group), 1, rid=rid)['rev']
                result = self.save(dict(NEW_HEADS, group=group, **cleared), 2, rid=rid, rev=rev)
                self.assertNotIn('conflict', result)
                data = self.row(rid)['data']
                self.assertEqual(data['heads'], 6)
                self.assertIsNone(data.get('milk'))
                self.assertNotIn('milkDp', data)

    def test_unknown_stale_revision_cannot_override_binding_even_with_client_base(self):
        self.save(TRANSFER, 1)
        queued = dict(NEW_HEADS, milk=30)
        result = self.save(queued, 2, base=dict(SHEET, milk=30))
        self.assertEqual(result['conflict']['code'], 'milk')
        self.check_binding(self.row('i')['data'], 150, 5, 30)
        self.assertEqual(db.record_history('i')['versions'][0]['data'], queued)

    def test_rate_out_of_bounds_preserves_the_two_versions(self):
        rev = self.save(SHEET, 1)['rev']
        self.save(TRANSFER, 2, rev=rev)
        own = dict(NEW_HEADS, heads=1)
        result = self.save(own, 3, rev=rev)
        self.assertEqual(result['conflict']['code'], 'milk')
        self.check_binding(self.row('i')['data'], 150, 5, 30)
        self.assertEqual(db.record_history('i')['versions'][0]['data'], own)

    def test_concurrent_clear_is_not_filled_from_older_binding(self):
        rev = self.save(TRANSFER, 1)['rev']
        self.save(dict(SHEET, milk=None, milkDp=None), 2, rev=rev)
        self.save(dict(TRANSFER, comment='другая правка'), 3, rev=rev)
        data = self.row('i')['data']
        self.assertIsNone(data.get('milk'))
        self.assertNotIn('milkDp', data)
        self.assertEqual(data['comment'], 'другая правка')

    def test_manual_detachment_and_foreign_heads_are_separate_variants(self):
        manual = dict(SHEET, milk=30, milkDp=None)
        resized = dict(NEW_HEADS, milk=25, milkDp={'kg': 150, 'heads': 6})
        for reverse in (False, True):
            with self.subTest(reverse=reverse):
                rid = 'i' if reverse else 'j'
                group = 'B' if reverse else 'A'
                rev = self.save(dict(TRANSFER, group=group), 1, rid=rid)['rev']
                first, second = (manual, resized) if reverse else (resized, manual)
                self.save(dict(first, group=group), 2, rid=rid, rev=rev, author='A')
                result = self.save(dict(second, group=group), 3, rid=rid, rev=rev, author='B')
                self.assertEqual(result['conflict']['code'], 'milk')
                data = self.row(rid)['data']
                self.assertEqual((data['heads'], data['milk']), (first['heads'], first['milk']))
                alt = db.record_history(rid)['versions'][0]['data']
                self.assertEqual((alt['heads'], alt['milk']), (second['heads'], second['milk']))

    def test_two_different_milk_edits_are_restorable_and_replayable(self):
        rev = self.save(SHEET, 1)['rev']
        self.save(TRANSFER, 2, rev=rev, author='A')
        own = dict(NEW_HEADS, milk=31)
        result = self.save(own, 3, rev=rev, author='B', opId='own')
        conflict = result['conflict']
        self.assertEqual(conflict['code'], 'milk')
        self.check_binding(self.row('i')['data'], 150, 5, 30)
        alt = db.record_history('i')['versions'][0]
        self.assertEqual((alt['data'], alt['rev'], alt['conflict']), (own, conflict['rev'], True))
        replay = self.save(own, 3, rev=rev, author='B', opId='own')
        self.assertEqual(replay['conflict'], conflict)
        restored = db.restore_record('i', conflict['rev'])
        self.assertEqual(restored['record']['data'], own)
        restored = db.restore_record('i', result['rev'])
        self.check_binding(restored['record']['data'], 150, 5, 30)

    def test_deleted_row_edit_joins_replacement_without_changing_total(self):
        rev = self.save(SHEET, 1)['rev']
        self.save(SHEET, 2, rev=rev, deleted=True)
        self.save(NEW_HEADS, 3, rid='replacement')
        result = self.save(TRANSFER, 4, rev=rev, author='A')
        self.assertEqual(result['id'], 'replacement')
        self.assertTrue(self.row('i')['deleted'])
        self.check_binding(self.row('replacement')['data'], 150, 6, 25)
        self.assertIn('Надой пересчитан', result['note'])

    def test_transfer_after_delete_stays_in_trash_and_can_be_restored(self):
        rev = self.save(SHEET, 1)['rev']
        self.save(SHEET, 2, rev=rev, deleted=True)
        result = self.save(TRANSFER, 3, rev=rev, author='A')
        self.assertEqual(result['conflict']['code'], 'deleted')
        self.assertTrue(self.row('i')['deleted'])
        self.check_binding(self.row('i')['data'], 150, 5, 30)
        restored = db.restore_record('i')['record']
        self.assertFalse(restored['deleted'])
        self.check_binding(restored['data'], 150, 5, 30)

    def test_json_replace_round_trip_and_history(self):
        rev = self.save(TRANSFER, 1)['rev']
        ctx = self.body([])
        data = self.row('i')['data']
        body = dict(ctx, records=[intake('i', data=data, baseRev=0, replace=True)])
        status, _ = self.post('/api/push', body)
        self.assertEqual(status, 200)
        body['records'] = [intake('i', data=dict(SHEET, milk=29), baseRev=rev, replace=True)]
        status, _ = self.post('/api/push', body)
        self.assertEqual(status, 200)
        self.assertNotIn('milkDp', self.row('i')['data'])
        self.check_binding(db.record_history('i')['versions'][0]['data'], 150, 5, 30)
        self.check_binding(db.restore_record('i', rev)['record']['data'], 150, 5, 30)

    def test_invalid_bindings_are_rejected_without_writes(self):
        examples = [True, [], {}, {'kg': True, 'heads': 5}, {'kg': '150', 'heads': 5}, {'kg': 0, 'heads': 5},
                    {'kg': float('inf'), 'heads': 5}, {'kg': 10**400, 'heads': 5}, {'kg': 150, 'heads': True},
                    {'kg': 150, 'heads': 0}, {'kg': 150, 'heads': 1_000_001}, {'kg': 150, 'heads': 5.5},
                    {'kg': 150, 'heads': 6}, {'kg': 151, 'heads': 5}, {'kg': 150, 'heads': 5, 'autoMilk': 160}]
        before = self.snapshot()
        for binding in examples:
            with self.subTest(binding=binding), self.assertRaises(state.HttpError) as caught:
                self.save(dict(TRANSFER, milkDp=binding), 1)
            self.assertEqual(caught.exception.status, 422)
        for change in ({'heads': None}, {'milk': None}, {'autoMilk': 150}, {'milkKg': 150}):
            with self.subTest(change=change), self.assertRaises(state.HttpError):
                self.save(dict(TRANSFER, **change), 1)
        self.assertEqual(self.snapshot(), before)

    def test_positive_rounding_matches_javascript_and_bounds(self):
        for kg, heads, value in ((0.125, 1, 0.13), (1.005, 1, 1.0), (100, 6, 16.67),
                                 (0.004999999999999999, 1, None), (120.0051, 1, None),
                                 (120_000_000, 1_000_000, 120)):
            with self.subTest(kg=kg, heads=heads):
                self.assertEqual(validator.milk_dp_value(kg, heads), value)

    def test_history_rejects_inconsistent_provenance(self):
        rev = self.save(TRANSFER, 1)['rev']
        self.save(dict(TRANSFER, comment='новая правка'), 2, rev=rev)
        # Повреждённая историческая запись не проходит тот же барьер, что обычная запись и JSON.
        with db.db_tx(write=True) as con:
            con.execute("update history set data = json_set(data, '$.heads', 6) where id = 'i' and rev = ?", (rev,))
        before = self.snapshot()
        with self.assertRaises(state.HttpError) as caught:
            db.restore_record('i', rev)
        self.assertEqual(caught.exception.status, 422)
        self.assertEqual(self.snapshot(), before)

    def test_merge_functions_keep_legacy_manual_behavior(self):
        unbound = dict(SHEET, milk=30)
        merged = merge.merge_record('intake', SHEET, NEW_HEADS, unbound)
        joined = merge.join_new_intake(SHEET, NEW_HEADS, unbound)
        self.assertEqual(merged, joined)
        self.assertEqual((merged['heads'], merged['milk']), (6, 30))
        self.assertNotIn('milkDp', merged)


class MilkIsManual(heads_tests.HeadsBase):
    def test_transfer_does_not_confirm_automatic_milk_or_partial_heads(self):
        self.confirm()
        self.pair()
        self.live()
        self.assertIsNotNone(self.row()['autoMilk'])
        transferred = dict(heads_tests.SHEET, milk=30, milkDp={'kg': 150, 'heads': 5}, headsPartial=True)
        self.push(transferred)
        self.assertTrue(self.data_of()['headsPartial'])
        self.assertEqual(self.data_of()['milkDp'], transferred['milkDp'])
        self.assertIsNone(self.row()['autoMilk'])
        self.assertIsNone(self.row()['heads'])
        self.assertEqual(self.row()['manualMilk'], 30)
        self.assertEqual(self.row()['source'], 'manual')


if __name__ == '__main__':
    unittest.main()
