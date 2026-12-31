'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('../static/core.js');
const create = require('../static/dairyplan.js');

test('Первая синхронизация не заменяет форму при переносе фокуса с имени на «Войти»', () => {
  const name = {id:'who-new', tagName:'INPUT', value:'Стенд'};
  const button = {id:'who-add', tagName:'BUTTON'};
  const callbacks = {}, timers = [];
  const view = {
    contains: element => element === name || element === button,
    addEventListener(type, fn) { callbacks[type] = fn; }
  };
  const document = {
    activeElement:name, addEventListener() {},
    getElementById: id => id === 'view' ? view : {}
  };
  let renders = 0;
  const window = {
    addEventListener() {},
    Store: {
      state:{user:''}, ready:new Promise(() => {}), api:() => new Promise(() => {}),
      setOnRemote(fn) { callbacks.remote = fn; }, toast() {}
    },
    Views: {isDirty:() => false, dairyplan:{
      checkHistory() { renders++; }, holdLayout:() => true
    }},
    UI: {$: selector => selector === '#who-new' ? name : null}
  };
  const source = require('node:fs').readFileSync(require.resolve('../static/app.js'), 'utf8');
  require('node:vm').runInNewContext(source, {
    window, document, navigator:{}, location:{hash:'#/settings/integrations'},
    setTimeout(fn) { timers.push(fn); }
  });
  callbacks.remote();
  document.activeElement = button;
  callbacks.focusout();
  timers.shift()();
  assert.equal(renders, 0);
  callbacks.remote();
  assert.equal(renders, 0);
  name.value = '';
  window.App.flushDeferredRender();
  assert.equal(renders, 1);
});

const row = {date: '2030-01-17', group: 'Стенд А', fed: 50, dm: 40, ref: 0};
test('Поголовье в ведомости целое, допустимы обе границы', () => {
  for (const value of [-1, 0, 0.5, 1, 1.5, 1000000, 1000001, null]) {
    const valid = value === 1 || value === 1000000;
    assert.equal(T.intakeCalc({...row, heads:value}).valid, valid, String(value));
  }
});

const base = {ok:true, dbId:'db', epoch:'1', mode:'shadow', paused:false, rev:1, ttlSeconds:60,
  config:{sourceId:'test'}, manualRun:null, days:[]};
function snapshot(rev, status, more = {}) {
  const runId = 'one';
  return {...base, rev, runId, manualRun:{runId,status}, ...more};
}

async function rig(t) {
  t.mock.timers.enable({apis:['setInterval']});
  let now = 0, seq = 0, visible = true;
  const timers = new Map(), requests = [], changes = [];
  const clock = {
    now: () => now,
    setTimeout(fn, ms) { timers.set(++seq,{fn,at:now+ms}); return seq; },
    clearTimeout(id) { timers.delete(id); }
  };
  const store = {
    state:{dbId:'db',epoch:'1',rev:1}, invalidateDairyPlan() {},
    api(url) { return new Promise((resolve,reject) => requests.push({url,resolve,reject})); }
  };
  const client = create(store,T,clock);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  async function tick(ms) {
    now += ms;
    for (const [id,job] of [...timers]) if (job.at <= now && timers.delete(id)) job.fn();
    await settle();
  }
  client.start(() => changes.push(client.manualRun()?.status), () => visible);
  requests[0].resolve(base);
  await settle();
  return {client, requests, changes, tick, settle, hide:() => {visible=false;}, store};
}

test('POST, старый GET, задержка и журнал той же ревизии без второго POST', async t => {
  const {client,requests,changes,tick,settle} = await rig(t);
  const old = client.refresh();
  const post = client.run();
  assert.equal(client.run(),post);
  requests[2].resolve(snapshot(2,'queued'));
  await post;
  assert.equal(changes.at(-1),'queued');
  requests[1].resolve(base);
  await old;
  assert.equal(client.manualRun().status,'queued');
  await tick(0);
  requests[3].resolve(snapshot(3,'running'));
  await settle();
  assert.equal(changes.at(-1),'running');
  await tick(800);
  assert.equal(requests.length,5);
  await tick(1100);
  assert.equal(requests.length,5);
  requests[4].resolve(snapshot(4,'done',{days:[{...row,kg:100}]}));
  await settle();
  assert.equal(client.day(row.date,row.group).kg,100);
  assert.equal(changes.at(-1),'done');
  await tick(9000);
  assert.equal(requests.length,5);
  assert.equal(requests.filter(r=>r.url.endsWith('/run')).length,1);
});

test('Готовый ответ POST отображается до запроса суток',async t=>{
  const {client,requests,changes,tick} = await rig(t);
  const post=client.run();
  requests[1].resolve(snapshot(3,'done'));
  await post;
  assert.equal(changes.at(-1),'done');
  await tick(0);
  assert.match(requests[2].url,/\/days/);
});

test('Итог GET уже виден, пока запаздывает POST. Повторная отправка заблокирована', async t => {
  const {client,requests} = await rig(t);
  const post = client.run();
  assert(client.awaitingRun());
  const fresh = client.refresh();
  requests[2].resolve(snapshot(3,'done'));
  await fresh;
  assert(!client.awaitingRun());
  assert.equal(client.manualRun().status,'done');
  assert.equal(client.run(),post);
  requests[1].resolve(snapshot(2,'queued'));
  await post;
  assert.equal(client.manualRun().status,'done');
});

test('Поздний POST не заменяет отзыв доступа, смену источника, новый runId или эпоху',async t=>{
  const {client,requests,store} = await rig(t);
  for (const more of [{mode:'off'}, {paused:true}, {config:{sourceId:'new'}},
    {manualRun:{runId:'two',status:'done'}}, {epoch:'2'}]) {
    const read=client.refresh();
    requests.at(-1).resolve({...base,rev:requests.length});
    await read;
    const post=client.run(), call=requests.at(-1), rev=requests.length;
    if (more.epoch) store.state.epoch=more.epoch;
    const fresh=client.refresh();
    requests.at(-1).resolve({...base,rev:rev+1,...more});
    await fresh;
    call.resolve(snapshot(rev,'queued'));
    await post;
    assert.notEqual(client.manualRun()?.runId,'one');
    if (more.paused || more.mode==='off') assert(!client.canRun());
  }
});

test('Уход с экрана прекращает ускоренный опрос',async t=>{
  const {client,requests,hide,tick}=await rig(t);
  const fresh=client.refresh();
  requests[1].resolve(snapshot(2,'queued'));
  await fresh;
  hide();
  await tick(1000);
  assert.equal(requests.length,2);
});

test('Предел ожидания действует и для сервера, который не закрыл заявку',async t=>{
  const {client,requests,tick,settle}=await rig(t);
  const fresh=client.refresh();
  requests[1].resolve(snapshot(2,'queued'));
  await fresh;
  for (let i=0;i<310;i++) {
    const n=requests.length;
    await tick(1000);
    if(requests.length>n) {
      requests.at(-1).resolve(snapshot(2,'queued'));
      await settle();
    }
  }
  const n=requests.length;
  assert(n>10 && n<100);
  await tick(10000);
  assert.equal(requests.length,n);
});

