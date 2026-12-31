"""Изолированные проверки синтетических выгрузок DPList."""

import os
import tempfile
import unittest
from datetime import datetime, timedelta
from decimal import Decimal
from pathlib import Path

from dairyplan_agent.reports import (
    MAX_FRAME_BYTES, MAX_FRAME_LINES, MAX_LINE_BYTES, ReportFormat, ReportReadError, _open_shared,
    assess_release, parse_combined, parse_snapshot, read_chunk,
)


FIXTURES = Path(__file__).with_name("fixtures")


def fixture(name):
    return (FIXTURES / (name + ".tsv")).read_bytes()


def release(data):
    return parse_combined(data, final=True).fragments[0]


def baseline():
    return parse_snapshot(fixture("sessions-baseline"), "sessions", completed=True).sessions


def policy(**changes):
    settings = dict(expected_groups={1, 2}, schedule=1,
                    expected_window=(datetime(2026, 12, 27, 4, 50), datetime(2026, 12, 27, 6, 35)),
                    max_duration=timedelta(hours=3), max_check_delay=timedelta(minutes=15),
                    tolerance_kg=Decimal("0"))
    return dict(settings, **changes)


def codes(item):
    return {issue.code for issue in item.issues}


class CombinedTest(unittest.TestCase):
    def test_padded_compact_frame_preserves_columns_ranges_and_counts(self):
        fmt = ReportFormat(date_format="%Y%m%d", time_format="%H:%M", decimal_mark=",")
        frame = (b" BEGIN \t 20320229   \t 13:03    \r\n"
                 b" G\t   7\t          0,00\t     0\t            \t          \t          \t Kg\r\n"
                 b" S\t 20320229   \t 13:00    \t 20320229   \t 12:01    \t 12:34    \t"
                 b"       1\t       2\t         21,56\t       4\t       0\t Kg\r\n"
                 b" ROWS\t         1\t         1\r\n $ \r\n")
        part, = parse_combined(frame, offset=123, fmt=fmt).fragments
        self.assertTrue(part.valid)
        self.assertEqual(part.report_at, datetime(2032, 2, 29, 13, 3))
        self.assertEqual(part.declared_counts, (1, 1))
        self.assertIsNone(part.groups[0].date)
        self.assertEqual(part.sessions[0].total_milk, Decimal("21.56"))
        self.assertEqual(part.raw, frame)
        for section in part.sections:
            self.assertEqual(section.raw, frame[section.start - 123:section.end - 123])
        self.assertIsNotNone(parse_combined(frame[:-1], fmt=fmt).pending)
        for old, new in ((b" $ ", b" $\t"), (b" ROWS", b" ROW"), (b"         1", b"         2"),
                         (b" G\t", b"\t G\t"), (b"20320229", b"2032022"), (b"20320229", b"20310229"),
                         (b"21,56", b"21.56"), (b"21,56", b"2.021,56"), (b"21,56", b"2 021,56")):
            with self.subTest(new=new):
                result = parse_combined(frame.replace(old, new), fmt=fmt, final=True)
                self.assertFalse(any(part.valid for part in result.fragments))

    def test_two_releases_and_exact_archival_ranges(self):
        a, both = fixture("combined-a"), fixture("combined-ab")
        result = parse_combined(both, offset=700)
        self.assertIsNone(result.pending)
        self.assertEqual(result.consumed_end, 700 + len(both))
        self.assertEqual([(700, 700 + len(a)), (700 + len(a), 700 + len(both))],
                         [(part.start, part.end) for part in result.fragments])
        self.assertEqual([2, 3], [part.declared_counts[1] for part in result.fragments])
        for part in result.fragments:
            self.assertTrue(part.valid)
            self.assertEqual(part.raw, both[part.start - 700:part.end - 700])
            self.assertEqual(part.raw, b"".join(section.raw for section in part.sections))
            for section in part.sections:
                self.assertEqual(section.raw, both[section.start - 700:section.end - 700])

    def test_resume_at_every_byte_of_two_releases(self):
        data = fixture("combined-ab")
        expected = parse_combined(data).fragments
        for split in range(len(data) + 1):
            with self.subTest(split=split):
                first = parse_combined(data[:split])
                second = parse_combined(data[first.consumed_end:], offset=first.consumed_end)
                self.assertEqual(data[first.consumed_end:split], first.pending.raw if first.pending else b"")
                self.assertEqual(expected, first.fragments + second.fragments)

    def test_eof_lf_and_pause_only_leave_tail(self):
        frame = fixture("combined-a")
        for cut in (frame.index(b"ROWS"), len(frame) - 3, len(frame) - 1):
            with self.subTest(cut=cut):
                result = parse_combined(frame[:cut])
                self.assertIsNotNone(result.pending)
                self.assertEqual(result.consumed_end, 0)
                self.assertEqual(len(result.pending.sessions), 2)
                self.assertEqual(result, parse_combined(result.pending.raw))
                interrupted = release(frame[:cut])
                self.assertEqual(interrupted.kind, "interrupted")
                self.assertFalse(interrupted.complete)
        self.assertTrue(release(frame.replace(b"\r\n", b"\n")).valid)

    def test_new_begin_archives_old_tail_but_retains_control_rows(self):
        parts = parse_combined(fixture("combined-ab-interrupted"), final=True).fragments
        old, new = parts
        self.assertEqual([part.kind for part in parts], ["interrupted", "combined"])
        self.assertEqual([row.session_num for row in old.sessions], [1, 2])
        self.assertEqual(old.end, new.start)
        self.assertTrue(new.valid)

    def test_malformed_rows_preserve_g_bytes_and_s_signal(self):
        data = fixture("combined-a").replace(b"G\t1\t40.00\t", b"G\t1\tBAD\t")
        part = release(data)
        self.assertTrue(part.complete)
        self.assertFalse(part.valid)
        self.assertEqual(part.observed_counts, (2, 2))
        self.assertEqual([row.group_num for row in part.groups], [2])
        self.assertEqual([row.session_num for row in part.sessions], [1, 2])
        self.assertIn(b"BAD", part.sections[1].raw)
        result = assess_release(part, previous_sessions=baseline(), **policy())
        self.assertEqual(result.status, "invalid")
        self.assertEqual([row.session_num for row in result.new_sessions], [2])

    def test_bad_counts_bad_order_and_blank_lines(self):
        good = fixture("combined-a")
        lines = good.splitlines(keepends=True)
        for data, code in ((good.replace(b"ROWS\t2\t2", b"ROWS\t1\t2"), "row_counts"),
                           (b"".join([lines[0], *lines[3:5], *lines[1:3], *lines[5:]]), "section_order"),
                           (good.replace(b"ROWS", b"\r\nROWS"), "unknown_section"),
                           (good.replace(b"$\r\n", b"$\t\r\n"), "field_count")):
            with self.subTest(code=code):
                part = release(data)
                self.assertIn(code, codes(part))
                self.assertFalse(part.valid)
                self.assertEqual(len(part.sessions), 2)

    def test_orphan_session_inside_archived_bytes(self):
        sessions = fixture("sessions-a").splitlines(keepends=True)
        orphan = b"bad\r\nS\t" + sessions[1]
        first, second = parse_combined(orphan + fixture("combined-a")).fragments
        self.assertEqual((first.kind, first.raw, first.sessions[0].session_num), ("orphan", orphan, 2))
        self.assertTrue(second.valid)

    def test_limits_and_resynchronization(self):
        good = fixture("combined-a")
        data = good[:good.index(b"ROWS")] + b"x" * (MAX_LINE_BYTES + 1)
        result = parse_combined(data)
        self.assertTrue(result.blocked)
        self.assertEqual(result.consumed_end, len(data))
        self.assertEqual(result.fragments[0].sessions[-1].session_num, 2)
        self.assertIn("frame_limit", codes(result.fragments[0]))
        parts = parse_combined(b"x" * (MAX_FRAME_BYTES + 1) + b"\n" + good).fragments
        self.assertEqual([part.kind for part in parts], ["overflow", "combined"])
        self.assertTrue(parts[1].valid)
        line_overflow = parse_combined(b"\n" * (MAX_FRAME_LINES + 1) + good).fragments
        self.assertEqual([part.kind for part in line_overflow], ["overflow", "combined"])
        snapshot = parse_snapshot(b"\n" * (MAX_FRAME_LINES + 1), "groups", completed=True)
        self.assertIn("snapshot_limit", codes(snapshot))


class SnapshotTest(unittest.TestCase):
    def test_blank_fields_are_distinct_from_zero_and_negative(self):
        raw = b"1\t\t\t\t\t\t\r\n2\t0.00\t0\t2026-12-27\t00:00:00\t00:01:00\tkg\r\n"
        unconfirmed = parse_snapshot(raw, "groups")
        part = parse_snapshot(raw, "groups", completed=True)
        self.assertIn("snapshot_unconfirmed", codes(unconfirmed))
        self.assertTrue(part.valid)
        self.assertIsNone(part.groups[0].milk)
        self.assertIsNone(part.groups[0].count)
        self.assertEqual(part.groups[1].milk, Decimal("0.00"))
        self.assertEqual(part.groups[1].count, 0)
        self.assertEqual(part.groups[1].first_time.isoformat(), "00:00:00")
        part = parse_snapshot(raw.replace(b"0.00\t0\t", b"0.00\t-2\t"), "groups", completed=True)
        self.assertEqual(part.groups[1].count, -2)
        self.assertIn("unfinished_group", codes(part))

    def test_empty_and_cut_snapshots(self):
        empty = parse_snapshot(b"", "sessions", completed=True)
        self.assertTrue(empty.valid)
        self.assertEqual(empty.sessions, ())
        data = fixture("sessions-a")[:-1]
        broken = parse_snapshot(data, "sessions", completed=True)
        self.assertFalse(broken.complete)
        self.assertIn("partial_line", codes(broken))
        self.assertEqual([row.session_num for row in broken.sessions], [1])

    def test_bom_and_explicit_local_profile(self):
        local = "1\t 1,250\t3\t27.12.2026\t05:30\t06:00\tкг\r\n".encode("cp1251")
        fmt = ReportFormat("cp1251", "%d.%m.%Y", "%H:%M", ",")
        part = parse_snapshot(local, "groups", fmt=fmt, completed=True)
        self.assertTrue(part.valid)
        self.assertEqual(str(part.groups[0].milk), "1.250")
        self.assertEqual(part.groups[0].unit, "kg")
        self.assertIn("encoding", codes(parse_snapshot(local, "groups")))
        a = b"\xef\xbb\xbf" + fixture("combined-a")
        self.assertTrue(release(a).valid)
        first, second = parse_combined(a + a, final=True).fragments
        self.assertTrue(first.valid)
        self.assertFalse(second.valid)
        self.assertEqual(second.raw, a)
        self.assertFalse(parse_combined(a, offset=500).fragments[0].valid)

    def test_strict_dates_numbers_and_units(self):
        raw = fixture("groups-a")
        for old, new, issue in ((b"2026-12-27", b"26-12-27", "invalid_field"),
                                (b"2026-12-27", b"2026-02-30", "invalid_field"),
                                (b"06:20:00", b"24:00:00", "invalid_field"),
                                (b"40.00", b"4.0e1", "invalid_field"),
                                (b"40.00", b"-40.00", "invalid_field"),
                                (b"40.00", b"40,00", "invalid_field"),
                                (b"\tkg", b"\tton", "unknown_unit"),
                                (b"\t4\t", b"\t-0\t", "invalid_field"),
                                (b"\t4\t", b"\t4\x00\t", "control_character")):
            with self.subTest(new=new):
                parsed = parse_snapshot(raw.replace(old, new, 1), "groups", completed=True)
                self.assertIn(issue, codes(parsed))


class AssessmentTest(unittest.TestCase):
    def test_single_candidate_and_repeat_same_date(self):
        a = release(fixture("combined-a"))
        assessed = assess_release(a, previous_sessions=baseline(), **policy())
        self.assertEqual(assessed.status, "candidate")
        self.assertEqual(assessed.control.session_num, 2)
        self.assertEqual([row.session_num for row in assessed.repeated_sessions], [1])
        self.assertEqual((assessed.group_kg, assessed.control_kg, assessed.residual_kg), (100, 100, 0))
        self.assertEqual(assess_release(a, previous_sessions=a.sessions, **policy()).status, "repeat")
        self.assertEqual(assess_release(a, **policy()).status, "diagnostic")
        self.assertEqual(assess_release(a, previous_sessions=(), **policy()).status, "ambiguous")

    def test_late_old_release_fails_expected_slot_even_with_matching_totals(self):
        a = release(fixture("combined-a"))
        afternoon = datetime(2026, 12, 27, 13)
        result = assess_release(a, previous_sessions=baseline(),
                                **policy(expected_window=(afternoon, afternoon + timedelta(hours=2))))
        self.assertEqual(result.status, "invalid")
        self.assertIn("session_outside_plan", codes(result))
        self.assertEqual(result.residual_kg, 0)

    def test_lone_s_without_groups_and_bad_g(self):
        s = parse_snapshot(fixture("sessions-a"), "sessions", completed=True)
        for groups in (None, parse_snapshot(b"broken\r\n", "groups", completed=True)):
            result = assess_release(groups, s, previous_sessions=baseline(), **policy())
            self.assertEqual(result.status, "missing_groups")
            self.assertEqual(result.control.session_num, 2)
            self.assertEqual(result.new_sessions, (s.sessions[1],))
            self.assertEqual(result.session_start, datetime(2026, 12, 27, 5))

    def test_s_change_is_not_an_ordinary_repetition(self):
        a = release(fixture("combined-a"))
        changed = release(a.raw.replace(b"100.00", b"110.00"))
        result = assess_release(changed, previous_sessions=a.sessions, **policy())
        self.assertEqual(result.status, "ambiguous")
        self.assertEqual(result.new_sessions[0].total_milk, 110)
        self.assertIn("session_revision", codes(result))

    def test_duplicate_g_and_s_fail_closed(self):
        a = fixture("combined-a")
        g_duplicate = release(a.replace(b"G\t2", b"G\t1"))
        lines = a.splitlines(keepends=True)
        s_duplicate = release(b"".join([*lines[:4], lines[3], *lines[5:]]))
        self.assertIn("duplicate_group", codes(g_duplicate))
        self.assertEqual(assess_release(g_duplicate, previous_sessions=baseline(), **policy()).status, "invalid")
        self.assertIn("duplicate_session", codes(s_duplicate))
        self.assertEqual(assess_release(s_duplicate, previous_sessions=baseline(), **policy()).status, "ambiguous")

    def test_negatives_and_absent_groups(self):
        data = fixture("combined-a")
        negative = release(data.replace(b"40.00\t4\t", b"40.00\t-4\t"))
        self.assertEqual(negative.groups[0].count, -4)
        self.assertIn("unfinished_group", codes(assess_release(negative, previous_sessions=baseline(), **policy())))
        missing = release(b"".join(line for line in data.splitlines(keepends=True) if not line.startswith(b"G\t2"))
                          .replace(b"ROWS\t2", b"ROWS\t1"))
        result = assess_release(missing, previous_sessions=baseline(), **policy())
        self.assertIn("group_coverage", codes(result))
        self.assertIn("mass_balance", codes(result))

    def test_zero_requires_explicit_rule_and_times(self):
        data = fixture("combined-a").replace(b"40.00\t4\t", b"0.00\t0\t").replace(b"100.00", b"60.00")
        a = release(data)
        self.assertIn("unconfirmed_zero", codes(assess_release(a, previous_sessions=baseline(), **policy())))
        self.assertEqual(assess_release(a, previous_sessions=baseline(), **policy(allow_zero=True)).status, "candidate")
        empty = release(data.replace(b"0.00\t0\t", b"\t0\t"))
        result = assess_release(empty, previous_sessions=baseline(), **policy(allow_zero=True))
        self.assertIn("empty_group_field", codes(result))
        self.assertIsNone(result.group_kg)

    def test_midnight_and_group_date_basis(self):
        raw = (b"BEGIN\t2026-12-28\t00:46:00\n"
               b"G\t1\t100.00\t8\t2026-12-28\t23:39:00\t00:34:00\tkg\n"
               b"S\t2026-12-28\t00:45:00\t2026-12-27\t23:35:00\t00:40:00\t1\t4\t100.00\t8\t0\tkg\n"
               b"ROWS\t1\t1\n$\n")
        plan = policy(expected_groups={1}, expected_window=(datetime(2026, 12, 27, 23), datetime(2026, 12, 28, 1)))
        a = release(raw)
        self.assertIn("session_time_ambiguous", codes(assess_release(a, previous_sessions=baseline(), **plan)))
        plan.update(allow_midnight=True)
        result = assess_release(a, previous_sessions=baseline(), **plan)
        self.assertEqual(result.status, "candidate")
        self.assertEqual(result.session_end, datetime(2026, 12, 28, 0, 40))
        self.assertIn("group_outside_session", codes(assess_release(a, previous_sessions=baseline(),
                                                                   group_date_basis="start", **plan)))

    def test_exact_unit_conversion_signed_balance_and_mixed_units(self):
        data = fixture("combined-a")
        grams = data.replace(b"G\t1\t40.00", b"G\t1\t40000.00").replace(b"G\t2\t60.00", b"G\t2\t60000.00")
        grams = grams.replace(b"06:20:00\tkg", b"06:20:00\tg").replace(b"06:22:00\tkg", b"06:22:00\tg")
        result = assess_release(release(grams), previous_sessions=baseline(), **policy())
        self.assertEqual(result.status, "candidate")
        self.assertEqual(result.residual_kg, 0)
        mixed = grams.replace(b"06:22:00\tg", b"06:22:00\tkg")
        result = assess_release(release(mixed), previous_sessions=baseline(), **policy())
        self.assertIn("mixed_units", codes(result))
        result = assess_release(release(data), previous_sessions=baseline(), **policy(outside_kg=Decimal("0.01")))
        self.assertEqual(result.residual_kg, Decimal("-0.01"))
        self.assertIn("mass_balance", codes(result))


class SharedReadTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(dir=os.environ.get("DAIRYPLAN_TEST_TMP"))
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "выгрузка.tsv"
        self.path.write_bytes(fixture("combined-a"))

    def test_parallel_writer_and_resume_at_byte_offset(self):
        a, ab = fixture("combined-a"), fixture("combined-ab")
        with self.path.open("ab", buffering=0) as writer:
            initial = read_chunk(self.path, limit=17)
            self.assertEqual(initial.data, a[:17])
            writer.write(ab[len(a):])
            chunk = read_chunk(self.path, initial.end, previous=initial.stamp, anchor=initial.anchor)
        self.assertEqual(initial.data + chunk.data, ab)
        self.assertEqual(chunk.end, len(ab))

    def test_replacement_and_truncation_are_reported(self):
        initial = read_chunk(self.path)
        self.path.write_bytes(b"tiny")
        with self.assertRaises(ReportReadError) as error:
            read_chunk(self.path, initial.end, previous=initial.stamp, anchor=initial.anchor)
        self.assertEqual(error.exception.code, "truncated")
        checkpoint = read_chunk(self.path)
        with _open_shared(self.path) as opened:
            os.replace(self.path, self.path.with_name("retired.tsv"))
            self.path.write_bytes(fixture("combined-ab"))
            self.assertEqual(opened.read(), b"tiny")
        with self.assertRaises(ReportReadError) as error:
            read_chunk(self.path, checkpoint.end, previous=checkpoint.stamp, anchor=checkpoint.anchor)
        self.assertEqual(error.exception.code, "replaced")

    def test_rewritten_prefix_of_growing_file_is_detected(self):
        checkpoint = read_chunk(self.path)
        self.path.write_bytes(b"x" * (checkpoint.end + 15))
        with self.assertRaises(ReportReadError) as error:
            read_chunk(self.path, checkpoint.end, previous=checkpoint.stamp, anchor=checkpoint.anchor)
        self.assertEqual(error.exception.code, "rewritten")


if __name__ == "__main__":
    unittest.main()
