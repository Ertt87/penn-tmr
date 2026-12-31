import ast
import tempfile
import unittest
from pathlib import Path

from dairyplan_agent.build_windows import write_windows_version


ROOT = Path(__file__).resolve().parents[2]


class TestWindowsBuildVersion(unittest.TestCase):
    def test_resource_matches_tmr_version(self):
        source = (ROOT / "app" / "srv" / "state.py").read_text(encoding="utf-8-sig")
        version = ast.literal_eval(next(
            statement.value for statement in ast.parse(source).body
            if isinstance(statement, ast.Assign) and any(
                isinstance(target, ast.Name) and target.id == "VERSION" for target in statement.targets
            )
        ))
        with tempfile.TemporaryDirectory() as work_dir:
            path = write_windows_version(ROOT, Path(work_dir), "31.12.2026 17:30:00")
            resource = ast.parse(path.read_text(encoding="utf-8"), mode="eval").body

        fixed = next(keyword.value for keyword in resource.keywords if keyword.arg == "ffi")
        numeric = {keyword.arg: ast.literal_eval(keyword.value) for keyword in fixed.keywords}
        strings = dict(
            tuple(map(ast.literal_eval, call.args))
            for call in ast.walk(resource)
            if isinstance(call, ast.Call) and isinstance(call.func, ast.Name) and call.func.id == "StringStruct"
        )
        major, minor, patch = map(int, version.split("."))
        self.assertEqual(numeric["filevers"], (major, minor, patch, 0))
        self.assertEqual(numeric["prodvers"], (major, minor, patch, 0))
        self.assertEqual(strings["FileVersion"], version)
        self.assertEqual(strings["ProductVersion"], version)
        self.assertIn("31.12.2026 17:30:00", strings["FileDescription"])

    def test_rejects_invalid_version(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            state = root / "app" / "srv" / "state.py"
            state.parent.mkdir(parents=True)
            for version in ("2.3", "2.3.17.0", "2.3.rc1", "2.65536.0"):
                with self.subTest(version=version):
                    state.write_text(f"VERSION = {version!r}\n", encoding="utf-8")
                    with self.assertRaises(ValueError):
                        write_windows_version(root, root)
                    self.assertFalse((root / "version.txt").exists())
