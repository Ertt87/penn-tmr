"""V24: подтверждение поголовья переживает правку одного комментария и только её. Данные синтетические.

python -B -X utf8 app/tests/test_heads_review_2315.py
"""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_dairyplan_server as fixture
from srv import db

DAY = fixture.DAY
# Строка в том виде, в каком её пишет суточная ведомость (views-intake.js, sheetRecData).
SHEET = dict(date=DAY, group='Дойные', stage='lact', heads=5, fed=1000, dm=45, ref=None, refdm=None, comment='')


class HeadsBase(fixture.Fixture):
    def setUp(self):
        super().setUp()
        self.setup_plan()
        self.stamp = 0

    def push(self, data, rid='feed', *, rev=None, **extra):
        """Обычное сохранение с устройства, которое видело действующую ревизию строки."""
        self.stamp += 1
        record = dict(id=rid, kind='intake', data=dict(data), author='op',
                      updatedAt='2030-01-17T%02d:%02d:00Z' % (self.stamp // 60, self.stamp % 60), **extra)
        if rev is None:
            rev = self.rev_of(rid)
        if rev:
            record['rev'] = rev
        return db.push([record])

    def rev_of(self, rid):
        with db.db_tx() as con:
            row = con.execute('SELECT rev FROM rec WHERE id=?', (rid,)).fetchone()
        return row['rev'] if row else 0

    def data_of(self, rid='feed'):
        return next(r['data'] for r in db.all_records('intake') if r['id'] == rid)

    def confirm(self, data=None):
        self.push(SHEET if data is None else data)
        self.manage('heads', date=DAY, groupId='g1', heads=5, sameCoverage=True)
        self.assertEqual(self.row()['heads'], 5)

    def assert_kept(self):
        row = self.row()
        self.assertEqual((row['heads'], row['headsInvalidated']), (5, None))

    def assert_dropped(self, why='intake_revised'):
        row = self.row()
        self.assertEqual((row['heads'], row['headsInvalidated'], row['autoMilk']), (None, why, None))


class TestCommentOnly(HeadsBase):
    def test_form_save_of_sheet_row_keeps_confirmation(self):
        """Форма «Одна группа» вместе с комментарием дописывает milk: null."""
        self.confirm()
        self.push(dict(SHEET, comment='Ворота были закрыты', milk=None))
        self.assert_kept()

    def test_comment_chain_add_change_clear(self):
        self.confirm(dict(SHEET, milk=20))
        for text in ('первая', 'вторая', '', 'третья'):
            self.push(dict(SHEET, milk=20, comment=text))
            self.assert_kept()

    def test_row_without_comment_and_milk_keys(self):
        minimal = dict(date=DAY, group='Дойные', heads=5, fed=1000, dm=45)
        self.confirm(minimal)
        self.push(dict(minimal, comment='пометка', milk=None))
        self.assert_kept()

    def test_live_automatic_milk_stays_available(self):
        self.confirm()
        self.pair()
        self.live()
        before = self.row()
        self.assertIsNotNone(before['autoMilk'])
        self.push(dict(SHEET, comment='пометка', milk=None))
        after = self.row()
        self.assertEqual((after['heads'], after['autoMilk'], after['source']), (5, before['autoMilk'], 'dairyplan'))
        self.push(dict(SHEET, comment='пометка', milk=None, fed=1100))
        self.assert_dropped()


class TestSubstantiveChanges(HeadsBase):
    CHANGES = {
        'heads': dict(heads=6), 'headsManual': dict(headsManual=True), 'headsSource': dict(headsSource='manual'),
        'headsRange': dict(headsRange=[4, 5]), 'headsIncomplete': dict(headsIncomplete=True),
        'headsPartial': dict(headsPartial=True), 'fed': dict(fed=1001), 'fedManual': dict(fedManual=True),
        'fedEstimated': dict(fedEstimated=True), 'dm': dict(dm=46), 'ref': dict(ref=10), 'refNone': dict(refNone=True),
        'refdm': dict(refdm=40), 'milk': dict(milk=21), 'mixer': dict(mixer='М1'), 'batchKg': dict(batchKg=500),
        'batchCount': dict(batchCount=2), 'mixerFillPct': dict(mixerFillPct=80), 'stage': dict(stage='fresh'),
        'unknown field': dict(ration='новый'), 'null in other field': dict(mixer=None),
        'int to float': dict(fed=1000.0),
    }

    def test_any_other_change_beside_comment_drops_confirmation(self):
        for name, change in self.CHANGES.items():
            with self.subTest(name):
                self.confirm()                                     # новая подтверждённая версия той же строки
                self.push(dict(SHEET, comment='с комментарием', **change))
                self.assertIsNone(self.row()['heads'])

    def test_removed_manual_milk_and_removed_field(self):
        self.confirm(dict(SHEET, milk=20))
        self.push(dict(SHEET, milk=None, comment='пометка'))
        self.assert_dropped()
        self.confirm()
        self.push(dict({k: v for k, v in SHEET.items() if k != 'ref'}, comment='пометка'))
        self.assert_dropped()

    def test_non_text_comment_is_not_neutral(self):
        self.confirm()
        self.push(dict(SHEET, comment=5))
        self.assert_dropped()

    def test_comment_does_not_revive_dropped_confirmation(self):
        self.confirm()
        self.push(dict(SHEET, fed=1100))
        self.push(dict(SHEET, fed=1100, comment='пометка'))
        self.assert_dropped()

    def test_intermediate_change_in_one_packet(self):
        """Правка туда и обратно плюс комментарий: между подтверждённой и действующей версией была другая."""
        self.confirm()
        rev = self.rev_of('feed')
        db.push([dict(id='feed', kind='intake', data=dict(SHEET, fed=2000), rev=rev, author='op',
                      updatedAt='2030-01-17T20:00:00Z'),
                 dict(id='feed', kind='intake', data=dict(SHEET, comment='пометка'), rev=rev + 1, author='op',
                      updatedAt='2030-01-17T20:00:01Z')])
        self.assertEqual(self.data_of()['fed'], 1000)
        self.assert_dropped()

    def test_stale_device_comment_after_foreign_change(self):
        self.confirm()
        opened = self.rev_of('feed')
        self.push(dict(SHEET, fed=1100))
        self.push(dict(SHEET, comment='со второго устройства'), rev=opened)
        self.assertEqual(self.data_of()['fed'], 1100)
        self.assert_dropped()

    def test_date_and_group_change(self):
        self.confirm()
        self.push(dict(SHEET, date='2030-01-18', comment='пометка'))
        self.assertIsNone(self.row()['heads'])
        self.push(SHEET)
        self.confirm()
        self.push(dict(SHEET, group='Вторая', comment='пометка'))
        self.assertIsNone(self.row()['heads'])


class TestLinksAndRecovery(HeadsBase):
    def confirmed_history(self):
        """Подтверждена версия с комментарием «b», в истории есть такая же с комментарием «a»."""
        self.push(dict(SHEET, comment='a'))
        older = self.rev_of('feed')
        self.confirm(dict(SHEET, comment='b'))
        return older

    def settings(self):
        db.push([dict(id='settings', kind='settings', data=dict(groups=['Дойные', 'Вторая']))])

    def test_restored_version_is_never_carried_later(self):
        older = self.confirmed_history()
        db.restore_record('feed', older)
        self.assert_dropped()
        self.settings()                                            # просматривает и давно изменённые строки
        self.assert_dropped()
        self.push(dict(SHEET, group='Вторая'), rid='other')        # следующий обычный пакет ведомости
        self.assert_dropped()

    def test_restore_from_trash(self):
        self.confirm()
        self.push(SHEET, deleted=True, deleteOpId='del-1')
        db.restore_record('feed')
        self.assert_dropped()
        self.settings()
        self.assert_dropped()

    def test_json_replace_is_restore(self):
        self.confirm()
        with db.db_tx() as con:
            did, epoch = db.db_id(con), db.db_epoch(con)
        db.push([dict(id='feed', kind='intake', data=dict(SHEET, comment='из файла'), replace=True,
                      baseRev=self.rev_of('feed'), opId='json-1', updatedAt='2030-01-17T21:00:00Z')],
                expected_db_id=did, expected_epoch=epoch)
        self.assertEqual(self.data_of()['comment'], 'из файла')
        self.assert_dropped()

    def test_replaced_row(self):
        self.confirm()
        self.push(SHEET, deleted=True, deleteOpId='del-1')
        self.push(dict(SHEET, comment='новая строка'), rid='feed-2')
        self.assert_dropped('intake_replaced')

    def test_two_active_rows_are_ambiguous(self):
        self.confirm()
        with db.db_tx(write=True) as con:                          # наследие: двойник, которого push уже не создаёт
            con.execute("INSERT INTO rec SELECT 'twin',kind,data,rev,updated_at,author,deleted FROM rec WHERE id='feed'")
        with db.db_tx(write=True) as con:
            rev = db.get_server_seq(con) + 1
            con.execute("INSERT INTO history SELECT id,rev,data,updated_at,author,deleted,'x' FROM rec WHERE id='feed'")
            con.execute("UPDATE rec SET data=?, rev=? WHERE id='feed'",
                        (fixture.rules.encode(dict(SHEET, comment='пометка')), rev))
            db.set_server_seq(con, rev)
            since = rev - 1
            from srv.dairyplan_store import preserve_heads
            preserve_heads(con, since)
            self.assertNotEqual(con.execute('SELECT intake_rev FROM dp_heads').fetchone()[0], rev)

    def test_comment_together_with_settings_packet_is_not_carried(self):
        """При смене справочника просматриваются все строки, поэтому комментарий в том же пакете не переносим."""
        self.confirm()
        db.push([dict(id='settings', kind='settings', data=dict(groups=['Дойные', 'Вторая'])),
                 dict(id='feed', kind='intake', data=dict(SHEET, comment='пометка'), rev=self.rev_of('feed'),
                      updatedAt='2030-01-17T22:00:00Z')])
        self.assert_dropped()


class TestRenameRuleUnchanged(HeadsBase):
    def settings(self, name):
        db.push([dict(id='settings', kind='settings',
                      data=dict(groups=[name, 'Вторая'], groupKeys={name: 'new:1', 'Вторая': 'new:2'}))])

    def setUp(self):
        super().setUp()
        with db.db_tx(write=True) as con:                          # привязка по ключу справочника
            con.execute("UPDATE dp_group SET local_key='new:1' WHERE gid='g1'")
            con.execute("UPDATE dp_group SET local_key='new:2' WHERE gid='g2'")
        self.settings('Дойные')
        self.confirm()

    def test_pure_rename_then_comment(self):
        self.settings('Высокие')
        self.push(dict(SHEET, group='Высокие'))
        self.assert_kept()
        self.push(dict(SHEET, group='Высокие', comment='после переименования', milk=None))
        self.assert_kept()

    def test_rename_with_comment_is_not_pure(self):
        self.settings('Высокие')
        self.push(dict(SHEET, group='Высокие', comment='заодно'))
        self.assertIsNone(self.row()['heads'])


if __name__ == '__main__':
    unittest.main()
