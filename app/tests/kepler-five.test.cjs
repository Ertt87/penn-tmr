// Имена групп Kepler без явной привязки и перенесённый из DairyPlan надой. Все данные выдуманы.
//   node --test app/tests/kepler-five.test.cjs
const test = require('node:test');
const assert = require('node:assert');
const T = require('../static/core.js');

const DATE = '2026-12-25', TODAY = '2026-12-26';
const PAIRS = [['гр 26 телки (8-9)', 'Группа 26 телки (8-9)'], ['ВР гр 6', 'гр 6 ВР']];

function settings(groups, keplerGroups) {
  return Object.assign(T.defaults(), {
    groups, mixers: ['M'], mixerSpecs: { M: { maxKg: 6000 } }, keplerGroups: keplerGroups || {}
  });
}
function unloads(kn, gid = '7', load = 5000, unload = 1000) {
  const who = { groupId: gid, keplerName: kn };
  return {
    date: DATE, tier: 'A',
    items: [Object.assign({ fedKg: unload, unloadCount: 1, bodies: 100, firstAt: '08:00', lastAt: '08:00' }, who)],
    batches: [{
      processId: 'p1', mixerName: 'M', loadKg: load, rawUnloadedKg: unload, unloadedKg: unload, firstAt: '08:00',
      groupDeliveries: [Object.assign({ rawKg: unload, effKg: unload, plannedKg: 5000, time: '08:00' }, who)]
    }]
  };
}
const row = (group, extra) => Object.assign({ date: DATE, group, heads: 100, fed: 1000, dm: 50, ref: 0, milk: 35 }, extra);
const fixed = (rows, day, st) => T.intakeFixed(rows, [day], st, [], TODAY);
const names = (day) => [day.groups.map((g) => g.g), day.batches.map((b) => b.grps.map((g) => g.g))];
// Сводка, сохранённая прежней сборкой: имя как в Kepler.
function oldDay(kn, st, gid) {
  const day = T.buildKeplerDayData(unloads(kn, gid), st, []);
  day.groups.forEach((g) => { g.g = g.kn; });
  day.batches.forEach((b) => b.grps.forEach((g) => { g.g = g.kn; }));
  return day;
}

for (const [local, kn] of PAIRS) {
  test('новая и прежняя сводка без привязки: ' + local + ' ← ' + kn, () => {
    const st = settings([local]);
    const fresh = T.buildKeplerDayData(unloads(kn), st, []);
    assert.deepStrictEqual(names(fresh), [[local], [[local]]]);
    const noKn = oldDay(kn, st);
    noKn.batches[0].grps.forEach((g) => { delete g.kn; });
    for (const day of [fresh, oldDay(kn, st), noKn]) {
      const c = fixed([row(local)], day, st)[0];
      assert.strictEqual(c.fix.kind, 'load');
      assert.strictEqual(c.fix.kg, 5000);
      assert.strictEqual(c.dmi, 25);
      assert.strictEqual(c.fe, 1.4);
    }
  });
}

test('привязка по id главнее имени; отключённые и склады не подключаются', () => {
  const [local, kn] = PAIRS[0];
  const groups = [local, 'Другая'];
  const built = (rules, name = kn) => T.buildKeplerDayData(unloads(name), settings(groups, rules), []);

  const mapped = { 7: { name: kn, localGroup: 'Другая', enabled: true } };
  assert.deepStrictEqual(names(built(mapped)), [['Другая'], [['Другая']]]);
  const calcs = fixed([row(local), row('Другая')], oldDay(kn, settings(groups)), settings(groups, mapped));
  assert.strictEqual(calcs[0].fix, null);
  assert.strictEqual(calcs[1].fix.kg, 5000);

  const off = { 7: { name: kn, localGroup: local, enabled: false } };
  assert.strictEqual(fixed([row(local)], built({}), settings(groups, off))[0].fix, null);

  // Правило без выбранной группы: имя распознаётся так же, как при заполнении ведомости.
  assert.deepStrictEqual(names(built({ 7: { name: kn, localGroup: '', enabled: true } })), [[local], [[local]]]);

  // Склад без правила не становится группой, даже если слова совпали бы.
  const store = T.buildKeplerDayData(unloads('гр 6 склад'), settings(['склад гр 6']), []);
  assert.strictEqual(store.groups.length, 0);
  assert.strictEqual(fixed([row('склад гр 6')], store, settings(['склад гр 6']))[0].fix, null);
});

test('имя, разрешённое при прежней сборке, не переназначается после снятия привязки', () => {
  const [local, kn] = PAIRS[0];
  const groups = [local, 'Другая'];
  const day = T.buildKeplerDayData(unloads(kn), settings(groups, { 7: { name: kn, localGroup: 'Другая' } }), []);
  const calcs = fixed([row(local), row('Другая')], day, settings(groups));
  assert.strictEqual(calcs[0].fix, null);
  assert.strictEqual(calcs[1].fix.kg, 5000);
});

test('неоднозначное имя: группы не связываются, FE кандидатов не подтверждён до ручного веса', () => {
  const groups = ['ВР гр 6', 'гр ВР 6', 'ВР гр 7'];
  const st = settings(groups);
  const day = T.buildKeplerDayData(unloads('гр 6 ВР'), st, []);
  assert.deepStrictEqual(names(day), [['гр 6 ВР'], [['гр 6 ВР']]]);
  const calcs = fixed(groups.map((g) => row(g, { fed: 5000 })), day, st);
  for (const c of calcs.slice(0, 2)) {
    assert.strictEqual(c.fix, null);
    assert.strictEqual(c.fe, undefined);
    assert.match(c.feFeedReason, /неоднозначная/);
  }
  assert.strictEqual(calcs[2].fe, 1.4);
  assert.strictEqual(fixed([row(groups[0], { fed: 5000, fedManual: true })], day, st)[0].fe, 1.4);
  // Явная привязка снимает неоднозначность и у уже сохранённого дня.
  const bound = settings(groups, { 7: { name: 'гр 6 ВР', localGroup: 'гр ВР 6' } });
  const after = fixed(groups.map((g) => row(g)), day, bound);
  assert.strictEqual(after[1].fe, 1.4);
  assert.strictEqual(after[0].feFeedReason, '');
});

test('предупреждения unknown, part, incomplete и ручной вес работают по распознанному имени', () => {
  const [local, kn] = PAIRS[1];
  const st = settings([local]);

  const unknown = fixed([row(local)], T.buildKeplerDayData(unloads(kn, '7', 30000), st, []), st)[0];
  assert.strictEqual(unknown.fix.kind, 'unknown');
  assert.strictEqual(unknown.fe, undefined);

  const manual = fixed([row(local, { fed: 4800, fedManual: true })], oldDay(kn, st), st)[0];
  assert.strictEqual(manual.fix.kind, 'manual');
  assert.strictEqual(manual.fix.kg, 4800);
  assert.strictEqual(manual.fe, 35 / 24);

  const scheduled = Object.assign(settings([local]), { feedingSchedule: { [local]: ['08:00', '16:00'] } });
  const part = T.intakeFixed([row(local)], [oldDay(kn, scheduled)], scheduled, [], DATE)[0];
  assert.strictEqual(part.fix.kind, 'part');
  assert.strictEqual(part.fe, undefined);

  const broken = Object.assign(oldDay(kn, st), { incomplete: true });
  const c = fixed([row(local)], broken, st)[0];
  assert.strictEqual(c.fe, undefined);
  assert.match(c.feFeedReason, /неполная/);
});

// ---------- надой из DairyPlan ----------
const bound = (kg, heads, extra) => Object.assign({
  date: DATE, group: 'Дойные', heads, fed: heads * 50, dm: 50, ref: 0, milk: T.milkDpValue(kg, heads),
  milkDp: { kg, heads }
}, extra);
const calc = (r) => T.intakeCalc(r, T.defaults());

test('итоги и FE берут исходные килограммы, а не округлённый надой', () => {
  for (const [kg, heads, perHead] of [[8000, 300, 26.67], [1500, 1001, 1.5], [150, 5, 30]]) {
    const c = calc(JSON.parse(JSON.stringify(bound(kg, heads)))); // как после перезагрузки
    assert.strictEqual(c.milk, perHead);
    assert.strictEqual(c.milkSource, 'manual');
    assert.deepStrictEqual(c.milkPair, [kg, heads]);
    assert.strictEqual(c.fePair[0], kg);
    assert.strictEqual(c.fe, kg / (25 * heads));
    assert.strictEqual(c.milkDpMismatch, undefined);
    assert.strictEqual(T.weightedIntakeStats([Object.assign(c, { row: bound(kg, heads) })]).milkWeighted, kg / heads);
  }
});

test('смена голов без пересчёта не превращает 150 кг в 180', () => {
  // Так выглядит и результат слияния: надой с одного компьютера, головы с другого.
  const moved = bound(150, 5, { heads: 6 });
  const c = calc(moved);
  assert.strictEqual(c.milkDpMismatch, true);
  assert.strictEqual(c.milkPair, null);
  assert.strictEqual(c.fePair, null);
  assert.strictEqual(c.fe, undefined);
  assert.strictEqual(c.feReason, 'coverage');
  const stats = T.weightedIntakeStats([Object.assign(c, { row: moved })]);
  assert.strictEqual(stats.milkWeighted, null);
  assert.strictEqual(stats.feWeighted, null);
  assert.deepStrictEqual(T.milkDpState(moved), { kg: 150, heads: 5, ok: false });
});

test('пересчёт на новое поголовье сохраняет килограммы', () => {
  const moved = bound(150, 5, { heads: 6 });
  const next = T.milkDpRebind(moved, 6);
  assert.deepStrictEqual(next, { milk: 25, milkDp: { kg: 150, heads: 6 } });
  assert.strictEqual(moved.milk, 30); // строка не меняется без подтверждения
  const c = calc(Object.assign({}, moved, next));
  assert.deepStrictEqual(c.milkPair, [150, 6]);
  assert.strictEqual(c.fe, 1.2); // 150 кг молока на 125 кг СВ
  for (const heads of [1, 0, null, 2.5]) assert.strictEqual(T.milkDpRebind(moved, heads), null);
  assert.strictEqual(T.milkDpRebind(bound(150, 5, { milk: 28 }), 6), null);
  assert.strictEqual(T.milkDpRebind(bound(150, 5, { milk: null }), 6), null);
});

test('ручной ввод и прежние записи без привязки считаются как раньше', () => {
  const old = bound(150, 5, { heads: 6 });
  delete old.milkDp;
  assert.strictEqual(T.milkDpState(old), null);
  assert.deepStrictEqual(calc(old).milkPair, [180, 6]);
  assert.strictEqual(T.milkDpRebind(old, 7), null);

  const replaced = bound(150, 5, { milk: 28 }); // привязку забыли снять
  assert.strictEqual(calc(replaced).milkPair, null);
  const cleared = bound(150, 5, { milk: null });
  assert.strictEqual(calc(cleared).milkDpMismatch, undefined);
  assert.strictEqual(calc(cleared).milk, undefined);
});

test('привязка переживает расчёт с поправкой раздачи Kepler', () => {
  const [local, kn] = PAIRS[0];
  const st = settings([local]);
  const c = fixed([row(local, { heads: 300, milk: 26.67, milkDp: { kg: 8000, heads: 300 } })], oldDay(kn, st), st)[0];
  assert.strictEqual(c.fix.kg, 5000);
  assert.deepStrictEqual(c.milkPair, [8000, 300]);
  assert.strictEqual(c.fe, 8000 / 2500);
});
