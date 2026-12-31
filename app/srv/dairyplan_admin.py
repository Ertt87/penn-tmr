"""Локальная консоль оператора DairyPlan. Не передаёт секреты через браузер или аргументы."""
import argparse
import http.client
import json
import os
import secrets
from pathlib import Path


class ParameterError(argparse.ArgumentTypeError):
    """Сообщение проверки параметра, которое можно показать пользователю."""

    prefix = 'DairyPlan: '

    def __init__(self, message):
        super().__init__(self.prefix + message)


class CommandParser(argparse.ArgumentParser):
    """Русская диагностика CLI без вывода непроверенных значений аргументов."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, add_help=False, **kwargs)
        self.add_argument('-h', '--help', action='help', help='показать справку и выйти')

    def format_help(self):
        return (super().format_help().replace('usage:', 'Использование:', 1)
                .replace('\npositional arguments:\n', '\nАргументы:\n')
                .replace('\noptional arguments:\n', '\nПараметры:\n')
                .replace('\noptions:\n', '\nПараметры:\n'))

    def error(self, message):
        if message.startswith('the following arguments are required: '):
            required = message.partition(': ')[2]
            message = {'op': 'Укажите операцию.', 'command': 'Укажите команду.'}.get(
                required, f'Укажите обязательные параметры: {required}.')
        elif message.startswith('unrecognized arguments:'):
            message = 'Передан неизвестный или лишний аргумент.'
        elif message.startswith('ambiguous option:'):
            message = 'Укажите полное имя параметра. Сокращение неоднозначно.'
        elif message.startswith('argument '):
            name, _, detail = message[len('argument '):].partition(': ')
            if detail.startswith('invalid choice:'):
                message = {'op': 'Неизвестная операция.', 'command': 'Неизвестная команда.'}.get(
                    name, f'Недопустимое значение для {name}.')
            elif detail.startswith('expected '):
                message = f'Укажите значение для {name}.'
            elif detail.startswith('ignored explicit argument'):
                message = f'Параметр {name} не принимает значения.'
            elif detail.startswith(ParameterError.prefix):
                message = f'{name}: {detail[len(ParameterError.prefix):]}'
            else:
                message = f'Неверное значение для {name}.'
        else:
            message = 'Проверьте параметры команды.'
        self.exit(2, f'{message} Справка: --help.\n')

    def reject(self, message, status=2):
        self.exit(status, f'{message} Справка: --help.\n')


def integer_port(value):
    try:
        return int(value)
    except ValueError as exc:
        raise ParameterError('Укажите целый номер порта.') from exc


def initialize(directory):
    folder = Path(directory)
    folder.mkdir(mode=0o700, parents=False, exist_ok=False)
    opts = dict(agentToken=secrets.token_urlsafe(48), adminToken=secrets.token_urlsafe(48), allowLive=False)
    with (folder / 'config.json').open('x', encoding='utf-8') as out:
        json.dump(dict(dairyplan=opts), out, indent=2)
    with (folder / 'agent.token').open('x', encoding='ascii') as out:
        out.write(opts['agentToken'])


def call(port, config, op, filename=None):
    headers = {}
    payload = None
    if op != 'state':
        with open(config, encoding='utf-8-sig') as src:
            token = json.load(src)['dairyplan']['adminToken']
        headers = {'Content-Type': 'application/json', 'X-DairyPlan-Admin': token}
        payload = Path(filename).read_text(encoding='utf-8-sig').encode('utf-8')
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=30)
    try:
        conn.request('GET' if payload is None else 'POST', '/api/dairyplan/' + op, payload, headers)
        response = conn.getresponse()
        return response.status, json.loads(response.read())
    finally:
        conn.close()


def main():
    parser = CommandParser(description=__doc__)
    parser.add_argument('--port', type=integer_port, default=8090,
                        help='порт уже запущенного приёмника, от 1 до 65535 (по умолчанию 8090)')
    parser.add_argument('--config', type=Path, default=os.environ.get('TMR_CONFIG_PATH') or
                        str(Path(__file__).resolve().parents[1] / 'config.json'),
                        help='локальный файл config.json приёмника')
    parser.add_argument('op', choices=('init', 'state', 'config', 'mode', 'resolve', 'heads', 'reconcile'),
                        help='операция с профилем или запущенным приёмником')
    parser.add_argument('path', nargs='?', help='Новая закрытая папка для init или файл полного POST-запроса')
    args = parser.parse_args()
    if args.op != 'state' and not args.path:
        parser.reject('Для init укажите путь к новой папке профиля.' if args.op == 'init'
                      else 'Укажите путь к файлу JSON с полным запросом.')
    if args.op == 'init':
        try:
            initialize(args.path)
        except FileExistsError:
            parser.exit(1, 'Папка профиля уже существует. Укажите новую папку.\n')
        except FileNotFoundError:
            parser.exit(1, 'Родительская папка профиля отсутствует. Сначала создайте её.\n')
        except (OSError, ValueError):
            parser.exit(1, 'Не удалось создать профиль. Проверьте путь и права записи.\n')
        print('Созданы config.json и agent.token. Ограничьте доступ к папке.')
        return
    if not 1 <= args.port <= 65535:
        parser.reject('Укажите фактический порт запущенного приёмника от 1 до 65535. '
                      'Если приёмник запущен с serve --port 0, возьмите номер порта из его консоли.', status=1)
    try:
        if args.op != 'state':
            if not args.config.is_file():
                parser.exit(1, 'Файл настроек приёмника не найден. Проверьте --config.\n')
            if not Path(args.path).is_file():
                parser.exit(1, 'Файл запроса не найден. Проверьте путь к файлу JSON.\n')
        status, body = call(args.port, args.config, args.op, args.path)
    except (OSError, http.client.HTTPException):
        parser.exit(1, 'Не удалось прочитать файл или получить ответ приёмника. Проверьте доступ к файлам, '
                    'запуск приёмника и его порт.\n')
    except (KeyError, ValueError, TypeError):
        parser.exit(1, 'Проверьте формат файлов и наличие настроек администратора в config.json.\n')
    print(json.dumps(body, ensure_ascii=False, indent=2))
    if status != 200:
        raise SystemExit(1)


if __name__ == '__main__':
    main()
