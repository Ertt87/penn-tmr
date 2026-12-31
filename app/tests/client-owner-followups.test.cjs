// Доделки после решений владельца 30.12.2026: нажатие на значок и совет в окне сверки архива.
// node --test app/tests/client-owner-followups.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Стенды берём из соседних тестов без запуска их сценариев.
function fixture(file, endMark, names) {
  const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
  const end = source.indexOf(endMark);
  assert.ok(end > 0, 'не найден конец стенда в ' + file);
  return new Function('require', '__dirname', source.slice(0, end) + '\nreturn { ' + names + ' };')(require, __dirname);
}
const client = fixture('client-owner-decisions.test.cjs', '/* ============ 1.',
  'openTab, settle, walk: (id) => ({ id, kind: "walk", data: { date: DAY, group: "Гр 1", chewing: 60, resting: 40 } }), BACKUP, plain');
const archiveUi = fixture('dp-status-2315-ui.test.cjs', "test('V13", 'harness, DAY');

/* ============ Нажатие на значок отправки ============ */

const NO_LINK = ' Сейчас нет связи с компьютером фермы.';
const OFFLINE_CLICK = 'Нет связи с компьютером фермы. Проверьте, что он включён и это устройство в его сети. ' +
  'Записи хранятся в устройстве и уйдут позже.';

// app.js поверх настоящего хранилища: экраны не нужны, проверяется только значок.
async function appTab() {
  const tab = await client.openTab();
  const win = tab.win;
  Object.assign(win, { addEventListener() {}, setInterval: () => 1, scrollTo() {}, innerWidth: 390 });
  Object.assign(win.document, { addEventListener() {}, body: { classList: { toggle() {} } } });
  win.UI = { $: () => null, $$: () => [], todayIso: () => '2026-12-30', hideChartTip() {} };
  win.Views = {
    viewWho() {}, flushEdit() {}, isDirty: () => false, resetEditState() {},
    dairyplan: { checkHistory() {}, holdLayout: () => false, cancelPress() {} }
  };
  win.DairyPlan = { start() {}, use() {}, synced() {}, resume() {} };
  tab.node('#view').focus = () => {};
  Object.assign(tab.node('#top-help'), { setAttribute() {}, removeAttribute() {} });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../static/app.js'), 'utf8'), win, { filename: 'app.js' });
  await tab.S.sync();
  await client.settle(tab.S);

  let calls = 0;
  const fetch = win.fetch;
  win.fetch = (url, opts) => { calls++; return fetch(url, opts); };
  tab.calls = () => calls;
  tab.click = async () => {
    const before = tab.toasts.length;
    tab.node('#sync').onclick();
    const now = tab.toasts.slice(before); // то, что видно сразу, до ответа сервера
    for (let i = 0; i < 10; i++) await client.settle(tab.S);
    return { now, all: tab.toasts.slice(before) };
  };
  return tab;
}

test('«Не закрывайте вкладку»: нажатие показывает пояснение и повторяет отправку', async () => {
  const tab = await appTab();
  tab.net.down = true;
  tab.ls.rejectWrites();
  tab.S.save(client.walk('a'));
  await client.settle(tab.S);
  await tab.S.sync();
  await client.settle(tab.S);
  assert.equal(tab.badge().text, 'Не закрывайте вкладку · 1');

  let calls = tab.calls();
  const offline = await tab.click();
  assert.deepEqual(offline.now, [client.BACKUP + NO_LINK]);
  assert.equal(offline.all[offline.all.length - 1], client.BACKUP + NO_LINK, 'ответ об отправке не вытесняет пояснение');
  assert.ok(tab.calls() > calls, 'отправка запущена');

  tab.net.down = false;
  calls = tab.calls();
  const online = await tab.click();
  assert.deepEqual(online.now, [client.BACKUP + NO_LINK]);
  assert.deepEqual(client.plain(tab.server.pushed).map((r) => r.id), ['a']);
  assert.equal(online.all[online.all.length - 1], 'Всё сохранено в общей базе');
});

test('«Не закрывайте вкладку» и ошибка сервера: в пояснении названа ошибка, а не отсутствие связи', async () => {
  const tab = await appTab();
  const handle = tab.server.handle;
  tab.server.handle = () => ({ ok: false, status: 500, text: async () => JSON.stringify({ error: 'сбой' }) });
  tab.ls.rejectWrites();
  tab.S.save(client.walk('a'));
  await client.settle(tab.S);
  await tab.S.sync();
  await client.settle(tab.S);
  const broken = await tab.click();
  assert.equal(broken.all[broken.all.length - 1], client.BACKUP + ' Компьютер фермы ответил ошибкой 500.');
  tab.server.handle = handle;
});

test('«Не закрывайте вкладку» при отклонённой записи: переход в настройки, пояснение и причина', async () => {
  const tab = await appTab();
  const handle = tab.server.handle;
  tab.server.handle = (url, opts) => (url.startsWith('/api/push')
    ? { ok: false, status: 400, text: async () => JSON.stringify({ error: 'Плохая запись' }) }
    : handle(url, opts));
  tab.S.save(client.walk('bad'));
  await client.settle(tab.S);
  await tab.S.sync();
  await client.settle(tab.S);
  assert.equal(tab.S.pushErrors().length, 1);
  tab.net.down = true;
  tab.ls.rejectWrites();
  tab.S.save(client.walk('b'));
  await client.settle(tab.S);
  await tab.S.sync();
  await client.settle(tab.S);
  assert.equal(tab.badge().text, 'Не закрывайте вкладку · 1');

  tab.win.location.hash = '#/';
  const click = await tab.click();
  assert.equal(tab.win.location.hash, '#/settings/data');
  assert.deepEqual(click.all, [client.BACKUP + NO_LINK + ' Отклонено сервером записей: 1. Причина: Плохая запись']);
});

test('обычное состояние: нажатие отвечает как раньше', async () => {
  const tab = await appTab();
  tab.net.down = true;
  tab.S.save(client.walk('a'));
  await client.settle(tab.S);
  const offline = await tab.click();
  assert.deepEqual(offline.now, []);
  assert.deepEqual(offline.all, [OFFLINE_CLICK]);

  tab.net.down = false;
  const online = await tab.click();
  assert.deepEqual(online.now, []);
  assert.deepEqual(online.all, ['Всё сохранено в общей базе']);
});

/* ============ Совет в окне сверки архива ============ */

const DAY = archiveUi.DAY;
const session = {
  seq: 1, date: DAY, schedule: 1, session: 2, total: '500', unit: 'kg', kg: 500,
  start: DAY + 'T06:05:00+00:00', end: DAY + 'T06:40:00+00:00', checked: DAY + 'T06:55:00+00:00',
  status: 'archive_only', issues: []
};

async function archiveHtml(issues, extra = {}) {
  const ui = archiveUi.harness();
  await ui.render();
  return ui.openArchive({
    date: DAY, sessions: [session], totalKg: 500, groups: null, highSeq: 2, contiguousSeq: 2,
    deliveryIncomplete: issues.length > 0, deliveryIssues: issues, ...extra
  });
}

async function notice(issues, extra = {}) {
  const html = await archiveHtml(issues, extra);
  const found = html.match(/<p class="t-warn" data-dp-archive-delivery>(.*?)<\/p>/);
  return found ? found[1] : '';
}

const ADVICE = {
  delivery_in_progress: 'Дождитесь окончания обмена с DairyPlan, откройте сверку архива снова и сверьте итог с исходным отчётом.',
  delivery_incomplete: 'Запустите обмен ещё раз. Если все данные уже дошли, повторный обмен снимет это предупреждение. ' +
    'Затем откройте сверку архива снова и сверьте итог с исходным отчётом.',
  sequence_gap: 'В номерах событий есть пропуск: часть событий ещё не подтверждена. Сверьте итог с исходным отчётом.',
  paused: 'Приём DairyPlan на паузе. Ждать не нужно: сам он не возобновится. ' +
    'Закройте это окно и на ПК приёмника откройте «Настройки → Интеграции → DairyPlan». ' +
    'Выполните подготовку из подсказки под кнопкой «Запустить обмен», затем нажмите «Сверить с архивом» ' +
    'и подтвердите сверку со вторым сотрудником. После сверки приём включится в режиме «Сверка». ' +
    'Затем откройте сверку архива снова и сверьте итог с исходным отчётом.'
};

const DELIVERY_TITLE = '<b>Доставка архива не завершена.</b> Итог предварительный';
const PAUSE_TITLE = '<b>Пауза приёма DairyPlan продлится до сверки с архивом.</b> Итог предварительный';

test('сверка архива: у каждой из четырёх причин свой совет', async () => {
  for (const [code, advice] of Object.entries(ADVICE)) {
    const text = await notice([code]);
    assert.ok(text.startsWith(code === 'paused' ? PAUSE_TITLE : DELIVERY_TITLE), code + ': ' + text);
    assert.ok(text.endsWith('). ' + advice), code + ': ' + text);
    for (const [other, foreign] of Object.entries(ADVICE)) {
      if (other !== code) assert.ok(!text.includes(foreign), code + ' без совета ' + other);
    }
  }
});

test('сверка архива: при нескольких причинах совет один, по главной', async () => {
  const cases = [
    [['sequence_gap', 'delivery_in_progress'], 'delivery_in_progress'],
    [['sequence_gap', 'delivery_incomplete'], 'delivery_incomplete'],
    [['delivery_incomplete', 'paused'], 'paused'],
    [['delivery_in_progress', 'paused'], 'paused'],
    [['sequence_gap', 'paused'], 'paused']
  ];
  for (const [issues, main] of cases) {
    assert.ok((await notice(issues)).endsWith('). ' + ADVICE[main]), issues.join('+'));
  }
  // Пропуск виден по номерам, даже если сервер его не назвал.
  const gap = await notice([], { highSeq: 5, contiguousSeq: 1 });
  assert.ok(gap.endsWith('(подтверждено подряд по № 1 из 5). ' + ADVICE.sequence_gap), gap);
});

test('сверка архива: на паузе заголовок называет паузу, а не незавершённую доставку', async () => {
  const paused = [
    ['paused'], ['delivery_incomplete', 'paused'], ['delivery_in_progress', 'paused'], ['sequence_gap', 'paused'],
    ['sequence_gap', 'delivery_in_progress', 'delivery_incomplete', 'paused']
  ];
  for (const issues of paused) {
    const text = await notice(issues);
    assert.ok(text.startsWith(PAUSE_TITLE), issues.join('+') + ': ' + text);
    assert.doesNotMatch(text, /Доставка архива не завершена/, issues.join('+'));
  }
  const running = [['delivery_in_progress'], ['delivery_incomplete'], ['sequence_gap'],
    ['sequence_gap', 'delivery_incomplete']];
  for (const issues of running) {
    const text = await notice(issues);
    assert.ok(text.startsWith(DELIVERY_TITLE), issues.join('+') + ': ' + text);
  }
});

test('сверка архива: в строке итога пауза имеет приоритет', async () => {
  const cases = [
    [['paused'], {}, ' (предварительно — приём на паузе)'],
    [['paused'], { deliveryIncomplete: false }, ' (предварительно — приём на паузе)'],
    [['delivery_incomplete', 'paused'], {}, ' (предварительно — приём на паузе)'],
    [['delivery_incomplete'], {}, ' (предварительно — доставка не завершена)'],
    [[], {}, '']
  ];
  for (const [issues, extra, suffix] of cases) {
    const html = await archiveHtml(issues, extra);
    const total = html.match(/<p><b>Итог MSes по дате начала сеанса · [^<]+ · 500 кг([^<]*)<\/b><\/p>/);
    assert.ok(total, 'В окне есть строка итога');
    assert.equal(total[1], suffix, issues.join('+'));
  }
});

test('сверка архива без проблем доставки: предупреждения нет', async () => {
  assert.equal(await notice([]), '');
});
