'use strict';
/* Предпросмотр строки ведомости передаёт в T.intakeFixed только записи её группы. */
const assert = require('node:assert/strict');
const test = require('node:test');
const T = require('../static/core.js');

const A = 'Дойные 1', B = 'Дойные 2', C = 'Новотельные';
const today = '2030-01-20';
const iso = (n) => '2030-01-' + String(n).padStart(2, '0');

// Три группы за 20 суток: общий замес А и Б, перевод коров между ними, сбои весов, неполные дни и события.
function farm() {
  const cfg = T.defaults();
  cfg.groups = [A, B, C];
  cfg.groupTypes = { [A]: 'lact', [B]: 'lact', [C]: 'fresh' };
  cfg.feedingSchedule = { [C]: ['07:00', '15:00'] };

  const rows = [], days = [];
  for (let n = 1; n <= 20; n++) {
    const heads = { [A]: n < 10 ? 100 : 70, [B]: n < 10 ? 80 : 110, [C]: 40 };
    const plan = (g) => heads[g] * 18;
    const batch = (pid, at, groups, change = {}) => {
      const grps = groups.map((g) => ({ g, rawKg: plan(g) + n % 3 * 10, effKg: plan(g) + n % 3 * 10, planKg: plan(g), t: at }));
      const sum = grps.reduce((s, x) => s + x.effKg, 0);
      const share = change.share || 1;
      grps.forEach((x) => { x.effKg = Math.round(x.effKg * share); });
      return { pid: pid + n, mx: 'М1', t1: at, loadKg: change.loadKg || sum, unlKg: Math.round(sum * share), grps };
    };
    const batches = [batch('ab1-', '07:00', [A, B]), batch('c1-', '07:10', [C], n === 7 ? { share: 0.75 } : {})];
    if (n !== 13 && n !== 20) {
      batches.push(batch('ab2-', '15:00', n === 12 ? [B] : [A, B], n === 6 ? { share: 0.4 } : {}));
      batches.push(batch('c2-', '15:10', [C], n === 9 ? { loadKg: 30000 } : {}));
    }
    days.push({ date: iso(n), groups: [], batches, incomplete: n === 8 });

    for (const g of [A, B, C]) {
      if (g === C && n === 5) continue;
      const row = { date: iso(n), group: g, heads: heads[g], fed: plan(g) * 2 + n % 3 * 20, dm: 50,
        ref: 60 + n % 4 * 25, milk: 24 + n % 5 };
      // В неполный день и в день сбоя весов в ведомости стоит то же, что в Kepler: без ручной правки.
      if (n === 13 || n === 20) row.fed = plan(g) + n % 3 * 10;
      if (g === B && n === 6) row.fed = plan(g) + Math.round(plan(g) * 0.4);
      if (g === A && n === 6) row.fedManual = true;
      if (g === C && n === 11) row.headsRange = [36, 44];
      rows.push(row);
    }
  }
  const events = [
    { date: iso(14), eventType: 'regroup', title: 'Перегруппировка', groups: [B] },
    { date: iso(16), eventType: 'regroup', title: 'Перевески по всей ферме' }
  ];
  return { cfg, rows, days, events };
}

test('результат строки по всей серии равен результату по записям одной её группы', () => {
  const { cfg, rows, days, events } = farm();
  const moved = new Set(), fixes = new Set();
  const previews = rows.concat([A, B, C].map((group) => ({ date: iso(21), group, heads: 90, fed: 3000, dm: 50, ref: 90 })));
  let compared = 0;
  for (const source of previews) {
    const rest = rows.filter((r) => !(r.date === source.date && r.group === source.group));
    for (const change of [{}, { fed: source.fed + 137.5 }, { heads: source.heads - 15 }, { fedManual: true }]) {
      const row = { ...source, ...change };
      const whole = T.intakeFixed(rest.concat([row]), days, cfg, events, today);
      const own = T.intakeFixed(rest.filter((r) => r.group === row.group).concat([row]), days, cfg, events, today);
      assert.deepStrictEqual(own[own.length - 1], whole[whole.length - 1], row.date + ' ' + row.group + ' ' + JSON.stringify(change));
      const last = whole[whole.length - 1];
      moved.add(last.moved);
      fixes.add(last.fix ? last.fix.kind : '');
      compared++;
    }
  }
  assert.equal(compared, previews.length * 4);
  // Данные действительно проходят по всем веткам: переводы и сбои весов.
  for (const how of ['prev', 'range', 'event']) assert.ok(moved.has(how), 'нет перевода ' + how);
  for (const kind of ['load', 'manual', 'unknown', 'part']) assert.ok(fixes.has(kind), 'нет случая ' + kind + ': ' + [...fixes]);
});
