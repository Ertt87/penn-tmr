'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const STATIC = path.join(__dirname, '..', 'static');
const src = (name) => fs.readFileSync(path.join(STATIC, name + '.js'), 'utf8');

function makeStorage(opts = {}) {
  const map = new Map();
  let failKeys = opts.failKeys || null;
  return {
    _map: map,
    setFail(fn) { failKeys = fn; },
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem(k, v) {
      if (failKeys && failKeys(k)) throw new Error('QuotaExceededError');
      map.set(k, String(v));
    },
    removeItem: (k) => { map.delete(k); }
  };
}

function makeEl(id = '', extra = {}) {
  return Object.assign({
    id,
    value: '',
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    checked: false,
    dataset: {},
    style: {},
    options: [],
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      toggle(c, on) { if (on === undefined) on = !this._set.has(c); if (on) this._set.add(c); else this._set.delete(c); },
      contains(c) { return this._set.has(c); }
    },
    setAttribute() {},
    removeAttribute() {},
    getAttribute() { return null; },
    addEventListener() {},
    closest() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    focus() {},
    select() {},
    click() {},
    scrollIntoView() {},
    contains() { return true; }
  }, extra);
}

async function createEnv(ls = makeStorage()) {
  const toasts = [];
  const confirms = [];
  const timers = new Map();
  let nextTimer = 1;
  const elements = new Map();
  const getEl = (sel) => {
    if (!elements.has(sel)) elements.set(sel, makeEl(sel));
    return elements.get(sel);
  };
  const viewEl = makeEl('view');
  const win = {
    localStorage: ls,
    navigator: {},
    console,
    crypto: require('node:crypto').webcrypto,
    Blob: class Blob { constructor(parts) { this.parts = parts; } },
    URL: { createObjectURL: (b) => { win._lastBlob = b; return 'blob:test'; }, revokeObjectURL() {} },
    location: { hash: '#/', replace(h) { this.hash = h; } },
    scrollTo() {},
    confirm(msg) { confirms.push(msg); return true; },
    fetch: async () => { throw new Error('offline'); },
    setTimeout(fn, ms) {
      const id = nextTimer++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    document: {
      getElementById(id) {
        if (id === 'toast') return { set textContent(v) { toasts.push(v); }, classList: { add() {}, remove() {} } };
        if (id === 'view') return viewEl;
        return null;
      },
      addEventListener() {},
      createElement() { return makeEl(); }
    }
  };
  win.window = win;
  vm.createContext(win);
  for (const name of ['core', 'storage', 'store']) {
    vm.runInContext(src(name), win, { filename: name + '.js' });
  }
  await win.Store.ready;

  // Минимальные UI / Charts / Views._ для реальных views-dm.js, views-walk.js, views-sift.js, views-settings.js
  const resetHooks = [];
  let seq = 1;
  win.Charts = { C: { green: '#0a0', corn: '#fa0', blue: '#00a', muted: '#888' }, line: () => '' };
  win.UI = {
    $: (sel) => getEl(sel),
    $$: (sel) => {
      if (sel === '#dm-mode button' || sel === '#f-kind button' || sel === '[data-dmtag]' ||
          sel === '[data-edit]' || sel === '[data-rum]' || sel === '[data-tapsc]' || sel === '[data-sc]' ||
          sel === '[data-w]' || sel === '[data-mark]' || sel === '[data-s]' || sel === '.sample' ||
          sel === '.dm-rep' || sel === '.s3 .pct' || sel === '[data-stab]' || sel === '[data-own]' ||
          sel === '[data-p]' || sel === '[data-m]' || sel === '[data-msieve]' || sel === '[data-w]' ||
          sel === '[data-dmcfg]' || sel === '[data-feedyear]' || sel === '[data-editfeed]' ||
          sel === '[data-rmfeed]' || sel === '[data-gtype]' || sel === '[data-editgrp]' ||
          sel === '[data-mvol]' || sel === '[data-mmax]' || sel === '[data-editmix]' ||
          sel === '[data-addbtn]' || sel === '[data-add]' || sel === '[data-rm]' ||
          sel === '[data-copy-url]' || sel === '[data-pe-retry]' || sel === '[data-pe-discard]' ||
          sel === '[data-sc-keep]' || sel === '[data-sc-restore]') return [];
      return [];
    },
    esc: (s) => String(s == null ? '' : s),
    num: (v) => (v === '' || v == null ? null : Number(String(v).replace(',', '.'))),
    show: (v) => (v == null ? '' : String(v)),
    nbsp: (s) => String(s || ''),
    todayIso: () => '2026-12-02',
    shortDate: (d) => d,
    uid: () => 'u' + Math.random().toString(16).slice(2, 18),
    cls: () => '',
    tag: (t) => String(t || ''),
    cvClass: () => '',
    options: () => '',
    bindSelect() {},
    trays: () => '',
    manureTrays: () => '',
    trayRows: () => '',
    draftBanner: (id, what) => `<div id="${id}">${what}</div>`,
    stopOnBadNum: () => false,
    hasBadNum: () => false,
    isBadNum: () => false,
    fieldNum: (inp, prev) => {
      const v = win.TMR.parseNumInput(inp.value);
      return v === undefined ? prev : v;
    },
    setNum(inp, v) { if (inp) inp.value = v == null ? '' : String(v); },
    keepBadNums: () => () => {},
    bindChartTips() {}
  };
  const C = {
    dirtyForm: false,
    editFlush: null,
    pendingEdit: { kind: '', id: '' },
    filters: { dm: '', intake: '', walk: '', manure: '' },
    xlsxOpts: {},
    onReset: (fn) => resetHooks.push(fn),
    getView: () => viewEl,
    getWorkDate: () => '2026-12-02',
    setWorkDate() {},
    forgetGone() {},
    goneBanner: () => '',
    bindGone() {},
    removeRec(id) {
      const r = win.Store.state.recs[id];
      if (!r || r.deleted) return false;
      r.deleted = true;
      win.Store.save(r);
      return true;
    },
    feedSelectHtml: () => '',
    feedLabel: (n) => n,
    dmOpTag: () => '',
    dmTableHeadHtml: () => '',
    dmTableRowHtml: () => '',
    walkTableHeadHtml: () => '',
    walkTableRowHtml: () => '',
    manureTableHeadHtml: () => '',
    manureTableRowHtml: () => '',
    groupTypeBadge: () => '',
    mixerOptionsHtml: () => '',
    structTag: () => '',
    yearOptionsHtml: () => '',
    fmtBytes: () => '0 B',
    renderExcelConfigurator() {}
  };
  win.Views = {
    _: C,
    flushEdit() { if (C.editFlush) { const fn = C.editFlush; C.editFlush = null; fn(); } },
    isDirty: () => Boolean(C.dirtyForm),
    dairyplan: { settings() {}, paintAround(box, html) { box.innerHTML = html; } }
  };
  win.App = { renderSeq: () => seq, updateBadges() {}, prevHash: () => '' };
  for (const name of ['views-dm', 'views-walk', 'views-sift', 'views-settings']) {
    vm.runInContext(src(name), win, { filename: name + '.js' });
  }
  return {
    win, ls, store: win.Store, views: win.Views, C, getEl, viewEl, toasts, confirms, timers,
    setBase(dbId, epoch, rev = 1) {
      Object.assign(win.Store.state, { dbId, epoch: String(epoch), rev, user: 'operator', info: { dbId, epoch: String(epoch), version: win.Store.NEED_SERVER } });
    },
    flushTimers() {
      for (const [id, t] of [...timers.entries()]) {
        timers.delete(id);
        t.fn();
      }
    }
  };
}

test('V05: открытая форма СВ (редактирование и новый черновик) не пишет в восстановленную базу и архивирует ввод', async () => {
  const ls = makeStorage();
  const env = await createEnv(ls);
  env.setBase('db-1', '1', 3);
  env.store.state.recs.dm1 = {
    id: 'dm1', kind: 'dm', rev: 3, updatedAt: '2026-12-01T10:00:00Z',
    data: { feed: 'Силос 1', crop: 'Кукурузный силос', storage: 'bunker', date: '2026-12-01', method: 'direct', dm: 42 }
  };
  // Открываем правку dm1 в эпохе 1
  env.C.pendingEdit = { kind: 'dm', id: 'dm1' };
  env.views.viewDm();
  // Оператор вводит новое значение СВ = 44%
  env.getEl('#dm-direct').oninput({ target: { value: '44' } });

  // Произошёл откат базы в эпоху 2, ревизия выросла выше прежней, dm1 в новой базе отсутствует
  env.setBase('db-1', '2', 5);
  env.store.state.recs = {
    dm2: { id: 'dm2', kind: 'dm', rev: 5, data: { feed: 'Силос 1', crop: 'Кукурузный силос', date: '2026-12-02', method: 'direct', dm: 41 } }
  };
  env.store.state.outbox = [];

  // Нажатие «Сохранить» и «Сохранить: в Kepler уже внёс» не должно писать в эпоху 2
  env.getEl('#dm-save').onclick();
  env.getEl('#dm-save-apply').onclick();
  assert.equal(env.store.state.outbox.length, 0);
  assert.equal(env.store.state.recs.dm1, undefined);
  assert.equal(env.store.state.recs.settings, undefined);
  const archived = env.store.formDraftArchives('dm');
  assert.equal(archived.length, 1);
  assert.equal(archived[0].draft.epoch, '1');
  assert.equal(archived[0].draft.editId, 'dm1');
  assert.equal(archived[0].draft.cur.dm, 44);
  assert.ok(env.toasts.some((m) => /Архив для сверки/i.test(m)));

  // Удаление из старой формы тоже заблокировано
  env.getEl('#dm-del').onclick();
  assert.equal(env.store.state.outbox.length, 0);

  // Старый непривязанный ключ tmr.dmDraft мигрирует в архив и не подставляется в новую базу
  ls.setItem('tmr.dmDraft', JSON.stringify({ cur: { date: '2026-12-01', feed: 'Старый корм', reps: [{ tare: 0, wet: 100, dry: 35 }], tags: {} }, ration: false }));
  assert.equal(env.store.formDraft('dm'), null);
  assert.equal(ls.getItem('tmr.dmDraft'), null);
  assert.ok(env.store.formDraftArchives('dm').some((a) => a.draft.cur && a.draft.cur.feed === 'Старый корм'));
});

test('V05: отказ браузерного хранилища при архивации СВ не теряет ввод и удерживает dirtyForm', async () => {
  const ls = makeStorage();
  const env = await createEnv(ls);
  env.setBase('db-1', '1', 2);
  env.store.state.recs.dm1 = {
    id: 'dm1', kind: 'dm', rev: 2,
    data: { feed: 'Силос 1', crop: 'Кукурузный силос', storage: 'bunker', date: '2026-12-01', method: 'direct', dm: 40 }
  };
  env.C.pendingEdit = { kind: 'dm', id: 'dm1' };
  env.views.viewDm();
  env.getEl('#dm-direct').oninput({ target: { value: '45,5' } });
  env.setBase('db-1', '2', 4);
  env.store.state.recs = {};
  env.store.state.outbox = [];

  // Блокируем запись в localStorage
  ls.setFail((k) => k.startsWith('tmr.formArchive.'));
  env.getEl('#dm-save').onclick();
  assert.equal(env.store.state.outbox.length, 0);
  assert.equal(env.C.dirtyForm, true, 'При отказе хранилища форма должна остаться несохранённой');
  assert.ok(env.toasts.some((m) => /Не удалось сохранить черновик/i.test(m)));
  // При этом копия доступна в оперативном архиве сверки текущей вкладки
  const memArchived = env.store.formDraftArchives('dm');
  assert.equal(memArchived.length, 1);
  assert.equal(memArchived[0].draft.cur.dm, 45.5);
});

test('V05: обход группы и промывка навоза не отправляют ввод в сменившуюся базу и архивируют черновики', async () => {
  const ls = makeStorage();
  const env = await createEnv(ls);
  env.setBase('db-A', '1', 2);
  env.store.state.recs.settings = { id: 'settings', kind: 'settings', rev: 1, data: { groups: ['A'] } };
  env.store.state.lastGroup = 'A';

  // Обход: начинаем в эпохе 1, нажимаем счётчик жвачки, меняем эпоху на 2
  env.views.viewWalk();
  env.getEl('#w-tap-chew').onclick();
  env.getEl('#w-tap-chew').onclick();
  assert.ok(env.store.formDraft('walk'));
  env.setBase('db-A', '2', 4);
  env.store.state.outbox = [];
  env.getEl('#w-save').onclick();
  assert.equal(env.store.state.outbox.length, 0);
  const walkArch = env.store.formDraftArchives('walk');
  assert.ok(walkArch.some((a) => a.draft.epoch === '1' && a.draft.chewing === 2));

  // Промывка навоза: начинаем в эпохе 2, вводим комментарий/массы, меняем базу на db-B
  env.views.viewManure();
  env.getEl('#m-comment').oninput({ target: { value: 'непереваренное зерно' } });
  env.setBase('db-B', '1', 1);
  env.store.state.outbox = [];
  env.getEl('#m-save').onclick();
  assert.equal(env.store.state.outbox.length, 0);
  const manureArch = env.store.formDraftArchives('manure');
  assert.ok(manureArch.some((a) => a.draft.dbId === 'db-A' && a.draft.cur && a.draft.cur.comment === 'непереваренное зерно'));
});

test('V05 и V06: автосохранение просева (timer и flushEdit) останавливается при смене базы, архивирует данные и выдаёт ID пробам', async () => {
  const ls = makeStorage();
  const env = await createEnv(ls);
  env.setBase('db-1', '1', 2);
  env.store.state.recs.settings = { id: 'settings', kind: 'settings', rev: 1, data: { groups: ['A'] } };

  // Создаём новый просев и открываем редактор
  env.views.newSession('TMR', 'A');
  const draftId = env.store.state.draft.id;
  assert.match(env.store.state.draft.data.samples[0].id, /^[A-Za-z0-9._-]{1,80}$/);
  env.views.viewEdit(draftId);
  // Добавляем вторую пробу (V06: устойчивый id)
  env.getEl('#add-fresh').onclick();
  const samples = env.store.state.draft.data.samples;
  assert.equal(samples.length, 2);
  assert.match(samples[1].id, /^[A-Za-z0-9._-]{1,80}$/);
  assert.notEqual(samples[0].id, samples[1].id);
  // Заполняем массы и комментарий
  samples[0].w = [50, 200, 200, 240];
  env.getEl('#f-comment').oninput({ target: { value: 'просев до отката' } });
  assert.ok(env.timers.size > 0, 'Таймер автосохранения запланирован');

  // До срабатывания 2.5с таймера база откатывается в эпоху 2
  env.setBase('db-1', '2', 6);
  env.store.state.outbox = [];

  // Срабатывают и таймер автосохранения, и flushEdit при уходе со страницы
  env.flushTimers();
  env.views.flushEdit();
  assert.equal(env.store.state.outbox.length, 0, 'Автосохранение не должно записать просев в новую эпоху');
  assert.equal(env.store.state.recs[draftId], undefined);
  const siftArch = env.store.formDraftArchives('sift');
  assert.equal(siftArch.length, 1);
  assert.equal(siftArch[0].draft.epoch, '1');
  assert.equal(siftArch[0].draft.data.comment, 'просев до отката');
  assert.deepEqual(Array.from(siftArch[0].draft.data.samples[0].w), [50, 200, 200, 240]);

  // Проверяем отображение и скачивание архива в Настройках
  env.views.setSettingsTab('data');
  env.views.viewSettings();
  assert.match(env.viewEl.innerHTML, /Архив для сверки/);
  assert.match(env.viewEl.innerHTML, /Отложенные черновики форм/);
  env.getEl('#data-safety-download').onclick();
  const downloaded = JSON.parse(env.win._lastBlob.parts[0]);
  assert.equal(downloaded.formDrafts.length, 1);
  assert.equal(downloaded.formDrafts[0].draft.data.comment, 'просев до отката');
});
