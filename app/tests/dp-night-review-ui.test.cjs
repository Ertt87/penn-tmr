'use strict';

// Настройки и диалог архива с синтетическими ответами /days и /history, без сети.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const T = require('../static/core.js');
const createModel = require('../static/dairyplan.js');
const view = fs.readFileSync(require.resolve('../static/views-dairyplan.js'), 'utf8');
const first = '2030-01-17', next = '2030-01-18';
const identity = { ok: true, dbId: 'demo', epoch: '1', rev: 5 };
const config = { from: first, offset: '+07:00', dayStart: '04:00', staleSeconds: 300 };

function screen() {
  let days, history, now;
  const store = {
    state: { ...identity, user: 'Оператор', outbox: [] }, invalidateDairyPlan() {},
    async api(url, body, timeout, headers, onResponse) {
      if (url.startsWith('/api/dairyplan/days')) {
        if (onResponse) onResponse({ get: () => new Date(now).toUTCString() });
        return days;
      }
      assert.equal(url, '/api/dairyplan/history?date=' + history.date);
      return history;
    }
  };
  const model = createModel(store, T, { now: () => now, setTimeout() {}, clearTimeout() {} });
  const archive = { dataset: { dpAction: 'archive' } }, content = {}, hint = {};
  const box = { replaceChildren(node) { this.html = node.innerHTML; } };
  const run = { closest: () => run, setAttribute() {} };
  const document = {
    addEventListener() {}, getElementById() {}, body: { appendChild() {} },
    createElement() {
      return { get content() { return this; }, setAttribute() {}, addEventListener() {}, showModal() {} };
    }
  };
  const UI = {
    esc: String,
    $(selector, node) {
      if (selector === '[data-dp-run]' && node === box) return run;
      if (selector === '[data-dp-run-hint]' && node === run) return hint;
      if (node === run || selector === 'h2' || selector === '[data-dp-close]') return {};
      if (selector === '.dp-history') return content;
    },
    $$: selector => selector === '[data-dp-action]' ? [archive] : []
  };
  const window = { addEventListener() {}, location: {}, Store: store, TMR: T, DairyPlan: model,
    Views: { _: { onReset() {} } }, UI };
  vm.runInNewContext(view, { window, document });
  return {
    async render(changes = {}, seconds = 0) {
      now = Date.parse(first + 'T00:00:00Z') + seconds * 1000;
      days = { ...identity, config, days: [], ttlSeconds: 60, manualRun: null, quickProfile: true,
        mode: 'shadow', canManage: true, needsReview: false, paused: false, lastSeen: new Date(now).toISOString(),
        historyUnavailable: true, fresh: false, allowLive: false, ...changes };
      await model.refresh();
      window.Views.dairyplan.settings(box);
      assert.match(box.html, /ручные надои/);
      assert.doesNotMatch(box.html, /data-dp-action="live"/);
      return { html: box.html, hint: hint.textContent, contact: model.contactState() };
    },
    async archive(reply) {
      history = { ...identity, ...reply };
      archive.dataset.dpDate = history.date;
      content.innerHTML = '';
      archive.onclick();
      await new Promise(resolve => setImmediate(resolve));
      return content.innerHTML.replace(/<[^>]+>/g, ' ');
    }
  };
}

test('R25. Возврат сигнала не отменяет сверку, одно ограничение Combined её не требует', async () => {
  const ui = screen(), action = /data-dp-action="reconcile"/;
  const review = { needsReview: true, reviewReason: 'stale', reason: 'stale' };
  assert.doesNotMatch((await ui.render()).html, action);
  assert.doesNotMatch((await ui.render({ reason: 'unverified_history' })).html, action);
  const lost = await ui.render({ ...review, lastSeen: first + 'T00:00:00Z' }, 301);
  assert.equal(lost.contact, 'stale');
  assert.match(lost.html, action);
  const back = await ui.render(review, 304);
  assert.equal(back.contact, 'recent');
  assert.match(back.html, action);
  assert.match(back.html, /Актуальность рабочего журнала не подтверждена/);
  assert.match(back.hint, /перерыва.*Сверить с архивом/);
  assert.doesNotMatch((await ui.render({ ...review, canManage: false }, 304)).html, action);
  assert.doesNotMatch((await ui.render({ rev: 6 }, 307)).html, action);
  assert.match((await ui.render({ rev: 7, paused: true, reason: 'restore' }, 310)).html, action);
});

test('R14. Дата группы, переход суток и итог MSes на двух соседних датах', async () => {
  const ui = screen();
  await ui.render();
  const session = { date: first, schedule: 1, session: 1, total: '100', unit: 'kg', kg: 100,
    start: first + 'T23:30:00+07:00', end: next + 'T00:40:00+07:00', checked: next + 'T00:55:00+07:00' };
  const group = { date: next, group: 1, count: 5, mass: '100', unit: 'kg', kg: 100,
    first: first + 'T23:35:00+07:00', last: next + 'T00:35:00+07:00' };
  const window = { start: session.start, end: session.end, checked: session.checked, rows: [group],
    sessionKg: 100, totalKg: 100, observation: 'mass_matches' };
  const html = await ui.archive({ date: first, totalKg: 100, sessions: [session],
    groups: { date: first, windows: [window], unmatched: [] } });
  assert.match(html, /Итог MSes.*17\.01\.2030 · 100 кг/);
  assert.equal(html.split('17.01.2030 23:30:00 – 18.01.2030 00:40:00').length - 1, 2);
  assert.match(html, /Группа № 1 .*GroupLastDate · 18\.01\.2030 · 17\.01\.2030 23:35:00 – 18\.01\.2030 00:35:00/);
  const morning = { ...session, date: next, start: next + 'T06:05:00+07:00', end: next + 'T06:40:00+07:00',
    checked: next + 'T06:55:00+07:00', total: '110', kg: 110 };
  const second = await ui.archive({ date: next, totalKg: 110, sessions: [morning], groups: null });
  assert.match(second, /Итог MSes.*18\.01\.2030 · 110 кг/);
  assert.doesNotMatch(second, /100 кг|отсутствуют строки|Группа №/);
  const separate = await ui.archive({ date: '2030-01-15', totalKg: null, sessions: [], groups: null,
    latestGroups: { date: next, windows: [], unmatched: [{ ...group, first: null, reason: 'group_time_unknown' }] } });
  assert.match(separate, /Последние доступные группы · 18\.01\.2030.*GroupLastDate · 18\.01\.2030 · — – 18\.01\.2030 00:35:00/);
  assert.doesNotMatch(separate, /Итог MSes/);
  const ambiguous = await ui.archive({ date: next, sessions: [], totalKg: null,
    groups: { date: next, windows: [], unmatched: [{ ...group, reason: 'group_time_ambiguous' }] } });
  assert.match(ambiguous, /GroupLastDate · 18\.01\.2030.*нескольким сеансам MSes/);
  assert.doesNotMatch(ambiguous, /того же дня|кг по группам/);
  const midnight = await ui.archive({ date: first, totalKg: 100, groups: null,
    sessions: [{ ...session, end: next + 'T00:00:00+07:00', endClock: '24:00' }] });
  assert.match(midnight, /17\.01\.2030 23:30:00 – 18\.01\.2030 00:00:00 \(в отчёте 24:00\)/);
});
