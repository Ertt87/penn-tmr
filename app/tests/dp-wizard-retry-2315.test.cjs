'use strict';

// Быстрый мастер DairyPlan: посторонняя запись во время настройки не должна стирать введённое.
// Настоящий сервер на 127.0.0.1, одноразовые каталоги и headless Chrome. Данные синтетические.
//   node --test app/tests/dp-wizard-retry-2315.test.cjs   (Chrome: DP_CHROME, Python: DP_PYTHON)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');

const scratch = process.env.BB_THREAD_STORAGE || os.tmpdir();
const chromePath = process.env.DP_CHROME || (process.platform === 'win32' ?
  path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe') : 'google-chrome');

const receiverProgram = String.raw`
import json
from pathlib import Path
import socket
import sys
import threading
from types import SimpleNamespace
from srv import dairyplan, dairyplan_desktop, dairyplan_quick, dairyplan_rules, db, http_api, state

root = Path(state.DATA)
stop = threading.Event()
calls = dict(prompt=0, info=0, preview=0, setup=0)
during_prompt = []
serial = [0]

def guard(original):
    def call(sock, address):
        if not isinstance(address, tuple) or address[0] not in ('127.0.0.1', '::1'):
            raise OSError('Only loopback is available in this fixture')
        return original(sock, address)
    return call
socket.socket.connect = guard(socket.socket.connect)
socket.socket.connect_ex = guard(socket.socket.connect_ex)

def measurement():
    serial[0] += 1
    db.push([dict(id='walk-%d' % serial[0], kind='walk', data=dict(date='2030-01-01', group='Группа 1', note=serial[0]))])

def prompt(action, detail=''):
    if action == 'pick':
        return str(root / 'Combined.tsv')
    if action == 'setup':
        calls['prompt'] += 1
        while during_prompt:
            during_prompt.pop()()
dairyplan_desktop.prompt = prompt

# Ключи только в памяти: DPAPI и профиль Windows в стенде не участвуют.
tokens = dict(agentToken='fixture-only-agent-' + 'a' * 48, adminToken='fixture-only-admin-' + 'b' * 48)
values = iter(list(tokens.values()) * 2)
dairyplan_quick.secrets = SimpleNamespace(token_urlsafe=lambda _: next(values))
def protect(data, *, decrypt=False):
    profile = json.loads(data)
    if decrypt:
        profile.update(tokens)
    else:
        for name in tokens:
            del profile[name]
    return dairyplan_rules.encode(profile).encode('utf-8')
dairyplan_desktop.protect = protect

db.init_db()
db.push([dict(id='settings', kind='settings', data=dict(groups=['Группа 1', 'Сухостой']))])

def set_meta(key, value):
    with state.LOCK, db.db_tx(write=True) as con:
        con.execute('INSERT OR REPLACE INTO meta VALUES(?,?)', (key, value))

def other_setup(session):
    info = session.request('info', {})
    session.request('setup', dict(expectedDbId=info['dbId'], expectedEpoch=info['epoch'], expectedRev=info['rev'],
        confirm=True, author='Другой оператор', config={'from': '2030-01-01', 'offset': '+00:00',
        'dayStart': '04:00', 'schedule': 1, 'slots': [dict(id='1', start='05:00', end='07:00')],
        'mappings': [dict(group=1, name='Группа 1')]}))

class Handler(http_api.Handler):
    def do_GET(self):
        name = self.path.removeprefix('/fixture/')
        if name == self.path:
            return super().do_GET()
        if name == 'measurement':
            measurement()
        elif name == 'measurement-during-prompt':
            during_prompt.append(measurement)
        elif name == 'groups':
            db.push([dict(id='settings', kind='settings', data=dict(groups=['Группа 1', 'Сухостой', 'Новотельные']),
                          baseRev=None)])
        elif name == 'epoch':
            set_meta('epoch', str(int(self.server.dairyplan_quick.request('info', {})['epoch']) + 1))
        elif name == 'database':
            set_meta('db_id', 'f' * 32)
        elif name == 'other-setup':
            other_setup(self.server.dairyplan_quick)
        info = self.server.dairyplan_quick.request('info', {})
        with db.db_tx() as con:
            configs = [json.loads(row[0]) for row in con.execute('SELECT body FROM dp_config ORDER BY version')]
        return self.send_json(dict(calls=calls, configs=configs, info=info))

    def do_POST(self):
        name = self.path.removeprefix('/api/dairyplan/quick/')
        if name in calls:
            calls[name] += 1
        return super().do_POST()

with http_api.Server(('127.0.0.1', 0), Handler) as server:
    state.NET_INFO['port'] = server.server_port
    server.dairyplan_quick = dairyplan_quick.Session(server.server_port, stop)
    listener = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
    listener.start()
    try:
        print(server.server_port, flush=True)
        sys.stdin.buffer.read(1)
    finally:
        stop.set()
        if server.dairyplan_quick.worker:
            server.dairyplan_quick.worker.join(6)
        server.shutdown()
        listener.join()
`;

async function waitFor(read, label, timeout = 15000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const result = await read();
    if (result) return result;
    await delay(50);
  }
  throw new Error(`Таймаут: ${label}`);
}

async function connect(url) {
  const socket = new WebSocket(url);
  await once(socket, 'open');
  const pending = new Map(), errors = [];
  let next = 0;
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.exceptionThrown') {
      const e = message.params.exceptionDetails;
      errors.push(e.exception?.description || e.text);
    }
    const callback = pending.get(message.id);
    if (!callback) return;
    pending.delete(message.id);
    clearTimeout(callback.timer);
    if (message.error) callback.reject(new Error(message.error.message));
    else callback.resolve(message.result);
  });
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++next;
      const timer = setTimeout(() => reject(new Error(`Chrome не ответил: ${method}`)), 10000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  return { send, errors, close: () => socket.close() };
}

const quick = 'dialog.dp-quick[open]';
const inQuick = selector => `${quick} ${selector}`;

// Поднимает приёмник и браузер, открывает мастер и доводит оператора до проверки перед подключением.
async function withWizard(run) {
  const tmp = await fs.mkdtemp(path.join(scratch, 'dp-wizard-retry-'));
  const data = path.join(tmp, 'data');
  await fs.mkdir(data);
  const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10), compact = day.replaceAll('-', '');
  await fs.writeFile(path.join(data, 'Combined.tsv'), [
    `BEGIN\t${compact}\t06:56`, `G\t1\t150,00\t8\t${compact}\t06:10\t06:35\tKg`,
    `S\t${compact}\t06:55\t${compact}\t06:05\t06:40\t7\t2\t150,00\t8\t0\tKg`, 'ROWS\t1\t1', '$', ''].join('\r\n'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(TMR_|PYTHONPATH$)/i.test(key)));
  const server = spawn(process.env.DP_PYTHON || 'python', ['-B', '-X', 'utf8', '-c', receiverProgram], {
    cwd: path.join(__dirname, '..'), windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...env, TMR_QUIET: '1', TMR_LOCAL_ONLY: '1', TMR_DATA_DIR: data, TMR_CONFIG_PATH: path.join(tmp, 'config.json') },
  });
  const closed = once(server, 'close');
  server.stdin.on('error', () => {});
  const chromium = spawn(chromePath, ['--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-port=0', `--user-data-dir=${path.join(tmp, 'chrome')}`, 'about:blank'],
  { stdio: 'ignore', windowsHide: true });
  const chromeClosed = once(chromium, 'close').catch(() => []);
  let page;
  try {
    const port = await Promise.race([once(createInterface({ input: server.stdout }), 'line').then(([line]) => +line),
      closed.then(([code]) => { throw new Error(`Приёмник завершился до запуска: ${code}`); })]);
    const origin = `http://127.0.0.1:${port}`;
    const debugPort = await waitFor(async () => +(await fs.readFile(path.join(tmp, 'chrome', 'DevToolsActivePort'), 'utf8')
      .catch(() => '')).split('\n')[0], 'запуск Chrome');
    const tabs = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    page = await connect(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl);

    const evaluate = async code => {
      const result = await page.send('Runtime.evaluate', { expression: code, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    const q = selector => `document.querySelector(${JSON.stringify(selector)})`;
    const exists = selector => evaluate(`Boolean(${q(selector)})`);
    const text = selector => evaluate(`${q(selector)}?.textContent || ''`);
    const visible = selector => waitFor(() => evaluate(`Boolean(${q(selector)}?.getClientRects().length)`), selector);
    const click = async selector => {
      await visible(selector);
      const { x, y } = await evaluate(`(() => { const el = ${q(selector)}; el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      for (const type of ['mousePressed', 'mouseReleased']) {
        await page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
      }
    };
    const fill = (name, value) => evaluate(`(() => { const el = ${q(inQuick(`[name="${name}"]`))};
      el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const fixture = async name => (await fetch(`${origin}/fixture/${name}`, { signal: AbortSignal.timeout(20000) })).json();
    const next = () => click(inQuick('button[type=submit]'));
    const errorText = async () => { await visible(inQuick('[data-quick-error]:not([hidden])')); return text(inQuick('[data-quick-error]')); };
    const open = async () => {
      await waitFor(() => evaluate('Boolean(window.Store?.state.dbId) && Store.state.outbox.length === 0'), 'синхронизация');
      await click('[data-dp-quick]');
      await visible(quick);
    };

    await page.send('Runtime.enable');
    await page.send('Page.enable');
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('tmr.user', '"Оператор"')` });
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1320, height: 960, deviceScaleFactor: 1, mobile: false });
    await page.send('Page.navigate', { url: origin + '/#/settings/integrations' });
    await open();
    await next();
    await click(inQuick('[data-quick-pick]'));
    const file = path.join(data, 'Combined.tsv');
    await waitFor(async () => await evaluate(`${q(inQuick('[name=file]'))}.value`) === file, 'путь к отчёту');
    const reportStep = await text(quick);
    await next();
    await visible(inQuick('[name=offset]'));
    await fill('offset', '+00:00');
    await fill('date', day);
    await fill('dayStart', '03:30');
    await next();
    await visible(inQuick('[name=confirmed]'));
    const summary = await text(inQuick('.dp-quick-summary'));
    const confirm = async () => { await click(inQuick('[name=confirmed]')); await next(); };
    const recheck = () => click(inQuick('[data-quick-recheck]'));
    const saved = () => waitFor(async () => (await text(quick)).includes('Настройки сохранены'), 'подключение сохранено');

    await run({ day, file, reportStep, summary, evaluate, exists, text, visible, click, fill, fixture, next, open,
      errorText, confirm, recheck, saved });
    assert.deepEqual(page.errors, []);
  } finally {
    if (page) {
      await Promise.race([page.send('Browser.close').catch(() => {}), chromeClosed, delay(1500)]);
      page.close();
    }
    if (chromium.exitCode === null) chromium.kill();
    await chromeClosed;
    server.stdin.end();
    await closed;
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
}

test('обычная запись: подключение с первого раза, подсказки режимов у выбора', () => withWizard(async ui => {
  assert.match(ui.reportStep, /Обычная сверка.*читает новые поступления после подключения.*без подтверждённого итога/);
  assert.match(ui.reportStep, /Сверить архивный день.*Для уже готового файла/);
  await ui.confirm();
  await ui.saved();
  const state = await ui.fixture('state');
  assert.deepEqual([state.calls.setup, state.calls.prompt, state.configs.length], [1, 1, 1]);
}));

test('замер с другого устройства: введённое на месте, повтор только после сверки и подтверждения', () => withWizard(async ui => {
  await ui.fixture('measurement');
  await ui.confirm();
  assert.match(await ui.errorText(), /не выполнено.*Введённое осталось.*Сверить настройки заново/);
  assert.equal(await ui.text(inQuick('.dp-quick-summary')), ui.summary);
  assert.equal(await ui.exists(inQuick('button[type=submit]')), false, 'до сверки отправить нечего');
  let state = await ui.fixture('state');
  assert.deepEqual([state.calls.setup, state.calls.prompt, state.configs.length], [1, 0, 0]);

  // «Назад» и «Далее» не снимают требование сверки и не теряют значения.
  await ui.click(inQuick('[data-quick-back]'));
  await ui.visible(inQuick('[name=dayStart]'));
  assert.equal(await ui.evaluate(`document.querySelector('${inQuick('[name=dayStart]')}').value`), '03:30');
  await ui.next();
  await ui.visible(inQuick('[data-quick-recheck]'));

  const before = (await ui.fixture('state')).calls;
  await ui.recheck();
  await ui.visible(inQuick('[name=confirmed]'));
  assert.match(await ui.text(inQuick('[data-quick-status]')), /группы стада прежние/);
  assert.equal(await ui.evaluate(`document.querySelector('${inQuick('[name=confirmed]')}').checked`), false);
  assert.equal(await ui.text(inQuick('.dp-quick-summary')), ui.summary);
  state = await ui.fixture('state');
  assert.equal(state.calls.info, before.info + 1);
  assert.equal(state.calls.setup, 1, 'сверка ничего не записывает');
  await ui.next(); // без отметки подтверждения форма не отправляется
  await delay(300);
  assert.equal((await ui.fixture('state')).calls.setup, 1);

  // Вторая посторонняя запись уже во время окна Windows: сервер отклоняет, путь повторяется.
  await ui.fixture('measurement-during-prompt');
  await ui.confirm();
  assert.match(await ui.errorText(), /Сверить настройки заново/);
  assert.equal((await ui.fixture('state')).configs.length, 0);
  await ui.recheck();
  await ui.visible(inQuick('[name=confirmed]'));
  await ui.confirm();
  await ui.saved();
  state = await ui.fixture('state');
  assert.deepEqual([state.calls.setup, state.calls.prompt, state.configs.length], [3, 2, 1]);
  const config = state.configs[0];
  assert.deepEqual([config.from, config.offset, config.dayStart, config.schedule], [ui.day, '+00:00', '03:30', 7]);
  assert.deepEqual(config.mappings.map(({ group, name }) => [group, name]), [[1, 'Группа 1']]);
  assert.equal(await ui.evaluate(`JSON.stringify([localStorage, sessionStorage]).includes('Combined.tsv')`), false,
    'черновик мастера не уходит в хранилище браузера');
}));

for (const [change, reason] of [
  ['groups', /справочник групп стада/],
  ['epoch', /эпоха/],
  ['database', /Изменилась база/],
  ['other-setup', /Состояние подключения DairyPlan изменилось/],
]) {
  test(`смена контекста (${change}): сверка прекращает операцию, старое не отправляется`, () => withWizard(async ui => {
    await ui.fixture(change);
    if (change === 'groups') assert.equal((await ui.fixture('state')).info.groups.length, 3);
    const configs = (await ui.fixture('state')).configs.length;
    // Вкладка могла уже получить новое при фоновой синхронизации: тогда отправки нет вовсе.
    await ui.confirm();
    await ui.errorText();
    if (await ui.exists(inQuick('[data-quick-recheck]'))) await ui.recheck();
    await waitFor(async () => /Подключение прекращено|Действие прекращено/.test(await ui.text(quick)), 'операция прекращена');
    const message = await ui.errorText();
    assert.match(message, change === 'epoch' || change === 'database' ? /эпоха|база/ : reason);
    assert.equal(await ui.exists(inQuick('button[type=submit]')), false);
    assert.equal(await ui.exists(inQuick('[data-quick-recheck]')), false);
    assert.equal(await ui.exists(inQuick('[data-quick-back]')), false);
    assert.equal(await ui.text(inQuick('.dp-quick-summary')), ui.summary, 'введённое видно для справки');
    await ui.evaluate(`document.querySelector('${inQuick('form')}').requestSubmit()`);
    await delay(300);
    const state = await ui.fixture('state');
    assert.ok(state.calls.setup <= 1, 'повторной записи нет');
    assert.equal(state.configs.length, configs);
  }));
}

test('вкладка уже увидела новую эпоху: объяснение вместо молчащей кнопки', () => withWizard(async ui => {
  await ui.fixture('epoch');
  const epoch = (await ui.fixture('state')).info.epoch;
  await ui.evaluate('Store.sync({ silent: true })');
  await waitFor(() => ui.evaluate(`String(Store.state.epoch) === ${JSON.stringify(epoch)}`), 'вкладка получила эпоху');
  await ui.confirm();
  assert.match(await ui.errorText(), /Изменились база, эпоха или оператор.*прекращено/);
  assert.equal(await ui.exists(inQuick('button[type=submit]')), false);
  assert.equal(await ui.evaluate(`document.querySelector('${inQuick('[data-dp-close]')}').disabled`), false);
  assert.equal((await ui.fixture('state')).calls.setup, 0);
}));
