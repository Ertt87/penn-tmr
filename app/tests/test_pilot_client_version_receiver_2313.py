"""Контракт текущей версии пилота на локальном HTTP без сборки EXE."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from test_dairyplan_pilot_ui import serve
import test_pilot_xlsx as xlsx


class PilotClientVersionReceiver2313(unittest.TestCase):
    api = xlsx.PilotExcelExe.api

    def test_legacy_client_cannot_write_but_advertised_client_can(self):
        root = Path(__file__).resolve().parents[2]
        self.enterContext(patch.object(
            sys, 'path', [str(root / part) for part in ('app', 'tools/dairyplan_pilot', '.')] + sys.path))
        directory = self.enterContext(tempfile.TemporaryDirectory(prefix='Проверка версии пилота '))
        sandbox = Path(directory)
        config = sandbox / 'config.json'
        self.enterContext(patch.dict('os.environ', TMR_LOCAL_ONLY='1', TMR_CONFIG_PATH=str(config),
                                     TMR_DATA_DIR=str(sandbox), TMR_NO_UPDATE_CHECK='1'))
        import receiver
        from srv import state, updater

        self.enterContext(patch.multiple(state, DATA=str(sandbox), DB_PATH=str(sandbox / 'tmr.sqlite'),
                                         CONFIG={}, NET_INFO=dict(state.NET_INFO)))
        self.enterContext(patch.object(updater, 'can_self_update'))

        with receiver._serve(0) as pilot, serve(pilot):
            self.port = pilot.server_port
            info = self.api('info')
            self.assertIs(info['pilotReceiver'], True)
            self.assertEqual(info['launchMode'], 'source')
            self.assertEqual(info['version'], state.VERSION)
            records = [
                dict(id='settings', kind='settings', data=dict(groups=['Синтетический стенд'])),
                dict(id='pilot-version-2313', kind='intake', data=dict(group='Синтетический стенд',
                     date='2030-01-17', heads=10, fed=500, dm=40, ref=0, milk=21)),
            ]
            before = self.api('sync')
            self.assertEqual(before['records'], [])
            self.api('push', dict(client='2.3.7', records=records), status=426)
            self.assertEqual(self.api('sync'), before)
            self.api('push', dict(client=info['version'], records=records))
            self.assertCountEqual([row['id'] for row in self.api('sync')['records']],
                                  ['settings', 'pilot-version-2313'])
