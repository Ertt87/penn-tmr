'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const createDairyPlan = require('../static/dairyplan.js');

const staticDir = path.join(__dirname, '..', 'static');
const source = (name) => fs.readFileSync(path.join(staticDir, name + '.js'), 'utf8');
const clone = (value) => JSON.parse(JSON.stringify(value));
const date = '2030-01-17';
const group = 'A';
const ration = { date, group, heads: 50, fed: 1800, dm: 50, ref: 200, milk: 31.5 };
const response = (body, status = 200) => ({
  ok: status < 400, status, text: async () => JSON.stringify(body)
});

function memory() {
  const data = new Map();
  return {
    get length() { return data.size; },
    key: (i) => [...data.keys()][i],
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: (key) => data.delete(key)
  };
}

async function browser(localStorage = memory(), fetch = async () => { throw new Error('offline'); }) {
  const messages = [];
  const toast = { classList: { add() {}, remove() {} }, set textContent(value) { messages.push(value); } };
  const win = { localStorage, fetch, navigator: {}, console, setTimeout() {}, clearTimeout() {},
    document: { getElementById: (id) => id === 'toast' ? toast : null } };
  win.window = win;
  vm.createContext(win);
  for (const name of ['core', 'storage', 'store']) vm.runInContext(source(name), win, { filename: name + '.js' });
  await win.Store.ready;
  return { win, store: win.Store, messages };
}

function setBase(store, dbId, epoch, rev = 0) {
  Object.assign(store.state, { dbId, epoch, rev, info: { dbId, epoch, version: store.NEED_SERVER } });
}

test('R2 сохраняет оба черновика для своей базы офлайн, изолирует старый формат и откат эпохи', async () => {
  const ls = memory();
  let { store, win } = await browser(ls);
  setBase(store, 'db-A', '1');
  const base = store.intakeBase();
  assert.equal(store.writeIntakeDraft('sheet', { date, rows: [ration] }, base), true);
  assert.equal(store.writeIntakeDraft('single', { cur: ration }, base), true);
  win.TMRStorage.persist(store.state);
  ls.setItem('tmr.intakeSheetDraft', JSON.stringify({ date, rows: [{ ...ration, milk: 32 }] }));
  ls.setItem('tmr.intakeDraft', JSON.stringify({ cur: { ...ration, milk: 33 } }));
  ({ store } = await browser(ls));
  assert.equal(store.intakeDraft('sheet').rows[0].milk, 31.5);
  assert.equal(store.intakeDraft('single').cur.milk, 31.5);
  assert.equal(store.intakeDraftArchives().length, 2);

  setBase(store, 'db-A', '2');
  assert.equal(store.intakeBaseMatches(base), false);
  assert.equal(store.intakeDraft('sheet'), null);
  assert.equal(store.intakeDraft('single'), null);
  assert.deepEqual(clone(store.intakeDraftArchives()).map((entry) => [
    entry.kind, entry.draft.epoch, (entry.draft.cur || entry.draft.rows[0]).milk
  ]).sort(), [['sheet', undefined, 32], ['sheet', '1', 31.5], ['single', undefined, 33], ['single', '1', 31.5]]);
  assert.equal(store.state.outbox.length, 0);
});

test('R2 не заменяет отложенный черновик, если архивирование в браузере не помещается', async () => {
  const ls = memory();
  const { store } = await browser(ls);
  setBase(store, 'db-A', '1');
  store.writeIntakeDraft('single', { cur: ration }, store.intakeBase());
  const set = ls.setItem;
  ls.setItem = (key, value) => {
    if (key.startsWith('tmr.intakeArchive.')) throw new Error('quota');
    set(key, value);
  };
  setBase(store, 'db-B', '1');
  assert.equal(store.intakeDraft('single'), null);
  assert.equal(store.writeIntakeDraft('single', { cur: { ...ration, milk: 20 } }, store.intakeBase()), false);
  assert.equal(store.intakeDraftArchives()[0].draft.cur.milk, 31.5);
});

test('R3 сохраняет строку с корректным молоком и различает очистку и три невалидных числа', async () => {
  const { win } = await browser();
  const T = win.TMR;
  for (const raw of ['0', '-1', '121']) {
    const milk = T.parseNumInput(raw, false);
    assert.equal(T.validIntakeMilk(milk), false);
    assert.equal(T.intakeCalc({ ...ration, milk }).valid, false);
  }
  assert.equal(T.parseNumInput('', false), null);
  assert.equal(T.intakeCalc({ ...ration, milk: null }).valid, true);
  assert.equal(T.intakeCalc({ ...ration, milk: T.parseNumInput('31,5', false) }).milk, 31.5);
  assert.equal(T.intakeCalc({ ...ration, milk: 120 }).valid, true);
});

test('R3 пакет ведомости допускает частичное сохранение и передаёт очистку только для пустого поля', async () => {
  const { store, win } = await browser();
  setBase(store, 'db-A', '1');
  win.UI = {};
  win.Views = { _: {
    onReset() {}, getView() {}, getWorkDate: () => date, hasWorkDate: () => false,
    filters: {}, pendingEdit: {}
  } };
  const code = source('views-intake').replace('    var setRefNone = function (rw, on) {',
    '    return { prepareSheetRows: prepareSheetRows };\n    var setRefNone = function (rw, on) {');
  vm.runInContext(code, win);
  const { prepareSheetRows } = win.Views.viewIntake();
  const rows = [0, -1, 121, null, 20].map((milk, n) => ({
    ...ration, group: 'G' + n, existingId: 'i' + n, was: { ...ration, group: 'G' + n }, baseRev: 3, milk
  }));
  const result = prepareSheetRows(rows, date);
  assert.deepEqual(clone(result.skipped).map((entry) => entry.rw.milk), [0, -1, 121]);
  assert.deepEqual(clone(result.ready).map((entry) => entry.item.id), ['i3', 'i4']);
  assert.equal(Object.hasOwn(result.ready[0].item.data, 'milk'), false);
  assert.equal(result.ready[1].item.data.milk, 20);
  assert.equal(rows[0].was.milk, 31.5);
});

test('R1 после потери ответа повтор использует тот же ID и показывает восстановленную сервером строку', async () => {
  const ls = memory();
  let wireVersion, restored, count = 0;
  const pushes = [];
  const fetch = async (url, options) => {
    const meta = { version: wireVersion, dbId: 'db-A', epoch: '1', rev: restored ? 4 : 1 };
    if (url === '/api/info') return response(meta);
    if (url.startsWith('/api/sync?')) return response({ ...meta, records: [] });
    assert.equal(url, '/api/push');
    const body = JSON.parse(options.body);
    pushes.push(body);
    if (count++ === 0) throw new Error('lost response');
    return response({ ...meta, saved: [{ id: 'i', rev: 4, deleteStatus: 'replayed', record: restored }] });
  };
  let { store } = await browser(ls, fetch);
  wireVersion = store.NEED_SERVER;
  setBase(store, 'db-A', '1', 1);
  store.state.recs.i = { id: 'i', kind: 'intake', data: ration, rev: 1 };
  store.save({ ...store.state.recs.i, deleted: true });
  await store.sync();
  assert.equal(store.state.outbox.length, 1);
  restored = { id: 'i', kind: 'intake', data: { ...ration, fed: 1900 }, rev: 4, deleted: false,
    updatedAt: '2030-01-17T05:00:00Z' };
  ({ store } = await browser(ls, fetch));
  await store.sync();
  assert.equal(store.state.outbox.length, 0);
  assert.equal(store.getRec('i').data.fed, 1900);
  assert.equal(store.getRec('i').updatedAt, restored.updatedAt);
  await store.sync();
  assert.equal(pushes.length, 2);
  assert.match(pushes[0].records[0].deleteOpId, /^[A-Za-z0-9._-]+$/);
  assert.deepEqual(pushes[1], pushes[0]);
});

test('R21 архивирует подтверждённую строку до полной синхронизации и удерживает очередь при HTTP 409', async () => {
  const ls = memory();
  const calls = [];
  let wireVersion, store;
  const serverRow = { id: 'i', kind: 'intake', data: ration, rev: 4 };
  const fetch = async (url, options) => {
    calls.push(url);
    const meta = { version: wireVersion, dbId: 'db-A', epoch: '1', rev: 4 };
    if (url === '/api/info') return response(meta);
    if (url === '/api/push') {
      assert.equal(JSON.parse(options.body).expectedRev, 9);
      return response({ error: 'revision conflict' }, 409);
    }
    if (url === '/api/sync?since=0') {
      assert.equal(store.rollbackArchive()[0].records[0].data.fed, 1900);
      return response({ ...meta, records: [serverRow] });
    }
    return response({ ...meta, records: [] });
  };
  const rig = await browser(ls, fetch);
  store = rig.store;
  wireVersion = store.NEED_SERVER;
  setBase(store, 'db-A', '1', 9);
  store.state.recs.i = { ...serverRow, data: { ...ration, fed: 1900 }, rev: 9 };
  store.save({ id: 'pending', kind: 'intake', data: { ...ration, group: 'B' } });
  await store.sync();
  assert.equal(store.getRec('i').data.fed, 1800);
  assert.equal(store.state.rev, 4);
  assert.equal(store.quarantine().records[0].id, 'pending');
  assert.equal(store.state.outbox.length, 0);
  assert.ok(rig.messages.some((message) => message.includes('Ревизия базы уменьшилась')));
  await store.sync();
  assert.equal(calls.filter((url) => url === '/api/push').length, 1);
  const reopened = await browser(ls);
  assert.equal(reopened.store.rollbackArchive()[0].records[0].rev, 9);
});

test('R21 при падении rev без очереди сохраняет клиентскую копию, если архиву не хватает места', async () => {
  const ls = memory();
  let store;
  const rig = await browser(ls, async (url) => {
    assert.equal(url, '/api/sync?since=9');
    return response({ dbId: 'db-A', epoch: '1', rev: 4, records: [] });
  });
  store = rig.store;
  setBase(store, 'db-A', '1', 9);
  store.state.recs.i = { id: 'i', kind: 'intake', data: ration, rev: 9 };
  const set = ls.setItem;
  ls.setItem = (key, value) => {
    if (key === 'tmr.rollbackArchive') throw new Error('quota');
    set(key, value);
  };
  await store.sync();
  assert.equal(store.state.rev, 9);
  assert.equal(store.getRec('i').data.milk, 31.5);
  assert.match(store.state.lastPushError, /Не удалось сохранить клиентские строки/);
});

test('R7 применяет надой после коррекции Kepler, исключает неизвестный вес и отдаёт приоритет вручному надою', async () => {
  const { store, win } = await browser();
  const T = win.TMR;
  const cfg = T.defaults();
  cfg.groups = [group];
  cfg.groupTypes = { [group]: 'lact' };
  store.state.recs.settings = { id: 'settings', kind: 'settings', data: cfg };
  const scenarios = [
    { day: '2030-01-10', load: 1500, fed: 600, ref: 15 },
    { day: '2030-01-11', load: 7000, fed: 1800, ref: 200 },
    { day: '2030-01-12', load: 1500, fed: 600, ref: 15, milk: 25 }
  ];
  for (let n = 1; n <= 14; n++) {
    const day = '2030-01-' + String(n).padStart(2, '0');
    const values = scenarios.find((entry) => entry.day === day) || { load: 1500, fed: 1500, ref: 15 };
    store.state.recs['i' + n] = { id: 'i' + n, kind: 'intake', data: {
      date: day, group, heads: 50, fed: values.fed, dm: 50, ref: values.ref, milk: values.milk
    } };
    store.state.recs['k' + n] = { id: 'k' + n, kind: 'kepler_day', data: {
      date: day, groups: [], batches: [{ pid: 'p' + n, mx: 'M', loadKg: values.load, unlKg: values.fed,
        effUnlKg: values.fed, t1: '08:00', grps: [{ g: group, rawKg: values.fed, effKg: values.fed, planKg: 1500, t: '08:00' }] }]
    } };
  }
  const projection = { source: 'dairyplan', complete: true, autoMilk: 20, kg: 1000, heads: 50 };
  win.DairyPlan = { apply: (calc, row) => T.applyMilk(calc, row, projection, true) };
  const calculations = store.intakeFixed('2030-01-14');
  const [load, unknown, manual] = scenarios.map(({ day }) => calculations.find((c) => c.row.date === day));
  assert.equal(load.fix.kind, 'load');
  assert.equal(load.dmi, 14.85);
  assert.equal(load.fe.toFixed(2), '1.35');
  assert.deepEqual(clone(load.fePair), [1000, 742.5]);
  assert.equal(unknown.fix.kind, 'unknown');
  assert.equal(unknown.milk, 20);
  assert.equal(unknown.fe, undefined);
  assert.equal(unknown.fePair, undefined);
  assert.equal(manual.milkSource, 'manual');
  assert.deepEqual(clone(manual.fePair), [1250, 742.5]);
  assert.equal(T.weightedIntakeStats([load, unknown, manual]).feWeighted, 2250 / 1485);
  for (const kind of ['unknown', 'part', 'bad', 'est']) {
    const final = T.applyMilk({ valid: true, dmi: 16, fix: { kind } }, ration, projection, true);
    assert.equal(final.milk, 31.5);
    assert.equal(final.fePair, undefined);
    assert.equal(final.fe, undefined);
  }
});

test('R15 диапазон DairyPlan удерживает дни формы и видимых записей без повторного запроса', async () => {
  const { store, win } = await browser();
  setBase(store, 'db-A', '1', 8);
  const jobs = new Map(), urls = [];
  let sequence = 0;
  const clock = { now: () => 0, setTimeout: (fn, delay) => { jobs.set(++sequence, { fn, delay }); return sequence; },
    clearTimeout: (key) => jobs.delete(key) };
  store.api = async (url) => {
    urls.push(url);
    return { ok: true, dbId: 'db-A', epoch: '1', rev: 8, mode: 'live', fresh: true, ttlSeconds: 30,
      days: [{ date, group, source: 'dairyplan', complete: true, autoMilk: 20, kg: 1000, heads: 50 }] };
  };
  win.DairyPlan = createDairyPlan(store, win.TMR, clock);
  store.useDairyPlanDates(['2030-01-19', date, '2030-01-14']);
  assert.equal(win.DairyPlan.loadingDays(), true);
  await win.DairyPlan.refresh();
  store.useDairyPlanDates([date, '2030-01-14', '2030-01-19']);
  assert.deepEqual(urls, ['/api/dairyplan/days?from=2030-01-14&to=2030-01-19']);
  assert.equal([...jobs.values()].some((job) => job.delay === 0), false);
  const rec = { id: 'intake', rev: 7, data: { ...ration, milk: null } };
  assert.equal(win.DairyPlan.apply(win.TMR.intakeCalc(rec.data), rec.data, rec, true).fe, 1.25);
});

test('R12 полная сводка сохраняет массы, превышения формы отклоняются, компактная помечается', async () => {
  const { win } = await browser();
  const T = win.TMR;
  const groups = Array.from({ length: 101 }, (_, n) => ({ groupId: String(n), keplerName: 'G' + n, fedKg: 100 }));
  const batches = Array.from({ length: 121 }, (_, n) => ({ processId: 'P' + n, loadKg: 100 }));
  const complete = T.buildKeplerDayData({ date, items: groups.slice(0, 100), batches: batches.slice(0, 120) });
  assert.equal(complete.groups.reduce((sum, entry) => sum + entry.fed, 0), 10000);
  assert.equal(complete.batches.length, 120);
  assert.equal(T.buildKeplerDayData({ date, items: groups, batches: [] }), null);
  assert.equal(T.buildKeplerDayData({ date, items: [], batches }), null);
  assert.equal(T.buildKeplerDayData({ date, batches: [{ processId: 'P', groupDeliveries: groups.slice(0, 21) }] }), null);
  const big = batches.slice(0, 120).map((batch) => ({ ...batch, mixerName: 'Ф'.repeat(200), operator: 'У'.repeat(200) }));
  assert.equal(T.buildKeplerDayData({ date, batches: big }), null);
  const compact = T.sanitizeKeplerDayData({ date, groups: groups.map((g) => ({ g: g.keplerName, fed: g.fedKg })) });
  assert.equal(compact.incomplete, true);
  const stats = T.analyzeKeplerPeriod([compact], [], [], T.defaults(), { endDate: date });
  assert.deepEqual(clone(stats.incompleteDates), [date]);
  assert.deepEqual(clone(stats.coveredDays), []);
});

test('R11 собирает ошибки полностью неуспешной первой порции и прекращает работу при конфликте', async () => {
  const dates = ['2030-01-17', '2030-01-18', '2030-01-19', '2030-01-20', '2030-01-21'];
  const calls = [];
  const messages = [];
  const base = { dbId: 'db-A', epoch: '1' }, context = { ...base, rev: 7 };
  const firstErrors = dates.slice(0, 3).map((day) => ({ date: day, error: 'upstream', code: 'upstream' }));
  const replies = [
    { saved: [], errors: firstErrors, missingDates: dates.slice(0, 3), remainingDates: dates.slice(3), context },
    { saved: [{ id: 'kp_' + dates[3] }], errors: [{ date: dates[4], error: 'size' }], remainingDates: [] },
    { saved: [], errors: [{ date: dates[0], error: 'conflict' }], conflict: true, remainingDates: dates.slice(1) }
  ];
  const w = { addEventListener() {}, document: { addEventListener() {} }, TMR: {},
    Views: { _: { onReset() {} } }, UI: { $() {} }, Store: {
    state: { user: 'operator', rev: 7 }, intakeBase: () => base, intakeBaseMatches: () => true,
    api: async (url, body) => { calls.push(clone(body)); return replies.shift(); },
    sync: async () => {}, toast: (message) => messages.push(message)
  } };
  w.window = w;
  const code = source('views-diag').replace('})(window);',
    'root.testRun = runSyncBatch; root.testResult = function () { return kSyncResult; }; })(window);');
  vm.runInNewContext(code, w);
  await w.testRun(dates);
  assert.deepEqual(calls.map((entry) => entry.dates), [dates, dates.slice(3)]);
  assert.deepEqual(calls[1].context, context);
  assert.deepEqual(clone(w.testResult().missing), [...dates.slice(0, 3), dates[4]]);
  assert.equal(w.testResult().saved, 1);
  assert.match(messages[0], /пропущено 4/);
  await w.testRun(w.testResult().missing);
  assert.deepEqual(calls[2].dates, [...dates.slice(0, 3), dates[4]]);
  assert.equal(calls.length, 3);
  assert.match(w.testResult().stopped, /изменилась база/);
});
