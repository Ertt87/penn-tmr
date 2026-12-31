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
  var writtenBase = null, cacheRecent = Infinity;
  var useIdb = false, reopening = false, writing = false, writeAgain = false, rewriteAll = false, legacyLeft = false;
  var source = null, onState = function () {}, waiters = [];
  var legacyQueue = [];      // строки очереди прежней версии, записанные пока только в tmr.recs и tmr.outbox

  var LS = {
    get: function (k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } },
    remove: function (k) { try { localStorage.removeItem(k); } catch (e) { /* хранилище закрыто настройками браузера */ } }
  };

  function stamp(r, dbId, epoch) { return (r.updatedAt || '') + '@' + (r.rev || 0) + '@' + (dbId || '') + '@' + (epoch || '') + '@' + (r.opId || r.deleteOpId || ''); }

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
    // После восстановления неизвестную очередь другой вкладки нужно отложить для сверки.
    if (state.epoch && String(state.epoch) !== '1' && (!e.dbId || !e.epoch)) return false;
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

  // Старые вкладки продолжают писать в прежние ключи. Привязанные черновики храним отдельно.
  var draftKeys = { sheet: 'tmr.intakeSheetDraft', single: 'tmr.intakeDraft' };
  var draftArchivePrefix = 'tmr.intakeArchive.';
  var formDraftKeys = { dm: 'tmr.dmDraft', walk: 'tmr.walkDraft', manure: 'tmr.manureDraft', sift: 'tmr.siftDraft' };
  var formArchivePrefix = 'tmr.formArchive.';
  var storedFormArchives = [], memFormArchives = [];
  function draftBase(state) {
    return { dbId: state.dbId || '', epoch: String(state.epoch || '') };
  }
  function draftMatches(draft, state) {
    return Boolean(draft && draft.dbId && draft.epoch && draft.dbId === state.dbId &&
      String(draft.epoch) === String(state.epoch));
  }
  function archiveDraft(kind, draft) {
    return LS.set(draftArchivePrefix + Date.now() + '.' + Math.random(), {
      kind: kind, at: new Date().toISOString(), draft: draft
    });
  }
  function moveDraft(kind, key, draft) {
    if (!draft || !archiveDraft(kind, draft)) return !draft;
    LS.remove(key);
    return true;
  }
  function intakeDraft(kind, state) {
    var key = draftKeys[kind], active = key + '.bound';
    moveDraft(kind, key, LS.get(key, null));
    var draft = LS.get(active, null);
    if (draftMatches(draft, state)) return draft;
    moveDraft(kind, active, draft);
    return null;
  }
  function writeIntakeDraft(kind, data, base, state) {
    var key = draftKeys[kind] + '.bound';
    if (!draftMatches(base, state)) {
      if (!data) return true;
      return archiveDraft(kind, Object.assign({}, data, draftBase(base)));
    }
    var prior = LS.get(key, null);
    if (prior && !draftMatches(prior, state) && !moveDraft(kind, key, prior)) return false;
    if (!data) { LS.remove(key); return true; }
    return LS.set(key, Object.assign({}, data, draftBase(base)));
  }
  function intakeDraftArchives(state) {
    var archives = listKeys(draftArchivePrefix).map(function (key) { return LS.get(key, null); }).filter(Boolean);
    Object.keys(draftKeys).forEach(function (kind) {
      var old = LS.get(draftKeys[kind], null), bound = LS.get(draftKeys[kind] + '.bound', null);
      if (old) archives.push({ kind: kind, draft: old });
      if (bound && !draftMatches(bound, state)) archives.push({ kind: kind, draft: bound });
    });
    return archives;
  }
  function _upsertArchiveList(list, entry) {
    var out = Array.isArray(list) ? list.slice() : [];
    if (entry.archiveKey) {
      for (var i = 0; i < out.length; i++) {
        if (out[i] && out[i].archiveKey === entry.archiveKey) { out[i] = entry; return out; }
      }
    }
    out.push(entry);
    return out;
  }
  function archiveFormDraft(kind, draft, archiveKey) {
    var ak = archiveKey ? String(archiveKey) : '';
    var entry = { kind: kind, at: new Date().toISOString(), draft: draft };
    if (ak) entry.archiveKey = ak;
    var targetKey = '';
    if (ak) {
      var existing = listKeys(formArchivePrefix);
      for (var i = 0; i < existing.length; i++) {
        var cur = LS.get(existing[i], null);
        if (cur && cur.archiveKey === ak) { targetKey = existing[i]; break; }
      }
    }
    if (!targetKey) targetKey = formArchivePrefix + Date.now() + '.' + Math.random().toString(36).slice(2);
    if (LS.set(targetKey, entry)) {
      if (ak && memFormArchives.length) {
        memFormArchives = memFormArchives.filter(function (x) { return !x || x.archiveKey !== ak; });
      }
      return true;
    }
    // Память localStorage заполнена или закрыта: держим черновик в памяти вкладки и пробуем IndexedDB,
    // но возвращаем false, чтобы форма предупредила оператора и не стёрла ввод.
    memFormArchives = _upsertArchiveList(memFormArchives, entry);
    if (useIdb) {
      storedFormArchives = _upsertArchiveList(storedFormArchives, entry);
      putArchive('formArchives', storedFormArchives);
    }
    return false;
  }
  function moveFormDraft(kind, key, draft) {
    if (!draft) return true;
    if (!archiveFormDraft(kind, draft, draft._archiveKey || '')) return false;
    LS.remove(key);
    return true;
  }
  function formDraft(kind, state) {
    var key = formDraftKeys[kind];
    if (!key) return null;
    var active = key + '.bound';
    moveFormDraft(kind, key, LS.get(key, null));
    var draft = LS.get(active, null);
    if (draftMatches(draft, state)) return draft;
    moveFormDraft(kind, active, draft);
    return null;
  }
  function writeFormDraft(kind, data, base, state) {
    var key = formDraftKeys[kind];
    if (!key) return false;
    var active = key + '.bound';
    if (!draftMatches(base, state)) {
      if (!data) return true;
      var ak = data._archiveKey ? String(data._archiveKey) : '';
      return archiveFormDraft(kind, Object.assign({}, data, draftBase(base)), ak);
    }
    var prior = LS.get(active, null);
    if (prior && !draftMatches(prior, state) && !moveFormDraft(kind, active, prior)) return false;
    if (!data) { LS.remove(active); return true; }
    return LS.set(active, Object.assign({}, data, draftBase(base)));
  }
  function formDraftArchives(state, kindFilter) {
    var raw = listKeys(formArchivePrefix).map(function (key) { return LS.get(key, null); }).filter(Boolean);
    raw = raw.concat(storedFormArchives || [], memFormArchives || []);
    Object.keys(formDraftKeys).forEach(function (kind) {
      var old = LS.get(formDraftKeys[kind], null), bound = LS.get(formDraftKeys[kind] + '.bound', null);
      if (old) raw.push({ kind: kind, draft: old });
      if (bound && !draftMatches(bound, state)) raw.push({ kind: kind, draft: bound });
    });
    var byKey = {}, seen = {}, out = [];
    raw.forEach(function (item) {
      if (!item || !item.kind || !item.draft) return;
      if (kindFilter && item.kind !== kindFilter) return;
      if (item.archiveKey) {
        var prev = byKey[item.archiveKey];
        if (!prev || String(item.at || '') >= String(prev.at || '')) byKey[item.archiveKey] = item;
        return;
      }
      var sig = item.kind + '|' + JSON.stringify(item.draft);
      if (!seen[sig]) { seen[sig] = true; out.push(item); }
    });
    Object.keys(byKey).forEach(function (k) { out.push(byKey[k]); });
    return out;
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

  function volatileRow(state, id) {
    var r = state.recs[id];
    if (!r || ownPending[id] === stamp(r, state.dbId, state.epoch)) return false;
    var sameWrittenBase = writtenBase && writtenBase.dbId === (state.dbId || '') &&
      writtenBase.epoch === String(state.epoch || '');
    return !(sameWrittenBase && written[id] && sameSignature(written[id], signature(r, true)));
  }
  function hasVolatilePending(state) {
    return state.outbox.some(function (id) { return volatileRow(state, id); });
  }

  // Неотправленная правка, которой нет в localStorage, лежит только в IndexedDB. Там на запись одно место на все
  // вкладки, поэтому другая вкладка может её затереть.
  function pendingInBackupOnly(state) {
    return useIdb && !hasVolatilePending(state) && state.outbox.some(function (id) {
      var r = state.recs[id];
      return Boolean(r) && ownPending[id] !== stamp(r, state.dbId, state.epoch);
    });
  }
  // localStorage мог снова начать принимать запись: пробуем переложить правки туда. IndexedDB не трогаем.
  function retryBackupOnly(state) {
    if (pendingInBackupOnly(state)) savePending(state);
  }

  // Пока такие строки есть, tmr.recs и tmr.outbox — их единственная копия: удалять эти ключи ради места нельзя.
  // Записанная или ушедшая из очереди строка выбывает из списка насовсем.
  function legacyAtRisk(state) {
    legacyQueue = legacyQueue.filter(function (id) { return state.outbox.indexOf(id) >= 0 && volatileRow(state, id); });
    return legacyQueue.length > 0;
  }
  // Вместо удаления копия базы сжимается до строк очереди: место освободится, либо останется прежнее значение.
  function shrinkToQueue(state) {
    var queue = {};
    state.outbox.forEach(function (id) { if (state.recs[id]) queue[id] = state.recs[id]; });
    if (!LS.set('tmr.recs', queue)) return false;
    // Копия стала неполной: с ревизией 0 остальные записи скачаются заново.
    if (!LS.set('tmr.rev', 0)) LS.remove('tmr.rev');
    return LS.set('tmr.outbox', state.outbox);
  }
  function releaseCache(state) {
    if (legacyAtRisk(state)) shrinkToQueue(state);
    else CACHE_KEYS.forEach(LS.remove);
  }

  function rawItem(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function putRaw(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } }

  // Переезд очереди прежней версии в tmr.p.* без IndexedDB. Если после сжатия копии места всё ещё мало, а
  // освобождаемого по расчёту хватает, старые ключи убираются и при неудаче возвращаются.
  // Всё идёт одним синхронным блоком: между удалением и записью нет ни await, ни таймеров.
  function moveLegacyQueue(state) {
    // Записи не проходят — старые ключи не трогаем.
    if (!shrinkToQueue(state) || savePending(state)) return;
    var old = CACHE_KEYS.map(rawItem), freed = 0, need = 0;
    CACHE_KEYS.forEach(function (k, i) { if (old[i] !== null) freed += k.length + old[i].length; });
    var moving = state.outbox.filter(function (id) { return volatileRow(state, id); });
    moving.forEach(function (id) {
      var entry = Object.assign({}, state.recs[id], { _db: state.dbId || '', _ep: state.epoch || '' });
      need += (PENDING + id).length + JSON.stringify(entry).length;
    });
    if (need > freed) return;
    var before = moving.map(function (id) { return { id: id, raw: rawItem(PENDING + id), mark: ownPending[id] }; });
    var restore = function () {
      return CACHE_KEYS.map(function (k, i) { return old[i] === null || putRaw(k, old[i]); }).indexOf(false) < 0;
    };
    CACHE_KEYS.forEach(LS.remove);
    if (savePending(state) || restore()) return;
    // Вернуть мешает записанное в этой попытке: убираем его и пробуем ещё раз.
    before.forEach(function (b) {
      if (rawItem(PENDING + b.id) === b.raw) return;
      if (b.raw === null) LS.remove(PENDING + b.id); else putRaw(PENDING + b.id, b.raw);
      if (b.mark === undefined) delete ownPending[b.id]; else ownPending[b.id] = b.mark;
    });
    // Не вернулось: сохраняем, что поместится. Остальное остаётся в памяти и числится незаписанным.
    if (!restore()) savePending(state);
  }

  // Если карантин не помещается, при смене поколения можно оставить правки под прежними ключами.
  function keepPendingInOldEpoch(state, to) {
    if (useIdb || !to.epoch || !to.dbId || LS.get('tmr.dbId', '') !== to.dbId || state.dbId !== to.dbId) return false;
    var complete = state.outbox.every(function (id) {
      var r = state.recs[id], e = readEntry(PENDING + id);
      return r && e && e.stamp === stamp(r, state.dbId, state.epoch) && !sameBase(e, to);
    });
    if (!complete || !LS.set('tmr.epoch', to.epoch)) return false;
    state.outbox.forEach(function (id) { delete ownPending[id]; delete borrowed[id]; });
    return true;
  }

  function removeEntry(entry) {
    var current = readEntry(entry.key);
    if (current && current.stamp === entry.stamp) LS.remove(entry.key);
  }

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
      var out = { rows: [], meta: null, quarantine: null, rollbackArchive: null, formArchives: null, syncConflicts: null }, tx = conn.transaction(['recs', 'meta'], 'readonly');
      var timer = setTimeout(function () { reject(new Error('IndexedDB не отвечает')); }, READ_TIMEOUT);
      var rq = tx.objectStore('recs').getAll(), mq = tx.objectStore('meta').get('state'), qq = tx.objectStore('meta').get('quarantine');
      rq.onsuccess = function () { out.rows = rq.result || []; };
      mq.onsuccess = function () { out.meta = mq.result || null; };
      qq.onsuccess = function () { out.quarantine = (qq.result || {}).q || null; };
      var rollback = tx.objectStore('meta').get('rollbackArchive');
      rollback.onsuccess = function () { out.rollbackArchive = (rollback.result || {}).q || null; };
      var fa = tx.objectStore('meta').get('formArchives');
      fa.onsuccess = function () { out.formArchives = (fa.result || {}).q || null; };
      var sc = tx.objectStore('meta').get('syncConflicts');
      sc.onsuccess = function () { out.syncConflicts = (sc.result || {}).q || null; };
      tx.oncomplete = function () { clearTimeout(timer); resolve(out); };
      tx.onerror = tx.onabort = function () { clearTimeout(timer); reject(tx.error || new Error('IndexedDB: чтение прервано')); };
    });
  }

  function signature(r, pending) {
    return { rec: r, data: r.data, rev: r.rev, at: r.updatedAt, del: Boolean(r.deleted), op: r.opId || '', dop: r.deleteOpId || '', p: pending };
  }
  function sameSignature(a, b) {
    return a.rec === b.rec && a.data === b.data && a.rev === b.rev && a.at === b.at && a.del === b.del && a.op === b.op && a.dop === b.dop && a.p === b.p;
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
      if (out.outbox.indexOf(r.id) >= 0 && cur && String(cur.updatedAt || '') > String(r.updatedAt || '')) return false;
      out.recs[r.id] = r;
      if (out.outbox.indexOf(r.id) < 0) out.outbox.push(r.id);
      return true;
    };
    var finish = function () {
      (Array.isArray(legacy.outbox) ? legacy.outbox : []).forEach(function (id) {
        var r = legacyRecs[id];
        if (!r) return;
        // Версия 2.3.2 не запоминала, с какой ревизии начали правку, — только до какой ревизии видела базу.
        // Записи с opId созданы новым клиентом и могли намеренно сохранить исходную rev = 0 (_preserveRev).
        if (!(r.rev > 0) && !r.opId && legacy.rev > 0) r.seenRev = legacy.rev;
        takePending(r);
        legacyQueue.push(id);
      });
      listPending().forEach(function (e) {
        if (!sameBase(e, out)) return;                                  // правка другой базы: в очередь её нельзя
        if (takePending(e.rec)) adopt(e);
        else ownPending[e.id] = e.stamp;                                // прежнюю копию уберём только после подтверждения новой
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
        out.rollbackArchive = stored.rollbackArchive;
        out.syncConflicts = stored.syncConflicts;
        if (Array.isArray(stored.formArchives)) storedFormArchives = stored.formArchives;
        if (stored.meta) {
          out.recs = {};
          out.rev = stored.meta.rev || 0;
          out.dbId = stored.meta.dbId || '';
          out.epoch = stored.meta.epoch || '';
        }
        writtenBase = draftBase(out);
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
    var tx, next = {}, base, all = false;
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
      base = draftBase(state);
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
      writtenBase = base;
      if (all) rewriteAll = false;
      if (legacyLeft) { CACHE_KEYS.forEach(LS.remove); legacyLeft = false; legacyQueue = []; }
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
    releaseCache(state);
    if (cacheRecent <= 0) return false;
    // Не поместилось: оставляем настройки и самые свежие записи, чтобы программа открывалась и без связи.
    cacheRecent = cacheRecent > 1000 ? 1000 : (cacheRecent > 60 ? Math.floor(cacheRecent / 4) : 0);
    return saveCacheToLocalStorage(state);
  }

  // true — вся очередь уже записана. Незавершённая транзакция IndexedDB подтверждением не считается.
  function persist(state) {
    LS.set('tmr.dbId', state.dbId);
    LS.set('tmr.epoch', state.epoch);
    if (!savePending(state)) {
      // Копию базы можно скачать снова, а неотправленные правки — нет: освобождаем место им.
      if (!legacyAtRisk(state)) { CACHE_KEYS.forEach(LS.remove); savePending(state); }
      else if (useIdb) { shrinkToQueue(state); savePending(state); }   // старые ключи уберёт writeDb после транзакции
      else moveLegacyQueue(state);
    }
    legacyAtRisk(state);      // перенесённые строки выбывают из защиты сразу
    var pendingOk = !hasVolatilePending(state);
    if (useIdb) {
      if (!pendingOk) onState(false);
      writeDb();
      return pendingOk;
    }
    var cacheOk = saveCacheToLocalStorage(state);
    onState(cacheOk);
    return pendingOk;
  }

  // Карантину может не хватить места в localStorage — тогда он ложится в IndexedDB. q = null — удалить.
  function putArchive(key, q) {
    if (!useIdb) return Promise.resolve(false);
    return (db ? Promise.resolve(db) : openDb()).then(function (conn) {
      if (!conn) return false;
      if (!db) attach(conn);
      return new Promise(function (resolve) {
        try {
          var tx = conn.transaction(['meta'], 'readwrite'), meta = tx.objectStore('meta');
          if (q) meta.put({ k: key, q: q }); else meta.delete(key);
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
    hasVolatilePending: hasVolatilePending,
    pendingInBackupOnly: pendingInBackupOnly,
    retryBackupOnly: retryBackupOnly,
    keepPendingInOldEpoch: keepPendingInOldEpoch,
    removeEntry: removeEntry,
    listPending: listPending,
    listParked: listParked,
    park: park,
    adopt: adopt,
    sameBase: sameBase,
    refreshBorrowed: refreshBorrowed,
    freeCache: function () { releaseCache(source()); },
    putBigQuarantine: function (q) { return putArchive('quarantine', q); },
    putRollbackArchive: function (q) { return putArchive('rollbackArchive', q); },
    putSyncConflicts: function (q) { return putArchive('syncConflicts', q); },
    draftBase: draftBase,
    draftMatches: draftMatches,
    intakeDraft: intakeDraft,
    archiveDraft: archiveDraft,
    writeIntakeDraft: writeIntakeDraft,
    intakeDraftArchives: intakeDraftArchives,
    formDraft: formDraft,
    archiveFormDraft: archiveFormDraft,
    writeFormDraft: writeFormDraft,
    formDraftArchives: formDraftArchives,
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
