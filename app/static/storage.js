/* Память браузера «Анализ кормления»: копия базы — в IndexedDB, неотправленные правки — в localStorage.
 *
 * В localStorage помещается около 5 млн символов — этого хватает меньше чем на год записей фермы, поэтому копия базы
 * живёт в IndexedDB. Неотправленная правка пишется в localStorage сразу и отдельным ключом tmr.p.<id>: она не пропадёт,
 * если вкладку закрыть в ту же секунду. Если ту же запись правит вторая вкладка, её вариант откладывается в ключ
 * tmr.q.<id>.<время> и отправляется отдельно. Без IndexedDB всё хранится в localStorage. */
(function (root) {
  'use strict';
  var DB_NAME = 'tmr', OPEN_TIMEOUT = 2500, READ_TIMEOUT = 15000, PENDING = 'tmr.p.', PARKED = 'tmr.q.';
  var CACHE_KEYS = ['tmr.recs', 'tmr.outbox', 'tmr.rev'];

  var db = null;
  var written = {};          // что уже лежит в IndexedDB: id → признаки записанной версии
  var ownPending = {};       // какие ключи tmr.p.* записала или подхватила эта вкладка: id → метка версии
  var borrowed = {};         // правки, прочитанные из памяти браузера: их могла сделать другая, ещё открытая вкладка
  var pendingOk = true, cacheRecent = Infinity;
  var useIdb = false, reopening = false, writing = false, writeAgain = false, rewriteAll = false, legacyLeft = false;
  var source = null, onState = function () {}, waiters = [];

  var LS = {
    get: function (k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } },
    remove: function (k) { try { localStorage.removeItem(k); } catch (e) { /* хранилище закрыто настройками браузера */ } }
  };

  function stamp(r, dbId, epoch) { return (r.updatedAt || '') + '@' + (r.rev || 0) + '@' + (dbId || '') + '@' + (epoch || ''); }

  // Правка хранится вместе с базой, к которой относится: _db и _ep на сервер не уходят.
  function readEntry(key) {
    var raw = LS.get(key, null);
    if (!raw || !raw.id || !raw.kind) return null;
    var e = { key: key, id: raw.id, dbId: raw._db || '', epoch: raw._ep || '' };
    delete raw._db;
    delete raw._ep;
    e.rec = raw;
    e.stamp = stamp(raw, e.dbId, e.epoch);
    return e;
  }
  function writeEntry(key, r, dbId, epoch) {
    var raw = Object.assign({}, r, { _db: dbId || '', _ep: epoch || '' });
    if (LS.set(key, raw)) return true;
    if (!raw.sent && !raw.orig) return false;
    // Места мало: сама правка важнее сведений о том, с чего она началась.
    delete raw.sent;
    delete raw.orig;
    return LS.set(key, raw);
  }
  function sameBase(e, state) {
    return (!e.dbId || !state.dbId || e.dbId === state.dbId) && (!e.epoch || !state.epoch || String(e.epoch) === String(state.epoch));
  }

  function listKeys(prefix) {
    var keys = [], i;
    try {
      for (i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf(prefix) === 0) keys.push(k);
      }
    } catch (e) { return []; }
    return keys;
  }
  function listPending() {
    return listKeys(PENDING).map(readEntry).filter(function (e) { return e && PENDING + e.id === e.key; });
  }
  function listParked() {
    return listKeys(PARKED).map(readEntry).filter(Boolean).sort(function (a, b) {
      return String(a.rec.updatedAt || '') < String(b.rec.updatedAt || '') ? -1 : 1;
    });
  }
  function park(r, dbId, epoch) { return writeEntry(PARKED + r.id + '.' + (r.updatedAt || ''), r, dbId, epoch); }

  // Ключи tmr.p.* приводятся в соответствие с очередью. false — часть правок не поместилась в localStorage.
  function savePending(state) {
    var ok = true, queued = {};
    state.outbox.forEach(function (id) {
      var r = state.recs[id];
      if (!r) return;
      queued[id] = true;
      var mark = stamp(r, state.dbId, state.epoch);
      if (ownPending[id] === mark) return;
      var there = readEntry(PENDING + id);
      // Ту же запись успела изменить другая вкладка: её вариант отправится отдельно, а сервер объединит оба.
      if (there && there.stamp !== ownPending[id] && there.stamp !== mark && !park(there.rec, there.dbId, there.epoch)) { ok = false; return; }
      if (writeEntry(PENDING + id, r, state.dbId, state.epoch)) {
        ownPending[id] = mark;
        if (borrowed[id] && there && there.rec.updatedAt === r.updatedAt) borrowed[id] = mark; else delete borrowed[id];
      } else ok = false;
    });
    Object.keys(ownPending).forEach(function (id) {
      if (queued[id]) return;
      var cur = readEntry(PENDING + id);
      if (!cur || cur.stamp === ownPending[id]) LS.remove(PENDING + id);   // более новую правку другой вкладки не трогаем
      delete ownPending[id];
      delete borrowed[id];
    });
    return ok;
  }

  function adopt(e) { ownPending[e.id] = e.stamp; borrowed[e.id] = e.stamp; }

  // Перед отправкой: правку, прочитанную из памяти браузера, её вкладка могла уже отправить или изменить.
  // Возвращает {id: свежая запись или null, если отправлять больше нечего}.
  function refreshBorrowed(state) {
    var out = {};
    Object.keys(borrowed).forEach(function (id) {
      var r = state.recs[id];
      if (state.outbox.indexOf(id) < 0 || !r) { delete borrowed[id]; return; }
      var cur = readEntry(PENDING + id);
      if (cur && cur.stamp === ownPending[id]) return;
      if (cur && !sameBase(cur, state)) return;
      out[id] = cur ? cur.rec : null;
      if (cur) adopt(cur); else { delete borrowed[id]; delete ownPending[id]; }
    });
    return out;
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
      var out = { rows: [], meta: null, quarantine: null }, tx = conn.transaction(['recs', 'meta'], 'readonly');
      var timer = setTimeout(function () { reject(new Error('IndexedDB не отвечает')); }, READ_TIMEOUT);
      var rq = tx.objectStore('recs').getAll(), mq = tx.objectStore('meta').get('state'), qq = tx.objectStore('meta').get('quarantine');
      rq.onsuccess = function () { out.rows = rq.result || []; };
      mq.onsuccess = function () { out.meta = mq.result || null; };
      qq.onsuccess = function () { out.quarantine = (qq.result || {}).q || null; };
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
    var out = { mode: 'ls', recs: legacyRecs, outbox: [], rev: legacy.recs ? legacy.rev : 0,
      dbId: legacy.dbId, epoch: legacy.epoch, quarantine: null };

    var takePending = function (r) {
      var cur = out.recs[r.id];
      if (out.outbox.indexOf(r.id) >= 0 && cur && String(cur.updatedAt || '') > String(r.updatedAt || '')) return;
      out.recs[r.id] = r;
      if (out.outbox.indexOf(r.id) < 0) out.outbox.push(r.id);
    };
    var finish = function () {
      (Array.isArray(legacy.outbox) ? legacy.outbox : []).forEach(function (id) {
        var r = legacyRecs[id];
        if (!r) return;
        // Версия 2.3.2 не запоминала, с какой ревизии начали правку, — только до какой ревизии видела базу.
        if (!(r.rev > 0) && legacy.rev > 0) r.seenRev = legacy.rev;
        takePending(r);
      });
      listPending().forEach(function (e) {
        if (!sameBase(e, out)) return;                                  // правка другой базы: в очередь её нельзя
        takePending(e.rec);
        adopt(e);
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
        out.quarantine = stored.quarantine;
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
    onState(ok && pendingOk);
    if (writeAgain && ok) { writeAgain = false; writeDb(); return; }
    writeAgain = false;
    waiters.splice(0).forEach(function (fn) { fn(ok); });
  }

  function saveCacheToLocalStorage(state) {
    var recs = {}, rest = [];
    Object.keys(state.recs).forEach(function (id) {
      var r = state.recs[id], mine = state.outbox.indexOf(id) >= 0;
      if (!r || (r.deleted && !mine)) return;
      if (id === 'settings' || mine) recs[id] = r; else rest.push(r);
    });
    if (rest.length > cacheRecent) {
      rest.sort(function (a, b) { return String((a.data || {}).date || '') < String((b.data || {}).date || '') ? 1 : -1; });
      rest = rest.slice(0, cacheRecent);
    }
    rest.forEach(function (r) { recs[r.id] = r; });
    var whole = cacheRecent === Infinity;
    // Ревизия 0 — копия неполная: при первой же связи база скачается заново.
    if (LS.set('tmr.recs', recs) && LS.set('tmr.rev', whole ? state.rev : 0) && LS.set('tmr.outbox', state.outbox)) return whole;
    CACHE_KEYS.forEach(LS.remove);
    if (cacheRecent <= 0) return false;
    // Не поместилось: оставляем настройки и самые свежие записи, чтобы программа открывалась и без связи.
    cacheRecent = cacheRecent > 1000 ? 1000 : (cacheRecent > 60 ? Math.floor(cacheRecent / 4) : 0);
    return saveCacheToLocalStorage(state);
  }

  // Сохранить состояние. Неотправленные правки пишутся сразу, копия базы — в фоне. true — все правки уже в памяти.
  function persist(state) {
    LS.set('tmr.dbId', state.dbId);
    LS.set('tmr.epoch', state.epoch);
    pendingOk = savePending(state);
    if (useIdb) {
      if (!pendingOk) onState(false);
      writeDb();
      return pendingOk;
    }
    if (!pendingOk) {
      // Копию базы можно скачать снова, а неотправленные правки — нет: освобождаем место им.
      CACHE_KEYS.forEach(LS.remove);
      pendingOk = savePending(state);
    }
    var cacheOk = saveCacheToLocalStorage(state);
    onState(cacheOk && pendingOk);
    return pendingOk;
  }

  // Карантину может не хватить места в localStorage — тогда он ложится в IndexedDB. q = null — удалить.
  function putBigQuarantine(q) {
    if (!useIdb) return Promise.resolve(false);
    return (db ? Promise.resolve(db) : openDb()).then(function (conn) {
      if (!conn) return false;
      if (!db) attach(conn);
      return new Promise(function (resolve) {
        try {
          var tx = conn.transaction(['meta'], 'readwrite'), meta = tx.objectStore('meta');
          if (q) meta.put({ k: 'quarantine', q: q }); else meta.delete('quarantine');
          tx.oncomplete = function () { resolve(true); };
          tx.onabort = tx.onerror = function () { resolve(false); };
        } catch (e) { resolve(false); }
      });
    });
  }

  root.TMRStorage = {
    LS: LS,
    open: open,
    persist: persist,
    listPending: listPending,
    listParked: listParked,
    park: park,
    adopt: adopt,
    sameBase: sameBase,
    refreshBorrowed: refreshBorrowed,
    freeCache: function () { CACHE_KEYS.forEach(LS.remove); },
    releasePending: function (ids) { ids.forEach(function (id) { LS.remove(PENDING + id); delete ownPending[id]; delete borrowed[id]; }); },
    putBigQuarantine: putBigQuarantine,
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
