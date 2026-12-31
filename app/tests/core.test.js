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

// ---------- диагностика: новые правила на придуманной ферме ----------
const dDay = n => '2026-11-' + String(n).padStart(2, '0');
const dRange = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
function diagCfg(change) {
  const cfg = T.defaults();
  cfg.groups = ['Дойные 1', 'Дойные 2', 'Сухостой', 'Тёлки'];
  cfg.groupTypes = { 'Дойные 1': 'lact', 'Дойные 2': 'lact', 'Сухостой': 'dry1', 'Тёлки': 'heif_12' };
  cfg.mixers = ['Миксер А', 'Миксер Б'];
  cfg.mixerSpecs = { 'Миксер А': { maxKg: 6000 }, 'Миксер Б': { maxKg: 6000 } };
  if (change) change(cfg);
  return cfg;
}
// Обычный день: общий замес на две дойные группы утром и днём, сухостою один замес, тёлкам всегда две порции подряд.
// Получатель замеса: [группа, норма, вес (по умолчанию норма), прочие поля]. Остаток задан в процентах раздачи.
const diagDay = n => ({
  date: dDay(n),
  batches: [
    { mx: 'Миксер А', t: '07:00', to: [['Дойные 1', 2400], ['Дойные 2', 2400]] },
    { mx: 'Миксер А', t: '15:00', to: [['Дойные 1', 2400], ['Дойные 2', 2400]] },
    { mx: 'Миксер Б', t: '08:00', to: [['Сухостой', 1500]] },
    { mx: 'Миксер Б', t: '09:00', to: [['Тёлки', 600]] },
    { mx: 'Миксер Б', t: '09:12', to: [['Тёлки', 600]] }
  ],
  rows: { 'Дойные 1': { heads: 100, refPct: 2 }, 'Дойные 2': { heads: 100, refPct: 2 }, 'Сухостой': { heads: 50, refPct: 1 }, 'Тёлки': { heads: 40, refPct: 1 } }
});
// Записи фермы за дни days в том виде, в каком их хранит программа. change(день, номер) правит день до сборки.
function diagData(days, change) {
  const keplerDays = [], intakes = [];
  days.forEach(n => {
    const day = diagDay(n), fed = {};
    if (change) change(day, n);
    const batches = day.batches.map((b, i) => {
      const grps = b.to.map(([g, plan, kg = plan, more]) => {
        fed[g] = (fed[g] || 0) + kg;
        return Object.assign({ g, rawKg: kg, effKg: kg, planKg: plan, est: false, t: b.t }, more);
      });
      const sum = grps.reduce((s, x) => s + x.effKg, 0), load = b.load === undefined ? sum : b.load, unl = b.unl === undefined ? sum : b.unl;
      return { pid: day.date + '-' + i, mx: b.mx, loadKg: load, unlKg: unl, effUnlKg: unl, fill: b.fill === undefined ? 70 : b.fill, mixMin: b.mixMin || 20, t0: b.t, t1: b.t, grps };
    });
    if (batches.length) keplerDays.push({ date: day.date, groups: [], batches });
    Object.keys(day.rows).forEach(g => {
      const r = day.rows[g];
      if (!r) return;
      const f = r.fed === undefined ? (fed[g] || 0) : r.fed;
      const ref = r.ref !== undefined ? { ref: r.ref } : (r.refPct === null ? {} : { ref: Math.round(f * r.refPct / 100) });
      intakes.push(Object.assign({ date: day.date, group: g, heads: r.heads, fed: f, dm: 50 }, ref, r.extra));
    });
  });
  return { keplerDays, intakes, sessions: [], walks: [], manures: [], dms: [], events: [] };
}
const diagAt = (data, today, cfg) => T.diagnoseFarm(data, cfg || diagCfg(), { days: 14, today: dDay(today) });
// Утро 11-го: записи за 1–10-е число, change правит последний день.
const diagLast = (change, opt = {}) => diagAt(Object.assign(diagData(dRange(opt.from || 1, 10), (day, n) => { if (n === 10 && change) change(day); }), opt.data), 11, opt.cfg);
const cellOf = (diag, group, n) => diag.cells[group + '|' + dDay(n)];
const codes = cell => cell.reasons.map(r => r.code);
const reason = (cell, code) => cell.reasons.find(r => r.code === code);

test('Диагностика, веса миксеров: предел загрузки, 50, 80 и 120 % выгрузки, расхождение с нормой 20 %', () => {
  // Замес сухостоя: один получатель, норма 1 500 кг, миксер на 6 т — предел 6 300 кг
  const dry = (batch, cfg) => cellOf(diagLast(day => Object.assign(day.batches[2], batch), { cfg }), 'Сухостой', 10);
  const marks = c => codes(c).filter(x => ['SCALES', 'UNKNOWN', 'CHECK'].includes(x));
  let c = dry({});
  assert.deepStrictEqual([c.feed.n, c.feed.kg, c.feed.plan, c.feed.est, c.feed.unknown, c.feed.check], [1, 1500, 1500, false, false, false]);
  assert.deepStrictEqual(c.feed.times, ['08:00']);
  assert.deepStrictEqual(marks(c), []);
  assert.strictEqual(c.approx, false);

  // Загружено ровно предел — верим, на килограмм больше — раздача неизвестна и потребление не считается
  c = dry({ to: [['Сухостой', 6300]] });
  assert.deepStrictEqual([c.feed.kg, c.feed.unknown, c.feed.est], [6300, false, false]);
  c = dry({ to: [['Сухостой', 6300]], load: 6301 });
  assert.deepStrictEqual([c.feed.kg, c.feed.unknown], [null, true]);
  assert.deepStrictEqual(marks(c), ['UNKNOWN']);
  assert.strictEqual(reason(c, 'UNKNOWN').text, 'Весы ошиблись, раздача неизвестна. Исправьте её в ведомости, тогда посчитаем потребление');
  assert.strictEqual(c.dmi, null);
  assert.strictEqual(c.intake, null);

  // Выгружено ровно 50 % загруженного — только метка, вес как есть; меньше — раздачу берём по загрузке со знаком «≈»
  c = dry({ to: [['Сухостой', 1500, 750]], load: 1500 });
  assert.deepStrictEqual([c.feed.kg, c.feed.check, c.feed.est], [750, true, false]);
  assert.deepStrictEqual(marks(c), ['CHECK']);
  c = dry({ to: [['Сухостой', 1500, 749]], load: 1500 });
  assert.deepStrictEqual([c.feed.kg, c.feed.check, c.feed.est, c.feed.byLoad], [1500, false, true, true]);
  assert.deepStrictEqual(marks(c), ['SCALES']);
  assert.match(reason(c, 'SCALES').text, /по загрузке, ≈ 1\s500 кг/);
  assert.strictEqual(c.approx, true);
  near(c.dmi, (1500 - 7) * 0.5 / 50, 'потребление считается по раздаче из загрузки, а не по 749 кг из ведомости');

  // 80 % — ещё метка, больше — обычный замес
  assert.strictEqual(dry({ to: [['Сухостой', 1500, 1200]], load: 1500 }).feed.check, true);
  assert.deepStrictEqual(marks(dry({ to: [['Сухостой', 1500, 1201]], load: 1500 })), []);

  // 120 % — ещё верим выгрузке, больше — по загрузке; выгрузка больше предела — тоже по загрузке
  c = dry({ to: [['Сухостой', 1500, 1800]], load: 1500 });
  assert.deepStrictEqual([c.feed.kg, c.feed.est], [1800, false]);
  c = dry({ to: [['Сухостой', 1500, 1801]], load: 1500 });
  assert.deepStrictEqual([c.feed.kg, c.feed.est], [1500, true]);
  c = dry({ to: [['Сухостой', 5400, 6301]], load: 5400 });
  assert.deepStrictEqual([c.feed.kg, c.feed.est], [5400, true]);

  // Загрузка годится вместо выгрузки, только если сходится с нормой до 20 % включительно
  assert.deepStrictEqual([1800, 1801, 1200, 1199].map(load => dry({ to: [['Сухостой', 1500, 100]], load }).feed.kg), [1800, null, 1200, null]);
  assert.strictEqual(dry({ to: [['Сухостой', 0, 100]], load: 1500 }).feed.unknown, true, 'без нормы загрузку проверить нечем');

  // Загрузка не записана — проверить нечем, верим выгрузке
  c = dry({ load: 0 });
  assert.deepStrictEqual([c.feed.kg, c.feed.est, c.feed.unknown], [1500, false, false]);

  // Вместимость миксера не указана — предел 20 000 кг
  const noSpec = () => diagCfg(cfg => { delete cfg.mixerSpecs['Миксер Б']; });
  assert.strictEqual(dry({ to: [['Сухостой', 20000]] }, noSpec()).feed.unknown, false);
  assert.strictEqual(dry({ to: [['Сухостой', 20000]], load: 20001 }, noSpec()).feed.unknown, true);
});

test('Диагностика, веса миксеров: общий замес на две группы делится по норме, склады в раздачах не участвуют', () => {
  const data = diagData(dRange(1, 10), (day, n) => {
    if (n !== 10) return;
    // Утренний общий замес: загружено 4 000, выгружено 500 — весы выгрузки ошиблись, бункер по записи «переполнен»
    Object.assign(day.batches[0], { to: [['Дойные 1', 2400, 300], ['Дойные 2', 1600, 200]], load: 4000, fill: 99 });
    // Сухостой в одном замесе со складом: доля считается по норме всех получателей
    Object.assign(day.batches[2], { to: [['Сухостой', 1500, 10], ['', 1500, 10, { kn: 'ВР Склад' }]], load: 3000 });
    day.batches.push({ mx: 'Миксер Б', t: '20:00', to: [['', 5000, 5000, { kn: 'Склад телят' }]] });
  });
  const d = diagAt(data, 11), d1 = cellOf(d, 'Дойные 1', 10), d2 = cellOf(d, 'Дойные 2', 10), dry = cellOf(d, 'Сухостой', 10);
  assert.deepStrictEqual([d1.feed.n, d1.feed.kg, d1.feed.est, d1.feed.unknown], [2, 2400 + 2400, true, false]);
  assert.deepStrictEqual([d2.feed.n, d2.feed.kg, d2.feed.est], [2, 1600 + 2400, true]);
  assert.strictEqual(d1.fillPct, 70, 'загрузка бункера — только по замесу с исправными весами');
  assert.deepStrictEqual([dry.feed.kg, dry.feed.est], [1500, true]);
  assert.deepStrictEqual(d.groups, ['Дойные 1', 'Дойные 2', 'Сухостой', 'Тёлки']);
  assert.ok(!Object.keys(d.cells).some(k => /Склад/.test(k)));

  // Группа без нормы и группа, у которой доля загрузки расходится с нормой больше 20 %: раздача неизвестна у обеих
  const bad = diagLast(day => Object.assign(day.batches[0], { to: [['Дойные 1', 2400, 300], ['Дойные 2', 0, 200]], load: 4000 }));
  assert.strictEqual(cellOf(bad, 'Дойные 1', 10).feed.unknown, true);
  assert.strictEqual(cellOf(bad, 'Дойные 2', 10).feed.unknown, true);

  // Записи в обёртке {data: …} читаются так же
  const wrapped = Object.assign({}, data, { keplerDays: data.keplerDays.map(x => ({ id: 'kp', data: x })), intakes: data.intakes.map(x => ({ id: 'in', data: x })) });
  assert.deepStrictEqual(cellOf(diagAt(wrapped, 11), 'Дойные 1', 10).feed, d1.feed);
});

test('Диагностика, раздача исправлена вручную: при ошибке весов вес из ведомости главнее, в пределах 60–140 % нормы', () => {
  // Замес сухостоя: норма 1 500 кг. fed — раздача в ведомости, batch — что записали весы
  const dry = (batch, fed, ref = 15) => cellOf(diagLast(day => {
    Object.assign(day.batches[2], batch);
    Object.assign(day.rows['Сухостой'], { fed, ref });
  }), 'Сухостой', 10);
  const pick = c => [c.feed.kg, c.feed.manual, c.feed.est, c.feed.unknown];
  // Весы выгрузки ошиблись: без правки берётся загрузка, с правкой — ведомость
  const broken = { to: [['Сухостой', 1500, 100]], load: 1500 };
  let c = dry(broken, 1400);
  assert.deepStrictEqual(pick(c), [1400, true, true, false]);
  assert.strictEqual(c.feed.byLoad, false);
  assert.strictEqual(c.approx, true);
  assert.deepStrictEqual(reason(c, 'SCALES'), { code: 'SCALES', level: 'info', text: 'Весы ошиблись, раздача исправлена вручную: 1\u00A0400 кг' });
  assert.ok(!codes(c).includes('UNDERFED'), 'исправленный вручную вес не «измерен»');
  near(c.dmi, (1400 - 15) * 0.5 / 50, 'потребление — по ведомости');
  assert.deepStrictEqual(pick(dry(broken, 100)), [1500, false, true, false], 'в ведомости то же, что в Kepler: берётся загрузка');

  // Опечатка: 1 % нормы. Границы 60 и 140 %
  assert.deepStrictEqual(pick(dry(broken, 15, 0)), [1500, false, true, false]);
  assert.deepStrictEqual([900, 899, 2100, 2101].map(fed => dry(broken, fed).feed.manual), [true, false, true, false]);

  // Выгружено 50–80 % загруженного: отличие больше 2 % от веса Kepler (1 000 кг) — правка
  const weak = { to: [['Сухостой', 1500, 1000]], load: 1500 };
  assert.deepStrictEqual([1020, 1021, 980, 979].map(fed => dry(weak, fed).feed.manual), [false, true, false, true]);
  c = dry(weak, 1450);
  assert.deepStrictEqual([c.feed.kg, c.feed.check, codes(c).includes('CHECK'), codes(c).includes('UNDERFED')], [1450, true, true, false]);

  // 138 т в бункере: без правки раздача неизвестна, с правкой считается
  const heavy = { to: [['Сухостой', 1500]], load: 138000 };
  c = dry(heavy, 1500);
  assert.deepStrictEqual(pick(c), [null, false, false, true]);
  assert.strictEqual(c.dmi, null);
  c = dry(heavy, 1400);
  assert.deepStrictEqual(pick(c), [1400, true, true, false]);
  assert.ok(codes(c).includes('SCALES') && !codes(c).includes('UNKNOWN'));
  near(c.dmi, (1400 - 15) * 0.5 / 50);

  // Много осталось: исправленная вручную раздача годится, взятая по загрузке — нет
  assert.ok(codes(dry(broken, 1400, 100)).includes('LEFTOVERS'));
  assert.ok(!codes(dry(broken, 100, 100)).includes('LEFTOVERS'));

  // Весы исправны — ведомость раздачу не меняет
  c = dry({}, 1400);
  assert.deepStrictEqual(pick(c), [1500, false, false, false]);
  near(c.dmi, (1400 - 15) * 0.5 / 50, 'потребление, как и раньше, по ведомости');

  // Ведомость загружена до второй раздачи: 2 400 из нормы 4 800 — это меньше 60 %, берётся загрузка
  const early = cellOf(diagLast(day => {
    Object.assign(day.batches[1], { to: [['Дойные 1', 2400, 100], ['Дойные 2', 2400, 100]], load: 4800 });
    day.rows['Дойные 1'].fed = 2400;
  }), 'Дойные 1', 10);
  assert.deepStrictEqual(pick(early), [4800, false, true, false]);

  // Исправленная вручную раздача входит в обычное на голову
  const next = diagAt(diagData(dRange(1, 10), (day, n) => {
    if (n < 4 || n > 9) return;
    Object.assign(day.batches[2], broken);
    day.rows['Сухостой'].fed = 1400;
  }), 11);
  assert.strictEqual(cellOf(next, 'Сухостой', 10).feed.usualPerHead, 28);

  // Плохие замесы миксера считаются, даже когда раздачи исправлены
  const all = diagLast(day => {
    day.batches.slice(2).forEach(b => { b.unl = 5; });
    day.rows['Сухостой'].fed = 1400;
    day.rows['Тёлки'].fed = 1150;
  });
  assert.deepStrictEqual(all.roots.map(r => [r.code, r.groups.map(g => g.group)]), [['SCALES', ['Сухостой', 'Тёлки']]]);
});

test('Диагностика, обычное: перевод коров, мало истории, остаток 0 и день с неизвестной раздачей', () => {
  // Перевод: поголовье отличается от предыдущей записи на 8 % и больше
  const heads = (h, more) => cellOf(diagLast(day => Object.assign(day.rows['Дойные 1'], { heads: h }, more)), 'Дойные 1', 10);
  assert.strictEqual(heads(107).confounder, null);
  assert.ok(!codes(heads(93)).includes('MOVED'));
  let c = heads(108);
  assert.strictEqual(c.confounder, 'regroup');
  assert.strictEqual(c.prevHeads, 100);
  assert.match(reason(c, 'MOVED').text, /было 100 гол\., стало 108/);
  assert.deepStrictEqual([c.baseAvg, c.dmiDev], [null, null], 'в день перевода с обычным не сравниваем');
  assert.ok(c.dmi > 0);
  assert.strictEqual(heads(92).confounder, 'regroup');
  // …или размах поголовья за день не меньше 8 %
  assert.strictEqual(heads(100, { extra: { headsRange: [97, 104] } }).confounder, null);
  c = heads(100, { extra: { headsRange: [96, 104] } });
  assert.strictEqual(c.confounder, 'regroup');
  assert.match(reason(c, 'MOVED').text, /за день от 96 до 104 гол\./);
  // …или на этот день записана перегруппировка: для названных групп или для всех
  const ev = groups => diagLast(null, { data: { events: [{ date: dDay(10), eventType: 'regroup', title: 'Перевели коров', groups }] } });
  assert.deepStrictEqual(['Дойные 1', 'Дойные 2'].map(g => cellOf(ev(['Дойные 1']), g, 10).confounder), ['regroup', null]);
  assert.deepStrictEqual(['Дойные 1', 'Сухостой'].map(g => cellOf(ev([]), g, 10).confounder), ['regroup', 'regroup']);
  assert.strictEqual(cellOf(ev(['Дойные 1']), 'Дойные 1', 9).confounder, null, 'соседние дни события не трогаем');

  // День перевода не входит в обычное следующих дней
  const usual = (4800 - 96) * 0.5 / 100;
  const moved = diagAt(diagData(dRange(1, 10), (day, n) => { if (n === 9) day.rows['Дойные 1'].heads = 108; }), 11);
  assert.strictEqual(cellOf(moved, 'Дойные 1', 9).confounder, 'regroup');
  assert.deepStrictEqual(moved.confounders.map(x => x.key), ['Дойные 1|' + dDay(9)]);
  c = cellOf(moved, 'Дойные 1', 10);
  assert.strictEqual(c.confounder, null, 'обратно 108 → 100 — это меньше 8 %');
  near(c.baseAvg, usual, 'обычное без дня перевода');
  assert.strictEqual(c.dmiDev, 0);

  // Мало истории: для сравнения нужно 4 годных дня
  c = cellOf(diagLast(null, { from: 8 }), 'Дойные 1', 10);
  assert.match(reason(c, 'FEW_DAYS').text, /нужно 4 дня, есть 2/);
  assert.deepStrictEqual([c.baseAvg, c.dmiDev, c.feed.usualN, c.feed.usualPerHead], [null, null, null, null]);
  c = cellOf(diagLast(null, { from: 6 }), 'Дойные 1', 10);
  assert.ok(!codes(c).includes('FEW_DAYS'));
  near(c.baseAvg, usual);
  assert.deepStrictEqual([c.feed.usualN, c.feed.usualTimes, c.feed.usualPerHead, c.feed.perHead], [2, ['07:00', '15:00'], 48, 48]);

  // График группы из настроек заменяет число и время раздач из истории
  const sched = diagLast(null, { from: 9, cfg: diagCfg(cfg => { cfg.feedingSchedule = { 'Сухостой': ['18:00', '06:00'] }; }) });
  assert.deepStrictEqual([cellOf(sched, 'Сухостой', 10).feed.usualN, cellOf(sched, 'Сухостой', 10).feed.usualTimes], [2, ['06:00', '18:00']]);

  // Остаток 0 только помечаем
  c = cellOf(diagLast(day => { day.rows['Сухостой'].ref = 0; }), 'Сухостой', 10);
  assert.deepStrictEqual(reason(c, 'ZERO_REF'), { code: 'ZERO_REF', level: 'info', text: 'Остаток 0: съели всё или не взвешивали' });
  // Остаток не внесён и «не взвешивали»
  assert.ok(codes(cellOf(diagLast(day => { day.rows['Сухостой'].refPct = null; }), 'Сухостой', 10)).includes('NO_REF'));
  assert.ok(codes(cellOf(diagLast(day => Object.assign(day.rows['Сухостой'], { refPct: null, extra: { refNone: true } })), 'Сухостой', 10)).includes('REF_SKIPPED'));

  // День с неизвестной раздачей в обычное не входит
  const unk = diagAt(diagData(dRange(1, 10), (day, n) => { if (n === 9) Object.assign(day.batches[2], { to: [['Сухостой', 1500, 20]], load: 6301 }); }), 11);
  assert.strictEqual(cellOf(unk, 'Сухостой', 9).dmi, null);
  c = cellOf(unk, 'Сухостой', 10);
  near(c.baseAvg, (1500 - 15) * 0.5 / 50);
  assert.strictEqual(c.feed.usualPerHead, 30);
});

test('Диагностика, пропуски: пропуск, меньше раздач, обе порции подряд, сегодняшний и неполный день', () => {
  // Дойным 1 не привезли вторую раздачу: корма на голову вдвое меньше обычного
  let d = diagLast(day => { day.batches[1].to = [['Дойные 2', 2400]]; });
  let c = cellOf(d, 'Дойные 1', 10);
  assert.deepStrictEqual(reason(c, 'MISSED'), { code: 'MISSED', level: 'bad', text: 'Привезли 1 раз вместо 2: на голову 24 кг, обычно 48. Остаток при этом 2 %: возможно, одну раздачу не записали', unrecorded: true });
  assert.deepStrictEqual([c.feed.n, c.feed.usualN, c.feed.shiftMin], [1, 2, null]);
  assert.ok(!codes(cellOf(d, 'Дойные 2', 10)).some(x => ['MISSED', 'FEWER', 'SHIFT'].includes(x)));

  // Всё привезли за один раз: раздач меньше, а корма хватило. Граница — 75 % обычного на голову
  const once = kg => cellOf(diagLast(day => {
    day.batches[0].to = [['Дойные 1', 4800, kg]];
    day.batches[1].to = [['Дойные 2', 2400]];
    day.batches.push({ mx: 'Миксер А', t: '07:30', to: [['Дойные 2', 2400]] });
  }), 'Дойные 1', 10);
  assert.deepStrictEqual(reason(once(4800), 'FEWER'), { code: 'FEWER', level: 'warn', text: 'Привезли 1 раз вместо 2, но корма хватило: на голову 48 кг, обычно 48' });
  assert.ok(codes(once(3600)).includes('FEWER') && !codes(once(3600)).includes('MISSED'));
  assert.ok(codes(once(3599)).includes('MISSED') && !codes(once(3599)).includes('FEWER'));

  // Тёлки всегда получают обе порции подряд: это две раздачи, пропуска нет
  c = cellOf(diagLast(), 'Тёлки', 10);
  assert.deepStrictEqual(codes(c), []);
  assert.deepStrictEqual([c.feed.n, c.feed.usualN, c.feed.usualTimes, c.feed.shiftMin], [2, 2, ['09:00', '09:12'], 0]);
  // Обе порции одним замесом: раздач меньше, корма столько же
  c = cellOf(diagLast(day => { day.batches.splice(3, 2, { mx: 'Миксер Б', t: '09:00', to: [['Тёлки', 1200]] }); }), 'Тёлки', 10);
  assert.ok(codes(c).includes('FEWER') && !codes(c).includes('MISSED'));

  // Сегодня сделаны только утренние замесы: день ещё идёт, пропусков и сдвигов нет
  const half = diagData(dRange(1, 11), (day, n) => {
    if (n !== 11) return;
    day.batches = day.batches.filter(b => b.t < '12:00');
    Object.keys(day.rows).forEach(g => { day.rows[g].refPct = null; });
  });
  c = cellOf(diagAt(half, 11), 'Дойные 1', 11);
  assert.deepStrictEqual([c.feed.n, c.feed.usualN], [1, 2]);
  assert.ok(!codes(c).some(x => ['MISSED', 'FEWER', 'SHIFT'].includes(x)));
  // Назавтра тот же день выглядит загруженным не полностью: последний замес в 09:12 вместо 15:00, судить о пропусках нельзя
  c = cellOf(diagAt(half, 12), 'Дойные 1', 11);
  assert.ok(!codes(c).some(x => ['MISSED', 'FEWER', 'SHIFT'].includes(x)));
  // А когда вечерних замесов нет только у одной группы, день полный и это пропуск
  assert.ok(codes(cellOf(diagAt(diagData(dRange(1, 11), (day, n) => { if (n === 11) day.batches[1].to = [['Дойные 2', 2400]]; }), 12), 'Дойные 1', 11)).includes('MISSED'));
});

test('Диагностика, обычное на голову: нужно 4 дня с известной раздачей и без перевода', () => {
  // 10-го дойным 1 не привезли вторую раздачу. До этого дни from–9, hist правит их
  const farm = (from, hist) => diagData(dRange(from, 10), (day, n) => {
    if (n === 10) day.batches[1].to = [['Дойные 2', 2400]];
    else if (hist) hist(day, n);
  });
  const at = (data, cfg) => cellOf(diagAt(data, 11, cfg), 'Дойные 1', 10);
  const few = { code: 'FEWER', level: 'warn', text: 'Привезли 1 раз вместо 2, на голову сравнить не с чем: мало истории' };
  const moved = (day, n) => { if (n === 8) day.rows['Дойные 1'].heads = 108; };
  const unknown = (day, n) => { if (n === 8) day.batches[0].load = 6301; };

  // Четыре дня истории — пропуск
  assert.ok(codes(at(farm(6))).includes('MISSED'));
  // Один из них с переводом или с неизвестной раздачей — на голову не с чем, а число и время раздач обычные
  [moved, unknown].forEach(hist => {
    const c = at(farm(6, hist));
    assert.deepStrictEqual(reason(c, 'FEWER'), few);
    assert.ok(!codes(c).includes('MISSED'));
    assert.deepStrictEqual([c.feed.usualN, c.feed.usualTimes, c.feed.usualPerHead], [2, ['07:00', '15:00'], null]);
    // Пятый день истории возвращает сравнение на голову
    assert.strictEqual(at(farm(5, hist)).feed.usualPerHead, 48);
  });
  // Вес известен только в одном дне из четырёх
  assert.deepStrictEqual(reason(at(farm(6, (day, n) => { if (n < 9) day.batches[0].load = 6301; })), 'FEWER'), few);
  // График из настроек при короткой истории: число раздач есть, на голову сравнить не с чем
  const cfg = diagCfg(c => { c.feedingSchedule = { 'Дойные 1': ['07:00', '15:00'] }; });
  assert.deepStrictEqual(reason(at(farm(8), cfg), 'FEWER'), few);
  // Сегодняшняя раздача неизвестна — пишем про вес
  const c = at(diagData(dRange(1, 10), (day, n) => {
    if (n !== 10) return;
    day.batches[0].load = 6301;
    day.batches[1].to = [['Дойные 2', 2400]];
  }));
  assert.strictEqual(reason(c, 'FEWER').text, 'Привезли 1 раз вместо 2, вес раздачи неизвестен');
});

test('Диагностика, раздача загружена не вся: потребление не считаем, в обычное и итог такой день не идёт', () => {
  const usual = (4800 - 96) * 0.5 / 100;
  // На дне n вечерних замесов нет ни у кого: дойные получили по одной раздаче, row правит их строку ведомости
  const cut = (days, n, row) => diagData(days, (day, k) => {
    if (k !== n) return;
    day.batches.splice(1, 1);
    if (row) Object.assign(day.rows['Дойные 1'], row);
  });
  const at = row => diagAt(cut(dRange(1, 10), 10, row), 11);
  let d = at(), c = cellOf(d, 'Дойные 1', 10);
  assert.strictEqual(d.dayPartial, dDay(10));
  assert.deepStrictEqual(c.reasons, [{ code: 'PART_DAY', level: 'info', text: 'Раздача за день загружена не вся: потребление не считаем' }]);
  assert.deepStrictEqual([c.status, c.dmi, c.intake, c.refPct, c.baseAvg, c.dmiDev, c.hasIntakeNoRef], ['incomplete', null, null, null, null, null, false]);
  // У сухостоя и тёлок раздач как обычно: их день считается, а в итог идут только они
  assert.ok(cellOf(d, 'Сухостой', 10).dmi > 0);
  assert.deepStrictEqual([d.total.date, d.total.groups, d.total.lact.groups], [dDay(10), 2, 0]);
  // Без остатка причина своя
  c = cellOf(at({ refPct: null }), 'Дойные 1', 10);
  assert.deepStrictEqual([codes(c), c.status], [['NO_REF'], 'incomplete']);
  // Ведомость не больше Kepler + 2 % — не вся; больше — значит, раздачу внесли, и она идёт в расчёт
  assert.deepStrictEqual([2400, 2448, 2449, 4800].map(fed => cellOf(at({ fed, ref: 96 }), 'Дойные 1', 10).dmi === null), [true, true, false, false]);
  near(cellOf(at({ fed: 4800, ref: 96 }), 'Дойные 1', 10).dmi, usual);

  // Следующий день: неполный не входит в обычное потребление, даже когда остаток за него внесён
  d = diagAt(cut(dRange(1, 11), 10), 12);
  c = cellOf(d, 'Дойные 1', 11);
  near(c.baseAvg, usual);
  assert.deepStrictEqual([c.dmiDev, c.reasons], [0, []]);
  // То же для неполного дня раньше окна экрана
  d = T.diagnoseFarm(cut(dRange(1, 13), 6), diagCfg(), { days: 7, today: dDay(14) });
  assert.strictEqual(d.dates[0], dDay(8));
  near(cellOf(d, 'Дойные 1', 12).baseAvg, usual);

  // Идущий день с внесёнными остатками: дойным пока привезли только раз
  d = diagAt(cut(dRange(1, 10), 10), 10);
  c = cellOf(d, 'Дойные 1', 10);
  assert.deepStrictEqual([codes(c), c.status, c.dmi], [['PART_DAY'], 'incomplete', null]);
  assert.ok(cellOf(d, 'Сухостой', 10).dmi > 0);

  // Полный день, а раздач меньше обычного — это пропуск, потребление считается
  c = cellOf(diagLast(day => { day.batches[1].to = [['Дойные 2', 2400]]; }), 'Дойные 1', 10);
  assert.ok(codes(c).includes('MISSED') && !codes(c).includes('PART_DAY') && c.dmi > 0);
});

test('Диагностика, пропуски: группе не привезли ни разу', () => {
  // За дни days группе g ничего не привезли; строки ведомости за эти дни нет, если не задана row
  const none = (g, days, row) => diagData(dRange(1, 10), (day, n) => {
    if (!days.includes(n)) return;
    day.batches.forEach(b => { b.to = b.to.filter(x => x[0] !== g); });
    day.batches = day.batches.filter(b => b.to.length);
    day.rows[g] = row ? Object.assign(day.rows[g], row) : null;
  });
  // Одна раздача в день и ни одной
  let c = cellOf(diagAt(none('Сухостой', [10]), 11), 'Сухостой', 10);
  assert.deepStrictEqual(c.reasons, [{ code: 'MISSED', level: 'bad', text: 'Не привезли ни разу, обычно 1 раз в день' }]);
  assert.deepStrictEqual([c.feed.n, c.feed.times, c.feed.kg, c.feed.perHead, c.feed.usualN, c.feed.usualTimes, c.feed.usualPerHead], [0, [], 0, null, 1, ['08:00'], 30]);
  // Две и ни одной
  c = cellOf(diagAt(none('Дойные 1', [10]), 11), 'Дойные 1', 10);
  assert.strictEqual(reason(c, 'MISSED').text, 'Не привезли ни разу, обычно 2 раза в день');
  assert.ok(!codes(cellOf(diagAt(none('Дойные 1', [10]), 11), 'Дойные 2', 10)).includes('MISSED'));

  // Второй день подряд без раздач: группу, скорее всего, расформировали — больше не пишем
  let d = diagAt(none('Сухостой', [9, 10]), 11);
  assert.ok(codes(cellOf(d, 'Сухостой', 9)).includes('MISSED'));
  assert.deepStrictEqual([cellOf(d, 'Сухостой', 10).feed, cellOf(d, 'Сухостой', 10).reasons], [null, []]);
  // Кормление через день пропусков не даёт
  d = diagAt(none('Сухостой', [1, 3, 5, 7, 9]), 11);
  assert.deepStrictEqual([5, 7, 9].map(n => cellOf(d, 'Сухостой', n).reasons.length), [0, 0, 0]);
  // В ведомости есть раздача, внесённая вручную, или записано поголовье 0
  assert.ok(!codes(cellOf(diagAt(none('Сухостой', [10], { fed: 1500 }), 11), 'Сухостой', 10)).includes('MISSED'));
  assert.ok(!codes(cellOf(diagAt(none('Сухостой', [10], { heads: 0, fed: 0, refPct: null }), 11), 'Сухостой', 10)).includes('MISSED'));
  // На этот день записан перевод коров
  d = diagAt(Object.assign(none('Сухостой', [10]), { events: [{ date: dDay(10), eventType: 'regroup', title: 'Группу развели', groups: ['Сухостой'] }] }), 11);
  assert.ok(!codes(cellOf(d, 'Сухостой', 10)).includes('MISSED'));
  // Сегодняшний день ещё идёт
  assert.strictEqual(cellOf(diagAt(none('Сухостой', [10]), 10), 'Сухостой', 10).feed, null);
  // День загружен не полностью: вечерних замесов нет ни у кого
  const part = diagData(dRange(1, 10), (day, n) => {
    if (n !== 10) return;
    day.batches = [day.batches[0]];
    day.rows['Сухостой'] = null;
  });
  assert.strictEqual(cellOf(diagAt(part, 11), 'Сухостой', 10).feed, null);
});

test('Диагностика, сдвиг раздачи: раньше и позже, 59, 60 и 120 минут', () => {
  // Сухостою обычно привозят в 08:00
  const at = t => cellOf(diagLast(day => { day.batches[2].t = t; }), 'Сухостой', 10);
  [['08:59', 59, null], ['09:00', 60, 'warn'], ['09:59', 119, 'warn'], ['10:00', 120, 'bad'],
    ['07:01', -59, null], ['07:00', -60, 'warn'], ['06:01', -119, 'warn'], ['06:00', -120, 'bad']].forEach(([t, min, level]) => {
    const c = at(t), r = reason(c, 'SHIFT');
    assert.deepStrictEqual([c.feed.shiftMin, c.feed.shiftIdx, r ? r.level : null], [min, 0, level], t);
  });
  assert.strictEqual(reason(at('10:35'), 'SHIFT').text, 'Раздача в 10:35, на 2 ч 35 мин позже обычного');
  assert.strictEqual(reason(at('07:00'), 'SHIFT').text, 'Раздача в 07:00, на 1 ч раньше обычного');
  // Сдвиг второй раздачи дойных
  const c = cellOf(diagLast(day => { day.batches[1].t = '17:35'; }), 'Дойные 1', 10);
  assert.deepStrictEqual(reason(c, 'SHIFT'), { code: 'SHIFT', level: 'bad', text: '2-я раздача в 17:35, на 2 ч 35 мин позже обычного' });
  assert.deepStrictEqual([c.feed.shiftMin, c.feed.shiftIdx], [155, 1]);
  // Сдвиги почти равны: обычное время 08:00 и 15:59:30, привезли в 06:00 и 18:00. −120 и +120,5 минуты — называем
  // вторую раздачу, хотя целых минут у обеих по 120
  const near = cellOf(diagAt(diagData(dRange(2, 10), (day, n) => {
    day.batches[0].t = n === 10 ? '06:00' : '08:00';
    day.batches[1].t = n === 10 ? '18:00' : (n % 2 ? '16:00' : '15:59');
  }), 11), 'Дойные 1', 10);
  assert.deepStrictEqual([near.feed.shiftMin, near.feed.shiftIdx, reason(near, 'SHIFT').text], [120, 1, '2-я раздача в 18:00, на 2 ч позже обычного']);
  // Точные сдвиги равны — остаётся первая раздача
  const even = cellOf(diagLast(day => { day.batches[0].t = '06:00'; day.batches[1].t = '16:00'; }), 'Дойные 1', 10);
  assert.deepStrictEqual([even.feed.shiftMin, even.feed.shiftIdx], [-60, 0]);
  // Сегодня о сдвиге не судим
  const today =diagAt(diagData(dRange(1, 11), (day, n) => { if (n === 11) day.batches[2].t = '11:00'; }), 11);
  assert.ok(!codes(cellOf(today, 'Сухостой', 11)).includes('SHIFT'));
});

test('Диагностика, норма Kepler: недодали 10 % и 50 кг, снижение нормы и с какого дня', () => {
  const dry = (plan, kg, more) => cellOf(diagLast(day => Object.assign(day.batches[2], { to: [['Сухостой', plan, kg]] }, more)), 'Сухостой', 10);
  assert.deepStrictEqual(reason(dry(1500, 1350), 'UNDERFED'), { code: 'UNDERFED', level: 'bad', text: 'Недодали 150 кг: дали 1\u00A0350 при норме 1\u00A0500 (−10 %)' });
  assert.ok(!codes(dry(1500, 1351)).includes('UNDERFED'), 'меньше 10 %');
  assert.ok(codes(dry(500, 449)).includes('UNDERFED'), '51 кг и больше 10 %');
  assert.ok(!codes(dry(500, 450)).includes('UNDERFED'), 'ровно 50 кг — мало');
  assert.ok(codes(dry(400, 340)).includes('UNDERFED'));
  assert.ok(!codes(dry(300, 255)).includes('UNDERFED'), '15 %, но всего 45 кг');
  // Вес взят по загрузке — «недодали» не пишем: он не измерен
  const est = dry(1500, 100, { load: 1250 });
  assert.deepStrictEqual([est.feed.kg, est.feed.est, codes(est).includes('UNDERFED')], [1250, true, false]);
  // При пропуске «недодали» не повторяем
  const miss = cellOf(diagLast(day => { day.batches[0].to = [['Дойные 1', 2400, 2000], ['Дойные 2', 2400]]; day.batches[1].to = [['Дойные 2', 2400]]; }), 'Дойные 1', 10);
  assert.ok(codes(miss).includes('MISSED') && !codes(miss).includes('UNDERFED'));

  // Норму на голову снизили: раздали по новой норме
  const cut = (pct, days, more) => diagData(dRange(1, 10), (day, n) => {
    if (days.includes(n)) day.batches[2].to = [['Сухостой', 1500 * (100 - pct) / 100]];
    if (more) more(day, n);
  });
  let d = diagAt(cut(15, [9, 10]), 11);
  assert.deepStrictEqual(reason(cellOf(d, 'Сухостой', 9), 'NORM_CUT'),
    { code: 'NORM_CUT', level: 'warn', since: dDay(9), text: 'Норму на голову снизили на 15 % с 09.11: 25,5 кг вместо 30' });
  assert.strictEqual(reason(cellOf(d, 'Сухостой', 10), 'NORM_CUT').since, dDay(9), 'на второй день помним, с какого дня');
  assert.match(reason(cellOf(d, 'Сухостой', 10), 'NORM_CUT').text, /на 15 % с 09\.11/);
  assert.deepStrictEqual([cellOf(d, 'Сухостой', 10).feed.planPerHead, cellOf(d, 'Сухостой', 10).feed.usualPlanPerHead], [25.5, 30]);
  assert.ok(!codes(cellOf(d, 'Сухостой', 10)).includes('UNDERFED'), 'раздали по норме — не «недодали»');
  assert.ok(!codes(cellOf(diagAt(cut(9, [10]), 11), 'Сухостой', 10)).includes('NORM_CUT'));
  assert.ok(codes(cellOf(diagAt(cut(10, [10]), 11), 'Сухостой', 10)).includes('NORM_CUT'), 'ровно 10 % — уже снижение');
  // Через несколько дней сниженная норма становится обычной
  d = diagAt(cut(15, [5, 6, 7, 8, 9, 10]), 11);
  assert.deepStrictEqual([5, 6, 10].map(n => codes(cellOf(d, 'Сухостой', n)).includes('NORM_CUT')), [true, true, false]);
  // В день перевода и при короткой истории о норме не судим
  d = diagAt(cut(15, [10], (day, n) => { if (n === 10) day.rows['Сухостой'].heads = 55; }), 11);
  assert.ok(codes(cellOf(d, 'Сухостой', 10)).includes('MOVED') && !codes(cellOf(d, 'Сухостой', 10)).includes('NORM_CUT'));
  d = diagAt(Object.assign(cut(15, [10]), { keplerDays: cut(15, [10]).keplerDays.slice(6) }), 11);
  assert.strictEqual(cellOf(d, 'Сухостой', 10).feed.usualPlanPerHead, null);
  // Снижение видно в тот же день, без остатков
  d = diagAt(diagData(dRange(1, 11), (day, n) => {
    if (n !== 11) return;
    day.batches[2].to = [['Сухостой', 1200]];
    Object.keys(day.rows).forEach(g => { day.rows[g].refPct = null; });
  }), 11);
  assert.strictEqual(reason(cellOf(d, 'Сухостой', 11), 'NORM_CUT').since, dDay(11));
});

test('Диагностика, потребление: много осталось, съели меньше и порог 12 % у дойных', () => {
  const ref = (g, kg, cfg) => cellOf(diagLast(day => { day.rows[g].ref = kg; }, { cfg }), g, 10);
  // Дойные: цель 1–3 %, «много» — больше 6 % розданного (4 800 кг)
  let c = ref('Дойные 1', 288);
  assert.ok(!codes(c).includes('LEFTOVERS'));
  assert.deepStrictEqual(reason(c, 'REF_RANGE'), { code: 'REF_RANGE', level: 'warn', text: 'Остаток больше цели: 6 %, цель 1–3 %' });
  assert.ok(codes(ref('Дойные 1', 289)).includes('LEFTOVERS'));
  c = ref('Дойные 1', 900);
  assert.deepStrictEqual(reason(c, 'LEFTOVERS'), { code: 'LEFTOVERS', level: 'bad', text: 'Много осталось: 18,8 %, цель 1–3 %' });
  assert.ok(!codes(c).includes('ATE_LESS') && !codes(c).includes('REF_RANGE'), 'съели меньше на 17 %, но причина уже названа');
  // Сухостой: цель 0,5–2 %, жёлтая клетка
  assert.strictEqual(reason(ref('Сухостой', 61), 'LEFTOVERS').level, 'warn');
  assert.ok(!codes(ref('Сухостой', 60)).includes('LEFTOVERS'));
  assert.match(reason(ref('Сухостой', 3), 'REF_RANGE').text, /Остаток меньше цели: 0,2 %, цель 0,5–2 %/);
  // Раздача взята по загрузке — о «много осталось» не судим
  c = cellOf(diagLast(day => { Object.assign(day.batches[2], { to: [['Сухостой', 1500, 100]], load: 1500 }); day.rows['Сухостой'].ref = 100; }), 'Сухостой', 10);
  assert.ok(c.feed.est && !codes(c).includes('LEFTOVERS'));

  // Съели меньше: раздали как обычно, а остаток вырос. Цель остатка у дойных здесь 2–6 %
  const wide = () => diagCfg(cfg => { cfg.p.refMin = 2; cfg.p.refMax = 6; });
  c = ref('Дойные 1', 576, wide());
  assert.deepStrictEqual(reason(c, 'ATE_LESS'), { code: 'ATE_LESS', level: 'bad', text: 'Съели на 10,2 % меньше обычного. Раздали как обычно, а съели меньше' });
  assert.strictEqual(c.dmiDev, -10.2);
  assert.ok(codes(c).includes('REF_RANGE'));
  assert.ok(!codes(ref('Дойные 1', 440, wide())).includes('ATE_LESS'), 'спад 7 % меньше порога 8 %');
  assert.ok(codes(ref('Дойные 1', 577, wide())).includes('LEFTOVERS') && !codes(ref('Дойные 1', 577, wide())).includes('ATE_LESS'));
  // Недодали на 15 %: съели меньше из-за раздачи, отдельной причины нет
  c = cellOf(diagLast(day => { day.batches.forEach(b => { b.to = b.to.map(x => x[0] === 'Дойные 1' ? [x[0], 2400, 2040] : x); }); }), 'Дойные 1', 10);
  assert.ok(codes(c).includes('UNDERFED') && !codes(c).includes('ATE_LESS'));
  assert.ok(c.dmiDev < -12);
  // В день перевода и при короткой истории не сравниваем
  c = cellOf(diagLast(day => Object.assign(day.rows['Дойные 1'], { heads: 120 }), { cfg: wide() }), 'Дойные 1', 10);
  assert.ok(!codes(c).includes('ATE_LESS'));
  c = cellOf(diagLast(day => { day.rows['Дойные 1'].ref = 576; }, { cfg: wide(), from: 7 }), 'Дойные 1', 10);
  assert.ok(codes(c).includes('FEW_DAYS') && !codes(c).includes('ATE_LESS'));

  // Порог 12 % у дойных: у группы с большим разбросом порог из «Сравнения групп» около 17 %
  const noisy = pct => diagAt(diagData(dRange(1, 10), (day, n) => {
    ['Дойные 1', 'Сухостой'].forEach(g => { day.rows[g].refPct = n === 10 ? pct : (n % 2 ? 2 : 10); });
  }), 11, diagCfg(cfg => { Object.assign(cfg.p, { refMin: 0, refMax: 20, refDryMin: 0, refDryMax: 20 }); }));
  let d = noisy(18);
  assert.ok(cellOf(d, 'Дойные 1', 10).dmiDev < -13 && cellOf(d, 'Сухостой', 10).dmiDev < -13);
  assert.ok(codes(cellOf(d, 'Дойные 1', 10)).includes('ATE_LESS'), 'дойные: спад 13 % больше 12 %');
  assert.ok(!codes(cellOf(d, 'Сухостой', 10)).includes('ATE_LESS'), 'сухостой: 13 % меньше его порога');
  assert.ok(!codes(cellOf(noisy(16), 'Дойные 1', 10)).includes('ATE_LESS'), 'дойные: спад 11 % меньше 12 %');
});

test('Диагностика, клетка: цвет по самой серьёзной причине, пометки без цвета', () => {
  const calm = diagLast();
  assert.deepStrictEqual(calm.cellList.filter(c => c.date === dDay(10)).map(c => c.status), ['good', 'good', 'good', 'good']);
  assert.deepStrictEqual(calm.roots, [], 'в спокойный день карточек нет');
  assert.deepStrictEqual([calm.day, calm.refDay, calm.dayPartial, calm.dayPartialText], [dDay(10), dDay(10), '', '']);
  assert.strictEqual(cellOf(calm, 'Дойные 1', 11).status, 'empty');
  ['lostDmKg', 'confidence', 'delayT1', 'missedT2', 'qualityNote', 'isEstimated'].forEach(k => assert.ok(!(k in cellOf(calm, 'Дойные 1', 10)), k));
  ['totalLostDmKg', 'totalMilkRiskKg', 'peakLostDmKg', 'peakMilkRiskKg', 'peakLostDate'].forEach(k => assert.ok(!(k in calm), k));
  assert.strictEqual(T.diagNoData, undefined);

  const st = (change, opt) => cellOf(diagLast(change, opt), 'Сухостой', 10).status;
  assert.strictEqual(st(day => { day.batches[2].to = [['Сухостой', 1500, 1300]]; }), 'bad', 'недодали');
  assert.strictEqual(st(day => { day.batches[2].t = '09:00'; }), 'warn', 'сдвиг на час');
  assert.strictEqual(st(day => { day.rows['Сухостой'].heads = 60; }), 'confounder');
  assert.strictEqual(st(day => { day.batches[2].load = 6301; }), 'unknown');
  assert.strictEqual(st(day => { day.rows['Сухостой'].refPct = null; }), 'incomplete');
  assert.strictEqual(st(null, { from: 8 }), 'few');
  // Остаток 0 — только пометка: клетка остаётся зелёной
  const zero = cellOf(diagLast(day => { day.rows['Сухостой'].ref = 0; }), 'Сухостой', 10);
  assert.deepStrictEqual([zero.status, codes(zero)], ['good', ['ZERO_REF']]);
  // Группе не привезли ни разу: клетка красная, а не пустая
  const none = diagLast(day => { day.batches.splice(2, 1); day.rows['Сухостой'] = null; });
  assert.strictEqual(cellOf(none, 'Сухостой', 10).status, 'bad');
  assert.deepStrictEqual(none.roots.map(r => [r.code, r.level, r.groups.map(g => g.group)]), [['MISSED', 'bad', ['Сухостой']]]);
  assert.strictEqual(none.roots[0].text, '10.11. Не привезли ни разу, обычно 1 раз в день.');

  // Бункер: перегруз красит, малая загрузка — нет; долгий замес — жёлтый
  const fill = (f, more) => cellOf(diagLast(day => Object.assign(day.batches[2], { fill: f }, more)), 'Сухостой', 10);
  assert.deepStrictEqual([fill(96).status, fill(86).status, fill(85).status, fill(20).status], ['bad', 'warn', 'good', 'good']);
  assert.match(reason(fill(96), 'OVERLOAD').text, /Бункер перегружен: 96 %/);
  assert.deepStrictEqual([fill(70, { mixMin: 76 }).status, codes(fill(70, { mixMin: 76 }))], ['warn', ['LONG_MIX']]);
  // Причины идут от серьёзных к пометкам
  const many = cellOf(diagLast(day => { Object.assign(day.batches[2], { t: '09:10', to: [['Сухостой', 1500, 1300]], fill: 90 }); day.rows['Сухостой'].ref = 0; }), 'Сухостой', 10);
  assert.deepStrictEqual(codes(many), ['UNDERFED', 'SHIFT', 'OVERLOAD', 'ZERO_REF']);
  assert.deepStrictEqual(many.reasons.map(r => r.level), ['bad', 'warn', 'warn', 'info']);
});

test('Диагностика, карточки: простой миксера вместе со сдвигами, ошибки весов и сегодняшний день', () => {
  // Миксер Б начал на три часа позже: сдвиги его групп идут в карточку простоя, отдельной карточки нет
  let d = diagLast(day => { day.batches[2].t = '11:00'; day.batches[3].t = '12:00'; day.batches[4].t = '12:12'; });
  assert.deepStrictEqual(d.roots.map(r => r.code), ['MIXER_IDLE']);
  let rc = d.roots[0];
  assert.deepStrictEqual([rc.level, rc.date, rc.since, rc.groups.map(g => g.group), rc.cellKeys], ['bad', dDay(10), '', ['Сухостой', 'Тёлки'], ['Сухостой|' + dDay(10), 'Тёлки|' + dDay(10)]]);
  assert.strictEqual(rc.title, 'Миксер «Миксер Б» простаивал');
  assert.strictEqual(rc.mixer, 'Миксер Б');
  assert.strictEqual(rc.text, '10.11 стоял с начала дня и заработал в 11:00, обычно начинает в 08:00. Сделал 3 замеса, обычно 3. Раздача сдвинулась у 2 групп, самое большее на 3 ч.');
  assert.match(rc.groups[0].text, /на 3 ч позже обычного/);
  assert.deepStrictEqual([rc.focusGroup, rc.focusDate], ['Сухостой', dDay(10)]);
  assert.strictEqual(cellOf(d, 'Сухостой', 10).status, 'bad');
  // Начал на 89 минут позже — ещё не простой
  assert.ok(!diagLast(day => { day.batches[2].t = '09:29'; }).roots.some(r => r.code === 'MIXER_IDLE'));

  // Миксер Б не работал весь день, его группы позже накормил миксер А; простой длится второй день
  const down = (day, n) => {
    if (n < 9) return;
    day.batches.splice(2, 3, { mx: 'Миксер А', t: '11:30', to: [['Сухостой', 1500]] }, { mx: 'Миксер А', t: '12:00', to: [['Тёлки', 600]] }, { mx: 'Миксер А', t: '12:12', to: [['Тёлки', 600]] });
  };
  d = diagAt(diagData(dRange(1, 10), down), 11);
  rc = d.roots.find(r => r.code === 'MIXER_IDLE');
  assert.strictEqual(rc.text, '10.11 не работал весь день, обычно делает 3 замеса. Раздача сдвинулась у 2 групп, самое большее на 3 ч 30 мин. Простаивает с 09.11.');
  assert.strictEqual(rc.since, dDay(9));
  assert.ok(!d.roots.some(r => r.code === 'SHIFT'));
  // Сделал не больше половины обычного или закончил на два часа раньше — тоже простой
  rc = diagLast(day => { day.batches.splice(3, 2, { mx: 'Миксер А', t: '09:00', to: [['Тёлки', 1200]] }); }).roots.find(r => r.code === 'MIXER_IDLE');
  assert.strictEqual(rc.text, '10.11 работал меньше обычного. Сделал 1 замес, обычно 3.');
  // (сухостою здесь всегда возят в 16:00, поэтому день загружен полностью)
  rc = diagAt(diagData(dRange(1, 10), (day, n) => { day.batches[2].t = '16:00'; if (n === 10) day.batches[1].t = '13:00'; }), 11).roots.find(r => r.code === 'MIXER_IDLE');
  assert.match(rc.text, /стоял с 13:00 и больше не работал, обычно работает до 15:00/);
  assert.deepStrictEqual(rc.groups.map(g => g.group), ['Дойные 1', 'Дойные 2']);
  // Если раньше закончила вся ферма, это не простой, а неполный день
  d = diagLast(day => { day.batches[1].t = '13:00'; });
  assert.deepStrictEqual([d.roots, d.dayPartial], [[], dDay(10)]);

  // Без простоя карточка сдвига появляется от трёх групп
  d = diagLast(day => { day.batches[0].t = '08:10'; day.batches[2].t = '09:05'; });
  rc = d.roots.find(r => r.code === 'SHIFT');
  assert.deepStrictEqual([d.roots.length, rc.level, rc.groups.map(g => g.group)], [1, 'warn', ['Дойные 1', 'Дойные 2', 'Сухостой']]);
  assert.strictEqual(rc.title, 'Раздача не по времени: 3 группы');
  assert.deepStrictEqual(diagLast(day => { day.batches[0].t = '08:10'; }).roots, [], 'две группы — только жёлтые клетки');

  // Ошибки весов: своя карточка на миксер, когда плохих замесов три и больше
  const scales = k => diagLast(day => { day.batches.slice(2, 2 + k).forEach(b => { b.unl = 5; }); });
  assert.deepStrictEqual(scales(2).roots, []);
  rc = scales(3).roots[0];
  assert.deepStrictEqual([rc.code, rc.level, rc.title, rc.groups.map(g => g.group)], ['SCALES', 'warn', 'Весы миксера «Миксер Б» ошибались', ['Сухостой', 'Тёлки']]);
  assert.strictEqual(rc.text, '10.11 у 3 замесов из 3 вес выгрузки не сходится с загрузкой. Раздача у 2 групп взята по загрузке или исправлена вручную.');

  // За идущий день — только «недодали», «норму снизили» и весы; снижение нормы за вчера и сегодня — одна карточка
  d = diagAt(diagData(dRange(1, 11), (day, n) => {
    if (n >= 10) day.batches[2].to = [['Сухостой', 1200]];
    if (n !== 11) return;
    day.batches = [day.batches[0], day.batches[2], day.batches[3]];
    day.batches[0].to = [['Дойные 1', 2400, 2000], ['Дойные 2', 2400]];
    day.batches[2].t = '11:30';
    Object.keys(day.rows).forEach(g => { day.rows[g].refPct = null; });
  }), 11);
  assert.deepStrictEqual(d.roots.map(r => [r.code, r.date]), [['UNDERFED', dDay(11)], ['NORM_CUT', dDay(10)]]);
  assert.deepStrictEqual(d.roots[1].groups, [{ group: 'Сухостой', date: dDay(11), text: 'Норму на голову снизили на 20 % с 10.11: 24 кг вместо 30' }]);
  assert.strictEqual(d.roots[1].since, dDay(10), 'снижали вчера и сегодня');
  assert.strictEqual(d.roots[1].action, 'Проверить в Kepler, специально ли снизили норму');
  assert.deepStrictEqual([d.day, d.anchorDate], [dDay(10), dDay(11)]);
});

test('Диагностика, простой миксера: замесы без времени в счёт идут, поздний старт и ранний конец судим порознь', () => {
  const idle = d => d.roots.filter(r => r.code === 'MIXER_IDLE');
  const noTime = b => { delete b.t; };
  // Сегодняшние замесы миксера Б без времени: замесов как обычно — простоя нет
  assert.deepStrictEqual(idle(diagLast(day => { day.batches.slice(2).forEach(noTime); })), []);
  // Без времени их меньше половины — сделал меньше обычного, о начале и конце не судим
  const few = idle(diagLast(day => { day.batches.splice(3, 2); noTime(day.batches[2]); }));
  assert.deepStrictEqual(few.map(r => r.text), ['10.11 работал меньше обычного. Сделал 1 замес, обычно 3.']);
  // Прошлые дни без времени в обычное число замесов входят: миксер Б не работал весь день
  const down = diagAt(diagData(dRange(1, 10), (day, n) => {
    if (n < 10) day.batches.slice(2).forEach(noTime);
    else day.batches.splice(2, 3);
  }), 11);
  assert.deepStrictEqual(idle(down).map(r => r.text), ['10.11 не работал весь день, обычно делает 3 замеса.']);

  // Начал на 90 минут позже и закончил на 110 раньше: хватает одного позднего старта. Миксер А работает до 19:00
  const both = (first, last) => idle(diagAt(diagData(dRange(1, 10), (day, n) => {
    day.batches[1].t = '19:00';
    day.batches[2].t = '08:00';
    day.batches[3].t = '16:48';
    day.batches[4].t = '17:00';
    if (n === 10) Object.assign(day.batches[2], { t: first }), Object.assign(day.batches[3], { t: '10:00' }), Object.assign(day.batches[4], { t: last });
  }), 11)).map(r => r.text.split(' Сделал')[0]);
  assert.deepStrictEqual(both('09:30', '15:10'), ['10.11 стоял с начала дня и заработал в 09:30, обычно начинает в 08:00.']);
  // Сработали оба — называем тот сдвиг, что больше
  assert.deepStrictEqual(both('09:30', '14:30'), ['10.11 стоял с 14:30 и больше не работал, обычно работает до 17:00.']);
});

test('Диагностика, карточки: день загружен не полностью, просев до повторного, порядок', () => {
  // Вчера замесы есть только до 09:12: пропусков, сдвигов и простоя за такой день нет, а «недодали» остаётся
  let d = diagLast(day => { day.batches.splice(1, 1); day.batches[1].to = [['Сухостой', 1500, 1300]]; });
  assert.strictEqual(d.dayPartial, dDay(10));
  assert.strictEqual(d.dayPartialText, 'За 10.11 замесы есть только до 09:12, обычно последний около 15:00. Либо день загружен не полностью, либо вечером не кормили. Пропуски, сдвиги и простой за него не считаем.');
  assert.deepStrictEqual(d.roots.map(r => r.code), ['UNDERFED']);
  // Назавтра неполный день не входит в обычное: число раздач и время остаются прежними
  d = diagAt(diagData(dRange(1, 11), (day, n) => { if (n === 10) day.batches.splice(1, 1); }), 12);
  assert.deepStrictEqual([d.dayPartial, d.roots, cellOf(d, 'Дойные 1', 11).feed.usualN], ['', [], 2]);

  // Неоднородный просев держится в карточках, пока нет нормального просева этой группы или этого же миксера
  const sift = (n, group, mixer, ok) => ({ date: dDay(n), kind: 'TMR', group, mixer, samples: [1, 2, 3, 4, 5].map(i => ({ type: 'fresh', point: i, w: ok ? [25, 200 + i, 60, 180] : [25, i % 2 ? 280 : 130, 50, i % 2 ? 130 : 280] })) });
  const withSift = (today, list) => diagAt(Object.assign(diagData(dRange(1, today - 1)), { sessions: list }), today);
  const bad = sift(6, 'Дойные 1', 'Миксер А', false);
  [7, 9, 11].forEach(today => {
    const rc = withSift(today, [bad]).roots.find(r => r.code === 'SIFT');
    assert.deepStrictEqual([rc.level, rc.date, rc.groups.map(g => g.group + ' ' + g.date)], ['warn', dDay(6), ['Дойные 1 ' + dDay(6)]], 'утро ' + today);
    assert.match(rc.text, /повторного пока нет: Дойные 1 \(06\.11\)/);
  });
  assert.strictEqual(cellOf(withSift(11, [bad]), 'Дойные 1', 6).status, 'bad');
  assert.ok(!withSift(11, [bad, sift(8, 'Дойные 1', 'Миксер А', true)]).roots.length, 'повторный просев группы в норме');
  assert.ok(!withSift(11, [bad, sift(8, 'Дойные 2', 'Миксер А', true)]).roots.length, 'нормальный просев того же миксера');
  assert.ok(withSift(11, [bad, sift(8, 'Сухостой', 'Миксер Б', true)]).roots.length, 'другой миксер не считается');
  assert.ok(withSift(11, [bad, sift(4, 'Дойные 2', 'Миксер А', true)]).roots.length, 'нормальный просев раньше плохого не считается');
  assert.ok(withSift(11, [sift(4, 'Дойные 1', 'Миксер А', true), bad, sift(8, 'Дойные 1', 'Миксер А', false)]).roots.length, 'повторный тоже плохой');
  assert.ok(!withSift(21, [bad]).roots.length, 'старше 14 дней');

  // Порядок: красные, потом жёлтые; внутри — простой, пропуск, недодали, много осталось, съели меньше, …, норма, меньше раздач, весы, просев
  const big = diagData(dRange(1, 10), (day, n) => {
    if (n !== 10) return;
    day.batches[0].to = [['Дойные 1', 2400, 2000], ['Дойные 2', 2400]];           // дойным 1 недодали утром…
    day.batches[1].to = [['Дойные 2', 2400]];                                       // …и не привезли днём: пропуск
    day.batches[2] = { mx: 'Миксер Б', t: '09:40', to: [['Сухостой', 1200]] };      // миксер Б начал на 100 минут позже, норма снижена
    day.batches.splice(3, 2, { mx: 'Миксер Б', t: '10:40', to: [['Тёлки', 1200]] }); // обе порции одним замесом
    day.rows['Дойные 2'].ref = 900;                                                 // много осталось
  });
  d = diagAt(Object.assign(big, { sessions: [bad] }), 11);
  assert.deepStrictEqual(d.roots.map(r => r.code), ['MIXER_IDLE', 'MISSED', 'LEFTOVERS', 'NORM_CUT', 'FEWER', 'SIFT']);
  assert.deepStrictEqual(d.roots.map(r => r.level), ['bad', 'bad', 'bad', 'warn', 'warn', 'warn']);
  assert.deepStrictEqual(d.roots.map(r => r.mixer), ['Миксер Б', '', '', '', '', '']);
  assert.ok(d.roots.every(r => r.id && r.title && r.text && r.action && Array.isArray(r.cellKeys)));
  assert.strictEqual(new Set(d.roots.map(r => r.id)).size, d.roots.length);
  assert.deepStrictEqual(d.roots.filter(r => /поилк/i.test(r.title + r.text + r.action)).map(r => r.code), ['LEFTOVERS'], 'поилки — только в «много осталось»');
  // При равном уровне и коде раньше идёт карточка, где групп больше
  const two = diagData(dRange(1, 11), (day, n) => {
    if (n === 10) { day.batches[2].to = [['Сухостой', 1500, 1300]]; day.batches[3].to = day.batches[4].to = [['Тёлки', 600, 500]]; }
    if (n === 11) { day.batches[2].to = [['Сухостой', 1500, 1300]]; Object.keys(day.rows).forEach(g => { day.rows[g].refPct = null; }); }
  });
  assert.deepStrictEqual(diagAt(two, 11).roots.map(r => [r.code, r.date, r.groups.length]), [['UNDERFED', dDay(10), 2], ['UNDERFED', dDay(11), 1]]);
});

test('Диагностика, просев: «Мало проб» ничего не закрывает, несколько просевов за день — один итог при любом порядке записей', () => {
  const sift = (n, group, ok, more, samples = 5) => Object.assign({ date: dDay(n), kind: 'TMR', group, mixer: 'Миксер А',
    samples: [1, 2, 3, 4, 5].slice(0, samples).map(i => ({ type: 'fresh', point: i, w: ok ? [25, 200 + i, 60, 180] : [25, i % 2 ? 280 : 130, 50, i % 2 ? 130 : 280] })) }, more);
  const withSift = list => diagAt(Object.assign(diagData(dRange(1, 10)), { sessions: list }), 11);
  const card = list => withSift(list).roots.filter(r => r.code === 'SIFT').map(r => r.groups.map(g => g.group + ' ' + g.date));
  const open = [['Дойные 1 ' + dDay(6)]], bad = sift(6, 'Дойные 1', false);
  assert.deepStrictEqual(card([bad, sift(8, 'Дойные 2', true, {}, 1)]), open, 'одна проба того же миксера не закрывает');
  assert.deepStrictEqual(card([bad, sift(8, 'Дойные 1', true, {}, 1)]), open, 'и последним просевом группы не считается');
  assert.deepStrictEqual(card([sift(6, 'Дойные 1', false, {}, 1)]), [], 'по одной пробе тревоги нет');

  // Два просева одного дня: хороший замес 1 и плохой замес 2 — день неоднородный при любом порядке записей
  const day = [sift(6, 'Дойные 1', true, { loadNo: 1, createdAt: '08:00' }), sift(6, 'Дойные 1', false, { loadNo: 2, createdAt: '12:00' })];
  [day, day.slice().reverse()].forEach(list => {
    assert.deepStrictEqual(card(list), open);
    assert.strictEqual(cellOf(withSift(list), 'Дойные 1', 6).sift.c.unif, 'Неоднородно');
    assert.ok(codes(cellOf(withSift(list), 'Дойные 1', 6)).includes('SIFT'));
  });
  // Неполный замер того же дня итог не заслоняет: нормальный день закрывает тревогу
  const ok = [sift(8, 'Дойные 1', true, { loadNo: 1 }), sift(8, 'Дойные 1', true, { loadNo: 2 }, 1)];
  assert.deepStrictEqual(card([bad].concat(ok)), []);
  assert.strictEqual(T.siftDay(ok.map(s => ({ s, c: T.sessionCalc(s, diagCfg()) })), diagCfg()).c.unif, 'Однородно');
  // Закрывает миксер того замеса, что не прошёл, а не последнего за день
  const two = [sift(6, 'Дойные 1', false, { loadNo: 1 }), sift(6, 'Дойные 1', true, { loadNo: 2, mixer: 'Миксер Б' })];
  assert.deepStrictEqual(card(two.concat(sift(8, 'Сухостой', true, { mixer: 'Миксер Б' }))), open);
  assert.deepStrictEqual(card(two.concat(sift(8, 'Дойные 2', true))), []);
});

test('Диагностика, окно: карточки, since и итог одинаковы за 7 и 14 дней, данные двухнедельной давности карточек не теряют', () => {
  const sift = (n, group, ok) => ({ date: dDay(n), kind: 'TMR', group, mixer: 'Миксер А', samples: [1, 2, 3, 4, 5].map(i => ({ type: 'fresh', point: i, w: ok ? [25, 200 + i, 60, 180] : [25, i % 2 ? 280 : 130, 50, i % 2 ? 130 : 280] })) });
  const view = (data, today, days) => T.diagnoseFarm(data, diagCfg(), { days, today: dDay(today) });
  const same = d => [d.roots, d.total, d.day, d.refDay];
  // Остаток большой каждый день с 1-го, норму сухостою снизили 12-го, неоднородный просев «Архива» 4-го и 5-го
  const data = Object.assign(diagData(dRange(1, 13), (day, n) => {
    day.rows['Дойные 1'].ref = 900;
    if (n >= 12) day.batches[2].to = [['Сухостой', 1200]];
  }), { sessions: [sift(4, 'Архив', false), sift(5, 'Архив', false)] });
  const wide = view(data, 14, 14), narrow = view(data, 14, 7);   // у «Архива» плохой просев два дня подряд
  assert.deepStrictEqual(wide.roots.map(r => [r.code, r.since]), [['LEFTOVERS', dDay(1)], ['NORM_CUT', dDay(12)], ['SIFT', dDay(4)]]);
  assert.deepStrictEqual(same(narrow), same(wide));
  // Показанное окно — семь дней, а клетки и группы из карточек есть и за его пределами
  assert.deepStrictEqual([narrow.dates.length, narrow.dates[0], narrow.cellList.every(c => c.date >= dDay(8))], [7, dDay(8), true]);
  assert.ok(narrow.groups.includes('Архив'));
  narrow.roots.forEach(r => r.cellKeys.forEach(k => assert.ok(narrow.cells[k], k)));
  assert.strictEqual(narrow.keplerStat.dates.length, 7);
  // Группа с одной давней записью без карточки строкой в семидневной матрице не стоит
  const old = Object.assign({}, data, { sessions: [sift(4, 'Архив', true)] });
  assert.deepStrictEqual([view(old, 14, 7).groups.includes('Архив'), view(old, 14, 14).groups.includes('Архив')], [false, true]);

  // Запись ровно 14-дневной (в окне 7 дней — 7-дневной) давности: окно привязано к ней, карточки на месте
  const stale = diagData(dRange(1, 10), (day, n) => { if (n === 10) day.batches[2].to = [['Сухостой', 1500, 1300]]; });
  [[24, 14], [17, 7]].forEach(([today, days]) => {
    const d = view(stale, today, days);
    assert.deepStrictEqual([d.anchorDate, d.anchoredToHistory, d.day, d.roots.map(r => r.code)], [dDay(10), true, dDay(10), ['UNDERFED']], days + ' дней');
  });
  assert.strictEqual(view(stale, 23, 14).anchorDate, dDay(23));
});

test('Диагностика, точные границы: порог сравнивается с точным значением, для текста округляем после', () => {
  const dry = change => cellOf(diagLast(change), 'Сухостой', 10);
  // Загрузка бункера: 85,04 % — уже больше 85, 95,04 % — уже больше 95
  const fill = f => reason(dry(day => { day.batches[2].fill = f; }), 'OVERLOAD');
  assert.deepStrictEqual([fill(85), fill(85.04).level, fill(95).level, fill(95.04).level], [undefined, 'warn', 'warn', 'bad']);
  // Перегруз — по самому загруженному замесу, а в клетке средняя загрузка
  const two = cellOf(diagLast(day => { day.batches[0].fill = 96; day.batches[1].fill = 60; }), 'Дойные 1', 10);
  assert.deepStrictEqual([two.fillPct, reason(two, 'OVERLOAD').level, reason(two, 'OVERLOAD').text], [78, 'bad', 'Бункер перегружен: 96 %']);

  // Обычное время — 08:00,5 (по восьми прошлым дням): сдвиг 59,5 минуты ещё не час ни позже, ни раньше
  const half = last => cellOf(diagAt(diagData(dRange(2, 10), (day, n) => { day.batches[2].t = n === 10 ? last : (n % 2 ? '08:01' : '08:00'); }), 11), 'Сухостой', 10);
  [['09:00', 59], ['07:01', -59], ['09:01', 60], ['07:00', -60]].forEach(([t, min]) => {
    const c = half(t);
    assert.deepStrictEqual([c.feed.shiftMin, codes(c).includes('SHIFT')], [min, Math.abs(min) >= 60], t);
  });

  // Спад ровно на порог 8 % (СВ корма 50 → 46) — ещё не «больше порога», итог ровно −3 % — уже не «как обычно»
  const dm = value => diagAt(diagData(dRange(1, 10), (day, n) => {
    Object.keys(day.rows).forEach(g => { day.rows[g].extra = { dm: n === 10 ? value : 50 }; });
  }), 11);
  assert.ok(!codes(cellOf(dm(46), 'Дойные 1', 10)).includes('ATE_LESS'));
  assert.ok(codes(cellOf(dm(45.9), 'Дойные 1', 10)).includes('ATE_LESS'));
  assert.deepStrictEqual([dm(48.5).total.pct, dm(48.5).total.asUsual, dm(48.6).total.asUsual], [-3, false, true]);
  assert.strictEqual(dm(51.5).total.asUsual, false);

  // Раздача, исправленная вручную, идёт в расчёт без округления: остаток 120,04 из 1 000,4 кг — ровно вдвое выше цели
  const manual = ref => dry(day => {
    day.batches[2] = { mx: 'Миксер Б', t: '08:00', to: [['Сухостой', 1000, 100]], load: 1000 };
    Object.assign(day.rows['Сухостой'], { fed: 1000.4, ref });
  });
  assert.strictEqual(manual(40.016).intake.row.fed, 1000.4);
  assert.ok(!codes(manual(40.016)).includes('LEFTOVERS'));
});

test('Диагностика, много осталось в день перевода: остаток только вне нормы, карточки нет; назавтра как обычно', () => {
  const farm = last => diagData(dRange(1, last), (day, n) => {
    if (n >= 10) day.rows['Дойные 1'].heads = 85;
    if (n >= 10) day.rows['Дойные 1'].ref = 900;
  });
  const moveDay = diagAt(farm(10), 11), c = cellOf(moveDay, 'Дойные 1', 10);
  assert.deepStrictEqual(codes(c).filter(x => ['LEFTOVERS', 'REF_RANGE', 'MOVED'].includes(x)), ['REF_RANGE', 'MOVED']);
  assert.deepStrictEqual(reason(c, 'REF_RANGE'), { code: 'REF_RANGE', level: 'warn', text: 'Остаток больше цели: 18,8 %, цель 1–3 %' });
  assert.ok(!moveDay.roots.some(r => r.code === 'LEFTOVERS'));
  const next = diagAt(farm(11), 12);
  assert.ok(codes(cellOf(next, 'Дойные 1', 11)).includes('LEFTOVERS'));
  assert.deepStrictEqual(next.roots.filter(r => r.code === 'LEFTOVERS').map(r => [r.date, r.since]), [[dDay(11), '']]);
});

test('Диагностика, точные слова: пропуск и недодача с пояснением, действие по причине спада, перевод без двух точек', () => {
  // Привезли один раз из двух, а остаток не ниже цели (1 %): возможно, раздачу не записали
  const miss = row => reason(cellOf(diagLast(day => { day.batches[1].to = [['Дойные 2', 2400]]; Object.assign(day.rows['Дойные 1'], row); }),
    'Дойные 1', 10), 'MISSED').text;
  const base = 'Привезли 1 раз вместо 2: на голову 24 кг, обычно 48';
  assert.strictEqual(miss({ ref: 240 }), base + '. Остаток при этом 10 %: возможно, одну раздачу не записали');
  assert.match(miss({ ref: 24 }), /Остаток при этом 1 %/);
  assert.deepStrictEqual([miss({ ref: 23 }), miss({ ref: 0 }), miss({ refPct: null })], [base, base, base]);
  // Не привезли ни разу — без пояснения
  const none = diagLast(day => { day.batches.splice(2, 1); day.rows['Сухостой'] = { heads: 50, fed: 0, ref: 40 }; });
  assert.strictEqual(reason(cellOf(none, 'Сухостой', 10), 'MISSED').text, 'Не привезли ни разу, обычно 1 раз в день');

  const short = load => reason(cellOf(diagLast(day => { Object.assign(day.batches[2], { to: [['Сухостой', 1500, 1000]], load }); }), 'Сухостой', 10), 'UNDERFED').text;
  assert.strictEqual(short(1500), 'Недодали 500 кг: дали 1\u00A0000 при норме 1\u00A0500 (−33 %). Выгрузка не сходится с загрузкой: проверьте весы');
  assert.strictEqual(short(1000), 'Недодали 500 кг: дали 1\u00A0000 при норме 1\u00A0500 (−33 %)');

  // Действие по причине спада: раздали меньше, изменили СВ, изменилось поголовье; причины разные — прежнее
  const ate = (change, data) => diagAt(Object.assign(diagData(dRange(1, 10), change), data), 11, diagCfg(c => { c.p.refMin = 2; c.p.refMax = 6; })).roots.find(r => r.code === 'ATE_LESS');
  const rows = (day, n, g, patch) => { if (n === 10) Object.assign(day.rows[g], patch); };
  assert.strictEqual(ate((day, n) => rows(day, n, 'Дойные 1', { fed: 4100 })).action, 'Выяснить, почему раздали меньше обычного');
  assert.strictEqual(ate((day, n) => rows(day, n, 'Дойные 1', { extra: { dm: 43 } })).action, 'Проверить СВ корма в ведомости');
  // Без Kepler: там норма та же, а на голову она «снижена», и «съели меньше» не пишется
  assert.strictEqual(ate((day, n) => {
    if (n === 9) day.rows['Дойные 1'].heads = 107;
    rows(day, n, 'Дойные 1', { heads: 112 });
  }, { keplerDays: [] }).action, 'Сверить поголовье и раздачу');
  const other = 'Осмотреть группы: корм на столе, подталкивание, самочувствие коров';
  assert.strictEqual(ate((day, n) => rows(day, n, 'Дойные 1', { ref: 576 })).action, other);
  const mixed = ate((day, n) => { rows(day, n, 'Дойные 1', { fed: 4100 }); rows(day, n, 'Дойные 2', { ref: 576 }); });
  assert.deepStrictEqual([mixed.groups.length, mixed.action], [2, other]);

  const moved = row => reason(cellOf(diagLast(day => Object.assign(day.rows['Дойные 1'], row)), 'Дойные 1', 10), 'MOVED').text;
  assert.strictEqual(moved({ heads: 120 }), 'Перевод коров: было 100 гол., стало 120 гол. День с обычным не сравниваем');
  assert.strictEqual(moved({ extra: { headsRange: [96, 110] } }), 'Перевод коров: за день от 96 до 110 гол. День с обычным не сравниваем');
});

test('Диагностика, пропуск с оговоркой у всех групп: действие — проверить, была ли раздача', () => {
  // Вторую раздачу не привезли обеим дойным. С остатком есть оговорка про незаписанную раздачу, без остатка её нет
  const card = (ref1, ref2) => diagLast(day => {
    day.batches.splice(1, 1);
    day.batches[1].t = '16:00';   // сухостою возят днём: день загружен полностью
    day.rows['Дойные 1'].ref = ref1;
    day.rows['Дойные 2'].ref = ref2;
  }).roots.find(r => r.code === 'MISSED');
  const check = 'Проверить в Kepler и у механизатора, была ли раздача', find = 'Выяснить, почему не привезли корм, и проследить за раздачей сегодня';
  assert.deepStrictEqual([card(100, 100).groups.length, card(100, 100).action], [2, check]);
  assert.deepStrictEqual([card(100, 0).action, card(0, 0).action], [find, find], 'оговорка не у всех групп');
});

test('Диагностика, обход и промывка: причина клетки по тем же правилам, что у плитки «Главной», с числом и нормой', () => {
  const cell = data => cellOf(diagAt(Object.assign(diagData(dRange(1, 10)), data), 11), 'Дойные 1', 10);
  const walk = patch => ({ date: dDay(10), group: 'Дойные 1', ...patch });
  const wr = patch => { const c = cell({ walks: [walk(patch)] }); const r = reason(c, 'WALK'); assert.strictEqual(r ? r.level : 'good', T.walkCalc(walk(patch), diagCfg()).level, JSON.stringify(patch)); return r && r.text; };
  assert.strictEqual(wr({ chewing: 65, resting: 35, scores: [0, 0, 20, 0, 0] }), undefined);
  assert.strictEqual(wr({ chewing: 40, resting: 60 }), 'Обход: жуют мало, 40 % при норме от 50 %');
  assert.strictEqual(wr({ chewing: 55, resting: 45 }), 'Обход: жвачка 55 %, цель от 60 %');
  assert.strictEqual(wr({ chewsPerBolus: 35, chewing: 65, resting: 35 }), 'Обход: жеваний на ком 35, норма 55–70');
  assert.strictEqual(wr({ scores: [3, 2, 15, 0, 0] }), 'Обход: навоз жидкий: водянистого (1 балл) 15 %, а должно быть меньше 10 %');
  assert.strictEqual(wr({ scores: [0, 0, 5, 9, 6] }), 'Обход: навоз плотный: твёрдого (5 баллов) 30 %, а должно быть меньше 15 %');
  assert.strictEqual(wr({ scores: [0, 4, 8, 4, 0] }), 'Обход: навоз очень разный: жидкого (1–2 балла) 25 %, плотного (4–5) 25 %, разброс считаем с 15 %');
  assert.strictEqual(wr({ scores: [0, 8, 12, 0, 0] }), 'Обход: много жидкого навоза (1–2 балла): 40 %, норма до 20 %');
  assert.strictEqual(wr({ scores: [0, 11, 9, 0, 0] }), 'Обход: навоз жидковат: средний балл 2,45 при норме 2,5–3,2');
  assert.strictEqual(wr({ chewing: 40, resting: 60, scores: [0, 0, 12, 8, 0] }), 'Обход: жуют мало, 40 % при норме от 50 %; навоз густоват: средний балл 3,4 при норме 2,5–3,2');

  const wash = (w, starch) => ({ date: dDay(10), group: 'Дойные 1', w, starch });
  const mr = (w, starch) => { const c = cell({ manures: [wash(w, starch)] }); const r = reason(c, 'MANURE');
    assert.strictEqual(Boolean(r), T.manureOff(T.manureCalc(wash(w, starch), diagCfg()))); return r && [r.level, r.text]; };
  assert.strictEqual(mr([8, 17, 75], 2), undefined);
  assert.deepStrictEqual(mr([8, 25, 67], 2), ['bad', 'Промывка навоза: на среднем сите 25 %, норма до 20 %']);
  assert.deepStrictEqual(mr([8, 17, 75], 5), ['bad', 'Промывка навоза: крахмал 5 %, допустимо до 3 %']);
  assert.deepStrictEqual(mr([15, 45, 40], 2), ['bad', 'Промывка навоза: на верхнем сите 15 %, норма до 10 %; на среднем сите 45 %, норма до 20 %; на нижнем сите 40 %, норма от 50 %']);
});

test('Диагностика, карточки остатков: у каждой группы свой последний день с остатком, правило 80 % на них не влияет', () => {
  // Двадцать групп без Kepler: раздачу и остатки у них вносят вручную
  const manual = dRange(1, 20).map(i => 'Ручная ' + i);
  const cfg = () => diagCfg(c => { manual.forEach(g => { c.groups.push(g); c.groupTypes[g] = 'heif_12'; }); });
  const farm = change => diagData(dRange(1, 10), (day, n) => {
    manual.forEach(g => { day.rows[g] = { heads: 20, fed: 400, refPct: 1 }; });
    if (change) change(day, n);
  });
  // Остаток внесён 10-го у 19 групп из 24. Дойные 1 — 10-го, Дойные 2 — последний раз 8-го, Тёлки — 7-го, Сухостой — 6-го
  const last = { 'Дойные 2': 8, 'Тёлки': 7, 'Сухостой': 6 }, big = { 'Дойные 1': 10, 'Дойные 2': 8, 'Тёлки': 7, 'Сухостой': 6 };
  let d = diagAt(farm((day, n) => {
    Object.keys(big).forEach(g => { if (n === big[g]) day.rows[g].ref = 900; });
    Object.keys(last).forEach(g => { if (n > last[g]) day.rows[g].refPct = null; });
    if (n === 10) manual.slice(0, 2).forEach(g => { day.rows[g].refPct = null; });
  }), 11, cfg());
  assert.deepStrictEqual([d.refDay, d.total.date, d.total.rows, d.total.refs], [dDay(9), dDay(9), 24, 21], 'правило 80 % — только для итога');
  let rc = d.roots.find(r => r.code === 'LEFTOVERS');
  assert.deepStrictEqual([rc.date, rc.groups.map(g => g.group + ' ' + g.date)],
    [dDay(10), ['Дойные 1 ' + dDay(10), 'Дойные 2 ' + dDay(8), 'Тёлки ' + dDay(7)]], 'остаток четырёхдневной давности не берём');
  assert.deepStrictEqual(rc.cellKeys, ['Дойные 1|' + dDay(10), 'Дойные 2|' + dDay(8), 'Тёлки|' + dDay(7)]);
  assert.strictEqual(rc.text, 'За 10.11 остаток вдвое выше цели: Дойные 1, Дойные 2 (08.11), Тёлки (07.11).');
  assert.strictEqual(rc.title, 'Много осталось корма: 3 группы');

  // Две группы: дата стоит и в заголовке. Если после большого остатка внесён обычный, группы в карточке нет
  d = diagLast(day => { day.rows['Дойные 1'].ref = 900; day.rows['Дойные 2'].refPct = null; },
    { data: { intakes: diagData(dRange(1, 10), (day, n) => {
      if (n === 9) { day.rows['Дойные 2'].ref = 900; day.rows['Сухостой'].ref = 300; }
      if (n === 10) { day.rows['Дойные 1'].ref = 900; day.rows['Дойные 2'].refPct = null; }
    }).intakes } });
  rc = d.roots.find(r => r.code === 'LEFTOVERS');
  assert.strictEqual(rc.title, 'Много осталось корма: Дойные 1, Дойные 2 (09.11)');
  assert.deepStrictEqual(rc.groups.map(g => g.group), ['Дойные 1', 'Дойные 2']);

  // «Съели меньше» за 9-е видно, пока остаток за 10-е не внесён; дата карточки — 9-е, без приписки у группы
  d = diagAt(farm((day, n) => {
    if (n === 9) day.rows['Дойные 1'].ref = 576;
    if (n === 10) day.rows['Дойные 1'].refPct = null;
  }), 11, diagCfg(c => { c.groups = cfg().groups; c.groupTypes = cfg().groupTypes; c.p.refMin = 2; c.p.refMax = 6; }));
  rc = d.roots.find(r => r.code === 'ATE_LESS');
  assert.deepStrictEqual([d.refDay, rc.date, rc.groups.map(g => g.date)], [dDay(10), dDay(9), [dDay(9)]]);
  assert.match(rc.text, /^09\.11\. Съели на 10,2 % меньше обычного/);
});

test('Диагностика, карточки: с какого дня длится событие и чья раздача осталась неизвестной', () => {
  const card = (data, code) => diagAt(data, 11).roots.find(r => r.code === code);
  // Норму снизили вчера одной группе, сегодня — другой: у общей карточки начало есть
  const cuts = card(diagData(dRange(1, 11), (day, n) => {
    if (n === 10) day.batches[2].to = [['Сухостой', 1200]];
    if (n !== 11) return;
    day.batches[3].to = day.batches[4].to = [['Тёлки', 480]];
    Object.keys(day.rows).forEach(g => { day.rows[g].refPct = null; });
  }), 'NORM_CUT');
  assert.deepStrictEqual([cuts.date, cuts.since, cuts.groups.map(g => g.group + ' ' + g.date)],
    [dDay(10), dDay(10), ['Сухостой ' + dDay(10), 'Тёлки ' + dDay(11)]]);
  assert.match(cuts.text, /Сухостой, Тёлки\.$/);

  // Пропуск у разных групп вчера и позавчера — это не одно событие; у одной группы два дня подряд — одно
  const missed = skip => card(diagData(dRange(1, 10), (day, n) => {
    if (skip[n]) day.batches[1].to = day.batches[1].to.filter(x => x[0] !== skip[n]);
  }), 'MISSED');
  assert.strictEqual(missed({ 9: 'Дойные 1', 10: 'Дойные 2' }).since, '');
  assert.strictEqual(missed({ 9: 'Дойные 1', 10: 'Дойные 1' }).since, dDay(9));

  // «Много осталось»: начало считается по каждой группе от её даты
  const left = card(diagData(dRange(1, 10), (day, n) => {
    if (n >= 8 && n <= 9) day.rows['Дойные 2'].ref = 900;
    if (n === 10) { day.rows['Дойные 1'].ref = 900; day.rows['Дойные 2'].refPct = null; }
  }), 'LEFTOVERS');
  assert.deepStrictEqual([left.date, left.since], [dDay(10), dDay(8)]);
  assert.match(left.text, /Дойные 1, Дойные 2 \(09\.11\)\. У 1 группы повторяется с 08\.11\.$/);

  const leftBoth = card(diagData(dRange(1, 10), (day, n) => {
    if (n >= 9) day.rows['Дойные 1'].ref = day.rows['Дойные 2'].ref = 900;
  }), 'LEFTOVERS');
  assert.match(leftBoth.text, /Повторяется с 09\.11\.$/);

  // Весы: сначала группы с неизвестной раздачей, остальные числом
  const scales = card(diagData(dRange(1, 10), (day, n) => {
    if (n !== 10) return;
    day.batches[2].load = 6301;
    day.batches[3].unl = day.batches[4].unl = 5;
  }), 'SCALES');
  assert.strictEqual(scales.text, '10.11 у 3 замесов из 3 вес выгрузки не сходится с загрузкой. Раздача неизвестна у 1 группы: Сухостой. ' +
    'Исправьте её в ведомости, тогда посчитаем потребление. Ещё у 1 группы взята по загрузке или исправлена вручную.');
  assert.strictEqual(scales.mixer, 'Миксер Б');
  const order = card(diagData(dRange(1, 10), (day, n) => {
    if (n !== 10) return;
    day.batches[3].load = day.batches[4].load = 6301;
    day.batches[2].unl = 5;
  }), 'SCALES');
  assert.deepStrictEqual(order.groups.map(g => g.group), ['Тёлки', 'Сухостой']);
});

test('Диагностика: завтрашние записи не меняют клетки и карточки прошлых дней', () => {
  const change = (day, n) => {
    if (n === 8) day.rows['Дойные 1'].heads = 110;
    if (n === 9) { day.batches[2].to = [['Сухостой', 1500, 1300]]; day.batches[1].t = '16:20'; }
    if (n === 10) { day.batches[1].to = [['Дойные 2', 2400]]; day.rows['Дойные 2'].ref = 700; }
    if (n >= 11) { day.batches[2].to = [['Сухостой', 900]]; day.rows['Дойные 1'].heads = 140; day.rows['Дойные 2'].ref = 0; }
  };
  const sift = n => ({ date: dDay(n), kind: 'TMR', group: 'Дойные 1', mixer: 'Миксер А', samples: [1, 2, 3, 4, 5].map(i => ({ type: 'fresh', point: i, w: n < 11 ? [25, i % 2 ? 280 : 130, 50, i % 2 ? 130 : 280] : [25, 200, 60, 180] })) });
  const half = (day, n) => {
    change(day, n);
    if (n !== 11) return;
    day.batches = day.batches.slice(0, 3);
    Object.keys(day.rows).forEach(g => { delete day.rows[g].ref; day.rows[g].refPct = null; });
  };
  const view = (d, max) => JSON.stringify(d.cellList.filter(c => c.date >= dDay(1) && c.date <= dDay(max)).map(c => [c.key, c.status, c.reasons, c.feed, c.dmi, c.baseAvg, c.dmiDev, c.refPct, c.fillPct, c.confounder, c.approx]));
  // Утро 11-го: сделаны первые замесы. И то же утро, но в базе уже лежат записи за 12–13-е
  const now = Object.assign(diagData(dRange(1, 11), half), { sessions: [sift(9)] }), more = diagData(dRange(12, 13), change);
  const later = Object.assign({}, now, { keplerDays: now.keplerDays.concat(more.keplerDays), intakes: more.intakes.concat(now.intakes), sessions: [sift(9), sift(12)] });
  const a = diagAt(now, 11), b = diagAt(later, 11);
  assert.deepStrictEqual(a.roots.map(r => r.code), ['MISSED', 'LEFTOVERS', 'NORM_CUT', 'SIFT']);
  assert.strictEqual(view(b, 11), view(a, 11));
  assert.deepStrictEqual(b.roots, a.roots);
  assert.deepStrictEqual([b.day, b.refDay, b.dates, b.total], [a.day, a.refDay, a.dates, a.total]);
  assert.strictEqual(T.buildMorningBriefing(b), T.buildMorningBriefing(a));
  // Через три дня, когда 11-е закрыто, клетки по 10-е те же
  const full = Object.assign(diagData(dRange(1, 13), change), { sessions: [sift(9), sift(12)] });
  assert.strictEqual(view(diagAt(full, 14), 10), view(a, 10));
});

test('Диагностика, миксер клетки: последний известный на дату клетки, более поздние записи не смотрим', () => {
  // Нетели без Kepler. Миксер записан в ведомости за 5-е и в строке за завтра, просевы — за 7-е и за завтра
  const data = diagData(dRange(1, 12), (day, n) => {
    day.rows['Нетели'] = { heads: 20, fed: 400, refPct: 1, extra: n === 5 ? { mixer: 'Миксер А' } : (n === 12 ? { mixer: 'Миксер Б' } : {}) };
  });
  const sift = (n, mixer) => ({ date: dDay(n), kind: 'TMR', group: 'Нетели', mixer, samples: [1, 2, 3, 4, 5].map(i => ({ type: 'fresh', point: i, w: [25, 200, 60, 180] })) });
  const cfg = () => diagCfg(c => { c.groups.push('Нетели'); });
  const mixers = (sessions, days) => { const d = diagAt(Object.assign({}, data, { sessions }), 11, cfg()); return days.map(n => cellOf(d, 'Нетели', n).mixer); };
  assert.deepStrictEqual(mixers([], [3, 5, 9, 10]), ['', 'Миксер А', 'Миксер А', 'Миксер А']);
  assert.deepStrictEqual(mixers([sift(7, 'Миксер Б'), sift(12, 'Миксер А')], [6, 7, 10]), ['Миксер А', 'Миксер Б', 'Миксер Б']);
  // В один день ведомость главнее просева — и в этот день, и после него
  assert.deepStrictEqual(mixers([sift(5, 'Миксер Б')], [5, 6]), ['Миксер А', 'Миксер А']);
});

test('Диагностика, строка без СВ или поголовья и миксер из замесов прошлых дней', () => {
  const row = patch => cellOf(diagLast(day => { Object.assign(day.rows['Сухостой'], patch); }), 'Сухостой', 10);
  let c = row({ extra: { dm: null } });
  assert.deepStrictEqual([c.status, reason(c, 'NO_DM')], ['incomplete', { code: 'NO_DM', level: 'info', text: 'СВ корма не внесено: потребление не посчитано' }]);
  c = row({ heads: null });
  assert.deepStrictEqual([c.status, reason(c, 'NO_DM').text], ['incomplete', 'Поголовье не внесено: потребление не посчитано']);
  assert.ok(!codes(row({ extra: { dm: null }, refPct: null })).includes('NO_DM'), 'без остатка — своя пометка');
  assert.ok(!codes(row({})).includes('NO_DM'));

  // Ни ведомости, ни просевов: миксер помним по замесам. 9-го сухостой кормил миксер А, 10-го не кормил никто
  const data = diagData(dRange(1, 12), (day, n) => {
    day.rows['Сухостой'] = null;
    if (n === 9) day.batches[2].mx = 'Миксер А';
    if (n === 10 || n === 11) day.batches.splice(2, 1);
  });
  const d = diagAt(data, 11);
  assert.deepStrictEqual([8, 9, 10].map(n => cellOf(d, 'Сухостой', n).mixer), ['Миксер Б', 'Миксер А', 'Миксер А'], 'более поздние замесы не смотрим');
  // В один день замес главнее ведомости
  const both = diagAt(diagData(dRange(1, 10), (day, n) => {
    if (n === 9) day.rows['Сухостой'].extra = { mixer: 'Миксер А' };
    if (n === 10) { day.batches.splice(2, 1); day.rows['Сухостой'] = null; }
  }), 11);
  assert.strictEqual(cellOf(both, 'Сухостой', 10).mixer, 'Миксер Б');
});

test('Диагностика, два миксера за день: дальше помним тот, что показывает клетка', () => {
  // 9-го сухостой кормили оба миксера, 10-го не кормил никто. Номера замесов идут не в том порядке, что записи дня
  const data = diagData(dRange(1, 10), (day, n) => {
    day.rows['Сухостой'] = null;
    if (n === 9) day.batches.push({ mx: 'Миксер А', t: '17:00', to: [['Сухостой', 500]] });
    if (n === 10) day.batches.splice(2, 1);
  });
  data.keplerDays.find(k => k.date === dDay(9)).batches.forEach((b, i, all) => { b.pid = 'p' + (all.length - i); });
  const d = diagAt(data, 11), mixers = [9, 10].map(n => cellOf(d, 'Сухостой', n).mixer);
  assert.deepStrictEqual(mixers, ['Миксер Б', 'Миксер Б']);
});

test('Диагностика, мелочи: у миксеров с похожими названиями разные карточки, замес без номера расчёт не роняет', () => {
  const data = diagData(dRange(1, 10), (day, n) => {
    day.batches.forEach(b => { b.mx = b.mx === 'Миксер А' ? 'А 1' : 'А-1'; });
    day.batches.push({ mx: 'А 1', t: '15:05', to: [['Сухостой', 500]] });
    if (n === 10) day.batches.forEach(b => { b.unl = 5; });
  });
  const roots = diagAt(data, 11).roots.filter(r => r.code === 'SCALES');
  assert.deepStrictEqual(roots.map(r => r.mixer), ['А 1', 'А-1']);
  assert.notStrictEqual(roots[0].id, roots[1].id);

  data.keplerDays.forEach(k => k.batches.forEach(b => { delete b.pid; }));
  const d = diagAt(data, 11), ids = d.keplerStat.batches.map(b => b.id);
  assert.strictEqual(new Set(ids).size, ids.length);
  assert.ok(ids.every(id => typeof id === 'string' && id));
});

test('Диагностика: контроль мер, сводка на планёрку без потерь и молока и короче 3 900 знаков', () => {
  // Перегруз миксера Б 6–8-го, мера 9-го: бункер вернулся в рабочую зону
  const over = diagData(dRange(1, 11), (day, n) => { if (n >= 6 && n <= 8) day.batches[2].fill = 97; });
  const fix = { id: 'ev1', date: dDay(9), eventType: 'fix', title: 'Разделили замес сухостоя', groups: ['Сухостой'], isFix: true };
  let d = diagAt(Object.assign(over, { events: [fix] }), 12);
  assert.deepStrictEqual([d.fixEffects.length, d.fixEffects[0].status, d.fixEffects[0].beforeFill, d.fixEffects[0].afterFill], [1, 'confirmed', 97, 70]);
  let brief = T.buildMorningBriefing(d);
  assert.match(brief, /^ПЛАНЁРКА МТФ · 12\.11\.2026\n/);
  assert.match(brief, /Событий, которые нужно разобрать, нет\./);
  assert.match(brief, /Контроль мер \(До → После\): Разделили замес сухостоя — эффект подтверждён/);
  // Потребление и бункер без изменений — мера не «подтверждена»
  d = diagAt(Object.assign(diagData(dRange(1, 11)), { events: [fix] }), 12);
  assert.strictEqual(d.fixEffects[0].status, 'unchanged');
  // Данные давно не вносили: сводка по последним записям
  assert.match(T.buildMorningBriefing(diagAt(diagData(dRange(1, 5)), 30)), /\(последние данные\)/);

  // Большая ферма: 30 групп с длинными названиями, много событий и мер
  const cfg = T.defaults(), names = dRange(1, 30).map(i => 'Группа высокопродуктивных коров первой лактации № ' + i);
  cfg.groups = names;
  cfg.mixerSpecs = { 'Миксер А': { maxKg: 6000 } };
  const keplerDays = [], intakes = [], events = [];
  dRange(1, 10).forEach(n => {
    const last = n === 10;
    keplerDays.push({ date: dDay(n), groups: [], batches: names.map((g, i) => {
      const kg = last && i % 3 === 0 ? 1600 : (last && i % 3 === 1 ? 1700 : 2000), plan = last && i % 3 === 1 ? 1700 : 2000, t = T.fmtHmMin(300 + i * 20 + (last ? 130 : 0));
      return { pid: n + '-' + i, mx: 'Миксер А', loadKg: kg, unlKg: kg, effUnlKg: kg, fill: 60, mixMin: 20, t1: t, grps: [{ g, rawKg: kg, effKg: kg, planKg: plan, est: false, t }] };
    }) });
    names.forEach((g, i) => intakes.push({ date: dDay(n), group: g, heads: last && i % 5 === 0 ? 60 : 50, fed: last && i % 3 === 0 ? 1600 : (last && i % 3 === 1 ? 1700 : 2000), dm: 50, ref: last && i % 3 === 2 ? 400 : 40 }));
    events.push({ id: 'f' + n, date: dDay(n), eventType: 'fix', title: 'Мера номер ' + n + ': проверили ножи, порядок загрузки и время смешивания', isFix: true });
  });
  d = T.diagnoseFarm({ keplerDays, intakes, events, sessions: [], walks: [], manures: [], dms: [] }, cfg, { days: 14, today: dDay(11) });
  assert.ok(d.roots.length >= 4, 'карточек: ' + d.roots.map(r => r.code).join(','));
  brief = T.buildMorningBriefing(d, { footer: 'Отправлено из программы' });
  assert.ok(brief.length < 3900, 'длина сводки ' + brief.length);
  assert.ok(!/потер|молок|достоверн|риск/i.test(brief), brief);
  assert.match(brief, /\n1\) \[КРИТИЧНО\] /);
  assert.match(brief, /\n {3}Шаг: /);
  assert.match(brief, /Перевод коров, день с обычным не сравниваем: /);
  assert.match(brief, /Отправлено из программы$/);
  assert.strictEqual((brief.match(/\n\d\) \[/g) || []).length, Math.min(5, d.roots.length), 'в сводке не больше пяти карточек');
  // Очень длинный текст обрезается, подпись остаётся
  d.roots.forEach(r => { r.title = r.title + ' ' + 'очень '.repeat(200); });
  brief = T.buildMorningBriefing(d, { footer: 'Отправлено из программы' });
  assert.ok(brief.length <= 3900 && /Отправлено из программы$/.test(brief));
  // Карточек больше пяти: остальные числом
  d.roots = d.roots.concat(d.roots, d.roots).slice(0, 8);
  assert.match(T.buildMorningBriefing({ anchorDate: dDay(11), roots: d.roots.map(r => Object.assign({}, r, { title: 'Событие' })) }), /Ещё 3 — в программе/);

  // Пустые остатки и качество строки ведомости — как раньше
  const inc = T.diagnoseFarm({ intakes: [{ date: '2026-12-14', group: 'Дойные 1', heads: 100, fed: 4600, dm: 50 }], sessions: [], walks: [], manures: [], dms: [], keplerDays: [], events: [] }, diagCfg(), { days: 7, today: '2026-12-14' });
  assert.strictEqual(inc.cells['Дойные 1|2026-12-14'].status, 'incomplete');
  assert.strictEqual(inc.cells['Дойные 1|2026-12-14'].hasIntakeNoRef, true);
  assert.strictEqual(T.intakeDataQuality({ headsPartial: true }).isEstimated, true);
  assert.strictEqual(T.intakeDataQuality({ headsIncomplete: true }).isEstimated, true);
  assert.strictEqual(T.buildMorningBriefing(null), '');
});

test('Диагностика, итог дня: одни и те же группы, правило 80 % и «как обычно»', () => {
  // Пятая группа без Kepler: раздачу вносят вручную
  const cfg = () => diagCfg(c => { c.groups.push('Нетели'); c.groupTypes['Нетели'] = 'heif_12'; });
  const farm = (last, change) => diagData(dRange(1, last), (day, n) => {
    day.rows['Нетели'] = { heads: 20, fed: 400, refPct: 1 };
    if (change) change(day, n);
  });
  const noRef = groups => (day, n) => { if (n === 10) groups.forEach(g => { day.rows[g].refPct = null; }); };
  // Остатки внесены у 4 строк из 5 — это 80 %, день годится
  let d = diagAt(farm(10, noRef(['Нетели'])), 11, cfg());
  assert.strictEqual(d.refDay, dDay(10));
  assert.deepStrictEqual([d.total.date, d.total.rows, d.total.refs, d.total.zeros, d.total.groups], [dDay(10), 5, 4, 0, 4]);
  // У 3 из 5 — мало: итог за предыдущий день
  d = diagAt(farm(10, noRef(['Нетели', 'Тёлки'])), 11, cfg());
  assert.deepStrictEqual([d.refDay, d.total.date, d.total.rows, d.total.refs, d.total.groups], [dDay(9), dDay(9), 5, 5, 5]);
  // Остатков нет совсем — итога нет
  d = diagAt(diagData(dRange(1, 10), day => { Object.keys(day.rows).forEach(g => { day.rows[g].refPct = null; }); }), 11);
  assert.deepStrictEqual([d.refDay, d.total], ['', null]);
  assert.strictEqual(T.diagTotalText(null), 'Итог дня не посчитан: нет дня, где остатки внесены хотя бы у 80 % групп.');
  // На пустой базе строка та же: она не говорит, что остатки кто-то вносил
  assert.strictEqual(T.diagTotalText(T.diagnoseFarm({}, cfg()).total), T.diagTotalText(null));

  // Спокойный день: съели как обычно
  const eat = (fed, ref) => (fed - ref) * 0.5;
  const usual = eat(4800, 96) * 2 + eat(1500, 15) + eat(1200, 12);
  d = diagLast();
  assert.deepStrictEqual(d.total, { date: dDay(10), groups: 4, rows: 4, refs: 4, zeros: 0, eatenKg: Math.round(usual), usualKg: Math.round(usual), diffKg: 0, pct: 0, asUsual: true,
    lact: { groups: 2, diffKg: 0, pct: 0 } });
  assert.strictEqual(T.diagTotalText(d.total), 'Съели за 10.11: 6 т СВ, как обычно, 4 группы');
  assert.match(T.buildMorningBriefing(d), /^ПЛАНЁРКА МТФ · 11\.11\.2026\nСъели за 10\.11: 6 т СВ, как обычно, 4 группы\n/);

  // Плюсы вместе с минусами: дойные 1 съели меньше, сухостой больше — складываем всё
  d = diagLast(day => { day.rows['Дойные 1'].ref = 696; day.rows['Тёлки'].ref = 0; });
  const diff = -(696 - 96) * 0.5 + 12 * 0.5;
  assert.deepStrictEqual([d.total.groups, d.total.zeros, d.total.usualKg, d.total.diffKg], [4, 1, Math.round(usual), diff]);
  assert.ok(Math.abs(d.total.eatenKg - (usual + diff)) <= 0.5);
  assert.deepStrictEqual([d.total.pct, d.total.asUsual, d.total.lact], [-4.9, false, { groups: 2, diffKg: -300, pct: -6.4 }]);
  assert.strictEqual(T.diagTotalText(d.total), 'Съели за 10.11: 5,7 т СВ, на 4,9 % меньше обычного, 4 группы');
  // Меньше 3 % — «как обычно»
  d = diagLast(day => { day.rows['Дойные 1'].ref = 456; });
  assert.deepStrictEqual([d.total.pct, d.total.asUsual], [-3, true], 'спад 2,98 %');
  assert.match(T.diagTotalText(d.total), /как обычно/);
  d = diagLast(day => { day.rows['Дойные 1'].ref = 466; });
  assert.deepStrictEqual([d.total.pct, d.total.asUsual], [-3.1, false], 'спад 3,06 %');

  // В итог не входят: группа в день перевода, группа с неизвестной раздачей, группа с короткой историей
  d = diagLast(day => { day.rows['Дойные 1'].heads = 120; day.batches[2].load = 6301; });
  assert.deepStrictEqual([d.total.groups, d.total.rows, d.total.refs, d.total.lact.groups], [2, 4, 4, 1]);
  assert.strictEqual(d.total.eatenKg, Math.round(eat(4800, 96) + eat(1200, 12)));
  d = diagLast(null, { from: 8 });
  assert.deepStrictEqual([d.total.groups, d.total.eatenKg, d.total.pct, d.total.asUsual], [0, 0, null, false]);
  assert.strictEqual(T.diagTotalText(d.total), 'Итог за 10.11 не посчитан: сравнивать пока не с чем.');

  // Остатки старше дня раздач больше чем на 3 дня: карточек по ним нет, итог остаётся
  const old = last => diagAt(diagData(dRange(1, last), (day, n) => {
    if (n === 10) day.rows['Дойные 1'].ref = 900;
    if (n > 10) Object.keys(day.rows).forEach(g => { day.rows[g].refPct = null; });
  }), last + 1);
  assert.deepStrictEqual([old(13).refDay, old(13).roots.map(r => r.code)], [dDay(10), ['LEFTOVERS']]);
  assert.deepStrictEqual([old(14).refDay, old(14).roots, old(14).total.date], [dDay(10), [], dDay(10)]);
});
function keplerRecipient(group, kg, plan = kg, time, extra = {}) {
  return Object.assign({ gid: group, g: group, rawKg: kg, effKg: kg, planKg: plan }, time ? { t: time } : {}, extra);
}

function keplerBatch(id, time, grps, extra = {}) {
  const kg = grps.reduce((sum, g) => sum + g.effKg, 0);
  return Object.assign({ pid: id, mx: 'М1', loadKg: kg, unlKg: kg, t1: time, grps }, extra);
}

function keplerReport(cfg, batches, opts, intakes = []) {
  const date = '2026-12-26';
  const days = [{ data: { date, batches } }];
  return T.analyzeKeplerPeriod(days, [], intakes, cfg, Object.assign({ endDate: date }, opts));
}

test('Кормоцех: склады и отключённые секции исключены, но их норма входит в долю загрузки', () => {
  const cfg = T.defaults();
  cfg.groups = ['Д1', 'Отключена', 'Склад кормов'];
  cfg.keplerGroups = {
    off: { name: 'Секция', localGroup: 'Отключена', enabled: false }
  };
  const warehouse = keplerRecipient('Склад кормов', 10, 1000, '07:00', { gid: 'warehouse', kn: 'Склад кормов' });
  const off = keplerRecipient('Отключена', 10, 1000, '07:00', { gid: 'off' });
  const farm = keplerRecipient('Д1', 15, 2000, '07:00');
  const ks = keplerReport(cfg, [
    keplerBatch('общий', '07:00', [warehouse, off, farm], { loadKg: 4120, unlKg: 35 }),
    keplerBatch('склад', '07:00', [warehouse], { mx: 'Только склад' }),
    keplerBatch('отключена', '07:00', [off], { mx: 'Только отключённые' })
  ]);
  assert.strictEqual(ks.totalBatchesAll, 1);
  assert.strictEqual(ks.sharedCount, 0);
  assert.deepStrictEqual(ks.batches.map(b => [b.groupLabel, b.planKg, b.effUnlKg]), [['Д1', 2000, 2060]]);
  assert.deepStrictEqual(ks.boardMixer.map(r => [r.mixer, r.n, r.kg]), [['М1', 1, 2060]]);
  assert.deepStrictEqual(ks.groupPlanStats.map(r => [r.group, r.plan, r.fact, r.unmeasured]), [['Д1', 0, 0, 1]]);
  assert.match(ks.batches[0].viol[0].text, /4\s120 кг, выгружено 35 кг/);
  assert.deepStrictEqual(ks.batches[0].deliveries.map(d => [d.group, d.effKg, d.unknown, d.approx]), [['Д1', 2060, false, true]]);
  assert.strictEqual(keplerReport(cfg, [keplerBatch('склад', '07:00', [warehouse])]).batches.length, 0);

  const fallback = keplerReport(cfg, [], {}, ['Д1', 'Отключена', 'Склад кормов'].map(group => ({
    date: '2026-12-26', group, fed: 1000, mixer: 'М1'
  })));
  assert.strictEqual(fallback.fallbackFromIntake, true);
  assert.deepStrictEqual(fallback.batches.map(b => b.groupLabel), ['Д1']);
  assert.deepStrictEqual(fallback.batches[0].viol, []);
});

test('Кормоцех: границы исправности весов и оценки по загрузке', () => {
  const cfg = Object.assign(T.defaults(), { groups: ['Д1'], mixerSpecs: { 'М1': { maxKg: 6000 } } });
  const cases = [
    // Загрузка, выгрузка, норма, правило весов, вес раздачи, приблизительность.
    [6300, 6300, 6300, 'ok', 6300, false],
    [6301, 6300, 6300, 'unknown', null, false],
    [6000, 6301, 6000, 'load', 6000, true],
    [4000, 4800, 4000, 'ok', 4800, false],
    [4000, 4801, 4000, 'load', 4000, true],
    [4000, 3201, 4000, 'ok', 3201, false],
    [4000, 3200, 4000, 'check', 3200, false],
    [4000, 2000, 4000, 'check', 2000, false],
    [4000, 1999, 4000, 'load', 4000, true],
    [4800, 35, 4000, 'load', 4800, true],
    [4801, 35, 4000, 'load', null, false],
    [4000, 35, 0, 'load', null, false],
    [0, 6301, 6301, 'ok', 6301, false]
  ];
  const batches = cases.map(([loadKg, unlKg, plan], i) =>
    keplerBatch(String(i), '08:00', [keplerRecipient('Д1', unlKg, plan)], { loadKg, unlKg, fill: 96 }));
  const intakes = [{ data: { date: '2026-12-26', group: 'Д1', heads: 100, fed: 45000, dm: 50, ref: 50 } }];
  const report = keplerReport(cfg, batches, {}, intakes);
  cases.forEach(([, , , kind, kg, approx], i) => {
    const b = report.batches.find(b => b.id === String(i)), d = b.deliveries[0];
    assert.deepStrictEqual([b.weightKind, d.effKg, d.unknown, d.approx], [kind, kg, kg === null, approx], b.id);
    const scales = b.viol.find(v => v.code === 'SCALES');
    const check = b.viol.find(v => v.code === 'CHECK');
    assert.strictEqual(scales && scales.level, ['load', 'unknown'].includes(kind) ? 'bad' : undefined, b.id);
    assert.strictEqual(check && check.level, kind === 'check' ? 'warn' : undefined, b.id);
    assert.strictEqual(b.viol.some(v => v.code === 'FILL'), !b.hasSensorIssue, b.id);
    if (b.hasSensorIssue) assert.ok(!b.viol.some(v => v.code === 'PLAN'));
  });
  const repaired = [{ date: '2026-12-26', group: 'Д1', heads: 100, fed: 4200, dm: 50, ref: 50 }];
  const bad = batches.find(b => b.pid === '8');
  const diag = T.diagnoseFarm({ intakes: repaired, keplerDays: [{ date: '2026-12-26', batches: [bad] }] }, cfg);
  assert.strictEqual(diag.cells['Д1|2026-12-26'].feed.manual, true);
  assert.strictEqual(diag.cells['Д1|2026-12-26'].feed.kg, 4200);
  assert.strictEqual(diag.keplerStat.batches[0].deliveries[0].effKg, 4000);
});

test('Кормоцех: пороги плана, бункера и состава и порядок нарушений', () => {
  const cfg = Object.assign(T.defaults(), { groups: ['Д1'] });
  const cases = [
    ['точно в норме', 1000, 970, 39, 1020, []],
    ['ровно 50 кг', 500, 450, 85, 1020, []],
    ['меньше 10 процентов', 1000, 901, 85.1, 1021, [['FILL', 'warn'], ['COMP', 'warn']]],
    ['ровно 10 процентов меньше', 1000, 900, 95, 1000, [['PLAN', 'bad'], ['FILL', 'warn']]],
    ['ровно 10 процентов больше', 1000, 1100, 95.1, 980, [['PLAN', 'bad'], ['FILL', 'bad']]],
    ['компонент ниже допуска', 1000, 1000, 85, 979, [['COMP', 'warn']]]
  ];
  const report = keplerReport(cfg, cases.map(([id, plan, kg, fill, fact]) =>
    keplerBatch(id, '08:00', [keplerRecipient('Д1', kg, plan)], {
      fill, comps: [{ name: 'Комбикорм', plan: 1000, fact, tol: 2 }]
    })));
  assert.strictEqual(report.activeTier, 'B');
  assert.strictEqual(report.compStats[0].name, 'Комбикорм');
  assert.strictEqual(report.kpis.compOkPct, 67);
  assert.strictEqual(report.boardMixer[0].accPct, 67);
  assert.strictEqual(report.boardMixer[0].delivOkPct, 67);
  cases.forEach(([id, , , , , expected]) => {
    const batch = report.batches.find(b => b.id === id);
    assert.deepStrictEqual(batch.viol.map(v => [v.code, v.level]), expected, id);
    batch.viol.forEach(v => assert.match(v.text, /[0-9]/, v.code));
  });
});

test('Кормоцех: показатели считаются по раздачам, а погрешность весов исключена из плана и факта', () => {
  const cfg = Object.assign(T.defaults(), {
    groups: ['А', 'Б', 'В', 'Г', 'Д'],
    feedingSchedule: { 'А': ['07:00'], 'Б': ['08:00'], 'В': ['09:01'], 'Г': ['12:00'], 'Д': ['12:30'] }
  });
  const report = keplerReport(cfg, [
    keplerBatch('общий', '07:01', [keplerRecipient('А', 1000), keplerRecipient('Б', 900, 1000, '09:00')], { fill: 85 }),
    keplerBatch('2', '10:00', [keplerRecipient('В', 1050, 1000)], { fill: 96 }),
    keplerBatch('3', '10:00', [keplerRecipient('Г', 100, 1000)], { loadKg: 1100, fill: 99 }),
    keplerBatch('4', '11:31', [keplerRecipient('Д', 800)], { loadKg: 1000, fill: 60 })
  ]);
  const kpi = report.kpis;
  assert.deepStrictEqual([kpi.delivOkPct, kpi.delivAbsAvg, kpi.schedOkPct, kpi.maxDelay, kpi.missedCount], [75, 3.8, 60, -120, 0]);
  assert.deepStrictEqual([kpi.avgFill, kpi.fillOver, kpi.sensorIssues, kpi.checkCount, kpi.batchCount], [80, 1, 1, 1, 4]);
  const board = report.boardShift[0];
  assert.deepStrictEqual([board.avgFill, board.accPct, board.shiftedCount, board.sensor], [80, 75, 2, 1]);
  assert.deepStrictEqual(report.groupPlanStats.find(r => r.group === 'Г'), { group: 'Г', plan: 0, fact: 0, diff: 0, errPct: 0, unmeasured: 1 });
  assert.deepStrictEqual(report.groupPlanStats.find(r => r.group === 'Д'), { group: 'Д', plan: 800, fact: 800, diff: 0, errPct: 0, unmeasured: 0 });
  const batches = Object.fromEntries(report.batches.map(b => [b.id, b]));
  assert.deepStrictEqual(batches['3'].viol.map(v => [v.code, v.level]), [['SCALES', 'bad'], ['SHIFT', 'bad']]);
  assert.deepStrictEqual(batches['общий'].viol.map(v => [v.code, v.level]), [['PLAN', 'bad'], ['SHIFT', 'warn']]);
  assert.ok(!batches['4'].viol.some(v => v.code === 'SHIFT'), 'сдвиг −59 минут допустим');
  assert.ok(!batches['2'].viol.some(v => v.code === 'SHIFT'), 'сдвиг +59 минут допустим');
  assert.strictEqual(report.schedSeries[0].groupT1, 'Г');
});

test('Кормоцех: обычное время из прошлых дней и независимые максимумы двух раздач', () => {
  const cfg = Object.assign(T.defaults(), { groups: ['Д1', 'Д2'] });
  const makeDay = (d, times) => ({ date: '2026-12-' + d, batches: times.map(([g, at], i) =>
    keplerBatch(d + '-' + i, at, [keplerRecipient(g, 1000)])) });
  const normal = [['Д1', '09:00'], ['Д1', '11:00'], ['Д2', '09:00'], ['Д2', '11:00']];
  const history = ['13', '14', '15', '16'].map(d => makeDay(d, normal));
  const tested = makeDay('26', [['Д1', '07:00'], ['Д1', '10:00'], ['Д2', '08:59'], ['Д2', '13:00']]);
  const future = makeDay('27', [['Д1', '08:00'], ['Д2', '08:00']]);
  const report = T.analyzeKeplerPeriod(history.concat([tested, future]), [], [], cfg, { days: 7, endDate: tested.date });
  assert.strictEqual(report.batches.length, 4);
  const del = report.batches.flatMap(b => b.deliveries).find(d => d.group === 'Д1' && d.slot === 1);
  assert.deepStrictEqual([del.time, del.usualTime, del.shiftMin], ['10:00', '11:00', -60]);
  assert.deepStrictEqual(report.batches.find(b => b.id === '26-1').viol.map(v => [v.code, v.level]), [['SHIFT', 'warn']]);
  assert.deepStrictEqual(report.batches.find(b => b.id === '26-3').viol.map(v => [v.code, v.level]), [['SHIFT', 'bad']]);
  assert.deepStrictEqual(report.schedSeries.map(p => [p.delayT1, p.groupT1, p.delayT2, p.groupT2, p.missedT2]), [[-120, 'Д1', 120, 'Д2', false]]);
  assert.strictEqual(report.kpis.schedOkPct, 25);
});

test('Кормоцех: пропуск считается по группе и дню, включая отсутствие всех раздач', () => {
  const cfg = Object.assign(T.defaults(), { groups: ['Ноль', 'Мало', 'Хватило', 'Полностью'] });
  const make = (group, time, kg) => keplerBatch(group + time, time, [keplerRecipient(group, kg)]);
  const days = ['21', '22', '23', '24', '25', '26'].map(d => {
    const batches = [make('Полностью', '08:00', 1000), make('Полностью', '17:00', 1000)];
    if (d === '26') batches.push(make('Мало', '08:00', 1000), make('Хватило', '08:00', 1500));
    else ['Ноль', 'Мало', 'Хватило'].forEach(g => batches.push(make(g, '08:00', 1000), make(g, '17:00', 1000)));
    return { date: '2026-12-' + d, batches };
  });
  const last = days.at(-1);
  const intakes = days.flatMap(day => cfg.groups.filter(g => day !== last || g !== 'Ноль')
    .map(group => ({ date: day.date, group, heads: 100, fed: 2000, dm: 50, ref: 50 })));
  const report = options => T.analyzeKeplerPeriod(days, [], intakes, cfg, Object.assign({ endDate: last.date, date: last.date }, options));
  const ks = report();
  assert.strictEqual(ks.kpis.missedCount, 2);
  assert.strictEqual(ks.kpis.missedNone, 1, 'из них «Ноль»: корма за день не было совсем');
  assert.deepStrictEqual(ks.schedSeries[0].missedT2Groups.sort(), ['Мало', 'Ноль']);
  assert.strictEqual(ks.batches.find(b => b.groupLabel === 'Хватило').deliveries[0].missedSlots, 0);
  assert.strictEqual(report({ today: last.date }).kpis.missedCount, 0);
  assert.strictEqual(report({ today: last.date }).kpis.missedNone, 0);
  const diag = T.diagnoseFarm({ intakes, keplerDays: days }, cfg, { today: '2026-12-27' });
  assert.deepStrictEqual(diag.roots.find(r => r.code === 'MISSED').groups.map(h => h.group).sort(), ks.schedSeries[0].missedT2Groups);
  last.batches = last.batches.filter(b => b.t1 !== '17:00');
  const partial = report({ today: '2026-12-27' });
  assert.strictEqual(partial.kpis.missedCount, 0);
  assert.strictEqual(partial.schedSeries.length, 0);
});

test('Кормоцех: правка в ведомости отменяет «недодали» при проверке весов, сбой весов не входит в дозировку, в сводке смен — неизвестные и большие сдвиги', () => {
  const cfg = T.defaults();
  cfg.groups = ['Х', 'У'];
  cfg.mixerSpecs = { 'М1': { maxKg: 6000 } };
  const day = { date: '2026-12-26', batches: [keplerBatch('a', '08:00', [keplerRecipient('Х', 700, 1000)], { loadKg: 1000, unlKg: 700 })] };
  const report = fed => T.analyzeKeplerPeriod([day], [], [{ date: day.date, group: 'Х', heads: 100, fed, dm: 50, ref: 20 }], cfg, { days: 7 });
  const codesOf = ks => ks.batches[0].viol.map(v => v.code);
  assert.deepStrictEqual([codesOf(report(700)), report(700).kpis.delivOkPct], [['PLAN', 'CHECK'], 0]);
  const fixed = report(1000);
  assert.deepStrictEqual([codesOf(fixed), fixed.kpis.delivOkPct, fixed.batches[0].deliveries[0].errPct, fixed.batches[0].deliveries[0].effKg], [['CHECK'], null, null, 700]);

  // Отвергнутое показание не складывается ни в норму, ни в факт группы — раздача считается неизмеренной
  const plan = ks => ks.groupPlanStats.map(r => [r.plan, r.fact, r.diff, r.errPct, r.unmeasured]);
  assert.deepStrictEqual(plan(report(700)), [[1000, 700, -300, -30, 0]]);
  assert.deepStrictEqual(plan(fixed), [[0, 0, 0, 0, 1]]);

  // Состав замеса со сбоем весов не входит ни в показатель, ни в смены
  const comps = [{ name: 'Силос', plan: 100, fact: 20, tol: 2 }];
  const bad = T.analyzeKeplerPeriod([{ date: day.date, batches: [keplerBatch('b', '08:00', [keplerRecipient('Х', 6301)], { loadKg: 6301, comps })] }], [], [], cfg, { days: 7 });
  assert.deepStrictEqual([bad.kpis.compOkPct, bad.compStats, bad.boardShift[0].accPct], [null, [], null]);
  // Раздача с неизвестным весом в «Роздано» не входит и считается отдельно; большие сдвиги — тоже отдельно
  assert.deepStrictEqual([bad.boardShift[0].kg, bad.boardShift[0].unknownCount, bad.boardShift[0].shiftedBad], [0, 1, 0]);
  const days = ['21', '22', '23', '24', '25', '26'].map(d => ({ date: '2026-12-' + d, batches: [
    keplerBatch(d + 'a', d === '26' ? '10:05' : '08:00', [keplerRecipient('Х', 1000)]),
    keplerBatch(d + 'b', d === '26' ? '18:00' : '17:00', [keplerRecipient('У', 1000)])] }));
  const ks = T.analyzeKeplerPeriod(days, [], [], cfg, { days: 7, today: '2026-12-27' });
  const row = ks.boardShift.find(r => r.date === '2026-12-26');
  assert.deepStrictEqual([row.shiftedCount, row.shiftedBad, row.unknownCount, row.kg], [2, 1, 0, 2000]);
  assert.strictEqual(ks.boardMixer[0].shiftedBad, 1);
});

test('Кормоцех, доли: 100 % только без нарушений, 0 % только когда годных нет', () => {
  const cfg = T.defaults();
  cfg.groups = ['Х'];
  // ok раздач из total в норме: у остальных недодано 300 кг из 1 000
  const share = (ok, total) => {
    const batches = Array.from({ length: total }, (_, i) => keplerBatch('b' + i, '08:00', [keplerRecipient('Х', i < ok ? 1000 : 700, 1000)]));
    const ks = keplerReport(cfg, batches, { days: 7 });
    assert.strictEqual(ks.boardMixer[0].delivOkPct, ks.kpis.delivOkPct);
    return ks.kpis.delivOkPct;
  };
  assert.deepStrictEqual([share(200, 200), share(199, 200), share(1, 201), share(0, 200), share(1, 2)], [100, 99, 1, 0, 50]);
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

test('v2.3.1 взвешенные DMI/FE и смешанные источники Kepler', () => {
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

  // Смешанные источники поголовья (snapshot + leftovers) -> bodiesPartial=true и защита полного snapshot в mergeKeplerHeads
  st.groups = ['Д1'];
  st.keplerGroups = { '10': { name: 'Секц А', localGroup: 'Д1', enabled: true }, '11': { name: 'Секц Б', localGroup: 'Д1', enabled: true } };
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
  st.groups = ['Д1'];
  const day = { date: '2026-12-20', batches: [keplerBatch('p', '07:00', [keplerRecipient('Д1', 1000)], { mx: 'Миксер 1', fill: 60 })] };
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

test('скачок: день без веса раздачи не становится «прошлым разом» — с ним в списке и без него одинаково', () => {
  const list = herd(4, { 2: { heads: 80, fed: 4000 }, 3: { fed: 4000 } });
  list[2].noFeed = true;
  ['dmi', 'asfed'].forEach(k => delete list[2][k]);
  const all = T.intakeJumps(list), without = T.intakeJumps(list.filter(c => !c.noFeed));
  assert.deepStrictEqual(all, without);
  assert.deepStrictEqual([all[2].date, all[2].kind], ['2026-12-04', 'feed']);
});

// Группа с большим разбросом: корма дают через день то больше, то меньше.
const wavyHerd = (n, less, more, patch) => {
  const days = {};
  for (let i = 0; i < n; i++) days[i] = { fed: i % 2 ? more : less };
  return Object.assign(days, patch);
};

test('скачок, предел порога просадки: просадка 20 % при большом разбросе — знак, подъём 20 % — нет', () => {
  const last = (fed, dropMax) => jumps(11, wavyHerd(10, 4700, 5300, { 10: { fed } }), { dropMax }).pop();
  let j = last(4000, 12);
  near(j.pct, (3800 / (33900 / 7) - 1) * 100, 'просадка');
  assert.deepStrictEqual([j.mark, j.thr, j.capped], [true, 12, true]);
  j = last(4000);
  assert.deepStrictEqual([j.mark, j.capped], [false, false]);
  assert.ok(j.thr > 25);
  j = last(6000, 12);
  assert.ok(j.pct > 19 && j.thr > 25);
  assert.deepStrictEqual([j.mark, j.capped], [false, false]);
  // Порог группы и так ниже предела — он и остаётся
  j = jumps(8, { 7: { fed: 4500 } }, { dropMax: 12 }).pop();
  assert.deepStrictEqual([j.mark, j.thr, j.capped], [true, 8, false]);
  // Сравнить не с чем — порог обычный
  j = jumps(1, {}, { dropMax: 5 })[0];
  assert.deepStrictEqual([j.pct, j.thr, j.capped], [null, 8, false]);
});

test('скачок, предел порога просадки: «усилилось» и конец просадки судим по нему же', () => {
  const marks = (patch, dropMax) => dates(marked(jumps(13, wavyHerd(13, 4700, 5300, patch), { dropMax })));
  // Просадка на 18 %, на следующий день уже на 34 %
  assert.deepStrictEqual(marks({ 10: { fed: 4150 }, 11: { fed: 3300 } }, 12), ['2026-12-11', '2026-12-12']);
  // Отклонение 7 % больше половины порога просадки: это всё ещё та же просадка
  assert.deepStrictEqual(marks({ 10: { fed: 4150 }, 11: { fed: 4500 }, 12: { fed: 4000 } }, 12), ['2026-12-11']);
  assert.deepStrictEqual(marks({ 10: { fed: 4150 }, 11: { fed: 4800 }, 12: { fed: 4000 } }, 12), ['2026-12-11', '2026-12-13']);
});

test('скачок, предел порога просадки: после подъёма упали на 30 % ниже прежнего — это скачок, а не возврат', () => {
  const patch = wavyHerd(10, 4560, 5440, Object.assign(spell(10, 3, { fed: 8000 }), { 13: { fed: 3560 } }));
  const was = jumps(14, patch).pop(), now = jumps(14, patch, { dropMax: 12 }).pop();
  assert.strictEqual(was.back.dir, 1);
  assert.deepStrictEqual([now.back, now.mark, now.kind], [null, true, 'feed']);
  // Вернулись к прежнему уровню на самом деле — возврат остаётся возвратом
  const back = jumps(14, Object.assign({}, patch, { 13: { fed: 4900 } }), { dropMax: 12 }).pop();
  assert.deepStrictEqual([back.mark, back.back && back.back.dir], [false, 1]);
});

test('предел порога просадки — только у дойных и новотельных', () => {
  const cfg = Object.assign(T.defaults(), { groupTypes: { 'Гр 1': 'lact', 'Гр 2': 'fresh', 'Гр 3': 'dry1', 'Гр 4': 'heif_12' } });
  assert.deepStrictEqual(['Гр 1', 'Гр 2', 'Гр 3', 'Гр 4', 'Новотельные', 'Сухостой'].map(g => T.intakeDropMax(g, cfg)), [12, 12, null, null, 12, null]);
});

// ---------- потребление с весом раздачи, как в «Диагностике» ----------
// Сухостою один замес на 1 500 кг. Весы ошибаются каждый день по-своему: 8-го — вес по загрузке, 9-го — оценён,
// 10-го — исправлен вручную, 11-го — неизвестен, 12-го с исправленным весом остатков больше раздачи.
// 13-го день загружен не весь, 14-е ещё идёт: у дойных одна раздача из двух.
const fixDays = () => diagData(dRange(1, 14), (day, n) => {
  const dry = day.batches[2], row = day.rows['Сухостой'];
  if (n === 8) { dry.to = [['Сухостой', 1500, 600]]; dry.load = 1520; }
  if (n === 9) { dry.to = [['Сухостой', 1500, 1400, { est: true }]]; row.fed = 1200; }
  if (n === 10) { dry.to = [['Сухостой', 1500, 600]]; dry.load = 1520; row.fed = 1450; }
  if (n === 11) dry.load = 7000;
  if (n === 12) { dry.to = [['Сухостой', 1500, 1000, { est: true }]]; row.fed = 1500; row.ref = 1200; }
  if (n >= 13) day.batches.splice(1, 1);
});
const fixedAt = (data, today = 14) => {
  const by = {};
  T.intakeFixed(data.intakes, data.keplerDays, diagCfg(), data.events, dDay(today)).forEach(c => { by[c.row.group + '|' + Number(c.row.date.slice(8))] = c; });
  return by;
};

test('потребление с весом «Диагностики»: каждый вид поправки и фраза к нему', () => {
  const data = fixDays(), before = JSON.stringify(data), by = fixedAt(data);
  const dry = n => by['Сухостой|' + n];
  assert.strictEqual(JSON.stringify(data), before, 'исходные записи не меняются');
  assert.strictEqual(dry(7).fix, null);
  assert.strictEqual(T.intakeFixText(dry(7).fix), '');

  assert.deepStrictEqual(dry(8).fix, { kind: 'load', was: 600, kg: 1520, n: 1, usualN: 1, today: false });
  assert.strictEqual(dry(8).row.fed, 1520);
  near(dry(8).asfed, (1520 - 6) / 50, 'съели корма');
  assert.strictEqual(T.intakeFixText(dry(8).fix), 'Весы ошиблись: раздачу взяли по загрузке, ≈ 1\u00A0520 кг вместо 600 кг в ведомости.');

  assert.deepStrictEqual([dry(9).fix.kind, dry(9).fix.was, dry(9).fix.kg, dry(9).row.fed], ['est', 1200, 1400, 1400]);
  assert.strictEqual(T.intakeFixText(dry(9).fix), 'Весы не записали часть выгрузки: вес оценён, ≈ 1\u00A0400 кг вместо 1\u00A0200 кг в ведомости.');
  assert.strictEqual(T.intakeFixText({ kind: 'est', was: 1400.4, kg: 1400 }), 'Весы не записали часть выгрузки: вес оценён, ≈ 1\u00A0400 кг.');

  assert.deepStrictEqual([dry(10).fix.kind, dry(10).fix.was, dry(10).fix.kg], ['manual', 1450, 1450]);
  assert.strictEqual(T.intakeFixText(dry(10).fix), 'Весы ошиблись, раздача исправлена вручную: 1\u00A0450 кг.');

  assert.deepStrictEqual([dry(11).fix.kind, dry(11).fix.kg, dry(11).noFeed], ['unknown', null, true]);
  assert.match(T.intakeFixText(dry(11).fix), /^Весы ошиблись, раздача неизвестна\. Исправьте её в ведомости/);

  assert.deepStrictEqual([dry(12).fix.kind, dry(12).fix.was, dry(12).fix.kg, dry(12).noFeed], ['bad', 1500, 1000, true]);
  assert.match(T.intakeFixText(dry(12).fix), /^Остатков записано больше, чем роздано\./);

  const past = by['Дойные 1|13'], live = by['Дойные 1|14'];
  assert.deepStrictEqual([past.fix.kind, past.fix.n, past.fix.usualN, past.fix.today, past.noFeed], ['part', 1, 2, false, true]);
  assert.strictEqual(T.intakeFixText(past.fix), 'Замесы за этот день загружены не все: раздач 1 из 2. Потребление не посчитано.');
  assert.deepStrictEqual([live.fix.kind, live.fix.today], ['part', true]);
  assert.strictEqual(T.intakeFixText(live.fix), 'День ещё идёт: привезли 1 раз из 2. Потребление посчитаем, когда придут все раздачи.');

  // День без веса раздачи: строка исходная, потребления нет
  [dry(11), dry(12), past, live].forEach(c => {
    assert.strictEqual(c.valid, true);
    assert.ok(data.intakes.includes(c.row));
    ['dmi', 'asfed', 'refpct', 'feddm', 'fe', 'avg7', 'dev'].forEach(k => assert.ok(!(k in c), k));
  });
});

test('потребление с весом «Диагностики»: день без веса раздачи не портит средние соседних дней', () => {
  const by = fixedAt(fixDays()), dmi = n => by['Сухостой|' + n].dmi;
  near(by['Сухостой|13'].avg7, (dmi(7) + dmi(8) + dmi(9) + dmi(10) + dmi(13)) / 5, 'среднее за 7 дней');
  assert.strictEqual(by['Сухостой|13'].prevDayDate, dDay(10));
});

test('потребление с весом «Диагностики»: строка «bad» не участвует в расчёте соседних дней', () => {
  const data = fixDays(), by = fixedAt(data), day = n => by['Сухостой|' + n];
  assert.strictEqual(day(12).fix.kind, 'bad');
  assert.strictEqual(day(13).prevDayDate, dDay(10));
  // Исправленная строка считается как обычная: та же, что у intakeAll без дней без потребления
  const rows = Object.keys(by).map(k => by[k]).filter(c => c.row.group === 'Сухостой' && !c.noFeed);
  const same = T.intakeAll(rows.map(c => c.row), diagCfg());
  assert.deepStrictEqual(same.map(c => [c.dmi, c.avg7, c.prevCnt]), rows.map(c => [c.dmi, c.avg7, c.prevCnt]));
});

test('потребление с весом «Диагностики»: порядок строк, записи с data и без, негодная строка', () => {
  const data = fixDays(), wrap = list => list.map((d, i) => ({ id: 'r' + i, data: d }));
  data.intakes.reverse();
  data.intakes.splice(3, 0, { date: dDay(11), group: 'Сухостой 2', fed: 100, dm: 50 });
  data.intakes.find(r => r.group === 'Сухостой' && r.date === dDay(11)).heads = 0;
  const run = f => T.intakeFixed(f(data.intakes), f(data.keplerDays), diagCfg(), f(data.events), dDay(14));
  const plain = run(x => x);
  assert.deepStrictEqual(plain.map(c => c.row.group + c.row.date), data.intakes.map(r => r.group + r.date));
  assert.deepStrictEqual(run(wrap), plain);
  // Поголовья нет: запись негодная сама по себе, весы тут ни при чём
  plain.filter(c => !c.valid).forEach(c => assert.deepStrictEqual([c.check, c.fix, c.noFeed], ['Укажите поголовье', null, undefined]));
  assert.strictEqual(plain.filter(c => !c.valid).length, 2);
  // Без замесов Kepler — тот же расчёт, что и раньше
  const old = T.intakeAll(data.intakes, diagCfg());
  assert.deepStrictEqual(T.intakeFixed(data.intakes, [], diagCfg(), [], dDay(14)).map(c => [c.dmi, c.avg7, c.fix]), old.map(c => [c.dmi, c.avg7, null]));
  assert.deepStrictEqual(T.intakeFixed([], [], diagCfg()), []);
});

test('потребление с весом «Диагностики» равно клеткам «Диагностики» за две недели', () => {
  const data = fixDays(), by = fixedAt(data), diag = diagAt(data, 14);
  let n = 0;
  diag.cellList.forEach(cell => {
    const c = by[cell.group + '|' + Number(cell.date.slice(8))];
    if (!c) return;
    n++;
    assert.strictEqual(T.isNum(c.dmi) ? c.dmi : null, T.isNum(cell.dmi) ? cell.dmi : null, cell.group + ' ' + cell.date);
  });
  assert.strictEqual(n, 14 * 4);
});

// ---------- перевод коров: в «Сравнении групп» такой день с обычным не сравнивается ----------
// С 8-го у первых дойных не 100 голов, а 112; у вторых 11-го за день от 96 до 108; сухостою 12-го записана перегруппировка.
const movedDays = () => {
  const data = diagData(dRange(1, 14), (day, n) => {
    Object.values(day.rows).forEach(r => { r.refPct += n % 3; });
    if (n >= 8) day.rows['Дойные 1'].heads = 112;
    if (n === 11) day.rows['Дойные 2'].extra = { headsRange: [96, 108] };
  });
  data.events = [{ date: dDay(12), eventType: 'regroup', title: 'Перегруппировка', groups: ['Сухостой'] }];
  return data;
};

test('перевод коров: intakeFixed помечает день и прошлое поголовье, фразы для трёх случаев', () => {
  const by = fixedAt(movedDays()), mark = key => [by[key].moved, by[key].prevHeads, T.intakeMovedHow(by[key])];
  assert.deepStrictEqual(mark('Дойные 1|8'), ['prev', 100, 'было 100 гол., стало 112 гол.']);
  assert.deepStrictEqual(mark('Дойные 1|9'), ['', 112, '']);
  assert.deepStrictEqual(mark('Дойные 2|11'), ['range', 100, 'за день от 96 до 108 гол.']);
  assert.deepStrictEqual(mark('Сухостой|12'), ['event', 50, 'записано событие']);
  assert.deepStrictEqual(mark('Тёлки|1'), ['', null, '']);
  assert.strictEqual(T.intakeMovedNote('было 100 гол., стало 112 гол.'), 'Перевод коров: было 100 гол., стало 112 гол. День с обычным не сравниваем');
  assert.strictEqual(T.intakeMovedNote('записано событие'), 'Перевод коров: записано событие. День с обычным не сравниваем');
});

test('перевод коров: день не судится и не входит в обычное, порог и «прошлый раз»', () => {
  const list = herd(12, { 7: { heads: 120, fed: 6900 }, 8: { heads: 120 } });
  list[7].moved = 'prev';
  const js = T.intakeJumps(list);
  assert.deepStrictEqual(js, T.intakeJumps(list.filter(c => !c.moved)));
  assert.ok(!dates(js).includes('2026-12-08'));
  // Голов стало больше, а корма столько же — скачок уже следующего дня, против поголовья до перевода
  const next = js.find(j => j.date === '2026-12-09');
  assert.deepStrictEqual([next.mark, next.kind, next.headsShift.from, next.headsShift.to, next.headsShift.vs], [true, 'heads', 100, 120, 'prev']);
});

test('перевод коров: проценты по дням те же, что в «Диагностике»', () => {
  const data = movedDays(), by = Object.values(fixedAt(data)), mine = {}, theirs = {};
  const round1 = x => (x < 0 ? -1 : 1) * Math.round(Math.abs(x) * 10) / 10 || 0;
  diagCfg().groups.forEach(g => T.intakeJumps(by.filter(c => c.row.group === g))
    .filter(j => j.days >= 4 && j.pct !== null).forEach(j => { mine[g + '|' + j.date] = round1(j.pct); }));
  diagAt(data, 14).cellList.filter(c => c.dmiDev !== null).forEach(c => { theirs[c.key] = c.dmiDev; });
  assert.deepStrictEqual(mine, theirs);
  assert.ok(Object.keys(mine).length > 20 && !(('Дойные 1|' + dDay(8)) in mine));
});

test('мало истории: при трёх обычных днях процента и знака нет, при четырёх есть', () => {
  const at = (n, patch) => jumps(n + 1, Object.assign({ [n]: { fed: 4000 } }, patch), { minDays: T.DIAG_MIN_DAYS }).pop();
  assert.strictEqual(T.DIAG_MIN_DAYS, 4);
  [2, 3].forEach(n => {
    const j = at(n);
    assert.deepStrictEqual([j.days, j.base, j.pct, j.parts, j.jump, j.mark, j.doubt, j.since, j.marks], [n, null, null, null, false, false, '', '', []], n + ' дн.');
  });
  const j = at(4);
  assert.deepStrictEqual([j.days, j.jump, j.mark], [4, true, true]);
  assert.ok(j.pct < -8);
  // Повторной проверке без нулевых остатков по-прежнему хватает двух дней: вывод подтверждён, знак не бледный.
  const zero = { 0: { ref: 0 }, 1: { ref: 0 } };
  assert.deepStrictEqual([at(4, zero).jump, at(4, zero).doubt], [true, '']);
});

test('мало истории: скрытый день посреди отклонения не меняет выводы о соседних', () => {
  // Без остатка 3–5 и 9 декабря, раздачу урезали с 8-го: у 10-го обычных дней три, у 8-го и 11-го — четыре.
  const patch = Object.assign(spell(7, 7, { fed: 3800 }), spell(2, 3, { ref: null }), { 8: { ref: null } });
  const js = jumps(11, patch, { minDays: 4 }), day = n => js.find(j => j.date === '2026-12-' + String(n).padStart(2, '0'));
  assert.deepStrictEqual([day(8).days, day(8).mark, day(10).days, day(10).pct, day(10).mark, day(10).since, day(10).marks], [4, true, 3, null, false, '', []]);
  assert.deepStrictEqual([day(11).days, day(11).jump, day(11).mark, day(11).since, day(11).marks], [4, true, false, '2026-12-08', ['2026-12-08']]);
  assert.deepStrictEqual(dates(marked(js)), ['2026-12-08']);
});

test('мало истории: просадка началась в скрытый день — знак переезжает на первый показанный', () => {
  const js = jumps(8, spell(3, 5, { fed: 3800 }), { minDays: 4 });
  assert.deepStrictEqual([js[3].days, js[3].pct, js[3].mark, js[3].marks], [3, null, false, []]);
  assert.deepStrictEqual([js[4].jump, js[4].mark, js[4].since, js[4].deeper, js[4].marks], [true, true, '', null, ['2026-12-05']]);
  assert.deepStrictEqual([js[5].jump, js[5].mark, js[5].since, js[5].marks], [true, false, '2026-12-05', ['2026-12-05']]);
  assert.deepStrictEqual(dates(marked(js)), ['2026-12-05']);
});

test('мало истории: просадка только в скрытый день — потом «вернулось к обычному», а не скачок', () => {
  const js = jumps(5, { 3: { fed: 3000 } }, { minDays: 4 }), j = js[4];
  assert.deepStrictEqual([j.jump, j.mark, j.since, j.marks], [false, false, '', []]);
  assert.deepStrictEqual([j.back.dir, j.back.since], [-1, '2026-12-04']);
  assert.ok(j.pct > j.thr);
  assert.strictEqual(marked(js).length, 0);
});

test('мало истории: усиление в скрытый день — знак на следующем показанном против последнего показанного', () => {
  // Без остатка 6, 9, 11 и 12 декабря: у 13-го обычных дней три. 8-го раздачу урезали, 13-го — ещё сильнее.
  const patch = Object.assign({ 5: { ref: null }, 8: { ref: null }, 10: { ref: null }, 11: { ref: null } },
    { 7: { fed: 4400 }, 9: { fed: 4400 }, 12: { fed: 3000 }, 13: { fed: 3000 } });
  const js = jumps(14, patch, { minDays: 4 }), day = n => js.find(j => j.date === '2026-12-' + String(n).padStart(2, '0'));
  assert.deepStrictEqual([day(8).days >= 4, day(8).mark, day(13).days, day(13).pct, day(13).mark], [true, true, 3, null, false]);
  assert.deepStrictEqual([day(14).mark, day(14).since, day(14).deeper.date, day(14).marks], [true, '2026-12-08', '2026-12-08', ['2026-12-08', '2026-12-14']]);
  // Без настройки знак стоял 13-го, а 14-го ничего не усиливалось.
  assert.deepStrictEqual(dates(marked(jumps(14, patch))), ['2026-12-08', '2026-12-13']);
});

// Правило четырёх дней только прячет: сравнивает расчёт с ним и без него, возвращает, сколько знаков переехало и сколько ушло.
const onlyHides = (list, opts, name) => {
  const all = T.intakeJumps(list, opts), got = T.intakeJumps(list, Object.assign({ minDays: T.DIAG_MIN_DAYS }, opts));
  const hidden = {}, byDate = {}, count = { pct: 0, moved: 0, gone: 0 };
  assert.deepStrictEqual(dates(got), dates(all), name);
  all.forEach(a => { hidden[a.date] = a.days < T.DIAG_MIN_DAYS; });
  got.forEach((j, i) => {
    const a = all[i], at = name + ' ' + j.date;
    byDate[j.date] = j;
    if (hidden[j.date] || a.pct === null) {
      assert.deepStrictEqual([j.pct, j.jump, j.mark, j.since, j.marks, j.back, j.deeper], [null, false, false, '', [], null, null], at);
      return;
    }
    count.pct++;
    assert.deepStrictEqual([j.pct, j.jump, j.kind, j.doubt, Boolean(j.back)], [a.pct, a.jump, a.kind, a.doubt, Boolean(a.back)], at);
    assert.ok(j.marks.every(d => !hidden[d]), at);
    assert.strictEqual(j.since, j.marks.length && j.marks[0] !== j.date ? j.marks[0] : '', at);
    if (j.jump) assert.ok(j.mark || j.since, at);
    if (a.mark === j.mark) return;
    // Знаки расходятся только там, где у того же отклонения был знак на скрытом дне.
    assert.ok(a.marks.some(d => hidden[d]), at);
    if (j.mark) { count.moved++; return; }
    // Знак без настройки пропал: от показанного знака отклонение так сильно не усилилось.
    assert.ok(Math.abs(j.pct) <= Math.abs(byDate[j.marks[j.marks.length - 1]].pct) + j.thr, at);
    count.gone++;
  });
  return count;
};

test('мало истории: на ферме с переводами и пропусками выводы там, где есть процент, те же', () => {
  const data = movedDays();
  data.intakes.forEach(r => {
    const n = Number(r.date.slice(8));
    if ((r.group === 'Сухостой' && n >= 4 && n <= 8) || (r.group === 'Дойные 2' && n >= 9)) r.ref = Math.round(r.fed * 0.3);
    if ((r.group === 'Тёлки' && n >= 5 && n <= 7) || (r.group === 'Дойные 2' && n === 10)) r.ref = null;
  });
  const by = Object.values(fixedAt(data)), total = { pct: 0, moved: 0, gone: 0 };
  diagCfg().groups.forEach(g => {
    ['dmi', 'asfed'].forEach(metric => {
      const c = onlyHides(by.filter(x => x.row.group === g), { metric, dropMax: T.intakeDropMax(g, diagCfg()) }, g + ' ' + metric);
      Object.keys(c).forEach(k => { total[k] += c[k]; });
    });
  });
  assert.ok(total.pct > 40 && total.moved > 0);
});

test('мало истории: на случайных рядах с пропусками, переводами и просадками выводы те же', () => {
  let seed = 12345;
  const rnd = () => (seed = seed * 48271 % 2147483647) / 2147483647;
  const pick = list => list[Math.floor(rnd() * list.length)];
  const total = { pct: 0, moved: 0, gone: 0 };
  for (let n = 0; n < 500; n++) {
    let fed = 5000;
    const patch = {};
    for (let i = 0; i < 30; i++) {
      if (rnd() < 0.2) fed = pick([3000, 3800, 4400, 5000, 5000, 5600, 6300]);
      const x = rnd();
      patch[i] = { fed, ref: x < 0.3 ? null : x < 0.37 ? 0 : x < 0.5 ? 1200 : 200, heads: rnd() < 0.08 ? 120 : 100 };
    }
    const list = herd(30, patch);
    list.forEach(c => { if (rnd() < 0.08) c.moved = 'prev'; });
    const c = onlyHides(list, { metric: pick(['dmi', 'asfed']), skipZeros: rnd() < 0.5, dropMax: pick([12, null]) }, 'ряд ' + n);
    Object.keys(c).forEach(k => { total[k] += c[k]; });
  }
  assert.ok(total.pct > 3000 && total.moved > 0 && total.gone > 0, JSON.stringify(total));
});

test('мало истории: без minDays день с двумя и тремя обычными днями сравнивается, как раньше', () => {
  const by = Object.values(fixedAt(movedDays())), seen = {};
  diagCfg().groups.forEach(g => T.intakeJumps(by.filter(c => c.row.group === g)).forEach(j => {
    assert.strictEqual(j.pct !== null, j.days >= 2, g + ' ' + j.date);
    seen[j.days] = true;
  }));
  assert.ok(seen[2] && seen[3]);
});

test('мало истории: процент в «Сравнении групп» есть в тех же клетках, что и в «Диагностике», и тот же', () => {
  const data = movedDays(), by = Object.values(fixedAt(data)), mine = {}, theirs = {};
  const round1 = x => (x < 0 ? -1 : 1) * Math.round(Math.abs(x) * 10) / 10 || 0;
  diagCfg().groups.forEach(g => T.intakeJumps(by.filter(c => c.row.group === g), { minDays: T.DIAG_MIN_DAYS, dropMax: T.intakeDropMax(g, diagCfg()) })
    .filter(j => j.pct !== null).forEach(j => { mine[g + '|' + j.date] = round1(j.pct); }));
  diagAt(data, 14).cellList.filter(c => c.dmiDev !== null).forEach(c => { theirs[c.key] = c.dmiDev; });
  assert.deepStrictEqual(mine, theirs);
  assert.ok(Object.keys(mine).length > 20);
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

// «Главная» целиком, без браузера: настоящий views-home.js поверх записей фермы. Возвращает строки «Требует внимания»,
// плитки групп (уровень и разметка) и открывалку раздела «Что внести».
function homeView(data, cfg, today) {
  const recs = list => list.map((d, i) => ({ id: 'r' + i, data: d }));
  const el = () => ({ innerHTML: '', classList: { add() {}, remove() {}, toggle() {} }, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] });
  const view = el(), found = {};
  const window = {
    TMR: T,
    Store: {
      dataVer: () => 1, settings: () => cfg, LS: { get: (key, def) => def, set() {} }, findFeed: () => null,
      sessions: () => recs(data.sessions), dms: () => recs(data.dms), intakes: () => recs(data.intakes),
      walks: () => recs(data.walks), manures: () => recs(data.manures),
      intakeAllCalc: () => T.intakeAll(data.intakes, cfg), intakeCalcOf: r => Object.assign({ row: r.data }, T.intakeCalc(r.data, cfg)),
      diagnose: (days, day) => T.diagnoseFarm(data, cfg, { days, today: day })
    },
    UI: {
      $: q => found[q] || (found[q] = el()), $$: () => [], esc: s => String(s), show() {}, todayIso: () => today,
      nbsp: s => s, tag: () => '', cvClass: () => '',
      cls: t => !t || t === '—' ? '' : (/^(В норме|Однородно|Нет сортировки)/.test(t) ? 'good' : (/^(Допустимо|Мало|Много)/.test(t) ? 'warn' : 'bad'))
    },
    Views: { _: { onReset() {}, getView: () => view, structTag: () => '', dmOpTag: () => '' } }
  };
  new Function('window', fs.readFileSync(path.join(__dirname, '../static/views-home.js'), 'utf8'))(window);
  window.Views.viewHome();
  const alerts = [...view.innerHTML.matchAll(/<a class="alert-row (\w+)"[^>]*><span class="alert-txt">([^<]*)<\/span>/g)]
    .map(m => ({ cls: m[1], text: m[2] }));
  const tiles = {};
  for (const m of found['#home-groups-wrap'].innerHTML.matchAll(/<a class="card group-card (\w*)" href="#\/group\/([^"]*)">(.*?)<\/a>/g)) {
    tiles[decodeURIComponent(m[2])] = { level: m[1], html: m[3] };
  }
  return { alerts, tiles, addPage: () => { window.Views.viewAdd(); return view.innerHTML; } };
}
const homeAlerts = (data, cfg, today) => homeView(data, cfg, today).alerts;

test('Главная: перегруз бункера берётся из клеток «Диагностики», с Kepler и по одной ведомости', () => {
  const cfg = diagCfg(c => { c.groups.push('Дойные 3'); c.groupTypes['Дойные 3'] = 'lact'; });
  const rows = (day, batchKg, groups = ['Дойные 1', 'Дойные 2', 'Дойные 3'], mixer = 'Миксер А') => groups.map(group => (
    { date: dDay(day), group, heads: 100, fed: 2000, dm: 50, ref: 40, mixer, batchKg }));
  const farm = intakes => ({ keplerDays: [], intakes, sessions: [], walks: [], manures: [], dms: [], events: [] });
  const overloads = data => homeAlerts(data, cfg, dDay(11)).filter(a => /Бункер/.test(a.text));
  // Без Kepler: сегодня и два предыдущих дня, строка на миксер и день, группы — первые две и «+N»
  const ledger = farm([].concat(rows(8, 5900), rows(9, 5900), rows(10, 5200, ['Дойные 1'], 'Миксер Б'), rows(11, 5500, ['Дойные 2'])));
  assert.deepStrictEqual(overloads(ledger).map(a => [a.cls, a.text.replace(/ · [^·]*$/, '')]), [
    ['bad', 'Миксер А · Бункер перегружен: 98 % · Дойные 1, Дойные 2 +1'],
    ['warn', 'Миксер А · Бункер загружен почти до предела: 92 % · Дойные 2'],
    ['warn', 'Миксер Б · Бункер загружен почти до предела: 87 % · Дойные 1']
  ]);
  // Из замесов на миксере за день берётся самая большая загрузка, и у групп с общим замесом тоже; малая и со сбоем весов — не тревога
  const kepler = diagData(dRange(1, 11), (day, n) => {
    if (n === 10) Object.assign(day.batches[0], { fill: 99 });
    if (n === 10) Object.assign(day.batches[2], { fill: 88, mx: 'Миксер А' });
    if (n === 11) Object.assign(day.batches[2], { fill: 120, load: 6301 });
    if (n === 11) Object.assign(day.batches[3], { fill: 10 });
  });
  const cells = T.diagnoseFarm(kepler, cfg, { days: 14, today: dDay(11) }).cellList
    .filter(c => c.date >= dDay(9) && c.reasons.some(r => r.code === 'OVERLOAD'));
  assert.deepStrictEqual(cells.map(c => [c.group, c.date]), [['Дойные 1', dDay(10)], ['Дойные 2', dDay(10)], ['Сухостой', dDay(10)]]);
  assert.deepStrictEqual(overloads(kepler).map(a => [a.cls, a.text.replace(/ · [^·]*$/, '')]),
    [['bad', 'Миксер А · Бункер перегружен: 99 % · Дойные 1, Дойные 2 +1']]);
});

test('Главная: плитка согласна с карточками «Диагностики», числа берёт из клетки, о просеве тревожит по карточке', () => {
  const home = (change, extra) => homeView(Object.assign(diagData(dRange(1, 10), change), extra), diagCfg(), dDay(11));
  const consumption = tile => tile.html.match(/<span>Потребление<\/span>(.*?)<\/div>/)[1];
  // Дойным 1 не привезли вторую раздачу, Сухостою недодали: плитки красные, причина названа карточкой и давностью
  let h = home((day, n) => {
    if (n !== 10) return;
    day.batches[1].to = [['Дойные 2', 2400]];
    day.batches[2].to = [['Сухостой', 1500, 1300]];
    day.batches[3].t = day.batches[4].t = '10:00';
  });
  assert.deepStrictEqual([h.tiles['Дойные 1'].level, h.tiles['Дойные 2'].level, h.tiles['Сухостой'].level], ['bad', 'good', 'bad']);
  assert.match(consumption(h.tiles['Дойные 1']), /<small style="white-space:normal" title="Привезли 1 раз вместо 2[^"]*"><span class="t-bad">пропущена раздача<\/span> · вчера<\/small>/);
  assert.match(consumption(h.tiles['Сухостой']), /<small style="white-space:normal" title="Недодали 200 кг[^"]*"><span class="t-bad">недодали корма<\/span> · вчера<\/small>/);
  assert.ok(!h.alerts.some(a => /раздач|Недодали/i.test(a.text)), 'сами карточки в «Требует внимания» не переносятся');

  // Три замеса с ошибкой весов: раздачу взяли по загрузке — числа со знаком «≈», плитка не «в норме»
  h = home((day, n) => { if (n === 10) day.batches.slice(2).forEach(b => { b.unl = 5; }); });
  assert.strictEqual(h.tiles['Сухостой'].level, 'warn');
  assert.match(consumption(h.tiles['Сухостой']), /<b class="">≈\s14,8\sкг СВ<\/b><small title="ост. ≈\s1,0\s%[^"]*">/);
  assert.match(consumption(h.tiles['Сухостой']), /<span class="t-warn">весы миксера «Миксер Б» ошибались<\/span> · вчера</);
  h = home((day, n) => { if (n === 10) day.batches[2].load = 6301; });
  assert.match(consumption(h.tiles['Сухостой']), /<b class="">раздача неизвестна<\/b><small title="вчера">вчера<\/small>/);
  // Клетки за этот день нет: записи старше окна — числа ведомости
  h = homeView(diagData(dRange(1, 10)), diagCfg(), dDay(30));
  assert.match(consumption(h.tiles['Сухостой']), /<b class="">14,8\sкг СВ/);

  // Неоднородный просев: тревога только пока открыта карточка
  const sift = (n, group, ok) => ({ date: dDay(n), kind: 'TMR', group, mixer: 'Миксер А', samples: [1, 2, 3, 4, 5].map(i => ({ type: 'fresh', point: i, w: ok ? [25, 200 + i, 60, 180] : [25, i % 2 ? 280 : 130, 50, i % 2 ? 130 : 280] })) });
  const unif = list => home(null, { sessions: list }).alerts.filter(a => /неоднородно/.test(a.text));
  assert.deepStrictEqual(unif([sift(8, 'Дойные 1', false)]).map(a => [a.cls, /^Дойные 1: смешивание неоднородно · CV\s.* · Миксер А/.test(a.text)]), [['bad', true]]);
  assert.deepStrictEqual(unif([sift(8, 'Дойные 1', false), sift(9, 'Дойные 2', true)]), [], 'нормальный просев того же миксера снял тревогу');
  // Плохой просев, а следом замер с одной пробой: карточка открыта, плитка не может быть «в норме»
  const single = Object.assign(sift(9, 'Дойные 1', true), { samples: sift(9, 'Дойные 1', true).samples.slice(0, 1) });
  h = home(null, { sessions: [single, sift(8, 'Дойные 1', false)] });   // как в программе: сначала новые
  assert.deepStrictEqual([h.tiles['Дойные 1'].level, h.alerts.filter(a => /неоднородно/.test(a.text)).length], ['bad', 1]);

  assert.ok(!/коренн|светофор/i.test(h.addPage()));
});

test('Кормоцех: группа, известная только по Kepler, остаётся в журнале и показателях, «Диагностика» без неё', () => {
  const days = ['21', '22', '23', '24', '25', '26'].map(d => ({ date: '2026-12-' + d, batches: ['08:00', '17:00'].flatMap(
    at => ['Х', 'У'].map(g => keplerBatch(d + g + at, at, [keplerRecipient(g, 1000)]))) }));
  days.at(-1).batches = days.at(-1).batches.filter(b => b.grps[0].g !== 'У');
  const cfg = T.defaults();
  cfg.groups = [];
  const check = ks => {
    assert.strictEqual(ks.batches.length, 22);
    assert.deepStrictEqual([ks.kpis.batchCount, ks.kpis.delivOkPct, ks.kpis.schedOkPct !== null, ks.kpis.missedCount], [22, 100, true, 1]);
    assert.deepStrictEqual(ks.groupPlanStats.map(r => [r.group, r.fact]).sort(), [['У', 10000], ['Х', 12000]]);
    assert.deepStrictEqual(ks.schedSeries.at(-1).missedT2Groups, ['У']);
  };
  check(T.analyzeKeplerPeriod(days, [], [], cfg, { days: 7, endDate: '2026-12-26' }));
  const diag = T.diagnoseFarm({ keplerDays: days }, cfg, { days: 7, today: '2026-12-27' });
  check(diag.keplerStat);
  assert.deepStrictEqual([diag.groups, diag.cellList, diag.roots.flatMap(r => r.groups)], [[], [], []]);
});

test('Кормоцех по одной ведомости: раздача с оценкой не даёт пустой строки в «План и факт»', () => {
  const report = T.analyzeKeplerPeriod([], [], [{ date: '2026-12-26', group: 'Д1', fed: 1000, fedEstimated: true, mixer: 'М1' }],
    T.defaults(), { days: 7 });
  assert.deepStrictEqual([report.fallbackFromIntake, report.batches.length, report.groupPlanStats], [true, 1, []]);
});

test('Кормоцех и «Диагностика»: склад, включённый в настройках, считается так же, как в ведомости', () => {
  const cfg = T.defaults();
  cfg.groups = ['Молодняк', 'Склад сухих', 'Склад телят'];
  cfg.keplerGroups = {
    own: { name: 'Склад молодняк', localGroup: 'Молодняк', enabled: true },
    named: { name: 'Склад сухих', localGroup: 'Склад сухих', enabled: true },
    free: { name: 'Склад телят', localGroup: '', enabled: true },
    loose: { name: 'Склад зерна', localGroup: '', enabled: true },
    off: { name: 'Склад кормов', localGroup: 'Комбикорм', enabled: false }
  };
  const names = { own: 'Склад молодняк', named: 'Склад сухих', free: 'Склад телят', loose: 'Склад зерна', off: 'Склад кормов', none: 'Склад шрота' };
  const ids = Object.keys(names);
  const day = { date: '2026-12-26', batches: ids.map(id => keplerBatch(id, '08:00', [
    keplerRecipient(names[id], 1000, 1000, '08:00', { gid: id, kn: names[id] })])) };
  const ledger = T.aggregateKeplerItemsByLocal(ids.map(id => ({ groupId: id, keplerName: names[id], fedKg: 1000 })), [], cfg);
  const counted = Object.keys(ledger.byLocal).sort();
  assert.deepStrictEqual(counted, ['Молодняк', 'Склад сухих', 'Склад телят']);
  const labels = ks => ks.batches.map(b => b.groupLabel).sort();
  assert.deepStrictEqual(labels(T.analyzeKeplerPeriod([day], [], [], cfg, { days: 7 })), counted);
  const intakes = counted.map(group => ({ date: day.date, group, heads: 100, fed: 1000, dm: 50, ref: 20 }));
  const diag = T.diagnoseFarm({ keplerDays: [day], intakes }, cfg, { days: 7, today: '2026-12-27' });
  assert.deepStrictEqual(labels(diag.keplerStat), counted);
  assert.deepStrictEqual(counted.map(g => diag.cells[g + '|' + day.date].feed.kg), [1000, 1000, 1000]);
  // То же имя в ведомости и без замесов Kepler не отбрасывается
  assert.deepStrictEqual(labels(T.analyzeKeplerPeriod([], [], intakes.map(r => Object.assign({ mixer: 'М1' }, r)), cfg, { days: 7 })), counted);
});

test('Диагностика, карточки: «самое раннее» — только когда у повторяющихся групп разные дни начала', () => {
  const tail = text => text.slice(text.indexOf(': ') + 2);
  // Пропуск: у двух групп из трёх с одного дня, потом с разных
  const missed = starts => diagAt(diagData(dRange(1, 10), (day, n) => {
    day.batches.forEach(b => { b.to = b.to.filter(x => !(n >= starts[x[0]] && b.t !== '15:00' && b.t !== '09:12')); });
  }), 11).roots.find(r => r.code === 'MISSED').text;
  assert.strictEqual(tail(missed({ 'Дойные 1': 9, 'Дойные 2': 9, 'Тёлки': 10 })), 'Дойные 1, Дойные 2, Тёлки. У 2 групп повторяется с 09.11.');
  assert.strictEqual(tail(missed({ 'Дойные 1': 8, 'Дойные 2': 9, 'Тёлки': 10 })),
    'Дойные 1, Дойные 2, Тёлки. У 2 групп повторяется, самое раннее с 08.11.');
  // Снижение нормы — своими словами
  const cut = starts => diagAt(diagData(dRange(1, 10), (day, n) => {
    day.batches.forEach(b => { b.to = b.to.map(x => n >= starts[x[0]] ? [x[0], x[1] * 0.8] : x); });
  }), 11).roots.find(r => r.code === 'NORM_CUT').text;
  assert.strictEqual(tail(cut({ 'Дойные 1': 9, 'Дойные 2': 10 })), 'Дойные 1, Дойные 2. У 1 группы норма снижена с 09.11.');
  assert.strictEqual(tail(cut({ 'Дойные 1': 8, 'Дойные 2': 9, 'Сухостой': 10 })),
    'Дойные 1, Дойные 2, Сухостой. У 2 групп норма снижена, самое раннее с 08.11.');
});

test('Погода: запись температуры и поиск населённого пункта', () => {
  assert.strictEqual(T.tempText(-32.4), '−32\u00A0°C');
  assert.strictEqual(T.tempText(0.4), '0\u00A0°C');
  assert.strictEqual(T.tempText(-0.4), '0\u00A0°C');
  assert.strictEqual(T.tempText(4.6), '+5\u00A0°C');
  assert.strictEqual(T.weatherText([-1.2, -5.6, 2.1, 87]), '−1\u00A0°C (от −6 до +2), влажность 87\u00A0%');
  assert.strictEqual(T.weatherText([3, 1, 5, null], true), '+3\u00A0°C (от +1 до +5), часть суток по прогнозу');

  const list = [[1, 'Омск'], [2, 'Ростов-на-Дону'], [3, 'Старый Оскол'], [4, 'Новый Оскол'], [5, 'Комсомольск'], [6, 'Берёзовка'], [7, 'Омский'], [8, 'Берёзовка']];
  const ids = (q, n) => T.findPlaces(list, q, n || 8).list.map(p => p[0]);
  assert.deepStrictEqual(ids('омск'), [1, 7]);                 // сначала точное совпадение, потом начало названия
  for (const q of ['п.Омск', 'п. омск', 'г Омск', 'пгт Омск', 'п.г.т. Омск', 'р.п. Омск', ' посёлок  Омск ']) assert.deepStrictEqual(ids(q), [1, 7], q);
  assert.deepStrictEqual(ids('ростов на дону'), [2]);
  assert.deepStrictEqual(ids('ст. оскол'), [3, 4]);
  assert.deepStrictEqual(ids('старый'), [3]);                  // «с» в начале названия — не «село»
  assert.deepStrictEqual(ids('сомол'), [5]);
  assert.deepStrictEqual(T.findPlaces(list, 'березовка', 1), { list: [[6, 'Берёзовка']], total: 2 });
  assert.deepStrictEqual([ids('о'), ids(''), ids('п.'), ids('Тверь')], [[], [], [], []]);
});
