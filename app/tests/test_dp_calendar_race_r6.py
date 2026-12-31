"""Combined.tsv and the receiver's cutoff, with a local journal and no sockets."""

from datetime import datetime, timedelta
from email.message import Message
from io import BytesIO
import json
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit

import test_dp_recovery_local as fixture
from dairyplan_agent.source import Source


NEXT_DAY = '2030-01-18'
EFFECTIVE = datetime.fromisoformat('2030-01-18T04:00:00+07:00')
NEXT_SESSION_READ = datetime.fromisoformat('2030-01-18T07:10:00+07:00')


class CalendarRegistrationR6(fixture.LocalRecovery):
    def next_version(self):
        return dict(fixture.dp.status()['config'], version=2, schedule=2, **{'from': NEXT_DAY})

    def append(self, day=NEXT_DAY, schedule=2):
        with self.path.open('ab') as report:
            report.write(fixture.frame(day, schedule))

    @staticmethod
    def journal_state(journal):
        position = journal.db.execute('SELECT position FROM cursors WHERE input=?', ('combined',)).fetchone()[0]
        events = [json.loads(row[0]) for row in journal.db.execute('SELECT body FROM events ORDER BY seq')]
        sessions = [(event['configVersion'], event['payload']['schedule'], event['payload']['start'])
                    for event in events if event['type'] == 'mses']
        return position, sessions

    def read_report(self):
        with self.journal() as journal:
            fixture.cycle(journal, fixture.InProcess(), now=self.clock.return_value)
            return self.journal_state(journal)

    def config_http_error(self, candidate):
        http = fixture.quick.dairyplan_http
        self.bind()
        raw = json.dumps(dict(operation='config', body=self.command(config=candidate))).encode()
        headers = Message()
        for name, value in (('Host', 'localhost'), ('Origin', 'http://localhost'),
                            ('Sec-Fetch-Site', 'same-origin'), ('X-DairyPlan-Quick', '1'),
                            ('Content-Type', 'application/json'), ('Content-Length', str(len(raw)))):
            headers[name] = value
        handler = SimpleNamespace(path='/api/dairyplan/quick/key', headers=headers, rfile=BytesIO(raw),
                                  server=SimpleNamespace(dairyplan_quick=self.session), connection=None,
                                  check_request_security=lambda **kwargs: None,
                                  send_json=lambda body, status: (status, body))
        with patch.object(http, 'quick_available', return_value=True), patch.object(http.select, 'select', return_value=([], [], [])):
            return http.dispatch(handler, urlsplit(handler.path), True)

    def assert_deadline_error(self, status, reply):
        self.assertEqual((status, reply['code']), (422, 'invalid'))
        self.assertIn('2030-01-18 04:00 +07:00', reply['error'])
        self.assertIn('Сейчас 2030-01-18 04:00:00 +07:00', reply['error'])
        self.assertIn('ручной учёт', reply['error'])

    def test_unknown_schedule_allows_registered_history_and_future_registration(self):
        self.path.write_bytes(fixture.frame(schedule=77) + fixture.frame())
        self.setup()
        position, sessions = self.read_report()
        self.assertEqual(position, self.path.stat().st_size)
        self.assertEqual(sessions, [(1, 1, '2030-01-17T06:05:00+07:00')])
        self.assertEqual(self.info()['agentState'], 'running')
        self.assertIsNone(self.info()['agentMessage'])

        self.manage_local('config', config=self.next_version())
        self.assertEqual(self.wait()['loadedVersion'], 2)
        self.clock.return_value = NEXT_SESSION_READ
        self.append()
        after = self.read_report()
        self.assertEqual(after, (self.path.stat().st_size, sessions + [(2, 2, '2030-01-18T06:05:00+07:00')]))
        self.restart()
        self.assertEqual(self.wait()['loadedVersion'], 2)
        self.assertEqual(self.read_report(), after)

    def test_future_dated_release_cannot_authorize_a_retroactive_period(self):
        self.setup()
        first_position, first_sessions = self.read_report()
        candidate = self.next_version()
        # Source claims it was printed at 06:56 the following day, but we receive it today.
        self.append()
        position, sessions = self.read_report()
        self.assertEqual((position, sessions), (first_position + len(fixture.frame(NEXT_DAY, 2)), first_sessions))
        self.assertEqual(fixture.rules.farm_day(self.clock.return_value, candidate), fixture.DAY)

        self.clock.return_value = NEXT_SESSION_READ
        with self.assertRaises(fixture.rules.Error) as result:
            self.manage_local('config', config=candidate)
        self.assertEqual((result.exception.status, result.exception.code), (422, 'invalid'))
        self.assertIn('будущих суток', str(result.exception))
        self.restart()
        self.assertEqual(self.wait()['loadedVersion'], 1)
        self.assertEqual(self.read_report(), (position, sessions))

    def test_confirmation_crosses_cutoff_and_shows_operator_what_to_do(self):
        self.setup()
        self.read_report()
        worker = self.session.worker
        self.clock.return_value = EFFECTIVE - timedelta(seconds=1)
        candidate = self.next_version()

        def confirm(action, detail):
            self.assertEqual(action, 'manage')
            self.assertIn(NEXT_DAY, detail)
            self.clock.return_value = EFFECTIVE

        self.prompt.side_effect = confirm
        self.assert_deadline_error(*self.config_http_error(candidate))
        self.assertIs(self.session.worker, worker)
        self.assertEqual(self.wait()['loadedVersion'], 1)

    def test_cutoff_is_rechecked_after_quiescing_and_old_agent_resumes(self):
        self.setup()
        original = self.read_report()
        worker = self.session.worker
        quiesce = self.session._quiesce
        self.clock.return_value = EFFECTIVE - timedelta(seconds=1)
        candidate = self.next_version()

        def advance_while_stopping():
            stopped = quiesce()
            self.clock.return_value = EFFECTIVE
            return stopped

        with patch.object(self.session, '_quiesce', side_effect=advance_while_stopping):
            self.assert_deadline_error(*self.config_http_error(candidate))
        self.assertFalse(worker.is_alive())
        self.assertEqual(self.wait()['loadedVersion'], 1)
        self.assertEqual(self.read_report(), original)

    def test_registration_while_real_poll_transaction_is_open(self):
        self.clock.return_value = EFFECTIVE - timedelta(seconds=1)
        read_open = threading.Event()
        stop_seen = threading.Event()
        new_read = threading.Event()
        original_fragment = Source.fragment
        finish = fixture.dp.Journal.finish

        def hold_fragment(source, name, generation, part):
            origin = original_fragment(source, name, generation, part)
            if source.journal.settings.versions[-1]['version'] == 1:
                read_open.set()
                if not source.journal.stop.wait(3):
                    raise AssertionError('management did not quiesce the active reader')
                stop_seen.set()
            return origin

        def read(journal, unused_receiver, unused_log, *, stop):
            fixture.cycle(journal, fixture.InProcess(), now=self.clock.return_value)
            if journal.settings.versions[-1]['version'] == 2:
                new_read.set()
            self.idle(stop=stop)

        def finish_after_boundary(receiver_journal):
            if receiver_journal.cfg['version'] == 2 and not stop_seen.is_set():
                raise AssertionError('new calendar reached commit before the old reader stopped')
            if receiver_journal.cfg['version'] == 2 and self.clock.return_value < EFFECTIVE:
                self.assertFalse(old_worker.is_alive())
                self.clock.return_value = NEXT_SESSION_READ
                self.append()
            return finish(receiver_journal)

        self.background.side_effect = read
        with patch.object(Source, 'fragment', hold_fragment):
            self.setup()
            self.assertTrue(read_open.wait(3))
            old_worker = self.session.worker
            candidate = self.next_version()
            with patch.object(fixture.dp.Journal, 'finish', finish_after_boundary):
                self.manage_local('config', config=candidate)
                self.assertTrue(new_read.wait(3))
        self.assertTrue(stop_seen.is_set())
        self.assertEqual(self.wait()['loadedVersion'], 2)
        expected = (self.path.stat().st_size, [(1, 1, '2030-01-17T06:05:00+07:00'),
                                              (2, 2, '2030-01-18T06:05:00+07:00')])
        with self.journal() as journal:
            self.assertEqual(self.journal_state(journal), expected)
            self.assertEqual(journal.high(), journal.acknowledged())
        self.background.side_effect = self.idle
        self.restart()
        self.assertEqual(self.read_report(), expected)


def load_tests(loader, tests, pattern):
    # Reuse the setup helpers without adding a second run of the existing recovery suite.
    names = [name for name, member in CalendarRegistrationR6.__dict__.items() if name.startswith('test_')]
    return unittest.TestSuite(CalendarRegistrationR6(name) for name in sorted(names))
