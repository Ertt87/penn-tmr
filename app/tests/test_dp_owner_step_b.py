"""Допуск к рабочему режиму и причины блокировки ручного переноса."""
import unittest

import test_dairyplan_server as fixture
import test_dp_milk_transfer_2315 as transfer_fixture
from test_dairyplan_server import DAY, at, close, dp, rules


class LiveMode(fixture.Fixture):
    def prepare(self, time='18:10', extra_slots=()):
        self.clock.return_value = fixture.dt.datetime.fromisoformat(at(time))
        self.setup_plan(slots=[*fixture.CONFIG['slots'], transfer_fixture.PM, *extra_slots])
        self.pair()

    def missing(self, seq=3, slot='pm'):
        return self.send(seq, dict(date=DAY, slot=slot, factId=f'missing-{seq}',
                                   reason='Выгрузка не поступила.'), 'missing')

    def evening_report(self, seq=3, **extra):
        times = dict(start=at('17:05'), end=at('17:40'), checked=at('17:55'))
        return self.send(seq, close(**(times | extra)))

    def denied(self, status, problem):
        self.assertEqual(self.row()['sessions'][1]['status'], status)
        with self.assertRaises(rules.Error) as caught:
            self.live()
        self.assertEqual(str(caught.exception), 'Рабочий режим пока нельзя включить из-за дойки '
                                                'за 17.01.2030 (17:00–18:00). ' + problem)
        self.assertEqual(dp.status()['mode'], 'shadow')

    def test_recorded_missing_allows_live_but_leaves_day_incomplete(self):
        self.prepare()
        self.missing()
        self.resolve(slot='pm', action='missing')
        self.intake()
        self.manage('heads', groupId='g1', date=DAY, heads=5, sameCoverage=True)
        self.live()
        self.assertEqual(dp.status()['mode'], 'live')
        day = self.row()
        self.assertEqual([s['status'] for s in day['sessions']], ['accepted', 'missing'])
        self.assertEqual((day['accepted'], day['expected'], day['complete'], day['kg'], day['heads']),
                         (1, 2, False, 100, 5))
        self.assertEqual((day['reason'], day['autoMilk'], day['milk'], day['source']),
                         ('incomplete', None, None, None))

    def test_agent_missing_without_decision_blocks_live(self):
        self.prepare()
        self.missing()
        self.denied('missing', 'Оператор ещё не зафиксировал пропуск.')

    def test_dispute_blocks_live(self):
        self.prepare()
        self.evening_report()
        self.evening_report(4, start=at('17:06'))
        self.denied('disputed', 'В данных о дойке есть расхождения. Разберите спор.')

    def test_waiting_for_groups_blocks_live(self):
        self.prepare()
        self.evening_report()
        self.denied('waiting_groups', 'Отчёт по группам ещё не поступил.')

    def test_overdue_blocks_live(self):
        self.prepare('18:40')
        self.denied('overdue', 'Срок ожидания отчёта о дойке истёк.')

    def test_new_evidence_reopens_recorded_missing(self):
        self.prepare()
        self.missing()
        self.resolve(slot='pm', action='missing')
        self.live()
        self.manage('mode', mode='shadow')
        self.evening_report(4)
        self.denied('disputed', 'После решения оператора поступили новые сведения. Разберите дойку снова.')

    def test_denial_names_first_milking_by_schedule(self):
        self.prepare('20:10', [dict(id='late', start='19:00', end='20:00')])
        self.missing(slot='late')
        self.missing(seq=4)
        self.denied('missing', 'Оператор ещё не зафиксировал пропуск.')


class TransferDelivery(transfer_fixture.Base):
    def setUp(self):
        super().setUp()
        self.setup_plan()
        self.add(transfer_fixture.mses())
        self.add(transfer_fixture.group(1, '150'))
        self.assertEqual(self.milk()['status'], 'ready')

    def start_exchange(self):
        run = dp.post('run', {})
        report = dict(self.binding, **fixture.IDENTITY, runId=run['runId'])
        dp.post('agent/run', dict(report, status='running'))
        return report

    def check_block(self, reason, message):
        result = self.blocked('delivery_incomplete')
        for note in [result, *result['totals'], *result['review']]:
            self.assertEqual((note['reason'], note['deliveryReason'], note['message']),
                             ('delivery_incomplete', reason, message))
        empty = self.milk(transfer_fixture.NEXT)
        self.assertEqual((empty['status'], empty['rows'], empty['deliveryReason'], empty['message']),
                         ('none', [], reason, message))

    def test_active_exchange_tells_user_to_wait(self):
        self.start_exchange()
        self.check_block('delivery_in_progress',
                         'Идёт обмен с DairyPlan. Дождитесь его окончания и откройте окно переноса снова.')

    def test_incomplete_exchange_tells_user_to_retry(self):
        report = self.start_exchange()
        dp.post('agent/run', dict(report, status='error', reasonCode='delivery_incomplete', newEvents=1, delivered=0))
        self.check_block('delivery_incomplete', 'Последний обмен с DairyPlan завершился не полностью. '
                         'Запустите обмен ещё раз. Если все данные уже дошли, повторный обмен снимет эту блокировку.')
        self.clock.return_value += fixture.dt.timedelta(seconds=16)
        retry = self.start_exchange()
        dp.post('agent/run', dict(retry, status='done', newEvents=0, delivered=0))
        self.assertEqual(self.milk()['status'], 'ready')

    def test_sequence_gap_tells_user_that_events_are_unconfirmed(self):
        self.heartbeat(3, observedThrough=None)
        self.check_block('sequence_gap', 'В номерах событий есть пропуск. Часть событий ещё не подтверждена.')


if __name__ == '__main__':
    unittest.main()
