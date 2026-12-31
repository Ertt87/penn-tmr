'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const T = require('../static/core.js');
const dairyplan = require('../static/dairyplan.js');

test('R15: диапазон журнала и карточки передаётся целиком, старый ответ не возвращает прежние сутки', async () => {
  const state = { dbId: 'demo', epoch: '2', rev: 7, outbox: [] };
  const requests = [];
  const store = {
    state, invalidateDairyPlan() {},
    api(url) { return new Promise(resolve => requests.push({ url, resolve })); },
  };
  const model = dairyplan(store, T, { now: () => 2500, setTimeout: () => 0, clearTimeout() {} });
  const snapshot = { ...state, ok: true, ttlSeconds: 60, mode: 'live', fresh: true };
  const row = { date: '2030-01-17', group: 'Тестовая', heads: 50, fed: 1800, dm: 50, ref: 200 };
  const reply = (request, more = {}) => request.resolve({
    ...snapshot, days: [{ ...row, source: 'dairyplan', complete: true, kg: 1000, autoMilk: 20, intakeId: 'demo-intake', intakeRev: 6 }], ...more,
  });
  const rec = { id: 'demo-intake', rev: 6, data: row };

  model.use('2030-01-18');
  const obsolete = model.refresh();
  model.use('2030-01-01', '2031-01-03');
  assert.equal(model.loadingDays(), true);
  assert.equal(model.day(row.date, row.group), null);
  const loaded = model.refresh();
  assert.deepEqual(requests.map(r => r.url), [
    '/api/dairyplan/days?from=2030-01-18&to=2030-01-18',
    '/api/dairyplan/days?from=2030-01-01&to=2031-01-01',
    '/api/dairyplan/days?from=2031-01-02&to=2031-01-03',
  ]);
  reply(requests[1]);
  reply(requests[2], { days: [{ ...row, date: '2031-01-02' }] });
  await loaded;
  reply(requests[0], { days: [] });
  await obsolete;
  assert.equal(model.loadingDays(), false);
  assert.equal(model.rangeDays().length, 2);
  const automatic = model.apply(T.intakeCalc(row), row, rec, true);
  assert.equal(automatic.milk, 20);
  assert.equal(automatic.fe, 1.25);

  const shadowOnly = model.refresh();
  reply(requests[3], { historyUnavailable: true });
  reply(requests[4], { historyUnavailable: true, days: [] });
  await shadowOnly;
  const manual = { ...row, milk: 24 };
  const calculated = model.apply(T.intakeCalc(manual), manual, rec, true);
  assert.equal(calculated.milk, 24);
  assert.equal(calculated.milkSource, 'manual');
});
