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
    if (body.client !== s.version) return reply({ error: 'обновите страницу' }, 426);
    s.pushes.push(body.records);
    if (s.reject) return reply({ error: s.reject }, 422);
    if ((body.expectedDbId && body.expectedDbId !== s.dbId) || (body.expectedEpoch && body.expectedEpoch !== s.epoch)) return reply({ error: 'другая база' }, 409);
    const saved = body.records.flatMap((r) => {
      const over = s.onPush && s.onPush(r);
      if (Array.isArray(over)) return over;                   // готовый ответ сервера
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

test('ошибка сервера 500 не называется «Нет связи», а обрыв связи называется', async () => {
  const p = profileOf(), srv = makeServer();
  const S = await openTab(p, srv);
  await S.sync();
  const ok = srv.fetch, el = sandboxes[sandboxes.length - 1].document.getElementById('sync-text');
  sandboxes[sandboxes.length - 1].fetch = async () => ({ ok: false, status: 500, text: async () => '{}' });
  await S.sync();
  assert.strictEqual(el.textContent, 'Сбой сервера');
  sandboxes[sandboxes.length - 1].fetch = ok;
  srv.down = true;
  await S.sync();
  assert.strictEqual(el.textContent, 'Нет связи');
  srv.down = false;
  await S.sync();
  assert.strictEqual(el.textContent, 'Сохранено');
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

// ---------- 2.3.5: потери правок, найденные независимой проверкой
const RESTORE = (srv, epoch) => { srv.epoch = epoch; };
const seed = async (p, srv, rec) => { srv.put(rec); const S = await openTab(p, srv); await S.sync(); await S.flushStorage(); return S; };

test('настройки уходят вместе с тем, с чего начали правку', async () => {
  const p = profileOf(), srv = makeServer();
  srv.down = true;
  const S = await openTab(p, srv);
  S.ensureInList('users', 'Новый');                         // вход с нового телефона: общих настроек он ещё не видел
  S.ensureInList('opers', 'Олег');
  srv.down = false;
  await S.sync();
  const sent = srv.pushes[0][0];
  assert.deepStrictEqual([sent.data.users, sent.data.opers], [['Новый'], ['Олег']]);
  assert.deepStrictEqual([sent.base.users, sent.base.opers], [[], []], 'начало — настройки до первой правки, а не до второй');
  assert.strictEqual(sent.rev, undefined);

  const st = S.settings();                                  // экран открыт, а настройки тем временем изменили с другого устройства
  srv.put({ id: 'settings', kind: 'settings', data: Object.assign({}, sent.data, { groups: ['Чужая'] }) });
  await S.sync();
  st.users.push('Второй');
  S.saveSettings(st);
  await S.sync();
  assert.deepStrictEqual(srv.pushes[1][0].base.groups, [], 'чужая группа не должна выглядеть удалённой');
  assert.strictEqual(S.state.recs.settings.base, undefined);
});

test('форма после слияния не откатывает чужое при повторном сохранении', async () => {
  const p = profileOf(), srv = makeServer(), S = await seed(p, srv, walk('w'));
  srv.onPush = (r) => Object.assign({}, r.data, { comment: 'чужое' });
  const form = Object.assign(walk('w', { chewing: 55 }), { rev: 1 });
  S.save(form);
  await S.sync();
  form.data.resting = 10;
  S.save(form);
  await S.sync();
  assert.deepStrictEqual(srv.pushes[1][0].base, walk('w', { chewing: 55 }).data);
  assert.strictEqual(srv.pushes[1][0].data.resting, 10);
});

test('запись, сведённую сервером с другой за те же сутки, клиент заменяет оставшейся', async () => {
  const p = profileOf(), srv = makeServer();
  srv.put(walk('live'));
  const S = await seed(p, srv, walk('dup'));
  srv.onPush = () => [{ id: 'dup', rev: 9, deleted: true }, { id: 'live', rev: 10, data: walk('live', { chewing: 11 }).data }];
  S.save(walk('dup', { chewing: 11 }));
  await S.sync();
  assert.strictEqual(S.state.recs.dup, undefined);
  assert.strictEqual(S.state.recs.live.data.chewing, 11);
  assert.strictEqual(S.state.outbox.length, 0);
});

test('вторая вкладка не отправляет копию правки, которую первая уже исправила и отправила', async () => {
  const p = profileOf(), srv = makeServer();
  srv.put(walk('w'));
  const A = await openTab(p, srv);
  await A.sync();
  srv.down = true;
  A.save(walk('w', { chewing: 1 }));
  const B = await openTab(p, srv);
  assert.deepStrictEqual(clone(B.state.outbox), ['w']);
  await tick(3);
  A.save(walk('w', { chewing: 2 }));
  srv.down = false;
  await A.sync();
  await B.sync();
  assert.deepStrictEqual(srv.pushes.flat().map((r) => r.data.chewing), [2]);
  assert.strictEqual(B.state.recs.w.data.chewing, 2);
  assert.strictEqual(B.state.outbox.length, 0);
});

test('одну запись правят в двух вкладках без связи — доходят обе правки', async () => {
  const p = profileOf(), srv = makeServer(), A = await seed(p, srv, walk('w'));
  const B = await openTab(p, srv);
  srv.down = true;
  A.save(walk('w', { chewing: 1 }));
  await tick(3);
  B.save(walk('w', { resting: 2 }));
  const C = await openTab(p, srv);                          // обе вкладки закрыты
  srv.down = false;
  await C.sync();
  const sent = srv.pushes.flat();
  assert.deepStrictEqual(sent.map((r) => [r.data.chewing, r.data.resting, r.rev]), [[1, 40, 1], [60, 2, 1]]);
  assert.ok(sent.every((r) => !('_db' in r)), 'служебные поля на сервер не уходят');
  assert.deepStrictEqual(p.ls.keys().filter((k) => /^tmr\.[pq]\./.test(k)), []);
});

test('правка прежней базы попадает в карантин, а не в новую базу', async () => {
  const p = profileOf(), srv = makeServer(), old = await seed(p, srv, walk('w'));
  srv.down = true;
  old.save(walk('lost'));
  await old.flushStorage();
  const key = p.ls.getItem('tmr.p.lost');
  Object.assign(srv, { down: false, dbId: 'db2', epoch: '7' });
  const S = await openTab(p, srv);
  await S.sync();
  S.discardQuarantine();
  p.ls.setItem('tmr.p.lost', key);                          // её дописала вкладка, которая ещё не знает о новой базе
  const next = await openTab(p, srv);
  await next.sync();
  assert.ok(!srv.recs.has('lost'));
  assert.deepStrictEqual(clone(next.quarantine().records.map((r) => r.id)), ['lost']);
  assert.strictEqual(p.ls.getItem('tmr.p.lost'), null);
});

test('после отката базы вкладка перечитывает её один раз и сохраняет дальше', async () => {
  const p = profileOf(), srv = makeServer(), S = await seed(p, srv, walk('w'));
  RESTORE(srv, '2');
  await S.sync();
  S.save(walk('after'));
  await S.sync();
  await S.sync();
  assert.ok(srv.recs.has('after'));
  assert.strictEqual(S.quarantine(), null);
  assert.strictEqual(S.state.epoch, '2');
});

test('две смены базы подряд: в карантине обе версии записи', async () => {
  const p = profileOf(), srv = makeServer(), S = await seed(p, srv, walk('w'));
  for (const [epoch, chewing] of [['2', 11], ['3', 22]]) {
    srv.down = true;
    S.save(walk('w', { chewing }));
    await S.sync();
    Object.assign(srv, { down: false, epoch });
    await S.sync();
    await tick(3);
  }
  assert.deepStrictEqual(clone(S.quarantine().records.map((r) => r.data.chewing)), [11, 22]);
  srv.pushes.length = 0;
  S.applyQuarantine();
  await S.sync();
  assert.deepStrictEqual(srv.pushes.flat().map((r) => r.data.chewing), [11, 22], 'ранняя версия остаётся в истории сервера');
  assert.strictEqual(S.quarantine(), null);
});

test('карантин переживает переполненную память браузера', async () => {
  for (const noIdb of [false, true]) {
    const p = profileOf({ noIdb }), srv = makeServer(), S = await seed(p, srv, walk('w'));
    srv.down = true;
    S.save(walk('big', { comment: 'я'.repeat(800) }));
    await S.flushStorage();
    p.ls.limit = 1500;
    Object.assign(srv, { down: false, epoch: '2' });
    await S.sync();
    assert.strictEqual(S.state.epoch, '2');
    const next = await openTab(p, srv);
    assert.deepStrictEqual(clone(next.quarantine().records.map((r) => r.id)), ['big'], noIdb ? 'localStorage' : 'IndexedDB');
    p.ls.limit = Infinity;
    next.applyQuarantine();
    await next.sync();
    await next.flushStorage();
    assert.ok(srv.recs.has('big'));
    assert.strictEqual((await openTab(p, srv)).quarantine(), null);
  }
});

test('если карантин негде хранить, правки остаются в очереди', async () => {
  const p = profileOf({ noIdb: true }), srv = makeServer(), S = await seed(p, srv, walk('w'));
  srv.down = true;
  S.save(walk('big', { comment: 'я'.repeat(800) }));
  p.ls.limit = 10;
  Object.assign(srv, { down: false, epoch: '2' });
  await S.sync();
  assert.deepStrictEqual(clone(S.state.outbox), ['big']);
  assert.ok(!srv.recs.has('big'));
  assert.match(S.state.lastPushError, /отложить неотправленные правки/);
});

test('отклонённая запись не пропадает, даже если список ошибок не помещается в память', async () => {
  const p = profileOf(), srv = makeServer(), S = await seed(p, srv, walk('w'));
  srv.reject = 'не прошла проверку';
  p.ls.limit = 400;
  S.save(walk('bad', { comment: 'я'.repeat(500) }));
  assert.strictEqual(S.state.storageError, true, 'о переполнении видно сразу');
  await S.sync();
  assert.strictEqual(S.pushErrors().length, 0);
  assert.deepStrictEqual(clone(S.state.outbox), ['bad']);
  p.ls.limit = Infinity;
  await S.sync();
  assert.strictEqual(S.pushErrors()[0].id, 'bad');
  assert.strictEqual(S.state.outbox.length, 0);
});

test('без IndexedDB при нехватке места остаются настройки и свежие записи', async () => {
  const p = profileOf({ noIdb: true, limit: 40000 }), srv = makeServer();
  srv.put({ id: 'settings', kind: 'settings', data: { groups: ['Гр 1'] } });
  for (let i = 0; i < 400; i++) srv.put(walk('r' + i, { date: '2026-' + String(1 + i % 12).padStart(2, '0') + '-10' }));
  let S = await openTab(p, srv);
  await S.sync();
  assert.strictEqual(Object.keys(S.state.recs).length, 401);
  srv.down = true;
  S = await openTab(p, srv);
  const kept = S.walks().map((r) => r.data.date);
  assert.ok(kept.length >= 15 && kept.length < 400, String(kept.length));
  assert.ok(kept[kept.length - 1] >= '2026-06', 'остались самые свежие');
  assert.deepStrictEqual(clone(S.settings().groups), ['Гр 1']);
  srv.down = false;
  await S.sync();
  assert.strictEqual(Object.keys(S.state.recs).length, 401);
});

test('правка из очереди 2.3.2 уходит с ревизией, до которой тот телефон видел базу', async () => {
  const p = profileOf(), srv = makeServer();
  srv.put(walk('w'));
  p.ls.setItem('tmr.recs', JSON.stringify({ w: Object.assign(walk('w', { chewing: 5 }), { updatedAt: '2026-01-01T00:00:00.000Z' }) }));
  p.ls.setItem('tmr.outbox', '["w"]');
  p.ls.setItem('tmr.rev', '1');
  const S = await openTab(p, srv);
  await S.sync();
  assert.strictEqual(srv.pushes[0][0].seenRev, 1);
  assert.strictEqual(S.state.recs.w.seenRev, undefined);
});

test('сервер обновили раньше страницы: записи ждут в очереди', async () => {
  const p = profileOf(), srv = makeServer(), S = await seed(p, srv, walk('w'));
  S.save(walk('n'));
  srv.version = '99.0.0';
  await S.sync();
  assert.deepStrictEqual(clone(S.state.outbox), ['n']);
  assert.strictEqual(S.state.info.version, '99.0.0');
  assert.strictEqual(S.pushErrors().length, 0);
});

test('переименование миксера помнит прежнее название', async () => {
  const p = profileOf(), srv = makeServer(), S = await openTab(p, srv);
  S.ensureInList('mixers', 'Миксер 1');
  S.save({ id: 'i', kind: 'intake', data: { date: '2026-12-20', group: 'Гр 1', mixer: 'М2, миксер 1' } });
  S.updateMixer('Миксер 1', 'Большой', 20, null);
  assert.strictEqual(S.state.recs.i.data.mixer, 'М2, Большой');
  S.updateMixer('Большой', 'Главный', 20, null);
  assert.deepStrictEqual(clone(S.settings().mixerAliases), { 'миксер 1': 'Главный', 'большой': 'Главный' });
  S.syncKeplerMixers([{ name: 'Миксер 1', payload: 7000 }]);
  assert.deepStrictEqual(clone(S.settings().mixers), ['Главный'], 'Kepler не заводит переименованный миксер заново');
  assert.strictEqual(S.settings().mixerSpecs['Главный'].maxKg, 7000);
  S.setShifts([{ date: '2026-12-20', mixer: 'Главный', oper: 'Иван' }]);
  assert.strictEqual(S.shiftOper('2026-12-20', 'Главный'), 'Иван');
  S.ensureInList('mixers', 'Миксер 1');                     // под старым названием купили другой миксер
  assert.deepStrictEqual(clone(S.settings().mixerAliases), { 'большой': 'Главный' });
});

// Сервер принимает правку, но ответ до клиента не доходит.
const loseAnswer = async (srv, S) => {
  const real = srv.fetch, w = sandboxes[sandboxes.length - 1];
  w.fetch = (url, o) => (url.startsWith('/api/push') ? real(url, o).then(() => { throw new TypeError('Failed to fetch'); }) : real(url, o));
  await S.sync();
  w.fetch = real;
};

test('карантин: в новую базу уходит вместе с тем, с чего началась правка', async () => {
  const p = profileOf(), srv = makeServer(), S = await seed(p, srv, walk('w', { chewing: 50 }));
  srv.down = true;
  S.save(walk('w', { chewing: 55 }));
  S.save(walk('w', { chewing: 58 }));
  S.save(walk('n'));
  const again = await openTab(p, srv);                      // программу закрыли и открыли
  Object.assign(srv, { down: false, epoch: '2' });
  srv.put(walk('w', { chewing: 50, resting: 99 }));
  await again.sync();
  const q = again.quarantine().records;
  assert.deepStrictEqual(clone(q.map((r) => [r.id, again.quarantineEffect(r)]).sort()), [['n', 'new'], ['w', 'merge']]);
  assert.ok(q.every((r) => !r.orig));
  srv.pushes.length = 0;
  again.applyQuarantine();
  await again.sync();
  const sent = srv.pushes.flat().find((r) => r.id === 'w');
  assert.deepStrictEqual([sent.base.chewing, sent.base.resting, sent.data.chewing], [50, 40, 58]);
  assert.strictEqual(sent.orig, undefined);
});

test('карантин: правка просева на месте тоже помнит, с чего началась', async () => {
  const p = profileOf(), srv = makeServer(), S = await seed(p, srv, walk('w', { chewing: 50 }));
  const rec = S.getRec('w');
  S.startEdit(rec);
  srv.down = true;
  rec.data.chewing = 51;
  S.save(rec);
  rec.data.chewing = 52;
  S.save(rec);
  Object.assign(srv, { down: false, epoch: '2' });
  await S.sync();
  const q = S.quarantine().records[0];
  assert.deepStrictEqual([q.base.chewing, q.data.chewing], [50, 52]);
});

test('карантин не затирает правку той же записи, сделанную уже в новой базе', async () => {
  const p = profileOf(), srv = makeServer(), S = await seed(p, srv, walk('w', { chewing: 50 }));
  srv.down = true;
  S.save(walk('w', { chewing: 55 }));
  Object.assign(srv, { down: false, epoch: '2' });
  await S.sync();
  srv.down = true;
  S.save(walk('w', { resting: 77 }));
  assert.strictEqual(S.applyQuarantine(), 1);
  assert.strictEqual(S.state.recs.w.data.resting, 77);
  srv.down = false;
  srv.pushes.length = 0;
  await S.sync();
  assert.deepStrictEqual(srv.pushes.flat().map((r) => [r.data.chewing, r.data.resting]), [[55, 40], [60, 77]]);
  assert.strictEqual(S.quarantine(), null);
});

test('ответ потерялся: следующая правка сообщает, что уже отправляли', async () => {
  for (const reopen of [false, true]) {
    const p = profileOf(), srv = makeServer();
    let S = await seed(p, srv, walk('w', { chewing: 79 }));
    S.save(walk('w', { chewing: 85 }));
    const at = S.state.recs.w.updatedAt;
    await loseAnswer(srv, S);
    if (reopen) S = await openTab(p, srv);
    await tick(2);
    S.save(walk('w', { chewing: 79 }));
    srv.pushes.length = 0;
    await S.sync();
    const sent = srv.pushes.flat()[0];
    assert.deepStrictEqual(clone(sent.sent.map((x) => [x.at, x.data.chewing])), [[at, 85]]);
    assert.strictEqual(S.state.recs.w.sent, undefined, 'после ответа список больше не нужен');
    S.save(walk('w', { chewing: 80 }));
    await S.sync();
    assert.strictEqual(srv.pushes.flat()[1].sent, undefined);
  }
});

test('неотправленных вариантов хранится не больше двенадцати, первый остаётся', async () => {
  const p = profileOf(), srv = makeServer(), S = await seed(p, srv, walk('w'));
  srv.down = true;
  for (let i = 1; i <= 20; i++) { S.save(walk('w', { chewing: i })); await S.sync(); await tick(2); }
  const list = S.state.recs.w.sent.map((x) => x.data.chewing);
  assert.strictEqual(list.length, 12);
  assert.deepStrictEqual([list[0], list[11]], [1, 19]);
});

test('о несошедшихся правках сервер предупреждает, и предупреждение не пропадает', async () => {
  const p = profileOf(), srv = makeServer(), S = await seed(p, srv, walk('w'));
  srv.onPush = (r) => [{ id: r.id, rev: srv.put(r), note: 'Гр 1: проверьте запись.' }];
  S.save(walk('w', { chewing: 1 }));
  await S.sync();
  const next = await openTab(p, srv);
  assert.deepStrictEqual(clone(next.mergeNotes().map((x) => x.text)), ['Гр 1: проверьте запись.']);
  next.clearMergeNotes();
  assert.strictEqual(next.mergeNotes().length, 0);
});

test('потребление с весом «Диагностики»: порядок записей, запоминание, новые данные пересчитывают', async () => {
  const p = profileOf(), srv = makeServer();
  srv.down = true;
  const S = await openTab(p, srv);
  const row = (day, fed) => ({ id: 'i' + day, kind: 'intake', data: { date: '2026-12-' + day, group: 'Сухостой', heads: 50, fed, ref: 15, dm: 50 } });
  // Весы выгрузки записали 600 кг из 1 500 загруженных
  const kepler = (loadKg) => ({ id: 'k11', kind: 'kepler_day', data: { date: '2026-12-11', groups: [], batches: [{
    pid: 'p1', mx: 'Миксер 1', loadKg, unlKg: 600, effUnlKg: 600, t0: '08:00', t1: '08:00',
    grps: [{ g: 'Сухостой', rawKg: 600, effKg: 600, planKg: 1500, est: false, t: '08:00' }]
  }] } });
  [row('12', 1500), row('10', 1500), row('11', 600)].forEach((r) => S.save(r));
  const ids = (list) => clone(list.map((c) => c.row.date)), day = (n) => S.intakeFixed('2026-12-20').find((c) => c.row.date === '2026-12-' + n);
  const first = S.intakeFixed('2026-12-20');
  assert.deepStrictEqual(ids(first), ids(S.intakeAllCalc()));
  assert.strictEqual(S.intakeFixed('2026-12-20'), first, 'второй раз не считаем');
  assert.notStrictEqual(S.intakeFixed('2026-12-21'), first, 'у другого дня свой расчёт');
  assert.strictEqual(day('11').fix, null);
  S.save(kepler(1500));
  assert.notStrictEqual(S.intakeFixed('2026-12-20'), first);
  assert.deepStrictEqual([day('11').fix.kind, day('11').fix.was, day('11').row.fed], ['load', 600, 1500]);
  assert.strictEqual(S.state.recs.i11.data.fed, 600, 'запись осталась прежней');
  assert.strictEqual(S.intakeAllCalc().find((c) => c.row.date === '2026-12-11').row.fed, 600, 'прежний расчёт не тронут');
  S.save(row('11', 1450));
  assert.deepStrictEqual([day('11').fix.kind, day('11').row.fed], ['manual', 1450]);
});
