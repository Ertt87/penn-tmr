// Экраны «Аналитики», «Главной», «Сравнения групп», «Диагностики» и журнал: перенесённый из DairyPlan
// надой при смене голов и имена групп Kepler без явной привязки. Все данные выдуманы.
//   node --test app/tests/analytics-five.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Браузерное окружение берём из fe-2315.cjs без его тестов и добавляем экран «Диагностики».
const src = fs.readFileSync(path.join(__dirname, 'fe-2315.cjs'), 'utf8');
const cut = src.indexOf('/* ---------- Режим моста');
const list = "'views-home', 'views-analytics', 'views-compare'";
assert.ok(cut > 0 && src.includes(list), 'fe-2315.cjs изменился: окружение экранов не найдено');
const { createAppEnv, collectAllScreensForRow, normText, makeMemoryStorage } = new Function('require', '__dirname', 'process',
  src.slice(0, cut).replace(list, list + ", 'views-diag'") +
  '\nreturn { createAppEnv, collectAllScreensForRow, normText, makeMemoryStorage };')(require, __dirname, process);

const DATE = '2030-01-23', TODAY = '2030-01-24';

async function open(recs, extra) {
  const env = await createAppEnv(Object.assign({ today: TODAY }, extra));
  const { Store: S, TMR: T } = env.win;
  env.series = [];
  const line = env.win.Charts.line;
  env.win.Charts.line = function (o) { env.series.push(o); return line.apply(this, arguments); };
  const groups = [...new Set(recs.filter((r) => r.kind === 'intake').map((r) => r.data.group))];
  const st = Object.assign(T.defaults(), { groups, mixers: ['M'], mixerSpecs: { M: { maxKg: 6000 } } });
  st.groupTypes = Object.fromEntries(groups.map((g) => [g, 'lact']));
  Object.assign(st, env.settings);
  S.state.recs.settings = { id: 'settings', kind: 'settings', data: st, rev: 1 };
  for (const r of recs) S.state.recs[r.id] = JSON.parse(JSON.stringify(r)); // как после перезагрузки
  return env;
}
const intake = (id, group, data) => ({
  id, rev: 1, kind: 'intake', data: Object.assign({ date: DATE, group, heads: 5, fed: 250, dm: 50, ref: 0 }, data)
});

// Надой на графике группы за день: null — точки нет.
function chartMilk(env, group) {
  env.series.length = 0;
  env.win.Views.setTrendGroup(group);
  env.win.Views.viewTrends();
  const chart = env.series.filter((o) => /Надой/.test(o.title)).pop();
  const s = chart && chart.series.find((x) => /надой/.test(x.name));
  return s ? s.vals[s.vals.length - 1] : null;
}

function compareCell(env, metric, group) {
  const { Store: S, Views: V } = env.win;
  S.LS.set('tmr.compare', { metric, preset: 'all', groups: Object.fromEntries(S.settings().groups.map((g, i) => [g, i])), avg: false });
  V.resetEditState();
  V.viewCompare();
  const sel = env.view.querySelector('#cmp-metric');
  if (sel && sel.value !== metric) { sel.value = metric; sel.onchange({ target: sel }); }
  const tr = env.view.querySelectorAll('#cmp-tbl tbody tr').find((x) => x.getAttribute('data-key') === group);
  const td = tr && (tr.querySelector('td[data-day="' + DATE + '"]') || tr.querySelector('td.cmp-first'));
  const text = normText(td && td.textContent);
  return !text || text === '—' ? null : Number(text.replace(',', '.'));
}

test('150 кг на 5 голов при 6 головах: ни один экран не выдаёт 30 кг/гол за надой и не считает FE', async () => {
  const stale = intake('i1', 'Дойные', { heads: 6, milk: 30, milkDp: { kg: 150, heads: 5 } });
  const env = await open([stale]);
  const screens = await collectAllScreensForRow(env, DATE, 'Дойные', 'i1');

  assert.equal(screens.storeFe, null);
  for (const fe of [screens.sheet.fe, screens.recent.fe, screens.journal.fe, screens.card.fe, screens.compare.fe,
    screens.compare.cardFe]) assert.equal(fe, null);
  assert.ok(screens.compare.homeFe === null || screens.compare.homeFe === undefined);

  for (const [name, text] of [['журнал', screens.journal.text], ['последние записи', screens.recent.text]]) {
    assert.doesNotMatch(text, /30 кг\/гол/, name);
    assert.match(text, /надой не подтверждён/, name);
  }
  env.win.Views.setHistoryTab('intake');
  env.win.Views.viewHistory();
  const title = env.view.querySelectorAll('#h-tbody tr')[0].querySelectorAll('td')[5].getAttribute('title');
  assert.match(title, /150 кг на 5 гол\./);
  assert.doesNotMatch(title, /надой 30/);
  assert.equal(chartMilk(env, 'Дойные'), null, 'график «Аналитики»');
  assert.equal(compareCell(env, 'milk', 'Дойные'), null, '«Сравнение групп»');
});

test('несогласованный надой без остатков тоже не показывается числом', async () => {
  const env = await open([intake('i1', 'Дойные', { heads: 6, ref: null, milk: 30, milkDp: { kg: 150, heads: 5 } })]);
  const screens = await collectAllScreensForRow(env, DATE, 'Дойные', 'i1');
  assert.doesNotMatch(screens.journal.text, /30 кг\/гол/);
  assert.match(screens.journal.text, /надой не подтверждён/);
  assert.equal(compareCell(env, 'milk', 'Дойные'), null);
  assert.equal(compareCell(env, 'fe', 'Дойные'), null);
});

test('после пересчёта на 6 голов все экраны берут 150 кг: 25 кг/гол и FE 1,2', async () => {
  const env = await open([intake('i1', 'Дойные', { heads: 6, milk: 25, milkDp: { kg: 150, heads: 6 } })]);
  const screens = await collectAllScreensForRow(env, DATE, 'Дойные', 'i1');
  for (const fe of [screens.storeFe, screens.sheet.fe, screens.recent.fe, screens.journal.fe, screens.card.fe,
    screens.compare.fe, screens.compare.cardFe, screens.compare.homeFe]) assert.equal(fe, 1.2);
  assert.equal(chartMilk(env, 'Дойные'), 25);
  assert.equal(compareCell(env, 'milk', 'Дойные'), 25);
  assert.match(screens.journal.text, /25 кг\/гол · Вручную/);
});

test('8000 кг на 300 голов и прежняя запись без привязки: итоги по исходной массе, старый ввод как раньше', async () => {
  const bound = intake('i1', 'Раздой', { heads: 300, fed: 15000, milk: 26.67, milkDp: { kg: 8000, heads: 300 } });
  const plain = intake('i2', 'Дойные', { heads: 6, milk: 30 });
  const env = await open([bound, plain]);
  const S = env.win.Store, today = env.win.UI.todayIso();
  assert.deepEqual([...S.intakeCalcOf(S.getRec('i1'), today).fePair], [8000, 7500]);
  assert.deepEqual([...S.intakeCalcOf(S.getRec('i2'), today).milkPair], [180, 6]);
  assert.equal(chartMilk(env, 'Раздой'), 26.67);
  assert.equal(chartMilk(env, 'Дойные'), 30);
  assert.equal(compareCell(env, 'milk', 'Дойные'), 30);
});

// ---------- имена групп Kepler ----------
const LOCAL = 'гр 26 телки (8-9)', KEPLER = 'Группа 26 телки (8-9)';
const T = require('../static/core.js');
// Новая сводка: собирается из ответа Kepler нынешним кодом.
function freshDay(kn) {
  const who = { groupId: '7', keplerName: kn };
  const data = T.buildKeplerDayData({
    date: DATE, tier: 'A',
    items: [Object.assign({ fedKg: 1000, unloadCount: 1, bodies: 100, firstAt: '08:00', lastAt: '08:00' }, who)],
    batches: [{
      processId: 'p1', mixerName: 'M', loadKg: 5000, rawUnloadedKg: 1000, unloadedKg: 1000, firstAt: '08:00',
      groupDeliveries: [Object.assign({ rawKg: 1000, effKg: 1000, plannedKg: 5000, time: '08:00' }, who)]
    }]
  }, Object.assign(T.defaults(), { groups: [LOCAL, 'ВР гр 6'], mixers: ['M'], mixerSpecs: { M: { maxKg: 6000 } } }), []);
  return { id: 'kp_' + DATE, rev: 1, kind: 'kepler_day', data };
}
// Сводка, сохранённая прежней сборкой: получатель записан под именем из Kepler.
const keplerDay = (name) => ({
  id: 'kp_' + DATE, rev: 1, kind: 'kepler_day',
  data: {
    date: DATE, tier: 'A',
    groups: [{ gid: '7', kn: name, g: name, fed: 1000, n: 1, t1: '08:00' }],
    batches: [{
      pid: 'p1', mx: 'M', loadKg: 5000, unlKg: 1000, effUnlKg: 1000, t1: '08:00',
      grps: [{ gid: '7', kn: name, g: name, rawKg: 1000, effKg: 1000, planKg: 5000, est: false, t: '08:00' }]
    }]
  }
});

function diagText(env) {
  env.win.location.hash = '#/diag';
  env.win.Views.viewDiag();
  return normText(env.view.textContent);
}

for (const [local, kn] of [[LOCAL, KEPLER], ['ВР гр 6', 'гр 6 ВР']]) {
  for (const [kind, day] of [['сохранённая', keplerDay], ['новая', freshDay]]) {
    test(kind + ' сводка с непривязанным именем Kepler «' + kn + '»: все экраны берут 5000 кг и FE 1,4', async () => {
      const env = await open([intake('i1', local, { heads: 100, fed: 1000, milk: 35 }), day(kn)]);
      const screens = await collectAllScreensForRow(env, DATE, local, 'i1');
      for (const fe of [screens.storeFe, screens.sheet.fe, screens.recent.fe, screens.journal.fe, screens.card.fe,
        screens.compare.fe, screens.compare.cardFe, screens.compare.homeFe]) assert.equal(fe, 1.4);
      for (const dmi of [screens.journal.dmi, screens.card.dmi, screens.compare.dmi]) assert.equal(dmi, 25);
      const diag = diagText(env);
      assert.ok(diag.includes(local));
      assert.ok(!diag.includes(kn), '«Диагностика» не заводит отдельную группу под именем Kepler');
    });
  }
}

test('неоднозначное имя Kepler: экраны не показывают FE и не выбирают группу сами', async () => {
  const groups = ['ВР гр 6', 'гр ВР 6'];
  const env = await open([
    ...groups.map((g, i) => intake('i' + i, g, { heads: 100, fed: 5000, milk: 35 })), keplerDay('гр 6 ВР')
  ]);
  for (let i = 0; i < groups.length; i++) {
    const screens = await collectAllScreensForRow(env, DATE, groups[i], 'i' + i);
    for (const fe of [screens.storeFe, screens.sheet.fe, screens.recent.fe, screens.journal.fe, screens.card.fe,
      screens.compare.fe, screens.compare.cardFe]) assert.equal(fe, null, groups[i]);
    assert.ok(screens.compare.homeFe === null || screens.compare.homeFe === undefined);
    assert.equal(screens.storedFed, 5000);
    assert.match(screens.journal.text, /FE нет/);
  }
  assert.doesNotThrow(() => diagText(env));
});

test('несопоставленное имя Kepler не меняет чужую строку', async () => {
  const env = await open([intake('i1', LOCAL, { heads: 100, fed: 5000, milk: 35 }), keplerDay('Группа 99 нетели')]);
  const screens = await collectAllScreensForRow(env, DATE, LOCAL, 'i1');
  for (const fe of [screens.storeFe, screens.journal.fe, screens.card.fe, screens.compare.fe]) assert.equal(fe, 1.4);
  assert.equal(screens.journal.dmi, 25);
  assert.doesNotThrow(() => diagText(env));
});
