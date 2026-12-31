'use strict';

// Синтетическая проверка UI DairyPlan 2.3.15 (V13, V16, V17, V24 и объяснение отсутствия кг).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const T = require('../static/core.js');
const createModel = require('../static/dairyplan.js');
const viewSource = fs.readFileSync(require.resolve('../static/views-dairyplan.js'), 'utf8');

const DAY = '2030-01-17';
const IDENTITY = { ok: true, dbId: 'demo', epoch: '1', rev: 5 };
const CONFIG = {
  sourceId: 'src1', sourceEpoch: 'ep1', streamId: 'st1', scope: 'hall', version: 1,
  from: DAY, offset: '+00:00', dayStart: '00:00', schedule: 1, staleSeconds: 300,
  graceMinutes: 30, toleranceG: 0, allowZero: false,
  slots: [{ id: 'am', start: '06:00', end: '07:00' }],
  mappings: [{ group: 1, groupId: 'g1', name: 'A' }],
};

function harness(options = {}) {
  let daysReply, historyReply, now = Date.parse(DAY + 'T07:04:00Z');
  let includeDateHeader = options.includeDateHeader !== false;
  let lastDialogHtml = '';
  const recs = options.recs || [];
  const store = {
    state: { ...IDENTITY, user: 'Оператор', outbox: [], info: { ...IDENTITY, pilotReceiver: false, dairyplanQuick: true } },
    invalidateDairyPlan() {},
    list(kind) { return kind === 'intake' ? recs : []; },
    settings() { return { groups: ['A'] }; },
    getRec(id) { return recs.find(r => r.id === id) || null; },
    async api(url, body, timeout, headers, onResponse) {
      if (url.startsWith('/api/dairyplan/days')) {
        if (onResponse) onResponse({ get: name => (includeDateHeader && name === 'Date' ? new Date(now).toUTCString() : null) });
        return daysReply;
      }
      if (url.startsWith('/api/dairyplan/history')) return historyReply;
      throw new Error('Unexpected API call: ' + url);
    },
  };
  const model = createModel(store, T, { now: () => now, setTimeout() {}, clearTimeout() {} });
  const content = { innerHTML: '' };
  const hint = { textContent: '' };
  const actionButtons = {};
  const run = { closest: () => run, setAttribute() {} };
  const box = {
    html: '',
    replaceChildren(node) { this.html = node.innerHTML; },
  };
  const document = {
    addEventListener() {},
    getElementById() { return null; },
    body: { appendChild(el) { lastDialogHtml = el.innerHTML || ''; } },
    createElement(tag) {
      const node = {
        tagName: tag.toUpperCase(),
        innerHTML: '',
        elements: { allowZero: { checked: false } },
        get content() { return this; },
        setAttribute() {},
        addEventListener() {},
        appendChild() {},
        showModal() {},
        close() {},
      };
      return node;
    },
  };
  const UI = {
    esc: String,
    uid: () => 'uid1',
    todayIso: () => DAY,
    $(selector, node) {
      if (selector === '[data-dp-run]' && node === box) return run;
      if (selector === '[data-dp-run-hint]' && node === run) return hint;
      if (selector === '.dp-history') return content;
      if (selector === 'form') return { elements: { allowZero: { checked: false } }, onsubmit: null };
      if (selector === '[data-dp-slots]' || selector === '[data-dp-maps]') return { appendChild() {} };
      if (node === run || selector === 'h2' || selector === '[data-dp-close]' ||
          selector === '[data-dp-error]' || selector === '[type="submit"]' ||
          selector === '[data-dp-confirming]' || selector === '[data-dp-add-slot]' ||
          selector === '[data-dp-add-map]' || selector === '[data-dp-remove]' ||
          selector === '[name="localGroup"]' || selector === '[name="oldGroup"]') {
        return { onclick: null, onchange: null, value: '', innerHTML: '' };
      }
      return null;
    },
    $$(selector) {
      if (selector === '[data-dp-action]') return Object.values(actionButtons);
      return [];
    },
  };
  const window = {
    addEventListener() {},
    location: { protocol: 'http:', hostname: 'localhost', hash: '#/settings/integrations' },
    Store: store,
    TMR: T,
    DairyPlan: model,
    Views: { _: { onReset() {} } },
    UI,
  };
  vm.runInNewContext(viewSource, { window, document });

  function buttonFor(action, extra = {}) {
    const key = action + ':' + (extra.dpDate || '') + ':' + (extra.dpKey || '');
    const btn = { dataset: { dpAction: action, ...extra } };
    actionButtons[key] = btn;
    return btn;
  }

  return {
    model,
    buttonFor,
    get dialogHtml() { return lastDialogHtml; },
    async render(changes = {}, opts = {}) {
      if (opts.includeDateHeader !== undefined) includeDateHeader = opts.includeDateHeader;
      if (opts.seconds !== undefined) now = Date.parse(DAY + 'T07:04:00Z') + opts.seconds * 1000;
      daysReply = {
        ...IDENTITY, config: CONFIG, configs: [CONFIG], days: [], ttlSeconds: 60, manualRun: null,
        quickProfile: true, mode: 'shadow', canManage: true, needsReview: false, paused: false,
        lastSeen: new Date(now).toISOString(), observedThrough: null,
        historyUnavailable: true, localAgent: false, fresh: false, contactFresh: true, allowLive: false,
        highSeq: 0, contiguousSeq: 0, ...changes,
      };
      await model.refresh();
      window.Views.dairyplan.settings(box);
      return { html: box.html, hint: hint.textContent, contact: model.contactState() };
    },
    async renderSheet(changes = {}, date = DAY) {
      daysReply = {
        ...IDENTITY, config: CONFIG, configs: [CONFIG], days: [], ttlSeconds: 60, manualRun: null,
        quickProfile: true, mode: 'shadow', canManage: true, needsReview: false, paused: false,
        lastSeen: new Date(now).toISOString(), observedThrough: null,
        historyUnavailable: true, localAgent: false, fresh: false, contactFresh: true, allowLive: false,
        highSeq: 0, contiguousSeq: 0, ...changes,
      };
      model.use(date, date);
      await model.refresh();
      window.Views.dairyplan.sheet(box, date);
      return { html: box.html, hint: hint.textContent };
    },
    async openArchive(reply) {
      historyReply = { ...IDENTITY, ...reply };
      const btn = buttonFor('archive', { dpDate: reply.date, dpKey: '' });
      window.Views.dairyplan.settings(box);
      content.innerHTML = '';
      btn.onclick();
      await new Promise(resolve => setImmediate(resolve));
      return content.innerHTML;
    },
    openAction(action, extra = {}, useSheet = false) {
      const btn = buttonFor(action, extra);
      if (useSheet) window.Views.dairyplan.sheet(box, extra.dpDate || DAY);
      else window.Views.dairyplan.settings(box);
      lastDialogHtml = '';
      btn.onclick();
      return lastDialogHtml;
    },
  };
}

test('V13 UI: удалённый пассивный Combined разделяет связь и проверку, не подменяет удалённую сверку локальной', async () => {
  const ui = harness({ includeDateHeader: false });
  const ok = await ui.render({ localAgent: false, historyUnavailable: true, contactFresh: true, fresh: false, needsReview: false });
  assert.equal(ok.contact, 'recent');
  assert.match(ok.html, /На связи/);
  assert.match(ok.html, /Полнота не подтверждена/);
  assert.doesNotMatch(ok.html, /data-dp-action="reconcile"/);
  assert.doesNotMatch(ok.html, /data-dp-action="live"/);

  // При реальном разрыве связи открывается удалённая форма сверки (с archiveHash, не readonly local).
  const stale = await ui.render({ localAgent: false, historyUnavailable: true, contactFresh: true, fresh: false,
    needsReview: true, reason: 'stale', reviewReason: 'stale', highSeq: 2, contiguousSeq: 2 });
  assert.match(stale.html, /data-dp-action="reconcile"/);
  const remoteDialog = ui.openAction('reconcile');
  assert.match(remoteDialog, /name="archiveHash"/);
  assert.doesNotMatch(remoteDialog, /name="highSeq"[^>]*readonly/);

  // Локальный агент сохраняет локальную форму сверки (highSeq readonly, без archiveHash).
  await ui.render({ localAgent: true, historyUnavailable: true, needsReview: true, reason: 'stale', reviewReason: 'stale' });
  const localDialog = ui.openAction('reconcile');
  assert.doesNotMatch(localDialog, /name="archiveHash"/);
  assert.match(localDialog, /name="highSeq"[^>]*readonly/);
});

test('V16 UI: дубль интервала с другим Check и предупреждение о неполной доставке', async () => {
  const ui = harness();
  await ui.render();
  const s1 = {
    seq: 1, date: DAY, schedule: 1, session: 2, total: '500', unit: 'kg', kg: 500,
    start: DAY + 'T06:05:00+00:00', end: DAY + 'T06:40:00+00:00', checked: DAY + 'T06:55:00+00:00',
    status: 'disputed', issues: ['conflicting_interval'],
  };
  const s2 = { ...s1, seq: 2, total: '505', kg: 505, checked: DAY + 'T06:56:00+00:00' };
  const conflictHtml = await ui.openArchive({
    date: DAY, sessions: [s1, s2], totalKg: null,
    deliveryIncomplete: false, deliveryIssues: [], highSeq: 2, contiguousSeq: 2, groups: null,
  });
  assert.match(conflictHtml, /500 кг/);
  assert.match(conflictHtml, /505 кг/);
  assert.doesNotMatch(conflictHtml, /1\s*005/);
  assert.match(conflictHtml, /Повторная или пересекающаяся сводка того же интервала/);
  assert.match(conflictHtml, /Итог MSes недоступен: обнаружены повторные или пересекающиеся сводки/);

  // Неполная доставка архива показывает явное предупреждение о предварительном итоге.
  const partialHtml = await ui.openArchive({
    date: DAY,
    sessions: [{ ...s1, status: 'archive_only', issues: [] }],
    totalKg: 500,
    deliveryIncomplete: true,
    deliveryIssues: ['sequence_gap', 'delivery_in_progress'],
    highSeq: 5,
    contiguousSeq: 1,
    groups: null,
  });
  assert.match(partialHtml, /data-dp-archive-delivery/);
  assert.match(partialHtml, /Доставка архива не завершена/);
  assert.match(partialHtml, /по № 1 из 5/);
  assert.match(partialHtml, /предварительно — доставка не завершена/);
});

test('V17 UI: форма нового периода заранее объясняет сохранение off и защитный переход live -> shadow', async () => {
  const ui = harness();
  await ui.render({ mode: 'off' });
  const offDialog = ui.openAction('config');
  assert.match(offDialog, /data-dp-config-mode-note/);
  assert.match(offDialog, /оставит режим «Выключен»/);

  await ui.render({ mode: 'live', quickProfile: false, allowLive: true, historyUnavailable: false, fresh: true });
  const liveDialog = ui.openAction('config');
  assert.match(liveDialog, /перейдёт из рабочего режима в режим «Сверка»/);

  await ui.render({ mode: 'shadow' });
  const shadowDialog = ui.openAction('config');
  assert.match(shadowDialog, /сохранится режим «Сверка»/);
});

test('V24 UI и объяснение отсутствия кг: пояснение политики поголовья, причины сброса и причины пустых кг', async () => {
  const rec = { id: 'row-1', rev: 5, data: { date: DAY, group: 'A', heads: 50, fed: 1500, dm: 50, ref: 15, milk: 20 } };
  const ui = harness({ recs: [rec] });
  const dayRevised = {
    date: DAY, groupId: 'g1', group: 'A', groupBound: true, groupNum: 1, configVersion: 1,
    kg: null, accepted: 0, expected: 1, complete: false, heads: null, headsInvalidated: 'intake_revised',
    intakeId: 'row-1', intakeRev: 5, autoMilk: null, manualMilk: 20, milk: 20, source: 'manual',
    reason: 'incomplete',
    sessions: [{
      slot: 'am', status: 'disputed', reason: 'unverified', version: null, overdue: false, kg: null,
      candidates: [{ version: 2, msesSeq: 1, valid: false, reason: 'unverified', kg: null }],
    }],
  };
  const rendered = await ui.renderSheet({ days: [dayRevised] }, DAY);
  assert.match(rendered.html, /data-dp-no-kg/);
  assert.match(rendered.html, /Килограммы группе не начислены: нет принятой дойки/);
  assert.match(rendered.html, /Свежесть групповой выгрузки не подтверждена/);
  assert.match(rendered.html, /Версия 2 · не принята/);
  assert.match(rendered.html, /data-dp-heads-invalidated/);
  assert.match(rendered.html, /Значимые поля ведомости изменены после подтверждения поголовья/);
  assert.match(rendered.html, /ручной надой сохраняется/);

  // Диалог подтверждения поголовья заранее предупреждает, когда потребуется повторное подтверждение.
  const headsDialog = ui.openAction('heads', { dpDate: DAY, dpKey: 'g1' }, true);
  assert.match(headsDialog, /data-dp-heads-policy/);
  assert.match(headsDialog, /не переносится на другие записи/);
  assert.match(headsDialog, /чистой правке поля «Комментарий»/);
  assert.match(headsDialog, /не включает автоматическое начисление без полной проверки/);

  // Замена строки ведомости на другую объясняет отсутствие переноса.
  const replaced = await ui.renderSheet({ days: [{ ...dayRevised, headsInvalidated: 'intake_replaced' }] }, DAY);
  assert.match(replaced.html, /не переносится автоматически/);
});
