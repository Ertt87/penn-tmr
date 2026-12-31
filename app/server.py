# -*- coding: utf-8 -*-
"""
«Анализ кормления» — точка входа сервера общей базы для фермы.

Раздаёт страницу приложения и хранит записи всех устройств в одном файле SQLite.
Нужен только Python 3.8+; сторонние библиотеки не требуются (для выгрузки в Excel
используется xlsxwriter из папки vendor и генератор build_journal.py).

Запуск:
    python server.py                      # порт 8090 (если занят — следующий свободный из списка)
    python server.py --port 9000
    python server.py --import "Журнал просевов TMR 1.1.xlsx"   # разово загрузить историю из книги Excel
    python server.py --dairyplan-proxy --help                  # отдельный HTTPS-мост DairyPlan для второго ПК

Настройки — в config.json рядом (образец: config.example.json).
"""
from contextlib import closing
import os
from pathlib import Path
import sqlite3
import sys
import threading
import types
import webbrowser

_APP_DIR = os.path.dirname(os.path.abspath(__file__))
if _APP_DIR not in sys.path:
    sys.path.insert(0, _APP_DIR)


def _extract_dairyplan_proxy_args(argv):
    """Возвращает аргументы режима --dairyplan-proxy либо None для штатного запуска."""
    for idx, token in enumerate(argv):
        if token in ('--import', '--data') and idx + 1 < len(argv):
            if argv[idx + 1] == '--dairyplan-proxy':
                return None
        elif token == '--dairyplan-proxy':
            return list(argv[:idx]) + list(argv[idx + 1:])
    return None


if __name__ == '__main__':
    _proxy_argv = _extract_dairyplan_proxy_args(sys.argv[1:])
    if _proxy_argv is not None:
        from srv import dairyplan_proxy_cli
        sys.exit(dairyplan_proxy_cli.run_from_server(_proxy_argv))

from srv import backups, db, excel_io, kepler, state, telegram, win_net  # noqa: E402
from srv.browser_ports import is_browser_port, open_browser_server, require_browser_port  # noqa: E402
from srv.http_api import Handler, Server  # noqa: E402
from srv.state import (  # noqa: E402
    BACKUP_NAME_RE, CONFIG, EXT_BACKUP_STATUS, HttpError, SCHEMA_VERSION, VERSION,
)
from srv.db import all_records, init_db  # noqa: E402
from srv.backups import backup_db  # noqa: E402
from srv.excel_io import import_book  # noqa: E402
from srv.win_net import (  # noqa: E402
    acquire_db_lock, get_cached_phone_addresses, phone_addresses, release_db_lock,
)


def _state_prop(attr):
    return property(lambda self: getattr(state, attr), lambda self, val: setattr(state, attr, val))


class _ServerModule(types.ModuleType):
    """Прокси изменяемых настроек/путей модуля в srv.state (для тестов и embedding)."""
    ROOT = _state_prop('ROOT')
    BUNDLE = _state_prop('BUNDLE')
    STATIC = _state_prop('STATIC')
    DATA = _state_prop('DATA')
    DB_PATH = _state_prop('DB_PATH')
    CONFIG_ERROR = _state_prop('CONFIG_ERROR')
    NO_CONSOLE = _state_prop('NO_CONSOLE')
    LOG_PATH = _state_prop('LOG_PATH')
    NET_INFO = _state_prop('NET_INFO')
    NET_REFRESH_TS = _state_prop('NET_REFRESH_TS')


sys.modules[__name__].__class__ = _ServerModule


def arg_value(args, flag):
    if flag not in args:
        return None
    idx = args.index(flag)
    if idx + 1 >= len(args):
        sys.exit('После флага %s нужно указать значение.' % flag)
    return args[idx + 1]


def _running_instance_for_db(port):
    if not is_browser_port(port):
        return None
    info = win_net.running_instance_info(port)
    if not info or info.get('pilotReceiver'):
        return None
    try:
        uri = Path(state.DB_PATH).absolute().as_uri() + '?mode=ro'
        with closing(sqlite3.connect(uri, uri=True, timeout=0.6)) as con:
            identity = con.execute("select v from meta where k = 'db_id'").fetchone()
    except sqlite3.Error:
        return None
    return info if identity and identity[0] == info['dbId'] else None


def main():
    _proxy_argv = _extract_dairyplan_proxy_args(sys.argv[1:])
    if _proxy_argv is not None:
        from srv import dairyplan_proxy_cli
        code = dairyplan_proxy_cli.run_from_server(_proxy_argv)
        if code:
            sys.exit(code)
        return
    win_net.configure_console()
    try:
        args = sys.argv[1:]
        state.LAUNCH_ARGS = list(args)
        no_browser = ('--no-browser' in args) or bool(os.environ.get('TMR_NO_BROWSER'))
        no_tray = ('--no-tray' in args) or bool(os.environ.get('TMR_NO_TRAY'))
        data_arg = arg_value(args, '--data')
        if data_arg is not None:                               # другая папка базы (для проверок)
            state.DATA = os.path.abspath(data_arg)
            state.DB_PATH = os.path.join(state.DATA, 'tmr.sqlite')
        imp_arg = arg_value(args, '--import')
        if imp_arg is not None:
            win_net.check_data_dir()
            win_net.setup_file_logging()
            db_lock = acquire_db_lock(state.DB_PATH)
            if db_lock is None:
                sys.exit('Приложение сейчас запущено с этой базой. Закройте «Анализ кормления» (правый клик по иконке возле часов → Выход) и повторите импорт.')
            try:
                init_db()
                return import_book(imp_arg, '--force' in args)
            finally:
                release_db_lock(db_lock)
        port_arg = arg_value(args, '--port')
        raw_port = port_arg if port_arg is not None else state.CONFIG.get('port', 8090)
        try:
            if type(raw_port) not in (int, str):
                raise ValueError
            want = int(raw_port)
        except ValueError:
            sys.exit('Укажите целый номер порта в --port или в config.json.')
        try:
            require_browser_port(want)
        except ValueError as exc:
            sys.exit(str(exc))
        explicit_port = want if port_arg is not None or want != 8090 else None
        win_net.check_data_dir()
        db_lock = acquire_db_lock(state.DB_PATH)
        if db_lock is None:
            running_port = win_net._read_running_port()
            found_info = _running_instance_for_db(running_port)
            if found_info:
                if explicit_port not in (None, running_port):
                    sys.exit('Эта база уже открыта на порту %d. Запрошенный порт %d не используется.'
                             % (running_port, explicit_port))
                running_ver = str(found_info.get('version') or '')
                if running_ver and running_ver != state.VERSION:
                    sys.exit(
                        'В трее возле часов сейчас работает прежняя версия v%s (порт %d). '
                        'Закройте её (правый клик по иконке «Анализ кормления» → Выход) '
                        'и запустите программу снова для перехода на v%s.' % (running_ver, running_port, state.VERSION)
                    )
                url = 'http://localhost:%d' % running_port
                print('«Анализ кормления» уже запущены: %s' % url, flush=True)
                if not no_browser:
                    webbrowser.open(url)
                if not state.NO_CONSOLE:
                    win_net.pause_if_frozen()
                return
            sys.exit('Другой экземпляр «Анализ кормления» уже работает с этой базой данных (%s).' % state.DB_PATH)
        stop_bg = threading.Event()
        try:
            win_net.setup_file_logging()
            if state.CONFIG_ERROR:
                print('ВНИМАНИЕ: не удалось прочитать config.json (%s) — используются настройки по умолчанию.' % state.CONFIG_ERROR, flush=True)
            init_db()
            backup_db()
            # Windows иногда резервирует диапазоны портов (Hyper-V, Docker) — тогда берём следующий из списка
            try:
                httpd = open_browser_server(
                    Server, Handler, '127.0.0.1' if state.LOCAL_ONLY else '0.0.0.0', explicit_port,
                    preferred=(8090, 8080, 18090, 28090, *range(8091, 8100)),
                    on_retry=lambda port: print('Порт %d занят или запрещён системой, пробую другой…' % port, flush=True),
                )
            except ValueError as exc:
                sys.exit(str(exc))
            port = httpd.server_address[1]
            tray_ref = [None]

            def _request_shutdown():
                t_app = tray_ref[0]
                if t_app is not None:
                    try:
                        t_app.stop()
                    except Exception:
                        pass
                threading.Thread(target=httpd.shutdown, daemon=True).start()

            state.SHUTDOWN_HOOK = _request_shutdown
            win_net._write_instance_port(port)
            threading.Thread(target=win_net._backup_loop, args=(stop_bg,), daemon=True).start()
            from srv import dairyplan_quick
            httpd.dairyplan_quick = dairyplan_quick.Session(port, stop_bg)
            httpd.dairyplan_quick.startup()
            if not os.environ.get('TMR_NO_UPDATE_CHECK') and not os.environ.get('TMR_QUIET'):
                from srv import updater as _updater
                threading.Thread(target=_updater.start_background_check_loop, args=(stop_bg,), daemon=True).start()
            addrs, vpn = phone_addresses()
            state.NET_INFO['port'] = port
            state.NET_INFO['addrs'] = addrs
            state.NET_INFO['vpn'] = vpn
            local_url = 'http://localhost:%d' % port
            print('«Анализ кормления» v%s запущены. База: %s' % (state.VERSION, state.DB_PATH), flush=True)
            print('На этом компьютере:      %s' % local_url, flush=True)
            for a, name in addrs:
                print('С телефона:              http://%s:%d%s' % (a, port, '   (%s)' % name if name else ''), flush=True)
            if len(addrs) > 1:
                print('  Адресов несколько: берите тот, чья сеть совпадает с сетью телефона.', flush=True)
            if vpn:
                print('  ВНИМАНИЕ: на компьютере включён VPN. Он может не пускать телефон — если страница', flush=True)
                print('  с телефона не открывается, отключите VPN или разрешите в нём локальную сеть.', flush=True)
            print('  Если телефон не подключается: откройте порт %d в брандмауэре (см. ПРОЧТИ.md).' % port, flush=True)
            print('Бот Telegram: %s' % ('настроен' if telegram.telegram_ready() else 'не настроен (config.json)'), flush=True)
            print('Интеграция Kepler: %s' % ('подключена (%s)' % (state.CONFIG.get('kepler') or {}).get('url', '') if kepler.kepler_ready() else 'не настроена (Настройки или config.json)'), flush=True)
            if not state.NO_CONSOLE:
                print('Окно не закрывать: пока оно открыто, приложение работает.', flush=True)
            if not no_browser:
                t = threading.Timer(0.3, webbrowser.open, args=(local_url,))
                t.daemon = True
                t.start()
            use_tray = (os.name == 'nt') and (('--tray' in args) or (state.FROZEN and not no_tray))
            if use_tray:
                try:
                    import tray
                    srv_thread = threading.Thread(target=httpd.serve_forever, daemon=True)
                    srv_thread.start()
                    tray_app = tray.TrayApp(
                        version=state.VERSION,
                        port=port,
                        local_url=local_url,
                        addrs=addrs,
                        vpn=vpn,
                        data_dir=state.DATA,
                        log_path=state.LOG_PATH,
                        on_quit=lambda: threading.Thread(target=httpd.shutdown, daemon=True).start(),
                        refresh_addrs=get_cached_phone_addresses,
                    )
                    tray_ref[0] = tray_app
                    try:
                        tray_app.run()
                    finally:
                        httpd.dairyplan_quick.close()
                        httpd.shutdown()
                        httpd.server_close()
                    return
                except Exception as e:
                    print('Не удалось создать иконку в трее (%s) — продолжаю без трея.' % e, file=sys.stderr, flush=True)
            try:
                httpd.serve_forever()
            except KeyboardInterrupt:
                pass
            finally:
                httpd.dairyplan_quick.close()
                httpd.server_close()
        finally:
            stop_bg.set()
            win_net._remove_instance_file()
            release_db_lock(db_lock)
    except SystemExit as e:
        if isinstance(e.code, str) and e.code:
            win_net.notify_error(e.code)
            sys.exit(1)
        raise
    except Exception as e:
        log_path = win_net.write_error_log(e)
        if log_path:
            print('Подробности сохранены в: %s' % log_path, file=sys.stderr, flush=True)
        win_net.notify_error('Ошибка запуска: %s' % e, log_path=log_path)
        sys.exit(1)


if __name__ == '__main__':
    main()
