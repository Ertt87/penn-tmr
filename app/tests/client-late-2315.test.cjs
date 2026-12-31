'use strict';

/**
 * Регрессионные тесты 2.3.15 (B2: V06/V12 resolveSyncConflict + queued + disk failure + rollback/base switch,
 * _preserveRev с rev=0, V09 и смешанные версии 2.3.14 <-> 2.3.15 по реальному HTTP).
 * Только синтетические данные и временные БД в BB_THREAD_STORAGE / tmpdir.
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const PROJ = path.join(__dirname, '..', '..');
const APP_DIR = path.join(PROJ, 'app');
const STATIC_DIR = path.join(APP_DIR, 'static');
const src = (name) => fs.readFileSync(path.join(STATIC_DIR, name + '.js'), 'utf8');

// Версии берутся из исходников: сервер и клиент сверяются друг с другом, а не с зашитым номером.
function sourceVersion(file, re) {
  const found = fs.readFileSync(file, 'utf8').match(re);
  assert.ok(found, 'Не найдено объявление версии: ' + file);
  return found[1];
}
const SERVER_VERSION = sourceVersion(path.join(APP_DIR, 'srv', 'state.py'), /^VERSION = '(\d+\.\d+\.\d+)'\r?$/m);
const CLIENT_VERSION = sourceVersion(path.join(STATIC_DIR, 'store.js'), /^\s*var NEED_SERVER = '(\d+\.\d+\.\d+)';/m);
const NEXT_VERSION = SERVER_VERSION.replace(/\d+$/, (n) => String(Number(n) + 1));
const reVer = (v) => v.replace(/\./g, '\\.');

function scratchDir(prefix) {
  const base = process.env.BB_THREAD_STORAGE || path.join(os.tmpdir(), 'tmr-client-late-2315');
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, prefix));
}

function startHttpServer({ appDir = APP_DIR, versionOverride = null, legacy2314 = false } = {}) {
  const dataDir = scratchDir('http-late-2315-');
  const script = `
import json, os, sys
from pathlib import Path

app_dir = sys.argv[1]
data_dir = Path(sys.argv[2])
ver_override = sys.argv[3]
legacy_mode = sys.argv[4] == '1'

os.environ.update(
    TMR_LOCAL_ONLY='1',
    TMR_DATA_DIR=str(data_dir),
    TMR_CONFIG_PATH=str(data_dir / 'config.json'),
    TMR_NO_UPDATE_CHECK='1',
    TMR_QUIET='1',
)
sys.path.insert(0, app_dir)
from srv import backups, db, http_api, state

if ver_override:
    state.VERSION = ver_override
    http_api.Handler.server_version = 'TMRSieve/' + ver_override

db.init_db()

class TestHandler(http_api.Handler):
    def do_POST(self):
        if self.path == '/__test/set_version':
            body = self.read_json()
            v = str(body['version'])
            state.VERSION = v
            TestHandler.server_version = 'TMRSieve/' + v
            return self.send_json({'ok': True, 'version': v})
        if self.path == '/__test/backup_restore':
            name = os.path.basename(backups.backup_db(prefix='tmr-manual', force=True))
            return self.send_json(backups.restore_backup_file(name))
        if self.path == '/__test/rollback_rev_same_epoch':
            body = self.read_json()
            target_rev = int(body.get('rev', 1))
            with state.LOCK, db.db_tx(write=True) as con:
                con.execute('delete from rec where rev > ?', (target_rev,))
                con.execute('delete from history where rev > ?', (target_rev,))
                db.set_server_seq(con, target_rev)
                ep = db.db_epoch(con)
            # Имитация отката снимка всей папки data/ (вместе с контрольной меткой) без смены эпохи.
            cp = data_dir / '.history-checkpoint'
            if cp.exists():
                cp_data = json.loads(cp.read_text(encoding='utf-8'))
                cp_data['rev'] = target_rev
                cp.write_text(json.dumps(cp_data), encoding='utf-8')
            return self.send_json({'ok': True, 'rev': target_rev, 'epoch': ep})
        if legacy_mode and self.path == '/api/restore':
            # Имитация старого сервера 2.3.14: не проверяет client и игнорирует replace/opId.
            self.check_request_security(is_write=True)
            body = self.read_json()
            rid = str(body.get('id') or '').strip()
            raw_rev = body.get('rev')
            target_rev = int(raw_rev) if raw_rev is not None else None
            with state.LOCK, db.db_tx(write=True) as con:
                old = con.execute('select * from rec where id = ?', (rid,)).fetchone()
                if old is None:
                    return self.send_json({'error': 'not found'}, 404)
                rev = db.get_server_seq(con)
                dups = db._same_day_intakes(con, rid, json.loads(old['data'])) if old['kind'] == 'intake' else []
                for dup in dups:
                    rev += 1
                    con.execute('update rec set deleted = 1, rev = ? where id = ?', (rev, dup['id']))
                rev += 1
                con.execute('update rec set deleted = 0, rev = ? where id = ?', (rev, rid))
                db.set_server_seq(con, rev)
                row = con.execute('select * from rec where id = ?', (rid,)).fetchone()
                return self.send_json({'ok': True, 'rev': rev, 'record': db.rec_json(row)})
        return super().do_POST()

srv = http_api.Server(('127.0.0.1', 0), TestHandler)
sys.stdout.write(json.dumps({'port': srv.server_address[1]}) + '\\n')
sys.stdout.flush()
try:
    srv.serve_forever()
except KeyboardInterrupt:
    pass
`;
  return new Promise((resolve, reject) => {
    const proc = spawn('python', ['-u', '-B', '-c', script, appDir, dataDir, versionOverride || '', legacy2314 ? '1' : '0'], {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    let buf = '';
    proc.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      const idx = buf.indexOf('\n');
      if (idx >= 0) {
        const { port } = JSON.parse(buf.slice(0, idx).trim());
        resolve({
          baseUrl: `http://127.0.0.1:${port}`,
          dataDir,
          close() {
            try { proc.kill(); } catch {}
            setTimeout(() => { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {} }, 200);
          }
        });
      }
    });
    proc.on('exit', (code) => {
      if (!buf.includes('\n')) reject(new Error('HTTP server failed: ' + code + ' ' + stderr));
    });
  });
}

function makeLS() {
  const m = new Map();
  let failFn = null;
  let removeFailFn = null;
  return {
    _map: m,
    setFail(fn) { failFn = fn; },
    setRemoveFail(fn) { removeFailFn = fn; },
    get length() { return m.size; },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem(k, v) {
      if (failFn && failFn(k, v)) throw new Error('QuotaExceededError');
      m.set(k, String(v));
    },
    removeItem(k) {
      if (removeFailFn && removeFailFn(k)) throw new Error('SecurityError');
      m.delete(k);
    }
  };
}

function makeNode(id = '') {
  return {
    id, value: '', textContent: '', innerHTML: '', hidden: false, disabled: false, open: false,
    dataset: {}, listeners: {}, title: '',
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      toggle(c, on) { if (on === undefined) on = !this._set.has(c); if (on) this._set.add(c); else this._set.delete(c); },
      contains(c) { return this._set.has(c); }
    },
    contains() { return true; },
    addEventListener(ev, fn) { this.listeners[ev] = fn; },
    click() { if (this.onclick) this.onclick(); }
  };
}

async function openClient(server, { ls = makeLS(), user = 'A', intercept = null, withSettings = false, confirmFn = () => true, skipSync = false } = {}) {
  const toasts = [];
  const beacons = [];
  const syncEl = makeNode('sync');
  const syncTextEl = makeNode('sync-text');
  const viewEl = makeNode('view');
  const els = new Map();
  const getEl = (sel) => { if (!els.has(sel)) els.set(sel, makeNode(sel)); return els.get(sel); };
  let reloaded = false;

  const win = {
    localStorage: ls,
    console,
    crypto: require('node:crypto').webcrypto,
    Blob: class Blob { constructor(parts) { this.text = parts.join(''); } },
    URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} },
    location: { hash: '#/settings/data', reload() { reloaded = true; } },
    confirm: confirmFn,
    navigator: {
      sendBeacon(url, blob) {
        beacons.push({ url, body: JSON.parse(blob.text) });
        return true;
      }
    },
    setTimeout() { return 1; },
    clearTimeout() {},
    document: {
      getElementById(id) {
        if (id === 'toast') return { set textContent(v) { toasts.push(v); }, classList: { add() {}, remove() {} } };
        if (id === 'sync') return syncEl;
        if (id === 'sync-text') return syncTextEl;
        if (id === 'view') return viewEl;
        return null;
      },
      createElement() { return makeNode(''); }
    },
    async fetch(urlPath, opts = {}) {
      const fullUrl = urlPath.startsWith('http') ? urlPath : (server.baseUrl + urlPath);
      if (intercept) {
        const res = await intercept(urlPath, opts, () => globalThis.fetch(fullUrl, opts));
        if (res) return res;
      }
      return globalThis.fetch(fullUrl, opts);
    }
  };
  win.window = win;
  vm.createContext(win);
  for (const name of ['core', 'storage', 'store']) {
    vm.runInContext(src(name), win, { filename: name + '.js' });
  }
  await win.Store.ready;
  win.Store.state.user = user;
  if (!skipSync) await win.Store.sync();

  const scRestoreButtons = [];
  const trashButtons = [];
  if (withSettings) {
    win.UI = {
      $: (sel) => getEl(sel),
      $$: (sel, scope) => {
        const html = String((scope && scope.innerHTML) || '');
        if (sel === '[data-sc-restore]') {
          scRestoreButtons.length = 0;
          for (const m of html.matchAll(/data-sc-restore="([^"]+)"/g)) {
            const b = makeNode();
            b.dataset.scRestore = m[1];
            scRestoreButtons.push(b);
          }
          return scRestoreButtons;
        }
        if (sel === '[data-restore]') {
          trashButtons.length = 0;
          for (const m of html.matchAll(/data-restore="([^"]+)"/g)) {
            const b = makeNode();
            b.dataset.restore = m[1];
            trashButtons.push(b);
          }
          return trashButtons;
        }
        return [];
      },
      esc: (s) => String(s == null ? '' : s),
      num: (v) => (v === '' || v == null ? null : Number(v)),
      show: (v) => (v == null ? '' : String(v)),
      todayIso: () => '2026-12-22',
      options: () => ''
    };
    win.Views = {
      _: { getView: () => viewEl, onReset() {}, renderExcelConfigurator() {}, fmtBytes: () => '0 B', yearOptionsHtml: () => '' },
      dairyplan: { settings() {}, paintAround(box, html) { box.innerHTML = html; } }
    };
    win.App = { renderSeq: () => 1, updateBadges() {} };
    vm.runInContext(src('views-settings'), win, { filename: 'views-settings.js' });
  }
  return { win, store: win.Store, ls, toasts, beacons, syncEl, syncTextEl, viewEl, getEl, scRestoreButtons, trashButtons, wasReloaded: () => reloaded };
}

async function rawHttp(server, urlPath, body = null) {
  const res = await globalThis.fetch(server.baseUrl + urlPath, body ? {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  } : {});
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : {} };
}

const intakeData = (kg, ref = 100, extra = {}) => ({ date: '2026-12-22', group: 'A', heads: 50, fed: kg, dm: 50, ref, milk: 20, ...extra });

test('B2/V06: resolveSyncConflict шлёт c.serverRev, спасает smp_4 и повторную правку smp_5, свежий конфликт разрешается сразу без 409', async () => {
  const srv = await startHttpServer();
  try {
    const prompts = [];
    let answers = [];
    const A = await openClient(srv, { user: 'A' });
    const B = await openClient(srv, {
      user: 'B',
      withSettings: true,
      confirmFn(msg) { prompts.push(msg); return answers.length ? answers.shift() : false; }
    });

    const s1 = { id: 'smp_1', point: 1, type: 'fresh', w: [50, 200, 200, 240] };
    A.store.save({ id: 'sess1', kind: 'session', data: { date: '2026-12-22', group: 'A', loadNo: 1, kind: 'TMR', samples: [s1] } });
    await A.store.sync();
    await B.store.sync();
    const r1 = A.store.revOf('sess1');

    // Конфликт на smp_1: A -> 70 (rev 2), B -> 90 от rev 1 (altRev = 3, serverRev = 2)
    A.store.save({ id: 'sess1', kind: 'session', rev: r1, data: { date: '2026-12-22', group: 'A', loadNo: 1, kind: 'TMR', samples: [{ ...s1, w: [70, 200, 200, 240] }] } });
    await A.store.sync();
    B.store.save({ id: 'sess1', kind: 'session', rev: r1, data: { date: '2026-12-22', group: 'A', loadNo: 1, kind: 'TMR', samples: [{ ...s1, w: [90, 200, 200, 240] }] } });
    await B.store.sync();
    const conf = B.store.syncConflicts()[0];
    assert.equal(conf.serverRev, 2);
    assert.equal(conf.altRev, 3);

    // Коллега A добавляет новую пробу smp_4, затем у B проходит фоновый sync
    await A.store.sync();
    const s4 = { id: 'smp_4', point: 4, type: 'fresh', w: [88, 200, 200, 240] };
    A.store.save({ id: 'sess1', kind: 'session', rev: A.store.revOf('sess1'), data: { ...A.store.getRec('sess1').data, samples: [...A.store.getRec('sess1').data.samples, s4] } });
    await A.store.sync();
    const revWithSmp4 = A.store.revOf('sess1');
    await B.store.sync();
    assert.equal(B.store.state.rev, revWithSmp4);
    assert.ok(revWithSmp4 > conf.serverRev);

    // 1) Прямой вызов resolveSyncConflict с [] обязан получить 422 restore_conflict и сохранить smp_4!
    let conflictRev4 = null;
    await assert.rejects(
      B.store.resolveSyncConflict(conf.id, 'restore_mine', []),
      (e) => {
        assert.equal(e.status, 422);
        assert.equal(e.code, 'restore_conflict');
        conflictRev4 = e.conflicts[0].rev;
        assert.equal(conflictRev4, revWithSmp4);
        assert.ok(e.conflicts[0].record.data.samples.some((x) => x.id === 'smp_4'));
        return true;
      }
    );
    assert.equal(B.store.syncConflicts().length, 1);
    await A.store.sync();
    assert.ok(A.store.getRec('sess1').data.samples.some((x) => x.id === 'smp_4'), 'smp_4 не должна пропасть');

    // 2) Через UI views-settings.js: отказ в confirm сохраняет smp_4, а в тексте диалога видно число проб (2)
    B.win.Views.setSettingsTab('data');
    B.win.Views.viewSettings();
    assert.equal(B.scRestoreButtons.length, 1);
    answers = [false];
    B.scRestoreButtons[0].onclick();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /проб: 2/);
    await A.store.sync();
    assert.ok(A.store.getRec('sess1').data.samples.some((x) => x.id === 'smp_4'));

    // 3) Пока оператор решался, A добавил ещё smp_5 (rev 5) — старое подтверждение rev=4 снова отклоняется 422!
    const s5 = { id: 'smp_5', point: 5, type: 'fresh', w: [77, 200, 200, 240] };
    A.store.save({ id: 'sess1', kind: 'session', rev: A.store.revOf('sess1'), data: { ...A.store.getRec('sess1').data, samples: [...A.store.getRec('sess1').data.samples, s5] } });
    await A.store.sync();
    const rev5 = A.store.revOf('sess1');
    assert.ok(rev5 > conflictRev4);
    await assert.rejects(
      B.store.resolveSyncConflict(conf.id, 'restore_mine', [{ id: 'sess1', rev: conflictRev4 }]),
      (e) => e.status === 422 && e.code === 'restore_conflict' && e.conflicts[0].rev === rev5
    );

    // 4) Подтверждение с актуальной rev5 разрешает конфликт чисто
    const done = await B.store.resolveSyncConflict(conf.id, 'restore_mine', [{ id: 'sess1', rev: rev5 }]);
    assert.equal(done.ok, true);
    assert.equal(B.store.syncConflicts().length, 0);

    // 5) Свежий конфликт (даже после роста глобального state.rev из-за других записей) разрешается сразу без 409/422!
    await A.store.sync();
    await B.store.sync();
    A.store.save({ id: 'sess2', kind: 'session', data: { date: '2026-12-23', group: 'A', loadNo: 1, kind: 'TMR', samples: [s1] } });
    await A.store.sync();
    await B.store.sync();
    const rFresh = A.store.revOf('sess2');
    A.store.save({ id: 'sess2', kind: 'session', rev: rFresh, data: { date: '2026-12-23', group: 'A', loadNo: 1, kind: 'TMR', samples: [{ ...s1, w: [61, 200, 200, 240] }] } });
    await A.store.sync();
    B.store.save({ id: 'sess2', kind: 'session', rev: rFresh, data: { date: '2026-12-23', group: 'A', loadNo: 1, kind: 'TMR', samples: [{ ...s1, w: [66, 200, 200, 240] }] } });
    await B.store.sync();
    // Посторонняя запись двигает глобальный server_seq далеко вперёд
    A.store.save({ id: 'walk_unrelated', kind: 'walk', data: { date: '2026-12-23', group: 'A', chewing: 10, resting: 5 } });
    await A.store.sync();
    await B.store.sync();
    const freshConf = B.store.syncConflicts().find((c) => c.recId === 'sess2');
    assert.ok(freshConf);
    assert.ok(B.store.state.rev > freshConf.serverRev);
    const resFresh = await B.store.resolveSyncConflict(freshConf.id, 'restore_mine', []);
    assert.equal(resFresh.ok, true);
    assert.equal(B.store.getRec('sess2').data.samples[0].w[0], 66);
    assert.equal(B.store.syncConflicts().length, 0);
  } finally {
    srv.close();
  }
});

test('B2: replay конфликта после обрыва связи не пропускает smp_4, добавленную до повтора', async () => {
  const srv = await startHttpServer();
  try {
    const lsB = makeLS();
    let dropOnce = false;
    const A = await openClient(srv, { user: 'A' });
    let B = await openClient(srv, {
      ls: lsB, user: 'B',
      async intercept(urlPath, opts, forward) {
        if (urlPath === '/api/push' && dropOnce) {
          dropOnce = false;
          await forward(); // сервер зафиксировал конфликт samples (altRev=3), ответ потерян
          throw new Error('network drop');
        }
        return null;
      }
    });
    const s1 = { id: 'smp_1', point: 1, type: 'fresh', w: [50, 200, 200, 240] };
    A.store.save({ id: 'sess_rp', kind: 'session', data: { date: '2026-12-22', group: 'A', loadNo: 1, kind: 'TMR', samples: [s1] } });
    await A.store.sync();
    await B.store.sync();
    const r1 = A.store.revOf('sess_rp');

    A.store.save({ id: 'sess_rp', kind: 'session', rev: r1, data: { date: '2026-12-22', group: 'A', loadNo: 1, kind: 'TMR', samples: [{ ...s1, w: [70, 200, 200, 240] }] } });
    await A.store.sync();

    dropOnce = true;
    B.store.save({ id: 'sess_rp', kind: 'session', rev: r1, data: { date: '2026-12-22', group: 'A', loadNo: 1, kind: 'TMR', samples: [{ ...s1, w: [95, 200, 200, 240] }] } });
    await B.store.sync();

    // Пока B в офлайне, A добавляет smp_4 (rev=4)
    await A.store.sync();
    const s4 = { id: 'smp_4', point: 4, type: 'fresh', w: [88, 200, 200, 240] };
    A.store.save({ id: 'sess_rp', kind: 'session', rev: A.store.revOf('sess_rp'), data: { ...A.store.getRec('sess_rp').data, samples: [...A.store.getRec('sess_rp').data.samples, s4] } });
    await A.store.sync();

    // B переоткрывается и получает replayed conflict
    B = await openClient(srv, { ls: lsB, user: 'B' });
    const c = B.store.syncConflicts().find((x) => x.recId === 'sess_rp');
    assert.ok(c);
    assert.ok(c.serverRev <= c.altRev, 'serverRev после replay не должен перепрыгивать через добавленную позже пробу');

    // Попытка разрешить без подтверждения smp_4 обязана получить 422 restore_conflict!
    await assert.rejects(
      B.store.resolveSyncConflict(c.id, 'restore_mine', []),
      (e) => e.status === 422 && e.code === 'restore_conflict'
    );
    await A.store.sync();
    assert.ok(A.store.getRec('sess_rp').data.samples.some((x) => x.id === 'smp_4'));
  } finally {
    srv.close();
  }
});

test('B2: подмена базы, откат rev без смены эпохи, queued (outbox/pending), отказ localStorage и защита от ложного подтверждения', async () => {
  const srv = await startHttpServer();
  try {
    const lsB = makeLS();
    const A = await openClient(srv, { user: 'A' });
    let fakeBadRestore = false;
    const B = await openClient(srv, {
      ls: lsB, user: 'B', withSettings: true,
      async intercept(urlPath, opts, forward) {
        if (urlPath === '/api/restore' && fakeBadRestore) {
          return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ ok: false }) };
        }
        return null;
      }
    });

    const s1 = { id: 'smp_1', point: 1, type: 'fresh', w: [50, 200, 200, 240] };
    A.store.save({ id: 'sess_q', kind: 'session', data: { date: '2026-12-22', group: 'A', loadNo: 1, kind: 'TMR', samples: [s1] } });
    await A.store.sync();
    await B.store.sync();
    const r1 = A.store.revOf('sess_q');

    A.store.save({ id: 'sess_q', kind: 'session', rev: r1, data: { date: '2026-12-22', group: 'A', loadNo: 1, kind: 'TMR', samples: [{ ...s1, w: [70, 200, 200, 240] }] } });
    await A.store.sync();

    // 1) Отказ на диске (QuotaExceededError на tmr.syncConflicts) при получении конфликта:
    // заранее положим старый хвост в LS, затем запретим setItem -> новый конфликт НЕ должен потеряться за старым ключом!
    lsB.setItem('tmr.syncConflicts', JSON.stringify([{ id: 'old@samples@1', recId: 'other', code: 'samples', serverRev: 1, dbId: B.store.state.dbId, epoch: '1' }]));
    lsB.setFail((k) => k === 'tmr.syncConflicts');
    B.store.save({ id: 'sess_q', kind: 'session', rev: r1, data: { date: '2026-12-22', group: 'A', loadNo: 1, kind: 'TMR', samples: [{ ...s1, w: [91, 200, 200, 240] }] } });
    await B.store.sync();
    const cDisk = B.store.syncConflicts().find((x) => x.recId === 'sess_q');
    assert.ok(cDisk, 'Конфликт обязан быть виден в syncConflicts даже при QuotaExceededError в localStorage');
    lsB.setFail(null);

    // 2) Защита от ложного подтверждения сервера ({ok: false})
    fakeBadRestore = true;
    await assert.rejects(
      B.store.resolveSyncConflict(cDisk.id, 'restore_mine', []),
      (e) => e.status === 502
    );
    assert.ok(B.store.syncConflicts().some((x) => x.id === cDisk.id), 'При ложном подтверждении конфликт нельзя закрывать');
    fakeBadRestore = false;

    // 3) Связь с queued: если по sess_q есть локальная неотправленная правка в outbox, resolveSyncConflict блокируется с 409 local_queued!
    B.store.save({ id: 'sess_q', kind: 'session', rev: B.store.revOf('sess_q'), data: { date: '2026-12-22', group: 'A', loadNo: 1, kind: 'TMR', samples: [{ ...s1, w: [75, 200, 200, 240] }], comment: 'неотправленная правка' } });
    assert.ok(B.store.state.outbox.includes('sess_q'));
    await assert.rejects(
      B.store.resolveSyncConflict(cDisk.id, 'restore_mine', []),
      (e) => e.status === 409 && e.code === 'local_queued'
    );
    assert.ok(B.store.state.outbox.includes('sess_q'), 'Локальная правка в outbox не должна быть потеряна');
    assert.equal(B.store.getRec('sess_q').data.comment, 'неотправленная правка');

    // Отправим локальную правку и проверим откат rev без смены эпохи (скачок rev вниз и новый рост вверх)
    await B.store.sync();
    await rawHttp(srv, '/__test/rollback_rev_same_epoch', { rev: 1 });
    await B.store.sync(); // acceptRollback -> staleBase: true на всех старых конфликтах!
    await A.store.sync(); // A тоже принимает откаченную базу (rev=1), затем наращивает rev выше прежнего cDisk.serverRev
    A.store.save({ id: 'w1', kind: 'walk', data: { date: '2026-12-22', group: 'A', chewing: 10, resting: 5 } });
    A.store.save({ id: 'w2', kind: 'walk', data: { date: '2026-12-23', group: 'A', chewing: 11, resting: 6 } });
    await A.store.sync();
    await B.store.sync();
    assert.ok(B.store.state.rev >= cDisk.serverRev);
    const staleAfterRollback = B.store.syncConflicts().find((x) => x.id === cDisk.id);
    assert.equal(staleAfterRollback.staleBase, true);
    await assert.rejects(
      B.store.resolveSyncConflict(cDisk.id, 'restore_mine', []),
      (e) => e.status === 409
    );

    // В UI views-settings.js просмотренный конфликт прежней базы отмечен тегом и без кнопки «Вернуть мой вариант»
    B.win.Views.setSettingsTab('data');
    B.win.Views.viewSettings();
    assert.match(B.viewEl.innerHTML, /прежняя база/);
    assert.equal(B.scRestoreButtons.length, 0);

    // 4) Подмена базы (новая эпоха через backup_restore) также блокирует любой старый конфликт с 409
    await rawHttp(srv, '/__test/backup_restore', {});
    await B.store.sync();
    await assert.rejects(
      B.store.resolveSyncConflict(cDisk.id, 'restore_mine', []),
      (e) => e.status === 409
    );
  } finally {
    srv.close();
  }
});

test('_preserveRev для исходного rev=0 в save и saveBatch сохраняется до сервера (даже после перезагрузки без IndexedDB)', async () => {
  const srv = await startHttpServer();
  try {
    const kpDay = (n) => ({
      date: '2026-12-22', tier: 'B', groups: [],
      batches: Array.from({ length: n }, (_, i) => ({ pid: 'p' + i, loadKg: 1000, grps: [] }))
    });
    const A = await openClient(srv, { user: 'A' });
    const lsB = makeLS();
    let offline = false;
    let B = await openClient(srv, {
      ls: lsB, user: 'B',
      async intercept(urlPath) { if (offline && urlPath === '/api/push') throw new Error('offline'); return null; }
    });

    // Сервер получает 3 замеса (rev=1)
    A.store.save({ id: 'kp_2026-12-22', kind: 'kepler_day', data: kpDay(3) });
    await A.store.sync();
    await B.store.sync();
    assert.equal(B.store.revOf('kp_2026-12-22'), 1);

    // 1) saveBatch с rev: 0 и _preserveRev: true поверх существующей rev=1 -> rev остаётся undefined (baseRev=0), сервер даёт kepler_stale!
    offline = true;
    B.store.saveBatch([{ id: 'kp_2026-12-22', kind: 'kepler_day', data: kpDay(2), rev: 0, _preserveRev: true }]);
    assert.equal(B.store.state.recs['kp_2026-12-22'].rev, undefined);

    // Перезагрузка вкладки B из localStorage (без IndexedDB) не должна навесить seenRev и не должна подменить rev!
    offline = false;
    B = await openClient(srv, { ls: lsB, user: 'B' });
    assert.equal(B.store.getRec('kp_2026-12-22').data.batches.length, 3, '3 замеса не должны быть затёрты пакетом с rev=0');
    assert.ok(B.store.syncConflicts().some((c) => c.code === 'kepler_stale'));

    // 2) То же для Store.save с rev: 0 и _preserveRev: true
    B.store.save({ id: 'kp_2026-12-22', kind: 'kepler_day', data: kpDay(1), rev: 0, _preserveRev: true });
    assert.equal(B.store.state.recs['kp_2026-12-22'].rev, undefined);
    await B.store.sync();
    await A.store.sync();
    assert.equal(A.store.getRec('kp_2026-12-22').data.batches.length, 3);
  } finally {
    srv.close();
  }
});

test('V09 и смешанные версии (2.3.14 <-> текущая): блокировка опасных запросов в обе стороны, ручной /api/restore и горячий откат сервера', async () => {
  // === ЧАСТЬ 1: Старая вкладка 2.3.14 -> Новый сервер ===
  {
    const newSrv = await startHttpServer();
    try {
      const info = await rawHttp(newSrv, '/api/info');
      assert.equal(info.body.version, SERVER_VERSION);
      assert.equal(CLIENT_VERSION, info.body.version);
      assert.match(info.headers.get('server') || '', new RegExp('TMRSieve/' + reVer(SERVER_VERSION) + '(\\s|$)'));

      // В базе уже есть 9000 кг (от текущего клиента)
      const C15 = await openClient(newSrv, { user: 'C15' });
      C15.store.save({ id: 'i1', kind: 'intake', data: intakeData(9000, 450) });
      await C15.store.sync();
      const revNow = C15.store.revOf('i1');

      // Старая вкладка 2.3.14 шлёт /api/push (V09 JSON или обычную правку) -> HTTP 426, 9000 кг не тронуты!
      const oldPush = await rawHttp(newSrv, '/api/push', {
        client: '2.3.14',
        expectedDbId: info.body.dbId,
        expectedEpoch: info.body.epoch,
        expectedRev: revNow,
        records: [{ id: 'i1', kind: 'intake', rev: revNow, data: intakeData(1800, 90), deleted: false, updatedAt: '2026-12-22T06:00:01.000Z', author: 'Old' }]
      });
      assert.equal(oldPush.status, 426);
      assert.match(oldPush.body.error, new RegExp('v' + reVer(SERVER_VERSION)));
      assert.match(oldPush.body.error, /обновите страницу/i);
      await C15.store.sync();
      assert.equal(C15.store.getRec('i1').data.fed, 9000);

      // Старая вкладка 2.3.14 шлёт /api/restore без replace при наличии конкурента -> новый сервер блокирует с 422!
      C15.store.save({ id: 'old_tr', kind: 'intake', data: intakeData(1800, 90, { group: 'G8' }) });
      await C15.store.sync();
      C15.store.save({ id: 'old_tr', kind: 'intake', data: intakeData(1800, 90, { group: 'G8' }), deleted: true, rev: C15.store.revOf('old_tr') });
      await C15.store.sync();
      const trashSnap = (await rawHttp(newSrv, '/api/trash')).body;
      C15.store.save({ id: 'new_tr', kind: 'intake', data: intakeData(1900, 95, { group: 'G8' }) });
      await C15.store.sync();
      const oldRestore = await rawHttp(newSrv, '/api/restore', {
        id: 'old_tr', author: 'Old',
        expectedDbId: trashSnap.dbId, expectedEpoch: trashSnap.epoch, expectedRev: trashSnap.rev
      });
      assert.equal(oldRestore.status, 422);
      assert.equal(oldRestore.body.code, 'restore_conflict');
    } finally {
      newSrv.close();
    }
  }

  // === ЧАСТЬ 2: Новая вкладка -> Старый сервер 2.3.14 ===
  {
    const oldSrv = await startHttpServer({ versionOverride: '2.3.14', legacy2314: true });
    try {
      // Подготовим данные на старом сервере от имени старого клиента 2.3.14
      const infoOld = (await rawHttp(oldSrv, '/api/info')).body;
      assert.equal(infoOld.version, '2.3.14');
      await rawHttp(oldSrv, '/api/push', {
        client: '2.3.14', expectedDbId: infoOld.dbId, expectedEpoch: infoOld.epoch, expectedRev: 0,
        records: [
          { id: 'i1', kind: 'intake', data: intakeData(9500, 450), deleted: false, updatedAt: '2026-12-22T06:00:01.000Z', author: 'Old' },
          { id: 'oldV08', kind: 'intake', data: intakeData(1800, 50, { group: 'G8' }), deleted: false, updatedAt: '2026-12-22T06:00:02.000Z', author: 'Old' }
        ]
      });
      await rawHttp(oldSrv, '/api/push', {
        client: '2.3.14', expectedDbId: infoOld.dbId, expectedEpoch: infoOld.epoch, expectedRev: 2,
        records: [
          { id: 'oldV08', kind: 'intake', rev: 2, data: intakeData(1800, 50, { group: 'G8' }), deleted: true, updatedAt: '2026-12-22T06:00:03.000Z', author: 'Old' },
          { id: 'newV08', kind: 'intake', data: intakeData(1900, 50, { group: 'G8' }), deleted: false, updatedAt: '2026-12-22T06:00:04.000Z', author: 'Old' }
        ]
      });
      const trashOld = (await rawHttp(oldSrv, '/api/trash')).body;

      let sentRestoreCount = 0;
      let sentPushCount = 0;
      const A = await openClient(oldSrv, {
        user: 'A', withSettings: true,
        async intercept(urlPath) {
          if (urlPath === '/api/restore') sentRestoreCount++;
          if (urlPath === '/api/push') sentPushCount++;
          return null;
        }
      });

      assert.equal(A.store.NEED_SERVER, CLIENT_VERSION);
      assert.equal(A.store.NEED_SERVER, SERVER_VERSION);
      assert.equal(A.store.serverVersionMismatch(), '2.3.14');
      assert.equal(A.syncTextEl.textContent, 'Перезапустите приложение');

      // Обычный sync и sendBeacon не отправляют outbox на старый сервер
      A.store.save({ id: 'local_only', kind: 'walk', data: { date: '2026-12-22', group: 'A', chewing: 10, resting: 5 } });
      await A.store.sync();
      A.store.sendBeaconNow();
      assert.equal(sentPushCount, 0);
      assert.equal(A.beacons.length, 0);

      // V09: prepareJsonImport и executeJsonReplace блокируются с 426 ДО отправки push!
      await assert.rejects(
        A.store.prepareJsonImport([{ id: 'i1', kind: 'intake', data: intakeData(1800, 90) }]),
        (e) => e.status === 426 && e.code === 'version_mismatch' && /старая версия|перезапустите/i.test(e.message)
      );
      await assert.rejects(
        A.store.executeJsonReplace({
          dbId: infoOld.dbId, epoch: infoOld.epoch, rev: 4,
          added: [], unchanged: [], different: [{ incoming: { id: 'i1', kind: 'intake', data: intakeData(1800, 90) }, baseRev: 1 }]
        }, { mode: 'replace' }),
        (e) => e.status === 426 && e.code === 'version_mismatch'
      );
      assert.equal(sentPushCount, 0);

      // V08: restoreFromSnapshot и ручной Store.api('/api/restore', ...) блокируются с 426 ДО отправки на старый сервер!
      await assert.rejects(
        A.store.restoreFromSnapshot(trashOld, { id: 'oldV08', replace: [], opId: 'op-v08' }),
        (e) => e.status === 426 && e.code === 'version_mismatch'
      );
      await assert.rejects(
        A.store.api('/api/restore', { id: 'oldV08', expectedDbId: trashOld.dbId, expectedEpoch: trashOld.epoch, expectedRev: trashOld.rev }),
        (e) => e.status === 426 && e.code === 'version_mismatch'
      );
      assert.equal(sentRestoreCount, 0, '/api/restore не должен отправляться на старый 2.3.14');

      // На старом сервере newV08 (1900) и i1 (9500) остались нетронутыми!
      const afterOld = (await rawHttp(oldSrv, '/api/sync?since=0')).body.records;
      assert.equal(afterOld.find((r) => r.id === 'i1').data.fed, 9500);
      assert.equal(afterOld.find((r) => r.id === 'newV08').deleted, false);

      // В UI Настроек показан баннер несовпадения версий
      A.win.Views.setSettingsTab('data');
      A.win.Views.viewSettings();
      assert.match(A.viewEl.innerHTML, /version-mismatch-banner/);
      assert.match(A.viewEl.innerHTML, /2\.3\.14/);
    } finally {
      oldSrv.close();
    }
  }

  // === ЧАСТЬ 3: Горячий откат сервера с текущей версии на 2.3.14 (при уже открытой вкладке и открытой корзине) ===
  {
    const srv = await startHttpServer({ legacy2314: true });
    try {
      const A = await openClient(srv, { user: 'A', withSettings: true });
      A.store.save({ id: 'old_hot', kind: 'intake', data: intakeData(1800, 90, { group: 'G9' }) });
      await A.store.sync();
      A.store.save({ id: 'old_hot', kind: 'intake', data: intakeData(1800, 90, { group: 'G9' }), deleted: true, rev: A.store.revOf('old_hot') });
      await A.store.sync();
      const trashSnap = await A.store.api('/api/trash');
      A.store.save({ id: 'new_hot', kind: 'intake', data: intakeData(1900, 95, { group: 'G9' }) });
      await A.store.sync();

      // Вкладка A всё ещё думает, что сервер текущей версии, а сервер перезапустили со старой 2.3.14!
      await rawHttp(srv, '/__test/set_version', { version: '2.3.14' });
      assert.equal(A.store.state.info.version, SERVER_VERSION);

      // 1) Попытка restoreFromSnapshot с уже открытым снимком корзины ловит 2.3.14 ДО POST /api/restore!
      await assert.rejects(
        A.store.restoreFromSnapshot(trashSnap, { id: 'old_hot', replace: [], opId: 'op-hot' }),
        (e) => e.status === 426 && e.code === 'version_mismatch'
      );
      assert.equal(A.store.serverVersionMismatch(), '2.3.14');
      const liveRecs = (await rawHttp(srv, '/api/sync?since=0')).body.records;
      assert.equal(liveRecs.find((r) => r.id === 'new_hot').deleted, false, 'new_hot не должна быть вытеснена');
      assert.equal(liveRecs.find((r) => r.id === 'old_hot').deleted, true);

      // 2) Сервер обновился выше клиента -> заголовок Server: TMRSieve/<следующая> сразу обновляет вкладку и просит обновить страницу
      await rawHttp(srv, '/__test/set_version', { version: NEXT_VERSION });
      A.store.state.info.version = CLIENT_VERSION;
      await A.store.api('/api/trash');
      assert.equal(A.store.serverVersionMismatch(), NEXT_VERSION);
      assert.match(A.syncTextEl.textContent, new RegExp('Обновить страницу \\(v' + reVer(NEXT_VERSION) + '\\)'));
      A.win.Views.setSettingsTab('data');
      A.win.Views.viewSettings();
      assert.match(A.viewEl.innerHTML, /Обновите страницу/);
    } finally {
      srv.close();
    }
  }
});
