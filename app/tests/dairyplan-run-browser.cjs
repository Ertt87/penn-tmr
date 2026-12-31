'use strict';

// Реальный браузер и HTTP/SQLite. В тестовом приёмнике управляются только часы и исходные данные.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { chromium } = require('playwright-core');

const python = String.raw`
import datetime as dt
import json
import os
import socket
import sys
import threading
from srv import dairyplan, db, http_api, state

# Любое исходящее соединение приёмника запрещено, включая локальное.
def deny_connect(*args, **kwargs):
    raise OSError('Outbound connections are disabled in the browser fixture')
socket.socket.connect = deny_connect
socket.socket.connect_ex = deny_connect

clock = dt.datetime.fromisoformat('2030-01-17T07:10:00+00:00')
dairyplan.now = lambda: clock
db.init_db()

class Handler(http_api.Handler):
    def date_time_string(self, timestamp=None):
        return super().date_time_string(clock.timestamp())

    def do_POST(self):
        global clock
        if self.path != '/fixture':
            return super().do_POST()
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        clock += dt.timedelta(seconds=body.get('advance', 0))
        if body.get('replace'):
            with db.db_tx() as con:
                con.execute("UPDATE meta SET v='fixture-replacement' WHERE k='db_id'")
        with db.db_tx(write=False) as con:
            count = con.execute('SELECT COUNT(*) FROM dp_run').fetchone()[0]
        return self.send_json(dict(count=count, now=clock.isoformat()))

with http_api.Server(('127.0.0.1', 0), Handler) as server:
    state.NET_INFO['port'] = server.server_address[1]
    listener = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.05})
    listener.start()
    try:
        print(json.dumps({'port': server.server_address[1], 'pid': os.getpid()}), flush=True)
        # The pipe belongs to this fixture and reaches the interpreter even through a venv launcher.
        sys.stdin.buffer.read(1)
    finally:
        server.shutdown()
        listener.join()
`;

const selection = process.argv.slice(2);
const source = { sourceId: 'fixture', sourceEpoch: 'one', streamId: 'pilot', scope: 'hall' };
const agentToken = 'fixture-agent-' + 'a'.repeat(32);
const adminToken = 'fixture-admin-' + 'b'.repeat(32);
const group = 'Синтетическая группа';
const routes = { settings: '#/settings/integrations', intake: '#/intake' };
const runPath = '/api/dairyplan/run';
const output = process.env.DP_BROWSER_ARTIFACTS || process.env.BB_THREAD_STORAGE;
const cases = [
  ...Object.keys(routes).flatMap(screen => [
    ['normal-mouse', screen, 'mouse', false], ['delayed-mouse', screen, 'mouse', true],
    ['delayed-space', screen, 'space', true], ['delayed-touch', screen, 'touch', true],
  ]),
  ['cancel-and-revoke', 'settings'], ['cancel-and-revoke', 'intake'],
  ['tab-close', 'settings'], ['tab-close', 'intake'],
  ['empty-start', 'settings'], ['empty-start', 'intake'],
  ['mobile-milk', 'intake'],
  ['archive-contact', 'settings'], ['draft-and-expiry', 'intake'], ['journal-input', 'settings'],
];

function gate() {
  const arrived = Promise.withResolvers(), release = Promise.withResolvers();
  return { arrived, release, parked: false };
}

async function deadline(promise, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Таймаут: ${label}`)), 10000);
    })]);
  } finally { clearTimeout(timer); }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}

async function makeReceiver(empty, mobileMilk) {
  const tmp = await fs.mkdtemp(path.join(process.env.BB_THREAD_STORAGE || os.tmpdir(), 'tmr-run-browser-'));
  const config = path.join(tmp, 'config.json');
  await fs.writeFile(config, JSON.stringify({ dairyplan: { agentToken, adminToken, allowLive: false } }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(TMR_|PYTHONPATH$)/i.test(key)));
  const server = spawn(process.env.DP_PYTHON || 'python', ['-B', '-X', 'utf8', '-c', python], {
    cwd: path.join(__dirname, '..'), env: { ...env, TMR_QUIET: '1', TMR_LOCAL_ONLY: '1', TMR_DATA_DIR: tmp, TMR_CONFIG_PATH: config },
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  });
  let spawnError;
  let stdinError;
  server.on('error', error => { spawnError = error; });
  server.stdin.on('error', error => { stdinError = error; });
  const closed = new Promise(resolve => server.once('close', (code, signal) => resolve({ code, signal })));
  const lines = createInterface({ input: server.stdout });
  let pid;
  async function close() {
    server.stdin.end();
    // 'exit' alone can report the redirector before the interpreter has released its handles.
    const { code, signal } = await deadline(closed, `остановка приёмника (запуск ${server.pid}, Python ${pid}, ${tmp})`);
    await fs.rm(tmp, { recursive: true, force: true });
    if (spawnError) throw spawnError;
    if (stdinError) throw stdinError;
    assert.equal(code, 0, `Приёмник завершился: код ${code}, сигнал ${signal}`);
    console.log('Приёмник остановлен, временная база удалена', JSON.stringify({ launcher: server.pid, pid }));
  }
  try {
    const ready = await deadline(Promise.race([once(lines, 'line').then(([line]) => JSON.parse(line)), closed.then(({ code, signal }) => {
      throw spawnError || new Error(`Приёмник завершился до запуска: код ${code}, сигнал ${signal}`);
    })]), 'запуск приёмника');
    const { port } = ready;
    pid = ready.pid;
    assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
    assert.ok(Number.isInteger(pid) && pid > 0);
    console.log('Приёмник запущен', JSON.stringify({ launcher: server.pid, pid, port }));
    const base = `http://127.0.0.1:${port}`;
    async function request(endpoint, body, headers = {}) {
      const options = body === undefined ? {} : { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...headers } };
      const res = await fetch(base + endpoint, { ...options, redirect: 'error', signal: AbortSignal.timeout(10000) });
      const result = await res.json();
      assert.ok(res.ok && result.ok !== false, `${endpoint} · ${res.status} · ${JSON.stringify(result)}`);
      return result;
    }
    const fixture = body => request('/fixture', body || {});
    const status = () => request('/api/dairyplan/state');
    const { version } = await request('/api/info');
    assert.match(version, /^\d+\.\d+\.\d+$/);
    const initial = await status();
    assert.equal(initial.mode, 'off');
    assert.equal((await fixture()).count, 0);
    const binding = { expectedDbId: initial.dbId, expectedEpoch: initial.epoch };
    const admin = async (op, fields) => {
      const current = await status();
      return request(`/api/dairyplan/${op}`, { ...binding, expectedRev: current.rev, confirm: true, author: 'Оператор',
        reason: 'Синтетическая проверка', ...fields }, { 'X-DairyPlan-Admin': adminToken });
    };
    const agent = (op, fields) => request(`/api/dairyplan/${op}`, { ...binding, ...fields }, { Authorization: `Bearer ${agentToken}` });
    let groups = [group];
    async function growSheet() {
      groups = [...groups, `Синтетическая группа ${groups.length + 1}`];
      const sync = await request('/api/sync?since=0');
      const old = sync.records.find(record => record.id === 'settings');
      const pushed = await request('/api/push', { ...binding, client: version, records: [{ id: 'settings', kind: 'settings', baseRev: old?.rev || 0,
        data: { ...old?.data, groups } }] });
      assert.equal(pushed.saved.length, 1);
      assert.equal(pushed.saved[0].id, 'settings');
      return (await request('/api/sync?since=0')).rev;
    }
    const { now } = await fixture();
    const day = now.slice(0, 10), timestamp = time => `${day}T${time}+00:00`;
    if (empty) return { base, version, status, close, fixture, now, day };
    await growSheet();
    const records = [{ id: 'ration', kind: 'intake', baseRev: 0,
      data: { date: day, group, heads: 50, fed: 1800, ref: 200, dm: 50, milk: 31.75 } }];
    if (mobileMilk) records.push({ id: 'other-ration', kind: 'intake', baseRev: 0,
      data: { date: day, group: groups[1], heads: 48, fed: 1500, ref: 120, dm: 49 } });
    assert.equal((await request('/api/push', { ...binding, client: version, records })).saved.length, records.length);
    await admin('config', { config: { ...source, version: 1, from: day, offset: '+00:00', dayStart: '00:00', schedule: 1,
      staleSeconds: 120, graceMinutes: 30, toleranceG: 0, allowZero: false, slots: [{ id: 'am', start: '00:00', end: '00:05' }],
      mappings: [{ group: 1, groupId: 'fixture-cows', name: group }] } });
    const heartbeat = (observedThrough, highSeq = 0) => agent('heartbeat', { ...source, highSeq, observedThrough });
    await heartbeat(null);
    return { base, version, status, close, fixture, binding, admin, agent, heartbeat, growSheet, now, day, timestamp };
  } catch (error) {
    try { await close(); } catch (cleanupError) {
      if (cleanupError !== error) throw new AggregateError([error, cleanupError], 'Запуск и очистка приёмника завершились ошибкой');
    }
    throw error;
  }
}

async function openPage(browser, server, screen, touch, empty) {
  const context = await browser.newContext({ viewport: touch ? { width: 420, height: 1000 } : { width: 1440, height: 1540 },
    isMobile: touch, hasTouch: touch, locale: 'ru-RU', timezoneId: 'UTC', serviceWorkers: 'block' });
  try {
    context.setDefaultTimeout(10000);
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date(server.now));
    const cdp = await context.newCDPSession(page);
    const errors = [], external = [], posts = [], gates = new Map();
    page.on('pageerror', error => errors.push(error.stack));
    page.on('response', response => {
      if (response.url() === server.base + runPath && response.request().method() === 'POST') {
        const req = response.request();
        posts.push({ status: response.status(), body: req.postDataJSON(), binding: [req.headers()['x-dairyplan-dbid'], req.headers()['x-dairyplan-epoch']],
          json: response.json() });
      }
    });
    let postCount = 0, postGate = null;
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== server.base) { external.push(url.origin); return route.abort(); }
      if (!/^\/api\/(?:info|sync|push|dairyplan\/|kepler\/config$|weather$)/.test(url.pathname) && url.pathname.startsWith('/api/')) return route.abort();
      if (url.pathname === runPath) {
        postCount++;
        if (postGate) { const held = postGate; held.arrived.resolve(); await held.release.promise; }
      }
      const held = gates.get(url.pathname);
      if (held && !held.parked) {
        held.parked = true;
        held.arrived.resolve();
        await held.release.promise;
        if (gates.get(url.pathname) === held) gates.delete(url.pathname);
      }
      await route.continue();
    });
    await page.addInitScript(() => {
      localStorage.setItem('tmr.user', JSON.stringify('Стенд'));
      window.runDocument = { id: crypto.randomUUID(), events: [] };
      for (const type of ['pointerdown', 'pointerup', 'pointercancel', 'keydown', 'keyup', 'click']) {
        document.addEventListener(type, event => {
          if (event.target.closest?.('[data-dp-run]')) {
            window.runDocument.events.push({ type, trusted: event.isTrusted, key: event.key, pointer: event.pointerType,
              disabled: event.target.disabled, same: event.target === window.runNode });
          }
        }, true);
      }
    });
    const btn = page.locator('[data-dp-run]');
    async function ready(previous) {
      await page.waitForFunction(({ previous, hash }) => window.runDocument?.id !== previous && location.hash === hash &&
        Boolean(window.DairyPlan?.current()) && !!document.querySelector('[data-dp-run]:enabled')?.getClientRects().length,
      { previous, hash: routes[screen] });
      return page.evaluate(() => window.runDocument.id);
    }
    await page.goto(server.base + '/' + routes[screen]);
    if (empty) await page.locator('[data-dp-run]:disabled').waitFor();
    else await ready(null);
    await page.waitForFunction(version => window.Store.state.info.version === version && !window.Store.state.busy &&
      window.Store.state.dbId, server.version);
    await cdp.send('Page.enable');
    async function reload() {
      const { frameTree } = await cdp.send('Page.getFrameTree');
      const navigated = new Promise(resolve => {
        function check({ frame }) {
          if (frame.id !== frameTree.frame.id || !frame.loaderId || frame.loaderId === frameTree.frame.loaderId) return;
          cdp.off('Page.frameNavigated', check);
          resolve(frame.loaderId);
        }
        cdp.on('Page.frameNavigated', check);
      });
      const before = await page.evaluate(() => window.runDocument.id);
      await cdp.send('Page.reload', { ignoreCache: true });
      const loaderId = await deadline(navigated, 'подтверждение нового загрузчика CDP');
      const current = await ready(before);
      assert.notEqual(current, before);
      assert.equal((await cdp.send('Page.getFrameTree')).frameTree.frame.loaderId, loaderId);
      return { loaderChanged: loaderId !== frameTree.frame.loaderId, id: current };
    }
    async function point() {
      await btn.scrollIntoViewIfNeeded();
      await btn.evaluate(async button => {
        await Promise.all(document.getAnimations().filter(animation => animation.effect?.target?.contains(button))
          .map(animation => animation.finished.catch(() => {})));
      });
      const point = await btn.evaluate(button => {
        window.runNode = button;
        window.runHandler = button.onclick;
        const rect = button.getBoundingClientRect(), x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
        return { x, y, hit: document.elementFromPoint(x, y) === button, enabled: !button.disabled };
      });
      assert.ok(point.hit && point.enabled, JSON.stringify(point));
      return point;
    }
    async function invariant(point, focused) {
      const actual = await page.evaluate(({ x, y }) => {
        const node = document.querySelector('[data-dp-run]');
        return { same: node === window.runNode, hit: document.elementFromPoint(x, y) === node, handler: node.onclick === window.runHandler,
          focused: document.activeElement === node, disabled: node.disabled, connected: window.runNode.isConnected };
      }, point);
      console.log('Кнопка', JSON.stringify(actual));
      assert.deepEqual(actual, { same: true, hit: true, handler: true, focused, disabled: false, connected: true });
    }
    function hold(endpoint) { const held = gate(); gates.set(endpoint, held); return held; }
    function holdPost() { postGate = gate(); return postGate; }
    function requestCount() { return postCount; }
    async function screenshot(name, fullPage = true) { if (output) await page.screenshot({ path: path.join(output, `run-${screen}-${name}.png`), fullPage }); }
    async function clean() {
      for (const held of gates.values()) held.release.resolve();
      if (postGate) postGate.release.resolve();
      await context.close();
      assert.deepEqual(errors, []);
      assert.deepEqual(external, []);
    }
    return { page, cdp, btn, posts, requestCount, point, invariant, reload, hold, holdPost, clean, screenshot };
  } catch (error) {
    await context.close();
    throw error;
  }
}

async function input(ui, type, point) {
  const { page, cdp, btn } = ui;
  const { x, y } = point;
  if (type === 'space') {
    await btn.focus();
    await page.keyboard.down('Space');
    return () => page.keyboard.up('Space');
  }
  if (type === 'touch') {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
    return (cancel = false) => cdp.send('Input.dispatchTouchEvent', { type: cancel ? 'touchCancel' : 'touchEnd', touchPoints: [] });
  }
  await page.mouse.move(x, y);
  await page.mouse.down();
  return () => page.mouse.up();
}

function browserFrame(page) {
  return page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));
}

async function exchange(server, ui, name, type, delayed) {
  const { page, btn } = ui;
  const info = delayed ? ui.hold('/api/info') : null, sync = delayed ? ui.hold('/api/sync') : null;
  const newDocument = await ui.reload();
  console.log('Новый документ', JSON.stringify(newDocument));
  if (delayed) await deadline(Promise.all([info.arrived.promise, sync.arrived.promise]), 'перехват info и sync');
  else {
    await page.waitForFunction(version => window.Store.state.info.version === version && !window.Store.state.busy, server.version);
    const idlePoint = await ui.point();
    await btn.focus();
    const rev = await server.growSheet();
    const sequence = await page.evaluate(() => window.App.renderSeq());
    await page.evaluate(() => window.Store.sync({ silent: true }));
    await page.waitForFunction(({ rev, sequence }) => window.Store.state.rev >= rev && window.App.renderSeq() > sequence, { rev, sequence });
    await page.evaluate(() => window.DairyPlan.refresh());
    assert.ok(await btn.evaluate(button => button === window.runNode && button.onclick === window.runHandler && button === document.activeElement));
    assert.equal(idlePoint.enabled, true);
  }
  const point = await ui.point();
  const release = await input(ui, type, point);
  await page.waitForFunction(type => window.runDocument.events.some(event => event.trusted && event.same &&
    event.type === (type === 'space' ? 'keydown' : 'pointerdown')), type);
  const sequence = await page.evaluate(() => window.App.renderSeq());
  if (delayed) {
    info.release.resolve();
    await page.waitForFunction(version => window.Store.state.info.version === version, server.version);
    const rev = await server.growSheet();
    sync.release.resolve();
    await page.waitForFunction(rev => window.Store.state.rev >= rev && !window.Store.state.busy, rev);
    const days = ui.hold('/api/dairyplan/days');
    const nextContact = await server.fixture({ advance: 2 });
    await server.heartbeat(null);
    const refresh = page.evaluate(() => window.DairyPlan.refresh());
    await deadline(days.arrived.promise, 'перехват days');
    days.release.resolve();
    await refresh;
    await page.waitForFunction(({ rev, now }) => window.DairyPlan.current()?.rev >= rev &&
      Date.parse(window.DairyPlan.current()?.lastSeen) === Date.parse(now), { rev, now: nextContact.now });
    console.log('Во время жеста применены info, sync и days', JSON.stringify({ rev, sequence }));
  }
  let layoutError;
  try { await ui.invariant(point, type !== 'touch'); } catch (error) { layoutError = error; }
  assert.equal(ui.requestCount(), 0);
  const heldPost = ui.holdPost();
  await release();
  if (layoutError) {
    await browserFrame(page);
    console.log('После отпускания', JSON.stringify({ posts: ui.requestCount(), rows: (await server.fixture()).count }));
    throw layoutError;
  }
  await deadline(heldPost.arrived.promise, 'POST после нативного click');
  await page.locator('[data-dp-run][aria-disabled="true"]').waitFor();
  await page.getByRole('status').filter({ hasText: 'Отправляем запрос…' }).waitFor();
  const disabledPoint = await btn.evaluate(button => {
    const rect = button.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  await page.mouse.click(disabledPoint.x, disabledPoint.y, { clickCount: 2 });
  assert.equal(ui.requestCount(), 1);
  heldPost.release.resolve();
  await page.getByRole('status').filter({ hasText: 'Ожидаем агента' }).waitFor();
  if (delayed) await page.waitForFunction(sequence => window.App.renderSeq() > sequence, sequence);
  assert.ok(await btn.isDisabled());
  await btn.evaluate(button => { window.sameAfterRender = button === window.runNode && button.onclick === window.runHandler; });
  assert.ok(await page.evaluate(() => window.sameAfterRender));
  const state = await server.status();
  const post = ui.posts[0];
  assert.equal(post.status, 200);
  assert.deepEqual(post.body, {});
  assert.deepEqual(post.binding, [state.dbId, state.epoch]);
  assert.equal((await post.json).runId, state.manualRun.runId);
  assert.equal((await server.fixture()).count, 1);
  const events = await page.evaluate(() => window.runDocument.events);
  const click = events.find(event => event.type === 'click');
  assert.ok(click?.trusted && click.same);
  assert.ok(events.some(event => event.type === (type === 'space' ? 'keyup' : 'pointerup') && event.trusted && event.same));
  await ui.screenshot(name);
  console.log('Результат', JSON.stringify({ posts: ui.requestCount(), status: post.status, runId: state.manualRun.runId, events }));
}

async function cancelAndRevoke(server, ui, screen) {
  const { page, btn } = ui;
  await ui.reload();
  const point = await ui.point();
  const release = await input(ui, 'mouse', point);
  await page.mouse.move(point.x + 220, point.y);
  await page.mouse.move(point.x, point.y);
  await release();
  await browserFrame(page);
  assert.equal(ui.requestCount(), 0, 'Выход указателя и возврат отменяют нажатие');
  const keyup = await input(ui, 'space', point);
  await page.keyboard.press('Escape');
  await keyup();
  assert.equal(ui.requestCount(), 0, 'Escape отменяет нажатый пробел');
  const cancelTouch = await input(ui, 'touch', point);
  await cancelTouch(true);
  await browserFrame(page);
  assert.ok(await page.evaluate(() => window.runDocument.events.some(event => event.type === 'pointercancel' && event.trusted && event.pointer === 'touch')));
  assert.equal(ui.requestCount(), 0);

  const up = await input(ui, 'mouse', point);
  const disabled = await server.admin('mode', { mode: 'off' });
  await page.evaluate(() => window.DairyPlan.refresh());
  assert.ok(await btn.isDisabled());
  await page.waitForFunction(rev => window.DairyPlan.current()?.rev === rev, disabled.rev);
  await ui.screenshot('revoked');
  await server.admin('mode', { mode: 'shadow' });
  await page.evaluate(() => window.DairyPlan.refresh());
  assert.ok(await btn.isEnabled());
  await up();
  assert.equal(ui.requestCount(), 0, 'Отзыв разрешения отсекает отпускание');
  const again = await ui.point();
  const afterNavigation = await input(ui, 'mouse', again);
  await page.evaluate(() => { location.hash = '#/help'; });
  await page.getByRole('heading', { name: 'Методика' }).first().waitFor();
  await afterNavigation();
  assert.equal(ui.requestCount(), 0, 'После перехода на другой экран запрос не отправлен');
  await page.evaluate(hash => { location.hash = hash; }, routes[screen]);
  await btn.waitFor();
  const replacement = await input(ui, 'space', await ui.point());
  const binding = await server.status();
  // Смена базы применяется в браузере штатной синхронизацией.
  await server.fixture({ replace: true });
  await page.evaluate(() => window.Store.sync({ silent: true }));
  await page.waitForFunction(dbId => window.Store.state.dbId !== dbId, binding.dbId);
  assert.ok(await btn.isDisabled());
  await replacement();
  assert.equal(ui.requestCount(), 0);
  assert.equal((await server.fixture()).count, 0);
  assert.equal(await page.evaluate(() => location.hash), routes[screen]);
  console.log('Отменённые действия', JSON.stringify({ posts: ui.requestCount(), rows: (await server.fixture()).count }));
}

async function tabClose(server, ui) {
  await ui.reload();
  await input(ui, 'mouse', await ui.point());
  await ui.page.waitForFunction(() => window.runDocument.events.some(event => event.type === 'pointerdown' && event.trusted && event.same));
  await ui.page.close();
  assert.equal(ui.requestCount(), 0);
  assert.equal((await server.fixture()).count, 0);
}

async function emptyStart(server, ui, screen) {
  const { page, btn } = ui;
  if (screen === 'settings') {
    await page.getByRole('heading', { name: 'Настройки' }).waitFor();
    await page.getByText(/Зарегистрируйте источник и настройте агент/).waitFor();
  } else {
    await page.getByRole('heading', { name: 'Потребление' }).waitFor();
    await page.getByText(/Ведомость .* пока пуста/).waitFor();
  }
  assert.ok(await btn.isDisabled());
  assert.equal(ui.requestCount(), 0);
  assert.equal((await server.fixture()).count, 0);
  await ui.screenshot('empty-start');
}

async function mobileMilk(ui) {
  const { page } = ui;
  const inputs = page.locator('input[data-is-field="milk"]');
  assert.equal(await inputs.count(), 2);
  for (const width of [360, 320, 390, 414]) {
    await page.setViewportSize({ width, height: 800 });
    await inputs.last().evaluate(async input => {
      const wrap = input.closest('.tbl-wrap');
      await Promise.all(document.getAnimations().filter(animation => animation.effect?.target?.contains(wrap) &&
        Number.isFinite(animation.effect.getComputedTiming().endTime)).map(animation => animation.finished.catch(() => {})));
      wrap.scrollLeft = 0;
      input.scrollIntoView({ block: 'center', inline: 'center' });
    });
    await browserFrame(page);
    const layout = await inputs.last().evaluate(input => {
      const wrap = input.closest('.tbl-wrap'), cell = input.closest('td');
      const table = input.closest('table'), header = table.tHead.rows[0].cells[cell.cellIndex];
      const pinned = table.tHead.rows[0].cells[0], value = table.tBodies[0].rows[0].querySelector('.dp-milk');
      const left = Math.max(pinned.getBoundingClientRect().right, wrap.getBoundingClientRect().left);
      const right = wrap.getBoundingClientRect().left + wrap.clientWidth;
      const contained = rect => rect.left >= left - 1 && rect.right <= right + 1;
      function textFits(element) {
        const range = document.createRange();
        range.selectNodeContents(element);
        return Array.from(range.getClientRects()).every(contained);
      }
      const style = getComputedStyle(input), placeholder = getComputedStyle(input, '::placeholder');
      const painter = document.createElement('canvas').getContext('2d');
      painter.font = `${placeholder.fontSize} ${placeholder.fontFamily}`;
      const rect = input.getBoundingClientRect();
      const textWidth = painter.measureText(input.placeholder).width;
      return { heading: textFits(header), label: textFits(value), field: contained(rect), sticky: getComputedStyle(pinned).position === 'sticky',
        placeholder: input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) >= textWidth,
        scrollLeft: wrap.scrollLeft, global: document.documentElement.scrollWidth, width: window.innerWidth };
    });
    await ui.screenshot(`mobile-milk-${width}`, false);
    console.log('Ведомость', JSON.stringify(layout));
    assert.ok(layout.heading && layout.label && layout.field && layout.placeholder && layout.sticky && layout.scrollLeft > 0, JSON.stringify(layout));
    assert.equal(layout.width, width);
    assert.ok(layout.global <= width);
  }
  await page.setViewportSize({ width: 360, height: 800 });
  const second = inputs.last();
  await second.evaluate(input => input.scrollIntoView({ block: 'center', inline: 'center' }));
  const rect = await second.boundingBox();
  await page.touchscreen.tap(rect.x + rect.width / 2, rect.y + rect.height / 2);
  assert.ok(await second.evaluate(input => input === document.activeElement));
  await page.keyboard.type('32,6');
  assert.equal(await second.inputValue(), '32,6');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.isField), 'refdm');
  assert.equal(ui.requestCount(), 0);
}

async function archiveContact(server, ui) {
  const { page, btn } = ui;
  await page.waitForFunction(() => window.DairyPlan.current()?.lastSeen && window.DairyPlan.current()?.observedThrough === null);
  const panel = page.locator('#dp-settings');
  const contact = panel.locator('.dp-state div').filter({ hasText: 'Связь с агентом' });
  await input(ui, 'mouse', await ui.point()).then(release => release());
  await page.getByRole('status').filter({ hasText: 'Ожидаем агента' }).waitFor();
  const { manualRun: { runId } } = await server.status();
  await server.agent('agent/run', { ...source, runId, status: 'running' });
  await page.evaluate(() => window.DairyPlan.refresh());
  await page.getByRole('status').filter({ hasText: 'Агент выполняет обмен' }).waitFor();
  assert.ok(await btn.isDisabled());
  const event = { ...source, configVersion: 1, schema: 1, seq: 1, type: 'archive_mses',
    payload: { date: server.day, schedule: 1, session: 1, start: server.timestamp('00:00:00'), end: server.timestamp('00:01:00'),
      checked: server.timestamp('00:02:00'), total: '1500', unit: 'kg' } };
  const hash = createHash('sha256').update(JSON.stringify(canonical(event))).digest('hex');
  await server.agent('import', { event, hash });
  await server.heartbeat(null, 1);
  await server.agent('agent/run', { ...source, runId, status: 'done', newEvents: 1, delivered: 1 });
  await page.evaluate(() => window.DairyPlan.refresh());
  await page.getByRole('status').filter({ hasText: 'Обмен завершён · События обмена — новых 1, доставлено 1' }).waitFor();
  console.log('Связь после доставки', JSON.stringify({ text: await contact.textContent(), observedThrough: (await server.status()).observedThrough }));
  await ui.screenshot('archive-delivered');
  assert.match(await contact.textContent(), /На связи/);
  await panel.getByText('Полнота не подтверждена', { exact: true }).waitFor();
  await input(ui, 'mouse', await ui.point()).then(release => release());
  await page.waitForFunction(() => !window.DairyPlan.runPending() && window.DairyPlan.manualRun()?.status === 'done');
  assert.equal((await ui.posts[1].json).runId, runId);
  assert.equal((await server.fixture()).count, 1);
  await server.fixture({ advance: 121 });
  await page.evaluate(() => window.DairyPlan.refresh());
  await contact.getByText('Связь устарела', { exact: true }).waitFor();
  await ui.screenshot('archive-old-contact');
  const after = await input(ui, 'mouse', await ui.point());
  await after();
  await page.getByRole('status').filter({ hasText: 'Ожидаем агента' }).waitFor();
  const next = (await server.status()).manualRun;
  assert.notEqual(next.runId, runId);
  assert.equal((await server.fixture()).count, 2);
  await server.agent('agent/run', { ...source, runId: next.runId, status: 'running' });
  await server.agent('agent/run', { ...source, runId: next.runId, status: 'error', newEvents: 0, delivered: 0 });
  await page.evaluate(() => window.DairyPlan.refresh());
  await page.getByRole('status').filter({ hasText: 'Ошибка обмена. Проверьте журнал агента' }).waitFor();
  await ui.screenshot('archive-error');
  await page.getByRole('button', { name: 'Сверка архива' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText(/1500/).first().waitFor();
  await server.fixture({ replace: true });
  await page.evaluate(() => window.Store.sync({ silent: true }));
  await dialog.getByText('База изменилась. Откройте историю снова.').waitFor();
  assert.equal(await dialog.getByText(/1500/).count(), 0);
  await ui.screenshot('archive-replaced');
  console.log('Архив и связь', JSON.stringify({ posts: ui.requestCount(), first: runId, next: next.runId, final: 'error' }));
}

async function draftAndExpiry(server, ui) {
  const { page, btn } = ui;
  const milk = page.locator('[data-is-field="milk"]').first();
  await milk.waitFor();
  await page.locator('.dp-milk').filter({ hasText: '31,8 кг/гол · Вручную' }).first().waitFor();
  await milk.focus();
  await page.keyboard.press('Control+A');
  await page.keyboard.type('32,6');
  await server.growSheet();
  await page.evaluate(() => window.Store.sync({ silent: true }));
  assert.equal(await milk.inputValue(), '32,6');
  assert.ok(await milk.evaluate(node => document.activeElement === node));
  await page.context().setOffline(true);
  await page.evaluate(() => window.DairyPlan.refresh());
  await page.getByText('Сервер DairyPlan недоступен.', { exact: true }).waitFor();
  assert.ok(await btn.isDisabled());
  assert.equal(await milk.inputValue(), '32,6');
  assert.ok(await milk.evaluate(node => document.activeElement === node));
  await ui.screenshot('draft-offline');
  await page.context().setOffline(false);
  await page.evaluate(() => window.DairyPlan.refresh());
  await page.waitForFunction(() => window.DairyPlan.canRun());
  // Таймер ставится браузером на основе TTL снимка. Ускоряем задачи Chromium, без паузы в тесте.
  await page.clock.install({ time: new Date(server.now) });
  await page.evaluate(() => window.DairyPlan.refresh());
  const held = ui.hold('/api/dairyplan/days');
  await page.clock.fastForward(61000);
  await deadline(held.arrived.promise, 'опрос после продвижения часов');
  await page.getByText('Снимок устарел. Ждём обновления.', { exact: true }).waitFor();
  assert.ok(await btn.isDisabled());
  assert.equal(await milk.inputValue(), '32,6');
  assert.equal(ui.requestCount(), 0);
  await ui.screenshot('draft-expired');
  held.release.resolve();
}

async function journalInput(server, ui) {
  const input = ui.page.locator('[name="dp-date"]');
  await input.fill(server.day);
  await input.focus();
  await ui.page.keyboard.press('ArrowLeft');
  await ui.page.evaluate(() => { window.journalInput = document.activeElement; });
  await server.fixture({ advance: 1 });
  await server.heartbeat(null);
  await ui.page.evaluate(() => window.DairyPlan.refresh());
  assert.equal(await input.inputValue(), server.day);
  assert.ok(await input.evaluate(node => node === window.journalInput && node === document.activeElement));
  assert.equal(ui.requestCount(), 0);
}

async function main() {
  const chosen = cases.filter(([name, screen]) => !selection.length || selection.includes(`${screen}/${name}`));
  assert.ok(chosen.length && chosen.length === (selection.length || cases.length), 'Неизвестный сценарий');
  if (output) await fs.mkdir(output, { recursive: true });
  const args = ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'];
  const browser = await chromium.launch({ ...(process.env.DP_CHROME ? { executablePath: process.env.DP_CHROME } : { channel: 'chrome' }), headless: true, args });
  const failed = [];
  console.log('Chromium', browser.version());
  try {
    for (const [name, screen, type, delayed] of chosen) {
      console.log(`Сценарий ${screen}/${name}`);
      const empty = name === 'empty-start';
      const mobile = name === 'mobile-milk';
      const server = await makeReceiver(empty, mobile);
      let ui;
      try {
        ui = await openPage(browser, server, screen, mobile || type === 'touch' || name === 'cancel-and-revoke', empty);
        if (type) await exchange(server, ui, name, type, delayed);
        if (name === 'cancel-and-revoke') await cancelAndRevoke(server, ui, screen);
        if (name === 'tab-close') await tabClose(server, ui);
        if (empty) await emptyStart(server, ui, screen);
        if (mobile) await mobileMilk(ui);
        if (name === 'archive-contact') await archiveContact(server, ui);
        if (name === 'draft-and-expiry') await draftAndExpiry(server, ui);
        if (name === 'journal-input') await journalInput(server, ui);
        console.log(`Пройден ${screen}/${name}`);
      } catch (error) {
        console.error(error);
        failed.push(`${screen}/${name}`);
        if (ui) {
          console.error('События', JSON.stringify(await ui.page.evaluate(() => window.runDocument?.events).catch(() => null)));
          await ui.screenshot(`failure-${name}`).catch(() => {});
        }
      } finally {
        try { if (ui) await ui.clean(); } finally { await server.close(); }
      }
    }
  } finally {
    await browser.close();
  }
  assert.deepEqual(failed, []);
  console.log(`Пройдено ${chosen.length} сценариев`);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
