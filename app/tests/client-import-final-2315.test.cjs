'use strict';

/**
 * Финальные регрессионные тесты 2.3.15 (атомарный executeJsonReplace в пределах MAX_RECORDS_PER_PUSH / MAX_BODY,
 * потерянный ACK и in-place правка samples просева, смешанные версии 2.3.14/2.3.15, локальная очередь,
 * корректность контекста после отката, а также повтор db._replace_history при кратковременных и стойких
 * PermissionError на .history-checkpoint поверх реального HTTP).
 * Только изолированная синтетика, временные БД в BB_THREAD_STORAGE, 127.0.0.1.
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

function scratchDir(prefix) {
  const base = process.env.BB_THREAD_STORAGE || path.join(os.tmpdir(), 'tmr-import-final-2315');
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, prefix));
}

function startHttpServer({ versionOverride = null, legacy2314 = false, failCheckpointReplaceOnce = false, patchCheckpointReplace = false } = {}) {
  const dataDir = scratchDir('http-final-2315-');
  const script = `
import json, os, sys
from pathlib import Path

app_dir = sys.argv[1]
data_dir = Path(sys.argv[2])
ver_override = sys.argv[3]
legacy_mode = sys.argv[4] == '1'
patch_cp = sys.argv[5] == '1'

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

cp_fail_remaining = [0]
cp_stats = {'attempts': 0, 'errors': 0, 'successes': 0}
orig_replace = os.replace
def patched_replace(src_p, dst_p):
    if str(dst_p).endswith('.history-checkpoint'):
        cp_stats['attempts'] += 1
        if cp_fail_remaining[0] != 0:
            if cp_fail_remaining[0] > 0:
                cp_fail_remaining[0] -= 1
            cp_stats['errors'] += 1
            raise PermissionError(13, 'WinError 5 simulated lock on history-checkpoint', str(dst_p))
        cp_stats['successes'] += 1
    return orig_replace(src_p, dst_p)

if patch_cp:
    os.replace = patched_replace

class TestHandler(http_api.Handler):
    def do_POST(self):
        if self.path == '/__test/arm_checkpoint_perm_error':
            body = self.read_json()
            count = int(body.get('count', 1))
            cp_fail_remaining[0] = count
            if body.get('resetStats', True):
                cp_stats['attempts'] = 0
                cp_stats['errors'] = 0
                cp_stats['successes'] = 0
            return self.send_json({'ok': True, 'count': count})
        if self.path == '/__test/checkpoint_stats':
            return self.send_json(dict(cp_stats, remaining=cp_fail_remaining[0]))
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
            return self.send_json({'ok': True, 'rev': target_rev, 'epoch': ep})
        if legacy_mode and self.path == '/api/restore':
            self.check_request_security(is_write=True)
            body = self.read_json()
            rid = str(body.get('id') or '').strip()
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
    const proc = spawn('python', ['-u', '-B', '-c', script, APP_DIR, dataDir, versionOverride || '', legacy2314 ? '1' : '0', (patchCheckpointReplace || failCheckpointReplaceOnce) ? '1' : '0'], {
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
          getStderr: () => stderr,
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
  return {
    _map: m,
    setFail(fn) { failFn = fn; },
    get length() { return m.size; },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem(k, v) {
      if (failFn && failFn(k, v)) throw new Error('QuotaExceededError');
      m.set(k, String(v));
    },
    removeItem(k) { m.delete(k); }
  };
}

function makeNode(id = '') {
  return {
    id, value: '', textContent: '', innerHTML: '', hidden: false, disabled: false, open: false,
    dataset: {}, listeners: {}, title: '', options: [],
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
    contains() { return true; },
    closest() { return null; },
    focus() {},
    select() {},
    scrollIntoView() {},
    addEventListener(ev, fn) { this.listeners[ev] = fn; },
    click() { if (this.onclick) this.onclick(); }
  };
}

async function openClient(server, {
  ls = makeLS(),
  user = 'A',
  intercept = null,
  withSettings = false,
  withSift = false,
  confirmFn = () => true,
  skipSync = false,
  captureTimers = false
} = {}) {
  const toasts = [];
  const beacons = [];
  const timers = new Map();
  let nextTimer = 1;
  const syncEl = makeNode('sync');
  const syncTextEl = makeNode('sync-text');
  const viewEl = makeNode('view');
  const els = new Map();
  const getEl = (sel) => { if (!els.has(sel)) els.set(sel, makeNode(sel)); return els.get(sel); };

  const win = {
    localStorage: ls,
    console,
    crypto: require('node:crypto').webcrypto,
    Blob: class Blob { constructor(parts) { this.text = parts.join(''); } },
    URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} },
    location: { hash: '#/settings/data', replace(h) { this.hash = h; }, reload() {} },
    confirm: confirmFn,
    FileReader: class FileReader { readAsText(file) { this.result = file.content; this.onload(); } },
    navigator: {
      sendBeacon(url, blob) {
        beacons.push({ url, body: JSON.parse(blob.text) });
        return true;
      }
    },
    setTimeout(fn, ms) {
      const id = nextTimer++;
      if (captureTimers) timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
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

  if (withSettings || withSift) {
    const C = {
      dirtyForm: false,
      editFlush: null,
      getView: () => viewEl,
      getWorkDate: () => '2026-12-22',
      setWorkDate() {},
      onReset() {},
      renderExcelConfigurator() {},
      fmtBytes: (n) => `${n || 0} B`,
      yearOptionsHtml: () => '',
      groupTypeBadge: () => '',
      feedSelectHtml: () => '',
      feedLabel: (n) => n,
      mixerOptionsHtml: () => '',
      structTag: () => ''
    };
    win.Charts = { C: { green: '#0a0', corn: '#fa0', blue: '#00a', muted: '#888' }, line: () => '' };
    win.UI = {
      $: (sel) => getEl(sel),
      $$: () => [],
      esc: (s) => String(s == null ? '' : s),
      num: (v) => (v === '' || v == null ? null : Number(String(v).replace(',', '.'))),
      show: (v) => (v == null ? '' : String(v)),
      nbsp: (s) => String(s || ''),
      todayIso: () => '2026-12-22',
      shortDate: (d) => d,
      uid: () => 'u' + Math.random().toString(16).slice(2, 18),
      cls: () => '',
      tag: (t) => String(t || ''),
      cvClass: () => '',
      options: () => '',
      bindSelect() {},
      trays: () => '',
      manureTrays: () => '',
      stopOnBadNum: () => false,
      hasBadNum: () => false,
      isBadNum: () => false,
      fieldNum: (inp, prev) => {
        const v = win.TMR.parseNumInput(inp.value);
        return v === undefined ? prev : v;
      },
      setNum(inp, v) { if (inp) inp.value = v == null ? '' : String(v); },
      keepBadNums: () => () => {}
    };
    win.Views = {
      _: C,
      flushEdit() { if (C.editFlush) { const fn = C.editFlush; C.editFlush = null; fn(); } },
      dairyplan: { settings() {}, paintAround(box, html) { box.innerHTML = html; } }
    };
    win.App = { renderSeq: () => 1, updateBadges() {}, prevHash: () => '' };
    if (withSettings) vm.runInContext(src('views-settings'), win, { filename: 'views-settings.js' });
    if (withSift) vm.runInContext(src('views-sift'), win, { filename: 'views-sift.js' });
  }

  return {
    win, store: win.Store, ls, toasts, beacons, syncEl, syncTextEl, viewEl, getEl, timers,
    flushTimers() {
      for (const [id, t] of [...timers.entries()]) {
        timers.delete(id);
        t.fn();
      }
    }
  };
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

const walkRec = (id, dayNum, chewing = 10) => ({
  id,
  kind: 'walk',
  data: {
    date: `2026-01-${String((dayNum % 28) + 1).padStart(2, '0')}`,
    group: 'A',
    chewing,
    resting: 5
  }
});

const intakeData = (kg, ref = 100, extra = {}) => ({
  date: '2026-12-22', group: 'A', heads: 50, fed: kg, dm: 50, ref, milk: 20, ...extra
});

test('1. Атомарный executeJsonReplace: >2000 записей и 2000+1 same_day конкурент отказывают ДО первой отправки, UI предупреждает с инструкцией .sqlite', async () => {
  const srv = await startHttpServer();
  try {
    let pushRequests = 0;
    const A = await openClient(srv, {
      user: 'A',
      withSettings: true,
      async intercept(urlPath) {
        if (urlPath === '/api/push') pushRequests++;
        return null;
      }
    });

    // Сервер сообщает актуальные лимиты в /api/info без их повышения
    const info = (await rawHttp(srv, '/api/info')).body;
    assert.equal(info.maxRecordsPerPush, 2000);
    assert.equal(info.maxBodyBytes, 8 * 1024 * 1024);

    // В базе уже есть живая запись оператора — она не должна быть затронута
    A.store.save({ id: 'keep_me', kind: 'intake', data: intakeData(1800, 90) });
    await A.store.sync();
    pushRequests = 0;

    // Случай 1a: 2001 новая запись -> отказ до первой отправки (413 json_import_too_large), 0 /api/push!
    const tooMany = Array.from({ length: 2001 }, (_, i) => walkRec(`w_over_${i}`, i, 12));
    const planOver = await A.store.prepareJsonImport(tooMany);
    assert.equal(planOver.limits.maxRecords, 2000);
    assert.equal(planOver.limits.replaceRecords, 2001);
    assert.equal(planOver.limits.replaceTooLarge, true);
    assert.equal(planOver.limits.addOnlyTooLarge, true);

    await assert.rejects(
      A.store.executeJsonReplace(planOver, { mode: 'replace' }),
      (err) => {
        assert.equal(err.status, 413);
        assert.equal(err.code, 'json_import_too_large');
        assert.equal(err.recordCount, 2001);
        assert.equal(err.maxRecords, 2000);
        assert.match(err.message, /\.sqlite/i);
        assert.match(err.message, /не изменены/i);
        return true;
      }
    );
    assert.equal(pushRequests, 0, 'Не должно быть ни одного POST /api/push при превышении 2000 записей');

    // Проверка UI views-settings.js: отказ и инструкция .sqlite видны до отправки, кнопки отправки скрыты
    A.win.Views.setSettingsTab('data');
    A.win.Views.viewSettings();
    const fileJson = JSON.stringify({ app: 'tmr-sieve', records: tooMany });
    A.getEl('#restore').onchange({ target: { files: [{ name: 'big.json', content: fileJson }], value: 'big.json' } });
    await new Promise((r) => setTimeout(r, 120));
    const boxHtml = A.getEl('#json-import-box').innerHTML;
    assert.match(boxHtml, /ji-limit-warn/);
    assert.match(boxHtml, /\.sqlite/);
    assert.match(boxHtml, /текущие данные не изменены/i);
    assert.doesNotMatch(boxHtml, /id="ji-replace"/);
    assert.doesNotMatch(boxHtml, /id="ji-add-only"/);
    assert.equal(pushRequests, 0);

    // Случай 1b: ровно 2000 записей в JSON + 1 same_day конкурент на удаление = 2001 запись в wire -> отказ ДО отправки!
    const exactPlusSameDay = [
      { id: 'intake_incoming', kind: 'intake', data: intakeData(2100, 105) },
      ...Array.from({ length: 1999 }, (_, i) => walkRec(`w_sd_${i}`, i, 15))
    ];
    const planSd = await A.store.prepareJsonImport(exactPlusSameDay);
    assert.equal(planSd.sameDayConflicts.length, 1);
    assert.equal(planSd.limits.replaceRecords, 2001);
    assert.equal(planSd.limits.replaceTooLarge, true);
    assert.equal(planSd.limits.addOnlyTooLarge, false, 'add_only без удаления конкурента (2000 записей) в лимите');
    await assert.rejects(
      A.store.executeJsonReplace(planSd, {
        mode: 'replace',
        deleteCompetitors: [{ id: 'keep_me', kind: 'intake', data: intakeData(1800, 90), rev: A.store.revOf('keep_me') }]
      }),
      (err) => err.status === 413 && err.code === 'json_import_too_large' && err.recordCount === 2001
    );
    assert.equal(pushRequests, 0);

    // На сервере осталась только исходная запись keep_me (1800 кг)
    const serverState = (await rawHttp(srv, '/api/sync?since=0')).body.records;
    assert.equal(serverState.length, 1);
    assert.equal(serverState[0].id, 'keep_me');
    assert.equal(serverState[0].data.fed, 1800);
  } finally {
    srv.close();
  }
});

test('2. Атомарный executeJsonReplace: превышение MAX_BODY (8 МиБ UTF-8, включая многобайтную кириллицу) отказывает ДО первой отправки', async () => {
  const srv = await startHttpServer();
  try {
    let pushRequests = 0;
    const A = await openClient(srv, {
      user: 'A',
      async intercept(urlPath) {
        if (urlPath === '/api/push') pushRequests++;
        return null;
      }
    });
    A.store.save({ id: 'base_keep', kind: 'walk', data: { date: '2026-12-22', group: 'A', chewing: 22, resting: 11 } });
    await A.store.sync();
    pushRequests = 0;

    // 100 записей с кириллическими комментариями: длина строки в UTF-16 (~4.6 млн символов < 8 млн),
    // но в UTF-8 каждый кириллический символ занимает 2 байта (> 9.2 МиБ > MAX_BODY 8 МиБ)!
    const cyrBlock = 'Я'.repeat(46000);
    const heavyCyrillic = Array.from({ length: 100 }, (_, i) => ({
      id: `heavy_cyr_${i}`,
      kind: 'walk',
      data: { date: '2026-12-22', group: 'A', chewing: 10, resting: 5, comment: cyrBlock }
    }));
    const rawStrLen = JSON.stringify(heavyCyrillic).length;
    assert.ok(rawStrLen < 8 * 1024 * 1024, 'Проверка именно UTF-8 байтов, а не UTF-16 .length');
    assert.ok(Buffer.byteLength(JSON.stringify(heavyCyrillic), 'utf8') > 8 * 1024 * 1024);

    const planHeavy = await A.store.prepareJsonImport(heavyCyrillic);
    assert.equal(planHeavy.limits.replaceRecords, 100);
    assert.equal(planHeavy.limits.replaceTooLarge, true);
    assert.ok(planHeavy.limits.replaceBytes > 8 * 1024 * 1024);

    await assert.rejects(
      A.store.executeJsonReplace(planHeavy, { mode: 'replace' }),
      (err) => {
        assert.equal(err.status, 413);
        assert.equal(err.code, 'json_import_too_large');
        assert.equal(err.limitReason, 'size');
        assert.ok(err.byteLength > 8 * 1024 * 1024);
        assert.match(err.message, /МиБ/i);
        return true;
      }
    );
    assert.equal(pushRequests, 0, 'Запрос > 8 МиБ UTF-8 не должен даже отправляться на сервер');

    const recs = (await rawHttp(srv, '/api/sync?since=0')).body.records;
    assert.equal(recs.length, 1);
    assert.equal(recs[0].id, 'base_keep');
  } finally {
    srv.close();
  }
});

test('3. Граница 2000 записей и штатный импорт JSON: единая транзакция (422 на 2000-й откатывает всё; 2000 и add_only от 2500 проходят атомарно)', async () => {
  const srv = await startHttpServer();
  try {
    const pushes = [];
    const A = await openClient(srv, {
      user: 'A',
      async intercept(urlPath, opts) {
        if (urlPath === '/api/push') pushes.push(JSON.parse(opts.body));
        return null;
      }
    });
    const B = await openClient(srv, { user: 'B' });

    // Создадим 1 существующую запись, которая потом станет 2000-й с устаревшей baseRev
    A.store.save(walkRec('w_last', 1, 10));
    await A.store.sync();
    await B.store.sync();

    // 1999 новых + 1 изменённая = ровно 2000 записей (граница лимита)
    const boundary2000 = [
      ...Array.from({ length: 1999 }, (_, i) => walkRec(`w_b_${i}`, i, 14)),
      walkRec('w_last', 1, 33)
    ];
    const plan2000 = await A.store.prepareJsonImport(boundary2000);
    assert.equal(plan2000.limits.replaceRecords, 2000);
    assert.equal(plan2000.limits.replaceTooLarge, false);

    // Пока A готовится к отправке, B меняет w_last -> 422 replace_conflict должен откатить ВСЕ 2000 записей!
    B.store.save({ id: 'w_last', kind: 'walk', rev: B.store.revOf('w_last'), data: walkRec('w_last', 1, 77).data });
    await B.store.sync();
    const freshLastRev = B.store.revOf('w_last');

    pushes.length = 0;
    await assert.rejects(
      A.store.executeJsonReplace(plan2000, { mode: 'replace' }),
      (err) => err.status === 422 && err.code === 'replace_conflict' && err.conflicts[0].id === 'w_last' && err.conflicts[0].rev === freshLastRev
    );
    assert.equal(pushes.length, 1, 'Отправлен ровно 1 атомарный запрос');
    const after422 = (await rawHttp(srv, '/api/sync?since=0')).body.records;
    assert.equal(after422.length, 1, 'Ни одна из 1999 новых записей не должна записаться при 422 на 2000-й');
    assert.equal(after422[0].data.chewing, 77);

    // Подтверждаем с актуальной rev -> все 2000 записей записываются 1 атомарным запросом!
    pushes.length = 0;
    const ok2000 = await A.store.executeJsonReplace(plan2000, { mode: 'replace', revOverrides: { w_last: freshLastRev } });
    assert.equal(ok2000.ok, true);
    assert.equal(pushes.length, 1);
    const after2000 = (await rawHttp(srv, '/api/sync?since=0')).body.records;
    assert.equal(after2000.length, 2000);
    assert.equal(after2000.find((r) => r.id === 'w_last').data.chewing, 33);

    // Файл из 2100 записей, где 1995 совпадают с базой, 5 отличаются и 100 новых (wire = 105 <= 2000) -> проходит штатно!
    const mostlyUnchanged = [
      ...boundary2000.slice(0, 1995),
      ...boundary2000.slice(1995).map((r) => ({ ...r, data: { ...r.data, chewing: 44 } })),
      ...Array.from({ length: 100 }, (_, i) => walkRec(`w_extra_${i}`, i, 21))
    ];
    const planMostly = await A.store.prepareJsonImport(mostlyUnchanged);
    assert.equal(planMostly.total, 2100);
    assert.equal(planMostly.unchanged.length, 1995);
    assert.equal(planMostly.different.length, 5);
    assert.equal(planMostly.added.length, 100);
    assert.equal(planMostly.limits.replaceTooLarge, false);
    pushes.length = 0;
    const resMostly = await A.store.executeJsonReplace(planMostly, { mode: 'replace' });
    assert.equal(resMostly.ok, true);
    assert.equal(pushes.length, 1);
    assert.equal((await rawHttp(srv, '/api/sync?since=0')).body.records.length, 2100);

    // Файл из 2150 записей, где все 2100 отличаются и 50 новых: replace -> 413 до отправки, add_only (50) -> 200 атомарно!
    const allDiffPlusNew = [
      ...mostlyUnchanged.map((r) => ({ ...r, data: { ...r.data, chewing: 55 } })),
      ...Array.from({ length: 50 }, (_, i) => walkRec(`w_addonly_${i}`, i, 29))
    ];
    const planMixed = await A.store.prepareJsonImport(allDiffPlusNew);
    assert.equal(planMixed.limits.replaceTooLarge, true);
    assert.equal(planMixed.limits.addOnlyTooLarge, false);
    pushes.length = 0;
    await assert.rejects(
      A.store.executeJsonReplace(planMixed, { mode: 'replace' }),
      (err) => err.status === 413 && err.code === 'json_import_too_large'
    );
    assert.equal(pushes.length, 0);
    const resAddOnly = await A.store.executeJsonReplace(planMixed, { mode: 'add_only' });
    assert.equal(resAddOnly.ok, true);
    assert.equal(pushes.length, 1);
    const finalRecs = (await rawHttp(srv, '/api/sync?since=0')).body.records;
    assert.equal(finalRecs.length, 2150);
    assert.equal(finalRecs.find((r) => r.id === 'w_last').data.chewing, 44, 'add_only не трогает существующие записи');
  } finally {
    srv.close();
  }
});

test('4. Просев и потерянный ACK: правка samples на месте с уже отправленным opId не даёт ни 422, ни тихого подтверждения (включая views-sift.js и переполненный LS)', async () => {
  const srv = await startHttpServer();
  try {
    const s1 = { id: 'smp_1', point: 1, type: 'fresh', w: [50, 200, 200, 240] };
    const s2 = { id: 'smp_2', point: 2, type: 'fresh', w: [55, 205, 195, 245] };
    const s3 = { id: 'smp_3', point: 3, type: 'fresh', w: [65, 210, 190, 235] };

    // === 4a: Потерянный ACK + in-place правка samples ДО повторного save() + retry sync() + sendBeacon + полный localStorage ===
    const lsA = makeLS();
    let dropPushCount = 0;
    const seenPushes = [];
    const A = await openClient(srv, {
      ls: lsA,
      user: 'A',
      async intercept(urlPath, opts, forward) {
        if (urlPath === '/api/push') {
          const parsed = JSON.parse(opts.body);
          seenPushes.push(parsed);
          if (dropPushCount > 0) {
            dropPushCount--;
            await forward(); // сервер принял opId и записал write_receipt, но ACK потерян!
            throw new Error('network drop after server commit');
          }
        }
        return null;
      }
    });
    const B = await openClient(srv, { user: 'B' });

    A.store.save({ id: 'sift_lost', kind: 'session', data: { date: '2026-12-22', group: 'A', loadNo: 1, kind: 'TMR', samples: [JSON.parse(JSON.stringify(s1))] } });
    await A.store.sync();
    await B.store.sync();

    const liveRec = A.store.getRec('sift_lost');
    A.store.startEdit(liveRec);
    // Правка 1 на месте: w[0] = 60, сохраняем -> opId = OP1, ACK теряется после принятия сервером
    liveRec.data.samples[0].w[0] = 60;
    A.store.save(liveRec);
    const op1 = liveRec.opId;
    dropPushCount = 1;
    seenPushes.length = 0;
    await A.store.sync();
    assert.deepEqual(Array.from(A.store.state.outbox), ['sift_lost']);

    // Теперь имитируем переполненный localStorage (если бы пришёл 422, запись застряла бы в вечном 422)
    // и меняем samples НА МЕСТЕ ДО повторного save() (как в 2.5с окне views-sift.js)!
    lsA.setFail((k) => k === 'tmr.pushErrors');
    liveRec.data.samples[0].w[0] = 75;
    liveRec.data.samples.push(JSON.parse(JSON.stringify(s2)));

    // sendBeaconNow обязан отправить под OP1 снимок правки 1 (w=60, 1 проба), а не мутированные данные!
    A.store.sendBeaconNow();
    assert.equal(A.beacons.length, 1);
    assert.equal(A.beacons[0].body.records[0].opId, op1);
    assert.equal(A.beacons[0].body.records[0].data.samples.length, 1);
    assert.equal(A.beacons[0].body.records[0].data.samples[0].w[0], 60);

    // Повторный sync(): 1-й запрос повторяет OP1 со снимком w=60 (200 replayed, БЕЗ 422!),
    // видит мутацию на месте (БЕЗ тихого подтверждения!), выпускает OP2 и сразу досылает [w=75, smp_2]!
    seenPushes.length = 0;
    await A.store.sync();
    lsA.setFail(null);
    assert.equal(A.store.pushErrors().length, 0, 'Не должно быть 422 ошибки');
    assert.equal(A.store.state.outbox.length, 0);
    assert.equal(seenPushes.length, 2, 'Сначала повтор OP1, затем досылка OP2 с новыми пробами');
    assert.equal(seenPushes[0].records[0].opId, op1);
    assert.equal(seenPushes[0].records[0].data.samples.length, 1);
    assert.notEqual(seenPushes[1].records[0].opId, op1);
    assert.equal(seenPushes[1].records[0].data.samples.length, 2);
    assert.equal(seenPushes[1].records[0].data.samples[0].w[0], 75);

    await B.store.sync();
    const onServer4a = B.store.getRec('sift_lost');
    assert.equal(onServer4a.data.samples.length, 2);
    assert.equal(onServer4a.data.samples[0].w[0], 75);
    assert.equal(onServer4a.data.samples[1].id, 'smp_2');

    // === 4b: In-flight push (ACK ещё в пути) + in-place мутация samples -> НЕ подтверждается молча ===
    let releaseInflight, inflightStarted;
    const waitInflight = new Promise((r) => { inflightStarted = r; });
    const inflightGate = new Promise((r) => { releaseInflight = r; });
    let holdOnce = true;
    const C = await openClient(srv, {
      user: 'C',
      async intercept(urlPath, opts, forward) {
        if (urlPath === '/api/push' && holdOnce) {
          holdOnce = false;
          inflightStarted();
          const res = await forward();
          await inflightGate;
          return res;
        }
        return null;
      }
    });
    const recC = C.store.getRec('sift_lost');
    C.store.startEdit(recC);
    recC.data.samples[0].w[0] = 81;
    C.store.save(recC);
    const syncPromise = C.store.sync();
    await waitInflight;
    // Пока запрос с w=81 в пути, оператор на месте меняет w=88 и добавляет smp_3
    recC.data.samples[0].w[0] = 88;
    recC.data.samples.push(JSON.parse(JSON.stringify(s3)));
    releaseInflight();
    await syncPromise;

    await B.store.sync();
    const onServer4b = B.store.getRec('sift_lost');
    assert.equal(onServer4b.data.samples.length, 3, 'smp_3 не должна потеряться из-за тихого подтверждения');
    assert.equal(onServer4b.data.samples[0].w[0], 88);
    assert.equal(C.store.pushErrors().length, 0);

    // === 4c: Реальный views-sift.js (viewEdit + 2.5s editTimer) + потерянный ACK + правка на месте ===
    let dropSiftOnce = false;
    const SiftClient = await openClient(srv, {
      user: 'SiftOp',
      withSift: true,
      captureTimers: true,
      async intercept(urlPath, opts, forward) {
        if (urlPath === '/api/push' && dropSiftOnce) {
          dropSiftOnce = false;
          await forward();
          throw new Error('wifi drop in barn');
        }
        return null;
      }
    });
    SiftClient.win.Views.viewEdit('sift_lost');
    const uiRec = SiftClient.store.getRec('sift_lost');
    // Имитация ввода в первой пробе через форму + срабатывание 2.5с таймера автосохранения
    uiRec.data.samples[0].w[0] = 91;
    SiftClient.getEl('#f-comment').oninput({ target: { value: 'первый ввод' } });
    SiftClient.flushTimers(); // commit -> S.save(uiRec) -> OP_ui_1
    dropSiftOnce = true;
    await SiftClient.store.sync(); // сервер принял w=91, ACK потерян!
    assert.deepEqual(Array.from(SiftClient.store.state.outbox), ['sift_lost']);

    // Оператор добавляет новую пробу через кнопку #add-fresh (правит samples на месте, таймер ещё не сработал!)
    SiftClient.getEl('#add-fresh').onclick();
    const addedSmp = uiRec.data.samples[uiRec.data.samples.length - 1];
    addedSmp.w = [45, 195, 205, 255];
    // Фоновый sync при восстановлении Wi-Fi срабатывает ДО 2.5с таймера:
    await SiftClient.store.sync();
    // Затем срабатывает и 2.5с таймер:
    SiftClient.flushTimers();
    await SiftClient.store.sync();
    assert.equal(SiftClient.store.pushErrors().length, 0);
    await B.store.sync();
    const onServer4c = B.store.getRec('sift_lost');
    assert.equal(onServer4c.data.samples.length, 4);
    assert.ok(onServer4c.data.samples.some((x) => x.id === addedSmp.id && x.w[0] === 45));

    // === 4d: Потерянный ACK при параллельном конфликте samples + правка на месте ===
    await A.store.sync();
    await B.store.sync();
    const rBase = A.store.revOf('sift_lost');
    const recB = JSON.parse(JSON.stringify(B.store.getRec('sift_lost').data));
    recB.samples[0].w[0] = 111;
    B.store.save({ id: 'sift_lost', kind: 'session', rev: rBase, data: recB });
    await B.store.sync();

    const recAConf = A.store.getRec('sift_lost');
    A.store.startEdit(recAConf);
    recAConf.data.samples[0].w[0] = 122;
    A.store.save(recAConf);
    dropPushCount = 1;
    await A.store.sync(); // сервер зафиксировал conflict: samples, ACK потерян
    // До повтора A добавляет на месте новую независимую пробу smp_indep
    recAConf.data.samples.push({ id: 'smp_indep', point: 9, type: 'fresh', w: [40, 180, 210, 270] });
    await A.store.sync();
    assert.equal(A.store.pushErrors().length, 0, 'Не должно быть 422 при потере ACK с конфликтом');
    assert.ok(A.store.syncConflicts().some((c) => c.recId === 'sift_lost' && c.code === 'samples'), 'Конфликт не потерян');
    await B.store.sync();
    assert.ok(B.store.getRec('sift_lost').data.samples.some((x) => x.id === 'smp_indep'), 'Новая проба A объединена на сервере');
    assert.equal(B.store.getRec('sift_lost').data.samples[0].w[0], 111, 'Спорная проба B не затёрта молча');
  } finally {
    srv.close();
  }
});

test('5. Смешанные версии 2.3.14/2.3.15, локальная очередь (pending/parked) и контекст после отката (same-epoch и новая эпоха)', async () => {
  // === 5a: Смешанные версии + локальная очередь (tmr.p.* / tmr.q.* / adoptPending) ===
  const srv = await startHttpServer({ legacy2314: true });
  try {
    const lsShared = makeLS();
    const tab1 = await openClient(srv, { ls: lsShared, user: 'Tab1', withSettings: true });
    tab1.store.save({ id: 'q_rec', kind: 'intake', data: intakeData(1800, 90) });
    await tab1.store.sync();

    // Имитация второй закрытой вкладки той же базы (старый ключ tmr.p.* > 60 сек + припаркованный tmr.q.*)
    const oldAt = new Date(Date.now() - 120000).toISOString();
    lsShared.setItem('tmr.p.closed_tab_rec', JSON.stringify({
      id: 'closed_tab_rec', kind: 'walk', data: { date: '2026-12-22', group: 'A', chewing: 19, resting: 6 },
      deleted: false, updatedAt: oldAt, author: 'Tab2', opId: 'op-closed-1',
      _db: tab1.store.state.dbId, _ep: tab1.store.state.epoch
    }));
    lsShared.setItem('tmr.q.parked_rec.' + oldAt, JSON.stringify({
      id: 'parked_rec', kind: 'walk', data: { date: '2026-12-23', group: 'A', chewing: 23, resting: 7 },
      deleted: false, updatedAt: oldAt, author: 'Tab2', opId: 'op-parked-1',
      _db: tab1.store.state.dbId, _ep: tab1.store.state.epoch
    }));
    await tab1.store.sync();
    const recsAfterQueue = (await rawHttp(srv, '/api/sync?since=0')).body.records;
    assert.ok(recsAfterQueue.some((r) => r.id === 'closed_tab_rec'), 'Правка закрытой вкладки подхвачена adoptPending');
    assert.ok(recsAfterQueue.some((r) => r.id === 'parked_rec'), 'Припаркованная правка tmr.q.* отправлена');

    // План замены JSON открыт в UI до отката базы
    const jsonPlan = await tab1.store.prepareJsonImport([{ id: 'q_rec', kind: 'intake', data: intakeData(2222, 111) }]);
    tab1.store.save({ id: 'unsent_before_rollback', kind: 'walk', data: { date: '2026-12-24', group: 'A', chewing: 31, resting: 9 } });
    // Откат rev без смены эпохи (rev падает до 1): неотправленная запись уходит в карантин, контекст обновляется до rev=1
    await rawHttp(srv, '/__test/rollback_rev_same_epoch', { rev: 1 });
    await tab1.store.sync();
    assert.equal(tab1.store.state.rev, 1);
    assert.equal(tab1.store.state.outbox.length, 0);
    assert.ok(tab1.store.quarantine() && tab1.store.quarantine().records.some((r) => r.id === 'unsent_before_rollback'));
    assert.ok(tab1.store.rollbackArchive().length >= 1);
    // Старый jsonPlan (с rev > текущего серверного rev=1) отклоняется сервером с 409!
    await assert.rejects(
      tab1.store.executeJsonReplace(jsonPlan, { mode: 'replace' }),
      (e) => e.status === 409
    );

    // Откат в новую эпоху через backup_restore: state.info.epoch и state.epoch согласованы, старые планы отклоняются 409
    const jsonPlan2 = await tab1.store.prepareJsonImport([{ id: 'q_rec', kind: 'intake', data: intakeData(2333, 115) }]);
    await rawHttp(srv, '/__test/backup_restore', {});
    await tab1.store.sync();
    assert.equal(String(tab1.store.state.epoch), String(tab1.store.state.info.epoch));
    assert.notEqual(String(tab1.store.state.epoch), String(jsonPlan2.epoch));
    await assert.rejects(
      tab1.store.executeJsonReplace(jsonPlan2, { mode: 'replace' }),
      (e) => e.status === 409
    );

    // Горячий откат сервера 2.3.15 -> 2.3.14 блокирует executeJsonReplace (426) ДО отправки /api/push
    const planBeforeDowngrade = await tab1.store.prepareJsonImport([{ id: 'after_ep', kind: 'walk', data: { date: '2026-12-22', group: 'A', chewing: 11, resting: 4 } }]);
    await rawHttp(srv, '/__test/set_version', { version: '2.3.14' });
    await assert.rejects(
      tab1.store.executeJsonReplace(planBeforeDowngrade, { mode: 'replace' }),
      (e) => e.status === 426 && e.code === 'version_mismatch'
    );
    assert.equal(tab1.store.serverVersionMismatch(), '2.3.14');
    assert.ok(!(await rawHttp(srv, '/api/sync?since=0')).body.records.some((r) => r.id === 'after_ep'));
  } finally {
    srv.close();
  }
});

test('6. db._replace_history на реальном HTTP: запись и rollback проходят после 1 и 2 кратковременных PermissionError на .history-checkpoint', async () => {
  const srv = await startHttpServer({ patchCheckpointReplace: true });
  try {
    const pushStatuses = [];
    const A = await openClient(srv, {
      user: 'A',
      async intercept(urlPath, opts, forward) {
        if (urlPath === '/api/push') {
          const res = await forward();
          pushStatuses.push(res.status);
          return res;
        }
        return null;
      }
    });

    A.store.save({ id: 'w_base', kind: 'walk', data: { date: '2026-12-22', group: 'A', chewing: 10, resting: 5 } });
    await A.store.sync();
    const initialEpoch = String(A.store.state.epoch);

    // 6a: 1 кратковременный PermissionError -> реальный POST /api/push проходит со 2-й попытки
    pushStatuses.length = 0;
    await rawHttp(srv, '/__test/arm_checkpoint_perm_error', { count: 1 });
    A.store.save({ id: 'w_retry_1', kind: 'walk', data: { date: '2026-12-22', group: 'A', chewing: 11, resting: 6 } });
    await A.store.sync();
    assert.deepEqual(pushStatuses, [200]);
    assert.equal(A.store.state.outbox.length, 0);
    assert.equal(A.store.pushErrors().length, 0);
    const st1 = (await rawHttp(srv, '/__test/checkpoint_stats', {})).body;
    assert.equal(st1.attempts, 2);
    assert.equal(st1.errors, 1);
    assert.equal(st1.successes, 1);
    assert.equal(st1.remaining, 0);
    const sync1 = (await rawHttp(srv, '/api/sync?since=0')).body;
    assert.equal(String(sync1.epoch), initialEpoch);
    assert.equal(sync1.records.find((r) => r.id === 'w_retry_1')?.data.chewing, 11);

    // 6b: 2 кратковременных PermissionError -> реальный POST /api/push проходит с 3-й попытки
    pushStatuses.length = 0;
    await rawHttp(srv, '/__test/arm_checkpoint_perm_error', { count: 2 });
    A.store.save({ id: 'w_retry_1', kind: 'walk', rev: A.store.revOf('w_retry_1'), data: { date: '2026-12-22', group: 'A', chewing: 22, resting: 6 } });
    A.store.save({ id: 'w_retry_2', kind: 'walk', data: { date: '2026-12-23', group: 'A', chewing: 25, resting: 7 } });
    await A.store.sync();
    assert.deepEqual(pushStatuses, [200]);
    assert.equal(A.store.state.outbox.length, 0);
    assert.equal(A.store.pushErrors().length, 0);
    const st2 = (await rawHttp(srv, '/__test/checkpoint_stats', {})).body;
    assert.equal(st2.attempts, 3);
    assert.equal(st2.errors, 2);
    assert.equal(st2.successes, 1);
    assert.equal(st2.remaining, 0);
    const sync2 = (await rawHttp(srv, '/api/sync?since=0')).body;
    assert.equal(String(sync2.epoch), initialEpoch);
    assert.equal(sync2.records.find((r) => r.id === 'w_retry_1')?.data.chewing, 22);
    assert.equal(sync2.records.find((r) => r.id === 'w_retry_2')?.data.chewing, 25);

    // 6c: тот же путь /__test/rollback_rev_same_epoch из client-late-2315.test.cjs:506 проходит при 1 и 2 PermissionError
    await rawHttp(srv, '/__test/arm_checkpoint_perm_error', { count: 1 });
    const rb1 = await rawHttp(srv, '/__test/rollback_rev_same_epoch', { rev: 2 });
    assert.equal(rb1.status, 200);
    assert.equal(rb1.body.ok, true);
    assert.equal(rb1.body.rev, 2);
    assert.equal(String(rb1.body.epoch), initialEpoch);
    const stRb1 = (await rawHttp(srv, '/__test/checkpoint_stats', {})).body;
    assert.equal(stRb1.attempts, 2);
    assert.equal(stRb1.errors, 1);
    assert.equal(stRb1.successes, 1);

    await rawHttp(srv, '/__test/arm_checkpoint_perm_error', { count: 2 });
    const rb2 = await rawHttp(srv, '/__test/rollback_rev_same_epoch', { rev: 1 });
    assert.equal(rb2.status, 200);
    assert.equal(rb2.body.ok, true);
    assert.equal(rb2.body.rev, 1);
    assert.equal(String(rb2.body.epoch), initialEpoch);
    const stRb2 = (await rawHttp(srv, '/__test/checkpoint_stats', {})).body;
    assert.equal(stRb2.attempts, 3);
    assert.equal(stRb2.errors, 2);
    assert.equal(stRb2.successes, 1);

    const stray = fs.readdirSync(srv.dataDir).filter((f) => !f.startsWith('tmr.sqlite') && f !== 'config.json' && f !== 'backups');
    assert.deepEqual(stray, [], 'Не должно оставаться временных файлов после успешных повторов _replace_history');
  } finally {
    srv.close();
  }
});

test('7. Постоянный PermissionError на .history-checkpoint: HTTP-запись отклоняется без потери данных, сохранён отрицательный сценарий rollback (>=6 отказов)', async () => {
  const srv = await startHttpServer({ patchCheckpointReplace: true });
  try {
    const pushStatuses = [];
    const A = await openClient(srv, {
      user: 'A',
      async intercept(urlPath, opts, forward) {
        if (urlPath === '/api/push') {
          const res = await forward();
          pushStatuses.push(res.status);
          return res;
        }
        return null;
      }
    });

    A.store.save({ id: 'w_keep_1', kind: 'walk', data: { date: '2026-12-22', group: 'A', chewing: 10, resting: 5 } });
    A.store.save({ id: 'w_keep_2', kind: 'walk', data: { date: '2026-12-22', group: 'A', chewing: 20, resting: 6 } });
    await A.store.sync();
    const before = (await rawHttp(srv, '/api/sync?since=0')).body;
    assert.equal(before.records.length, 2);

    // 7a: Постоянный отказ (count: -1) при реальной HTTP-записи POST /api/push -> ровно 6 попыток, HTTP 500, данные не теряются
    pushStatuses.length = 0;
    await rawHttp(srv, '/__test/arm_checkpoint_perm_error', { count: -1 });
    A.store.save({ id: 'w_unsent', kind: 'walk', data: { date: '2026-12-23', group: 'A', chewing: 33, resting: 8 } });
    await A.store.sync();
    assert.deepEqual(pushStatuses, [500], 'При постоянном отказе .history-checkpoint сервер обязан отклонить POST /api/push');
    const stPersist = (await rawHttp(srv, '/__test/checkpoint_stats', {})).body;
    assert.equal(stPersist.attempts, 6, 'db._replace_history должен исчерпать ровно 6 попыток');
    assert.equal(stPersist.errors, 6);
    assert.equal(stPersist.successes, 0);
    assert.match(srv.getStderr(), /PermissionError.*history-checkpoint/i);

    // Серверная база не повреждена, транзакция откатана, эпоха не сломана, а клиент сохранил запись в outbox
    const afterFail = (await rawHttp(srv, '/api/sync?since=0')).body;
    assert.equal(afterFail.rev, before.rev);
    assert.equal(String(afterFail.epoch), String(before.epoch));
    assert.equal(afterFail.records.length, 2);
    assert.equal(afterFail.records.find((r) => r.id === 'w_keep_1')?.data.chewing, 10);
    assert.equal(afterFail.records.find((r) => r.id === 'w_keep_2')?.data.chewing, 20);
    assert.equal(afterFail.records.find((r) => r.id === 'w_unsent'), undefined);
    assert.deepEqual(Array.from(A.store.state.outbox), ['w_unsent'], 'Неотправленная запись клиента не должна потеряться');
    assert.equal(A.store.getRec('w_unsent')?.data.chewing, 33);
    assert.equal(A.store.pushErrors().length, 0);

    // После снятия блокировки клиент спокойно досылает w_unsent, все 3 записи целы
    pushStatuses.length = 0;
    await rawHttp(srv, '/__test/arm_checkpoint_perm_error', { count: 0 });
    await A.store.sync();
    assert.deepEqual(pushStatuses, [200]);
    assert.equal(A.store.state.outbox.length, 0);
    const afterRecover = (await rawHttp(srv, '/api/sync?since=0')).body;
    assert.equal(String(afterRecover.epoch), String(before.epoch));
    assert.equal(afterRecover.records.length, 3);
    assert.equal(afterRecover.records.find((r) => r.id === 'w_unsent')?.data.chewing, 33);

    // 7b: Сохранённый прошлый отрицательный сценарий (client-late-2315.test.cjs:506) с достаточным числом отказов (>=6):
    // неперехваченный PermissionError в TestHandler рвёт соединение (fetch failed), но транзакция откатывается и данные не теряются
    await rawHttp(srv, '/__test/arm_checkpoint_perm_error', { count: 6 });
    await assert.rejects(
      rawHttp(srv, '/__test/rollback_rev_same_epoch', { rev: 1 }),
      (err) => err && /fetch failed/i.test(String(err.message))
    );
    const stRbFail = (await rawHttp(srv, '/__test/checkpoint_stats', {})).body;
    assert.equal(stRbFail.attempts, 6);
    assert.equal(stRbFail.errors, 6);
    assert.equal(stRbFail.successes, 0);
    assert.equal(stRbFail.remaining, 0);
    assert.match(srv.getStderr(), /PermissionError.*history-checkpoint/i);

    const afterRbFail = (await rawHttp(srv, '/api/sync?since=0')).body;
    assert.equal(afterRbFail.rev, afterRecover.rev, 'Неудачный rollback обязан откатиться полностью');
    assert.equal(String(afterRbFail.epoch), String(before.epoch));
    assert.equal(afterRbFail.records.length, 3);
    assert.equal(afterRbFail.records.find((r) => r.id === 'w_keep_1')?.data.chewing, 10);
    assert.equal(afterRbFail.records.find((r) => r.id === 'w_keep_2')?.data.chewing, 20);
    assert.equal(afterRbFail.records.find((r) => r.id === 'w_unsent')?.data.chewing, 33);

    const stray = fs.readdirSync(srv.dataDir).filter((f) => !f.startsWith('tmr.sqlite') && f !== 'config.json' && f !== 'backups');
    assert.deepEqual(stray, [], 'Не должно оставаться временных файлов после стойких отказов _replace_history');
  } finally {
    srv.close();
  }
});
