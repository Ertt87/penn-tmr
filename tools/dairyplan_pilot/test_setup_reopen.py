"""Повторное открытие профиля. Системные окна Windows не вызываются."""
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

TOOLS = Path(__file__).resolve().parent
sys.path[:0] = [str(TOOLS), str(TOOLS.parents[1])]
import setup_core as core
import setup_entry as gui


class ProfileDialog(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='Проверка мастера ')
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.kit = self.base / 'Комплект ПО' / '02-agent'
        self.kit.mkdir(parents=True)
        reports = self.base / 'Отчёты для сверки'
        reports.mkdir()
        token = self.base / 'agent.token'
        token.write_text('synthetic-' + 'z' * 40, encoding='ascii')
        day = '2030-01-17'
        (reports / 'Combined.tsv').write_bytes((
            f'BEGIN\t{day}\t06:00:00\r\n'
            f'G\t1\t100.50\t5\t{day}\t05:25:00\t05:55:00\tkg\r\n'
            f'S\t{day}\t06:00:00\t{day}\t05:25:00\t05:55:00\t1\t1\t100.50\t5\t0\tkg\r\n'
            'ROWS\t1\t1\r\n$\r\n').encode('ascii'))
        plan = core.make_plan(
            enabled_binding={'dbId': 'synthetic', 'epoch': '1'},
            versions=[json.loads((TOOLS / 'calendar.example.json').read_text(encoding='utf-8'))],
            address='http://127.0.0.1:18090', mode='archive', date=day,
            report_folder=reports, filenames={'combined': 'Combined.tsv'}, fmt='iso',
            encoding='utf-8', token_path=token, ca_path='')
        self.saved = core.create_profile(self.base, 'Профиль А 1', plan)

    def wizard(self):
        app = gui.Setup.__new__(gui.Setup)
        app.kit, app.profile, app.root = self.kit, None, Mock()
        app.status = Mock()
        app.display_profile = lambda profile: setattr(app, 'profile', profile)
        return app

    def pick(self, app, path, folder):
        with patch.object(gui.filedialog, 'askopenfilename', return_value=str(path)) as picker:
            app.open_dialog()
            self.assertEqual(picker.call_args.kwargs.get('initialdir'), str(folder))

    def test_restart_with_and_without_desktop(self):
        for n in range(6):
            home = self.base / f'Сеанс {n}'
            home.mkdir()
            if n % 2:
                (home / 'Desktop').mkdir()
            with self.subTest(session=n), patch.dict(os.environ, USERPROFILE=str(home)):
                app = self.wizard()
                self.pick(app, self.saved.path, self.kit)
                self.assertEqual(app.profile, self.saved)
                self.pick(app, self.saved.path, self.saved.path.parent)
                self.assertEqual(app.profile, self.saved)
                self.assertEqual((home / 'Desktop').exists(), bool(n % 2))
                self.assertTrue(core.report_status(core.saved_plan(app.profile).config)[0])
                core.unchanged(app.profile)

    def test_missing_and_relative_paths_are_reported(self):
        app = self.wizard()
        app.open_file(self.saved.path)
        self.assertEqual(app.profile, self.saved)
        with patch.object(gui.messagebox, 'showerror') as error:
            for path in (self.base / 'Нет каталога' / 'agent.json', 'agent.json', self.base / 'нет.json'):
                with self.subTest(path=path):
                    error.reset_mock()
                    app.open_file(path)
                    error.assert_called_once()
                    self.assertIn('Проверка DairyPlan', error.call_args.args)
                    self.assertEqual(app.profile, self.saved)
            moved = self.base / 'Недоступен прежний путь'
            self.saved.path.parent.rename(moved)
            error.reset_mock()
            self.pick(app, self.saved.path, self.kit)
            error.assert_called_once()
            self.pick(app, moved / 'agent.json', self.kit)
            self.assertEqual(app.profile.path, moved / 'agent.json')
            self.assertEqual(app.profile.raw, self.saved.raw)


if __name__ == '__main__':
    unittest.main()

