'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

// Переиспользуем синтетический DOM fe-2315, не регистрируя его собственные сценарии.
const fixturePath = path.join(__dirname, 'fe-2315.cjs');
const fixture = fs.readFileSync(fixturePath, 'utf8').split("if (process.argv.includes('--bridge'))")[0];
const { createAppEnv, makeMemoryStorage, normText } = new Function('require', '__dirname',
  fixture + '\nreturn { createAppEnv, makeMemoryStorage, normText };')(require, __dirname);

const date = '2030-01-17';
const row = { date, group: 'A', heads: 5, fed: 250, dm: 50, ref: 60, refdm: 45, comment: 'исходный', fedManual: true };

async function open(data, opts = {}) {
  const rev = opts.rev || 10;
  const env = await createAppEnv({ today: '2030-01-24', localStorage: opts.ls,
    identity: { dbId: opts.dbId || 'farm', epoch: '1', rev }, confirm: opts.confirm, fetch: opts.fetch });
  const { Store: S, Views: V, TMR: T } = env.win;
  const settings = T.defaults();
  settings.groups = ['A'];
  S.state.recs.settings = { id: 'settings', kind: 'settings', rev: 1, data: settings };
  if (data) S.state.recs.i = { id: 'i', kind: 'intake', rev, updatedAt: opts.updatedAt || 'rev-' + rev, data: { ...data } };
  if (opts.persist) assert.equal(S.persist(), true);
  V.setIntakeMode(opts.mode || 'sheet');
  V._.setWorkDate('intake', date);
  if (opts.edit) V._.pendingEdit = { kind: 'intake', id: 'i' };
  V.viewIntake();
  const q = (selector) => env.view.querySelector(selector);
  return { ...env, S, V, q,
    field: (name) => q('input[data-is-field="' + name + '"]'),
    singleField: (name) => q('[data-i="' + name + '"]'),
    save: () => q('#is-save').click(),
    pick: (field, side) => q('[data-draft-fk="' + field + '"][data-draft-pick="' + side + '"]').click()
  };
}

function recordPush() {
  const writes = [];
  return { writes, fetch: async (url, opts) => {
    if (url === '/api/push') writes.push(...JSON.parse(opts.body).records);
    throw new Error('offline');
  } };
}

function transfer(env, kg, heads = 5) {
  env.win.DairyPlan.current = () => ({ config: true });
  env.V.dairyplan.loadMilk = (opts) => {
    assert.equal(opts.read().rows[0].heads, heads);
    assert.equal(opts.apply([{ group: 'A', kg, heads, perHead: env.win.TMR.milkDpValue(kg, heads) }]), 1);
  };
  env.q('#is-dp-milk').click();
}

function type(input, value) {
  assert.ok(input);
  input.onfocus?.();
  input.value = String(value);
  input.oninput({ target: input });
}

function blockStorage(storage, shouldFail) {
  const write = storage.setItem;
  storage.setItem = (key, value) => {
    if (shouldFail(key)) throw Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
    write(key, value);
  };
  return () => { storage.setItem = write; };
}

for (const mode of ['sheet', 'refs']) {
  test(`остатки 120 и 80 требуют выбора после перезагрузок (${mode})`, async () => {
    const ls = makeMemoryStorage();
    const first = await open(row, { ls, mode });
    type(mode === 'refs' ? first.q('input[data-ir-idx]') : first.field('ref'), 120);
    const saved = { ...row, ref: 80, comment: 'с другого устройства' };
    let next = await open(saved, { ls, mode, rev: 11 });
    assert.match(normText(next.q('#is-draft-conflicts')?.textContent), /Остатки.*120.*80/);
    assert.equal((mode === 'refs' ? next.q('input[data-ir-idx]') : next.field('ref')).value, '80');
    next.save();
    assert.deepEqual(Array.from(next.S.state.outbox), []);
    next = await open(saved, { ls, mode, rev: 11 });
    next.pick('ref', 'draft');
    const { fetch, writes } = recordPush();
    next = await open(saved, { ls, mode, rev: 11, fetch });
    assert.equal(next.q('#is-draft-conflicts'), null);
    next.save();
    assert.equal(next.S.getRec('i').rev, 11);
    assert.equal(next.S.getRec('i').data.ref, 120);
    assert.equal(next.S.getRec('i').data.comment, 'с другого устройства');
    await next.S.sync();
    assert.deepEqual(writes.map((record) => [record.rev, record.data.ref]), [[11, 120]]);
  });
}

test('полный отказ хранилища сохраняет черновик и повторяет тот же пакет', async () => {
  const env = await open(row, { persist: true });
  type(env.field('fed'), 280);
  const bound = 'tmr.intakeSheetDraft.bound';
  const oldDraft = env.localStorage.getItem(bound);
  assert.ok(oldDraft);
  const restore = blockStorage(env.localStorage, () => true);
  env.save();
  const initialOp = env.S.state.recs.i.opId;
  env.save();
  assert.equal(env.S.state.recs.i.opId, initialOp);
  assert.equal(env.V.isDirty(), true);
  assert.equal(env.localStorage.getItem(bound), oldDraft);
  assert.ok(env.toasts.every((msg) => !/Сохранено|всё уже сохранено/.test(msg)));
  restore();
  env.save();
  assert.equal(env.S.state.recs.i.opId, initialOp);
  assert.equal(env.V.isDirty(), false);
  assert.equal(env.S.intakeDraft('sheet'), null);
  const reload = await open(null, { ls: env.localStorage });
  assert.equal(reload.S.getRec('i').data.fed, 280);
});

test('подтверждённый перенос сохраняет исходные кг и предлагает пересчёт головы после открытия', async () => {
  const confirms = [];
  const env = await open(row, { confirm: (msg) => { confirms.push(msg); return true; } });
  const kg = 150.017;
  transfer(env, kg);
  env.save();
  const data = env.S.getRec('i').data;
  assert.deepEqual({ ...data.milkDp }, { kg, heads: 5 });
  assert.equal(env.S.intakeCalcOf(env.S.getRec('i')).milkPair[0], kg);
  const again = await open(data, { confirm: (msg) => { confirms.push(msg); return true; } });
  type(again.field('heads'), 6);
  again.save();
  const saved = again.S.getRec('i').data;
  assert.equal(saved.milk, 25);
  assert.deepEqual({ ...saved.milkDp }, { kg, heads: 6 });
  const calc = again.S.intakeCalcOf(again.S.getRec('i'));
  assert.equal(calc.milkSource, 'manual');
  assert.equal(calc.fePair[0], kg);
  assert.ok(confirms.some((msg) => /DairyPlan.*150[,.]017.*6.*25/s.test(msg)));
});

test('после переноса до записи и повторного открытия черновика пересчёт можно отклонить', async () => {
  let accept = false;
  const ls = makeMemoryStorage();
  let env = await open(row, { ls });
  transfer(env, 150);
  type(env.field('heads'), 6);
  assert.match(normText(env.q('[data-dp-milk-from]').textContent), /6 гол. = 25/);
  assert.doesNotMatch(env.q('tr[data-is-row]').textContent, /FE [0-9]/);
  env = await open(row, { ls, mode: 'refs', confirm: () => accept });
  env.save();
  assert.equal(env.S.getRec('i').data.milk, undefined);
  assert.equal(env.S.intakeDraft('sheet').rows[0].milkDp.kg, 150);
  assert.equal(env.V.isDirty(), true);
  accept = true;
  env.save();
  assert.equal(env.S.getRec('i').data.heads, 6);
  assert.equal(env.S.getRec('i').data.milk, 25);
  assert.deepEqual({ ...env.S.getRec('i').data.milkDp }, { kg: 150, heads: 6 });
});

test('одиночный ввод сохраняет привязку при правке комментария и блокирует непригодные головы', async () => {
  const linked = { ...row, milk: 30, milkDp: { kg: 150, heads: 5 } };
  let env = await open(linked, { edit: true });
  type(env.q('#i-comment'), 'новое примечание');
  env.q('#i-save').click();
  const data = env.S.getRec('i').data;
  assert.equal(data.comment, 'новое примечание');
  assert.deepEqual({ ...data.milkDp }, linked.milkDp);
  env = await open(data, { edit: true });
  for (const badHeads of [1, 2.5, '']) {
    type(env.singleField('heads'), badHeads);
    env.q('#i-save').click();
    assert.equal(env.S.getRec('i').data.heads, 5);
    assert.equal(env.V.isDirty(), true);
    assert.match(env.toasts.at(-1), /нельзя пересчитать/);
  }
  type(env.singleField('heads'), 6);
  env.q('#i-save').click();
  assert.equal(env.S.getRec('i').data.milk, 25);
  assert.deepEqual({ ...env.S.getRec('i').data.milkDp }, { kg: 150, heads: 6 });
});

for (const mode of ['sheet', 'single']) {
  test(`ручная замена тем же числом и очистка снимают привязку (${mode})`, async () => {
    const linked = { ...row, milk: 30, milkDp: { kg: 150, heads: 5 } };
    for (const value of [30, '']) {
      const { fetch, writes } = recordPush();
      const env = await open(linked, { edit: mode === 'single', fetch });
      type(mode === 'single' ? env.singleField('milk') : env.field('milk'), value);
      const save = mode === 'single' ? () => env.q('#i-save').click() : env.save;
      save();
      assert.equal(env.S.getRec('i').data.milkDp, null, 'явное снятие привязки в очереди до ACK');
      assert.equal(env.S.getRec('i').data.milk, value || undefined);
      await env.S.sync();
      assert.deepEqual(writes.map((record) => record.data.milkDp), [null]);
    }
  });
}

test('отказ одного кэша при сохранённой очереди не оставляет ложное предупреждение формы', async () => {
  const env = await open(row, { persist: true, mode: 'refs' });
  type(env.q('input[data-ir-idx]'), 80);
  const restore = blockStorage(env.localStorage, (k) => ['tmr.recs', 'tmr.outbox', 'tmr.rev'].includes(k));
  env.save();
  assert.equal(env.S.state.storageError, true);
  assert.equal(env.S.hasVolatilePending(), false);
  assert.equal(env.V.isDirty(), false);
  assert.equal(env.S.intakeDraft('sheet'), null);
  assert.match(env.toasts.at(-1), /Сохранено групп: 1/);
  restore();
  const reload = await open(null, { ls: env.localStorage, mode: 'refs' });
  assert.equal(reload.S.getRec('i').data.ref, 80);
});

test('отказ S.save в новой одиночной строке оставляет черновик и не выдаёт новый ID при повторе', async () => {
  const env = await open(null, { mode: 'single' });
  env.win.Store.state.lastGroup = 'A';
  env.V.viewIntake();
  type(env.singleField('heads'), 5);
  type(env.singleField('fed'), 250);
  type(env.singleField('dm'), 50);
  type(env.singleField('ref'), 80);
  assert.ok(env.S.intakeDraft('single'));
  const restore = blockStorage(env.localStorage, () => true);
  const save = () => env.q('#i-save').click();
  save();
  const [id] = env.S.state.outbox;
  assert.ok(id);
  const opId = env.S.state.recs[id].opId;
  save();
  assert.deepEqual(Array.from(env.S.state.outbox), [id]);
  assert.equal(env.S.state.recs[id].opId, opId);
  assert.equal(env.V.isDirty(), true);
  assert.ok(env.S.intakeDraft('single'));
  assert.ok(env.toasts.every((msg) => !/Сохранено/.test(msg)));
  restore();
  save();
  assert.equal(env.V.isDirty(), false);
  assert.equal(env.S.intakeDraft('single'), null);
  const reload = await open(null, { ls: env.localStorage });
  assert.equal(reload.S.getRec(id).data.ref, 80);
});

test('черновик сверяет остатки парой, оба СВ, комментарий, головы и источник раздачи', async () => {
  const ls = makeMemoryStorage();
  const before = { ...row, fedManual: false };
  const initial = await open(before, { ls });
  initial.S.writeIntakeDraft('sheet', { date, rows: [{ ...before, existingId: 'i', baseRev: 10,
    baseUpdatedAt: 'rev-10', was: before, dirtyFields: { refNone: true, dm: true, refdm: true, comment: true, heads: true, fed: true },
    refNone: true, ref: null, dm: 52, refdm: 47, comment: 'LOCAL <текст>', heads: 6, headsEdited: true, headsSource: 'manual', fedEdited: true
  }] }, initial.S.intakeBase());
  const saved = { ...before, heads: 7, fedEstimated: true, dm: 51, refdm: 44, ref: 80, comment: 'SERVER' };
  let env = await open(saved, { ls, rev: 11, mode: 'sheet' });
  const banner = () => normText(env.q('#is-draft-conflicts')?.textContent);
  assert.match(banner(), /Остатки.*не взвешивали.*80 кг/);
  assert.match(banner(), /СВ корма.*52 %.*51 %/);
  assert.match(banner(), /СВ остатков.*47 %.*44 %/);
  assert.match(banner(), /Комментарий.*LOCAL.*SERVER/);
  assert.match(banner(), /Поголовье.*6 гол.*7 гол/);
  assert.match(banner(), /Раздача.*250 кг \(подтв\. вручную\).*250 кг \(оценка\)/);
  assert.equal(env.q('[data-draft-fk="refNone"]'), null);
  env.pick('fed', 'draft');
  env.pick('dm', 'server');
  env = await open(saved, { ls, rev: 11, mode: 'refs' });
  assert.doesNotMatch(banner(), /Раздача|СВ корма/);
  env.save();
  assert.equal(env.S.state.outbox.length, 0);
  env.pick('ref', 'draft');
  env.pick('refdm', 'draft');
  env.pick('comment', 'draft');
  env.pick('heads', 'server');
  env.save();
  assert.deepEqual({ ...env.S.getRec('i').data }, { ...row, stage: 'lact', heads: 7, ref: null, refNone: true,
    dm: 51, refdm: 47, comment: 'LOCAL <текст>' });
});

test('очистка milk на любом устройстве требует выбора, обновлённое поголовье не меняет исходных кг', async () => {
  const linked = { ...row, milk: 30, milkDp: { kg: 150, heads: 5 } };
  for (const clearing of ['draft', 'server']) {
    const ls = makeMemoryStorage();
    const initial = await open(linked, { ls });
    if (clearing === 'draft') type(initial.field('milk'), '');
    else transfer(initial, 150.017);
    const fresh = clearing === 'draft'
      ? { ...linked, heads: 6, milk: 25, milkDp: { kg: 150.017, heads: 6 } }
      : { ...row, heads: 6 };
    let env = await open(fresh, { ls, mode: 'refs', rev: 11 });
    const warning = normText(env.q('#is-draft-conflicts')?.textContent);
    assert.match(warning, /Надой.*пусто/);
    assert.match(warning, /DairyPlan/);
    env.save();
    assert.equal(env.S.state.outbox.length, 0);
    env.pick('milk', 'draft');
    env = await open(fresh, { ls, rev: 11 });
    assert.equal(env.q('#is-draft-conflicts'), null);
    env.save();
    const after = env.S.getRec('i').data;
    assert.equal(after.heads, 6);
    if (clearing === 'draft') {
      assert.equal(after.milk, undefined);
      assert.equal(after.milkDp, null);
    } else {
      assert.equal(after.milk, 25);
      assert.deepEqual({ ...after.milkDp }, { kg: 150.017, heads: 6 });
    }
  }
});

test('изменения другого поля и ACK своей строки не превращают новый ввод в конфликт', async () => {
  const ls = makeMemoryStorage();
  let env = await open(row, { ls });
  type(env.field('ref'), 80);
  env.save();
  const written = env.S.getRec('i');
  type(env.field('ref'), 120);
  const acknowledged = { ...written.data, comment: 'коллега' };
  env = await open(acknowledged, { ls, rev: 11, updatedAt: written.updatedAt });
  assert.equal(env.q('#is-draft-conflicts'), null);
  assert.equal(env.field('ref').value, '120');
  env.save();
  assert.equal(env.S.getRec('i').rev, 11);
  assert.equal(env.S.getRec('i').data.ref, 120);
  assert.equal(env.S.getRec('i').data.comment, 'коллега');
});

test('смена базы не применяет выбор со старой формы и оставляет черновик для сверки', async () => {
  const ls = makeMemoryStorage();
  const initial = await open(row, { ls });
  type(initial.field('ref'), 120);
  const other = { ...row, ref: 80 };
  const env = await open(other, { ls, rev: 11 });
  env.S.state.info.dbId = 'other';
  env.pick('ref', 'draft');
  env.save();
  assert.equal(env.S.state.outbox.length, 0);
  assert.equal(env.field('ref').value, '80');
  const reload = await open(other, { ls, rev: 11, dbId: 'other' });
  assert.equal(reload.q('#is-draft-conflicts'), null);
  assert.equal(reload.field('ref').value, '80');
  assert.equal(reload.S.intakeDraftArchives()[0].draft.rows[0].ref, 120);
});

test('новая правка другого устройства обновляет обе версии перед выбором', async () => {
  const ls = makeMemoryStorage();
  const initial = await open(row, { ls });
  type(initial.field('ref'), 120);
  const env = await open({ ...row, ref: 80 }, { ls, rev: 11 });
  env.S.putServerRec({ id: 'i', kind: 'intake', rev: 12, updatedAt: 'rev-12', data: { ...row, ref: 99 } });
  env.pick('ref', 'draft');
  assert.equal(env.field('ref').value, '99');
  assert.match(normText(env.q('#is-draft-conflicts')?.textContent), /120.*99/);
  env.pick('ref', 'server');
  assert.equal(env.q('#is-draft-conflicts'), null);
  assert.equal(env.S.getRec('i').data.ref, 99);
  assert.equal(env.S.state.outbox.length, 0);
});

test('новые исходные килограммы предлагают замену даже при том же округлённом надое', async () => {
  const env = await open(row);
  const milkPlan = env.win.DairyPlan.milkPlan;
  const previous = { group: 'A', heads: 5, milk: 30, milkDp: { kg: 150, heads: 5 } };
  const planned = (kg) => milkPlan({ status: 'ready', rows: [{ group: 'A', kg }] }, [previous])[0];
  assert.equal(planned(150).state, 'same');
  assert.equal(planned(150.017).perHead, 30);
  assert.equal(planned(150.017).state, 'replace');
});

// ---------- Чужая правка приходит в уже открытую форму ----------

/** Таймеры открытой формы по требованию теста: стенд по умолчанию их не запускает. */
function manualTimers(env) {
  let queue = [];
  env.win.setTimeout = (fn) => { queue.push(fn); return queue.length; };
  env.win.clearTimeout = (id) => { if (id) queue[id - 1] = null; };
  return () => {
    const due = queue.slice();
    queue.forEach((_, i) => { queue[i] = null; });
    due.forEach((fn) => fn?.());
  };
}

const arrive = (env, rev, data, id = 'i') => env.S.putServerRec({ id, kind: 'intake', rev, updatedAt: 'rev-' + rev, data: { ...data } });
const refInput = (env, mode) => mode === 'refs' ? env.q('input[data-ir-idx]') : env.field('ref');
const banner = (env) => normText(env.q('#is-draft-conflicts')?.textContent || '');

for (const mode of ['sheet', 'refs']) {
  for (const initial of [undefined, 100]) {
    test(`открытая форма: 80 пришли до кнопки, прежнее ${initial ?? 'пусто'} (${mode})`, async () => {
      const before = { ...row };
      if (initial === undefined) delete before.ref;
      else before.ref = initial;
      const env = await open(before, { mode });
      type(refInput(env, mode), 120);
      arrive(env, 11, { ...before, ref: 80 });
      env.save();
      assert.deepEqual(Array.from(env.S.state.outbox), [], '80 не заменяется без выбора');
      assert.equal(env.S.getRec('i').data.ref, 80);
      assert.match(banner(env), /Остатки.*120.*80/);
      assert.equal(env.S.intakeDraft('sheet').rows[0].draftConflicts.ref.draftVal, 120, 'набранное не потеряно');
      // После показа расхождения пришла ещё версия: прежний выбор не действует.
      arrive(env, 12, { ...before, ref: 99 });
      env.pick('ref', 'draft');
      assert.match(banner(env), /120.*99/);
      env.pick('ref', 'draft');
      assert.equal(env.q('#is-draft-conflicts'), null);
      // И после выбора: новая версия снова требует решения уже при сохранении.
      arrive(env, 13, { ...before, ref: 70 });
      env.save();
      assert.deepEqual(Array.from(env.S.state.outbox), []);
      assert.match(banner(env), /120.*70/);
      env.pick('ref', 'draft');
      env.save();
      assert.equal(env.S.getRec('i').data.ref, 120);
      assert.equal(env.S.getRec('i').rev, 13);
    });
  }

  test(`открытая форма: поздние данные показываются без кнопки и при курсоре в поле (${mode})`, async () => {
    const env = await open(row, { mode });
    const tick = manualTimers(env);
    env.V.viewIntake();
    const realNow = env.win.Date.now;
    type(refInput(env, mode), '80+40');
    refInput(env, mode).focus();
    arrive(env, 11, { ...row, comment: 'чужой' });
    env.win.Date.now = () => realNow() + 3000;   // набор закончен
    tick();
    assert.equal(env.q('#is-draft-conflicts'), null);
    assert.equal(refInput(env, mode).value, '80+40', 'недосчитанная сумма остаётся в поле');
    assert.equal(env.doc.activeElement, refInput(env, mode), 'курсор на месте');
    env.win.Date.now = realNow;
    type(refInput(env, mode), '80+4');
    arrive(env, 12, { ...row, ref: 80, comment: 'чужой' });
    tick();
    assert.equal(env.q('#is-draft-conflicts'), null, 'пока набирают, таблицу не перерисовываем');
    env.win.Date.now = () => realNow() + 3000;
    tick();
    assert.match(banner(env), /Остатки.*84.*80/);
    assert.equal(refInput(env, mode).value, '80');
    assert.equal(env.S.state.outbox.length, 0);
  });
}

test('открытая форма: непересекающиеся правки объединяются без вопроса по всем защищаемым полям', async () => {
  const theirs = { heads: 7, fed: 300, dm: 52, ref: 70, refdm: 40, milk: 33, comment: 'чужой' };
  for (const field of ['heads', 'fed', 'dm', 'ref', 'refdm', 'milk']) {
    const env = await open(row);
    const mine = field === 'heads' ? 6 : theirs[field] - 1;
    type(env.field(field), mine);
    const other = field === 'comment' || field === 'ref' ? 'fed' : 'ref';
    arrive(env, 11, { ...row, [other]: theirs[other], comment: 'чужой' });
    env.save();
    const data = env.S.getRec('i').data;
    assert.equal(env.q('#is-draft-conflicts'), null, field);
    assert.deepEqual([data[field], data[other], data.comment], [mine, theirs[other], 'чужой'], field);
  }
  for (const field of ['heads', 'fed', 'dm', 'ref', 'refdm', 'milk']) {
    const env = await open(row);
    type(env.field(field), field === 'heads' ? 6 : theirs[field] - 1);
    arrive(env, 11, { ...row, [field]: theirs[field] });
    env.save();
    assert.equal(env.S.state.outbox.length, 0, field);
    assert.equal(env.q('[data-draft-fk="' + field + '"][data-draft-pick="draft"]') !== null, true, field);
    assert.equal(env.S.getRec('i').data[field], theirs[field], field);
  }
});

test('открытая форма: чужой комментарий требует выбора только если отличается от своего', async () => {
  const env = await open(null, { mode: 'sheet' });
  const ls = env.localStorage;
  const first = await open(row, { ls });
  first.S.writeIntakeDraft('sheet', { date, rows: [{ ...row, existingId: 'i', baseRev: 10, baseUpdatedAt: 'rev-10', was: row,
    comment: 'мой', dirtyFields: { comment: true } }] }, first.S.intakeBase());
  const again = await open(row, { ls });
  arrive(again, 11, { ...row, comment: 'чужой' });
  again.save();
  assert.equal(again.S.state.outbox.length, 0);
  assert.match(banner(again), /Комментарий.*мой.*чужой/);
});

test('открытая форма: перенос 150 кг не теряется, чужие 6 голов предлагают 25 кг', async () => {
  const confirms = [];
  const env = await open(row, { confirm: (msg) => { confirms.push(msg); return true; } });
  transfer(env, 150);
  arrive(env, 11, { ...row, heads: 6 });
  env.save();
  const data = env.S.getRec('i').data;
  assert.deepEqual([data.heads, data.milk], [6, 25]);
  assert.deepEqual({ ...data.milkDp }, { kg: 150, heads: 6 });
  assert.ok(confirms.some((msg) => /6 гол\. = 25/.test(msg)));
});

test('открытая форма: новая запись с другого устройства за эти сутки не перекрывается набранным', async () => {
  const env = await open(null, { mode: 'refs' });
  type(env.q('input[data-ir-idx]'), 120);
  arrive(env, 11, { ...row, ref: 80 }, 'other');
  env.save();
  assert.equal(env.S.state.outbox.length, 0);
  assert.match(banner(env), /Остатки.*120.*80/);
});

test('перед сохранением ждём первую синхронизацию, но не бесконечно и не без связи', async () => {
  // Данные пришли, пока ждали: записывать без выбора нечего.
  let env = await open(row);
  let tick = manualTimers(env);
  type(env.field('ref'), 120);
  env.S.state.busy = true;
  env.save();
  env.save();
  assert.equal(env.q('#is-save').disabled, true);
  assert.equal(env.S.state.outbox.length, 0);
  arrive(env, 11, { ...row, ref: 80 });
  env.S.state.busy = false;
  tick();
  assert.equal(env.S.state.outbox.length, 0);
  assert.match(banner(env), /120.*80/);
  assert.equal(env.q('#is-save').disabled, false);

  // Сеть зависла: после предела сохраняем на устройстве.
  env = await open(row);
  tick = manualTimers(env);
  type(env.field('ref'), 120);
  env.S.state.busy = true;
  env.save();
  for (let i = 0; i < 60; i++) tick();
  assert.equal(env.S.getRec('i').data.ref, 120);

  // Связи заведомо нет: сохраняем сразу.
  env = await open(row);
  type(env.field('ref'), 120);
  env.S.state.busy = true;
  env.S.state.online = false;
  env.save();
  assert.equal(env.S.getRec('i').data.ref, 120);

  // Короткая отправка своих записей при живой связи не задерживает.
  env = await open(row);
  type(env.field('ref'), 120);
  env.S.state.busy = true;
  env.S.state.online = true;
  env.save();
  assert.equal(env.S.getRec('i').data.ref, 120);
});

test('смена базы во время ожидания ничего не записывает и оставляет черновик', async () => {
  const env = await open(row);
  const tick = manualTimers(env);
  type(env.field('ref'), 120);
  env.S.state.busy = true;
  env.save();
  env.S.state.epoch = '2';
  env.S.state.busy = false;
  tick();
  assert.equal(env.S.state.outbox.length, 0);
  assert.equal(env.S.getRec('i').data.ref, 60);
  assert.ok(env.localStorage.getItem('tmr.intakeSheetDraft.bound'));
});
