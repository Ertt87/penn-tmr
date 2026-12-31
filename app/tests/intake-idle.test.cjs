'use strict';
/* Открытая суточная ведомость сверяется только при изменении данных; предпросмотр строки считает свою группу. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

// Настоящие модули и DOM берём из стенда fe-2315.cjs, не запуская его тесты.
const harness = fs.readFileSync(path.join(__dirname, 'fe-2315.cjs'), 'utf8');
const createAppEnv = new Function('require', '__dirname',
  harness.slice(0, harness.indexOf('function normText(')) + 'return createAppEnv;')(require, __dirname);

const date = '2030-01-19';
const ration = (group, extra = {}) => ({ date, group, heads: 50, fed: 1500, dm: 50, ref: 30, ...extra });
const record = (id, rev, data) => ({ id, kind: 'intake', rev, updatedAt: '2030-01-19T01:00:00Z', data });

async function openSheet() {
  const server = { online: true, rev: 10, records: [], saved: [] };
  let env;
  env = await createAppEnv({
    today: date,
    identity: { dbId: 'A', epoch: '1', rev: 10 },
    fetch: async (url) => {
      if (!server.online) throw new Error('offline');
      const meta = { version: env.win.Store.NEED_SERVER, dbId: 'A', epoch: '1', rev: server.rev };
      const body = url === '/api/info' ? meta
        : url.startsWith('/api/sync?') ? { ...meta, records: server.records }
          : url === '/api/push' ? { ...meta, saved: server.saved } : null;
      return { ok: Boolean(body), status: body ? 200 : 404, text: async () => JSON.stringify(body || {}) };
    }
  });
  const { Store: S, Views: V, TMR: T } = env.win;

  let now = 0, sequence = 0;
  const jobs = new Map(), started = env.win.Date.now();
  env.win.Date.now = () => started + now;
  env.win.setTimeout = (fn, delay) => { jobs.set(++sequence, { fn, at: now + (delay || 0) }); return sequence; };
  env.win.clearTimeout = (id) => { jobs.delete(id); };
  const advance = async (ms) => {
    const end = now + ms;
    for (;;) {
      const [id, job] = [...jobs].filter(([, j]) => j.at <= end).sort((a, b) => a[1].at - b[1].at)[0] || [];
      if (!job) break;
      jobs.delete(id);
      now = job.at;
      job.fn();
      await new Promise(setImmediate);
    }
    now = end;
  };

  const st = T.defaults();
  st.groups = ['A', 'B'];
  st.groupTypes = { A: 'lact', B: 'lact' };
  S.state.recs.settings = { id: 'settings', kind: 'settings', data: st, rev: 1 };
  S.state.recs.a = record('a', 10, ration('A'));
  S.state.recs.b = record('b', 10, ration('B'));
  S.state.recs.a0 = record('a0', 9, ration('A', { date: '2030-01-18' }));
  S.state.recs.b0 = record('b0', 9, ration('B', { date: '2030-01-18' }));
  V.setIntakeMode('sheet');
  V._.setWorkDate('intake', date);
  V.viewIntake();

  // Каждая сверка читает записи ровно через S.intakes().
  let reads = 0;
  const intakes = S.intakes;
  S.intakes = () => { reads++; return intakes(); };

  const input = (group, field) => env.view.querySelector('input[data-grp="' + group + '"][data-is-field="' + field + '"]');
  const type = (group, field, value) => {
    const el = input(group, field);
    el.focus();
    el.value = value;
    el.oninput();
    env.doc.activeElement = null;
  };
  const draftRow = (group) => S.intakeDraft('sheet').rows.find((row) => row.group === group);
  return { env, S, V, T, server, advance, input, type, draftRow, jobs, reads: () => reads };
}

test('три секунды без изменений — ни одной сверки', async () => {
  const sheet = await openSheet();
  await sheet.advance(600);
  const before = sheet.reads();
  await sheet.advance(3000);
  assert.equal(sheet.reads() - before, 0);
  assert.equal(sheet.jobs.size, 1, 'таймер ведомости продолжает работать');
});

test('чужая правка строки дня сверяется и обновляет основание черновика', async () => {
  const sheet = await openSheet();
  await sheet.advance(600);
  const before = sheet.reads();
  sheet.server.rev = 11;
  sheet.server.records = [record('a', 11, ration('A', { fed: 1700 }))];
  await sheet.S.sync();
  await sheet.advance(500);
  assert.ok(sheet.reads() > before);
  assert.equal(sheet.input('A', 'fed').value, '1700');
  sheet.type('A', 'ref', '45');
  assert.equal(sheet.draftRow('A').baseRev, 11);

  const settled = sheet.reads();
  await sheet.advance(3000);
  assert.equal(sheet.reads(), settled);
});

test('квитанция, изменившая только rev, обновляет основание и не теряет ввод', async () => {
  const sheet = await openSheet();
  const { S } = sheet;
  await sheet.advance(600);
  sheet.type('A', 'ref', '45');
  sheet.server.online = false;
  S.save(Object.assign({}, S.state.recs.a));   // та же запись ждёт отправки
  await sheet.advance(3000);
  assert.equal(sheet.draftRow('A').baseRev, 10);

  const version = S.dataVer(), before = sheet.reads();
  sheet.server.online = true;
  sheet.server.rev = 11;
  sheet.server.saved = [{ id: 'a', rev: 11 }];
  sheet.server.records = [Object.assign({}, S.state.recs.a, { rev: 11 })];
  await S.sync();
  assert.equal(S.state.outbox.length, 0);
  assert.equal(S.state.recs.a.rev, 11);
  assert.equal(S.dataVer(), version, 'по одной версии данных квитанцию не заметить');

  await sheet.advance(500);
  assert.ok(sheet.reads() > before);
  assert.equal(sheet.input('A', 'ref').value, '45');
  sheet.type('A', 'ref', '46');
  assert.equal(sheet.draftRow('A').baseRev, 11);
  assert.equal(sheet.draftRow('A').ref, 46);
});

test('предпросмотр изменённой строки передаёт в расчёт только записи её группы', async () => {
  const sheet = await openSheet();
  const series = [];
  const fixed = sheet.T.intakeFixed;
  sheet.T.intakeFixed = (...args) => { series.push(args[0]); return fixed(...args); };
  sheet.type('A', 'fed', '1650');
  assert.ok(series.length > 0);
  for (const rows of series) {
    assert.deepEqual(Array.from(rows, (r) => r.group + ' ' + r.date + ' ' + r.fed), ['A 2030-01-18 1500', 'A 2030-01-19 1650']);
  }
});

test('allData не считает потребление, расчёты по запросу работают', async () => {
  const sheet = await openSheet();
  const { S, T } = sheet;
  S.invalidateDairyPlan();   // сброс расчётов по записям потребления
  let counted = 0;
  const intakeAll = T.intakeAll;
  T.intakeAll = (...args) => { counted++; return intakeAll(...args); };
  assert.equal('intakeCalcs' in S.allData(), false);
  assert.equal(counted, 0);
  assert.equal(S.intakeCalcOf(S.state.recs.a).valid, true);
  assert.equal(S.intakeFor(date, 'B').valid, true);
  assert.equal(counted, 1);
});
