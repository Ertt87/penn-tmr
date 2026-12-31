// Редкие потери неотправленных правок в памяти браузера: node --test app/tests/client-storage-loss-2316.test.cjs
// Тесты с пометкой todo описывают правильное поведение и пока падают: дефект воспроизведён. После исправления пометку снять.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const STATIC = path.join(__dirname, '..', 'static');
const SRC = ['core.js', 'storage.js', 'store.js'].map((f) => ({ f, code: fs.readFileSync(path.join(STATIC, f), 'utf8') }));
const plain = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));
const tick = () => new Promise((resolve) => setImmediate(resolve));
const OLD_AT = '2026-01-01T00:00:00.000Z';

// ---------- localStorage: запись можно отклонить или ограничить размером; чтение и удаление работают всегда
function makeLocalStorage() {
  const map = new Map();
  let limit = Infinity, rejectAll = false, veto = () => false;
  const removed = [];
  const size = () => [...map].reduce((n, [k, v]) => n + k.length + v.length, 0);
  return {
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem(k, v) {
      const next = size() - (map.has(k) ? k.length + map.get(k).length : 0) + k.length + String(v).length;
      if (rejectAll || veto(k, String(v)) || next > limit) throw Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' });
      map.set(k, String(v));
    },
    removeItem: (k) => { if (map.has(k)) removed.push([k, map.get(k)]); map.delete(k); },
    removed,
    rejectWrites(on = true) { rejectAll = on; },
    vetoWrites(fn) { veto = fn || (() => false); },
    capAtCurrentSize() { limit = size(); },
    keys: () => [...map.keys()].sort()
  };
}

// ---------- IndexedDB, общая для вкладок: транзакции по очереди; записывающие можно прерывать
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
      let aborted = false;
      const tx = { oncomplete: null, onabort: null, onerror: null, error: null, abort() { aborted = true; } };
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
        while (ops.length && !aborted) { ops.shift()(); await null; }
        if (aborted || (mode === 'readwrite' && idb.abortWrites)) { if (tx.onabort) tx.onabort(); return; }
        if (mode === 'readwrite') names.forEach((n) => { stores[n].rows = draft[n]; });
        if (tx.oncomplete) tx.oncomplete();
      });
      return tx;
    }
  };
  return idb;
}

// ---------- сервер: принимает всё присланное и запоминает, что именно получил
function makeServer() {
  const s = { version: '', dbId: 'db1', epoch: '1', rev: 0, recs: new Map(), received: [], reject: '' };
  s.put = (rec) => {
    s.rev += 1;
    s.recs.set(rec.id, Object.assign({ deleted: false, author: '', updatedAt: OLD_AT }, plain(rec), { rev: s.rev }));
    return s.rev;
  };
  s.handle = (url, opts) => {
    const reply = (json, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(json) });
    const base = { version: s.version, dbId: s.dbId, epoch: s.epoch };
    if (url.startsWith('/api/info')) return reply(base);
    if (url.startsWith('/api/sync')) {
      const since = Number(url.split('since=')[1]);
      return reply(Object.assign(base, { rev: s.rev, records: [...s.recs.values()].filter((r) => r.rev > since) }));
    }
    const body = JSON.parse(opts.body);
    if (s.reject) return reply({ error: s.reject }, 422);
    if ((body.expectedDbId && body.expectedDbId !== s.dbId) || (body.expectedEpoch && body.expectedEpoch !== s.epoch)) {
      return reply({ error: 'другая база' }, 409);
    }
    const saved = body.records.map((r) => { s.received.push(plain(r)); return { id: r.id, rev: s.put(r) }; });
    return reply({ dbId: s.dbId, epoch: s.epoch, rev: s.rev, saved });
  };
  return s;
}

// Фоновые таймеры выключены: отправку вызывает только сам тест. clockShift сдвигает часы вкладки вперёд.
async function openTab(profile, server, { down = false, clockShift = 0 } = {}) {
  const net = { down };
  const texts = [];
  const el = { set textContent(v) { texts.push(String(v)); }, get textContent() { return texts[texts.length - 1] || ''; },
    title: '', hidden: false, classList: { add() {}, remove() {}, toggle() {} } };
  const win = {
    localStorage: profile.ls, indexedDB: profile.idb, navigator: {}, console, AbortController, Blob: class {},
    document: { getElementById: () => el }, setTimeout: () => 1, clearTimeout() {},
    fetch: async (url, opts) => { if (net.down) throw new TypeError('Failed to fetch'); return server.handle(url, opts); }
  };
  if (clockShift) {
    win.Date = class extends Date {
      constructor(...args) { if (args.length) super(...args); else super(Date.now() + clockShift); }
      static now() { return Date.now() + clockShift; }
    };
  }
  win.window = win;
  vm.createContext(win);
  SRC.forEach((s) => vm.runInContext(s.code, win, { filename: s.f }));
  server.version = win.Store.NEED_SERVER;
  await win.Store.ready;
  await win.Store.flushStorage();
  return { S: win.Store, net, win, texts };
}

const walk = (id, extra) => ({ id, kind: 'walk', data: Object.assign({ date: '2026-12-20', group: 'Гр 1', chewing: 60, resting: 40 }, extra) });
const intake = (extra) => ({ id: 'i1', kind: 'intake', data: Object.assign({ date: '2026-12-20', group: 'A', heads: 50, fed: 1800, dm: 50, ref: 200 }, extra) });

// Всё, что пользователь ещё может получить обратно: дошло до сервера, стоит в очереди или лежит в отложенных.
function available(S, server, id) {
  const out = server.received.filter((r) => r.id === id).map((r) => r.data);
  if (S.state.outbox.includes(id) && S.state.recs[id]) out.push(S.state.recs[id].data);
  ((S.quarantine() || {}).records || []).filter((r) => r.id === id).forEach((r) => out.push(r.data));
  return plain(out);
}

/* ============ 1А. Две вкладки правят одну строку, копия только в IndexedDB ============ */

async function twoTabsSameRow({ rejectLocalStorage }) {
  const profile = { ls: makeLocalStorage(), idb: makeIndexedDB() };
  const server = makeServer();
  server.put(intake());
  const first = await openTab(profile, server);
  await first.S.sync();
  await first.S.flushStorage();
  const second = await openTab(profile, server);
  first.net.down = true;
  second.net.down = true;
  if (rejectLocalStorage) profile.ls.rejectWrites();

  const opened = first.S.revOf('i1');
  first.S.saveBatch([Object.assign(intake({ fed: 4200 }), { rev: opened })]);
  await first.S.flushStorage();
  second.S.saveBatch([Object.assign(intake({ ref: 300 }), { rev: opened })]);
  await second.S.flushStorage();

  // Обе вкладки закрыты. Новая открывается, связь возвращается.
  const reopened = await openTab(profile, server);
  await reopened.S.sync();
  await reopened.S.flushStorage();
  return available(reopened.S, server, 'i1');
}

test('1А контроль: localStorage работает — обе правки одной строки из двух вкладок доходят', async () => {
  const got = await twoTabsSameRow({ rejectLocalStorage: false });
  assert.ok(got.some((d) => d.ref === 300), 'правка второй вкладки');
  assert.ok(got.some((d) => d.fed === 4200), 'правка первой вкладки');
});

test('1А: localStorage отклоняет запись — обе правки одной строки из двух вкладок переживают закрытие',
  { todo: 'дефект: storage.js writeDb кладёт строку по одному ключу id и затирает правку другой вкладки' }, async () => {
  const got = await twoTabsSameRow({ rejectLocalStorage: true });
  assert.ok(got.some((d) => d.ref === 300), 'правка второй вкладки');
  assert.ok(got.some((d) => d.fed === 4200), 'правка первой вкладки (раздача 4200 кг) пропала');
});

/* ============ 1Б. Вкладка прежней эпохи пишет после вкладки новой эпохи ============ */

async function staleEpochTab({ rejectLocalStorage }) {
  const profile = { ls: makeLocalStorage(), idb: makeIndexedDB() };
  const server = makeServer();
  server.put(walk('base'));
  const fresh = await openTab(profile, server);
  await fresh.S.sync();
  await fresh.S.flushStorage();
  const stale = await openTab(profile, server);
  stale.net.down = true;

  // На сервере восстановили копию: эпоха 2. Первая вкладка перешла в неё, вторая об этом не знает.
  server.epoch = '2';
  await fresh.S.sync();
  await fresh.S.flushStorage();
  assert.equal(fresh.S.state.epoch, '2');
  assert.equal(stale.S.state.epoch, '1');

  fresh.net.down = true;
  if (rejectLocalStorage) profile.ls.rejectWrites();
  fresh.S.save(walk('new-epoch', { chewing: 55 }));
  await fresh.S.flushStorage();
  stale.S.save(walk('old-epoch', { chewing: 45 }));
  await stale.S.flushStorage();
  const staleWarns = stale.S.hasVolatilePending();

  // Обе вкладки закрыты. Новая открывается со связью; часы дальше минуты, чтобы она подхватила правки закрытых.
  server.received.length = 0;
  const reopened = await openTab(profile, server, { clockShift: 120000 });
  await reopened.S.sync();
  await reopened.S.sync();
  await reopened.S.flushStorage();
  return {
    fresh: available(reopened.S, server, 'new-epoch'),
    stale: available(reopened.S, server, 'old-epoch'),
    staleWarns
  };
}

test('1Б контроль: localStorage работает — правка новой эпохи не пропадает после записи старой вкладки', async () => {
  const got = await staleEpochTab({ rejectLocalStorage: false });
  assert.ok(got.fresh.some((d) => d.chewing === 55), 'правка новой эпохи');
  assert.ok(got.stale.some((d) => d.chewing === 45), 'правка старой эпохи');
});

test('1Б: localStorage отклоняет запись — вкладка прежней эпохи не стирает правку новой',
  { todo: 'дефект: storage.js writeDb при несовпадении эпохи делает recs.clear(), не проверяя, чья эпоха новее' }, async () => {
  const got = await staleEpochTab({ rejectLocalStorage: true });
  // Правку старой вкладки нельзя терять молча: либо она доступна, либо вкладка предупреждала о незаписанной очереди.
  assert.ok(got.staleWarns || got.stale.some((d) => d.chewing === 45), 'правка старой эпохи пропала без предупреждения');
  assert.ok(got.fresh.some((d) => d.chewing === 55), 'правка новой эпохи стёрта вкладкой прежней эпохи');
});

/* ============ 2. Перенос очереди старого профиля (без IndexedDB) ============ */

// Профиль прежней версии: очередь лежит только в tmr.recs и tmr.outbox, ключей tmr.p.* нет.
function legacyProfile({ withSynced = false } = {}) {
  const ls = makeLocalStorage();
  const row = Object.assign(walk('r1', { chewing: 57 }), { updatedAt: OLD_AT, author: 'Зоотехник' });
  const recs = { r1: row };
  if (withSynced) recs.r0 = Object.assign(walk('r0'), { updatedAt: OLD_AT, rev: 3 });
  ls.setItem('tmr.recs', JSON.stringify(recs));
  ls.setItem('tmr.outbox', '["r1"]');
  ls.setItem('tmr.rev', '4');
  ls.setItem('tmr.dbId', '"db1"');
  ls.setItem('tmr.epoch', '"1"');
  return { ls, idb: undefined };
}

async function reopenLegacy(restrict, options) {
  const profile = legacyProfile(options), server = makeServer();
  restrict(profile.ls);
  const first = await openTab(profile, server, { down: true });
  assert.deepEqual(plain(first.S.state.outbox), ['r1'], 'первая вкладка видит очередь');
  const left = profile.ls.keys();          // что осталось на устройстве, когда первую вкладку закрыли
  const reopened = await openTab(profile, server, { down: true });
  return { profile, left, S: reopened.S };
}

test('2 контроль: квота впритык, в копии есть отправленные записи — очередь переезжает в tmr.p.* и переживает переоткрытие', async () => {
  const { profile, S } = await reopenLegacy((ls) => ls.capAtCurrentSize(), { withSynced: true });
  assert.ok(profile.ls.getItem('tmr.p.r1'));
  assert.deepEqual(plain(S.state.outbox), ['r1']);
  assert.equal(S.state.recs.r1.data.chewing, 57);
});

async function assertLegacyQueueKept(restrict) {
  const { left, S } = await reopenLegacy(restrict);
  assert.deepEqual(plain(S.state.outbox), ['r1'],
    'неотправленная строка пропала; после первой вкладки в localStorage остались только: ' + left.join(', '));
  assert.equal(S.state.recs.r1.data.chewing, 57);
}

test('2: запись отклоняется целиком — очередь старого профиля остаётся после переоткрытия',
  () => assertLegacyQueueKept((ls) => ls.rejectWrites()));

test('2: квота впритык, в копии только очередь — она остаётся после переоткрытия',
  () => assertLegacyQueueKept((ls) => ls.capAtCurrentSize()));

/* ---------- 2: переезд не удался после удаления старых ключей ---------- */

const CACHE = ['tmr.recs', 'tmr.outbox', 'tmr.rev'];
const isPendingKey = (k) => k.startsWith('tmr.p.');
const wasRemoved = (ls, key) => ls.removed.some(([k]) => k === key);
const warned = (texts) => texts.some((t) => t.startsWith('Не удалось записать очередь'));

test('2: tmr.p.* не записался после удаления — прежние значения возвращены, очередь на месте после переоткрытия', async () => {
  const profile = legacyProfile({ withSynced: true }), server = makeServer();
  const restored = new Set();
  // После удаления старых ключей каждый из них принимает ровно одну запись (возврат), всё прочее отклоняется.
  profile.ls.vetoWrites((k) => {
    if (!wasRemoved(profile.ls, 'tmr.recs')) return isPendingKey(k);
    if (!CACHE.includes(k) || restored.has(k)) return true;
    restored.add(k);
    return false;
  });
  const first = await openTab(profile, server, { down: true });
  const [, before] = profile.ls.removed.find(([k]) => k === 'tmr.recs');
  assert.equal(profile.ls.getItem('tmr.recs'), before, 'возвращено прежнее значение');
  assert.equal(profile.ls.getItem('tmr.outbox'), '["r1"]');
  assert.equal(profile.ls.getItem('tmr.rev'), '0');
  assert.equal(profile.ls.getItem('tmr.p.r1'), null);
  assert.ok(warned(first.texts), 'предупреждение о незаписанной очереди');

  const { S } = await openTab(profile, server, { down: true });
  assert.deepEqual(plain(S.state.outbox), ['r1']);
  assert.equal(S.state.recs.r1.data.chewing, 57);
  assert.equal(S.state.recs.r1.seenRev, 4, 'ревизия, до которой видела базу прежняя версия, сохранена в строке');
});

test('2: переезд записал часть строк и занял место — записанное убрано, старые ключи возвращены', async () => {
  const profile = { ls: makeLocalStorage(), idb: undefined }, server = makeServer();
  const ids = ['a', 'b'].map((c) => c.repeat(40));
  const recs = {};
  ids.forEach((id, i) => { recs[id] = Object.assign(walk(id, { chewing: 50 + i }), { updatedAt: OLD_AT, rev: 3 }); });
  [['tmr.recs', recs], ['tmr.outbox', ids], ['tmr.rev', 4], ['tmr.dbId', 'db1'], ['tmr.epoch', '1']]
    .forEach(([k, v]) => profile.ls.setItem(k, JSON.stringify(v)));
  profile.ls.capAtCurrentSize();
  profile.ls.vetoWrites((k) => k === 'tmr.p.' + ids[1]);

  await openTab(profile, server, { down: true });
  assert.ok(wasRemoved(profile.ls, 'tmr.p.' + ids[0]), 'первая строка записывалась и убрана ради возврата');
  assert.deepEqual(Object.keys(JSON.parse(profile.ls.getItem('tmr.recs'))).sort(), ids);

  const { S } = await openTab(profile, server, { down: true });
  assert.deepEqual(plain(S.state.outbox), ids);
  assert.deepEqual(plain(ids.map((id) => S.state.recs[id].data.chewing)), [50, 51]);
});

test('2: не удался и возврат — очередь остаётся в памяти, пользователь предупреждён, после освобождения записывается', async () => {
  const profile = legacyProfile({ withSynced: true }), server = makeServer();
  profile.ls.vetoWrites((k) => isPendingKey(k) || wasRemoved(profile.ls, 'tmr.recs'));
  const { S, texts } = await openTab(profile, server, { down: true });
  assert.ok(wasRemoved(profile.ls, 'tmr.recs'), 'переезд дошёл до удаления');
  assert.equal(profile.ls.getItem('tmr.recs'), null, 'возврат не прошёл');
  assert.ok(warned(texts), 'предупреждение о незаписанной очереди');
  assert.equal(S.hasVolatilePending(), true);
  assert.equal(S.state.storageError, true);
  assert.deepEqual(plain(S.state.outbox), ['r1']);
  assert.equal(S.state.recs.r1.data.chewing, 57);
  assert.equal(S.retryPendingStorage(), false, 'пока записи не проходят, подтверждения нет');

  profile.ls.vetoWrites(null);
  assert.equal(S.retryPendingStorage(), true);
  const reopened = await openTab(profile, server, { down: true });
  assert.deepEqual(plain(reopened.S.state.outbox), ['r1']);
  assert.equal(reopened.S.state.recs.r1.data.chewing, 57);
});

test('2: IndexedDB работает, транзакция прервана — старые ключи не удалены; после успешной транзакции убраны', async () => {
  const profile = legacyProfile(), server = makeServer();
  profile.idb = makeIndexedDB();
  profile.idb.abortWrites = true;
  profile.ls.vetoWrites(isPendingKey);
  const first = await openTab(profile, server, { down: true });
  assert.deepEqual(plain(first.S.state.outbox), ['r1']);
  assert.ok(!wasRemoved(profile.ls, 'tmr.recs') && !wasRemoved(profile.ls, 'tmr.outbox'), 'удаления до конца транзакции не было');
  assert.ok(warned(first.texts));

  profile.idb.abortWrites = false;
  const second = await openTab(profile, server, { down: true });
  assert.deepEqual(plain(second.S.state.outbox), ['r1']);
  assert.equal(profile.ls.getItem('tmr.recs'), null, 'после подтверждённой транзакции прежние ключи убраны');
  const third = await openTab(profile, server, { down: true });
  assert.equal(third.S.state.recs.r1.data.chewing, 57);
});

test('2: после подтверждения в IndexedDB защита снята — новая правка той же строки не воссоздаёт старые ключи', async () => {
  const profile = legacyProfile(), server = makeServer();
  profile.idb = makeIndexedDB();
  profile.ls.vetoWrites(isPendingKey);
  const { S } = await openTab(profile, server, { down: true });
  assert.equal(profile.ls.getItem('tmr.recs'), null);
  profile.idb.abortWrites = true;
  S.save(walk('r1', { chewing: 58 }));
  await S.flushStorage();
  assert.equal(profile.ls.getItem('tmr.recs'), null);
  assert.equal(profile.ls.getItem('tmr.outbox'), null);
});

test('2: освобождение места под карантин не удаляет ключи непернесённой очереди', async () => {
  const profile = legacyProfile({ withSynced: true }), server = makeServer();
  profile.ls.vetoWrites(isPendingKey);
  const { win } = await openTab(profile, server, { down: true });
  win.TMRStorage.freeCache();
  assert.ok(JSON.parse(profile.ls.getItem('tmr.recs')).r1);
  assert.equal(profile.ls.getItem('tmr.outbox'), '["r1"]');
});

test('2: в профиле без старой очереди копия базы удаляется ради места, как раньше', async () => {
  const profile = { ls: makeLocalStorage(), idb: undefined }, server = makeServer();
  const first = await openTab(profile, server, { down: true });
  first.S.save(walk('w1'));
  const { S } = await openTab(profile, server, { down: true });
  profile.ls.removed.length = 0;
  profile.ls.vetoWrites((k) => k === 'tmr.p.w2');
  S.save(walk('w2'));
  assert.ok(wasRemoved(profile.ls, 'tmr.recs') && wasRemoved(profile.ls, 'tmr.outbox') && wasRemoved(profile.ls, 'tmr.rev'));
});

/* ============ 3. «Повторить» для отклонённой строки, когда очередь некуда записать ============ */

async function retryRejected({ breakStorage }) {
  const profile = { ls: makeLocalStorage(), idb: makeIndexedDB() };
  const server = makeServer();
  const tab = await openTab(profile, server);
  server.reject = 'проверочный отказ сервера';
  tab.S.save(walk('x', { chewing: 52 }));
  await tab.S.sync();
  await tab.S.flushStorage();
  assert.deepEqual(plain(tab.S.pushErrors().map((e) => e.id)), ['x'], 'строка в списке отклонённых');
  assert.equal(tab.S.state.outbox.length, 0);

  tab.net.down = true;
  if (breakStorage) {
    profile.ls.rejectWrites();
    profile.idb.abortWrites = true;
  }
  tab.S.retryPushError('x');
  await tab.S.flushStorage();

  // Вкладка закрыта без сети. Хранилище открывается в том же состоянии.
  const reopened = await openTab(profile, server, { down: true });
  return reopened.S;
}

test('3 контроль: запись работает — после «Повторить» строка переживает закрытие в очереди', async () => {
  const S = await retryRejected({ breakStorage: false });
  assert.deepEqual(plain(S.state.outbox), ['x']);
  assert.equal(S.state.recs.x.data.chewing, 52);
});

test('3: очередь не записалась — строка после «Повторить» остаётся в списке отклонённых', async () => {
  const S = await retryRejected({ breakStorage: true });
  assert.deepEqual(plain(S.pushErrors().map((e) => e.id)), ['x'],
    'строки нет в списке отклонённых; очередь после переоткрытия: [' + plain(S.state.outbox).join(', ') + ']');
  assert.equal(S.pushErrors()[0].record.data.chewing, 52);
});

async function rejectedTab(ids, { idb = makeIndexedDB() } = {}) {
  const profile = { ls: makeLocalStorage(), idb };
  const server = makeServer();
  const tab = await openTab(profile, server);
  server.reject = 'проверочный отказ сервера';
  ids.forEach((id) => tab.S.save(walk(id, { chewing: 52 })));
  await tab.S.sync();
  await tab.S.flushStorage();
  assert.deepEqual(plain(tab.S.pushErrors().map((e) => e.id)).sort(), ids);
  tab.net.down = true;
  const breakStorage = () => { profile.ls.rejectWrites(); if (profile.idb) profile.idb.abortWrites = true; };
  return Object.assign(tab, { profile, server, breakStorage, listed: () => plain(tab.S.pushErrors().map((e) => e.id)).sort() });
}

const FROM_SCREEN = 'В очередь отправки возвращено записей: ';      // так пишет views-settings.js сразу после повтора

for (const [name, idb] of [['с IndexedDB', makeIndexedDB], ['без IndexedDB', () => undefined]]) {
  test(`3: «Повторить всех», очередь не записалась (${name}) — строки в списке, итоговое сообщение не о возврате`, async () => {
    const tab = await rejectedTab(['x', 'y'], { idb: idb() });
    tab.breakStorage();
    const n = tab.S.retryPushErrors();
    assert.equal(n, 2);
    tab.S.toast(FROM_SCREEN + n);
    await tab.S.flushStorage();
    await tick();
    assert.deepEqual(tab.listed(), ['x', 'y']);
    assert.match(tab.texts.filter((t) => t.startsWith(FROM_SCREEN) || t.startsWith('Очередь не записана:')).pop(),
      /^Очередь не записана: отклонённые записи остаются в списке/);
    const reopened = await openTab(tab.profile, tab.server, { down: true });
    assert.deepEqual(plain(reopened.S.pushErrors().map((e) => e.id)).sort(), ['x', 'y']);
  });
}

test('3: обычное сохранение не убирает отклонённую строку, пока очередь не записана', async () => {
  const tab = await rejectedTab(['x']);
  tab.breakStorage();
  tab.S.save(walk('x', { chewing: 61 }));
  await tab.S.flushStorage();
  await tick();
  assert.deepEqual(tab.listed(), ['x']);
  assert.equal(tab.S.pushErrors()[0].record.data.chewing, 52, 'в списке остаётся отклонённая версия');
  assert.ok(!tab.texts.some((t) => t.startsWith('Очередь не записана:')), 'сообщение о повторе только для повтора');

  tab.profile.ls.rejectWrites(false);
  tab.profile.idb.abortWrites = false;
  tab.S.save(walk('x', { chewing: 62 }));
  assert.deepEqual(tab.listed(), []);
});

test('3: tmr.p.* не записался, а IndexedDB записала — строка уходит из списка после подтверждения', async () => {
  const tab = await rejectedTab(['x']);
  tab.profile.ls.vetoWrites(isPendingKey);
  tab.S.retryPushError('x');
  assert.deepEqual(tab.listed(), ['x'], 'до конца транзакции строка в списке');
  await tab.S.flushStorage();
  await tick();
  assert.deepEqual(tab.listed(), []);
  const reopened = await openTab(tab.profile, tab.server, { down: true });
  assert.deepEqual(plain(reopened.S.state.outbox), ['x']);
});

test('3: пока шла запись, сервер отклонил строку снова — новая запись списка не удаляется', async () => {
  const tab = await rejectedTab(['x']);
  tab.profile.ls.vetoWrites(isPendingKey);
  tab.S.retryPushError('x');
  const again = Object.assign(plain(tab.S.pushErrors()[0]), { at: '2030-01-01T00:00:00.000Z' });
  tab.profile.ls.setItem('tmr.pushErrors', JSON.stringify([again]));
  await tab.S.flushStorage();
  await tick();
  assert.deepEqual(plain(tab.S.pushErrors().map((e) => e.at)), ['2030-01-01T00:00:00.000Z']);
});

test('3: вариант из другой вкладки (номер в списке с #) после записанного повтора уходит из списка', async () => {
  const tab = await rejectedTab(['x']);
  const parked = Object.assign(plain(tab.S.pushErrors()[0]), { id: 'x#' + OLD_AT });
  tab.profile.ls.setItem('tmr.pushErrors', JSON.stringify([parked]));
  assert.equal(tab.S.retryPushError(parked.id), 1);
  assert.deepEqual(plain(tab.S.pushErrors()), []);
  assert.deepEqual(plain(tab.S.state.outbox), ['x']);
});
