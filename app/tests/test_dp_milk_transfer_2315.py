"""Молоко из DairyPlan для ручного переноса. python -B -X utf8 app/tests/test_dp_milk_transfer_2315.py

Только синтетика: временная база, 127.0.0.1, свой Combined.tsv.
"""
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_dairyplan_quick as quick_tests
import test_dairyplan_server as fixture
from test_dairyplan_server import DAY, at, batch, close, db, dp

NEXT = '2030-01-18'
UNTRUSTED = 'Кандидат MSes без подтверждённой границы истории.'
NIGHT = dict(id='night', start='22:00', end='01:00')
AM = dict(id='am', start='06:00', end='07:00')
PM = dict(id='pm', start='17:00', end='18:00')


def moment(value):
    """'06:05' — время хозяйственной даты, полная отметка остаётся как есть."""
    return value if value is None or 'T' in value else at(value)


def mses(total='150', first='06:05', last='06:40', check='06:55', session=2, **extra):
    row = dict(date=DAY, schedule=1, session=session, start=moment(first), end=moment(last), checked=moment(check),
               total=total, unit='kg')
    row.update(extra)
    return row


def group(number, mass, first='06:10', last='06:30', count=8, **extra):
    row = dict(date=DAY, group=number, mass=mass, unit='kg', count=count, first=moment(first), last=moment(last))
    row.update(extra)
    return row


class Base(fixture.Fixture):
    def setUp(self):
        super().setUp()
        self.clock.return_value = fixture.dt.datetime.fromisoformat(NEXT + 'T08:00:00+07:00')
        self.seq = 0

    def add(self, payload, kind=None):
        self.seq += 1
        kind = kind or ('archive_group' if 'group' in payload else 'archive_mses')
        return self.send(self.seq, payload, kind)

    def milk(self, day=DAY):
        return dp.history(day)['milkTransfer']

    def kg(self, result=None):
        return {row['group']: row['kg'] for row in (result or self.milk())['rows']}

    def seen(self, result):
        return sorted((row['groupNum'], row['kg'], row['reason']) for row in result['review'] if row['kg'] is not None)

    def blocked(self, reason, day=DAY):
        result = self.milk(day)
        self.assertEqual((result['status'], result['reason'], result['rows']), ('review', reason, []), result)
        self.assertTrue(result['message'])
        return result


class Archive(Base):
    def setUp(self):
        super().setUp()
        self.setup_plan()

    def test_single_report_150_kg(self):
        self.intake()
        self.add(mses())
        self.add(group(1, '150'))
        before = self.sql("SELECT data FROM rec WHERE id='feed'"), dp.status()['rev']
        result = self.milk()
        self.assertEqual((result['status'], result['source'], result['manualOnly'], result['totalKg']),
                         ('ready', 'archive', True, 150))
        self.assertIsNone(result['reason'])
        self.assertEqual(result['intervals'], dict(expected=1, complete=1))
        row = result['rows'][0]
        self.assertEqual((row['group'], row['groupId'], row['groupNum'], row['kg'], row['measurements'],
                          row['unverified']), ('Дойные', 'g1', 1, 150, 8, True))
        self.assertEqual([(p['slot'], p['kg'], p['checked']) for p in row['parts']], [('am', 150, at('06:55'))])
        self.assertEqual([(t['slot'], t['kg'], t['reason']) for t in result['totals']], [('am', 150, None)])
        # Отсутствующая группа объяснена и ничего не получает.
        self.assertEqual([(r['group'], r['kg'], r['reason']) for r in result['review']],
                         [('Вторая', None, 'group_no_data')])
        # Только чтение: ни ведомость, ни ревизия, ни зачёт не изменились.
        self.assertEqual((self.sql("SELECT data FROM rec WHERE id='feed'"), dp.status()['rev']), before)
        day = self.row()
        self.assertEqual((day['kg'], day['accepted'], day['autoMilk'], day['reason'], day['archiveReceived']),
                         (None, 0, None, 'incomplete', True))
        self.assertEqual((day['sessions'][0]['status'], day['sessions'][0]['reason']), ('overdue', 'archive_only'))
        self.assertEqual(dp.status()['mode'], 'shadow')
        self.assertEqual(self.sql('SELECT COUNT(*) FROM dp_slot WHERE status=\'accepted\''), 0)

    def test_two_groups_units_and_repeats(self):
        self.add(mses())
        self.add(group(1, '100'))
        self.add(group(2, '50000', '06:15', '06:35', 5, unit='g'))
        self.assertEqual(self.kg(), {'Дойные': 100, 'Вторая': 50})
        # Повтор доставки и повтор строки в других единицах не удваивают молоко.
        self.add(mses())
        self.add(group(1, '100000', unit='g'))
        self.add(group(2, '50', '06:15', '06:35', 5))
        self.assertEqual(self.kg(), {'Дойные': 100, 'Вторая': 50})
        self.assertEqual(self.milk()['totalKg'], 150)

    def test_changed_group_row_blocks_the_day(self):
        self.add(mses())
        self.add(group(1, '150'))
        self.add(group(1, '149'))
        result = self.blocked('conflicting_groups')
        self.assertEqual([x[1] for x in self.seen(result)], [149, 150])
        self.assertEqual(result['totalKg'], 150)

    def test_total_without_groups_stays_visible_and_undivided(self):
        self.add(mses())
        result = self.blocked('no_groups')
        self.assertEqual(result['totalKg'], 150)
        self.assertEqual([(t['kg'], t['reason']) for t in result['totals']], [(150, 'no_groups')])
        self.assertEqual(self.seen(result), [])

    def test_groups_without_total_are_not_transferred(self):
        self.add(group(1, '150'))
        result = self.blocked('incomplete')
        self.assertEqual(self.seen(result), [(1, 150, 'group_time_unmatched')])
        self.assertIsNone(result['totalKg'])
        day = self.row()
        self.assertTrue(day['archiveReceived'])
        # Сводки MSes нет: прежнее сообщение о ней остаётся правдой.
        self.assertEqual(day['sessions'][0]['reason'], 'waiting_mses')

    def test_mass_mismatch(self):
        self.add(mses())
        self.add(group(1, '100'))
        self.add(group(2, '40', '06:15', '06:35'))
        result = self.blocked('mass_differs')
        self.assertEqual(self.seen(result), [(1, 100, 'mass_differs'), (2, 40, 'mass_differs')])

    def test_conflicting_closures_and_intervals(self):
        self.add(mses())
        self.add(group(1, '150'))
        self.add(mses(total='160'))
        self.assertIsNone(self.blocked('conflicting_closure')['totalKg'])
        self.add(mses(check='06:58'))
        self.assertEqual(self.milk()['rows'], [])

    def test_republished_interval_with_new_check(self):
        self.add(mses())
        self.add(mses(check='06:58'))
        self.add(group(1, '150'))
        self.assertIsNone(self.blocked('conflicting_interval')['totalKg'])

    def test_two_closes_in_one_planned_milking(self):
        self.add(mses('100', '06:00', '06:20', '06:22', 1))
        self.add(mses('50', '06:30', '06:45', '06:55', 2))
        self.add(group(1, '100', '06:05', '06:15'))
        self.add(group(2, '50', '06:32', '06:40'))
        result = self.blocked('multiple_mses')
        self.assertIsNone(result['totalKg'])
        self.assertEqual([x[:2] for x in self.seen(result)], [(1, 100), (2, 50)])

    def test_unbound_group_is_shown_and_others_transfer(self):
        self.add(mses())
        self.add(group(1, '100'))
        self.add(group(9, '50', '06:15', '06:35'))
        result = self.milk()
        self.assertEqual((result['status'], result['reason'], self.kg(result)),
                         ('ready', 'partial_groups', {'Дойные': 100}))
        self.assertEqual(self.seen(result), [(9, 50, 'group_unbound')])

    def test_zero_group_is_not_transferred(self):
        self.add(mses())
        self.add(group(1, '150'))
        self.add(group(2, '0', '06:15', '06:35', 3))
        result = self.milk()
        self.assertEqual(self.kg(result), {'Дойные': 150})
        self.assertEqual(self.seen(result), [(2, 0, 'zero_unconfirmed')])

    def test_unfinished_group_blocks_the_milking(self):
        self.add(mses())
        self.add(group(1, '150', count=-4))
        self.blocked('negative_count')

    def test_stray_row_excludes_only_its_group(self):
        self.add(mses())
        self.add(group(1, '100'))
        self.add(group(2, '50', '06:15', '06:35'))
        self.add(group(1, '7', '12:00', '12:10'))
        result = self.milk()
        self.assertEqual(self.kg(result), {'Вторая': 50})
        self.assertEqual(self.seen(result), [(1, 7, 'group_time_unmatched'), (1, 100, 'group_time_unmatched')])

    def test_session_outside_plan_and_missing_time(self):
        self.add(mses())
        self.add(group(1, '150'))
        self.add(mses('30', '12:00', '12:20', '12:25', 3))
        result = self.blocked('outside_window')
        self.assertEqual(result['totalKg'], 180)
        self.add(mses('5', session=4, check='13:00', start=None, end=None))
        self.blocked('outside_window')
        self.assertIn('incomplete_time', [t['reason'] for t in self.milk()['totals']])

    def test_undelivered_and_paused(self):
        self.add(mses())
        self.add(group(1, '150'))
        self.seq += 1
        self.add(group(2, '1', '06:15', '06:35'))
        self.blocked('delivery_incomplete')
        with self.assertRaises(fixture.rules.Error):
            self.send(1, mses('999'), 'archive_mses')
        self.blocked('paused')

    def test_no_reports_and_date_before_calendar(self):
        result = self.milk()
        self.assertEqual((result['status'], result['reason'], result['rows'], result['totals']),
                         ('none', 'no_reports', [], []))
        self.assertEqual(result['message'], 'Отчёты за эти сутки не поступали.')
        past = '2030-01-10'
        self.add(mses(date=past, start=at('06:05', past), end=at('06:40', past), checked=at('06:55', past)))
        self.add(group(1, '150', date=past, first=at('06:10', past), last=at('06:30', past)))
        result = self.blocked('outside_calendar', past)
        self.assertEqual((result['totalKg'], result['review'][0]['kg'], result['review'][0]['group']),
                         (None, 150, None))
        self.assertEqual(result['totals'][0]['kg'], 150)

    def test_anomaly_only(self):
        self.add(dict(factId='anomaly-1', reason='Нет времени доения', date=DAY, slot='am'), 'anomaly')
        result = self.milk()
        self.assertEqual((result['status'], result['reason'], result['totals'], result['rows'], result['review']),
                         ('none', 'anomaly_only', [], [], []))
        self.assertEqual(result['message'], 'Отчёт за эти сутки пришёл, но молоко из него не прочитано. '
                                            'Причина указана у дойки в журнале доек.')
        self.resolve(action='missing')
        decided = self.milk()
        self.assertEqual((decided['reason'], decided['message']), (result['reason'], result['message']))

    def test_anomaly_on_another_day_or_without_date(self):
        self.add(dict(factId='anomaly-1', reason='Нет времени доения', date=NEXT, slot='am'), 'anomaly')
        self.add(dict(factId='anomaly-2', reason='Нет времени доения'), 'anomaly')
        result = self.milk()
        self.assertEqual((result['status'], result['reason'], result['message']),
                         ('none', 'no_reports', 'Отчёты за эти сутки не поступали.'))

    def test_delivery_takes_priority_over_anomaly(self):
        self.add(dict(factId='anomaly-1', reason='Нет времени доения', date=DAY, slot='am'), 'anomaly')
        run = dp.post('run', {})
        env = dict(self.binding, **fixture.IDENTITY, runId=run['runId'])
        dp.post('agent/run', dict(env, status='running'))
        dp.post('agent/run', dict(env, status='error', newEvents=1, delivered=0, reasonCode='delivery_incomplete'))
        result = self.milk()
        self.assertEqual((result['status'], result['reason'], result['deliveryReason']),
                         ('none', 'delivery_incomplete', 'delivery_incomplete'))
        with self.assertRaises(fixture.rules.Error):
            self.send(1, mses(), 'archive_mses')
        result = self.milk()
        self.assertEqual((result['status'], result['reason']), ('none', 'paused'))

    def test_operator_decision_wins_over_archive(self):
        self.add(mses())
        self.add(group(1, '150'))
        self.manage('resolve', date=DAY, slot='am', action='cancel', confirmedBy='Зоотехник')
        self.blocked('source_conflict')

    def test_recorded_gap_blocks(self):
        self.add(mses())
        self.add(group(1, '150'))
        self.manage('resolve', date=DAY, slot='am', action='missing', confirmedBy='Зоотехник')
        self.blocked('resolved_missing')

    def test_http_read_only(self):
        self.add(mses())
        self.add(group(1, '150'))
        server = fixture.Server(('127.0.0.1', 0), fixture.Handler)
        self.port = fixture.TestHttp.start_server(self, server)
        answer = fixture.TestHttp.http(self, 'history?date=' + DAY)
        self.assertEqual(answer['milkTransfer']['rows'][0]['kg'], 150)
        self.assertEqual(answer['totalKg'], 150)
        self.assertEqual(answer['milkTransfer']['dbId'], answer['dbId'])
        self.assertNotIn('milkTransfer', fixture.TestHttp.http(self, 'history?date=' + DAY + '&slot=am'))


class Calendar(Base):
    def test_two_milkings_must_both_be_complete(self):
        self.setup_plan(slots=[AM, PM])
        self.add(mses())
        self.add(group(1, '150'))
        result = self.blocked('incomplete')
        self.assertEqual((result['intervals'], result['totalKg']), (dict(expected=2, complete=1), 150))
        self.assertEqual(self.seen(result), [(1, 150, 'incomplete')])
        day = self.row()
        self.assertEqual([s['reason'] for s in day['sessions']], ['archive_only', 'waiting_mses'])
        self.add(mses('90', '17:05', '17:40', '17:45', 3))
        self.add(group(1, '90', '17:10', '17:30', 7))
        result = self.milk()
        self.assertEqual((self.kg(result), result['totalKg']), ({'Дойные': 240}, 240))
        self.assertEqual(result['rows'][0]['measurements'], 15)
        self.assertEqual([p['slot'] for p in result['rows'][0]['parts']], ['am', 'pm'])

    def test_night_milking_belongs_to_the_farm_day(self):
        self.setup_plan(slots=[NIGHT])
        self.add(mses('150', start=at('23:30'), end=at('00:40', NEXT), checked=at('00:55', NEXT)))
        self.add(group(1, '100', first=at('23:40'), last=at('23:55')))
        # Строка после полуночи датирована следующими сутками.
        self.add(group(2, '50', date=NEXT, first=at('00:10', NEXT), last=at('00:30', NEXT)))
        self.assertEqual(self.kg(), {'Дойные': 100, 'Вторая': 50})
        self.assertEqual(self.milk(NEXT)['status'], 'none')

    def test_check_just_after_midnight_is_in_time(self):
        self.setup_plan(slots=[NIGHT])
        self.add(mses(start=at('23:00'), end=at('23:50'), checked=at('00:05', NEXT)))
        self.add(group(1, '150', first=at('23:10'), last=at('23:40')))
        self.assertEqual(self.kg(), {'Дойные': 150})

    def test_late_check_stays_disputed(self):
        self.setup_plan()
        self.add(mses(checked=at('09:00')))
        self.add(group(1, '150'))
        self.blocked('late_check')


class Current(Base):
    def setUp(self):
        super().setUp()
        self.clock.return_value = fixture.NOW
        self.setup_plan()

    def unverified(self, signal=UNTRUSTED, **extra):
        self.send(1)
        self.send(2, dict(factId='untrusted-1', reason=signal, date=DAY, slot='am'), 'anomaly')
        self.send(3, batch(verified=False, **extra))

    def test_accepted_report(self):
        self.pair()
        result = self.milk()
        self.assertEqual((result['status'], result['source'], self.kg(result)),
                         ('ready', 'current', {'Дойные': 100, 'Вторая': 50}))
        self.assertFalse(result['rows'][0]['unverified'])
        self.assertEqual(self.row()['kg'], 100)

    def test_source_gap_blocks_current_but_not_archive(self):
        self.pair()
        self.send(3, dict(factId='lost-1', reason='Разрыв истории'), 'gap')
        self.blocked('source_gap')
        other = '2030-01-18'
        self.clock.return_value = fixture.dt.datetime.fromisoformat(other + 'T08:00:00+07:00')
        self.send(4, mses(date=other, start=at('06:05', other), end=at('06:40', other),
                          checked=at('06:55', other)), 'archive_mses')
        self.send(5, group(1, '150', date=other, first=at('06:10', other), last=at('06:30', other)), 'archive_group')
        self.assertEqual(self.kg(self.milk(other)), {'Дойные': 150})

    def test_unverified_history_is_visible_for_manual_entry_only(self):
        self.unverified()
        self.assertEqual(self.row()['kg'], None)
        self.assertEqual(self.row()['sessions'][0]['status'], 'disputed')
        result = self.milk()
        self.assertEqual((self.kg(result), result['manualOnly']), ({'Дойные': 100, 'Вторая': 50}, True))
        self.assertTrue(all(row['unverified'] for row in result['rows']))
        self.assertEqual(self.row()['autoMilk'], None)
        self.assertEqual(self.sql("SELECT COUNT(*) FROM dp_slot WHERE status='accepted'"), 0)

    def test_unverified_with_other_defect_is_blocked(self):
        self.unverified(a='90')
        result = self.blocked('mass_differs')
        self.assertEqual(self.seen(result), [(1, 90, 'mass_differs'), (2, 50, 'mass_differs')])

    def test_other_source_signal_is_blocked(self):
        self.unverified(signal='DPList: строка повреждена')
        self.blocked('disputed')

    def test_close_without_groups(self):
        self.send(1)
        self.assertEqual(self.blocked('no_groups')['totalKg'], 150)

    def test_archive_agrees_or_disagrees(self):
        self.pair()
        self.send(3, mses(), 'archive_mses')
        self.send(4, group(1, '100'), 'archive_group')
        self.send(5, group(2, '50', '06:15', '06:35', 5), 'archive_group')
        result = self.milk()
        self.assertEqual((self.kg(result), result['totalKg']), ({'Дойные': 100, 'Вторая': 50}, 150))
        self.send(6, group(2, '45', '06:16', '06:35', 5), 'archive_group')
        self.assertEqual(self.milk()['rows'], [])

    def test_archive_total_differs_from_accepted(self):
        self.pair()
        self.send(3, mses('170', check='06:57'), 'archive_mses')
        self.assertIsNone(self.blocked('source_conflict')['totalKg'])


class RealAgent(quick_tests.Quick):
    """Настоящий локальный агент обычного TMR читает синтетический Combined.tsv."""

    def report(self, rows, total):
        path = self.root / 'Combined.tsv'
        lines = [' BEGIN \t 20300117 \t 06:56 ']
        lines += [f' G\t {n}\t {mass}\t 8\t 20300117 \t {first} \t {last} \t Kg' for n, mass, first, last in rows]
        lines += [f' S\t 20300117 \t 06:55 \t 20300117 \t 06:05 \t 06:40 \t 1\t 2\t {total}\t 8\t 0\t Kg',
                  f' ROWS\t {len(rows)}\t 1', ' $ ', '']
        path.write_bytes('\r\n'.join(lines).encode('ascii'))
        return str(path)

    def deliver(self, receipts, now=fixture.NOW, **local):
        with patch('dairyplan_agent.__main__.datetime') as clock:
            clock.now.return_value = now
            self.call('setup', dict(self.body, **local))
            self.call('start', self.control)
            deadline = time.monotonic() + 15
            while self.sql('SELECT COUNT(*) FROM dp_receipt') < receipts and time.monotonic() < deadline:
                time.sleep(.05)
            time.sleep(.3)
            self.session.close()
        return dp.history(DAY)['milkTransfer']

    def check(self, result):
        self.assertEqual((result['status'], {r['group']: r['kg'] for r in result['rows']}),
                         ('ready', {'Дойные': 100, 'Вторая': 50}), result)
        self.assertEqual(result['totalKg'], 150)
        day = self.row()
        self.assertEqual((day['kg'], day['autoMilk']), (None, None))
        self.assertEqual(dp.status()['mode'], 'shadow')

    ROWS = [(1, '100,00', '06:10', '06:30'), (2, '50,00', '06:15', '06:35')]

    def test_archive_report(self):
        result = self.deliver(3, combinedPath=self.report(self.ROWS, '150,00'), archiveDate=DAY)
        self.check(result)
        self.assertEqual(result['source'], 'archive')
        self.assertEqual(self.row()['sessions'][0]['reason'], 'archive_only')

    def test_ordinary_report_without_check_history(self):
        result = self.deliver(3, combinedPath=self.report(self.ROWS, '150,00'))
        self.check(result)
        self.assertEqual(result['source'], 'current')
        self.assertTrue(all(row['unverified'] for row in result['rows']))

    kg = Base.kg

    def get(self):
        """Те же ответы, что получает браузер: прочитанное и зачтённое по отдельности."""
        history = self.http('history?date=' + DAY)
        days = self.http(f'days?from={DAY}&to={DAY}')
        self.assertEqual((days['mode'], days['allowLive']), ('shadow', False))
        return history, {row['group']: row for row in days['days']}

    def test_file_to_get_archive_one_group(self):
        # Симптом сборщика: в прочитанном 150 кг, в зачтённом пусто. Оба ответа верны.
        self.deliver(2, combinedPath=self.report([(1, '150,00', '06:10', '06:30')], '150,00'), archiveDate=DAY)
        history, days = self.get()
        self.assertEqual((history['totalKg'], history['groups']['windows'][0]['totalKg']), (150, 150))
        transfer = history['milkTransfer']
        self.assertEqual((transfer['status'], transfer['source'], transfer['totalKg'], self.kg(transfer)),
                         ('ready', 'archive', 150, {'Дойные': 150}))
        row = days['Дойные']
        self.assertEqual((row['kg'], row['accepted'], row['autoMilk'], row['milk'], row['archiveReceived']),
                         (None, 0, None, None, True))
        self.assertEqual(row['sessions'][0]['reason'], 'archive_only')

    def test_file_to_get_ordinary_two_groups(self):
        self.deliver(3, combinedPath=self.report(self.ROWS, '150,00'))
        history, days = self.get()
        # /history без milkTransfer показывает только архив; обычный отчёт туда не входит.
        self.assertEqual((history['totalKg'], history['sessions'], history['groups']), (None, [], None))
        transfer = history['milkTransfer']
        self.assertEqual((transfer['source'], transfer['totalKg'], self.kg(transfer)),
                         ('current', 150, {'Дойные': 100, 'Вторая': 50}))
        self.assertEqual([(r['kg'], r['accepted'], r['autoMilk'], r['sessions'][0]['status']) for r in days.values()],
                         [(None, 0, None, 'disputed')] * 2)

    def night(self, receipts, **local):
        """Дойка 23:30 – 00:40. У конца дойки в файле нет даты, у строк групп есть своя."""
        now = fixture.dt.datetime.fromisoformat(NEXT + 'T08:00:00+07:00')
        self.clock.return_value = now
        self.body['config']['slots'] = [NIGHT]
        path = self.root / 'Combined.tsv'
        path.write_bytes('\r\n'.join([
            ' BEGIN \t 20300118 \t 00:56 ',
            ' G\t 1\t 100,00\t 8\t 20300117 \t 23:40 \t 23:55 \t Kg',
            ' G\t 2\t 50,00\t 8\t 20300118 \t 00:10 \t 00:30 \t Kg',
            ' S\t 20300118 \t 00:55 \t 20300117 \t 23:30 \t 00:40 \t 1\t 2\t 150,00\t 16\t 0\t Kg',
            ' ROWS\t 2\t 1', ' $ ', '']).encode('ascii'))
        self.deliver(receipts, now=now, combinedPath=str(path), **local)
        transfer = self.http('history?date=' + DAY)['milkTransfer']
        self.assertEqual((transfer['status'], transfer['totalKg'], self.kg(transfer)),
                         ('ready', 150, {'Дойные': 100, 'Вторая': 50}), transfer)
        self.assertEqual(self.http('history?date=' + NEXT)['milkTransfer']['status'], 'none')
        return transfer

    def test_night_file_archive(self):
        self.assertEqual(self.night(3, archiveDate=DAY)['source'], 'archive')

    def test_night_file_ordinary(self):
        self.assertEqual(self.night(3)['source'], 'current')

    def midnight_24(self, **local):
        """V18: конец 24:00 читается как следующая полночь; сутки определяются по началу дойки."""
        now = fixture.dt.datetime.fromisoformat(NEXT + 'T08:00:00+07:00')
        self.clock.return_value = now
        self.body['config']['slots'] = [NIGHT]
        path = self.root / 'Combined.tsv'
        path.write_bytes('\r\n'.join([
            ' BEGIN \t 20300118 \t 00:11 ',
            ' G\t 1\t 100,00\t 8\t 20300117 \t 22:40 \t 22:55 \t Kg',
            ' G\t 2\t 50,00\t 8\t 20300117 \t 23:10 \t 23:30 \t Kg',
            ' S\t 20300118 \t 00:10 \t 20300117 \t 22:30 \t 24:00 \t 1\t 2\t 150,00\t 16\t 0\t Kg',
            ' ROWS\t 2\t 1', ' $ ', '']).encode('ascii'))
        self.deliver(3, now=now, combinedPath=str(path), **local)
        transfer = self.http('history?date=' + DAY)['milkTransfer']
        self.assertEqual((transfer['status'], self.kg(transfer)), ('ready', {'Дойные': 100, 'Вторая': 50}), transfer)
        self.assertEqual(transfer['totals'][0]['end'][:16], NEXT + 'T00:00')
        return transfer['source']

    def test_midnight_24_file_archive(self):
        self.assertEqual(self.midnight_24(archiveDate=DAY), 'archive')

    def test_midnight_24_file_ordinary(self):
        self.assertEqual(self.midnight_24(), 'current')

    def test_file_with_one_of_two_bound_groups(self):
        # Архив: отсутствующая группа объяснена. Обычный комплект без неё неполон и не переносится.
        report = self.report([(1, '150,00', '06:10', '06:30')], '150,00')
        self.deliver(3, combinedPath=report)
        transfer = self.get()[0]['milkTransfer']
        self.assertEqual((transfer['status'], transfer['reason'], transfer['rows'], transfer['totalKg']),
                         ('review', 'group_set', [], 150))


# Наследуется только подготовка стенда. Проверки быстрого профиля остаются в своём файле.
for _name in dir(quick_tests.Quick):
    if _name.startswith('test_'):
        setattr(RealAgent, _name, None)


if __name__ == '__main__':
    unittest.main()
