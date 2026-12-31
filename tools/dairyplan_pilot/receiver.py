"""Изолированная точка входа Windows-пилота."""

import argparse
from contextlib import contextmanager
import errno
import json
import os
from pathlib import Path
import sqlite3
import sys
import threading
from urllib.parse import urlsplit

from srv.dairyplan_admin import CommandParser, ParameterError, integer_port


def read_profile(profile):
    from dairyplan_agent.config import read_json, read_token

    config = profile / 'config.json'
    if not config.is_file() or config.resolve() != config or config.stat().st_nlink != 1:
        raise ValueError('Сначала создайте отдельный профиль командой admin init.')
    try:
        value, _ = read_json(config)
    except (json.JSONDecodeError, UnicodeError, RecursionError) as exc:
        raise ValueError('Некорректный config.json. Проверьте синтаксис JSON и кодировку UTF-8.') from exc
    dp = value.get('dairyplan') if isinstance(value, dict) else None
    if (not isinstance(dp, dict) or set(value) != {'dairyplan'}
            or set(dp) != {'allowLive', 'agentToken', 'adminToken'} or dp['allowLive'] is not False):
        raise ValueError('Нужен чистый config.json из admin init с allowLive: false.')
    token = profile / 'agent.token'
    if not token.is_file() or token.resolve() != token or token.stat().st_nlink != 1 or read_token(token) != dp['agentToken']:
        raise ValueError('Файл agent.token должен находиться в профиле и соответствовать config.json.')
    data = profile / 'data'
    if data.resolve() != data or any(item.resolve() != item or item.is_file() and item.stat().st_nlink != 1
                                    for item in data.rglob('*')):
        raise ValueError('Хранилище и файлы базы должны находиться внутри отдельного профиля.')
    return config, data


@contextmanager
def locked_profile(profile):
    config, data = read_profile(profile)
    os.environ.update(TMR_CONFIG_PATH=str(config), TMR_DATA_DIR=str(data), TMR_QUIET='1')
    from srv import dairyplan_http, state, win_net

    if (state.CONFIG_ERROR or not dairyplan_http._tokens() or Path(state.DATA) != data
            or Path(state.DB_PATH) != data / 'tmr.sqlite'
            or state.CONFIG['dairyplan'].get('allowLive') is not False):
        raise ValueError('Проверьте два разных секрета в config.json.')
    lock = win_net.acquire_db_lock(state.DB_PATH)
    if lock is None:
        raise ValueError('Этот профиль уже открыт или база недоступна.')
    try:
        if os.name != 'nt':
            yield
            return
        # Штатный Windows mutex локален для сеанса. Блокировка файла
        # дополнительно исключает второй сеанс Windows с тем же профилем.
        import msvcrt
        data.mkdir(exist_ok=True)
        with open(state.DB_PATH + '.lock', 'a+b') as guard:
            guard.seek(0)
            try:
                msvcrt.locking(guard.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError as exc:
                raise ValueError('Этот профиль уже открыт или база недоступна.') from exc
            yield
    finally:
        win_net.release_db_lock(lock)


@contextmanager
def receiver(profile, port):
    with locked_profile(profile), _serve(port) as httpd:
        yield httpd


@contextmanager
def _serve(port):
    from srv import dairyplan, db, state, updater
    from srv.browser_ports import LOOPBACK, open_browser_server
    from srv.http_api import Handler, Server

    updater.can_self_update = lambda: False

    class PilotHandler(Handler):
        server_version = Handler.server_version + ' DairyPlan-Pilot'
        pilot_receiver = True
        dairyplan_shadow_only = True

        def permitted(self, routes):
            # Абсолютный URI мог прислать браузер, используя этот порт как прокси.
            path = urlsplit(self.path)
            return (self.path.startswith('/') and not (path.scheme or path.netloc)
                    and (path.path.startswith('/api/dairyplan/') or path.path in routes
                         or self.command == 'GET' and not path.path.startswith('/api/')))

        def do_GET(self):
            if self.permitted({'/api/info', '/api/sync', '/api/history', '/api/trash',
                               '/api/backups', '/api/backup/download', '/api/export.xlsx',
                               '/api/kepler/config'}):
                return super().do_GET()
            return self.send_json({'error': 'Этот адрес выключен в пилотной поставке.'}, 404)

        def do_POST(self):
            if self.permitted({'/api/push', '/api/restore', '/api/backup/create', '/api/backup/restore'}):
                return super().do_POST()
            return self.send_json({'error': 'Этот адрес выключен в пилотной поставке.'}, 404)

    # Ноль в интерфейсе приёмника включает тот же подбор, что и Demo.
    try:
        httpd = open_browser_server(Server, PilotHandler, LOOPBACK, None if port == 0 else port)
    except ValueError as exc:
        cause = exc.__cause__
        if isinstance(cause, OSError):
            if cause.errno == errno.EADDRINUSE or getattr(cause, 'winerror', None) == 10048:
                raise ValueError(f'Порт занят: {LOOPBACK}:{port}. Укажите другой порт или --port 0.') from exc
            raise ValueError(f'Порт {port} недоступен по правилам системы. Укажите другой порт или --port 0.') from exc
        raise
    with httpd:
        stop = threading.Event()
        monitor = threading.Thread(target=dairyplan.monitor_loop, args=(stop,), daemon=True)
        try:
            db.init_db()
            state.NET_INFO['port'] = httpd.server_port
            monitor.start()
            yield httpd
        finally:
            stop.set()
            if monitor.ident is not None:
                monitor.join()


IMPORT_HELP = r"""Локальный импорт XLSX для администратора (приёмник остановлен).
  TMR-Pilot.exe admin init "C:\TMR\Перенос"
  TMR-Pilot.exe --import "C:\TMR\Журнал.xlsx" --profile "C:\TMR\Перенос"
  TMR-Pilot.exe serve --profile "C:\TMR\Перенос" --port 18090
Создайте родительскую папку C:\TMR заранее. Нужен новый профиль без записей
и календаря. После успешного импорта сверяйте ведомость по датам и группам.
Переносятся ручные надои, отчёт DairyPlan игнорируется. Повтор не создаёт дублей.
Если книга не поддерживается, повторите штатный экспорт 2.3.7 без правок.
При ошибке (код 1 или 2) остановитесь и проверьте сообщение.
Откат в этом профиле через Настройки → Данные и профиль → Архив копий сервера →
tmr-preimport-*.sqlite → Откатить. После отката обновите открытые страницы.
Подробности в docs/dairyplan-xlsx.md."""


def import_xlsx():
    parser = CommandParser(description=IMPORT_HELP, formatter_class=argparse.RawDescriptionHelpFormatter,
                           allow_abbrev=False)
    parser.add_argument('--import', dest='book', metavar='XLSX', action='append', required=True,
                        help='путь к штатной книге 2.3.7')
    parser.add_argument('--profile', action='append', required=True, help='путь к пустому профилю приёмника')
    args = parser.parse_args()
    if any(len(paths) != 1 or not paths[0].strip() for paths in (args.profile, args.book)):
        parser.reject('Укажите ровно один профиль и одну книгу XLSX.')
    profile, book = Path(args.profile[0]).absolute(), Path(args.book[0]).absolute()
    if any(path.drive.startswith('\\\\') for path in (profile, book)):
        parser.reject('Используйте локальные пути к профилю и книге.')
    try:
        if profile.resolve() != profile:
            parser.reject('Укажите прямой путь к профилю без ссылок и переходов.')
        with locked_profile(profile):
            from srv import pilot_xlsx, state

            try:
                pilot_xlsx.import_empty(book)
            except (state.HttpError, sqlite3.Error, RuntimeError) as exc:
                raise ValueError(f'Импорт XLSX не выполнен. {exc}') from exc
    except PermissionError as exc:
        if exc.filename and Path(exc.filename).is_relative_to(profile):
            raise ValueError('Импорт XLSX не выполнен. Нет доступа к профилю приёмника. '
                             'Проверьте права чтения и записи и закройте программы, занявшие файлы профиля.') from exc
        raise ValueError('Импорт XLSX не выполнен. Проверьте права доступа к файлам программы '
                         'и временной папке.') from exc
    return 0


def port_number(value):
    from srv.browser_ports import require_browser_port

    port = integer_port(value)
    if not 0 <= port <= 65535:
        raise ParameterError('Укажите порт от 1 до 65535 или 0 для автоматического выбора.')
    try:
        if port != 0:
            require_browser_port(port)
    except ValueError as exc:
        raise ParameterError(str(exc)) from exc
    return port


def run():
    for output in (sys.stdout, sys.stderr):
        output.reconfigure(encoding='utf-8', errors='replace')
    if len(sys.argv) > 1 and sys.argv[1] in ('admin', 'proxy'):
        command = sys.argv.pop(1)
        if command == 'admin':
            from srv.dairyplan_admin import main

            # Команда записи принимает путь явно, без наследования рабочего профиля.
            os.environ.pop('TMR_CONFIG_PATH', None)
        else:
            from srv.dairyplan_proxy import main

        main()
        return 0

    if any(arg.split('=', 1)[0] == '--import' for arg in sys.argv[1:]):
        try:
            return import_xlsx()
        except KeyboardInterrupt:
            print('Импорт прерван. Проверьте состояние профиля перед повтором.', file=sys.stderr)
            return 130
    parser = CommandParser(description='Анализ кормления · пилот DairyPlan', epilog=IMPORT_HELP,
                           formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest='command', required=True)
    serve = commands.add_parser('serve', help='приёмник на 127.0.0.1')
    serve.add_argument('--profile', required=True, type=Path, help='путь к профилю, созданному командой admin init')
    serve.add_argument('--port', type=port_number, default=18090,
                       help='разрешённый браузером HTTP-порт от 1 до 65535 (по умолчанию 18090) '
                            'или 0 для автоматического подбора')
    commands.add_parser('admin', help='консоль оператора')
    commands.add_parser('proxy', help='HTTPS-прокси для одного IP агента')
    demo = commands.add_parser('demo', help='новая локальная синтетическая демонстрация')
    demo.add_argument('--no-browser', action='store_true', help='вывести адрес без запуска браузера')
    args = parser.parse_args()
    if args.command == 'demo':
        from demo import run_demo

        run_demo(receiver, args.no_browser)
    else:
        with receiver(args.profile.resolve(), args.port) as httpd:
            host, port = httpd.server_address
            print(f'Анализ кормления · пилот DairyPlan · http://{host}:{port}/', flush=True)
            print('Для остановки нажмите Ctrl+C в этом окне.', flush=True)
            httpd.serve_forever()
    return 0


if __name__ == '__main__':
    try:
        sys.exit(run())
    except KeyboardInterrupt:
        sys.exit(0)
    except PermissionError:
        print('Пилот DairyPlan: недостаточно прав для доступа к файлам или порту. Проверьте разрешения.',
              file=sys.stderr)
        sys.exit(1)
    except OSError as exc:
        number = getattr(exc, 'winerror', None) or exc.errno
        code = f' Код ОС {number}.' if number is not None else ''
        print(f'Пилот DairyPlan: системная ошибка при работе с файлом или портом.{code}', file=sys.stderr)
        sys.exit(1)
    except ValueError as exc:
        print(f'Пилот DairyPlan: {exc}', file=sys.stderr)
        sys.exit(1)
