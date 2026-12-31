'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const test = require('node:test');
const vm = require('node:vm');

const app = path.join(__dirname, '..');
const day = '2030-01-17';

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(process.env.BB_THREAD_STORAGE || os.tmpdir(), 'intake-http-'));
  const py = `
import sys
from pathlib import Path
from srv import db, state
from srv.http_api import Handler, Server, win_net

assert Path(state.DB_PATH).parent == Path(sys.argv[1])
win_net.get_cached_phone_addresses = lambda **kwargs: ([], '')
db.init_db()
with Server(('127.0.0.1', 0), Handler) as server:
    print(server.server_port, flush=True)
    server.serve_forever()
`;
  const proc = spawn('python', ['-B', '-u', '-c', py, dir], {
    cwd: app,
    windowsHide: true,
    env: { ...process.env, TEMP: dir, TMP: dir, TMPDIR: dir, TMR_DATA_DIR: dir,
      TMR_CONFIG_PATH: path.join(dir, 'config.json'), TMR_LOCAL_ONLY: '1', TMR_NO_UPDATE_CHECK: '1', TMR_QUIET: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const closed = once(proc, 'close');
  let stderr = '';
  proc.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(async () => {
    proc.kill();
    await closed;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const lines = readline.createInterface({ input: proc.stdout });
  const port = await Promise.race([
    once(lines, 'line').then(([line]) => Number(line)),
    closed.then(() => { throw new Error(stderr || 'HTTP-сервер завершился при запуске'); })
  ]);
  assert.ok(port > 0);
  return (route, options) => fetch(`http://127.0.0.1:${port}${route}`, options);
}

function localStorage() {
  const values = new Map();
  return {
    blockConflicts: false,
    get length() { return values.size; },
    key: (i) => [...values.keys()][i] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem(key, value) {
      if (key === 'tmr.syncConflicts' && this.blockConflicts) throw new Error('QuotaExceeded');
      values.set(key, String(value));
    },
    removeItem: (key) => values.delete(key)
  };
}

async function openStore(request, ls = localStorage()) {
  const beacons = [], posts = [];
  const label = {};
  const win = {
    localStorage: ls,
    Blob,
    navigator: {
      sendBeacon(route, blob) {
        beacons.push(blob.text().then((body) => request(route, {
          method: 'POST', body, headers: { 'Content-Type': blob.type }
        })).then((res) => res.json()));
        return true;
      }
    },
    document: { getElementById(id) {
      if (id === 'sync') return { classList: { toggle() {} } };
      if (id === 'sync-text') return label;
      return null;
    } },
    setTimeout() {},
    clearTimeout() {},
    fetch(route, options) {
      if (route === '/api/push') posts.push(JSON.parse(options.body));
      return request(route, options);
    }
  };
  win.window = win;
  vm.createContext(win);
  for (const name of ['core', 'storage', 'store']) {
    const file = path.join(app, 'static', `${name}.js`);
    vm.runInContext(fs.readFileSync(file, 'utf8'), win, { filename: file });
  }
  await win.Store.ready;
  await win.Store.sync();
  return { store: win.Store, ls, beacons, posts, label };
}

function row(ref, extra = {}) {
  return { id: 'synthetic', kind: 'intake', data: { date: day, group: 'A', heads: 50, fed: 1800, dm: 50, ref, ...extra } };
}

async function current(request) {
  const full = await (await request('/api/sync?since=0')).json();
  return { ...full, record: full.records.find((r) => r.id === 'synthetic') };
}

test('Store saveBatch → sendBeacon → HTTP → SQLite: спор переживает повтор и reload, новое изменение требует нового согласия', async (t) => {
  const request = await startServer(t);
  const { store: b } = await openStore(request);
  b.save(row(40));
  await b.sync();
  const a = await openStore(request);
  assert.equal(a.store.getRec('synthetic').data.ref, 40);

  b.save(row(80));
  await b.sync();
  assert.equal(a.store.saveBatch([{ ...row(120), rev: a.store.revOf('synthetic') }]), true);
  a.store.sendBeaconNow();
  const beacon = await a.beacons[0];
  const rejected = beacon.saved[0];
  assert.equal(rejected.conflict.code, 'intake_draft');
  assert.equal(rejected.record.data.ref, 80);
  assert.equal((await current(request)).record.data.ref, 80);
  const history = await (await request('/api/history?id=synthetic')).json();
  assert.equal(history.versions.find((v) => v.rev === rejected.conflict.rev).data.ref, 120);

  b.save(row(90));
  await b.sync();
  const afterB = await current(request);
  const reloaded = await openStore(request, a.ls);
  assert.equal(reloaded.posts[0].records[0].protectIntakeDraft, true);
  assert.equal(reloaded.store.state.outbox.length, 0);
  assert.equal(reloaded.store.getRec('synthetic').data.ref, 90);
  assert.equal((await current(request)).rev, afterB.rev);
  assert.match(reloaded.label.textContent, /Конфликты черновиков/);
  const again = await openStore(request, a.ls);
  const [choice] = again.store.syncConflicts();
  assert.equal(choice.altRev, rejected.conflict.rev);
  assert.match(choice.note, /80 кг.*120 кг/);

  let token;
  await assert.rejects(again.store.resolveSyncConflict(choice.id, 'restore_mine'), (err) => {
    assert.equal(err.code, 'restore_conflict');
    assert.equal(err.conflicts[0].record.data.ref, 90);
    token = [{ id: err.conflicts[0].id, rev: err.conflicts[0].rev }];
    return true;
  });
  b.save(row(100));
  await b.sync();
  await assert.rejects(again.store.resolveSyncConflict(choice.id, 'restore_mine', token), (err) => {
    assert.equal(err.code, 'restore_conflict');
    assert.equal(err.conflicts[0].record.data.ref, 100);
    token = [{ id: err.conflicts[0].id, rev: err.conflicts[0].rev }];
    return true;
  });
  assert.equal((await current(request)).record.data.ref, 100);
  await again.store.resolveSyncConflict(choice.id, 'restore_mine', token);
  assert.equal(again.store.syncConflicts().length, 0);
  assert.equal((await current(request)).record.data.ref, 120);
});

test('Store save сохраняет очередь до записи ссылки на спор и даёт оставить версию сервера', async (t) => {
  const request = await startServer(t);
  const { store: b } = await openStore(request);
  b.save(row(40));
  await b.sync();
  const a = await openStore(request);
  b.save(row(80));
  await b.sync();
  a.ls.blockConflicts = true;
  a.store.save(row(120, { comment: 'односторонняя правка' }));
  await a.store.sync();
  assert.equal(a.store.state.outbox.length, 1);
  assert.equal(a.store.state.online, true);
  assert.match(a.store.state.lastPushError, /память браузера/);
  assert.equal(a.store.state.recs.synthetic.data.ref, 120);
  const afterAck = await current(request);
  assert.equal(afterAck.record.data.ref, 80);
  assert.equal(afterAck.record.data.comment, 'односторонняя правка');
  assert.equal(Object.hasOwn(afterAck.record.data, 'protectIntakeDraft'), false);

  a.ls.blockConflicts = false;
  const reloaded = await openStore(request, a.ls);
  assert.equal(reloaded.posts[0].records[0].opId, a.posts[0].records[0].opId);
  assert.equal(reloaded.store.state.outbox.length, 0);
  const [choice] = reloaded.store.syncConflicts();
  await reloaded.store.resolveSyncConflict(choice.id, 'keep');
  assert.equal(reloaded.store.syncConflicts().length, 0);
  assert.deepEqual(await current(request), afterAck);
});
