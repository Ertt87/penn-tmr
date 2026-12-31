'use strict';

// Chrome/Edge already installed, a disposable profile, and a localhost receiver.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once, EventEmitter } = require('node:events');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');

const output = process.env.DP_QUICK_ARTIFACTS || process.env.BB_THREAD_STORAGE;
const route = '/#/settings/integrations';
const chromePath = process.env.DP_CHROME || (process.platform === 'win32' ?
  path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe') : 'google-chrome');

async function waitFor(read, label, timeout = 10000) {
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
  const pending = new Map();
  const events = new EventEmitter();
  let next = 0;
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    const callback = pending.get(message.id);
    if (!callback) return events.emit(message.method, message.params);
    pending.delete(message.id);
    clearTimeout(callback.timer);
    if (message.error) callback.reject(new Error(message.error.message));
    else callback.resolve(message.result);
  });
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++next;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Chrome не ответил: ${method}`));
      }, 10000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  return { send, events, close: () => socket.close() };
}

async function withChrome(tmp, run, restarted = false) {
  const profile = path.join(tmp, restarted ? 'chrome-after-restart' : 'chrome');
  const chromium = spawn(chromePath, [
    '--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    ...(process.env.DP_CHROME_NO_SANDBOX === '1' ? ['--no-sandbox'] : []), 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let failure, startupErrors = '';
  chromium.on('error', error => { failure = error; });
  chromium.stderr.on('data', data => { startupErrors = (startupErrors + data).slice(-4000); });
  const closed = once(chromium, 'close').catch(() => []);
  let page;
  try {
    const port = await waitFor(async () => {
      if (failure) throw failure;
      if (chromium.exitCode !== null) throw new Error(startupErrors);
      const file = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
      return +file.split('\n')[0];
    }, 'запуск Chrome');
    const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    page = await connect(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl);
    await run(page);
  } finally {
    if (page) {
      await Promise.race([page.send('Browser.close').catch(() => {}), closed, delay(1500)]);
      page.close();
    }
    if (chromium.exitCode === null) chromium.kill();
    await closed;
  }
}

function controls(page) {
  const errors = [];
  const failedResponses = [];
  const ownerRequests = [];
  const ownerResponses = [];
  page.events.on('Runtime.exceptionThrown', ({ exceptionDetails: e }) => errors.push(e.exception?.description || e.text));
  page.events.on('Runtime.consoleAPICalled', entry => {
    if (entry.type === 'error') errors.push(entry.args.map(value => value.value || value.description).join(' '));
  });
  page.events.on('Network.responseReceived', ({ response, requestId }) => {
    if (response.status >= 400) failedResponses.push([response.status, new URL(response.url).pathname]);
    if (response.url.endsWith('/api/dairyplan/quick/key') && response.status === 200) ownerResponses.push(requestId);
  });
  page.events.on('Network.requestWillBeSent', ({ request }) => {
    if (request.url.endsWith('/api/dairyplan/quick/key')) ownerRequests.push(request);
  });
  async function evaluate(code) {
    const result = await page.send('Runtime.evaluate', { expression: code, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  }
  function visible(selector) {
    return waitFor(() => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)});
      return !!(el && el.getClientRects().length); })()`), selector);
  }
  function value(selector) { return evaluate(`document.querySelector(${JSON.stringify(selector)}).value`); }
  function fill(selector, next) {
    return evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)});
      el.value = ${JSON.stringify(next)}; el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  }
  async function click(selector, count = 1) {
    await visible(selector);
    const { x, y } = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)});
      el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    for (let i = 1; i <= count; i++) {
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: i });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: i });
    }
  }
  async function screenshot(name) {
    if (!output) return;
    await delay(240);
    const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
    await fs.writeFile(path.join(output, `dairyplan-quick-${name}.png`), Buffer.from(data, 'base64'));
  }
  async function viewport(width, height) {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width <= 360 });
  }
  return { errors, failedResponses, ownerRequests, ownerResponses, evaluate, visible, value, fill, click, screenshot, viewport };
}

const receiverProgram = String.raw`
import json
import os
from pathlib import Path
import socket
import sys
import threading
from urllib.parse import urlsplit
from types import SimpleNamespace
from srv import dairyplan, dairyplan_desktop, dairyplan_quick, dairyplan_rules, db, http_api, state

root = Path(state.DATA)
stop = threading.Event()
calls = {}
release = threading.Event()
connect = socket.socket.connect
connect_ex = socket.socket.connect_ex
def guard(original):
    def call(sock, address):
        if not isinstance(address, tuple) or address[0] not in ('127.0.0.1', '::1'):
            raise OSError('Only loopback is available in this fixture')
        return original(sock, address)
    return call
socket.socket.connect = guard(connect)
socket.socket.connect_ex = guard(connect_ex)

def prompt(action, detail=''):
    calls[action] = calls.get(action, 0) + 1
    if action == 'pick':
        return str(root / 'Combined.tsv')
    if action == 'setup':
        # Keep the first request in flight while Chrome sends the second click.
        stop.wait(0.4)
    if action == 'manage':
        calls['last-action'] = detail
        if os.environ['DP_RUN_CASE'] == 'local' and os.environ['DP_RESTART'] == '0':
            attempt = calls[action]
            if attempt == 1:
                raise dairyplan_rules.Error('Действие отменено на компьютере с базой.', 'forbidden', 403)
            if attempt == 2:
                raise dairyplan_rules.Error('Не удалось открыть окно Windows.', 'unavailable', 409)
            if attempt == 3 and not release.wait(6):
                raise dairyplan_rules.Error('Истекло ожидание тестового подтверждения.', 'unavailable', 409)
        stop.wait(0.4)
dairyplan_desktop.prompt = prompt
if os.environ.get('DP_QUICK_FIXTURE_PROTECT') == '1':
    # Deterministic dummy credentials only in memory. Omit them from the test profile on disk.
    tokens = dict(agentToken='fixture-only-agent-' + 'a' * 48, adminToken='fixture-only-admin-' + 'b' * 48)
    values = iter(tokens.values())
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
if os.environ['DP_RUN_CASE'] != 'empty' and os.environ['DP_RESTART'] == '0':
    db.push([dict(id='settings', kind='settings', data=dict(groups=['Группа 1 · Дойные', 'Сухостой']))])

if os.environ['DP_RUN_CASE'] == 'legacy':
    snapshot = dairyplan.status()
    dairyplan.post('config', dict(expectedDbId=snapshot['dbId'], expectedEpoch=snapshot['epoch'],
        expectedRev=snapshot['rev'], confirm=True, author='Тест', reason='Ручной профиль', config=dict(
            sourceId='test', sourceEpoch='e1', streamId='s1', scope='farm', version=1, offset='+00:00',
            dayStart='03:30', schedule=7, staleSeconds=300, graceMinutes=30, toleranceG=0, allowZero=False,
            slots=[dict(id='am', start='05:00', end='07:00')],
            mappings=[dict(group=1, groupId='g1', name='Группа 1 · Дойные')], **{'from': os.environ['DP_DAY']})))

class Handler(http_api.Handler):
    pilot_receiver = os.environ['DP_RUN_CASE'] == 'pilot'
    dairyplan_shadow_only = pilot_receiver

    def do_GET(self):
        if self.path == '/fixture/calls':
            return self.send_json(dict(calls))
        if self.path == '/fixture/release':
            release.set()
            return self.send_json(dict(ok=True))
        return super().do_GET()

    def do_POST(self):
        slug = urlsplit(self.path).path.removeprefix('/api/dairyplan/quick/')
        if self.path.startswith('/api/dairyplan/quick/'):
            key = 'http-' + slug
            calls[key] = calls.get(key, 0) + 1
        try:
            return super().do_POST()
        finally:
            if slug == 'key':
                calls['key-finished'] = calls.get('key-finished', 0) + 1

with http_api.Server(('127.0.0.1', 0), Handler) as server:
    port = server.server_port
    state.NET_INFO['port'] = port
    if not Handler.pilot_receiver:
        server.dairyplan_quick = dairyplan_quick.Session(port, stop)
        server.dairyplan_quick.startup()
    listener = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
    listener.start()
    try:
        print(port, flush=True)
        sys.stdin.buffer.read(1)
    finally:
        stop.set()
        if not Handler.pilot_receiver and server.dairyplan_quick.worker:
            server.dairyplan_quick.worker.join(5)
        server.shutdown()
        listener.join()
`;

const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
const compactDate = day.replaceAll('-', '');
const compact = [
  `BEGIN\t${compactDate}\t06:56`, `G\t1\t150,00\t8\t${compactDate}\t06:10\t06:35\tKg`,
  `S\t${compactDate}\t06:55\t${compactDate}\t06:05\t06:40\t7\t2\t150,00\t8\t0\tKg`, 'ROWS\t1\t1', '$', '',
].join('\r\n');

async function withReceiver(tmp, mode, run, restarted = false) {
  const data = path.join(tmp, 'data');
  if (!restarted) {
    await fs.mkdir(data);
    await fs.writeFile(path.join(data, 'Combined.tsv'), compact);
  }
  const config = path.join(tmp, 'config.json');
  if (mode === 'legacy') {
    await fs.writeFile(config, JSON.stringify({ dairyplan: {
      agentToken: 'fixture-agent-' + 'a'.repeat(32), adminToken: 'fixture-admin-' + 'b'.repeat(32), allowLive: true,
    } }));
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(TMR_|PYTHONPATH$)/i.test(key)));
  const server = spawn(process.env.DP_PYTHON || 'python', ['-B', '-X', 'utf8', '-c', receiverProgram], {
    cwd: path.join(__dirname, '..'), env: { ...env, TMR_QUIET: '1', TMR_DATA_DIR: data,
      TMR_CONFIG_PATH: config, DP_RUN_CASE: mode, DP_DAY: day, DP_RESTART: restarted ? '1' : '0' },
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  });
  const closed = once(server, 'close');
  const lines = createInterface({ input: server.stdout });
  server.stdin.on('error', () => {});
  try {
    const port = await Promise.race([once(lines, 'line').then(([line]) => Number(line)), closed.then(([code]) => {
      throw new Error(`Приёмник завершился до запуска: ${code}`);
    })]);
    assert.ok(port > 0 && port < 65536);
    const origin = `http://127.0.0.1:${port}`;
    await run(origin, async endpoint => {
      const res = await fetch(origin + endpoint, { signal: AbortSignal.timeout(5000) });
      assert.ok(res.ok, `${endpoint}: ${res.status}`);
      return res.json();
    }, data);
  } finally {
    server.stdin.end();
    const [code] = await closed;
    assert.equal(code, 0, 'Приёмник завершился штатно');
  }
}

const ownerForm = 'dialog.dp-dialog[open] form';
const ownerSubmit = `${ownerForm} button[type=submit]`;

async function manageMode(ui, mode) {
  await ui.click(`[data-dp-action=${mode}]`);
  await ui.visible(ownerSubmit);
  assert.equal(await ui.evaluate(`document.querySelector('${ownerSubmit}').textContent`), 'Подтвердить в Windows');
  assert.equal(await ui.evaluate(`Boolean(document.querySelector('${ownerForm} [name=secret]'))`), false);
}

async function modeReached(ui, id, label) {
  await waitFor(async () => (await ui.evaluate('document.querySelector("#dp-settings h2")?.textContent || ""')).includes(label), id);
}

async function ownerEvidence(page, ui, count) {
  assert.equal(ui.ownerRequests.length, count);
  for (const req of ui.ownerRequests) {
    assert.equal(new URL(req.url).search, '');
    assert.equal(Object.keys(req.headers).some(key => /authorization|dairyplan-admin/i.test(key)), false);
    assert.equal(/Token|secret/i.test(req.postData), false);
  }
  assert.equal(ui.ownerResponses.length, 1);
  const reply = await page.send('Network.getResponseBody', { requestId: ui.ownerResponses[0] });
  assert.deepEqual(Object.keys(JSON.parse(reply.body)).sort(), ['dbId', 'epoch', 'ok', 'rev']);
  assert.equal(await ui.evaluate(`(() => {
    const stored = JSON.stringify([localStorage, sessionStorage]);
    return /fixture-only-(admin|agent)/.test(stored + document.documentElement.outerHTML + location.href);
  })()`), false);
}

async function ownerOff(mode, page, ui, get) {
  await ui.click('#dp-settings .dp-period summary');
  assert.equal(await ui.evaluate('/config\\.json|srv\\.dairyplan_admin/.test(document.querySelector("#dp-settings").textContent)'), false);
  await manageMode(ui, 'off');
  if (mode === 'local') {
    assert.equal(await ui.evaluate(`(() => {
      const dialog = document.querySelector('${ownerForm}').closest('dialog');
      return document.documentElement.scrollWidth === 360 && dialog.scrollWidth <= dialog.clientWidth + 1;
    })()`), true);
    await ui.screenshot('owner-off-360');
    for (const message of [/отменено/, /открыть окно Windows/]) {
      await ui.click(ownerSubmit);
      const alert = `${ownerForm} [data-dp-error]:not([hidden])`;
      await ui.visible(alert);
      assert.match(await ui.evaluate(`document.querySelector('${alert}').textContent`), message);
      assert.equal((await get('/api/dairyplan/state')).mode, 'shadow');
    }
    await ui.click(ownerSubmit);
    await waitFor(async () => (await get('/fixture/calls')).manage === 3, 'ожидание Windows до отмены в браузере');
    await ui.click('dialog[open] [data-dp-close]');
    await get('/fixture/release');
    await waitFor(async () => (await get('/fixture/calls'))['key-finished'] === 3, 'завершение прерванного POST');
    assert.equal((await get('/api/dairyplan/state')).mode, 'shadow');
    await manageMode(ui, 'off');
  }
  await ui.click(ownerSubmit, 2);
  await modeReached(ui, 'приём выключен', 'Выключен');
  assert.equal((await get('/api/dairyplan/state')).mode, 'off');
  assert.equal((await get('/fixture/calls'))['last-action'], 'Выключить приём DairyPlan?');
  await ownerEvidence(page, ui, mode === 'local' ? 4 : 1);
  if (mode === 'local') await ui.screenshot('owner-off-result-360');
}

async function ownerRestart(mode, page, origin, get) {
  const ui = controls(page);
  await page.send('Runtime.enable');
  await page.send('Page.enable');
  await page.send('Network.enable');
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('tmr.user', '"Оператор"')` });
  await ui.viewport(mode === 'local' ? 360 : 1320, 790);
  await page.send('Page.navigate', { url: origin + route });
  await modeReached(ui, 'режим OFF после перезапуска', 'Выключен');
  const before = await get('/api/dairyplan/state');
  assert.equal(before.mode, 'off');
  if (mode === 'local') {
    assert.equal(before.historyUnavailable, true);
    assert.equal(before.observedThrough, null);
    assert.equal(before.needsReview, false, 'Отсутствие истории Check само по себе не требует сверки');
  }
  assert.equal((await get('/fixture/calls'))?.manage, undefined);
  await manageMode(ui, 'shadow');
  if (mode === 'local') await ui.screenshot('owner-shadow-confirm-360');
  await ui.click(ownerSubmit, 2);
  await modeReached(ui, 'возврат к сверке', 'Сверка');
  const after = await get('/api/dairyplan/state');
  assert.equal(after.mode, 'shadow');
  assert.equal(after.needsReview, before.needsReview);
  assert.equal(after.allowLive, false);
  assert.equal((await get('/fixture/calls'))['last-action'], 'Включить режим сверки DairyPlan?');
  if (mode === 'local') {
    const resumed = await waitFor(async () => {
      const snapshot = await get('/api/dairyplan/state');
      return snapshot.lastSeen && snapshot;
    }, 'запустился встроенный агент после возврата');
    assert.equal(resumed.mode, 'shadow');
    assert.equal(resumed.historyUnavailable, true);
    assert.equal(resumed.observedThrough, null);
    assert.equal(resumed.needsReview, false);
    assert.equal(resumed.allowLive, false);
    await waitFor(async () => /Полнота не подтверждена/.test(await ui.evaluate('document.querySelector("#dp-settings").textContent')),
      'после сигнала агента полнота Check остаётся неподтверждённой');
    assert.equal(await ui.evaluate('Boolean(document.querySelector("#dp-settings [data-dp-action=reconcile]"))'), false);
    assert.equal(await ui.evaluate('Boolean(document.querySelector("#dp-settings [data-dp-action=live]"))'), false);
    await ui.screenshot('owner-shadow-result-360');
  }
  await ownerEvidence(page, ui, 1);
  assert.deepEqual(ui.errors, []);
  assert.deepEqual(ui.failedResponses, []);
}

async function scenario(mode, page, origin, get, data, tmp) {
  const ui = controls(page);
  const quick = 'dialog.dp-quick[open]';
  const inQuick = selector => `${quick} ${selector}`;
  const next = () => ui.click(inQuick('button[type=submit]'));
  const back = () => ui.click(inQuick('[data-quick-back]'));
  async function open() { await ui.click('[data-dp-quick]'); await ui.visible(quick); }
  function answer(name, value) { return ui.fill(inQuick(`[name="${name}"]`), value); }
  async function fits() {
    assert.equal(await ui.evaluate(`(() => { const d = document.querySelector('${quick}');
      return document.documentElement.scrollWidth === 360 && d.scrollWidth <= d.clientWidth + 1; })()`), true);
  }
  await page.send('Runtime.enable');
  await page.send('Page.enable');
  await page.send('Network.enable');
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('tmr.user', '"Оператор"')` });
  const narrow = mode === 'archive' || mode === 'local';
  await ui.viewport(narrow ? 360 : 1320, narrow ? 790 : 960);
  await page.send('Page.navigate', { url: origin + route });
  if (mode === 'pilot') {
    await ui.visible('#dp-settings summary');
    assert.equal(await ui.evaluate('Boolean(document.querySelector("[data-dp-quick]"))'), false);
    assert.equal((await get('/fixture/calls'))['http-info'], undefined);
    assert.deepEqual(ui.errors, []);
    assert.deepEqual(ui.failedResponses, []);
    return;
  }
  if (mode === 'legacy') {
    await ui.visible('[data-dp-action=config]');
    await waitFor(async () => (await get('/fixture/calls'))['http-info'], 'существующий профиль');
    assert.equal(await ui.evaluate('Boolean(document.querySelector("[data-dp-quick]"))'), false);
    await ui.click('[data-dp-action=config]');
    await ui.visible('dialog[open] [name=sourceId]');
    await ui.visible('dialog[open] [name=secret]');
    await ui.click('dialog[open] [data-dp-close]');
    await ui.click('[data-dp-action=off]');
    await ui.fill(`${ownerForm} [name=reason]`, 'Проверка прежнего ручного профиля');
    await ui.fill(`${ownerForm} [name=secret]`, 'fixture-admin-' + 'b'.repeat(32));
    await ui.click(`${ownerForm} [name=confirm]`);
    await ui.click(ownerSubmit);
    await modeReached(ui, 'ручное выключение', 'Выключен');
    assert.equal((await get('/api/dairyplan/state')).mode, 'off');
    assert.equal((await get('/fixture/calls'))['http-key'], undefined);
    assert.deepEqual(ui.errors, []);
    assert.deepEqual(ui.failedResponses, []);
    return;
  }
  await ui.visible('[data-dp-quick]');
  await ui.visible('#kp-connect');
  if (mode === 'empty') await ui.screenshot('start-desktop');
  await open();
  if (mode === 'empty') {
    await ui.visible(inQuick('[data-quick-farm]'));
    await ui.screenshot('empty-groups');
    assert.equal(await ui.evaluate(`!!document.querySelector('${inQuick('[type=submit]')}')`), false);
    await ui.click(inQuick('[data-quick-farm]'));
    await ui.visible('#g-add-inp');
    assert.match(await ui.evaluate('location.hash'), /settings\/farm/);
    await ui.fill('#g-add-inp', 'Дойные · тестовая группа');
    await ui.click('#g-add-btn');
    await waitFor(async () => (await get('/api/sync?since=0')).records.some(record => record.id === 'settings' &&
      record.data.groups.includes('Дойные · тестовая группа')), 'синхронизация новой группы');
    await ui.click('[data-stab="integrations"]');
    await open();
    await ui.visible(inQuick('button[type=submit]'));
    assert.deepEqual(ui.errors, []);
    assert.deepEqual(ui.failedResponses, []);
    return;
  }
  if (mode === 'archive') await fits();
  if (mode === 'remote') await ui.click(inQuick('[value=remote]'));
  await next();
  if (mode !== 'remote') {
    const file = path.join(data, 'Combined.tsv');
    if (mode === 'local') {
      await answer('file', path.join(data, 'missing', 'Combined.tsv'));
      await next();
      await ui.visible(inQuick('[data-quick-error]:not([hidden])'));
      assert.match(await ui.evaluate(`document.querySelector('${inQuick('[data-quick-error]')}').textContent`), /не найден/);
      await ui.screenshot('missing-report');
    }
    if (process.platform === 'win32') {
      await ui.click(inQuick('[data-quick-pick]'));
      await waitFor(async () => await ui.value(inQuick('[name=file]')) === file, 'путь из диалога Windows');
    } else await answer('file', file);
    if (mode === 'archive') await ui.click(inQuick('[value=archive]'));
    await back();
    await next();
    assert.equal(await ui.value(inQuick('[name=file]')), file);
  }
  await ui.screenshot(`${mode}-report`);
  await next();
  await ui.visible(inQuick('[name=offset]'));
  await answer('offset', '+00:00');
  if (mode !== 'archive') await answer('date', day);
  await answer('dayStart', '03:30');
  assert.equal(await ui.value(inQuick('[name=groupNumber]')), '1');
  if (mode === 'archive') await fits();
  await back();
  await next();
  await ui.visible(inQuick('[name=dayStart]'));
  assert.equal(await ui.value(inQuick('[name=dayStart]')), '03:30');
  await ui.screenshot(`${mode}-calendar`);
  await next();
  await ui.visible(inQuick('[name=confirmed]'));
  await ui.click(inQuick('[name=confirmed]'));
  await ui.screenshot(`${mode}-review`);
  await ui.click(inQuick('button[type=submit]'), 2);
  await waitFor(async () => {
    const error = await ui.evaluate(`document.querySelector('${inQuick('[data-quick-error]:not([hidden])')}')?.textContent`);
    if (error) throw new Error(error);
    return (await ui.evaluate(`document.querySelector('${quick}')?.textContent || ''`)).includes('Настройки сохранены');
  }, `итог мастера ${mode}`);
  assert.equal((await get('/fixture/calls'))['http-setup'], 1);
  const snapshot = await get('/api/dairyplan/state');
  assert.equal(snapshot.mode, 'shadow');
  assert.equal(snapshot.allowLive, false);
  assert.equal(snapshot.config.schedule, mode === 'remote' ? 1 : 7);
  assert.deepEqual(snapshot.config.mappings.map(({ group, name }) => [group, name]), [[1, 'Группа 1 · Дойные']]);
  await ui.screenshot(`${mode}-result`);

  if (mode === 'remote') {
    const downloads = path.join(tmp, 'downloads');
    await fs.mkdir(downloads);
    await page.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
    await next();
    const file = path.join(downloads, 'DairyPlan.connection.json');
    await waitFor(() => fs.stat(file).catch(() => null), 'единый файл подключения');
    const connection = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.equal(connection.schema, 1);
    assert.equal(connection.dbId, snapshot.dbId);
    assert.ok(connection.agentToken.length >= 32);
    assert.equal(await ui.evaluate(`document.body.textContent.includes(${JSON.stringify(connection.agentToken)})`), false);
  }
  if (mode === 'archive') {
    await waitFor(async () => (await get('/api/dairyplan/history?date=' + day)).sessions.length, 'архивные данные реального агента');
    assert.equal((await get('/api/dairyplan/history?date=' + day)).totalKg, 150);
    await next();
    await ui.visible('.dp-history .dp-state');
    assert.match(await ui.evaluate('document.querySelector(".dp-history").textContent'), /Вне рабочего учёта.*150 кг/);
    await ui.screenshot('archive-reading-360');
  }
  if (mode === 'local') {
    await waitFor(async () => (await get('/api/dairyplan/state')).lastSeen, 'связь с реальным встроенным агентом');
    await next();
    await ui.visible('#dp-settings .dp-journal');
    await ui.fill('#dp-settings [name=dp-date]', day);
    const disputed = '.dp-journal tr:has(.dp-dispute-help)';
    await ui.visible(disputed);
    const journal = await ui.evaluate('document.querySelector(".dp-journal").textContent');
    assert.match(journal, /Спор.*сводка дойки MSes.*не вошла в итог по молоку/);
    assert.match(journal, /не подтверждены непрерывность выгрузки и момент закрытия дойки/);
    assert.match(journal, /независимая история выгрузки и фактическое время Check.*молоко учитывается вручную/);
    const days = await get(`/api/dairyplan/days?from=${day}&to=${day}`);
    assert.equal(days.days[0].sessions[0].status, 'disputed');
    assert.equal(days.days[0].sessions[0].kg, null);
    await ui.evaluate('document.querySelector(".dp-journal .dp-day").scrollIntoView({ block: "start" })');
    await ui.screenshot('combined-dispute-360');
    await ui.click(`${disputed} [data-dp-action=resolve]`);
    await ui.visible(ownerSubmit);
    assert.match(await ui.evaluate(`document.querySelector('${ownerForm}').textContent`),
      /не вошла в итог по молоку.*молоко учитывается вручную/);
    assert.deepEqual(await ui.evaluate(`Array.from(document.querySelector('${ownerForm} [name=decision]').options, o => o.value)`),
      ['', 'missing', 'cancel']);
    await ui.click('dialog[open] [data-dp-close]');
    await ui.click(`${disputed} [data-dp-action=history]`);
    await waitFor(async () => /независимая история выгрузки и фактическое время Check/.test(
      await ui.evaluate('document.querySelector("dialog[open] .dp-history")?.textContent')),
      'объяснение в истории дойки');
    await ui.click('dialog[open] [data-dp-close]');
  }
  await page.send('Page.reload', { ignoreCache: true });
  const ready = { remote: 'connection', archive: 'archive', local: 'journal' }[mode];
  await ui.visible(`[data-dp-quick-ready="${ready}"]`);
  assert.equal(await ui.evaluate('Boolean(document.querySelector("[data-dp-quick]"))'), false);
  assert.equal((await get('/fixture/calls'))['http-setup'], 1);
  if (mode === 'local' || mode === 'remote') await ownerOff(mode, page, ui, get);
  assert.deepEqual(ui.errors, []);
  assert.deepEqual(ui.failedResponses, mode === 'local' ? [[422, '/api/dairyplan/quick/preview'],
    [403, '/api/dairyplan/quick/key'], [409, '/api/dairyplan/quick/key']] : []);
}

async function main() {
  const modes = process.argv.slice(2);
  for (const mode of modes.length ? modes : ['empty', 'local', 'archive', 'remote', 'legacy', 'pilot']) {
    const tmp = await fs.mkdtemp(path.join(output || os.tmpdir(), 'dp-quick-'));
    try {
      await withReceiver(tmp, mode, (origin, get, data) => withChrome(tmp, page => scenario(mode, page, origin, get, data, tmp)));
      if (mode === 'local' || mode === 'remote') {
        await withReceiver(tmp, mode, (origin, get) => withChrome(tmp, page => ownerRestart(mode, page, origin, get), true), true);
      }
      console.log(`DairyPlan, браузер: ${mode} — OK`);
    } finally { await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });

