'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const date = '2030-01-17';
const row = { date, group: 'A', heads: 50, fed: 1800, dm: 50, ref: 200 };
const record = (fed, rev) => ({ id: 'i', kind: 'intake', data: { ...row, fed }, rev });

async function openStore(fetch, clock = Date) {
  const entries = new Map();
  const window = {
    fetch, Date: clock, navigator: {}, setTimeout() {}, clearTimeout() {},
    document: { getElementById: () => null },
    localStorage: {
      get length() { return entries.size; },
      key: (i) => [...entries.keys()][i],
      getItem: (key) => entries.get(key) ?? null,
      setItem: (key, value) => entries.set(key, value),
      removeItem: (key) => entries.delete(key)
    }
  };
  window.window = window;
  vm.createContext(window);
  for (const name of ['core', 'storage', 'store']) {
    const file = path.join(__dirname, '..', 'static', name + '.js');
    vm.runInContext(readFileSync(file, 'utf8'), window, { filename: file });
  }
  await window.Store.ready;
  return window;
}

const response = (status, body) => ({
  ok: status < 400, status, text: async () => JSON.stringify(body)
});

test('R1 revoked clock and supplied batch timestamp cannot reuse an outstanding save', async () => {
  const start = Date.parse(date + 'T12:00:00.004Z');
  let now = start, rev = 1, notify, acknowledge;
  class Clock extends Date { static now() { return now; } }
  const started = new Promise((resolve) => { notify = resolve; });
  const paused = new Promise((resolve) => { acknowledge = resolve; });
  const pushes = [];
  const binding = { dbId: 'fixture', epoch: '1' };
  const { Store: store } = await openStore(async (url, options) => {
    if (url.startsWith('/api/sync?')) return response(200, { ...binding, rev, records: [] });
    assert.equal(url, '/api/push');
    const sent = JSON.parse(options.body).records[0];
    pushes.push(sent);
    rev++;
    const saved = { id: sent.id, rev };
    if (pushes.length === 1) {
      notify();
      await paused;
      saved.data = { ...sent.data, comment: 'concurrent edit' };
    }
    return response(200, { ...binding, rev, saved: [saved] });
  }, Clock);
  Object.assign(store.state, binding, { rev, info: { ...binding, version: store.NEED_SERVER } });
  store.state.recs.i = record(1800, rev);
  store.save(record(1900, rev));
  const sending = store.sync();
  await started;
  const original = pushes[0].updatedAt;
  store.saveBatch([{ ...record(1910, 1), updatedAt: original }]);
  const middle = store.getRec('i').updatedAt;
  now -= 60000;
  store.saveBatch([{ ...record(1920, 1), updatedAt: original }]);
  const last = store.getRec('i').updatedAt;
  acknowledge();
  await sending;
  assert.deepEqual([original, middle, last].map(Date.parse), [start, start + 1, start + 2]);
  assert.equal(store.getRec('i').data.fed, 1920);
  assert.deepEqual(Array.from(store.state.outbox), ['i']);
  await store.sync();
  assert.deepEqual(pushes.map((item) => [item.data.fed, item.updatedAt]), [[1900, original], [1920, last]]);
  assert.equal(pushes[1].sent[0].at, original);
  assert.equal(store.state.outbox.length, 0);
});

test('R21 restore uses the list revision and an old generation cannot post again', async () => {
  const calls = [];
  const { Store: store } = await openStore(async (url, options) => {
    calls.push([url, JSON.parse(options.body)]);
    return response(409, { error: 'fixture conflict' });
  });
  Object.assign(store.state, { dbId: 'first', epoch: '1', rev: 12, user: 'operator' });
  const snapshot = { dbId: 'first', epoch: '1', rev: 8 };
  await assert.rejects(store.restoreFromSnapshot(snapshot, { id: 'i', rev: 2 }), { status: 409, message: 'fixture conflict' });
  assert.deepEqual(calls, [['/api/restore', {
    id: 'i', rev: 2, author: 'operator', expectedDbId: 'first', expectedEpoch: '1', expectedRev: 8
  }]]);
  store.state.epoch = '2';
  await assert.rejects(store.restoreFromSnapshot(snapshot, { id: 'i' }), { status: 409 });
  assert.equal(calls.length, 1);
});

test('R7 and R15 retain manual milk and admit only confirmed dry matter per group', async () => {
  const { TMR: core } = await openStore();
  const day = { date, batches: [], incomplete: true, groups: [{ g: 'A' }] };
  const records = [
    { ...row, milk: 25 },
    { ...row, group: 'B', milk: 20 },
    { ...row, group: 'C', milk: 20, fedEstimated: true }
  ];
  const [incomplete, neighbour, estimated] = core.intakeFixed(records, [day], core.defaults(), [], date);
  assert.equal(incomplete.milk, 25);
  assert.equal(incomplete.fe, undefined);
  assert.match(incomplete.feFeedReason, /неполная/);
  assert.equal(neighbour.fe, 1.25);
  assert.equal(estimated.milk, 20);
  assert.equal(estimated.fe, undefined);
  assert.match(estimated.feFeedReason, /оценочный/);
});
