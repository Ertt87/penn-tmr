'use strict';

// Расчёт строк переноса молока и условия подтверждения веса. Только синтетика.
// node --test app/tests/dp-milk-transfer-2315-unit.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const T = require('../static/core.js');
const create = require('../static/dairyplan.js');

const model = create({ state: {}, invalidateDairyPlan() {} }, T);
const read = (rows, extra) => ({ status: 'ready', message: null, rows, ...extra });
const milk = (group, kg, extra) => ({ group, groupNum: 1, kg, reason: null, ...extra });
const sheet = (extra) => ({ group: 'Дойные', heads: 5, milk: null, headsSource: 'manual', ...extra });
const one = (transfer, rows, auto) => model.milkPlan(transfer, rows, auto)[0];

test('150 кг на 5 голов дают 30 кг/гол', () => {
  const item = one(read([milk('Дойные', 150)]), [sheet()]);
  assert.deepEqual([item.state, item.kg, item.heads, item.perHead, item.note], ['ok', 150, 5, 30, '']);
});

test('Пустой ответ и ответ «к сверке» ничего не предлагают', () => {
  assert.deepEqual(model.milkPlan(null, [sheet()]), []);
  assert.deepEqual(model.milkPlan(read([], { status: 'none' }), [sheet()]), []);
  const item = one(read([milk('Дойные', 150)], { status: 'review', message: 'Есть не все плановые дойки суток, молоко за сутки неполное.' }), [sheet()]);
  assert.equal(item.state, 'blocked');
  assert.match(item.note, /неполное/);
});

test('Спорная строка, нулевая и неизвестная масса выключены с объяснением', () => {
  const disputed = one(read([milk('Дойные', 150, { reason: 'mass_differs', message: 'Сумма групп не совпадает.' })]), [sheet()]);
  assert.deepEqual([disputed.state, disputed.note], ['blocked', 'Сумма групп не совпадает.']);
  assert.equal(one(read([milk('Дойные', 0)]), [sheet()]).state, 'blocked');
  assert.equal(one(read([milk('Дойные', null)]), [sheet()]).state, 'blocked');
});

test('Без группы, поголовья или при сомнительном поголовье перенос выключен', () => {
  assert.match(one(read([milk(null, 150)]), [sheet()]).note, /не сопоставлена/);
  assert.match(one(read([milk('Другая', 150)]), [sheet()]).note, /нет в ведомости/);
  assert.match(one(read([milk('Дойные', 150)]), [sheet({ heads: null })]).note, /поголовье/i);
  for (const flag of [{ headsIncomplete: true }, { headsPartial: true }, { headsSource: 'current' }]) {
    const item = one(read([milk('Дойные', 150)]), [sheet(flag)]);
    assert.deepEqual([item.state, item.perHead], ['blocked', null], JSON.stringify(flag));
  }
  assert.equal(one(read([milk('Дойные', 150)]), [sheet({ heads: 1 })]).state, 'blocked', '150 кг на голову');
  assert.equal(one(read([milk('Дойные', 150), milk('Дойные', 10)]), [sheet()]).state, 'blocked');
});

test('Ручной надой не заменяется без отдельной отметки, автоматический не подменяется', () => {
  const replace = one(read([milk('Дойные', 150)]), [sheet({ milk: 28 })]);
  assert.deepEqual([replace.state, replace.current, replace.perHead], ['replace', 28, 30]);
  assert.equal(one(read([milk('Дойные', 150)]), [sheet({ milk: 30 })]).state, 'same');
  assert.match(one(read([milk('Дойные', 150)]), [sheet()], { Дойные: true }).note, /автоматически/);
  assert.match(one(read([milk('Дойные', 150)]), [sheet({ stale: true })]).note, /другом устройстве/);
});

test('Переносимая строка предупреждает о чужом поголовье и строке без раздачи', () => {
  const item = one(read([milk('Дойные', 150, { unverified: true })]), [sheet({ headsSource: 'prev', incomplete: true })]);
  assert.deepEqual([item.state, item.unverified], ['ok', true]);
  assert.match(item.note, /с прошлого дня/);
  assert.match(item.note, /не сохранится/);
});

test('Подтверждённый вес старой оценочной записи снимает запрет FE', () => {
  // Kepler оценил долю группы, а запись сохранена без пометки fedEstimated.
  const day = { date: '2030-01-17', batches: [{ mx: '', t1: '06:00', loadKg: 1000, unlKg: 1000,
    grps: [{ g: 'Дойные', effKg: 1000, planKg: 1000, est: true, t: '06:30' }] }],
    groups: [{ g: 'Дойные' }] };
  const row = { date: '2030-01-17', group: 'Дойные', heads: 5, fed: 1000, dm: 45, ref: 0, milk: 30 };
  const st = T.defaults();
  const before = T.intakeFixed([row], [day], st, [], '2030-01-20')[0];
  assert.equal(before.feFeedReason, 'Вес раздачи группы оценочный');
  assert.equal(before.fe, undefined);
  const after = T.intakeFixed([{ ...row, fedManual: true }], [day], st, [], '2030-01-20')[0];
  assert.equal(after.feFeedReason, '');
  assert.equal(after.fix.kind, 'manual');
  // 30 кг × 5 голов = 150 кг молока, 1000 кг × 45 % = 450 кг СВ.
  assert.ok(Math.abs(after.fe - 150 / 450) < 1e-9);
});
