const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('../static/core.js');
const createDairyPlan = require('../static/dairyplan.js');

const date = '2030-01-17';
const row = { date, group: 'Тестовая', heads: 50, fed: 1800, dm: 50, ref: 200 };
const day = { date, group: row.group, complete: true, kg: 1000, heads: 50, source: 'dairyplan', autoMilk: 20 };
const calc = (ration, dp, confirmed = true) => T.applyMilk(T.intakeCalc(ration), ration, dp, confirmed);

test('FE использует согласованные массы, в том числе при взвешивании нескольких групп', () => {
  const first = Object.assign(calc(row, day), { row });
  assert.deepEqual(first.milkPair, [1000, 50]);
  assert.deepEqual(first.fePair, [1000, 800]);
  assert.equal(first.fe, 1.25);
  const other = { ...row, group: 'Вторая', heads: 20, fed: 1000, refdm: 25, milk: 30 };
  const stats = T.weightedIntakeStats([first, Object.assign(calc(other, null), { row: other })]);
  assert.equal(stats.feWeighted, (1000 + 600) / (800 + 450));
  assert.equal(stats.milkWeighted, 1600 / 70);
});

test('разные 40 и 50, неполный охват, черновик и отсутствие СВ не дают FE', () => {
  for (const d of [calc(row, { ...day, heads: 40, autoMilk: 25 }), calc(row, day, false),
    calc({ ...row, headsRange: [40, 50] }, day), calc({ ...row, headsPartial: true }, day),
    calc({ ...row, fedEstimated: true }, day), calc({ ...row, ref: null }, day), calc({ ...row, ref: 1800 }, day)]) {
    assert.equal(d.fe, undefined);
    assert.equal(d.fePair, null);
  }
});

test('неполные сутки дают пропуск, разрешённый ноль сохраняется, ручное поле имеет приоритет', () => {
  assert.equal(calc(row, { ...day, complete: false }).milk, undefined);
  assert.equal(calc(row, { ...day, kg: 0, autoMilk: 0 }).fe, 0);
  const ration = { ...row, milk: 31.257 };
  const m = calc(ration, { ...day, source: null, complete: false });
  assert.equal(m.milkSource, 'manual');
  assert.equal(m.milk, 31.257);
  assert.equal(m.fe, 31.257 * 50 / 800);
  assert.equal(ration.milk, 31.257);
  assert.equal(Object.hasOwn(row, 'milk'), false);
});

const snapshot = (changes = {}) => ({ ok: true, dbId: 'db1', epoch: '1', rev: 10, mode: 'live', fresh: true,
  paused: false, reason: null, ttlSeconds: 30, config: { version: 1 }, days: [day], ...changes });

function rig() {
  let time = 0, id = 0, invalidations = 0;
  const jobs = new Map(), requests = [];
  const store = { state: { dbId: 'db1', epoch: '1', rev: 10, outbox: [] },
    api(url, body, timeout, headers, onResponse) {
      return new Promise((resolve, reject) => requests.push({ url, body, headers, onResponse, resolve, reject }));
    },
    invalidateDairyPlan() { invalidations++; } };
  const client = createDairyPlan(store, T, { now: () => time,
    setTimeout(fn, delay) { jobs.set(++id, { fn, at: time + delay }); return id; },
    clearTimeout(key) { jobs.delete(key); } });
  const advance = (ms) => {
    time += ms;
    for (const [key, job] of [...jobs]) if (job.at <= time && jobs.delete(key)) job.fn();
  };
  return { store, client, requests, advance, invalidations: () => invalidations };
}

test('диапазон заменяется, запоздалый ответ и прежняя эпоха отбрасываются', async () => {
  const { client, store, requests, advance } = rig();
  const old = client.refresh();
  client.use(date);
  advance(0);
  assert.match(requests[1].url, /from=2030-01-17&to=2030-01-17$/);
  requests[1].resolve(snapshot({ days: [] }));
  requests[0].resolve(snapshot());
  await old;
  assert.equal(client.day(date, row.group), null);
  const updating = client.refresh();
  store.state.epoch = '2';
  client.synced(true);
  requests[2].resolve(snapshot());
  await updating;
  assert.equal(client.current(), null);
});

test('при отзыве, разрыве связи, просрочке и старом сервере прежний надой исчезает', async () => {
  const { client, store, requests, advance, invalidations } = rig();
  const rec = { id: 'i1', data: row };
  const value = () => client.apply(T.intakeCalc(row), row, rec, true).milk;
  let loaded = client.refresh();
  requests[0].resolve(snapshot());
  await loaded;
  assert.equal(value(), 20);
  store.state.outbox.push('i1');
  assert.equal(value(), undefined);
  store.state.outbox.length = 0;
  store.state.rev++;
  client.synced(false);
  assert.equal(value(), undefined);
  loaded = client.refresh();
  requests[1].resolve(snapshot({ rev: 11, days: [{ ...day, complete: false, source: null, autoMilk: null }] }));
  await loaded;
  assert.equal(value(), undefined);
  loaded = client.refresh();
  requests[2].resolve(snapshot({ rev: 11 }));
  await loaded;
  assert.equal(value(), 20);
  advance(30001);
  assert.equal(value(), undefined);
  assert.ok(invalidations() >= 3);
  loaded = client.refresh();
  requests.at(-1).reject(Object.assign(new Error(), { status: 404 }));
  await loaded;
  assert.equal(client.error(), 'unsupported');
  assert.equal(client.day(date, row.group), null);
});

test('ручной обмен отправляет один запрос с пустым JSON и показывает очередь до результата', async () => {
  const { client, requests } = rig();
  const loaded = client.refresh();
  requests[0].resolve(snapshot({ manualRun: null }));
  await loaded;
  const first = client.run();
  assert.equal(client.run(), first);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, '/api/dairyplan/run');
  assert.deepEqual(requests[1].body, {});
  assert.deepEqual(requests[1].headers, { 'X-DairyPlan-DbId': 'db1', 'X-DairyPlan-Epoch': '1' });
  const manualRun = { runId: 'r1', status: 'queued' };
  requests[1].resolve(snapshot({ rev: 11, runId: 'r1', manualRun }));
  await first;
  assert.equal(client.manualRun().status, 'queued');
  await client.run();
  assert.equal(requests.length, 2);
  const done = client.refresh();
  requests[2].resolve(snapshot({ rev: 12, manualRun: { ...manualRun, status: 'done', result: 'no_data' } }));
  await done;
  assert.equal(client.manualRun().result, 'no_data');
});

test('сигнал связи стареет независимо от границы и TTL рабочего снимка', async () => {
  const { client, requests, advance } = rig();
  const config = { version: 1, from: date, offset: '+07:00', dayStart: '04:00', staleSeconds: 120 };
  const body = snapshot({ config, configs: [config], fresh: false, lastSeen: '2030-01-17T00:00:00Z', observedThrough: null });
  const loaded = client.refresh();
  requests[0].onResponse(new Headers({ Date: 'Thu, 17 Jan 2030 00:01:58 GMT' }));
  requests[0].resolve(body);
  await loaded;
  assert.equal(client.contactState(), 'recent');
  assert.equal(client.current().fresh, false);
  advance(2000);
  assert.equal(client.contactState(), 'stale');
  assert.ok(client.current());
});
