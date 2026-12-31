/* Хранилище и синхронизация «Анализ кормления» с общей базой. */
(function (root) {
  'use strict';
  // Часть файлов не загрузилась (слабая сеть, много устройств разом): один раз перечитываем страницу сами.
  // Дальше на экране остаются объяснение и кнопка «Обновить» из index.html.
  if (root.document && root.addEventListener) {
    var scriptFailed = false;
    root.addEventListener('error', function (e) { if (e.target && e.target.tagName === 'SCRIPT') scriptFailed = true; }, true);
    root.addEventListener('load', function () {
      if (!scriptFailed && root.App) return;
      try {
        if (Date.now() - (+root.sessionStorage.getItem('tmr.bootRetry') || 0) < 60000) return;
        root.sessionStorage.setItem('tmr.bootRetry', String(Date.now()));
      } catch (e) { return; }                                   // без памяти вкладки повтор мог бы идти по кругу
      root.location.reload();
    });
  }

  var T = root.TMR;

  var Mem = root.TMRStorage, LS = Mem.LS;

  var NEED_SERVER = '2.3.17';
  var state = {
    recs: {},
    outbox: [],
    rev: 0,
    dbId: LS.get('tmr.dbId', ''),
    epoch: LS.get('tmr.epoch', ''),
    user: LS.get('tmr.user', ''),
    online: null,
    serverError: 0,        // код 5xx: компьютер на связи, но программа на нём сбоит
    busy: false,
    syncAgain: false,
    storageError: false,
    lastPushError: '',
    info: {},
    draft: null,
    lastGroup: LS.get('tmr.lastGroup', ''),
    lastFeed: LS.get('tmr.lastFeed', ''),
    lastTare: LS.get('tmr.lastTare', null)
  };

  var dataVer = 0, memo = {};
  // Данные изменились. Если известно, записи какого вида, расчёты по остальным видам остаются в силе.
  function bumpDataVer(kind) {
    dataVer++;
    if (!kind || kind === 'settings') { memo = {}; return; }
    var prev = memo;
    memo = { settingsJson: prev.settingsJson, lists: {} };
    Object.keys(prev.lists || {}).forEach(function (key) {
      if (prev.lists[key].kind !== kind) memo.lists[key] = prev.lists[key];
    });
    if (kind !== 'shift') memo.shiftCrew = prev.shiftCrew;
    if (kind !== 'intake') {
      memo.intakeAll = prev.intakeAll;
      memo.intakeById = prev.intakeById;
      memo.intakeByDG = prev.intakeByDG;
    }
  }

  function persist() { return Mem.persist(state); }
  function hasVolatilePending() { return Mem.hasVolatilePending(state); }
  function retryPendingStorage() {
    return !hasVolatilePending() || persist();
  }

  var BACKUP_NOTE = 'Память браузера не принимает записи. Неотправленные записи лежат в резервном хранилище. ' +
    'Работайте в одной вкладке и не закрывайте её, пока записи не отправятся.';
  var warnedVolatile = false, warnedCache = false, warnedBackup = false;
  function warnVolatile() {
    toast('Не удалось записать очередь. Оставьте вкладку открытой до сохранения или отправки записей.');
  }
  // Сообщение о резервном хранилище — один раз, пока localStorage снова не примет неотправленные правки.
  function noteBackup() {
    if (hasVolatilePending()) return;
    if (Mem.pendingInBackupOnly(state)) {
      if (!warnedBackup) toast(BACKUP_NOTE);
      warnedBackup = true;
    } else if (state.outbox.length) warnedBackup = false;
  }
  Mem.init(function () { return state; }, function (cacheOk) {
    var volatile = hasVolatilePending();
    if (volatile && !warnedVolatile) {
      // Резервное хранилище уже работало: ждём конца записи в него и пугаем, только если не записалось и там.
      if (warnedBackup) Promise.resolve().then(Mem.flush).then(function () {
        if (!hasVolatilePending()) return;
        warnedBackup = false;
        warnVolatile();
      });
      else warnVolatile();
    } else if (!volatile && !cacheOk && !warnedCache) {
      toast('Не удалось обновить копию базы на устройстве. Очередь правок сохранена.');
    }
    warnedVolatile = volatile;
    warnedCache = !cacheOk;
    state.storageError = volatile || !cacheOk;
    noteBackup();
    paintSync();
  });

  // Память браузера читается один раз при запуске; до этого показывать экраны и синхронизироваться рано.
  var ready = Mem.open().then(function (saved) {
    state.recs = saved.recs;
    state.outbox = saved.outbox;
    state.rev = saved.rev;
    state.dbId = saved.dbId;
    state.epoch = saved.epoch;
    bigQuarantine = saved.quarantine;
    storedRollback = saved.rollbackArchive;
    storedSyncConflicts = Array.isArray(saved.syncConflicts) ? saved.syncConflicts : null;
    bumpDataVer();
    persist();
  });

  // Правки, которые осталась должна серверу закрытая вкладка, отправляет любая открытая. Правки другой базы — в карантин.
  // Вызывается сразу после ответа сервера: в эту минуту точно известно, с какой базой работаем.
  function adoptPending() {
    var now = Date.now(), added = false;
    Mem.listPending().forEach(function (e) {
      if (!Mem.sameBase(e, state)) return;
      if (state.outbox.indexOf(e.id) >= 0 || !(now - Date.parse(e.rec.updatedAt) > 60000)) return;
      Mem.adopt(e);
      state.recs[e.id] = e.rec;
      state.outbox.push(e.id);
      added = true;
    });
    var foreign = foreignPending();
    if (added) { bumpDataVer(); persist(); }
    if (!foreign.length) return Promise.resolve(added);
    return _saveQuarantine(foreign.map(function (e) { return e.rec; }), foreign[0], state).then(function (ok) {
      if (!ok) return added;
      foreign.forEach(Mem.removeEntry);
      toast('Найдены неотправленные правки прежней базы — они отложены (см. «Настройки»).');
      if (onRemoteCallback) onRemoteCallback();
      return added;
    });
  }

  // Правку, прочитанную из памяти браузера, её вкладка могла уже отправить или исправить.
  function _refreshBorrowed() {
    var fresh = Mem.refreshBorrowed(state), ids = Object.keys(fresh);
    ids.forEach(function (id) {
      if (fresh[id]) { state.recs[id] = fresh[id]; return; }
      var was = state.recs[id];
      state.outbox = state.outbox.filter(function (x) { return x !== id; });
      // Версию с сервера могли пропустить, пока запись стояла в нашей очереди, — перечитываем с её прежней ревизии.
      state.rev = Math.min(state.rev, was && was.rev > 0 ? was.rev : 0);
    });
    if (ids.length) { bumpDataVer(); persist(); }
  }

  var bigQuarantine = null;      // карантин, которому не хватило места в localStorage: он лежит в IndexedDB
  var storedRollback = null, rollbackKey = 'tmr.rollbackArchive';
  function rollbackArchive() {
    return LS.get(rollbackKey, null) || storedRollback || [];
  }
  function stashRollback(serverRev, generation) {
    var pending = new Set(state.outbox);
    var current = new Map();
    if (generation) (generation.records || []).forEach(function (r) { current.set(r.id, r); });
    var batch = {
      at: new Date().toISOString(), dbId: state.dbId, epoch: state.epoch,
      fromRev: state.rev, toRev: serverRev,
      records: Object.keys(state.recs).filter(function (id) {
        if (pending.has(id)) return false;
        var local = state.recs[id], remote = current.get(id);
        if (!generation) return local.rev > serverRev;
        // Одинаковые номера в разных поколениях могут обозначать разные строки.
        return !remote || local.rev !== remote.rev || local.kind !== remote.kind ||
          !!local.deleted !== !!remote.deleted || (local.author || '') !== (remote.author || '') ||
          (local.updatedAt || '') !== (remote.updatedAt || '') || JSON.stringify(local.data) !== JSON.stringify(remote.data);
      }).map(function (id) { return state.recs[id]; })
    };
    if (generation) {
      if (!batch.records.length) return Promise.resolve(true);
      batch.reason = 'generation';
      batch.toEpoch = String(generation.epoch);
    }
    var previous = rollbackArchive();
    var last = previous[previous.length - 1];
    if (last && last.dbId === batch.dbId && last.epoch === batch.epoch && last.fromRev === batch.fromRev &&
        last.toEpoch === batch.toEpoch && last.toRev === batch.toRev &&
        JSON.stringify(last.records) === JSON.stringify(batch.records)) return Promise.resolve(true);
    var archive = previous.concat(batch);
    if (LS.set(rollbackKey, archive)) return Promise.resolve(true);
    return Mem.putRollbackArchive(archive).then(function (ok) {
      if (ok) { storedRollback = archive; LS.remove(rollbackKey); }
      return ok;
    });
  }

  function intakeDraft(kind) {
    var draft = Mem.intakeDraft(kind, state);
    return intakeBaseMatches(Mem.draftBase(state)) ? draft : null;
  }
  function archiveIntakeDraft(kind, data, base) {
    if (!Mem.archiveDraft(kind, Object.assign({}, data, base))) {
      toast('Не удалось отложить черновик: память браузера заполнена или закрыта.');
    }
  }
  function writeIntakeDraft(kind, data, base) {
    var ok = Mem.writeIntakeDraft(kind, data, base, state);
    if (!ok) toast('Черновик остался на экране: память браузера заполнена или закрыта.');
    return ok;
  }
  function intakeBaseMatches(base) {
    return Mem.draftMatches(base, state) && (!state.info.dbId || state.info.dbId === base.dbId) &&
      (!state.info.epoch || String(state.info.epoch) === base.epoch);
  }
  function formDraft(kind) {
    var draft = Mem.formDraft(kind, state);
    return intakeBaseMatches(Mem.draftBase(state)) ? draft : null;
  }
  function archiveFormDraft(kind, data, base) {
    var ak = data && data._archiveKey ? String(data._archiveKey) : '';
    var ok = Mem.archiveFormDraft(kind, Object.assign({}, data, Mem.draftBase(base || state)), ak);
    if (!ok) toast('Не удалось сохранить черновик в память браузера: она заполнена или закрыта.');
    return ok;
  }
  function writeFormDraft(kind, data, base) {
    var ok = Mem.writeFormDraft(kind, data, base, state);
    if (!ok) toast('Черновик остался на экране: память браузера заполнена или закрыта.');
    return ok;
  }
  function formDraftArchives(kind) {
    return Mem.formDraftArchives(state, kind);
  }
  function _quarantineKey() { return 'tmr.outboxQuarantine'; }
  function storedQuarantine() {
    var q = LS.get(_quarantineKey(), null) || bigQuarantine;
    return (q && Array.isArray(q.records) && q.records.length) ? q : null;
  }
  function foreignPending() {
    return Mem.listPending().concat(Mem.listParked()).filter(function (e) { return !Mem.sameBase(e, state); });
  }
  function quarantine() {
    var q = storedQuarantine(), foreign = foreignPending();
    if (!foreign.length) return q;
    return quarantineData(foreign.map(function (e) { return e.rec; }), foreign[0], state, q);
  }
  function discardQuarantine() {
    LS.remove(_quarantineKey());
    if (bigQuarantine) { bigQuarantine = null; Mem.putBigQuarantine(null); }
    foreignPending().forEach(Mem.removeEntry);
  }
  function quarantineData(recs, from, to, prev) {
    var seen = {}, all = [];
    ((prev && prev.records) || []).concat(recs.map(_detach)).forEach(function (r) {
      if (!r || !r.id) return;
      var k = r.id + '@' + (r.updatedAt || '');          // разные версии одной записи хранятся обе
      if (!seen[k]) { seen[k] = true; all.push(r); }
    });
    all.sort(function (a, b) { return String(a.updatedAt || '') < String(b.updatedAt || '') ? -1 : 1; });
    return {
      fromDbId: from.dbId || '', fromEpoch: String(from.epoch || ''), toDbId: to.dbId || '', toEpoch: String(to.epoch || ''),
      at: prev ? prev.at : new Date().toISOString(), records: all
    };
  }
  // Добавить записи в карантин. Обещание вернёт false, если их негде хранить.
  function _saveQuarantine(recs, from, to) {
    var q = quarantineData(recs, from, to, storedQuarantine());
    q.at = new Date().toISOString();
    var done = function () { if (bigQuarantine) { bigQuarantine = null; Mem.putBigQuarantine(null); } return true; };
    if (LS.set(_quarantineKey(), q)) return Promise.resolve(done());
    return Mem.putBigQuarantine(q).then(function (ok) {
      if (ok) { bigQuarantine = q; LS.remove(_quarantineKey()); return true; }
      Mem.freeCache();
      if (LS.set(_quarantineKey(), q)) return done();
      return false;
    });
  }
  // Ревизии прежней базы в новой ничего не значат, поэтому вместо них запоминаем сами данные, с которых началась правка:
  // сервер применит только разницу, а не запись целиком.
  function _detach(r) {
    if (!r || !r.orig) return r;
    var out = Object.assign({}, r);
    if (!out.base) out.base = out.orig;
    delete out.orig;
    return out;
  }
  // Что произойдёт с записью из карантина, если её применить.
  function quarantineEffect(r) {
    if (r.deleted) return 'delete';
    if (r.base) return 'merge';
    return r.rev > 0 || state.recs[r.id] ? 'replace' : 'new';
  }
  function quarantineConflicts() {
    var q = quarantine();
    if (!q) return [];
    var out = [], seen = {};
    q.records.forEach(function (r) {
      if (!r || !r.id || !r.kind || seen[r.id]) return;
      var cur = state.recs[r.id], eff = quarantineEffect(r);
      if (cur && !cur.deleted) {
        if (eff === 'replace' || eff === 'delete' || r.kind === 'kepler_day' ||
            JSON.stringify(cur.data || {}) !== JSON.stringify(r.data || {})) {
          seen[r.id] = true;
          out.push({ id: r.id, kind: r.kind, effect: eff, label: _recShortLabel(r), current: cur, incoming: r });
          return;
        }
      }
      if (r.kind === 'intake' && !r.deleted && r.data && r.data.date && r.data.group) {
        var dup = list('intake').filter(function (x) {
          return x.id !== r.id && x.data && x.data.date === r.data.date && x.data.group === r.data.group;
        })[0];
        if (dup) {
          seen[r.id] = true;
          out.push({ id: r.id, kind: r.kind, effect: 'same_day', label: _recShortLabel(r), current: dup, incoming: r });
        }
      }
    });
    return out;
  }
  function applyQuarantine() {
    var q = quarantine();
    if (!q) return 0;
    var last = {}, all = q.records.filter(function (r) { return r && r.id && r.kind; });
    all.forEach(function (r) { last[r.id] = r; });
    // Более ранние версии той же записи уходят раньше последней: на сервере они останутся в её истории.
    var parked = all.every(function (r) {
      // Запись, которую уже правят в нынешней базе, тоже уходит отдельно: иначе эта правка пропала бы.
      var queued = state.outbox.indexOf(r.id) >= 0;
      if (last[r.id] === r && !queued) return true;
      if (last[r.id] === r) delete last[r.id];
      return Mem.park(_copyBase(r, _cloneRec(r, true)), state.dbId, state.epoch);
    });
    if (!parked) { toast('Не хватает памяти браузера — отложенные правки оставлены на месте.'); return 0; }
    // Не подставляем ревизию текущей базы: запись из прежнего поколения должна сливаться по base или вызывать конфликт.
    var stored = saveBatch(Object.keys(last).map(function (id) {
      var r = last[id];
      return {
        id: r.id, kind: r.kind, data: r.data, deleted: r.deleted, author: r.author,
        base: r.base, sent: r.sent, _preserveRev: true
      };
    }));
    if (stored) discardQuarantine();
    else Mem.flush().then(function (ok) { if (ok && !hasVolatilePending()) discardQuarantine(); });
    return all.length;
  }

  // Разрешимые конфликты синхронизации: сохраняем ссылку на вариант оператора на сервере.
  var storedSyncConflicts = null, syncConflictsKey = 'tmr.syncConflicts', syncConflictsLsFailed = false;
  function syncConflicts() {
    var listC = syncConflictsLsFailed ? storedSyncConflicts : LS.get(syncConflictsKey, null);
    if (!Array.isArray(listC)) listC = storedSyncConflicts || [];
    return Array.isArray(listC) ? listC.filter(function (x) { return x && x.id && x.recId && x.code; }) : [];
  }
  function _saveSyncConflicts(listC) {
    var clean = Array.isArray(listC) ? listC : [];
    storedSyncConflicts = clean.length ? clean : null;
    if (!clean.length) {
      syncConflictsLsFailed = false;
      LS.remove(syncConflictsKey);
      if (LS.get(syncConflictsKey, null) !== null) syncConflictsLsFailed = true;
      Mem.putSyncConflicts(null);
      return Promise.resolve(!syncConflictsLsFailed);
    }
    if (LS.set(syncConflictsKey, clean)) {
      syncConflictsLsFailed = false;
      Mem.putSyncConflicts(null);
      return Promise.resolve(true);
    }
    // Удаляем прежний список из localStorage после записи нового в IndexedDB.
    syncConflictsLsFailed = true;
    return Mem.putSyncConflicts(clean).then(function (ok) {
      if (ok) {
        LS.remove(syncConflictsKey);
        ok = LS.get(syncConflictsKey, null) === null;
      }
      if (!ok) {
        state.storageError = true;
        toast('Не удалось сохранить список конфликтов в память браузера — не закрывайте страницу до их разбора.');
      }
      return ok;
    });
  }
  function _invalidateSyncConflicts(reason) {
    var cur = syncConflicts();
    if (!cur.length) return;
    var changed = false;
    var next = cur.map(function (c) {
      if (c.staleBase) return c;
      changed = true;
      return Object.assign({}, c, { staleBase: true, staleReason: reason || 'base_changed' });
    });
    if (changed) _saveSyncConflicts(next);
  }
  function _hasQueuedFor(ids) {
    var target = {};
    (ids || []).forEach(function (id) { if (id) target[String(id)] = true; });
    if (state.outbox.some(function (id) { return Boolean(target[id]); })) return true;
    if (Mem.listPending().some(function (e) { return Mem.sameBase(e, state) && Boolean(target[e.id]); })) return true;
    if (Mem.listParked().some(function (e) { return Mem.sameBase(e, state) && Boolean(target[e.id]); })) return true;
    return false;
  }
  function _addSyncConflicts(saved, res, sentRecs) {
    var fresh = (Array.isArray(saved) ? saved : []).filter(function (s) { return s && s.conflict && s.conflict.code; });
    if (!fresh.length) return Promise.resolve(false);
    var cur = syncConflicts().slice();
    var dbIdNow = (res && res.dbId) || state.dbId || '';
    var epochNow = String((res && res.epoch !== undefined && res.epoch !== null) ? res.epoch : (state.epoch || ''));
    fresh.forEach(function (s) {
      var rec = s.record || state.recs[s.id] || (sentRecs && sentRecs.get(s.id)) || {};
      var sentRec = sentRecs && sentRecs.get(s.id);
      var altRev = typeof s.conflict.rev === 'number' ? s.conflict.rev : null;
      var rawServerRev = (rec && typeof rec.rev === 'number') ? rec.rev : (typeof s.rev === 'number' ? s.rev : null);
      // При повторе после обрыва связи запись на сервере уже могла измениться: ограничиваем serverRev
      // сверху номером altRev, чтобы не пропустить более позднюю правку коллеги при разрешении конфликта.
      if (s.replayed && typeof rawServerRev === 'number' && typeof altRev === 'number' && altRev > 0) {
        rawServerRev = Math.min(rawServerRev, altRev);
      }
      var cid = s.id + '@' + s.conflict.code + '@' + (altRev || 0);
      var prev = cur.filter(function (x) {
        return x.id === cid && !x.staleBase && x.dbId === dbIdNow && String(x.epoch) === epochNow;
      })[0];
      if (prev && typeof prev.serverRev === 'number' && typeof rawServerRev === 'number') {
        rawServerRev = Math.min(prev.serverRev, rawServerRev);
      }
      cur = cur.filter(function (x) { return x.id !== cid; });
      cur.push({
        id: cid,
        recId: s.id,
        kind: rec.kind || (sentRec && sentRec.kind) || '',
        code: String(s.conflict.code),
        altRev: altRev,
        serverRev: rawServerRev,
        fields: Array.isArray(s.conflict.fields) ? s.conflict.fields.slice() : null,
        label: _recShortLabel(rec && rec.kind ? rec : sentRec),
        note: s.note ? String(s.note) : '',
        deleted: Boolean(s.deleted || (rec && rec.deleted)),
        at: (prev && prev.at) || new Date().toISOString(),
        dbId: dbIdNow,
        epoch: epochNow,
        serverAuthor: (rec && rec.author) || '',
        serverUpdatedAt: (rec && rec.updatedAt) || ''
      });
    });
    var olderDrafts = cur.slice(0, -50).filter(function (c) { return c.code === 'intake_draft'; });
    return _saveSyncConflicts(olderDrafts.concat(cur.slice(-50))).then(function (ok) {
      // Пока ссылка на вариант не записана, сохраняем очередь для повтора той же операции после перезапуска.
      if (!ok && fresh.some(function (s) { return s.conflict.code === 'intake_draft'; })) {
        var err = new Error('Конфликт черновика сохранён на сервере. Освободите память браузера и повторите синхронизацию.');
        err.code = 'local_conflict_storage';
        throw err;
      }
      return true;
    });
  }
  function dismissSyncConflict(conflictId) {
    var cur = syncConflicts();
    var next = cur.filter(function (x) { return x.id !== conflictId; });
    if (next.length !== cur.length) {
      _saveSyncConflicts(next);
      paintSync();
    }
    return cur.length - next.length;
  }
  function resolveSyncConflict(conflictId, choice, replaceList) {
    var c = syncConflicts().filter(function (x) { return x.id === conflictId; })[0];
    if (!c) return Promise.resolve({ ok: false, missing: true });
    if (choice === 'keep') {
      dismissSyncConflict(conflictId);
      return Promise.resolve({ ok: true, action: 'keep' });
    }
    if (serverVersionMismatch()) {
      return Promise.reject(versionMismatchError(state.info.version));
    }
    if (c.staleBase || !c.dbId || !c.epoch || !Number.isInteger(c.serverRev) || c.serverRev < 0 ||
        (state.dbId && c.dbId !== state.dbId) ||
        (state.epoch && String(c.epoch) !== String(state.epoch)) ||
        (state.info.dbId && c.dbId !== state.info.dbId) ||
        (state.info.epoch && String(c.epoch) !== String(state.info.epoch))) {
      var err = new Error('База изменилась. Разрешить конфликт прежней базы автоматически нельзя.');
      err.status = 409;
      return Promise.reject(err);
    }
    _refreshBorrowed();
    var rep = Array.isArray(replaceList) ? replaceList : [];
    var touchedIds = [c.recId].concat(rep.map(function (x) { return x && x.id; }).filter(Boolean));
    if (_hasQueuedFor(touchedIds)) {
      var qErr = new Error('По этой записи на устройстве есть неотправленные правки. Дождитесь их синхронизации, прежде чем разрешать конфликт.');
      qErr.status = 409;
      qErr.code = 'local_queued';
      return Promise.reject(qErr);
    }
    var snap = { dbId: c.dbId, epoch: String(c.epoch), rev: c.serverRev };
    var payload = {
      id: c.recId,
      replace: rep,
      opId: newOpId()
    };
    if (c.code !== 'deleted' && typeof c.altRev === 'number' && c.altRev > 0) payload.rev = c.altRev;
    return restoreFromSnapshot(snap, payload).then(function (res) {
      if (!res || res.ok !== true || !res.record || res.record.id !== c.recId || res.record.deleted) {
        var bad = new Error('Сервер не подтвердил восстановление записи.');
        bad.status = 502;
        throw bad;
      }
      dismissSyncConflict(conflictId);
      if (!_hasQueuedFor([c.recId])) putServerRec(res.record);
      return sync().catch(function () {}).then(function () { return res; });
    });
  }

  // Сервер свёл правку с чужой, но часть чужого пришлось отбросить: об этом надо сказать, а не потерять молча.
  function mergeNotes() {
    var list = LS.get('tmr.mergeNotes', []);
    return Array.isArray(list) ? list.filter(function (x) { return x && x.text; }) : [];
  }
  function clearMergeNotes() { LS.remove('tmr.mergeNotes'); }
  function _addMergeNotes(saved) {
    var fresh = (Array.isArray(saved) ? saved : []).filter(function (s) { return s && s.note; });
    if (!fresh.length) return false;
    var texts = fresh.map(function (s) { return String(s.note); }), at = new Date().toISOString();
    LS.set('tmr.mergeNotes', mergeNotes().filter(function (x) { return texts.indexOf(x.text) < 0; })
      .concat(texts.map(function (t) { return { at: at, text: t }; })).slice(-20));
    toast(texts.length === 1 ? texts[0] : ('Записей, где правки двух устройств не сошлись: ' + texts.length + '. Список — в «Потреблении».'));
    return true;
  }

  function _pushErrorsKey() { return 'tmr.pushErrors'; }
  function pushErrors() {
    var list = LS.get(_pushErrorsKey(), []);
    if (!Array.isArray(list)) return [];
    return list.filter(function (x) { return x && x.id && x.record && x.record.kind; });
  }
  function _savePushErrors(list) {
    if (!list || !list.length) { LS.remove(_pushErrorsKey()); return true; }
    return LS.set(_pushErrorsKey(), list);
  }
  function _removePushErrorByIds(ids) {
    if (!ids || !ids.length) return;
    var cur = pushErrors();
    if (!cur.length) return;
    var idMap = {};
    ids.forEach(function (id) { if (id) idMap[id] = true; });
    var next = cur.filter(function (x) { return !idMap[x.id]; });
    if (next.length !== cur.length) {
      _savePushErrors(next);
      if (!next.length) state.lastPushError = '';
    }
  }
  // Из отклонённых строки уходят только после подтверждённой записи очереди: сразу или после Mem.flush().
  // Пока её нет, отклонённая версия в списке — копия, которая переживёт закрытие. retry — нажали «Повторить».
  function _dropPushErrorsWhenStored(ids, stored, retry) {
    var idMap = {};
    ids.forEach(function (id) { if (id) idMap[id] = true; });
    // Снимок самих записей: пока идёт запись, сервер мог отклонить строку снова — новую запись списка не трогаем.
    var taken = pushErrors().filter(function (x) { return idMap[x.id]; }).map(function (x) { return JSON.stringify(x); });
    if (!taken.length) return;
    var isTaken = function (x) { return taken.indexOf(JSON.stringify(x)) >= 0; };
    var drop = function () {
      var cur = pushErrors(), next = cur.filter(function (x) { return !isTaken(x); });
      if (next.length === cur.length) return;
      _savePushErrors(next);
      if (!next.length) state.lastPushError = '';
      paintSync();
    };
    if (stored) { drop(); return; }
    Mem.flush().then(function (ok) {
      if (ok && !hasVolatilePending()) drop();
      // Заменяет уведомление экрана о возврате в очередь: оно показано до того, как стал известен итог записи.
      else if (retry && pushErrors().some(isTaken)) {
        toast('Очередь не записана: отклонённые записи остаются в списке. Не закрывайте вкладку до их отправки.');
      }
    });
  }
  function _recShortLabel(rec) {
    if (!rec) return '';
    var d = rec.data || {};
    var kindMap = {
      session: 'Просев',
      intake: 'Потребление',
      manure: 'Промывка навоза',
      dm: 'СВ кормов',
      walk: 'Обход группы',
      event: 'Событие',
      kepler_day: 'Сводка Kepler',
      shift: 'График смен',
      settings: 'Настройки'
    };
    var parts = [kindMap[rec.kind] || rec.kind];
    if (d.date) parts.push(typeof T.ruDate === 'function' ? T.ruDate(d.date) : d.date);
    if (d.group) parts.push(d.group);
    else if (d.feed) parts.push(d.feed);
    else if (d.title) parts.push(String(d.title).slice(0, 40));
    return parts.join(' · ');
  }
  // false — список не поместился в память браузера: тогда запись остаётся в очереди.
  function _recordPushError(rec, err, listId) {
    if (!rec || !rec.id) return true;
    var id = listId || rec.id, cur = pushErrors().filter(function (x) { return x.id !== id; });
    var msg = (err && err.message) ? String(err.message) : ('Ошибка сервера (' + ((err && err.status) || '?') + ')');
    var savedRec = _copyBase(rec, _cloneRec(rec, true));
    if (typeof rec.rev === 'number' && rec.rev > 0) savedRec.rev = rec.rev;
    if (rec.deleteOpId) savedRec.deleteOpId = rec.deleteOpId;
    cur.push({
      id: id,
      kind: rec.kind,
      date: (rec.data && rec.data.date) || '',
      label: _recShortLabel(rec),
      error: msg,
      status: (err && err.status) || 0,
      at: new Date().toISOString(),
      dbId: state.dbId || '',
      epoch: String(state.epoch || ''),
      record: savedRec
    });
    return _savePushErrors(cur);
  }
  function pushErrorConflicts(items) {
    var listItems = Array.isArray(items) ? items : pushErrors();
    var out = [];
    listItems.forEach(function (it) {
      if (!it || !it.record) return;
      var r = it.record;
      if ((it.dbId && state.dbId && it.dbId !== state.dbId) ||
          (it.epoch && state.epoch && String(it.epoch) !== String(state.epoch))) {
        out.push({ id: it.id, recId: r.id, reason: 'base_changed', label: it.label || _recShortLabel(r), item: it });
        return;
      }
      var cur = state.recs[r.id];
      var origRev = (typeof r.rev === 'number' && r.rev > 0) ? r.rev : 0;
      if (cur && !cur.deleted && ((cur.rev || 0) > origRev || JSON.stringify(cur.data || {}) !== JSON.stringify(r.data || {}))) {
        out.push({ id: it.id, recId: r.id, reason: 'newer_server', label: it.label || _recShortLabel(r), current: cur, item: it });
        return;
      }
      if (r.kind === 'intake' && !r.deleted && r.data && r.data.date && r.data.group) {
        var dup = list('intake').filter(function (x) {
          return x.id !== r.id && x.data && x.data.date === r.data.date && x.data.group === r.data.group;
        })[0];
        if (dup) out.push({ id: it.id, recId: r.id, reason: 'same_day', label: it.label || _recShortLabel(r), current: dup, item: it });
      }
    });
    return out;
  }
  function _requeuePushErrorList(items) {
    if (!items.length) return 0;
    var batch = [], listIds = [];
    items.forEach(function (it) {
      if (!it || !it.record) return;
      // Ошибки другой базы или эпохи не отправляем в текущую базу.
      if ((it.dbId && state.dbId && it.dbId !== state.dbId) ||
          (it.epoch && state.epoch && String(it.epoch) !== String(state.epoch))) return;
      var r = _copyBase(it.record, _cloneRec(it.record, true));
      if (typeof it.record.rev === 'number' && it.record.rev > 0) r.rev = it.record.rev;
      if (r.orig && !r.base) r.base = r.orig;
      if (r.kind === 'kepler_day' && T && typeof T.sanitizeKeplerDayData === 'function') {
        var cleanKd = T.sanitizeKeplerDayData(r.data, null, true);
        if (cleanKd) r.data = cleanKd;
      } else if (r.kind === 'intake' && T && typeof T.sanitizeIntakeMixerFields === 'function') {
        T.sanitizeIntakeMixerFields(r.data);
      }
      // Никогда не заменяем исходную rev на более новую ревизию сервера: иначе повтор затрёт чужую правку.
      r._preserveRev = true;
      batch.push(r);
      listIds.push(it.id);                 // у варианта из другой вкладки номер в списке не совпадает с номером записи
    });
    if (batch.length) saveBatch(batch, listIds);
    return batch.length;
  }
  function retryPushError(id) {
    return _requeuePushErrorList(pushErrors().filter(function (x) { return x.id === id; }));
  }
  function retryPushErrors() {
    return _requeuePushErrorList(pushErrors());       // записи другой базы пропускаются и остаются в списке
  }
  function _discardPushErrorIds(idList) {
    if (!idList.length) return 0;
    var idMap = {};
    idList.forEach(function (id) { idMap[id] = true; });
    var cur = pushErrors();
    var rest = cur.filter(function (x) { return !idMap[x.id]; });
    _savePushErrors(rest);
    if (!rest.length) state.lastPushError = '';
    state.outbox = state.outbox.filter(function (id) { return !idMap[id]; });
    var needPull = false;
    idList.forEach(function (id) {
      var mine = state.recs[id];
      if (!mine) return;
      if (typeof mine.rev === 'number' && mine.rev > 0) {
        mine.rev = -1;
        needPull = true;
      } else {
        delete state.recs[id];
      }
    });
    bumpDataVer();
    persist();
    paintSync();
    if (needPull) {
      pullSince(0).then(function (full) {
        if ((full.dbId && state.dbId && full.dbId !== state.dbId) || epochChanged(full.epoch) || full.rev < state.rev) {
          return sync();
        }
        applySyncResponse(full, false);
      }).catch(function () {});
    }
    return cur.length - rest.length;
  }
  function discardPushError(id) {
    return _discardPushErrorIds(id ? [id] : []);
  }
  function discardAllPushErrors() {
    var ids = pushErrors().map(function (x) { return x.id; });
    return _discardPushErrorIds(ids);
  }

  // rev записи — ревизия, с которой началась правка: по ней сервер объединит её с чужими правками.
  // base — сами данные, с которых начали, если сервер не может узнать их по ревизии.
  // orig — данные, с которых начали, когда сервер их знает: нужны, только если правка попадёт в карантин. На сервер не уходят.
  // sent — прежние варианты этой же неотправленной правки: сервер мог их принять, а ответ не дошёл.
  function _copyBase(from, to) {
    ['base', 'seenRev', 'orig', 'sent'].forEach(function (k) { if (from[k]) to[k] = from[k]; });
    return to;
  }
  // Экран просева правит запись на месте, поэтому её прежние данные запоминаем отдельно.
  var editing = null, unsent = {}, MAX_SENT = 12;      // unsent: правки, которые точно ещё не отправляли, id → отметка времени
  var savedSnaps = {};                                 // id → неизменяемый снимок data на момент save() для пары (updatedAt, opId)
  function _captureSavedSnap(rec) {
    if (!rec || !rec.id) return;
    var json = JSON.stringify(rec.data);
    savedSnaps[rec.id] = {
      updatedAt: rec.updatedAt || '',
      opId: rec.opId || '',
      json: json,
      data: JSON.parse(json)
    };
  }
  function _savedSnapFor(r) {
    if (!r || !r.id) return null;
    var snap = savedSnaps[r.id];
    if (!snap) return null;
    if (snap.updatedAt !== (r.updatedAt || '') || snap.opId !== (r.opId || '')) return null;
    return snap;
  }
  function startEdit(rec) { editing = { rec: rec, json: JSON.stringify(rec.data) }; }
  function _keepRev(rec) {
    var prev = state.recs[rec.id], known = typeof rec.rev === 'number' && rec.rev > 0;
    var prevSnap = prev === rec ? _savedSnapFor(prev) : null;
    var was = editing && editing.rec === rec ? JSON.parse(editing.json) : (prevSnap ? JSON.parse(prevSnap.json) : null);
    if (!prev) return rec;
    // Возврат только что удалённой записи: прикладываем отметку удаления в sent, чтобы сервер узнал возврат до прихода rev.
    if (prev.deleted && !rec.deleted && prev.updatedAt) {
      var delSent = (rec.sent || []).filter(function (x) { return x.at !== prev.updatedAt; });
      delSent = delSent.concat({ at: prev.updatedAt, by: prev.author || '', data: prev.data || {} });
      rec.sent = delSent.length > MAX_SENT ? delSent.slice(0, 1).concat(delSent.slice(1 - MAX_SENT)) : delSent;
    }
    if (prev !== rec && !known && !rec._preserveRev && typeof prev.rev === 'number' && prev.rev > 0) rec.rev = prev.rev;
    var same = prev === rec || (!known && !rec._preserveRev) || rec.rev === prev.rev;
    if (prev !== rec && same) was = prev.data;
    if (rec.kind === 'kepler_day' || rec.deleted && prev === rec) return rec;
    if (state.outbox.indexOf(rec.id) < 0) {
      if (!rec.base && !rec.orig && was && rec.rev > 0) rec.orig = was;
      return rec;
    }
    if (!same) return rec;
    // Правка поверх ещё не отправленной: начало у них общее.
    if (prev !== rec && !rec.base) _copyBase(prev, rec);
    else if (prev.sent && !rec.sent) rec.sent = prev.sent;
    if (was && !prev.deleted && unsent[rec.id] !== prev.updatedAt) {
      var sent = (rec.sent || []).filter(function (x) { return x.at !== prev.updatedAt; });
      sent = sent.concat({ at: prev.updatedAt || '', by: prev.author || '', data: was });
      rec.sent = sent.length > MAX_SENT ? sent.slice(0, 1).concat(sent.slice(1 - MAX_SENT)) : sent;
    }
    return rec;
  }
  function _markSaved(rec) {
    unsent[rec.id] = rec.updatedAt;
    if (editing && editing.rec === rec) editing.json = JSON.stringify(rec.data);
  }
  // Миллисекунды растут даже при переводе часов. Дробная часть различает вкладки с одинаковыми часами.
  var lastSaveMs = 0;
  var saveNonce = String(Math.floor(Math.random() * 1000000)).padStart(6, '0');
  function _stampFor(id, requested) {
    var prev = state.recs[id], prevMs = Date.parse(prev && prev.updatedAt);
    var requestedMs = Date.parse(requested);
    lastSaveMs = Math.max(Date.now(), lastSaveMs + 1, (prevMs || 0) + 1, requestedMs || 0);
    return new Date(lastSaveMs).toISOString().slice(0, -1) + saveNonce + 'Z';
  }
  function _wire(r) {
    var snap = _savedSnapFor(r);
    var data = snap ? snap.data : r.data;
    var out = { id: r.id, kind: r.kind, data: data, deleted: !!r.deleted, updatedAt: r.updatedAt || '', author: r.author || '' };
    if (typeof r.rev === 'number' && r.rev > 0) out.rev = r.rev;
    if (r.opId) out.opId = r.opId;
    if (r.deleted) {
      if (r.deleteOpId) out.deleteOpId = r.deleteOpId;
      return out;
    }
    if (r.kind === 'intake') out.protectIntakeDraft = true;
    if (r.base) out.base = r.base;
    if (r.seenRev) out.seenRev = r.seenRev;
    if (r.sent && r.sent.length) out.sent = r.sent;
    return out;
  }
  function _pushBody(records) {
    var body = { client: NEED_SERVER, records: records.map(_wire) };
    if (state.dbId) body.expectedDbId = state.dbId;
    if (state.epoch) body.expectedEpoch = state.epoch;
    if (state.rev > 0) body.expectedRev = state.rev;
    return body;
  }

  function newOpId() {
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + '-' + Math.random().toString(36).slice(2);
  }

  function save(rec) {
    var preserve = Boolean(rec && rec._preserveRev);
    _keepRev(rec);
    delete rec._preserveRev;
    if (preserve && rec.rev === 0) delete rec.rev;
    rec.updatedAt = _stampFor(rec.id);
    rec.opId = newOpId();
    if (rec.deleted) rec.deleteOpId = rec.opId;
    else delete rec.deleteOpId;
    rec.author = state.user || '';
    state.recs[rec.id] = rec;
    _markSaved(rec);
    _captureSavedSnap(rec);
    if (state.outbox.indexOf(rec.id) < 0) state.outbox.push(rec.id);
    bumpDataVer(rec.kind);
    _dropPushErrorsWhenStored([rec.id], persist());
    syncSoon();
    paintSync();
  }

  // true — все правки уже записаны в память браузера. retryIds — повтор из списка отклонённых: их номера в списке.
  function saveBatch(records, retryIds) {
    var touchedIds = [], kinds = [];
    records.forEach(function (r) {
      if (!r || !r.id || !r.kind) return;
      var opId = newOpId();
      var rec = {
        id: String(r.id),
        kind: String(r.kind),
        data: r.data || {},
        deleted: !!r.deleted,
        updatedAt: _stampFor(String(r.id), r.updatedAt),
        author: r.author || state.user || '',
        opId: opId
      };
      if (typeof r.rev === 'number' && r.rev > 0) rec.rev = r.rev;
      if (r._preserveRev) rec._preserveRev = true;
      if (rec.deleted) rec.deleteOpId = r.deleteOpId || opId;
      state.recs[rec.id] = _keepRev(_copyBase(r, rec));
      delete state.recs[rec.id]._preserveRev;
      _markSaved(rec);
      _captureSavedSnap(rec);
      if (state.outbox.indexOf(rec.id) < 0) state.outbox.push(rec.id);
      touchedIds.push(rec.id);
      if (kinds.indexOf(rec.kind) < 0) kinds.push(rec.kind);
    });
    kinds.forEach(bumpDataVer);
    var stored = persist();
    _dropPushErrorsWhenStored(touchedIds.concat(retryIds || []), stored, Boolean(retryIds));
    syncSoon();
    paintSync();
    return stored;
  }

  // Запись, полученную от сервера в ответ на восстановление, показать сразу.
  function putServerRec(rec) {
    if (!rec || !rec.id) return;
    delete savedSnaps[rec.id];
    state.outbox = state.outbox.filter(function (id) { return id !== rec.id; });
    state.recs[rec.id] = rec;
    bumpDataVer();
    persist();
  }

  // Без предела ожидания одно зависшее соединение останавливает всю синхронизацию.
  var API_TIMEOUT = 30000;
  var SLOW_API = [
    [/^\/api\/kepler\/sync-range/, 900000],               // месяц раздач из облака
    [/^\/api\/(update|backup|kepler|telegram|weather)/, 300000]
  ];
  function timeoutFor(path) {
    for (var i = 0; i < SLOW_API.length; i++) if (SLOW_API[i][0].test(path)) return SLOW_API[i][1];
    return API_TIMEOUT;
  }
  function versionMismatchError(serverVer) {
    var sv = String(serverVer || '').trim();
    var msg;
    if (sv && compareVer(sv, NEED_SERVER) > 0) {
      msg = 'Программа на компьютере фермы обновлена до v' + sv + ' (эта вкладка v' + NEED_SERVER + '). Обновите страницу перед продолжением.';
    } else if (sv && compareVer(sv, NEED_SERVER) < 0) {
      msg = 'На компьютере фермы запущена более старая версия v' + sv + ' (эта вкладка v' + NEED_SERVER + '). Обновите или перезапустите программу на компьютере фермы.';
    } else {
      msg = 'Версия сервера отличается от открытой вкладки (v' + NEED_SERVER + '). Обновите страницу или перезапустите программу на компьютере фермы.';
    }
    var err = new Error(msg);
    err.status = 426;
    err.code = 'version_mismatch';
    err.serverVersion = sv;
    err.clientVersion = NEED_SERVER;
    return err;
  }
  function serverVersionMismatch() {
    return (state.info && state.info.version && state.info.version !== NEED_SERVER) ? String(state.info.version) : '';
  }
  function checkServerVersion(force) {
    if (serverVersionMismatch()) {
      paintSync();
      return Promise.reject(versionMismatchError(state.info.version));
    }
    if (!force && state.info && state.info.version === NEED_SERVER) {
      return Promise.resolve(state.info);
    }
    return api('/api/info').then(function (i) {
      if (i && typeof i === 'object') state.info = i;
      paintSync();
      if (!i || !i.version || i.version !== NEED_SERVER) {
        throw versionMismatchError(i && i.version);
      }
      return i;
    });
  }

  function api(path, body, timeoutMs, headers, onResponse) {
    if (body && path === '/api/restore' && serverVersionMismatch()) {
      paintSync();
      return Promise.reject(versionMismatchError(state.info.version));
    }
    var opts = body ? {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    } : {};
    if (headers) Object.assign(opts.headers, headers);
    if (/^\/api\/(?:dairyplan\/|trash$|history\?)/.test(path)) opts.cache = 'no-store';
    var timer = null, timedOut = false;
    if (root.AbortController) {
      var ac = new root.AbortController();
      opts.signal = ac.signal;
      timer = setTimeout(function () { timedOut = true; ac.abort(); }, timeoutMs || timeoutFor(path));
    }
    var stop = function () { clearTimeout(timer); };
    return fetch(path, opts).then(function (r) {
      if (r && r.headers && typeof r.headers.get === 'function') {
        var srvHdr = r.headers.get('Server') || '';
        var srvVerMatch = String(srvHdr).match(/TMRSieve\/(\d+\.\d+\.\d+)/i);
        if (srvVerMatch && srvVerMatch[1] && state.info.version !== srvVerMatch[1]) {
          state.info.version = srvVerMatch[1];
          paintSync();
        }
      }
      if (onResponse) onResponse(r.headers);
      return r.text().then(function (txt) {
        var j = {};
        try { j = txt ? JSON.parse(txt) : {}; } catch (e) { j = {}; }
        if (!r.ok) {
          var err = new Error(j.error || ('Ошибка сервера (' + r.status + ')'));
          err.status = r.status;
          if (j && typeof j === 'object') {
            err.body = j;
            if (j.code) err.code = j.code;
            if (Array.isArray(j.conflicts)) err.conflicts = j.conflicts;
          }
          throw err;
        }
        return j;
      });
    }).then(function (j) { stop(); return j; }, function (err) {
      stop();
      if (timedOut) throw new Error('Компьютер фермы не ответил вовремя — попробуйте ещё раз');
      if (err && !err.status) throw new Error('Нет связи с компьютером фермы. Проверьте, что он включён и это устройство в его сети.');
      throw err;
    });
  }
  function pullSince(rev) { return api('/api/sync?since=' + rev, null, rev > 0 ? 60000 : 180000); }

  function restoreFromSnapshot(snapshot, record) {
    if (snapshot && snapshot.version && snapshot.version !== NEED_SERVER) {
      state.info.version = snapshot.version;
      paintSync();
      return Promise.reject(versionMismatchError(snapshot.version));
    }
    if (serverVersionMismatch()) {
      paintSync();
      return Promise.reject(versionMismatchError(state.info.version));
    }
    if (!snapshot || !snapshot.dbId || !snapshot.epoch || !Number.isInteger(snapshot.rev) || snapshot.rev < 0 ||
        (state.dbId && snapshot.dbId !== state.dbId) ||
        (state.epoch && String(snapshot.epoch) !== String(state.epoch)) ||
        (state.info.dbId && snapshot.dbId !== state.info.dbId) ||
        (state.info.epoch && String(snapshot.epoch) !== String(state.info.epoch))) {
      var err = new Error('База изменилась. Откройте список версий или корзину заново.');
      err.status = 409;
      return Promise.reject(err);
    }
    var sendRestore = function () {
      return api('/api/restore', Object.assign({}, record, {
        author: state.user || '', expectedDbId: snapshot.dbId, expectedEpoch: snapshot.epoch, expectedRev: snapshot.rev
      }));
    };
    // На живой вкладке или при протоколе 2.3.15 (replace/opId) перепроверяем актуальную версию и базу сервера
    // через /api/info до POST /api/restore: старый 2.3.14 игнорирует replace/opId и не возвращает 426.
    var needLiveCheck = Boolean(
      (state.info && state.info.version) ||
      state.online !== null ||
      (record && (Object.prototype.hasOwnProperty.call(record, 'replace') || record.opId))
    );
    if (!needLiveCheck) return sendRestore();
    return checkServerVersion(true).then(function (info) {
      if ((info.dbId && snapshot.dbId !== info.dbId) ||
          (info.epoch !== undefined && info.epoch !== null && String(snapshot.epoch) !== String(info.epoch))) {
        var bErr = new Error('База изменилась. Откройте список версий или корзину заново.');
        bErr.status = 409;
        throw bErr;
      }
      return sendRestore();
    });
  }

  var DEFAULT_MAX_RECORDS_PER_PUSH = 2000;
  var DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024;

  function _utf8ByteLength(str) {
    var s = String(str || '');
    if (typeof root.TextEncoder === 'function') return new root.TextEncoder().encode(s).length;
    if (typeof Buffer === 'function' && typeof Buffer.byteLength === 'function') return Buffer.byteLength(s, 'utf8');
    var bytes = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c < 0x80) bytes += 1;
      else if (c < 0x800) bytes += 2;
      else if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length) {
        var next = s.charCodeAt(i + 1);
        if (next >= 0xDC00 && next <= 0xDFFF) { bytes += 4; i++; }
        else bytes += 3;
      } else bytes += 3;
    }
    return bytes;
  }

  function _jsonImportLimits() {
    var info = state.info || {};
    var maxRecords = (typeof info.maxRecordsPerPush === 'number' && info.maxRecordsPerPush > 0)
      ? Math.floor(info.maxRecordsPerPush)
      : DEFAULT_MAX_RECORDS_PER_PUSH;
    var maxBytes = (typeof info.maxBodyBytes === 'number' && info.maxBodyBytes > 0)
      ? Math.floor(info.maxBodyBytes)
      : DEFAULT_MAX_BODY_BYTES;
    return { maxRecords: maxRecords, maxBytes: maxBytes };
  }

  function _buildJsonReplaceWire(plan, opts) {
    var o = opts || {};
    var mode = o.mode === 'add_only' ? 'add_only' : 'replace';
    var revOverrides = o.revOverrides || {};
    var items = mode === 'add_only' ? (plan.added || []).slice() : (plan.added || []).concat(plan.different || []);
    var dryRun = Boolean(o.dryRun);
    var stampBase = dryRun ? (new Date(Math.max(Date.now(), lastSaveMs + 1)).toISOString().slice(0, -1) + saveNonce + 'Z') : '';
    var inWire = {};
    var wire = items.map(function (entry) {
      var r = entry.incoming;
      inWire[r.id] = true;
      var baseRev = Object.prototype.hasOwnProperty.call(revOverrides, r.id) ? revOverrides[r.id] : entry.baseRev;
      return {
        id: r.id,
        kind: r.kind,
        data: r.data,
        deleted: !!r.deleted,
        replace: true,
        baseRev: typeof baseRev === 'number' && baseRev >= 0 ? baseRev : 0,
        opId: dryRun ? 'json-00000000-00000000000-00000000000' : ('json-' + newOpId()),
        updatedAt: dryRun ? stampBase : _stampFor(r.id),
        author: state.user || r.author || ''
      };
    });
    var seenDel = {};
    (o.deleteCompetitors || []).forEach(function (comp) {
      if (!comp || !comp.id || seenDel[comp.id] || inWire[comp.id]) return;
      seenDel[comp.id] = true;
      wire.push({
        id: String(comp.id),
        kind: String(comp.kind || 'intake'),
        data: comp.data || {},
        deleted: true,
        replace: true,
        baseRev: typeof comp.rev === 'number' ? comp.rev : 0,
        opId: dryRun ? 'json-00000000-00000000000-00000000000' : ('json-' + newOpId()),
        updatedAt: dryRun ? stampBase : _stampFor(String(comp.id)),
        author: state.user || ''
      });
    });
    return wire;
  }

  function _jsonImportLimitError(recordCount, byteLength, lim) {
    var mb = function (n) { return (n / (1024 * 1024)).toFixed(2).replace('.', ','); };
    var reasons = [];
    if (recordCount > lim.maxRecords) reasons.push(recordCount + ' записей (лимит ' + lim.maxRecords + ')');
    if (byteLength > lim.maxBytes) reasons.push(mb(byteLength) + ' МиБ (лимит ' + mb(lim.maxBytes) + ' МиБ)');
    var msg = 'Атомарная загрузка копии JSON отменена до отправки, текущие данные не изменены: пакет содержит ' +
      reasons.join(' и ') + ', что превышает предел одного запроса сервера (' + lim.maxRecords + ' записей / ' + mb(lim.maxBytes) + ' МиБ). ' +
      'Чтобы избежать частичной перезаписи базы, для полного восстановления большой базы используйте резервную копию .sqlite ' +
      '(«Настройки» → «Резервные копии базы») либо уменьшите набор изменений до пределов одного запроса.';
    var err = new Error(msg);
    err.status = 413;
    err.code = 'json_import_too_large';
    err.recordCount = recordCount;
    err.maxRecords = lim.maxRecords;
    err.byteLength = byteLength;
    err.maxBytes = lim.maxBytes;
    err.limitReason = (recordCount > lim.maxRecords && byteLength > lim.maxBytes)
      ? 'records_and_size'
      : (recordCount > lim.maxRecords ? 'records' : 'size');
    return err;
  }

  function _measureJsonPlanLimits(plan) {
    var lim = _jsonImportLimits();
    var repComps = (plan.sameDayConflicts || []).map(function (c) {
      return { id: c.existing.id, kind: c.existing.kind, data: c.existing.data, rev: c.existing.rev };
    });
    var repWire = _buildJsonReplaceWire(plan, { mode: 'replace', deleteCompetitors: repComps, dryRun: true });
    var addWire = _buildJsonReplaceWire(plan, { mode: 'add_only', dryRun: true });
    var measureBytes = function (w) {
      if (!w.length) return 0;
      if (w.length > lim.maxRecords) return 0;
      return _utf8ByteLength(JSON.stringify({
        client: NEED_SERVER,
        records: w,
        expectedDbId: plan.dbId,
        expectedEpoch: plan.epoch,
        expectedRev: plan.rev
      }));
    };
    var repBytes = measureBytes(repWire);
    var addBytes = measureBytes(addWire);
    return {
      maxRecords: lim.maxRecords,
      maxBytes: lim.maxBytes,
      replaceRecords: repWire.length,
      replaceBytes: repBytes,
      replaceTooLarge: repWire.length > lim.maxRecords || repBytes > lim.maxBytes,
      addOnlyRecords: addWire.length,
      addOnlyBytes: addBytes,
      addOnlyTooLarge: addWire.length > lim.maxRecords || addBytes > lim.maxBytes
    };
  }

  // V09: загрузка копии JSON — сначала сверяем свежие версии с сервером, отличаем замену от добавления,
  // отправляем напрямую в /api/push с replace:true и baseRev одним атомарным запросом и подтверждаем успех только после HTTP 200.
  function prepareJsonImport(rawRecords) {
    if (!Array.isArray(rawRecords) || rawRecords.some(function (r) { return !r || !r.id || !r.kind; })) {
      return Promise.reject(new Error('Некорректный формат записей копии JSON.'));
    }
    if (serverVersionMismatch()) {
      paintSync();
      return Promise.reject(versionMismatchError(state.info.version));
    }
    var beforeDbId = state.dbId, beforeEpoch = state.epoch;
    return sync().then(function () {
      if (serverVersionMismatch() || !state.info || !state.info.version) {
        paintSync();
        throw versionMismatchError(state.info && state.info.version);
      }
      if (state.online === false || !state.dbId || !state.epoch) {
        throw new Error('Для загрузки копии JSON нужна связь с сервером, чтобы сверить актуальные версии записей.');
      }
      if (beforeDbId && (beforeDbId !== state.dbId || String(beforeEpoch) !== String(state.epoch))) {
        var bErr = new Error('База на сервере изменилась. Проверьте актуальные данные и запустите загрузку JSON заново.');
        bErr.status = 409;
        throw bErr;
      }
      if (state.outbox.length) {
        throw new Error('На этом устройстве остались неотправленные записи (' + state.outbox.length + '). Дождитесь их сохранения перед загрузкой JSON.');
      }
      var byId = {}, order = [];
      rawRecords.forEach(function (r) {
        var id = String(r.id);
        if (!byId[id]) order.push(id);
        byId[id] = {
          id: id,
          kind: String(r.kind),
          data: r.data && typeof r.data === 'object' ? JSON.parse(JSON.stringify(r.data)) : {},
          deleted: !!r.deleted,
          author: r.author || ''
        };
      });
      var incoming = order.map(function (id) { return byId[id]; });
      var added = [], unchanged = [], different = [], sameDayConflicts = [];
      var activeIntakes = list('intake');
      incoming.forEach(function (r) {
        var cur = state.recs[r.id];
        if (!cur || cur.deleted) {
          if (r.deleted) unchanged.push({ incoming: r, baseRev: cur ? (cur.rev || 0) : 0 });
          else added.push({ incoming: r, baseRev: cur ? (cur.rev || 0) : 0 });
        } else {
          var sameData = !r.deleted && JSON.stringify(cur.data || {}) === JSON.stringify(r.data || {});
          if (sameData) unchanged.push({ incoming: r, current: cur, baseRev: cur.rev || 0 });
          else different.push({ incoming: r, current: cur, baseRev: cur.rev || 0 });
        }
        if (r.kind === 'intake' && !r.deleted && r.data && r.data.date && r.data.group) {
          activeIntakes.forEach(function (ex) {
            if (ex.id === r.id || !ex.data) return;
            if (ex.data.date !== r.data.date || ex.data.group !== r.data.group) return;
            var exInFile = byId[ex.id];
            if (exInFile && (exInFile.deleted || exInFile.data.date !== r.data.date || exInFile.data.group !== r.data.group)) return;
            sameDayConflicts.push({ incoming: r, existing: ex });
          });
        }
      });
      var plan = {
        version: state.info.version,
        dbId: state.dbId,
        epoch: String(state.epoch),
        rev: state.rev,
        total: incoming.length,
        added: added,
        unchanged: unchanged,
        different: different,
        sameDayConflicts: sameDayConflicts,
        records: incoming
      };
      plan.limits = _measureJsonPlanLimits(plan);
      return plan;
    });
  }

  function executeJsonReplace(plan, opts) {
    var o = opts || {};
    var mode = o.mode === 'add_only' ? 'add_only' : 'replace';
    if (serverVersionMismatch()) {
      paintSync();
      return Promise.reject(versionMismatchError(state.info.version));
    }
    if (plan && plan.version && plan.version !== NEED_SERVER) {
      return Promise.reject(versionMismatchError(plan.version));
    }
    if (!plan || !plan.dbId || !plan.epoch ||
        plan.dbId !== state.dbId || String(plan.epoch) !== String(state.epoch)) {
      var bErr = new Error('База на сервере изменилась. Загрузка копии JSON отменена, ничего не изменено.');
      bErr.status = 409;
      return Promise.reject(bErr);
    }
    var wire = _buildJsonReplaceWire(plan, o);
    if (!wire.length) {
      return Promise.resolve({ ok: true, mode: mode, added: 0, replaced: 0, unchanged: (plan.unchanged || []).length, saved: [] });
    }
    // Атомарность «целиком или никак» действует в пределах одного POST /api/push.
    // Не режем пакет на части: при превышении лимитов отказываем явно ДО первой отправки.
    var preLim = _jsonImportLimits();
    if (wire.length > preLim.maxRecords) {
      return Promise.reject(_jsonImportLimitError(wire.length, 0, preLim));
    }
    var body = {
      client: NEED_SERVER,
      records: wire,
      expectedDbId: plan.dbId,
      expectedEpoch: plan.epoch,
      expectedRev: plan.rev
    };
    var bodyBytes = _utf8ByteLength(JSON.stringify(body));
    if (bodyBytes > preLim.maxBytes) {
      return Promise.reject(_jsonImportLimitError(wire.length, bodyBytes, preLim));
    }
    return checkServerVersion(true).then(function (info) {
      if ((info.dbId && plan.dbId !== info.dbId) ||
          (info.epoch !== undefined && info.epoch !== null && String(plan.epoch) !== String(info.epoch))) {
        var eBase = new Error('База на сервере изменилась. Загрузка копии JSON отменена, ничего не изменено.');
        eBase.status = 409;
        throw eBase;
      }
      var liveLim = _jsonImportLimits();
      if (wire.length > liveLim.maxRecords || bodyBytes > liveLim.maxBytes) {
        throw _jsonImportLimitError(wire.length, bodyBytes, liveLim);
      }
      if (serverVersionMismatch()) throw versionMismatchError(state.info.version);
      if (plan.dbId !== state.dbId || String(plan.epoch) !== String(state.epoch)) {
        var e2 = new Error('База на сервере изменилась во время загрузки JSON. Операция остановлена.');
        e2.status = 409;
        throw e2;
      }
      return api('/api/push', body, 120000).then(function (res) {
        var savedChunk = res && Array.isArray(res.saved) ? res.saved : null;
        var savedIds = {};
        if (savedChunk) savedChunk.forEach(function (s) { if (s && s.id) savedIds[s.id] = s; });
        var confirmedAll = Boolean(savedChunk) && wire.every(function (rec) {
          var s = savedIds[rec.id];
          return Boolean(s) && !s.conflict;
        });
        if (!confirmedAll) {
          var cErr = new Error('Сервер не подтвердил точную замену всех записей копии JSON.');
          cErr.status = 502;
          throw cErr;
        }
        return savedChunk;
      });
    }).then(function (allSaved) {
      return sync().then(function () {
        return {
          ok: true,
          mode: mode,
          added: plan.added.length,
          replaced: mode === 'replace' ? plan.different.length : 0,
          unchanged: (plan.unchanged || []).length,
          saved: allSaved
        };
      });
    }).catch(function (err) {
      if (err && err.status === 426) {
        return api('/api/info').then(function (i) {
          if (i && typeof i === 'object') state.info = i;
          paintSync();
          throw versionMismatchError((i && i.version) || err.serverVersion);
        }, function () {
          paintSync();
          throw err;
        });
      }
      if (err && err.status === 409) {
        return sync().then(function () { throw err; }, function () { throw err; });
      }
      throw err;
    });
  }

  var toastTimer = null;
  function toast(msg) {
    var t = document.getElementById('toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('is-on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('is-on'); }, Math.max(2600, msg.length * 60));
  }

  function compareVer(a, b) {
    var pa = String(a || '').replace(/^v/i, '').match(/^(\d+)\.(\d+)(?:\.(\d+))?$/);
    var pb = String(b || '').replace(/^v/i, '').match(/^(\d+)\.(\d+)(?:\.(\d+))?$/);
    if (!pa || !pb) return 0;
    for (var i = 1; i <= 3; i++) {
      var na = +(pa[i] || 0), nb = +(pb[i] || 0);
      if (na !== nb) return na > nb ? 1 : -1;
    }
    return 0;
  }

  // Пояснение для значка «Не закрывайте вкладку» (подсказка и нажатие); в других состояниях — пустая строка.
  function backupHint() {
    if (hasVolatilePending() || !Mem.pendingInBackupOnly(state) || epochChanged(state.info.epoch) ||
        (state.info.version && state.info.version !== NEED_SERVER)) return '';
    var errN = pushErrors().length;
    return BACKUP_NOTE + (state.online !== false ? '' :
      state.serverError ? ' Компьютер фермы ответил ошибкой ' + state.serverError + '.' :
        ' Сейчас нет связи с компьютером фермы.') +
      (errN > 0 ? ' Отклонено сервером записей: ' + errN + '.' : '');
  }

  function paintSync() {
    var el = document.getElementById('sync'), tx = document.getElementById('sync-text');
    if (!el || !tx) return;
    var n = state.outbox.length;
    var errN = pushErrors().length;
    var draftConflicts = syncConflicts().filter(function (c) { return c.code === 'intake_draft' && !c.staleBase; }).length;
    var volatile = hasVolatilePending();
    var backup = !volatile && Mem.pendingInBackupOnly(state);
    el.classList.toggle('is-busy', state.busy && n > 0 && !errN && !state.lastPushError);
    var stale = state.info.version && state.info.version !== NEED_SERVER;
    var reviewing = epochChanged(state.info.epoch);
    el.classList.toggle('is-off', volatile || backup || state.online === false || !!stale || reviewing || errN > 0 ||
      draftConflicts > 0 || Boolean(state.lastPushError && n > 0));
    if (volatile) {
      tx.textContent = 'Очередь не записана';
      el.title = 'Оставьте вкладку открытой и нажмите, чтобы повторить сохранение.';
    } else if (stale) {
      tx.textContent = compareVer(state.info.version, NEED_SERVER) > 0 ? ('Обновить страницу (v' + state.info.version + ')') : 'Перезапустите приложение';
      el.title = 'Версия сервера отличается от открытой вкладки';
    } else if (reviewing) {
      tx.textContent = 'Требуется сверка';
      el.title = state.lastPushError || 'На экране прежняя локальная копия. Дождитесь полной синхронизации.';
    } else if (backup) {
      tx.textContent = 'Не закрывайте вкладку · ' + n;
      el.title = backupHint();
    } else if (state.online === false && state.serverError) {
      tx.textContent = n ? 'Сбой сервера · ' + n : 'Сбой сервера';
      el.title = 'Компьютер фермы ответил ошибкой ' + state.serverError + '. Записи хранятся на устройстве и уйдут сами. ' +
        'Если не проходит, перезапустите программу на компьютере фермы.';
    } else if (state.online === false) {
      tx.textContent = n ? 'Нет связи · ждут ' + n : 'Нет связи';
      el.title = 'Нет связи с компьютером фермы. Проверьте, что он включён и это устройство в его сети. Записи хранятся здесь и уйдут сами.';
    } else if (errN > 0) {
      tx.textContent = 'Ошибка синхр. · ' + errN;
      el.title = 'Отклонено сервером записей: ' + errN + ' — нажмите, чтобы посмотреть в Настройках';
    } else if (state.lastPushError && n > 0) {
      tx.textContent = 'Ошибка · ждут ' + n;
      el.title = state.lastPushError;
    } else if (n) {
      tx.textContent = 'Сохраняю… (' + n + ')';
      el.title = 'Очередь отправки: ' + n;
    } else if (draftConflicts) {
      tx.textContent = 'Конфликты черновиков · ' + draftConflicts;
      el.title = 'Откройте Настройки и выберите вариант ведомости.';
    } else {
      tx.textContent = state.online ? 'Сохранено' : '…';
      el.title = 'Состояние сохранения';
    }
    if (backup && (stale || reviewing)) el.title += ' ' + BACKUP_NOTE;
  }

  function updateUserBadge() {
    var el = document.getElementById('top-user');
    if (!el) return;
    if (state.user) {
      el.textContent = state.user;
      el.hidden = false;
    } else {
      el.textContent = '';
      el.hidden = true;
    }
  }

  var onRemoteCallback = null;
  function setOnRemote(fn) { onRemoteCallback = fn; }

  var syncTimer = null, lastToastedErr = '';
  function syncSoon() { clearTimeout(syncTimer); syncTimer = setTimeout(sync, 700); }

  function applySyncResponse(res, fullReset) {
    var changed = !!fullReset, kinds = [];
    var touch = function (kind) { changed = true; if (kinds.indexOf(kind) < 0) kinds.push(kind); };
    var prevRev = state.rev, prevDbId = state.dbId, prevEpoch = state.epoch;
    (res.records || []).forEach(function (r) {
      if (state.outbox.indexOf(r.id) >= 0) return;          // своя неотправленная правка важнее
      var mine = state.recs[r.id];
      if (r.deleted) {
        if (mine) { delete state.recs[r.id]; touch(mine.kind); }
      } else if (!mine || mine.rev !== r.rev) {
        state.recs[r.id] = r;
        touch(r.kind);
      }
    });
    var baseChanged =
      Boolean(res.dbId && res.dbId !== prevDbId) ||
      Boolean(res.epoch !== undefined && res.epoch !== null && String(res.epoch) !== String(prevEpoch));
    var metaChanged = res.rev !== prevRev || baseChanged;
    // Иначе вкладка помнила бы прежнюю базу и после отката принимала нынешнюю за чужую при каждой синхронизации.
    if (res.dbId) state.info.dbId = res.dbId;
    if (res.epoch !== undefined && res.epoch !== null) state.info.epoch = res.epoch;
    if (!changed && !metaChanged) {
      state.online = true;
      return;
    }
    state.rev = res.rev;
    if (res.dbId) state.dbId = res.dbId;
    if (res.epoch !== undefined && res.epoch !== null) state.epoch = String(res.epoch);
    state.online = true;
    if (fullReset) bumpDataVer(); else kinds.forEach(bumpDataVer);
    persist();
    if (metaChanged && root.DairyPlan) root.DairyPlan.synced(fullReset);
    if ((changed || baseChanged) && onRemoteCallback) onRemoteCallback();
  }

  // Неотправленные правки прежней базы — в карантин. Пока он записывается, пользователь мог сохранить что-то ещё.
  function _stashOutbox(to) {
    var recs = state.outbox.filter(function (id) { return state.recs[id]; }).map(function (id) {
      return Object.assign(_copyBase(state.recs[id], _cloneRec(state.recs[id], true)), { rev: state.recs[id].rev });
    });
    if (!recs.length) return Promise.resolve(true);
    return _saveQuarantine(recs, state, to).then(function (ok) {
      if (!ok) return false;
      var fresh = state.outbox.filter(function (id) { return state.recs[id]; });
      var same = fresh.length === recs.length && recs.every(function (r) { return state.recs[r.id] && state.recs[r.id].updatedAt === r.updatedAt; });
      return same ? true : _stashOutbox(to);
    });
  }

  function epochChanged(epoch) {
    if (!epoch) return false;
    if (state.epoch) return String(epoch) !== String(state.epoch);
    // Профиль без эпохи может автоматически продолжать только исходное поколение.
    return String(epoch) !== '1' && Boolean(state.rev || state.outbox.length || Object.keys(state.recs).length);
  }

  function resetAndFullPull(newDbId, newEpoch) {
    if (root.DairyPlan) root.DairyPlan.synced(true);
    var to = { dbId: newDbId || '', epoch: newEpoch !== undefined && newEpoch !== null ? String(newEpoch) : '' };
    state.info = Object.assign({}, state.info, to);
    // Держим прежнюю копию до получения полного ответа и успешного сохранения архива.
    return pullSince(0).then(function (full) {
      if (full.version && full.version !== NEED_SERVER) {
        state.info.version = full.version;
        throw versionMismatchError(full.version);
      }
      to.dbId = full.dbId || to.dbId;
      to.epoch = String(full.epoch || to.epoch);
      var generation = (!state.dbId || state.dbId === to.dbId) && epochChanged(to.epoch);
      var archive = generation ? stashRollback(full.rev, full) : Promise.resolve(true);
      return archive.then(function (ok) {
        if (!ok) {
          var err = new Error('Поколение базы изменилось. Не хватает памяти для архива сверки. Сохраните локальную копию в файл через Настройки.');
          err.status = 400;
          throw err;
        }
        return _stashOutbox(to);
      }).then(function (ok) {
        if (state.draft && state.draft.data) {
          var sData = state.draft.data;
          var hasSiftData = (Array.isArray(sData.samples) && sData.samples.some(function (x) {
            return x && Array.isArray(x.w) && x.w.some(T.isNum);
          })) || Boolean(String(sData.comment || '').trim());
          if (hasSiftData) {
            var sBase = state.draft._base || Mem.draftBase(state);
            if (!archiveFormDraft('sift', {
              editId: state.draft.id,
              data: JSON.parse(JSON.stringify(sData)),
              _archiveKey: 'sift:' + state.draft.id + ':' + sBase.dbId + ':' + sBase.epoch
            }, sBase)) {
              var err = new Error('База на сервере сменилась, а записать черновик просева не удалось. Освободите память и повторите синхронизацию.');
              err.status = 400;
              throw err;
            }
          }
        }
        if (!ok && !Mem.keepPendingInOldEpoch(state, to)) {
          var queueError = new Error('База на сервере сменилась, а отложить неотправленные правки не удалось: память браузера ' +
            'заполнена. Сохраните копию записей в файл: «Настройки» → «Данные и профиль».');
          queueError.status = 400;
          throw queueError;
        }
        state.draft = null;
        _invalidateSyncConflicts('base_changed');
        savedSnaps = {};
        state.outbox = [];
        state.recs = {};
        state.rev = 0;
        Mem.reset();
        state.lastPushError = '';
        state.dbId = to.dbId;
        state.epoch = to.epoch;
        state.info = Object.assign({}, state.info, to);
        intakeDraft('sheet');
        intakeDraft('single');
        formDraft('dm');
        formDraft('walk');
        formDraft('manure');
        formDraft('sift');
        applySyncResponse(full, true);
        if (generation) toast('Поколение базы изменилось. Требуется сверка записей в Настройках.');
      });
    });
  }

  function acceptRollback(res) {
    return stashRollback(res.rev).then(function (ok) {
      if (!ok) {
        var err = new Error('Ревизия базы уменьшилась. Не удалось сохранить клиентские строки для сверки. Локальная копия сохранена.');
        err.status = 400;
        throw err;
      }
      _invalidateSyncConflicts('rollback');
      return resetAndFullPull(res.dbId || state.dbId, res.epoch || state.epoch).then(function () {
        toast('Ревизия базы уменьшилась без смены эпохи. Копия более новых строк для сверки доступна в Настройках.');
      });
    });
  }

  function sync(opts) {
    var silent = Boolean(opts && opts.silent);
    if (state.busy) {
      state.syncAgain = true;
      return Promise.resolve();
    }
    retryPendingStorage();
    Mem.retryBackupOnly(state);
    noteBackup();
    state.busy = true;
    paintSync();

    // Сначала проверяем версию, dbId и epoch сервера — не отправляем outbox в чужую/устаревшую БД
    var checkInfo = (state.info.version !== NEED_SERVER || !state.info.dbId)
      ? api('/api/info').then(function (i) { state.info = i; })
      : Promise.resolve();

    return checkInfo.then(function () {
      if (state.info.version && state.info.version !== NEED_SERVER) {
        state.online = true;
        return;
      }
      var infoDbChanged = Boolean(state.dbId && state.info.dbId && state.info.dbId !== state.dbId);
      var infoEpochChanged = epochChanged(state.info.epoch);
      if (infoDbChanged || infoEpochChanged) {
        var hadOutbox = state.outbox.length > 0;
        return resetAndFullPull(state.info.dbId, state.info.epoch).then(function () {
          if (hadOutbox) toast('База на сервере обновилась. Неотправленные правки отложены для сверки в Настройках.');
        });
      }

      // Очистка сиротских ID, которых больше нет в state.recs
      var cleanOutbox = state.outbox.filter(function (id) { return Boolean(state.recs[id]); });
      if (cleanOutbox.length !== state.outbox.length) {
        state.outbox = cleanOutbox;
        persist();
      }
      _refreshBorrowed();
      var sending = state.outbox.slice();
      var sanitizedTried = {}, mergedCnt = 0;

      var isRecordRejectErr = function (err) {
        return Boolean(err && (err.status === 400 || err.status === 413 || err.status === 422));
      };
      var rememberConflicts = function (res, sentRecs) {
        return _addSyncConflicts(res.saved, res, sentRecs).then(function (added) {
          if (added) mergedCnt++;
          return res;
        });
      };

      var pushIds = function (ids) {
        if (!ids.length) return Promise.resolve({ saved: 0, rejected: 0 });
        var recsToSend = ids.map(function (id) { return state.recs[id]; }).filter(Boolean);
        if (!recsToSend.length) return Promise.resolve({ saved: 0, rejected: 0 });
        var sentStamp = new Map(), sentOpId = new Map(), sentData = new Map(), sentRecs = new Map();
        recsToSend.forEach(function (r) {
          sentStamp.set(r.id, r.updatedAt);
          sentOpId.set(r.id, r.opId || '');
          sentRecs.set(r.id, r);
          delete unsent[r.id];
          var snap = _savedSnapFor(r);
          if (r.kind !== 'kepler_day') sentData.set(r.id, snap ? snap.json : JSON.stringify(r.data));
        });
        var sameOpSent = function (id) {
          var mine = state.recs[id];
          return sentStamp.has(id) && mine &&
            sentStamp.get(id) === mine.updatedAt &&
            sentOpId.get(id) === (mine.opId || '');
        };
        var mutatedInPlace = function (id) {
          if (!sameOpSent(id) || !sentData.has(id)) return false;
          var mine = state.recs[id];
          return Boolean(mine && !mine.deleted && JSON.stringify(mine.data) !== sentData.get(id));
        };
        var stillSent = function (id) {
          return sameOpSent(id) && !mutatedInPlace(id);
        };
        return api('/api/push', _pushBody(recsToSend), 60000).then(function (res) {
          return rememberConflicts(res, sentRecs);
        }).then(function (res) {
          var savedList = Array.isArray(res.saved) ? res.saved : [];
          var confirmed = new Set(savedList.map(function (s) { return s.id; }).filter(stillSent));
          if (_addMergeNotes(savedList)) mergedCnt++;
          savedList.forEach(function (s) {
            var mine = state.recs[s.id], sent = sentStamp.has(s.id);
            if (sent && mutatedInPlace(s.id)) {
              // Запись правили на месте (например, samples просева), пока прошлый opId был в пути или переотправлялся:
              // не подтверждаем новые данные молча, а переводим запись на свежий opId от принятого сервером снимка.
              var prevSnap = sentData.get(s.id);
              if (((s.deleteStatus || s.replayed || s.conflict) && s.record) || s.data || s.deleted) {
                if (prevSnap) mine.base = JSON.parse(prevSnap);
                if (s.record && typeof s.record.rev === 'number') mine.rev = s.record.rev;
                else if (typeof s.rev === 'number') mine.rev = s.rev;
              } else {
                mine.rev = s.rev;
                delete mine.base;
              }
              ['seenRev', 'orig', 'sent', 'deleteOpId'].forEach(function (k) { delete mine[k]; });
              mine.updatedAt = _stampFor(mine.id);
              mine.opId = newOpId();
              _markSaved(mine);
              _captureSavedSnap(mine);
              state.syncAgain = true;
              return;
            }
            if (!mine || (sent ? !confirmed.has(s.id) : state.outbox.indexOf(s.id) >= 0)) return;
            delete savedSnaps[s.id];
            if ((s.deleteStatus || s.replayed || s.conflict) && s.record) {
              var startedSnap = sentData.get(s.id);
              if (startedSnap) mine.base = JSON.parse(startedSnap);
              ['seenRev', 'orig', 'sent', 'opId', 'deleteOpId'].forEach(function (k) { delete mine[k]; });
              if (!(mine.rev > s.record.rev)) {
                state.recs[s.id] = s.record;
                mergedCnt++;
              }
              return;
            }
            var started = sentData.get(s.id), before = s.id === 'settings' ? JSON.stringify(_buildSettings()) : '';
            mine.rev = s.rev;
            delete mine.base;
            ['seenRev', 'orig', 'sent', 'opId', 'deleteOpId'].forEach(function (k) { delete mine[k]; });
            if (mine.deleted || (!s.data && !s.deleted)) return;
            // Сервер объединил правку с чужой. На старый объект может смотреть открытая форма, поэтому показываем новый,
            // а у старого запоминаем отправленное: следующая правка из формы сравнится с ним и не откатит чужую.
            if (started) mine.base = JSON.parse(started);
            if (s.deleted) {
              delete state.recs[s.id];                                            // свели с другой записью за те же сутки
              mergedCnt++;
            }
            if (s.data) {
              state.recs[s.id] = { id: mine.id, kind: mine.kind, data: s.data, rev: s.rev, updatedAt: mine.updatedAt, author: mine.author, deleted: false };
              if (!before || before !== JSON.stringify(_buildSettings())) mergedCnt++; else bumpDataVer();
            }
          });
          state.outbox = state.outbox.filter(function (id) { return !confirmed.has(id); });
          _removePushErrorByIds(Array.from(confirmed));
          if (mergedCnt) bumpDataVer();
          if (res.dbId) state.dbId = res.dbId;
          if (res.epoch !== undefined && res.epoch !== null) state.epoch = String(res.epoch);
          persist();
          return { saved: recsToSend.length, rejected: 0 };
        }).catch(function (err) {
          if (err && err.status === 409) throw err;
          if (isRecordRejectErr(err)) {
            if (ids.length > 1) {
              var mid = Math.floor(ids.length / 2);
              return pushIds(ids.slice(0, mid)).then(function (r1) {
                return pushIds(ids.slice(mid)).then(function (r2) {
                  return { saved: r1.saved + r2.saved, rejected: r1.rejected + r2.rejected };
                });
              });
            }
            var badId = ids[0];
            if (!stillSent(badId)) return { saved: 0, rejected: 0 };
            var badRec = state.recs[badId];
            if (badRec && badRec.kind === 'kepler_day' && !sanitizedTried[badId] && T && typeof T.sanitizeKeplerDayData === 'function') {
              sanitizedTried[badId] = true;
              var cleanData = T.sanitizeKeplerDayData(badRec.data, null, true);
              if (cleanData) {
                badRec.data = cleanData;
                badRec.opId = newOpId();
                badRec.updatedAt = _stampFor(badRec.id);
                _captureSavedSnap(badRec);
                bumpDataVer();
                persist();
                return pushIds([badId]);
              }
            }
            if (badRec && badRec.kind === 'intake' && !sanitizedTried[badId] && T && typeof T.sanitizeIntakeMixerFields === 'function') {
              sanitizedTried[badId] = true;
              if (T.sanitizeIntakeMixerFields(badRec.data)) {
                badRec.opId = newOpId();
                badRec.updatedAt = _stampFor(badRec.id);
                _captureSavedSnap(badRec);
                bumpDataVer();
                persist();
                return pushIds([badId]);
              }
            }
            if (_recordPushError(badRec, err)) state.outbox = state.outbox.filter(function (id) { return id !== badId; });
            state.lastPushError = (err && err.message) || ('Ошибка (' + ((err && err.status) || '?') + ')');
            persist();
            return { saved: 0, rejected: 1 };
          }
          throw err;
        });
      };

      var pushAllChunks = function () {
        if (!sending.length) return Promise.resolve({ saved: 0, rejected: 0 });
        var chunks = [];
        for (var ci = 0; ci < sending.length; ci += 200) {
          chunks.push(sending.slice(ci, ci + 200));
        }
        return chunks.reduce(function (p, ch) {
          return p.then(function (acc) {
            return pushIds(ch).then(function (resC) {
              return { saved: acc.saved + resC.saved, rejected: acc.rejected + resC.rejected };
            });
          });
        }, Promise.resolve({ saved: 0, rejected: 0 }));
      };

      // Варианты записей из других вкладок: их отправляем первыми, сервер объединит их с нашими.
      var pushParked = function () {
        return Mem.listParked().filter(function (e) { return Mem.sameBase(e, state); }).reduce(function (p, e) {
          return p.then(function () { return api('/api/push', _pushBody([e.rec]), 60000); }).then(function (res) {
            return rememberConflicts(res, new Map([[e.rec.id, e.rec]]));
          }).then(function (res) {
            if (_addMergeNotes(res.saved)) mergedCnt++;
            (res.saved || []).forEach(function (s) {
              var mine = state.recs[s.id];
              if ((s.deleteStatus || s.replayed || s.conflict) && s.record && state.outbox.indexOf(s.id) < 0 && !(mine && mine.rev > s.record.rev)) {
                state.recs[s.id] = s.record;
                mergedCnt++;
              }
            });
            LS.remove(e.key);
          }, function (err) {
            if (!isRecordRejectErr(err)) throw err;
            if (_recordPushError(e.rec, err, e.id + '#' + e.rec.updatedAt)) LS.remove(e.key);
          });
        }, Promise.resolve());
      };

      var hasWrites = sending.length || Mem.listParked().length;
      var step = hasWrites ? pushParked().then(pushAllChunks).then(function (stats) {
        if (mergedCnt && onRemoteCallback) onRemoteCallback();
        if (stats.rejected > 0) {
          state.online = true;
          lastToastedErr = '';
          toast('Отклонено сервером записей: ' + stats.rejected + (stats.saved ? (' (остальные ' + stats.saved + ' сохранены)') : '') + '. Подробности в Настройках.');
          if (root.App && root.App.updateBadges) root.App.updateBadges(true);
          if (onRemoteCallback && stats.saved > 0) onRemoteCallback();
        } else if (stats.saved > 0 && !pushErrors().length) {
          state.lastPushError = '';
          lastToastedErr = '';
        }
      }).catch(function (err) {
        if (err && err.status === 409) {
          return api('/api/info').then(function (i) {
            state.info = i;
            if (i.dbId === state.dbId && String(i.epoch) === String(state.epoch)) {
              return pullSince(state.rev).then(function (res) {
                if ((!res.dbId || res.dbId === state.dbId) && (!res.epoch || String(res.epoch) === String(state.epoch)) &&
                    typeof res.rev === 'number' && res.rev < state.rev) return acceptRollback(res);
                return resetPushBase(res.dbId || i.dbId, res.epoch || i.epoch);
              });
            }
            return resetPushBase(i.dbId, i.epoch);
          }).then(function () { return { aborted: true }; });
        }
        function resetPushBase(dbId, epoch) {
          return resetAndFullPull(dbId, epoch).then(function () {
            toast('База на сервере обновилась. Неотправленные правки отложены для сверки в Настройках.');
          });
        }
        if (err && err.status === 426) {
          // Программу на компьютере фермы обновили: записи ждут в этом устройстве, пока страницу не обновят.
          return api('/api/info').then(function (i) {
            state.info = i;
            state.online = true;
            if (lastToastedErr !== err.message) { lastToastedErr = err.message; toast(err.message); }
            return { aborted: true };
          });
        }
        throw err;
      }) : Promise.resolve();

      return step.then(function (flag) {
        if (flag && flag.aborted) return;
        return pullSince(state.rev).then(function (res) {
          // Программу на компьютере обновили, а вкладка осталась прежней: до обновления страницы она больше ничего не отправит.
          if (res.version) state.info.version = res.version;
          if (res.version && res.version !== NEED_SERVER) {
            state.online = true;
            return;
          }
          var dbChanged = Boolean(res.dbId && state.dbId && res.dbId !== state.dbId);
          var revDropped = typeof res.rev === 'number' && res.rev < state.rev;
          if (dbChanged || epochChanged(res.epoch)) {
            return resetAndFullPull(res.dbId, res.epoch);
          }
          if (revDropped) return acceptRollback(res);
          applySyncResponse(res, false);
          return adoptPending().then(function (added) { if (added) state.syncAgain = true; });
        });
      });
    }).then(function () { state.serverError = 0; }).catch(function (err) {
      state.serverError = err && err.status >= 500 ? err.status : 0;
      if (err && err.code === 'local_conflict_storage') {
        state.online = true;
        state.lastPushError = err.message;
      } else if (err && err.status >= 400 && err.status < 500) {
        state.online = true;
        state.lastPushError = err.message || 'Ошибка проверки данных на сервере';
        if (!silent || lastToastedErr !== state.lastPushError) {
          lastToastedErr = state.lastPushError;
          toast(state.lastPushError);
        }
      } else {
        state.online = false;
      }
    }).then(function () {
      if (state.online && !state.lastPushError && !state.outbox.length && !pushErrors().length) lastToastedErr = '';
      state.busy = false;
      paintSync();
      if (state.syncAgain) {
        state.syncAgain = false;
        return sync(opts);
      }
    });
  }

  function sendBeaconNow() {
    if (!state.outbox.length || !navigator.sendBeacon) return;
    if (serverVersionMismatch() || epochChanged(state.info.epoch) ||
        (state.dbId && state.info.dbId && state.dbId !== state.info.dbId)) return;
    _refreshBorrowed();
    var records = state.outbox.map(function (id) { return state.recs[id]; }).filter(Boolean);
    if (!records.length) return;
    records.forEach(function (r) { delete unsent[r.id]; });
    try {
      navigator.sendBeacon('/api/push', new Blob([JSON.stringify(_pushBody(records))], { type: 'application/json' }));
    } catch (e) { /* игнорируем при уходе со страницы */ }
  }

  function _buildSettings() {
    var d = T.defaults(), r = state.recs.settings, s = (r && !r.deleted && r.data) || {};
    var out = Object.assign({}, d, s);
    out.p = Object.assign({}, d.p, s.p || {});
    out.normSets = Object.assign({}, d.normSets, s.normSets || {});
    out.forage = Object.assign({}, d.forage, s.forage || {});
    out.m = Object.assign({}, d.m, s.m || {});
    out.dm = Object.assign({}, d.dm, s.dm || {});
    out.w = Object.assign({}, d.w, s.w || {});
    out.feeds = Array.isArray(s.feeds) ? s.feeds.filter(function (f) { return f && f.name; }).map(function (f) {
      var crop = String(f.crop || 'Кукурузный силос');
      return {
        name: String(f.name),
        crop: crop,
        storage: String(f.storage || 'bunker'),
        rationDm: T.isNum(f.rationDm) ? f.rationDm : null,
        targetDmKg: T.isNum(f.targetDmKg) && f.targetDmKg > 0 ? Math.round(f.targetDmKg * 10) / 10 : null,
        harvestYear: (crop !== 'Готовый TMR' && T.isNum(f.harvestYear) && f.harvestYear >= 2000 && f.harvestYear <= 2100) ? Math.round(f.harvestYear) : null,
        minDm: T.isNum(f.minDm) ? f.minDm : null,
        maxDm: T.isNum(f.maxDm) ? f.maxDm : null,
        group: f.group ? String(f.group) : ''
      };
    }) : [];
    out.groupTypes = {};
    if (s.groupTypes && typeof s.groupTypes === 'object') {
      Object.keys(s.groupTypes).forEach(function (g) {
        var t = s.groupTypes[g] === 'dry' ? 'dry1' : s.groupTypes[g];
        if (T.GROUP_TYPE_LABEL[t]) out.groupTypes[String(g)] = t;
      });
    }
    out.mixerSpecs = {};
    if (s.mixerSpecs && typeof s.mixerSpecs === 'object') {
      Object.keys(s.mixerSpecs).forEach(function (m) {
        var raw = s.mixerSpecs[m];
        var v = (raw && typeof raw === 'object') ? raw.volumeM3 : raw;
        var mk = (raw && typeof raw === 'object') ? raw.maxKg : null;
        var entry = {};
        if (T.isNum(v) && v > 0 && v <= 200) entry.volumeM3 = Math.round(v * 10) / 10;
        if (T.isNum(mk) && mk > 0 && mk <= 100000) entry.maxKg = Math.round(mk);
        if (entry.volumeM3 || entry.maxKg) out.mixerSpecs[String(m)] = entry;
      });
    }
    out.mixerAliases = {};
    if (s.mixerAliases && typeof s.mixerAliases === 'object') {
      Object.keys(s.mixerAliases).forEach(function (k) {
        if (T.mixerKey(k) && s.mixerAliases[k]) out.mixerAliases[T.mixerKey(k)] = String(s.mixerAliases[k]);
      });
    }
    out.keplerGroups = {};
    if (s.keplerGroups && typeof s.keplerGroups === 'object') {
      Object.keys(s.keplerGroups).forEach(function (id) {
        var m = s.keplerGroups[id];
        var k = String(id || '').trim();
        if (!k || !m || typeof m !== 'object') return;
        out.keplerGroups[k] = {
          name: String(m.name || ''),
          localGroup: String(m.localGroup || '').trim(),
          enabled: m.enabled !== false
        };
      });
    }
    out.feedingSchedule = {};
    if (s.feedingSchedule && typeof s.feedingSchedule === 'object') {
      Object.keys(s.feedingSchedule).forEach(function (g) {
        var arr = s.feedingSchedule[g];
        if (!Array.isArray(arr)) return;
        var cleanT = arr.map(String).filter(function (x) { return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(x); }).slice(0, 4);
        if (cleanT.length) out.feedingSchedule[String(g)] = cleanT;
      });
    }
    out.feedStages = {};
    if (s.feedStages && typeof s.feedStages === 'object') {
      Object.keys(s.feedStages).forEach(function (f) {
        var arr = s.feedStages[f];
        if (!Array.isArray(arr)) return;
        var cleanS = arr.map(String).filter(function (x) { return Boolean(T.GROUP_TYPE_LABEL[x]); }).slice(0, 20);
        if (cleanS.length) out.feedStages[String(f)] = cleanS;
      });
    }
    out.shiftMap = {};
    if (s.shiftMap && typeof s.shiftMap === 'object') {
      Object.keys(s.shiftMap).forEach(function (d) {
        if (s.shiftMap[d]) out.shiftMap[String(d)] = String(s.shiftMap[d]);
      });
    }
    ['groups', 'mixers', 'opers', 'users'].forEach(function (k) { out[k] = (s[k] || []).map(String); });
    return out;
  }

  // Из каких настроек получен объект, который правит экран: сервер применит только то, что в нём изменили.
  var settingsOrigin = root.WeakMap ? new root.WeakMap() : null;
  function settings() {
    if (!memo.settingsJson) memo.settingsJson = JSON.stringify(_buildSettings());
    var st = JSON.parse(memo.settingsJson);
    if (settingsOrigin) settingsOrigin.set(st, memo.settingsJson);
    return st;
  }

  function _memoList(key, kind, fn) {
    if (!memo.lists) memo.lists = {};
    if (!memo.lists[key]) memo.lists[key] = { kind: kind, items: fn() };
    return memo.lists[key].items.slice();
  }

  function _settingsRec(st) {
    // Ключ уже существующей группы переносится при переименовании. При повторном
    // использовании освободившегося имени группа получает собственный ключ.
    var previous = _buildSettings(), keys = Object.create(null);
    (st.groups || []).forEach(function (name) {
      if (Object.prototype.hasOwnProperty.call(st.groupKeys || {}, name)) keys[name] = st.groupKeys[name];
      else if (previous.groups.indexOf(name) < 0 && state.recs.settings) {
        var bytes = new Uint8Array(16);
        root.crypto.getRandomValues(bytes);
        keys[name] = 'new:' + Array.prototype.join.call(bytes, '-');
      }
    });
    if (Object.keys(keys).length || st.groupKeys) st.groupKeys = keys;
    var rec = { id: 'settings', kind: 'settings', data: st }, prev = state.recs.settings, json = JSON.stringify(st);
    if (prev && state.outbox.indexOf('settings') >= 0) _copyBase(prev, rec);
    else rec.base = JSON.parse((settingsOrigin && settingsOrigin.get(st)) || memo.settingsJson || JSON.stringify(_buildSettings()));
    if (settingsOrigin) settingsOrigin.set(st, json);
    return rec;
  }
  function saveSettings(st) { save(_settingsRec(st)); }
  // Порядок «от новых к старым» для дат и отметок времени: сравнение строк втрое быстрее localeCompare.
  function newer(a, b) { a = String(a || ''); b = String(b || ''); return a < b ? 1 : (a > b ? -1 : 0); }
  function list(kind) {
    return _memoList('raw:' + kind, kind, function () {
      if (!memo.byKind) {
        memo.byKind = {};
        Object.keys(state.recs).forEach(function (k) {
          var r = state.recs[k];
          if (!r.deleted) (memo.byKind[r.kind] = memo.byKind[r.kind] || []).push(r);
        });
      }
      return memo.byKind[kind] || [];
    });
  }
  function sessions() {
    return _memoList('sessions', 'session', function () {
      return list('session').sort(function (a, b) {
        return newer(a.data.date, b.data.date) || newer(a.data.createdAt, b.data.createdAt);
      });
    });
  }
  function intakes() {
    return _memoList('intakes', 'intake', function () {
      return list('intake').sort(function (a, b) {
        return newer(a.data.date, b.data.date) || (a.data.group || '').localeCompare(b.data.group || '');
      });
    });
  }
  function manures() {
    return _memoList('manures', 'manure', function () {
      return list('manure').sort(function (a, b) {
        return newer(a.data.date, b.data.date) || (a.data.group || '').localeCompare(b.data.group || '');
      });
    });
  }
  function walks() {
    return _memoList('walks', 'walk', function () {
      return list('walk').sort(function (a, b) {
        return newer(a.data.date, b.data.date) || (a.data.group || '').localeCompare(b.data.group || '') ||
          newer(a.updatedAt, b.updatedAt);
      });
    });
  }
  function dms() {
    return _memoList('dms', 'dm', function () {
      return list('dm').sort(function (a, b) {
        return newer(a.data.date, b.data.date) || (a.data.feed || '').localeCompare(b.data.feed || '') ||
          newer(a.updatedAt, b.updatedAt);
      });
    });
  }
  function events() {
    return _memoList('events', 'event', function () {
      return list('event').sort(function (a, b) {
        return newer(a.data.date, b.data.date) || newer(a.updatedAt, b.updatedAt);
      });
    });
  }
  function keplerDays() {
    return _memoList('keplerDays', 'kepler_day', function () {
      return list('kepler_day').sort(function (a, b) {
        return newer(a.data.date, b.data.date);
      });
    });
  }
  // График смен: одна запись на сутки, crew = {миксер: механизатор}.
  function shifts() {
    return _memoList('shifts', 'shift', function () {
      return list('shift').sort(function (a, b) { return newer(a.data.date, b.data.date); });
    });
  }
  function shiftCrew() {
    if (!memo.shiftCrew) memo.shiftCrew = T.shiftCrewMap(shifts(), settings());
    return memo.shiftCrew;
  }
  function shiftOper(date, mixer) { return T.shiftOperFor(shiftCrew(), date, mixer); }
  // items: [{date, mixer, oper}]; пустой oper снимает назначение. Возвращает число изменённых смен.
  function setShifts(items) {
    var byDate = {}, dirty = {}, changed = 0, st = settings();
    (items || []).forEach(function (it) {
      if (!it || !it.date || !it.mixer) return;
      if (!byDate[it.date]) {
        var ex = state.recs['shift_' + it.date];
        byDate[it.date] = Object.assign({}, (ex && !ex.deleted && ex.data && ex.data.crew) || {});
      }
      var crew = byDate[it.date], mk = T.mixerKey(it.mixer), op = String(it.oper || '').trim(), prev = '';
      Object.keys(crew).forEach(function (k) {
        if (T.mixerKey(T.localMixer(k, st)) === mk) { prev = crew[k]; delete crew[k]; }
      });
      if (op) crew[String(it.mixer).trim()] = op;
      if (prev !== op) { changed++; dirty[it.date] = true; }
    });
    var batch = [];
    Object.keys(byDate).forEach(function (d) {
      if (!dirty[d]) return;
      batch.push({ id: 'shift_' + d, kind: 'shift', data: { date: d, crew: byDate[d] } });
    });
    if (batch.length) saveBatch(batch);
    return changed;
  }
  function findFeed(name) {
    if (!name) return null;
    var fs = settings().feeds;
    for (var i = 0; i < fs.length; i++) if (fs[i].name === name) return fs[i];
    return null;
  }
  function upsertFeed(feedObj) {
    if (!feedObj || !feedObj.name) return;
    var st = settings(), name = String(feedObj.name).trim();
    if (!name) return;
    var idx = -1;
    for (var i = 0; i < st.feeds.length; i++) if (st.feeds[i].name === name) { idx = i; break; }
    var crop = String(feedObj.crop || 'Кукурузный силос');
    var noStorage = crop === 'Готовый TMR' || crop === 'Дроблёная солома';
    var prevYear = idx >= 0 ? st.feeds[idx].harvestYear : null;
    var yr = crop === 'Готовый TMR'
      ? null
      : (feedObj.harvestYear === undefined ? prevYear : (T.isNum(feedObj.harvestYear) && feedObj.harvestYear >= 2000 && feedObj.harvestYear <= 2100 ? Math.round(feedObj.harvestYear) : null));
    var clean = {
      name: name,
      crop: crop,
      storage: noStorage ? '' : String(feedObj.storage || 'bunker'),
      rationDm: T.isNum(feedObj.rationDm) ? feedObj.rationDm : null,
      targetDmKg: T.isNum(feedObj.targetDmKg) && feedObj.targetDmKg > 0 ? Math.round(feedObj.targetDmKg * 10) / 10 : null,
      harvestYear: yr,
      minDm: T.isNum(feedObj.minDm) ? feedObj.minDm : null,
      maxDm: T.isNum(feedObj.maxDm) ? feedObj.maxDm : null,
      group: feedObj.group ? String(feedObj.group) : ''
    };
    if (idx >= 0) st.feeds[idx] = Object.assign({}, st.feeds[idx], clean);
    else st.feeds.push(clean);
    saveSettings(st);
  }
  function updateFeedRationDm(feedName, newDm, crop, storage, group, batchKg, prevRationDm) {
    if (!feedName || !T.isNum(newDm)) return;
    var st = settings(), rounded = Math.round(newDm * 10) / 10;
    var existing = null;
    for (var i = 0; i < st.feeds.length; i++) if (st.feeds[i].name === feedName) { existing = st.feeds[i]; break; }
    var baseDm = T.isNum(prevRationDm) && prevRationDm > 0 ? prevRationDm : (existing && T.isNum(existing.rationDm) ? existing.rationDm : null);
    var autoTarget = (!existing || !T.isNum(existing.targetDmKg)) && T.isNum(batchKg) && batchKg > 0 && baseDm
      ? Math.round(batchKg * baseDm / 100 * 10) / 10 : null;
    if (existing) {
      if (!T.isNum(existing.targetDmKg) && autoTarget) existing.targetDmKg = autoTarget;
      existing.rationDm = rounded;
      if (crop) existing.crop = crop;
      if (existing.crop === 'Готовый TMR' || existing.crop === 'Дроблёная солома') existing.storage = '';
      else if (storage) existing.storage = storage;
      if (existing.crop === 'Готовый TMR') existing.harvestYear = null;
      if (group !== undefined) existing.group = group || '';
    } else {
      var noStorage = crop === 'Готовый TMR' || crop === 'Дроблёная солома';
      st.feeds.push({
        name: String(feedName),
        crop: String(crop || 'Кукурузный силос'),
        storage: noStorage ? '' : String(storage || 'bunker'),
        rationDm: rounded,
        targetDmKg: autoTarget,
        harvestYear: null,
        minDm: null,
        maxDm: null,
        group: group ? String(group) : ''
      });
    }
    saveSettings(st);
  }
  function tmrDmGroup(d) {
    if (!d) return '';
    if (d.group) return d.group;
    var cfg = findFeed(d.feed);
    if (cfg && cfg.group) return cfg.group;
    var f = String(d.feed || '');
    var m = f.match(/^TMR\s*[·—-]\s*(.+)$/);
    return m ? m[1].trim() : '';
  }

  // Последний известный СВ готового TMR для группы: сначала из «СВ кормов», иначе из поля «СВ» просева TMR.
  // Предпочитает замеры не позже указанной даты; если таких нет — самый свежий замер.
  function latestTmrDm(group, date) {
    if (!group) return null;
    var st = settings(), targetD = date ? T.dayNum(date) : NaN;
    var best = null;
    function consider(dmVal, candDate, source, prio, updated) {
      if (!T.isNum(dmVal) || dmVal < 15 || dmVal > 90) return;
      var day = T.dayNum(candDate);
      if (!T.isNum(day)) return;
      var onOrBefore = T.isNum(targetD) ? (day <= targetD ? 1 : 0) : 1;
      var uStr = String(updated || '');
      if (!best || onOrBefore > best.onOrBefore ||
          (onOrBefore === best.onOrBefore &&
            (day > best.day ||
             (day === best.day && (prio > best.prio || (prio === best.prio && uStr.localeCompare(best.updated) > 0)))))) {
        best = { dm: Math.round(dmVal * 10) / 10, date: candDate, source: source,
                 day: day, onOrBefore: onOrBefore, prio: prio, updated: uStr };
      }
    }
    dms().forEach(function (r) {
      var d = r.data || {};
      if (d.crop !== 'Готовый TMR' || tmrDmGroup(d) !== group) return;
      var c = T.dmCalc(d, st, findFeed(d.feed));
      if (c.valid) consider(c.dm, d.date, 'СВ кормов', 2, r.updatedAt || '');
    });
    sessions().forEach(function (r) {
      var d = r.data || {};
      if (d.kind === 'TMR' && d.group === group && T.isNum(d.dm)) {
        consider(d.dm, d.date, 'Просев', 1, r.updatedAt || d.createdAt || '');
      }
    });
    return best ? { dm: best.dm, date: best.date, source: best.source } : null;
  }

  // Корма/ямы из реестра «СВ кормов», истории замеров СВ и прошлых просевов для выбранного вида просева.
  function feedsForKind(kind) {
    if (!kind || kind === 'TMR') return [];
    var crops = T.cropsForKind(kind), st = settings(), out = [];
    var pushName = function (n) { if (n && out.indexOf(n) < 0) out.push(n); };
    st.feeds.forEach(function (f) { if (f && f.name && crops.indexOf(f.crop) >= 0) pushName(f.name); });
    dms().forEach(function (r) { var d = r.data || {}; if (d.feed && crops.indexOf(d.crop) >= 0) pushName(d.feed); });
    sessions().forEach(function (r) { var d = r.data || {}; if (d.kind === kind && d.group) pushName(d.group); });
    st.feeds.forEach(function (f) { if (f && f.name && f.crop === 'Другой корм') pushName(f.name); });
    return out;
  }

  // Последнее известное СВ ямы/партии корма (из «СВ кормов» или настроек ямы).
  function latestFeedDm(feedName, date) {
    if (!feedName) return null;
    var st = settings(), cfg = findFeed(feedName), targetD = date ? T.dayNum(date) : NaN;
    var best = null;
    dms().forEach(function (r) {
      var d = r.data || {};
      if (d.feed !== feedName || d.crop === 'Готовый TMR') return;
      var c = T.dmCalc(d, st, cfg);
      if (!c.valid) return;
      var day = T.dayNum(d.date);
      if (!T.isNum(day)) return;
      var onOrBefore = T.isNum(targetD) ? (day <= targetD ? 1 : 0) : 1;
      var uStr = String(r.updatedAt || '');
      if (!best || onOrBefore > best.onOrBefore ||
          (onOrBefore === best.onOrBefore && (day > best.day || (day === best.day && uStr.localeCompare(best.updated) > 0)))) {
        best = { dm: Math.round(c.dm * 10) / 10, date: d.date, rationDm: c.rationDm, crop: c.crop, storage: c.storage,
                 day: day, onOrBefore: onOrBefore, updated: uStr };
      }
    });
    var yr = cfg && T.isNum(cfg.harvestYear) ? cfg.harvestYear : null;
    if (best) {
      return { dm: best.dm, date: best.date, rationDm: best.rationDm, crop: best.crop, storage: best.storage, harvestYear: yr, hasMeas: true };
    }
    if (cfg && cfg.crop !== 'Готовый TMR') {
      return { dm: null, date: '', rationDm: T.isNum(cfg.rationDm) ? cfg.rationDm : null, crop: cfg.crop, storage: cfg.storage || '', harvestYear: yr, hasMeas: false };
    }
    return null;
  }

  // Последний просев конкретной ямы/партии (для отображения в карточке на экране «СВ кормов»).
  function latestFeedSift(feedName, crop) {
    if (!feedName) return null;
    var st = settings(), wantKind = crop ? T.kindForCrop(crop) : null, fallback = null;
    var listS = sessions();
    for (var i = 0; i < listS.length; i++) {
      var r = listS[i], d = r.data || {};
      if (!d.kind || d.kind === 'TMR' || d.group !== feedName) continue;
      var c = T.sessionCalc(d, st);
      if (!c.n) continue;
      var hit = { id: r.id, date: d.date, kind: d.kind, calc: c };
      if (!wantKind || d.kind === wantKind) return hit;
      if (!fallback) fallback = hit;
    }
    return fallback;
  }

  function dmForTmr(date, group) {
    if (!date || !group) return null;
    var st = settings(), targetD = T.dayNum(date);
    if (!T.isNum(targetD)) return null;
    var best = null, bestDiff = 999;
    dms().forEach(function (r) {
      var d = r.data || {};
      if (d.crop !== 'Готовый TMR' || tmrDmGroup(d) !== group) return;
      var c = T.dmCalc(d, st, findFeed(d.feed));
      if (!c.valid) return;
      var diff = targetD - T.dayNum(d.date);
      if (diff >= 0 && diff <= 2 && diff < bestDiff) {
        bestDiff = diff;
        best = Math.round(c.dm * 10) / 10;
      }
    });
    return best;
  }
  function allData() {
    if (!memo.allData) {
      memo.allData = {
        sessions: list('session').map(function (r) { return r.data; }),
        intakes: list('intake').map(function (r) { return r.data; }),
        walks: list('walk').map(function (r) { return r.data; }),
        manures: list('manure').map(function (r) { return r.data; }),
        dms: list('dm').map(function (r) { return r.data; }),
        events: list('event').map(function (r) { return Object.assign({ id: r.id }, r.data || {}); }),
        keplerDays: list('kepler_day').map(function (r) { return r.data; }),
        shifts: list('shift').map(function (r) { return r.data; })
      };
    }
    return memo.allData;
  }
  function walkAfter(date, group, maxDays) {
    if (!date || !group) return null;
    var st = settings(), targetD = T.dayNum(date), lim = T.isNum(maxDays) ? maxDays : 2;
    if (!T.isNum(targetD)) return null;
    var hits = walks().filter(function (r) {
      if (r.data.group !== group || !r.data.date) return false;
      var diff = T.dayNum(r.data.date) - targetD;
      if (diff < 0 || diff > lim) return false;
      return T.walkCalc(r.data, st).valid;
    });
    if (!hits.length) return null;
    var r = hits[0];
    return { rec: r, calc: T.walkCalc(r.data, st) };
  }
  function getRec(id) {
    return state.recs[id] && !state.recs[id].deleted ? state.recs[id] : (state.draft && state.draft.id === id ? state.draft : null);
  }
  function intakeAllCalc() {
    if (!memo.intakeAll) {
      var st = settings();
      var all = T.intakeAll(list('intake').map(function (r) { return r.data; }), st);
      if (root.DairyPlan) list('intake').forEach(function (r, i) { root.DairyPlan.apply(all[i], r.data, r, true); });
      var byDG = {};
      all.forEach(function (c) {
        if (c && c.row && c.row.date && c.row.group) byDG[c.row.date + '|' + c.row.group] = c;
      });
      memo.intakeAll = all;
      memo.intakeById = {};
      list('intake').forEach(function (r, i) { memo.intakeById[r.id] = all[i]; });
      memo.intakeByDG = byDG;
    }
    return memo.intakeAll;
  }
  // Расчёт записи потребления вместе со средними по соседним дням.
  function intakeCalcOf(rec, today) {
    if (today) {
      intakeFixed(today);
      return memo['intakeFixedById|' + today][rec.id];
    }
    intakeAllCalc();
    return memo.intakeById[rec.id];
  }
  function useDairyPlanDates(dates) {
    var first = '', last = '';
    dates.forEach(function (date) {
      if (!date) return;
      if (!first || date < first) first = date;
      if (!last || date > last) last = date;
    });
    root.DairyPlan.use(first, last);
  }
  // Диагностика нужна и экрану, и счётчику в меню — считается один раз на каждую версию данных.
  function diagnose(days, today) {
    var key = 'diag|' + days + '|' + today;
    if (!memo[key]) memo[key] = T.diagnoseFarm(allData(), settings(), { days: days, today: today });
    return memo[key];
  }
  // Потребление с весом раздачи, как в «Диагностике»: по расчёту на запись, порядок как у intakeAllCalc.
  function intakeFixed(today) {
    var key = 'intakeFixed|' + today, d = allData();
    if (!memo[key]) {
      var st = settings();
      var calcs = T.intakeFixed(d.intakes, d.keplerDays, st, d.events, today);
      var byId = {};
      list('intake').forEach(function (r, i) {
        var c = calcs[i];
        byId[r.id] = c;
        if (c && root.DairyPlan) root.DairyPlan.apply(c, r.data, r, true);
      });
      memo['intakeFixedById|' + today] = byId;
      memo[key] = calcs;
    }
    return memo[key];
  }
  function intakeFor(date, group) {
    if (!date || !group) return null;
    intakeAllCalc();
    return (memo.intakeByDG && memo.intakeByDG[date + '|' + group]) || null;
  }
  function ensureInList(key, value, extra) {
    if (!value) return;
    var st = settings(), val = String(value).trim();
    if (!val) return;
    var changed = false;
    if (st[key].indexOf(val) < 0) { st[key].push(val); changed = true; }
    if (key === 'groups' && (extra || !st.groupTypes[val])) {
      var gt = extra === 'dry' ? 'dry1' : extra;
      st.groupTypes[val] = (gt && T.GROUP_TYPE_LABEL[gt]) ? gt : T.groupTypeFor(val, st);
      changed = true;
    }
    if (key === 'mixers' && st.mixerAliases[T.mixerKey(val)]) { delete st.mixerAliases[T.mixerKey(val)]; changed = true; }
    if (key === 'mixers' && extra) {
      var vol = (typeof extra === 'object') ? extra.volumeM3 : extra;
      var maxKg = (typeof extra === 'object') ? extra.maxKg : null;
      var mEntry = {};
      if (T.isNum(vol) && vol > 0 && vol <= 200) mEntry.volumeM3 = Math.round(vol * 10) / 10;
      if (T.isNum(maxKg) && maxKg > 0 && maxKg <= 100000) mEntry.maxKg = Math.round(maxKg);
      if (mEntry.volumeM3 || mEntry.maxKg) {
        st.mixerSpecs[val] = mEntry;
        changed = true;
      }
    }
    if (changed) saveSettings(st);
  }
  function setGroupType(group, type) {
    if (!group) return;
    var st = settings();
    var norm = type === 'dry' ? 'dry1' : type;
    if (!T.GROUP_TYPE_LABEL[norm]) return;
    st.groupTypes[String(group)] = norm;
    saveSettings(st);
  }
  function setMixerSpec(mixer, patch) {
    if (!mixer || !patch || typeof patch !== 'object') return;
    var st = settings(), key = String(mixer);
    var cur = st.mixerSpecs[key] ? Object.assign({}, st.mixerSpecs[key]) : {};
    if (Object.prototype.hasOwnProperty.call(patch, 'volumeM3')) {
      var vol = patch.volumeM3;
      if (vol === null || vol === undefined || vol === '') delete cur.volumeM3;
      else if (T.isNum(vol) && vol > 0 && vol <= 200) cur.volumeM3 = Math.round(vol * 10) / 10;
      else return;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'maxKg')) {
      var mk = patch.maxKg;
      if (mk === null || mk === undefined || mk === '') delete cur.maxKg;
      else if (T.isNum(mk) && mk > 0 && mk <= 100000) cur.maxKg = Math.round(mk);
      else return;
    }
    if (cur.volumeM3 || cur.maxKg) st.mixerSpecs[key] = cur;
    else delete st.mixerSpecs[key];
    saveSettings(st);
  }
  function setMixerVolume(mixer, vol) {
    setMixerSpec(mixer, { volumeM3: vol });
  }
  function syncKeplerMixers(keplerMixers) {
    if (!Array.isArray(keplerMixers) || !keplerMixers.length) return { added: 0, updated: 0 };
    var st = settings(), added = 0, updated = 0, changed = false;
    keplerMixers.forEach(function (km) {
      if (!km || km.archived) return;
      var name = T.localMixer(km.name, st);
      if (!name) return;
      if (st.mixers.indexOf(name) < 0) {
        st.mixers.push(name);
        added++;
        changed = true;
      }
      var payload = km.payload;
      if (T.isNum(payload) && payload > 0 && payload <= 100000) {
        var cur = st.mixerSpecs[name] ? Object.assign({}, st.mixerSpecs[name]) : {};
        if (!T.isNum(cur.maxKg) || cur.maxKg <= 0) {
          cur.maxKg = Math.round(payload);
          st.mixerSpecs[name] = cur;
          updated++;
          changed = true;
        }
      }
    });
    if (changed) saveSettings(st);
    return { added: added, updated: updated };
  }
  function _cloneRec(r, asIs) {
    return {
      id: r.id,
      kind: r.kind,
      data: JSON.parse(JSON.stringify(r.data || {})),
      deleted: !!r.deleted,
      updatedAt: asIs ? (r.updatedAt || '') : new Date().toISOString(),
      author: (asIs && r.author) || state.user || r.author || ''
    };
  }
  function renameGroup(oldName, newName, newType) {
    var oldN = String(oldName || '').trim(), newN = String(newName || '').trim();
    if (!oldN || !newN) return { ok: false, error: 'Введите название группы' };
    var st = settings(), idx = st.groups.indexOf(oldN);
    if (idx < 0) return { ok: false, error: 'Группа не найдена' };
    if (st.groups.some(function (n, i) { return i !== idx && n.trim().toLowerCase() === newN.toLowerCase(); })) {
      return { ok: false, error: 'Группа «' + newN + '» уже есть в списке' };
    }
    var normT = newType ? (newType === 'dry' ? 'dry1' : newType) : T.groupTypeFor(oldN, st);
    if (!T.GROUP_TYPE_LABEL[normT]) normT = T.groupTypeFor(oldN, st);
    st.groups[idx] = newN;
    if (st.groupTypes[oldN]) delete st.groupTypes[oldN];
    st.groupTypes[newN] = normT;
    var changed = [];
    if (newN !== oldN) {
      var keys = Object.assign(Object.create(null), st.groupKeys || {});
      keys[newN] = keys[oldN] || 'legacy:' + oldN;
      delete keys[oldN];
      st.groupKeys = keys;
      Object.keys(st.keplerGroups).forEach(function (kid) {
        if (st.keplerGroups[kid] && st.keplerGroups[kid].localGroup === oldN) {
          st.keplerGroups[kid].localGroup = newN;
        }
      });
      var oldTmr = 'TMR · ' + oldN, newTmr = 'TMR · ' + newN;
      var hasNewTmrFeed = st.feeds.some(function (f) { return f && f.name === newTmr; });
      st.feeds.forEach(function (f) {
        if (!f || f.crop !== 'Готовый TMR') return;
        if (f.group === oldN || f.name === oldTmr) {
          f.group = newN;
          if (!hasNewTmrFeed && (f.name === oldTmr || !f.name)) f.name = newTmr;
        }
      });
      list('session').forEach(function (r) {
        var d = r.data || {};
        if ((d.kind || 'TMR') === 'TMR' && d.group === oldN) {
          var c = _cloneRec(r);
          c.data.group = newN;
          changed.push(c);
        }
      });
      ['intake', 'walk', 'manure'].forEach(function (kind) {
        list(kind).forEach(function (r) {
          if ((r.data || {}).group === oldN) {
            var c = _cloneRec(r);
            c.data.group = newN;
            changed.push(c);
          }
        });
      });
      if (st.feedingSchedule && Object.prototype.hasOwnProperty.call(st.feedingSchedule, oldN)) {
        if (!st.feedingSchedule[newN]) st.feedingSchedule[newN] = st.feedingSchedule[oldN];
        delete st.feedingSchedule[oldN];
      }
      list('event').forEach(function (r) {
        var d = r.data || {};
        if (Array.isArray(d.groups) && d.groups.indexOf(oldN) >= 0) {
          var c = _cloneRec(r);
          var outG = [];
          c.data.groups.forEach(function (gItem) {
            var nextG = gItem === oldN ? newN : gItem;
            if (nextG && outG.indexOf(nextG) < 0) outG.push(nextG);
          });
          c.data.groups = outG;
          changed.push(c);
        }
      });
      list('dm').forEach(function (r) {
        var d = r.data || {};
        if (d.crop === 'Готовый TMR' && (d.group === oldN || d.feed === oldTmr)) {
          var c = _cloneRec(r);
          c.data.group = newN;
          c.data.feed = newTmr;
          changed.push(c);
        }
      });
      if (state.lastGroup === oldN) {
        state.lastGroup = newN;
        LS.set('tmr.lastGroup', newN);
      }
      var hg = LS.get('tmr.homeGroups', null);
      if (Array.isArray(hg) && hg.indexOf(oldN) >= 0) {
        LS.set('tmr.homeGroups', hg.map(function (x) { return x === oldN ? newN : x; }));
      }
    }
    changed.unshift(_settingsRec(st));
    saveBatch(changed);
    return { ok: true, moved: Math.max(0, changed.length - 1) };
  }
  function updateMixer(oldName, newName, volumeM3, maxKg) {
    var oldN = String(oldName || '').trim(), newN = String(newName || '').trim();
    if (!oldN || !newN) return { ok: false, error: 'Введите название миксера' };
    var st = settings(), idx = st.mixers.indexOf(oldN);
    if (idx < 0) return { ok: false, error: 'Миксер не найден' };
    if (newN !== oldN && st.mixers.indexOf(newN) >= 0) return { ok: false, error: 'Миксер «' + newN + '» уже есть в списке' };
    if (volumeM3 !== null && volumeM3 !== undefined && (!T.isNum(volumeM3) || volumeM3 <= 0 || volumeM3 > 200)) {
      return { ok: false, error: 'Объём миксера должен быть от 0,1 до 200 м³' };
    }
    if (maxKg !== null && maxKg !== undefined && (!T.isNum(maxKg) || maxKg <= 0 || maxKg > 100000)) {
      return { ok: false, error: 'Макс. загрузка должна быть от 1 до 100 000 кг' };
    }
    var prevSpec = st.mixerSpecs[oldN] ? Object.assign({}, st.mixerSpecs[oldN]) : {};
    st.mixers[idx] = newN;
    if (oldN !== newN && st.mixerSpecs[oldN]) delete st.mixerSpecs[oldN];
    var nextSpec = {};
    var nextVol = volumeM3 === undefined ? prevSpec.volumeM3 : volumeM3;
    var nextMax = maxKg === undefined ? prevSpec.maxKg : maxKg;
    if (T.isNum(nextVol) && nextVol > 0) nextSpec.volumeM3 = Math.round(nextVol * 10) / 10;
    if (T.isNum(nextMax) && nextMax > 0) nextSpec.maxKg = Math.round(nextMax);
    if (nextSpec.volumeM3 || nextSpec.maxKg) st.mixerSpecs[newN] = nextSpec;
    else delete st.mixerSpecs[newN];
    var changed = [], oldKey = T.mixerKey(oldN), newKey = T.mixerKey(newN);
    if (newN !== oldN) {
      // Kepler и дальше будет присылать прежнее название: запоминаем, чей это миксер.
      Object.keys(st.mixerAliases).forEach(function (k) { if (T.mixerKey(st.mixerAliases[k]) === oldKey) st.mixerAliases[k] = newN; });
      delete st.mixerAliases[newKey];
      if (newKey !== oldKey) st.mixerAliases[oldKey] = newN;
      ['session', 'intake', 'event'].forEach(function (k) {
        list(k).forEach(function (r) {
          var names = String((r.data || {}).mixer || '').split(',');
          if (!names.some(function (x) { return T.mixerKey(x) === oldKey; })) return;
          var c = _cloneRec(r);
          c.data.mixer = names.map(function (x) { return T.mixerKey(x) === oldKey ? newN : x.trim(); }).join(', ');
          changed.push(c);
        });
      });
      list('shift').forEach(function (r) {
        var was = Object.keys((r.data || {}).crew || {}).filter(function (k) { return T.mixerKey(k) === oldKey; })[0];
        if (was === undefined) return;
        var c = _cloneRec(r), oper = c.data.crew[was];
        delete c.data.crew[was];
        c.data.crew[newN] = oper;
        changed.push(c);
      });
    }
    changed.unshift(_settingsRec(st));
    saveBatch(changed);
    return { ok: true, moved: Math.max(0, changed.length - 1) };
  }
  function updateFeedAt(idx, patch) {
    var st = settings();
    if (idx < 0 || idx >= st.feeds.length) return { ok: false, error: 'Корм не найден' };
    var oldFeed = st.feeds[idx], p = patch || {};
    var crop = String(p.crop || oldFeed.crop || 'Кукурузный силос');
    var isTmr = crop === 'Готовый TMR';
    var noStorage = isTmr || crop === 'Дроблёная солома';
    var grp = isTmr ? String(p.group !== undefined ? p.group : (oldFeed.group || '')).trim() : '';
    var newName = isTmr ? (grp ? 'TMR · ' + grp : '') : String(p.name !== undefined ? p.name : oldFeed.name).trim();
    if (!newName) return { ok: false, error: isTmr ? 'Выберите группу коров' : 'Введите название корма / траншеи' };
    var dup = st.feeds.some(function (f, i) { return i !== idx && f && f.name === newName; });
    if (dup) return { ok: false, error: 'Корм «' + newName + '» уже есть в списке' };
    var rat = p.rationDm === null ? null : (T.isNum(p.rationDm) ? p.rationDm : null);
    var targetDmKg = null;
    if (T.isNum(p.targetDmKg) && p.targetDmKg > 0) targetDmKg = Math.round(p.targetDmKg * 10) / 10;
    else if (T.isNum(p.batchKg) && p.batchKg > 0 && T.isNum(rat) && rat > 0) targetDmKg = Math.round(p.batchKg * rat) / 100;
    var yr = isTmr ? null : (T.isNum(p.harvestYear) && p.harvestYear >= 2000 && p.harvestYear <= 2100 ? Math.round(p.harvestYear) : null);
    var clean = {
      name: newName,
      crop: crop,
      storage: noStorage ? '' : String(p.storage || oldFeed.storage || 'bunker'),
      rationDm: rat,
      targetDmKg: targetDmKg,
      harvestYear: yr,
      minDm: T.isNum(p.minDm) ? p.minDm : null,
      maxDm: T.isNum(p.maxDm) ? p.maxDm : null,
      group: grp
    };
    st.feeds[idx] = clean;
    var changed = [];
    var newKind = !isTmr ? T.kindForCrop(crop) : null;
    list('dm').forEach(function (r) {
      var d = r.data || {};
      if (d.feed === oldFeed.name) {
        var c = _cloneRec(r);
        c.data.feed = newName;
        c.data.crop = crop;
        c.data.storage = clean.storage;
        c.data.group = clean.group;
        changed.push(c);
      }
    });
    if (!isTmr) {
      list('session').forEach(function (r) {
        var d = r.data || {};
        if ((d.kind || 'TMR') !== 'TMR' && d.group === oldFeed.name) {
          var needUpd = (newName !== oldFeed.name) || (oldFeed.crop !== crop && newKind && d.kind !== newKind);
          if (needUpd) {
            var c = _cloneRec(r);
            c.data.group = newName;
            if (oldFeed.crop !== crop && newKind) c.data.kind = newKind;
            changed.push(c);
          }
        }
      });
      if (state.lastFeed === oldFeed.name) {
        state.lastFeed = newName;
        LS.set('tmr.lastFeed', newName);
      }
    }
    changed.unshift(_settingsRec(st));
    saveBatch(changed);
    return { ok: true, moved: Math.max(0, changed.length - 1), feed: clean };
  }
  function nextLoadNo(date, group, kind, excludeId) {
    var maxLoad = 0;
    list('session').forEach(function (r) {
      if (r.id === excludeId) return;
      var d = r.data || {};
      if (d.date === date && (d.group || '') === (group || '') && (d.kind || 'TMR') === (kind || 'TMR')) {
        var n = T.isNum(d.loadNo) && d.loadNo > 0 ? Math.round(d.loadNo) : 1;
        if (n > maxLoad) maxLoad = n;
      }
    });
    return maxLoad ? maxLoad + 1 : 1;
  }
  function hasLoadConflict(date, group, kind, loadNo, excludeId) {
    if (!date || !group) return false;
    var target = T.isNum(loadNo) && loadNo > 0 ? Math.round(loadNo) : 1;
    return list('session').some(function (r) {
      if (r.id === excludeId) return false;
      var d = r.data || {};
      var n = T.isNum(d.loadNo) && d.loadNo > 0 ? Math.round(d.loadNo) : 1;
      return d.date === date && d.group === group && (d.kind || 'TMR') === (kind || 'TMR') && n === target;
    });
  }

  function saveKeplerMapping(mappingObj, createMissingGroups) {
    var st = settings();
    var nextMap = {};
    var addedCount = 0;
    var mappedCount = 0;
    Object.keys(mappingObj || {}).forEach(function (id) {
      var k = String(id || '').trim();
      var entry = mappingObj[id];
      if (!k || !entry || typeof entry !== 'object') return;
      var kName = String(entry.name || '').trim();
      var enabled = entry.enabled !== false;
      var lg = String(entry.localGroup || '').trim();
      if (lg === '__self' || (createMissingGroups && enabled && !lg)) {
        lg = kName;
      }
      if (lg && lg !== '__self' && st.groups.indexOf(lg) < 0) {
        st.groups.push(lg);
        st.groupTypes[lg] = T.groupTypeFor(lg, st);
        addedCount++;
      }
      if (enabled && lg) mappedCount++;
      nextMap[k] = { name: kName, localGroup: lg, enabled: enabled };
    });
    st.keplerGroups = nextMap;
    saveSettings(st);
    return { addedGroups: addedCount, mappedCount: mappedCount };
  }

  root.Store = {
    ready: ready,
    putServerRec: putServerRec,
    restoreFromSnapshot: restoreFromSnapshot,
    resetTo: resetAndFullPull,
    revOf: function (id) { var r = state.recs[id]; return (r && typeof r.rev === 'number' && r.rev > 0) ? r.rev : undefined; },
    flushStorage: Mem.flush,
    NEED_SERVER: NEED_SERVER,
    serverVersionMismatch: serverVersionMismatch,
    checkServerVersion: checkServerVersion,
    compareVer: compareVer,
    dataVer: function () { return dataVer; },
    LS: LS,
    state: state,
    persist: persist,
    hasVolatilePending: hasVolatilePending,
    retryPendingStorage: retryPendingStorage,
    quarantine: quarantine,
    rollbackArchive: rollbackArchive,
    intakeDraft: intakeDraft,
    archiveIntakeDraft: archiveIntakeDraft,
    writeIntakeDraft: writeIntakeDraft,
    intakeBase: function () { return Mem.draftBase(state); },
    intakeBaseMatches: intakeBaseMatches,
    intakeDraftArchives: function () { return Mem.intakeDraftArchives(state); },
    formBase: function () { return Mem.draftBase(state); },
    formBaseMatches: intakeBaseMatches,
    formDraft: formDraft,
    archiveFormDraft: archiveFormDraft,
    writeFormDraft: writeFormDraft,
    formDraftArchives: formDraftArchives,
    discardQuarantine: discardQuarantine,
    applyQuarantine: applyQuarantine,
    quarantineConflicts: quarantineConflicts,
    quarantineEffect: quarantineEffect,
    syncConflicts: syncConflicts,
    dismissSyncConflict: dismissSyncConflict,
    resolveSyncConflict: resolveSyncConflict,
    prepareJsonImport: prepareJsonImport,
    executeJsonReplace: executeJsonReplace,
    newOpId: newOpId,
    recLabel: _recShortLabel,
    mergeNotes: mergeNotes,
    clearMergeNotes: clearMergeNotes,
    startEdit: startEdit,
    pushErrors: pushErrors,
    pushErrorConflicts: pushErrorConflicts,
    retryPushError: retryPushError,
    retryPushErrors: retryPushErrors,
    discardPushError: discardPushError,
    discardAllPushErrors: discardAllPushErrors,
    save: save,
    saveBatch: saveBatch,
    api: api,
    toast: toast,
    paintSync: paintSync,
    backupHint: backupHint,
    updateUserBadge: updateUserBadge,
    setOnRemote: setOnRemote,
    syncSoon: syncSoon,
    invalidateDairyPlan: function () { bumpDataVer('intake'); },
    sync: sync,
    sendBeaconNow: sendBeaconNow,
    settings: settings,
    saveSettings: saveSettings,
    list: list,
    sessions: sessions,
    intakes: intakes,
    walks: walks,
    manures: manures,
    dms: dms,
    events: events,
    keplerDays: keplerDays,
    shifts: shifts,
    shiftCrew: shiftCrew,
    shiftOper: shiftOper,
    setShifts: setShifts,
    findFeed: findFeed,
    upsertFeed: upsertFeed,
    updateFeedRationDm: updateFeedRationDm,
    dmForTmr: dmForTmr,
    latestTmrDm: latestTmrDm,
    feedsForKind: feedsForKind,
    latestFeedDm: latestFeedDm,
    latestFeedSift: latestFeedSift,
    allData: allData,
    walkAfter: walkAfter,
    getRec: getRec,
    intakeAllCalc: intakeAllCalc,
    intakeCalcOf: intakeCalcOf,
    useDairyPlanDates: useDairyPlanDates,
    diagnose: diagnose,
    intakeFixed: intakeFixed,
    intakeFor: intakeFor,
    ensureInList: ensureInList,
    setGroupType: setGroupType,
    setMixerSpec: setMixerSpec,
    setMixerVolume: setMixerVolume,
    syncKeplerMixers: syncKeplerMixers,
    renameGroup: renameGroup,
    updateMixer: updateMixer,
    updateFeedAt: updateFeedAt,
    saveKeplerMapping: saveKeplerMapping,
    nextLoadNo: nextLoadNo,
    hasLoadConflict: hasLoadConflict
  };
})(window);
