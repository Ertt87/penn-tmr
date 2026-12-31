'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const T = require('../static/core.js');
const create = require('../static/dairyplan.js');

function load(file, window, globals = {}) {
  vm.runInNewContext(fs.readFileSync(require.resolve('../static/' + file), 'utf8'), {window, document: window.document,
    FileReader:window.FileReader, confirm:window.confirm, ...globals});
}

function settings(info, saved = true) {
  const el = {'#update-panel': {}, '#restore': {}, '#load-json': {}};
  const view = {writes:0, confirmations:0};
  const window = {
    FileReader: class {
      readAsText(file) {
        if (file.denied) return this.onerror();
        this.result = file.content;
        this.onload();
      }
    },
    confirm() { view.confirmations++; return true; },
    TMR: T, UI: {$: key => el[key], $$: () => [], esc: String},
    Store: {state: {info, recs: {}}, settings: () => ({groups: [], mixers: [], feeds: [], normSets: {}}),
      saveBatch() { view.writes++; return saved; }, toast(message) { view.toast = message; }},
    Views: {_: {getView: () => view, onReset() {}}, dairyplan: {paintAround(box, html) { box.html = html; }}}
  };
  load('views-settings.js', window);
  window.Views.setSettingsTab('data');
  window.Views.viewSettings();
  return {view, panel: el['#update-panel'].innerHTML, input: el['#restore'], button: el['#load-json']};
}

test('Пилот EXE показывает локальный импорт и не предлагает GitHub', () => {
  const {panel, view, input, button} = settings({version:'2.3.7', launchMode:'exe', pilotReceiver:true, canSelfUpdate:false});
  assert.match(panel, /TMR-Pilot\.exe/);
  assert.doesNotMatch(panel, /Python|GitHub|upd-apply|upd-check/);
  assert.match(view.html, /Загрузить из JSON/);
  assert.match(view.html, /accept="application\/json,\.json"/);
  assert.match(view.html, /только копию записей в формате JSON/);
  assert.match(view.html, /\\TMR-Pilot\.exe --import "C:\\TMR\\Журнал\.xlsx" --profile "C:\\TMR\\Перенос"/);
  let clicks = 0;
  input.click = () => clicks++;
  button.onclick();
  assert.equal(clicks, 1);
  const target = {files: [{name: 'отчёт.XLSX'}], value: 'отчёт.XLSX'};
  input.onchange({target});
  assert.match(view.toast, /XLSX.*JSON/);
  assert.equal(target.value, '');
});

test('Ошибки чтения JSON и повреждённая копия не дают частичную запись или ложный успех', () => {
  for (const saved of [true, false]) {
    const {input, view} = settings({version:'2.3.7'}, saved);
    const open = file => input.onchange({target:{files:[{name:'записи.json', ...file}]}});
    const copy = records => ({content:JSON.stringify({app:'tmr-sieve', records})});
    const row = {id:'one', kind:'intake', data:{}};
    open({denied:true});
    assert.match(view.toast, /доступ/);
    open({content:'{'});
    open(copy([row,null]));
    assert.match(view.toast, /JSON/);
    assert.equal(view.writes, 0);
    assert.equal(view.confirmations, 0);
    open(copy([row]));
    assert.equal(view.writes, 1);
    assert.equal(view.confirmations, 1);
    assert.match(view.toast, saved ? /загружена/ : /Не закрывайте/);
  }
});

test('Способ запуска и импорт зависят от точки входа и формата сборки', () => {
  const source = {version:'2.3.7', launchMode:'source', canSelfUpdate:false};
  const pilot = settings({...source, pilotReceiver:true});
  assert.match(pilot.panel, /Исходный код Python/);
  assert.match(pilot.view.html, /receiver\.py.*--import.*--profile/);
  assert.doesNotMatch(pilot.view.html, /TMR-Pilot\.exe/);
  for (const [info, label] of [[source, /Исходный код Python/],
    [{...source, launchMode:'exe'}, /Собранное приложение/],
    [{...source, launchMode:'exe', canSelfUpdate:true}, /Установленный TMR\.exe/],
    [{version:'2.3.7', canSelfUpdate:false}, /Способ запуска неизвестен/]]) {
    const {view, panel} = settings(info);
    assert.match(panel, label);
    assert.doesNotMatch(view.html, /--profile|--import|TMR-Pilot/);
    assert.match(view.html, /Загрузить из JSON/);
  }
});

const base = {ok:true, dbId:'db', epoch:'1', mode:'shadow', paused:false, rev:2, days:[], ttlSeconds:60,
  shadowOnly:true, canManage:true, config:{offset:'+00:00', dayStart:'00:00'}, manualRun:null};
async function render(response) {
  const day = '2030-01-17';
  const timestamp = Date.parse(day + 'T12:00:00Z');
  class FixtureDate extends Date {
    static now() { return timestamp; }
  }
  const store = {state:{dbId:'db', epoch:'1', rev:2}, invalidateDairyPlan() {},
    async api() { if (!response) throw Error('offline'); return response; }};
  const client = create(store, T, {now:FixtureDate.now, setTimeout() {}, clearTimeout() {}});
  await client.refresh();
  const window = {Store:store, DairyPlan:client, TMR:T, Views:{_:{onReset() {}}},
    location:{hash:'#/settings/integrations'}, addEventListener() {},
    document:{addEventListener() {}, createElement() {return {content:{}};}},
    UI:{$: (key, box) => box[key], $$: () => [], esc:String}};
  load('views-dairyplan.js', window, {Date:FixtureDate});
  return ['settings','sheet'].map(screen => {
    const attributes = new Map();
    const run = {
      closest: () => box,
      setAttribute(name, value) { attributes.set(name, String(value)); }
    };
    const box = {replaceChildren() {}, '[data-dp-run]':run,
      '[data-dp-run-hint]':{}, '[data-dp-run-state]':{}, '[data-dp-run-error]':{}};
    window.Views.dairyplan[screen](box, day);
    assert.equal(attributes.get('aria-disabled'), String(run.disabled), screen);
    return {disabled:run.disabled, hint:box['[data-dp-run-hint]'].textContent,
      result:box['[data-dp-run-state]'].textContent, error:client.error()};
  });
}

test('Ведомость и интеграции различают причины паузы, отмену и выключение', async () => {
  for (const [reason, pattern, previous] of [['checkpoint_regressed', /точка агента отстаёт/, /отставания контрольной точки/],
    ['sequence_conflict', /разные события/, /разных событий/], ['restore', /База восстановлена/, /восстановлении базы/],
    ['rollback', /откат базы/, /отката базы/], ['off', /выключен/, /выключении/]]) {
    const manualRun = {status:'cancelled', cancelReason:reason};
    const archive = ['sequence_conflict','checkpoint_regressed'].includes(reason);
    for (const row of await render({...base, manualRun, paused:reason!=='off', mode:reason==='off'?'off':'shadow', reason})) {
      assert(row.disabled);
      assert.match(row.hint, pattern);
      assert.match(row.result, /Запрос отменён/);
      assert.match(row.result, previous);
      assert.doesNotMatch(row.result, /остановке|смене базы/);
      if (archive) assert.match(row.hint, /сохранены.*inspect --archive.*Сверить с архивом/);
      else assert.doesNotMatch(row.hint, /Архивы расходятся|записи сохранены/);
    }
    for (const row of await render({...base, manualRun})) {
      assert(!row.disabled);
      assert.match(row.result, previous);
      assert.doesNotMatch(row.result, /Архивы расходятся/);
      assert.doesNotMatch(row.hint, /на паузе/);
    }
  }
});

test('Граница номера и граница времени различаются даже без ручной заявки', async () => {
  for (const reportedHighSeq of [0,2,3]) {
    for (const row of await render({...base, paused:true, reason:'checkpoint_regressed', highSeq:3, reportedHighSeq})) {
      assert(row.disabled);
      assert.match(row.hint, reportedHighSeq === 3 ? /границу времени/ :
        new RegExp('у агента — ' + reportedHighSeq + ', у приёмника — 3'));
    }
  }
});

test('Без связи, при смене базы и при отставании ревизии чужие заявки не выводятся', async () => {
  const old = {...base, paused:true, reason:'checkpoint_regressed', manualRun:{status:'cancelled'}};
  for (const [response, error] of [[null,'unavailable'], [{...old,dbId:'other'},'database_changed'],
    [{...old,epoch:'2'},'database_changed'], [{...old,rev:1},'refreshing']]) {
    for (const row of await render(response)) {
      assert(row.disabled);
      assert.equal(row.error, error);
      assert.equal(row.result, '');
      assert.doesNotMatch(row.hint, /архив/i);
    }
  }
});
