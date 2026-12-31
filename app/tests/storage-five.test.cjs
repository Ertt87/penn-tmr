'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// Тот же синтетический DOM, что и в тестах FE, без запуска сценариев из того файла.
const fixture = path.join(__dirname, 'fe-2315.cjs');
const fixtureSource = fs.readFileSync(fixture, 'utf8');
const fixtureEnd = fixtureSource.indexOf('/* ---------- Извлечение показателей');
assert.ok(fixtureEnd > 0);
const fixtureModule = { exports: {} };
new Function('require', 'module', '__dirname', fixtureSource.slice(0, fixtureEnd) +
  '\nmodule.exports = { createAppEnv, makeMemoryStorage };')(require, fixtureModule, __dirname);
const { createAppEnv, makeMemoryStorage } = fixtureModule.exports;

const DAY = '2030-01-17';
const cacheKeys = new Set(['tmr.recs', 'tmr.outbox', 'tmr.rev']);
const sheetKey = 'tmr.intakeSheetDraft.bound';
const data = { date: DAY, group: 'A', heads: 50, fed: 1800, dm: 50, ref: 200 };
const clean = value => JSON.parse(JSON.stringify(value));
const offline = async () => { throw new Error('offline'); };
const reply = (value, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(value) });
const tick = () => new Promise(resolve => setImmediate(resolve));

async function seed(opts) {
  const env = await createAppEnv(opts);
  const { Store: S, TMR: T } = env.win;
  const settings = T.defaults();
  settings.groups = ['A'];
  settings.groupTypes = { A: 'lact' };
  S.state.recs.settings = { id: 'settings', kind: 'settings', data: settings, rev: 1 };
  S.state.recs.i1 = { id: 'i1', kind: 'intake', data: { ...data }, rev: 10 };
  assert.equal(S.persist(), true);
  return { ...env, S, T };
}

async function loadApp({ win, doc }) {
  for (const id of ['top-user', 'sync', 'sync-text']) {
    const el = doc.createElement('div');
    el.id = id;
    doc.body.appendChild(el);
  }
  const listeners = new Map();
  win.addEventListener = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, []);
    listeners.get(type).push(fn);
  };
  win.setInterval = () => 1;
  const source = fs.readFileSync(path.join(__dirname, '../static/app.js'), 'utf8');
  vm.runInContext(source, win, { filename: 'app.js' });
  await tick();
  return type => {
    const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    for (const listener of listeners.get(type) || []) listener(event);
    return event;
  };
}

function failWrites(ls, reject) {
  const original = ls.setItem;
  ls.setItem = function (key, value) {
    if (reject(key)) throw Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' });
    original.call(this, key, value);
  };
  return () => { ls.setItem = original; };
}

for (const mode of ['full', 'cache-only', 'healthy']) {
  test(`Ведомость офлайн, 1800 → 4200 кг: ${mode}`, async () => {
    const env = await seed({ fetch: offline });
    const { S, win, view, toasts, localStorage: ls } = env;
    const fire = await loadApp(env);
    const V = win.Views;
    V.setIntakeMode('sheet');
    V._.setWorkDate('intake', DAY);
    V.viewIntake();
    const input = view.querySelector('input[data-is-field="fed"][data-grp="A"]');
    assert.ok(input);
    input.value = '4200';
    input.oninput();
    assert.ok(ls.getItem(sheetKey));

    const restore = failWrites(ls, key => mode === 'full' || (mode === 'cache-only' && cacheKeys.has(key)));
    const saveBatch = S.saveBatch;
    let result;
    S.saveBatch = records => (result = saveBatch(records));
    view.querySelector('#is-save').click();
    assert.equal(S.state.recs.i1.data.fed, 4200);
    assert.equal(result, mode !== 'full');
    assert.equal(S.hasVolatilePending(), mode === 'full');
    assert.equal(S.state.storageError, mode !== 'healthy');
    assert.equal(Boolean(ls.getItem('tmr.p.i1')), mode !== 'full');
    assert.equal(Boolean(ls.getItem('tmr.recs')), mode === 'healthy');
    assert.equal(Boolean(ls.getItem(sheetKey)), mode === 'full');
    assert.equal(toasts.some(msg => /^Сохранено групп/.test(msg)), mode !== 'full');
    assert.equal(fire('beforeunload').defaultPrevented, mode === 'full');

    if (mode === 'full') {
      assert.equal(V.isDirty(), true);
      assert.equal(S.retryPendingStorage(), false);
      const { win: other } = await createAppEnv({ localStorage: ls, fetch: offline });
      assert.equal(other.Store.intakeDraft('sheet').rows[0].fed, 4200);
      assert.equal(other.Store.state.outbox.length, 0);
      const opId = S.state.recs.i1.opId;
      restore();
      assert.equal(S.retryPendingStorage(), true);
      assert.equal(S.state.recs.i1.opId, opId);
      view.querySelector('#is-save').click();
      assert.equal(V.isDirty(), false);
      assert.equal(S.state.recs.i1.opId, opId);
      assert.equal(fire('beforeunload').defaultPrevented, false);
      assert.equal(ls.getItem(sheetKey), null);
    }
    const { win: reopened } = await createAppEnv({ localStorage: ls, fetch: offline });
    assert.equal(reopened.Store.state.recs.i1.data.fed, 4200);
    assert.deepEqual(clean(reopened.Store.state.outbox), ['i1']);
  });
}

test('S.save и уход при чистой форме: HTTP 426 держит правку, квитанция снимает предупреждение', async () => {
  let status = 426;
  const pushes = [];
  const fetch = async (url, opts) => {
    if (url === '/api/push') {
      const body = JSON.parse(opts.body);
      pushes.push(body);
      return status === 200 ? reply({ saved: [{ id: 'i1', rev: 11 }] }) : reply({ error: 'Обновите страницу' }, status);
    }
    return reply({ dbId: 'db-test', epoch: '1', version: S.NEED_SERVER, rev: 10, records: [] });
  };
  const confirms = [];
  const env = await seed({ fetch: offline, confirm: msg => { confirms.push(msg); return false; } });
  const { S, win, localStorage: ls } = env;
  const fire = await loadApp(env);
  win.fetch = fetch;
  failWrites(ls, () => true);
  assert.equal(win.Views.isDirty(), false);
  const flush = win.Views.flushEdit;
  win.Views.flushEdit = () => {
    win.Views.flushEdit = flush;
    assert.equal(S.save({ id: 'i1', kind: 'intake', data: { ...data, fed: 4200 } }), undefined);
  };
  win.location.hash = '#/history';
  fire('hashchange');
  assert.match(confirms.at(-1), /несохранённые данные/);
  assert.equal(win.location.hash, '#/intake');
  assert.equal(fire('beforeunload').defaultPrevented, true);
  await S.sync();
  assert.equal(pushes[0].client, S.NEED_SERVER);
  assert.deepEqual(clean(S.state.outbox), ['i1']);
  assert.equal(S.hasVolatilePending(), true);
  assert.equal(fire('beforeunload').defaultPrevented, true);
  status = 200;
  await S.sync();
  assert.equal(pushes.at(-1).records[0].opId, pushes[0].records[0].opId);
  assert.equal(S.hasVolatilePending(), false);
  assert.equal(fire('beforeunload').defaultPrevented, false);
});

test('Ошибка смены поколения сохраняет прежнюю очередь и черновик при доступном removeItem', async () => {
  const env = await seed({ fetch: offline });
  const { S, win, localStorage: ls } = env;
  assert.equal(S.writeIntakeDraft('sheet', { date: DAY, rows: [{ group: 'A', fed: '4100' }] }, S.intakeBase()), true);
  assert.equal(S.saveBatch([{ id: 'i1', kind: 'intake', data: { ...data, fed: 4200 } }]), true);
  const pending = ls.getItem('tmr.p.i1');
  const draft = ls.getItem(sheetKey);
  failWrites(ls, () => true);
  win.fetch = async url => {
    assert.notEqual(url, '/api/push');
    return reply({ dbId: 'db-test', epoch: '2', version: S.NEED_SERVER, rev: 10, records: [S.state.recs.settings] });
  };
  await assert.rejects(S.resetTo('db-test', '2'), /отложить неотправленные правки/);
  assert.equal(S.state.epoch, '1');
  assert.equal(S.state.recs.i1.data.fed, 4200);
  assert.equal(ls.getItem('tmr.p.i1'), pending);
  assert.equal(ls.getItem(sheetKey), draft);
  assert.equal(S.hasVolatilePending(), false);
});

function fakeIndexedDB() {
  const tables = { recs: new Map(), meta: new Map() };
  const writes = [];
  let automatic = true;
  const conn = {
    transaction(names, mode) {
      const tasks = [];
      const request = action => {
        const result = {};
        tasks.push(() => {
          result.result = action();
          if (result.onsuccess) result.onsuccess();
        });
        return result;
      };
      const tx = { objectStore(name) {
        assert.ok(names.includes(name));
        const table = tables[name];
        return {
          get: key => request(() => table.get(key)),
          getAll: () => request(() => [...table.values()]),
          clear: () => request(() => table.clear()),
          delete: key => request(() => table.delete(key)),
          put: value => {
            const stored = clean(value);
            return request(() => table.set(stored.id || stored.k, stored));
          }
        };
      } };
      const finish = ok => {
        if (!ok) { tx.onabort(); return; }
        while (tasks.length) tasks.shift()();
        tx.oncomplete();
      };
      if (mode === 'readwrite' && !automatic) writes.push(finish);
      else queueMicrotask(() => finish(true));
      return tx;
    }
  };
  return {
    open() {
      const request = { result: conn };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
    pause() { automatic = false; },
    resume() { automatic = true; },
    finish(ok) {
      assert.ok(writes.length);
      writes.shift()(ok);
    }
  };
}

async function openIndexedTab(ls, indexedDB, fetch = offline) {
  const win = vm.createContext({
    localStorage: ls, indexedDB, fetch, Date, console, navigator: {},
    document: { getElementById: () => null }, setTimeout: () => 1, clearTimeout() {}
  });
  win.window = win;
  for (const file of ['core.js', 'storage.js', 'store.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../static', file), 'utf8'), win, { filename: file });
  }
  await win.Store.ready;
  await win.Store.flushStorage();
  return win.Store;
}

test('IndexedDB подтверждает очередь только после commit, abort и более новая правка остаются в RAM', async () => {
  const ls = makeMemoryStorage(), idb = fakeIndexedDB();
  ls.setItem('tmr.dbId', '"synthetic"');
  ls.setItem('tmr.epoch', '"1"');
  const S = await openIndexedTab(ls, idb);
  const edit = fed => [{ id: 'i1', kind: 'intake', data: { ...data, fed } }];
  assert.equal(S.saveBatch(edit(1800)), true);
  await S.flushStorage();
  assert.ok(ls.getItem('tmr.p.i1'));

  failWrites(ls, () => true);
  idb.pause();
  assert.equal(S.saveBatch(edit(4200)), false);
  assert.equal(S.hasVolatilePending(), true);
  const aborted = S.flushStorage();
  idb.finish(false);
  assert.equal(await aborted, false);
  assert.equal(S.hasVolatilePending(), true);
  assert.equal(S.retryPendingStorage(), false);
  assert.equal(S.hasVolatilePending(), true);
  idb.finish(true);
  assert.equal(S.hasVolatilePending(), false);
  assert.equal(S.retryPendingStorage(), true);

  assert.equal(S.saveBatch(edit(4300)), false);
  assert.equal(S.hasVolatilePending(), true);
  idb.finish(true);
  assert.equal(S.hasVolatilePending(), false);
  idb.resume();
  const reopened = await openIndexedTab(ls, idb, async (url, opts) => {
    if (url === '/api/push') {
      assert.equal(JSON.parse(opts.body).records[0].data.fed, 4300);
      return reply({ saved: [{ id: 'i1', rev: 1 }] });
    }
    return reply({ dbId: 'synthetic', epoch: '1', version: S.NEED_SERVER, rev: 1, records: [] });
  });
  assert.equal(reopened.state.recs.i1.data.fed, 4300);
  assert.deepEqual(clean(reopened.state.outbox), ['i1']);
  assert.equal(reopened.hasVolatilePending(), false);
  await reopened.sync();
  await reopened.flushStorage();
  assert.equal(ls.getItem('tmr.p.i1'), null);
  const confirmed = await openIndexedTab(ls, idb);
  assert.equal(confirmed.state.recs.i1.data.fed, 4300);
  assert.equal(confirmed.state.outbox.length, 0);
});

test('Старая очередь передаёт исходную rev без выдуманной привязки и принимает серверную сверку', async () => {
  const ls = makeMemoryStorage();
  ls.setItem('tmr.dbId', '"db-test"');
  ls.setItem('tmr.epoch', '"1"');
  const base = { ...data, heads: 5, milk: 30 };
  const legacy = [
    { id: 'legacy-heads', kind: 'intake', rev: 8, data: { ...base, heads: 6 } },
    { id: 'legacy-plain', kind: 'intake', rev: 9, data: { ...base, group: 'B', ref: 225 } }
  ];
  legacy.forEach(rec => ls.setItem('tmr.p.' + rec.id, JSON.stringify({
    ...rec, updatedAt: DAY + 'T00:00:00.000Z', _db: 'db-test', _ep: '1'
  })));
  const { win } = await createAppEnv({ localStorage: ls, fetch: offline });
  const S = win.Store;
  const serverRecord = {
    id: 'legacy-heads', kind: 'intake', rev: 11,
    data: { ...base, milkDp: { kg: 150, heads: 5 } }
  };
  let wire;
  win.fetch = async (url, opts) => {
    if (url === '/api/push') {
      wire = JSON.parse(opts.body);
      return reply({ saved: [
        { id: 'legacy-heads', record: serverRecord, conflict: { code: 'milk', rev: 11, fields: ['heads', 'milk', 'milkDp'] } },
        { id: 'legacy-plain', rev: 12 }
      ] });
    }
    return reply({ dbId: 'db-test', epoch: '1', version: S.NEED_SERVER, rev: 10, records: [] });
  };
  await S.sync();
  assert.equal(wire.client, S.NEED_SERVER);
  for (const prior of legacy) {
    const sent = wire.records.find(r => r.id === prior.id);
    assert.equal(sent.rev, prior.rev);
    assert.deepEqual(sent.data, prior.data);
  }
  assert.deepEqual(clean(S.state.recs['legacy-heads'].data), serverRecord.data);
  assert.equal(S.state.recs['legacy-plain'].data.ref, 225);
  assert.equal(S.state.recs['legacy-plain'].rev, 12);
  assert.equal(S.syncConflicts()[0].recId, 'legacy-heads');
  assert.equal(S.state.outbox.length, 0);
});

test('milkDp хранит точную массу в Store, при передаче и в расчёте intakeFixed', async () => {
  const env = await seed({ fetch: offline });
  const { S, T, win, localStorage: ls } = env;
  const binding = { kg: 150, heads: 7 };
  const row = { ...data, heads: binding.heads, fed: 140, ref: 10, milk: T.milkDpValue(binding.kg, binding.heads), milkDp: binding };
  assert.notEqual(row.milk * row.heads, binding.kg);
  assert.equal(S.saveBatch([{ id: 'i1', kind: 'intake', data: row }]), true);
  const { win: reopened } = await createAppEnv({ localStorage: ls, fetch: offline });
  const again = reopened.Store;
  assert.deepEqual(clean(again.state.recs.i1.data.milkDp), binding);
  assert.equal(again.settings().groupTypes.A, 'lact');
  const calc = again.intakeFixed(DAY)[0];
  assert.deepEqual(clean(calc.milkPair), [150, 7]);
  assert.ok(Math.abs(calc.fe - 150 / 65) < 1e-12);
  let wire;
  win.fetch = async (url, opts) => {
    if (url === '/api/push') {
      wire = JSON.parse(opts.body);
      return reply({ saved: [{ id: 'i1', rev: 11 }] });
    }
    return reply({ dbId: 'db-test', epoch: '1', version: S.NEED_SERVER, rev: 10, records: [] });
  };
  await S.sync();
  assert.equal(wire.client, S.NEED_SERVER);
  assert.deepEqual(wire.records[0].data, row);
  assert.ok(!('_db' in wire.records[0]) && !('_ep' in wire.records[0]));
  assert.deepEqual(clean(S.state.recs.i1.data.milkDp), binding);
  S.putServerRec({ id: 'i1', kind: 'intake', rev: 12, data: { ...row, heads: 6 } });
  const mismatch = S.intakeFixed(DAY)[0];
  assert.equal(mismatch.milkDpMismatch, true);
  assert.equal(mismatch.milkPair, null);
  assert.equal(mismatch.fe, undefined);
});

test('Store.settings и intakeFixed применяют точный вес из прежней сводки Kepler', async () => {
  const { S, T, localStorage } = await seed({ fetch: offline });
  const group = 'гр 26 телки (8-9)';
  const keplerName = 'Группа 26 телки (8-9)';
  const settings = { ...T.defaults(), groups: [group], mixers: ['M'], mixerSpecs: { M: { maxKg: 6000 } } };
  const source = { groupId: '7', keplerName };
  const raw = {
    date: DAY, tier: 'A',
    items: [{ ...source, fedKg: 1000, unloadCount: 1, bodies: 100, firstAt: '08:00', lastAt: '08:00' }],
    batches: [{
      processId: 'p1', mixerName: 'M', loadKg: 5000, rawUnloadedKg: 1000, unloadedKg: 1000, firstAt: '08:00',
      groupDeliveries: [{ ...source, rawKg: 1000, effKg: 1000, plannedKg: 5000, time: '08:00' }]
    }]
  };
  const day = T.buildKeplerDayData(raw, settings, []);
  day.groups[0].g = keplerName;
  day.batches[0].grps[0].g = keplerName;
  S.putServerRec({ id: 'settings', kind: 'settings', data: settings, rev: 1 });
  S.putServerRec({ id: 'kp_' + DAY, kind: 'kepler_day', data: day, rev: 9 });
  S.putServerRec({ id: 'i1', kind: 'intake', data: { ...data, group, heads: 100, fed: 1000, ref: 0, milk: 35 }, rev: 10 });
  const { win } = await createAppEnv({ localStorage, fetch: offline });
  assert.deepEqual(clean(win.Store.settings().groups), [group]);
  const calc = win.Store.intakeFixed(DAY)[0];
  assert.equal(calc.fix.kg, 5000);
  assert.equal(calc.dmi, 25);
  assert.equal(calc.fe, 1.4);
});
