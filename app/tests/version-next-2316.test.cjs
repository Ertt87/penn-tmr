'use strict';

/**
 * Переход 2.3.15 -> 2.3.16: вкладка 2.3.15 и новый сервер, новая вкладка и старый сервер, сохранность очереди.
 * Настоящий HTTP на 127.0.0.1, только синтетические данные и временные БД в BB_THREAD_STORAGE / tmpdir.
 *
 * Вкладка 2.3.15 по умолчанию — текущие core/storage/store с NEED_SERVER = '2.3.15'.
 * TMR_OLD_STATIC_DIR=<папка static настоящей 2.3.15> подключает старые модули и сериализатор строки ведомости.
 * Серверы 2.3.15 и 2.3.16 — текущий сервер с подменённым номером версии.
 * TMR_2316_STATIC_DIR и TMR_2317_STATIC_DIR подключают настоящие модули 2.3.16 и 2.3.17. Без них подменяется номер вкладки.
 * Общие проверки отказа и досылки применяются также при обновлении до текущей версии.
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const APP_DIR = path.join(__dirname, '..');
const STATIC_DIR = path.join(APP_DIR, 'static');
const OLD = '2.3.15';
const RELEASE_2316 = '2.3.16';
const RELEASE_2317 = '2.3.17';
const RELEASE_2318 = '2.3.18';

function sourceVersion(file, re) {
  const found = fs.readFileSync(file, 'utf8').match(re);
  assert.ok(found, 'Не найдено объявление версии: ' + file);
  return found[1];
}
const NEED_RE = /^(\s*var NEED_SERVER = ')(\d+\.\d+\.\d+)(';)/m;
const SERVER_VERSION = sourceVersion(path.join(APP_DIR, 'srv', 'state.py'), /^VERSION = '(\d+\.\d+\.\d+)'\r?$/m);
const CLIENT_VERSION = fs.readFileSync(path.join(STATIC_DIR, 'store.js'), 'utf8').match(NEED_RE)[2];

function newerThan(a, b) {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

function versionedSource(version, dir) {
  return (name) => {
    const code = fs.readFileSync(path.join(dir || STATIC_DIR, name + '.js'), 'utf8');
    if (name !== 'store') return code;
    const found = code.match(NEED_RE);
    assert.ok(found, 'В store.js нет NEED_SERVER');
    if (dir) {
      assert.equal(found[2], version, dir + ' должен указывать на static версии ' + version);
      return code;
    }
    return code.replace(NEED_RE, (match, start, number, end) => start + version + end);
  };
}
const oldSource = versionedSource(OLD, process.env.TMR_OLD_STATIC_DIR);
const source2316 = versionedSource(RELEASE_2316, process.env.TMR_2316_STATIC_DIR);
const source2317 = versionedSource(RELEASE_2317, process.env.TMR_2317_STATIC_DIR);
const source2318 = versionedSource(RELEASE_2318, process.env.TMR_2318_STATIC_DIR);
const newSource = (name) => fs.readFileSync(path.join(STATIC_DIR, name + '.js'), 'utf8');

function sheetItem(tab, row, date, id, rev) {
  const source = oldSource('views-intake');
  const functions = ['sheetRecData', 'sheetItem'].map((name) => {
    const code = source.match(new RegExp('^    var ' + name + ' = function \\([\\s\\S]+?^    };', 'm'));
    assert.ok(code, 'Не найдена функция ведомости ' + name);
    return code[0];
  });
  const rw = { ...row, existingId: id, baseRev: rev, headsEdited: row.headsManual };
  return plain(vm.runInNewContext(
    functions.join('\n') + '\nsheetItem(rw, sheetRecData(rw, date));', { T: tab.core, S: tab.store, rw, date }
  ));
}

const SERVER_SCRIPT = `
import json, os, sys
from pathlib import Path

app_dir, data_dir, version = sys.argv[1], Path(sys.argv[2]), sys.argv[3]
os.environ.update(TMR_LOCAL_ONLY='1', TMR_DATA_DIR=str(data_dir), TMR_CONFIG_PATH=str(data_dir / 'config.json'),
                  TMR_NO_UPDATE_CHECK='1', TMR_QUIET='1')
sys.path.insert(0, app_dir)
from srv import browser_ports, db, http_api, state

def set_version(v):
    state.VERSION = v
    Handler.server_version = 'TMRSieve/' + v

class Handler(http_api.Handler):
    def do_POST(self):
        if self.path == '/__test/set_version':
            set_version(str(self.read_json()['version']))
            return self.send_json({'ok': True})
        return super().do_POST()

if version:
    set_version(version)
db.init_db()
browser_ports.DYNAMIC_PORTS = range(20000, 45001)
srv = browser_ports.open_browser_server(http_api.Server, Handler, browser_ports.LOOPBACK)
sys.stdout.write(json.dumps({'port': srv.server_address[1]}) + '\\n')
sys.stdout.flush()
srv.serve_forever()
`;

async function startServer(version = '') {
  const base = process.env.BB_THREAD_STORAGE || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(base, 'http-next-2316-'));
  const proc = spawn('python', ['-I', '-u', '-B', '-X', 'utf8', '-c', SERVER_SCRIPT, APP_DIR, dataDir, version], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
  });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d.toString(); });
  const exited = new Promise((resolve) => proc.on('exit', resolve));
  const port = await new Promise((resolve, reject) => {
    let out = '';
    proc.stdout.on('data', (chunk) => {
      out += chunk.toString();
      if (out.includes('\n')) resolve(JSON.parse(out.slice(0, out.indexOf('\n'))).port);
    });
    exited.then((code) => reject(new Error('HTTP server failed: ' + code + ' ' + stderr)));
  });
  return {
    baseUrl: 'http://127.0.0.1:' + port,
    async close() {
      proc.kill();
      await exited;
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
}

function makeLS() {
  const m = new Map();
  return {
    _map: m,
    get length() { return m.size; },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); }
  };
}

async function openTab(server, { ls = makeLS(), source = newSource, user = 'A', skipSync = false } = {}) {
  const toasts = [], beacons = [], pushes = [], pushBodies = [];
  const network = { offline: false };
  const node = () => ({ textContent: '', title: '', classList: { add() {}, remove() {}, toggle() {}, contains: () => false } });
  const syncEl = node(), syncTextEl = node();
  const win = {
    localStorage: ls,
    console,
    crypto: require('node:crypto').webcrypto,
    Blob: class Blob { constructor(parts) { this.text = parts.join(''); } },
    navigator: { sendBeacon(url, blob) { beacons.push({ url, body: JSON.parse(blob.text) }); return true; } },
    setTimeout() { return 1; },
    clearTimeout() {},
    document: {
      getElementById(id) {
        if (id === 'toast') return { set textContent(v) { toasts.push(v); }, classList: { add() {}, remove() {} } };
        if (id === 'sync') return syncEl;
        if (id === 'sync-text') return syncTextEl;
        return null;
      },
      createElement: node
    },
    async fetch(urlPath, opts = {}) {
      if (network.offline) throw new TypeError('Отключена сеть вкладки');
      const res = await globalThis.fetch(server.baseUrl + urlPath, opts);
      if (urlPath === '/api/push') {
        const body = JSON.parse(opts.body);
        pushes.push({ client: body.client, status: res.status });
        pushBodies.push(body);
      }
      return res;
    }
  };
  win.window = win;
  vm.createContext(win);
  for (const name of ['core', 'storage', 'store']) vm.runInContext(source(name), win, { filename: name + '.js' });
  await win.Store.ready;
  win.Store.state.user = user;
  if (!skipSync) await win.Store.sync();
  return { store: win.Store, core: win.TMR, ls, toasts, beacons, pushes, pushBodies, network, syncTextEl };
}

async function http(server, urlPath, body = null) {
  const res = await globalThis.fetch(server.baseUrl + urlPath, body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  } : {});
  return { status: res.status, headers: res.headers, body: await res.json() };
}
const setVersion = (server, version) => http(server, '/__test/set_version', { version });
const serverState = async (server) => {
  const body = (await http(server, '/api/sync?since=0')).body;
  return { rev: body.rev, epoch: body.epoch, records: body.records };
};
const outbox = (tab) => Array.from(tab.store.state.outbox);
const stored = (tab, marker) => [...tab.ls._map.values()].some((v) => v.includes(marker));
const plain = (value) => JSON.parse(JSON.stringify(value));

// Надой из DairyPlan: milk — кг на голову, milkDp — прочитанные кг группы и поголовье деления.
const withSource = () => ({
  date: '2026-12-22', group: 'A', heads: 5, fed: 200, dm: 50, ref: 4, milk: 30, milkDp: { kg: 150, heads: 5 }
});

test('номер версии сервера и клиента один: 2.3.19', async () => {
  assert.equal(CLIENT_VERSION, SERVER_VERSION);
  assert.equal(SERVER_VERSION, '2.3.19');
  assert.ok(newerThan(SERVER_VERSION, OLD), SERVER_VERSION + ' должна быть новее ' + OLD);
  const srv = await startServer();
  try {
    const info = await http(srv, '/api/info');
    assert.equal(info.body.version, SERVER_VERSION);
    assert.equal((info.headers.get('server') || '').split(' ')[0], 'TMRSieve/' + SERVER_VERSION);
    const tab = await openTab(srv);
    assert.equal(tab.store.NEED_SERVER, info.body.version);
    assert.equal(tab.store.serverVersionMismatch(), '');
  } finally {
    await srv.close();
  }
});

async function oldTabAfterUpdate(previous, previousSource, target, targetSource) {
  const srv = await startServer(target === SERVER_VERSION ? '' : target);
  try {
    const current = await openTab(srv, { source: targetSource, user: 'New' });
    current.store.save({ id: 'i1', kind: 'intake', data: withSource() });
    await current.store.sync();
    assert.deepEqual((await serverState(srv)).records.find((r) => r.id === 'i1').data.milkDp, { kg: 150, heads: 5 });

    // Вкладку открыли до обновления программы и не закрывали.
    await setVersion(srv, previous);
    const ls = makeLS();
    const old = await openTab(srv, { ls, source: previousSource, user: 'Old' });
    assert.equal(old.store.NEED_SERVER, previous);
    await setVersion(srv, target);

    // Ведомость 2.3.15 собирает data по своему списку полей: milkDp в нём нет.
    const data = plain(old.store.getRec('i1').data);
    if (previous === OLD) {
      delete data.milkDp;
      data.heads = 6;
    }
    data.comment = 'queued-before-update';
    old.store.save({ id: 'i1', kind: 'intake', rev: old.store.revOf('i1'), data });
    const before = await serverState(srv);

    // Закрытие вкладки до того, как она узнала об обновлении: beacon уходит и отклоняется.
    old.store.sendBeaconNow();
    assert.equal(old.beacons.length, 1);
    assert.equal(old.beacons[0].body.client, previous);
    const rejected = await http(srv, '/api/push', old.beacons[0].body);
    assert.equal(rejected.status, 426);
    const message = 'Программа на компьютере фермы обновлена до v' + target + ' — обновите страницу. ' +
      'Записи сохранены в этом устройстве';
    assert.equal(rejected.body.error.replace(/ \(\d{2}:\d{2}\)\.$/, ''), message);
    assert.deepEqual(await serverState(srv), before);

    await old.store.sync();
    assert.deepEqual(old.pushes, [{ client: previous, status: 426 }]);
    assert.deepEqual(await serverState(srv), before, '426 не меняет базу');
    assert.deepEqual(outbox(old), ['i1'], '426 не очищает очередь');
    assert.deepEqual(plain(old.store.getRec('i1').data), data);
    assert.ok(stored(old, 'queued-before-update'), 'правка остаётся в памяти браузера');
    assert.equal(old.store.pushErrors().length, 0);
    assert.equal(old.store.serverVersionMismatch(), target);
    assert.equal(old.syncTextEl.textContent, 'Обновить страницу (v' + target + ')');
    assert.ok(old.toasts.some((t) => t.startsWith(message)), old.toasts.join(' | '));

    // Узнав версию, вкладка больше ничего не отправляет.
    await old.store.sync();
    old.store.sendBeaconNow();
    assert.equal(old.pushes.length, 1);
    assert.equal(old.beacons.length, 1);
    await assert.rejects(
      old.store.prepareJsonImport([{ id: 'i1', kind: 'intake', data: withSource() }]),
      (e) => e.status === 426 && e.code === 'version_mismatch'
    );

    // Перезагрузка из кеша со старым кодом очередь не теряет.
    const cached = await openTab(srv, { ls, source: previousSource, user: 'Old' });
    assert.deepEqual(outbox(cached), ['i1']);
    assert.equal(cached.pushes.length, 0);
    assert.deepEqual(await serverState(srv), before);

    // Обновлённая страница в том же браузере досылает очередь под новой версией.
    const fresh = await openTab(srv, { ls, source: targetSource, user: 'Old', skipSync: true });
    assert.deepEqual(outbox(fresh), ['i1']);
    await fresh.store.sync();
    assert.ok(fresh.pushes.length >= 1);
    assert.ok(fresh.pushes.every((p) => p.client === target && p.status === 200), JSON.stringify(fresh.pushes));
    assert.deepEqual(outbox(fresh), []);
    const after = (await serverState(srv)).records.find((r) => r.id === 'i1');
    assert.equal(after.data.comment, 'queued-before-update');
  } finally {
    await srv.close();
  }
}

test('вкладка 2.3.15 на сервере 2.3.16: 426, надой и его источник не меняются, очередь досылается', () =>
  oldTabAfterUpdate(OLD, oldSource, RELEASE_2316, source2316));

test('вкладка 2.3.16 на сервере 2.3.17: 426 с предложением обновить страницу, после обновления очередь досылается', () =>
  oldTabAfterUpdate(RELEASE_2316, source2316, RELEASE_2317, source2317));

test('вкладка 2.3.17 на новом сервере: 426 с предложением обновить страницу, после обновления очередь досылается', () =>
  oldTabAfterUpdate(RELEASE_2317, source2317, SERVER_VERSION, newSource));

test('вкладка 2.3.18 на сервере 2.3.19: очередь сохраняется и досылается после обновления', () =>
  oldTabAfterUpdate(RELEASE_2318, source2318, SERVER_VERSION, newSource));

const offlineCases = [
  { name: 'устаревшая правка поголовья', edit: 'heads' },
  { name: 'ручная замена надоя', edit: 'replace' },
  { name: 'ручная очистка надоя', edit: 'clear' },
  { name: 'изменение остатков у записи без надоя', edit: 'ref' },
  { name: 'остатки из старой пустой формы после переноса надоя на другом устройстве', edit: 'blank-ref' },
  { name: 'пропуск только milkDp при неизменном надое', edit: 'omit-binding' },
  { name: 'неоднозначный пропуск надоя вместе с правкой поголовья', edit: 'ambiguous' }
];

for (const { name, edit } of offlineCases) {
  test('досылка офлайн-очереди 2.3.15: ' + name, async (t) => {
    const srv = await startServer();
    t.after(() => srv.close());
    const id = 'offline-intake';
    const current = await openTab(srv, { user: 'New' });
    const initial = { ...withSource(), stage: 'lact', refdm: 50, comment: '' };
    if (['heads', 'ref', 'blank-ref'].includes(edit)) delete initial.milkDp;
    if (['ref', 'blank-ref'].includes(edit)) delete initial.milk;
    current.store.save({ id, kind: 'intake', data: initial });
    await current.store.sync();

    await setVersion(srv, OLD);
    const old = await openTab(srv, { source: oldSource, user: 'Old' });
    assert.equal(old.store.serverVersionMismatch(), '');
    const baseRev = old.store.revOf(id);
    const row = plain(old.store.getRec(id).data);
    // У старой ведомости нет сохраняемого поля milkDp. В режиме без архива это имитирует её модель строки.
    if (!process.env.TMR_OLD_STATIC_DIR) delete row.milkDp;
    old.network.offline = true;
    await setVersion(srv, SERVER_VERSION);

    if (edit === 'heads') {
      current.store.save({ id, kind: 'intake', data: { ...initial, milkDp: { kg: 150, heads: 5 } } });
      await current.store.sync();
      assert.equal(row.milk, 30);
      Object.assign(row, { heads: 6, headsManual: true, headsSource: 'manual' });
    } else if (edit === 'replace') {
      row.milk = 31;
    } else if (edit === 'clear') {
      assert.equal(row.milk, 30);
      row.milk = null;
    } else if (edit === 'ambiguous') {
      Object.assign(row, { heads: 6, headsManual: true, headsSource: 'manual', milk: null });
    } else if (edit === 'blank-ref') {
      current.store.save({ id, kind: 'intake', data: { ...initial, milk: 30, milkDp: { kg: 150, heads: 5 } } });
      await current.store.sync();
      row.ref = 9;
    } else if (edit === 'ref') {
      row.ref = 9;
    }
    const item = sheetItem(old, row, initial.date, id, baseRev);
    const queued = item.data;
    assert.equal(Object.hasOwn(queued, 'milkDp'), false);
    if (['clear', 'ref', 'blank-ref', 'ambiguous'].includes(edit)) {
      assert.equal(Object.hasOwn(queued, 'milk'), false);
    }
    const before = await serverState(srv);
    const original = before.records.find((r) => r.id === id);
    if (edit === 'heads' || edit === 'blank-ref') {
      assert.ok(original.rev > baseRev);
      assert.equal(original.data.milk, 30);
      assert.deepEqual(original.data.milkDp, { kg: 150, heads: 5 });
    } else {
      assert.equal(original.rev, baseRev);
    }

    old.store.saveBatch([item]);
    const pending = plain(old.store.getRec(id));
    assert.ok(pending.opId);
    await old.store.sync();
    assert.equal(old.store.state.online, false);
    assert.deepEqual(old.pushes, []);
    assert.deepEqual(outbox(old), [id]);

    old.network.offline = false;
    await old.store.sync();
    assert.deepEqual(old.pushes, [{ client: OLD, status: 426 }]);
    assert.deepEqual(await serverState(srv), before);
    assert.deepEqual(outbox(old), [id]);
    assert.deepEqual(plain(old.store.getRec(id)), pending);
    assert.equal(old.store.pushErrors().length, 0);

    const fresh = await openTab(srv, { ls: old.ls, user: 'Old', skipSync: true });
    assert.deepEqual(outbox(fresh), [id]);
    const restored = fresh.store.getRec(id);
    assert.equal(restored.rev, baseRev);
    assert.equal(restored.opId, pending.opId);
    assert.deepEqual(plain(restored.data), queued);
    await fresh.store.sync();
    assert.deepEqual(fresh.pushes, [{ client: SERVER_VERSION, status: 200 }]);
    assert.deepEqual(outbox(fresh), []);
    assert.equal(fresh.store.pushErrors().length, 0);
    const [request] = fresh.pushBodies;
    assert.deepEqual(request.records, old.pushBodies[0].records);
    assert.equal(request.records[0].rev, baseRev);
    assert.equal(request.records[0].opId, pending.opId);
    assert.deepEqual(request.records[0].data, queued);

    const after = await serverState(srv);
    const saved = after.records.find((r) => r.id === id);
    const history = () => http(srv, '/api/history?id=' + id);
    const savedHistory = await history();
    assert.equal(savedHistory.status, 200);
    const conflicts = plain(fresh.store.syncConflicts());

    // Повторяем ровно тот же запрос, включая opId, будто ответ сервера потерялся.
    const replay = await http(srv, '/api/push', request);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.saved.length, 1);
    assert.equal(replay.body.saved[0].replayed, true);
    assert.deepEqual(replay.body.saved[0].record, saved);
    await fresh.store.sync();
    const reopened = await openTab(srv, { ls: old.ls, user: 'Old' });
    assert.equal(fresh.pushes.length, 1);
    assert.deepEqual(reopened.pushes, []);
    assert.deepEqual(outbox(reopened), []);
    assert.deepEqual(await serverState(srv), after);
    assert.deepEqual((await history()).body, savedHistory.body);
    for (const tab of [fresh, reopened]) {
      assert.equal(tab.store.revOf(id), saved.rev);
      assert.deepEqual(plain(tab.store.getRec(id).data), saved.data);
      assert.deepEqual(plain(tab.store.syncConflicts()), conflicts);
    }

    if (edit === 'ambiguous' || (edit === 'heads' && conflicts.length)) {
      assert.equal(conflicts.length, 1);
      const [conflict] = conflicts;
      assert.equal(conflict.recId, id);
      assert.equal(conflict.code, 'milk');
      assert.equal(conflict.serverRev, original.rev);
      assert.deepEqual(saved, original);
      const alternative = savedHistory.body.versions.find((v) => v.rev === conflict.altRev);
      assert.ok(alternative && alternative.conflict);
      assert.deepEqual(alternative.data, queued);
      assert.equal(replay.body.saved[0].conflict.rev, conflict.altRev);
      if (edit === 'ambiguous') {
        assert.match(conflict.note, /Неясно, был ли надой очищен/);
        assert.ok(fresh.toasts.includes(conflict.note));
        const resolved = await reopened.store.resolveSyncConflict(conflict.id, 'restore');
        assert.deepEqual(plain(resolved.record.data), queued);
        assert.deepEqual((await serverState(srv)).records.find((r) => r.id === id).data, queued);
        assert.deepEqual(plain(reopened.store.syncConflicts()), []);
      }
    } else {
      assert.deepEqual(conflicts, []);
      if (edit === 'heads') {
        assert.deepEqual(saved.data, { ...queued, milk: 25, milkDp: { kg: 150, heads: 6 } });
      } else if (edit === 'clear') {
        const { milk, milkDp, ...rest } = saved.data;
        assert.deepEqual({ milk: milk ?? null, milkDp: milkDp ?? null }, { milk: null, milkDp: null },
          'ручная очистка должна удалить надой и исходную массу');
        assert.deepEqual(rest, queued);
      } else if (edit === 'omit-binding' || edit === 'blank-ref') {
        assert.equal(saved.data.ref, edit === 'blank-ref' ? 9 : initial.ref);
        assert.equal(saved.data.milk, 30);
        assert.deepEqual(saved.data.milkDp, { kg: 150, heads: 5 });
      } else {
        assert.deepEqual(saved.data, queued);
      }
    }
    if (edit === 'heads') {
      const [calc] = reopened.store.intakeFixed(initial.date);
      assert.deepEqual(plain(calc.milkPair), [150, conflicts.length ? 5 : 6]);
      assert.equal(calc.milk, conflicts.length ? 30 : 25);
      t.diagnostic(`${calc.milkPair[0]} кг, ${calc.milkPair[1]} гол., ${calc.milk} кг/гол после повтора и перезагрузки`);
    }
  });
}

async function newTabOnOldServer(previous, target, targetSource) {
  const srv = await startServer(previous);
  try {
    const ls = makeLS();
    const tab = await openTab(srv, { ls, source: targetSource });
    tab.store.save({ id: 'i2', kind: 'intake', data: { ...withSource(), comment: 'queued-new' } });
    const before = await serverState(srv);
    await tab.store.sync();
    tab.store.sendBeaconNow();
    assert.equal(tab.pushes.length, 0);
    assert.equal(tab.beacons.length, 0);
    assert.equal(tab.store.serverVersionMismatch(), previous);
    assert.equal(tab.syncTextEl.textContent, 'Перезапустите приложение');
    assert.deepEqual(outbox(tab), ['i2']);
    assert.ok(stored(tab, 'queued-new'));

    // Старый сервер и сам не принимает номер новой вкладки.
    const raw = await http(srv, '/api/push', { client: target, records: [{ id: 'i2', kind: 'intake', data: withSource() }] });
    assert.equal(raw.status, 426);
    assert.deepEqual(await serverState(srv), before);

    const reloaded = await openTab(srv, { ls, source: targetSource });
    assert.deepEqual(outbox(reloaded), ['i2']);
    assert.equal(reloaded.pushes.length, 0);

    await setVersion(srv, target);
    await reloaded.store.sync();
    assert.deepEqual(reloaded.pushes, [{ client: target, status: 200 }]);
    assert.deepEqual(outbox(reloaded), []);
    const saved = (await serverState(srv)).records.find((r) => r.id === 'i2');
    assert.deepEqual(saved.data.milkDp, { kg: 150, heads: 5 });
    assert.equal(saved.data.milk, 30);

    // Откат сервера при открытой вкладке: push получает 426, правка ждёт.
    await setVersion(srv, previous);
    reloaded.store.save({
      id: 'i2', kind: 'intake', rev: reloaded.store.revOf('i2'),
      data: { ...plain(reloaded.store.getRec('i2').data), comment: 'queued-rollback' }
    });
    const rolled = await serverState(srv);
    await reloaded.store.sync();
    assert.deepEqual(reloaded.pushes.slice(1), [{ client: target, status: 426 }]);
    assert.deepEqual(await serverState(srv), rolled);
    assert.deepEqual(outbox(reloaded), ['i2']);
    assert.ok(stored(reloaded, 'queued-rollback'));
    assert.equal(reloaded.store.pushErrors().length, 0);
  } finally {
    await srv.close();
  }
}

test('вкладка 2.3.16 и сервер 2.3.15: очередь ждёт обновления сервера', () =>
  newTabOnOldServer(OLD, RELEASE_2316, source2316));

test('вкладка 2.3.17 и сервер 2.3.16: очередь ждёт обновления сервера', () =>
  newTabOnOldServer(RELEASE_2316, RELEASE_2317, source2317));

test('текущая вкладка и сервер 2.3.17: очередь ждёт обновления сервера', () =>
  newTabOnOldServer(RELEASE_2317, SERVER_VERSION, newSource));
