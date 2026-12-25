# -*- coding: utf-8 -*-
"""Атомарное резервное копирование, ротация, внешнее зеркало и восстановление SQLite."""
import datetime
import os
import shutil
import sqlite3
import tempfile
import threading

from srv import db, state


def _rotate_backups(bdir):
    daily = sorted(f for f in os.listdir(bdir) if state.BACKUP_NAME_RE.match(f))
    for old in daily[:-30]:
        try:
            os.remove(os.path.join(bdir, old))
        except OSError:
            pass
    for pref, keep in (('tmr-manual-', 20), ('tmr-prerestore-', 10), ('tmr-premigrate-', 10), ('tmr-preimport-', 10)):
        extras = sorted(f for f in os.listdir(bdir) if f.startswith(pref) and state.SAFE_BACKUP_FILE_RE.match(f))
        for old in extras[:-keep]:
            try:
                os.remove(os.path.join(bdir, old))
            except OSError:
                pass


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
        if force or not os.path.exists(dst_file):
            shutil.copy2(local_file, tmp_file)
            os.replace(tmp_file, dst_file)
        _rotate_backups(ext_dir)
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


def backup_db(prefix='tmr', force=False):
    """Атомарная копия базы с проверкой целостности. Суточные копии ротируются (30 шт.)."""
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
        while os.path.exists(target):
            target = os.path.join(bdir, '%s-%s-%d.sqlite' % (prefix, stamp, idx))
            idx += 1
        need_write = True
    if need_write:
        tmp_target = '%s.tmp.%d.%d' % (target, os.getpid(), threading.get_ident())
        src = None
        dst = None
        try:
            src = sqlite3.connect(state.DB_PATH, timeout=15)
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
    _rotate_backups(bdir)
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
                rec['inLocal' if key == 'local' else 'inExtra'] = True
                if st.st_mtime > rec['_ts']:
                    rec['_ts'] = st.st_mtime
                    rec['mtime'] = mtime_iso
                    rec['size'] = int(st.st_size)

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
        src = sqlite3.connect(state.DB_PATH, timeout=15)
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


def restore_backup_file(name):
    src_path = _find_backup_file(name)
    with state.LOCK, state.EXPORT_LOCK:
        chk_con = None
        try:
            chk_con = sqlite3.connect(src_path, timeout=15)
            chk = chk_con.execute('PRAGMA integrity_check').fetchone()
            if not chk or chk[0] != 'ok':
                raise state.HttpError('Файл копии повреждён (integrity_check)', 422)
            has_rec = chk_con.execute("select 1 from sqlite_master where type='table' and name='rec'").fetchone()
            if has_rec is None:
                raise state.HttpError('Файл не является базой данных «Анализ кормления»', 422)
        except sqlite3.DatabaseError as e:
            raise state.HttpError('Невозможно прочитать файл копии: %s' % e, 422)
        finally:
            if chk_con is not None:
                try:
                    chk_con.close()
                except Exception:
                    pass

        old_ep = '1'
        if os.path.exists(state.DB_PATH):
            with db.db_tx(write=False) as con:
                old_ep = db.db_epoch(con)
        pre = backup_db(prefix='tmr-prerestore', force=True)

        src = None
        dst = None
        try:
            src = sqlite3.connect(src_path, timeout=15)
            dst = sqlite3.connect(state.DB_PATH, timeout=15)
            src.backup(dst)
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

        db.init_db()
        with db.db_tx(write=True) as con:
            restored_ep = db.db_epoch(con)
            new_ep = _bump_epoch_value(old_ep, restored_ep)
            con.execute("insert or replace into meta (k, v) values ('epoch', ?)", (new_ep,))
            did = db.db_id(con)
            rev = db.get_server_seq(con)
        return {
            'ok': True,
            'restored': os.path.basename(src_path),
            'preRestore': os.path.basename(pre) if pre else '',
            'dbId': did,
            'epoch': new_ep,
            'rev': rev,
        }
