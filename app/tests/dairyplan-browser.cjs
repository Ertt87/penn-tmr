/* Chromium + настоящий HTTP-обработчик на loopback и новой SQLite в системном temp. */
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { chromium } = require('playwright-core');

const date = '2030-01-17', group = 'Дойные тест', other = 'Без ведомости';
const agentToken = 'fixture-dairyplan-agent-' + 'a'.repeat(32);
const adminToken = 'fixture-dairyplan-admin-' + 'b'.repeat(32);
const source = { sourceId: 'fixture', sourceEpoch: 'one', streamId: 'pilot', scope: 'hall' };
const iso = (time) => `${date}T${time}:00+07:00`;
const python = `
from datetime import datetime
import socket
from srv import dairyplan, db, http_api, state
def deny_connect(*args, **kwargs):
    raise OSError('Outbound connections are disabled in the browser fixture')
socket.socket.connect = deny_connect
socket.socket.connect_ex = deny_connect
db.init_db()
db.push([dict(id='settings', kind='settings', data=dict(groups=['Дойные тест', 'Без ведомости'])),
         dict(id='ration', kind='intake', data=dict(date='2030-01-17', group='Дойные тест', heads=50, fed=1800, dm=50, ref=200))])
dairyplan.now = lambda: datetime.fromisoformat('2030-01-17T07:10:00+07:00')
server = http_api.Server(('127.0.0.1', 0), http_api.Handler)
state.NET_INFO['port'] = server.server_address[1]
print(state.NET_INFO['port'], flush=True)
server.serve_forever()
`;

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
}

async function check() {
  const tmp = await fs.mkdtemp(path.join(process.env.BB_THREAD_STORAGE || os.tmpdir(), 'tmr-dairyplan-browser-'));
  const config = path.join(tmp, 'config.json');
  await fs.writeFile(config, JSON.stringify({ dairyplan: { agentToken, adminToken, allowLive: true } }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(TMR_|PYTHONPATH$)/i.test(key)));
  const server = spawn(process.env.DP_PYTHON || 'python', ['-B', '-X', 'utf8', '-c', python], {
    cwd: path.join(__dirname, '..'), env: { ...env, TMR_QUIET: '1', TMR_LOCAL_ONLY: '1', TMR_DATA_DIR: tmp, TMR_CONFIG_PATH: config },
    stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
  });
  const exited = once(server, 'exit');
  const lines = createInterface({ input: server.stdout });
  let browser;
  const errors = [];
  try {
    const port = await Promise.race([once(lines, 'line').then(([line]) => Number(line)), exited.then(([code]) => { throw new Error(`Сервер завершился: ${code}`); })]);
    assert.ok(port > 0 && port < 65536);
    const url = `http://127.0.0.1:${port}/`;
    async function request(endpoint, body, headers = {}) {
      const opts = body === undefined ? {} : { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...headers } };
      const res = await fetch(url + endpoint, { ...opts, redirect: 'error' });
      const json = await res.json();
      assert.ok(res.ok && json.ok !== false, `${endpoint} · ${res.status} · ${JSON.stringify(json)}`);
      return json;
    }
    const { version } = await request('api/info');
    assert.match(version, /^\d+\.\d+\.\d+$/);
    const initial = await request('api/dairyplan/state');
    const target = { expectedDbId: initial.dbId, expectedEpoch: initial.epoch };
    const admin = async (op, fields) => {
      const s = await request('api/dairyplan/state');
      return request(`api/dairyplan/${op}`, { ...target, expectedRev: s.rev, confirm: true, author: 'Оператор', reason: 'Синтетическая проверка', ...fields }, { 'X-DairyPlan-Admin': adminToken });
    };
    const agent = (op, fields) => request(`api/dairyplan/${op}`, { ...target, ...fields }, { Authorization: `Bearer ${agentToken}` });
    const publish = (seq, type, payload) => {
      const event = { ...source, schema: 1, configVersion: 1, seq, type, payload };
      return agent('import', { event, hash: createHash('sha256').update(JSON.stringify(canonical(event))).digest('hex') });
    };
    await admin('config', { config: { ...source, version: 1, from: date, offset: '+07:00', dayStart: '04:00', schedule: 1,
      staleSeconds: 300, graceMinutes: 30, toleranceG: 0, allowZero: false, slots: [{ id: 'am', start: '06:00', end: '07:00' }],
      mappings: [{ group: 1, groupId: 'lact', name: group }, { group: 2, groupId: 'other', name: other }] } });
    const close = { schedule: 1, session: 1, start: iso('06:05'), end: iso('06:40'), checked: iso('06:55'), total: '1500', unit: 'kg' };
    await publish(1, 'mses', close);
    await agent('heartbeat', { ...source, highSeq: 1, observedThrough: iso('07:10') });
    const browserArgs = ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'];
    browser = await chromium.launch({ ...(process.env.DP_CHROME ? { executablePath: process.env.DP_CHROME } : { channel: 'chrome' }),
      headless: true, args: browserArgs });
    const desktop = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: 'ru-RU' });
    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'ru-RU' });
    for (const page of [desktop, phone]) {
      page.setDefaultTimeout(10000);
      page.on('pageerror', e => errors.push(e.stack));
      await page.route('**/*', route => route.request().url().startsWith(url) && !/\/api\/(weather|update|kepler)\//.test(route.request().url()) ? route.continue() : route.abort());
      await page.addInitScript(() => localStorage.setItem('tmr.user', JSON.stringify('Оператор')));
    }
    async function screenshot(page, name) {
      const dir = process.env.BB_THREAD_STORAGE;
      if (dir) await page.screenshot({ path: path.join(dir, `dairyplan-${name}.png`), fullPage: true });
    }
    async function visible(page, selector, expected) {
      await page.locator(selector).filter({ hasText: expected }).first().waitFor({ state: 'visible' });
    }
    await desktop.goto(url + '#/settings/integrations');
    await desktop.locator('[name="dp-date"]').fill(date);
    await visible(desktop, '#dp-settings .dp-day', 'Ждём группы');
    const rows = [{ group: 1, mass: '1000', count: 50 }, { group: 2, mass: '500', count: 20 }].map(r => ({
      ...r, unit: 'kg', first: iso('06:10'), last: iso('06:35'),
    }));
    await publish(2, 'groups', { msesSeq: 1, dataVersion: 'v1', coverage: 'hall', verified: true, evidence: 'fixture-proof', rows });
    await agent('heartbeat', { ...source, highSeq: 2, observedThrough: iso('07:10') });
    await desktop.getByRole('button', { name: 'Обновить', exact: true }).click();
    await visible(desktop, '#dp-settings .dp-day', 'Кормовой ведомости по группе нет');
    await visible(desktop, '#dp-settings .dp-day', '1000');
    await desktop.getByRole('button', { name: 'История', exact: true }).first().click();
    await visible(desktop, 'dialog', 'Групповой выпуск');
    await desktop.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await screenshot(desktop, 'desktop-journal');

    await admin('heads', { date, groupId: 'lact', heads: 50, sameCoverage: true });
    await admin('mode', { mode: 'live', sourceVerified: true, confirmedBy: 'Зоотехник' });
    await phone.goto(url + '#/intake');
    await phone.locator('#is-date').fill(date);
    await visible(phone, '.dp-milk', '20 кг/гол · DairyPlan');
    await visible(phone, '.is-cell-dmi', 'FE 1,25');
    assert.equal(await phone.locator('input[data-is-field="milk"]').inputValue(), '');
    const exchange = phone.getByRole('button', { name: 'Запустить обмен', exact: true });
    await exchange.scrollIntoViewIfNeeded();
    await exchange.click();
    await visible(phone, '[data-dp-run-state]', 'Ожидаем агента');
    assert.ok(await exchange.isDisabled());
    const queued = (await request('api/dairyplan/state')).manualRun;
    assert.equal(queued.status, 'queued');
    await screenshot(phone, 'phone-run-queued');
    await agent('agent/run', { ...source, runId: queued.runId, status: 'running' });
    await phone.evaluate(() => window.DairyPlan.refresh());
    await visible(phone, '[data-dp-run-state]', 'Агент выполняет обмен');
    await agent('agent/run', { ...source, runId: queued.runId, status: 'done', newEvents: 0, delivered: 0 });
    await phone.evaluate(() => window.DairyPlan.refresh());
    await visible(phone, '[data-dp-run-state]', 'Новых записей нет');
    await screenshot(phone, 'phone-run-done');

    await desktop.goto(url + '#/summary');
    await desktop.locator('#cmp-metric option[value="fe"]:enabled').waitFor({ state: 'attached' }).catch(async err => {
      console.error(await desktop.evaluate(() => ({ rev: window.Store.state.rev, snapshot: window.DairyPlan.current()?.rev,
        days: window.DairyPlan.rangeDays().map(d => ({ date: d.date, autoMilk: d.autoMilk })), error: window.DairyPlan.error(),
        row: window.Store.intakeFixed('2030-01-17').map(c => ({ valid: c.valid, milk: c.milk, fe: c.fe })), heading: document.querySelector('h1')?.textContent })));
      console.error(errors);
      throw err;
    });
    await desktop.locator('#cmp-metric').selectOption('fe');
    await visible(desktop, '#cmp-tbl', '1,25');
    await publish(3, 'mses', { ...close, session: 2, total: '1498' });
    await agent('heartbeat', { ...source, highSeq: 3, observedThrough: iso('07:10') });
    await phone.evaluate(() => window.Store.sync({ silent: true }));
    await phone.locator('.dp-milk').filter({ hasText: '20 кг/гол' }).waitFor({ state: 'hidden' });
    await phone.locator('.is-cell-dmi').filter({ hasText: 'FE 1,25' }).waitFor({ state: 'hidden' });
    await phone.locator('.dp-day summary').first().click();
    await visible(phone, '.dp-day[open]', 'Спор');
    assert.equal(await phone.locator('input[data-is-field="milk"]').inputValue(), '');
    await screenshot(phone, 'phone-dispute');
    await phone.locator('.dp-day[open]').getByRole('button', { name: 'Разобрать' }).click();
    const dlg = phone.getByRole('dialog');
    await dlg.locator('[name="decision"]').selectOption('2');
    await dlg.locator('[name="confirmedBy"]').fill('Зоотехник');
    await dlg.locator('[name="reason"]').fill('Подтверждена версия стендового архива');
    await dlg.locator('[name="secret"]').fill(adminToken);
    await dlg.locator('[name="confirm"]').check();
    await dlg.getByRole('button', { name: 'Подтвердить', exact: true }).click();
    await dlg.waitFor({ state: 'hidden' }).catch(async err => {
      console.error(await dlg.locator('[data-dp-error]').textContent());
      throw err;
    });
    await visible(phone, '.dp-milk', '20 кг/гол · DairyPlan');
    assert.ok(!(await phone.evaluate(() => Object.values(localStorage).some(v => /fixture-dairyplan-(agent|admin)/.test(v)))));
    assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

    await desktop.goto(url + '#/settings/integrations');
    await desktop.getByRole('button', { name: 'Новый период настроек' }).click();
    const period = desktop.getByRole('dialog');
    await period.locator('[name="from"]').fill('2030-01-18');
    await period.locator('[name="start"]').fill('05:50');
    await period.locator('[name="reason"]').fill('Расписание будущего периода');
    await period.locator('[name="secret"]').fill(adminToken);
    await period.locator('[name="confirm"]').check();
    await period.getByRole('button', { name: 'Подтвердить', exact: true }).click();
    await period.waitFor({ state: 'hidden' }).catch(async err => {
      console.error(await period.locator('[data-dp-error]').textContent());
      throw err;
    });
    const configured = await request('api/dairyplan/state');
    assert.equal(configured.config.version, 2);
    assert.equal(configured.config.slots[0].start, '05:50');
    assert.equal(configured.config.mappings[0].groupId, 'lact');
    const db = await request('api/sync?since=0');
    const saved = db.records.find(r => r.id === 'ration');
    assert.equal(saved.data.milk, undefined);
    await request('api/push', { ...target, client: version, records: [{ ...saved, baseRev: saved.rev, data: { ...saved.data, milk: 31.75 } }] });
    await phone.route('**/api/dairyplan/days?*', route => route.fulfill({ status: 404, json: { error: 'Старый сервер' } }));
    await phone.evaluate(() => Promise.all([window.Store.sync({ silent: true }), window.DairyPlan.refresh()]));
    await visible(phone, '.dp-milk', '31,8 кг/гол · Вручную');
    await phone.getByRole('button', { name: 'Запустить обмен', exact: true }).waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
    console.log('Проверено: периоды настроек, журнал без ведомости, история, расчёты, очередь → выполнение → нет новых записей, отзыв и решение, старый сервер с ручным надоем.');
  } finally {
    try { if (browser) await browser.close(); } finally {
      server.kill();
      await exited;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }
}

check().catch(err => { console.error(err); process.exitCode = 1; });
