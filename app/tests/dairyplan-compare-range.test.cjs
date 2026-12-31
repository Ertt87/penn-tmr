// «Сравнение групп» и DairyPlan: вне рабочего режима запрашиваются только сутки карточки, в рабочем — вся история.
// «Последний сигнал» обновляется без пересчёта и перерисовки. Все данные выдуманы.
//   node --test app/tests/dairyplan-compare-range.test.cjs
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

const GROUP = 'Дойные', TODAY = '2030-01-24', FIRST = '2029-01-24', LAST = '2030-01-23';
const DAY = '2029-06-15', PREV = '2029-06-14';
const iso = (n) => new Date(n * 86400000).toISOString().slice(0, 10);
const num = (date) => Date.parse(date + 'T00:00:00Z') / 86400000;
const URL_ALL = '/api/dairyplan/days?from=' + FIRST + '&to=' + LAST;
const URL_DAY = (d) => '/api/dairyplan/days?from=' + d + '&to=' + d;

async function open(mode) {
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
  // Год истории. Надоя нет только у двух дней: их и берёт DairyPlan.
  for (let n = num(FIRST); n <= num(LAST); n++) {
    const date = iso(n), data = { date, group: GROUP, heads: 5, fed: 250, dm: 50, ref: 0 };
    if (date !== DAY && date !== PREV) data.milk = 30;
    S.state.recs['i' + n] = { id: 'i' + n, rev: 1, kind: 'intake', data: JSON.parse(JSON.stringify(data)) };
  }

  const server = { urls: [], fail: false, lastSeen: '2030-01-24T11:59:00.000Z' };
  S.sync = async () => {};
  S.api = async (url, body, timeout, headers, onResponse) => {
    if (url === '/api/info') return { dbId: 'db-test', epoch: '1', version: S.NEED_SERVER };
    assert.ok(url.startsWith('/api/dairyplan/days'), url);
    server.urls.push(url);
    if (server.fail) throw new Error('offline');
    const q = new URLSearchParams(url.split('?')[1] || '');
    const from = q.get('from') || TODAY, to = q.get('to') || TODAY, days = [];
    for (let n = num(from); n <= num(to); n++) {
      days.push({ date: iso(n), group: GROUP, source: 'dairyplan', complete: mode === 'live', kg: 100, heads: 5,
        autoMilk: mode === 'live' ? 20 : null, reason: mode === 'live' ? null : 'incomplete', sessions: [] });
    }
    if (onResponse) onResponse({ get: () => null });
    return { ok: true, dbId: 'db-test', epoch: '1', rev: 10, mode, fresh: true, paused: false, reason: null,
      ttlSeconds: 60, lastSeen: server.lastSeen, days };
  };

  // Доводим отложенные запросы и ответы до конца.
  env.settle = async () => {
    for (let round = 0; round < 8; round++) {
      await new Promise((resolve) => setImmediate(resolve));
      for (const [key, job] of [...jobs]) if (job.delay === 0 && jobs.delete(key)) job.fn();
    }
  };
  env.server = server;
  S.LS.set('tmr.compare', { metric: 'milk', preset: 'all', groups: { [GROUP]: 0 }, avg: false });
  win.location.hash = '#/summary';
  for (const [tag, key] of [['button', 'top-user'], ['button', 'sync']]) {
    const el = doc.createElement(tag);
    el.id = key;
    doc.body.appendChild(el);
  }
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../static/app.js'), 'utf8'), win, { filename: 'app.js' });
  await env.settle();
  return env;
}

const values = (env) => normText(env.view.querySelector('#cmp-day-values').textContent);

test('сверка: за год истории запрашиваются только сутки открытой карточки, причина в ней видна', async () => {
  const env = await open('shadow');
  const { win, view, server } = env;
  assert.deepEqual([...new Set(server.urls)], ['/api/dairyplan/days'], 'без карточки — запрос без периода');

  server.urls.length = 0;
  win.Views.openCompareEvent({ date: DAY, group: GROUP });
  const card = view.querySelector('.cmp-day'), title = view.querySelector('#cev-title');
  await env.settle();
  assert.deepEqual(server.urls, [URL_DAY(DAY)]);
  assert.match(values(env), /Неполные сутки/);
  assert.equal(view.querySelector('.cmp-day'), card, 'ответ не перерисовал экран');
  assert.equal(view.querySelector('#cev-title'), title, 'форма события не тронута');

  server.urls.length = 0;
  view.querySelector('#cmp-prev').click();
  await env.settle();
  assert.deepEqual(server.urls, [URL_DAY(PREV)]);
  assert.match(values(env), /Неполные сутки/);

  server.urls.length = 0;
  await win.DairyPlan.refresh();           // опрос раз в 20 секунд
  assert.deepEqual(server.urls, [URL_DAY(PREV)]);

  server.urls.length = 0;
  view.querySelector('#cmp-day-x').click();
  await env.settle();
  assert.deepEqual(server.urls, ['/api/dairyplan/days']);
});

test('рабочий режим: вся история, надои DairyPlan в расчётах и на экране, сбой связи период не сужает', async () => {
  const env = await open('live');
  const { win, view, server } = env;
  assert.deepEqual(server.urls, ['/api/dairyplan/days', URL_ALL], 'первый ответ сообщает режим, затем весь период');
  const milk = () => win.Store.intakeAllCalc().filter((c) => c.row.date === DAY || c.row.date === PREV)
    .map((c) => [c.milk, c.milkSource]);
  assert.deepEqual(JSON.parse(JSON.stringify(milk())), [[20, 'dairyplan'], [20, 'dairyplan']]);
  // Среднее за год в таблице: 363 дня по 30 кг и два дня по 20 кг из DairyPlan.
  assert.equal(normText(view.querySelector('#cmp-tbl tbody td.cmp-first').textContent), '29,9');

  server.urls.length = 0;
  win.Views.openCompareEvent({ date: DAY, group: GROUP });
  await env.settle();
  assert.deepEqual(server.urls, [], 'карточка дня не меняет период');
  assert.match(values(env), /20,0/);

  server.fail = true;
  await win.DairyPlan.refresh();
  await env.settle();
  server.fail = false;
  await win.DairyPlan.refresh();
  await env.settle();
  assert.ok(server.urls.length >= 2 && server.urls.every((u) => u === URL_ALL), server.urls.join(' '));
  assert.match(values(env), /20,0/);
});

test('«Последний сигнал» обновляется на экране DairyPlan без пересчёта и перерисовки', async () => {
  const env = await open('shadow');
  const { win, doc, view, server } = env;
  const box = doc.createElement('div');
  box.id = 'dp-settings';
  view.appendChild(box);
  win.Views.dairyplan.settings(box);
  await env.settle();
  const shown = () => box.querySelector('[data-dp-last-seen]').textContent;
  const text = (at) => new Date(at).toLocaleString('ru-RU');
  assert.equal(shown(), text(server.lastSeen));

  const node = box.querySelector('[data-dp-last-seen]'), heading = box.querySelector('h2'), dataVer = win.Store.dataVer();
  server.lastSeen = '2030-01-24T11:59:40.000Z';
  await win.DairyPlan.refresh();
  await env.settle();
  assert.equal(shown(), text(server.lastSeen));
  assert.equal(box.querySelector('[data-dp-last-seen]'), node);
  assert.equal(box.querySelector('h2'), heading);
  assert.equal(win.Store.dataVer(), dataVer, 'расчёты не сброшены');
});
