/* Память браузера «Анализ кормления»: копия базы — в IndexedDB, неотправленные правки — в localStorage.
 *
 * В localStorage помещается около 5 млн символов — этого хватает меньше чем на год записей фермы, поэтому копия базы
 * живёт в IndexedDB. Неотправленная правка пишется в localStorage сразу и отдельным ключом tmr.p.<id>: она не пропадёт,
 * если вкладку закрыть в ту же секунду, и вторая вкладка её не затрёт. Без IndexedDB всё хранится в localStorage. */
(function (root) {
  'use strict';
  var DB_NAME = 'tmr', OPEN_TIMEOUT = 2500, READ_TIMEOUT = 15000, PENDING = 'tmr.p.';
  var CACHE_KEYS = ['tmr.recs', 'tmr.outbox', 'tmr.rev'];

  var db = null;
  var written = {};          // что уже лежит в IndexedDB: id → признаки записанной версии
  var ownPending = {};       // какие ключи tmr.p.* записала или подхватила эта вкладка: id → метка версии
  var useIdb = false, reopening = false, writing = false, writeAgain = false, rewriteAll = false, legacyLeft = false;
  var source = null, onState = function () {}, waiters = [];

  var LS = {
    get: function (k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } },
    remove: function (k) { try { localStorage.removeItem(k); } catch (e) { /* хранилище закрыто настройками браузера */ } }
  };

  function stamp(r) { return (r.updatedAt || '') + '@' + (r.rev || 0); }

  function listPending() {
    var out = [], keys = [], i;
    try {
      for (i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf(PENDING) === 0) keys.push(k);
      }
    } catch (e) { return out; }
    keys.forEach(function (key) {
      var r = LS.get(key, null);
      if (r && r.id && r.kind && PENDING + r.id === key) out.push(r);
    });
    return out;
  }

  // Ключи tmr.p.* приводятся в соответствие с очередью. false — часть правок не поместилась в localStorage.
  function savePending(state) {
    var ok = true, queued = {};
    state.outbox.forEach(function (id) {
      var r = state.recs[id];
      if (!r) return;
      queued[id] = true;
      if (ownPending[id] === stamp(r)) return;
      if (LS.set(PENDING + id, r)) ownPending[id] = stamp(r);
      else ok = false;
    });
    Object.keys(ownPending).forEach(function (id) {
      if (queued[id]) return;
      var cur = LS.get(PENDING + id, null);
      if (!cur || stamp(cur) === ownPending[id]) LS.remove(PENDING + id);   // более новую правку другой вкладки не трогаем
      delete ownPending[id];
    });
    return ok;
  }

  function openDb() {
    return new Promise(function (resolve) {
      var done = false, timer = null, req;
      var finish = function (val) {
        if (done) { if (val) val.close(); return; }
        done = true;
        clearTimeout(timer);
        resolve(val);
      };
      timer = setTimeout(function () { finish(null); }, OPEN_TIMEOUT);
      try {
        req = root.indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = function () {
          req.result.createObjectStore('recs', { keyPath: 'id' });
          req.result.createObjectStore('meta', { keyPath: 'k' });
        };
        req.onsuccess = function () { finish(req.result); };
        req.onerror = function () { finish(null); };
      } catch (e) { finish(null); }
    });
  }

  function readDb(conn) {
    return new Promise(function (resolve, reject) {
      var out = { rows: [], meta: null }, tx = conn.transaction(['recs', 'meta'], 'readonly');
      var timer = setTimeout(function () { reject(new Error('IndexedDB не отвечает')); }, READ_TIMEOUT);
      var rq = tx.objectStore('recs').getAll(), mq = tx.objectStore('meta').get('state');
      rq.onsuccess = function () { out.rows = rq.result || []; };
      mq.onsuccess = function () { out.meta = mq.result || null; };
      tx.oncomplete = function () { clearTimeout(timer); resolve(out); };
      tx.onerror = tx.onabort = function () { clearTimeout(timer); reject(tx.error || new Error('IndexedDB: чтение прервано')); };
    });
  }

  function signature(r, pending) {
    return { rec: r, data: r.data, rev: r.rev, at: r.updatedAt, del: Boolean(r.deleted), p: pending };
  }
  function sameSignature(a, b) {
    return a.rec === b.rec && a.data === b.data && a.rev === b.rev && a.at === b.at && a.del === b.del && a.p === b.p;
  }

  function attach(conn) {
    db = conn;
    conn.onversionchange = function () { conn.close(); if (db === conn) db = null; };
    conn.onclose = function () { if (db === conn) db = null; };
  }
  // Телефон закрывает соединение у вкладки, которая долго была в фоне.
  function reopen() {
    if (reopening) return;
    reopening = true;
    openDb().then(function (conn) {
      reopening = false;
      if (conn) { attach(conn); writeDb(); } else finishWrite(false);
    });
  }

  // Прочитать всё, что запомнил браузер. Обещание не отклоняется: при любой неполадке остаётся localStorage.
  function open() {
    var legacy = {
      recs: LS.get('tmr.recs', null), outbox: LS.get('tmr.outbox', []), rev: LS.get('tmr.rev', 0),
      dbId: LS.get('tmr.dbId', ''), epoch: LS.get('tmr.epoch', '')
    };
    var hasLegacy = Boolean(legacy.recs || (legacy.outbox && legacy.outbox.length));
    var legacyRecs = legacy.recs || {};
    var out = { mode: 'ls', recs: legacyRecs, outbox: [], rev: legacy.recs ? legacy.rev : 0, dbId: legacy.dbId, epoch: legacy.epoch };

    var takePending = function (r) {
      var cur = out.recs[r.id];
      if (out.outbox.indexOf(r.id) >= 0 && cur && String(cur.updatedAt || '') > String(r.updatedAt || '')) return;
      out.recs[r.id] = r;
      if (out.outbox.indexOf(r.id) < 0) out.outbox.push(r.id);
    };
    var finish = function () {
      (Array.isArray(legacy.outbox) ? legacy.outbox : []).forEach(function (id) { if (legacyRecs[id]) takePending(legacyRecs[id]); });
      listPending().forEach(function (r) {
        takePending(r);
        ownPending[r.id] = stamp(r);
      });
      return out;
    };

    return openDb().then(function (conn) {
      if (!conn) return finish();
      return readDb(conn).then(function (stored) {
        attach(conn);
        useIdb = true;
        out.mode = 'idb';
        legacyLeft = hasLegacy;
        if (stored.meta) {
          out.recs = {};
          out.rev = stored.meta.rev || 0;
          out.dbId = stored.meta.dbId || '';
          out.epoch = stored.meta.epoch || '';
        }
        // Тот же порядок, в котором записи присылает сервер: от него зависят списки с одинаковой датой.
        stored.rows.sort(function (a, b) { return ((a.r || {}).rev || 0) - ((b.r || {}).rev || 0); });
        stored.rows.forEach(function (row) {
          if (!row || !row.r) return;
          out.recs[row.id] = row.r;
          written[row.id] = signature(row.r, Boolean(row.p));
          if (row.p) out.outbox.push(row.id);
        });
        return finish();
      }, function () {
        conn.close();
        return finish();
      });
    });
  }

  // Записать отличия памяти от IndexedDB. Записи и номер последней ревизии уходят одной транзакцией: если она не
  // завершится, в следующий раз синхронизация начнётся с прежней ревизии и ничего не пропустит.
  function writeDb() {
    if (!source) return;
    if (writing) { writeAgain = true; return; }
    if (!db) { reopen(); return; }
    var tx, next = {}, all = false;
    try {
      tx = db.transaction(['recs', 'meta'], 'readwrite');
    } catch (e) {
      db = null;
      reopen();
      return;
    }
    writing = true;
    var recs = tx.objectStore('recs'), meta = tx.objectStore('meta'), mq = meta.get('state');
    mq.onsuccess = function () {
      var state = source(), cur = mq.result, queued = {};
      all = rewriteAll || !cur || cur.dbId !== state.dbId || cur.epoch !== state.epoch;
      // Другая вкладка уже записала базу новее нашей: свои правки сохраняем, остальное не откатываем.
      var behind = !all && cur.rev > state.rev;
      state.outbox.forEach(function (id) { queued[id] = true; });
      if (all) recs.clear();
      Object.keys(state.recs).forEach(function (id) {
        var r = state.recs[id], mine = Boolean(queued[id]), was = all ? null : written[id];
        if (!r || (r.deleted && !mine)) return;
        var sig = signature(r, mine);
        if (was && sameSignature(was, sig)) { next[id] = was; return; }
        if (behind && !mine) { if (was) next[id] = was; return; }
        recs.put({ id: id, r: r, p: mine ? 1 : 0 });
        next[id] = sig;
      });
      if (behind) {
        Object.keys(written).forEach(function (id) { if (!next[id]) next[id] = written[id]; });
        return;
      }
      if (!all) Object.keys(written).forEach(function (id) { if (!next[id]) recs.delete(id); });
      meta.put({ k: 'state', rev: state.rev, dbId: state.dbId, epoch: state.epoch });
    };
    tx.oncomplete = function () {
      written = next;
      if (all) rewriteAll = false;
      if (legacyLeft) { CACHE_KEYS.forEach(LS.remove); legacyLeft = false; }
      finishWrite(true);
    };
    tx.onabort = function () { finishWrite(false); };
  }
  function finishWrite(ok) {
    writing = false;
    onState(ok);
    if (writeAgain && ok) { writeAgain = false; writeDb(); return; }
    writeAgain = false;
    waiters.splice(0).forEach(function (fn) { fn(ok); });
  }

  function saveCacheToLocalStorage(state) {
    var recs = {};
    Object.keys(state.recs).forEach(function (id) {
      var r = state.recs[id];
      if (r && (!r.deleted || state.outbox.indexOf(id) >= 0)) recs[id] = r;
    });
    if (LS.set('tmr.recs', recs) && LS.set('tmr.rev', state.rev) && LS.set('tmr.outbox', state.outbox)) return true;
    // Не поместилось. Копию базы можно скачать снова, а неотправленные правки — нет: освобождаем место им.
    CACHE_KEYS.forEach(LS.remove);
    return false;
  }

  // Сохранить состояние. Неотправленные правки пишутся сразу, копия базы — в фоне.
  function persist(state) {
    LS.set('tmr.dbId', state.dbId);
    LS.set('tmr.epoch', state.epoch);
    var pendingOk = savePending(state);
    if (useIdb) { writeDb(); return true; }
    var cacheOk = saveCacheToLocalStorage(state);
    if (!pendingOk) pendingOk = savePending(state);
    onState(cacheOk && pendingOk);
    return pendingOk;
  }

  root.TMRStorage = {
    LS: LS,
    open: open,
    persist: persist,
    listPending: listPending,
    adopt: function (r) { ownPending[r.id] = stamp(r); },
    // Копия базы больше не продолжает прежнюю (другая база или откат): при следующей записи переписать её целиком.
    reset: function () { rewriteAll = true; },
    init: function (getState, stateListener) { source = getState; onState = stateListener; },
    // Дождаться конца фоновой записи (перед перезагрузкой страницы и в тестах).
    flush: function () {
      return new Promise(function (resolve) {
        if (!writing && !reopening) { resolve(true); return; }
        waiters.push(resolve);
      });
    }
  };
})(window);
