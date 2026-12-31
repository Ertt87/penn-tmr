"""Окно первичной настройки Пилота DairyPlan для Windows."""

import argparse
from pathlib import Path
from queue import Empty, Queue
import subprocess
import sys
from threading import Thread
import tkinter as tk
from tkinter import filedialog, messagebox, ttk

from dairyplan_agent.config import ConfigError
import setup_core as core


BG = '#f4f7fa'
INK = '#142739'
MUTED = '#435a6d'
ACCENT = '#156760'


class Setup:
    def __init__(self, root, kit, initial=None):
        self.root, self.kit = root, kit
        self.profile = self.child = None
        self.imported = None
        self.admin = False
        self.edit = self.busy = False
        self.queue = Queue()
        self.fields = {}
        self.source_controls = []
        self.connection_controls = []
        root.title('DairyPlan · Настройка агента')
        root.geometry('850x680')
        root.minsize(730, 655)
        root.configure(bg=BG)
        style = ttk.Style(root)
        style.theme_use('clam')
        style.configure('.', font=('Segoe UI', 10))
        style.configure('TFrame', background=BG)
        style.configure('TLabel', background=BG, foreground=INK)
        style.configure('Hint.TLabel', foreground=MUTED, background=BG)
        style.configure('Title.TLabel', font=('Segoe UI', 22, 'bold'), foreground=INK, background=BG)
        style.configure('Section.TLabel', font=('Segoe UI', 12, 'bold'), foreground=INK, background=BG)
        style.configure('TButton', padding=(10, 6))
        style.configure('Action.TButton', foreground='white', background=ACCENT, padding=(13, 7))
        style.map('Action.TButton', background=[('disabled', '#dce5e7'), ('active', '#0c514b')],
                  foreground=[('disabled', '#526c6d')])
        style.configure('TNotebook', background=BG, tabmargins=(0, 0, 0, 0))
        style.configure('TNotebook.Tab', padding=(16, 8))
        body = ttk.Frame(root, padding=(22, 15))
        body.pack(fill='both', expand=True)
        body.columnconfigure(0, weight=1)
        body.rowconfigure(3, weight=1)
        ttk.Label(body, text='Настройка агента DairyPlan', style='Title.TLabel').grid(row=0, column=0, sticky='w')
        ttk.Label(body, text='Анализ кормления · локальный обмен и HTTPS', style='Hint.TLabel').grid(
            row=1, column=0, sticky='w', pady=(0, 10))
        toolbar = ttk.Frame(body)
        toolbar.grid(row=2, column=0, sticky='ew', pady=(0, 12))
        self.open_button = ttk.Button(toolbar, text='Открыть сохранённый профиль…', command=self.open_dialog)
        self.open_button.pack(side='left')
        self.new_button = ttk.Button(toolbar, text='Новый профиль', command=self.reset)
        self.new_button.pack(side='left', padx=6)
        self.export_button = ttk.Button(toolbar, text='Экспорт для администратора…', command=self.export_dialog)
        self.export_button.pack(side='right')
        self.tabs = ttk.Notebook(body)
        self.tabs.grid(row=3, column=0, sticky='nsew')
        self.connection = self.tab('Подключение')
        self.source = self.tab('Отчёты')
        self.storage = self.tab('Профиль')
        self.connection_page()
        self.source_page()
        self.storage_page()
        self.status = tk.StringVar()
        card = tk.Frame(body, bg='#e7eef3', padx=12, pady=8)
        card.grid(row=4, column=0, sticky='ew', pady=(11, 9))
        self.status_label = tk.Label(card, textvariable=self.status, bg='#e7eef3', fg=INK, anchor='w', justify='left',
                                     wraplength=760, font=('Segoe UI', 10), height=4)
        self.status_label.pack(fill='x')
        card.bind('<Configure>', lambda event: self.status_label.configure(wraplength=max(460, event.width - 28)))
        actions = ttk.Frame(body)
        actions.grid(row=5, column=0, sticky='ew')
        self.check_button = ttk.Button(actions, text='Проверить', style='Action.TButton', command=self.check)
        self.save_button = ttk.Button(actions, text='Создать профиль', command=self.save)
        self.cancel_button = ttk.Button(actions, text='Отменить', command=self.cancel_edit)
        self.sync_button = ttk.Button(actions, text='Обмен один раз', command=self.sync)
        self.run_button = ttk.Button(actions, text='Запустить агент', command=self.run_agent)
        for button in (self.check_button, self.save_button, self.cancel_button, self.sync_button, self.run_button):
            button.pack(side='left', padx=(0, 6))
        self.reset()
        root.protocol('WM_DELETE_WINDOW', self.close)
        if initial:
            self.open_file(initial)
        root.after(120, self.poll)

    def tab(self, name):
        frame = ttk.Frame(self.tabs, padding=(15, 10))
        self.tabs.add(frame, text=name)
        frame.columnconfigure(1, weight=1)
        return frame

    def field(self, tab, row, key, title, *, choose=None, choices=None, group=None):
        value = self.fields[key] = tk.StringVar()
        label = ttk.Label(tab, text=title)
        label.grid(row=row, column=0, sticky='w', padx=(0, 10), pady=4)
        if choices:
            entry = ttk.Combobox(tab, values=choices, textvariable=value, state='readonly')
        else:
            entry = ttk.Entry(tab, textvariable=value)
        entry.grid(row=row, column=1, sticky='ew', pady=4)
        widgets = [label, entry]
        controls = [(entry, 'readonly' if choices else 'normal')]
        if choose:
            button = ttk.Button(tab, text='Выбрать…', command=lambda: self.choose(key, choose))
            button.grid(row=row, column=2, sticky='e', padx=(8, 0), pady=4)
            widgets.append(button)
            controls.append((button, 'normal'))
        if group is not None:
            group.extend(controls)
        return widgets

    def hint(self, tab, row, message, *, section=False):
        label = ttk.Label(tab, text=message, style='Section.TLabel' if section else 'Hint.TLabel',
                          justify='left', wraplength=650)
        label.grid(row=row, column=0, columnspan=3, sticky='w', pady=(5, 5))
        return label

    def connection_page(self):
        tab = self.connection
        self.connection_title = self.hint(tab, 0, '', section=True)
        self.import_button = ttk.Button(tab, text='Открыть файл подключения…', style='Action.TButton',
                                        command=self.import_dialog)
        self.import_button.grid(row=1, column=0, columnspan=3, sticky='w', pady=5)
        self.import_hint = self.hint(tab, 2, 'Возьмите согласованный HTTPS-адрес у администратора, затем укажите '
                                     'готовые отчёты и папку для профиля. Если администратор выдал публичный PEM '
                                     'частного УЦ, выберите и его. При системном доверии достаточно файла подключения.')
        self.admin_button = ttk.Button(tab, text='Пакет администратора и отдельный ключ…', command=self.toggle_admin)
        self.admin_button.grid(row=3, column=0, columnspan=3, sticky='w', pady=6)
        self.package_widgets = self.field(tab, 4, 'package', 'Пакет настроек', choose='json', group=self.source_controls)
        self.legacy_button = ttk.Button(tab, text='Выбрать привязку и календарь по отдельности', command=self.toggle_legacy)
        self.legacy_button.grid(row=5, column=1, sticky='w', pady=3)
        self.legacy_controls = (self.field(tab, 6, 'binding', 'Привязка', choose='json', group=self.source_controls) +
                                self.field(tab, 7, 'calendar', 'Календарь', choose='json', group=self.source_controls))
        self.legacy = False
        self.address_widgets = self.field(tab, 8, 'address', 'Адрес приёмника', group=self.connection_controls)
        self.token_widgets = self.field(tab, 9, 'token', 'Файл токена агента', choose='token', group=self.connection_controls)
        self.ca_widgets = self.field(tab, 10, 'ca', 'Публичный PEM для HTTPS', choose='pem', group=self.connection_controls)
        self.admin_hint = self.hint(tab, 11, 'HTTP доступен только на 127.0.0.1 или [::1]. Для двух ПК нужен '
                                    'HTTPS. При системном доверии оставьте поле PEM пустым.')
        self.bound = self.hint(tab, 12, '')
        self.calendar_button = ttk.Button(tab, text='Обновить календарь из файла подключения…',
                                          command=self.update_calendar_dialog)
        self.calendar_button.grid(row=13, column=0, columnspan=3, sticky='w', pady=6)

    def source_page(self):
        tab = self.source
        self.field(tab, 0, 'mode', 'Режим', choices=list(core.MODES.values()), group=self.source_controls)
        self.date_widgets = self.field(tab, 1, 'date', 'Дата начала MSes', group=self.source_controls)
        self.field(tab, 2, 'reports', 'Папка отчётов', choose='directory', group=self.source_controls)
        self.kind_widgets = self.field(tab, 3, 'kind', 'Входные файлы', choices=['Combined', 'Только MSes', 'MSes и Groups'],
                                       group=self.source_controls)
        self.file_widgets = {}
        for row, key in enumerate(core.REPORT_NAMES, 4):
            self.file_widgets[key] = self.field(tab, row, key, f'Имя файла {core.REPORT_NAMES[key].split(".")[0]}',
                                                group=self.source_controls)
        self.field(tab, 7, 'format', 'Формат TSV', choices=['Обычный · YYYY-MM-DD, секунды, точка',
                                                          'Compact · YYYYMMDD, минуты, запятая'], group=self.source_controls)
        self.field(tab, 8, 'encoding', 'Кодировка TSV', choices=['utf-8', 'cp1251', 'cp1252'], group=self.source_controls)
        self.hint(tab, 9, 'Выбирайте готовые локальные файлы. Для архива нужна закрытая копия. '
                          'Формат и кодировку уточните у администратора.')
        for key in ('mode', 'kind'):
            self.fields[key].trace_add('write', lambda *_: self.source_visibility())

    def storage_page(self):
        tab = self.storage
        self.hint(tab, 0, 'Куда сохранить настройки и журнал', section=True)
        self.field(tab, 1, 'parent', 'Закрытый каталог', choose='directory', group=self.source_controls)
        self.field(tab, 2, 'name', 'Имя новой папки', group=self.source_controls)
        self.profile_label = self.hint(tab, 3, '')
        self.hint(tab, 4, 'Мастер создаёт новую папку. Токен хранится отдельно в secrets, очередь и журнал — в data. '
                          'Выберите каталог, доступный только оператору и учётной записи агента.')
        self.hint(tab, 5, 'Для повторного запуска откройте сохранённый agent.json в мастере. Вкладка «Подключение» позволяет '
                          'заменить адрес, токен или PEM после проверки. Для другого источника или режима нужен отдельный '
                          'согласованный профиль и контур приёмника.')

    def val(self, key):
        return self.fields[key].get().strip()

    def put(self, key, value):
        self.fields[key].set(value)

    def mode(self):
        return 'passive' if self.val('mode') == core.MODES['passive'] else 'archive'

    def chosen_inputs(self):
        if self.mode() == 'passive' or self.val('kind') == 'Combined':
            return ('combined',)
        return ('sessions', 'groups') if self.val('kind') == 'MSes и Groups' else ('sessions',)

    @staticmethod
    def visible(widgets, show):
        for widget in widgets:
            (widget.grid if show else widget.grid_remove)()

    def source_visibility(self):
        archive = self.mode() == 'archive'
        self.visible(self.date_widgets + self.kind_widgets, archive)
        for key, widgets in self.file_widgets.items():
            self.visible(widgets, key in self.chosen_inputs())

    def toggle_legacy(self):
        self.legacy = not self.legacy
        self.connection_visibility()

    def toggle_admin(self):
        self.admin = not self.admin
        self.imported = None
        self.put('address', 'http://127.0.0.1:18090' if self.admin else '')
        self.put('ca', '')
        self.put('mode', core.MODES['archive' if self.admin else 'passive'])
        self.connection_visibility()
        self.status.set('Выберите выданные администратором настройки, адрес и файл токена агента.' if self.admin else
                        'Откройте файл подключения, полученный от мастера TMR.')

    def connection_visibility(self):
        saved = self.profile is not None
        importing = not saved and not self.admin
        admin = not saved and self.admin
        self.connection_title.configure(text='Подключение к сохранённому источнику' if saved else
                                        'Подключение из пакета администратора' if admin else
                                        'Подключение к «Анализу кормления»')
        self.admin_button.configure(text='Вернуться к файлу подключения из TMR' if admin else
                                      'Пакет администратора и отдельный ключ…')
        self.legacy_button.configure(text='Выбрать общий пакет настроек' if self.legacy else
                                     'Выбрать привязку и календарь по отдельности')
        self.address_widgets[0].configure(text='HTTPS-адрес приёмника' if importing else 'Адрес приёмника')
        self.visible([self.import_button, self.import_hint], importing)
        self.visible([self.admin_button], not saved)
        self.visible(self.legacy_controls, self.legacy and admin)
        self.visible(self.package_widgets, not self.legacy and admin)
        self.visible([self.legacy_button], admin)
        self.visible(self.token_widgets + [self.admin_hint], saved or admin)
        self.visible(self.address_widgets + self.ca_widgets, saved or admin or self.imported is not None)
        self.visible([self.calendar_button], saved)

    def import_dialog(self):
        path = filedialog.askopenfilename(parent=self.root, title='Откройте файл подключения из TMR',
                                          initialdir=self.dialog_folder(),
                                          filetypes=[('Файл подключения DairyPlan', core.CONNECTION_GLOB),
                                                     ('Все файлы', '*')])
        if path:
            self.open_connection(path)

    def open_connection(self, path):
        self.imported = None
        self.put('address', '')
        self.put('ca', '')
        try:
            self.imported = core.read_connection(path)
        except (OSError, ValueError, RecursionError) as exc:
            self.connection_visibility()
            self.show_error(exc)
            return
        self.connection_visibility()
        self.status.set('Файл подключения открыт. Введите согласованный HTTPS-адрес приёмника. '
                        'На вкладках «Отчёты» и «Профиль» выберите готовую выгрузку и закрытый каталог. '
                        'Затем нажмите «Проверить».')

    def dialog_folder(self):
        # Не полагаемся на системный рабочий стол или последнюю папку Windows.
        # В onefile self.kit указывает на каталог EXE, а не на распаковку _MEI.
        if self.profile and self.profile.path.parent.is_dir():
            return str(self.profile.path.parent)
        return str(self.kit)

    def choose(self, key, kind):
        if kind == 'directory':
            path = filedialog.askdirectory(parent=self.root, title='Выберите локальную папку',
                                           initialdir=self.dialog_folder(), mustexist=True)
        else:
            labels = {'json': ('Настройки JSON', '*.json'), 'token': ('Файл токена', '*.token'),
                      'pem': ('Публичный сертификат PEM', '*.pem')}
            path = filedialog.askopenfilename(parent=self.root, title=labels[kind][0],
                                              initialdir=self.dialog_folder(),
                                              filetypes=[labels[kind], ('Все файлы', '*')])
        if path:
            self.put(key, path)

    def reset(self):
        self.profile = None
        self.edit = False
        self.admin = False
        self.imported = None
        for key in self.fields:
            self.put(key, '')
        for key, value in {'mode': core.MODES['passive'], 'kind': 'Combined',
                           'format': 'Обычный · YYYY-MM-DD, секунды, точка', 'encoding': 'utf-8',
                           'name': 'Профиль DairyPlan', **core.REPORT_NAMES}.items():
            self.put(key, value)
        self.legacy = False
        self.connection_visibility()
        self.profile_label.configure(text='')
        self.bound.configure(text='')
        self.source_visibility()
        self.tabs.select(self.connection)
        self.status.set('На ПК DairyPlan откройте файл, выданный мастером подключения в TMR. '
                        'Храните и передавайте этот файл как пароль.')
        self.refresh()

    def display_profile(self, profile):
        self.profile = profile
        self.edit = False
        self.imported = None
        data = profile.config
        parent = profile.path.parent
        receiver = data['receiver']
        self.put('address', receiver['url'])
        self.put('token', str((parent / receiver['tokenFile']).resolve()))
        self.put('ca', str((parent / receiver['caFile']).resolve()) if 'caFile' in receiver else '')
        self.put('mode', core.MODES['archive' if 'archiveDate' in data else 'passive'])
        self.put('date', data.get('archiveDate', ''))
        self.put('kind', 'Combined' if 'combined' in data['inputs'] else
                 'MSes и Groups' if 'groups' in data['inputs'] else 'Только MSes')
        paths = {key: (parent / value).resolve() for key, value in data['inputs'].items()}
        folders = {path.parent for path in paths.values()}
        self.put('reports', str(next(iter(folders))) if len(folders) == 1 else 'Несколько папок')
        for key, path in paths.items():
            self.put(key, path.name)
        fmt = data['format']
        names = {'compact': 'Compact · YYYYMMDD, минуты, запятая', 'iso': 'Обычный · YYYY-MM-DD, секунды, точка'}
        self.put('format', next((names[k] for k, v in core.FORMATS.items() if v ==
                                (fmt['date_format'], fmt.get('time_format', '%H:%M:%S'), fmt['decimal_mark'])),
                               'Из сохранённого профиля'))
        self.put('encoding', fmt['encoding'])
        self.put('parent', str(parent.parent))
        self.put('name', parent.name)
        self.bound.configure(text=f"Источник {data['versions'][0]['sourceId']} · календарей {len(data['versions'])}")
        self.profile_label.configure(text=str(profile.path))
        self.connection_visibility()
        self.source_visibility()
        self.refresh()

    def open_dialog(self):
        path = filedialog.askopenfilename(parent=self.root, title='Откройте agent.json',
                                          initialdir=self.dialog_folder(),
                                          filetypes=[('Профиль агента', 'agent.json'), ('JSON', '*.json')])
        if path:
            self.open_file(path)

    def open_file(self, path):
        try:
            self.display_profile(core.open_profile(path))
        except (OSError, ValueError, RecursionError) as exc:
            self.show_error(exc)
            return
        self.status.set('Профиль открыт. «Проверить» проверяет доступность файлов и сопряжение. '
                        'Для обмена или фонового запуска нажмите отдельную кнопку.')

    def update_calendar_dialog(self):
        profile = self.profile
        if profile is None:
            return
        path = filedialog.askopenfilename(parent=self.root, title='Откройте свежий файл подключения из TMR',
                                          initialdir=self.dialog_folder(),
                                          filetypes=[('Файл подключения DairyPlan', core.CONNECTION_GLOB),
                                                     ('Все файлы', '*')])
        if not path:
            return
        try:
            connection = core.read_connection(path)
            core.calendar_extension(profile, connection)
        except (OSError, ValueError, RecursionError, ConfigError) as exc:
            self.show_error(exc)
            return
        old = profile.config['versions']
        added = ', '.join(f"{v['version']} с {v['from']}" for v in connection.versions[len(old):])
        if not messagebox.askokcancel('Обновить календарь',
                f'Добавить версии: {added}.\nПрежние версии, привязка, журнал и очередь сохраняются. '
                'Продолжить?', parent=self.root):
            return

        def work():
            plan = core.saved_plan(profile)
            candidate = core.Prepared({**plan.config, 'versions': connection.versions}, plan.token, plan.ca)
            core.probe(candidate)
            return core.extend_calendar(profile, connection)

        def done(saved):
            self.display_profile(saved)
            self.status.set('Календарь обновлён. Прежние журнал и очередь сохранены. '
                            'Теперь нажмите «Обмен один раз» или «Запустить агент».')
        self.work('Проверяем календарь приёмника перед обновлением…', work, done)

    def refresh(self):
        saved = self.profile is not None
        active = self.child is not None and self.child.poll() is None
        for widget, state in self.source_controls:
            widget.configure(state='disabled' if saved or self.busy else state)
        for widget, state in self.connection_controls:
            widget.configure(state='disabled' if (saved and not self.edit) or self.busy else state)
        for widget in (self.open_button, self.new_button, self.export_button, self.check_button, self.cancel_button):
            widget.configure(state='disabled' if self.busy else 'normal')
        for button in (self.legacy_button, self.admin_button, self.import_button):
            button.configure(state='disabled' if self.busy or saved else 'normal')
        self.save_button.configure(text=('Сохранить подключение' if self.edit else 'Изменить подключение…') if saved
                                   else 'Создать профиль', state='disabled' if self.busy or active else 'normal')
        if self.edit:
            self.cancel_button.pack(side='left', before=self.sync_button, padx=(0, 6))
        else:
            self.cancel_button.pack_forget()
        self.sync_button.configure(state='normal' if saved and not self.edit and not self.busy else 'disabled')
        self.calendar_button.configure(state='normal' if saved and not self.edit and not self.busy else 'disabled')
        self.run_button.configure(state='normal' if saved and not self.edit and not self.busy and not active else 'disabled')

    def inputs(self):
        return {key: self.val(key) for key in self.fields}

    def prepare(self):
        fields = self.inputs()
        profile, editing, legacy, admin = self.profile, self.edit, self.legacy, self.admin
        imported = self.imported
        mode, names = self.mode(), self.chosen_inputs()

        def make():
            if profile:
                core.unchanged(profile)
                return core.saved_plan(profile, address=fields['address'] if editing else None,
                                       token_path=fields['token'] if editing else None, ca_path=fields['ca'] if editing else None)
            fmt = 'compact' if fields['format'].startswith('Compact') else 'iso'
            options = dict(mode=mode, date=fields['date'], report_folder=fields['reports'],
                           filenames={key: fields[key] for key in names}, fmt=fmt, encoding=fields['encoding'])
            if not admin:
                return core.connection_plan(imported, fields['address'], fields['ca'], **options)
            bind, versions = core.transferred('' if legacy else fields['package'], fields['binding'], fields['calendar'])
            return core.make_plan(enabled_binding=bind, versions=versions, address=fields['address'],
                                  token_path=fields['token'], ca_path=fields['ca'], **options)
        return make

    def check(self):
        make = self.prepare()
        creating = self.profile is None

        def work():
            plan = make()
            warning = core.check_plan(core.agent_exe(self.kit), plan)
            core.probe(plan)
            ready, message = core.report_status(plan.config)
            summary = 'Сопряжение подтверждено. ' + message
            if creating and ready and not warning:
                summary += ' Нажмите «Создать профиль».'
            return summary + ('\n' + warning if warning and ready else '')
        self.work('Проверяем настройки, токен и готовность файлов…', work, self.status.set)

    def cancel_edit(self):
        self.display_profile(self.profile)
        self.status.set('Изменения подключения отменены.')

    def save(self):
        if self.profile and not self.edit:
            self.edit = True
            self.tabs.select(self.connection)
            self.status.set('Укажите новые параметры подключения. Источник, режим, отчёты и очередь закреплены. '
                            'Чтобы использовать прежний токен, оставьте его путь.')
            self.refresh()
            return
        if self.profile and not messagebox.askokcancel('Изменить подключение',
                'Приёмник должен сохранить прежние базу и эпоху. Сохранить проверенное подключение к этому источнику?',
                parent=self.root):
            return
        make = self.prepare()
        profile = self.profile
        parent, name = self.val('parent'), self.val('name')

        def work():
            if not profile:
                core.leaf(name, 'Имя профиля')
                folder = core.local_path(parent, 'Закрытый каталог')
                if not folder.is_dir() or (folder / name).exists() or (folder / name).is_symlink():
                    raise ConfigError('Выберите существующий закрытый каталог и новое имя папки профиля.')
            plan = make()
            warning = core.check_plan(core.agent_exe(self.kit), plan)
            ready, message = core.report_status(plan.config)
            if not profile and (not ready or warning):
                raise ConfigError((message if not ready else warning) + ' Профиль ещё не создан. Проверьте имя файла и папку.')
            core.probe(plan)
            saved = core.update_connection(profile, plan) if profile else core.create_profile(parent, name, plan)
            return saved, message

        def done(result):
            saved, message = result
            self.display_profile(saved)
            self.status.set('Профиль сохранён. ' + message +
                            ' Для первого обмена нажмите «Обмен один раз».')
        self.work('Проверяем сопряжение перед сохранением…', work, done)

    def sync(self):
        profile = self.profile
        if not messagebox.askokcancel('Разовый обмен', 'Прочитать готовые отчёты и передать события приёмнику?', parent=self.root):
            return

        def work():
            exe = core.agent_exe(self.kit)
            core.before_launch(exe, profile)
            return core.sync_result(core.call_agent(exe, profile.path, 'sync'))
        self.work('Проверяем вход и выполняем один обмен…', work, self.status.set)

    def run_agent(self):
        profile = self.profile
        if not messagebox.askokcancel('Фоновый опрос', 'Запустить регулярный обмен в отдельном окне? Для остановки нажмите Ctrl+C в окне агента.',
                                      parent=self.root):
            return

        def work():
            exe = core.agent_exe(self.kit)
            core.before_launch(exe, profile)
            return subprocess.Popen([str(exe), '--config', str(profile.path), 'run'], cwd=exe.parent,
                                    creationflags=subprocess.CREATE_NEW_CONSOLE)

        def done(child):
            self.child = child
            self.status.set('Запущен фоновый опрос в отдельном окне. Код остановки появится здесь. '
                            'Доставку можно проверить на приёмнике и в журнале профиля.')
        self.work('Проверяем настройки и готовность отчётов…', work, done)

    def export_dialog(self):
        dialog = tk.Toplevel(self.root)
        dialog.title('Настройки для передачи оператору')
        dialog.transient(self.root)
        dialog.resizable(False, False)
        body = ttk.Frame(dialog, padding=18)
        body.pack(fill='both', expand=True)
        ttk.Label(body, text='Экспорт на ПК приёмника', style='Section.TLabel').pack(anchor='w')
        ttk.Label(body, text='Сначала зарегистрируйте календарь и источник на отдельном приёмнике shadow. '
                  'Пакет содержит только привязку и версии календаря. Файл agent.token передаётся отдельным закрытым каналом.',
                  wraplength=400, justify='left').pack(anchor='w', pady=8)
        row = ttk.Frame(body)
        row.pack(fill='x')
        ttk.Label(row, text='Порт на 127.0.0.1').pack(side='left')
        value = tk.StringVar(value='18090')
        entry = ttk.Entry(row, width=10, textvariable=value)
        entry.pack(side='left', padx=8)

        def export():
            path = filedialog.asksaveasfilename(parent=dialog, title='Сохранить пакет без секретов',
                                                initialdir=str(self.kit),
                                                initialfile=core.HANDOFF, defaultextension='.json',
                                                filetypes=[('Пакет настроек', '*.json')])
            if path:
                port = value.get().strip()
                dialog.destroy()
                self.work('Читаем зарегистрированный календарь приёмника…', lambda: core.export_handoff(port, path),
                          lambda result: self.status.set(f'Пакет без токена сохранён.\n{result}'))
        ttk.Button(body, text='Сохранить пакет…', style='Action.TButton', command=export).pack(anchor='e', pady=(10, 0))
        entry.focus_set()
        dialog.grab_set()

    def work(self, status, action, done):
        self.busy = True
        self.status.set(status)
        self.refresh()

        def thread():
            try:
                self.queue.put((done, action(), None))
            except Exception as exc:
                self.queue.put((done, None, exc))
        Thread(target=thread, daemon=True).start()

    def poll(self):
        try:
            done, result, error = self.queue.get_nowait()
        except Empty:
            pass
        else:
            self.busy = False
            if error:
                self.show_error(error)
            else:
                done(result)
            self.refresh()
        if self.child and self.child.poll() is not None:
            code = self.child.returncode
            detail = (' Проверьте журнал. Если менялись пути, сохраните данные и верните прежнее расположение '
                      'либо обратитесь к администратору.') if code else ''
            self.status.set(f'Фоновый агент остановлен. Код {code}.' + detail)
            self.child = None
            self.refresh()
        self.root.after(120, self.poll)

    def show_error(self, exc):
        if isinstance(exc, ConfigError):
            message = str(exc)
        elif isinstance(exc, subprocess.TimeoutExpired):
            message = 'Агент не завершил локальную проверку за 30 секунд.'
        elif isinstance(exc, (OSError, ValueError, RecursionError)):
            message = 'Ошибка файла или параметров. Проверьте локальные пути, формат и права доступа.'
        else:
            message = f'Внутренняя ошибка мастера ({type(exc).__name__}). Передайте сообщение администратору.'
        self.status.set(message)
        messagebox.showerror('Проверка DairyPlan', message, parent=self.root)

    def close(self):
        if self.busy:
            messagebox.showinfo('DairyPlan', 'Дождитесь завершения текущего действия.', parent=self.root)
            return
        if self.child and self.child.poll() is None and not messagebox.askokcancel(
                'Закрыть мастер', 'Агент продолжит работать в своём окне. Закрыть мастер?', parent=self.root):
            return
        self.root.destroy()


def main():
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument('--profile')
    args = parser.parse_args()
    root = tk.Tk()
    kit = Path(sys.executable if getattr(sys, 'frozen', False) else __file__).resolve().parent
    Setup(root, kit, args.profile)
    root.mainloop()


if __name__ == '__main__':
    main()
