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
    near(c.avg7, e.avg7, tag + ' среднее 7 дн.'); near(c.dev, e.dev, tag + ' отклонение');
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
  assert.deepStrictEqual([T.dmNormFor('Сенаж (люцерна / бобовые)', 'balage').lo, T.dmNormFor('Сенаж (люцерна / бобовые)', 'balage').hi], [40, 50]);
  assert.deepStrictEqual([T.dmNormFor('Зерносенаж (однолетние)', 'bunker').lo, T.dmNormFor('Зерносенаж (однолетние)', 'bunker').hi], [30, 40]);
  assert.deepStrictEqual([T.dmNormFor('Готовый TMR', 'bunker').lo, T.dmNormFor('Готовый TMR', 'bunker').hi], [45, 55]);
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
  assert.match(c2.riskHint, /Penn State/);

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

  // СВ дроблёной соломы 84–90 % и отсутствие ложного stale без замеров
  assert.ok(T.DM_CROPS.includes('Дроблёная солома'));
  const strawDm = T.dmCalc({ date: '2026-11-28', feed: 'Солома 1', crop: 'Дроблёная солома', storage: '', method: 'direct', dm: 87.5 }, st);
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
