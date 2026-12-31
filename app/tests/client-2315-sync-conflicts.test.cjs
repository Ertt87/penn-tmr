'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', '..');
const STATIC = path.join(__dirname, '..', 'static');
const src = (name) => fs.readFileSync(path.join(STATIC, name + '.js'), 'utf8');

function scratchRoot() {
  const base = process.env.BB_THREAD_STORAGE || path.join(os.tmpdir(), 'tmr-client-2315');
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, 'sync-2315-'));
}

// Живой мост к реальному Python-серверу (app/srv/db.py, validator.py, merge.py, backups.py) во временной БД.
function startRealBackend() {
  const dir = scratchRoot();
  const py = `
import json, os, sys
from pathlib import Path
folder = Path(sys.argv[1])
os.environ.update(
    TMR_LOCAL_ONLY='1',
    TMR_DATA_DIR=str(folder),
    TMR_CONFIG_PATH=str(folder / 'empty.json'),
    TMR_NO_UPDATE_CHECK='1',
    TMR_QUIET='1',
)
sys.path[:0] = [sys.argv[2]]
from srv import db, backups, state
assert Path(state.DB_PATH).parent == folder
db.init_db()

def respond(status, payload):
    sys.stdout.write(json.dumps([status, payload], ensure_ascii=False) + '\\n')
    sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    url = req.get('url', '')
    body = req.get('body')
    try:
        if url == '/api/info':
            with db.db_tx(write=False) as con:
                respond(200, {'version': state.VERSION, 'dbId': db.db_id(con), 'epoch': db.db_epoch(con)})
        elif url.startswith('/api/sync?since='):
            since = int(url.split('since=')[1])
            respond(200, db.sync_since(since))
        elif url == '/api/push':
            if body.get('client') != state.VERSION:
                raise state.HttpError('version mismatch', 426)
            res = db.push(
                body.get('records') or [],
                require_binding=True,
                expected_db_id=body.get('expectedDbId'),
                expected_epoch=body.get('expectedEpoch'),
                expected_min_rev=body.get('expectedRev'),
            )
            respond(200, res)
        elif url == '/api/trash':
            respond(200, db.trash_records())
        elif url.startswith('/api/history?id='):
            rid = url.split('id=', 1)[1]
            respond(200, db.record_history(rid))
        elif url == '/api/restore':
            res = db.restore_record(
                body['id'],
                body.get('rev'),
                str(body.get('author') or ''),
                expected_db_id=body.get('expectedDbId'),
                expected_epoch=body.get('expectedEpoch'),
                expected_min_rev=body.get('expectedRev'),
                replace=body.get('replace'),
                op_id=body.get('opId'),
            )
            respond(200, res)
        elif url == '/__backup':
            name = os.path.basename(backups.backup_db(prefix='tmr-manual', force=True))
            respond(200, {'name': name})
        elif url == '/__restore_backup':
            respond(200, backups.restore_backup_file(body['name']))
        elif url == '/__reinit':
            db.init_db()
            respond(200, {'ok': True})
        else:
            respond(404, {'error': 'unknown url: ' + url})
    except state.HttpError as e:
        payload = dict(getattr(e, 'payload', ()), error=str(e))
        respond(e.status, payload)
    except Exception as e:
        respond(500, {'error': repr(e)})
`;
  const proc = spawn('python', ['-u', '-c', py, dir, path.join(ROOT, 'app')], {
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d.toString(); });
  const rl = readline.createInterface({ input: proc.stdout });
  const queue = [];
  rl.on('line', (line) => {
    const next = queue.shift();
    if (next) next.resolve(JSON.parse(line));
  });
  proc.on('exit', (code) => {
    while (queue.length) queue.shift().reject(new Error('Python bridge exited ' + code + ': ' + stderr));
  });
  const call = (url, body = null) => new Promise((resolve, reject) => {
    queue.push({ resolve, reject });
    proc.stdin.write(JSON.stringify({ url, body }) + '\n');
  });
  const close = () => {
    try { proc.stdin.end(); } catch (e) {}
    try { proc.kill(); } catch (e) {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  };
  return { call, close, dir };
}

function makeLS() {
  const m = new Map();
  return {
    get length() { return m.size; },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k)
  };
}

async function openClient(backend, { ls = makeLS(), user = 'A', intercept = null } = {}) {
  const toasts = [];
  const beacons = [];
  const win = {
    localStorage: ls,
    console,
    crypto: require('node:crypto').webcrypto,
    Blob: class Blob { constructor(parts) { this.text = parts.join(''); } },
    navigator: {
      sendBeacon(url, blob) {
        beacons.push({ url, body: JSON.parse(blob.text) });
        return true;
      }
    },
    setTimeout() {},
    clearTimeout() {},
    document: {
      getElementById(id) {
        if (id === 'toast') return { set textContent(v) { toasts.push(v); }, classList: { add() {}, remove() {} } };
        return null;
      }
    },
    async fetch(url, opts = {}) {
      const body = opts.body ? JSON.parse(opts.body) : null;
      if (intercept) {
        const custom = await intercept(url, body, () => backend.call(url, body));
        if (custom) return custom;
      }
      const [status, payload] = await backend.call(url, body);
      return { ok: status < 400, status, text: async () => JSON.stringify(payload) };
    }
  };
  win.window = win;
  vm.createContext(win);
  for (const name of ['core', 'storage', 'store']) {
    vm.runInContext(src(name), win, { filename: name + '.js' });
  }
  await win.Store.ready;
  win.Store.state.user = user;
  await win.Store.sync();
  return { win, store: win.Store, ls, toasts, beacons };
}

const intakeData = (kg, ref = 100) => ({ date: '2026-12-01', group: 'A', heads: 50, fed: kg, dm: 50, ref, milk: 20 });

test('V02: идемпотентный opId при повторе, sendBeacon и равном значении не откатывает свежую правку, а старая квитанция не очищает новую', async () => {
  const backend = startRealBackend();
  try {
    const lsB = makeLS();
    const pushesB = [];
    let dropFirstPush = false;
    const clientA = await openClient(backend, { user: 'A' });
    let clientB = await openClient(backend, {
      ls: lsB, user: 'B',
      async intercept(url, body, forward) {
        if (url === '/api/push') {
          pushesB.push(body);
          if (dropFirstPush) {
            dropFirstPush = false;
            await forward(); // сервер принял запись (значение уже совпало!), но ответ потерян
            throw new Error('network lost');
          }
        }
        return null;
      }
    });

    // Начало: 100 кг остаток
    clientA.store.save({ id: 'i1', kind: 'intake', data: intakeData(1800, 100) });
    await clientA.store.sync();
    await clientB.store.sync();

    // A ставит 120 кг
    clientA.store.save({ id: 'i1', kind: 'intake', data: intakeData(1800, 120), rev: clientA.store.revOf('i1') });
    await clientA.store.sync();

    // B (не зная о правке A) тоже вводит 120 кг; ответ теряется после принятия сервером
    dropFirstPush = true;
    clientB.store.save({ id: 'i1', kind: 'intake', data: intakeData(1800, 120), rev: clientB.store.revOf('i1') });
    const opIdFirst = clientB.store.state.recs.i1.opId;
    assert.match(opIdFirst, /^[A-Za-z0-9._-]{1,80}$/);
    await clientB.store.sync();
    assert.deepEqual(Array.from(clientB.store.state.outbox), ['i1']);

    // sendBeacon уходит с тем же opId
    clientB.store.sendBeaconNow();
    assert.equal(clientB.beacons.length, 1);
    assert.equal(clientB.beacons[0].body.records[0].opId, opIdFirst);

    // A тем временем обновляет остаток до 135 кг, сервер перезапускает init_db
    clientA.store.save({ id: 'i1', kind: 'intake', data: intakeData(1800, 135), rev: clientA.store.revOf('i1') });
    await clientA.store.sync();
    await backend.call('/__reinit');

    // Вкладка B переоткрывается и повторяет отправку из localStorage с тем же opId
    clientB = await openClient(backend, {
      ls: lsB, user: 'B',
      async intercept(url, body) { if (url === '/api/push') pushesB.push(body); return null; }
    });
    assert.equal(pushesB.length, 2);
    assert.equal(pushesB[1].records[0].opId, opIdFirst, 'Повтор обязан сохранить тот же opId');
    assert.equal(clientB.store.state.outbox.length, 0);
    assert.equal(clientB.store.getRec('i1').data.ref, 135, 'Повтор не должен откатывать 135 к 120');

    // Старая квитанция в полёте не должна очищать более свежую правку с новым opId
    let releaseSlow, startedSlow;
    const waitStart = new Promise((r) => { startedSlow = r; });
    const slowGate = new Promise((r) => { releaseSlow = r; });
    const clientC = await openClient(backend, {
      user: 'C',
      async intercept(url, body, forward) {
        if (url === '/api/push' && body.records[0].data.ref === 140) {
          startedSlow();
          const [st, pl] = await forward();
          await slowGate;
          return { ok: st < 400, status: st, text: async () => JSON.stringify(pl) };
        }
        return null;
      }
    });
    clientC.store.save({ id: 'i1', kind: 'intake', data: intakeData(1800, 140), rev: clientC.store.revOf('i1') });
    const inflight = clientC.store.sync();
    await waitStart;
    clientC.store.save({ id: 'i1', kind: 'intake', data: intakeData(1800, 155), rev: clientC.store.revOf('i1') });
    releaseSlow();
    await inflight;
    assert.deepEqual(Array.from(clientC.store.state.outbox), ['i1'], 'Свежая правка осталась в очереди');
    assert.equal(clientC.store.getRec('i1').data.ref, 155);
    await clientC.store.sync();
    await clientA.store.sync();
    assert.equal(clientA.store.getRec('i1').data.ref, 155);
  } finally {
    backend.close();
  }
});

test('V06: параллельное добавление проб объединяется, а спорная проба или повторность СВ даёт разрешимый конфликт', async () => {
  const backend = startRealBackend();
  try {
    const clientA = await openClient(backend, { user: 'A' });
    const clientB = await openClient(backend, { user: 'B' });

    const s1 = { id: 'smp_1', point: 1, type: 'fresh', w: [50, 200, 200, 240] };
    const s2 = { id: 'smp_2', point: 2, type: 'fresh', w: [55, 205, 195, 245] };
    const s3 = { id: 'smp_3', point: 3, type: 'fresh', w: [60, 210, 190, 240] };
    clientA.store.save({ id: 'sess1', kind: 'session', data: { date: '2026-12-22', group: 'A', loadNo: 1, kind: 'TMR', samples: [s1] } });
    await clientA.store.sync();
    await clientB.store.sync();

    // Оба добавляют разные пробы от одной ревизии
    clientA.store.save({ id: 'sess1', kind: 'session', rev: clientA.store.revOf('sess1'),
      data: { date: '2026-12-22', group: 'A', loadNo: 1, kind: 'TMR', samples: [s1, s2] } });
    await clientA.store.sync();

    clientB.store.save({ id: 'sess1', kind: 'session', rev: clientB.store.revOf('sess1'),
      data: { date: '2026-12-22', group: 'A', loadNo: 1, kind: 'TMR', samples: [s1, s3] } });
    await clientB.store.sync();

    assert.deepEqual(Array.from(clientB.store.getRec('sess1').data.samples.map((x) => x.id)).sort(), ['smp_1', 'smp_2', 'smp_3']);
    assert.equal(clientB.store.syncConflicts().length, 0);

    // Оба по-разному правят одну пробу smp_1 -> сервер фиксирует конфликт samples, клиент сохраняет и разрешает его
    await clientA.store.sync();
    const baseRev = clientA.store.revOf('sess1');
    const curSamplesA = JSON.parse(JSON.stringify(clientA.store.getRec('sess1').data.samples));
    const curSamplesB = JSON.parse(JSON.stringify(clientB.store.getRec('sess1').data.samples));
    curSamplesA[0].w = [70, 200, 200, 240];
    curSamplesB[0].w = [90, 200, 200, 240];
    clientA.store.save({ id: 'sess1', kind: 'session', rev: baseRev, data: { ...clientA.store.getRec('sess1').data, samples: curSamplesA } });
    await clientA.store.sync();
    clientB.store.save({ id: 'sess1', kind: 'session', rev: baseRev, data: { ...clientB.store.getRec('sess1').data, samples: curSamplesB } });
    await clientB.store.sync();

    const conflicts = clientB.store.syncConflicts();
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].code, 'samples');
    assert.equal(clientB.store.getRec('sess1').data.samples.find((x) => x.id === 'smp_1').w[0], 70);
    // Оператор выбирает «вернуть мой вариант» -> /api/restore с altRev
    await clientB.store.resolveSyncConflict(conflicts[0].id, 'restore_mine', []);
    assert.equal(clientB.store.syncConflicts().length, 0);
    assert.equal(clientB.store.getRec('sess1').data.samples.find((x) => x.id === 'smp_1').w[0], 90);

    // Также проверяем конфликт повторностей СВ (conflict.code === 'reps')
    clientA.store.save({
      id: 'dm_rep1', kind: 'dm',
      data: { date: '2026-12-22', feed: 'Силос 1', crop: 'Кукурузный силос', storage: 'bunker', method: 'dry', dm: 35, reps: [{ tare: 10, wet: 110, dry: 45 }] }
    });
    await clientA.store.sync();
    await clientB.store.sync();
    const dmRev = clientA.store.revOf('dm_rep1');
    clientA.store.save({
      id: 'dm_rep1', kind: 'dm', rev: dmRev,
      data: { date: '2026-12-22', feed: 'Силос 1', crop: 'Кукурузный силос', storage: 'bunker', method: 'dry', dm: 36, reps: [{ tare: 10, wet: 110, dry: 46 }] }
    });
    await clientA.store.sync();
    clientB.store.save({
      id: 'dm_rep1', kind: 'dm', rev: dmRev,
      data: { date: '2026-12-22', feed: 'Силос 1', crop: 'Кукурузный силос', storage: 'bunker', method: 'dry', dm: 38, reps: [{ tare: 10, wet: 110, dry: 48 }], comment: 'изм B' }
    });
    await clientB.store.sync();
    const dmConf = clientB.store.syncConflicts().find((c) => c.recId === 'dm_rep1');
    assert.ok(dmConf, 'Должен зафиксироваться конфликт повторностей СВ');
    assert.equal(dmConf.code, 'reps');
    assert.equal(clientB.store.getRec('dm_rep1').data.dm, 36);
    assert.equal(clientB.store.getRec('dm_rep1').data.comment, 'изм B');
    await clientB.store.resolveSyncConflict(dmConf.id, 'restore_mine', []);
    assert.equal(clientB.store.getRec('dm_rep1').data.dm, 38);
  } finally {
    backend.close();
  }
});

test('V07: повтор и устаревшая сводка Kepler не перетирают свежую сводку с 3 замесами', async () => {
  const backend = startRealBackend();
  try {
    const lsA = makeLS();
    let dropFirst = true;
    const kpData = (n) => ({
      date: '2026-12-01', tier: 'B', groups: [],
      batches: Array.from({ length: n }, (_, i) => ({ pid: String(i), loadKg: 1000, grps: [] }))
    });
    let clientA = await openClient(backend, {
      ls: lsA, user: 'A',
      async intercept(url, body, forward) {
        if (url === '/api/push' && dropFirst) {
          dropFirst = false;
          await forward();
          throw new Error('lost response');
        }
        return null;
      }
    });
    const clientB = await openClient(backend, { user: 'B' });
    const clientC = await openClient(backend, { user: 'C' });

    // A отправляет 2 замеса, ответ теряется
    clientA.store.save({ id: 'kp_2026-12-01', kind: 'kepler_day', data: kpData(2) });
    await clientA.store.sync();
    // B видит 2 замеса и обновляет до 3 замесов
    await clientB.store.sync();
    await clientC.store.sync(); // C запомнил ревизию с 2 замесами
    clientB.store.save({ id: 'kp_2026-12-01', kind: 'kepler_day', rev: clientB.store.revOf('kp_2026-12-01'), data: kpData(3) });
    await clientB.store.sync();

    // Повтор A (тот же opId) возвращает 3 замеса, не откатывает!
    clientA = await openClient(backend, { ls: lsA, user: 'A' });
    assert.equal(clientA.store.getRec('kp_2026-12-01').data.batches.length, 3);
    assert.equal(clientA.store.state.outbox.length, 0);

    // Отставший C шлёт 2 замеса от старой ревизии -> конфликт kepler_stale, на сервере остаются 3 замеса
    clientC.store.save({ id: 'kp_2026-12-01', kind: 'kepler_day', rev: clientC.store.revOf('kp_2026-12-01'), data: kpData(2) });
    await clientC.store.sync();
    assert.equal(clientC.store.getRec('kp_2026-12-01').data.batches.length, 3);
    assert.equal(clientC.store.syncConflicts().some((c) => c.code === 'kepler_stale'), true);

    // Явная замена от актуальной ревизии (3 -> 2) проходит штатно
    await clientB.store.sync();
    clientB.store.save({ id: 'kp_2026-12-01', kind: 'kepler_day', rev: clientB.store.revOf('kp_2026-12-01'), data: kpData(2) });
    await clientB.store.sync();
    assert.equal(clientB.store.getRec('kp_2026-12-01').data.batches.length, 2);
  } finally {
    backend.close();
  }
});

test('V08: восстановление из открытой корзины при конкуренте требует подтверждения по ID и rev конкурента', async () => {
  const backend = startRealBackend();
  try {
    const clientA = await openClient(backend, { user: 'A' });
    const clientB = await openClient(backend, { user: 'B' });

    // Создаём и удаляем old (1800 кг)
    clientA.store.save({ id: 'old', kind: 'intake', data: intakeData(1800) });
    await clientA.store.sync();
    clientA.store.save({ id: 'old', kind: 'intake', data: intakeData(1800), deleted: true, rev: clientA.store.revOf('old') });
    await clientA.store.sync();

    // Открываем корзину на снимке rev=2
    const trashSnap = await clientA.store.api('/api/trash');
    assert.equal(trashSnap.records.length, 1);

    // Коллега B создаёт новую ведомость new (1900 кг) за те же сутки и группу
    clientB.store.save({ id: 'new', kind: 'intake', data: intakeData(1900) });
    await clientB.store.sync();
    const compRev = clientB.store.revOf('new');

    // Первая попытка с replace: [] получает HTTP 422 restore_conflict с данными конкурента
    await assert.rejects(
      clientA.store.restoreFromSnapshot(trashSnap, { id: 'old', replace: [], opId: clientA.store.newOpId() }),
      (err) => {
        assert.equal(err.status, 422);
        assert.equal(err.code, 'restore_conflict');
        assert.equal(err.conflicts[0].id, 'new');
        assert.equal(err.conflicts[0].rev, compRev);
        assert.equal(err.conflicts[0].record.data.fed, 1900);
        return true;
      }
    );
    // Конкурент всё ещё активен!
    await clientB.store.sync();
    assert.equal(clientB.store.getRec('new').data.fed, 1900);
    assert.equal(clientB.store.getRec('old'), null);

    // Если конкурент изменился ещё раз после показа конфликта, старое подтверждение отклоняется
    clientB.store.save({ id: 'new', kind: 'intake', data: intakeData(1950), rev: compRev });
    await clientB.store.sync();
    const compRev2 = clientB.store.revOf('new');
    await assert.rejects(
      clientA.store.restoreFromSnapshot(trashSnap, { id: 'old', replace: [{ id: 'new', rev: compRev }], opId: clientA.store.newOpId() }),
      (err) => err.status === 422 && err.code === 'restore_conflict' && err.conflicts[0].rev === compRev2
    );

    // Подтверждение с актуальными id и rev конкурента восстанавливает old и переносит new в корзину
    const res = await clientA.store.restoreFromSnapshot(trashSnap, {
      id: 'old', replace: [{ id: 'new', rev: compRev2 }], opId: clientA.store.newOpId()
    });
    assert.equal(res.ok, true);
    await clientA.store.sync();
    assert.equal(clientA.store.getRec('old').data.fed, 1800);
    assert.equal(clientA.store.getRec('new'), null);
  } finally {
    backend.close();
  }
});

test('V09: загрузка JSON сверяет свежие версии, отличает замену от добавления, ловит конфликт и не пишет в новую БД', async () => {
  const backend = startRealBackend();
  try {
    const clientA = await openClient(backend, { user: 'A' });
    const clientB = await openClient(backend, { user: 'B' });

    // В базе сначала 1800 кг (это же в JSON-копии)
    clientA.store.save({ id: 'i1', kind: 'intake', data: intakeData(1800, 90) });
    await clientA.store.sync();
    await clientB.store.sync();
    const jsonRecords = [
      JSON.parse(JSON.stringify(clientA.store.getRec('i1'))),
      { id: 'w_new', kind: 'walk', data: { date: '2026-12-01', group: 'A', chewing: 12, resting: 8 } }
    ];

    // Пока вкладка A отстала, B записал 9000 кг
    clientB.store.save({ id: 'i1', kind: 'intake', data: intakeData(9000, 450), rev: clientB.store.revOf('i1') });
    await clientB.store.sync();

    // prepareJsonImport сначала синхронизируется и видит свежие 9000 кг
    const plan = await clientA.store.prepareJsonImport(jsonRecords);
    assert.equal(plan.different.length, 1);
    assert.equal(plan.different[0].current.data.fed, 9000);
    assert.equal(plan.added.length, 1);

    // Режим add_only не трогает 9000 кг и добавляет только w_new
    const addRes = await clientA.store.executeJsonReplace(plan, { mode: 'add_only' });
    assert.equal(addRes.ok, true);
    assert.equal(clientA.store.getRec('i1').data.fed, 9000);
    assert.ok(clientA.store.getRec('w_new'));

    // Снова готовим план для замены; до подтверждения B успевает поменять на 9500 кг -> 422 replace_conflict
    const plan2 = await clientA.store.prepareJsonImport(jsonRecords);
    clientB.store.save({ id: 'i1', kind: 'intake', data: intakeData(9500, 450), rev: clientB.store.revOf('i1') });
    await clientB.store.sync();
    const freshRev = clientB.store.revOf('i1');

    let serverConflicts = null;
    await assert.rejects(
      clientA.store.executeJsonReplace(plan2, { mode: 'replace' }),
      (err) => {
        assert.equal(err.status, 422);
        assert.equal(err.code, 'replace_conflict');
        serverConflicts = err.conflicts;
        return true;
      }
    );
    assert.equal(serverConflicts[0].rev, freshRev);

    // После подтверждения с новой baseRev = freshRev сервер реально заменяет 9500 -> 1800
    const repRes = await clientA.store.executeJsonReplace(plan2, {
      mode: 'replace', revOverrides: { i1: freshRev }
    });
    assert.equal(repRes.ok, true);
    await clientB.store.sync();
    assert.equal(clientB.store.getRec('i1').data.fed, 1800);

    // При смене эпохи БД между prepare и execute замена отклоняется с 409 и не применяется в новую БД
    const jsonChanged = [
      { id: 'i1', kind: 'intake', data: intakeData(1700, 85) }
    ];
    const plan3 = await clientA.store.prepareJsonImport(jsonChanged);
    assert.equal(plan3.different.length, 1);
    const [, bk] = await backend.call('/__backup');
    await backend.call('/__restore_backup', { name: bk.name });
    await assert.rejects(
      clientA.store.executeJsonReplace(plan3, { mode: 'replace' }),
      (err) => err.status === 409
    );
    await clientB.store.sync();
    assert.equal(clientB.store.getRec('i1').data.fed, 1800);
  } finally {
    backend.close();
  }
});

test('V12 и повтор ошибок/карантина: поздняя правка не оживляет удалённую запись молча, а повтор ошибки не перетирает новую чужую правку', async () => {
  const backend = startRealBackend();
  try {
    const clientA = await openClient(backend, { user: 'A' });
    const clientB = await openClient(backend, { user: 'B' });

    // A создаёт запись r, B её видит
    clientA.store.save({ id: 'r', kind: 'intake', data: intakeData(1800, 100) });
    await clientA.store.sync();
    await clientB.store.sync();

    // A удаляет r
    clientA.store.save({ id: 'r', kind: 'intake', data: intakeData(1800, 100), deleted: true, rev: clientA.store.revOf('r') });
    await clientA.store.sync();

    // Офлайн-правка B от прежней ревизии: не должна молча оживить r
    clientB.store.save({ id: 'r', kind: 'intake', data: intakeData(1900, 100), rev: clientB.store.revOf('r') });
    await clientB.store.sync();

    assert.equal(clientB.store.getRec('r'), null, 'Удалённая запись не должна молча ожить');
    const delConflicts = clientB.store.syncConflicts();
    assert.equal(delConflicts.length, 1);
    assert.equal(delConflicts[0].code, 'deleted');
    // Оператор явно восстанавливает запись со своей правкой (1900 кг сохранились в корзине)
    await clientB.store.resolveSyncConflict(delConflicts[0].id, 'restore_mine', []);
    assert.equal(clientB.store.getRec('r').data.fed, 1900);
    assert.equal(clientB.store.syncConflicts().length, 0);

    // Повтор pushError: правка B из rev N получила 422, тем временем A изменил другое поле (comment) на сервере.
    // Повтор не должен подставлять свежую ревизию A и затирать его комментарий!
    await clientA.store.sync();
    await clientB.store.sync();
    const baseRev = clientB.store.revOf('r');
    // B пробует сохранить невалидное молоко (150 > 120) вместе с правкой ref = 180 -> 422 в pushErrors
    clientB.store.save({ id: 'r', kind: 'intake', rev: baseRev, data: { ...intakeData(1900, 180), milk: 150 } });
    await clientB.store.sync();
    assert.equal(clientB.store.pushErrors().length, 1);

    // A на сервере меняет comment (новая ревизия > baseRev)
    clientA.store.save({ id: 'r', kind: 'intake', rev: baseRev, data: { ...intakeData(1900, 100), comment: 'важный комментарий A' } });
    await clientA.store.sync();
    await clientB.store.sync();
    assert.ok(clientB.store.revOf('r') > baseRev);
    assert.equal(clientB.store.pushErrorConflicts().length, 1);
    assert.equal(clientB.store.pushErrorConflicts()[0].reason, 'newer_server');

    // Исправляем невалидное поле в сохранённой ошибке (имитация повторного отправки после правки валидатора)
    const pe = clientB.store.pushErrors();
    pe[0].record.data.milk = 20;
    clientB.ls.setItem('tmr.pushErrors', JSON.stringify(pe));
    clientB.store.retryPushError('r');
    // В очереди должна сохраниться исходная ревизия baseRev, а НЕ свежая ревизия A!
    assert.equal(clientB.store.state.recs.r.rev, baseRev);
    await clientB.store.sync();
    await clientA.store.sync();
    assert.equal(clientA.store.getRec('r').data.ref, 180);
    assert.equal(clientA.store.getRec('r').data.comment, 'важный комментарий A', 'Комментарий коллеги A не должен быть затёрт');

    // Карантин kepler_day из старой эпохи не получает rev новой эпохи при applyQuarantine -> сервер не даёт молча затереть новую сводку
    const kpData = (n) => ({
      date: '2026-12-05', tier: 'B', groups: [],
      batches: Array.from({ length: n }, (_, i) => ({ pid: String(i), loadKg: 1000, grps: [] }))
    });
    const [, bk2] = await backend.call('/__backup');
    let offlineQ = true;
    const lsQ = makeLS();
    const clientQ = await openClient(backend, {
      ls: lsQ, user: 'Q',
      async intercept(url) {
        if (offlineQ && url === '/api/push') throw new Error('offline');
        return null;
      }
    });
    clientQ.store.save({ id: 'kp_2026-12-05', kind: 'kepler_day', data: kpData(2) });
    await clientQ.store.sync();
    assert.deepEqual(Array.from(clientQ.store.state.outbox), ['kp_2026-12-05']);

    // Сервер откатывается в новую эпоху, и A записывает туда свежую сводку из 3 замесов
    await backend.call('/__restore_backup', { name: bk2.name });
    await clientA.store.sync();
    clientA.store.save({ id: 'kp_2026-12-05', kind: 'kepler_day', data: kpData(3) });
    await clientA.store.sync();

    // Q выходит в сеть -> старая сводка уходит в карантин, quarantineConflicts предупреждает, applyQuarantine не затирает 3 замеса!
    offlineQ = false;
    await clientQ.store.sync();
    assert.ok(clientQ.store.quarantine());
    const qConfs = clientQ.store.quarantineConflicts();
    assert.equal(qConfs.length, 1);
    assert.equal(qConfs[0].id, 'kp_2026-12-05');
    clientQ.store.applyQuarantine();
    assert.equal(clientQ.store.state.recs['kp_2026-12-05'].rev, undefined, 'Карантин не должен получать rev новой эпохи');
    await clientQ.store.sync();
    await clientA.store.sync();
    assert.equal(clientA.store.getRec('kp_2026-12-05').data.batches.length, 3, 'Новая сводка из 3 замесов не должна быть молча перетёрта');
    assert.ok(clientQ.store.syncConflicts().some((c) => c.code === 'kepler_stale'));
  } finally {
    backend.close();
  }
});

test('UI обработчики views-settings.js: корзина (V08), замена JSON с конфликтом (V09) и конфликты синхронизации (V12)', async () => {
  const backend = startRealBackend();
  try {
    const clientA = await openClient(backend, { user: 'A' });
    const clientB = await openClient(backend, { user: 'B' });

    // Подключаем реальный views-settings.js в окружение clientA
    const els = new Map();
    const trashButtons = [];
    const scRestoreButtons = [];
    let confirmAnswers = [];
    const confirmPrompts = [];
    const makeNode = (id = '') => ({
      id, value: '', textContent: '', innerHTML: '', hidden: false, disabled: false, open: false,
      dataset: {}, listeners: {},
      addEventListener(ev, fn) { this.listeners[ev] = fn; },
      contains() { return true; },
      click() { if (this.onclick) this.onclick(); }
    });
    const getNode = (sel) => {
      if (!els.has(sel)) els.set(sel, makeNode(sel));
      return els.get(sel);
    };
    const viewEl = makeNode('view');
    clientA.win.confirm = (msg) => { confirmPrompts.push(msg); return confirmAnswers.length ? confirmAnswers.shift() : true; };
    clientA.win.FileReader = class FileReader {
      readAsText(file) { this.result = file.content; this.onload(); }
    };
    clientA.win.UI = {
      $: (sel) => getNode(sel),
      $$: (sel, scope) => {
        if (sel === '[data-restore]') {
          trashButtons.length = 0;
          const matches = [...String((scope && scope.innerHTML) || '').matchAll(/data-restore="([^"]+)"/g)];
          matches.forEach((m) => { const b = makeNode(); b.dataset.restore = m[1]; trashButtons.push(b); });
          return trashButtons;
        }
        if (sel === '[data-sc-restore]') {
          scRestoreButtons.length = 0;
          const matches = [...String((scope && scope.innerHTML) || '').matchAll(/data-sc-restore="([^"]+)"/g)];
          matches.forEach((m) => { const b = makeNode(); b.dataset.scRestore = m[1]; scRestoreButtons.push(b); });
          return scRestoreButtons;
        }
        return [];
      },
      esc: (s) => String(s == null ? '' : s),
      num: (v) => (v === '' || v == null ? null : Number(v)),
      show: (v) => (v == null ? '' : String(v)),
      todayIso: () => '2026-12-01',
      options: () => ''
    };
    clientA.win.Views = {
      _: { getView: () => viewEl, onReset() {}, renderExcelConfigurator() {}, fmtBytes: () => '0 B', yearOptionsHtml: () => '' },
      dairyplan: { settings() {}, paintAround(box, html) { box.innerHTML = html; } }
    };
    clientA.win.App = { renderSeq: () => 1, updateBadges() {} };
    vm.runInContext(src('views-settings'), clientA.win, { filename: 'views-settings.js' });

    // 1) V08 через реальный UI корзины
    clientA.store.save({ id: 'old1', kind: 'intake', data: intakeData(1800) });
    await clientA.store.sync();
    clientA.store.save({ id: 'old1', kind: 'intake', data: intakeData(1800), deleted: true, rev: clientA.store.revOf('old1') });
    await clientA.store.sync();

    clientA.win.Views.setSettingsTab('data');
    clientA.win.Views.viewSettings();
    const trashBox = getNode('#trash-box');
    trashBox.open = true;
    trashBox.listeners.toggle();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(trashButtons.length, 1);

    // Пока корзина открыта, B создаёт новую ведомость (1900 кг) за тот же день и группу
    clientB.store.save({ id: 'new1', kind: 'intake', data: intakeData(1900) });
    await clientB.store.sync();

    // Сначала оператор ОТКАЗЫВАЕТСЯ в confirm -> new1 (1900) остаётся активной!
    confirmAnswers = [false];
    trashButtons[0].onclick();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(confirmPrompts.length, 1);
    assert.match(confirmPrompts[0], /1.?900/);
    await clientB.store.sync();
    assert.equal(clientB.store.getRec('new1').data.fed, 1900);

    // Теперь оператор ПОДТВЕРЖДАЕТ -> old1 (1800) восстановлена, new1 в корзине!
    confirmAnswers = [true];
    trashButtons[0].onclick();
    await new Promise((r) => setTimeout(r, 120));
    await clientB.store.sync();
    assert.equal(clientB.store.getRec('old1').data.fed, 1800);
    assert.equal(clientB.store.getRec('new1'), null);

    // 2) V09 через реальный #restore -> #ji-replace -> replace_conflict -> #ji-confirm-conflicts
    const copyJson = JSON.stringify({
      app: 'tmr-sieve',
      records: [{ id: 'old1', kind: 'intake', data: intakeData(1650) }]
    });
    clientB.store.save({ id: 'old1', kind: 'intake', data: intakeData(2100), rev: clientB.store.revOf('old1') });
    await clientB.store.sync();

    clientA.toasts.length = 0;
    const target = { files: [{ name: 'backup.json', content: copyJson }], value: 'backup.json' };
    getNode('#restore').onchange({ target });
    await new Promise((r) => setTimeout(r, 100));
    // До подтверждения сервером тоста «подтверждена сервером» / «Копия загружена» нет!
    assert.ok(!clientA.toasts.some((m) => /подтверждена|загружена/i.test(m)));
    assert.match(getNode('#json-import-box').innerHTML, /2.?100/);

    // До нажатия «Заменить» B успевает ещё раз поменять на 2200 -> сервер вернёт replace_conflict
    clientB.store.save({ id: 'old1', kind: 'intake', data: intakeData(2200), rev: clientB.store.revOf('old1') });
    await clientB.store.sync();
    getNode('#ji-replace').onclick();
    await new Promise((r) => setTimeout(r, 100));
    assert.match(getNode('#json-import-box').innerHTML, /расхождения с сервером/);
    assert.match(getNode('#json-import-box').innerHTML, /2.?200/);

    // Оператор подтверждает с учётом свежих версий -> сервер заменяет 2200 -> 1650 и подтверждает
    getNode('#ji-confirm-conflicts').onclick();
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(clientA.toasts.some((m) => /подтверждена сервером/i.test(m)));
    await clientB.store.sync();
    assert.equal(clientB.store.getRec('old1').data.fed, 1650);

    // 3) V12 через реальную кнопку [data-sc-restore] в #sync-conflicts-banner
    await clientA.store.sync();
    const revBeforeDel = clientA.store.revOf('old1');
    clientB.store.save({ id: 'old1', kind: 'intake', data: intakeData(1650), deleted: true, rev: revBeforeDel });
    await clientB.store.sync();
    // A (отставший) правит old1 до 1750 -> конфликт deleted в баннере Настроек
    clientA.store.save({ id: 'old1', kind: 'intake', data: intakeData(1750), rev: revBeforeDel });
    await clientA.store.sync();
    clientA.win.Views.viewSettings();
    assert.match(viewEl.innerHTML, /Конфликты синхронизации/);
    assert.equal(scRestoreButtons.length, 1);
    scRestoreButtons[0].onclick();
    await new Promise((r) => setTimeout(r, 120));
    await clientB.store.sync();
    assert.equal(clientB.store.getRec('old1').data.fed, 1750);
    assert.equal(clientA.store.syncConflicts().length, 0);
  } finally {
    backend.close();
  }
});
