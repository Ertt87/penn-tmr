/* Хранилище и синхронизация «Просевы TMR» с общей базой. */
(function (root) {
  'use strict';
  var T = root.TMR;

  var LS = {
    get: function (k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* память устройства переполнена — данные всё равно уйдут на сервер */ } }
  };

  var NEED_SERVER = '1.3';
  var state = {
    recs: LS.get('tmr.recs', {}),
    outbox: LS.get('tmr.outbox', []),
    rev: LS.get('tmr.rev', 0),
    dbId: LS.get('tmr.dbId', ''),
    user: LS.get('tmr.user', ''),
    online: null,
    busy: false,
    syncAgain: false,
    info: {},
    draft: null,
    lastGroup: LS.get('tmr.lastGroup', '')
  };

  function persist() {
    LS.set('tmr.recs', state.recs);
    LS.set('tmr.outbox', state.outbox);
    LS.set('tmr.rev', state.rev);
    LS.set('tmr.dbId', state.dbId);
  }

  function save(rec) {
    rec.updatedAt = new Date().toISOString();
    rec.author = state.user || '';
    state.recs[rec.id] = rec;
    if (state.outbox.indexOf(rec.id) < 0) state.outbox.push(rec.id);
    persist();
    syncSoon();
    paintSync();
  }

  function saveBatch(records) {
    records.forEach(function (r) {
      if (!r || !r.id || !r.kind) return;
      var rec = {
        id: String(r.id),
        kind: String(r.kind),
        data: r.data || {},
        deleted: !!r.deleted,
        updatedAt: r.updatedAt || new Date().toISOString(),
        author: r.author || state.user || ''
      };
      state.recs[rec.id] = rec;
      if (state.outbox.indexOf(rec.id) < 0) state.outbox.push(rec.id);
    });
    persist();
    syncSoon();
    paintSync();
  }

  function api(path, body) {
    return fetch(path, body ? {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    } : {}).then(function (r) {
      return r.text().then(function (txt) {
        var j = {};
        try { j = txt ? JSON.parse(txt) : {}; } catch (e) { j = {}; }
        if (!r.ok) throw new Error(j.error || ('Ошибка сервера (' + r.status + ')'));
        return j;
      });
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

  function paintSync() {
    var el = document.getElementById('sync'), tx = document.getElementById('sync-text');
    if (!el || !tx) return;
    var n = state.outbox.length;
    el.classList.toggle('is-busy', state.busy && n > 0);
    var stale = state.info.version && state.info.version !== NEED_SERVER;
    el.classList.toggle('is-off', state.online === false || !!stale);
    if (stale) tx.textContent = 'Перезапустите приложение';
    else if (state.online === false) tx.textContent = n ? 'Нет связи · ждут ' + n : 'Нет связи';
    else if (n) tx.textContent = 'Сохраняю…';
    else tx.textContent = state.online ? 'Сохранено' : '…';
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

  var syncTimer = null;
  function syncSoon() { clearTimeout(syncTimer); syncTimer = setTimeout(sync, 700); }

  function applySyncResponse(res, fullReset) {
    var changed = !!fullReset;
    res.records.forEach(function (r) {
      if (state.outbox.indexOf(r.id) >= 0) return;          // своя неотправленная правка важнее
      var mine = state.recs[r.id];
      if (!mine || mine.rev !== r.rev) { state.recs[r.id] = r; changed = true; }
    });
    state.rev = res.rev;
    if (res.dbId) state.dbId = res.dbId;
    state.online = true;
    persist();
    if (changed && onRemoteCallback) onRemoteCallback();
  }

  function sync() {
    if (state.busy) {
      state.syncAgain = true;
      return Promise.resolve();
    }
    state.busy = true;
    paintSync();
    var sending = state.outbox.slice();
    var sentStamp = {};
    sending.forEach(function (id) { if (state.recs[id]) sentStamp[id] = state.recs[id].updatedAt; });
    var step = sending.length ? api('/api/push', {
      records: sending.map(function (id) { return state.recs[id]; }).filter(Boolean)
    }).then(function (res) {
      res.saved.forEach(function (s) { if (state.recs[s.id]) state.recs[s.id].rev = s.rev; });
      var confirmed = res.saved.map(function (s) { return s.id; });
      state.outbox = state.outbox.filter(function (id) {
        return confirmed.indexOf(id) < 0 || (state.recs[id] && sentStamp[id] !== state.recs[id].updatedAt);
      });
    }) : Promise.resolve();

    return step.then(function () { return api('/api/sync?since=' + state.rev); }).then(function (res) {
      var dbChanged = Boolean(res.dbId && state.dbId && res.dbId !== state.dbId);
      var revDropped = typeof res.rev === 'number' && res.rev < state.rev;
      if (dbChanged || revDropped) {
        var kept = {};
        state.outbox.forEach(function (id) { if (state.recs[id]) kept[id] = state.recs[id]; });
        state.recs = kept;
        state.rev = 0;
        state.dbId = res.dbId || '';
        persist();
        return api('/api/sync?since=0').then(function (full) {
          applySyncResponse(full, true);
        });
      }
      applySyncResponse(res, false);
    }).then(function () {
      if (state.info.version !== NEED_SERVER) {
        return api('/api/info').then(function (i) { state.info = i; });
      }
    }).catch(function () {
      state.online = false;
    }).then(function () {
      state.busy = false;
      paintSync();
      if (state.syncAgain) {
        state.syncAgain = false;
        sync();
      }
    });
  }

  function sendBeaconNow() {
    if (!state.outbox.length || !navigator.sendBeacon) return;
    var records = state.outbox.map(function (id) { return state.recs[id]; }).filter(Boolean);
    if (!records.length) return;
    try {
      var blob = new Blob([JSON.stringify({ records: records })], { type: 'application/json' });
      navigator.sendBeacon('/api/push', blob);
    } catch (e) { /* игнорируем при уходе со страницы */ }
  }

  function settings() {
    var d = T.defaults(), r = state.recs.settings, s = (r && !r.deleted && r.data) || {};
    var out = Object.assign({}, d, s);
    out.p = Object.assign({}, d.p, s.p || {});
    out.normSets = Object.assign({}, d.normSets, s.normSets || {});
    out.forage = Object.assign({}, d.forage, s.forage || {});
    out.m = Object.assign({}, d.m, s.m || {});
    ['groups', 'mixers', 'opers', 'users'].forEach(function (k) { out[k] = (s[k] || []).map(String); });
    return out;
  }

  function saveSettings(st) { save({ id: 'settings', kind: 'settings', data: st }); }
  function list(kind) {
    return Object.keys(state.recs).map(function (k) { return state.recs[k]; }).filter(function (r) { return r.kind === kind && !r.deleted; });
  }
  function sessions() {
    return list('session').sort(function (a, b) {
      return (b.data.date || '').localeCompare(a.data.date || '') || (b.data.createdAt || '').localeCompare(a.data.createdAt || '');
    });
  }
  function intakes() {
    return list('intake').sort(function (a, b) {
      return (b.data.date || '').localeCompare(a.data.date || '') || (a.data.group || '').localeCompare(b.data.group || '');
    });
  }
  function manures() {
    return list('manure').sort(function (a, b) {
      return (b.data.date || '').localeCompare(a.data.date || '') || (a.data.group || '').localeCompare(b.data.group || '');
    });
  }
  function allData() {
    return {
      sessions: list('session').map(function (r) { return r.data; }),
      intakes: list('intake').map(function (r) { return r.data; }),
      manures: list('manure').map(function (r) { return r.data; })
    };
  }
  function getRec(id) {
    return state.recs[id] && !state.recs[id].deleted ? state.recs[id] : (state.draft && state.draft.id === id ? state.draft : null);
  }
  function intakeFor(date, group) {
    var st = settings(), all = T.intakeAll(list('intake').map(function (r) { return r.data; }), st);
    for (var i = 0; i < all.length; i++) if (all[i].row.date === date && all[i].row.group === group) return all[i];
    return null;
  }
  function ensureInList(key, value) {
    if (!value) return;
    var st = settings();
    if (st[key].indexOf(String(value)) < 0) { st[key].push(String(value)); saveSettings(st); }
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

  root.Store = {
    NEED_SERVER: NEED_SERVER,
    LS: LS,
    state: state,
    persist: persist,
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
    manures: manures,
    allData: allData,
    getRec: getRec,
    intakeFor: intakeFor,
    ensureInList: ensureInList,
    nextLoadNo: nextLoadNo,
    hasLoadConflict: hasLoadConflict
  };
})(window);
