// Память браузера и синхронизация: node --test app/tests/store.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const STATIC = path.join(__dirname, '..', 'static');
const SRC = ['core.js', 'storage.js', 'store.js'].map((f) => ({ f, code: fs.readFileSync(path.join(STATIC, f), 'utf8') }));
const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));
const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));

// ---------- поддельный браузер: localStorage и IndexedDB переживают «перезагрузку» вкладки
function makeLocalStorage(limit) {
  const m = new Map();
  const size = () => [...m].reduce((n, [k, v]) => n + k.length + v.length, 0);
  return {
    limit: limit || Infinity,
    get length() { return m.size; },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem(k, v) {
      const next = size() - (m.has(k) ? k.length + m.get(k).length : 0) + k.length + String(v).length;
      if (next > this.limit) throw new Error('QuotaExceededError');
      m.set(k, String(v));
    },
    removeItem: (k) => { m.delete(k); },
    keys: () => [...m.keys()].sort()
  };
}

function makeIndexedDB() {
  let stores = null, queue = Promise.resolve();
  const conn = {
    createObjectStore(name, o) { stores[name] = { key: o.keyPath, rows: new Map() }; },
    close() {},
    transaction(names, mode) {
      const tx = { oncomplete: null, onabort: null, onerror: null, error: null };
      const ops = [], draft = {};
      const req = (fn) => { const r = { result: undefined, onsuccess: null }; ops.push(() => { r.result = fn(); if (r.onsuccess) r.onsuccess({ target: r }); }); return r; };
      tx.objectStore = (n) => ({
        get: (k) => req(() => clone(draft[n].get(k))),
        getAll: () => req(() => [...draft[n].values()].map(clone)),
        put: (v) => { const c = clone(v); return req(() => { draft[n].set(c[stores[n].key], c); }); },
        delete: (k) => req(() => { draft[n].delete(k); }),
        clear: () => req(() => { draft[n].clear(); })
      });
      queue = queue.then(async () => {
        await tick();
        names.forEach((n) => { draft[n] = new Map(stores[n].rows); });
        while (ops.length) { ops.shift()(); await null; }
        if (mode === 'readwrite') names.forEach((n) => { stores[n].rows = draft[n]; });
        if (tx.oncomplete) tx.oncomplete();
      });
      return tx;
    }
  };
  return {
    rows: () => (stores ? [...stores.recs.rows.values()] : []),
    meta: () => (stores ? stores.meta.rows.get('state') : null),
    open() {
      const r = { result: conn };
      setTimeout(() => { if (!stores) { stores = {}; r.onupgradeneeded(); } r.onsuccess(); }, 0);
      return r;
    }
  };
}

// ---------- поддельный сервер: достаточно, чтобы увидеть, что именно отправил клиент
function makeServer() {
  const s = { version: '', dbId: 'db1', epoch: '1', rev: 0, recs: new Map(), pushes: [], down: false, hang: false, onPush: null };
  s.put = (rec) => { s.rev++; s.recs.set(rec.id, Object.assign({ deleted: false, author: '', updatedAt: '2026-01-01T00:00:00.000Z' }, clone(rec), { rev: s.rev })); return s.rev; };
  s.fetch = (url, opts) => new Promise((resolve, reject) => {
    if (opts && opts.signal) opts.signal.addEventListener('abort', () => reject(new Error('aborted')));
    if (s.hang) {                                             // как открытый сокет: держит процесс, пока запрос не прервут
      const socket = setInterval(() => {}, 1000);
      if (opts && opts.signal) opts.signal.addEventListener('abort', () => clearInterval(socket));
      return;
    }
    if (s.down) { reject(new TypeError('Failed to fetch')); return; }
    const reply = (j, status) => resolve({ ok: !status, status: status || 200, text: async () => JSON.stringify(j) });
    if (url.startsWith('/api/info')) return reply({ version: s.version, dbId: s.dbId, epoch: s.epoch });
    if (url.startsWith('/api/sync')) {
      const since = Number(url.split('since=')[1]);
      return reply({ version: s.version, dbId: s.dbId, epoch: s.epoch, rev: s.rev, records: [...s.recs.values()].filter((r) => r.rev > since) });
    }
    const body = JSON.parse(opts.body);
    s.pushes.push(body.records);
    if (body.expectedDbId && body.expectedDbId !== s.dbId) return reply({ error: 'другая база' }, 409);
    const saved = body.records.map((r) => {
      const over = s.onPush && s.onPush(r);
      if (over) { const rev = s.put(Object.assign({}, r, { data: over })); return { id: r.id, rev, data: over }; }
      return { id: r.id, rev: s.put(r) };
    });
    return reply({ dbId: s.dbId, epoch: s.epoch, rev: s.rev, saved });
  });
  return s;
}

const sandboxes = [];
async function openTab(profile, server) {
  const el = { textContent: '', title: '', hidden: false, classList: { add() {}, remove() {}, toggle() {} } };
  const w = {
    localStorage: profile.ls, indexedDB: profile.idb, fetch: server.fetch, AbortController, navigator: {}, console,
    document: { getElementById: () => el }, Blob: class {},
    // Пределы ожидания запросов (от 30 с) в тестах идут в 300 раз быстрее
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms >= 30000 ? ms / 300 : ms); t.unref(); return t; }, clearTimeout
  };
  w.window = w;
  vm.createContext(w);
  SRC.forEach((s) => vm.runInContext(s.code, w, { filename: s.f }));
  sandboxes.push(w);
  server.version = w.Store.NEED_SERVER;
  await w.Store.ready;
  await w.Store.flushStorage();
  return w.Store;
}
const profileOf = (o) => ({ ls: makeLocalStorage(o && o.limit), idb: o && o.noIdb ? undefined : makeIndexedDB() });
const walk = (id, extra) => ({ id, kind: 'walk', data: Object.assign({ date: '2026-12-20', group: 'Гр 1', chewing: 60, resting: 40 }, extra) });

test('копия базы переезжает из localStorage в IndexedDB вместе с очередью', async () => {
  const p = profileOf(), srv = makeServer();
  srv.down = true;
  const recs = { a: Object.assign(walk('a'), { rev: 4, updatedAt: '1' }), b: Object.assign(walk('b'), { updatedAt: '2' }) };
  p.ls.setItem('tmr.recs', JSON.stringify(recs));
  p.ls.setItem('tmr.outbox', '["b"]');
  p.ls.setItem('tmr.rev', '4');
  p.ls.setItem('tmr.dbId', '"db1"');
  p.ls.setItem('tmr.epoch', '"1"');
  const S = await openTab(p, srv);
  assert.deepStrictEqual(clone(S.state.outbox), ['b']);
  assert.strictEqual(S.state.rev, 4);
  assert.strictEqual(p.idb.rows().length, 2);
  assert.deepStrictEqual(clone(p.idb.meta()), { k: 'state', rev: 4, dbId: 'db1', epoch: '1' });
  assert.deepStrictEqual(p.ls.keys(), ['tmr.dbId', 'tmr.epoch', 'tmr.p.b']);
  const again = await openTab(p, srv);
  assert.deepStrictEqual(Object.keys(again.state.recs).sort(), ['a', 'b']);
  assert.deepStrictEqual(clone(again.state.outbox), ['b']);
});

test('правка без связи переживает закрытие вкладки в ту же секунду', async () => {
  const p = profileOf(), srv = makeServer();
  srv.down = true;
  const S = await openTab(p, srv);
  S.save(walk('x'));
  assert.ok(p.ls.getItem('tmr.p.x'), 'правка должна лечь в память сразу, не дожидаясь фоновой записи');
  const next = await openTab(p, srv);
  assert.deepStrictEqual(clone(next.state.outbox), ['x']);
  srv.down = false;
  await next.sync();
  assert.ok(srv.recs.has('x'));
  assert.strictEqual(p.ls.getItem('tmr.p.x'), null);
});

test('две вкладки без связи не затирают правки друг друга', async () => {
  const p = profileOf(), srv = makeServer();
  srv.down = true;
  const A = await openTab(p, srv), B = await openTab(p, srv);
  A.save(walk('from-a'));
  B.save(walk('from-b'));
  A.save(walk('from-a2'));
  await A.flushStorage(); await B.flushStorage();
  const C = await openTab(p, srv);
  assert.deepStrictEqual(clone(C.state.outbox).sort(), ['from-a', 'from-a2', 'from-b']);
});

test('правку закрытой вкладки отправляет открытая', async () => {
  const p = profileOf(), srv = makeServer();
  const S = await openTab(p, srv);
  p.ls.setItem('tmr.p.lost', JSON.stringify(Object.assign(walk('lost'), { updatedAt: '2026-01-01T00:00:00.000Z' })));
  await S.sync();
  assert.ok(srv.recs.has('lost'));
  assert.strictEqual(p.ls.getItem('tmr.p.lost'), null);
});

test('переполненный localStorage не теряет правку: её хранит IndexedDB', async () => {
  const p = profileOf({ limit: 200 }), srv = makeServer();
  srv.down = true;
  const S = await openTab(p, srv);
  S.save(walk('big', { comment: 'я'.repeat(500) }));
  await S.flushStorage();
  assert.strictEqual(p.ls.getItem('tmr.p.big'), null);
  const next = await openTab(p, srv);
  assert.deepStrictEqual(clone(next.state.outbox), ['big']);
});

test('без IndexedDB работает localStorage; при переполнении уступает место копия базы, а не правка', async () => {
  const p = profileOf({ noIdb: true, limit: 3000 }), srv = makeServer();
  srv.put(walk('s1'));
  let S = await openTab(p, srv);
  await S.sync();
  S = await openTab(p, srv);
  assert.ok(S.state.recs.s1, 'копия базы читается из localStorage');
  srv.down = true;
  for (let i = 0; i < 6; i++) S.save(walk('n' + i, { comment: 'к'.repeat(150) }));
  assert.strictEqual(S.state.storageError, true);
  S = await openTab(p, srv);
  assert.strictEqual(S.state.outbox.length, 6);
  srv.down = false;
  await S.sync();
  assert.ok(S.state.recs.s1, 'копия базы скачана заново');
  assert.strictEqual(srv.recs.size, 7);
});

test('правка уходит с ревизией, с которой её начали', async () => {
  const p = profileOf(), srv = makeServer();
  const rev = srv.put(walk('w'));
  const S = await openTab(p, srv);
  await S.sync();
  const opened = S.revOf('w');
  srv.put(walk('w', { comment: 'с другого устройства' }));
  await S.sync();
  S.save(Object.assign(walk('w', { chewing: 55 }), { rev: opened }));
  await S.sync();
  assert.strictEqual(opened, rev);
  assert.strictEqual(srv.pushes[0][0].rev, rev);
  S.save(walk('w', { chewing: 50 }));
  await S.sync();
  assert.strictEqual(srv.pushes[1][0].rev, 3, 'без явной ревизии берётся последняя известная');
});

test('объединённую сервером запись клиент берёт себе и перерисовывает экран', async () => {
  const p = profileOf(), srv = makeServer();
  srv.put(walk('w'));
  const S = await openTab(p, srv);
  await S.sync();
  let redrawn = 0;
  S.setOnRemote(() => { redrawn++; });
  srv.onPush = (r) => Object.assign({}, r.data, { comment: 'чужое' });
  const mine = Object.assign(walk('w', { chewing: 55 }), { rev: 1 });
  S.save(mine);
  await S.sync();
  assert.strictEqual(S.state.recs.w.data.comment, 'чужое');
  assert.strictEqual(S.state.recs.w.data.chewing, 55);
  assert.strictEqual(S.state.recs.w.rev, 2);
  assert.strictEqual(mine.data.comment, undefined, 'объект открытой формы не меняется под руками');
  assert.strictEqual(S.state.outbox.length, 0);
  assert.ok(redrawn >= 1);
});

test('запись, изменённая во время отправки, остаётся в очереди', async () => {
  const p = profileOf(), srv = makeServer();
  const S = await openTab(p, srv);
  await S.sync();
  S.save(walk('w', { chewing: 1 }));
  const first = S.sync();
  await tick(3);
  S.save(walk('w', { chewing: 2 }));
  S.state.recs.w.updatedAt = '2030-01-01T00:00:00.000Z';
  await first;
  await S.sync();
  await tick(20);
  await S.sync();
  assert.strictEqual(srv.recs.get('w').data.chewing, 2);
  assert.strictEqual(S.state.outbox.length, 0);
});

test('отставшая вкладка не откатывает копию базы, записанную другой', async () => {
  const p = profileOf(), srv = makeServer();
  srv.put(walk('w'));
  const A = await openTab(p, srv);
  await A.sync(); await A.flushStorage();
  const B = await openTab(p, srv);
  srv.put(walk('w', { chewing: 77 }));
  await B.sync(); await B.flushStorage();
  assert.strictEqual(p.idb.meta().rev, 2);
  srv.down = true;
  A.save(walk('a-new'));
  await A.flushStorage();
  assert.strictEqual(p.idb.meta().rev, 2);
  assert.strictEqual(p.idb.rows().find((r) => r.id === 'w').r.data.chewing, 77);
  assert.strictEqual(p.idb.rows().find((r) => r.id === 'a-new').p, 1);
});

test('зависший сервер не останавливает синхронизацию навсегда', async () => {
  const p = profileOf(), srv = makeServer();
  const S = await openTab(p, srv);
  await S.sync();
  S.save(walk('w'));
  srv.hang = true;
  await S.sync();
  assert.strictEqual(S.state.busy, false);
  assert.strictEqual(S.state.online, false);
  srv.hang = false;
  await S.sync();
  assert.ok(srv.recs.has('w'));
});

test('вкладка узнаёт об обновлении сервера и перестаёт отправлять записи', async () => {
  const p = profileOf(), srv = makeServer();
  const S = await openTab(p, srv);
  await S.sync();
  srv.version = '99.0.0';
  await S.sync();
  S.save(walk('w'));
  await S.sync();
  assert.strictEqual(srv.pushes.length, 0);
  srv.version = S.NEED_SERVER;                              // страницу обновили вместе с сервером
  const next = await openTab(p, srv);
  await next.sync();
  assert.ok(srv.recs.has('w'));
});

test('другая база на сервере: правки уходят в карантин, а не в неё', async () => {
  const p = profileOf(), srv = makeServer();
  srv.put(walk('old'));
  const S = await openTab(p, srv);
  await S.sync();
  srv.down = true;
  S.save(walk('mine'));
  await S.sync();
  Object.assign(srv, { down: false, dbId: 'db2', epoch: '9', recs: new Map(), rev: 0 });
  srv.put(walk('fresh'));
  const next = await openTab(p, srv);
  await next.sync(); await next.flushStorage();
  assert.deepStrictEqual(Object.keys(next.state.recs), ['fresh']);
  assert.strictEqual(next.quarantine().records[0].id, 'mine');
  assert.ok(!srv.recs.has('mine'));
  assert.deepStrictEqual(p.idb.rows().map((r) => r.id), ['fresh']);
  assert.strictEqual(p.idb.meta().dbId, 'db2');
  assert.strictEqual(p.ls.getItem('tmr.p.mine'), null);
  next.applyQuarantine();
  await next.sync();
  assert.ok(srv.recs.has('mine'));
});

test('переименование миксера меняет и график смен с другим написанием имени', async () => {
  const p = profileOf(), srv = makeServer();
  const S = await openTab(p, srv);
  S.ensureInList('mixers', 'Миксер 1');
  S.save({ id: 'shift_2026-12-20', kind: 'shift', data: { date: '2026-12-20', crew: { 'миксер  1': 'Иван' } } });
  S.updateMixer('Миксер 1', 'Большой', 20, null);
  assert.deepStrictEqual(clone(S.state.recs['shift_2026-12-20'].data.crew), { 'Большой': 'Иван' });
});

test('после сохранения пересчитываются только затронутые разделы, и всегда верно', async () => {
  const p = profileOf(), srv = makeServer();
  const S = await openTab(p, srv);
  const intake = (id, day, fed) => ({ id, kind: 'intake', data: { date: '2026-12-' + day, group: 'Гр 1', heads: 100, fed, dm: 50, ref: 100 } });
  S.saveBatch([intake('i1', 19, 4100), intake('i2', 20, 4500), walk('w1')]);
  const calcs = S.intakeAllCalc(), before = S.intakeFor('2026-12-20', 'Гр 1');
  assert.strictEqual(before.dmi, 22);
  S.save(walk('w2', { date: '2026-12-21' }));
  assert.strictEqual(S.intakeAllCalc(), calcs, 'обход не влияет на расчёт потребления');
  assert.deepStrictEqual(clone(S.walks().map((r) => r.id)), ['w2', 'w1']);
  S.save(intake('i1', 19, 2100));
  assert.notStrictEqual(S.intakeAllCalc(), calcs);
  assert.strictEqual(S.intakeCalcOf(S.state.recs.i2).prevAvg7, 10);
  const st = S.settings();
  st.groups.push('Новая');
  S.saveSettings(st);
  assert.ok(S.settings().groups.includes('Новая'));
  const gone = S.state.recs.w1;
  gone.deleted = true;
  S.save(gone);
  assert.strictEqual(S.walks().length, 1);
  assert.strictEqual(S.allData().walks.length, 1);
  srv.put(intake('i3', 21, 5100));
  await S.sync();
  assert.strictEqual(S.intakes().length, 3, 'записи с другого устройства попадают в расчёт');
  assert.strictEqual(S.intakeFor('2026-12-21', 'Гр 1').dmi, 25);
});
