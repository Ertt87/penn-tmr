"""Снимки синтетического журнала и число SQL-команд в суточной проекции."""
import datetime as dt
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_dairyplan_server import CONFIG, Fixture, at, db, dp, event, rules, state
from srv import dairyplan_projection as view, dairyplan_store as store, excel_io


FIRST, SECOND, THIRD, FOURTH = ('2030-01-17', '2030-01-18', '2030-01-19', '2030-01-20')
MOMENT = dt.datetime.fromisoformat(at('08:15', FOURTH))
REFERENCE = Path(__file__).with_name('dairyplan_projection_reference.json')


class ProjectionBatchTests(Fixture):
    def seed(self, groups=3):
        self.clock.return_value = MOMENT
        state.CONFIG['dairyplan']['allowLive'] = True
        mappings = [dict(group=n, groupId=f'g{n}', name=f'Группа {n}') for n in range(1, groups + 1)]
        slots = [dict(id='am', start='06:00', end='07:00'), dict(id='pm', start='17:00', end='18:00'),
                 dict(id='night', start='23:30', end='01:00')]
        plans = [dict(CONFIG, slots=slots, mappings=mappings),
                 dict(CONFIG, version=2, slots=[*slots[:2], dict(id='night', start='23:00', end='02:00')],
                      mappings=list(reversed(mappings)), **{'from': THIRD})]
        with db.db_tx(write=True) as con:
            con.execute("UPDATE meta SET v='synthetic-projection-db' WHERE k='db_id'")
            con.executemany('INSERT INTO dp_config VALUES(?,?)', ((p['version'], rules.encode(p)) for p in plans))
            con.executemany('INSERT INTO dp_group VALUES(?,?,?)',
                            ((m['groupId'], f"key{m['group']}", m['name'] if m['group'] != 3 else None)
                             for m in mappings))
            self.add_intakes(con)
            j = store.Journal(con, MOMENT)
            seq = self.add_events(j, groups)
            j.rt.update(mode='live', highSeq=seq, contiguousSeq=seq, verifiedSeq=seq, cursor=THIRD,
                        lastSeen=store.utc(MOMENT), observedThrough=MOMENT.isoformat())
            for day, name, action in [(FIRST, 'pm', 'cancel'), (FIRST, 'night', 'cancel'),
                                       (SECOND, 'am', 'cancel'), (SECOND, 'pm', 'cancel')]:
                slot = rules.slot_by_id(plans[0], name)
                computed = view.compute(j, day, slot)
                j.log('resolve', dict(action=action, reason='Сверено', facts=computed['facts']), day, name)
            j.log('reopen', dict(reason='retimed'), SECOND, 'am')
            view.refresh(j, {(FIRST, 'am'), (FIRST, 'pm'), (FIRST, 'night')})
            j.finish()

    def add_intakes(self, con):
        for day, records in [
            (FIRST, [('confirmed', 1, 5, None, 0), ('manual', 2, 6, 19.5, 0),
                     ('unbound', 3, 7, 20, 0)]),
            (SECOND, [('duplicate-a', 1, 5, 21, 0), ('duplicate-b', 1, 5, 22, 0),
                      ('new', 2, 6, 23, 0), ('deleted', 2, 6, 24, 1)]),
            (THIRD, [('revised', 1, 5, 0, 0), ('reset', 2, 6, 25, 0)]),
        ]:
            for rid, group, heads, milk, deleted in records:
                data = rules.encode(dict(date=day, group=f'Группа {group}', heads=heads, milk=milk))
                con.execute("INSERT INTO rec(id,kind,data,rev,deleted) VALUES(?,'intake',?,8,?)",
                            (rid, data, deleted))
        con.executemany('INSERT INTO dp_heads VALUES(?,?,?,?,?)', [
            (FIRST, 'g1', 'confirmed', 8, 5), (SECOND, 'g1', 'duplicate-a', 8, 5),
            (SECOND, 'g2', 'old', 7, 6), (THIRD, 'g1', 'revised', 7, 5), (THIRD, 'g2', 'reset', 8, 6),
        ])
        con.execute('DELETE FROM dp_heads WHERE day=? AND gid=?', (THIRD, 'g2'))

    def add_events(self, j, groups):
        seq = 0

        def add(kind, payload, version=1, *, day=None, slot=None, issue=None):
            nonlocal seq
            seq += 1
            item = event(seq, payload, kind, version)
            j.con.execute('INSERT INTO dp_event VALUES(?,?,?,?,?,?,?)',
                          (seq, rules.digest(item), rules.encode(item), payload.get('msesSeq'),
                           payload.get('checked') if kind == 'mses' else None, None, store.utc(j.now)))
            if day and slot:
                j.link(day, slot, seq, issue)
            if kind in rules.ARCHIVE:
                j.con.execute('INSERT INTO dp_archive VALUES(?,?,?,?)', (seq, kind, payload['date'], str(seq)))
            return seq

        def pair(day, checked, family=None):
            close = dict(schedule=1, session=2, start=at('06:05', day), end=at('06:40', day),
                         checked=at(checked, day), total=str(groups * 100), unit='kg')
            ref = add('mses', close, day=day, slot='am')
            j.con.execute('INSERT INTO dp_close VALUES(?,?)', (ref, family or ref))
            rows = [dict(group=n, mass='100000', unit='g', count=n + 4,
                         first=at('06:10', day), last=at('06:30', day)) for n in range(1, groups + 1)]
            add('groups', dict(msesSeq=ref, dataVersion='v1', coverage='hall', verified=True,
                               evidence='synthetic', rows=rows), day=day, slot='am')
            return ref

        family = pair(FIRST, '06:55')
        pair(SECOND, '06:55', family)
        pair(SECOND, '06:56')
        add('missing', dict(date=SECOND, slot='night', reason='no_close', factId='missing-night'),
            day=SECOND, slot='night')
        add('gap', dict(date=THIRD, slot='pm', reason='source_gap', factId='gap-pm'), version=2,
            day=THIRD, slot='pm', issue='wrong_period')
        add('archive_mses', dict(date=FOURTH, schedule=1, session=3, start=at('00:02', FOURTH),
                                 end=at('00:40', FOURTH), checked=at('00:45', FOURTH), total='125', unit='kg'),
            version=2)
        add('archive_mses', dict(date=SECOND, schedule=1, session=1, start=None, end=None,
                                 checked=at('07:00', SECOND), total='90', unit='kg'))
        add('archive_group', dict(date=SECOND, group=1, count=5, first=at('00:25', SECOND),
                                  last=at('00:30', SECOND), mass='25', unit='kg'))
        return seq

    def snapshots(self):
        self.seed()
        with db.db_tx() as con:
            j = store.Journal(con, MOMENT)
            report_reader = excel_io._dairyplan_reader(con, MOMENT)
            result = {
                'before_calendar': view.days(j, '2030-01-16', '2030-01-16'),
                'first_day': view.days(j, FIRST, FIRST, local=True),
                'version_change': view.days(j, SECOND, THIRD),
                'default_day': view.days(j, None, None),
                'status': dict(view.snapshot(j), archiveHash=j.archive_hash()),
                'history': view.history(j, SECOND, 'am'),
                'archive_history': view.archive_history(j, THIRD),
                'excel_rows': excel_io._dairyplan_rows(
                    {}, excel_io._dairyplan_snapshot({'date_from': FIRST, 'date_to': THIRD}, read=report_reader),
                    None),
            }
            store.halt(j.rt, 'synthetic_pause')
            result['paused'] = view.days(j, FIRST, FIRST)
            j.rt['mode'] = 'off'
            result['off'] = view.days(j, FIRST, FIRST)
            return result

    def annual(self):
        self.seed(groups=20)
        commands = []
        with db.db_tx() as con:
            j = store.Journal(con, MOMENT)
            con.set_trace_callback(commands.append)
            try:
                last = dt.date.fromisoformat(FIRST) + dt.timedelta(days=365)
                result = view.days(j, FIRST, last.isoformat())
            finally:
                con.set_trace_callback(None)
        self.assertEqual(len(result['days']), 366 * 20)
        return len(commands), rules.digest(result)

    def test_projection_matches_reference(self):
        self.maxDiff = 4000
        expected = json.loads(REFERENCE.read_text(encoding='utf-8'))
        self.assertEqual(json.loads(rules.encode(self.snapshots())), expected['snapshots'])

    def test_annual_projection_sql(self):
        count, digest = self.annual()
        expected = json.loads(REFERENCE.read_text(encoding='utf-8'))
        print(f"Годовая проекция: {expected['annual_sql_before']} → {count} SQL-команд")
        self.assertEqual(digest, expected['annual_sha256'])
        self.assertLessEqual(count, 10)


if __name__ == '__main__':
    import unittest

    unittest.main()
