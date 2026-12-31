"""Проверка операторского CLI на синтетических файлах без запуска DairyPlan."""

import io
import json
import unittest
from contextlib import redirect_stdout
from pathlib import Path

from dairyplan_agent.preflight import main


FIXTURES = Path(__file__).with_name("fixtures")


def path(name):
    return str(FIXTURES / (name + ".tsv"))


def run(*args):
    stream = io.StringIO()
    with redirect_stdout(stream):
        code = main(args)
    return code, json.loads(stream.getvalue())


def compare(combined="combined-ab", groups="groups-b", sessions="sessions-b"):
    return run("compare", "--first", path("combined-a"), "--second", path(combined),
               "--first-groups", path("groups-a"), "--first-sessions", path("sessions-a"),
               "--second-groups", path(groups), "--second-sessions", path(sessions),
               "--baseline", path("sessions-baseline"), "--expected-groups", "1", "2", "--schedule", "1",
               "--first-window", "2026-12-27T04:50:00", "2026-12-27T06:35:00",
               "--second-window", "2026-12-27T12:50:00", "2026-12-27T14:35:00",
               "--max-duration-min", "180", "--max-check-delay-min", "15", "--tolerance-kg", "0")


class PreflightTest(unittest.TestCase):
    def test_compare_two_closed_releases_with_different_totals(self):
        code, result = compare()
        self.assertEqual(code, 0)
        self.assertTrue(result["prefix_matches"])
        self.assertTrue(result["format_matched"])
        for name, total in (("first", 100), ("second", 120)):
            self.assertTrue(result[name]["matched"])
            assessed = result[name]["assessment_combined"]
            self.assertEqual(assessed["status"], "candidate")
            self.assertEqual(float(assessed["group_kg"]), total)

    def test_interrupted_release_does_not_hide_next_release(self):
        code, result = run("combined", path("combined-ab-interrupted"))
        self.assertEqual(code, 1)
        self.assertEqual([part["kind"] for part in result["fragments"]], ["interrupted", "combined"])
        self.assertTrue(result["fragments"][1]["valid"])
        self.assertEqual(result["fragments"][0]["sessions"][-1]["session_num"], 2)
        code, result = compare(combined="combined-ab-interrupted")
        self.assertEqual(code, 1)
        self.assertFalse(result["prefix_matches"])

    def test_same_total_with_different_group_split_must_match_rows(self):
        code, same = compare("combined-ab-equal", "groups-b-equal", "sessions-b-equal")
        self.assertEqual(code, 0)
        self.assertTrue(same["second"]["matched"])
        code, wrong = compare("combined-ab-equal-wrong-groups", "groups-b-equal", "sessions-b-equal")
        self.assertEqual(code, 1)
        self.assertTrue(wrong["prefix_matches"])
        self.assertFalse(wrong["second"]["matched"])
        self.assertEqual(wrong["second"]["assessment_combined"]["status"], "candidate")
        self.assertEqual(wrong["second"]["assessment_separate"]["residual_kg"], "0.00")

    def test_single_snapshot_assessment_and_ms_es_on_read_error(self):
        for groups, expected_code, expected_status in (("groups-b", 0, "candidate"),
                                                        ("nonexistent", 2, "missing_groups")):
            with self.subTest(groups=groups):
                code, result = run("separate", "--snapshots", "--groups", path(groups),
                                   "--sessions", path("sessions-b"), "--baseline", path("sessions-a"),
                                   "--expected-groups", "1", "2", "--schedule", "1",
                                   "--window", "2026-12-27T12:50:00", "2026-12-27T14:35:00",
                                   "--max-duration-min", "180", "--max-check-delay-min", "15", "--tolerance-kg", "0")
                self.assertEqual(code, expected_code)
                self.assertEqual(result["assessment"]["status"], expected_status)
                self.assertEqual(result["assessment"]["new_sessions"][0]["session_num"], 3)

    def test_diagnostics_only_for_unbounded_separate_table(self):
        code, result = run("separate", "--sessions", path("sessions-b"))
        self.assertEqual(code, 0)
        self.assertFalse(result["files"]["sessions"]["complete"])
        self.assertEqual(len(result["files"]["sessions"]["sessions"]), 3)


if __name__ == "__main__":
    unittest.main()
