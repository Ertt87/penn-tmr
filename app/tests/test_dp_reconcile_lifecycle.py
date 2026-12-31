"""Отклонённая сверка через локальный HTTP и настоящий поток на временной базе."""
from contextlib import closing
import errno
import os
from pathlib import Path
import sqlite3
import sys
import time
import unittest
from unittest.mock import patch

sys.path[:0] = [str(Path(__file__).resolve().parents[2]), str(Path(__file__).resolve().parent)]
import test_dairyplan_quick as http
from test_dp_recovery_local import frame
from dairyplan_agent import __main__ as agent
from srv import dairyplan as dp, dairyplan_local_agent as local, dairyplan_quick as quick
from srv import dairyplan_rules as rules


class ReconcileLifecycle(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, TMR_TEST_DPAPI='0'))
        self.enterContext(patch('socket.getfqdn', return_value='localhost'))
        self.lab = http.Quick()
        self.addCleanup(self.lab.doCleanups)
        self.lab.setUp()
        clock = self.enterContext(patch.object(agent, 'datetime', wraps=agent.datetime))
        clock.now.side_effect = lambda tz: self.lab.clock.return_value.astimezone(tz)
        path = self.lab.root / 'Combined.tsv'
        path.write_bytes(frame())
        self.body = dict(self.lab.body, combinedPath=str(path))
        self.start = self.enterContext(patch.object(local, 'start', wraps=local.start))

    def confirm(self, expected, **fields):
        data = dict(highSeq=dp.status()['highSeq'], confirmedBy='Второй сотрудник')
        data.update(fields)
        return self.lab.call('key', self.lab.owner('reconcile', **data), expected=expected)

    def stopped(self):
        with patch.object(agent, 'cycle', side_effect=OSError(errno.EBUSY, 'busy')) as cycle, \
                patch.object(local._Stop, 'wait', return_value=False):
            self.lab.call('setup', self.body)
            self.lab.session.worker.join(5)
        self.assertEqual(cycle.call_count, 4)
        self.assertFalse(self.lab.session.worker.is_alive())
        self.assertEqual(self.lab.call('info')['agentState'], 'stopped')

    def delivered(self):
        end = time.monotonic() + 6
        journal = self.lab.session.worker.settings.journal
        with closing(sqlite3.connect(journal)) as con:
            while time.monotonic() < end:
                if con.execute('SELECT COUNT(*) FROM receipts').fetchone()[0] == 3:
                    self.assertEqual(dp.status()['contiguousSeq'], 3)
                    return
                time.sleep(.02)
        self.fail('Не получены три квитанции, принятых событий: ' + str(dp.status()['contiguousSeq']))

    def test_rejected_hash_preserves_stopped_worker_until_manual_start(self):
        self.stopped()
        worker = self.lab.session.worker
        before = self.lab.call('info'), dp.status()
        profile = quick._path().read_bytes()
        journal = worker.settings.journal.read_bytes()
        with patch.object(local, 'local_journal', wraps=local.local_journal) as opened:
            reply = self.confirm(422, archiveHash='0' * 64)
            self.assertEqual(reply['code'], 'invalid')
            self.assertEqual(opened.call_count, 0)
        self.assertEqual(self.start.call_count, 1)
        self.assertIs(self.lab.session.worker, worker)
        self.assertEqual((self.lab.call('info'), dp.status()), before)
        self.assertTrue(quick._path().read_bytes() == profile)
        self.assertTrue(worker.settings.journal.read_bytes() == journal)
        self.lab.call('start', self.lab.control)
        self.delivered()

    def test_invalid_request_does_not_interrupt_current_worker(self):
        self.lab.call('setup', self.body)
        self.delivered()
        worker = self.lab.session.worker
        for fields in [dict(archiveHash='0' * 64), dict(confirmedBy=self.body['author']),
                       dict(highSeq=2), dict(unexpected=True)]:
            with self.subTest(fields=fields):
                self.confirm(422, **fields)
                self.assertIs(self.lab.session.worker, worker)
                self.assertFalse(worker.stop.is_set())
                self.assertTrue(worker.is_alive())
        self.assertEqual(self.start.call_count, 1)

    def test_late_rejection_only_resumes_an_interrupted_worker(self):
        self.stopped()
        refusal = rules.Error('Ревизия изменилась', 'revision_changed', 409)
        with patch.object(dp, 'post', side_effect=refusal):
            self.confirm(409)
        self.assertEqual(self.start.call_count, 1)
        self.assertEqual(self.lab.call('info')['agentState'], 'stopped')
        self.lab.call('start', self.lab.control)
        self.delivered()
        worker = self.lab.session.worker
        original = dp.post

        def reject(op, *args, **kwargs):
            if op == 'reconcile':
                raise refusal
            return original(op, *args, **kwargs)

        with patch.object(dp, 'post', side_effect=reject):
            self.confirm(409)
        self.assertFalse(worker.is_alive())
        self.assertEqual(self.start.call_count, 3)
        self.assertTrue(self.lab.call('info')['running'])


if __name__ == '__main__':
    unittest.main()
