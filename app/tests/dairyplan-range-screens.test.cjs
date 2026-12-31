// DairyPlan вне рабочего режима: расчёты не сбрасываются от смены дня, а ведомость, журнал и карточка группы
// не запрашивают всю историю. В рабочем режиме — весь показанный период, как раньше. Все данные выдуманы.
//   node --test app/tests/dairyplan-range-screens.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Браузерное окружение берём из fe-2315.cjs без его тестов; таймеры отдаём тесту.
const src = fs.readFileSync(path.join(__dirname, 'fe-2315.cjs'), 'utf8');
const cut = src.indexOf('/* ---------- Режим моста');
const stubs = 'setTimeout: () => 1,\n    clearTimeout() {},';
const normalized = src.replace(/\r\n/g, '\n');
assert.ok(cut > 0 && normalized.includes(stubs), 'fe-2315.cjs изменился: окружение экранов не найдено');
const { createAppEnv, normText } = new Function('require', '__dirname', 'process',
  normalized.slice(0, normalized.indexOf('/* ---------- Режим моста'))
    .replace(stubs, 'setTimeout: opts.setTimeout,\n    clearTimeout: opts.clearTimeout,\n    setInterval: () => 1,') +
  '\nreturn { createAppEnv, normText };')(require, __dirname, process);

const GROUP = 'Дойные', TODAY = '2030-01-24', FIRST = '2029-12-01', LAST = '2030-01-23';
const iso = (n) => new Date(n * 86400000).toISOString().slice(0, 10);
const num = (date) => Date.parse(date + 'T00:00:00Z') / 86400000;
const PLAIN = '/api/dairyplan/days';
const URL = (from, to) => PLAIN + '?from=' + from + '&to=' + (to || from);
const back = (n) => iso(num(LAST) - n);
const recId = (date) => 'i' + num(date);

async function open(mode, hash) {
  const jobs = new Map();
  let id = 0;
  const env = await createAppEnv({
    today: TODAY,
    setTimeout: (fn, delay) => { jobs.set(++id, { fn, delay: delay || 0 }); return id; },
    clearTimeout: (key) => jobs.delete(key)
  });
  const { win, doc } = env;
  const { Store: S, TMR: T } = win;
  const st = Object.assign(T.defaults(), { groups: [GROUP], mixers: ['M'], mixerSpecs: { M: { maxKg: 6000 } } });
  st.groupTypes = { [GROUP]: 'lact' };
  S.state.recs.settings = { id: 'settings', kind: 'settings', data: st, rev: 1 };
  // Ручной надой только у крайних дней (чтобы график молока охватывал весь период): в остальные его даёт DairyPlan.
  for (let n = num(FIRST); n <= num(LAST); n++) {
    const data = { date: iso(n), group: GROUP, heads: 5, fed: 250, dm: 50, ref: 0 };
    if (data.date === FIRST || data.date === LAST) data.milk = 30;
    S.state.recs['i' + n] = { id: 'i' + n, rev: 1, kind: 'intake', data: JSON.parse(JSON.stringify(data)) };
  }

  const server = { urls: [], mode };
  S.sync = async () => {};
  S.api = async (url) => {
    if (url === '/api/info') return { dbId: 'db-test', epoch: '1', version: S.NEED_SERVER };
    if (!url.startsWith(PLAIN)) throw new Error('offline');
    server.urls.push(url);
    const q = new URLSearchParams(url.split('?')[1] || '');
    const from = q.get('from') || TODAY, to = q.get('to') || TODAY, days = [], live = server.mode === 'live';
    for (let n = num(from); n <= num(to); n++) {
      days.push({ date: iso(n), group: GROUP, groupId: '1', groupNum: 1, source: 'dairyplan', complete: live, kg: 100,
        heads: 5, accepted: live ? 1 : 0, expected: 1, intakeId: 'i' + n, intakeRev: 1,
        autoMilk: live ? 20 : null, reason: live ? null : 'incomplete', sessions: [] });
    }
    return { ok: true, dbId: 'db-test', epoch: '1', rev: 10, mode: server.mode, fresh: true, paused: false, reason: null,
      ttlSeconds: 60, lastSeen: '2030-01-24T11:59:00.000Z', days };
  };

  // Доводим отложенные запросы и ответы до конца.
  env.settle = async () => {
    for (let round = 0; round < 8; round++) {
      await new Promise((resolve) => setImmediate(resolve));
      for (const [key, job] of [...jobs]) if (job.delay === 0 && jobs.delete(key)) job.fn();
    }
  };
  env.poll = async () => { await win.DairyPlan.refresh(); await env.settle(); };
  env.server = server;
  env.text = (selector) => normText((env.view.querySelector(selector) || { textContent: '' }).textContent);
  S.LS.set('tmr.compare', { metric: 'milk', preset: 'all', groups: { [GROUP]: 0 }, avg: false });
  win.location.hash = hash;
  for (const [tag, key] of [['button', 'top-user'], ['button', 'sync']]) {
    const el = doc.createElement(tag);
    el.id = key;
    doc.body.appendChild(el);
  }
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../static/app.js'), 'utf8'), win, { filename: 'app.js' });
  await env.settle();
  return env;
}

const unique = (urls) => [...new Set(urls)];
const milkOf = (env, date) => {
  const c = env.win.Store.intakeAllCalc().find((x) => x.row.date === date);
  return [c.milk === undefined ? null : c.milk, c.milkSource];
};

test('вне рабочего режима выбор дней в «Сравнении групп» не сбрасывает расчёты, смена режима — сбрасывает', async () => {
  const env = await open('shadow', '#/summary');
  const { win, view, server } = env;
  const before = win.Store.dataVer();
  win.Views.openCompareEvent({ date: back(3), group: GROUP });
  await env.settle();
  for (let n = 0; n < 3; n++) {
    server.urls.length = 0;
    view.querySelector('#cmp-prev').click();
    await env.settle();
    assert.deepEqual(server.urls, [URL(back(4 + n))]);
    assert.match(env.text('#cmp-day-values'), /Неполные сутки/, 'причина взята из суток выбранного дня');
  }
  await env.poll();
  assert.equal(win.Store.dataVer(), before, 'расчёты не сброшены');
  assert.deepEqual(JSON.parse(JSON.stringify(milkOf(env, back(6)))), [null, null]);

  server.mode = 'live';
  await env.poll();
  const live = win.Store.dataVer();
  assert.ok(live > before, 'переход в рабочий режим сбрасывает расчёты');
  assert.deepEqual(JSON.parse(JSON.stringify(milkOf(env, back(6)))), [20, 'dairyplan']);
  assert.ok(server.urls.includes(URL(FIRST, LAST)), 'в рабочем режиме запрошен весь период: ' + server.urls.join(' '));

  server.mode = 'shadow';
  await env.poll();
  assert.ok(win.Store.dataVer() > live, 'выход из рабочего режима сбрасывает расчёты');
  assert.deepEqual(JSON.parse(JSON.stringify(milkOf(env, back(6)))), [null, null]);
});

test('рабочий режим: смена периода и ответ DairyPlan сбрасывают расчёты, как раньше', async () => {
  const env = await open('live', '#/history/intake');
  const { win } = env;
  const before = win.Store.dataVer();
  win.Store.useDairyPlanDates([back(1), LAST]);
  assert.equal(win.Store.dataVer(), before + 1);
  assert.deepEqual(JSON.parse(JSON.stringify(milkOf(env, back(1)))), [null, null], 'дни прежнего периода недоступны');
  await env.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(milkOf(env, back(1)))), [20, 'dairyplan']);
});

test('ведомость в сверке: запрашиваются только сутки ведомости, панель и подсказка о поголовье те же', async () => {
  const env = await open('shadow', '#/intake');
  const { win, view, server } = env;
  const date = view.querySelector('#is-date').value;
  assert.deepEqual(unique(server.urls), [URL(date)], server.urls.join(' '));
  assert.match(env.text('[data-dp-sheet]'), /Неполные сутки/);
  assert.equal(env.text('#i-list-card').includes('Загружаем надои DairyPlan'), false);

  server.urls.length = 0;
  const before = win.Store.dataVer();
  view.querySelector('#is-prev-day').click();
  const prev = view.querySelector('#is-date').value;
  assert.notEqual(prev, date);
  await env.settle();
  await env.poll();
  assert.deepEqual(unique(server.urls), [URL(prev)]);
  assert.match(env.text('[data-dp-sheet]'), /Неполные сутки/);
  assert.equal(win.Store.dataVer(), before, 'расчёты не сброшены');

  // Правка записи из списка: подсказка берётся из суток этой записи.
  server.urls.length = 0;
  view.querySelector('[data-edit="' + recId(back(5)) + '"]').click();
  await env.settle();
  assert.deepEqual(unique(server.urls), [URL(back(5))]);
  assert.match(env.text('[data-dp-heads-hint="active"]'), /подтверждено для текущей версии строки \(5 гол\.\)/);
});

test('ведомость в рабочем режиме: запрашивается период списка, надои DairyPlan в расчётах', async () => {
  const env = await open('live', '#/intake');
  const { server, view } = env;
  const date = view.querySelector('#is-date').value;
  const last = server.urls[server.urls.length - 1];
  assert.equal(last, URL(back(9), date > LAST ? date : LAST), server.urls.join(' '));
  assert.deepEqual(JSON.parse(JSON.stringify(milkOf(env, back(9)))), [20, 'dairyplan']);
  assert.match(env.text('#i-list-card'), /DairyPlan/);
});

test('журнал и карточка группы в сверке не запрашивают период', async () => {
  for (const hash of ['#/history/intake', '#/group']) {
    const env = await open('shadow', hash);
    const before = env.win.Store.dataVer();
    await env.poll();
    assert.deepEqual(unique(env.server.urls), [PLAIN], hash + ': ' + env.server.urls.join(' '));
    assert.equal(env.win.Store.dataVer(), before);
    assert.equal(env.text('.fade-in').includes('Загружаем надои DairyPlan') &&
      !env.view.querySelector('#h-dp-loading[hidden]'), false, hash);
    assert.match(env.text('.fade-in'), hash === '#/group' ? /Сухое вещество на голову/ : /Записей потребления: 50 из 54/);
  }
});

test('журнал и карточка группы в рабочем режиме: весь показанный период и надои DairyPlan', async () => {
  for (const [hash, shown] of [['#/history/intake', 50], ['#/group', 30]]) {
    const env = await open('live', hash);
    assert.equal(env.server.urls[env.server.urls.length - 1], URL(back(shown - 1), LAST), env.server.urls.join(' '));
    await env.poll();
    assert.equal(env.server.urls[env.server.urls.length - 1], URL(back(shown - 1), LAST));
    assert.deepEqual(JSON.parse(JSON.stringify(milkOf(env, back(shown - 1)))), [20, 'dairyplan']);
    assert.match(env.text('.fade-in'), hash === '#/group' ? /Надой \(кг\/гол\)/ : /DairyPlan/);
  }
});
