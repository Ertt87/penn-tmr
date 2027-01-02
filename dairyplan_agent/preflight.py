"""Автономная проверка сохранённых файлов Data only из DPList."""

from __future__ import annotations

import argparse
import hashlib
import json
from dataclasses import asdict
from datetime import date, datetime, time, timedelta
from decimal import Decimal, InvalidOperation
from pathlib import Path

from .reports import ReportFormat, ReportReadError, assess_release, parse_combined, parse_snapshot, read_chunk


_DATES = {"iso": "%Y-%m-%d", "compact": "%Y%m%d", "dmy-dot": "%d.%m.%Y",
          "dmy-slash": "%d/%m/%Y", "mdy-slash": "%m/%d/%Y"}
_COPY_LIMIT = 16 * 1024 * 1024
_COPY_LINE_LIMIT = 100000


class _Parser(argparse.ArgumentParser):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, add_help=False, **kwargs)
        self.add_argument("-h", "--help", action="help", help="показать справку и выйти")

    def format_help(self):
        return (super().format_help().replace("usage:", "Использование:", 1)
                .replace("\npositional arguments:\n", "\nАргументы:\n")
                .replace("\noptions:\n", "\nПараметры:\n")
                .replace("\noptional arguments:\n", "\nПараметры:\n"))

    def error(self, message):
        self.exit(2, "Неверные параметры предварительной проверки. Справка доступна через --help.\n")


def _read_copy(path):
    chunk = read_chunk(path)
    initial = chunk.stamp
    if initial.size > _COPY_LIMIT:
        raise ReportReadError("copy_limit", f"Копия {str(path)!r} больше 16 МиБ")
    parts = [chunk.data]
    while chunk.end < initial.size:
        chunk = read_chunk(path, chunk.end, previous=chunk.stamp, anchor=chunk.anchor)
        if chunk.stamp != initial:
            raise ReportReadError("copy_changed", f"Копия {str(path)!r} меняется во время проверки")
        parts.append(chunk.data)
    raw = b"".join(parts)
    if raw.count(b"\n") > _COPY_LINE_LIMIT:
        raise ReportReadError("copy_limit", f"В копии {str(path)!r} больше 100 000 строк TSV")
    return raw


def _snapshot(path, kind, fmt, completed):
    return parse_snapshot(_read_copy(path), kind, fmt=fmt, completed=completed)


def _fragment(part):
    return {
        "kind": part.kind, "start": part.start, "end": part.end, "complete": part.complete,
        "valid": part.valid, "sha256": hashlib.sha256(part.raw).hexdigest(), "report_at": part.report_at,
        "declared_counts": part.declared_counts, "observed_counts": part.observed_counts,
        "groups": [asdict(row) for row in part.groups], "sessions": [asdict(row) for row in part.sessions],
        "sections": [{"tag": item.tag, "start": item.start, "end": item.end} for item in part.sections],
        "issues": [asdict(issue) for issue in part.issues],
        "skipped_sessions": [{"start": row.start, "end": row.end, "date": row.start_date,
                              "missing": [key for key, value in (("MSes_StartTime", row.start_time),
                                          ("MSes_EndTime", row.end_time)) if value is None]}
                             for row in part.skipped_sessions],
    }


def _combined(data, fmt):
    parsed = parse_combined(data, fmt=fmt, final=True)
    return parsed.fragments, bool(parsed.fragments) and all(part.valid for part in parsed.fragments)


def _check_combined(args, fmt):
    fragments, valid = _combined(_read_copy(args.path), fmt)
    return {
        "valid": valid,
        "message": ("Границы и формат кадров читаются" if valid else
                    "Есть обрыв, ошибка формата или отсутствуют кадры"),
        "fragments": [_fragment(part) for part in fragments],
    }, 0 if valid else 1


def _check_separate(args, fmt):
    parts, errors = {}, {}
    for kind in ("groups", "sessions"):
        path = getattr(args, kind)
        if path:
            try:
                parts[kind] = _snapshot(path, kind, fmt, args.snapshots)
            except ReportReadError as exc:
                errors[kind] = {"code": exc.code, "message": str(exc)}
    if not parts and not errors:
        raise ValueError("Передайте хотя бы один путь через --groups или --sessions")
    valid = bool(parts) and not errors and all(
        all(issue.code == "snapshot_unconfirmed" for issue in part.issues) for part in parts.values())
    if args.snapshots:
        valid = valid and len(parts) == 2 and all(part.valid for part in parts.values())
    baseline = assessment = None
    if args.baseline:
        try:
            baseline = _snapshot(args.baseline, "sessions", fmt, True)
        except ReportReadError as exc:
            errors["baseline"] = {"code": exc.code, "message": str(exc)}
        assessed = assess_release(parts.get("groups"), parts.get("sessions"),
                                  previous_sessions=baseline.sessions if baseline and baseline.trusted else None,
                                  **_settings(args))
        assessment = asdict(assessed)
        valid = valid and assessed.status == "candidate"
    return {
        "valid": valid,
        "message": ("Проверены форматы раздельных снимков" if args.snapshots else
                    "Выполнена диагностика раздельных таблиц с неизвестными границами"),
        "snapshots": args.snapshots, "files": {kind: _fragment(part) for kind, part in parts.items()},
        "baseline": _fragment(baseline) if baseline else None, "assessment": assessment, "read_errors": errors,
    }, 2 if errors else (0 if valid else 1)


def _window(spec):
    if spec is None:
        return None
    try:
        return tuple(datetime.fromisoformat(bound) for bound in spec)
    except ValueError as exc:
        raise ValueError("Границы окна указываются в формате ГГГГ-ММ-ДДTЧЧ:ММ:СС") from exc


def _decimal(value):
    try:
        return Decimal(value)
    except InvalidOperation as exc:
        raise ValueError("Допуск и масса вне охвата указываются десятичными числами в кг через точку") from exc


def _minutes(value):
    if value is None:
        return None
    if not 1 <= value < 1440:
        raise ValueError("Предел длительности или задержки задаётся целым числом от 1 до 1439 минут")
    return timedelta(minutes=value)


def _settings(args, name=None):
    prefix = f"{name}_" if name else ""
    schedule = getattr(args, prefix + "schedule")
    return {
        "expected_groups": getattr(args, prefix + "expected_groups") or args.expected_groups,
        "schedule": schedule if schedule is not None else args.schedule,
        "expected_window": _window(getattr(args, prefix + "window")),
        "max_duration": _minutes(args.max_duration_min),
        "max_check_delay": _minutes(args.max_check_delay_min),
        "tolerance_kg": _decimal(args.tolerance_kg) if args.tolerance_kg is not None else None,
        "outside_kg": _decimal(getattr(args, prefix + "outside_kg")),
        "allow_midnight": args.allow_midnight, "allow_zero": args.allow_zero,
        "group_date_basis": args.group_date_basis,
    }


def _same_rows(left, right):
    return {row.values for row in left} == {row.values for row in right}


def _compare_release(frame, groups, sessions, previous, settings):
    assessed_split = assess_release(groups, sessions, previous_sessions=previous, **settings)
    assessed_frame = assess_release(frame, previous_sessions=previous, **settings) if frame else None
    matched = bool(frame and frame.trusted and groups.trusted and sessions.trusted
                   and _same_rows(frame.groups, groups.groups) and _same_rows(frame.sessions, sessions.sessions))
    return {
        "matched": matched,
        "combined": _fragment(frame) if frame else None,
        "separate": {"groups": _fragment(groups), "sessions": _fragment(sessions)},
        "assessment_combined": asdict(assessed_frame) if assessed_frame else None,
        "assessment_separate": asdict(assessed_split),
    }


def _check_compare(args, fmt):
    first, second = _read_copy(args.first), _read_copy(args.second)
    first_parts, first_valid = _combined(first, fmt)
    second_parts, second_valid = _combined(second, fmt)
    baseline = _snapshot(args.baseline, "sessions", fmt, True)
    groups_a = _snapshot(args.first_groups, "groups", fmt, True)
    sessions_a = _snapshot(args.first_sessions, "sessions", fmt, True)
    groups_b = _snapshot(args.second_groups, "groups", fmt, True)
    sessions_b = _snapshot(args.second_sessions, "sessions", fmt, True)
    prefix = bool(first) and second.startswith(first)
    frame_a = first_parts[0] if len(first_parts) == 1 else None
    frame_b = second_parts[1] if prefix and len(second_parts) == 2 and second_parts[1].start == len(first) else None
    previous = baseline.sessions if baseline.trusted else None
    release_a = _compare_release(frame_a, groups_a, sessions_a, previous, _settings(args, "first"))
    if previous is not None and sessions_a.trusted:
        previous = previous + sessions_a.sessions
    else:
        previous = None
    release_b = _compare_release(frame_b, groups_b, sessions_b, previous, _settings(args, "second"))
    format_matched = (first_valid and second_valid and prefix and release_a["matched"] and release_b["matched"])
    candidates = all(release["assessment_separate"]["status"] == "candidate" and
                     release["assessment_combined"] and release["assessment_combined"]["status"] == "candidate"
                     for release in (release_a, release_b))
    return {
        "valid": bool(format_matched and candidates and baseline.valid),
        "format_matched": bool(format_matched), "prefix_matches": prefix,
        "baseline": _fragment(baseline), "first": release_a, "second": release_b,
        "combined_fragments_first": [_fragment(part) for part in first_parts],
        "combined_fragments_second": [_fragment(part) for part in second_parts],
        "message": ("Сравнены два выпуска. Принадлежность групп и происхождение штатного события "
                    "сверяются по стендовому журналу"),
    }, 0 if format_matched and candidates and baseline.valid else 1


def _json_value(value):
    if isinstance(value, (datetime, date, time)):
        return value.isoformat()
    if isinstance(value, Decimal):
        return str(value)
    raise TypeError(f"Не поддерживается тип JSON {type(value).__name__}")


def _format_options(parser):
    parser.add_argument("--encoding", choices=("utf-8", "cp1251", "cp1252"), default="utf-8", help="кодировка TSV")
    parser.add_argument("--date-format", choices=tuple(_DATES), default="iso", help="порядок даты с годом")
    parser.add_argument("--minutes-only", action="store_true", help="время в формате ЧЧ:ММ")
    parser.add_argument("--decimal-mark", choices=(".", ","), default=".", help="десятичный разделитель TSV")


def _policy_options(parser):
    parser.add_argument("--expected-groups", nargs="+", type=int, help="ожидаемые номера групп")
    parser.add_argument("--schedule", type=int, help="номер расписания")
    parser.add_argument("--max-duration-min", type=int, help="предел длительности сеанса в минутах")
    parser.add_argument("--max-check-delay-min", type=int, help="предел задержки проверки в минутах")
    parser.add_argument("--tolerance-kg", help="допуск остатка в кг")
    parser.add_argument("--allow-midnight", action="store_true", help="разрешить восстановление даты конца")
    parser.add_argument("--allow-zero", action="store_true", help="разрешить явный атрибутированный ноль")
    parser.add_argument("--group-date-basis", choices=("start", "end"), default="end",
                        help="к началу или концу доения группы относится GroupLastDate")


def _parser():
    parser = _Parser(description="Проверка сохранённых файлов DPList в формате Data only")
    sub = parser.add_subparsers(dest="mode", title="Режимы работы", metavar="РЕЖИМ", required=True)
    combined = sub.add_parser("combined", help="границы и формат комбинированного файла")
    _format_options(combined)
    combined.add_argument("path", type=Path, help="путь к копии комбинированного TSV")
    combined.set_defaults(check=_check_combined)
    separate = sub.add_parser("separate", help="раздельные таблицы или законченные снимки")
    _format_options(separate)
    separate.add_argument("--groups", type=Path, help="путь к табличному выводу Groups.rfa")
    separate.add_argument("--sessions", type=Path, help="путь к табличному выводу MSes.rfa")
    separate.add_argument("--snapshots", action="store_true", help="оператор подтвердил завершение обоих снимков")
    separate.add_argument("--baseline", type=Path, help="подтверждённая копия MSes до этого закрытия")
    separate.add_argument("--window", nargs=2, metavar=("НАЧАЛО", "КОНЕЦ"), help="локальное окно плановой дойки в ISO")
    separate.add_argument("--outside-kg", default="0", help="масса вне охвата в кг")
    _policy_options(separate)
    separate.set_defaults(check=_check_separate)
    compare = sub.add_parser("compare", help="сравнение двух последовательных закрытий с раздельными снимками")
    _format_options(compare)
    compare.add_argument("--first", required=True, type=Path, help="копия Combined после первого закрытия")
    compare.add_argument("--second", required=True, type=Path, help="копия того же файла после второго закрытия")
    compare.add_argument("--baseline", required=True, type=Path, help="копия MSes до первого закрытия")
    _policy_options(compare)
    for name, label in (("first", "первого"), ("second", "второго")):
        compare.add_argument(f"--{name}-groups", required=True, type=Path,
                             help=f"раздельный снимок групп {label} закрытия")
        compare.add_argument(f"--{name}-sessions", required=True, type=Path,
                             help=f"раздельный снимок MSes {label} закрытия")
        compare.add_argument(f"--{name}-window", nargs=2, metavar=("НАЧАЛО", "КОНЕЦ"),
                             help=f"локальное окно {label} планового интервала в ISO")
        compare.add_argument(f"--{name}-expected-groups", nargs="+", type=int,
                             help=f"номера групп {label} закрытия")
        compare.add_argument(f"--{name}-schedule", type=int, help=f"номер расписания {label} закрытия")
        compare.add_argument(f"--{name}-outside-kg", default="0", help=f"масса вне охвата {label} закрытия в кг")
    compare.set_defaults(check=_check_compare)
    return parser


def main(argv=None):
    args = _parser().parse_args(argv)
    fmt = ReportFormat(args.encoding, _DATES[args.date_format], "%H:%M" if args.minutes_only else "%H:%M:%S",
                       args.decimal_mark)
    try:
        result, code = args.check(args, fmt)
    except (ReportReadError, ValueError, OverflowError) as exc:
        result = {"valid": False, "code": getattr(exc, "code", "invalid_options"), "message": str(exc)}
        code = 2
    print(json.dumps(result, ensure_ascii=False, default=_json_value, indent=2))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
