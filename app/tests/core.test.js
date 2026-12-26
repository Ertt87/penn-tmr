// Сверка расчётного ядра с Excel.  Запуск:  node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const T = require('../static/core.js');
const Ch = require('../static/charts.js');

const st = T.defaults();
const near = (a, b, msg, eps = 1e-9) => {
  if (b === null || b === undefined) { assert.ok(a === null || a === undefined, `${msg}: ожидалось пусто, получено ${a}`); return; }
  assert.strictEqual(typeof a, 'number', `${msg}: ожидалось число, получено ${typeof a} (${a})`);
  assert.ok(Number.isFinite(a), `${msg}: нечисловое значение ${a}`);
  assert.ok(Math.abs(a - b) < eps, `${msg}: ${a} вместо ${b}`);
};

test('проба из старой таблицы Penn State', () => {
  const c = T.sampleCalc([26, 212, 67, 178]);
  near(c.total, 483, 'сумма');
  [5.383022774327122, 43.89233954451346, 13.871635610766045, 36.85300207039337].forEach((v, i) => near(c.p[i], v, 'сито ' + i));
  near(T.dgm(c.p, st.p.d), 5.939221660888481, 'средний размер');
  near(T.sgm(c.p, st.p.d), 2.462764180800437, 'Sgm');
});

test('таблица 1 Oelberg & Stone (2014): CV по 10 пробам', () => {
  const rows = [[4.5, 56.2, 39.2], [5.6, 55.8, 38.6], [5.6, 55.5, 38.9], [6.8, 55.2, 38.0], [3.4, 57.1, 39.5],
    [3.8, 56.6, 39.6], [5.0, 55.5, 39.5], [4.2, 55.4, 40.4], [2.6, 55.9, 41.5], [3.9, 54.5, 41.5]];
  const s = { kind: 'TMR', samples: rows.map((r, i) => ({ type: 'fresh', point: i + 1, w: [r[0] * 5, r[1] * 5, 75, r[2] * 5 - 75] })) };
  const c = T.sessionCalc(s, st);
  assert.strictEqual(c.n, 10);
  near(c.cv8, 1.32, 'CV 8 мм', 0.02);       // в статье 1,32
  near(c.cvBot, 2.90, 'CV низ', 0.04);      // в статье 2,90
  assert.strictEqual(c.unif, 'Допустимо');
});

test('некорректные пробы не считаются', () => {
  assert.strictEqual(T.sampleCalc([1, 2, 3]), null);
  assert.strictEqual(T.sampleCalc([0, 0, 0, 0]), null);
  assert.strictEqual(T.sampleCalc([10, null, 5, 5]), null);
  const c = T.sessionCalc({ kind: 'TMR', samples: [{ type: 'fresh', w: [10, null, 5, 5] }] }, st);
  assert.strictEqual(c.n, 0);
});

test('нормы Miner: пустая граница поддона не проверяется', () => {
  const s2 = T.defaults(); s2.activeNorm = 'TMR — Miner Institute';
  const c = T.sessionCalc({ kind: 'TMR', samples: [{ type: 'fresh', point: 1, w: [26, 212, 67, 178] }] }, s2);
  assert.strictEqual(c.struct, '19 мм ↑ 8 мм ↓');
});

test('индекс сортировки', () => {
  const s = { kind: 'TMR', samples: [
    { type: 'fresh', point: 1, w: [25, 220, 65, 190] },
    { type: 'ref', hours: 24, refpct: 3, w: [60, 190, 55, 150] }] };
  const c = T.sessionCalc(s, st);
  const po = c.mean[0], pr = c.refRows[0].p[0];
  near(c.refRows[0].index[0], 100 * (po - 0.03 * pr) / (0.97 * po), 'индекс 19 мм');
  assert.ok(c.sort.startsWith('Сортировка: 19 мм +'));
});

const fx = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixture.json'), 'utf8'));

test(`замесы демо-книги совпадают с Excel (${fx.sessions.length} шт.)`, () => {
  for (const { session, expected: e } of fx.sessions) {
    const c = T.sessionCalc(session, st), tag = `${session.date} ${session.group}`;
    assert.strictEqual(c.n, e.n, tag + ' n');
    e.mean.forEach((v, i) => near(c.mean[i], v, `${tag} среднее ${i}`));
    near(c.pef, e.pef, tag + ' pef'); near(c.pendf, e.pendf, tag + ' peNDF'); near(c.dgm, e.dgm, tag + ' dgm');
    near(c.cv19, e.cv19, tag + ' CV19', 1e-8); near(c.cv8, e.cv8, tag + ' CV8', 1e-8); near(c.cvBot, e.cvBot, tag + ' CVниз', 1e-8);
    assert.strictEqual(c.struct, e.struct, tag + ' структура');
    assert.strictEqual(c.unif, e.unif, tag + ' однородность');
    assert.strictEqual(c.nref, e.nref, tag + ' остатков');
    if (e.nref) {
      e.refMean.forEach((v, i) => near(c.refMean[i], v, `${tag} остатки ${i}`));
      e.delta.forEach((v, i) => near(c.delta[i], v, `${tag} разница ${i}`));
      assert.strictEqual(c.sort, e.sort, tag + ' сортировка');
    }
  }
});

test(`потребление демо-книги совпадает с Excel (${fx.intake.length} строк)`, () => {
  const all = T.intakeAll(fx.intake.map(x => x.row), st);
  all.forEach((c, i) => {
    const e = fx.intake[i].expected, tag = `${c.row.date} ${c.row.group}`;
    near(c.feddm, e.feddm, tag + ' роздано СВ');
    near(c.refpct, e.refpct, tag + ' остаток %'); near(c.asfed, e.asfed, tag + ' съедено'); near(c.dmi, e.dmi, tag + ' СВ на голову');
    // В книге то же среднее, что показывает экран: семь предыдущих суток, а пока их меньше двух — вместе с текущими.
    near(c.prevCnt >= 2 ? c.prevAvg7 : c.avg7, e.avg7, tag + ' среднее 7 дн.'); near(c.effDev, e.dev, tag + ' отклонение');
    assert.strictEqual(c.verdict || null, e.verdict, tag + ' оценка остатков');
    assert.strictEqual(c.check, e.check, tag + ' проверка');
  });
});

// ------------------------------------------------------------ промывка навоза и выводы по группе
test('промывка навоза: доли, оценка, проверка ввода', () => {
  const c = T.manureCalc({ date: '2026-11-20', group: 'Г1', w: [30, 50, 120], starch: 4.2, marks: { grainWhole: true, mucin: true } }, st);
  near(c.total, 200, 'сумма'); [15, 25, 60].forEach((v, i) => near(c.p[i], v, 'сито ' + i));
  assert.deepStrictEqual(c.fl, [1, 1, 0]);
  assert.strictEqual(c.verdict, 'верхнее ↑ среднее ↑');
  assert.strictEqual(c.starchHigh, true);
  assert.deepStrictEqual(c.marks, ['целое зерно', 'слизь']);
  const ok = T.manureCalc({ date: '2026-11-20', group: 'Г1', w: [12, 30, 158] }, st);
  assert.strictEqual(ok.verdict, 'В норме'); assert.strictEqual(ok.starchHigh, false);
  assert.strictEqual(T.manureCalc({ date: '2026-11-20', group: 'Г1', w: [10, 20, 100] }, st).fl[2], 0);
  assert.strictEqual(T.manureCalc({ date: '2026-11-20', group: 'Г1', w: [50, 50, 70] }, st).verdict, 'верхнее ↑ среднее ↑ нижнее ↓');
  assert.strictEqual(T.manureCalc({ group: 'Г1', w: [1, 2, 3] }, st).check, 'Нет даты');
  assert.strictEqual(T.manureCalc({ date: '2026-11-20', group: 'Г1', w: [1, null, 3] }, st).valid, false);
  assert.strictEqual(T.manureCalc({ date: '2026-11-20', group: 'Г1', w: [0, 0, 0] }, st).valid, false);
});

// помощники для сценариев
const feed = (date, opt = {}) => {
  const { top = 5, mid = 44, low = 14, n = 10, spread = 0, ndf = 30, refs = null } = opt;
  const samples = [];
  for (let i = 0; i < n; i++) { const m = mid + (i % 2 ? spread : -spread); samples.push({ type: 'fresh', point: i + 1, w: [top * 5, m * 5, low * 5, (100 - top - m - low) * 5] }); }
  if (refs) samples.push({ type: 'ref', hours: 24, refpct: 3, w: refs });
  return { date, group: 'Г1', kind: 'TMR', ndf, samples };
};
const titles = r => r.items.map(x => x.title);

test('выводы: промывок нет / не с чем сопоставить', () => {
  let r = T.groupInsights('Г1', { sessions: [feed('2026-11-19')], intakes: [], manures: [] }, st);
  assert.deepStrictEqual(titles(r), ['Промывок навоза по группе ещё нет']);
  r = T.groupInsights('Г1', { sessions: [feed('2026-11-10')], intakes: [], manures: [{ date: '2026-11-20', group: 'Г1', w: [10, 30, 160] }] }, st);
  assert.deepStrictEqual(titles(r), ['Промывку не с чем сопоставить']);
  assert.strictEqual(r.feedForManure, null);
});

test('выводы: всё согласовано', () => {
  const r = T.groupInsights('Г1', { sessions: [feed('2026-11-19')], intakes: [], manures: [{ date: '2026-11-20', group: 'Г1', w: [10, 30, 160] }] }, st);
  assert.deepStrictEqual(titles(r), ['Корм и навоз согласованы']);
  assert.strictEqual(r.items[0].level, 'good');
  assert.strictEqual(r.feedForManure.s.date, '2026-11-19');
  const r2 = T.groupInsights('Г1', {
    sessions: [feed('2026-11-19')],
    intakes: [{ date: '2026-11-19', group: 'Г1', heads: 100, fed: 5000, dm: 46, ref: 100 }],
    manures: [{ date: '2026-11-20', group: 'Г1', w: [10, 30, 160] }]
  }, st);
  assert.deepStrictEqual(titles(r2), ['Корм, потребление и навоз согласованы']);
});

test('выводы: приоритет вчерашнего просева, нижнее сито и противоречия с кормом', () => {
  const prevFeed = feed('2026-11-19', { top: 5 });
  const sameFeed = feed('2026-11-20', { top: 10 });
  const rPrev = T.groupInsights('Г1', {
    sessions: [prevFeed, sameFeed],
    intakes: [],
    manures: [{ date: '2026-11-20', group: 'Г1', w: [10, 30, 160] }]
  }, st);
  assert.strictEqual(rPrev.feedForManure.s.date, '2026-11-19');

  const stCustom = T.defaults();
  stCustom.m.topMax = 20;
  stCustom.m.midMax = 30;
  stCustom.m.botMin = 60;
  const rBot = T.groupInsights('Г1', {
    sessions: [feed('2026-11-19')],
    intakes: [],
    manures: [{ date: '2026-11-20', group: 'Г1', w: [15, 30, 55] }]
  }, stCustom);
  assert.ok(titles(rBot).includes('Мало остатка на нижнем сите'), titles(rBot));
  assert.ok(!titles(rBot).some(t => /согласованы/.test(t)));

  const rStruct = T.groupInsights('Г1', {
    sessions: [feed('2026-11-19', { top: 12 })],
    intakes: [],
    manures: [{ date: '2026-11-20', group: 'Г1', w: [10, 30, 160] }]
  }, st);
  assert.deepStrictEqual(titles(rStruct), ['Структура корма вне нормы']);

  const rSort = T.groupInsights('Г1', {
    sessions: [feed('2026-11-19', { refs: [70, 190, 55, 150] })],
    intakes: [],
    manures: [{ date: '2026-11-20', group: 'Г1', w: [10, 30, 160] }]
  }, st);
  assert.deepStrictEqual(titles(rSort), ['Коровы сортируют корм']);
});

test('валидация потребления и промывки навоза', () => {
  assert.strictEqual(T.intakeCalc({ date: '2026-11-20', group: 'Г1', heads: 100, fed: 5000, dm: 0, ref: 100 }, st).valid, false);
  assert.strictEqual(T.intakeCalc({ date: '2026-11-20', group: 'Г1', heads: 100, fed: 5000, dm: 120, ref: 100 }, st).valid, false);
  assert.strictEqual(T.intakeCalc({ date: '2026-11-20', group: 'Г1', heads: 100, fed: 5000, dm: 46, ref: -5 }, st).valid, false);
  assert.strictEqual(T.intakeCalc({ date: '2026-11-20', group: 'Г1', heads: 100, fed: 5000, dm: 46, ref: 100, refdm: 105 }, st).valid, false);
  assert.strictEqual(T.manureCalc({ date: '2026-11-20', group: 'Г1', w: [10, 30, 160], starch: -1 }, st).valid, false);
  assert.strictEqual(T.manureCalc({ date: '2026-11-20', group: 'Г1', w: [10, 30, 160], cows: 0 }, st).valid, false);
});

test('выводы: сортировка + крупный остаток', () => {
  const r = T.groupInsights('Г1', { sessions: [feed('2026-11-19', { refs: [70, 190, 55, 150] })], intakes: [], manures: [{ date: '2026-11-20', group: 'Г1', w: [40, 40, 120] }] }, st);
  assert.strictEqual(titles(r)[0], 'Длинное остаётся на столе и выходит в навозе');
  assert.ok(/в остатках 19 мм \+/.test(r.items[0].basis) && /20 %/.test(r.items[0].basis), r.items[0].basis);
});

test('выводы: мелкий корм + крупный остаток', () => {
  const r = T.groupInsights('Г1', { sessions: [feed('2026-11-19', { top: 2, mid: 34, low: 14 })], intakes: [], manures: [{ date: '2026-11-20', group: 'Г1', w: [40, 40, 120] }] }, st);
  assert.strictEqual(titles(r)[0], 'Корму не хватает структуры');
});

test('выводы: структура в норме, а остаток крупный', () => {
  const r = T.groupInsights('Г1', { sessions: [feed('2026-11-19', { ndf: 32 })], intakes: [], manures: [{ date: '2026-11-20', group: 'Г1', w: [40, 30, 130] }] }, st);
  assert.strictEqual(titles(r)[0], 'Причина не в резке');
});

test('выводы: неоднородный замес, зерно и крахмал, слизь, падение потребления', () => {
  const intakes = [];
  for (let d = 12; d <= 19; d++) intakes.push({ date: '2026-11-' + d, group: 'Г1', heads: 100, fed: 5200, dm: 46, ref: 100 });
  intakes.push({ date: '2026-11-20', group: 'Г1', heads: 100, fed: 4600, dm: 46, ref: 100 });
  const r = T.groupInsights('Г1', { sessions: [feed('2026-11-19', { spread: 4 })], intakes,
    manures: [{ date: '2026-11-20', group: 'Г1', w: [15, 35, 150], starch: 5, marks: { grainCracked: true, mucin: true } }] }, st);
  assert.deepStrictEqual(titles(r), ['Сначала смешивание', 'Крахмал уходит в навоз', 'Слизь в навозе', 'Потребление упало']);
  assert.strictEqual(r.items[1].level, 'bad');
  assert.ok(r.intakeForManure.dev < -5);
});

test('выводы: было → стало и чужие группы не мешают', () => {
  const r = T.groupInsights('Г1', {
    sessions: [feed('2026-11-09', { top: 2, mid: 34 }), feed('2026-11-19'), Object.assign(feed('2026-11-19', { top: 12 }), { group: 'Г2' })],
    intakes: [], manures: [{ date: '2026-11-10', group: 'Г1', w: [40, 40, 120] }, { date: '2026-11-20', group: 'Г1', w: [12, 30, 158] }, { date: '2026-11-20', group: 'Г2', w: [80, 60, 60] }] }, st);
  assert.strictEqual(r.compare.prev.date, '2026-11-10'); assert.strictEqual(r.compare.last.date, '2026-11-20');
  near(r.compare.prev.p[0], 20, 'было верхнее'); near(r.compare.last.p[0], 6, 'стало верхнее');
  assert.ok(r.compare.prev.feed.pef < r.compare.last.feed.pef);
  assert.deepStrictEqual(titles(r), ['Корм и навоз согласованы']);
  assert.strictEqual(r.chain.manure.row.date, '2026-11-20');
});

test('near() не принимает null как 0 и отрицательное DMI отклоняется', () => {
  assert.throws(() => near(null, 0, 'null != 0'));
  assert.throws(() => near(NaN, 0, 'NaN != 0'));
  const neg = T.intakeCalc({ date: '2026-11-20', group: 'Г1', heads: 100, fed: 1000, dm: 40, ref: 600, refdm: 80 }, st);
  assert.strictEqual(neg.valid, false);
  assert.match(neg.check, /меньше нуля/);
  assert.strictEqual(T.ruDate('bad'), 'bad');
  assert.strictEqual(Number.isNaN(T.dayNum('bad')), true);
});

test('intakeAll: скользящее окно 7 дней совпадает с эталонным расчётом (включая дубликаты дат)', () => {
  const rows = [];
  for (let i = 0; i < 60; i++) {
    const day = 1 + (i % 25);
    const iso = '2026-10-' + String(day).padStart(2, '0');
    rows.push({ date: iso, group: i % 2 ? 'Г2' : 'Г1', heads: 100, fed: 4800 + (i % 7) * 120, dm: 46, ref: 100 + (i % 5) * 20 });
  }
  // Специально добавим повтор одной даты в одной группе и неупорядоченный порядок
  rows.push({ date: '2026-10-10', group: 'Г1', heads: 100, fed: 5500, dm: 46, ref: 100 });
  const fast = T.intakeAll(rows, st);
  fast.forEach((c) => {
    if (!T.isNum(c.dmi)) return;
    const d = T.dayNum(c.row.date);
    const vals = fast.filter(o => T.isNum(o.dmi) && o.row.group === c.row.group && (d - T.dayNum(o.row.date)) >= 0 && (d - T.dayNum(o.row.date)) <= 6).map(o => o.dmi);
    const expAvg = T.mean(vals);
    near(c.avg7, expAvg, `${c.row.date} ${c.row.group} avg7`, 1e-12);
    near(c.dev, (c.dmi / expAvg - 1) * 100, `${c.row.date} ${c.row.group} dev`, 1e-12);
  });
});

test('графики: разрыв линии на null и учёт bands в bars()', () => {
  const svgLine = Ch.line({
    title: 'Тест разрыва',
    labels: ['1', '2', '3', '4', '5'],
    series: [{ name: 'ряд', color: '#1F4D3A', vals: [10, 20, null, 30, 40] }]
  });
  const polylines = svgLine.match(/<polyline\b/g) || [];
  assert.strictEqual(polylines.length, 2, 'null должен разрывать polyline на 2 сегмента');
  assert.ok(svgLine.includes('aria-label="Тест разрыва"'));

  const svgBars = Ch.bars({
    title: 'Остатки',
    labels: ['1', '2'],
    bands: [{ from: 1, to: 10 }],
    series: [{ name: 'остаток', color: '#1F4D3A', vals: [0.5, 0.8] }]
  });
  assert.ok(svgBars.includes('opacity="0.12"'), 'зона нормы должна отображаться');
  // При учёте bands (до 10) верхняя граница шкалы >= 10, а не ~1
  assert.ok(svgBars.includes('>10<') || svgBars.includes('>12<') || svgBars.includes('>15<') || svgBars.includes('>20<'), svgBars);
});

// ------------------------------------------------------------ сухое вещество основных кормов (Penn State Extension)
test('СВ кормов: нормы Penn State Extension (табл. 4 + TMR)', () => {
  assert.deepStrictEqual([T.dmNormFor('Кукурузный силос', 'bunker').lo, T.dmNormFor('Кукурузный силос', 'bunker').hi], [30, 35]);
  assert.deepStrictEqual([T.dmNormFor('Кукурузный силос', 'bag').lo, T.dmNormFor('Кукурузный силос', 'bag').hi], [30, 40]);
  assert.deepStrictEqual([T.dmNormFor('Сенаж (люцерна / бобовые)', 'bunker').lo, T.dmNormFor('Сенаж (люцерна / бобовые)', 'bunker').hi], [30, 35]);
  assert.deepStrictEqual([T.dmNormFor('Сенаж (люцерна / бобовые)', 'bag').lo, T.dmNormFor('Сенаж (люцерна / бобовые)', 'bag').hi], [30, 40]);
  assert.deepStrictEqual([T.dmNormFor('Сенаж (люцерна / бобовые)', 'balage').lo, T.dmNormFor('Сенаж (люцерна / бобовые)', 'balage').hi], [40, 55]);
  assert.deepStrictEqual([T.dmNormFor('Зерносенаж (однолетние)', 'bunker').lo, T.dmNormFor('Зерносенаж (однолетние)', 'bunker').hi], [30, 40]);
  assert.deepStrictEqual([T.dmNormFor('Зерносенаж (однолетние)', 'balage').lo, T.dmNormFor('Зерносенаж (однолетние)', 'balage').hi], [40, 55]);
  assert.deepStrictEqual([T.dmNormFor('Дроблёная солома', '').lo, T.dmNormFor('Дроблёная солома', '').hi], [84, 92]);
  assert.deepStrictEqual([T.dmNormFor('Готовый TMR', 'bunker').lo, T.dmNormFor('Готовый TMR', 'bunker').hi], [45, 55]);
  const stTmrH = T.defaults();
  assert.deepStrictEqual([T.dmNormFor('Готовый TMR', '', null, 'Телята 3–6 мес.', stTmrH).lo, T.dmNormFor('Готовый TMR', '', null, 'Телята 3–6 мес.', stTmrH).hi], [50, 85]);
  assert.deepStrictEqual([T.dmNormFor('Готовый TMR', '', null, 'Молодняк 6–9 мес.', stTmrH).lo, T.dmNormFor('Готовый TMR', '', null, 'Молодняк 6–9 мес.', stTmrH).hi], [45, 65]);
  // Свои границы перекрывают Penn State
  const custom = T.dmNormFor('Кукурузный силос', 'bunker', { minDm: 32, maxDm: 38 });
  assert.strictEqual(custom.lo, 32);
  assert.strictEqual(custom.hi, 38);
  assert.strictEqual(custom.custom, true);
});

test('СВ кормов: сушка (с тарой и без), повторности, поправка навески в миксере и валидация', () => {
  // Без тары: 31.8 / 100 = 31.8 %, рацион 35 %, отклонение -3.2 п.п. -> нужна корректировка
  const c1 = T.dmCalc({
    date: '2026-11-28', feed: 'Траншея 1', crop: 'Кукурузный силос', storage: 'bunker',
    method: 'dry', reps: [{ tare: 0, wet: 100, dry: 31.8 }], rationDm: 35, batchKg: 3200
  }, st);
  assert.strictEqual(c1.valid, true);
  near(c1.dm, 31.8, 'СВ %');
  near(c1.moisture, 68.2, 'влажность %');
  near(c1.delta, -3.2, 'отклонение');
  near(c1.factor, 35 / 31.8, 'коэффициент');
  near(c1.newBatchKg, 3200 * 35 / 31.8, 'новая загрузка кг');
  assert.strictEqual(c1.needsAdj, true);
  assert.strictEqual(c1.opStatus, 'Нужна корректировка');
  assert.strictEqual(c1.normStatus, 'В норме');

  // С тарой и 2 повторностями (с большим разбросом > 2 п.п.)
  const c2 = T.dmCalc({
    date: '2026-11-28', feed: 'Яма 2', crop: 'Сенаж (люцерна / бобовые)', storage: 'bunker',
    method: 'dry', reps: [{ tare: 140, wet: 240, dry: 176 }, { tare: 140, wet: 240, dry: 180 }],
    rationDm: 37, applied: false
  }, st);
  assert.strictEqual(c2.valid, true);
  near(c2.dm, 38, 'среднее по 2 повторностям (36 и 40)');
  near(c2.spread, 4, 'разброс');
  assert.strictEqual(c2.repWarn, true);
  assert.strictEqual(c2.opStatus, 'В допуске');
  assert.strictEqual(c2.normStatus, 'Выше нормы (сухой)');
  assert.match(c2.riskHint, /35 %/);

  // Готовый % (БИК / лаб) для TMR ниже 45 %
  const c3 = T.dmCalc({
    date: '2026-11-28', feed: 'TMR Группа 1', crop: 'Готовый TMR', method: 'direct', dm: 43.2, rationDm: 46, applied: true
  }, st);
  assert.strictEqual(c3.valid, true);
  assert.strictEqual(c3.opStatus, 'Скорректировано');
  assert.strictEqual(c3.normStatus, 'Ниже нормы (влажный)');
  assert.match(c3.riskHint, /45 %/);

  // Невалидные вводы
  assert.strictEqual(T.dmCalc({ date: '2026-11-28', feed: 'Т1', method: 'dry', reps: [{ tare: 100, wet: 150, dry: 160 }] }, st).valid, false);
  assert.strictEqual(T.dmCalc({ date: '2026-11-28', feed: 'Т1', method: 'dry', reps: [{ tare: 100, wet: 90, dry: 90 }] }, st).valid, false);
  assert.strictEqual(T.dmCalc({ date: '2026-11-28', feed: 'Т1', method: 'direct', dm: 105 }, st).valid, false);
  assert.strictEqual(T.dmCalc({ date: '2026-11-28', feed: 'Т1', method: 'direct', dm: 0 }, st).valid, false);
});

test('СВ кормов: dmBoard (просрочка и корректировка) и сводка dmSummaryText', () => {
  const st2 = T.defaults();
  st2.feeds = [
    { name: 'Траншея 1', crop: 'Кукурузный силос', storage: 'bunker', rationDm: 35 },
    { name: 'Траншея 2', crop: 'Сенаж (злаки / травы)', storage: 'bag', rationDm: 36 }
  ];
  const recs = [
    { id: 'd1', kind: 'dm', data: { date: '2026-11-28', feed: 'Траншея 1', crop: 'Кукурузный силос', storage: 'bunker', method: 'direct', dm: 31.5, rationDm: 35, batchKg: 3000 } },
    { id: 'd2', kind: 'dm', data: { date: '2026-11-20', feed: 'Траншея 2', crop: 'Сенаж (злаки / травы)', storage: 'bag', method: 'direct', dm: 36.2, rationDm: 36 } }
  ];
  const board = T.dmBoard(recs, st2, '2026-11-28');
  assert.strictEqual(board.length, 2);
  assert.strictEqual(board[0].needsAdj, true);
  assert.strictEqual(board[0].stale, false);
  assert.strictEqual(board[1].needsAdj, false);
  assert.strictEqual(board[1].stale, true);

  const txt = T.dmSummaryText('2026-11-28', [{ data: recs[0].data, calc: T.dmCalc(recs[0].data, st2, st2.feeds[0]) }], st2);
  assert.match(txt, /СВ кормов · 28\.11\.2026/);
  assert.match(txt, /Траншея 1: 31,5 %/);
  assert.match(txt, /нужна корректировка/);
});

test('Дроблёная солома: нормы Univ. of Guelph / Cornell PRO-DAIRY и оценка структуры', () => {
  const st = T.defaults();
  assert.ok(T.KINDS.includes('Дроблёная солома'));
  assert.deepStrictEqual(st.forage['Дроблёная солома'], [5, 25, 30, 50, 20, 35, null, 20]);

  const good = T.sessionCalc({
    kind: 'Дроблёная солома',
    samples: [{ type: 'fresh', point: 1, w: [30, 80, 56, 34] }] // 15 / 40 / 28 / 17 %
  }, st);
  assert.strictEqual(good.kind, 'Дроблёная солома');
  assert.strictEqual(good.struct, 'В норме');
  assert.deepStrictEqual(good.fl, [0, 0, 0, 0]);

  const bad = T.sessionCalc({
    kind: 'Дроблёная солома',
    samples: [{ type: 'fresh', point: 1, w: [64, 44, 44, 48] }] // 32 / 22 / 22 / 24 %
  }, st);
  assert.strictEqual(bad.struct, '19 мм ↑ 8 мм ↓ поддон ↑');
  assert.deepStrictEqual(bad.fl, [1, -1, 0, 1]);

  // Проверка ошибки для готового TMR без группы
  const noGrp = T.dmCalc({ date: '2026-11-28', crop: 'Готовый TMR', feed: '', method: 'direct', dm: 47 }, st);
  assert.strictEqual(noGrp.valid, false);
  assert.strictEqual(noGrp.check, 'Выберите группу коров для TMR');
});

test('Рекомендуемые навески пробы, связка культур и СВ дроблёной соломы', () => {
  const st = T.defaults();
  assert.deepStrictEqual({ min: T.sampleWeightRange('TMR', st).min, max: T.sampleWeightRange('TMR', st).max }, { min: 350, max: 550 });
  assert.deepStrictEqual({ min: T.sampleWeightRange('Кукурузный силос', st).min, max: T.sampleWeightRange('Кукурузный силос', st).max }, { min: 250, max: 500 });
  assert.deepStrictEqual({ min: T.sampleWeightRange('Сенаж', st).min, max: T.sampleWeightRange('Сенаж', st).max }, { min: 250, max: 500 });
  assert.deepStrictEqual({ min: T.sampleWeightRange('Дроблёная солома', st).min, max: T.sampleWeightRange('Дроблёная солома', st).max }, { min: 60, max: 150 });

  // Силос 200 г -> предупреждение о навеске; солома 100 г -> норма навески
  const lowSil = T.sessionCalc({ kind: 'Кукурузный силос', samples: [{ type: 'fresh', point: 1, w: [10, 110, 50, 10] }] }, st);
  assert.strictEqual(lowSil.rows[0].weightWarn, true);
  assert.ok(lowSil.notes.some(n => n.includes('250–500 г')));

  const okStraw = T.sessionCalc({ kind: 'Дроблёная солома', samples: [{ type: 'fresh', point: 1, w: [15, 40, 28, 17] }] }, st);
  assert.strictEqual(okStraw.rows[0].weightWarn, false);

  // Двусторонний маппинг культур <-> видов просева
  assert.strictEqual(T.kindForCrop('Кукурузный силос'), 'Кукурузный силос');
  assert.strictEqual(T.kindForCrop('Сенаж (люцерна / бобовые)'), 'Сенаж');
  assert.strictEqual(T.kindForCrop('Дроблёная солома'), 'Дроблёная солома');
  assert.strictEqual(T.kindForCrop('Готовый TMR'), 'TMR');
  assert.strictEqual(T.kindForCrop('Другой корм'), null);
  assert.deepStrictEqual(T.cropsForKind('Кукурузный силос'), ['Кукурузный силос']);

  // СВ дроблёной соломы 84–92 % и отсутствие ложного stale без замеров
  assert.ok(T.DM_CROPS.includes('Дроблёная солома'));
  const strawDm = T.dmCalc({ date: '2026-11-28', feed: 'Солома 1', crop: 'Дроблёная солома', storage: '', method: 'direct', dm: 91.0 }, st);
  assert.strictEqual(strawDm.valid, true);
  assert.strictEqual(strawDm.normStatus, 'В норме');
  const strawWet = T.dmCalc({ date: '2026-11-28', feed: 'Солома 1', crop: 'Дроблёная солома', storage: '', method: 'direct', dm: 79.0 }, st);
  assert.strictEqual(strawWet.normStatus, 'Ниже нормы (влажный)');
  assert.match(strawWet.riskHint, /84 %/);

  const stBoard = T.defaults();
  stBoard.feeds = [{ name: 'Солома склад', crop: 'Дроблёная солома', storage: '' }];
  const brd = T.dmBoard([], stBoard, '2026-11-28');
  assert.strictEqual(brd.length, 1);
  assert.strictEqual(brd[0].stale, false);
});

// ------------------------------------------------------------ обход группы: жвачка + балл навоза (1–5)
test('Обход группы: расчёт жвачки, балла навоза 1–5 и валидация', () => {
  const st = T.defaults();

  // Автоопределение стадии
  assert.strictEqual(T.walkDefaultStage('Дойная 1'), 'lact');
  assert.strictEqual(T.walkDefaultStage('Сухостой 2'), 'dry2');
  assert.strictEqual(T.walkDefaultStage('Нетели перед отёлом'), 'dry2');

  // Только жвачка: 21/30 = 70 %, 62 жевания -> В норме
  const rumOnly = T.walkCalc({ date: '2026-11-30', group: 'Д1', chewing: 21, resting: 9, chewsPerBolus: 62 }, st);
  assert.strictEqual(rumOnly.valid, true);
  assert.strictEqual(rumOnly.hasRum, true);
  assert.strictEqual(rumOnly.hasScore, false);
  near(rumOnly.rumPct, 70, 'жвачка %');
  assert.strictEqual(rumOnly.rumVerdict, 'В норме');
  assert.strictEqual(rumOnly.rumLowSample, false);
  assert.strictEqual(rumOnly.bolusFl, 0);
  assert.strictEqual(rumOnly.level, 'good');

  // Только навоз сухостоя: средний балл 3.4 -> В норме (3.0–3.8)
  const dryScore = T.walkCalc({ date: '2026-11-30', group: 'Сухостой 1', scores: [0, 1, 9, 10, 0] }, st);
  assert.strictEqual(dryScore.valid, true);
  assert.strictEqual(dryScore.stage, 'dry1');
  assert.strictEqual(dryScore.hasRum, false);
  assert.strictEqual(dryScore.hasScore, true);
  near(dryScore.scoreAvg, 3.45, 'ср. балл сухостоя');
  assert.strictEqual(dryScore.scoreVerdict, 'В норме');
  assert.strictEqual(dryScore.level, 'good');

  // Разброс баллов (много 1-2 и 4-5 одновременно) -> Разброс баллов (warn)
  const varied = T.walkCalc({ date: '2026-11-30', group: 'Д1', stage: 'lact', scores: [0, 5, 10, 5, 0] }, st);
  assert.strictEqual(varied.varied, true);
  near(varied.loosePct, 25, '1-2 балла %');
  near(varied.firmPct, 25, '4-5 баллов %');
  assert.strictEqual(varied.scoreVerdict, 'Разброс баллов');
  assert.strictEqual(varied.level, 'warn');

  // Риск ацидоза: низкая жвачка (< 50 %) + жидкий навоз
  const acid = T.walkCalc({
    date: '2026-11-30', group: 'Д1', stage: 'lact', afterFeedHours: 2,
    chewing: 12, resting: 18, chewsPerBolus: 44, scores: [3, 9, 8, 0, 0], comment: 'Слишком мелко'
  }, st);
  assert.strictEqual(acid.rumVerdict, 'Низкая жвачка');
  assert.strictEqual(acid.bolusFl, -2);
  assert.strictEqual(acid.scoreVerdict, 'Жидкий навоз');
  assert.strictEqual(acid.level, 'bad');
  const txt = T.walkSummaryText({
    date: '2026-11-30', group: 'Д1', afterFeedHours: 2, comment: 'Слишком мелко'
  }, acid, st);
  assert.match(txt, /Обход группы · 30\.11\.2026 · Д1 · через 2 ч/);
  assert.match(txt, /Жвачка: 40 %/);
  assert.match(txt, /Навоз \(1–5\): ср\. балл 2,25/);

  // Невалидные записи
  assert.strictEqual(T.walkCalc({ date: '2026-11-30', group: 'Д1', scores: [0, 0, 0, 0, 0] }, st).valid, false);
  assert.strictEqual(T.walkCalc({ date: '2026-11-30', group: 'Д1', chewing: -1 }, st).valid, false);
  assert.strictEqual(T.walkCalc({ date: '2026-11-30', group: 'Д1', chewing: 10, afterFeedHours: 30 }, st).valid, false);
  assert.strictEqual(T.walkCalc({ date: '2026-11-30', group: 'Д1', chewing: 10, chewsPerBolus: 5 }, st).valid, false);
});

test('groupInsights: перекрёстные выводы для обхода группы (СХКР, разброс баллов, согласие)', () => {
  const st = T.defaults();
  const fineSession = {
    date: '2026-11-30', group: 'Д1', kind: 'TMR', ndf: 30,
    samples: [
      { type: 'fresh', point: 1, w: [5, 100, 100, 295] },
      { type: 'fresh', point: 2, w: [5, 100, 100, 295] }
    ]
  };
  const gAcid = T.groupInsights('Д1', {
    sessions: [fineSession],
    intakes: [],
    walks: [{ date: '2026-11-30', group: 'Д1', stage: 'lact', chewing: 12, resting: 18, chewsPerBolus: 45, scores: [3, 9, 8, 0, 0] }],
    manures: []
  }, st);
  assert.ok(gAcid.chain.walk, 'chain.walk должен быть заполнен');
  assert.ok(gAcid.items.some(it => it.level === 'bad' && /Риск ацидоза/.test(it.title)), 'должен выявить риск ацидоза');

  const okSession = {
    date: '2026-11-30', group: 'Д2', kind: 'TMR',
    samples: [1, 2, 3, 4, 5].map(pt => ({ type: 'fresh', point: pt, w: [25, 200, 75, 175] }))
  };
  const gVar = T.groupInsights('Д2', {
    sessions: [okSession],
    intakes: [],
    walks: [{ date: '2026-11-30', group: 'Д2', stage: 'lact', chewing: 21, resting: 9, scores: [0, 5, 10, 5, 0] }],
    manures: []
  }, st);
  assert.ok(gVar.items.some(it => it.level === 'warn' && /Разброс консистенции/.test(it.title)));

  const gOk = T.groupInsights('Д2', {
    sessions: [okSession],
    intakes: [],
    walks: [{ date: '2026-11-30', group: 'Д2', stage: 'lact', chewing: 21, resting: 9, chewsPerBolus: 60, scores: [0, 2, 16, 2, 0] }],
    manures: []
  }, st);
  assert.ok(gOk.items.some(it => it.level === 'good' && /Корм и обход группы согласованы/.test(it.title)));
});

test('v1.8: защита от склейки эпох — обход не цепляет просев месячной давности', () => {
  const st = T.defaults();
  const staleFeed = {
    date: '2026-10-01', group: 'Д1', kind: 'TMR', ndf: 30,
    samples: [
      { type: 'fresh', point: 1, w: [5, 100, 100, 295] },
      { type: 'fresh', point: 2, w: [5, 100, 100, 295] }
    ]
  };
  const gOkWalk = T.groupInsights('Д1', {
    sessions: [staleFeed],
    intakes: [],
    walks: [{ date: '2026-11-30', group: 'Д1', stage: 'lact', chewing: 21, resting: 9, chewsPerBolus: 60, scores: [0, 2, 16, 2, 0] }],
    manures: [],
    dms: []
  }, st);
  assert.ok(gOkWalk.items.some(it => it.level === 'good' && /Обход группы в норме/.test(it.title)));
  assert.ok(!gOkWalk.items.some(it => /Корм и обход группы согласованы/.test(it.title)));

  const gBadWalk = T.groupInsights('Д1', {
    sessions: [staleFeed],
    intakes: [],
    walks: [{ date: '2026-11-30', group: 'Д1', stage: 'lact', chewing: 10, resting: 20, chewsPerBolus: 40, scores: [5, 10, 5, 0, 0] }],
    manures: [],
    dms: []
  }, st);
  assert.ok(gBadWalk.items.some(it => it.level === 'bad' && /Риск ацидоза/.test(it.title)));
  const acidItem = gBadWalk.items.find(it => /Риск ацидоза/.test(it.title));
  assert.ok(!/01\.10\.2026/.test(acidItem.basis || ''), 'устаревший просев не должен попадать в основание');
});

test('v1.8: СВ кормов в groupInsights и бездрейфовый targetDmKg', () => {
  const st = T.defaults();
  st.feeds = [
    { name: 'Силос 1', crop: 'Кукурузный силос', storage: 'bunker', rationDm: 34, targetDmKg: 680 },
    { name: 'TMR · Д1', crop: 'Готовый TMR', group: 'Д1', rationDm: 50 }
  ];
  const g = T.groupInsights('Д1', {
    sessions: [],
    intakes: [],
    walks: [],
    manures: [],
    dms: [
      { date: '2026-11-29', feed: 'TMR · Д1', crop: 'Готовый TMR', group: 'Д1', method: 'direct', dm: 58, rationDm: 50 },
      { date: '2026-11-29', feed: 'Силос 1', crop: 'Кукурузный силос', storage: 'bunker', method: 'direct', dm: 30, rationDm: 34, applied: false }
    ]
  }, st);
  assert.ok(g.items.some(it => /Сухой TMR/i.test(it.title)), 'должно предупредить о сухом TMR (> 55 %)');
  assert.ok(g.items.some(it => /Не скорректировано СВ основных кормов в миксере/i.test(it.title)), 'должно предупредить о траншее без корректировки');

  const dmStep1 = T.dmCalc({ date: '2026-11-29', feed: 'Силос 1', crop: 'Кукурузный силос', method: 'direct', dm: 30, rationDm: 34 }, st, st.feeds[0]);
  assert.strictEqual(dmStep1.targetDmKg, 680);
  assert.strictEqual(Math.round(dmStep1.newBatchKg), Math.round(680 / 0.30));

  const stAfter1 = { ...st, feeds: [{ ...st.feeds[0], rationDm: 30 }] };
  const dmStep2 = T.dmCalc({ date: '2026-11-30', feed: 'Силос 1', crop: 'Кукурузный силос', method: 'direct', dm: 34, rationDm: 30 }, stAfter1, stAfter1.feeds[0]);
  assert.strictEqual(dmStep2.targetDmKg, 680);
  assert.strictEqual(Math.round(dmStep2.newBatchKg), 2000, 'повторный пересчёт назад к 34 % не должен накапливать дрейф');
});

test('v1.8: несмещённая 7-дневная база prevAvg7/effDev и физиологические нормы остатков', () => {
  const st = T.defaults();
  const rows = [];
  for (let d = 24; d <= 29; d++) {
    rows.push({ date: `2026-11-${d}`, group: 'Д1', heads: 100, fed: 5000, dm: 50, ref: 200 }); // fed=2500 СВ, ref=100 СВ -> 24 кг СВ/гол
  }
  // Резкое падение -15 % в последний день: 20.4 кг СВ/гол
  rows.push({ date: '2026-11-30', group: 'Д1', heads: 100, fed: 4280, dm: 50, ref: 200 }); // 2140-100 = 2040 -> 20.4
  const calc = T.intakeAll(rows, st);
  const last = calc[calc.length - 1];
  assert.ok(last.prevCnt >= 6);
  assert.ok(Math.abs(last.prevAvg7 - 24) < 0.05);
  assert.ok(Math.abs(last.prevDev - (-15)) < 0.2, `ожидалось ~ -15 %, получено ${last.prevDev}`);
  assert.ok(Math.abs(last.effDev - last.prevDev) < 1e-6);

  assert.strictEqual(T.intakeDefaultStage('Новотельная 1'), 'fresh');
  assert.strictEqual(T.intakeDefaultStage('Сухостой 2'), 'dry2');
  assert.strictEqual(T.intakeDefaultStage('Высокоудойная 1'), 'lact');

  const cFresh = T.intakeCalc({ date: '2026-11-30', group: 'Новотельная', stage: 'fresh', heads: 100, fed: 5000, dm: 50, ref: 200 }, st);
  assert.strictEqual(cFresh.verdict, 'В норме'); // 4 % в цели 3–5 %
  const cLact = T.intakeCalc({ date: '2026-11-30', group: 'Д1', stage: 'lact', heads: 100, fed: 5000, dm: 50, ref: 200 }, st);
  assert.strictEqual(cLact.verdict, 'Много остатков'); // 4 % > 3 %
  const cDry = T.intakeCalc({ date: '2026-11-30', group: 'Сухостой', stage: 'dry', heads: 100, fed: 4000, dm: 50, ref: 100 }, st);
  assert.strictEqual(cDry.verdict, 'Много остатков'); // 2.5 % > 2 %
});

test('v1.8: индекс сортировки с поправкой на refdm, отсечка SI >= 0 и pef8 / peNDF8', () => {
  const st = T.defaults();
  const baseSamples = [
    { type: 'fresh', point: 1, w: [50, 200, 150, 100] },
    { type: 'fresh', point: 2, w: [50, 200, 150, 100] }
  ];
  const refSampleBase = { type: 'ref', refpct: 4, w: [100, 150, 100, 150] };
  const sNoDm = T.sessionCalc({ date: '2026-11-30', group: 'Д1', kind: 'TMR', dm: 45, ndf: 30, samples: [...baseSamples, refSampleBase] }, st);
  const sWithDm = T.sessionCalc({
    date: '2026-11-30', group: 'Д1', kind: 'TMR', dm: 45, ndf: 30,
    samples: [...baseSamples, { ...refSampleBase, refdm: 60 }]
  }, st);
  assert.strictEqual(sNoDm.refRows[0].dmAdjusted, false);
  assert.strictEqual(sWithDm.refRows[0].dmAdjusted, true);
  assert.notStrictEqual(sWithDm.refRows[0].index[0], sNoDm.refRows[0].index[0]);
  assert.ok(sNoDm.pef8 > 0 && sNoDm.pef > sNoDm.pef8);
  assert.ok(Math.abs(sNoDm.pendf8 - (30 * sNoDm.pef8 / 100)) < 1e-6);

  // Отсечка отрицательного SI на поддоне (индекс 3) при высоком refpct и концентрированных отходах
  const sClamp = T.sessionCalc({
    date: '2026-11-30', group: 'Д1', kind: 'TMR',
    samples: [...baseSamples, { type: 'ref', refpct: 60, w: [5, 10, 20, 465] }]
  }, st);
  assert.strictEqual(sClamp.refRows[0].index[3], 0);
  assert.strictEqual(sClamp.refRows[0].indexClamped, true);

  // Зерно на сите 4 мм (p[2] > 20 %, pef8 < 45 %)
  const sGrain = T.sessionCalc({
    date: '2026-11-30', group: 'Д1', kind: 'TMR',
    samples: [
      { type: 'fresh', point: 1, w: [25, 125, 160, 190] }, // 5 / 25 / 32 / 38 % -> p[2]=32 > 20, pef8=30 < 45
      { type: 'fresh', point: 2, w: [25, 125, 160, 190] }
    ]
  }, st);
  assert.ok(sGrain.notes.some(n => /4\s*мм/i.test(n)), 'должна появиться заметка про сито 4 мм (зерно)');
});

test('v1.8: суточная агрегация загрузок dayFeedSummary и синтез обхода с промывкой', () => {
  const st = T.defaults();
  const load1Bad = {
    date: '2026-11-30', group: 'Д1', loadNo: 1, kind: 'TMR',
    samples: [
      { type: 'fresh', point: 1, w: [50, 200, 150, 100] },
      { type: 'fresh', point: 2, w: [200, 100, 100, 100] },
      { type: 'fresh', point: 3, w: [50, 220, 130, 100] },
      { type: 'fresh', point: 4, w: [150, 120, 130, 100] },
      { type: 'fresh', point: 5, w: [50, 210, 140, 100] }
    ]
  };
  const load2Good = {
    date: '2026-11-30', group: 'Д1', loadNo: 2, kind: 'TMR',
    samples: [1, 2, 3, 4, 5].map(pt => ({ type: 'fresh', point: pt, w: [25, 200, 75, 175] }))
  };
  const day = T.dayFeedSummary([
    { s: load1Bad, c: T.sessionCalc(load1Bad, st) },
    { s: load2Good, c: T.sessionCalc(load2Good, st) }
  ], st);
  assert.strictEqual(day.count, 2);
  assert.strictEqual(day.c.unif, 'Неоднородно');

  // Промывка "В норме", но в обходе сильный разброс баллов навоза + обе флага сита навоза не теряются
  const gSynth = T.groupInsights('Д1', {
    sessions: [load2Good],
    intakes: [],
    walks: [{ date: '2026-11-30', group: 'Д1', stage: 'lact', chewing: 21, resting: 9, scores: [0, 5, 10, 5, 0] }],
    manures: [{ date: '2026-11-30', group: 'Д1', w: [10, 25, 165] }], // 5 / 12.5 / 82.5 -> В норме
    dms: []
  }, st);
  assert.ok(gSynth.items.some(it => /Сборная промывка скрыла разброс/i.test(it.title)));

  // Одновременное превышение верхнего и среднего сита навоза
  const gMan = T.groupInsights('Д1', {
    sessions: [load2Good],
    intakes: [],
    walks: [],
    manures: [{ date: '2026-11-30', group: 'Д1', w: [40, 60, 100] }], // 20 % / 30 % / 50 % -> top > 10 AND mid > 20
    dms: []
  }, st);
  const manItem = gMan.items.find(it => it.basis && /верхнем сите/i.test(it.basis));
  assert.ok(manItem && /среднем сите/i.test(manItem.basis), 'ошибка по среднему ситу не должна теряться при превышении верхнего');
});

test('v1.9: профильные выводы sessionHints для силоса, сенажа и TMR', () => {
  const st = T.defaults();
  const silage = T.sessionCalc({
    date: '2026-11-30', group: 'Яма 1', kind: 'Кукурузный силос',
    samples: [{ type: 'fresh', point: 1, w: [80, 140, 120, 60] }] // 20 % / 35 % / 30 % / 15 % -> 19 мм ↑, 8 мм ↓, поддон ↑
  }, st);
  const hSil = T.sessionHints(silage, st);
  assert.doesNotMatch(hSil.struct, /сена и соломы|смешивани/i);
  assert.match(hSil.struct, /комбайн|ТДР/i);

  const haylage = T.sessionCalc({
    date: '2026-11-30', group: 'Траншея 2', kind: 'Сенаж',
    samples: [{ type: 'fresh', point: 1, w: [100, 140, 100, 60] }] // 25 % / 35 % / 25 % / 15 % -> 19 мм ↑, 8 мм ↓, 4 мм ↓, поддон ↑
  }, st);
  const hHay = T.sessionHints(haylage, st);
  assert.doesNotMatch(hHay.struct, /сена и соломы|смешивани/i);
  assert.match(hHay.struct, /подборщика|валка/i);

  const tmrBad = T.sessionCalc({
    date: '2026-11-30', group: 'Д1', kind: 'TMR',
    samples: [{ type: 'fresh', point: 1, w: [100, 200, 100, 100] }] // 19 мм = 20 % ↑
  }, st);
  const hTmr = T.sessionHints(tmrBad, st);
  assert.match(hTmr.struct, /сена и соломы/i);
});

test('v1.9: типы групп в справочнике (Новотел, Дойные, Сух 1, Сух 2) и автонорма', () => {
  const st = T.defaults();
  st.groupTypes = { 'Г1': 'dry2', 'Г2': 'fresh', 'Секция 5': 'dry1' };
  assert.strictEqual(T.groupTypeFor('Г1', st), 'dry2');
  assert.strictEqual(T.groupTypeFor('Г2', st), 'fresh');
  assert.strictEqual(T.groupTypeFor('Секция 5', st), 'dry1');
  assert.strictEqual(T.groupTypeFor('Сух 2 поздний', null), 'dry2');
  assert.strictEqual(T.groupTypeFor('Сух 1 ранний', null), 'dry1');

  // При наличии записи в groupTypes её тип приоритетнее сохранённого stage в записи
  const intDry2 = T.intakeCalc({ date: '2026-11-30', group: 'Г1', stage: 'lact', heads: 100, fed: 5000, dm: 50, ref: 150 }, st);
  assert.strictEqual(intDry2.stage, 'dry2');
  assert.deepStrictEqual(intDry2.refNorm, [2, 4]);
  assert.strictEqual(intDry2.verdict, 'В норме'); // 3 % в диапазоне 2–4 %

  const intDry1 = T.intakeCalc({ date: '2026-11-30', group: 'Секция 5', heads: 100, fed: 5000, dm: 50, ref: 150 }, st);
  assert.strictEqual(intDry1.stage, 'dry1');
  assert.strictEqual(intDry1.verdict, 'Много остатков'); // 3 % > 2 %

  const intFresh = T.intakeCalc({ date: '2026-11-30', group: 'Г2', heads: 100, fed: 5000, dm: 50, ref: 200 }, st);
  assert.strictEqual(intFresh.stage, 'fresh');
  assert.strictEqual(intFresh.verdict, 'В норме'); // 4 % в цели 3–5 %

  const wkDry2 = T.walkCalc({ date: '2026-11-30', group: 'Г1', stage: 'lact', scores: [0, 0, 12, 8, 0] }, st); // avg 3.4
  assert.strictEqual(wkDry2.stage, 'dry2');
  assert.deepStrictEqual(wkDry2.scoreNorm, [2.8, 3.5]);
  assert.strictEqual(wkDry2.scoreVerdict, 'В норме');

  const wkLact = T.walkCalc({ date: '2026-11-30', group: 'Дойная 3', scores: [0, 0, 12, 8, 0] }, st); // avg 3.4 > 3.2
  assert.strictEqual(wkLact.stage, 'lact');
  assert.strictEqual(wkLact.scoreVerdict, 'Выше нормы (густоват)');
});

test('v2.0: 4 возраста молодняка (нормы сит, остатков, жвачки и навоза)', () => {
  const st = T.defaults();
  assert.strictEqual(T.groupTypeFor('Телята 3–6 мес.', null), 'heif_3_6');
  assert.strictEqual(T.groupTypeFor('Молодняк 6-9', null), 'heif_6_9');
  assert.strictEqual(T.groupTypeFor('Тёлки 9–12 мес.', null), 'heif_9_12');
  assert.strictEqual(T.groupTypeFor('Старшие тёлки > 12', null), 'heif_12');
  assert.strictEqual(T.groupTypeFor('Нетели', null), 'heif_12');
  assert.strictEqual(T.groupTypeFor('Нетели перед отёлом', null), 'dry2');
  assert.strictEqual(T.groupTypeFor('Секция 14-1', null), 'lact');

  st.groupTypes = { 'Гр Т1': 'heif_3_6', 'Гр Т2': 'heif_6_9', 'Гр Т3': 'heif_9_12', 'Гр Т4': 'heif_12' };

  // Остатки
  assert.deepStrictEqual(T.intakeRefNormFor('heif_3_6', st), [2, 4]);
  assert.strictEqual(T.intakeCalc({ date: '2026-11-30', group: 'Гр Т1', heads: 50, fed: 1000, dm: 55, ref: 30 }, st).verdict, 'В норме'); // 3 % in 2..4 %
  assert.strictEqual(T.intakeCalc({ date: '2026-11-30', group: 'Гр Т3', heads: 50, fed: 1000, dm: 48, ref: 30 }, st).verdict, 'Много остатков'); // 3 % > 2 %

  // Жвачка и навоз: у 3–6 мес. 52 % жвачки в норме (цель 50 %), у дойных было бы "Ниже цели"
  const wkHeif3 = T.walkCalc({ date: '2026-11-30', group: 'Гр Т1', chewing: 13, resting: 12, scores: [0, 2, 14, 4, 0] }, st);
  assert.strictEqual(wkHeif3.stage, 'heif_3_6');
  assert.strictEqual(wkHeif3.rumVerdict, 'В норме');
  assert.deepStrictEqual(wkHeif3.scoreNorm, [2.5, 3.2]);
  assert.strictEqual(wkHeif3.scoreVerdict, 'В норме');

  const wkHeif12 = T.walkCalc({ date: '2026-11-30', group: 'Гр Т4', chewing: 18, resting: 12, scores: [0, 0, 8, 12, 0] }, st); // avg 3.6
  assert.strictEqual(wkHeif12.stage, 'heif_12');
  assert.deepStrictEqual(wkHeif12.scoreNorm, [3.0, 3.8]);
  assert.strictEqual(wkHeif12.scoreVerdict, 'В норме');

  // Ситные нормы молодняка TMR: 19 мм = 12 %, для 3–6 мес. (норма 1–5 %) — выше нормы; для > 12 мес. (8–20 %) — в норме
  const samples12 = [{ type: 'fresh', point: 1, w: [60, 220, 120, 100] }]; // 12 / 44 / 24 / 20 %
  const sT1 = T.sessionCalc({ date: '2026-11-30', group: 'Гр Т1', kind: 'TMR', samples: samples12 }, st);
  const sT4 = T.sessionCalc({ date: '2026-11-30', group: 'Гр Т4', kind: 'TMR', samples: samples12 }, st);
  assert.strictEqual(sT1.fl[0], 1);
  assert.strictEqual(sT4.fl[0], 0);
  assert.strictEqual(sT4.struct, 'В норме');
  assert.match(sT4.normLabel, /Тёлки > 12 мес/);
});

test('v2.0: объём миксера в м³, плотность загрузки и подсказка перегруза', () => {
  const st = T.defaults();
  st.mixerSpecs = { 'Миксер 1': { volumeM3: 24 } };
  const fillOk = T.mixerFillCalc(7200, 24, 46);
  assert.strictEqual(fillOk.density, 300);
  assert.strictEqual(fillOk.status, 'ok');

  const fillOver = T.mixerFillCalc(9600, 24, 46);
  assert.strictEqual(fillOver.density, 400);
  assert.strictEqual(fillOver.status, 'overload');

  const fillUnder = T.mixerFillCalc(1800, 24, 46);
  assert.strictEqual(fillUnder.density, 75);
  assert.strictEqual(fillUnder.status, 'underload');

  const sesOver = {
    date: '2026-11-30', group: 'Д1', kind: 'TMR', mixer: 'Миксер 1', loadkg: 9600, dm: 46,
    samples: [
      { type: 'fresh', point: 1, w: [50, 200, 150, 100] },
      { type: 'fresh', point: 2, w: [200, 100, 100, 100] },
      { type: 'fresh', point: 3, w: [50, 220, 130, 100] },
      { type: 'fresh', point: 4, w: [150, 120, 130, 100] },
      { type: 'fresh', point: 5, w: [50, 210, 140, 100] }
    ]
  };
  const cOver = T.sessionCalc(sesOver, st);
  assert.strictEqual(cOver.mixerVol, 24);
  assert.strictEqual(cOver.mixerFill.status, 'overload');
  assert.ok(cOver.notes.some(n => /400 кг\/м³/.test(n)), 'должна появиться заметка о перегрузе бункера');
  const hints = T.sessionHints(cOver, st);
  assert.match(hints.unif, /400 кг\/м³.*24 м³/);
  const txt = T.summaryText(sesOver, cOver, st, null);
  assert.match(txt, /миксер Миксер 1 \(24 м³\)/);
  assert.match(txt, /загрузка 9600 кг \(400 кг\/м³\)/);
});

test('v2.1: распознавание возрастов групп Kepler, фильтрация складов и автосопоставление имён', () => {
  assert.strictEqual(T.groupTypeFor('гр 2 ВР', null), 'lact');
  assert.strictEqual(T.groupTypeFor('гр 10 СУХ2', null), 'dry2');
  assert.strictEqual(T.groupTypeFor('гр 17 СУХ1', null), 'dry1');
  assert.strictEqual(T.groupTypeFor('телята 2-4', null), 'heif_3_6');
  assert.strictEqual(T.groupTypeFor('гр 14 (3-4)', null), 'heif_3_6');
  assert.strictEqual(T.groupTypeFor('гр 18 (4-5)', null), 'heif_3_6');
  assert.strictEqual(T.groupTypeFor('гр 21 телки (5-7)', null), 'heif_3_6');
  assert.strictEqual(T.groupTypeFor('гр 24 телки (7-8)', null), 'heif_6_9');
  assert.strictEqual(T.groupTypeFor('Гр 25 телки (8-9)', null), 'heif_6_9');
  assert.strictEqual(T.groupTypeFor('Гр 29 Телки (6-12)', null), 'heif_6_9');
  assert.strictEqual(T.groupTypeFor('гр 23 телки (8-10)', null), 'heif_9_12');
  assert.strictEqual(T.groupTypeFor('гр 22 телки (10-11)', null), 'heif_9_12');
  assert.strictEqual(T.groupTypeFor('Гр 27 телки (9-12)', null), 'heif_9_12');
  assert.strictEqual(T.groupTypeFor('Гр 30 Нетели (18-21)', null), 'heif_12');
  assert.strictEqual(T.groupTypeFor('Нетели перед отёлом', null), 'dry2');
  assert.strictEqual(T.groupTypeFor('Нетели', null), 'heif_12');
  assert.strictEqual(T.groupTypeFor('Секция 14-1', null), 'lact');

  assert.strictEqual(T.isKeplerWarehouseName('ВР Склад'), true);
  assert.strictEqual(T.isKeplerWarehouseName('Сух 1 Склад'), true);
  assert.strictEqual(T.isKeplerWarehouseName('гр 2 ВР'), false);

  assert.strictEqual(T.matchKeplerGroupToLocal('гр 6 ВР', ['ВР гр 6', 'ВР гр 7']), 'ВР гр 6');
  assert.strictEqual(T.matchKeplerGroupToLocal('Группа 26 телки (8-9)', ['гр 26 телки (8-9)']), 'гр 26 телки (8-9)');
  assert.strictEqual(T.matchKeplerGroupToLocal('гр 99 новая', ['ВР гр 6', 'ВР гр 7']), '');
});

test('v2.1.1: сводка dmSummaryText без пересчёта килограммов навески', () => {
  const st = T.defaults();
  const row = {
    date: '2026-12-01', feed: 'Траншея 1', crop: 'Кукурузный силос', storage: 'bunker',
    method: 'direct', dm: 31.5, rationDm: 35, batchKg: 3000
  };
  const calc = T.dmCalc(row, st, null);
  const txt = T.dmSummaryText('2026-12-01', [{ data: row, calc }], st);
  assert.match(txt, /−3,5 п\.п\./);
  assert.ok(!/к массе/.test(txt), 'не должно выводить пересчёт процентов массы');
  assert.ok(!/→/.test(txt), 'не должно выводить пересчёт килограммов навески');
  assert.match(txt, /Kepler/);
});

test('v2.1.3: аудит норм для всех 8 типов групп (просевы, СВ, навоз, обход)', () => {
  const st = T.defaults();
  st.groupTypes = {
    'Новотел 1': 'fresh',
    'Дойная 1': 'lact',
    'Сух 1': 'dry1',
    'Сух 2': 'dry2',
    'Телята 3-6': 'heif_3_6',
    'Мол 6-9': 'heif_6_9',
    'Мол 9-12': 'heif_9_12',
    'Нетели >12': 'heif_12'
  };

  // 1. Сух 1 и Сух 2: профильные нормы сит TMR, > 4 мм и peNDF
  const dry1Session = T.sessionCalc({
    date: '2026-12-07', group: 'Сух 1', kind: 'TMR', ndf: 42,
    samples: [{ type: 'fresh', point: 1, w: [60, 225, 90, 125] }] // 12 / 45 / 18 / 25 % -> >4мм=75 %, peNDF=31.5 %
  }, st);
  assert.strictEqual(dry1Session.fl[0], 0);
  assert.strictEqual(dry1Session.struct, 'В норме');
  assert.deepStrictEqual(dry1Session.pefRange, [65, 85]);
  assert.deepStrictEqual(dry1Session.peNdfRange, [25, 35]);

  const dry2Ok = T.sessionCalc({
    date: '2026-12-07', group: 'Сух 2', kind: 'TMR', ndf: 38,
    samples: [{ type: 'fresh', point: 1, w: [40, 225, 110, 125] }] // 8 / 45 / 22 / 25 % -> в норме для Сух 2
  }, st);
  assert.strictEqual(dry2Ok.struct, 'В норме');
  const dry2Coarse = T.sessionCalc({
    date: '2026-12-07', group: 'Сух 2', kind: 'TMR',
    samples: [{ type: 'fresh', point: 1, w: [65, 210, 100, 125] }] // 13 % на 19 мм > 10 % для Сух 2
  }, st);
  assert.strictEqual(dry2Coarse.fl[0], 1);
  assert.strictEqual(dry2Coarse.struct, '19 мм ↑');

  // 2. Телята 3-6: 0 % на 19 мм — норма, 30 % на 4 мм не вызывает ложное замечание о зерне, СВ 70 % — норма
  const calfTmr = T.sessionCalc({
    date: '2026-12-07', group: 'Телята 3-6', kind: 'TMR', dm: 70, ndf: 30,
    samples: [{ type: 'fresh', point: 1, w: [0, 150, 150, 200] }] // 0 / 30 / 30 / 40 %
  }, st);
  assert.strictEqual(calfTmr.struct, 'В норме');
  assert.ok(!calfTmr.notes.some(n => /4 мм/.test(n)), 'не должно быть ложного предупреждения про зерно на 4 мм при норме 20–35 %');

  const insCalf = T.groupInsights('Телята 3-6', {
    sessions: [], intakes: [], walks: [], manures: [],
    dms: [{ date: '2026-12-07', feed: 'TMR · Телята 3-6', crop: 'Готовый TMR', group: 'Телята 3-6', method: 'direct', dm: 70 }]
  }, st);
  assert.ok(!insCalf.items.some(it => /Сухой TMR/.test(it.title)), 'СВ 70 % у телят 3-6 мес. в пределах нормы 50–85 %');

  // 3. Силос/сенаж с СВ 33 % не должны получать предупреждение TMR про < 45 %
  const silageSession = T.sessionCalc({
    date: '2026-12-07', group: 'Траншея 1', kind: 'Кукурузный силос', dm: 33,
    samples: [{ type: 'fresh', point: 1, w: [25, 260, 125, 40] }]
  }, st);
  assert.ok(!silageSession.notes.some(n => /СВ ниже 45/.test(n)), 'предупреждение о СВ < 45 % относится только к TMR');

  // 4. Промывка навоза: дифференцированные нормы по типу группы
  const manFresh = T.manureCalc({ date: '2026-12-07', group: 'Новотел 1', w: [32, 36, 132] }, st); // 16 / 18 / 66 %
  assert.strictEqual(manFresh.stage, 'fresh');
  assert.deepStrictEqual(manFresh.norms, [20, 20, 50]);
  assert.strictEqual(manFresh.verdict, 'В норме');

  const manLact = T.manureCalc({ date: '2026-12-07', group: 'Дойная 1', w: [32, 36, 132] }, st); // 16 / 18 / 66 %
  assert.strictEqual(manLact.verdict, 'верхнее ↑');

  const manDry1 = T.manureCalc({ date: '2026-12-07', group: 'Сух 1', w: [28, 46, 126] }, st); // 14 / 23 / 63 %
  assert.deepStrictEqual(manDry1.norms, [15, 25, 50]);
  assert.strictEqual(manDry1.verdict, 'В норме');

  // 5. Обход группы: новотел (жвачка >= 55 %, навоз 2.2-3.0, 1-2 б. <= 35 %, 1 б. >= 10 % -> bad) и 3-6 мес. (болюс 45-65)
  const wkFreshOk = T.walkCalc({
    date: '2026-12-07', group: 'Новотел 1', chewing: 17, resting: 13, // 56.7 % >= 55 %
    scores: [0, 6, 14, 0, 0] // avg 2.7, 1-2б = 30 % <= 35 %, 1б = 0 %
  }, st);
  assert.strictEqual(wkFreshOk.rumVerdict, 'В норме');
  assert.strictEqual(wkFreshOk.scoreVerdict, 'В норме');
  assert.strictEqual(wkFreshOk.level, 'good');

  const wkFreshBad = T.walkCalc({
    date: '2026-12-07', group: 'Новотел 1', scores: [3, 4, 13, 0, 0] // 1б = 15 % >= 10 %
  }, st);
  assert.strictEqual(wkFreshBad.scoreVerdict, 'Жидкий навоз');

  const wkCalfBolus = T.walkCalc({
    date: '2026-12-07', group: 'Телята 3-6', chewing: 16, resting: 14, chewsPerBolus: 48
  }, st);
  assert.strictEqual(wkCalfBolus.bolusFl, 0);
  assert.deepStrictEqual(wkCalfBolus.bolusRange, [45, 65]);

  // 6. dmCalc: riskHint отражает пользовательские границы, а не захардкоженные числа
  const customDm = T.dmCalc({
    date: '2026-12-07', feed: 'TMR · Сух 1', crop: 'Готовый TMR', group: 'Сух 1', method: 'direct', dm: 47
  }, st, { name: 'TMR · Сух 1', crop: 'Готовый TMR', group: 'Сух 1', minDm: 50, maxDm: 56 });
  assert.strictEqual(customDm.normStatus, 'Ниже нормы (влажный)');
  assert.match(customDm.riskHint, /50 %/);
});

test('v2.2.0: нормы % загрузки вертикальных миксеров и общий замес в потреблении', () => {
  const st = T.defaults();
  assert.ok(T.VERTICAL_MIXER_FILL_SOURCE && T.VERTICAL_MIXER_FILL_SOURCE.length > 10);
  st.mixers = ['Хозяин 18', 'Koblik 18'];
  st.mixerSpecs = {
    'Хозяин 18': { volumeM3: 18 },
    'Koblik 18': { volumeM3: 18, maxKg: 6000 }
  };

  assert.strictEqual(T.mixerMaxKgFor('Хозяин 18', st), 6480); // 18 * 360
  assert.strictEqual(T.mixerMaxKgFor('Koblik 18', st), 6000);

  // Пороговая шкала вертикальных миксеров: <30 недогруз (bad), 30-40 малый замес (warn), 40-85 норма (good), 85-95 предел (warn), >95 перегруз (bad)
  assert.deepStrictEqual(T.mixerFillStatus(25, st), { status: 'underload', label: 'Недогруз', level: 'bad' });
  assert.deepStrictEqual(T.mixerFillStatus(35, st), { status: 'underload', label: 'Малый замес', level: 'warn' });
  assert.deepStrictEqual(T.mixerFillStatus(78, st), { status: 'ok', label: 'В рабочей зоне', level: 'good' });
  assert.deepStrictEqual(T.mixerFillStatus(90, st), { status: 'high', label: 'Близко к перегрузу', level: 'warn' });
  assert.deepStrictEqual(T.mixerFillStatus(98, st), { status: 'overload', label: 'Перегруз бункера', level: 'bad' });

  const fillKoblik = T.mixerFillCalc(5400, 18, 48, 6000, st); // 90 % -> Близко к перегрузу
  assert.strictEqual(fillKoblik.maxKgSource, 'spec');
  assert.strictEqual(Math.round(fillKoblik.fillPct), 90);
  assert.strictEqual(fillKoblik.status, 'high');
  assert.strictEqual(fillKoblik.level, 'warn');

  // Замес на 2 группы (4800 кг на Koblik 18 = 80 %) даёт одинаковый % обеим группам
  const i1 = T.intakeCalc({ date: '2026-12-08', group: 'Гр 1', heads: 60, fed: 2800, dm: 48, mixer: 'Koblik 18', batchKg: 4800 }, st);
  const i2 = T.intakeCalc({ date: '2026-12-08', group: 'Гр 2', heads: 40, fed: 2000, dm: 48, ref: 40, mixer: 'Koblik 18', batchKg: 4800 }, st);
  assert.ok(i1.mixerFill && i2.mixerFill);
  assert.strictEqual(i1.mixerFill.pct, 80);
  assert.strictEqual(i2.mixerFill.pct, 80);
  assert.strictEqual(i1.mixerFill.level, 'good');

  // Прямое значение mixerFillPct из Kepler (например перегруз 98 %)
  const iOver = T.intakeCalc({ date: '2026-12-08', group: 'Гр 3', heads: 80, fed: 5880, dm: 48, ref: 100, mixer: 'Koblik 18', batchKg: 5880, mixerFillPct: 98 }, st);
  assert.strictEqual(iOver.mixerFill.status, 'overload');
  assert.strictEqual(iOver.mixerFill.level, 'bad');
});

test('v2.2.2: подсветка СВ/гол к предыдущему дню в intakeAll и dmiDayTrendStatus', () => {
  assert.strictEqual(T.dmiDayTrendStatus(null), null);
  assert.strictEqual(T.dmiDayTrendStatus(3).level, 'good');
  assert.strictEqual(T.dmiDayTrendStatus(0).level, 'good');
  assert.strictEqual(T.dmiDayTrendStatus(-2).level, 'warn');
  assert.strictEqual(T.dmiDayTrendStatus(-5).level, 'warn');
  assert.strictEqual(T.dmiDayTrendStatus(-5.01).level, 'bad');

  const st2 = T.defaults();
  // Потребление СВ/гол:
  // 2026-12-01: 10.0 кг (50 кг * 50% / 2.5? нет: heads=100, fed=2500, dm=50, ref=500 -> (2500-500)*0.5/100 = 10.0 кг)
  // 2026-12-02: 10.5 кг (+5 %, good)
  // 2026-12-03: 10.5 кг (0 %, good)
  // 2026-12-04: 10.0 кг (-4.76 %, warn)
  // 2026-12-05: 9.4 кг (-6.0 %, bad)
  // 2026-12-15: 10.0 кг (разрыв 10 дней > 7 -> dayDeltaPct = null)
  const mkRow = (date, heads, ref) => ({ date, group: 'Г1', heads, fed: 2500, dm: 50, ref });
  const rows = [
    mkRow('2026-12-15', 100, 500),
    mkRow('2026-12-01', 100, 500),
    mkRow('2026-12-03', 100, 400),
    mkRow('2026-12-02', 100, 400),
    mkRow('2026-12-04', 100, 500),
    mkRow('2026-12-05', 100, 620)
  ];
  const res = T.intakeAll(rows, st2);
  const byDate = {};
  res.forEach(c => { byDate[c.row.date] = c; });

  near(byDate['2026-12-01'].dmi, 10.0, 'dmi 12-01');
  assert.strictEqual(byDate['2026-12-01'].dayDeltaPct, null);

  near(byDate['2026-12-02'].dmi, 10.5, 'dmi 12-02');
  assert.strictEqual(byDate['2026-12-02'].prevDayDate, '2026-12-01');
  near(byDate['2026-12-02'].dayDeltaKg, 0.5, 'delta 12-02');
  near(byDate['2026-12-02'].dayDeltaPct, 5.0, 'pct 12-02');
  assert.strictEqual(T.dmiDayTrendStatus(byDate['2026-12-02'].dayDeltaPct).level, 'good');

  assert.strictEqual(byDate['2026-12-03'].dayDeltaPct, 0);
  assert.strictEqual(T.dmiDayTrendStatus(byDate['2026-12-03'].dayDeltaPct).level, 'good');

  near(byDate['2026-12-04'].dayDeltaPct, -0.5 / 10.5 * 100, 'pct 12-04');
  assert.strictEqual(T.dmiDayTrendStatus(byDate['2026-12-04'].dayDeltaPct).level, 'warn');

  near(byDate['2026-12-05'].dmi, 9.4, 'dmi 12-05');
  near(byDate['2026-12-05'].dayDeltaPct, -6.0, 'pct 12-05');
  assert.strictEqual(T.dmiDayTrendStatus(byDate['2026-12-05'].dayDeltaPct).level, 'bad');

  assert.strictEqual(byDate['2026-12-15'].prevDayDate, '2026-12-05');
  assert.strictEqual(byDate['2026-12-15'].prevDayGap, 10);
  assert.strictEqual(byDate['2026-12-15'].dayDeltaPct, null);
});

test('v2.2.2: защита ручного поголовья, полнота объединённых групп Kepler и оценочные флаги', () => {
  const st = T.defaults();
  st.groups = ['Дойные АБ', 'Новотел 1'];
  st.keplerGroups = {
    '101': { name: 'Группа А', localGroup: 'Дойные АБ', enabled: true },
    '102': { name: 'Группа Б', localGroup: 'Дойные АБ', enabled: true }
  };

  // 1. mergeKeplerHeads: ручное поголовье защищено от перезаписи снимком Kepler
  const keptManual = T.mergeKeplerHeads(
    { heads: 100, existingId: 'int1', headsManual: true, headsSource: 'manual' },
    { bodies: 90, bodiesDated: true, bodiesSource: 'snapshot', bodiesRange: null, bodiesNote: '' }
  );
  assert.strictEqual(keptManual.heads, 100);
  assert.strictEqual(keptManual.headsEdited, true);
  assert.strictEqual(keptManual.headsSource, 'manual');
  assert.strictEqual(keptManual.protectedManual, true);
  assert.strictEqual(keptManual.keplerHeadsHint, 90);

  // 2. mergeKeplerHeads: неручная запись обновляется свежим снимком (фиксируется headsPrev),
  // но не перезаписывается fallback 'current'
  const updatedSnap = T.mergeKeplerHeads(
    { heads: 100, existingId: 'int2', headsManual: false, headsSource: 'snapshot' },
    { bodies: 104, bodiesDated: true, bodiesSource: 'snapshot', bodiesRange: [100, 108], bodiesNote: 'перевод' }
  );
  assert.strictEqual(updatedSnap.heads, 104);
  assert.strictEqual(updatedSnap.headsPrev, 100);
  assert.strictEqual(updatedSnap.changed, true);
  assert.deepStrictEqual(updatedSnap.headsRange, [100, 108]);

  const skippedCurrent = T.mergeKeplerHeads(
    { heads: 100, existingId: 'int2', headsManual: false, headsSource: 'snapshot' },
    { bodies: 95, bodiesDated: false, bodiesSource: 'current' }
  );
  assert.strictEqual(skippedCurrent.heads, 100);
  assert.strictEqual(skippedCurrent.changed, false);

  // 3. aggregateKeplerItemsByLocal: неполное поголовье при объединении групп Kepler не суммируется
  const incAgg = T.aggregateKeplerItemsByLocal([
    { groupId: '101', keplerName: 'Группа А', fedKg: 5000, bodies: 100, bodiesSource: 'snapshot', unloadCount: 1 },
    { groupId: '102', keplerName: 'Группа Б', fedKg: 2500, bodies: null, bodiesSource: 'current', unloadCount: 1 }
  ], [], st);
  const agInc = incAgg.byLocal['Дойные АБ'];
  assert.ok(agInc);
  assert.strictEqual(agInc.fedKg, 7500);
  assert.strictEqual(agInc.bodiesIncomplete, true);
  assert.strictEqual(agInc.bodies, null);
  assert.strictEqual(agInc.bodiesDated, false);
  assert.match(agInc.bodiesIncompleteNote, /Группа Б/);

  const incMerged = T.mergeKeplerHeads({ heads: 150, existingId: 'int3', headsManual: false, headsSource: 'snapshot' }, agInc);
  assert.strictEqual(incMerged.headsIncomplete, true);
  assert.strictEqual(incMerged.heads, 150);

  // Когда у обеих объединённых групп есть снимки -> суммируется корректно
  const fullAgg = T.aggregateKeplerItemsByLocal([
    { groupId: '101', keplerName: 'Группа А', fedKg: 5000, bodies: 100, bodiesSource: 'snapshot', unloadCount: 1 },
    { groupId: '102', keplerName: 'Группа Б', fedKg: 2500, bodies: 50, bodiesSource: 'snapshot', unloadCount: 1 }
  ], [], st);
  const agFull = fullAgg.byLocal['Дойные АБ'];
  assert.strictEqual(agFull.bodiesIncomplete, false);
  assert.strictEqual(agFull.bodies, 150);
  assert.strictEqual(agFull.bodiesDated, true);
  assert.strictEqual(agFull.bodiesSource, 'snapshot');

  // 4. groupInsights: при падении потребления на оценочной записи добавляется предупреждение
  const estIntakes = [
    { date: '2026-12-01', group: 'Дойные АБ', heads: 100, fed: 5000, dm: 50, ref: 500 },
    { date: '2026-12-02', group: 'Дойные АБ', heads: 100, fed: 5000, dm: 50, ref: 500 },
    { date: '2026-12-03', group: 'Дойные АБ', heads: 100, fed: 5000, dm: 50, ref: 1000, headsSource: 'current', fedEstimated: true }
  ];
  const ins = T.groupInsights('Дойные АБ', {
    sessions: [],
    intakes: estIntakes,
    walks: [{ date: '2026-12-03', group: 'Дойные АБ', chewing: 18, resting: 12 }],
    manures: []
  }, st);
  const dropItem = ins.items.find(it => it.title === 'Потребление упало');
  assert.ok(dropItem);
  assert.match(dropItem.text, /оценочн/i);
  assert.match(dropItem.basis, /оценочно/);
});

test('v2.2.6: переводы между объединёнными секциями Kepler и частичные снимки', () => {
  const st = T.defaults();
  st.groups = ['Дойные АБ'];
  st.keplerGroups = {
    '101': { name: 'Секция А', localGroup: 'Дойные АБ', enabled: true },
    '102': { name: 'Секция Б', localGroup: 'Дойные АБ', enabled: true }
  };

  // 1. Внутрисуточный перевод 50 гол. из А в Б: суммарно 200 весь день (100+100 -> 50+150),
  // по отдельным секциям средние были 67 и 120 (сумма 187, ложный диапазон 150-250).
  const transferSnapshots = {
    s1: { '101': 100, '102': 100 },
    s2: { '101': 50, '102': 150 }
  };
  const transferItems = [
    {
      groupId: '101', keplerName: 'Секция А', fedKg: 5000, bodies: 67, bodiesSource: 'snapshot',
      bodiesRange: [50, 100], unloadCount: 2, bodiesPartial: false,
      unloadObs: [
        { occ: '2026-12-12T08:00:00Z', sid: 's1', fedKg: 2500, bodies: 100 },
        { occ: '2026-12-12T18:00:00Z', sid: 's2', fedKg: 2500, bodies: 50 }
      ]
    },
    {
      groupId: '102', keplerName: 'Секция Б', fedKg: 5000, bodies: 120, bodiesSource: 'snapshot',
      bodiesRange: [100, 150], unloadCount: 2, bodiesPartial: false,
      unloadObs: [
        { occ: '2026-12-12T08:00:00Z', sid: 's1', fedKg: 2500, bodies: 100 },
        { occ: '2026-12-12T18:00:00Z', sid: 's2', fedKg: 2500, bodies: 150 }
      ]
    }
  ];
  const trAgg = T.aggregateKeplerItemsByLocal(transferItems, [], st, transferSnapshots).byLocal['Дойные АБ'];
  assert.strictEqual(trAgg.fedKg, 10000);
  assert.strictEqual(trAgg.bodies, 200);
  assert.strictEqual(trAgg.bodiesRange, null);
  assert.strictEqual(trAgg.bodiesPartial, false);
  assert.strictEqual(trAgg.bodiesIncomplete, false);

  // 2. Реальное изменение суммарного поголовья (200 -> 150 при равной массе 5000 + 5000 = 171 гол.)
  const dropSnapshots = {
    s1: { '101': 100, '102': 100 },
    s2: { '101': 50, '102': 100 }
  };
  const dropItems = [
    {
      groupId: '101', keplerName: 'Секция А', fedKg: 5000, bodies: 67, bodiesSource: 'snapshot',
      bodiesRange: [50, 100], unloadCount: 2,
      unloadObs: [
        { occ: '2026-12-12T08:00:00Z', sid: 's1', fedKg: 2500, bodies: 100 },
        { occ: '2026-12-12T18:00:00Z', sid: 's2', fedKg: 2500, bodies: 50 }
      ]
    },
    {
      groupId: '102', keplerName: 'Секция Б', fedKg: 5000, bodies: 100, bodiesSource: 'snapshot',
      unloadCount: 2,
      unloadObs: [
        { occ: '2026-12-12T08:00:00Z', sid: 's1', fedKg: 2500, bodies: 100 },
        { occ: '2026-12-12T18:00:00Z', sid: 's2', fedKg: 2500, bodies: 100 }
      ]
    }
  ];
  const drAgg = T.aggregateKeplerItemsByLocal(dropItems, [], st, dropSnapshots).byLocal['Дойные АБ'];
  assert.strictEqual(drAgg.bodies, 171);
  assert.deepStrictEqual(drAgg.bodiesRange, [150, 200]);
  assert.match(drAgg.bodiesNote, /200 → 150/);
  assert.strictEqual(drAgg.bodiesPartial, false);

  // 3. Частичная недоступность снимков: s2 вернул 404 -> покрытие 2 из 4 раздач (5 000 из 10 000 кг)
  const partialSnapshots = { s1: { '101': 100, '102': 100 } };
  const partialItems = [
    {
      groupId: '101', keplerName: 'Секция А', fedKg: 5000, bodies: 100, bodiesSource: 'snapshot',
      bodiesPartial: true, unloadCount: 2,
      unloadObs: [
        { occ: '2026-12-12T08:00:00Z', sid: 's1', fedKg: 2500, bodies: 100 },
        { occ: '2026-12-12T18:00:00Z', sid: 's2', fedKg: 2500, bodies: null }
      ]
    },
    {
      groupId: '102', keplerName: 'Секция Б', fedKg: 5000, bodies: 100, bodiesSource: 'snapshot',
      bodiesPartial: true, unloadCount: 2,
      unloadObs: [
        { occ: '2026-12-12T08:00:00Z', sid: 's1', fedKg: 2500, bodies: 100 },
        { occ: '2026-12-12T18:00:00Z', sid: 's2', fedKg: 2500, bodies: null }
      ]
    }
  ];
  const ptAgg = T.aggregateKeplerItemsByLocal(partialItems, [], st, partialSnapshots).byLocal['Дойные АБ'];
  assert.strictEqual(ptAgg.bodies, 200);
  assert.strictEqual(ptAgg.bodiesPartial, true);
  assert.match(ptAgg.bodiesPartialNote, /2 из 4 раздач/);

  const mergedPart = T.mergeKeplerHeads({ heads: 190, existingId: 'i-p', headsManual: false }, ptAgg);
  assert.strictEqual(mergedPart.heads, 200);
  assert.strictEqual(mergedPart.headsPartial, true);
  assert.strictEqual(mergedPart.partialHeads, true);
  assert.match(mergedPart.headsPartialNote, /2 из 4 раздач/);

  // groupInsights отмечает запись с headsPartial / headsIncomplete как оценочную
  const insPart = T.groupInsights('Дойные АБ', {
    sessions: [],
    intakes: [
      { date: '2026-12-10', group: 'Дойные АБ', heads: 200, fed: 10000, dm: 50, ref: 400 },
      { date: '2026-12-11', group: 'Дойные АБ', heads: 200, fed: 10000, dm: 50, ref: 400 },
      { date: '2026-12-12', group: 'Дойные АБ', heads: 200, fed: 10000, dm: 50, ref: 1800, headsPartial: true }
    ],
    walks: [{ date: '2026-12-12', group: 'Дойные АБ', chewing: 18, resting: 12 }],
    manures: []
  }, st);
  const dropPart = insPart.items.find(it => it.title === 'Потребление упало');
  assert.ok(dropPart);
  assert.match(dropPart.text, /оценочн/i);
});

test('v2.3.0 diagnoseFarm: кластер FEED_WEATHER, исключение стадий, конфаундеры и приоритет кг СВ/сут', () => {
  const cfg = T.defaults();
  cfg.groups = ['Дойные 1', 'Дойные 2', 'Сухостой 1'];
  cfg.groupTypes = { 'Дойные 1': 'lact', 'Дойные 2': 'lact', 'Сухостой 1': 'dry1' };
  cfg.mixers = ['Миксер А', 'Миксер Б'];
  cfg.mixerSpecs = { 'Миксер А': { maxKg: 8000 }, 'Миксер Б': { maxKg: 7000 } };
  cfg.feedStages = { 'Яма 1': ['lact'] };

  const intakes = [];
  // Базовые 7 дней (1..7 дек)
  for (let d = 1; d <= 7; d++) {
    const iso = '2026-12-0' + d;
    intakes.push({ date: iso, group: 'Дойные 1', heads: 200, fed: 8800, dm: 50, ref: 180, mixer: 'Миксер А', batchKg: 4500 });
    intakes.push({ date: iso, group: 'Дойные 2', heads: 100, fed: 4200, dm: 50, ref: 100, mixer: 'Миксер Б', batchKg: 4200 });
    intakes.push({ date: iso, group: 'Сухостой 1', heads: 50, fed: 1300, dm: 50, ref: 20, mixer: 'Миксер Б', batchKg: 2800 });
  }
  // 8–9 дек: синхронная просадка Дойных на 2 разных миксерах; Сухостой 1 перевод (конфаундер 50 -> 65 гол. при том же fed 1300) и потом возврат
  intakes.push({ date: '2026-12-08', group: 'Дойные 1', heads: 200, fed: 8800, dm: 50, ref: 950, mixer: 'Миксер А', batchKg: 4500 });
  intakes.push({ date: '2026-12-08', group: 'Дойные 2', heads: 100, fed: 4200, dm: 50, ref: 450, mixer: 'Миксер Б', batchKg: 4200 });
  intakes.push({ date: '2026-12-08', group: 'Сухостой 1', heads: 65, fed: 1300, dm: 50, ref: 20, mixer: 'Миксер Б', batchKg: 2800 });
  intakes.push({ date: '2026-12-09', group: 'Дойные 1', heads: 200, fed: 8800, dm: 50, ref: 980, mixer: 'Миксер А', batchKg: 4500 });
  intakes.push({ date: '2026-12-09', group: 'Дойные 2', heads: 100, fed: 4200, dm: 50, ref: 460, mixer: 'Миксер Б', batchKg: 4200 });
  intakes.push({ date: '2026-12-09', group: 'Сухостой 1', heads: 65, fed: 1680, dm: 50, ref: 20, mixer: 'Миксер Б', batchKg: 2800 });

  const diag = T.diagnoseFarm({
    intakes,
    dms: [{ date: '2026-12-07', feed: 'Яма 1', crop: 'Кукурузный силос', storage: 'bunker', method: 'direct', dm: 37.5, rationDm: 33.5 }],
    events: [{ date: '2026-12-07', eventType: 'pit_layer', title: 'Новый слой Ямы 1' }],
    sessions: [], walks: [], manures: [], keplerDays: []
  }, cfg, { days: 14, today: '2026-12-09' });

  const rcFeed = diag.roots.find(r => r.code === 'FEED_WEATHER');
  assert.ok(rcFeed, 'Ожидался кластер FEED_WEATHER');
  assert.strictEqual(rcFeed.level, 'bad');
  assert.ok(rcFeed.lostDmKg > 300, 'Потери кг СВ должны быть > 300');
  assert.ok(rcFeed.milkRiskKg > 450, 'Риск по молоку для дойных должен рассчитываться');
  assert.strictEqual(diag.confounders.length, 1);
  assert.strictEqual(diag.confounders[0].group, 'Сухостой 1');
});

test('v2.3.0 diagnoseFarm: перегруз миксера (MIXER_DOSING), локальная секция (PEN_LOCAL), качество данных и До->После', () => {
  const cfg = T.defaults();
  cfg.groups = ['Дойные А', 'Дойные Б', 'Новотел 1', 'Новотел 2', 'Нетели 1'];
  cfg.groupTypes = { 'Дойные А': 'lact', 'Дойные Б': 'lact', 'Новотел 1': 'fresh', 'Новотел 2': 'fresh', 'Нетели 1': 'heif_12' };
  cfg.mixers = ['RMH 14', 'Trioliet 18'];
  cfg.mixerSpecs = { 'RMH 14': { maxKg: 5500 }, 'Trioliet 18': { maxKg: 7000 } };

  const intakes = [];
  for (let d = 1; d <= 7; d++) {
    const iso = '2026-12-0' + d;
    intakes.push({ date: iso, group: 'Дойные А', heads: 100, fed: 4500, dm: 50, ref: 100, mixer: 'RMH 14', batchKg: 4200 });
    intakes.push({ date: iso, group: 'Дойные Б', heads: 100, fed: 4500, dm: 50, ref: 100, mixer: 'RMH 14', batchKg: 4200 });
    intakes.push({ date: iso, group: 'Новотел 1', heads: 50, fed: 2000, dm: 50, ref: 80, mixer: 'Trioliet 18', batchKg: 4600 });
    intakes.push({ date: iso, group: 'Новотел 2', heads: 50, fed: 2000, dm: 50, ref: 80, mixer: 'Trioliet 18', batchKg: 4600 });
    intakes.push({ date: iso, group: 'Нетели 1', heads: 60, fed: 1300, dm: 50, ref: 20, mixer: 'Trioliet 18', batchKg: 4500 });
  }
  // День 8: перегруз RMH (97%), локальный сбой только в Новотел 2, и оценочные неполные снимки Нетели 1
  intakes.push({ date: '2026-12-08', group: 'Дойные А', heads: 100, fed: 4500, dm: 50, ref: 200, mixer: 'RMH 14', batchKg: 5350 });
  intakes.push({ date: '2026-12-08', group: 'Дойные Б', heads: 100, fed: 4500, dm: 50, ref: 200, mixer: 'RMH 14', batchKg: 5350 });
  intakes.push({ date: '2026-12-08', group: 'Новотел 1', heads: 50, fed: 2000, dm: 50, ref: 80, mixer: 'Trioliet 18', batchKg: 4600 });
  intakes.push({ date: '2026-12-08', group: 'Новотел 2', heads: 50, fed: 2000, dm: 50, ref: 260, mixer: 'Trioliet 18', batchKg: 4600 });
  intakes.push({ date: '2026-12-08', group: 'Нетели 1', heads: 60, fed: 1300, dm: 50, ref: 140, mixer: 'Trioliet 18', batchKg: 4500, headsPartial: true, fedEstimated: true, headsSource: 'current' });

  // День 9: Принята мера (разделили замес RMH) -> возврат в норму
  intakes.push({ date: '2026-12-09', group: 'Дойные А', heads: 100, fed: 4500, dm: 50, ref: 100, mixer: 'RMH 14', batchKg: 4100 });
  intakes.push({ date: '2026-12-09', group: 'Дойные Б', heads: 100, fed: 4500, dm: 50, ref: 100, mixer: 'RMH 14', batchKg: 4100 });

  const diag = T.diagnoseFarm({
    intakes,
    sessions: [
      { date: '2026-12-08', kind: 'TMR', group: 'Дойные А', mixer: 'RMH 14', samples: [
        { type: 'fresh', point: 1, w: [25, 290, 50, 120] },
        { type: 'fresh', point: 2, w: [25, 130, 50, 280] },
        { type: 'fresh', point: 3, w: [25, 270, 50, 140] },
        { type: 'fresh', point: 4, w: [25, 140, 50, 270] },
        { type: 'fresh', point: 5, w: [25, 250, 50, 160] }
      ] }
    ],
    events: [{ date: '2026-12-09', eventType: 'fix', title: 'Разделили замес RMH', groups: ['Дойные А', 'Дойные Б'], isFix: true }],
    walks: [], manures: [], dms: [], keplerDays: []
  }, cfg, { days: 14, today: '2026-12-09' });

  const mxRoot = diag.roots.find(r => r.code === 'MIXER_DOSING');
  assert.ok(mxRoot, 'Ожидался кластер миксера');
  assert.strictEqual(mxRoot.level, 'bad');

  const locRoot = diag.roots.find(r => r.code === 'PEN_LOCAL');
  assert.ok(locRoot, 'Ожидалась локальная причина Новотел 2');
  assert.match(locRoot.diffProof, /Новотел 1/);

  const qRoot = diag.roots.find(r => r.code === 'DATA_QUALITY');
  assert.ok(qRoot, 'Ожидался предохранитель качества для Нетели 1');
  assert.strictEqual(qRoot.level, 'info');
  assert.ok(qRoot.confidence < 55);

  assert.strictEqual(diag.fixEffects.length, 1);
  assert.strictEqual(diag.fixEffects[0].status, 'confirmed');

  const brief = T.buildMorningBriefing(diag);
  assert.match(brief, /ПЛАНЁРКА МТФ/);
  assert.match(brief, /Контроль мер/);
});

test('v2.3.0 analyzeKeplerPeriod: общий process_id на 2 группы, Tier A/B и пропуск 2-й раздачи', () => {
  const cfg = T.defaults();
  cfg.groups = ['Д2', 'Д3'];
  cfg.keplerGroups = { '2': { name: 'K-Д2', localGroup: 'Д2', enabled: true }, '3': { name: 'K-Д3', localGroup: 'Д3', enabled: true } };

  const keplerDays = [];
  for (let d = 1; d <= 5; d++) {
    const iso = '2026-12-0' + d;
    const isDay5 = d === 5;
    keplerDays.push({
      date: iso,
      tier: 'B',
      groups: [
        { gid: '2', g: 'Д2', fed: 3000, plan: 3000, n: 2, t1: isDay5 ? '08:15' : '07:00', t2: '16:15', bodies: 100 },
        { gid: '3', g: 'Д3', fed: 2500, plan: 2600, n: isDay5 ? 1 : 2, t1: isDay5 ? '08:15' : '07:05', t2: isDay5 ? '' : '16:20', bodies: 90 }
      ],
      batches: [{
        pid: 'P-' + d, mx: 'RMH 14', loadKg: 5560, unlKg: isDay5 ? 3000 : 5500, effUnlKg: 5500, planKg: 5600,
        fill: 92, mixMin: 34, loadsCnt: 4, zeroCnt: isDay5 ? 1 : 0, iss: 0, t0: '06:25', t1: isDay5 ? '08:15' : '07:00',
        grps: [
          { gid: '2', g: 'Д2', rawKg: 3000, effKg: 3000, planKg: 3000, est: false, t: isDay5 ? '08:15' : '07:00' },
          { gid: '3', g: 'Д3', rawKg: isDay5 ? 0 : 2500, effKg: 2500, planKg: 2600, est: isDay5, t: isDay5 ? '08:15' : '07:05' }
        ],
        comps: [{ name: 'Комбикорм', plan: 1000, fact: 1060, tol: 2.0 }]
      }]
    });
  }

  const ksB = T.analyzeKeplerPeriod(keplerDays, [{ date: '2026-12-05', kind: 'TMR', group: 'Д2', mixer: 'RMH 14', oper: 'Сидоров', samples: [{ type: 'fresh', point: 1, w: [25, 200, 60, 180] }] }], [], cfg, { days: 7, endDate: '2026-12-05' });
  assert.strictEqual(ksB.activeTier, 'B');
  assert.strictEqual(ksB.sharedCount, 5);
  assert.strictEqual(ksB.batches[0].oper, 'Сидоров');
  assert.strictEqual(ksB.batches[0].opSrc, 'sift');
  assert.strictEqual(ksB.kpis.missedCount, 1);
  assert.strictEqual(ksB.kpis.sensorIssues, 1);
  assert.strictEqual(ksB.compStats[0].avgErr, 6.0);

  const ksA = T.analyzeKeplerPeriod(keplerDays, [], [], cfg, { days: 7, endDate: '2026-12-05', forceTierA: true });
  assert.strictEqual(ksA.activeTier, 'A');
  assert.strictEqual(ksA.groupPlanStats.length, 2);
});

test('v2.3.0 intakeCalc: надой (milk), Feed Efficiency (FE) и диапазоны feStatus', () => {
  const st = T.defaults();
  const r = T.intakeCalc({ date: '2026-12-10', group: 'Д1', heads: 100, fed: 4600, dm: 50, ref: 160, milk: 35.0 }, st);
  assert.strictEqual(r.valid, true);
  assert.strictEqual(r.milk, 35);
  assert.ok(r.dmi > 0);
  assert.ok(Math.abs(r.fe - 35 / r.dmi) < 1e-6);
  assert.ok(r.feStatus && r.feStatus.level === 'good');

  const rNoMilk = T.intakeCalc({ date: '2026-12-10', group: 'Д1', heads: 100, fed: 4600, dm: 50, ref: 160 }, st);
  assert.strictEqual(rNoMilk.valid, true);
  assert.strictEqual(rNoMilk.milk, undefined);
  assert.strictEqual(rNoMilk.fe, undefined);

  const rBadZero = T.intakeCalc({ date: '2026-12-10', group: 'Д1', heads: 100, fed: 4600, dm: 50, ref: 160, milk: 0 }, st);
  assert.strictEqual(rBadZero.valid, false);
  const rBadHigh = T.intakeCalc({ date: '2026-12-10', group: 'Д1', heads: 100, fed: 4600, dm: 50, ref: 160, milk: 150 }, st);
  assert.strictEqual(rBadHigh.valid, false);

  assert.strictEqual(T.feStatus(1.1, 'lact').level, 'bad');
  assert.strictEqual(T.feStatus(1.9, 'lact').level, 'warn');
  assert.strictEqual(T.feStatus(1.3, 'fresh').level, 'warn');
  assert.strictEqual(T.feStatus(1.5, 'fresh').level, 'good');
  assert.strictEqual(T.feStatus(1.5, 'dry1'), null);
});

test('v2.3.1 аудит диагностики: без двойного учёта потерь СВ, честный До->После и неполные остатки', () => {
  const cfg = T.defaults();
  cfg.groups = ['Группа А', 'Группа Б'];
  cfg.groupTypes = { 'Группа А': 'lact', 'Группа Б': 'lact' };
  cfg.mixers = ['М1', 'М2'];
  cfg.mixerSpecs = { 'М1': { maxKg: 5500 }, 'М2': { maxKg: 5500 } };

  const intakes = [];
  for (let d = 1; d <= 7; d++) {
    const iso = '2026-12-0' + d;
    intakes.push({ date: iso, group: 'Группа А', heads: 100, fed: 5000, dm: 50, ref: 0, mixer: 'М1', batchKg: 4200 });
    intakes.push({ date: iso, group: 'Группа Б', heads: 100, fed: 5000, dm: 50, ref: 0, mixer: 'М2', batchKg: 4200 });
  }
  // День 8: просадка обеих групп 25 -> 20 кг (500 + 500 = 1000 кг СВ) + перегруз обоих миксеров 97%
  intakes.push({ date: '2026-12-08', group: 'Группа А', heads: 100, fed: 5000, dm: 50, ref: 1000, mixer: 'М1', batchKg: 5350 });
  intakes.push({ date: '2026-12-08', group: 'Группа Б', heads: 100, fed: 5000, dm: 50, ref: 1000, mixer: 'М2', batchKg: 5350 });

  const d8 = T.diagnoseFarm({ intakes, sessions: [], events: [], walks: [], manures: [], dms: [], keplerDays: [] }, cfg, { days: 14, today: '2026-12-08' });
  assert.ok(d8.roots.some(r => r.code === 'FEED_WEATHER'));
  assert.ok(d8.roots.some(r => r.code === 'MIXER_DOSING'));
  assert.strictEqual(d8.totalLostDmKg, 1000, 'Потери не должны суммироваться дважды между гипотезами');
  assert.strictEqual(d8.totalMilkRiskKg, 1600);

  // День 9: восстановление к 25 кг -> текущий риск 0, пик периода сохранён
  intakes.push({ date: '2026-12-09', group: 'Группа А', heads: 100, fed: 5000, dm: 50, ref: 0, mixer: 'М1', batchKg: 4200 });
  intakes.push({ date: '2026-12-09', group: 'Группа Б', heads: 100, fed: 5000, dm: 50, ref: 0, mixer: 'М2', batchKg: 4200 });
  const d9 = T.diagnoseFarm({ intakes, sessions: [], events: [], walks: [], manures: [], dms: [], keplerDays: [] }, cfg, { days: 14, today: '2026-12-09' });
  assert.strictEqual(d9.totalLostDmKg, 0);
  assert.strictEqual(d9.peakLostDmKg, 1000);
  assert.strictEqual(d9.peakLostDate, '2026-12-08');

  // Сценарий 20 -> 20 кг без изменений: мера 12.12 не должна получать "confirmed"
  const flatInt = [];
  for (let d = 1; d <= 14; d++) {
    const iso = '2026-12-' + String(d).padStart(2, '0');
    const isDrop = d >= 8;
    flatInt.push({ date: iso, group: 'Группа А', heads: 100, fed: 5000, dm: 50, ref: isDrop ? 1000 : 0, mixer: 'М1', batchKg: 3850 });
  }
  const dFlat = T.diagnoseFarm({
    intakes: flatInt, sessions: [], walks: [], manures: [], dms: [], keplerDays: [],
    events: [{ id: 'ev_flat', date: '2026-12-12', eventType: 'fix', title: 'Мера при стабильных 20 кг', groups: ['Группа А'], isFix: true }]
  }, cfg, { days: 14, today: '2026-12-14' });
  assert.strictEqual(dFlat.fixEffects.length, 1);
  assert.strictEqual(dFlat.fixEffects[0].status, 'unchanged');

  // Пустые остатки (dmi == null) не должны получать status === 'good'
  const incDiag = T.diagnoseFarm({
    intakes: [{ date: '2026-12-14', group: 'Группа А', heads: 100, fed: 4600, dm: 50 }],
    sessions: [], walks: [], manures: [], dms: [], keplerDays: [], events: []
  }, cfg, { days: 7, today: '2026-12-14' });
  assert.strictEqual(incDiag.cells['Группа А|2026-12-14'].status, 'incomplete');
  assert.strictEqual(T.intakeDataQuality({ headsPartial: true }).isEstimated, true);
  assert.strictEqual(T.intakeDataQuality({ headsIncomplete: true }).isEstimated, true);
});

test('v2.3.1 взвешенные DMI/FE, график раздач кормоцеха и смешанные источники Kepler', () => {
  const st = T.defaults();
  const cA = T.intakeCalc({ date: '2026-12-10', group: 'Д1', heads: 50, fed: 2000, dm: 50, ref: 200, milk: 30.0 }, st); // dmi=18, milk=30 -> FE=1.667
  const cB = T.intakeCalc({ date: '2026-12-10', group: 'Д2', heads: 150, fed: 8000, dm: 50, ref: 200, milk: 41.0 }, st); // dmi=26, milk=41 -> FE=1.577
  const wStats = T.weightedIntakeStats([
    Object.assign(cA, { row: { date: '2026-12-10', group: 'Д1', heads: 50, milk: 30.0 } }),
    Object.assign(cB, { row: { date: '2026-12-10', group: 'Д2', heads: 150, milk: 41.0 } })
  ]);
  near(wStats.dmiWeighted, 24.0, 'взвешенное СВ/гол по стаду');
  near(wStats.feWeighted, 7650 / 4800, 'взвешенная конверсия FE по стаду');

  // Единственная выгрузка в 18:00: t2 пустое (совпадает с Python)
  const slots18 = T.clusterUnloadSlots([{ occ: '2026-12-10 18:00:00' }], '18:00', '18:00');
  assert.strictEqual(slots18.t1, '18:00');
  assert.strictEqual(slots18.t2, '');

  // Две утренние выгрузки 08:00 и 08:10 при графике 08:00, 18:00 -> пропуск вечера!
  st.groups = ['Д1'];
  st.feedingSchedule = { 'Д1': ['08:00', '18:00'] };
  const kDays1 = [{
    date: '2026-12-10', tier: 'A',
    groups: [{ gid: '1', g: 'Д1', fed: 4000, n: 2, t1: '08:00', t2: '', times: ['08:00', '08:10'], bodies: 100 }],
    batches: [{ pid: 'P1', mx: 'М1', loadKg: 4000, unlKg: 4000, effUnlKg: 4000, t1: '08:00', grps: [{ gid: '1', g: 'Д1', rawKg: 4000, effKg: 4000, t: '08:00' }] }]
  }];
  const ksMiss = T.analyzeKeplerPeriod(kDays1, [], [], st, { days: 7, endDate: '2026-12-10' });
  assert.strictEqual(ksMiss.kpis.missedCount, 1);
  assert.strictEqual(ksMiss.kpis.schedOkPct, 0);

  // Перестановка двух секций одной локальной группы не должна менять результат пропуска
  st.keplerGroups = { '10': { name: 'Секц А', localGroup: 'Д1', enabled: true }, '11': { name: 'Секц Б', localGroup: 'Д1', enabled: true } };
  const secA = { gid: '10', g: 'Д1', fed: 2000, n: 2, t1: '08:00', t2: '18:00', times: ['08:00', '18:00'] };
  const secB = { gid: '11', g: 'Д1', fed: 1000, n: 1, t1: '08:00', t2: '', times: ['08:00'] };
  const batchSec = [{ pid: 'P2', mx: 'М1', loadKg: 3000, unlKg: 3000, effUnlKg: 3000, t1: '08:00', grps: [{ gid: '10', g: 'Д1', rawKg: 2000, effKg: 2000, t: '08:00' }] }];
  const ksOrder1 = T.analyzeKeplerPeriod([{ date: '2026-12-10', groups: [secA, secB], batches: batchSec }], [], [], st, { days: 7, endDate: '2026-12-10' });
  const ksOrder2 = T.analyzeKeplerPeriod([{ date: '2026-12-10', groups: [secB, secA], batches: batchSec }], [], [], st, { days: 7, endDate: '2026-12-10' });
  assert.strictEqual(ksOrder1.kpis.missedCount, 1);
  assert.strictEqual(ksOrder2.kpis.missedCount, 1);
  assert.strictEqual(ksOrder1.kpis.schedOkPct, ksOrder2.kpis.schedOkPct);

  // 3-разовое кормление: 2 из 3 -> пропуск
  const m3 = T.matchScheduleSlots([480, 780, 1080], [480, 780]);
  assert.strictEqual(m3.missedCount, 1);
  assert.strictEqual(m3.onTime, false);

  // Смешанные источники поголовья (snapshot + leftovers) -> bodiesPartial=true и защита полного snapshot в mergeKeplerHeads
  const aggMix = T.aggregateKeplerItemsByLocal([
    { groupId: '10', keplerName: 'Секц А', fedKg: 2000, bodies: 100, bodiesSource: 'snapshot', unloadCount: 1, unloadObs: [{ occ: '2026-12-10 08:00:00', sid: 's1', fedKg: 2000, bodies: 100 }] },
    { groupId: '11', keplerName: 'Секц Б', fedKg: 2000, bodies: 117, bodiesSource: 'leftovers', unloadCount: 1, unloadObs: [] }
  ], [], st, {});
  assert.strictEqual(aggMix.byLocal['Д1'].bodiesPartial, true);
  const keptSnap = T.mergeKeplerHeads(
    { existingId: 'r1', heads: 200, headsSource: 'snapshot', headsPartial: false, headsIncomplete: false },
    { bodies: 217, bodiesDated: true, bodiesSource: 'leftovers', bodiesPartial: true, bodiesPartialNote: 'смешанные источники' }
  );
  assert.strictEqual(keptSnap.heads, 200);
  assert.strictEqual(keptSnap.keplerHeadsHint, 217);
});

test('v2.3.2 sanitizeKeplerDayData / buildKeplerDayData и границы intakeCalc', () => {
  const st = T.defaults();
  const hugeGroups = Array.from({ length: 40 }, (_, i) => ({
    gid: String(i + 1),
    kn: 'Очень длинное наименование группы кормового стола Kepler №' + (i + 1) + ' высокопродуктивные коровы',
    g: 'Группа ' + (i + 1),
    fed: i === 0 ? -50 : 4500,
    n: 2,
    est: 0,
    sCov: 2,
    sTot: 2,
    iss: 0,
    t1: '8:05',
    t2: '25:99',
    times: ['8:05', '18:30', 'bad'],
  }));
  const hugeBatches = Array.from({ length: 100 }, (_, bi) => ({
    pid: 'PROC_' + bi,
    mx: 'Вертикальный миксер ' + (bi % 4 + 1),
    loadKg: 12000,
    unlKg: -100,
    effUnlKg: 11900,
    loadsCnt: 1500,
    zeroCnt: 0,
    iss: 0,
    fill: bi === 0 ? 420.5 : 75,
    mixMin: bi === 0 ? 2000 : (bi === 1 ? -5 : 42),
    t0: '7:10',
    t1: '8:05',
    t2: '8:05',
    grps: Array.from({ length: 8 }, (_, gi) => ({
      gid: String(gi + 1),
      kn: 'Очень длинное наименование группы кормового стола Kepler №' + (gi + 1),
      g: 'Группа ' + (gi + 1),
      rawKg: -10,
      effKg: 1500,
      est: false,
      t: '8:05',
    })),
    comps: Array.from({ length: 25 }, (_, ci) => ({
      name: 'Компонент рациона кормоцеха №' + (ci + 1) + ' силос кукурузный',
      plan: 500,
      fact: 510,
      tol: 150,
    })),
  }));
  const rawKd = { date: '2026-12-19', tier: 'B', groups: hugeGroups, batches: hugeBatches };
  assert.ok(Buffer.byteLength(JSON.stringify(rawKd), 'utf8') > 100000);
  const clean = T.sanitizeKeplerDayData(rawKd);
  assert.ok(clean);
  const bytes = Buffer.byteLength(JSON.stringify(clean), 'utf8');
  assert.ok(bytes <= 63000, 'Ожидался размер <= 63000 байт, получено ' + bytes);
  assert.strictEqual(clean.groups[0].fed, 0);
  assert.strictEqual(clean.groups[0].t1, '08:05');
  assert.strictEqual(clean.groups[0].t2, undefined);
  assert.deepStrictEqual(clean.groups[0].times, ['08:05', '18:30']);
  assert.strictEqual(clean.batches[0].fill, 300);
  assert.strictEqual(clean.batches[0].unlKg, 0);
  assert.strictEqual(clean.batches[0].loadsCnt, 1000);
  assert.strictEqual(clean.batches[0].mixMin, undefined);
  assert.strictEqual(clean.batches[0].t0, '07:10');
  assert.strictEqual(clean.batches[0].t2, undefined);
  assert.strictEqual(clean.batches[1].mixMin, undefined);
  assert.strictEqual(clean.batches[2].mixMin, 42);
  assert.strictEqual(clean.batches[0].grps[0].rawKg, 0);

  // buildKeplerDayData также прогоняет санитаризацию
  const built = T.buildKeplerDayData({
    date: '2026-12-19',
    tier: 'A',
    items: [{ groupId: '1', keplerName: 'Д1', fedKg: -5, unloadCount: 1, firstAt: '8:05', lastAt: '8:05' }],
    batches: [{ processId: 'P1', mixerName: 'М1', loadKg: 5000, unloadedKg: 5000, fillPct: 380, mixMin: 1800, groupDeliveries: [] }],
  }, st, []);
  assert.strictEqual(built.groups[0].fed, 0);
  assert.strictEqual(built.batches[0].fill, 300);
  assert.strictEqual(built.batches[0].mixMin, undefined);

  // Границы intakeCalc для batchKg и mixerFillPct
  const rBadFill = T.intakeCalc({ date: '2026-12-19', group: 'Д1', heads: 100, fed: 4600, dm: 50, ref: 100, mixerFillPct: 350 }, st);
  assert.strictEqual(rBadFill.valid, false);
  const rBadBatch = T.intakeCalc({ date: '2026-12-19', group: 'Д1', heads: 100, fed: 4600, dm: 50, ref: 100, batchKg: 2000000 }, st);
  assert.strictEqual(rBadBatch.valid, false);
  const rOkFill = T.intakeCalc({ date: '2026-12-19', group: 'Д1', heads: 100, fed: 4600, dm: 50, ref: 100, mixerFillPct: 75, batchKg: 4500 }, st);
  assert.strictEqual(rOkFill.valid, true);

  // sanitizeIntakeMixerFields исправляет только поля миксера и не трогает зоотехнические данные
  const badIn = { date: '2026-12-19', group: 'Д1', heads: 100, fed: 4600, dm: 50, ref: 100, mixerFillPct: 420, mixerFillMinPct: -5, mixerFillMaxPct: 380, batchKg: 2000000, batchCount: 150 };
  assert.strictEqual(T.sanitizeIntakeMixerFields(badIn), true);
  assert.strictEqual(badIn.mixerFillPct, 300);
  assert.strictEqual(badIn.mixerFillMinPct, undefined);
  assert.strictEqual(badIn.mixerFillMaxPct, 300);
  assert.strictEqual(badIn.batchKg, 1000000);
  assert.strictEqual(badIn.batchCount, 100);
  assert.strictEqual(badIn.heads, 100);
  assert.strictEqual(badIn.fed, 4600);
  assert.strictEqual(badIn.dm, 50);
  assert.strictEqual(badIn.ref, 100);
  assert.strictEqual(T.sanitizeIntakeMixerFields(badIn), false);

  // aggregateKeplerItemsByLocal ограничивает fillPct до 300%
  st.keplerGroups = { '1': { name: 'Д1', localGroup: 'Д1', enabled: true } };
  const aggFill = T.aggregateKeplerItemsByLocal(
    [{ groupId: '1', keplerName: 'Д1', fedKg: 4000, bodies: 100, unloadCount: 1, processIds: ['P_OV'], mixerFillPct: 420 }],
    [{ processId: 'P_OV', mixerName: 'М1', batchKg: 25000, fillPct: 420 }],
    st,
    {}
  );
  assert.strictEqual(aggFill.byLocal['Д1'].mixerFillPct, 300);
  assert.strictEqual(aggFill.byLocal['Д1'].mixerFillMaxPct, 300);
});

test('v2.3.2: parseSumInput для быстрого ввода остатков (числа и суммы ковшей)', () => {
  assert.strictEqual(T.parseSumInput('120'), 120);
  assert.strictEqual(T.parseSumInput(' 85,5 '), 85.5);
  assert.strictEqual(T.parseSumInput('0'), 0);
  assert.strictEqual(T.parseSumInput('80+45'), 125);
  assert.strictEqual(T.parseSumInput('50 + 40,5 + 9,5'), 100);
  assert.strictEqual(T.parseSumInput('1 200 + 300'), 1500);
  assert.strictEqual(T.parseSumInput(''), null);
  assert.strictEqual(T.parseSumInput('   '), null);
  assert.strictEqual(T.parseSumInput('80+'), null);
  assert.strictEqual(T.parseSumInput('+50'), null);
  assert.strictEqual(T.parseSumInput('-5+10'), null);
  assert.strictEqual(T.parseSumInput('abc'), null);
  assert.strictEqual(T.parseSumInput('-10'), -10);
});

test('Число из поля: непонятный текст не становится числом', () => {
  assert.strictEqual(T.parseNumInput('80+45', true), 125);
  assert.strictEqual(T.parseNumInput('1 200 + 300', true), 1500);
  assert.strictEqual(T.parseNumInput('46,5'), 46.5);
  assert.strictEqual(T.parseNumInput('46,'), 46);
  assert.strictEqual(T.parseNumInput('0'), 0);
  assert.strictEqual(T.parseNumInput('  '), null);
  assert.strictEqual(T.parseNumInput(null), null);
  ['12O', '80+', '12.5.3', '80-45', 'abc'].forEach((s) => assert.strictEqual(T.parseNumInput(s, true), undefined, s));
  assert.strictEqual(T.parseNumInput('30+40'), undefined);
});

test('Поля СВ, просева и промывки: начало строки числом не считается', () => {
  // Буква О вместо нуля, единицы измерения, двойная запятая — всё это не число, а не «первые цифры».
  ['12O', '12О', '34,5%', '100 г', '46,,5', '1.2.3'].forEach((s) => assert.strictEqual(T.parseNumInput(s), undefined, s));
  // Запятая и незаконченное «46,» ошибкой не считаются.
  assert.strictEqual(T.parseNumInput('34,5'), 34.5);
  assert.strictEqual(T.parseNumInput('46.'), 46);
  assert.strictEqual(T.parseNumInput('1 200'), 1200);
});

test('v2.3.3 график смен: разбор записей, пары миксеров и заполнение по схеме', () => {
  const map = T.shiftCrewMap([
    { id: 'shift_2026-12-01', data: { date: '2026-12-01', crew: { 'Хозяин 18': 'Смотров', 'Koblik 18': 'Сидоров' } } },
    { date: '2026-12-02', crew: { ' хозяин  18': 'Волейко', 'Koblik 18': 'Волейко', 'RMH': ' ' } },
    { date: '2026-12-03' }, null
  ]);
  assert.strictEqual(T.shiftOperFor(map, '2026-12-01', 'ХОЗЯИН 18'), 'Смотров');
  assert.strictEqual(T.shiftOperFor(map, '2026-12-02', 'Хозяин 18'), 'Волейко');
  assert.strictEqual(T.shiftOperFor(map, '2026-12-02', 'RMH'), '');
  assert.strictEqual(T.shiftOperFor(map, '2026-12-03', 'Хозяин 18'), '');
  assert.strictEqual(T.shiftOperFor(map, '2026-12-01', ''), '');
  // Два миксера в одной строке: человек известен, только если на обоих работал он.
  assert.strictEqual(T.shiftOperFor(map, '2026-12-01', 'Хозяин 18, Koblik 18'), '');
  assert.strictEqual(T.shiftOperFor(map, '2026-12-02', 'Koblik 18, Хозяин 18'), 'Волейко');

  const two = T.shiftPattern('2026-12-30', '2027-01-03', 'А', 'Б', 2);
  assert.deepStrictEqual(two.map(x => x.date.slice(5) + x.oper), ['12-30А', '12-31А', '01-01Б', '01-02Б', '01-03А']);
  assert.deepStrictEqual(T.shiftPattern('2026-12-01', '2026-12-04', 'А', '', 1).map(x => x.oper), ['А', '', 'А', ''], 'день без сменщика остаётся пустым, а не прежним');
  assert.strictEqual(T.shiftPattern('2026-12-01', '2026-12-04', 'А', 'Б', 0).filter(x => x.oper === 'А').length, 4);
  assert.deepStrictEqual(T.shiftPattern('2026-12-04', '2026-12-01', 'А', 'Б', 1), []);
  assert.deepStrictEqual(T.shiftPattern('2026-12-01', '2026-12-04', '', 'Б', 1), []);

  // Следующий месяц продолжает чередование, а не начинает его заново.
  const next = (days, second, run) => T.shiftPattern('2027-01-01', '2027-01-04', 'А', second, run, T.shiftPhase(days, '2027-01-01', 'А', second, run)).map(x => x.oper || '-').join('');
  assert.strictEqual(next({ '2026-12-31': 'А' }, 'Б', 2), 'АББА');
  assert.strictEqual(next({ '2026-12-31': 'А', '2026-12-30': 'А' }, 'Б', 2), 'ББАА');
  assert.strictEqual(next({ '2026-12-31': 'Б', '2026-12-30': 'А' }, 'Б', 2), 'БААБ');
  assert.strictEqual(next({ '2026-12-31': 'Б', '2026-12-30': 'Б' }, 'Б', 2), 'ААББ');
  assert.strictEqual(next({ '2026-12-30': 'А' }, '', 1), 'А-А-');
  assert.strictEqual(next({ '2026-12-31': 'А' }, '', 1), '-А-А');
  assert.strictEqual(next({ '2026-12-20': 'А' }, '', 2), 'АА--', 'старый график давно кончился');
  assert.strictEqual(next({ '2026-12-31': 'В' }, 'Б', 2), 'ААББ');
  assert.strictEqual(next({}, 'Б', 0), 'АААА');
});

test('v2.3.5 переименованный миксер узнаётся по прежнему названию из Kepler', () => {
  const st = Object.assign(T.defaults(), { mixers: ['Большой', 'М2'], mixerAliases: { 'миксер 1': 'Большой' }, mixerSpecs: { 'Большой': { volumeM3: 20, maxKg: 7000 } } });
  assert.strictEqual(T.localMixer('Миксер  1, М2', st), 'Большой, М2');
  assert.strictEqual(T.localMixer('', st), '');
  assert.strictEqual(T.mixerSpecFor('Миксер 1', st).maxKg, 7000);
  const crew = T.shiftCrewMap([{ date: '2026-12-20', crew: { 'миксер 1': 'Старый', 'Большой': 'Иван' } }, { date: '2026-12-21', crew: { 'Миксер 1': 'Пётр' } }], st);
  assert.strictEqual(T.shiftOperFor(crew, '2026-12-20', 'Большой'), 'Иван');
  assert.strictEqual(T.shiftOperFor(crew, '2026-12-21', 'Большой'), 'Пётр');
  const day = { date: '2026-12-20', tier: 'A', groups: [], batches: [{ pid: 'p', mx: 'Миксер 1', op: '', fill: 60, loadKg: 1000, unlKg: 1000, grps: [] }] };
  const ks = T.analyzeKeplerPeriod([day], [], [], st, { days: 7, shifts: [{ date: '2026-12-20', crew: { 'Большой': 'Иван' } }] });
  assert.deepStrictEqual(ks.boardCrew.map(r => [r.mixer, r.oper]), [['Большой', 'Иван']]);
  // Просев записан с другим написанием названия — человек всё равно находится.
  const sift = { date: '2026-12-20', kind: 'TMR', mixer: 'большой', oper: 'Олег', samples: [{ type: 'fresh', point: 1, w: [25, 210, 70, 180] }] };
  assert.strictEqual(T.analyzeKeplerPeriod([day], [sift], [], st, { days: 7 }).boardOper[0].key, 'Олег');
  // «Смена 20» — подпись по дате: в списке механизаторов это один пункт «не указан».
  assert.deepStrictEqual(T.analyzeKeplerPeriod([day, Object.assign({}, day, { date: '2026-12-19' })], [], [], st, { days: 7 }).boardOper.map(r => r.key), ['—']);
  assert.strictEqual(T.mixerFillStatus(0, st), null);
});

test('v2.3.3 analyzeKeplerPeriod: механизатор из графика важнее Kepler и просева, разбор по сменам', () => {
  const cfg = T.defaults();
  cfg.groups = ['Д1'];
  const day = (date, mx, op, fill) => ({
    date, tier: 'A', groups: [{ gid: '1', g: 'Д1', fed: 5000, plan: 5000, n: 1, t1: '07:00', bodies: 100 }],
    batches: [{ pid: 'P-' + date, mx, op, loadKg: 5000, unlKg: 5000, effUnlKg: 5000, planKg: 5000, fill, loadsCnt: 4, t0: '06:20', t1: '07:00', grps: [{ gid: '1', g: 'Д1', rawKg: 5000, effKg: 5000, planKg: 5000, est: false, t: '07:00' }] }]
  });
  const kd = [day('2026-11-20', 'М1', '', 60), day('2026-12-08', 'М1', 'Из Kepler', 60), day('2026-12-09', 'М1', 'Из Kepler', 80), day('2026-12-10', 'М1', '', 95)];
  const shifts = [{ date: '2026-12-08', crew: { 'м1': 'Петров' } }];
  const ks = T.analyzeKeplerPeriod(kd, [], [], cfg, { days: 7, endDate: '2026-12-10', shifts });
  const by = d => ks.batches.find(b => b.date === d);
  assert.strictEqual(by('2026-12-08').oper, 'Петров');
  assert.strictEqual(by('2026-12-08').opSrc, 'plan');
  assert.strictEqual(by('2026-12-09').oper, 'Из Kepler');
  assert.strictEqual(by('2026-12-10').opSrc, 'date');

  // Разбор смен: «Смена 10» — подпись по дате, в сравнении людей это «не указан» и стоит последним.
  assert.deepStrictEqual(ks.boardCrew.map(r => r.oper).slice(-1), ['—']);
  assert.strictEqual(ks.boardCrew.length, 3);
  assert.deepStrictEqual(ks.boardShift.map(r => r.date), ['2026-12-10', '2026-12-09', '2026-12-08']);
  assert.strictEqual(ks.boardShift[0].oper, '—');
  assert.strictEqual(ks.boardShift[2].kg, 5000);
  assert.strictEqual(ks.boardShift[2].avgFill, 60);
  assert.strictEqual(ks.boardShift[2].shifts, 1);

  // Отбор одной смены, одного человека и «не указан»; период 30 дней.
  const opt = o => T.analyzeKeplerPeriod(kd, [], [], cfg, Object.assign({ days: 7, endDate: '2026-12-10', shifts }, o));
  assert.deepStrictEqual(opt({ date: '2026-12-09' }).batches.map(b => b.date), ['2026-12-09']);
  assert.deepStrictEqual(opt({ oper: 'Петров' }).batches.map(b => b.date), ['2026-12-08']);
  assert.deepStrictEqual(opt({ oper: '—' }).batches.map(b => b.date), ['2026-12-10']);
  assert.strictEqual(opt({ days: 30 }).batches.length, 4);
});

test('v2.3.3 остатки «не взвешивали»: потребление не считается, причина названа', () => {
  const base = { date: '2026-12-10', group: 'Д1', heads: 100, fed: 4600, dm: 50 };
  const none = T.intakeCalc(Object.assign({ refNone: true }, base), st);
  assert.strictEqual(none.valid, true);
  assert.ok(!T.isNum(none.dmi));
  assert.match(none.check, /не взвешивали/);
  const q = T.intakeDataQuality(Object.assign({ refNone: true }, base), st);
  assert.strictEqual(q.level, 'incomplete');
  assert.ok(q.reasons.includes('остатки не взвешивали'));
  // Просто пустое поле — это ещё не «не взвешивали», а 0 по-прежнему значит «съели всё».
  assert.ok(T.intakeDataQuality(base, st).reasons.includes('не внесены остатки'));
  near(T.intakeCalc(Object.assign({ ref: 0 }, base), st).dmi, 23, 'СВ на голову при нуле');
});

// ---------- причины скачка потребления ----------
// Группа 100 голов: каждый день 5000 кг, остаток 200 кг, СВ 45 %. patch меняет отдельные дни по номеру.
const herd = (n, patch = {}) => T.intakeAll(Array.from({ length: n }, (_, i) => Object.assign(
  { date: T.isoFromDayNum(T.dayNum('2026-12-01') + i), group: 'Гр 1', heads: 100, fed: 5000, ref: 200, dm: 45 }, patch[i] || {})), st);
const jumps = (n, patch, opts) => T.intakeJumps(herd(n, patch), opts);
const marked = js => js.filter(j => j.mark);

test('скачок: раздали меньше при том же поголовье', () => {
  const [j, ...rest] = marked(jumps(8, { 7: { fed: 4000 } }));
  assert.strictEqual(rest.length, 0);
  assert.deepStrictEqual([j.date, j.kind, j.doubt], ['2026-12-08', 'feed', '']);
  assert.strictEqual(T.jumpText(j), 'Раздали меньше обычного');
  near(j.base, 21.6, 'обычный уровень');
  near(j.parts.feed, -4.5, 'вклад раздачи');
  assert.strictEqual(T.jumpText(marked(jumps(8, { 7: { fed: 6000 } }))[0]), 'Раздали больше обычного');
  // Голов прибавили больше, чем корма: всего раздали больше, на голову — меньше.
  assert.strictEqual(T.jumpText(marked(jumps(8, { 7: { heads: 130, fed: 5900 } }))[0]), 'На голову раздали меньше обычного');
});

test('скачок: остаток вырос при той же раздаче', () => {
  const j = marked(jumps(8, { 7: { ref: 1200 } }))[0];
  assert.deepStrictEqual([j.kind, j.doubt, T.jumpText(j)], ['appetite', '', 'Раздали как обычно, а съели меньше']);
  // Раздача тоже упала — «как обычно» писать нельзя.
  const both = marked(jumps(8, { 7: { ref: 1400, fed: 4500 } }))[0];
  assert.strictEqual(both.kind, 'appetite');
  assert.strictEqual(T.jumpText(both), 'Остаток больше обычного, и раздали меньше');
});

test('скачок: голов стало больше, а корма столько же; поровну — скачка нет', () => {
  const j = marked(jumps(8, { 7: { heads: 120 } }))[0];
  assert.deepStrictEqual([j.kind, T.jumpText(j)], ['heads', 'Голов стало больше, а корма столько же']);
  assert.deepStrictEqual([j.headsShift.from, j.headsShift.to, j.headsShift.vs], [100, 120, 'prev']);
  assert.strictEqual(T.jumpText(marked(jumps(8, { 7: { heads: 80 } }))[0]), 'Голов стало меньше, а корма столько же');
  assert.strictEqual(marked(jumps(8, { 7: { heads: 120, fed: 6000, ref: 240 } })).length, 0);
});

test('скачок: изменили СВ корма — сдвинулся расчёт, у показателя «корм на голову» его нет', () => {
  const up = marked(jumps(8, { 7: { dm: 50 } }))[0], down = marked(jumps(8, { 7: { dm: 40 } }))[0];
  assert.deepStrictEqual([up.kind, T.jumpText(up)], ['calc', 'Сдвинулся расчёт: СВ в ведомости повысили']);
  assert.strictEqual(T.jumpText(down), 'Сдвинулся расчёт: СВ в ведомости понизили');
  assert.strictEqual(marked(jumps(8, { 7: { dm: 50 } }, { metric: 'asfed' })).length, 0);
});

test('скачок: главная причина — того же знака, что и отклонение', () => {
  // СВ подняли (+), остаток вырос (−): итог вниз, значит причина — остаток.
  const j = marked(jumps(8, { 7: { dm: 50, ref: 1500 } }))[0];
  assert.ok(j.diff < 0 && j.parts.calc > 0);
  assert.strictEqual(j.kind, 'appetite');
});

test('скачок на нулевом остатке — сомнительный', () => {
  const wet = {};
  for (let i = 0; i < 7; i++) wet[i] = { ref: 900 };
  const j = marked(jumps(8, Object.assign({ 7: { ref: 0 } }, wet)))[0];
  assert.deepStrictEqual([j.kind, j.doubt], ['appetite', 'today']);
  assert.strictEqual(marked(jumps(8, Object.assign({ 7: { ref: 0 } }, wet), { skipZeros: true })).length, 0);
  // Остаток сегодня 0, но дело в раздаче — вывод на нуле не держится.
  assert.strictEqual(marked(jumps(8, { 7: { ref: 0, fed: 6000 } }))[0].doubt, '');
});

test('нули в базе сравнения: без них скачка нет — отметка сомнительная', () => {
  const patch = { 7: { ref: 700 } };
  for (let i = 0; i < 7; i++) patch[i] = { ref: i < 5 ? 0 : 700 };
  const all = jumps(8, patch);
  assert.deepStrictEqual(marked(all).map(j => [j.date, j.kind, j.doubt]), [['2026-12-06', 'appetite', 'base']]);
  assert.strictEqual(marked(jumps(8, patch, { skipZeros: true })).length, 0);
  // Нули есть, но вывод от них не зависит.
  assert.strictEqual(marked(jumps(8, { 2: { ref: 0 }, 7: { fed: 3500 } })).pop().doubt, '');
});

test('скачок держится несколько дней — один знак; после возврата — новый', () => {
  const low = { fed: 4200 }, js = jumps(12, { 7: low, 8: low, 9: low });
  assert.deepStrictEqual(marked(js).filter(j => j.pct < 0).map(j => j.date), ['2026-12-08']);
  assert.strictEqual(js[8].since, '2026-12-08');
  const again = marked(jumps(14, { 7: low, 12: low })).filter(j => j.pct < 0).map(j => j.date);
  assert.deepStrictEqual(again, ['2026-12-08', '2026-12-13']);
});

test('скачок: меньше двух предыдущих дней — отметок нет; «не взвешивали» не считается', () => {
  assert.strictEqual(marked(jumps(2, { 1: { fed: 2500 } })).length, 0);
  assert.strictEqual(marked(jumps(3, { 2: { fed: 2500 } })).length, 1);
  assert.strictEqual(marked(jumps(3, { 0: { ref: null, refNone: true }, 2: { fed: 2500 } })).length, 0);
  assert.strictEqual(jumps(3, { 1: { ref: null, refNone: true } }).length, 2);
});

test('скачок: у группы с большим разбросом порог выше 8 %', () => {
  const wavy = {};
  for (let i = 0; i < 10; i++) wavy[i] = { fed: i % 2 ? 5300 : 4700 };
  const calm = jumps(11, { 10: { fed: 5600 } }).pop(), noisy = jumps(11, Object.assign({ 10: { fed: 5600 } }, wavy)).pop();
  assert.deepStrictEqual([calm.thr, calm.mark], [8, true]);
  assert.ok(noisy.thr > 20 && !noisy.jump);
});

test('скачок: сумма вкладов сходится с отклонением при любых изменениях', () => {
  const patch = { 1: { refdm: 60 }, 2: { heads: 140, fed: 6100 }, 3: { ref: 0, dm: 38 }, 4: { ref: 2000, refdm: 52 }, 5: { dm: 51, heads: 70 }, 6: { fed: 2900, ref: 10 }, 7: { heads: 111, fed: 4321, ref: 777, dm: 47.5, refdm: 55 } };
  ['dmi', 'asfed'].forEach(metric => {
    const js = jumps(8, patch, { metric }).filter(j => j.parts), src = herd(8, patch);
    assert.strictEqual(js.length, 6);
    js.forEach(j => {
      near(j.parts.feed + j.parts.appetite + j.parts.calc, j.diff, metric + ' ' + j.date);
      if (metric === 'dmi') near(j.base, src.find(c => c.row.date === j.date).prevAvg7, 'база та же, что в «Потреблении»');
      else assert.strictEqual(j.parts.calc, 0);
    });
  });
});

// Несколько дней подряд с одной правкой: spell(7, 3, …) — дни 7, 8 и 9.
const spell = (from, n, patch) => Object.fromEntries(Array.from({ length: n }, (_, k) => [from + k, patch]));
const dates = js => js.map(j => j.date);

test('скачок усилился: второй знак в этот день, со своей причиной', () => {
  const js = jumps(11, { 7: { fed: 4400 }, 8: { fed: 4400, ref: 1300 }, 9: { fed: 4400, ref: 1300 } });
  assert.deepStrictEqual(marked(js).map(j => [j.date, j.kind]), [['2026-12-08', 'feed'], ['2026-12-09', 'appetite']]);
  assert.strictEqual(js[7].deeper, null);
  assert.strictEqual(js[8].deeper.date, '2026-12-08');
  near(js[8].deeper.pct, js[7].pct, 'с чем сравнили');
  assert.ok(Math.abs(js[8].pct) > Math.abs(js[7].pct) + js[8].thr);
  assert.strictEqual(js[8].since, '2026-12-08');
  near(js[8].parts.feed + js[8].parts.appetite + js[8].parts.calc, js[8].diff, 'сумма вкладов');
  // Следующий день не глубже — знака нет, но известно, где стоят знаки.
  assert.deepStrictEqual([js[9].mark, js[9].marks], [false, ['2026-12-08', '2026-12-09']]);
  // Стало хуже, но меньше чем на порог, — знак остаётся один.
  assert.deepStrictEqual(dates(marked(jumps(9, { 7: { fed: 4400 }, 8: { fed: 4200 } }))), ['2026-12-08']);
  // То же вверх.
  assert.deepStrictEqual(dates(marked(jumps(9, { 7: { fed: 5600 }, 8: { fed: 6400 } }))), ['2026-12-08', '2026-12-09']);
});

test('скачок: возврат к обычному после просадки или подъёма — не скачок', () => {
  const dip = jumps(12, spell(7, 3, { fed: 3800 })), up = jumps(12, spell(7, 3, { fed: 6300 }));
  assert.deepStrictEqual(dates(marked(dip)), ['2026-12-08']);
  assert.deepStrictEqual([dip[10].jump, dip[10].mark, dip[10].doubt], [false, false, '']);
  assert.deepStrictEqual([dip[10].back.since, dip[10].back.dir], ['2026-12-08', -1]);
  near(dip[10].back.level, 21.6, 'обычный уровень до просадки');
  assert.ok(dip[10].pct > dip[10].thr, 'по среднему за 7 дней это выглядело бы скачком');
  assert.deepStrictEqual(dates(marked(up)), ['2026-12-08']);
  assert.strictEqual(up[10].back.dir, 1);
  // День с пропуском внутри просадки расчёт не ломает.
  const gap = jumps(12, Object.assign(spell(7, 3, { fed: 3800 }), { 8: { fed: 3800, ref: null } }));
  assert.deepStrictEqual(dates(marked(gap)), ['2026-12-08']);
});

test('скачок: после просадки показатель ушёл выше прежнего — это скачок', () => {
  const js = jumps(11, Object.assign(spell(7, 3, { fed: 3800 }), { 10: { fed: 6200 } }));
  assert.deepStrictEqual(marked(js).map(j => [j.date, j.pct > 0]), [['2026-12-08', false], ['2026-12-11', true]]);
  assert.strictEqual(js[10].back, null);
});

test('скачок: просадка стала новым уровнем — возврат отмечен как скачок', () => {
  // Четыре дня из семи в базе — уже большинство; длинная просадка — тем более, хотя её отклонение давно «закончилось».
  [4, 6, 9, 13].forEach(n => {
    const js = jumps(7 + n + 1, spell(7, n, { fed: 3800 })), last = js[js.length - 1];
    assert.deepStrictEqual([last.mark, last.back, last.pct > 0], [true, null, true], n + ' дн.');
  });
});

test('скачок: до просадки меньше двух дней — сравнить не с чем, знак остаётся', () => {
  const js = T.intakeJumps(herd(6, { 0: { ref: null }, 1: { ref: null }, 4: { fed: 3000 } }), {});
  assert.deepStrictEqual(dates(marked(js)), ['2026-12-05']);
  assert.ok(js.every(j => j.back === null || j.back.level > 0));
});

test('правка СВ корма и количество корма названы отдельно, каждый со своим знаком', () => {
  // [СВ в ведомости], [съели корма], [съели СВ]
  const say = (dm, asfed) => T.dmShiftText(dm, asfed, [dm[0] * asfed[0] / 100, dm[1] * asfed[1] / 100]);
  assert.strictEqual(say([40.7, 43.7], [45.1, 39.4]),
    'СВ корма в ведомости повысили с 40,7 до 43,7 %: от этого съеденное СВ по расчёту выросло на 1,2 кг на голову. ' +
    'Самого корма съели меньше, 39,4 кг вместо 45,1 кг: это убавило 2,4 кг СВ. Итог: съеденное СВ снизилось с 18,4 до 17,2 кг (−6,2 %).');
  assert.match(say([40, 43], [40, 44]), /повысили .*выросло на 1,3 кг.*съели больше.*прибавило 1,6 кг СВ\. Итог: съеденное СВ выросло с 16,0 до 18,9 кг \(\+18,3 %\)/);
  assert.match(say([43, 40], [44, 40]), /понизили .*снизилось на 1,3 кг.*съели меньше.*убавило 1,6 кг СВ\. Итог: съеденное СВ снизилось/);
  assert.match(say([43, 40], [40, 46]), /понизили .*снизилось на 1,3 кг.*съели больше.*прибавило 2,5 кг СВ\. Итог: съеденное СВ выросло/);
  assert.match(say([40, 43], [45, 45.1]), /выросло на 1,4 кг на голову\. Самого корма съели почти столько же: 45,1 кг, было 45,0 кг\. Итог: съеденное СВ выросло/);
  // Вклады погасили друг друга.
  assert.match(say([40, 44], [44, 40]), /выросло на 1,7 кг.*убавило 1,7 кг СВ\. Итог: съеденное СВ почти не изменилось: было 17,6, стало 17,6 кг\.$/);
  // Молодняк ест мало — с сотыми.
  assert.match(say([40, 42], [12, 11]), /на 0,23 кг на голову.*убавило 0,41 кг СВ/);
});

test('правка СВ корма: без заметной правки или данных подсказки нет', () => {
  assert.strictEqual(T.dmShiftText([40, 40.9], [45, 40], [18, 16.4]), '');
  assert.strictEqual(T.dmShiftText([40, null], [45, 40], [18, 16.4]), '');
  // В ведомости СВ выросло, а в съеденном корме нет (правка пришлась на дни без остатков) — причину не выдумываем.
  assert.strictEqual(T.dmShiftText([40, 42], [45, 40], [18, 16]), '');
});

test('переспросить о СВ на голову: 28 кг — молчим, 28,1 — спрашиваем; берётся число с экрана', () => {
  const calc = (fed, extra) => T.intakeCalc(Object.assign({ date: '2026-12-20', group: 'Г1', heads: 100, fed, dm: 50 }, extra), st);
  const kinds = c => T.intakeDoubts(c, 100, null).map(d => d.kind);
  assert.deepStrictEqual(kinds(calc(5600)), []);                 // розданного СВ ровно 28,0
  assert.deepStrictEqual(kinds(calc(5608)), []);                 // 28,04 на экране тоже «28,0»
  assert.deepStrictEqual(kinds(calc(5620)), ['dm']);             // 28,1
  assert.deepStrictEqual(kinds(calc(5800, { ref: 300 })), []);   // роздано 29,0, но съедено 27,5
  assert.deepStrictEqual(kinds(calc(6000, { ref: 100 })), ['dm']);
  assert.deepStrictEqual(kinds(T.intakeCalc({ date: '2026-12-20', group: 'Г1' }, st)), []);
});

test('переспросить о поголовье: ±30 % и больше к прошлому разу', () => {
  const prev = { date: '2026-12-19', heads: 100 };
  const ask = (h, p) => T.intakeDoubts(null, h, p === undefined ? prev : p).map(d => d.kind);
  assert.deepStrictEqual(ask(130), ['heads']);
  assert.deepStrictEqual(ask(70), ['heads']);
  assert.deepStrictEqual(ask(129), []);
  assert.deepStrictEqual(ask(71), []);
  assert.deepStrictEqual(ask(100), []);
  assert.deepStrictEqual(ask(130, null), []);
  assert.deepStrictEqual(ask(130, { date: '2026-12-19', heads: 0 }), []);
  assert.deepStrictEqual(ask(130, { date: '2026-12-19' }), []);
  assert.deepStrictEqual(T.intakeDoubts(null, 120, { date: '2026-12-12', heads: 80 }),
    [{ kind: 'heads', heads: 120, prevHeads: 80, prevDate: '2026-12-12' }]);
});

test('прошлый раз — последняя запись той же группы за более раннюю дату', () => {
  const r = (date, group, heads, deleted) => ({ id: date + group, deleted, data: { date, group, heads } });
  const recs = [r('2026-12-20', 'Г1', 1), r('2026-12-12', 'Г1', 80), r('2026-12-15', 'Г1', 90),
    r('2026-12-18', 'Г2', 2), r('2026-12-19', 'Г1', 3, true), r('2026-12-25', 'Г1', 4)];
  assert.strictEqual(T.intakePrev(recs, 'Г1', '2026-12-20').heads, 90);
  assert.strictEqual(T.intakePrev(recs, 'Г1', '2026-12-12'), null);   // своя дата себе не «прошлый раз»
  assert.strictEqual(T.intakePrev(recs, 'Г3', '2026-12-20'), null);
});

test('правка замера с отметкой «внесено в Kepler»: процент изменился, в Kepler прежний или неизвестен — отметка снимается', () => {
  const was = { dm: 30, rationDm: 35 };
  // В рационе было 35, замер 30, отметили (в Kepler 30), исправили на 33 — корректировка от 30 к 33, а не от 35.
  assert.deepStrictEqual(T.dmEditMark(was, 33, 30, 35), { applied: false, rationDm: 30 });
  assert.deepStrictEqual(T.dmEditMark(was, 33, null, 35), { applied: false, rationDm: 30 });
  assert.deepStrictEqual(T.dmEditMark({ dm: 30.04 }, 33, 30, null), { applied: false, rationDm: 30 });
  assert.deepStrictEqual(T.dmEditMark(was, 33, 30, 31), { applied: false, rationDm: 31 });   // число вписал человек
});

test('правка замера с отметкой: в Kepler новый или третий процент, либо процент замера не менялся — отметка остаётся', () => {
  const was = { dm: 30, rationDm: 35 };
  const kept = (dm, feedDm) => assert.deepStrictEqual(T.dmEditMark(was, dm, feedDm, 35), { applied: true, rationDm: 35 }, dm + ' / ' + feedDm);
  kept(33, 33);       // в Kepler уже новый
  kept(33, 36.5);     // более поздний замер
  kept(30, 30);
  kept(30, 41);
  kept(30, null);
  kept(30.04, 30);    // до десятых процент тот же
  assert.strictEqual(T.dmEditMark(was, 30.06, 30, 35).applied, false);
});
