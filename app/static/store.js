/* Хранилище и синхронизация «Анализ кормления» с общей базой. */
(function (root) {
  'use strict';
  var T = root.TMR;

  var storageWarned = false;
  var LS = {
    get: function (k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set: function (k, v) {
      try {
        localStorage.setItem(k, JSON.stringify(v));
        storageWarned = false;
        return true;
      } catch (e) {
        if (!storageWarned) {
          storageWarned = true;
          toast('Память браузера переполнена — убедитесь, что есть связь с компьютером фермы, и очистите кэш.');
        }
        return false;
      }
    }
  };

  var NEED_SERVER = '1.5';
  var state = {
    recs: LS.get('tmr.recs', {}),
    outbox: LS.get('tmr.outbox', []),
    rev: LS.get('tmr.rev', 0),
    dbId: LS.get('tmr.dbId', ''),
    epoch: LS.get('tmr.epoch', ''),
    user: LS.get('tmr.user', ''),
    online: null,
    busy: false,
    syncAgain: false,
    info: {},
    draft: null,
    lastGroup: LS.get('tmr.lastGroup', ''),
    lastFeed: LS.get('tmr.lastFeed', ''),
    lastTare: LS.get('tmr.lastTare', null)
  };

  function persist() {
    LS.set('tmr.recs', state.recs);
    LS.set('tmr.outbox', state.outbox);
    LS.set('tmr.rev', state.rev);
    LS.set('tmr.dbId', state.dbId);
    LS.set('tmr.epoch', state.epoch);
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
        if (!r.ok) {
          var err = new Error(j.error || ('Ошибка сервера (' + r.status + ')'));
          err.status = r.status;
          throw err;
        }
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
    if (res.epoch !== undefined && res.epoch !== null) state.epoch = String(res.epoch);
    state.online = true;
    persist();
    if (changed && onRemoteCallback) onRemoteCallback();
  }

  function resetAndFullPull(newDbId, newEpoch) {
    var kept = {};
    state.outbox.forEach(function (id) { if (state.recs[id]) kept[id] = state.recs[id]; });
    state.recs = kept;
    state.rev = 0;
    state.dbId = newDbId || '';
    state.epoch = newEpoch !== undefined && newEpoch !== null ? String(newEpoch) : '';
    persist();
    return api('/api/sync?since=0').then(function (full) {
      applySyncResponse(full, true);
    });
  }

  function sync() {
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
          if (hadOutbox) toast('База на сервере обновилась — неотправленные записи сохранены в очереди.');
        });
      }

      var sending = state.outbox.slice();
      var sentStamp = {};
      sending.forEach(function (id) { if (state.recs[id]) sentStamp[id] = state.recs[id].updatedAt; });
      var pushBody = {
        records: sending.map(function (id) { return state.recs[id]; }).filter(Boolean)
      };
      if (state.dbId) pushBody.expectedDbId = state.dbId;
      if (state.epoch) pushBody.expectedEpoch = state.epoch;

      var step = sending.length ? api('/api/push', pushBody).then(function (res) {
        res.saved.forEach(function (s) { if (state.recs[s.id]) state.recs[s.id].rev = s.rev; });
        var confirmed = res.saved.map(function (s) { return s.id; });
        state.outbox = state.outbox.filter(function (id) {
          return confirmed.indexOf(id) < 0 || (state.recs[id] && sentStamp[id] !== state.recs[id].updatedAt);
        });
        if (res.dbId) state.dbId = res.dbId;
        if (res.epoch !== undefined && res.epoch !== null) state.epoch = String(res.epoch);
        persist();
      }).catch(function (err) {
        if (err && err.status === 409) {
          return api('/api/info').then(function (i) {
            state.info = i;
            return resetAndFullPull(i.dbId, i.epoch);
          }).then(function () {
            toast('База на сервере обновилась — локальные записи сохранены в очереди.');
            return { aborted: true };
          });
        }
        throw err;
      }) : Promise.resolve();

      return step.then(function (flag) {
        if (flag && flag.aborted) return;
        return api('/api/sync?since=' + state.rev).then(function (res) {
          var dbChanged = Boolean(res.dbId && state.dbId && res.dbId !== state.dbId);
          var epochChanged = Boolean(res.epoch && state.epoch && String(res.epoch) !== String(state.epoch));
          var revDropped = typeof res.rev === 'number' && res.rev < state.rev;
          if (dbChanged || epochChanged || revDropped) {
            return resetAndFullPull(res.dbId, res.epoch);
          }
          applySyncResponse(res, false);
        });
      });
    }).catch(function (err) {
      if (err && err.status >= 400 && err.status < 500) {
        state.online = true;
        toast(err.message || 'Ошибка проверки данных на сервере');
      } else {
        state.online = false;
      }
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
    if (state.info.version && state.info.version !== NEED_SERVER) return;
    var records = state.outbox.map(function (id) { return state.recs[id]; }).filter(Boolean);
    if (!records.length) return;
    try {
      var payload = { records: records };
      if (state.dbId) payload.expectedDbId = state.dbId;
      if (state.epoch) payload.expectedEpoch = state.epoch;
      var blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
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
    out.dm = Object.assign({}, d.dm, s.dm || {});
    out.feeds = Array.isArray(s.feeds) ? s.feeds.filter(function (f) { return f && f.name; }).map(function (f) {
      return {
        name: String(f.name),
        crop: String(f.crop || 'Кукурузный силос'),
        storage: String(f.storage || 'bunker'),
        rationDm: T.isNum(f.rationDm) ? f.rationDm : null,
        minDm: T.isNum(f.minDm) ? f.minDm : null,
        maxDm: T.isNum(f.maxDm) ? f.maxDm : null,
        group: f.group ? String(f.group) : ''
      };
    }) : [];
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
  function dms() {
    return list('dm').sort(function (a, b) {
      return (b.data.date || '').localeCompare(a.data.date || '') || (a.data.feed || '').localeCompare(b.data.feed || '') ||
        String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });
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
    var noStorage = feedObj.crop === 'Готовый TMR' || feedObj.crop === 'Дроблёная солома';
    var clean = {
      name: name,
      crop: String(feedObj.crop || 'Кукурузный силос'),
      storage: noStorage ? '' : String(feedObj.storage || 'bunker'),
      rationDm: T.isNum(feedObj.rationDm) ? feedObj.rationDm : null,
      minDm: T.isNum(feedObj.minDm) ? feedObj.minDm : null,
      maxDm: T.isNum(feedObj.maxDm) ? feedObj.maxDm : null,
      group: feedObj.group ? String(feedObj.group) : ''
    };
    if (idx >= 0) st.feeds[idx] = Object.assign({}, st.feeds[idx], clean);
    else st.feeds.push(clean);
    saveSettings(st);
  }
  function updateFeedRationDm(feedName, newDm, crop, storage, group) {
    if (!feedName || !T.isNum(newDm)) return;
    var st = settings(), rounded = Math.round(newDm * 10) / 10;
    var existing = null;
    for (var i = 0; i < st.feeds.length; i++) if (st.feeds[i].name === feedName) { existing = st.feeds[i]; break; }
    if (existing) {
      existing.rationDm = rounded;
      if (crop) existing.crop = crop;
      if (existing.crop === 'Готовый TMR' || existing.crop === 'Дроблёная солома') existing.storage = '';
      else if (storage) existing.storage = storage;
      if (group !== undefined) existing.group = group || '';
    } else {
      var noStorage = crop === 'Готовый TMR' || crop === 'Дроблёная солома';
      st.feeds.push({
        name: String(feedName),
        crop: String(crop || 'Кукурузный силос'),
        storage: noStorage ? '' : String(storage || 'bunker'),
        rationDm: rounded,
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
    if (best) {
      return { dm: best.dm, date: best.date, rationDm: best.rationDm, crop: best.crop, storage: best.storage, hasMeas: true };
    }
    if (cfg && cfg.crop !== 'Готовый TMR') {
      return { dm: null, date: '', rationDm: T.isNum(cfg.rationDm) ? cfg.rationDm : null, crop: cfg.crop, storage: cfg.storage || '', hasMeas: false };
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
    dms: dms,
    findFeed: findFeed,
    upsertFeed: upsertFeed,
    updateFeedRationDm: updateFeedRationDm,
    dmForTmr: dmForTmr,
    latestTmrDm: latestTmrDm,
    feedsForKind: feedsForKind,
    latestFeedDm: latestFeedDm,
    latestFeedSift: latestFeedSift,
    allData: allData,
    getRec: getRec,
    intakeFor: intakeFor,
    ensureInList: ensureInList,
    nextLoadNo: nextLoadNo,
    hasLoadConflict: hasLoadConflict
  };
})(window);
