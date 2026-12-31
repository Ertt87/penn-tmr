// node app/tests/compare-panel-browser.cjs (playwright-core и установленный Chrome)
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const dir = path.resolve(__dirname, '../static');
const out = process.env.BB_THREAD_STORAGE;
const origin = 'http://127.0.0.1:8765';
const errors = [];

async function fixture(browser, width, height, count, touch = false) {
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: touch, locale: 'ru-RU', serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  page.on('pageerror', e => errors.push(e.message));
  // Весь стенд в памяти. Даже для статики не требуется сервер.
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === origin && url.pathname === '/') {
      const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8').replace('<script src="app.js"></script>', '<script>window.App = {};</script>');
      return route.fulfill({ contentType: 'text/html', body: html });
    }
    if (url.origin === origin && /^\/[\w-]+\.(js|css)$/.test(url.pathname))
      return route.fulfill({ path: path.join(dir, url.pathname) });
    errors.push(url.href);
    return route.abort();
  });
  await page.goto(origin + '/#/summary');
  await page.evaluate(async count => {
    await Store.ready;
    const groups = Array.from({ length: count }, (_, i) => 'Группа ' + (i + 1));
    if (count > 20) groups[count - 1] += ' с очень длинным названием для проверки переноса';
    const data = Object.assign(TMR.defaults(), { groups, groupTypes: Object.fromEntries(groups.map(g => [g, 'lact'])) });
    Store.state.recs.settings = { id: 'settings', kind: 'settings', rev: 1, data };
    const days = {};
    for (let i = 1; i <= 21; i++) {
      const date = '2025-06-' + String(i).padStart(2, '0');
      days[date] = [15, 7, 23, 60];
      groups.forEach((group, j) => {
        const id = 'i' + i + '-' + j;
        const fed = Math.round(4100 + j * 98 + 200 * Math.sin(i * .9 + j) + 70 * Math.cos(i * j * 3));
        Store.state.recs[id] = { id, kind: 'intake', rev: 1, data: { date, group, heads: 100, fed, dm: 50, ref: 100 } };
      });
    }
    Store.state.info = { pilotReceiver: false };
    Store.api = async () => ({ place: { stationName: 'Стенд', km: 1 }, days });
    DairyPlan.use = () => {};
    document.querySelector('[data-nav=summary]').classList.add('is-on');
    Views.viewCompare();
    document.querySelector('.fade-in').classList.remove('fade-in');
  }, count);
  await page.waitForSelector('#cmp-wx-svg');
  return page;
}

const shot = (page, name) => out && page.screenshot({ animations: 'disabled', path: path.join(out, name + '.png') });
const layout = page => page.evaluate(() => {
  const rect = sel => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x, y, width, height };
  };
  return { svg: rect('#cmp-svg'), panel: rect('#cmp-card'), tip: rect('#cmp-tip'), plot: rect('#cmp-plot') };
});

const toggle = '#cmp-panel-toggle';
const settle = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
const dayX = (page, i) => page.locator('#cmp-svg line[stroke="var(--soft)"]').first().evaluate((line, i) => {
  const start = +line.getAttribute('x1'), end = +line.getAttribute('x2');
  return line.ownerSVGElement.getBoundingClientRect().x + start + (end - start) * i / 13;
}, i);
async function checkChart(page, open, n) {
  const button = page.locator(toggle);
  assert.equal(await button.getAttribute('aria-expanded'), String(open));
  assert.equal(await button.getAttribute('aria-controls'), 'cmp-card');
  assert.equal(await button.textContent(), (open ? 'Скрыть' : 'Показать') + ' группы (' + n + ')');
  assert.equal(await page.isVisible('#cmp-card'), open);
  const { svg, plot, tip } = await layout(page);
  assert.ok(Math.abs(svg.width - plot.width) < 1 && svg.height === plot.height && svg.y === plot.y);
  assert.ok(tip.y + tip.height <= svg.y || tip.y >= svg.y + svg.height);
  const { width, height } = page.viewportSize();
  assert.ok(tip.y >= 54 && tip.y + tip.height <= height - (width < 900 ? 62 : 0));
  assert.ok(await page.evaluate(() => {
    const w = document.querySelector('#cmp-plot').clientWidth;
    return document.documentElement.scrollWidth <= innerWidth &&
      ['#cmp-svg', '#cmp-wx-svg'].every(s => document.querySelector(s).viewBox.baseVal.width === w);
  }));
  const rows = page.locator('#cmp-tip .cmp-tip-rows > div:has(b)');
  assert.equal(await rows.count(), n + 1);
  assert.equal(await rows.locator('line').count(), n + 1);
  assert.match(await page.textContent('#cmp-tip'), /На улице/);
  assert.equal(await page.locator('#cmp-svg .cmp-line:not(.cmp-lbl)').count(), n + 1);
}

async function hover(page, name) {
  const { svg } = await layout(page);
  const date = () => page.textContent('#cmp-tip .cmp-tip-d');
  await page.mouse.move(svg.x + 42, svg.y + 20);
  assert.equal(await date(), '08.06.2025');
  await page.mouse.move(svg.x + svg.width - 20, svg.y + 20);
  assert.equal(await date(), '21.06.2025');
  const first = page.locator('#cmp-tip .cmp-tip-rows > div').filter({ has: page.getByText('Группа 1', { exact: true }) });
  assert.equal(await first.locator('b').textContent(), '20,4');
  assert.equal(await first.locator('line').getAttribute('stroke'), '#257de0');
  await page.mouse.move(await dayX(page, 7), svg.y + svg.height * .32);
  assert.notEqual(await date(), '21.06.2025');
  assert.equal(await date(), '15.06.2025');
  assert.deepEqual((await layout(page)).svg, svg);
  const x = await page.locator('#cmp-svg .cmp-l-cross').getAttribute('x1');
  assert.equal(await page.locator('#cmp-wx-svg .cmp-l-cross').getAttribute('x1'), x);
  await shot(page, name);
  await page.mouse.move(svg.x + svg.width - 20, svg.y + 20);
}

async function scrollChart(page, open, count) {
  const positions = () => page.evaluate(() => ['#cmp-svg', '#cmp-signs', '#cmp-strips', '#cmp-tbl'].map(s => {
    const r = document.querySelector(s).getBoundingClientRect();
    return r.height ? r.top + scrollY : null;
  }).concat(document.documentElement.scrollHeight));
  const original = await positions();
  for (const y of [150, 94, 87, 65, 94, 150]) {
    await page.evaluate(y => scrollBy(0, document.querySelector('#cmp-svg').getBoundingClientRect().top - y), y);
    await settle(page);
    assert.deepEqual(await positions(), original);
    await checkChart(page, open, count);
    const { tip, svg } = await layout(page);
    if (y === 65) assert.ok(tip.y >= svg.y + svg.height);
    if (y === 150) assert.ok(tip.y < svg.y);
  }
}

async function selectAndRead(page, open, i) {
  const { svg } = await layout(page);
  const date = () => page.textContent('#cmp-tip .cmp-tip-d');
  const chosen = (8 + i) + '.06.2025';
  const x = await dayX(page, i);
  await page.mouse.move(x, svg.y + 4);
  assert.equal(await date(), chosen);
  await page.mouse.move(5, 5);
  assert.equal(await date(), await page.textContent('#cmp-card .cmp-nav h3'));
  assert.equal(await page.getAttribute('#cmp-svg .cmp-l-cross', 'visibility'), 'hidden');
  assert.equal(await page.isVisible('#cmp-card'), open);
  // Выбираем день вдали от точек и идём к значениям через соседние дни.
  await page.mouse.click(x, svg.y + 4);
  assert.equal(await page.textContent('#cmp-card .cmp-nav h3'), chosen);
  assert.equal(await page.isVisible('#cmp-card'), open);
  if (!open) assert.match(await page.textContent('.cmp-how'), /список останется скрытым/i);
  const rows = page.locator('#cmp-tip .cmp-tip-rows');
  const r = await rows.boundingBox();
  await page.mouse.move(await dayX(page, 9), svg.y + 80);
  assert.notEqual(await date(), chosen);
  await page.mouse.move(r.x + r.width * .85, r.y + 10, { steps: 8 });
  assert.equal(await date(), chosen);
  assert.equal(await page.getAttribute('#cmp-svg .cmp-l-day', 'visibility'), 'visible');
  assert.equal(await page.locator('#cmp-tip .cmp-tip-rows > div:has(b)').count(), 31);
  await page.mouse.wheel(0, 800);
  await page.waitForFunction(() => {
    const v = document.querySelector('#cmp-tip .cmp-tip-rows');
    return v.scrollTop > 0 && v.scrollTop + v.clientHeight >= v.scrollHeight - 1;
  });
  assert.equal(await date(), chosen);
  assert.equal(await page.isVisible('#cmp-card'), open);
}

async function run(browser) {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const page = await fixture(browser, width, height, 8);
    if (width < 600) await page.evaluate(() => scrollBy(0, document.querySelector('#cmp-graph').getBoundingClientRect().top - 68));
    await settle(page);
    const before = await layout(page);
    await checkChart(page, true, 8);
    await shot(page, 'open-' + width);
    await hover(page, 'hover-' + width);
    // Проверяем в самом обработчике, до следующего кадра и до ResizeObserver.
    const now = await page.evaluate(sel => {
      document.querySelector(sel).click();
      return document.querySelector('#cmp-svg').viewBox.baseVal.width;
    }, toggle);
    const closed = await layout(page);
    assert.equal(now, Math.round(closed.plot.width));
    assert.equal(now, Math.round(before.svg.width + (width >= 1260 ? before.panel.width + 18 : 0)));
    await page.mouse.move(5, 5);
    await checkChart(page, false, 8);
    await shot(page, 'closed-' + width);
    await hover(page, 'hover-closed-' + width);
    console.log(width, { before, closed });
    await page.locator(toggle).press('Enter');
    await checkChart(page, true, 8);
    assert.equal((await layout(page)).svg.width, before.svg.width);
    await page.locator(toggle).press('Space');
    await checkChart(page, false, 8);
    await page.close();
  }

  const many = await fixture(browser, 1366, 768, 30);
  for (const open of [true, false]) {
    if (!open) await many.click(toggle);
    await scrollChart(many, open, 30);
    await selectAndRead(many, open, open ? 3 : 5);
  }
  await many.close();
  for (const [width, height] of [[1366, 600], [1366, 768], [911, 512], [844, 390]]) {
    const short = await fixture(browser, width, height, 12);
    const normal = (await layout(short)).svg.height;
    if (width >= 900) assert.equal(normal, 380);
    await short.click('[data-cmp="tall"]');
    const tall = (await layout(short)).svg.height;
    assert.ok(tall > normal);
    if (height === 768) assert.equal(tall, 646);
    await scrollChart(short, true, 12);
    await short.click(toggle);
    await scrollChart(short, false, 12);
    console.log(width, height, { normal, tall });
    await short.close();
  }

  const page = await fixture(browser, 1440, 900, 8);
  const point = await page.locator('#cmp-svg [data-key="Группа 1"] path').first().evaluate(path => {
    const { x, y } = path.getPointAtLength(0).matrixTransform(path.getScreenCTM());
    return { x, y };
  });
  await page.mouse.click(point.x, point.y);
  assert.equal(await page.locator('#cmp-card .cmp-nav h3').textContent(), '08.06.2025');
  await page.click('#cmp-day-x');
  await page.click('#cmp-period');
  await page.click('[data-calp="0"]');
  await page.click('#cmp-groups');
  await page.click('[data-cgpval="Группа 8"]');
  await page.click('#cgp-done');
  await page.selectOption('#cmp-metric', 'asfed');
  await page.click('.cmp-lbl[data-key="Группа 2"] text');
  await page.click('[data-zoom="in"]');
  const state = () => page.evaluate(() => ['#cmp-per-t', '#cmp-seen', '#cmp-grp-t'].map(s => document.querySelector(s).textContent)
    .concat(document.querySelector('#cmp-metric').value, document.querySelector('#cmp-svg').classList.contains('has-pin')));
  const selected = await state();
  assert.match(selected[0], /7\sдней/);
  assert.ok(selected[1] && selected[4]);
  await page.click(toggle);
  await page.click('[data-cmp="line"]');
  await page.click('[data-cmp="tall"]');
  await checkChart(page, false, 7);
  assert.deepEqual(await state(), selected);
  await page.click('[data-cmp="view"]');
  assert.equal(await page.locator('.cmp-mini').count(), 7);
  await page.locator('.cmp-mini svg').first().hover();
  assert.match(await page.locator('.cmp-mini small').first().textContent(), /\.06/);
  await page.click('[data-cmp="view"]');
  await checkChart(page, false, 7);
  await page.evaluate(() => { document.querySelector('#cmp-graph').style.width = '90%'; });
  await settle(page);
  await checkChart(page, false, 7);
  await page.evaluate(() => document.documentElement.requestFullscreen());
  await settle(page);
  await checkChart(page, false, 7);
  await page.evaluate(() => document.exitFullscreen());
  for (const width of [1280, 960, 320, 390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await settle(page);
    await checkChart(page, false, 7);
  }
  assert.deepEqual(await state(), selected);
  await page.locator('#cmp-svg').press('ArrowLeft');
  await page.locator('#cmp-svg').press('Enter');
  assert.ok(await page.isVisible('#cmp-day-x'));
  await page.click('#cmp-ev-new');
  await page.fill('#cev-title', 'Черновик');
  await page.click(toggle);
  await page.click(toggle);
  assert.equal(await page.inputValue('#cev-title'), 'Черновик');
  console.log('OK: click, filters, pin, zoom, tall, minis, container resize, fullscreen, 1280/960/320/390/1440, draft');
  await page.close();

  const phone = await fixture(browser, 360, 760, 26, true);
  await phone.evaluate(() => scrollBy(0, document.querySelector('#cmp-graph').getBoundingClientRect().top - 68));
  await phone.tap(toggle);
  await checkChart(phone, false, 26);
  await phone.locator('#cmp-svg').tap({ position: {x: 42, y: 20} });
  assert.equal(await phone.textContent('#cmp-tip .cmp-tip-d'), '08.06.2025');
  const rows = phone.locator('#cmp-tip .cmp-tip-rows');
  await rows.evaluate(el => { el.scrollTop = el.scrollHeight; });
  assert.ok(await rows.evaluate(el => el.scrollTop > 0 && el.scrollWidth === el.clientWidth));
  assert.match(await rows.textContent(), /проверки переноса/);
  await rows.locator('div').filter({ hasText: 'проверки переноса' }).scrollIntoViewIfNeeded();
  await shot(phone, 'many-360');
  await phone.evaluate(() => scrollBy(0, document.querySelector('#cmp-svg').getBoundingClientRect().top - 65));
  await settle(phone);
  await checkChart(phone, false, 26);
  await hover(phone, 'scrolled-360');
  await phone.tap(toggle);
  await phone.locator('#cmp-wx-svg').scrollIntoViewIfNeeded();
  await settle(phone);
  const wx = phone.locator('#cmp-wx-svg');
  const bar = await wx.boundingBox();
  const docH = () => phone.evaluate(() => document.documentElement.scrollHeight);
  const h = await docH();
  const cdp = await phone.context().newCDPSession(phone);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: bar.x + 42, y: bar.y + 10 }] });
  await settle(phone);
  assert.deepEqual(await wx.boundingBox(), bar);
  assert.equal(await docH(), h);
  assert.equal(await phone.locator('.cmp-tip').count(), 1);
  assert.equal(await phone.textContent('#cmp-tip .cmp-tip-d'), '08.06.2025');
  const { tip } = await layout(phone);
  const days = await phone.locator('#cmp-wx .cmp-days').boundingBox();
  assert.ok(tip.y >= 54 && tip.y + tip.height <= 760 - 62);
  assert.ok(tip.y + tip.height <= bar.y || tip.y >= days.y + days.height);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await settle(phone);
  assert.equal(await phone.textContent('#cmp-tip .cmp-tip-d'), '08.06.2025');
  assert.equal(await phone.locator('.cmp-tip').count(), 1);
  assert.equal(await docH(), h);
  console.log('OK: touch, 26 groups, scrolling, weather');
  await phone.close();
}

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.DP_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    headless: true, args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server']
  });
  try {
    console.log("Headless Chromium", browser.version());
    await run(browser);
    assert.deepEqual(errors, []);
    console.log("OK");
  } finally { await browser.close(); }
})().catch(e => { console.error(e, errors); process.exitCode = 1; });
