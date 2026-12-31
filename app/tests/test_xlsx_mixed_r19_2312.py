"""Регрессия R19. Реальные XLSX и отдельные временные SQLite."""
from contextlib import closing
from copy import deepcopy
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from xml.etree import ElementTree as ET
from zipfile import ZIP_DEFLATED, ZipFile


APP = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(APP), str(APP / 'vendor')]
DAY = '2026-12-26'
GROUP = 'Синтетическая группа R19'
MIDNIGHT = DAY + 'T00:00:00'
OFFSET = '2026-12-25T21:00:00.123456-03:00'
WEIGHTS = [65, 200, 150, 100]
XML = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
TIME_XML = 'xl/worksheets/_tmr_time.xml'
JOURNAL_XML = 'xl/worksheets/sheet2.xml'


def rewrite_sheet(book, target, member, edit):
    with ZipFile(book) as source, ZipFile(target, 'w', ZIP_DEFLATED) as output:
        assert member in source.namelist()
        for name in source.namelist():
            content = source.read(name)
            if name == member:
                root = ET.fromstring(content)
                edit(root)
                content = ET.tostring(root, encoding='utf-8')
            output.writestr(name, content)


def inline(cell, address, value):
    cell.clear()
    cell.attrib.update(r=address, t='inlineStr')
    ET.SubElement(ET.SubElement(cell, XML + 'is'), XML + 't').text = value


class MixedTimeContractR19(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.base = Path(cls.enterClassContext(tempfile.TemporaryDirectory(prefix='tmr-xlsx-r19-')))
        cls.enterClassContext(patch.object(tempfile, 'tempdir', str(cls.base)))
        cls.enterClassContext(patch.dict('os.environ', TMR_DATA_DIR=str(cls.base),
                                         TMR_CONFIG_PATH=str(cls.base / 'source.json'),
                                         TMR_LOCAL_ONLY='1', TMR_NO_UPDATE_CHECK='1'))
        import build_journal as bj
        from srv import db, excel_io, pilot_xlsx, state, xlsx_times

        cls.bj, cls.db, cls.excel_io = bj, db, excel_io
        cls.pilot_xlsx, cls.state, cls.times = pilot_xlsx, state, xlsx_times
        cls.enterClassContext(patch.multiple(state, DATA=str(cls.base),
                                             DB_PATH=str(cls.base / 'source.sqlite'), CONFIG={}))
        db.init_db()

        def record(record_kind, name, **data):
            return dict(id='r19-' + name, kind=record_kind, data=data)

        base = dict(date=DAY, group=GROUP)
        sample = dict(type='fresh', w=WEIGHTS)
        sessions = dict(base, kind='TMR', loadNo=2, samples=[sample])
        db.push([
            record('session', 'blank-a', **sessions),
            record('session', 'blank-b', **dict(sessions, createdAt='')),
            record('session', 'midnight', **dict(sessions, createdAt=MIDNIGHT,
                   samples=[sample, dict(sample, type='ref', hours=7)])),
            record('session', 'offset', **dict(sessions, createdAt=OFFSET)),
            record('session', 'forage', **dict(sessions, kind=bj.T_CS, createdAt=MIDNIGHT)),
            record('session', 'no-date', **dict(sessions, date='')),
            record('intake', 'intake', **base, heads=12, fed=300, dm=40, ref=0),
            record('manure', 'manure', **base, w=[1, 2, 3], createdAt=MIDNIGHT),
            record('walk', 'walk', **base, chewing=9, resting=3, createdAt=OFFSET),
            record('dm', 'dm', date=DAY, feed='Силос', method='direct', dm=42, createdAt=MIDNIGHT),
            record('event', 'event', date=DAY, title='Смена рациона R19', eventType='ration', groups=[GROUP]),
            dict(id='settings', kind='settings', data=dict(groups=[GROUP])),
        ])
        cls.database = db.sync_since(0)['dbId']
        cls.source = excel_io.export_source()
        cls.book = cls.base / 'Смешанная книга.xlsx'
        cls.book.write_bytes(excel_io.export_xlsx())

    def test_r19_mixed_roundtrip_preserves_type_key_date_and_samples(self):
        import openpyxl

        with closing(openpyxl.load_workbook(self.book, read_only=True)) as book:
            sheet = book[self.times.SHEET]
            self.assertEqual(sheet.max_column, len(self.times.SESSION_COLUMNS))
            sheet.reset_dimensions()
            header, *lines = list(sheet.values)
        self.assertEqual(header, self.times.SESSION_COLUMNS)
        self.assertEqual([(r[0], len(r)) for r in lines],
                         [('journal', 7)] * 6 + [(k, 6) for k in ('intake', 'manure', 'walk', 'dm', 'events')])

        source = self.bj.read_source(self.book)
        self.times.read_file(self.book, source)
        for row, (name, label, ordinal, stamp) in zip(source['journal'].values(), [
            ('blank-a', self.bj.T_TMR, 1, None),
            ('blank-b', self.bj.T_TMR, 2, None),
            ('offset', self.bj.T_TMR, 3, OFFSET),
            ('forage', self.bj.T_CS, 1, MIDNIGHT),
            ('midnight', self.bj.T_TMR, 4, MIDNIGHT),
            ('midnight', self.bj.T_REF, 4, MIDNIGHT),
        ], strict=True):
            self.assertEqual((row['type'], row['_session'], row['date'].isoformat(), row['load']),
                             (label, ordinal, DAY, 2))
            self.assertEqual(row['_session_key'], self.times.session_key(self.database, 'r19-' + name))
            self.assertEqual(row.get('createdAt'), stamp)
            self.assertEqual([row[key] for key in ('g19', 'g8', 'g4', 'gpan')], WEIGHTS)

        with tempfile.TemporaryDirectory() as target, patch.multiple(
                self.state, DATA=target, DB_PATH=str(Path(target) / 'pilot.sqlite'), CONFIG={}):
            self.pilot_xlsx.import_empty(self.book)
            imported = self.db.sync_since(0)
            self.pilot_xlsx.import_empty(self.book)
            self.assertEqual(self.db.sync_since(0), imported)

        sessions = [r['data'] for r in imported['records'] if r['kind'] == 'session']
        self.assertCountEqual([(s['kind'], s['date'], s.get('createdAt'), [p['type'] for p in s['samples']])
                               for s in sessions],
                              [('TMR', DAY, None, ['fresh'])] * 2 +
                              [('TMR', DAY, OFFSET, ['fresh']), ('TMR', DAY, MIDNIGHT, ['fresh', 'ref']),
                               (self.bj.T_CS, DAY, MIDNIGHT, ['fresh'])])
        self.assertTrue(all(sample['w'] == WEIGHTS for s in sessions for sample in s['samples']))
        self.assertEqual({r['kind']: r['data'].get('createdAt') for r in imported['records']
                          if r['kind'] not in ('settings', 'session')},
                         dict(intake=None, manure=MIDNIGHT, walk=OFFSET, dm=MIDNIGHT, event=None))

    def test_r19_rejects_corrupt_mixed_bindings(self):
        source = self.bj.read_source(self.book)
        service_rows = self.times.export_rows(self.source, self.times.SESSION_COLUMNS)
        first, second = service_rows[:2]
        duplicate = self.times._line('journal', second[1], source['journal'][second[1]],
                                     second[3], second[4], self.times.SESSION_COLUMNS, first[6])
        intake_index = next(i for i, line in enumerate(service_rows, 2) if line[0] == 'intake')

        def weight(root):
            cell = root.find(f'.//{XML}c[@r="G4"]/{XML}v')
            self.assertEqual(cell.text, '200')
            cell.text = '201'

        def date(root):
            row = root.find(f'.//{XML}row[@r="4"]')
            row.remove(row.find(f'{XML}c[@r="A4"]'))

        def label(root):
            inline(root.find(f'.//{XML}c[@r="D4"]'), 'D4', self.bj.T_CS)

        def service_edit(root, name):
            rows = root.find(XML + 'sheetData')
            row_a, row_b = rows[1], rows[2]
            intake = rows[intake_index - 1]
            if name == 'extra-column':
                inline(ET.SubElement(intake, XML + 'c'), f'H{intake_index}', 'extra')
            elif name == 'missing-journal-key':
                row_a.remove(row_a.find(f'{XML}c[@r="G2"]'))
            elif name == 'reordered-rows':
                rows.remove(row_a)
                rows.insert(2, row_a)
                row_a.set('r', '3')
                row_b.set('r', '2')
                for row in (row_a, row_b):
                    for cell in row:
                        cell.set('r', cell.get('r')[:-1] + row.get('r'))
            else:
                for column, text in (('F', duplicate[5]), ('G', duplicate[6])):
                    inline(row_b.find(f'{XML}c[@r="{column}3"]'), column + '3', text)

        for name in ('extra-column', 'missing-journal-key', 'reordered-rows', 'duplicate-session-key'):
            with self.subTest(case=name):
                target = self.base / f'{name}.xlsx'
                rewrite_sheet(self.book, target, TIME_XML, lambda root: service_edit(root, name))
                with self.assertRaisesRegex(ValueError, 'Нарушена связь времени'):
                    self.times.read_file(target, deepcopy(source))
        for name, edit in (('changed-weight', weight), ('missing-visible-date', date), ('changed-type', label)):
            with self.subTest(case=name):
                target = self.base / f'{name}.xlsx'
                rewrite_sheet(self.book, target, JOURNAL_XML, edit)
                with self.assertRaisesRegex(ValueError, 'Нарушена связь времени'):
                    self.pilot_xlsx.read_book(target)

    def test_r19_keeps_legacy_and_v1_books_readable(self):
        old_book = self.base / 'Без листа времени.xlsx'
        old_source = dict(self.source, journal={self.bj.J0: self.source['journal'][self.bj.J0]})
        self.bj.build(old_book, False, old_source)
        session, = [r['data'] for r in self.pilot_xlsx.read_book(old_book) if r['kind'] == 'session']
        self.assertNotIn('createdAt', session)
        self.assertEqual(session['samples'][0]['w'], WEIGHTS)

        v1_book = self.base / 'Лист времени v1.xlsx'
        v1_book.write_bytes(self.excel_io.export_xlsx({'sections': ['walk']}))
        walk, = [r['data'] for r in self.pilot_xlsx.read_book(v1_book) if r['kind'] == 'walk']
        self.assertEqual(walk['createdAt'], OFFSET)

    def test_r19_rejects_duplicate_record_id_after_time_validation(self):
        event = dict(self.source['events'][0], id='settings')
        source = dict(self.source, events=[event])
        book = self.base / 'Совпавшие ID.xlsx'
        self.bj.build(book, False, source)
        columns = self.times.SESSION_COLUMNS
        book.write_bytes(self.excel_io._append_sheet(
            book, self.times.SHEET, columns, self.times.export_rows(source, columns), hidden=True))
        with self.assertRaisesRegex(ValueError, 'Совпали идентификаторы записей'):
            self.pilot_xlsx.read_book(book)
