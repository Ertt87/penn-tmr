# -*- coding: utf-8 -*-
"""Атомарное резервное копирование, ротация, внешнее зеркало и восстановление SQLite."""
import contextlib
import datetime
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import threading
import time
import urllib.parse
import uuid

from srv import db, state


def _sqlite_uri(path, mode):
    """Без mode=ro или rw обычный connect молча создаёт пустую базу на месте отсутствующего файла."""
    full = os.path.abspath(path).replace('\\', '/')
    prefix = 'file://' if full.startswith('//') else 'file:' if full.startswith('/') else 'file:///'
    return prefix + urllib.parse.quote(full, safe='/:') + '?mode=' + mode


def _open_existing(path, mode='rw', **kwargs):
    return sqlite3.connect(_sqlite_uri(path, mode), uri=True, timeout=15, **kwargs)


def _path_key(path):
    return os.path.normcase(os.path.realpath(path))


def _pin_path():
    return os.path.join(state.DATA, 'backup', 'restore-source.pin')


def _load_pins():
    """None при повреждении списка. Ошибки доступа передаются вызывающему коду."""
    try:
        with open(_pin_path(), encoding='utf-8') as src:
            pins = json.load(src)
    except FileNotFoundError:
        return set()
    except (ValueError, RecursionError):
        return None
    if not isinstance(pins, list) or not all(isinstance(x, str) for x in pins):
        return None
    return set(pins)


def _read_pins():
    """Копии незавершённых восстановлений, их нельзя удалять. None: список прочитать не удалось."""
    try:
        return _load_pins()
    except OSError:
        return None


def _read_restore_pins():
    for delay in (0.05, 0.05, None):
        try:
            return _load_pins()
        except OSError as e:
            if delay is None:
                raise state.HttpError('Файл списка защищённых копий restore-source.pin занят или недоступен. '
                                      'Повторите восстановление после освобождения файла или проверки доступа.',
                                      500) from e
            time.sleep(delay)


def _archive_corrupt_pins():
    path = _pin_path()
    now = datetime.datetime.now()
    archived = '%s.corrupt.%s-%s' % (path, now.strftime('%Y%m%d-%H%M%S'), uuid.uuid4().hex)
    try:
        os.replace(path, archived)
    except OSError as e:
        raise state.HttpError('Не удалось сохранить повреждённый список защищённых копий restore-source.pin. '
                              'Проверьте доступ к папке резервных копий и повторите восстановление.', 500) from e
    print('[%s] Повреждённый список защищённых копий сохранён в %s' %
          (now.isoformat(timespec='seconds'), archived), file=sys.stderr, flush=True)


def _write_pins(pins):
    path = _pin_path()
    if not pins:
        with contextlib.suppress(FileNotFoundError):
            os.remove(path)
        return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = '%s.tmp.%d.%d' % (path, os.getpid(), threading.get_ident())
    try:
        with open(tmp, 'w', encoding='utf-8') as out:
            json.dump(sorted(pins), out)
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, path)
    finally:
        with contextlib.suppress(OSError):
            os.remove(tmp)


def _rotate_backups(bdir, keep_path=None):
    pins = _read_pins()
    if pins is None:  # Неизвестно, что защищено: лучше не удалять ничего.
        return
    if keep_path:  # Только что созданную копию не удаляем, даже если часы переводили назад.
        pins = pins | {_path_key(keep_path)}

    def drop(name):
        path = os.path.join(bdir, name)
        if _path_key(path) in pins:
            return
        try:
            os.remove(path)
        except OSError:
            pass

    daily = sorted(f for f in os.listdir(bdir) if state.BACKUP_NAME_RE.match(f))
    for old in daily[:-30]:
        drop(old)
    for pref, keep in (('tmr-manual-', 20), ('tmr-prerestore-', 10), ('tmr-premigrate-', 10), ('tmr-preimport-', 10)):
        extras = sorted(f for f in os.listdir(bdir) if f.startswith(pref) and state.SAFE_BACKUP_FILE_RE.match(f))
        for old in extras[:-keep]:
            drop(old)


def _mirror_backup_to_external(local_file, prefix='tmr', force=False):
    """Копирует проверенную локальную копию в дополнительную внешнюю папку, не ломая локальный бэкап при ошибке."""
    raw_dir = str(state.CONFIG.get('backup_dir') or '').strip()
    if not raw_dir or not local_file or not os.path.isfile(local_file):
        return None
    ext_dir = os.path.normpath(os.path.abspath(os.path.expanduser(raw_dir)))
    now_iso = datetime.datetime.now().isoformat(timespec='seconds')
    fname = os.path.basename(local_file)
    dst_file = os.path.join(ext_dir, fname)
    tmp_file = '%s.tmp.%d.%d' % (dst_file, os.getpid(), threading.get_ident())
    try:
        os.makedirs(ext_dir, exist_ok=True)
        # Источник незавершённого восстановления одноимённым файлом не подменяем.
        exists = os.path.exists(dst_file)
        pins = _read_pins() if exists else ()
        if pins is None:
            raise OSError('Замена внешней копии отменена: не удалось прочитать список защищённых копий.')
        pinned = exists and _path_key(dst_file) in pins
        if (force or not os.path.exists(dst_file)) and not pinned:
            shutil.copy2(local_file, tmp_file)
            os.replace(tmp_file, dst_file)
        _rotate_backups(ext_dir, dst_file)
        state.EXT_BACKUP_STATUS.update({'ok': True, 'error': '', 'at': now_iso})
        return dst_file
    except OSError as e:
        state.EXT_BACKUP_STATUS.update({'ok': False, 'error': str(e), 'at': now_iso})
        return None
    finally:
        if os.path.exists(tmp_file):
            try:
                os.remove(tmp_file)
            except OSError:
                pass


def backup_db(prefix='tmr', force=False, *, reserved=()):
    """Атомарная копия базы с проверкой целостности. Суточные копии ротируются (30 шт.).

    reserved: имена, занятые копиями в других папках. Новая копия с отметкой времени их не повторяет.
    """
    if not os.path.exists(state.DB_PATH):
        return None
    bdir = os.path.join(state.DATA, 'backup')
    os.makedirs(bdir, exist_ok=True)
    if prefix == 'tmr' and not force:
        target = os.path.join(bdir, 'tmr-%s.sqlite' % datetime.date.today().strftime('%Y%m%d'))
        need_write = not os.path.exists(target)
    else:
        stamp = datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
        target = os.path.join(bdir, '%s-%s.sqlite' % (prefix, stamp))
        idx = 1
        while os.path.exists(target) or os.path.basename(target) in reserved:
            target = os.path.join(bdir, '%s-%s-%d.sqlite' % (prefix, stamp, idx))
            idx += 1
        need_write = True
    if need_write:
        tmp_target = '%s.tmp.%d.%d' % (target, os.getpid(), threading.get_ident())
        src = None
        dst = None
        try:
            src = _open_existing(state.DB_PATH)
            dst = sqlite3.connect(tmp_target, timeout=15)
            src.backup(dst)
            chk = dst.execute('PRAGMA integrity_check').fetchone()
            if not chk or chk[0] != 'ok':
                raise RuntimeError('Ошибка проверки целостности копии: %s' % (chk[0] if chk else 'пусто'))
            dst.close()
            dst = None
            src.close()
            src = None
            os.replace(tmp_target, target)
        except Exception:
            if dst is not None:
                try:
                    dst.close()
                except Exception:
                    pass
            if src is not None:
                try:
                    src.close()
                except Exception:
                    pass
            if os.path.exists(tmp_target):
                try:
                    os.remove(tmp_target)
                except OSError:
                    pass
            raise
    _rotate_backups(bdir, target)
    if prefix in ('tmr', 'tmr-manual'):
        _mirror_backup_to_external(target, prefix=prefix, force=bool(need_write or force))
    return target


def _backup_kind(name):
    if state.BACKUP_NAME_RE.match(name):
        return 'daily'
    if name.startswith('tmr-manual-'):
        return 'manual'
    if name.startswith('tmr-prerestore-'):
        return 'prerestore'
    if name.startswith('tmr-preimport-'):
        return 'preimport'
    if name.startswith('tmr-premigrate-'):
        return 'premigrate'
    return 'other'


def _find_backup_file(name):
    if not isinstance(name, str) or not state.SAFE_BACKUP_FILE_RE.match(name):
        raise state.HttpError('Некорректное имя файла резервной копии', 400)
    candidates = [os.path.join(state.DATA, 'backup')]
    raw_ext = str(state.CONFIG.get('backup_dir') or '').strip()
    if raw_ext:
        candidates.append(os.path.expanduser(raw_ext))
    for base in candidates:
        base_norm = os.path.normpath(os.path.abspath(base))
        full = os.path.normpath(os.path.abspath(os.path.join(base_norm, name)))
        if os.path.dirname(full) == base_norm and os.path.isfile(full):
            return full
    raise state.HttpError('Резервная копия не найдена', 404)


def _growth_info(local_dir):
    """Рост базы и копий для экрана настроек. None, если посчитать не удалось: тогда экран строку не показывает."""
    try:
        files = total = 0
        if os.path.isdir(local_dir):
            with os.scandir(local_dir) as entries:
                for entry in entries:
                    with contextlib.suppress(FileNotFoundError):  # Временный файл успели убрать.
                        if entry.is_file():
                            total += entry.stat().st_size
                            files += 1
        with contextlib.closing(_open_existing(state.DB_PATH)) as con:
            live, history = con.execute('SELECT (SELECT total(length(CAST(data AS BLOB))) FROM rec), '
                                        '(SELECT total(length(CAST(data AS BLOB))) FROM history)').fetchone()
    except (sqlite3.Error, OSError):
        return None
    return {
        'historyShare': history * 100.0 / (live + history) if live + history else 0.0,
        'localBytes': int(total),
        'localFiles': files,
    }


def backups_info():
    local_dir = os.path.normpath(os.path.abspath(os.path.join(state.DATA, 'backup')))
    raw_ext = str(state.CONFIG.get('backup_dir') or '').strip()
    ext_dir = os.path.normpath(os.path.abspath(os.path.expanduser(raw_ext))) if raw_ext else ''
    items = {}

    def scan(bdir, key):
        if not bdir or not os.path.isdir(bdir):
            return
        try:
            names = os.listdir(bdir)
        except OSError:
            return
        for fname in names:
            if not state.SAFE_BACKUP_FILE_RE.match(fname):
                continue
            full = os.path.join(bdir, fname)
            if not os.path.isfile(full):
                continue
            try:
                st = os.stat(full)
            except OSError:
                continue
            rec = items.get(fname)
            mtime_iso = datetime.datetime.fromtimestamp(st.st_mtime).isoformat(timespec='seconds')
            if rec is None:
                items[fname] = {
                    'name': fname,
                    'kind': _backup_kind(fname),
                    'size': int(st.st_size),
                    'mtime': mtime_iso,
                    '_ts': st.st_mtime,
                    'inLocal': key == 'local',
                    'inExtra': key == 'extra',
                }
            else:
                # Восстанавливается локальный файл, поэтому дата и размер в списке — его, а не одноимённого внешнего.
                rec['inLocal' if key == 'local' else 'inExtra'] = True

    scan(local_dir, 'local')
    ext_err = ''
    if ext_dir:
        try:
            if not os.path.isdir(ext_dir):
                ext_err = 'Папка не найдена: ' + ext_dir
            else:
                scan(ext_dir, 'extra')
        except OSError as e:
            ext_err = str(e)
    extra_ok = None
    if ext_dir:
        if ext_err:
            extra_ok = False
        elif state.EXT_BACKUP_STATUS['ok'] is False:
            extra_ok = False
            ext_err = state.EXT_BACKUP_STATUS['error']
        else:
            extra_ok = True

    lst = sorted(items.values(), key=lambda x: (x['_ts'], x['name']), reverse=True)[:50]
    for it in lst:
        it.pop('_ts', None)
    db_size = os.path.getsize(state.DB_PATH) if os.path.exists(state.DB_PATH) else 0
    return {
        'dbSize': int(db_size),
        'localDir': local_dir,
        'extraDir': ext_dir,
        'extraOk': extra_ok,
        'extraError': ext_err,
        'extraAt': state.EXT_BACKUP_STATUS['at'],
        'backups': lst,
        'growth': _growth_info(local_dir),
    }


def export_sqlite_snapshot_bytes():
    """Возвращает консистентную копию текущей БД в виде байтов .sqlite."""
    if not os.path.exists(state.DB_PATH):
        raise state.HttpError('Файл базы данных ещё не создан', 404)
    fd, tmp_path = tempfile.mkstemp(suffix='.sqlite')
    os.close(fd)
    src = None
    dst = None
    try:
        src = _open_existing(state.DB_PATH)
        dst = sqlite3.connect(tmp_path, timeout=15)
        src.backup(dst)
        chk = dst.execute('PRAGMA integrity_check').fetchone()
        if not chk or chk[0] != 'ok':
            raise RuntimeError('Ошибка проверки целостности БД')
        dst.close()
        dst = None
        src.close()
        src = None
        with open(tmp_path, 'rb') as f:
            return f.read()
    finally:
        if dst is not None:
            try:
                dst.close()
            except Exception:
                pass
        if src is not None:
            try:
                src.close()
            except Exception:
                pass
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass


def configure_backup_dir(raw_dir):
    if raw_dir is None:
        raw_dir = ''
    if not isinstance(raw_dir, str) or len(raw_dir) > 500 or '\x00' in raw_dir:
        raise state.HttpError('Некорректный путь к папке', 422)
    val = raw_dir.strip()
    if not val:
        state.save_config_updates({'backup_dir': ''})
        state.EXT_BACKUP_STATUS.update({'ok': None, 'error': '', 'at': ''})
        return backups_info()
    norm = os.path.normpath(os.path.abspath(os.path.expanduser(val)))
    forbidden = {
        os.path.normcase(os.path.normpath(os.path.abspath(p)))
        for p in (state.ROOT, state.DATA, os.path.join(state.DATA, 'backup'))
    }
    if os.path.normcase(norm) in forbidden:
        raise state.HttpError('Выберите отдельную папку вне каталога базы программы (например, на другом диске или в облаке)', 422)
    try:
        os.makedirs(norm, exist_ok=True)
        probe = os.path.join(norm, '.tmr_write_test_%d_%d' % (os.getpid(), threading.get_ident()))
        with open(probe, 'w', encoding='utf-8') as f:
            f.write('ok')
        os.remove(probe)
    except OSError as e:
        raise state.HttpError('Нет доступа для записи в папку: %s' % e, 422)
    state.save_config_updates({'backup_dir': norm})
    with state.LOCK:
        if os.path.exists(state.DB_PATH):
            today_local = backup_db()
            if today_local:
                _mirror_backup_to_external(today_local, prefix='tmr', force=True)
    return backups_info()


def _bump_epoch_value(old_ep, cur_ep):
    nums = [1]
    for v in (old_ep, cur_ep):
        s = str(v or '').strip()
        if s.isdigit():
            nums.append(int(s))
    return str(max(nums) + 1)


def _load_backup(path, staged):
    """Снимок выбранной копии в приватную базу. Файл открывается только для чтения и не создаётся."""
    if not os.path.isfile(path):
        raise state.HttpError('Резервная копия не найдена', 404)
    # Чтение копии в режиме WAL оставляет рядом пустые служебные файлы. Убираем только созданные нами.
    created = [path + tail for tail in ('-wal', '-shm') if not os.path.exists(path + tail)]
    try:
        with contextlib.closing(_open_existing(path, 'ro')) as src:
            src.backup(staged)
    except sqlite3.Error as e:
        raise state.HttpError('Невозможно прочитать файл копии: %s' % e, 422)
    finally:
        wal = path + '-wal'
        with contextlib.suppress(OSError):
            if not os.path.exists(wal) or (wal in created and not os.path.getsize(wal)):
                for extra in created:
                    with contextlib.suppress(OSError):
                        os.remove(extra)


def _check_backup(staged):
    """Проверяется тот самый снимок, который потом заменит рабочую базу."""
    foreign = 'Файл не является базой данных «Анализ кормления»'

    def columns(table):
        return {r[1] for r in staged.execute('PRAGMA table_info(%s)' % table)}

    try:
        chk = staged.execute('PRAGMA integrity_check').fetchone()
        if not chk or chk[0] != 'ok':
            raise state.HttpError('Файл копии повреждён (integrity_check)', 422)
        if (not {'id', 'kind', 'data', 'rev', 'updated_at', 'author', 'deleted'} <= columns('rec')
                or not {'k', 'v'} <= columns('meta')
                or not staged.execute("SELECT 1 FROM meta WHERE k='db_id' AND v != ''").fetchone()):
            raise state.HttpError(foreign, 422)
        history = columns('history')
        if history and not {'id', 'rev', 'data', 'updated_at', 'author', 'deleted', 'replaced_at'} <= history:
            raise state.HttpError(foreign, 422)
        if staged.execute('PRAGMA user_version').fetchone()[0] > state.SCHEMA_VERSION:
            raise state.HttpError('Копия создана более новой версией программы. Сначала обновите программу.', 422)
    except sqlite3.DatabaseError as e:
        raise state.HttpError('Невозможно прочитать файл копии: %s' % e, 422)


def _live_identity(con):
    return sorted(tuple(r) for r in con.execute(
        "SELECT k,v FROM meta WHERE k IN ('db_id','epoch','server_seq','history_stamp')"))


def _abandon_copy(before):
    """True: рабочая база прежняя и останется такой после восстановления журнала SQLite."""
    try:
        with contextlib.closing(_open_existing(state.DB_PATH, isolation_level=None)) as con:
            con.execute('PRAGMA synchronous = FULL')
            con.execute('BEGIN IMMEDIATE')
            if _live_identity(con) != before:
                return False
            # Новая фиксация ложится в WAL поверх недописанной копии, и та уже не оживёт после сбоя.
            con.execute("INSERT OR REPLACE INTO meta VALUES('restore_aborted',?)", (uuid.uuid4().hex,))
            con.execute('COMMIT')
        return True
    except (sqlite3.Error, OSError):
        return False


def _copy_database(src, dst):
    dst.execute('PRAGMA synchronous = FULL')
    src.backup(dst)


def _apply_copy(staged, old_ep, live_existed):
    """Меняет поколение снимка и атомарно переносит его в рабочую базу."""
    from srv import dairyplan_store as store
    markers = [(p, store.snapshot_marker(p)) for p in (db._history_path(), store._marker_path())]
    before = None
    copying = False
    try:
        with staged:
            store.prepare_restore(staged, old_ep)
            db.checkpoint_history(staged)
        if live_existed:
            with contextlib.closing(_open_existing(state.DB_PATH)) as dst:
                before = _live_identity(dst)
                copying = True
                _copy_database(staged, dst)
        else:
            try:
                # Обычный connect здесь намерен: заодно отбрасывается журнал от пропавшего файла.
                with contextlib.closing(sqlite3.connect(state.DB_PATH, timeout=15)) as dst:
                    _copy_database(staged, dst)
            except BaseException:
                with contextlib.suppress(OSError):
                    os.remove(state.DB_PATH)  # До восстановления файла не было.
                raise
    except BaseException as e:
        unchanged = not copying or _abandon_copy(before)
        if unchanged:
            for path, prior in markers:
                if prior is not store.UNKNOWN:
                    try:
                        store.put_marker(path, prior)
                    except OSError:
                        pass  # Останется расхождение: при открытии потребуется сверка.
        if not isinstance(e, Exception):
            raise
        outcome = ('Текущая база не изменена.' if unchanged else
                   'Состояние базы неизвестно. Перезапустите программу и проверьте записи.')
        raise state.HttpError('Не удалось восстановить копию (%s). %s Выбранная копия сохранена.' % (e, outcome),
                              500) from e


def _external_names():
    raw = str(state.CONFIG.get('backup_dir') or '').strip()
    if not raw:
        return set()
    try:
        return set(os.listdir(os.path.expanduser(raw)))
    except OSError:
        return set()


def restore_backup_file(name):
    from srv import dairyplan
    # Экспорт может читать проекцию DairyPlan под LOCK.
    with state.EXPORT_LOCK, dairyplan.LOCAL_LIFECYCLE, state.LOCK:
        # Путь определяется один раз: дальше одноимённый файл из другой папки его не заменит.
        src_path = _find_backup_file(name)
        pins = _read_restore_pins()
        staged = sqlite3.connect('', timeout=15)
        staged.row_factory = sqlite3.Row
        try:
            # Сначала снимок и его проверка, и только потом страховочная копия с ротацией.
            _load_backup(src_path, staged)
            _check_backup(staged)
            live_existed = os.path.exists(state.DB_PATH)
            old_ep = '1'
            if live_existed:
                if os.path.samefile(src_path, state.DB_PATH):
                    raise state.HttpError('Выбрана сама рабочая база, а не резервная копия', 422)
                with db.db_tx(write=False) as con:
                    old_ep = db.db_epoch(con)
                    page = con.execute('PRAGMA page_size').fetchone()[0]
                if staged.execute('PRAGMA page_size').fetchone()[0] != page:
                    raise state.HttpError('Копия несовместима с рабочей базой (другой размер страницы)', 422)

            if pins is None:
                _archive_corrupt_pins()
                pins = set()
            _write_pins(pins | {_path_key(src_path)})
            pre = None
            if live_existed:
                pre = backup_db(prefix='tmr-prerestore', force=True,
                                reserved=_external_names() | {os.path.basename(src_path)})
                if not pre or not os.path.isfile(pre):
                    raise state.HttpError('Не удалось создать страховочную копию. Текущая база не изменена.', 500)

            options = state.CONFIG.get('dairyplan')
            if isinstance(options, dict) and options.get('_localCombined'):
                from srv import dairyplan_local_agent
                # Только сигнал. Ожидать завершения под LOCK нельзя.
                dairyplan_local_agent.interrupt(state.DATA)
            _apply_copy(staged, old_ep, live_existed)
        finally:
            staged.close()

        try:
            db.init_db()
            with db.db_tx(write=False) as con:
                new_ep = db.db_epoch(con)
                did = db.db_id(con)
                rev = db.get_server_seq(con)
        except Exception as e:
            raise state.HttpError('Копия уже перенесена в базу, но открыть её не удалось (%s). Перезапустите программу. '
                                  'Выбранная и страховочная копии сохранены.' % e, 500) from e
        with contextlib.suppress(OSError):
            _write_pins(set())  # Восстановление завершено, дальше действует обычный срок хранения.
        return {
            'ok': True,
            'restored': os.path.basename(src_path),
            'preRestore': os.path.basename(pre) if pre else '',
            'dbId': did,
            'epoch': new_ep,
            'rev': rev,
        }
