# -*- coding: utf-8 -*-
"""Общее состояние, пути, константы и конфигурация сервера."""
import json
import os
import re
import sys
import threading
import time

VERSION = '2.3.17'
LOCAL_ONLY = os.environ.get('TMR_LOCAL_ONLY') == '1'
SCHEMA_VERSION = 3
FROZEN = bool(getattr(sys, 'frozen', False))
ROOT = os.path.dirname(os.path.abspath(sys.executable)) if FROZEN else os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BUNDLE = os.path.normpath(getattr(sys, '_MEIPASS', ROOT)) if FROZEN else ROOT
STATIC = os.path.normpath(os.path.join(BUNDLE, 'static'))
DATA = os.environ.get('TMR_DATA_DIR') or os.path.join(ROOT, 'data')
DB_PATH = os.path.join(DATA, 'tmr.sqlite')

MAX_BODY = 8 * 1024 * 1024
MAX_RECORDS_PER_PUSH = 2000
SOCKET_TIMEOUT = 60

LOCK = threading.Lock()
EXPORT_LOCK = threading.Lock()
UPDATE_LOCK = threading.Lock()
NET_LOCK = threading.Lock()
# Только цикл «прочитать — изменить — записать» config.json. Внутри него другие блокировки не берутся.
CONFIG_LOCK = threading.Lock()
NET_REFRESH_TS = 0.0
CONFIG_ERROR = None
NO_CONSOLE = False
LOG_PATH = None
LAUNCH_ARGS = []
SHUTDOWN_HOOK = None
NET_INFO = {'port': None, 'addrs': [], 'vpn': False}

VALID_KINDS = ('session', 'intake', 'manure', 'dm', 'walk', 'event', 'kepler_day', 'shift', 'settings')
VALID_STAGES = ('fresh', 'lact', 'dry', 'dry1', 'dry2', 'heif_3_6', 'heif_6_9', 'heif_9_12', 'heif_12')
VALID_HEADS_SOURCES = ('snapshot', 'leftovers', 'current', 'manual', 'prev')
VALID_EVENT_TYPES = ('pit_layer', 'weather', 'ration', 'knives', 'regroup', 'equipment', 'fix')
EVENT_TYPE_TO_RU = {
    'pit_layer': 'Новый слой ямы',
    'weather': 'Погода (дождь / жара)',
    'ration': 'Смена рациона',
    'knives': 'Заточка / замена ножей',
    'regroup': 'Перегруппировка',
    'equipment': 'Ремонт / сбой техники',
    'fix': 'Корректирующая мера',
}
TIME_HM_RE = re.compile(r'^(?:[01]\d|2[0-3]):[0-5]\d$')
STAGE_TO_RU = {
    'fresh': 'Новотел',
    'lact': 'Дойные',
    'dry1': 'Сух 1',
    'dry2': 'Сух 2',
    'dry': 'Сухостой',
    'heif_3_6': 'Телята 3–6 мес.',
    'heif_6_9': 'Молодняк 6–9 мес.',
    'heif_9_12': 'Молодняк 9–12 мес.',
    'heif_12': 'Тёлки > 12 мес. / нетели',
}

ID_RE = re.compile(r'^[A-Za-z0-9._-]{1,80}$')
DATE_RE = re.compile(r'^\d{4}-\d{2}-\d{2}$')
BACKUP_NAME_RE = re.compile(r'^tmr-\d{8}\.sqlite$')
SAFE_BACKUP_FILE_RE = re.compile(r'^tmr(?:-[a-z]+)?-\d{8}(?:-\d{6})?(?:-\d+)?\.sqlite$')
EXT_BACKUP_STATUS = {'ok': None, 'error': '', 'at': ''}
KEPLER_DEFAULT_URL = 'https://farm.gstar.su'
CSP_HTML = (
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'"
)


class HttpError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


for extra in (os.path.join(BUNDLE, 'vendor'), BUNDLE, ROOT, os.path.dirname(ROOT)):
    if extra not in sys.path:
        sys.path.append(extra)


def load_config():
    global CONFIG_ERROR
    CONFIG_ERROR = None
    cfg = {
        'port': 8090,
        'backup_dir': '',
        'telegram': {},
        'kepler': {'url': KEPLER_DEFAULT_URL, 'token': ''},
        'update': {'repo': 'Ertt87/penn-tmr', 'api_base': 'https://api.github.com', 'token': ''},
    }
    path = os.environ.get('TMR_CONFIG_PATH') or os.path.join(ROOT, 'config.json')
    if os.path.exists(path):
        try:
            with open(path, encoding='utf-8-sig') as f:
                user = json.load(f)
            if not isinstance(user, dict):
                raise ValueError('корень config.json должен быть объектом {...}')
            cfg.update({k: v for k, v in user.items() if k not in ('telegram', 'kepler', 'update')})
            if isinstance(user.get('telegram'), dict):
                cfg['telegram'].update(user['telegram'])
            if isinstance(user.get('kepler'), dict):
                cfg['kepler'].update(user['kepler'])
            if isinstance(user.get('update'), dict):
                cfg['update'].update(user['update'])
        except (OSError, ValueError) as e:
            CONFIG_ERROR = str(e)
    return cfg


def _replace_config(tmp_path, path):
    # Чтение config.json в другом потоке или антивирус ненадолго запрещают замену в Windows.
    for attempt in range(6):
        try:
            os.replace(tmp_path, path)
            return
        except PermissionError:
            if attempt == 5:
                raise
            time.sleep(0.05)


def save_config_updates(patch):
    """Атомарно обновляет разделы config.json рядом с приложением, затем текущий словарь CONFIG.

    На диск попадают прежнее содержимое файла и patch. Остальной CONFIG не выгружается: в нём бывают
    ключи, которые программа хранит только в защищённом виде. При ошибке записи память не меняется.
    """
    path = os.environ.get('TMR_CONFIG_PATH') or os.path.join(ROOT, 'config.json')
    patch = dict(patch)
    with CONFIG_LOCK:
        if os.path.exists(path):
            with open(path, encoding='utf-8-sig') as f:
                cur = json.load(f)
            if not isinstance(cur, dict):
                raise ValueError('корень config.json должен быть объектом {...}')
        else:
            cur = {'port': CONFIG.get('port', 8090)}
        cur.update(patch)
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        tmp_path = '%s.tmp.%d.%d' % (path, os.getpid(), threading.get_ident())
        try:
            with open(tmp_path, 'w', encoding='utf-8') as f:
                json.dump(cur, f, ensure_ascii=False, indent=2)
                f.flush()
                os.fsync(f.fileno())
            _replace_config(tmp_path, path)
        finally:
            if os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass
        CONFIG.update(patch)


CONFIG = load_config()
