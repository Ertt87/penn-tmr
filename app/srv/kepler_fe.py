"""Вес раздачи для FE на листе DairyPlan по правилам Core.intakeFixed."""
from collections import defaultdict
from dataclasses import dataclass
from datetime import date
import math
import re
from statistics import median

from srv.kepler_names import ambiguous_groups, is_warehouse_name as _is_warehouse_name, local_group
from srv.merge import name_key
from srv.validator import _is_num


_EPS = 1e-6
_PAST_DAYS = 14
_MIN_DAYS = 4
_REASONS = {
    'unknown': 'Вес раздачи группы по Kepler неизвестен',
    'part': 'Раздача группы по Kepler загружена не полностью',
    'est': 'Вес раздачи группы оценочный',
    'mixed': 'Часть раздачи группы оценочная даже после поправки по загрузке',
    'plan': 'Для поправки по загрузке нет плана по всем получателям замеса',
    'incomplete': 'Сводка Kepler по группе неполная или неоднозначная',
}


def _round_positive(value):
    return math.floor(value + 0.5)


def _mixer_limit(name, settings):
    aliases = {name_key(k): v for k, v in (settings.get('mixerAliases') or {}).items() if v}

    def local(value):
        parts = (aliases.get(name_key(part), part.strip()) for part in value.split(','))
        return ', '.join(filter(None, parts))

    specs = settings.get('mixerSpecs') or {}
    mixer = local(name or '') or 'Миксер'
    for label in (mixer, local(mixer)):
        spec = specs.get(label)
        maximum = spec.get('maxKg') if isinstance(spec, dict) else None
        volume = spec.get('volumeM3') if isinstance(spec, dict) else spec
        max_kg = _round_positive(maximum) if _is_num(maximum) and 0 < maximum <= 100000 else 0
        if not max_kg and _is_num(volume) and 0 < volume <= 200:
            max_kg = _round_positive(_round_positive(volume * 10) / 10 * 360)
        if max_kg:
            return _round_positive(max_kg * 105) / 100
    return 20000


def _minutes(clock):
    stamp = re.fullmatch(r'([0-9]{1,2}):([0-9]{2})', (clock or '').strip())
    if stamp:
        hour, minute = map(int, stamp.groups())
        if hour < 24 and minute < 60:
            return hour * 60 + minute
    return None


def _batch_kind(load, unloaded, limit):
    if load <= 0:
        return 'ok'
    if load > limit:
        return 'unknown'
    if unloaded > limit or unloaded * 2 < load or unloaded * 10 > load * 12:
        return 'load'
    return 'check' if unloaded * 10 <= load * 8 else 'ok'


@dataclass
class _Feed:
    count: int = 0
    plan: float = 0
    kepler: float = 0
    kg: float = 0
    suspect: bool = False
    unknown: bool = False
    by_load: bool = False
    estimated: bool = False
    unverified_split: bool = False
    manual: bool = False

    def add(self, kind, deliveries, load, total_plan, single, planned):
        plan = sum(d.get('planKg') or 0 for d in deliveries)
        raw = sum(d.get('effKg') or 0 for d in deliveries)
        self.count += 1
        self.plan += plan
        self.kepler += raw
        self.suspect |= kind != 'ok'
        if kind == 'load' and plan > 0:
            corrected = load * (1 if single else plan / total_plan)
            if abs(corrected - plan) * 5 <= plan + _EPS:
                self.kg += corrected
                self.by_load = True
                # Доля группы недоказуема, если часть получателей отсутствует в плане.
                self.unverified_split |= not planned
                return
        if kind in ('load', 'unknown'):
            self.unknown = True
        else:
            self.kg += raw
            self.estimated |= raw <= 0 or any(d.get('est') for d in deliveries)

    def apply_manual(self, row):
        fed = row.get('fed')
        if not (_is_num(fed) and fed > 0):
            return
        if self.plan > 0 and not (self.plan * 3 - _EPS <= fed * 5 <= self.plan * 7 + _EPS):
            return
        explicit = bool(row.get('fedManual')) and not bool(row.get('fedEstimated'))
        if (explicit and (self.suspect or self.estimated)) or (
                self.suspect and abs(fed - self.kepler) * 50 > self.kepler + _EPS):
            self.kg = fed
            self.manual = True
            self.unknown = False


def _day_feeds(day, settings, limits):
    feeds = defaultdict(_Feed)
    last = None
    for batch in day.get('batches') or []:
        deliveries = batch.get('grps') or []
        by_group = defaultdict(list)
        for item in deliveries:
            group = local_group(item, settings)
            if group:
                by_group[group].append(item)
        if not by_group:
            continue
        at = _minutes(batch.get('t1'))
        if at is None:
            at = min((t for item in deliveries if (t := _minutes(item.get('t'))) is not None), default=None)
        if at is not None:
            last = at if last is None else max(last, at)
        mixer = batch.get('mx')
        if mixer not in limits:
            limits[mixer] = _mixer_limit(mixer, settings)
        load = batch.get('loadKg') or 0
        unloaded = batch.get('unlKg')
        kind = _batch_kind(load, unloaded if _is_num(unloaded) else batch.get('effUnlKg') or 0, limits[mixer])
        plans = [item.get('planKg') or 0 for item in deliveries]
        for group, items in by_group.items():
            feeds[group].add(kind, items, load, sum(plans), len(deliveries) == 1, all(plans))
    return feeds, last


def delivery_weights(kepler_days, intakes, settings, today):
    """Раздача по (дата, группа): (кг поправки или None, причина пропуска FE или None)."""
    by_date = defaultdict(list)
    for day in kepler_days:
        by_date[day['date']].append(day)

    # Получатель подходит нескольким группам: их FE не подтверждён, пока вес не подтвердили вручную.
    ambiguous = set()
    for iso, days in by_date.items():
        for day in days:
            deliveries = [g for batch in day.get('batches') or [] for g in batch.get('grps') or []]
            for item in [*(day.get('groups') or []), *deliveries]:
                ambiguous.update((iso, group) for group in ambiguous_groups(item, settings))

    results = {}
    history = []
    limits = {}
    for iso, days in sorted(by_date.items()):
        if len(days) != 1 or days[0].get('incomplete'):
            for day in days:
                deliveries = [g for batch in day.get('batches') or [] for g in batch.get('grps') or []]
                for item in [*(day.get('groups') or []), *deliveries]:
                    group = local_group(item, settings)
                    if group:
                        results[iso, group] = None, _REASONS['incomplete']
            continue
        feeds, last = _day_feeds(days[0], settings, limits)
        for item in days[0].get('groups') or []:
            group = local_group(item, settings)
            if group and group not in feeds:
                results[iso, group] = None, _REASONS['incomplete']
        if not feeds:
            continue
        ordinal = date.fromisoformat(iso).toordinal()
        history = [h for h in history if h[0] >= ordinal - _PAST_DAYS]
        past_times = [at for _, at, _ in history if at is not None]
        # Как в Core: сравниваем время последнего замеса с полными днями, число раздач — по группе.
        short_day = (last is not None and iso < today and len(past_times) >= _MIN_DAYS and
                     median(past_times) - last >= 120)
        for group, feed in feeds.items():
            row = intakes.get((iso, group)) or {}
            feed.apply_manual(row)
            if feed.unknown:
                results[iso, group] = None, _REASONS['unknown']
                continue
            if not feed.manual and (iso == today or short_day):
                schedule = (settings.get('feedingSchedule') or {}).get(group)
                usual = sum(1 for t in schedule if isinstance(t, str) and
                            re.fullmatch(r'(?:[01][0-9]|2[0-3]):[0-5][0-9]', t)) if isinstance(schedule, list) else 0
                if not usual:
                    counts = [counts[group] for _, _, counts in history if group in counts]
                    usual = _round_positive(median(counts)) if len(counts) >= _MIN_DAYS else 0
                fed = row.get('fed')
                if feed.count < usual and not (_is_num(fed) and fed > feed.kepler * 1.02 + _EPS):
                    results[iso, group] = None, _REASONS['part']
                    continue
            if feed.manual and not row.get('fedEstimated'):
                results[iso, group] = feed.kg, None
            elif feed.manual:
                results[iso, group] = None, _REASONS['est']
            elif feed.unverified_split:
                results[iso, group] = None, _REASONS['plan']
            elif feed.estimated:
                # Коррекция одного замеса не подтверждает вес остальных раздач группы.
                results[iso, group] = None, _REASONS['mixed' if feed.by_load else 'est']
            elif feed.by_load:
                results[iso, group] = feed.kg, None
        if not short_day:
            history.append((ordinal, last if iso < today else None, {g: f.count for g, f in feeds.items()}))
    for key in ambiguous:
        row = intakes.get(key) or {}
        if not (row.get('fedManual') and not row.get('fedEstimated')):
            results[key] = None, _REASONS['incomplete']
    return results
