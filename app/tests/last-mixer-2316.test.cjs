'use strict';
/* «До → После» без выбранных групп: кого берём по миксеру события (последний миксер группы по дате). */

const assert = require('node:assert/strict');
const test = require('node:test');
const T = require('../static/core.js');

const day = n => '2026-11-' + String(n).padStart(2, '0');
const sift = (n, mixer) => ({ kind: 'TMR', group: 'A', date: day(n), mixer, samples: [{ type: 'fresh', point: 1, w: [30, 80, 56, 34] }] });
// Ведомости 1–10 ноября: до события (8-го) и после. mixers — { день: миксер }, в остальные дни миксер не записан.
const intakes = (mixers = {}) => Array.from({ length: 10 }, (_, i) =>
  ({ date: day(i + 1), group: 'A', heads: 100, fed: 4000, ref: 120, dm: 50, mixer: mixers[i + 1] || '' }));

// Попала ли группа A в сравнение по мере на миксере «2». Порядок просевов и ведомостей на ответ влиять не должен.
function compared(sessions, rows = intakes(), mixer = '2') {
  const cfg = T.defaults();
  cfg.groups = ['A'];
  cfg.groupTypes = { A: 'lact' };
  cfg.mixers = ['1', '2'];
  const events = [{ id: 'e', date: day(8), eventType: 'knives', title: 'Заменили ножи', mixer }];
  const seen = [];
  [sessions, sessions.slice().reverse()].forEach(s => [rows, rows.slice().reverse()].forEach(r => {
    const d = T.diagnoseFarm({ sessions: s, intakes: r, events }, cfg, { days: 14, today: day(11) });
    assert.equal(d.fixEffects.length, 1);
    seen.push(d.fixEffects[0].beforeDmi !== null);
  }));
  assert.deepEqual(seen, [seen[0], seen[0], seen[0], seen[0]], 'ответ зависит от порядка записей');
  return seen[0];
}

test('До → После: миксер группы — из самого позднего просева, а не из последнего в списке', () => {
  const sessions = [sift(2, '1'), sift(5, '2')];
  assert.equal(compared(sessions), true);
  assert.equal(compared(sessions, intakes(), '1'), false);
});

test('До → После: более поздняя ведомость главнее старого просева', () => {
  assert.equal(compared([sift(2, '2')], intakes({ 9: '1' })), false);
  assert.equal(compared([sift(2, '1')], intakes({ 9: '2' })), true);
});

test('До → После: несколько миксеров в записи или за один день', () => {
  assert.equal(compared([], intakes({ 9: '1, 2' })), true);
  assert.equal(compared([sift(5, '1, 2')]), true);
  assert.equal(compared([sift(5, '1'), sift(5, '2')]), true);
  assert.equal(compared([sift(9, '1')], intakes({ 9: '1, 2' })), true);
  assert.equal(compared([], intakes({ 9: '12' })), false, 'номер сравниваем целиком');
  assert.equal(compared([]), false, 'миксер нигде не записан');
});
