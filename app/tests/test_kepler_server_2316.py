"""Регрессии Kepler и схемы SQLite на изолированной базе."""
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
import urllib.error
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, {
    'TMR_DATA_DIR': root, 'TMR_CONFIG_PATH': str(Path(root) / 'config.json'),
}):
    from srv import db, kepler, state


DAY = '2030-01-17'
BASE = 'https://kepler.invalid'
TOKEN = 'synthetic'


class KeplerMinutesTests(unittest.TestCase):
    def test_duration_with_and_without_midnight(self):
        for start, end, expected in (
            ('23:55', '00:10', 15),
            ('10:00', '10:30', 30),
            ('10:00', '09:55', None),
            ('08:00', '15:00', None),
            ('23:55', '05:55', 360),
            ('23:55', '05:56', None),
        ):
            with self.subTest(start=start, end=end):
                self.assertEqual(kepler._minutes_diff(start, end), expected)


class KeplerServerTests(unittest.TestCase):
    def setUp(self):
        root = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.multiple(
            state, DATA=root, DB_PATH=str(Path(root) / 'db.sqlite'),
            CONFIG={'kepler': {'url': BASE, 'token': TOKEN}},
        ))
        self.enterContext(patch.multiple(kepler, _SNAPSHOT_CACHE={}, _SNAPSHOT_CACHE_LOADED_DIR=None))
        db.init_db()

    def test_snapshot_access_errors_match_main_request(self):
        pages = {
            'groups': [{'id': 1, 'name': 'A', 'bodies': 50}],
            'feed-mixers': [],
            'loads': [],
            'unloads': [{'group_id': 1, 'weight': 100, 'snapshot_id': 1, 'occurred_at': DAY + 'T00:10:00Z'}],
        }
        for status in (401, 403):
            with self.subTest(status=status):
                errors = []
                for endpoint in ('unloads', '1'):
                    def open_page(request, *, timeout):
                        name = urlsplit(request.full_url).path.rsplit('/', 1)[-1]
                        if name == endpoint:
                            raise urllib.error.HTTPError(request.full_url, status, '', {}, None)
                        return io.BytesIO(json.dumps({'data': pages[name]}).encode('utf-8'))

                    opener = Mock()
                    opener.open.side_effect = open_page
                    with patch.object(kepler.urllib.request, 'build_opener', return_value=opener):
                        result = kepler.kepler_sync_range([DAY])
                    self.assertEqual(result['saved'], [])
                    self.assertEqual(result['missingDates'], [DAY])
                    self.assertEqual(len(result['errors']), 1)
                    errors.append(result['errors'][0])
                self.assertEqual(*errors)
                self.assertEqual(errors[1]['code'], 'upstream')
                self.assertIn('HTTP %d' % status, errors[1]['error'])
                self.assertIn('проверьте ключ и права доступа', errors[1]['error'])

    def test_other_snapshot_errors_still_return_no_snapshot(self):
        url = BASE + '/api/external/v1/feeding-snapshots/1'
        for error in (urllib.error.HTTPError(url, 404, '', {}, None),
                      urllib.error.HTTPError(url, 500, '', {}, None),
                      urllib.error.URLError('offline')):
            with self.subTest(error=error):
                opener = Mock()
                opener.open.side_effect = error
                with patch.object(kepler.urllib.request, 'build_opener', return_value=opener):
                    self.assertIsNone(kepler._kepler_fetch_snapshot_groups(BASE, TOKEN, '1'))

    def test_session_index_is_created_at_startup_and_used_for_date_lookup(self):
        index_sql = "select sql from sqlite_master where name = 'rec_session_day' and type = 'index'"
        records = (
            (5, 'session', DAY, 'later revision', 0),
            (1, 'session', DAY, 'deleted', 1),
            (2, 'walk', DAY, 'different kind', 0),
            (3, 'session', '2030-02-01', 'different date', 0),
            (4, 'session', DAY, 'first revision', 0),
        )
        with db.db_tx(write=True) as con:
            self.assertIsNotNone(con.execute(index_sql).fetchone())
            con.execute('drop index rec_session_day')
            con.executemany('insert into rec (id, kind, data, rev, deleted) values (?, ?, ?, ?, ?)', [
                (str(rev), kind, json.dumps({'date': date, 'mixer': 'M', 'oper': operator}), rev, deleted)
                for rev, kind, date, operator, deleted in records
            ])
            con.execute("update meta set v = '5' where k = 'server_seq'")
        with db.db_tx() as con:
            self.assertIsNone(con.execute(index_sql).fetchone())
            identity = db._history_identity(con)

        db.init_db()

        with db.db_tx() as con:
            self.assertIsNotNone(con.execute(index_sql).fetchone())
            self.assertEqual(db._history_identity(con), identity)
            self.assertEqual(con.execute('pragma user_version').fetchone()[0], state.SCHEMA_VERSION)
            for count in (1, 3, 31):
                with self.subTest(date_count=count):
                    dates = [DAY] + ['2030-01-%02d' % day for day in range(1, 32) if day != 17][:count - 1]
                    tracked = Mock(wraps=con)
                    expected = {date: {'M': 'first revision'} if date == DAY else {} for date in dates}
                    self.assertEqual(kepler._session_hints(tracked, dates), expected)
                    sql, params = tracked.execute.call_args.args
                    plan = [row['detail'] for row in con.execute('EXPLAIN QUERY PLAN ' + sql, params)]
                    self.assertTrue(any('SEARCH rec USING INDEX rec_session_day' in step for step in plan), plan)

    def test_db_tx_is_the_connection_entry_point(self):
        self.assertFalse(hasattr(db, 'db'))
        with db.db_tx() as con:
            self.assertTrue(con.in_transaction)
            self.assertEqual(con.execute('pragma busy_timeout').fetchone()[0], 15000)
            self.assertTrue(db.db_id(con))


if __name__ == '__main__':
    unittest.main()
