"""Локальные действия в сеансе Windows, где запущен TMR."""
import ctypes
from ctypes import wintypes as wt
import os
import threading

from srv.dairyplan_rules import Error

_dialog = threading.Lock()


class _Blob(ctypes.Structure):
    _fields_ = [('size', wt.DWORD), ('data', ctypes.c_void_p)]


def protect(data, *, decrypt=False):
    """DPAPI CurrentUser. Ни машинного ключа, ни отката к открытому тексту."""
    if os.name != 'nt':
        raise OSError('Требуется защита профиля Windows')
    raw = ctypes.create_string_buffer(data)
    src = _Blob(len(data), ctypes.addressof(raw))
    out = _Blob()
    api = ctypes.WinDLL('crypt32', use_last_error=True)
    fn = api.CryptUnprotectData if decrypt else api.CryptProtectData
    # CRYPTPROTECT_UI_FORBIDDEN
    if not fn(ctypes.byref(src), None, None, None, None, 1, ctypes.byref(out)):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return ctypes.string_at(out.data, out.size)
    finally:
        ctypes.memset(out.data, 0, out.size)
        ctypes.windll.kernel32.LocalFree(ctypes.c_void_p(out.data))


class _OpenFileName(ctypes.Structure):
    _fields_ = [
        ('size', wt.DWORD), ('owner', wt.HWND), ('instance', wt.HINSTANCE),
        ('filter', wt.LPCWSTR), ('customFilter', wt.LPWSTR), ('maxCustomFilter', wt.DWORD),
        ('filterIndex', wt.DWORD), ('file', wt.LPWSTR), ('maxFile', wt.DWORD),
        ('fileTitle', wt.LPWSTR), ('maxFileTitle', wt.DWORD), ('initialDir', wt.LPCWSTR),
        ('title', wt.LPCWSTR), ('flags', wt.DWORD), ('fileOffset', wt.WORD),
        ('fileExtension', wt.WORD), ('defExt', wt.LPCWSTR), ('customData', wt.LPARAM),
        ('hook', ctypes.c_void_p), ('templateName', wt.LPCWSTR), ('reserved', ctypes.c_void_p),
        ('reserved2', wt.DWORD), ('flagsEx', wt.DWORD),
    ]


def _pick():
    value = ctypes.create_unicode_buffer(32768)
    options = _OpenFileName()
    options.size = ctypes.sizeof(options)
    options.filter = 'Отчёт DairyPlan (*.tsv)\0*.tsv\0\0'
    options.title = 'Анализ кормления — выберите местный файл Combined.tsv'
    options.file = ctypes.cast(value, wt.LPWSTR)
    options.maxFile = len(value)
    # EXPLORER | FILEMUSTEXIST | PATHMUSTEXIST | NOCHANGEDIR | HIDEREADONLY | DONTADDTORECENT
    options.flags = 0x80000 | 0x1000 | 0x800 | 8 | 4 | 0x2000000
    dialog = ctypes.windll.comdlg32
    if dialog.GetOpenFileNameW(ctypes.byref(options)):
        return value.value
    if dialog.CommDlgExtendedError():
        raise OSError()
    return ''


def prompt(action, detail=''):
    """Не держать блокировку базы во время ожидания ответа человека."""
    if os.name != 'nt' or not _dialog.acquire(blocking=False):
        raise Error('Окно Windows недоступно или уже открыто. Повторите позже.', 'unavailable', 409)
    try:
        if action == 'pick':
            return _pick()
        messages = {
            'setup': 'Создать ключи и включить проверочный приём DairyPlan?\n' + detail,
            'manage': detail,
            'preview': 'Проверить даты в локальном отчёте Combined.tsv?\n' + detail,
            'start': 'Запустить встроенный агент DairyPlan?',
            'connection': 'Скачать файл подключения с секретным ключом агента DairyPlan? '
                          'Храните файл в закрытом месте и удалите после переноса.',
        }
        text = messages[action] + '\n\nЕсли вы не запрашивали это действие в приложении, нажмите «Нет».'
        # YESNO | ICONWARNING | DEFBUTTON2 | SETFOREGROUND | TOPMOST
        answer = ctypes.windll.user32.MessageBoxW(None, text, 'Анализ кормления — DairyPlan', 0x50134)
        if not answer:
            raise OSError()
        if answer != 6:
            raise Error('Действие отменено на компьютере с базой.', 'forbidden', 403)
    except OSError:
        raise Error('Не удалось открыть окно Windows. Повторите действие на компьютере с базой.', 'unavailable', 409) from None
    finally:
        _dialog.release()
