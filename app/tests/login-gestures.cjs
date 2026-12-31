'use strict';

// node login-gestures.cjs <копия 01-receiver/_internal/static> <новая папка снимков>
// Требуются playwright-core и Chrome. Все ответы, включая статику, локальные.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { chromium } = require('playwright-core');
const source = path.resolve(process.argv[2]);
const output = path.resolve(process.argv[3]);
const saved = 'Стенд', typed = 'Новый оператор';
// Фиктивный сервер отвечает той версией, которую требует проверяемая статика.
const version = /^\s*var NEED_SERVER = '(\d+\.\d+\.\d+)';/m.exec(fs.readFileSync(path.join(source, 'store.js'), 'utf8'))[1];
const cases = ['info', 'ready', 'sync', 'initial', 'confirm', 'space', 'touch', 'enter',
  'outside', 'cancel', 'escape', 'removed', 'renamed', 'database', 'epoch', 'leave',
  'field', 'draft-db', 'changed-input'];

async function check(browser, origin, mode, round) {
  const page = await browser.newPage({ hasTouch:true, viewport:{width:720, height:760}, locale:'ru-RU' });
  page.setDefaultTimeout(8000);
  const log = [], errors = [], file = path.join(output, mode + '-' + round);
  page.on('pageerror', e => errors.push(e.message));
  const initial = ['initial','enter','field','draft-db'].includes(mode);
  const fresh = initial || mode === 'confirm' || mode === 'changed-input';
  const key = mode === 'space', touch = mode === 'touch' || mode === 'cancel';
  const lateInfo = mode === 'info' || mode === 'ready';
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  let info = 0, pulls = 0, users = [saved], rev = 21, dbId = 'test', epoch = '1';
  const state = () => ({version, dbId, epoch, rev});
  try {
    await page.route('**/*', async route => {
      const url = new URL(route.request().url()), p = url.pathname;
      if (url.origin !== origin) { errors.push(url.origin); return route.abort(); }
      if (!p.startsWith('/api/')) {
        const name = p === '/' ? 'index.html' : p.slice(1);
        if (!/^[\w-]+\.(js|css|html|json)$/.test(name)) return route.fulfill({status:404});
        return route.fulfill({path:path.join(source, name)});
      }
      log.push(p + url.search);
      if (p === '/api/info') {
        const n = ++info;
        if (lateInfo && n === 1) { held.resolve(); await release.promise; }
        return route.fulfill({json:{...state(), responseNumber:n}});
      }
      if (p === '/api/sync') {
        if (++pulls === 1 && initial) { held.resolve(); await release.promise; }
        return route.fulfill({json:{...state(), records:[{id:'settings',kind:'settings',rev,data:{users}}]}});
      }
      if (p === '/api/dairyplan/days') return route.fulfill({json:{
        ...state(), ok:true, ttlSeconds:60, days:[], mode:'shadow', shadowOnly:true,
        config:{offset:'+07:00',dayStart:'00:00',sourceId:'test'}}});
      if (p === '/api/kepler/config' || p === '/api/weather') return route.fulfill({json:{configured:false}});
      errors.push(p);
      return route.fulfill({status:404});
    });
    await page.addInitScript(() => {
      window.events = [];
      for (const kind of ['pointerdown','pointerup','pointercancel','keydown','keyup','click']) {
        document.addEventListener(kind, e => {
          if (e.target === window.original) events.push({kind, trusted:e.isTrusted});
        }, true);
      }
      window.writes = [];
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function(k, v) {
        set.call(this, k, v);
        if (k === 'tmr.user') writes.push(JSON.parse(v));
      };
      window.box = el => [el.offsetLeft, el.offsetTop, el.offsetWidth, el.offsetHeight];
    });
    await page.goto(origin + '/#/settings/integrations');
    const input = page.locator('#who-new');
    await input.waitFor();
    const synced = () => page.waitForFunction(([r, v]) => Store.state.rev === r && !Store.state.busy &&
      Store.state.online && Store.state.dbId && Store.NEED_SERVER === v && Store.state.info.version === v, [rev, version]);
    if (!initial) await synced();
    if (lateInfo || initial) await Promise.race([held.promise, new Promise((_, reject) =>
      setTimeout(() => reject(Error('Нет удержанного ответа')), 8000).unref())]);
    const sendInfo = async () => {
      const seq = await page.evaluate(() => App.renderSeq());
      release.resolve();
      await page.waitForFunction(s => App.renderSeq() > s && Store.state.info.responseNumber === 1, seq);
    };
    if (mode === 'ready') await sendInfo();
    if (fresh && mode !== 'field') await input.fill(typed);
    if (mode === 'draft-db') { release.resolve(); await synced(); }
    const button = mode === 'field' ? input : page.locator(fresh ? '#who-add' : '#who-list [data-user="Стенд"]');
    const pos = await button.evaluate(el => {
      window.original = el;
      window.handler = el.onclick;
      const r = el.getBoundingClientRect();
      return {x:r.left + r.width/2, y:r.top + r.height/2, layout:box(el)};
    });
    const cdp = touch && await page.context().newCDPSession(page);
    const dispatch = type => cdp.send('Input.dispatchTouchEvent', {
      type, touchPoints:type === 'touchStart' ? [{x:pos.x,y:pos.y}] : []});
    if (key) { await button.focus(); await page.keyboard.down('Space'); }
    else if (touch) await dispatch('touchStart');
    else if (mode !== 'enter') { await page.mouse.move(pos.x,pos.y); await page.mouse.down(); }
    if (mode === 'info') await sendInfo();
    else if (initial && mode !== 'draft-db') { release.resolve(); await synced(); }
    else if (mode === 'changed-input') await input.fill('Другой оператор');
    else if (mode === 'leave') {
      await page.evaluate(() => { location.hash = '#/intake'; });
      await page.waitForFunction(() => !original.isConnected);
    } else if (!lateInfo) {
      users = ['Первый оператор', saved, 'Последний'];
      if (mode === 'removed') users = [];
      if (mode === 'renamed') users = ['Другое имя'];
      if (mode === 'database' || mode === 'draft-db') dbId = 'other';
      if (mode === 'epoch') epoch = '2';
      rev++;
      await page.evaluate(() => Store.sync());
      await synced();
      assert.deepEqual(await page.evaluate(() => Store.settings().users), users);
    }
    const during = await page.evaluate(() => ({
      connected:original.isConnected, same:handler === original.onclick,
      layout:box(original), text:document.querySelector('#who-new').value,
      user:Store.state.user, events, writes, rev:Store.state.rev, seq:App.renderSeq()
    }));
    log.push({pos,during});
    if (round === 1) await page.screenshot({path:file + '-held.png'});
    if (mode === 'outside') await page.mouse.move(5,5);
    if (mode === 'escape') await page.keyboard.press('Escape');
    if (key) await page.keyboard.up('Space');
    else if (touch) await dispatch(mode === 'cancel' ? 'touchCancel' : 'touchEnd');
    else if (mode === 'enter') await input.press('Enter');
    else await page.mouse.up();
    const record = () => page.evaluate(() => ({
      events, writes, user:Store.state.user, local:Store.LS.get('tmr.user',''),
      users:Array.from(document.querySelectorAll('#who-list [data-user]'), b => b.dataset.user)
    }));
    const result = await record();
    log.push({result});
    if (round === 1) await page.screenshot({path:file + '-result.png'});
    const invalid = ['removed','renamed','database','epoch','leave','draft-db','changed-input'].includes(mode);
    const cancelled = ['outside','cancel','escape'].includes(mode);
    assert.equal(during.user,'');
    assert.deepEqual(during.writes,[]);
    if (!invalid) {
      assert.ok(during.connected && during.same);
      assert.deepEqual(during.layout,pos.layout);
      if (fresh && mode !== 'field') assert.equal(during.text,typed);
    }
    if (invalid || cancelled) {
      assert.equal(result.user,'');
      assert.equal(result.local,'');
      assert.deepEqual(result.writes,[]);
      assert.deepEqual(result.users,users);
      if (cancelled) await button.click(); // самостоятельное новое нажатие после отмены
    } else if (mode === 'field') {
      assert.equal(result.user,'');
      assert.equal(await input.evaluate(el => el === document.activeElement),true);
      await page.keyboard.insertText(typed);
      await page.keyboard.press('Enter');
    } else if (mode !== 'enter') {
      assert.ok(result.events.every(e => e.trusted));
      assert.deepEqual(result.events.map(e => e.kind), key ? ['keydown','keyup','click'] :
        ['pointerdown','pointerup','click']);
    }
    await page.evaluate(() => App.render(true));
    const again = await record();
    log.push({again});
    const expected = invalid ? '' : fresh ? typed : saved;
    assert.equal(again.user,expected);
    assert.equal(again.local,expected);
    assert.deepEqual(again.writes,expected ? [expected] : []);
    assert.deepEqual(errors,[]);
  } finally {
    release.resolve();
    fs.writeFileSync(file + '.json', JSON.stringify({mode, round, log, errors},null,2));
    await page.close();
  }
}

async function main() {
  fs.mkdirSync(output);
  const proxy = http.createServer((req,res) => res.writeHead(403).end());
  proxy.on('connect', (req,socket) => socket.destroy());
  await new Promise(resolve => proxy.listen(0,'127.0.0.1',resolve));
  const origin = 'http://127.0.0.1:' + proxy.address().port;
  let browser;
  try {
    browser = await chromium.launch({channel:'chrome', headless:true, args:[
      '--disable-background-networking','--disable-component-update','--disable-sync','--disable-quic',
      '--proxy-server=' + origin,'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    console.log(browser.version(),source);
    for (const round of [1,2]) for (const mode of cases) {
      try { await check(browser,origin,mode,round); console.log('PASS',round,mode); }
      catch (e) { console.error('FAIL',round,mode,e); process.exitCode = 1; }
    }
  } finally {
    if (browser) await browser.close();
    proxy.close();
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
