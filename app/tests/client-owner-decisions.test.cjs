// Решения владельца 30.12.2026: переименование группы, резервное хранилище, размеры в настройках.
// node --test app/tests/client-owner-decisions.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const STATIC = path.join(__dirname, '..', 'static');
const src = (name) => fs.readFileSync(path.join(STATIC, name + '.js'), 'utf8');
const plain = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));
const tick = () => new Promise((resolve) => setImmediate(resolve));
const DAY = '2026-12-20';
const BACKUP = 'Память браузера не принимает записи. Неотправленные записи лежат в резервном хранилище. ' +
  'Работайте в одной вкладке и не закрывайте её, пока записи не отправятся.';
const NOT_WRITTEN = 'Не удалось записать очередь.';

function makeLocalStorage() {
  const map = new Map();
  let reject = false;
  return {
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem(k, v) {
      if (reject) throw Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' });
      map.set(k, String(v));
    },
    removeItem: (k) => { map.delete(k); },
    rejectWrites(on = true) { reject = on; }
  };
}

function makeIndexedDB() {
  let stores = null, queue = Promise.resolve();
  const idb = {
    abortWrites: false,
    open() {
      const req = { result: conn };
      setImmediate(() => {
        if (!stores) { stores = {}; req.onupgradeneeded(); }
        req.onsuccess();
      });
      return req;
    }
  };
  const conn = {
    createObjectStore(name, o) { stores[name] = { key: o.keyPath, rows: new Map() }; },
    close() {},
    transaction(names, mode) {
      const tx = { oncomplete: null, onabort: null, onerror: null, error: null };
      const ops = [], draft = {};
      const request = (fn) => {
        const r = { result: undefined, onsuccess: null };
        ops.push(() => { r.result = fn(); if (r.onsuccess) r.onsuccess({ target: r }); });
        return r;
      };
      tx.objectStore = (n) => ({
        get: (k) => request(() => plain(draft[n].get(k))),
        getAll: () => request(() => [...draft[n].values()].map(plain)),
        put: (v) => { const c = plain(v); return request(() => { draft[n].set(c[stores[n].key], c); }); },
        delete: (k) => request(() => { draft[n].delete(k); }),
        clear: () => request(() => { draft[n].clear(); })
      });
      queue = queue.then(async () => {
        await tick();
        names.forEach((n) => { draft[n] = new Map(stores[n].rows); });
        while (ops.length) { ops.shift()(); await null; }
        if (mode === 'readwrite' && idb.abortWrites) { if (tx.onabort) tx.onabort(); return; }
        if (mode === 'readwrite') names.forEach((n) => { stores[n].rows = draft[n]; });
        if (tx.oncomplete) tx.oncomplete();
      });
      return tx;
    }
  };
  return idb;
}

function makeServer(records = []) {
  const s = { version: '', rev: 0, recs: new Map(), pushed: [], down: false, backups: null };
  const put = (rec) => {
    s.rev += 1;
    s.recs.set(rec.id, Object.assign({ deleted: false, author: '', updatedAt: '2026-01-01T00:00:00.000Z' }, plain(rec), { rev: s.rev }));
    return s.rev;
  };
  records.forEach(put);
  s.handle = (url, opts) => {
    const reply = (json) => ({ ok: true, status: 200, text: async () => JSON.stringify(json) });
    const base = { version: s.version, dbId: 'db1', epoch: '1' };
    if (url.startsWith('/api/info')) return reply(base);
    if (url.startsWith('/api/backups')) return reply(s.backups);
    if (url.startsWith('/api/sync')) {
      const since = Number(url.split('since=')[1]);
      return reply(Object.assign(base, { rev: s.rev, records: [...s.recs.values()].filter((r) => r.rev > since) }));
    }
    const body = JSON.parse(opts.body);
    const saved = body.records.map((r) => { s.pushed.push(plain(r)); return { id: r.id, rev: put(r) }; });
    return reply({ dbId: 'db1', epoch: '1', rev: s.rev, saved });
  };
  return s;
}

function makeNode() {
  const classes = new Set();
  return {
    value: '', textContent: '', innerHTML: '', title: '', hidden: false, disabled: false, open: false, dataset: {},
    classList: {
      add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c),
      toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); }
    },
    contains: () => true, addEventListener() {}, closest() { return null; }
  };
}

async function openTab({ server = makeServer(), ls = makeLocalStorage(), idb = makeIndexedDB(), settingsScreen = false } = {}) {
  const net = { down: false };
  const toasts = [], nodes = new Map(), editButtons = [];
  const node = (key) => { if (!nodes.has(key)) nodes.set(key, makeNode()); return nodes.get(key); };
  const toastNode = { set textContent(v) { toasts.push(String(v)); }, classList: { add() {}, remove() {} } };
  const win = {
    localStorage: ls, indexedDB: idb, navigator: {}, console, AbortController, Blob: class {},
    location: { hash: '#/settings', reload() {} }, confirm: () => true,
    document: { getElementById: (id) => (id === 'toast' ? toastNode : node('#' + id)), createElement: makeNode },
    setTimeout: () => 1, clearTimeout() {},
    fetch: async (url, opts) => { if (net.down) throw new TypeError('Failed to fetch'); return server.handle(url, opts); }
  };
  win.window = win;
  vm.createContext(win);
  ['core', 'storage', 'store'].forEach((n) => vm.runInContext(src(n), win, { filename: n + '.js' }));
  server.version = win.Store.NEED_SERVER;
  await win.Store.ready;
  await win.Store.flushStorage();
  const view = node('view');
  if (settingsScreen) {
    win.UI = {
      $: (sel) => node(sel),
      $$: (sel) => {
        if (sel !== '[data-editgrp]') return [];
        editButtons.length = 0;
        for (const m of view.innerHTML.matchAll(/data-editgrp="(\d+)"/g)) {
          editButtons.push(Object.assign(makeNode(), { dataset: { editgrp: m[1] } }));
        }
        return editButtons;
      },
      esc: (s) => String(s == null ? '' : s),
      num: (v) => (v === '' || v == null ? null : Number(v)),
      show: (v) => (v == null ? '' : String(v)),
      todayIso: () => '2026-12-30',
      options: () => ''
    };
    const fmtBytes = (n) => n + ' Б';
    win.Views = {
      _: { getView: () => view, onReset() {}, renderExcelConfigurator() {}, fmtBytes, yearOptionsHtml: () => '' },
      dairyplan: { settings() {}, paintAround(box, html) { box.innerHTML = html; } }
    };
    win.App = { renderSeq: () => 1, updateBadges() {} };
    vm.runInContext(src('views-settings'), win, { filename: 'views-settings.js' });
  }
  const badge = () => ({ text: node('#sync-text').textContent, title: node('#sync').title });
  return { S: win.Store, T: win.TMR, win, net, toasts, node, view, editButtons, badge, server, ls, idb };
}

async function settle(S) {
  for (let i = 0; i < 3; i++) { await S.flushStorage(); await tick(); }
}

/* ============ 1. Переименование группы и смена типа не переписывают стадию ============ */

const farm = () => [
  { id: 'settings', kind: 'settings', data: { groups: ['Гр 1'], groupTypes: { 'Гр 1': 'lact' } } },
  { id: 'i1', kind: 'intake', data: { date: DAY, group: 'Гр 1', stage: 'lact', heads: 50, fed: 2000, dm: 50, ref: 60 } },
  { id: 'w1', kind: 'walk', data: { date: DAY, group: 'Гр 1', stage: 'lact', chewing: 60, resting: 40 } },
  { id: 'm1', kind: 'manure', data: { date: DAY, group: 'Гр 1', w: [10, 20, 70] } }
];

async function farmTab() {
  const tab = await openTab({ server: makeServer(farm()) });
  await tab.S.sync();
  await settle(tab.S);
  tab.net.down = true;
  return tab;
}

const calcStages = ({ S, T }, group) => {
  const st = S.settings();
  return [S.intakeCalcOf(S.getRec('i1')).stage, T.walkCalc(S.getRec('w1').data, st).stage,
    T.manureCalc(S.getRec('m1').data, st).stage, st.groupTypes[group]];
};

test('переименование со сменой типа меняет в записях только название, стадия прежняя', async () => {
  const tab = await farmTab();
  const result = tab.S.renameGroup('Гр 1', 'Гр 2', 'fresh');
  assert.equal(result.ok, true);
  assert.equal(result.moved, 3);
  assert.deepEqual(plain(tab.S.state.outbox).sort(), ['i1', 'm1', 'settings', 'w1']);
  farm().slice(1).forEach((was) => {
    assert.deepEqual(plain(tab.S.getRec(was.id).data), Object.assign({}, was.data, { group: 'Гр 2' }), was.id);
  });
  assert.deepEqual(calcStages(tab, 'Гр 2'), ['fresh', 'fresh', 'fresh', 'fresh']);
  assert.deepEqual(plain(tab.S.intakeCalcOf(tab.S.getRec('i1')).refNorm), plain(tab.T.intakeRefNormFor('fresh', tab.S.settings())));
});

test('смена одного типа отправляет только настройки, а прошлые дни считаются по новому типу', async () => {
  const tab = await farmTab();
  assert.deepEqual(calcStages(tab, 'Гр 1'), ['lact', 'lact', 'lact', 'lact']);
  const result = tab.S.renameGroup('Гр 1', 'Гр 1', 'dry2');
  assert.equal(result.ok, true);
  assert.equal(result.moved, 0);
  assert.deepEqual(plain(tab.S.state.outbox), ['settings']);
  assert.equal(tab.S.getRec('i1').data.stage, 'lact');
  assert.equal(tab.S.getRec('w1').data.stage, 'lact');
  assert.deepEqual(calcStages(tab, 'Гр 1'), ['dry2', 'dry2', 'dry2', 'dry2']);

  tab.net.down = false;
  await tab.S.sync();
  assert.deepEqual(tab.server.pushed.map((r) => r.id), ['settings']);
});

/* ============ 2. Предупреждение в окне переименования ============ */

test('окно правки группы предупреждает только при изменённом названии', async () => {
  const tab = await openTab({ server: makeServer(farm()), settingsScreen: true });
  await tab.S.sync();
  tab.server.backups = { dbSize: 1, backups: [] };
  tab.win.Views.setSettingsTab('farm');
  tab.win.Views.viewSettings();
  assert.ok(!tab.view.innerHTML.includes('id="ge-warn"'), 'без правки группы предупреждения нет');
  tab.editButtons[0].onclick();

  const warn = tab.view.innerHTML.match(/<div class="warn-inline" id="ge-warn"[^>]*>([^<]*)<\/div>/);
  assert.ok(warn, 'предупреждение есть в разметке окна');
  assert.match(warn[0], / hidden /, 'при неизменном названии оно скрыто');
  assert.equal(warn[1], 'Записи, присланные под прежним названием, сервер не переименует. Если устройство без связи внесёт ' +
    'запись по старому списку групп, после отправки она останется отдельной строкой под прежним названием. ' +
    'Сначала дождитесь, пока все устройства отправят записи.');

  const input = tab.node('#ge-name'), box = tab.node('#ge-warn');
  for (const [typed, hidden] of [['Гр 1', true], ['Гр 2', false], [' Гр 1 ', true], ['гр 1', false], ['', true]]) {
    input.value = typed;
    input.oninput();
    assert.equal(box.hidden, hidden, JSON.stringify(typed));
  }
});

/* ============ 3. Неотправленные правки только в резервном хранилище ============ */

const walk = (id) => ({ id, kind: 'walk', data: { date: DAY, group: 'Гр 1', chewing: 60, resting: 40 } });

async function offlineTab(options) {
  const tab = await openTab(options);
  await tab.S.sync();
  await settle(tab.S);
  tab.net.down = true;
  return tab;
}

test('localStorage отклоняет запись, IndexedDB принимает: сообщение одно, пояснение у значка есть, после отправки его нет', async () => {
  const tab = await offlineTab();
  tab.ls.rejectWrites();
  tab.S.save(walk('a'));
  await settle(tab.S);
  assert.equal(tab.toasts.filter((t) => t === BACKUP).length, 1);
  assert.equal(tab.toasts[tab.toasts.length - 1], BACKUP);
  assert.equal(tab.badge().text, 'Не закрывайте вкладку · 1');
  assert.equal(tab.badge().title, BACKUP);

  const before = tab.toasts.length;
  tab.S.save(walk('b'));
  await settle(tab.S);
  await tab.S.sync();
  await settle(tab.S);
  assert.deepEqual(tab.toasts.slice(before), [], 'повторных сообщений, в том числе о незаписанной очереди, нет');
  assert.equal(tab.badge().text, 'Не закрывайте вкладку · 2');
  assert.equal(tab.badge().title, BACKUP + ' Сейчас нет связи с компьютером фермы.');

  tab.net.down = false;
  await tab.S.sync();
  await settle(tab.S);
  assert.deepEqual(plain(tab.S.state.outbox), []);
  assert.equal(tab.badge().text, 'Сохранено');
  assert.ok(!tab.badge().title.includes('резервном'));

  tab.net.down = true;
  tab.S.save(walk('c'));
  await settle(tab.S);
  assert.equal(tab.toasts.filter((t) => t === BACKUP).length, 1, 'после отправки сообщение не повторяется');
  assert.equal(tab.badge().text, 'Не закрывайте вкладку · 1', 'пояснение вернулось вместе с состоянием');
});

test('localStorage снова принимает запись: при следующей синхронизации без связи пояснение исчезает', async () => {
  const tab = await offlineTab();
  tab.ls.rejectWrites();
  tab.S.save(walk('a'));
  await settle(tab.S);
  tab.ls.rejectWrites(false);
  await tab.S.sync();
  await settle(tab.S);
  assert.ok(tab.ls.getItem('tmr.p.a'), 'правка переложена в localStorage');
  assert.equal(tab.badge().text, 'Нет связи · ждут 1');
  assert.ok(!tab.badge().title.includes('резервном'));

  tab.ls.rejectWrites();
  tab.S.save(walk('b'));
  await settle(tab.S);
  assert.equal(tab.toasts.filter((t) => t === BACKUP).length, 2, 'новый отказ после восстановления — новое сообщение');
});

test('вкладка, открытая с правкой только в резервном хранилище, сообщает об этом сразу', async () => {
  const first = await offlineTab();
  first.ls.rejectWrites();
  first.S.save(walk('a'));
  await settle(first.S);
  const second = await openTab({ ls: first.ls, idb: first.idb, server: first.server });
  await settle(second.S);
  assert.deepEqual(plain(second.S.state.outbox), ['a']);
  assert.equal(second.toasts.filter((t) => t === BACKUP).length, 1);
});

test('при работающем localStorage сообщения нет', async () => {
  const tab = await offlineTab();
  tab.S.save(walk('a'));
  await settle(tab.S);
  await tab.S.sync();
  await settle(tab.S);
  assert.deepEqual(tab.toasts, []);
  assert.equal(tab.badge().text, 'Нет связи · ждут 1');
});

test('отказ обоих хранилищ — прежнее сообщение о незаписанной очереди', async () => {
  const tab = await offlineTab();
  tab.ls.rejectWrites();
  tab.idb.abortWrites = true;
  tab.S.save(walk('a'));
  await settle(tab.S);
  assert.ok(tab.toasts.some((t) => t.startsWith(NOT_WRITTEN)));
  assert.ok(!tab.toasts.includes(BACKUP));
  assert.equal(tab.badge().text, 'Очередь не записана');
});

test('резервное хранилище отказало после сообщения о нём — появляется сообщение о незаписанной очереди', async () => {
  const tab = await offlineTab();
  tab.ls.rejectWrites();
  tab.S.save(walk('a'));
  await settle(tab.S);
  tab.idb.abortWrites = true;
  tab.S.save(walk('b'));
  await settle(tab.S);
  assert.ok(tab.toasts[tab.toasts.length - 1].startsWith(NOT_WRITTEN));
  assert.equal(tab.badge().text, 'Очередь не записана');
});

/* ============ 4. Размеры в настройках ============ */

async function backupsPanel(info) {
  const tab = await openTab({ settingsScreen: true });
  await tab.S.sync();
  tab.server.backups = info;
  tab.win.Views.setSettingsTab('data');
  tab.win.Views.viewSettings();
  for (let i = 0; i < 20 && !tab.node('#backups-panel').innerHTML; i++) await tick();
  return tab.node('#backups-panel').innerHTML;
}

const copies = { dbSize: 1000, backups: [{ name: 'tmr-20261220.sqlite', kind: 'daily', size: 5, mtime: '2026-12-20T10:00:00', inLocal: true }] };

test('экран настроек показывает размер базы, долю истории и размер папки копий одной строкой', async () => {
  const html = await backupsPanel(Object.assign({}, copies, { growth: { historyShare: 37.6, localBytes: 2048, localFiles: 21 } }));
  const line = html.match(/<p[^>]*id="bk-growth"[^>]*>(.*?)<\/p>/);
  assert.ok(line);
  assert.equal(line[1], 'История версий занимает 38\u00A0% данных записей. ' +
    'Локальная папка копий занимает 2048 Б, файлов в ней: 21.');
  assert.equal(html.split('1000 Б').length - 1, 1, 'размер базы на экране один раз');
  assert.ok(html.indexOf('id="bk-growth"') < html.indexOf('id="bk-list-det"'));
  const small = await backupsPanel(Object.assign({}, copies, { growth: { historyShare: 0.2, localBytes: 0, localFiles: 0 } }));
  assert.ok(small.includes('занимает меньше 1\u00A0% данных записей'));
});

test('без подсчёта экран копий работает как раньше, без строки', async () => {
  for (const extra of [{ growth: null }, {}]) {
    const html = await backupsPanel(Object.assign({}, copies, extra));
    assert.ok(!html.includes('bk-growth'));
    assert.ok(html.includes('tmr-20261220.sqlite'));
    assert.ok(html.includes('id="bk-create"'));
  }
});
