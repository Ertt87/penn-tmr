'use strict';

// Chromium, два локальных порта для стенда и DevTools, временный профиль.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

const [browserPath, output, before] = process.argv.slice(2);
const assets = path.resolve(__dirname, '../static');
const cssAndScripts = {
  '/style.css': [path.join(assets, 'style.css'), 'text/css'],
  '/core.js': [path.join(assets, 'core.js'), 'text/javascript'],
  '/ui.js': [path.join(assets, 'ui.js'), 'text/javascript'],
  '/fixture.js': [path.join(__dirname, 'dp-recovery-ui-fixture.js'), 'text/javascript'],
  '/dairyplan.js': [path.join(before || assets, 'dairyplan.js'), 'text/javascript'],
  '/views-dairyplan.js': [path.join(before || assets, 'views-dairyplan.js'), 'text/javascript'],
};
const fixture = '<!doctype html><html lang="ru"><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/style.css">' +
  '<title>DairyPlan · синтетическая проверка</title><main class="view"></main>' +
  ['/fixture.js', '/core.js', '/dairyplan.js', '/ui.js', '/views-dairyplan.js'].map(url => '<script src="' + url + '"></script>').join('');

async function waitFor(read, label) {
  const until = Date.now() + 9000;
  do {
    const result = await read();
    if (result) return result;
    await sleep(40);
  } while (Date.now() < until);
  throw new Error('Таймаут: ' + label);
}

async function devTools(url) {
  const ws = new WebSocket(url);
  await once(ws, 'open');
  const pending = new Map(), errors = [];
  let n = 0;
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.exception?.description);
    if (!pending.has(message.id)) return;
    const { resolve, reject, timer } = pending.get(message.id);
    pending.delete(message.id);
    clearTimeout(timer);
    if (message.error) reject(Error(message.error.message));
    else resolve(message.result);
  });
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++n;
      const timer = setTimeout(() => { pending.delete(id); reject(Error('DevTools ' + method)); }, 9000);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async function js(expression) {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  }
  return { send, js, errors, close: () => ws.close() };
}

async function exercise(page, address) {
  const { send, js } = page;
  const runText = "document.querySelector('[data-dp-run-state]').textContent";
  const entryText = "document.querySelector('.dp-quick-entry')?.innerText";
  const wait = (expression, name) => waitFor(() => js(expression), name);
  const click = selector => js('document.querySelector(' + JSON.stringify(selector) + ').click()');
  const submit = () => js("document.querySelector('dialog[open] form').requestSubmit()");
  const size = width => send('Emulation.setDeviceMetricsOverride', { width, height: 980, deviceScaleFactor: 1, mobile: false });
  const capture = async name => {
    await send('Page.bringToFront');
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    await fs.writeFile(path.join(output, name + '.png'), Buffer.from(data, 'base64'));
  };
  const widthFits = () => js("document.documentElement.scrollWidth <= innerWidth && (!document.querySelector('dialog[open]') || document.querySelector('dialog[open]').scrollWidth <= document.querySelector('dialog[open]').clientWidth + 1)");
  async function coordinate(selector) {
    return js('(() => { const b = document.querySelector(' + JSON.stringify(selector) +
      '); b.scrollIntoView({block:"center"}); const r=b.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()');
  }
  const mouse = (type, p, clickCount = 1) => send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount });
  const count = () => js("fixture.calls.filter(x => x.url === '/api/dairyplan/run').length");

  await size(1280);
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: address + '/#/settings/integrations' });
  await wait(entryText, 'статус агента');
  if (before) {
    assert.equal(await js("Boolean(document.querySelector('[data-dp-action=reconcile]'))"), true);
    await capture('before-settings-wide');
    await size(360);
    await capture('before-settings-360');
    return;
  }

  // The receiver does not ask for review just because Combined has no Check history.
  await js("fixture.healthy = {...fixture.state, needsReview:false, reason:'unverified_history', reviewReason:null}; fixture.state = fixture.healthy; DairyPlan.refresh()");
  assert.match(await js(entryText), /Загружена версия календаря 1 · сохранена версия 2/);
  assert.equal(await js("Boolean(document.querySelector('[data-dp-action=reconcile]'))"), false);
  assert.match(await js("document.querySelector('main').innerText"), /ручные надои/);
  await capture('after-settings-wide');
  await size(360);
  assert.equal(await widthFits(), true);
  await capture('after-settings-360');
  await size(1280);
  await js("fixture.dateHeader='Thu, 17 Jan 2030 00:07:00 GMT'; DairyPlan.refresh()");
  assert.equal(await js("Boolean(document.querySelector('[data-dp-action=reconcile]'))"), false, 'Одна тишина агента без требования приёмника не назначает сверку');
  await js("fixture.state = {...fixture.healthy, needsReview:true, reason:'stale', reviewReason:'stale'}; DairyPlan.refresh()");
  assert.equal(await js("Boolean(document.querySelector('[data-dp-action=reconcile]'))"), true, 'Устаревшая связь требует сверки');
  await js('fixture.dateHeader=null; DairyPlan.refresh()');
  assert.equal(await js("Boolean(document.querySelector('[data-dp-action=reconcile]'))"), true, 'Возврат сигнала не снимает требование приёмника');
  assert.match(await js("document.querySelector('[data-dp-run-hint]').textContent"), /перерыва.*Сверить с архивом/);
  await js('fixture.state = fixture.healthy; DairyPlan.refresh()');
  assert.equal(await js("Boolean(document.querySelector('[data-dp-action=reconcile]'))"), false);
  await js('fixture.info = {...fixture.info, loadedVersion: 2}');
  await wait(entryText + "?.includes('Загружена версия календаря 2')", 'агент загрузил календарь без смены rev');
  await js("fixture.info = {...fixture.info, loadedVersion:null, agentState:'stopped', running:false, agentMessage:'Проверьте доступ к Combined.tsv.'}");
  await wait(entryText + "?.includes('Проверьте доступ')", 'ошибка потока при той же rev');
  assert.match(await js(entryText), /Перезапустить.*агент/s);
  await capture('agent-stopped-wide');
  await click('[data-dp-quick-ready=start]');
  await submit();
  await wait("document.querySelector('[data-quick-agent]')?.textContent.includes('запускается')", 'сервер ещё запускает агент');
  assert.equal(await js("fixture.calls.filter(x=>x.url.endsWith('/quick/start')).length"), 1);
  await click('dialog[open] [data-dp-close]');

  await js("fixture.state = {...fixture.snapshot, paused:true, reason:'restore', reviewReason:null}; fixture.info={...fixture.ready, running:false, agentState:'blocked', agentMessage:'Сверьте архив исходного агента.'}; DairyPlan.refresh()");
  assert.equal(await js("document.querySelector('[data-dp-quick-ready=start]') === null"), true);
  assert.equal(await js("document.querySelector('[data-dp-run]').disabled"), true);
  await click('[data-dp-action=reconcile]');
  assert.equal(await js("document.querySelector('dialog[open] [name=highSeq]').readOnly"), true);
  assert.equal(await js("document.querySelector('dialog[open] [name=archiveHash]') === null"), true);
  await size(360);
  assert.equal(await widthFits(), true);
  await capture('restore-reconcile-360');
  await js("document.querySelector('dialog[open] [name=confirmedBy]').value = 'Другой оператор'; document.querySelector('dialog[open] [name=reason]').value='Сверены номера'; document.querySelector('dialog[open] form').requestSubmit()");
  await wait("fixture.calls.some(x => x.url.endsWith('/quick/key') && x.body.body.highSeq === 3 && x.body.body.confirmedBy === 'Другой оператор')", 'подтверждение привязки');
  await wait("!document.querySelector('dialog[open]')", 'сверка завершилась');

  await js('fixture.newSetup()');
  await wait("document.querySelector('[data-dp-quick-resume]') !== null", 'возобновление');
  await click('[data-dp-quick-resume]');
  await submit();
  await js("document.querySelector('dialog[open] [name=file]').value='C:/demo/Combined.tsv'; document.querySelector('[name=replaceInterrupted]').checked=true");
  assert.equal(await widthFits(), true);
  await capture('interrupted-path-360');
  await submit();
  await wait("document.querySelector('dialog[open] [name=schedule][type=number]') !== null", 'неполный просмотр');
  assert.match(await js("document.querySelector('dialog[open]').innerText"), /Список номеров может быть неполным/);
  assert.equal(await widthFits(), true);
  await capture('partial-preview-360');
  await js("document.querySelector('dialog[open] [name=schedule]').value='42'");
  await submit();
  await js("document.querySelector('dialog[open] [name=confirmed]').checked=true");
  await submit();
  await wait("fixture.calls.some(x=>x.url.endsWith('/quick/setup') && x.body.config.schedule===42 && x.body.replaceInterrupted===true)", 'только явная замена пути');
  const ordinary = await js("fixture.calls.find(x => x.url.endsWith('/quick/preview')).body");
  assert.deepEqual(ordinary, { combinedPath: 'C:/demo/Combined.tsv', archive: false });
  await click('dialog[open] [data-dp-close]');

  await js("fixture.archiveInvalid=true; fixture.newSetup(null, false)");
  await wait("document.querySelector('[data-dp-quick]') !== null", 'новое подключение');
  await click('[data-dp-quick]');
  await submit();
  await js("document.querySelector('dialog[open] [name=file]').value='C:/demo/Combined.tsv'; document.querySelector('[name=purpose][value=archive]').checked=true");
  await submit();
  await wait("document.querySelector('[data-quick-error]')?.textContent.includes('до 1 МиБ')", 'первый preview архива без даты');
  assert.deepEqual(await js("fixture.calls.filter(x=>x.url.endsWith('/quick/preview')).at(-1).body"),
    { combinedPath: 'C:/demo/Combined.tsv', archive: true });
  await click('dialog[open] [data-dp-close]');

  await js("fixture.archiveInvalid=true; fixture.newSetup(fixture.day)");
  await wait("document.querySelector('[data-dp-quick-resume]') !== null", 'архивное возобновление');
  await click('[data-dp-quick-resume]');
  await submit();
  await js("document.querySelector('dialog[open] [name=file]').value='C:/demo/Combined.tsv'");
  await submit();
  await wait("document.querySelector('[data-quick-error]')?.textContent.includes('до 1 МиБ')", 'отказ на первом preview');
  assert.deepEqual(await js("fixture.calls.filter(x=>x.url.endsWith('/quick/preview')).at(-1).body"),
    { combinedPath: 'C:/demo/Combined.tsv', archiveDate: '2030-01-17', archive: true });
  assert.equal(await js("document.querySelector('[data-quick-error]') === document.activeElement"), true);
  await size(1280);
  await capture('archive-rejected-wide');
  await js('fixture.archiveInvalid=false');
  await submit();
  await wait("document.querySelector('dialog[open] [name=date]')?.value === fixture.day", 'дата архива сохраняется');
  await submit();
  await js("document.querySelector('dialog[open] [name=confirmed]').checked=true");
  await submit();
  await wait("fixture.calls.filter(x=>x.url.endsWith('/quick/setup')).length===2", 'повтор с прежним путём');
  assert.equal(await js("Object.hasOwn(fixture.calls.filter(x=>x.url.endsWith('/quick/setup')).at(-1).body,'replaceInterrupted')"), false);
  await click('dialog[open] [data-dp-close]');
  await js('fixture.state.manualRun=fixture.previous; DairyPlan.refresh()');
  let p = await coordinate('[data-dp-run]');
  await mouse('mousePressed', p);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x + 3, y: p.y, buttons: 1 });
  await mouse('mouseReleased', p);
  assert.equal(await count(), 0, 'Уход указателя отменяет жест');
  await js("window.runNode=document.querySelector('[data-dp-run]'); runNode.focus()");
  await mouse('mousePressed', p);
  await js('App.refreshDairyPlan()');
  await mouse('mouseReleased', p);
  await mouse('mousePressed', p, 2);
  await mouse('mouseReleased', p, 2);
  assert.equal(await count(), 1);
  assert.match(await js(runText), /Сервер вернул предыдущую заявку от .*через [45] с\./);
  assert.equal(await js("document.activeElement===runNode && runNode.isConnected"), true);
  await capture('reuse-settings-wide');

  await size(360);
  await js("fixture.seconds=14; fixture.show('sheet')");
  const touch = (type, points) => send('Input.dispatchTouchEvent', { type, touchPoints: points });
  p = await coordinate('[data-dp-run]');
  await touch('touchStart', [{ ...p }]);
  await touch('touchCancel', []);
  assert.equal(await count(), 1, 'Прерванное касание не отправляет запрос');
  await touch('touchStart', [{ ...p }]);
  await js('App.refreshDairyPlan()');
  await touch('touchEnd', []);
  await wait(runText + ".includes('через 1 с.')", 'повторная заявка на ведомости');
  assert.equal(await count(), 2);
  assert.equal(await widthFits(), true);
  await capture('reuse-sheet-360');
  await wait(runText + ".includes('Можно отправить новую заявку')", 'истечение подсказки');
  await js("fixture.seconds=15; document.querySelector('[data-dp-run]').focus()");
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', text: ' ', windowsVirtualKeyCode: 32 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
  assert.equal(await count(), 3, 'Space отправляет одну заявку');
  await wait(runText + ".includes('Ожидаем агента')", 'новая заявка ровно на границе');
  assert.equal(await count(), 3);
  assert.equal(await js("document.activeElement.matches('[data-dp-run]')"), true);
  assert.equal(await js("document.activeElement.getAttribute('aria-disabled')"), 'true');
  assert.deepEqual(page.errors, []);
}

async function main() {
  assert(browserPath && output, 'Укажите исполняемый файл Chromium и папку для снимков.');
  await fs.mkdir(output, { recursive: true });
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tmr-dp-recovery-ui-'));
  const server = http.createServer(async (req, res) => {
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(fixture); return; }
    const asset = cssAndScripts[req.url];
    if (!asset) { res.writeHead(req.url === '/favicon.ico' ? 204 : 404).end(); return; }
    try {
      res.setHeader('Content-Type', asset[1] + '; charset=utf-8');
      res.end(await fs.readFile(asset[0]));
    } catch { res.writeHead(500).end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const browser = spawn(browserPath, [
    '--headless', '--disable-gpu', '--disable-background-networking', '--disable-sync', '--disable-component-update',
    '--no-first-run', '--no-default-browser-check', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', '--user-data-dir=' + tmp,
    ...(process.env.DP_RECOVERY_UI_NO_SANDBOX === '1' ? ['--no-sandbox'] : []), 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  let page, failure;
  browser.once('error', error => { failure = error; });
  const closed = once(browser, 'close').catch(() => {});
  try {
    const port = await waitFor(async () => {
      if (failure) throw failure;
      if (browser.exitCode !== null) throw Error('Chromium завершился с кодом ' + browser.exitCode);
      const file = await fs.readFile(path.join(tmp, 'DevToolsActivePort'), 'utf8').catch(() => '');
      return Number(file.split('\n')[0]);
    }, 'локальный DevTools');
    const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
    page = await devTools(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl);
    await exercise(page, 'http://127.0.0.1:' + server.address().port);
    console.log(before ? 'Снимки до исправления готовы.' : 'Браузерная проверка DairyPlan, 1280 и 360 px: OK.');
  } catch (error) {
    if (page?.errors.length) console.error(page.errors.join('\n'));
    throw error;
  } finally {
    if (page) {
      await Promise.race([page.send('Browser.close').catch(() => {}), sleep(500)]);
      page.close();
    }
    if (browser.exitCode === null) browser.kill();
    await closed;
    server.closeAllConnections();
    server.close();
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
