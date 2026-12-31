'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const T = require('../static/core.js');
const createModel = require('../static/dairyplan.js');

const source = fs.readFileSync(require.resolve('../static/views-dairyplan.js'), 'utf8');
const date = '2030-01-17';

async function showTransfer(deliveryReason, message) {
  const snapshot = { config: {}, mode: 'shadow', dbId: 'demo', epoch: '1' };
  const note = { reason: 'delivery_incomplete', deliveryReason, message };
  const milkTransfer = { ...snapshot, ...note, date, status: 'review', rows: [], totalKg: null,
    totals: [{ ...note, kg: 150 }], review: [{ ...note, group: 'Дойные', kg: 150 }] };
  const store = { state: { user: 'Оператор' }, sync: async () => {} };
  const { milkPlan } = createModel(store, T);
  const content = {};
  const dialog = {
    classList: { add() {} }, setAttribute() {}, addEventListener() {},
    showModal() { this.open = true; },
  };
  const document = {
    addEventListener() {}, createElement: () => dialog, getElementById: () => null,
    body: { appendChild() {} },
  };
  const window = {
    TMR: T, Store: store, location: { hash: '#/intake/sheet' }, addEventListener() {},
    Views: { _: { onReset() {} } },
    DairyPlan: { milkPlan, current: () => snapshot, history: async () => ({ milkTransfer }) },
    UI: {
      esc: String,
      $(selector) {
        if (selector === '.dp-history') return content;
        if (selector === 'h2' || selector === '[data-dp-close]') return {};
        return null;
      },
    },
  };
  vm.runInNewContext(source, { window, document });
  window.Views.dairyplan.loadMilk({ date, read: () => ({ rows: [{ group: 'Дойные', heads: 5 }] }),
    apply: () => assert.fail('Заблокированный перенос не должен менять ведомость') });
  await new Promise(setImmediate);
  return content.innerHTML;
}

const messages = {
  delivery_in_progress: 'Идёт обмен с DairyPlan. Дождитесь его окончания и откройте окно переноса снова.',
  delivery_incomplete: 'Последний обмен с DairyPlan завершился не полностью. Запустите обмен ещё раз. ' +
    'Если все данные уже дошли, повторный обмен снимет эту блокировку.',
  sequence_gap: 'В номерах событий есть пропуск. Часть событий ещё не подтверждена.',
};

for (const [code, message] of Object.entries(messages)) {
  test(`Окно переноса показывает подсказку ${code} в сводке и деталях`, async () => {
    const html = await showTransfer(code, message);
    assert.ok(html.includes(`data-dp-read-message>${message}</p>`));
    assert.ok(html.includes('data-dp-read-totals'));
    assert.ok(html.includes('data-dp-read-review'));
    assert.equal(html.split(message).length - 1, 3);
    assert.doesNotMatch(html, /Перенести в ведомость<\/button>/);
  });
}
