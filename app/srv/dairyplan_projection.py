"""Сведение фактов в одну версию дойки и суточная проекция для клиента и Excel."""
import datetime as dt
import json
from collections import Counter, defaultdict

from srv import dairyplan_rules as rules, dairyplan_runs as runs, state


def can_live():
    opts = state.CONFIG.get('dairyplan')
    return isinstance(opts, dict) and opts.get('allowLive') is True


def contact_remaining(j):
    rt = j.rt
    if not j.cfg or not rt['lastSeen']:
        return 0
    seen = dt.datetime.fromisoformat(rt['lastSeen'].replace('Z', '+00:00'))
    ttl = j.active_cfg['staleSeconds']
    age = (j.now - seen).total_seconds()
    return max(0, int(ttl - age)) if age >= -30 else 0


def contact_fresh(j):
    return contact_remaining(j) > 0


def remaining(j):
    rt = j.rt
    if not j.cfg or not rt['lastSeen'] or not rt['observedThrough']:
        return 0
    seen = dt.datetime.fromisoformat(rt['lastSeen'].replace('Z', '+00:00'))
    observed = rules.instant(rt['observedThrough'], j.cfg)
    ttl = j.active_cfg['staleSeconds']
    ages = [(j.now - t).total_seconds() for t in (seen, observed)]
    return max(0, int(ttl - max(ages))) if min(ages) >= -30 else 0


def fresh(j):
    return remaining(j) > 0


def quick_profile(j):
    opts = state.CONFIG.get('dairyplan')
    return bool(j.cfg and isinstance(opts, dict)
                and opts.get('_quickBinding') == (j.did, j.cfg['sourceId']) and not can_live())


def local_combined(j):
    opts = state.CONFIG.get('dairyplan')
    return bool(quick_profile(j) and opts.get('_localCombined') is True)


def history_unavailable(j):
    return bool(quick_profile(j) and not j.rt['observedThrough'])


def agent_calendar(j):
    """Отставание календаря по отчёту самого агента. Без отчёта ничего не предполагаем."""
    seen = j.rt.get('agentCalendar')
    # Встроенный агент перезапускается с новым календарём сам, обновлять ему нечего.
    if not seen or not j.cfg or local_combined(j):
        return None
    count, version = len(j.configs), seen['version']
    known = version <= count and seen['hash'] == rules.digest(j.configs[:version])
    if known and version == count:
        return None
    start = j.configs[version]['from'] if known else None
    status = 'mismatch' if not known else ('required' if start <= rules.farm_day(j.now, j.cfg) else 'upcoming')
    return {'state': status, 'agentVersion': version, 'version': count, 'from': start}


def block(j):
    rt = j.rt
    if rt['paused'] or rt.get('review'):
        return rt['reason'] or 'paused'
    if rt['mode'] == 'off':
        return 'off'
    if rt['highSeq'] != rt['contiguousSeq']:
        return 'sequence_gap'
    if rt['mode'] == 'live':
        if not fresh(j):
            return 'stale'
    return None


def snapshot(j, local=False):
    rt = j.rt
    result = j.identity()
    result.update({k: rt[k] for k in ('mode', 'paused', 'lastSeen', 'observedThrough', 'highSeq', 'contiguousSeq')})
    result.update(config=j.cfg, configs=j.configs, groupNames=j.names, fresh=fresh(j),
                  contactFresh=contact_fresh(j), reason=block(j), manualRun=runs.latest(j),
                  historyUnavailable=history_unavailable(j), localAgent=local_combined(j),
                  agentCalendar=agent_calendar(j),
                  needsReview=bool(rt.get('review')) or rt['paused'],
                  canManage=local, allowLive=can_live(), ttlSeconds=min(60, j.active_cfg['staleSeconds']) if j.cfg else 60)
    if rt['paused'] and rt['reason'] == 'checkpoint_regressed' and 'reportedHighSeq' in rt:
        result['reportedHighSeq'] = rt['reportedHighSeq']
    if rt.get('review') and not rt['paused'] and rt['reason'] != 'live_disabled':
        # Потеря проверенного охвата делает снимок устаревшим. В деталях сохраняем точную причину.
        result.update(reason='stale', reviewReason=rt['reason'])
    if result['fresh']:
        result['ttlSeconds'] = min(result['ttlSeconds'], remaining(j))
    if j.cfg and not result['reason']:
        last = j.con.execute("""SELECT s.slot,s.day,e.checked,s.version FROM dp_slot s
                                JOIN dp_event g ON g.seq=s.version JOIN dp_event e ON e.seq=g.ref
                                WHERE s.status='accepted' AND (? OR (s.version<=? AND e.checked<=?))
                                ORDER BY e.checked DESC LIMIT 1""",
                             (rt['mode'] != 'live', rt['verifiedSeq'], rt['observedThrough'])).fetchone()
        result['lastAccepted'] = dict(last) if last else None
    return result


def _facts(events, cfg):
    """Факты не зависят от очередности доставки. Все одинаковые выпуски сохраняются в журнале."""
    mses = {e['seq']: (e, issue) for e, issue in events if e['type'] == 'mses'}
    controls = {seq: rules.subject(e) for seq, (e, _) in mses.items()}
    facts, candidates, signals = {}, {}, {}
    for e, issue in events:
        seq, p, kind = e['seq'], e['payload'], e['type']
        if kind == 'mses':
            key = controls[seq]
        elif kind == 'groups':
            ref = p['msesSeq']
            key = rules.subject(e, controls.get(ref))
            if ref not in mses:
                continue
            close, bad = mses[ref]
            control, error = rules.pair(cfg, close['payload'], p)
            error = issue or bad or error
            if e['configVersion'] != cfg['version']:
                error = 'wrong_period'
            candidates.setdefault(key, dict(version=seq, msesSeq=ref, valid=not error, reason=error,
                                            control=control, rows={r['group']: r for r in p['rows']},
                                            close=close['payload']))
        else:
            key = rules.subject(e, controls.get(p.get('msesSeq')))
            signals.setdefault(key, (kind, p['reason']))
        facts.setdefault(key, seq)
    return mses, controls, facts, candidates, signals


def compute(j, day, slot):
    cfg = rules.config_at(j.configs, day)
    name = slot['id']
    return _compute(j, day, cfg, slot, j.events(day, name), j.decision(day, name))


def _compute(j, day, cfg, slot, events, decision):
    _, end = rules.window(day, cfg, slot)
    due = j.now >= end + dt.timedelta(minutes=cfg['graceMinutes'])
    mses, controls, facts, variants, signals = _facts(events, cfg)
    selected, reason = None, None
    if decision and set(facts) == set(decision['facts']):
        action = decision['action']
        if action == 'accept':
            selected = next((v for v in variants.values() if v['version'] == decision['version'] and v['valid']), None)
            status = 'accepted' if selected else 'disputed'
            if not selected:
                reason = 'invalid_version'
        else:
            status = 'cancelled' if action == 'cancel' else 'missing'
            reason = decision['reason']
    elif decision:
        status, reason = 'disputed', 'new_evidence'
    elif len(set(controls.values())) > 1:
        status, reason = 'disputed', 'multiple_mses'
    elif signals:
        reason = 'gap' if any(kind == 'gap' for kind, _ in signals.values()) else next(iter(signals.values()))[1]
        status = 'missing' if not variants and all(s[0] == 'missing' for s in signals.values()) else 'disputed'
    elif any(issue for _, issue in events):
        status, reason = 'disputed', next(issue for _, issue in events if issue)
    elif len(variants) > 1:
        status, reason = 'disputed', 'multiple_versions'
    elif variants:
        candidate = next(iter(variants.values()))
        if candidate['valid']:
            status, selected = 'accepted', candidate
        else:
            status, reason = 'disputed', candidate['reason']
    else:
        reason = 'waiting_groups' if mses else 'waiting_mses'
        status = 'overdue' if due else reason
    return dict(slot=slot['id'], status=status, reason=reason, version=selected['version'] if selected else None,
                selected=selected, overdue=due and status not in ('accepted', 'cancelled'),
                candidates=list(variants.values()), facts=facts, events=[e for e, _ in events],
                observed=next(reversed(mses.values()))[0]['payload'] if mses else {})


def refresh(j, keys):
    for day, name in sorted(keys):
        cfg = rules.config_at(j.configs, day)
        slot = rules.slot_by_id(cfg, name)
        j.store_slot(day, name, compute(j, day, slot))


def tick(j):
    """Таймер работает и без открытого браузера. При потере связи требуется сверка."""
    if not j.cfg or j.rt['mode'] == 'off' or j.rt['paused']:
        return
    rt = j.rt
    if not rt.get('review'):
        expired = rt['lastSeen'] and not fresh(j)
        if rt['lastSeen'] and history_unavailable(j) and rt['mode'] == 'shadow':
            expired = not contact_fresh(j)
        if not rt['lastSeen'] and rt['firstSeen']:
            then = dt.datetime.fromisoformat(rt['firstSeen'].replace('Z', '+00:00'))
            expired = (j.now - then).total_seconds() >= j.active_cfg['staleSeconds']
        if expired or (rt['mode'] == 'live' and not can_live()):
            rt.update(mode='shadow', review=True, reason='stale' if expired else 'live_disabled')
            j.log('suspend', {'reason': rt['reason']})
    today = rules.parse_date(rules.farm_day(j.now, j.cfg))
    first = rules.parse_date(j.configs[0]['from'])
    cursor = max(first, rules.parse_date(rt.get('cursor', first.isoformat())))
    # Ограничиваем работу одного прохода при первоначальном заполнении календаря.
    last = min(today, cursor + dt.timedelta(days=30))
    while cursor <= last:
        day = cursor.isoformat()
        cfg = rules.config_at(j.configs, day)
        for slot in cfg['slots']:
            _, end = rules.window(day, cfg, slot)
            if end + dt.timedelta(minutes=cfg['graceMinutes']) > j.now:
                continue
            row = j.con.execute('SELECT 1 FROM dp_slot WHERE day=? AND slot=? AND '
                                "(overdue=1 OR status IN ('accepted','cancelled'))", (day, slot['id'])).fetchone()
            if not row:
                j.store_slot(day, slot['id'], compute(j, day, slot))
        cursor += dt.timedelta(days=1)
    # Вчерашняя дойка может иметь срок сегодня.
    next_day = min(last + dt.timedelta(days=1), today - dt.timedelta(days=1))
    if first < next_day and rt.get('cursor') != next_day.isoformat():
        rt['cursor'] = next_day.isoformat()
        j.touch()


def session_for(j, result, num):
    chosen = result['selected']
    info = {k: result[k] for k in ('slot', 'status', 'reason', 'version', 'overdue')}
    close = chosen['close'] if chosen else result['observed']
    info.update({k: close.get(k) for k in ('start', 'end', 'checked')})
    info.update(kg=None, count=None, candidates=[])
    for cand in result['candidates']:
        view = {k: cand[k] for k in ('version', 'msesSeq', 'valid', 'reason', 'control')}
        if cand.get('in_use'):
            view.update(valid=False, reason='closure_in_use')
        row = cand['rows'].get(num)
        view['kg'] = rules.grams(row['mass'], row['unit']) / 1000 if view['valid'] else None
        info['candidates'].append(view)
    if chosen:
        blocked = block(j)
        if not blocked and j.rt['mode'] == 'live' and chosen['version'] > j.rt['verifiedSeq']:
            blocked = 'awaiting_heartbeat'
        if not blocked and j.rt['mode'] == 'live' and close['checked'] > j.rt['observedThrough']:
            blocked = 'unobserved'
        if blocked:
            info.update(status='stale', reason=blocked, version=None)
        else:
            row = chosen['rows'][num]
            weight = rules.grams(row['mass'], row['unit'])
            info.update(kg=weight / 1000, grams=weight, count=row['count'])
    return info


def daily(j, day, cfg, mapping, results, intakes, confirmed_heads):
    name, gid = j.group_name(mapping), mapping['groupId']
    sessions = [session_for(j, s, mapping['group']) for s in results]
    accepted = [s for s in sessions if s['status'] == 'accepted']
    expected = len([s for s in sessions if s['status'] != 'cancelled'])
    complete = bool(accepted) and len(accepted) == expected
    kg = sum(s['grams'] for s in accepted) / 1000 if accepted else None
    row = intakes.get((day, name)) if name else None
    data = json.loads(row['data']) if row else {}
    manual = data.get('milk')
    if type(manual) not in (int, float) or not 0 < manual <= 120:
        manual = None
    heads = None
    heads_invalidated = None
    if row:
        stored_heads = confirmed_heads.get((day, gid))
        if stored_heads and stored_heads['heads']:
            if (stored_heads['rid'] == row['id'] and stored_heads['intake_rev'] == row['rev']
                    and stored_heads['heads'] == data.get('heads')):
                heads = stored_heads['heads']
            elif stored_heads['rid'] == row['id']:
                heads_invalidated = 'intake_revised'
            else:
                heads_invalidated = 'intake_replaced'
    reason = block(j)
    if not reason:
        if not name:
            reason = 'group_unbound'
        elif not complete:
            reason = 'incomplete'
        elif j.rt['mode'] != 'live':
            reason = 'shadow'
        elif not heads:
            reason = 'heads_unconfirmed'
    auto = kg / heads if not reason else None
    return dict(date=day, groupId=gid, group=name or mapping['name'], groupBound=bool(name),
                groupNum=mapping['group'], configVersion=cfg['version'],
                kg=kg, accepted=len(accepted), expected=expected, complete=complete, heads=heads,
                headsInvalidated=heads_invalidated,
                intakeId=row['id'] if row else None, intakeRev=row['rev'] if row else None,
                autoMilk=auto, manualMilk=manual, milk=manual if manual is not None else auto,
                source='manual' if manual is not None else ('dairyplan' if auto is not None else None),
                reason=reason, sessions=sessions)


def _archive_marks(j, day, cfg, archive):
    """Пришёл ли архив за эти сутки и за какие плановые дойки в нём есть сводка MSes."""
    date = rules.parse_date(day)
    received, slots = False, set()
    for n in (-1, 0, 1):
        near = (date + dt.timedelta(days=n)).isoformat()
        for row in archive.get((near, 'archive_mses'), ()):
            bounds = _archive_bounds(j, row)
            if not bounds:
                if row['date'] == day:
                    received = True
                    slots.update(slot['id'] for slot in cfg['slots'])
                continue
            first, last = bounds
            if rules.farm_day(first, j.cfg) != day:
                continue
            received = True
            for slot in cfg['slots']:
                left, right = rules.window(day, cfg, slot)
                if first < right and left < last:
                    slots.add(slot['id'])
        for row in archive.get((near, 'archive_group'), ()):
            moment = row['first'] or row['last']
            if (rules.farm_day(rules.instant(moment, j.cfg), j.cfg) if moment else row['date']) == day:
                received = True
    return received, slots


def days(j, date_from, date_to, local=False):
    result = snapshot(j, local)
    result['days'] = []
    today = rules.farm_day(j.now, j.cfg) if j.cfg else j.now.date().isoformat()
    first = rules.parse_date(date_from if date_from is not None else today)
    last = rules.parse_date(date_to if date_to is not None else today)
    rules.require(0 <= (last - first).days < 366, 'Укажите период от 1 до 366 дней')
    if not j.cfg or j.rt['mode'] == 'off':
        return result
    first = max(first, rules.parse_date(j.configs[0]['from']))
    if first > last:
        return result
    events, decisions, owners, intakes, heads = j.projection_period(first.isoformat(), last.isoformat())
    archive = defaultdict(list)
    # Календарная дата архивной строки может отличаться от хозяйственных суток.
    neighbors = ((first - dt.timedelta(days=1)).isoformat(), (last + dt.timedelta(days=1)).isoformat())
    for day, kind, body in j.con.execute('''SELECT a.day,a.kind,e.body FROM dp_archive a
            JOIN dp_event e ON e.seq=a.seq WHERE a.kind IN ('archive_mses','archive_group')
            AND a.day BETWEEN ? AND ? ORDER BY a.day,a.kind,a.seq''', neighbors):
        archive[day, kind].append(json.loads(body)['payload'])
    while first <= last:
        day = first.isoformat()
        cfg = rules.config_at(j.configs, day)
        if cfg:
            results = []
            for slot in cfg['slots']:
                key = day, slot['id']
                results.append(_compute(j, day, cfg, slot, events.get(key, ()), decisions.get(key)))
            for session in results:
                for candidate in session['candidates']:
                    if candidate['valid'] and candidate != session['selected']:
                        owner = owners.get(candidate['msesSeq'])
                        candidate['in_use'] = bool(owner and owner != (day, session['slot']))
            rows = [daily(j, day, cfg, m, results, intakes, heads) for m in cfg['mappings']]
            received, slots = _archive_marks(j, day, cfg, archive) if archive else (False, ())
            if received:
                # Архив пришёл: «сводка не получена» было бы неправдой. Состояние и зачёт не меняются.
                for row in rows:
                    waiting = [s for s in row['sessions'] if s['slot'] in slots and s['reason'] == 'waiting_mses']
                    for session in waiting:
                        session['reason'] = 'archive_only'
                    # Строку с принятым молоком и без ожиданий архив не меняет вовсе.
                    if waiting or row['kg'] is None:
                        row['archiveReceived'] = True
            result['days'].extend(rows)
        first += dt.timedelta(days=1)
    return result


def history(j, day, name):
    rules.parse_date(day)
    cfg = rules.config_at(j.configs, day)
    slot = rules.slot_by_id(cfg, name)
    result = compute(j, day, slot)
    log = j.con.execute('''SELECT * FROM dp_log WHERE (day=? AND (slot=? OR slot IS NULL))
                           OR day IS NULL ORDER BY id''', (day, name))
    entries = [dict(rev=r['rev'], at=r['at'], kind=r['kind'], **json.loads(r['body'])) for r in log]
    global_events = [json.loads(row[0]) for row in j.con.execute('''
        SELECT body FROM dp_event e WHERE json_extract(body, '$.type') NOT IN (?, ?)
        AND NOT EXISTS(SELECT 1 FROM dp_link l WHERE l.seq=e.seq) ORDER BY seq''', rules.ARCHIVE)]
    return dict(j.identity(), events=sorted(result['events'] + global_events, key=lambda e: e['seq']),
                decisions=[x for x in entries if x['kind'] == 'resolve'],
                history=entries)


def _archive_rows(j, day, kind):
    mass = 'total' if kind == 'archive_mses' else 'mass'
    rows = j.con.execute('''SELECT e.seq, e.body FROM dp_archive a JOIN dp_event e ON e.seq=a.seq
                           WHERE a.kind=? AND a.day=? ORDER BY a.seq''', (kind, day))
    for seq, body in rows:
        p = json.loads(body)['payload']
        yield dict(p, seq=seq, kg=rules.grams(p[mass], p['unit']) / 1000)


def _archive_close_issues(j, row):
    start, end, checked = (row[k] for k in ('start', 'end', 'checked'))
    issues = []
    if not start or not end:
        issues.append('incomplete_time')
    elif start >= end:
        issues.append('invalid_time_order')
    if end and checked < end:
        issues.append('check_before_end')
    if checked[:10] > (end[:10] if end else row['date']):
        issues.append('late_check')
    if start and end and start < end:
        first = rules.instant(start, j.cfg)
        day = rules.farm_day(first, j.cfg)
        plan = rules.config_at(j.configs, day)
        if plan is None:
            issues.append('outside_calendar')
        else:
            if row['schedule'] != plan['schedule']:
                issues.append('invalid_mses')
            last = rules.instant(end, j.cfg)
            windows = [rules.window(day, plan, slot) for slot in plan['slots']]
            window = next((right for left, right in windows if left <= first < last <= right), None)
            if window is None:
                issues.append('outside_window')
            elif ('late_check' not in issues and
                  rules.instant(checked, j.cfg) > window + dt.timedelta(minutes=plan['graceMinutes'])):
                issues.append('late_check')
    return issues


_ARCHIVE_TOTAL_BLOCKERS = ('conflicting_closure', 'conflicting_interval')


def _archive_bounds(j, row):
    start, end = row.get('start'), row.get('end')
    if not start or not end:
        return None
    if j.cfg:
        first, last = rules.instant(start, j.cfg), rules.instant(end, j.cfg)
    else:
        first, last = start, end
    return (first, last) if first < last else None


def _archive_sessions(j, day):
    # Дата сводки берётся по началу: один интервал может прийти с 23:59 и с 00:00 следующей даты.
    # Споры ищем вместе с соседними датами, а возвращаем и суммируем только строки выбранной.
    date = rules.parse_date(day)
    near = [(date + dt.timedelta(days=n)).isoformat() for n in (-1, 0, 1)]
    sessions = sorted((r for d in near for r in _archive_rows(j, d, 'archive_mses')),
                      key=lambda r: (r['checked'], r['seq']))
    closures = Counter((r['checked'], r['schedule']) for r in sessions)
    bounds = [_archive_bounds(j, row) for row in sessions]
    conflicting_intervals = set()
    for i, first in enumerate(bounds):
        if not first:
            continue
        row_a = sessions[i]
        for k in range(i + 1, len(sessions)):
            second = bounds[k]
            if not second:
                continue
            row_b = sessions[k]
            if (row_a['schedule'] == row_b['schedule'] and row_a['session'] == row_b['session']
                    and row_a['checked'] != row_b['checked']
                    and first[0] < second[1] and second[0] < first[1]):
                conflicting_intervals.add(i)
                conflicting_intervals.add(k)
    selected = []
    for i, row in enumerate(sessions):
        if row['date'] != day:
            continue
        issues = _archive_close_issues(j, row)
        if closures[row['checked'], row['schedule']] > 1:
            issues.append('conflicting_closure')
        if i in conflicting_intervals:
            issues.append('conflicting_interval')
        # Вторая сторона спора может лежать в соседней дате: показываем её вместе с этой строкой.
        others = [{k: r.get(k) for k in ('date', 'start', 'end', 'endClock', 'checked', 'kg')}
                  for n, r in enumerate(sessions) if r['date'] != day and (
                      (r['checked'], r['schedule']) == (row['checked'], row['schedule'])
                      or (bounds[i] and bounds[n] and (r['schedule'], r['session']) == (row['schedule'], row['session'])
                          and bounds[i][0] < bounds[n][1] and bounds[n][0] < bounds[i][1]))]
        if others:
            row['conflictsWith'] = others
        row.update(status='disputed' if issues else 'archive_only', issues=issues)
        selected.append(row)
    return selected


def _archive_groups(j, day, sessions):
    # MSes датируется началом, строка группы — окончанием. При проверке
    # уникальности у обоих дней должен быть один и тот же набор кандидатов.
    date = rules.parse_date(day)
    tomorrow = (date + dt.timedelta(days=1)).isoformat()
    yesterday = (date - dt.timedelta(days=1)).isoformat()
    groups = sorted((r for d in (day, tomorrow) for r in _archive_rows(j, d, 'archive_group')),
                    key=lambda r: (r['first'] or '', r['last'] or '', r['group'], r['seq']))
    if not groups:
        return None
    unmatched, windows = [], {}
    by_day = {day: sessions, yesterday: list(_archive_rows(j, yesterday, 'archive_mses')),
              tomorrow: list(_archive_rows(j, tomorrow, 'archive_mses'))}
    for row in groups:
        first, last = row['first'], row['last']
        if not first or not last or first > last:
            if row['date'] == day:
                unmatched.append(dict(row, reason='group_time_unknown'))
            continue
        candidates = (yesterday, day) if row['date'] == day else (day, tomorrow)
        matches = [s for d in candidates for s in by_day[d] if s['start'] and s['end'] and s['start'] < s['end']
                   and (d == row['date'] or s['end'][:10] == last[:10] == row['date'])
                   and s['start'] <= first <= last <= s['end']]
        if len(matches) != 1:
            if row['date'] == day:
                unmatched.append(dict(row, reason='group_time_ambiguous' if matches else 'group_time_unmatched'))
            continue
        session = matches[0]
        windows.setdefault(session['seq'], []).append(row)
    results = []
    for s in sessions:
        rows = windows.get(s['seq'])
        if not rows:
            continue
        grams = sum(rules.grams(r['mass'], r['unit']) for r in rows)
        if len({r['group'] for r in rows}) != len(rows):
            observation, total = 'conflicting_groups', None
        elif any(r['count'] < 0 for r in rows):
            observation, total = 'negative_count', None
        else:
            equal = grams == rules.grams(s['total'], s['unit'])
            observation, total = ('mass_matches' if equal else 'mass_differs'), grams / 1000
        results.append(dict(sessionSeq=s['seq'], checked=s['checked'], start=s['start'], end=s['end'],
                            endClock=s.get('endClock'), sessionKg=s['kg'], sessionCount=s.get('numMkTotal'),
                            rows=rows, totalKg=total, observation=observation))
    if results or unmatched:
        return dict(date=day, windows=results, unmatched=unmatched)


def _archive_delivery(j):
    rt = j.rt
    issues = []
    if rt['highSeq'] > rt['contiguousSeq']:
        issues.append('sequence_gap')
    run = runs.latest(j)
    if run:
        if run['status'] in runs.ACTIVE:
            issues.append('delivery_in_progress')
        elif 'queueHighSeq' in run:
            boundary = run['queueHighSeq']
            if type(boundary) is not int or not 0 <= boundary <= rt['contiguousSeq']:
                issues.append('delivery_incomplete')
        elif (run.get('reasonCode') == 'delivery_incomplete'
              or (run['status'] == 'done' and (run.get('newEvents') or 0) > (run.get('delivered') or 0))):
            issues.append('delivery_incomplete')
    if rt['paused']:
        issues.append('paused')
    return issues


def archive_history(j, day):
    rules.parse_date(day)
    sessions = _archive_sessions(j, day)
    blocked = any(code in s['issues'] for s in sessions for code in _ARCHIVE_TOTAL_BLOCKERS)
    total = sum(rules.grams(r['total'], r['unit']) for r in sessions) / 1000 if sessions and not blocked else None
    delivery_issues = _archive_delivery(j)
    last = j.con.execute("SELECT MAX(day) FROM dp_archive WHERE kind='archive_group'").fetchone()[0]
    return dict(j.identity(), date=day, sessions=sessions, totalKg=total,
                deliveryIncomplete=bool(delivery_issues), deliveryIssues=delivery_issues,
                highSeq=j.rt['highSeq'], contiguousSeq=j.rt['contiguousSeq'],
                groups=_archive_groups(j, day, sessions),
                latestGroups=_archive_groups(j, last, _archive_sessions(j, last)) if last and last != day else None)
