"""Запись и очистка временного файла контрольной метки DairyPlan."""
import errno
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, {
    'TMR_DATA_DIR': root, 'TMR_CONFIG_PATH': str(Path(root) / 'config.json'),
}):
    from srv import dairyplan_store as store


class DairyPlanCheckpointTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.marker = self.root / 'tmr.sqlite.dairyplan-checkpoint'
        self.previous = b'["db-id", "12", "00000000000000000000000000000000"]'
        self.marker.write_bytes(self.previous)
        self.enterContext(patch.object(store, '_marker_path', return_value=str(self.marker)))
        self.enterContext(patch.object(store.time, 'sleep'))

    def test_temporary_replace_failure_retries_and_keeps_marker_format(self):
        replace = os.replace
        attempts = []

        def replace_when_available(source, destination):
            source = Path(source)
            attempts.append(source)
            self.assertEqual(source.parent, self.root)
            self.assertNotEqual(source, self.marker.with_name(self.marker.name + '.tmp'))
            self.assertTrue(source.is_file())
            if len(attempts) < 3:
                self.assertEqual(self.marker.read_bytes(), self.previous)
                raise PermissionError(errno.EACCES, 'simulated lock')
            replace(source, destination)

        runtime = {}
        with patch.object(store.os, 'replace', side_effect=replace_when_available):
            store._checkpoint(runtime, 'db-id', '12')
        self.assertEqual(attempts, [attempts[0]] * 3)
        self.assertRegex(runtime['stamp'], '^[0-9a-f]{32}$')
        self.assertEqual(self.marker.read_bytes(), b'["db-id", "12", "' + runtime['stamp'].encode('ascii') + b'"]')
        self.assertEqual(list(self.root.iterdir()), [self.marker])

    def test_failed_replace_leaves_old_marker_and_no_temporary_file(self):
        for error, attempts in ((PermissionError(errno.EACCES, 'simulated lock'), 6),
                                (OSError(errno.EIO, 'simulated write error'), 1)):
            with self.subTest(error=error):
                with patch.object(store.os, 'replace', side_effect=error) as replace:
                    with self.assertRaises(type(error)):
                        store._checkpoint({}, 'db-id', '12')
                self.assertEqual(replace.call_count, attempts)
                self.assertEqual(self.marker.read_bytes(), self.previous)
                self.assertEqual(list(self.root.iterdir()), [self.marker])

    def test_failed_fsync_leaves_old_marker_and_no_temporary_file(self):
        with patch.object(store.os, 'fsync', side_effect=OSError(errno.EIO, 'simulated fsync error')):
            with self.assertRaises(OSError):
                store._checkpoint({}, 'db-id', '12')
        self.assertEqual(self.marker.read_bytes(), self.previous)
        self.assertEqual(list(self.root.iterdir()), [self.marker])


if __name__ == '__main__':
    unittest.main()
