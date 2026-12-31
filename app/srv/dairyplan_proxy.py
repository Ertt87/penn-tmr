"""Отдельный HTTPS-вход для одного ПК агента. Запуск вручную, без изменения настроек ОС."""
if __package__:
    from .dairyplan_admin import CommandParser, ParameterError, integer_port
    from .dairyplan_proxy_cli import ROUTES, RUN, Receiver, _Handler, ipv4, main
else:
    from dairyplan_admin import CommandParser, ParameterError, integer_port
    from dairyplan_proxy_cli import ROUTES, RUN, Receiver, _Handler, ipv4, main

__all__ = ['CommandParser', 'ParameterError', 'ROUTES', 'RUN', 'Receiver', 'integer_port', 'ipv4', 'main']


if __name__ == '__main__':
    main()
