"""Пограничные регрессии V24 / push (2.3.15):
1) пересохранение неизменённой ведомости с отсутствующим milk -> milk: null без пустой правки и потери подтверждения;
2) явная замена replace: true без opId с изменением только комментария (и при переименовании) не переносит поголовье.

Только синтетические данные во временных БД.
python -B -X utf8 app/tests/test_heads_review_2315_boundary.py
"""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_dairyplan_server as fixture
import test_heads_review_2315 as heads_base
from srv import db, state
from srv.http_api import Handler

DAY = fixture.DAY
SHEET = heads_base.SHEET


class BoundaryBase(heads_base.HeadsBase):
    def context(self):
        with db.db_tx() as con:
            return dict(expected_db_id=db.db_id(con), expected_epoch=db.db_epoch(con),
                        expected_min_rev=db.get_server_seq(con))

    def seq(self):
        return self.context()['expected_min_rev']

    def row_of(self, gid):
        return next(d for d in fixture.dp.days(DAY, DAY)['days'] if d['groupId'] == gid)

    def snapshot(self):
        with db.db_tx() as con:
            return [[tuple(r) for r in con.execute('SELECT * FROM %s' % t)]
                    for t in ('rec', 'history', 'write_receipt', 'delete_receipt', 'conflict_version', 'dp_heads')]

    def post_push(self, records, **extra):
        handler = Handler.__new__(Handler)
        handler.path = '/api/push'
        handler.check_request_security = lambda **_: None
        ctx = self.context()
        body = {'client': state.VERSION, 'records': records,
                'expectedDbId': ctx['expected_db_id'], 'expectedEpoch': ctx['expected_epoch'],
                'expectedRev': ctx['expected_min_rev']}
        body.update(extra)
        handler.read_json = lambda: body
        sent = []
        handler.send_json = lambda obj, status=200: sent.append((status, obj))
        handler._log_internal_error = self.fail
        handler.do_POST()
        return sent[0]


class TestEquivalentAbsentMilk(BoundaryBase):
    """Случай 1: неизменённая строка с отсутствующим milk проходит форму и возвращается с milk: null."""

    def test_unchanged_form_save_with_milk_null_writes_nothing_and_keeps_heads(self):
        self.confirm()
        self.pair()
        self.live()
        before_rev, before_seq = self.rev_of('feed'), self.seq()
        before_hist = len(db.record_history('feed')['versions'])
        before_row = self.row()
        self.assertIsNotNone(before_row['autoMilk'])

        reply = self.push(dict(SHEET, milk=None))
        item = reply['saved'][0]
        self.assertEqual(reply['rev'], before_seq)
        self.assertEqual(item['rev'], before_rev)
        self.assertEqual(self.rev_of('feed'), before_rev)
        self.assertEqual(item['data'], SHEET)
        self.assertEqual(len(db.record_history('feed')['versions']), before_hist)
        self.assertNotIn('milk', self.data_of())
        after_row = self.row()
        self.assertEqual((after_row['heads'], after_row['headsInvalidated'], after_row['autoMilk'], after_row['source']),
                         (5, None, before_row['autoMilk'], 'dairyplan'))

    def test_milk_null_to_absent_milk_is_also_equivalent_noop(self):
        self.confirm(dict(SHEET, milk=None))
        before_rev, before_seq = self.rev_of('feed'), self.seq()
        before_hist = len(db.record_history('feed')['versions'])

        reply = self.push(dict(SHEET))
        self.assertEqual((reply['rev'], reply['saved'][0]['rev'], self.rev_of('feed')),
                         (before_seq, before_rev, before_rev))
        self.assertEqual(len(db.record_history('feed')['versions']), before_hist)
        self.assert_kept()

    def test_minimal_row_and_commented_row_without_milk_stay_confirmed(self):
        minimal = dict(date=DAY, group='Дойные', stage='lact', heads=5, fed=1000, dm=45, ref=15)
        self.confirm(minimal)
        rev_min, seq_min = self.rev_of('feed'), self.seq()
        reply = self.push(dict(minimal, milk=None))
        self.assertEqual((reply['rev'], reply['saved'][0]['rev'], self.rev_of('feed')), (seq_min, rev_min, rev_min))
        self.assert_kept()

        self.confirm(dict(SHEET, comment='утренняя проверка'))
        rev_c, seq_c = self.rev_of('feed'), self.seq()
        reply2 = self.push(dict(SHEET, comment='утренняя проверка', milk=None))
        self.assertEqual((reply2['rev'], reply2['saved'][0]['rev'], self.rev_of('feed')), (seq_c, rev_c, rev_c))
        self.assert_kept()

    def test_noop_milk_null_still_records_receipt_for_v02_replay_protection(self):
        for label, extra in (('with opId', {'opId': 'noop-op-1'}), ('by stamp only', {})):
            with self.subTest(label):
                self.confirm(dict(SHEET, comment=label))
                rev1, seq1 = self.rev_of('feed'), self.seq()
                noop_rec = dict(id='feed', kind='intake', data=dict(SHEET, comment=label, milk=None), rev=rev1,
                                author='op', updatedAt='2030-01-17T08:00:00Z', **extra)
                reply = db.push([noop_rec])
                self.assertEqual((reply['rev'], reply['saved'][0]['rev'], self.rev_of('feed')), (seq1, rev1, rev1))
                self.assert_kept()
                # Последующая реальная правка
                rev2 = self.push(dict(SHEET, comment=label, fed=1250))['saved'][0]['rev']
                self.assertGreater(rev2, rev1)
                # Повтор старого noop-запроса не откатывает 1250
                before = self.snapshot()
                replayed = db.push([noop_rec])['saved'][0]
                self.assertTrue(replayed['replayed'])
                self.assertEqual(replayed['record']['data']['fed'], 1250)
                self.assertEqual(self.data_of()['fed'], 1250)
                self.assertEqual(self.snapshot(), before)

    def test_explicit_milk_clear_and_milk_addition_are_not_ignored(self):
        # Явная очистка заполненного ручного молока -> milk: None
        self.confirm(dict(SHEET, milk=20))
        rev1 = self.rev_of('feed')
        self.assertGreater(self.push(dict(SHEET, milk=None))['rev'], rev1)
        self.assertIsNone(self.data_of().get('milk'))
        self.assert_dropped()

        # Явная очистка удалением ключа milk
        self.confirm(dict(SHEET, milk=20))
        rev2 = self.rev_of('feed')
        self.assertGreater(self.push(dict(SHEET))['rev'], rev2)
        self.assertNotIn('milk', self.data_of())
        self.assert_dropped()

        # Добавление ручного молока (было без ключа -> 22; было None -> 22)
        for base_data in (dict(SHEET), dict(SHEET, milk=None)):
            with self.subTest(had_key='milk' in base_data):
                self.confirm(base_data)
                rev_b = self.rev_of('feed')
                self.assertGreater(self.push(dict(SHEET, milk=22))['rev'], rev_b)
                self.assertEqual(self.data_of()['milk'], 22)
                self.assert_dropped()

    def test_no_expansion_of_neutral_fields_or_types(self):
        cases = {
            'fed changed': dict(SHEET, milk=None, fed=1001),
            'int to float': dict(SHEET, milk=None, fed=1000.0),
            'null in other field': dict(SHEET, milk=None, mixer=None),
            'stage changed': dict(SHEET, milk=None, stage='fresh'),
            'removed ref key': {k: v for k, v in dict(SHEET, milk=None).items() if k != 'ref'},
            'comment None vs empty': dict(SHEET, milk=None, comment=None),
        }
        for name, payload in cases.items():
            with self.subTest(name):
                self.confirm()
                rev_before = self.rev_of('feed')
                self.assertGreater(self.push(payload)['rev'], rev_before)
                self.assert_dropped()

        # Минимальная запись без ключа comment: добавление comment='' не считается пустой правкой
        minimal = dict(date=DAY, group='Дойные', stage='lact', heads=5, fed=1000, dm=45, ref=15)
        self.confirm(minimal)
        rev_min = self.rev_of('feed')
        self.assertGreater(self.push(dict(minimal, comment='', milk=None))['rev'], rev_min)
        self.assert_dropped()

    def test_explicit_replace_with_milk_null_still_replaces_and_drops_heads(self):
        for label, extra in (('without opId', {}), ('with opId', {'opId': 'rep-milk-null'})):
            with self.subTest(label):
                base = dict(SHEET, comment=label)
                self.confirm(base)
                self.assertNotIn('milk', self.data_of())
                rev1 = self.rev_of('feed')
                ctx = self.context()
                res = db.push([dict(id='feed', kind='intake', data=dict(base, milk=None),
                                    replace=True, baseRev=rev1, author='op',
                                    updatedAt='2030-01-17T09:00:00Z', **extra)],
                              expected_db_id=ctx['expected_db_id'], expected_epoch=ctx['expected_epoch'])
                self.assertGreater(res['saved'][0]['rev'], rev1)
                self.assertIn('milk', self.data_of())
                self.assertIsNone(self.data_of()['milk'])
                self.assert_dropped()

    def test_dropped_confirmation_never_revives_on_milk_null_noop(self):
        self.confirm()
        self.push(dict(SHEET, fed=1100))
        self.assert_dropped()
        rev2, seq2 = self.rev_of('feed'), self.seq()
        reply = self.push(dict(SHEET, fed=1100, milk=None))
        self.assertEqual((reply['rev'], reply['saved'][0]['rev'], self.rev_of('feed')), (seq2, rev2, rev2))
        self.assert_dropped()

    def test_deleted_row_with_milk_null_stays_in_trash(self):
        self.confirm()
        rev_del = self.push(SHEET, deleted=True, deleteOpId='del-milk-1')['rev']
        item = db.push([dict(id='feed', kind='intake', data=dict(SHEET, milk=None), rev=rev_del - 1,
                             author='B', updatedAt='2030-01-17T09:10:00Z')])['saved'][0]
        self.assertTrue(item['deleted'])
        self.assertEqual(db.all_records('intake'), [])


class TestExplicitReplaceWithoutOpId(BoundaryBase):
    """Случай 2: явная замена replace: true без opId не переносит подтверждение поголовья."""

    def test_replace_without_opid_comment_only_drops_heads_and_never_carries_later(self):
        self.confirm()
        self.pair()
        self.live()
        rev1 = self.rev_of('feed')
        status, reply = self.post_push([dict(id='feed', kind='intake',
                                             data=dict(SHEET, comment='из копии без opId'),
                                             replace=True, baseRev=rev1, author='op',
                                             updatedAt='2030-01-17T10:00:00Z')])
        self.assertEqual(status, 200, reply)
        self.assertEqual(self.data_of()['comment'], 'из копии без opId')
        self.assert_dropped()

        # Следующий пакет settings (since=0), другая ведомость и обычная правка комментария не возвращают подтверждение
        db.push([dict(id='settings', kind='settings', data=dict(groups=['Дойные', 'Вторая']))])
        self.assert_dropped()
        self.push(dict(SHEET, group='Вторая'), rid='other')
        self.assert_dropped()
        self.push(dict(SHEET, comment='обычная правка после замены', milk=None))
        self.assert_dropped()

    def test_replace_with_opid_comment_only_drops_heads_and_replays_cleanly(self):
        self.confirm()
        rev1 = self.rev_of('feed')
        rec = dict(id='feed', kind='intake', data=dict(SHEET, comment='из копии с opId'),
                   replace=True, baseRev=rev1, opId='json-op-1', author='op',
                   updatedAt='2030-01-17T10:05:00Z')
        status, reply = self.post_push([rec])
        self.assertEqual(status, 200, reply)
        self.assert_dropped()

        before = self.snapshot()
        status2, replay = self.post_push([rec])
        self.assertEqual((status2, replay['saved'][0]['replayed']), (200, True))
        self.assertEqual(self.snapshot(), before)

    def test_invalid_replace_requests_write_nothing_and_keep_confirmation(self):
        self.confirm()
        rev1 = self.rev_of('feed')
        before = self.snapshot()

        # Без контекста базы (expectedDbId / expectedEpoch)
        status, reply = self.post_push(
            [dict(id='feed', kind='intake', data=dict(SHEET, comment='нет контекста'),
                  replace=True, baseRev=rev1)],
            expectedDbId=None, expectedEpoch=None,
        )
        self.assertEqual(status, 422, reply)
        self.assertEqual(self.snapshot(), before)
        self.assert_kept()

        # Устаревший baseRev -> 422 replace_conflict
        status, reply = self.post_push(
            [dict(id='feed', kind='intake', data=dict(SHEET, comment='старый baseRev'),
                  replace=True, baseRev=rev1 - 1)],
        )
        self.assertEqual((status, reply.get('code')), (422, 'replace_conflict'))
        self.assertEqual(self.snapshot(), before)
        self.assert_kept()

        # Чужая эпоха (R21) -> 409
        status, reply = self.post_push(
            [dict(id='feed', kind='intake', data=dict(SHEET, comment='чужая эпоха'),
                  replace=True, baseRev=rev1)],
            expectedEpoch='999',
        )
        self.assertEqual(status, 409, reply)
        self.assertEqual(self.snapshot(), before)
        self.assert_kept()

        # Дубль за те же сутки (same_day) -> 422 replace_conflict
        status, reply = self.post_push(
            [dict(id='twin', kind='intake', data=dict(SHEET, comment='двойник'),
                  replace=True, baseRev=0)],
        )
        self.assertEqual((status, reply.get('code')), (422, 'replace_conflict'))
        self.assertEqual(self.snapshot(), before)
        self.assert_kept()

    def test_replace_without_opid_for_renamed_group_does_not_carry_even_after_settings(self):
        with db.db_tx(write=True) as con:
            con.execute("UPDATE dp_group SET local_key='new:1' WHERE gid='g1'")
            con.execute("UPDATE dp_group SET local_key='new:2' WHERE gid='g2'")
        db.push([dict(id='settings', kind='settings',
                      data=dict(groups=['Дойные', 'Вторая'], groupKeys={'Дойные': 'new:1', 'Вторая': 'new:2'}))])
        self.confirm()
        rev1 = self.rev_of('feed')

        # Сначала replace без opId меняет имя группы на новое
        status, reply = self.post_push([dict(id='feed', kind='intake',
                                             data=dict(SHEET, group='Высокие'),
                                             replace=True, baseRev=rev1, author='op')])
        self.assertEqual(status, 200, reply)
        # Затем переименовываем группу в settings (since=0) — замена не должна стать «чистым переименованием»
        db.push([dict(id='settings', kind='settings',
                      data=dict(groups=['Высокие', 'Вторая'], groupKeys={'Высокие': 'new:1', 'Вторая': 'new:2'}))])
        self.assert_dropped()

    def test_ordinary_comment_matching_older_replace_text_still_keeps_heads(self):
        """Старая замена с тем же текстом не отравляет более позднюю обычную правку комментария."""
        self.confirm()
        rev1 = self.rev_of('feed')
        status, _ = self.post_push([dict(id='feed', kind='intake',
                                         data=dict(SHEET, comment='текст из копии'),
                                         replace=True, baseRev=rev1, opId='old-json-1')])
        self.assertEqual(status, 200)
        self.assert_dropped()

        # Оператор подтвердил новую версию с другим комментарием, затем обычной правкой вернул прежний текст
        self.confirm(dict(SHEET, comment='промежуточный'))
        self.push(dict(SHEET, comment='текст из копии', milk=None))
        self.assert_kept()

    def test_mixed_packet_replace_and_normal_comment_are_isolated_per_record(self):
        self.confirm()
        self.push(dict(SHEET, group='Вторая'), rid='feed2')
        self.manage('heads', date=DAY, groupId='g2', heads=5, sameCoverage=True)
        rev1, rev2 = self.rev_of('feed'), self.rev_of('feed2')

        status, reply = self.post_push([
            dict(id='feed', kind='intake', data=dict(SHEET, comment='обычная правка', milk=None),
                 rev=rev1, author='op', updatedAt='2030-01-17T11:00:00Z'),
            dict(id='feed2', kind='intake', data=dict(SHEET, group='Вторая', comment='замена без opId'),
                 replace=True, baseRev=rev2, author='op', updatedAt='2030-01-17T11:00:01Z'),
        ])
        self.assertEqual(status, 200, reply)
        self.assertEqual((self.row_of('g1')['heads'], self.row_of('g1')['headsInvalidated']), (5, None))
        self.assertEqual((self.row_of('g2')['heads'], self.row_of('g2')['headsInvalidated']), (None, 'intake_revised'))


if __name__ == '__main__':
    unittest.main()
