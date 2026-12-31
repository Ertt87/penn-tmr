"""Группа Kepler → группа ведомости: те же правила, что в static/core.js."""
import re


_WAREHOUSE_RE = re.compile(r'склад|(?:^|[\s.,()\-–_/·])(?:зерно|комбикорм|шрот|премикс)(?:$|[\s.,()\-–_/·])', re.I)


def is_warehouse_name(name):
    return bool(name and _WAREHOUSE_RE.search(str(name)))


def _group_key(name):
    parts = re.split(r'[\s.,()\-–_/·]+', str(name or '').lower().replace('ё', 'е').replace('группа', 'гр'))
    return sorted(filter(None, parts))


def _candidates(name, groups):
    """Точное имя без учёта регистра, иначе все группы с тем же набором слов."""
    wanted = str(name or '').strip()
    if not wanted:
        return []
    for group in groups or []:
        if str(group or '').strip().lower() == wanted.lower():
            return [group]
    key = _group_key(wanted)
    return [group for group in groups or [] if key and _group_key(group) == key]


def match_group(name, groups):
    hits = _candidates(name, groups)
    return hits[0] if len(hits) == 1 else ''


def _rule(gid, settings):
    rule = (settings.get('keplerGroups') or {}).get(gid)
    return rule if isinstance(rule, dict) else None


def summary_group(gid, name, settings):
    """Группа для новой сводки. '' — отключена, склад без правила или имя не распознано у правила без группы."""
    rule = _rule(gid, settings)
    if rule is not None:
        if rule.get('enabled') is False:
            return ''
        return str(rule.get('localGroup') or '').strip() or match_group(name, settings.get('groups'))
    if is_warehouse_name(name):
        return ''
    return match_group(name, settings.get('groups')) or str(name or '').strip()


def _stored(delivery, settings):
    rule = _rule(str(delivery.get('gid') or '').strip(), settings)
    kn = str(delivery.get('kn') or '').strip()
    g = str(delivery.get('g') or '').strip()
    return rule, kn, g


def local_group(delivery, settings):
    """Группа получателя из сохранённой сводки. '' — склад или отключённая группа."""
    rule, kn, g = _stored(delivery, settings)
    if rule is not None:
        if rule.get('enabled') is False:
            return ''
        local = str(rule.get('localGroup') or '').strip()
        if local:
            return local
    group = g or kn
    if any(is_warehouse_name(n) for n in (kn, (rule or {}).get('name'), group)):
        return match_group(kn, settings.get('groups')) if rule is not None else ''
    if g and kn and g != kn:
        return g  # имя распознали ещё при сборке сводки
    return match_group(group, settings.get('groups')) or group


def ambiguous_groups(delivery, settings):
    """Группы, между которыми нельзя выбрать получателя без явной привязки."""
    rule, kn, g = _stored(delivery, settings)
    if rule is not None and (rule.get('enabled') is False or str(rule.get('localGroup') or '').strip()):
        return []
    name = kn or g
    if (g and kn and g != kn) or (rule is None and is_warehouse_name(name)):
        return []
    hits = _candidates(name, settings.get('groups'))
    return hits if len(hits) > 1 else []
