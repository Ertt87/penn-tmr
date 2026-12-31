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
from dairyplan_agent.windows_text import (ADDRESS_EXAMPLE, NEW_JOURNAL_NOTE, NEW_JOURNAL_WARNING,
                                          REPORT_PATH_LOCKED, SAME_CONNECTION, for_worker, require_address_scheme)
if __package__:
    from . import setup_core as core
else:
    import setup_core as core


BG = '#f4f7fa'
INK = '#142739'
MUTED = '#435a6d'
ACCENT = '#156760'
EDIT_KEYS = {65: 'SelectAll', 67: 'Copy', 86: 'Paste', 88: 'Cut'}
EDIT_MENU = (('Вырезать', 'Cut'), ('Копировать', 'Copy'), ('Вставить', 'Paste'), ('Выделить всё', 'SelectAll'))
ALT = 0x20000  # Tk под Windows. Младший бит 0x0008 здесь означает NumLock.


def confirm_new_journal(parent, title='Настроить заново'):
    return messagebox.askyesno(title, NEW_JOURNAL_WARNING, default=messagebox.NO, icon=messagebox.WARNING,
                              parent=parent)


def edit_shortcut(event):
    action = EDIT_KEYS.get(event.keycode)
    if action and event.state & 0x0004 and not event.state & (0x0001 | ALT):
        event.widget.event_generate(f'<<{action}>>')
        return 'break'


def keep_alt_input(event):
    # Tk's native Ctrl bindings can also match a key with extra modifiers.
    if event.state & ALT:
        if event.type == tk.EventType.KeyPress and event.char.isprintable():
            event.widget.tk.call('ttk::entry::Insert', event.widget, event.char)
        return 'break'


def install_edit_menu(entry):
    menu = tk.Menu(entry, tearoff=False)
    for label, action in EDIT_MENU:
        menu.add_command(label=label, command=lambda action=action: entry.event_generate(f'<<{action}>>'))

    def popup(event):
        if entry.instate(('!disabled',)):
            entry.focus_set()
            menu.tk_popup(event.x_root, event.y_root)
        return 'break'

    if sys.platform == 'win32':
        entry.bind('<Control-KeyPress>', edit_shortcut)
        guard = 'DairyPlanEdit'
        widget, *tags = entry.bindtags()
        entry.bindtags((widget, guard, *tags))
        if not entry.bind_class(guard, '<<Paste>>'):
            for _, action in EDIT_MENU:
                entry.bind_class(guard, f'<<{action}>>', keep_alt_input)
    entry.bind('<Button-3>', popup)


def wrap_to_window(window, labels):
    """Only the externally sized toplevel can drive rewrapping."""
    previous = None

    def resize(event):
        nonlocal previous
        if event.widget is window and event.width != previous:
            previous = event.width
            for label, inset in labels:
                label.configure(wraplength=max(1, previous - inset))

    window.bind('<Configure>', resize, add='+')


class Setup:
    embedded = False
    default_parent = None

    def __init__(self, root, kit, initial=None, *, on_profile=None, on_close=None, default_parent=None,
                 before_profile_write=None):
        self.root, self.kit = root, kit
        self.on_profile, self.on_close = on_profile, on_close
        self.before_profile_write = before_profile_write
        self.embedded = on_profile is not None
        self.default_parent = default_parent
        self.profile = self.child = None
        self.imported = None
        self.admin = False
        self.edit = self.busy = False
        self.queue = Queue()
        self.fields = {}
        self.source_controls = []
        self.connection_controls = []
        self.wrapped = []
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
        style.map('TEntry', fieldbackground=[('disabled', '#e1e7eb')], foreground=[('disabled', '#526474')])
        style.configure('Action.TButton', foreground='white', background=ACCENT, padding=(13, 7))
        style.map('Action.TButton', background=[('disabled', '#dce5e7'), ('active', '#0c514b')],
                  foreground=[('disabled', '#526c6d')])
        style.configure('TNotebook', background=BG, tabmargins=(0, 0, 0, 0))
        style.configure('TNotebook.Tab', padding=(16, 8))
        if self.embedded:
            style.configure('Title.TLabel', font=('Segoe UI', 20, 'bold'))
            style.map('TNotebook.Tab', background=[('selected', ACCENT)], foreground=[('selected', 'white')])
        body = ttk.Frame(root, padding=(22, 15))
        body.pack(fill='both', expand=True)
        body.columnconfigure(0, weight=1)
        body.rowconfigure(3, weight=1)
        title = 'Передача доек из DairyPlan в «Анализ кормления»' if self.embedded else 'Настройка агента DairyPlan'
        heading = ttk.Label(body, text=title, style='Title.TLabel', justify='left')
        heading.grid(row=0, column=0, sticky='w', pady=(0, 9) if self.embedded else 0)
        if self.embedded:
            self.wrapped.append((heading, 44))
        else:
            ttk.Label(body, text='Анализ кормления · локальный обмен и HTTPS', style='Hint.TLabel').grid(
                row=1, column=0, sticky='w', pady=(0, 10))
        toolbar = ttk.Frame(body)
        toolbar.grid(row=2, column=0, sticky='ew', pady=(0, 12))
        self.open_button = ttk.Button(toolbar, text='Открыть прежние настройки…' if self.embedded else
                                      'Открыть сохранённый профиль…', command=self.open_dialog)
        self.open_button.pack(side='left')
        self.new_button = ttk.Button(toolbar, text='Настроить заново' if self.embedded else 'Новый профиль',
                                     command=self.reset)
        self.new_button.pack(side='left', padx=6)
        self.tabs = ttk.Notebook(body)
        self.tabs.grid(row=3, column=0, sticky='nsew')
        self.connection = self.tab('1. Подключение' if self.embedded else 'Подключение')
        self.source = self.tab('2. Отчёты' if self.embedded else 'Отчёты')
        self.storage = self.tab('3. Сохранение' if self.embedded else 'Профиль')
        self.admin_page = self.tab('Для администратора') if self.embedded else None
        self.export_button = ttk.Button(self.admin_page if self.embedded else toolbar,
                                        text='Экспорт для администратора…', command=self.export_dialog)
        if self.embedded:
            self.export_button.grid(row=6, column=0, columnspan=3, sticky='w', pady=6)
        else:
            self.export_button.pack(side='right')
        self.connection_page()
        self.source_page()
        self.storage_page()
        self.status = tk.StringVar()
        card = tk.Frame(body, bg='#e7eef3', padx=12, pady=8)
        card.grid(row=4, column=0, sticky='ew', pady=(11, 9))
        self.status_label = tk.Label(card, textvariable=self.status, bg='#e7eef3', fg=INK, anchor='w', justify='left',
                                     wraplength=760, font=('Segoe UI', 10))
        self.status_label.pack(fill='x')
        self.wrapped.append((self.status_label, 72))
        wrap_to_window(root, self.wrapped)
        actions = ttk.Frame(body)
        actions.grid(row=5, column=0, sticky='ew')
        self.check_button = ttk.Button(actions, text='Проверить', style='Action.TButton', command=self.check)
        self.save_button = ttk.Button(actions, text='Создать профиль', command=self.save)
        self.cancel_button = ttk.Button(actions, text='Отменить', command=self.cancel_edit)
        self.sync_button = ttk.Button(actions, text='Обмен один раз', command=self.sync)
        self.run_button = ttk.Button(actions, text='Запустить агент', command=self.run_agent)
        self.back_button = ttk.Button(actions, text='Закрыть настройки', command=self.close)
        if self.embedded:
            self.next_button = ttk.Button(actions, command=self.next_page)
            self.next_button.pack(side='right')
            self.tabs.bind('<<NotebookTabChanged>>', self.page_changed)
        extra = (self.back_button,) if self.embedded else (self.sync_button, self.run_button)
        for button in (self.check_button, self.save_button, *extra):
            button.pack(side='left', padx=(0, 6))
        if self.embedded:
            self.journal_note = ttk.Label(body, text=NEW_JOURNAL_NOTE, style='Hint.TLabel', justify='left')
            self.journal_note.grid(row=6, column=0, sticky='w', pady=(6, 0))
            self.wrapped.append((self.journal_note, 44))
        self.reset()
        root.protocol('WM_DELETE_WINDOW', self.close)
        if initial:
            self.open_file(initial)
        self.poll_timer = root.after(120, self.poll)

    def dispose(self):
        self.root.after_cancel(self.poll_timer)
        self.root.destroy()

    def tab(self, name):
        if not self.embedded:
            frame = ttk.Frame(self.tabs, padding=(15, 10))
            self.tabs.add(frame, text=name)
            frame.columnconfigure(1, weight=1)
            return frame
        page = ttk.Frame(self.tabs)
        self.tabs.add(page, text=name)
        frame = self.scrollable(page)
        frame.columnconfigure(1, weight=1)
        return frame

    def scrollable(self, page):
        canvas = tk.Canvas(page, bg=BG, highlightthickness=0, yscrollincrement=24, takefocus=False)
        scrollbar = ttk.Scrollbar(page, orient='vertical', command=canvas.yview)
        self.page_inset = 82 + scrollbar.winfo_reqwidth()
        canvas.configure(yscrollcommand=scrollbar.set)
        scrollbar.pack(side='right', fill='y')
        canvas.pack(side='left', fill='both', expand=True)
        frame = ttk.Frame(canvas, padding=(15, 8))
        item = canvas.create_window(0, 0, anchor='nw', window=frame)
        canvas.bind('<Configure>', lambda event: canvas.itemconfigure(item, width=event.width))
        frame.bind('<Configure>', lambda event: canvas.configure(scrollregion=(0, 0, event.width, event.height)))

        def focus(event):
            widget = event.widget
            if widget.master is frame and widget.winfo_ismapped():
                y = widget.winfo_y()
                top = canvas.canvasy(0)
                bottom = top + canvas.winfo_height()
                if y < top:
                    canvas.yview_moveto(max(0, y - 24) / frame.winfo_height())
                elif y + widget.winfo_height() > bottom:
                    canvas.yview_moveto((y + widget.winfo_height() + 24 - canvas.winfo_height()) / frame.winfo_height())

        def wheel(event):
            if str(event.widget).startswith(str(canvas)):
                if isinstance(event.widget, ttk.Combobox):
                    return
                canvas.yview_scroll(-1 if event.delta > 0 else 1, 'units')
                return 'break'

        self.root.bind('<FocusIn>', focus, add='+')
        self.root.bind('<MouseWheel>', wheel, add='+')
        return frame

    def field(self, tab, row, key, title, *, choose=None, choices=None, group=None):
        value = self.fields[key] = tk.StringVar()
        label = ttk.Label(tab, text=title)
        label.grid(row=row, column=0, sticky='w', padx=(0, 10), pady=4)
        if choices:
            entry = ttk.Combobox(tab, values=choices, textvariable=value, state='readonly')
            entry.bind('<MouseWheel>', lambda _event: 'break')
        else:
            entry = ttk.Entry(tab, textvariable=value)
            if self.embedded:
                install_edit_menu(entry)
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
        if self.embedded:
            # Notebook, page padding and scrollbar all take space inside the toplevel.
            self.wrapped.append((label, self.page_inset))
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
        options = self.admin_page if self.embedded else tab
        if self.embedded:
            self.import_hint.configure(text=
                '1. В «Анализе кормления» откройте Настройки → Интеграции → DairyPlan → «Подключить DairyPlan».\n'
                '2. Выберите «На другом компьютере», пройдите мастер и нажмите «Скачать файл подключения».\n'
                '3. Перенесите файл на этот компьютер, откройте его кнопкой выше и введите адрес.\n'
                'В версии 2.3.17 агент в мастере назван DairyPlanSetup.exe.')
            self.address_hint = self.hint(tab, 14, f'Пример адреса: {ADDRESS_EXAMPLE}. '
                                                  'Если адрес или сертификат вам неизвестны, уточните их у администратора.')
        self.admin_button = ttk.Button(options, text='Пакет администратора и отдельный ключ…', command=self.toggle_admin)
        self.admin_button.grid(row=0 if self.embedded else 3, column=0, columnspan=3, sticky='w', pady=6)
        self.package_widgets = self.field(tab, 4, 'package', 'Пакет настроек', choose='json', group=self.source_controls)
        self.legacy_button = ttk.Button(tab, text='Выбрать привязку и календарь по отдельности', command=self.toggle_legacy)
        self.legacy_button.grid(row=5, column=1, sticky='w', pady=3)
        self.legacy_controls = (self.field(tab, 6, 'binding', 'Привязка', choose='json', group=self.source_controls) +
                                self.field(tab, 7, 'calendar', 'Календарь', choose='json', group=self.source_controls))
        self.legacy = False
        self.address_widgets = self.field(tab, 8, 'address', 'Адрес приёмника', group=self.connection_controls)
        self.token_widgets = self.field(tab, 9, 'token', 'Файл ключа подключения' if self.embedded else
                                        'Файл токена агента', choose='token', group=self.connection_controls)
        self.ca_widgets = self.field(options, 1 if self.embedded else 10, 'ca',
                                     'Файл сертификата' if self.embedded else 'Публичный PEM для HTTPS',
                                     choose='pem', group=self.connection_controls)
        self.admin_hint = self.hint(options, 2 if self.embedded else 11, 'HTTP доступен только на 127.0.0.1 или [::1]. Для двух ПК нужен '
                                    'HTTPS. При системном доверии оставьте поле PEM пустым.')
        if self.embedded:
            self.admin_hint.configure(text='Если вам выдали файл сертификата (.pem) для этого адреса, выберите его. '
                                           'Если Windows уже доверяет сертификату, оставьте поле пустым.')
        self.bound = self.hint(tab, 12, '')
        self.calendar_button = ttk.Button(tab, text='Обновить расписание доек из файла…' if self.embedded else
                                          'Обновить календарь из файла подключения…',
                                          command=self.update_calendar_dialog)
        self.calendar_button.grid(row=13, column=0, columnspan=3, sticky='w', pady=6)

    def source_page(self):
        tab = self.source
        options = self.admin_page if self.embedded else tab
        self.normal_mode = 'Обычная работа' if self.embedded else core.MODES['passive']
        self.field(options, 3 if self.embedded else 0, 'mode', 'Режим',
                   choices=[self.normal_mode, core.MODES['archive']],
                   group=self.source_controls)
        self.date_widgets = self.field(tab, 1, 'date', 'Дата начала MSes', group=self.source_controls)
        self.field(tab, 2, 'reports', 'Папка отчётов', choose='directory', group=self.source_controls)
        self.kind_widgets = self.field(tab, 3, 'kind', 'Входные файлы', choices=['Combined', 'Только MSes', 'MSes и Groups'],
                                       group=self.source_controls)
        self.file_widgets = {}
        for row, key in enumerate(core.REPORT_NAMES, 4):
            title = 'Имя файла отчёта' if self.embedded and key == 'combined' else f'Имя файла {core.REPORT_NAMES[key].split(".")[0]}'
            self.file_widgets[key] = self.field(tab, row, key, title,
                                                group=self.source_controls)
        self.field(options, 4 if self.embedded else 7, 'format', 'Формат TSV', choices=['Обычный · YYYY-MM-DD, секунды, точка',
                                                          'Compact · YYYYMMDD, минуты, запятая'], group=self.source_controls)
        self.field(options, 5 if self.embedded else 8, 'encoding', 'Кодировка TSV',
                   choices=['utf-8', 'cp1251', 'cp1252'], group=self.source_controls)
        if self.embedded:
            self.report_hint = self.hint(tab, 0, '')
            self.archive_hint = self.hint(tab, 9, 'Для сверки архива выберите копию готового отчёта за нужную дату. '
                                                'Формат и кодировку можно изменить на вкладке «Для администратора».')
        else:
            self.hint(tab, 9, 'Выбирайте готовые локальные файлы. Для архива нужна закрытая копия. '
                              'Формат и кодировку уточните у администратора.')
        for key in ('mode', 'kind'):
            self.fields[key].trace_add('write', lambda *_: self.source_visibility())

    def storage_page(self):
        tab = self.storage
        self.hint(tab, 0, 'Где хранить настройки' if self.embedded else 'Куда сохранить настройки и журнал', section=True)
        self.field(tab, 1, 'parent', 'Папка для настроек' if self.embedded else 'Закрытый каталог',
                   choose='directory', group=self.source_controls)
        self.field(tab, 2, 'name', 'Имя новой папки', group=self.source_controls)
        self.profile_label = self.hint(tab, 3, '')
        if self.embedded:
            self.storage_hint = self.hint(tab, 4, '')
            return
        self.hint(tab, 4, 'Мастер создаёт новую папку. Токен хранится отдельно в secrets, очередь и журнал — в data. '
                          'Выберите каталог, доступный только оператору и учётной записи агента.')
        restart = ('При следующем запуске агент сам откроет последний профиль. ' if self.embedded else
                   'Для повторного запуска откройте сохранённый agent.json в мастере. ')
        self.hint(tab, 5, restart + 'Вкладка «Подключение» позволяет '
                          'заменить адрес, токен или PEM после проверки. Для другого источника или режима нужен отдельный '
                          'согласованный профиль и контур приёмника.')

    def select_page(self, frame):
        self.tabs.select(frame.master.master if self.embedded else frame)

    def selected_page(self):
        return self.tabs.index('current')

    def update_navigation(self):
        page = self.selected_page()
        paths = ('Далее → 2. Отчёты', 'Далее → 3. Сохранение')
        if self.profile or page >= len(paths):
            self.next_button.pack_forget()
        else:
            self.next_button.configure(text=paths[page], state='disabled' if self.busy else 'normal')
            self.next_button.pack(side='right')

    def page_changed(self, _event=None):
        self.update_navigation()
        if self.busy:
            return
        page = self.selected_page()
        if self.profile:
            hints = (
                'Здесь можно проверить подключение или обновить расписание доек.',
                'В этой вкладке показан путь, закреплённый в журнале.',
                'Настройки сохранены. Чтобы вернуться к окну состояния, нажмите «Закрыть настройки».',
                'Параметры сохранённого профиля.',
            )
        elif self.admin:
            hints = ('Укажите пакет настроек, адрес и ключ подключения.',
                     'Укажите папку и имена отчётов.', 'Проверьте настройки перед сохранением.',
                     'Укажите формат и кодировку отчётов.')
        else:
            hints = (
                'Файл подключения открыт. Введите адрес и нажмите «Далее → 2. Отчёты».' if self.imported else
                'Храните файл подключения как пароль: в нём ключ доступа.',
                'Укажите папку и имя готового отчёта.',
                'Нажмите «Проверить», затем «Сохранить и начать».',
                'Здесь можно выбрать сертификат, формат и кодировку отчёта.' if self.imported else
                'Формат и кодировку отчёта можно выбрать здесь. Поле сертификата появится после открытия файла подключения.',
            )
        self.status.set(hints[page])

    def next_page(self):
        try:
            if self.selected_page() == 0:
                self.require_connection()
                self.select_page(self.source)
            else:
                self.select_page(self.storage)
        except ConfigError as exc:
            self.show_error(exc)

    def require_connection(self):
        core.require(self.admin or self.imported is not None, 'Сначала откройте файл подключения из «Анализа кормления».')
        address = self.val('address')
        core.require(address, 'Введите адрес «Анализа кормления» на вкладке «1. Подключение».')
        require_address_scheme(address)

    def val(self, key):
        return self.fields[key].get().strip()

    def put(self, key, value):
        self.fields[key].set(value)

    def mode(self):
        return 'passive' if self.val('mode') == self.normal_mode else 'archive'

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
        if self.embedded:
            self.visible([self.archive_hint], archive)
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
        self.put('mode', core.MODES['archive'] if self.admin else self.normal_mode)
        self.connection_visibility()
        if self.embedded:
            self.select_page(self.connection)
            self.refresh()
        self.status.set('Выберите выданные администратором настройки, адрес и файл ключа подключения.' if self.admin else
                        'Откройте файл подключения из программы «Анализ кормления».' if self.embedded else
                        'Откройте файл подключения, полученный от мастера TMR.')

    def connection_visibility(self):
        saved = self.profile is not None
        importing = not saved and not self.admin
        replacing = self.embedded and self.edit
        admin = not saved and self.admin
        self.connection_title.configure(text='Текущее подключение' if saved and self.embedded else
                                        'Подключение к сохранённому источнику' if saved else
                                        'Подключение из пакета администратора' if admin else
                                        'Подключение к «Анализу кормления»')
        self.admin_button.configure(text=('Вернуться к файлу подключения' if self.embedded else
                                          'Вернуться к файлу подключения из TMR') if admin else
                                      'Пакет администратора и отдельный ключ…')
        self.legacy_button.configure(text='Выбрать общий пакет настроек' if self.legacy else
                                     'Выбрать привязку и календарь по отдельности')
        self.address_widgets[0].configure(text='Адрес «Анализа кормления»' if self.embedded else
                                          'HTTPS-адрес приёмника' if importing else 'Адрес приёмника')
        self.visible([self.import_button], importing or replacing)
        self.visible([self.import_hint], importing)
        self.visible([self.admin_button], not saved)
        self.visible(self.legacy_controls, self.legacy and admin)
        self.visible(self.package_widgets, not self.legacy and admin)
        self.visible([self.legacy_button], admin)
        self.visible(self.token_widgets, saved or admin)
        connected = saved or admin or self.imported is not None
        self.visible(self.address_widgets, self.embedded or connected)
        self.visible(self.ca_widgets, connected)
        self.visible([self.admin_hint], connected if self.embedded else saved or admin)
        if self.embedded:
            self.address_hint.configure(text=(
                f'Пример адреса: {ADDRESS_EXAMPLE}. '
                'Если адрес или сертификат вам неизвестны, уточните их у администратора.' if connected else
                f'Сначала откройте файл подключения. Затем введите адрес. Пример: {ADDRESS_EXAMPLE}.'))
            self.visible([self.address_hint], importing)
            self.visible([self.bound], False)
        self.visible([self.calendar_button], saved)

    def import_dialog(self):
        path = filedialog.askopenfilename(parent=self.root, title='Откройте файл подключения из «Анализа кормления»'
                                          if self.embedded else 'Откройте файл подключения из TMR',
                                          initialdir=self.dialog_folder(),
                                          filetypes=[('Файл подключения DairyPlan', core.CONNECTION_GLOB),
                                                     ('Все файлы', '*')])
        if path:
            self.open_connection(path)

    def open_connection(self, path):
        if self.embedded and self.edit:
            try:
                connection = core.read_connection(path)
                receiver = self.profile.config['receiver']
                core.require(connection.binding == {key: receiver[key] for key in ('dbId', 'epoch')},
                             'Выберите файл из того же подключения в «Анализе кормления».')
            except (OSError, ValueError, RecursionError) as exc:
                self.show_error(exc)
                return
            self.imported = connection
            self.put('token', 'Ключ из файла подключения')
            self.status.set('Ключ загружен. Проверьте адрес и нажмите «Сохранить подключение».')
            return
        self.imported = None
        self.put('address', '')
        self.put('ca', '')
        try:
            self.imported = core.read_connection(path)
        except (OSError, ValueError, RecursionError) as exc:
            self.connection_visibility()
            if self.embedded:
                self.refresh()
            self.show_error(exc)
            return
        self.connection_visibility()
        if self.embedded:
            self.refresh()
            self.status.set('Файл подключения открыт. Введите адрес и нажмите «Далее → 2. Отчёты».')
            return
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
                      'pem': ('Файл сертификата' if self.embedded else 'Публичный сертификат PEM', '*.pem')}
            path = filedialog.askopenfilename(parent=self.root, title=labels[kind][0],
                                              initialdir=self.dialog_folder(),
                                              filetypes=[labels[kind], ('Все файлы', '*')])
        if path:
            self.put(key, path)

    def reset(self):
        confirmed = bool(self.embedded and self.profile)
        if confirmed and not confirm_new_journal(self.root):
            self.on_close()
            return
        self.new_journal_confirmed = confirmed
        self.profile = None
        self.edit = False
        self.admin = False
        self.imported = None
        for key in self.fields:
            self.put(key, '')
        for key, value in {'mode': self.normal_mode, 'kind': 'Combined',
                           'format': 'Обычный · YYYY-MM-DD, секунды, точка', 'encoding': 'utf-8',
                           'name': 'Профиль DairyPlan', **core.REPORT_NAMES}.items():
            self.put(key, value)
        if self.default_parent is not None:
            self.put('parent', str(self.default_parent))
            name = 'Настройки DairyPlan'
            index = 1
            while (self.default_parent / name).exists() or (self.default_parent / name).is_symlink():
                index += 1
                name = f'Настройки DairyPlan {index}'
            self.put('name', name)
        self.legacy = False
        self.connection_visibility()
        self.profile_label.configure(text='')
        self.bound.configure(text='')
        self.source_visibility()
        self.select_page(self.connection)
        if self.embedded:
            self.page_changed()
        else:
            self.status.set('На ПК DairyPlan откройте файл, выданный мастером подключения в TMR. '
                            'Храните и передавайте этот файл как пароль.')
        self.refresh()
        if self.embedded:
            self.initial_fields = self.inputs()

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
        self.put('mode', core.MODES['archive'] if 'archiveDate' in data else self.normal_mode)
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
        if not self.embedded:
            self.bound.configure(text=f"Источник {data['versions'][0]['sourceId']} · календарей {len(data['versions'])}")
        self.profile_label.configure(text=str(profile.path))
        self.connection_visibility()
        self.source_visibility()
        self.refresh()

    def open_dialog(self):
        path = filedialog.askopenfilename(parent=self.root, title='Откройте прежние настройки (agent.json)'
                                          if self.embedded else 'Откройте agent.json',
                                          initialdir=self.dialog_folder(),
                                          filetypes=[('Профиль агента', 'agent.json'), ('JSON', '*.json')])
        if path:
            self.open_file(path)

    def open_file(self, path):
        try:
            profile = core.open_profile(path)
        except (OSError, ValueError, RecursionError) as exc:
            self.show_error(exc)
            return
        if self.embedded:
            self.on_profile(profile)
            return
        self.display_profile(profile)
        self.status.set('Профиль открыт. «Проверить» проверяет доступность файлов и сопряжение. '
                        'Для обмена или фонового запуска нажмите отдельную кнопку.')

    def update_calendar_dialog(self):
        profile = self.profile
        if profile is None:
            return
        path = filedialog.askopenfilename(parent=self.root, title='Откройте свежий файл подключения из «Анализа кормления»'
                                          if self.embedded else 'Откройте свежий файл подключения из TMR',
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
        if not messagebox.askokcancel('Обновить расписание доек' if self.embedded else 'Обновить календарь',
                f'Добавить версии: {added}.\nПрежние версии, привязка, журнал и очередь сохраняются. '
                'Продолжить?', parent=self.root):
            return

        def work():
            plan = core.saved_plan(profile)
            candidate = core.Prepared({**plan.config, 'versions': connection.versions}, plan.token, plan.ca)
            core.probe(candidate)

            if not self.embedded:
                return core.extend_calendar(profile, connection)

        def done(saved):
            self.display_profile(saved)
            if self.embedded:
                self.on_profile(saved)
                return
            self.status.set('Календарь обновлён. Прежние журнал и очередь сохранены. '
                            'Теперь нажмите «Обмен один раз» или «Запустить агент».')

        def update(_):
            self.work('Сохраняем расписание доек…' if self.embedded else 'Сохраняем календарь…',
                      lambda: core.extend_calendar(profile, connection, embedded=self.embedded), done,
                      writes_profile=True)

        self.work('Проверяем расписание доек перед обновлением…' if self.embedded else
                  'Проверяем календарь приёмника перед обновлением…', work, update if self.embedded else done)

    def refresh(self):
        saved = self.profile is not None
        active = self.child is not None and self.child.poll() is None
        for widget, state in self.source_controls:
            widget.configure(state='disabled' if saved or self.busy else state)
        for widget, state in self.connection_controls:
            widget.configure(state='disabled' if (saved and not self.edit) or self.busy else state)
        if self.embedded:
            if not (saved or self.admin or self.imported):
                self.address_widgets[1].configure(state='disabled')
            self.update_navigation()
            self.report_hint.configure(text=REPORT_PATH_LOCKED if saved else
                                       'Выберите папку, куда DairyPlan записывает готовый отчёт. '
                                       'Если отчёт называется иначе, исправьте имя файла.')
            self.storage_hint.configure(text='Здесь указан файл сохранённых настроек.' if saved else
                                        'Можно оставить папку вашего пользователя Windows. '
                                        'Если выберете другую, ограничьте доступ к ней: здесь хранится ключ подключения.')
            self.visible([self.journal_note], not saved)
        for widget in (self.open_button, self.new_button, self.export_button, self.check_button, self.cancel_button):
            widget.configure(state='disabled' if self.busy else 'normal')
        for button in (self.legacy_button, self.admin_button):
            button.configure(state='disabled' if self.busy or saved else 'normal')
        self.import_button.configure(state='disabled' if self.busy or (saved and not (self.embedded and self.edit))
                                     else 'normal')
        self.save_button.configure(text=('Сохранить подключение' if self.edit else 'Изменить подключение…') if saved
                                   else 'Сохранить и начать' if self.embedded else 'Создать профиль',
                                   state='disabled' if self.busy or active else 'normal')
        if self.edit:
            self.cancel_button.pack(side='left', before=self.back_button if self.embedded else self.sync_button,
                                    padx=(0, 6))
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
                if self.embedded and editing:
                    require_address_scheme(fields['address'])
                return core.saved_plan(profile, address=fields['address'] if editing else None,
                                       token_path=fields['token'] if editing else None,
                                       ca_path=fields['ca'] if editing else None,
                                       connection=imported if fields['token'] == 'Ключ из файла подключения' else None)
            fmt = 'compact' if fields['format'].startswith('Compact') else 'iso'
            options = dict(mode=mode, date=fields['date'], report_folder=fields['reports'],
                           filenames={key: fields[key] for key in names}, fmt=fmt, encoding=fields['encoding'])
            if not admin:
                if self.embedded:
                    core.require(imported is not None, 'Сначала откройте файл подключения из «Анализа кормления».')
                    core.require(fields['address'], 'Введите адрес «Анализа кормления» на вкладке «1. Подключение».')
                    require_address_scheme(fields['address'])
                    core.require(fields['reports'], 'Укажите папку отчётов на вкладке «2. Отчёты».')
                return core.connection_plan(imported, fields['address'], fields['ca'],
                                            allow_loopback=self.embedded, **options)
            bind, versions = core.transferred('' if legacy else fields['package'], fields['binding'], fields['calendar'])
            if self.embedded:
                require_address_scheme(fields['address'])
            return core.make_plan(enabled_binding=bind, versions=versions, address=fields['address'],
                                  token_path=fields['token'], ca_path=fields['ca'], **options)
        return make

    def check(self):
        make = self.prepare()
        creating = self.profile is None

        def work():
            plan = make()
            warning = core.check_plan(None if self.embedded else core.agent_exe(self.kit), plan)
            core.probe(plan)
            ready, message = core.report_status(plan.config)
            if self.embedded:
                remarks = message.removeprefix('Готовность отчётов проверена. ').strip()
                summary = 'Связь есть, отчёт читается.' if ready else 'Связь есть.'
                if remarks:
                    summary += ' ' + remarks
                if creating and ready and not warning:
                    summary += ' Нажмите «Сохранить и начать».'
                return summary + ('\n' + warning if warning and ready else '')
            summary = 'Сопряжение подтверждено. ' + message
            if creating and ready and not warning:
                summary += ' Нажмите «Создать профиль».'
            return summary + ('\n' + warning if warning and ready else '')
        self.work('Проверяем связь и отчёт…' if self.embedded else 'Проверяем настройки, токен и готовность файлов…',
                  work, self.status.set)

    def cancel_edit(self):
        self.display_profile(self.profile)
        self.status.set('Изменения подключения отменены.')

    def save(self):
        if self.profile and not self.edit:
            self.edit = True
            self.connection_visibility()
            self.select_page(self.connection)
            self.status.set('Укажите новые параметры подключения. Чтобы оставить прежний ключ, не меняйте путь к нему.'
                            if self.embedded else
                            'Укажите новые параметры подключения. Источник, режим, отчёты и очередь закреплены. '
                            'Чтобы использовать прежний токен, оставьте его путь.')
            self.refresh()
            return
        if self.profile and not messagebox.askokcancel('Изменить подключение',
                SAME_CONNECTION if self.embedded else
                'Приёмник должен сохранить прежние базу и эпоху. Сохранить проверенное подключение к этому источнику?',
                parent=self.root):
            return
        make = self.prepare()
        profile = self.profile
        parent, name = self.val('parent'), self.val('name')

        def write(plan, message, folder):
            if profile:
                return core.update_connection(profile, plan), message
            if self.default_parent is not None and folder == self.default_parent:
                folder.mkdir(mode=0o700, exist_ok=True)
            return core.create_profile(parent, name, plan), message

        def work():
            folder = None
            if not profile:
                core.leaf(name, 'Имя новой папки' if self.embedded else 'Имя профиля')
                folder = core.local_path(parent, 'Папка для настроек' if self.embedded else 'Закрытый каталог')
                use_default = self.default_parent is not None and folder == self.default_parent
                if ((not use_default and not folder.is_dir()) or
                        (folder / name).exists() or (folder / name).is_symlink()):
                    if self.embedded:
                        raise ConfigError('Выберите существующую папку для настроек и укажите свободное имя новой папки.')
                    raise ConfigError('Выберите существующий закрытый каталог и новое имя папки профиля.')
            plan = make()
            warning = core.check_plan(None if self.embedded else core.agent_exe(self.kit), plan)
            ready, message = core.report_status(plan.config)
            if not profile and (not ready or warning):
                hint = ' Настройки ещё не сохранены.' if self.embedded else ' Профиль ещё не создан. Проверьте имя файла и папку.'
                raise ConfigError((message if not ready else warning) + hint)
            has_history = core.probe(plan)
            if self.embedded:
                return plan, message, has_history, folder
            return write(plan, message, folder)

        def done(result):
            saved, message = result
            self.display_profile(saved)
            if self.embedded:
                self.on_profile(saved, created=profile is None)
                return
            self.status.set('Профиль сохранён. ' + message +
                            ' Для первого обмена нажмите «Обмен один раз».')

        def save_checked(result):
            plan, message, has_history, folder = result
            if (self.embedded and not profile and has_history and not self.new_journal_confirmed and
                    not confirm_new_journal(self.root, 'Сохранить и начать')):
                self.page_changed()
                return

            self.work('Сохраняем настройки…', lambda: write(plan, message, folder), done,
                      writes_profile=profile is not None)

        self.work('Проверяем связь перед сохранением…' if self.embedded else 'Проверяем сопряжение перед сохранением…',
                  work, save_checked if self.embedded else done)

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
        if self.embedded:
            install_edit_menu(entry)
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

    def work(self, status, action, done, *, writes_profile=False):
        self.busy = True
        self.status.set(status)
        self.refresh()

        def thread():
            try:
                self.queue.put((done, action(), None))
            except Exception as exc:
                self.queue.put((done, None, exc))
        def start():
            Thread(target=thread, daemon=True).start()

        if writes_profile and self.before_profile_write:
            self.before_profile_write(start)
        else:
            start()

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
        self.poll_timer = self.root.after(120, self.poll)

    def show_error(self, exc):
        if isinstance(exc, ConfigError):
            message = for_worker(str(exc)) if getattr(self, 'embedded', False) else str(exc)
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
        if self.embedded:
            if (not self.profile and (self.imported or self.inputs() != self.initial_fields) and
                    not messagebox.askyesno('Закрыть настройки', 'Закрыть окно и потерять введённые данные?',
                                           default=messagebox.NO, parent=self.root)):
                return
            self.on_close()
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
