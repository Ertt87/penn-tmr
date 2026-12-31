'use strict';

// Browser part of test_dairyplan_real_format_archive.py against its temporary server.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');

async function waitFor(check) {
  const deadline = Date.now() + 12000;
  let error;
  while (Date.now() < deadline) {
    try {
      const result = await check();
      if (result) return result;
    } catch (e) {
      error = e;
    }
    await pause(75);
  }
  throw error || new Error('Browser check timed out');
}

async function run(chrome, port, profile, date) {
  const origin = 'http://127.0.0.1:' + port;
  const browser = spawn(chrome, [
    '--headless=new', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    '--disable-background-networking', '--disable-component-update', '--disable-sync',
    '--no-first-run', '--disable-gpu', '--proxy-server=http://127.0.0.1:1',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ...(process.env.DP_E2E_CHROME_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
    '--user-data-dir=' + profile, 'about:blank',
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let socket;
  const messages = [];
  browser.on('error', e => messages.push(e.message));
  browser.stderr.on('data', data => messages.push(String(data)));
  try {
    const devtools = await waitFor(async () => {
      if (browser.exitCode !== null) throw new Error(messages.join(''));
      const info = await readFile(join(profile, 'DevToolsActivePort'), 'utf8');
      return info.split(/\r?\n/)[0];
    });
    const tabs = await fetch('http://127.0.0.1:' + devtools + '/json/list').then(r => r.json());
    socket = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
    await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
    const pending = new Map();
    socket.addEventListener('message', ({ data }) => {
      const response = JSON.parse(data);
      pending.get(response.id)?.(response);
    });
    let id = 0;
    async function send(method, params) {
      const n = ++id;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(n);
          reject(new Error(method + ' timed out'));
        }, 5000);
        pending.set(n, reply => {
          clearTimeout(timer);
          pending.delete(n);
          if (reply.error) reject(new Error(reply.error.message));
          else resolve(reply.result);
        });
        socket.send(JSON.stringify({ id: n, method, params }));
      });
    }
    async function evaluate(expression) {
      const response = await send('Runtime.evaluate', { expression, returnByValue: true });
      if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception.description);
      return response.result.value;
    }

    await send('Page.enable');
    await send('Page.navigate', { url: origin + '/#/settings/integrations' });
    await waitFor(() => evaluate("!!document.querySelector('#who-new')"));
    await evaluate(`(() => {
      document.querySelector('#who-new').value = 'Оператор стенда';
      document.querySelector('#who-add').click();
      location.hash = '#/settings/integrations';
    })()`);
    const input = "document.querySelector('#dp-settings [name=dp-date]')";
    await waitFor(() => evaluate('!!' + input)).catch(async error => {
      const page = await evaluate("({ url: location.href, text: document.body?.innerText.slice(0, 2000) })");
      throw new Error(error.message + ' · ' + JSON.stringify(page), { cause: error });
    });
    await evaluate(`(() => {
      const input = ${input};
      input.value = ${JSON.stringify(date)};
      input.dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('#dp-settings [data-dp-action=archive]').click();
    })()`);
    const text = await waitFor(() => evaluate("document.querySelector('dialog .dp-history')?.innerText")
      .then(content => content?.includes('Исходные сводки зала') && content));
    assert.match(text, /Вне рабочего учёта/u);
    assert.match(text, /1248,06 кг/u);
    assert.match(text, /502,05 кг[\s\S]+Измерения\s+9/u);
    assert.match(text, /Check в источнике раньше конца дойки/u);
    assert.match(text, /Для сеансов MSes с началом в выбранную дату нет однозначных совпадений по времени\. Ночные группы могут отображаться у сеанса за предыдущую дату\./u);
    // groups === null also covers rows that belong to the previous night, so the UI must not claim they are absent.
    assert.doesNotMatch(text, /отсутствуют строки/u);
    assert.match(text, /Последние доступные группы · 15\.01\.2030/u);
    assert.match(text, /05:00:00 – 06:00:00 · 97 кг по группам/u);
    assert.match(text, /08:25:00 – 09:50:00 · 72,3 кг по группам/u);
    assert.match(text, /23:27:00/u);
    assert.match(text, /Группа № 9[^\n]+измерений -4/u);
    assert.equal(await evaluate("document.querySelectorAll('dialog article').length"), 3);
    assert.equal(await evaluate("document.querySelectorAll('dialog button').length"), 1);
  } finally {
    socket?.close();
    if (browser.exitCode === null) {
      const closed = once(browser, 'close');
      browser.kill();
      await Promise.race([closed, pause(1500)]);
    }
    browser.stderr.destroy();
  }
}

run(...process.argv.slice(2)).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
