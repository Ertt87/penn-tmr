"""Решения владельца 30.12.2026: поголовье при переименовании и размеры для настроек. Данные синтетические.

python -B -X utf8 app/tests/test_owner_decisions_server.py
"""
from pathlib import Path
import os
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_heads_review_2315 import HeadsBase, SHEET
import test_dairyplan_server as fixture
from srv import backups, db, state


class TestRenameKeepsHeads(HeadsBase):
    """Клиент меняет в записи только название: стадия остаётся прежней, даже если у группы сменили тип."""

    def settings(self, name, kind):
        db.push([dict(id='settings', kind='settings',
                      data=dict(groups=[name, 'Вторая'], groupTypes={name: kind},
                                groupKeys={name: 'new:1', 'Вторая': 'new:2'}))])

    def setUp(self):
        super().setUp()
        with db.db_tx(write=True) as con:
            con.execute("UPDATE dp_group SET local_key='new:1' WHERE gid='g1'")
            con.execute("UPDATE dp_group SET local_key='new:2' WHERE gid='g2'")
        self.settings('Дойные', 'lact')
        self.confirm()

    def rename(self, data):
        """Один пакет, как его отправляет программа: настройки и переименованная ведомость."""
        db.push([dict(id='settings', kind='settings',
                      data=dict(groups=['Высокие', 'Вторая'], groupTypes={'Высокие': 'fresh'},
                                groupKeys={'Высокие': 'new:1', 'Вторая': 'new:2'})),
                 dict(id='feed', kind='intake', data=data, rev=self.rev_of('feed'), author='op',
                      updatedAt='2030-01-17T23:00:00Z')])

    def test_rename_with_new_type_keeps_confirmation(self):
        self.rename(dict(SHEET, group='Высокие'))
        self.assertEqual(self.data_of()['stage'], 'lact')
        self.assert_kept()

    def test_rewritten_stage_would_drop_confirmation(self):
        self.rename(dict(SHEET, group='Высокие', stage='fresh'))
        self.assertIsNone(self.row()['heads'])

    def test_type_change_alone_keeps_confirmation(self):
        self.settings('Дойные', 'fresh')
        self.assert_kept()


class TestGrowthInfo(fixture.Fixture):
    def scalar(self, sql):
        with db.db_tx() as con:
            return con.execute(sql).fetchone()[0]

    def test_sizes_match_the_base_and_local_folder(self):
        for heads in (5, 6, 7):
            db.push([dict(id='w', kind='walk', data=dict(date=fixture.DAY, group='Дойные', chewing=50 + heads, resting=40),
                          updatedAt='2030-01-17T20:%02d:00Z' % heads, rev=heads > 5 and self.scalar(
                              "SELECT rev FROM rec WHERE id='w'") or 0)])
        live = self.scalar('SELECT total(length(CAST(data AS BLOB))) FROM rec')
        history = self.scalar('SELECT total(length(CAST(data AS BLOB))) FROM history')
        self.assertGreater(history, 0)
        folder = os.path.join(state.DATA, 'backup')
        os.makedirs(os.path.join(folder, 'подпапка'), exist_ok=True)
        backups.backup_db(prefix='tmr-manual', force=True)
        with open(os.path.join(folder, 'заметка.txt'), 'wb') as out:
            out.write(b'x' * 123)
        files = [p for p in Path(folder).iterdir() if p.is_file()]
        info = backups.backups_info()
        self.assertEqual(info['dbSize'], os.path.getsize(state.DB_PATH))
        self.assertEqual(info['growth']['localFiles'], len(files))
        self.assertEqual(info['growth']['localBytes'], sum(p.stat().st_size for p in files))
        self.assertAlmostEqual(info['growth']['historyShare'], history * 100.0 / (live + history))

    def test_failed_count_leaves_the_rest_of_the_answer(self):
        backups.backup_db(prefix='tmr-manual', force=True)
        with db.db_tx(write=True) as con:
            con.execute('ALTER TABLE history RENAME TO history_away')
        try:
            info = backups.backups_info()
        finally:
            with db.db_tx(write=True) as con:
                con.execute('ALTER TABLE history_away RENAME TO history')
        self.assertIsNone(info['growth'])
        self.assertTrue(info['backups'])
        self.assertGreater(info['dbSize'], 0)


if __name__ == '__main__':
    unittest.main()
