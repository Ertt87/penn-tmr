"""Проверка передачи настроек и запуск штатного EXE из мастера."""

from copy import deepcopy
from dataclasses import dataclass, field
import http.client
from ipaddress import ip_address
import json
import os
from pathlib import Path
import re
import ssl
import subprocess
import tempfile
from urllib.parse import urlencode, urlsplit
import uuid

from dairyplan_agent import archive as archive_reader, reports
from dairyplan_agent.config import ConfigError, decode_json, iso_day, load, read_json, read_token, require, validate_url
from dairyplan_agent.journal import AlreadyRunning, Journal, exclusive, fingerprint
from dairyplan_agent.transport import calendar_fields, calendar_issue, farm_day


PROFILE = 'agent.json'
HANDOFF = 'DairyPlan-Настройки.json'
CONNECTION_GLOB = '*.connection*.json'
IDENTITY = ('sourceId', 'sourceEpoch', 'streamId', 'scope')
MODES = {'archive': 'Сверка архивного дня', 'passive': 'Чтение готового Combined'}
FORMATS = {'iso': ('%Y-%m-%d', '%H:%M:%S', '.'), 'compact': ('%Y%m%d', '%H:%M', ',')}
JOURNALS = {'archive': 'data/archive.sqlite', 'passive': 'data/agent.sqlite'}
REPORT_NAMES = {'combined': 'Combined.tsv', 'sessions': 'MSes.tsv', 'groups': 'Groups.tsv'}


@dataclass(frozen=True)
class Prepared:
    config: dict
    token: str = field(repr=False)
    ca: bytes | None


@dataclass(frozen=True)
class ConnectionFile:
    binding: dict
    versions: list
    token: str = field(repr=False)


@dataclass(frozen=True)
class OpenProfile:
    path: Path
    config: dict
    raw: bytes


def local_path(value, label):
    text = os.fspath(value)
    path = Path(text)
    require(path.is_absolute() and not text.startswith(('\\\\', '//')) and ':' not in text[len(path.drive):],
            f'{label}: укажите полный путь на локальном диске.')
    path = path.resolve()
    require(not str(path).startswith(('\\\\', '//')), f'{label}: нужен локальный путь.')
    return path


def connection_address(value):
    message = ('Укажите согласованный HTTPS-адрес с именем или IP из сертификата, '
               'без учётных данных, пути, параметров и фрагмента.')
    try:
        require(isinstance(value, str) and value.isascii() and
                not re.search(r'[\\%?#\x00-\x20\x7f]', value), message)
        address = urlsplit(validate_url(value))
        require(address.scheme == 'https' and not address.netloc.endswith(':'), message)
        if address.netloc.startswith('['):
            require(re.fullmatch(r'\[[0-9a-fA-F:.]+\](?::[0-9]+)?', address.netloc), message)
        host = address.hostname
        try:
            ip = ip_address(host)
        except ValueError:
            labels = host.split('.')
            require(not address.netloc.startswith('[') and len(host) <= 253 and
                    not re.fullmatch(r'[0-9.]+', host) and
                    all(re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', label) for label in labels), message)
        else:
            host = f'[{ip}]' if ip.version == 6 else str(ip)
        port = f':{address.port}' if address.port not in (443, None) else ''
        return f'https://{host}{port}'
    except ValueError:
        raise ConfigError(message) from None


def leaf(value, label):
    require(value and value == value.strip(' .') and not re.search(r'[<>:"/\\|?*\x00-\x1f]', value)
            and not os.path.isreserved(value), f'{label}: укажите допустимое имя без папок.')
    return value


def json_file(value, label):
    require(value, f'{label}: выберите файл, полученный от администратора.')
    try:
        return read_json(local_path(value, label))[0]
    except (OSError, ValueError, RecursionError):
        raise ConfigError(f'{label}: нужен читаемый JSON в UTF-8. Запросите свежую копию у администратора.') from None


def binding(value):
    require(isinstance(value, dict) and set(value) == {'dbId', 'epoch'} and
            all(isinstance(x, str) and x.strip() and len(x) <= 200 for x in value.values()),
            'Привязка должна содержать строки dbId и epoch. Получите binding.json у администратора.')
    return value


def calendar(value):
    from dairyplan_agent.config import validate_version

    versions = [value] if isinstance(value, dict) else value
    require(isinstance(versions, list) and versions, 'Администратор должен зарегистрировать календарь источника.')
    try:
        for index, version in enumerate(versions, 1):
            validate_version(version, index)
            if index > 1:
                prior = versions[index - 2]
                require(version['from'] > prior['from'] and all(
                    version[key] == prior[key] for key in (*IDENTITY, 'offset', 'dayStart')),
                    'Нарушены порядок версий или постоянные параметры источника.')
    except ValueError as exc:
        message = str(exc) if isinstance(exc, ConfigError) else 'Проверьте даты начала действия.'
        raise ConfigError(f'Календарь должен исправить администратор. {message}') from None
    return versions


def unpack_settings(value):
    require(isinstance(value, dict) and set(value) == {'format', 'binding', 'versions'} and
            value['format'] == 'dairyplan-pilot-setup-1', 'Выберите пакет, выгруженный мастером на ПК приёмника.')
    return binding(value['binding']), calendar(value['versions'])


def transferred(package, binding_path, calendar_path):
    if package:
        return unpack_settings(json_file(package, 'Пакет настроек'))
    return binding(json_file(binding_path, 'Привязка')), calendar(json_file(calendar_path, 'Календарь'))


def read_connection(filename):
    try:
        value, _ = read_json(local_path(filename, 'Файл подключения'), limit=1048576)
    except (OSError, ValueError, RecursionError):
        raise ConfigError('Не удалось прочитать файл подключения. Скачайте свежий файл из мастера TMR.') from None
    required = {'schema', 'dbId', 'epoch', 'versions', 'agentToken'}
    require(isinstance(value, dict) and value.keys() == required and
            type(value['schema']) is int and value['schema'] == 1,
            'Выберите поддерживаемый файл подключения из TMR. Для прежних файлов откройте пакет администратора.')
    token = value['agentToken']
    require(isinstance(token, str) and re.fullmatch(r'[!-~]{32,512}', token),
            'В файле отсутствует действительный ключ агента. Получите свежий файл из TMR.')
    try:
        bind = binding({key: value[key] for key in ('dbId', 'epoch')})
    except ConfigError:
        raise ConfigError('Неверная привязка приёмника. Скачайте свежий файл подключения из TMR.') from None
    require(isinstance(value['versions'], list), 'Версии календаря должны быть списком. Получите свежий файл из TMR.')
    versions = calendar(value['versions'])
    require(all(text.isprintable() and text.strip() == text for text in bind.values()),
            'Файл содержит неверную привязку. Получите свежий файл из TMR.')
    # Содержимое из файла не должно переносить ключ в настройки или журнал приёмника.
    escaped_token = json.dumps(token)[1:-1]
    require(escaped_token not in json.dumps([bind, versions]),
            'Файл содержит ключ в настройках. Получите свежий файл из TMR.')
    return ConnectionFile(bind, versions, token)


def connection_plan(connection, address, ca_path, *, allow_loopback=False, **options):
    require(connection is not None, 'Сначала нажмите «Открыть файл подключения…» и выберите файл из мастера TMR.')
    require(address, 'Укажите согласованный HTTPS-адрес приёмника от администратора.')
    if allow_loopback and address.startswith(('http://127.0.0.1:', 'http://[::1]:')):
        address = validate_url(address)
    else:
        address = connection_address(address)
    require(connection.token.casefold() not in address.casefold(), 'В поле адреса укажите только HTTPS-адрес приёмника.')
    ca = read_ca(ca_path, address)
    if ca is not None:
        require(re.fullmatch(rb'\s*(?:-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+'
                             rb'-----END CERTIFICATE-----\s*)+', ca),
                'Используйте публичный PEM доверия, полученный от администратора.')
        make_context(ca, strict=True)
    return make_plan(enabled_binding=connection.binding, versions=connection.versions, address=address,
                     credentials=(connection.token, ca), **options)


def request(url, target, *, token=None, context=None, timeout=5):
    address = urlsplit(url)
    if address.scheme == 'https':
        conn = http.client.HTTPSConnection(address.hostname, address.port, timeout=timeout, context=context)
    else:
        conn = http.client.HTTPConnection(address.hostname, address.port, timeout=timeout)
    try:
        headers = {'Accept': 'application/json'}
        if token is not None:
            headers['Authorization'] = 'Bearer ' + token
        conn.request('GET', '/api/dairyplan/' + target, headers=headers)
        response = conn.getresponse()
        if 300 <= response.status < 400:
            raise ConfigError('Приёмник вернул перенаправление. Уточните прямой адрес DairyPlan в TMR.')
        body = response.read(1048577)
        if response.headers.get_content_type() != 'application/json' or len(body) > 1048576:
            return response.status, {}
        result = decode_json(body)
        require(isinstance(result, dict), 'Приёмник вернул неподходящий ответ. Проверьте адрес и порт.')
        return response.status, result
    except ssl.SSLCertVerificationError:
        raise ConfigError('HTTPS: сертификат не подтверждён. Проверьте публичный PEM, имя/IP в SAN и срок действия.') from None
    except ssl.SSLError as exc:
        if exc.reason in ('WRONG_VERSION_NUMBER', 'HTTP_REQUEST'):
            raise ConfigError('По этому HTTPS-адресу отвечает обычный HTTP. Проверьте порт HTTPS-моста.') from None
        raise ConfigError('HTTPS: не удалось установить защищённое соединение. Проверьте порт и прокси.') from None
    except (OSError, http.client.HTTPException):
        raise ConfigError('Приёмник не ответил. Проверьте адрес, запущенный приёмник и для двух ПК — HTTPS-прокси.') from None
    except (ValueError, RecursionError) as exc:
        if isinstance(exc, ConfigError):
            raise
        raise ConfigError('Приёмник вернул неподходящий ответ. Проверьте адрес и порт.') from None
    finally:
        conn.close()


def shadow_state(address):
    status, value = request(address, 'state')
    require(status == 200 and value.get('ok') is True, 'На этом порту не отвечает приёмник DairyPlan Pilot.')
    require(value.get('configs'), 'Сначала администратор должен зарегистрировать источник и календарь на приёмнике.')
    require(value.get('mode') == 'shadow' and value.get('allowLive') is False and value.get('paused') is False,
            'Администратор должен подготовить отдельный приёмник в режиме сверки shadow с allowLive: false.')
    return value


def export_handoff(port, destination):
    require(port.isascii() and port.isdecimal() and len(port) <= 5 and 1 <= int(port) <= 65535,
            'Укажите локальный порт приёмника от 1 до 65535.')
    value = shadow_state(f'http://127.0.0.1:{int(port)}')
    payload = {'format': 'dairyplan-pilot-setup-1',
               'binding': binding({key: value.get(key) for key in ('dbId', 'epoch')}),
               'versions': calendar(value['configs'])}
    path = local_path(destination, 'Пакет настроек')
    try:
        with tempfile.TemporaryDirectory(dir=path.parent, prefix='.dairyplan-') as temp:
            stage = Path(temp) / HANDOFF
            stage.write_bytes(json_bytes(payload))
            stage.rename(path)
    except FileExistsError:
        raise ConfigError('Пакет с таким именем уже существует. Выберите новое имя.') from None
    return path


def read_credentials(token_path, ca_path, address):
    require(token_path, 'Выберите отдельный файл токена агента, выданный администратором.')
    try:
        token = read_token(local_path(token_path, 'Файл токена'))
    except (OSError, ValueError):
        raise ConfigError('Токен не читается или имеет неверный формат. Выберите файл agent.token от администратора.') from None
    return token, read_ca(ca_path, address)


def read_ca(ca_path, address):
    require(not ca_path or address.startswith('https://'), 'Публичный PEM применяется только для HTTPS.')
    if not ca_path:
        return None
    try:
        with local_path(ca_path, 'Публичный PEM').open('rb') as stream:
            ca = stream.read(262145)
        require(len(ca) <= 262144 and b'PRIVATE KEY' not in ca and b'-----BEGIN CERTIFICATE-----' in ca,
                'Выберите публичный PEM сертификата. Закрытый ключ остаётся на ПК приёмника.')
    except OSError:
        raise ConfigError('Публичный PEM недоступен. Запросите файл сертификата у администратора.') from None
    return ca


def make_context(ca, *, strict=False):
    try:
        context = ssl.create_default_context(cadata=ca.decode('ascii') if ca else None)
        if strict:
            context.minimum_version = max(context.minimum_version, ssl.TLSVersion.TLSv1_2)
            context.hostname_checks_common_name = False
        return context
    except (OSError, ValueError):
        raise ConfigError('Публичный PEM не читается. Запросите правильный файл сертификата у администратора.') from None


def probe(plan):
    receiver = plan.config['receiver']
    address = receiver['url']
    first = plan.config['versions'][0]
    query = {'expectedDbId': receiver['dbId'], 'expectedEpoch': receiver['epoch'],
             **{key: first[key] for key in IDENTITY}}
    context = make_context(plan.ca, strict=True) if address.startswith('https://') else None
    status, value = request(address, 'agent/run?' + urlencode(query), token=plan.token, context=context,
                            timeout=plan.config['timeoutSeconds'])
    if status in (401, 403):
        raise ConfigError('Приёмник отклонил токен. Проверьте выбранный agent.token и доступ агента через прокси.')
    if status == 409:
        messages = {'source_mismatch': 'Сначала администратор должен зарегистрировать этот источник и календарь.',
                    'database_changed': 'Не совпали база или эпоха. Попросите администратора выгрузить свежую привязку.',
                    'paused': 'Приём приостановлен. Администратору нужно проверить журнал и выполнить сверку.',
                    'dairyplan_disabled': 'Приём DairyPlan выключен. Администратор должен разрешить режим сверки shadow.'}
        code = value.get('code')
        raise ConfigError(messages.get(code if isinstance(code, str) else None,
                                       'Приёмник отклонил привязку. Обратитесь к администратору.'))
    require(status == 200 and value.get('ok') is True and
            all(value.get(key) == receiver[key] for key in ('dbId', 'epoch')),
            f'Адрес не подтвердил привязку к DairyPlan Pilot (HTTP {status}). Проверьте приёмник и прокси.')
    # Старый приёмник полей календаря не отдаёт: прежняя проверка привязки сохраняется.
    versions = plan.config['versions']
    seen = calendar_fields(value)
    day = farm_day(versions, reported=value.get('farmDay'))
    if seen is not None:
        issue = calendar_issue(versions, seen, day)
        if issue and issue[0] == 'incomplete':
            raise ConfigError('Приёмник вернул неполные сведения о календаре. '
                              'Обновите приёмник и получите свежий файл подключения.')
        require(not issue, 'Календарь приёмника отличается от файла подключения. Администратор должен выгрузить '
                           'свежий файл подключения. Для сохранённого профиля нажмите «Обновить календарь из файла '
                           'подключения…».')
    if context is None:
        state = shadow_state(address)
        registered = state['configs']
        # Заранее объявленный будущий период не мешает приёмнику, который отдаёт calendarPeriods.
        if seen and 'periods' in seen and isinstance(registered, list) and len(registered) > len(versions):
            following = registered[len(versions)]
            if isinstance(following, dict) and str(following.get('from', '')) > day.isoformat():
                registered = registered[:len(versions)]
        require(all(state.get(key) == receiver[key] for key in ('dbId', 'epoch')) and registered == versions,
                'Приёмник и файлы настройки расходятся. Администратору нужно выгрузить актуальный календарь и привязку.')
        high = state.get('highSeq')
        if type(high) is int and high >= 0:
            return high > 0
    # HTTPS-мост публикует agent/run, но в его ответе границы журнала нет.
    return None


def make_plan(*, enabled_binding, versions, address, report_folder, filenames, mode, date, fmt, encoding,
              token_path=None, ca_path=None, credentials=None):
    try:
        address = validate_url(address)
    except (ConfigError, ValueError):
        raise ConfigError('Укажите адрес приёмника без пути. HTTP возможен только на 127.0.0.1 или [::1]. Для двух ПК нужен HTTPS.') from None
    require(report_folder, 'Укажите папку, куда попадают готовые отчёты.')
    folder = local_path(report_folder, 'Папка отчётов')
    require(folder.is_dir(), 'Папка отчётов не найдена. Выберите существующую локальную папку.')
    require(mode in MODES and fmt in FORMATS and encoding in ('utf-8', 'cp1251', 'cp1252'),
            'Выберите режим, формат и кодировку отчёта.')
    require(set(filenames) in ({'combined'}, {'sessions'}, {'sessions', 'groups'}) and
            (mode == 'archive' or set(filenames) == {'combined'}), 'Укажите нужные файлы TSV для выбранного режима.')
    inputs = {key: str(local_path(folder / leaf(name, 'Отчёт'), 'Отчёт')) for key, name in filenames.items()}
    token, ca = credentials if credentials is not None else read_credentials(token_path, ca_path, address)
    date_fmt, time_fmt, decimal = FORMATS[fmt]
    stale = min(version['staleSeconds'] for version in versions)
    data = dict(journal=JOURNALS[mode], evidenceDir='evidence', inputs=inputs, versions=versions,
                format=dict(encoding=encoding, date_format=date_fmt, time_format=time_fmt, decimal_mark=decimal),
                receiver={'url': address, **enabled_binding, 'tokenFile': 'secrets/agent.token'},
                pollSeconds=min(15, stale - 6), timeoutSeconds=5, maxCheckDelayMinutes=60)
    if mode == 'archive':
        try:
            day = iso_day(date)
        except ValueError:
            raise ConfigError('Введите действительную дату начала MSes в формате ГГГГ-ММ-ДД.') from None
        require(day >= iso_day(versions[0]['from']), 'На эту дату ещё нет зарегистрированного календаря. Обратитесь к администратору.')
        data['archiveDate'] = date
    return Prepared(data, token, ca)


def report_status(config):
    """Проверяет доступность и закрытие входа до запуска CLI, без изменения файлов."""
    archive = 'archiveDate' in config
    fmt = reports.ReportFormat(**config['format'])
    selected = False
    warnings = []
    for name, value in config['inputs'].items():
        path = Path(value)
        try:
            size = path.stat().st_size
            if not size:
                return False, f'Файл {path.name} пуст. Дождитесь готового отчёта.'
            if archive and size > reports.MAX_FRAME_BYTES:
                return False, f'Снимок {path.name} больше 1 МиБ. Нужна копия подходящего дневного снимка.'
            offset = max(0, size - reports.MAX_FRAME_BYTES)
            chunk = reports.read_chunk(path, offset, limit=reports.MAX_FRAME_BYTES)
        except FileNotFoundError:
            return False, f'В папке отчётов нет {path.name}. Сначала поместите туда готовый файл.'
        except OSError:
            return False, f'Не удалось прочитать {path.name}. Проверьте доступ и дождитесь освобождения файла.'
        if chunk.end != size or chunk.stamp.size != size:
            return False, f'Файл {path.name} ещё меняется. Дождитесь окончания записи.'
        if name == 'combined':
            if not archive:
                # Для длинного журнала проверяем последний выпуск, не загружая историю целиком.
                start = 0 if offset == 0 else chunk.data.find(b'\n') + 1
                matches = re.finditer(rb'(?m)^(?:\xef\xbb\xbf)? *BEGIN *\t', chunk.data[start:])
                last = max((match.start() for match in matches), default=-1)
                if last < 0:
                    return False, f'В конце {path.name} не найдено начало кадра BEGIN.'
                offset += start + last
                raw = chunk.data[start + last:]
            else:
                raw = chunk.data
            parts = reports.parse_combined(raw, offset=offset, fmt=fmt, final=True).fragments
        else:
            parts = (reports.parse_snapshot(chunk.data, name, fmt=fmt, completed=True),)
        if len(parts) != 1 or not parts[0].complete:
            return False, f'{path.name}: нужен один закрытый кадр или законченный снимок. Проверьте окончание записи.'
        part = parts[0]
        if part.skipped_sessions:
            warnings.append(f'{path.name}. Пропущено доек без времени начала или конца: {len(part.skipped_sessions)}.')
        if archive:
            if not archive_reader.valid_structure(part):
                return False, f'{path.name}: нарушен формат снимка. Проверьте TSV и настройки формата.'
            if part.issues:
                warnings.append(f'{path.name}: замечаний разбора {len(part.issues)}. Агент уточнит их при сверке.')
            selected |= any((row.start_date or row.check_date).isoformat() == config['archiveDate']
                            for row in reports.archive_sessions(part, fmt))
        elif not part.valid:
            return False, f'{path.name}: последний кадр не прошёл проверку формата. {part.issues[0].message}'
    if archive and not selected:
        return False, f"Нет читаемых MSes за {config['archiveDate']}. Проверьте дату начала и выбранный снимок."
    return True, 'Готовность отчётов проверена. ' + ' '.join(warnings)


def json_bytes(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + '\n').encode('utf-8')


def agent_exe(directory):
    path = directory / 'DairyPlanAgent.exe'
    require(path.is_file() and (directory / '_internal').is_dir(),
            'Распакуйте папку агента целиком. Рядом с DairyPlanSetup.exe нужны DairyPlanAgent.exe и папка _internal.')
    return path


def call_agent(exe, path, command):
    result = subprocess.run([str(exe), '--config', str(path), command], cwd=exe.parent, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, encoding='utf-8', errors='replace',
                            creationflags=subprocess.CREATE_NO_WINDOW, timeout=30 if command == 'check' else None)
    return result


def check_plan(exe, plan):
    """Реальный check на временном JSON. SQLite и готовые отчёты он не меняет."""
    with tempfile.TemporaryDirectory(prefix='DairyPlan-Setup-') as temp:
        folder = Path(temp)
        (folder / 'data').mkdir()
        data = deepcopy(plan.config)
        # check проверяет только формат файла и не обращается к приёмнику.
        (folder / 'token').write_bytes(b'local-setup-check-' + b'x' * 32)
        data['receiver']['tokenFile'] = 'token'
        data['receiver'].pop('caFile', None)
        if plan.ca is not None:
            (folder / 'ca.pem').write_bytes(plan.ca)
            data['receiver']['caFile'] = 'ca.pem'
        path = folder / PROFILE
        path.write_bytes(json_bytes(data))
        settings = load(path)
        if exe is None:
            from dairyplan_agent.__main__ import check

            return ('Агент не подтвердил доступность отчётов. Проверьте папку, имена и завершение записи.'
                    if check(settings) else '')
        result = call_agent(exe, path, 'check')
        require(result.returncode in (0, 3), f'Агент отклонил настройки (код {result.returncode}). Проверьте поля профиля.')
        return 'Агент не подтвердил доступность отчётов. Проверьте папку, имена и завершение записи.' if result.returncode == 3 else ''


def open_profile(filename):
    path = local_path(filename, 'Профиль')
    require(path.name.casefold() == PROFILE and path.is_file(), 'Выберите существующий agent.json, созданный мастером.')
    data, raw = read_json(path)
    require(isinstance(data, dict) and 'observer' not in data and 'capture' not in data and
            data.get('journal') == JOURNALS['archive' if 'archiveDate' in data else 'passive'] and
            data.get('evidenceDir') == 'evidence', 'Для этого профиля нужен администратор. Мастер открывает только файловые профили.')
    settings = load(path)
    journal = path.parent / data['journal']
    require(settings.journal == journal and settings.evidence == path.parent / 'evidence',
            'Папки журнала и свидетельств должны принадлежать профилю, без перенаправлений.')
    return OpenProfile(path, data, raw)


def saved_plan(profile, *, address=None, token_path=None, ca_path=None, connection=None):
    data = deepcopy(profile.config)
    receiver = data['receiver']
    if address is not None:
        try:
            receiver['url'] = validate_url(address)
        except ValueError:
            raise ConfigError('Проверьте адрес приёмника. Для двух ПК нужен HTTPS без пути и параметров.') from None
    token_path = token_path or profile.path.parent / receiver['tokenFile']
    if ca_path is None and 'caFile' in receiver:
        ca_path = profile.path.parent / receiver['caFile']
    if connection is None:
        token, ca = read_credentials(token_path, ca_path, receiver['url'])
    else:
        require(connection.binding == {key: receiver[key] for key in ('dbId', 'epoch')},
                'Файл подключения относится к другой базе или эпохе. Запросите файл для текущего профиля.')
        token, ca = connection.token, read_ca(ca_path, receiver['url'])
        require(token.casefold() not in receiver['url'].casefold(), 'В поле адреса укажите только адрес приёмника.')
    data['inputs'] = {name: str(local_path(profile.path.parent / value, 'Отчёт'))
                      for name, value in data['inputs'].items()}
    return Prepared(data, token, ca)


def relative_input(path, folder):
    # Если профиль и отчёты расположены под одним явно выбранным родителем,
    # можно перенести этого родителя целиком. Для внешнего отчёта сохраняем полный путь.
    path = Path(path)
    return os.path.relpath(path, folder) if path.is_relative_to(folder.parent) else str(path)


def create_profile(parent, name, plan):
    folder = local_path(parent, 'Закрытая папка для профиля') / leaf(name, 'Имя профиля')
    require(folder.parent.is_dir() and not folder.exists(), 'Выберите существующего родителя и новое имя папки профиля.')
    ready, message = report_status(plan.config)
    require(ready, message)
    data = deepcopy(plan.config)
    data['inputs'] = {key: relative_input(path, folder) for key, path in data['inputs'].items()}
    with tempfile.TemporaryDirectory(dir=folder.parent, prefix='.dairyplan-') as temp:
        stage = Path(temp) / 'profile'
        stage.mkdir()
        for name in ('data', 'evidence', 'secrets'):
            (stage / name).mkdir()
        with (stage / data['receiver']['tokenFile']).open('xb') as stream:
            stream.write(plan.token.encode('ascii'))
        if plan.ca is not None:
            (stage / 'trust').mkdir()
            data['receiver']['caFile'] = 'trust/ca.pem'
            (stage / 'trust/ca.pem').write_bytes(plan.ca)
        (stage / PROFILE).write_bytes(json_bytes(data))
        try:
            # На Windows rename откажет, если за это время другой процесс занял имя.
            stage.rename(folder)
        except FileExistsError:
            raise ConfigError('За это время папка профиля уже появилась. Выберите другое имя.') from None
    return open_profile(folder / PROFILE)


def unchanged(profile):
    require(profile.path.read_bytes() == profile.raw, 'Профиль изменился. Откройте его заново.')


def update_connection(profile, plan):
    folder = profile.path.parent
    journal = folder / profile.config['journal']
    with exclusive(journal.with_name(journal.name + '.lock')):
        unchanged(profile)
        data = deepcopy(profile.config)
        receiver = data['receiver']
        receiver['url'] = plan.config['receiver']['url']
        suffix = uuid.uuid4().hex
        # Старые секреты остаются на месте. Неудачная запись нового JSON не меняет текущий профиль.
        for key, body, location in (('tokenFile', plan.token.encode('ascii'), f'secrets/agent-{suffix}.token'),
                                    ('caFile', plan.ca, f'trust/ca-{suffix}.pem')):
            if body is None:
                receiver.pop(key, None)
                continue
            if key in receiver:
                old = folder / receiver[key]
                if old.is_file() and old.read_bytes() == body:
                    continue
            dest = folder / location
            require(dest.parent.resolve() == dest.parent, 'Папка секретов или сертификатов перенаправлена.')
            dest.parent.mkdir(exist_ok=True)
            with dest.open('xb') as stream:
                stream.write(body)
            receiver[key] = location
        with tempfile.TemporaryDirectory(dir=folder, prefix='.dairyplan-') as temp:
            replacement = Path(temp) / PROFILE
            replacement.write_bytes(json_bytes(data))
            replacement.replace(profile.path)
    return open_profile(profile.path)


def calendar_extension(profile, connection):
    """Проверяет продолжение календаря существующего профиля без смены привязки и истории."""
    old = profile.config['versions']
    receiver = profile.config['receiver']
    require(connection.binding == {key: receiver[key] for key in ('dbId', 'epoch')},
            'Файл подключения относится к другой базе или эпохе. Продолжение календаря возможно только '
            'в прежней привязке. Для другой базы нужна отдельная сверка.')
    new = calendar(connection.versions)
    require(len(new) > len(old), 'В файле подключения нет новых версий календаря.')
    require(new[:len(old)] == old,
            'Прошлые версии календаря должны совпадать с профилем. Обновление не изменяет историю.')
    return new


def extend_calendar(profile, connection, *, embedded=False):
    """Добавляет согласованные версии в существующий профиль, сохраняя привязку, журнал и очередь."""
    versions = calendar_extension(profile, connection)
    folder = profile.path.parent
    journal_path = folder / profile.config['journal']
    data = deepcopy(profile.config)
    data['versions'] = versions
    # Новая версия может требовать более частого опроса, иначе агент отклонит профиль.
    stale = min(version['staleSeconds'] for version in versions)
    data['pollSeconds'] = min(data['pollSeconds'], max(1, stale - data['timeoutSeconds'] - 1))
    try:
        with exclusive(journal_path.with_name(journal_path.name + '.lock')):
            unchanged(profile)
            if journal_path.is_file():
                # Только чтение: версии в журнал добавит сам агент при следующем запуске.
                journal = Journal(load(profile.path), read_only=True)
                try:
                    journal.check_versions(versions, profile_update=True)
                finally:
                    journal.close()
            with tempfile.TemporaryDirectory(dir=folder, prefix='.dairyplan-') as temp:
                replacement = Path(temp) / PROFILE
                replacement.write_bytes(json_bytes(data))
                load(replacement)
                replacement.replace(profile.path)
    except AlreadyRunning:
        if embedded:
            raise ConfigError('Журнал профиля занят. Остановите другой экземпляр агента или его задание '
                              'и повторите обновление календаря.') from None
        raise ConfigError('Агент этого профиля ещё работает. Остановите его (Ctrl+C в окне агента) '
                          'и повторите обновление календаря.') from None
    return open_profile(profile.path)


def before_launch(exe, profile):
    unchanged(profile)
    plan = saved_plan(profile)
    ready, message = report_status(plan.config)
    require(ready, message)
    result = call_agent(exe, profile.path, 'check')
    require(result.returncode == 0, f'Локальная проверка агента отклонена (код {result.returncode}). {result.stderr.strip()}')
    probe(plan)
    ready, message = report_status(plan.config)
    require(ready, message)
    unchanged(profile)


def sync_result(result):
    for line in reversed(result.stdout.splitlines()):
        try:
            value = json.loads(line)
        except ValueError:
            continue
        if not isinstance(value, dict) or not isinstance(value.get('counts'), dict):
            continue
        counts = value['counts']
        errors, queued = counts.get('errorReports', 0), counts.get('queued', 0)
        pending = counts.get('pendingReports', 0)
        waiting, overdue = counts.get('waitingInputs', 0), counts.get('overdueInputs', 0)
        warn = bool(result.returncode or errors or queued or pending or waiting or overdue)
        heading = 'Обмен требует внимания' if warn else 'Обмен завершён'
        return (f"{heading}. MSes: {counts.get('newMses', 0)}, группы: {counts.get('newGroups', 0)}, "
                f"сигналы: {counts.get('newSignals', 0)}, доставлено: {counts.get('delivered', 0)}, в очереди: {queued}. "
                f"Пропущено доек без времени начала или конца: {counts.get('skippedSessions', 0)}. "
                f"Незакрытых отчётов: {pending}, ошибок отчётов: {errors}, ожидание файлов: {waiting}, "
                f"просрочено: {overdue}. Код агента: {result.returncode}.\n"
                f"{result.stderr.strip()}").strip()
    if result.returncode in (0, 4) and ('Ручной обмен запрошен.' in result.stdout or
                                       'Локальный запрос сохранён.' in result.stdout):
        return f'Заявка передана фоновому агенту. Итог обмена появится в его журнале. Код агента: {result.returncode}.'
    diagnostic = result.stderr.strip() or result.stdout.strip()
    if 'Параметры источника расходятся с архивом' in diagnostic:
        diagnostic += ' Сохраните журнал и исходные файлы. Восстановите прежние пути или обратитесь к администратору для сверки.'
    return f'Агент завершил вызов с кодом {result.returncode}.\n{diagnostic}'
