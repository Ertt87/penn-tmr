'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const T = require('../static/core.js');
const create = require('../static/dairyplan.js');
const row = {date: '2030-01-17', group: 'А', heads: 5, fed: 180, dm: 50, ref: 20};

test('Открытая форма разбора выдерживает опрос без границы, новая ревизия блокирует отправку', async () => {
  const opened = {dbId: 'db', epoch: '1', rev: 4, mode: 'shadow', ok: true, fresh: false, needsReview: true,
    canManage: true, ttlSeconds: 60, observedThrough: null, lastSeen: '2030-01-17T00:00:00Z', days: []};
  let latest = opened;
  const requests = [];
  const store = {state: {dbId: 'db', epoch: '1', rev: 4, outbox: []}, invalidateDairyPlan() {},
    async api(path, body) {
      if (!body) return latest;
      requests.push({path, body});
      return {ok: true};
    }};
  const client = create(store, T, {setTimeout() {}, clearTimeout() {}});
  await client.refresh();
  const submit = () => client.admin('resolve', opened, {date: row.date, slot: 'am', action: 'accept',
    version: 2, confirmedBy: 'Зоотехник'}, {author: 'Оператор', reason: 'Сверено'}, 'synthetic');
  latest = {...opened, lastSeen: '2030-01-17T00:00:15Z'};
  await client.refresh();
  await submit();
  assert.equal(requests[0].path, '/api/dairyplan/resolve');
  assert.equal(requests[0].body.expectedRev, 4);
  latest = {...latest, rev: 5};
  await client.refresh();
  await assert.rejects(submit, /изменились/);
  assert.equal(requests.length, 1);
});

test('Каскад переименований и повторное использование имени работают без сети', async () => {
  const recs = {
    settings: {id: 'settings', kind: 'settings', data: {groups: ['А', 'Б']}},
    feed: {id: 'feed', kind: 'intake', data: {...row, milk: 18}}
  };
  const w = {
    TMR: T, crypto: require('node:crypto').webcrypto, setTimeout() {}, clearTimeout() {},
    document: {getElementById() { return null; }},
    TMRStorage: {
      LS: {get: (_, fallback) => fallback}, init() {}, persist() { return true; },
      open: async () => ({recs, outbox: [], rev: 5, epoch: '1', dbId: 'db'})
    }
  };
  w.window = w;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../static/store.js'), 'utf8'), w);
  const s = w.Store;
  await s.ready;
  assert.equal(s.renameGroup('А', 'б').ok, false);
  assert.equal(s.renameGroup('А', 'В').ok, true);
  assert.equal(s.renameGroup('В', 'Г').ok, true);
  s.ensureInList('groups', 'А');
  const keys = s.settings().groupKeys;
  assert.equal(keys.Г, 'legacy:А');
  assert.match(keys.А, /^new:/);
  assert.equal(s.getRec('feed').data.group, 'Г');
  assert.equal(s.getRec('feed').data.milk, 18);
  assert.deepEqual(Array.from(s.state.outbox), ['settings', 'feed']);
});

test('Одинаковое поголовье не заменяет проверку ведомости и охвата', async () => {
  const data = {...row};
  const rec = {id: 'feed', rev: 3, data};
  const day = {date: row.date, group: row.group, groupId: 'g1', groupBound: true, heads: 5,
    intakeId: rec.id, intakeRev: 3, complete: true, kg: 100, autoMilk: 20, source: 'dairyplan'};
  const snap = {dbId: 'db', epoch: '1', rev: 7, mode: 'live', ok: true, fresh: true, ttlSeconds: 30, days: [day]};
  const store = {state: {dbId: 'db', epoch: '1', rev: 7, outbox: []},
    invalidateDairyPlan() {}, api: async () => snap};
  const client = create(store, T, {setTimeout() {}, clearTimeout() {}});
  const apply = () => client.apply(T.intakeCalc(data), data, rec, true);
  await client.refresh();
  assert.equal(apply().fe, 1.25);
  rec.id = 'another';
  assert.equal(apply().milk, undefined);
  rec.id = 'feed';
  rec.rev = 4;
  assert.equal(apply().fe, undefined);
  rec.rev = 3;
  store.state.outbox.push('settings');
  assert.equal(apply().milk, undefined);
  store.state.outbox.length = 0;
  snap.days = [day, {...day, groupId: 'g2'}];
  await client.refresh();
  assert.equal(apply().milk, undefined);
  snap.days = [{...day, groupBound: false}];
  await client.refresh();
  assert.equal(apply().milk, undefined);
  data.milk = 18;
  assert.equal(apply().milk, 18);
  assert.equal(apply().milkSource, 'manual');
});
