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

  var NEED_SERVER = '2.3.5';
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

  Mem.init(function () { return state; }, function (ok) {
    if (!ok && !state.storageError) {
      toast('Память браузера переполнена или закрыта — держите связь с компьютером фермы, пока записи не отправятся.');
    }
    state.storageError = !ok;
  });

  // Память браузера читается один раз при запуске; до этого показывать экраны и синхронизироваться рано.
  var ready = Mem.open().then(function (saved) {
    state.recs = saved.recs;
    state.outbox = saved.outbox;
    state.rev = saved.rev;
    state.dbId = saved.dbId;
    state.epoch = saved.epoch;
    bigQuarantine = saved.quarantine;
    bumpDataVer();
    persist();
  });

  // Правки, которые осталась должна серверу закрытая вкладка, отправляет любая открытая. Правки другой базы — в карантин.
  // Вызывается сразу после ответа сервера: в эту минуту точно известно, с какой базой работаем.
  function adoptPending() {
    var now = Date.now(), added = false, foreign = [];
    Mem.listPending().forEach(function (e) {
      if (!Mem.sameBase(e, state)) { foreign.push(e); return; }
      if (state.outbox.indexOf(e.id) >= 0 || !(now - Date.parse(e.rec.updatedAt) > 60000)) return;
      Mem.adopt(e);
      state.recs[e.id] = e.rec;
      state.outbox.push(e.id);
      added = true;
    });
    Mem.listParked().forEach(function (e) { if (!Mem.sameBase(e, state)) foreign.push(e); });
    if (added) { bumpDataVer(); persist(); }
    if (!foreign.length) return Promise.resolve(added);
    return _saveQuarantine(foreign.map(function (e) { return e.rec; }), foreign[0], state).then(function (ok) {
      if (!ok) return added;
      foreign.forEach(function (e) { LS.remove(e.key); });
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
  function _quarantineKey() { return 'tmr.outboxQuarantine'; }
  function quarantine() {
    var q = LS.get(_quarantineKey(), null) || bigQuarantine;
    return (q && Array.isArray(q.records) && q.records.length) ? q : null;
  }
  function discardQuarantine() {
    LS.remove(_quarantineKey());
    if (bigQuarantine) { bigQuarantine = null; Mem.putBigQuarantine(null); }
  }
  // Добавить записи в карантин. Обещание вернёт false, если их негде хранить: тогда из очереди их убирать нельзя.
  function _saveQuarantine(recs, from, to) {
    var prev = quarantine(), seen = {}, all = [];
    ((prev && prev.records) || []).concat(recs.map(_detach)).forEach(function (r) {
      if (!r || !r.id) return;
      var k = r.id + '@' + (r.updatedAt || '');          // разные версии одной записи хранятся обе
      if (!seen[k]) { seen[k] = true; all.push(r); }
    });
    all.sort(function (a, b) { return String(a.updatedAt || '') < String(b.updatedAt || '') ? -1 : 1; });
    var q = {
      fromDbId: from.dbId || '', fromEpoch: String(from.epoch || ''), toDbId: to.dbId || '', toEpoch: String(to.epoch || ''),
      at: new Date().toISOString(), records: all
    };
    var done = function () { if (bigQuarantine) { bigQuarantine = null; Mem.putBigQuarantine(null); } return true; };
    if (LS.set(_quarantineKey(), q)) return Promise.resolve(done());
    return Mem.putBigQuarantine(q).then(function (ok) {
      if (ok) { bigQuarantine = q; LS.remove(_quarantineKey()); return true; }
      Mem.freeCache();
      if (LS.set(_quarantineKey(), q)) return done();
      Mem.releasePending(recs.map(function (r) { return r.id; }));
      if (LS.set(_quarantineKey(), q)) return done();
      persist();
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
    var stored = saveBatch(Object.keys(last).map(function (id) {
      var r = last[id];
      return { id: r.id, kind: r.kind, data: r.data, deleted: r.deleted, author: r.author, base: r.base, sent: r.sent };
    }));
    if (stored) discardQuarantine();
    else Mem.flush().then(function (ok) { if (ok) discardQuarantine(); });
    return all.length;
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
    cur.push({
      id: id,
      kind: rec.kind,
      date: (rec.data && rec.data.date) || '',
      label: _recShortLabel(rec),
      error: msg,
      status: (err && err.status) || 0,
      at: new Date().toISOString(),
      record: _copyBase(rec, _cloneRec(rec))
    });
    return _savePushErrors(cur);
  }
  function _requeuePushErrorList(items) {
    if (!items.length) return 0;
    var batch = [];
    items.forEach(function (it) {
      var r = _copyBase(it.record, _cloneRec(it.record));
      if (r.kind === 'kepler_day' && T && typeof T.sanitizeKeplerDayData === 'function') {
        var cleanKd = T.sanitizeKeplerDayData(r.data);
        if (cleanKd) r.data = cleanKd;
      } else if (r.kind === 'intake' && T && typeof T.sanitizeIntakeMixerFields === 'function') {
        T.sanitizeIntakeMixerFields(r.data);
      }
      if (state.recs[r.id] && typeof state.recs[r.id].rev === 'number' && state.recs[r.id].rev > 0) {
        r.rev = state.recs[r.id].rev;
      }
      batch.push(r);
    });
    saveBatch(batch);
    return batch.length;
  }
  function retryPushError(id) {
    var cur = pushErrors();
    var target = cur.filter(function (x) { return x.id === id; });
    if (!target.length) return 0;
    var rest = cur.filter(function (x) { return x.id !== id; }), n = _requeuePushErrorList(target);
    _savePushErrors(rest);
    if (!rest.length) state.lastPushError = '';
    return n;
  }
  function retryPushErrors() {
    var cur = pushErrors();
    if (!cur.length) return 0;
    var n = _requeuePushErrorList(cur);
    _savePushErrors([]);
    state.lastPushError = '';
    return n;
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
  function startEdit(rec) { editing = { rec: rec, json: JSON.stringify(rec.data) }; }
  function _keepRev(rec) {
    var prev = state.recs[rec.id], known = typeof rec.rev === 'number' && rec.rev > 0;
    var was = editing && editing.rec === rec ? JSON.parse(editing.json) : null;
    if (!prev) return rec;
    if (prev !== rec && !known && typeof prev.rev === 'number' && prev.rev > 0) rec.rev = prev.rev;
    var same = prev === rec || !known || rec.rev === prev.rev;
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
  // По отметке времени сервер узнаёт повторную отправку, поэтому у двух правок одной записи она всегда разная.
  function _stampFor(id) {
    var prev = state.recs[id], now = Date.now(), at = new Date(now).toISOString();
    return prev && prev.updatedAt === at ? new Date(now + 1).toISOString() : at;
  }
  function _wire(r) {
    var out = { id: r.id, kind: r.kind, data: r.data, deleted: !!r.deleted, updatedAt: r.updatedAt || '', author: r.author || '' };
    if (typeof r.rev === 'number' && r.rev > 0) out.rev = r.rev;
    if (r.deleted) return out;
    if (r.base) out.base = r.base;
    if (r.seenRev) out.seenRev = r.seenRev;
    if (r.sent && r.sent.length) out.sent = r.sent;
    return out;
  }
  function _pushBody(records) {
    var body = { client: NEED_SERVER, records: records.map(_wire) };
    if (state.dbId) body.expectedDbId = state.dbId;
    if (state.epoch) body.expectedEpoch = state.epoch;
    return body;
  }

  function save(rec) {
    _keepRev(rec);
    rec.updatedAt = _stampFor(rec.id);
    rec.author = state.user || '';
    state.recs[rec.id] = rec;
    _markSaved(rec);
    if (state.outbox.indexOf(rec.id) < 0) state.outbox.push(rec.id);
    _removePushErrorByIds([rec.id]);
    bumpDataVer(rec.kind);
    persist();
    syncSoon();
    paintSync();
  }

  // true — все правки уже записаны в память браузера.
  function saveBatch(records) {
    var touchedIds = [], kinds = [];
    records.forEach(function (r) {
      if (!r || !r.id || !r.kind) return;
      var rec = {
        id: String(r.id),
        kind: String(r.kind),
        data: r.data || {},
        deleted: !!r.deleted,
        updatedAt: r.updatedAt || _stampFor(String(r.id)),
        author: r.author || state.user || ''
      };
      if (typeof r.rev === 'number' && r.rev > 0) rec.rev = r.rev;
      state.recs[rec.id] = _keepRev(_copyBase(r, rec));
      _markSaved(rec);
      if (state.outbox.indexOf(rec.id) < 0) state.outbox.push(rec.id);
      touchedIds.push(rec.id);
      if (kinds.indexOf(rec.kind) < 0) kinds.push(rec.kind);
    });
    _removePushErrorByIds(touchedIds);
    kinds.forEach(bumpDataVer);
    var stored = persist();
    syncSoon();
    paintSync();
    return stored;
  }

  // Запись, полученную от сервера в ответ на восстановление, показать сразу.
  function putServerRec(rec) {
    if (!rec || !rec.id) return;
    state.outbox = state.outbox.filter(function (id) { return id !== rec.id; });
    state.recs[rec.id] = rec;
    bumpDataVer();
    persist();
  }

  // Без предела ожидания одно зависшее соединение останавливает всю синхронизацию.
  var API_TIMEOUT = 30000;
  var SLOW_API = [
    [/^\/api\/kepler\/sync-range/, 900000],               // месяц раздач из облака
    [/^\/api\/(update|backup|kepler|telegram)/, 300000]
  ];
  function timeoutFor(path) {
    for (var i = 0; i < SLOW_API.length; i++) if (SLOW_API[i][0].test(path)) return SLOW_API[i][1];
    return API_TIMEOUT;
  }
  function api(path, body, timeoutMs) {
    var opts = body ? {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    } : {};
    var timer = null, timedOut = false;
    if (root.AbortController) {
      var ac = new root.AbortController();
      opts.signal = ac.signal;
      timer = setTimeout(function () { timedOut = true; ac.abort(); }, timeoutMs || timeoutFor(path));
    }
    var stop = function () { clearTimeout(timer); };
    return fetch(path, opts).then(function (r) {
      return r.text().then(function (txt) {
        var j = {};
        try { j = txt ? JSON.parse(txt) : {}; } catch (e) { j = {}; }
        if (!r.ok) {
          var err = new Error(j.error || ('Ошибка сервера (' + r.status + ')'));
          err.status = r.status;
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

  function paintSync() {
    var el = document.getElementById('sync'), tx = document.getElementById('sync-text');
    if (!el || !tx) return;
    var n = state.outbox.length;
    var errN = pushErrors().length;
    el.classList.toggle('is-busy', state.busy && n > 0 && !errN && !state.lastPushError);
    var stale = state.info.version && state.info.version !== NEED_SERVER;
    el.classList.toggle('is-off', state.online === false || !!stale || errN > 0 || Boolean(state.lastPushError && n > 0));
    if (stale) {
      tx.textContent = compareVer(state.info.version, NEED_SERVER) > 0 ? ('Обновить страницу (v' + state.info.version + ')') : 'Перезапустите приложение';
      el.title = 'Версия сервера отличается от открытой вкладки';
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
    } else {
      tx.textContent = state.online ? 'Сохранено' : '…';
      el.title = 'Состояние сохранения';
    }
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
    var metaChanged = (res.rev !== prevRev) ||
      Boolean(res.dbId && res.dbId !== prevDbId) ||
      Boolean(res.epoch !== undefined && res.epoch !== null && String(res.epoch) !== String(prevEpoch));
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
    if (changed && onRemoteCallback) onRemoteCallback();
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

  function resetAndFullPull(newDbId, newEpoch) {
    var to = { dbId: newDbId || '', epoch: newEpoch !== undefined && newEpoch !== null ? String(newEpoch) : '' };
    return _stashOutbox(to).then(function (ok) {
      if (!ok) {
        var err = new Error('База на сервере сменилась, а отложить неотправленные правки не удалось: память браузера ' +
          'заполнена. Сохраните копию записей в файл: «Настройки» → «Данные и профиль».');
        err.status = 400;
        throw err;
      }
      state.outbox = [];
      state.recs = {};
      state.rev = 0;
      Mem.reset();
      state.lastPushError = '';
      state.dbId = to.dbId;
      state.epoch = to.epoch;
      state.info = Object.assign({}, state.info, { dbId: to.dbId, epoch: to.epoch });
      bumpDataVer();
      persist();
      return pullSince(0);
    }).then(function (full) {
      applySyncResponse(full, true);
    });
  }

  function sync(opts) {
    var silent = Boolean(opts && opts.silent);
    if (state.busy) {
      state.syncAgain = true;
      return Promise.resolve();
    }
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
      var infoEpochChanged = Boolean(state.epoch && state.info.epoch && String(state.info.epoch) !== String(state.epoch));
      if (infoDbChanged || infoEpochChanged) {
        var hadOutbox = state.outbox.length > 0;
        return resetAndFullPull(state.info.dbId, state.info.epoch).then(function () {
          if (hadOutbox) toast('База на сервере обновилась — неотправленные правки отложены (см. «Настройки»).');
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
      var sentStamp = {}, sentData = {};
      sending.forEach(function (id) { if (state.recs[id]) sentStamp[id] = state.recs[id].updatedAt; });
      var sanitizedTried = {}, mergedCnt = 0;

      var isRecordRejectErr = function (err) {
        return Boolean(err && (err.status === 400 || err.status === 413 || err.status === 422));
      };

      var pushIds = function (ids) {
        if (!ids.length) return Promise.resolve({ saved: 0, rejected: 0 });
        var recsToSend = ids.map(function (id) { return state.recs[id]; }).filter(Boolean);
        if (!recsToSend.length) return Promise.resolve({ saved: 0, rejected: 0 });
        recsToSend.forEach(function (r) {
          delete unsent[r.id];
          if (r.kind !== 'kepler_day') sentData[r.id] = JSON.stringify(r.data);
        });
        return api('/api/push', _pushBody(recsToSend), 60000).then(function (res) {
          var savedList = Array.isArray(res.saved) ? res.saved : [];
          if (_addMergeNotes(savedList)) mergedCnt++;
          savedList.forEach(function (s) {
            var mine = state.recs[s.id], sent = ids.indexOf(s.id) >= 0;
            if (!mine || (!sent && state.outbox.indexOf(s.id) >= 0)) return;      // своя ещё не отправленная правка важнее
            var editedSince = sent && sentStamp[s.id] !== mine.updatedAt;
            var started = sentData[s.id], before = s.id === 'settings' ? JSON.stringify(_buildSettings()) : '';
            mine.rev = s.rev;
            delete mine.base;
            ['seenRev', 'orig', 'sent'].forEach(function (k) { delete mine[k]; });
            if (editedSince && started) mine.orig = JSON.parse(started);
            if (mine.deleted || (!s.data && !s.deleted)) return;
            // Сервер объединил правку с чужой. На старый объект может смотреть открытая форма, поэтому показываем новый,
            // а у старого запоминаем отправленное: следующая правка из формы сравнится с ним и не откатит чужую.
            if (started) mine.base = JSON.parse(started);
            if (s.deleted && !editedSince) {
              delete state.recs[s.id];                                            // свели с другой записью за те же сутки
              mergedCnt++;
            }
            if (!editedSince && s.data) {
              state.recs[s.id] = { id: mine.id, kind: mine.kind, data: s.data, rev: s.rev, updatedAt: mine.updatedAt, author: mine.author, deleted: false };
              if (!before || before !== JSON.stringify(_buildSettings())) mergedCnt++; else bumpDataVer();
            }
          });
          var confirmed = savedList.map(function (s) { return s.id; }).filter(function (id) { return ids.indexOf(id) >= 0; });
          state.outbox = state.outbox.filter(function (id) {
            return confirmed.indexOf(id) < 0 || (state.recs[id] && sentStamp[id] !== state.recs[id].updatedAt);
          });
          _removePushErrorByIds(confirmed);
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
            var badRec = state.recs[badId];
            if (badRec && badRec.kind === 'kepler_day' && !sanitizedTried[badId] && T && typeof T.sanitizeKeplerDayData === 'function') {
              sanitizedTried[badId] = true;
              var cleanData = T.sanitizeKeplerDayData(badRec.data);
              if (cleanData) {
                badRec.data = cleanData;
                bumpDataVer();
                persist();
                return pushIds([badId]);
              }
            }
            if (badRec && badRec.kind === 'intake' && !sanitizedTried[badId] && T && typeof T.sanitizeIntakeMixerFields === 'function') {
              sanitizedTried[badId] = true;
              if (T.sanitizeIntakeMixerFields(badRec.data)) {
                bumpDataVer();
                persist();
                return pushIds([badId]);
              }
            }
            if (!badRec || !state.recs[badId] || sentStamp[badId] === state.recs[badId].updatedAt) {
              if (_recordPushError(badRec, err)) state.outbox = state.outbox.filter(function (id) { return id !== badId; });
              state.lastPushError = (err && err.message) || ('Ошибка (' + ((err && err.status) || '?') + ')');
              persist();
            }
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
            if (_addMergeNotes(res.saved)) mergedCnt++;
            LS.remove(e.key);
          }, function (err) {
            if (!isRecordRejectErr(err)) throw err;
            if (_recordPushError(e.rec, err, e.id + '#' + e.rec.updatedAt)) LS.remove(e.key);
          });
        }, Promise.resolve());
      };

      var step = (sending.length || Mem.listParked().length) ? pushParked().then(pushAllChunks).then(function (stats) {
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
            return resetAndFullPull(i.dbId, i.epoch);
          }).then(function () {
            toast('База на сервере обновилась — неотправленные правки отложены (см. «Настройки»).');
            return { aborted: true };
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
          var dbChanged = Boolean(res.dbId && state.dbId && res.dbId !== state.dbId);
          var epochChanged = Boolean(res.epoch && state.epoch && String(res.epoch) !== String(state.epoch));
          var revDropped = typeof res.rev === 'number' && res.rev < state.rev;
          if (dbChanged || epochChanged || revDropped) {
            return resetAndFullPull(res.dbId, res.epoch);
          }
          applySyncResponse(res, false);
          return adoptPending().then(function (added) { if (added) state.syncAgain = true; });
        });
      });
    }).then(function () { state.serverError = 0; }).catch(function (err) {
      state.serverError = err && err.status >= 500 ? err.status : 0;
      if (err && err.status >= 400 && err.status < 500) {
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
    if (state.info.version && state.info.version !== NEED_SERVER) return;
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
        shifts: list('shift').map(function (r) { return r.data; }),
        intakeCalcs: intakeAllCalc()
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
  function intakeCalcOf(rec) {
    intakeAllCalc();
    return memo.intakeById[rec.id];
  }
  // Диагностика нужна и экрану, и счётчику в меню — считается один раз на каждую версию данных.
  function diagnose(days, today) {
    var key = 'diag|' + days + '|' + today;
    if (!memo[key]) memo[key] = T.diagnoseFarm(allData(), settings(), { days: days, today: today });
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
    if (newN !== oldN && st.groups.indexOf(newN) >= 0) return { ok: false, error: 'Группа «' + newN + '» уже есть в списке' };
    var normT = newType ? (newType === 'dry' ? 'dry1' : newType) : T.groupTypeFor(oldN, st);
    if (!T.GROUP_TYPE_LABEL[normT]) normT = T.groupTypeFor(oldN, st);
    st.groups[idx] = newN;
    if (st.groupTypes[oldN]) delete st.groupTypes[oldN];
    st.groupTypes[newN] = normT;
    var changed = [];
    if (newN !== oldN) {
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
            if (kind === 'intake' || kind === 'walk') c.data.stage = normT;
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
    } else {
      ['intake', 'walk'].forEach(function (kind) {
        list(kind).forEach(function (r) {
          if ((r.data || {}).group === oldN && (r.data || {}).stage !== normT) {
            var c = _cloneRec(r);
            c.data.stage = normT;
            changed.push(c);
          }
        });
      });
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
    resetTo: resetAndFullPull,
    revOf: function (id) { var r = state.recs[id]; return (r && typeof r.rev === 'number' && r.rev > 0) ? r.rev : undefined; },
    flushStorage: Mem.flush,
    NEED_SERVER: NEED_SERVER,
    compareVer: compareVer,
    dataVer: function () { return dataVer; },
    LS: LS,
    state: state,
    persist: persist,
    quarantine: quarantine,
    discardQuarantine: discardQuarantine,
    applyQuarantine: applyQuarantine,
    quarantineEffect: quarantineEffect,
    recLabel: _recShortLabel,
    mergeNotes: mergeNotes,
    clearMergeNotes: clearMergeNotes,
    startEdit: startEdit,
    pushErrors: pushErrors,
    retryPushError: retryPushError,
    retryPushErrors: retryPushErrors,
    discardPushError: discardPushError,
    discardAllPushErrors: discardAllPushErrors,
    save: save,
    saveBatch: saveBatch,
    api: api,
    toast: toast,
    paintSync: paintSync,
    updateUserBadge: updateUserBadge,
    setOnRemote: setOnRemote,
    syncSoon: syncSoon,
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
    diagnose: diagnose,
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
