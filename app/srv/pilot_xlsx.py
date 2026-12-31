"""Разовая загрузка штатного экспорта 2.3.7 в отдельный пустой приёмник."""
from collections import Counter
from contextlib import closing
import datetime
import io
import json
from pathlib import Path
import re
import stat
from xml.etree.ElementTree import ParseError
import zipfile
import zlib

from srv import backups, db, excel_io, state, validator, xlsx_times


_INTAKE_META = set('hm hs hr hi hin hp hpn fe fen rn eh ef mx bk bc mf mfn mfx mlk mlkClear tn fm mdp'.split())
_NOT_EMPTY = 'Нужен пустой профиль без истории и подключения DairyPlan. Создайте новый через admin init.'


def _check_layout(stream, bj):
    import openpyxl

    with zipfile.ZipFile(stream) as archive:
        names = archive.namelist()
        if (len(names) > 512 or len(set(names)) != len(names)
                or sum(f.file_size for f in archive.infolist()) > 256 * 1024 ** 2
                or archive.testzip() is not None):
            raise ValueError('Повреждённый или слишком большой архив XLSX.')
    with closing(openpyxl.load_workbook(stream, read_only=True, keep_links=False)) as book:
        required = {bj.SH_I, bj.SH_J, bj.SH_P, bj.SH_M, bj.SH_W, bj.SH_DM, bj.SH_N,
                    bj.SH_R, bj.SH_Z, bj.SH_D, bj.SH_S, bj.SH_EV, bj.SH_KP}
        if not required.issubset(book.sheetnames):
            raise ValueError('Нет обязательных листов экспорта.')
        header = next(book[bj.SH_P].iter_rows(min_row=3, max_row=3, values_only=True))
        if (header[:6] != ('Дата', 'Группа', 'Голов', 'Роздано, кг', 'СВ корма, %', 'Остатки, кг')
                or header[bj.PI['meta']] != 'meta'):
            raise ValueError('Изменены столбцы листа «Потребление».')


def _unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError('Повтор поля ведомости.')
    return fields


def _records(src):
    import build_journal as bj

    groups = src['groups']
    if (any(not isinstance(name, str) or not name.strip() for name in groups)
            or len(set(groups)) != len(groups)):
        raise ValueError('Проверьте справочник групп.')
    for section in ('journal', 'intake', 'manure', 'walk', 'dm'):
        for index, row in src[section].items():
            name = row.get('feed' if section == 'dm' else 'group')
            forage = section == 'journal' and row.get('type') in (bj.T_CS, bj.T_HL, bj.T_ST)
            if (type(row.get('date')) is not datetime.date or not isinstance(name, str) or not name.strip()
                    or (not forage and section != 'dm' and name not in groups)):
                raise ValueError(f'Проверьте дату и название в разделе {section}, строка {index}.')
    for index, row in src['intake'].items():
        # mlk хранит ручной надой, mlkClear явно отмечает пропуск. Отчёт DairyPlan и поля
        # с произвольным происхождением не могут стать ручными значениями.
        try:
            meta = json.loads(row.get('meta', '{}'), object_pairs_hook=_unique_fields)
        except ValueError as exc:
            raise ValueError(f'Повреждены служебные поля ведомости в строке {index}.') from exc
        if not isinstance(meta, dict) or set(meta) - _INTAKE_META:
            raise ValueError(f'Неизвестные поля ведомости в строке {index}.')
        if ('heads' in row and 'eh' not in meta) or ('fed' in row and 'ef' not in meta):
            raise ValueError(f'Утеряны служебные поля ведомости в строке {index}. Повторите экспорт.')
        if 'fm' in meta:
            if type(meta['fm']) is not int or meta['fm'] != 1:
                raise ValueError(f'Некорректная отметка подтверждения раздачи (fm) в строке {index}.')
            if 'fe' in meta or 'fen' in meta:
                raise ValueError(f'Противоречивые отметки подтверждения и оценки раздачи в строке {index}.')
            if (not validator._is_num(row.get('fed')) or row['fed'] <= 0
                    or not validator._is_num(meta.get('ef')) or meta['ef'] <= 0
                    or abs(float(row['fed']) - float(meta['ef'])) > excel_io._FED_TOL):
                raise ValueError(f'Отметка подтверждения раздачи (fm) не соответствует массе раздачи в строке {index}.')
        if 'fe' in meta and (type(meta['fe']) is not int or meta['fe'] != 1 or 'fed' not in row):
            raise ValueError(f'Некорректная отметка оценочной раздачи в строке {index}.')
        if 'ef' in meta:
            if (not validator._is_num(meta['ef']) or meta['ef'] <= 0
                    or not validator._is_num(row.get('fed')) or row['fed'] <= 0
                    or abs(float(row['fed']) - float(meta['ef'])) > excel_io._FED_TOL):
                raise ValueError(f'Масса раздачи не совпадает со служебными полями в строке {index}. Повторите экспорт.')
        if 'mlk' in meta and (not validator._is_num(meta['mlk']) or not 0 < meta['mlk'] <= 120):
            raise ValueError(f'Некорректный ручной надой в строке {index}.')
        if 'mlkClear' in meta and (type(meta['mlkClear']) is not int or meta['mlkClear'] != 1 or 'mlk' in meta):
            raise ValueError(f'Некорректная отметка очистки ручного надоя в строке {index}.')
        if meta.get('rn') and 'ref' in row:
            raise ValueError(f'Противоречивые данные об остатках в строке {index}.')

    records = excel_io.book_records(src)
    counts = Counter(r['kind'] for r in records)
    if (sum(len(r['data']['samples']) for r in records if r['kind'] == 'session') != len(src['journal'])
            or any(counts[k] != len(src[k]) for k in ('intake', 'manure', 'dm', 'walk'))
            or counts['event'] != len(src['events'])):
        raise ValueError('В книге есть повторы или неполные записи.')
    if not records and not groups:
        raise ValueError('В книге нет групп или записей для переноса.')
    # Из настроек переносим только справочники. Идентификаторы, привязки,
    # нормы, параметры сервера и ключи доступа из книги не принимаем.
    records.append(dict(id='settings', kind='settings', author='импорт из Excel',
                        data={key: src[key] for key in ('groups', 'mixers', 'opers')}))
    if len({r['id'] for r in records}) != len(records):
        raise ValueError('Совпали идентификаторы записей.')
    for record in records:
        validator.validate_record(record)
    return records


def read_book(path):
    import build_journal as bj
    from openpyxl.utils.exceptions import InvalidFileException

    invalid = 'Укажите существующий файл экспорта с расширением .xlsx.'
    if path.suffix.lower() != '.xlsx':
        raise ValueError(invalid)
    try:
        info = path.stat()
        if not stat.S_ISREG(info.st_mode):
            raise ValueError(invalid)
        if info.st_size > 64 * 1024 ** 2:
            raise ValueError('Книга больше 64 МиБ. Экспортируйте меньший период.')
        content = path.read_bytes()
    except (FileNotFoundError, NotADirectoryError) as exc:
        raise ValueError(invalid) from exc
    except PermissionError as exc:
        raise ValueError('Не удалось прочитать книгу XLSX. Файл занят или нет доступа. '
                         'Закройте книгу в Excel, проверьте права на чтение и повторите импорт.') from exc
    with io.BytesIO(content) as stream:
        try:
            _check_layout(stream, bj)
            stream.seek(0)
            src = bj.read_source(stream)
            excel_io.check_intake_duplicates(src)
            stream.seek(0)
            xlsx_times.read_file(stream, src)
        except (zipfile.BadZipFile, InvalidFileException, ParseError, zlib.error, ValueError, TypeError,
                LookupError, OverflowError, StopIteration, EOFError, AttributeError, RuntimeError) as exc:
            raise ValueError(f'Повреждённая или неподдерживаемая книга. Повторите экспорт XLSX из 2.3.7. '
                             f'({type(exc).__name__}: {exc})') from exc
    try:
        return _records(src)
    except (TypeError, KeyError, AttributeError, OverflowError, RecursionError) as exc:
        raise ValueError('Повреждены данные XLSX. Повторите экспорт из 2.3.7.') from exc


def _check_target(con):
    if con.execute('PRAGMA user_version').fetchone()[0] != state.SCHEMA_VERSION:
        raise ValueError('Версия базы не подходит для импорта. Создайте новый профиль через admin init.')
    meta = dict(con.execute('SELECT k,v FROM meta'))
    if (not re.fullmatch('[0-9a-f]{32}', str(meta.get('db_id'))) or meta.get('epoch') != '1'
            or con.execute('SELECT 1 FROM history LIMIT 1').fetchone()):
        raise ValueError(_NOT_EMPTY)
    for table in ('dp_config', 'dp_group', 'dp_runtime', 'dp_run', 'dp_event', 'dp_archive',
                  'dp_close', 'dp_receipt', 'dp_link', 'dp_slot', 'dp_log', 'dp_heads'):
        if con.execute(f'SELECT 1 FROM {table} LIMIT 1').fetchone():
            raise ValueError(_NOT_EMPTY)
    if con.execute("SELECT 1 FROM rec WHERE deleted OR author IS NOT 'импорт из Excel' LIMIT 1").fetchone():
        raise ValueError(_NOT_EMPTY)
    return meta


def import_empty(path):
    """Вызывать только под блокировкой профиля приёмника."""
    target = Path(state.DB_PATH)
    if target.with_suffix('.sqlite.dairyplan-checkpoint').exists():
        raise ValueError(_NOT_EMPTY)
    expected_id = None
    if target.exists():
        # Существующую базу не создаём заново и не мигрируем даже при отказе.
        with db.db_tx() as con:
            expected_id = _check_target(con)['db_id']
    elif target.parent.exists() and any(p.name != target.name + '.lock' for p in target.parent.iterdir()):
        raise ValueError(_NOT_EMPTY)

    records = read_book(path)
    if expected_id is None:
        if target.exists():
            raise ValueError('База появилась во время чтения книги. Проверьте профиль.')
        db.init_db()

    class AlreadyImported(Exception):
        pass

    def prepare(con):
        nonlocal backup
        meta = _check_target(con)
        if expected_id is not None and meta['db_id'] != expected_id:
            raise ValueError('База изменилась во время чтения книги. Проверьте профиль.')
        if meta.get('server_seq') != '0' or con.execute('SELECT 1 FROM rec LIMIT 1').fetchone():
            rows = con.execute('SELECT * FROM rec ORDER BY rev').fetchall()
            if (meta.get('server_seq') == str(len(records)) and len(rows) == len(records)
                    and all((row['id'], row['kind'], json.loads(row['data'])) == (r['id'], r['kind'], r['data'])
                            for row, r in zip(rows, records))):
                raise AlreadyImported
            raise ValueError(_NOT_EMPTY)
        backup = backups.backup_db(prefix='tmr-preimport', force=True)
        if not backup:
            raise RuntimeError('Не удалось создать предохранительную копию.')

    backup = None
    try:
        result = db.push(records, max_records=0, prepare_import=prepare)
    except AlreadyImported:
        print('Эти данные уже загружены. Записи и история не изменены.')
        return
    print(f'Предохранительная копия: {backup}')
    print(f"Импорт завершён. Групп: {len(records[-1]['data']['groups'])}, записей: {len(records) - 1}, "
          f"ревизия: {result['rev']}. Автоматические надои DairyPlan не загружались.")
