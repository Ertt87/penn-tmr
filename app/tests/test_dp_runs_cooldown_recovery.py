"""Проверка заявок на временной SQLite, без транспорта и внешних источников."""
import datetime as dt
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_dairyplan_server import Fixture, IDENTITY, NOW
from srv import dairyplan as dp, dairyplan_rules as rules, db


class RecoveryRunCooldown(Fixture):
    def agent_report(self, run, status, **result):
        return dp.post('agent/run', dict(self.binding, **IDENTITY,
                                         runId=run['runId'], status=status, **result))

    def test_duplicate_and_boundary_with_new_report(self):
        self.setup_plan()
        first = dp.post('run', self.binding)
        duplicate = dp.post('run', self.binding)
        self.assertEqual(first, duplicate)
        self.assertNotIn('retryAt', duplicate['manualRun'])

        self.agent_report(first, 'running')
        finished_at = NOW + dt.timedelta(milliseconds=425)
        self.clock.return_value = finished_at
        finished = self.agent_report(first, 'done', newEvents=0, delivered=0)['manualRun']
        self.assertEqual(finished['result'], 'no_data')
        self.assertEqual(dt.datetime.fromisoformat(finished['finishedAt']), finished_at)
        legacy = dict(finished)
        del legacy['retryAt']
        with db.db_tx(write=True) as con:
            con.execute('UPDATE dp_run SET body=? WHERE run_id=?', (rules.encode(legacy), first['runId']))
        self.send(1)
        self.assertEqual(dp.status()['highSeq'], 1)

        for elapsed in (10, 14, 14.999):
            with self.subTest(elapsed=elapsed):
                self.clock.return_value = finished_at + dt.timedelta(seconds=elapsed)
                response = dp.post('run', self.binding)
                self.assertEqual(response['manualRun'], finished)
                self.assertEqual(dt.datetime.fromisoformat(response['manualRun']['retryAt']), finished_at + dt.timedelta(seconds=15))
                self.assertEqual(self.sql('SELECT count(*) FROM dp_run'), 1)

        self.clock.return_value = finished_at + dt.timedelta(seconds=15)
        next_run = dp.post('run', self.binding)
        self.assertNotIn('retryAt', next_run['manualRun'])
        self.assertNotEqual(next_run['runId'], first['runId'])
        self.assertEqual(next_run['manualRun']['status'], 'queued')
        self.assertEqual(self.sql('SELECT count(*) FROM dp_run'), 2)


if __name__ == '__main__':
    unittest.main()
