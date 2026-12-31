'use strict';
/* Опрос DairyPlan не тревожит подписчиков, пока в ответах меняется только lastSeen. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const T = require('../static/core.js');
const createDairyPlan = require('../static/dairyplan.js');

const date = '2030-01-17';
const day = { date, group: 'Тестовая', complete: true, kg: 1000, heads: 50, source: 'dairyplan', autoMilk: 20 };
const config = { version: 1, from: date, offset: '+07:00', dayStart: '04:00', staleSeconds: 120 };
const iso = (ms) => new Date(ms).toISOString();
const view = fs.readFileSync(require.resolve('../static/views-dairyplan.js'), 'utf8');
const shownTime = (at) => new Date(at).toLocaleString('ru-RU');

// Настоящий экранный модуль; из всего экрана нужно одно поле «Последний сигнал».
function screenOf(client, store) {
  const field = { textContent: '' };
  vm.runInNewContext(view, { document: { addEventListener() {} }, window: { TMR: T, Store: store, DairyPlan: client,
    Views: { _: { onReset() {} } }, location: { hash: '' }, addEventListener() {},
    UI: { esc: String, $: (selector) => (selector === '[data-dp-last-seen]' ? field : null), $$: () => [] } } });
  return field;
}

async function rig() {
  let time = Date.parse(date + 'T05:00:00Z'), id = 0;
  const jobs = new Map(), requests = [], notes = [], recounts = [];
  const store = { state: { dbId: 'db1', epoch: '1', rev: 10, outbox: [] },
    api(url, body, timeout, headers, onResponse) {
      return new Promise((resolve, reject) => requests.push({ onResponse, resolve, reject }));
    },
    invalidateDairyPlan() { recounts.push(1); } };
  const client = createDairyPlan(store, T, { now: () => time,
    setTimeout(fn, delay) { jobs.set(++id, { fn, at: time + delay }); return id; },
    clearTimeout(key) { jobs.delete(key); } });
  const field = screenOf(client, store);
  const interval = global.setInterval;
  global.setInterval = () => 1;   // опрос по расписанию ведём вручную
  client.start((calcs) => notes.push(calcs), () => false);
  global.setInterval = interval;

  const answer = async (finish) => {
    time += 20000;
    for (const [key, job] of [...jobs]) if (job.at <= time && jobs.delete(key)) job.fn();
    const done = client.refresh();
    finish(requests[requests.length - 1]);
    await done;
  };
  const poll = (body) => answer((request) => {
    request.onResponse(new Headers({ Date: new Date(time).toUTCString() }));
    request.resolve(body);
  });
  const fail = () => answer((request) => request.reject(new Error('offline')));
  const snapshot = (changes = {}) => ({ ok: true, dbId: 'db1', epoch: '1', rev: 10, mode: 'live', fresh: true,
    paused: false, reason: null, ttlSeconds: 60, config, configs: [config], observedThrough: iso(time),
    lastSeen: iso(time + 20000), days: [day], ...changes });
  return { client, notes, recounts, field, poll, fail, snapshot, now: () => time };
}

test('три ответа, различающиеся только lastSeen, не уведомляют подписчиков', async () => {
  const { client, notes, recounts, field, poll, snapshot, now } = await rig();
  const base = snapshot();
  await poll(base);
  assert.equal(notes.length, 1);
  const recounted = recounts.length;
  for (let n = 0; n < 3; n++) {
    await poll({ ...base, lastSeen: iso(now() + 20000) });
    assert.equal(field.textContent, shownTime(now()), 'время сигнала на экране DairyPlan');
  }
  assert.equal(notes.length, 1);
  assert.equal(recounts.length, recounted, 'расчёты не сброшены');
  assert.equal(client.current().lastSeen, iso(now()), 'сам снимок при этом свежий');
  assert.equal(client.contactState(), 'recent');
});

test('любое другое изменение по-прежнему уведомляет', async () => {
  const { client, notes, poll, fail, snapshot, now } = await rig();
  let body = snapshot();
  await poll(body);
  const expect = async (label, calcs, send) => {
    const count = notes.length;
    await send();
    assert.equal(notes.length, count + 1, label);
    assert.equal(notes[notes.length - 1], calcs, label + ': признак пересчёта');
  };
  const change = (label, calcs, changes) => expect(label, calcs, () => {
    body = { ...body, ...changes, lastSeen: 'lastSeen' in changes ? changes.lastSeen : iso(now() + 20000) };
    return poll(body);
  });
  await change('ревизия', true, { rev: 11 });
  await change('день', true, { days: [{ ...day, kg: 1100 }] });
  await change('режим', true, { mode: 'shadow' });
  await change('ревизия вне live', false, { rev: 12 });
  await change('причина', true, { reason: 'stale' });
  await change('граница истории', false, { observedThrough: iso(now()) });
  await change('сигнал пропал', false, { lastSeen: null });
  await change('сигнал появился', false, { lastSeen: iso(now() + 20000) });
  await change('связь устарела', false, { lastSeen: iso(now() - 600000) });
  assert.equal(client.contactState(), 'stale');
  await change('связь вернулась', false, { lastSeen: iso(now() + 20000) });
  await expect('ошибка', true, fail);
  assert.equal(client.error(), 'unavailable');
  await expect('связь после ошибки', true, () => poll({ ...body, lastSeen: iso(now() + 20000) }));
});
