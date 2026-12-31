'use strict';

// Синтетический UI: отставший календарь агента второго ПК и вторая сторона архивного спора.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const T = require('../static/core.js');
const createModel = require('../static/dairyplan.js');
const viewSource = fs.readFileSync(require.resolve('../static/views-dairyplan.js'), 'utf8');

const DAY = '2030-01-17';
const NEXT = '2030-01-18';
const NOW = Date.parse(DAY + 'T07:04:00Z');
const IDENTITY = { ok: true, dbId: 'demo', epoch: '1', rev: 5 };
const CONFIG = {
  sourceId: 'src1', sourceEpoch: 'ep1', streamId: 'st1', scope: 'hall', version: 1,
  from: DAY, offset: '+00:00', dayStart: '04:00', schedule: 1, staleSeconds: 300,
  graceMinutes: 30, toleranceG: 0, allowZero: false,
  slots: [{ id: 'night', start: '23:00', end: '02:00' }],
  mappings: [{ group: 1, groupId: 'g1', name: 'A' }],
};

function harness() {
  let daysReply, historyReply, dialogHtml = '';
  const store = {
    state: { ...IDENTITY, user: 'Оператор', outbox: [], info: { ...IDENTITY, pilotReceiver: false, dairyplanQuick: true } },
    invalidateDairyPlan() {},
    list() { return []; },
    settings() { return { groups: ['A'] }; },
    getRec() { return null; },
    async api(url) { return url.startsWith('/api/dairyplan/history') ? historyReply : daysReply; },
  };
  const model = createModel(store, T, { now: () => NOW, setTimeout() {}, clearTimeout() {} });
  const content = { innerHTML: '' };
  const box = { html: '', replaceChildren(node) { this.html = node.innerHTML; } };
  let action = null;
  const stub = () => ({ onclick: null, onchange: null, value: '', innerHTML: '', appendChild() {}, elements: { allowZero: {} } });
  const document = {
    addEventListener() {},
    getElementById() { return null; },
    body: { appendChild(el) { dialogHtml = el.innerHTML; } },
    createElement() {
      return { innerHTML: '', get content() { return this; }, setAttribute() {}, addEventListener() {}, appendChild() {}, showModal() {}, close() {} };
    },
  };
  const window = {
    addEventListener() {},
    location: { protocol: 'http:', hostname: 'localhost', hash: '#/settings/integrations' },
    Store: store, TMR: T, DairyPlan: model, Views: { _: { onReset() {} } },
    UI: {
      esc: String, uid: () => 'uid1', todayIso: () => DAY,
      $(selector, node) {
        if (selector === '.dp-history') return content;
        if (node === box) return null;
        return stub();
      },
      $$(selector) { return selector === '[data-dp-action]' && action ? [action] : []; },
    },
  };
  vm.runInNewContext(viewSource, { window, document });

  async function load(changes) {
    daysReply = {
      ...IDENTITY, config: CONFIG, configs: [CONFIG], days: [], ttlSeconds: 60, manualRun: null,
      quickProfile: true, mode: 'shadow', canManage: true, needsReview: false, paused: false,
      lastSeen: new Date(NOW).toISOString(), observedThrough: null, historyUnavailable: true,
      localAgent: false, fresh: false, contactFresh: true, allowLive: false, highSeq: 0, contiguousSeq: 0,
      agentCalendar: null, ...changes,
    };
    model.use(DAY, DAY);
    await model.refresh();
  }
  function click(name, extra = {}) {
    action = { dataset: { dpAction: name, dpDate: '', dpKey: '', ...extra } };
    window.Views.dairyplan.settings(box);
    action.onclick();
  }
  return {
    async settings(changes) { await load(changes); window.Views.dairyplan.settings(box); return box.html; },
    async sheet(changes) { await load(changes); window.Views.dairyplan.sheet(box, DAY); return box.html; },
    async config(changes) { await load(changes); click('config'); return dialogHtml; },
    async archive(reply) {
      await load({});
      historyReply = { ...IDENTITY, ...reply };
      click('archive', { dpDate: reply.date });
      await new Promise(resolve => setImmediate(resolve));
      return content.innerHTML;
    },
  };
}

test('V10 UI: причина обновления профиля видна в настройках и ведомости только по факту', async () => {
  const ui = harness();
  for (const view of ['settings', 'sheet']) {
    const clean = await ui[view]({});
    assert.doesNotMatch(clean, /data-dp-agent-calendar/);
    const required = await ui[view]({ agentCalendar: { state: 'required', agentVersion: 1, version: 2, from: DAY } });
    assert.match(required, /data-dp-agent-calendar/);
    assert.match(required, /Обновите профиль агента: с 17\.01\.2030/);
    assert.match(required, /агент — на версии 1/);
    const upcoming = await ui[view]({ agentCalendar: { state: 'upcoming', agentVersion: 1, version: 2, from: NEXT } });
    assert.match(upcoming, /До 18\.01\.2030 обновите профиль агента/);
    const mismatch = await ui[view]({ agentCalendar: { state: 'mismatch', agentVersion: 3, version: 2, from: null } });
    assert.match(mismatch, /не совпадает с календарём приёмника/);
  }
});

test('V10 UI: форма нового периода напоминает про агента на другом компьютере, но не про встроенного', async () => {
  const ui = harness();
  assert.match(await ui.config({ localAgent: false }), /data-dp-config-agent-note/);
  assert.doesNotMatch(await ui.config({ localAgent: true }), /data-dp-config-agent-note/);
});

test('V16 UI: вторая сторона спора из соседней даты показана и не входит в итог', async () => {
  const row = {
    seq: 1, date: DAY, schedule: 1, session: 2, total: '500', unit: 'kg', kg: 500,
    start: DAY + 'T23:59:00+00:00', end: NEXT + 'T00:40:00+00:00', checked: NEXT + 'T00:45:00+00:00',
    status: 'disputed', issues: ['conflicting_interval'],
    conflictsWith: [{
      date: NEXT, start: NEXT + 'T00:00:00+00:00', end: NEXT + 'T00:40:00+00:00', endClock: null,
      checked: NEXT + 'T00:46:00+00:00', kg: 505,
    }],
  };
  const html = await harness().archive({
    date: DAY, sessions: [row], totalKg: null, deliveryIncomplete: false, deliveryIssues: [],
    highSeq: 2, contiguousSeq: 2, groups: null,
  });
  assert.match(html, /data-dp-archive-other/);
  assert.match(html, /сводка за 18\.01\.2030/);
  assert.match(html, /505 кг/);
  assert.match(html, /Итог MSes недоступен/);
  assert.doesNotMatch(html, /1\s*005/);
});
