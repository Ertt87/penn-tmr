"""Граница очереди ручного запуска на временном HTTP-приёмнике."""

from unittest.mock import patch

from dairyplan_agent.__main__ import archive_head, cycle_counts
from dairyplan_agent.manual import ManualRuns
from dairyplan_agent.tests.test_agent import DAY, HTTPFixture, JournalContext
from dairyplan_agent.transport import Receiver


class ManualQueueBoundaryTest(HTTPFixture):
    def enqueue(self, journal):
        with journal.tx():
            number = journal.high() + 1
            row = dict(date=DAY, group=1, count=5, mass='150', unit='kg',
                       first=f'{DAY}T06:10:00+07:00', last=f'{DAY}T06:30:00+07:00')
            return journal.enqueue(f'archive:test:{number}', 'archive_group', row, 1, {})

    def without_support(self, receiver):
        response = self.dp.runs._response
        post = receiver.post

        def legacy_response(journal, run):
            reply = response(journal, run)
            del reply['queueHighSeqSupported']
            return reply

        def legacy_post(endpoint, body):
            self.assertNotIn('queueHighSeq', body)
            return post(endpoint, body)

        self.stack.enter_context(patch.object(self.dp.runs, '_response', legacy_response))
        self.stack.enter_context(patch.object(receiver, 'post', legacy_post))

    def test_report_replays_the_journal_boundary_at_completion(self):
        self.request_from_app()
        receiver = Receiver(self.settings)
        with JournalContext(self.settings) as journal:
            self.enqueue(journal)
            manual = ManualRuns(journal, receiver)
            active = manual.claim(lambda: archive_head(journal))
            self.assertEqual(active['before']['seq'], 1)
            self.assertEqual(self.enqueue(journal), 2)
            self.handler.manual = 'error'
            manual.finish(active, cycle_counts(journal, active['before']), None)
            saved = journal.get('manualRun')['result']
            self.assertEqual(saved['queueHighSeq'], journal.high())
            self.assertEqual(saved['queueHighSeq'], 2)
            self.assertEqual(self.dp.status()['manualRun']['queueHighSeq'], 2)
            self.assertEqual(self.enqueue(journal), 3)

        with JournalContext(self.settings) as journal:
            manual = ManualRuns(journal, receiver)
            with patch.object(receiver, 'post', wraps=receiver.post) as post:
                self.assertIsNone(manual.claim(lambda: self.fail('Заявка уже выполнена')))
                self.assertEqual(post.call_args.args[1]['queueHighSeq'], 2)
            self.assertIsNone(journal.get('manualRun'))

    def test_report_omits_boundary_without_receiver_support(self):
        receiver = Receiver(self.settings)
        self.without_support(receiver)
        self.request_from_app()
        with JournalContext(self.settings) as journal:
            manual = ManualRuns(journal, receiver)
            active = manual.claim(lambda: archive_head(journal))
            self.enqueue(journal)
            manual.finish(active, cycle_counts(journal, active['before']), None)
            self.assertIsNone(journal.get('manualRun'))
        run = self.dp.status()['manualRun']
        self.assertEqual(run['reasonCode'], 'delivery_incomplete')
        self.assertNotIn('queueHighSeq', run)

    def test_retry_omits_saved_boundary_after_receiver_loses_support(self):
        self.request_from_app()
        receiver = Receiver(self.settings)
        with JournalContext(self.settings) as journal:
            manual = ManualRuns(journal, receiver)
            active = manual.claim(lambda: archive_head(journal))
            with patch.object(receiver, 'post', return_value=(None, None)):
                manual.finish(active, cycle_counts(journal, active['before']), None)
            self.assertEqual(journal.get('manualRun')['result']['queueHighSeq'], 0)

        self.without_support(receiver)
        with JournalContext(self.settings) as journal:
            manual = ManualRuns(journal, receiver)
            self.assertIsNone(manual.claim(lambda: self.fail('Заявка уже выполнена')))
            self.assertIsNone(journal.get('manualRun'))
        run = self.dp.status()['manualRun']
        self.assertEqual(run['status'], 'done')
        self.assertNotIn('queueHighSeq', run)

    def test_receiver_acknowledges_report_with_unusable_boundary(self):
        self.request_from_app()
        receiver = Receiver(self.settings)
        with JournalContext(self.settings) as journal:
            manual = ManualRuns(journal, receiver)
            active = manual.claim(lambda: archive_head(journal))
            status, _ = receiver.post('heartbeat', {**manual.context(), 'highSeq': 1, 'observedThrough': None})
            self.assertEqual(status, 200)
            manual.finish(active, cycle_counts(journal, active['before']), None)
            self.assertEqual(active['result']['queueHighSeq'], 0)
            self.assertIsNone(journal.get('manualRun'))
        run = self.dp.status()['manualRun']
        self.assertEqual(run['status'], 'done')
        self.assertIsNone(run['queueHighSeq'])
