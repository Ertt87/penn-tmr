/* Drives the real application in an empty Chromium profile through DevTools. */
'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

async function waitFor(label, check, timeout = 10000) {
  const stop = Date.now() + timeout;
  let error;
  while (Date.now() < stop) {
    try {
      const value = await check();
      if (value) return value;
    } catch (e) {
      error = e;
    }
    await delay(100);
  }
  throw new Error(`${label}: ${error?.message || 'timed out'}`);
}

async function run(chrome, base, temp, artifacts, day, mode) {
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(['exchange', 'unverified', 'no-data', 'offline'].includes(mode));
  const profile = join(temp, `profile-${mode}`);
  const log = join(artifacts, `${mode}-chromium.log`);
  await mkdir(profile, { recursive: true });
  const proxy = process.env.HTTP_PROXY;
  const browser = spawn(chrome, [
    '--headless=new', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    '--disable-background-networking', '--disable-component-update', '--disable-sync',
    '--disable-gpu', '--disable-gpu-compositing', '--disable-software-rasterizer',
    '--disable-extensions', '--disable-features=Translate,MediaRouter', '--no-first-run',
    '--no-default-browser-check', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ...(/^http:\/\/127\.0\.0\.1:\d+$/.test(proxy) ? [`--proxy-server=${proxy}`] : ['--no-proxy-server']),
    ...(process.env.DP_E2E_CHROME_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
    '--window-size=1440,1320', `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  const stderr = [];
  browser.stderr.on('data', (data) => stderr.push(data));
  browser.on('error', (error) => stderr.push(Buffer.from(error.message)));
  const closed = new Promise((resolve) => browser.once('close', (code, signal) => resolve({ code, signal })));
  let socket;
  let evaluate;
  let failure;
  let stage = 'starting Chromium';
  try {
    const port = await waitFor('Chromium DevTools port', async () => {
      if (browser.exitCode !== null) throw new Error(`Chromium exited ${browser.exitCode}: ${Buffer.concat(stderr)}`);
      return (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0];
    });
    stage = 'reading DevTools targets';
    const tabs = await waitFor('Chromium DevTools HTTP endpoint', () =>
      fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) }).then((response) => response.json()));
    const tab = tabs.find((item) => item.type === 'page');
    assert.ok(tab);
    stage = 'connecting to the page';
    socket = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
      socket.addEventListener('close', () => reject(new Error('DevTools connection closed before opening')), { once: true });
    });
    const pending = new Map();
    const posts = [];
    const errors = [];
    let id = 0;
    socket.addEventListener('message', ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.id) {
        const reply = pending.get(msg.id);
        if (reply) {
          pending.delete(msg.id);
          if (msg.error) reply.reject(new Error(msg.error.message));
          else reply.resolve(msg.result);
        }
      }
      if (msg.method === 'Network.requestWillBeSent') {
        const req = msg.params.request;
        if (req.url === `${base}/api/dairyplan/run` && req.method === 'POST') posts.push(req.postData);
      }
      if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.text);
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const requestId = ++id;
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error(`DevTools did not answer ${method}`));
      }, 5000);
      pending.set(requestId, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      socket.send(JSON.stringify({ id: requestId, method, params }));
    });
    evaluate = async (expression) => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || expression);
      return result.result.value;
    };
    const screenshot = async (name, selector) => {
      // DOM text is ready before the intake page finishes fading in.
      await waitFor('Visible page content', () => evaluate(`
        !document.getAnimations().some(a => a.animationName === 'rise' && a.playState === 'running')`));
      await evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'center'})`);
      const image = await send('Page.captureScreenshot', { format: 'png' });
      await writeFile(join(artifacts, name + '.png'), Buffer.from(image.data, 'base64'));
    };
    stage = 'enabling browser domains';
    await send('Page.enable');
    await send('Network.enable');
    await send('Runtime.enable');
    // The normal local user preference, initialized only in the isolated profile.
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `if (location.origin === ${JSON.stringify(base)}) localStorage.setItem('tmr.user', JSON.stringify('Оператор стенда'));`,
    });
    stage = 'opening application';
    await send('Page.navigate', { url: base + '/#/settings/integrations' });

    await waitFor('Enabled exchange button', () => evaluate(`
      !!document.querySelector('#dp-settings [data-dp-run]:not(:disabled)')`));
    await evaluate(`(() => {
      const button = document.querySelector('#dp-settings [data-dp-run]');
      button.click();
      document.querySelector('#dp-settings [data-dp-run]').click();
    })()`);
    const expected = { exchange: 'Обмен завершён', unverified: 'Обмен завершён', 'no-data': 'Новых записей нет', offline: 'Ожидаем агента' }[mode];
    const state = await waitFor(`Exchange status ${expected}`, async () => {
      const text = await evaluate(`document.querySelector('#dp-settings [data-dp-run-state]')?.textContent`);
      if (!text?.includes(expected)) throw new Error(text || 'status is empty');
      return text;
    }, 30000);
    assert.deepEqual(posts, ['{}']);
    if (mode === 'offline') {
      const connection = await evaluate(`(() => {
        const settings = document.querySelector('#dp-settings');
        const hint = settings.querySelector('[data-dp-run-hint]');
        return {
          labels: Object.fromEntries(Array.from(settings.querySelectorAll('.dp-state div'), row =>
            [row.querySelector('dt').innerText, row.querySelector('dd').innerText])),
          hint: hint.getClientRects().length ? hint.innerText : '',
          disabled: settings.querySelector('[data-dp-run]').disabled,
          ariaDisabled: settings.querySelector('[data-dp-run]').getAttribute('aria-disabled')
        };
      })()`);
      assert.equal(connection.labels['Связь с агентом'], 'Ожидаем сигнал');
      assert.equal(connection.labels['Последний сигнал'], '—');
      assert.equal(connection.labels['История Check'], 'Полнота не подтверждена');
      assert.equal(connection.hint, 'Агент пока не подтвердил свежую связь. Если агент недоступен, запрос останется в ожидании.');
      // While the request is queued the button keeps focus: it is announced as disabled and must not send again.
      assert.equal(connection.disabled, false);
      assert.equal(connection.ariaDisabled, 'true');
      await evaluate(`document.querySelector('#dp-settings [data-dp-run]').click()`);
      await delay(500);
      assert.deepEqual(posts, ['{}']);
      assert.match(state, /^Ожидаем агента · [^\n]+$/u);
      assert.doesNotMatch(state, /Обмен завершён|Новых записей нет|доставлено/u);
    } else {
      const count = mode === 'no-data' ? 0 : 2;
      assert.ok(state.includes(`События обмена — новых ${count}, доставлено ${count}`));
      assert.equal(await evaluate(`document.querySelector('#dp-settings [data-dp-run]').disabled`), false);
    }
    await screenshot(mode + '-settings', '#dp-settings [data-dp-run]');

    let groups;
    let feeding;
    if (mode === 'exchange' || mode === 'unverified') {
      await evaluate(`location.hash = '#/intake/sheet'`);
      await waitFor('Feeding sheet date', () => evaluate(`!!document.querySelector('#is-date')`));
      await evaluate(`(() => {
        const date = document.querySelector('#is-date');
        if (date.value !== ${JSON.stringify(day)}) {
          date.value = ${JSON.stringify(day)};
          date.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })()`);
      const accepted = mode === 'exchange';
      groups = await waitFor('DairyPlan group summaries', async () => {
        const rows = await evaluate(`Array.from(document.querySelectorAll('[data-dp-sheet] .dp-day summary'), n =>
          [n.querySelector('b').textContent, n.querySelector('.dp-day-kg').textContent])`);
        assert.deepEqual(rows.map(r => r[0]), ['Синтетическая А', 'Синтетическая Б']);
        assert.deepEqual(rows.map(r => r[1].replace(/\s+/gu, ' ')), accepted
          ? ['100 кг · Принято доек 1 из 1', '50 кг · Принято доек 1 из 1']
          : ['— кг · Принято доек 0 из 1', '— кг · Принято доек 0 из 1']);
        return rows;
      });
      await evaluate(`document.querySelectorAll('[data-dp-sheet] .dp-day').forEach(d => { d.open = true; })`);
      const panel = await evaluate(`document.querySelector('[data-dp-sheet]').innerText`);
      assert.match(panel, /Режим сверки|Сверка/u);
      const statuses = await evaluate(`Array.from(document.querySelectorAll('[data-dp-sheet] .dp-day .tag'), n => n.textContent)`);
      assert.deepEqual(statuses, Array(2).fill(accepted ? 'Принят' : 'Спор'));
      if (!accepted) assert.match(panel, /Свежесть групповой выгрузки не подтверждена/u);
      feeding = await evaluate(`Array.from(document.querySelectorAll('tr'), r => r.innerText)
        .find(text => text.includes('Синтетическая А') && text.includes('Вручную'))`);
      assert.match(feeding || '', /18(?:[,.]0)?\s*кг\/гол.*Вручную/u);
      assert.match(feeding, /20[,.]0\s*\nFE\s*0[,.]9(?:0)?\s*·\s*Вручную/u);
      await screenshot(mode + '-feeding', '[data-dp-sheet]');
    }
    assert.deepEqual(errors, []);
    return { postCount: posts.length, state, groups, feeding };
  } catch (error) {
    if (evaluate) {
      const page = await evaluate(`({hash: location.hash, text: document.body.innerText.slice(-3500)})`).catch(() => null);
      if (page) error.message += `\n${JSON.stringify(page)}`;
    }
    failure = new Error(`${stage}: ${error.message}`, { cause: error });
    throw failure;
  } finally {
    try {
      if (browser.exitCode === null && browser.signalCode === null) {
        if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id: 0, method: 'Browser.close' }));
        else browser.kill();
      }
      const exit = await Promise.race([closed, delay(5000, undefined, { ref: false })]);
      assert.deepEqual(exit, { code: 0, signal: null }, 'Chromium did not shut down cleanly');
    } catch (cleanupError) {
      if (failure) throw new AggregateError([failure, cleanupError], 'Browser scenario and shutdown failed');
      throw cleanupError;
    } finally {
      socket?.close();
      await writeFile(log, Buffer.concat(stderr));
    }
  }
}

const timeout = setTimeout(() => {
  console.error('Browser acceptance exceeded its time limit.');
  process.exit(1);
}, 50000);
run(...process.argv.slice(2)).then((result) => {
  process.stdout.write(JSON.stringify(result) + '\n');
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => clearTimeout(timeout));
