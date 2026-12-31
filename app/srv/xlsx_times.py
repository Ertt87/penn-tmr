"""Время создания и границы просевов в штатной выгрузке Excel."""
from contextlib import closing
import datetime
import hashlib
from itertools import zip_longest
import json
import re

from srv import state


SHEET = '_TMR_Time'
MARKER = '_TMR_Time_v1'
COLUMNS = ('section', 'row', 'date', 'session', 'createdAt', 'sha256')
SESSION_MARKER = '_TMR_Time_v2'
SESSION_COLUMNS = (*COLUMNS, 'sessionKey')
# Ключи отдельных промывок, обходов и замеров СВ. Лежат на своём листе: прежние версии
# читают обычные книги как раньше. Если в книге есть строки, которые прежняя версия
# приняла бы за одну, служебный лист времени получает метку v3, и она откажется целиком.
KEYED_MARKER = '_TMR_Time_v3'
KEY_SHEET = '_TMR_Keys'
KEY_MARKER = '_TMR_Keys_v1'
KEY_COLUMNS = ('section', 'row', 'date', 'recordKey', 'sha256')
KEYED_SECTIONS = ('manure', 'walk', 'dm')
_SESSION_KEY = re.compile(r'[0-9a-f]{64}')
_STAMP = re.compile(
    r'[0-9]{4}-[0-9]{2}-[0-9]{2}[T ](?:[01][0-9]|2[0-3]):[0-5][0-9]'
    r'(?::[0-5][0-9](?:\.[0-9]{1,9})?)?(?:Z|[+-](?:[01][0-9]|2[0-3]):?[0-5][0-9])?')
_INVALID = 'Нарушена связь времени создания или замеса со строками книги. Повторите экспорт без правок и сортировки.'


def _valid(stamp):
    if not isinstance(stamp, str) or not _STAMP.fullmatch(stamp):
        return False
    try:
        datetime.date.fromisoformat(stamp[:10])
    except ValueError:
        return False
    return True


def copy_created(source, target):
    # Сохраняем исходную строку, включая дробную часть, Z, смещение или отсутствие зоны.
    stamp = source.get('createdAt')
    if stamp not in (None, ''):
        if not _valid(stamp):
            raise state.HttpError('Некорректное время создания записи (createdAt).', 422)
        target['createdAt'] = stamp


def _inputs(src):
    for section in ('journal', 'intake', 'manure', 'walk', 'dm'):
        for index, row in sorted(src.get(section, {}).items()):
            yield section, index, row
    for index, row in enumerate(src.get('events', []), 4):
        yield 'events', index, row


def session_key(database, record_id):
    raw = json.dumps([database, record_id], ensure_ascii=False)
    return hashlib.sha256(raw.encode('utf-8')).hexdigest()


def _values(section, row):
    values = {}
    for key, value in row.items():
        if key in ('date', '_session', '_session_key', '_record_key', 'createdAt', 'type_label') or value in ('', None):
            continue
        if section == 'events' and key == 'type':
            value = row.get('type_label') or value
        if type(value) in (float, int):
            # Точность записи чисел XlsxWriter. Excel не различает 12 и 12.0.
            value = format(value or 0, '.16G')
        values[key] = value
    return values


def _digest(fields, values):
    raw = json.dumps([fields, values], sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(raw.encode('utf-8')).hexdigest()


def _line(section, index, row, session, stamp, columns=COLUMNS, token=None):
    # Проверка случайных правок, не подпись. Восстанавливать значения из хеша нельзя.
    values = _values(section, row)
    fields = (section, index, row['date'].isoformat(), session, stamp)
    hashed_fields = (*fields, token) if columns == SESSION_COLUMNS else fields
    line = (*fields, _digest(hashed_fields, values))
    return (*line, token) if columns == SESSION_COLUMNS else line


def _key_line(section, index, row, key):
    fields = (section, index, row['date'].isoformat(), key)
    return (*fields, _digest(fields, _values(section, row)))


def key_rows(src):
    return [_key_line(section, index, row, row['_record_key']) for section, index, row in _inputs(src)
            if section in KEYED_SECTIONS and '_record_key' in row]


def export_rows(src, columns=COLUMNS, *, required=False):
    if not required and not src.get('journal') and not any('createdAt' in row for _, _, row in _inputs(src)):
        return []
    return [_line(section, index, row, row.get('_session'), row.get('createdAt'), columns, row.get('_session_key'))
            for section, index, row in _inputs(src)]


def _service_rows(book, name, columns):
    sheet = book[name]
    if sheet.sheet_state != 'veryHidden' or sheet.max_column != len(columns):
        raise ValueError(_INVALID)
    # Не позволяем ложному dimension скрыть лишние строки или поля.
    sheet.reset_dimensions()
    rows = sheet.iter_rows(values_only=True)
    if next(rows, None) != columns:
        raise ValueError(_INVALID)
    return rows


def read_file(path, src):
    import openpyxl
    with closing(openpyxl.load_workbook(path, read_only=True, keep_links=False)) as book:
        read_book(book, src)


def read_book(book, src):
    markers = {MARKER, SESSION_MARKER, KEYED_MARKER} & set(book.defined_names)
    # Старый экспорт без листа и метки: наличие даты ничего не говорит о времени.
    if SHEET in book.sheetnames or markers:
        if SHEET not in book.sheetnames or len(markers) != 1:
            raise ValueError(_INVALID)
        marker = next(iter(markers))
        if book.defined_names[marker].attr_text != '1':
            raise ValueError(_INVALID)
        columns = COLUMNS if marker == MARKER else SESSION_COLUMNS
        _attach(src, _service_rows(book, SHEET, columns), columns)
    if KEY_SHEET in book.sheetnames or KEY_MARKER in book.defined_names or KEYED_MARKER in markers:
        if (KEY_SHEET not in book.sheetnames or KEY_MARKER not in book.defined_names
                or book.defined_names[KEY_MARKER].attr_text != '1'):
            raise ValueError(_INVALID)
        _attach_keys(src, _service_rows(book, KEY_SHEET, KEY_COLUMNS))


def _attach_keys(src, rows):
    keyed = (item for item in _inputs(src) if item[0] in KEYED_SECTIONS)
    keys = set()
    for item, line in zip_longest(keyed, rows):
        if item is None or line is None or len(line) != len(KEY_COLUMNS):
            raise ValueError(_INVALID)
        section, index, row = item
        key = line[3]
        if (not isinstance(key, str) or not _SESSION_KEY.fullmatch(key) or key in keys
                or type(row.get('date')) is not datetime.date or type(line[1]) is not int
                or line != _key_line(section, index, row, key)):
            raise ValueError(_INVALID)
        keys.add(key)
        row['_record_key'] = key


def _attach(src, rows, columns=COLUMNS):
    import build_journal as bj
    sessions = {}
    tokens = set()
    previous = None
    for item, line in zip_longest(_inputs(src), rows):
        if item is None or line is None:
            raise ValueError(_INVALID)
        section, index, row = item
        # После сброса dimension отсутствующая последняя ячейка не входит в строку.
        if columns == SESSION_COLUMNS and section != 'journal' and len(line) == len(COLUMNS):
            line = (*line, None)
        if len(line) != len(columns):
            raise ValueError(_INVALID)
        session, stamp = line[3:5]
        token = line[6] if columns == SESSION_COLUMNS else None
        if stamp is not None and not _valid(stamp):
            raise ValueError('Некорректное время создания в книге.')
        if (type(row.get('date')) is not datetime.date or type(line[1]) is not int
                or line != _line(section, index, row, session, stamp, columns, token)):
            raise ValueError(_INVALID)
        if section == 'journal':
            kind = 'TMR' if row['type'] in (bj.T_TMR, bj.T_REF) else row['type']
            key = (row['date'], row['group'], row.get('load') or 1, kind)
            if type(session) is not int:
                raise ValueError(_INVALID)
            if columns == SESSION_COLUMNS and (not isinstance(token, str) or not _SESSION_KEY.fullmatch(token)):
                raise ValueError(_INVALID)
            if previous != (key, session, stamp, token):
                if session != sessions.get(key, 0) + 1 or token in tokens:
                    raise ValueError(_INVALID)
                sessions[key] = session
                previous = (key, session, stamp, token)
                if token is not None:
                    tokens.add(token)
            row['_session'] = session
            if token is not None:
                row['_session_key'] = token
        elif session is not None or token is not None:
            raise ValueError(_INVALID)
        if stamp is not None:
            row['createdAt'] = stamp
