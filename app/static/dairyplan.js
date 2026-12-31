/* Серверная проекция DairyPlan живёт только в памяти вкладки. */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory;
  else root.DairyPlan = factory(root.Store, root.TMR);
})(this, function (S, T, clock) {
  'use strict';
  var now = (clock && clock.now) || Date.now;
  var monotonic = clock ? now : function () { return performance.now(); };
  var later = (clock && clock.setTimeout) || setTimeout;
  var cancel = (clock && clock.clearTimeout) || clearTimeout;
  var path = '/api/dairyplan/';
  var snap = null, snapText = 'null', days = {}, until = 0, expiry = null, queued = null, rangeChanged = false;
  var range = ['', ''], serial = 0, timer = null, listener = null, signal = null, error = '', pending = null;
  var runPending = null, runReply = null, runError = '', previousRunId = null;
  var reusedRun = null, reuseTimer = null;
  var runVisible = null, pollTimer = null, pollKey = '', pollStart = 0;
  var contactUntil = null, contactTimer = null, shownContact = 'waiting';
  var wasLive = false;    // режим последнего снимка: пока снимка нет, экраны держатся его

  function onlineMatch(s) {
    var info = S.state.info || {};
    return s && (!S.state.dbId || s.dbId === S.state.dbId) &&
      (!S.state.epoch || String(s.epoch) === String(S.state.epoch)) &&
      (!info.dbId || s.dbId === info.dbId) && (!info.epoch || String(s.epoch) === String(info.epoch));
  }

  function current() { return now() < until && onlineMatch(snap) ? snap : null; }

  // Значения DairyPlan идут в расчёты только из снимка рабочего режима (workDay): без него сбрасывать их нечего.
  function feeds(s) { return Boolean(s && s.mode === 'live'); }

  // calcs — экрану есть что перерисовать; before — снимок, который сменился.
  function notify(calcs, before) {
    shownContact = contactState();
    if (calcs && (feeds(snap) || feeds(before))) S.invalidateDairyPlan();
    if (listener) listener(calcs);
  }

  // Снимок без времени в lastSeen: агент на связи меняет его в каждом ответе, и это одно ничего не перерисовывает.
  // Появление и исчезновение самого сигнала остаются изменением, устаревание связи видно по contactState().
  function seenless(s) {
    return JSON.stringify(s, function (key, value) { return key === 'lastSeen' && this === s ? Boolean(value) : value; });
  }

  function replace(s, message, lifetime, serverDate, elapsed) {
    var before = snap, beforeError = error, beforeReply = runReply, beforeText = snapText;
    var changed = rangeChanged || JSON.stringify(before && before.days) !== JSON.stringify(s && s.days) ||
      Boolean(s && before && s.rev !== before.rev && (s.mode === 'live' || before.mode === 'live')) ||
      (before && before.mode) !== (s && s.mode) || (before && before.reason) !== (s && s.reason);
    rangeChanged = false;
    snap = s;
    if (s) wasLive = feeds(s);
    snapText = seenless(s);
    if (runReply && (!s || s.paused || s.mode === 'off' || s.dbId !== runReply.dbId || s.epoch !== runReply.epoch || s.rev >= runReply.rev)) runReply = null;
    var latest = runReply ? runReply.manualRun : s && s.manualRun;
    if (reusedRun && (!s || reusedRun.dbId !== s.dbId || reusedRun.epoch !== s.epoch ||
        !latest || latest.runId !== reusedRun.runId)) clearReuse();
    error = message || '';
    days = Object.create(null);
    until = s ? now() + lifetime * 1000 : 0;
    if (expiry !== null) cancel(expiry);
    expiry = s ? later(function () { replace(null, 'expired'); }, lifetime * 1000) : null;
    if (contactTimer !== null) cancel(contactTimer);
    contactTimer = null;
    contactUntil = s ? contactDeadline(s, serverDate, elapsed) : null;
    if (contactUntil > now() && contactUntil < until) contactTimer = later(function () { notify(false); }, contactUntil - now());
    if (s) s.days.forEach(function (d) {
      if (d.groupBound === false) return;
      var key = d.date + '|' + d.group;
      days[key] = key in days ? null : d;
    });
    if (changed || beforeError !== error || shownContact !== contactState() || beforeReply !== runReply || beforeText !== snapText) notify(changed, before);
    // Время сигнала меняется с каждым ответом: оно идёт отдельно и ничего не пересчитывает.
    if (s && signal) signal(s);
  }

  function contactDeadline(s, serverDate, elapsed) {
    var seen = Date.parse(s.lastSeen), cfg = s.config;
    if (!cfg || !isFinite(serverDate) || !isFinite(seen) || seen > serverDate + 30000) return null;
    var offset = cfg.offset, dayStart = cfg.dayStart;
    var offsetMinutes = (+offset.slice(1, 3) * 60 + +offset.slice(4, 6)) * (offset.charAt(0) === '-' ? -1 : 1);
    var date = new Date(serverDate + (offsetMinutes - (+dayStart.slice(0, 2) * 60 + +dayStart.slice(3))) * 60000).toISOString().slice(0, 10);
    var periods = s.configs || [cfg];
    var active = periods.filter(function (period) { return period.from <= date; }).pop() || periods[0];
    return active && active.staleSeconds > 0 ? now() + seen + active.staleSeconds * 1000 - serverDate - elapsed : null;
  }

  function contactState() {
    var s = current();
    if (!s || !s.lastSeen) return 'waiting';
    if (contactUntil === null) return (s.contactFresh !== undefined ? s.contactFresh : s.fresh) ? 'recent' : 'unknown';
    return contactUntil > now() ? 'recent' : 'stale';
  }

  function queries() {
    if (!range[0]) return [''];
    var first = T.dayNum(range[0]), last = T.dayNum(range[1]), out = [];
    for (var d = first; d <= last; d += 366) {
      var iso = function (n) { return new Date(n * 86400000).toISOString().slice(0, 10); };
      out.push('?from=' + iso(d) + '&to=' + iso(Math.min(d + 365, last)));
    }
    return out;
  }

  // /days возвращает заявку и журнал одной ревизии. Повторяем только GET,
  // после окончания предыдущего чтения, пока открыт экран с кнопкой.
  function waitingRun() {
    var s = current(), run = manualRun();
    if (!s || s.paused || s.mode === 'off' || !run || !run.runId ||
        !/^(queued|running)$/.test(run.status) || !runVisible || !runVisible()) return '';
    return JSON.stringify([runBinding(), run.runId, run.status]);
  }

  function pollRun() {
    var key = waitingRun();
    if (!key || pending || queued !== null || pollTimer !== null) return;
    if (pollKey !== key) { pollKey = key; pollStart = now(); }
    var age = now() - pollStart;
    // Приёмник отводит по пять минут на очередь и выполнение.
    if (age >= 305000) return;
    pollTimer = later(function () {
      pollTimer = null;
      if (!pending && queued === null && waitingRun() === key) refresh();
    }, age < 10000 ? 750 : age < 30000 ? 1500 : 5000);
  }

  function refresh() {
    if (pollTimer !== null) { cancel(pollTimer); pollTimer = null; }
    if (queued !== null) { cancel(queued); queued = null; }
    var id = ++serial, started = now();
    var serverDate = NaN, received = started;
    pending = Promise.all(queries().map(function (q, i) {
      return S.api(path + 'days' + q, null, 12000, null, i === 0 ? function (headers) {
        serverDate = Date.parse(headers.get('Date'));
        received = now();
      } : null);
    }))
      .then(function (parts) {
        if (id !== serial) return;
        var s = parts[0];
        if (!s || !s.ok || !Array.isArray(s.days) || !(s.ttlSeconds > 0)) throw new Error('protocol');
        if (!onlineMatch(s) || parts.some(function (p) { return p.dbId !== s.dbId || p.epoch !== s.epoch; })) {
          runError = '';
          replace(null, 'database_changed');
          return;
        }
        if (s.rev < S.state.rev || s.rev < (current() && current().rev) ||
            !parts.every(function (p) { return p.rev === s.rev && Array.isArray(p.days); })) {
          replace(null, 'refreshing');
          return;
        }
        var left = s.ttlSeconds - (now() - started) / 1000;
        if (left <= 0) { replace(null, 'expired'); return; }
        replace(Object.assign({}, s, { days: [].concat.apply([], parts.map(function (p) { return p.days; })) }), '', left, serverDate, now() - received);
        if (S.sync && !S.state.busy && s.rev > S.state.rev) S.sync({ silent: true });
      }).catch(function (e) {
        if (id === serial) replace(null, e.status === 404 || e.status === 501 ? 'unsupported' : 'unavailable');
      }).then(function () {
        if (id !== serial) return;
        pending = null;
        pollRun();
      });
    return pending;
  }

  function schedule() {
    if (queued !== null) cancel(queued);
    queued = later(function () { queued = null; refresh(); }, 0);
  }

  function use(from, to) {
    from = from || '';
    to = to || from;
    if (range[0] === from && range[1] === to) return;
    range = [from, to];
    rangeChanged = true;
    serial++;
    // Сохраняем общую сводку, пока идёт запрос, но дни прежнего диапазона больше не доступны.
    days = Object.create(null);
    pending = null;
    if (feeds(snap)) S.invalidateDairyPlan();
    schedule();
  }

  function synced(reset) {
    if (reset || (snap && !onlineMatch(snap))) {
      serial++;
      runError = '';
      replace(null, snap && !onlineMatch(snap) ? 'database_changed' : 'refreshing');
    } else if (snap && snap.days.length) notify(true);
    if (reset || !snap || snap.rev !== S.state.rev) schedule();
  }

  function day(date, group) {
    return current() ? days[date + '|' + group] || null : null;
  }

  function workDay(row, rec) {
    var s = current(), d = day(row.date, row.group);
    if (!d || s.mode !== 'live' || s.reason || s.paused || s.historyUnavailable || !s.fresh || s.rev !== S.state.rev ||
        !rec || S.state.outbox.indexOf(rec.id) >= 0 || S.state.outbox.indexOf('settings') >= 0 ||
        (d.intakeId !== undefined && (d.intakeId !== rec.id || d.intakeRev !== rec.rev)) ||
        rec.data.date !== row.date || rec.data.group !== row.group ||
        d.heads !== rec.data.heads || d.heads !== row.heads) return null;
    return d;
  }

  function apply(calc, row, rec, verifiedRation) {
    return T.applyMilk(calc, row, workDay(row, rec), verifiedRation);
  }

  // Перенос молока в ведомость. transfer — milkTransfer сервера (docs/dairyplan-milk-2315.md), rows — строки
  // открытой ведомости, auto — группы, молоко которых уже учтено автоматически.
  // state: ok — можно взять; replace — в строке другой надой; same — уже внесено; blocked — взять нельзя.
  function milkPlan(transfer, rows, auto) {
    var list = (transfer && Array.isArray(transfer.rows)) ? transfer.rows : [];
    var count = Object.create(null);
    list.forEach(function (x) { if (x && x.group) count[x.group] = (count[x.group] || 0) + 1; });
    // Строки переносят только из готового ответа: остальное сервер отдаёт к сверке.
    var closed = transfer && transfer.status !== 'ready' ? (transfer.message || 'Молоко за эти сутки требует сверки') : '';
    return list.map(function (x) {
      var group = x && typeof x.group === 'string' ? x.group : '';
      var matches = group ? (rows || []).filter(function (r) { return r.group === group; }) : [];
      var row = matches.length === 1 ? matches[0] : null;
      var item = { group: group, groupNum: x && x.groupNum !== undefined ? x.groupNum : null,
        kg: x && T.isNum(x.kg) ? x.kg : null, heads: row && T.validIntakeHeads(row.heads) ? row.heads : null,
        perHead: null, current: row && T.isNum(row.milk) ? row.milk : null, state: 'blocked', note: '' };
      var sure = row && !row.headsIncomplete && !row.headsPartial && row.headsSource !== 'current';
      if (item.kg > 0 && item.heads && sure) item.perHead = T.milkDpValue(item.kg, item.heads);
      item.unverified = Boolean(x && x.unverified);
      var why = closed || (x && x.reason && (x.message || 'Строка требует сверки'));
      if (why) item.note = why;
      else if (!group) item.note = 'Группа DairyPlan не сопоставлена с группой ведомости';
      else if (count[group] > 1 || matches.length > 1) item.note = 'Группа встречается дважды — неясно, куда переносить';
      else if (!(item.kg > 0)) item.note = item.kg === 0 ? 'Прочитано 0 кг — переносить нечего' : 'Нет массы молока';
      else if (auto && auto[group]) item.note = 'Уже учтено автоматически';
      else if (!row) item.note = 'Группы нет в ведомости — добавьте строку';
      else if (row.stale) item.note = 'Строку изменили на другом устройстве — сохраните или откройте ведомость заново';
      else if (!item.heads) item.note = 'Не указано поголовье';
      else if (!sure) item.note = 'Поголовье неполное или оценочное — проверьте поле «Голов»';
      else if (!(item.perHead > 0 && item.perHead <= 120)) item.note = 'Получается больше 120 кг на голову или 0 — проверьте поголовье';
      else {
        var dp = row.milkDp;
        var same = Math.abs(item.current - item.perHead) < 0.005 && (!dp || (dp.kg === item.kg && dp.heads === item.heads));
        item.state = item.current === null ? 'ok' : (same ? 'same' : 'replace');
        if (row.headsSource === 'prev') item.note = 'Поголовье взято с прошлого дня — проверьте';
        else if (Array.isArray(row.headsRange) && row.headsRange[0] !== row.headsRange[1]) item.note = 'Поголовье менялось за сутки — проверьте';
        if (row.incomplete) item.note = (item.note ? item.note + '. ' : '') + 'Без раздачи и СВ строка не сохранится';
      }
      return item;
    });
  }

  function admin(op, expected, fields, audit, secret, ownerSignal) {
    if (!expected || !expected.canManage || !onlineMatch(expected) || !current() ||
        expected.dbId !== snap.dbId || expected.epoch !== snap.epoch || expected.rev !== snap.rev) {
      return Promise.reject(new Error('Данные изменились. Откройте действие заново и проверьте журнал.'));
    }
    var body = Object.assign({ expectedDbId: expected.dbId, expectedEpoch: expected.epoch,
      expectedRev: expected.rev, confirm: true, author: audit.author, reason: audit.reason }, fields);
    var request = expected.quickProfile ? fetch(path + 'quick/key', {
      method: 'POST', cache: 'no-store', redirect: 'error', signal: ownerSignal,
      headers: { 'Content-Type': 'application/json', 'X-DairyPlan-Quick': '1' },
      body: JSON.stringify({ operation: op, body: body })
    }).then(function (res) {
      return res.json().then(function (reply) {
        if (!res.ok) {
          var err = new Error(reply.error || 'Сервер не подтвердил действие');
          err.status = res.status;
          throw err;
        }
        return reply;
      });
    }) : S.api(path + op, body, 12000, { 'X-DairyPlan-Admin': secret });
    return request.then(function (res) {
      if (!res.ok) throw new Error(res.error || 'Сервер не подтвердил действие');
      return res;
    });
  }

  function manualRun() {
    var s = current();
    return s && (runReply ? runReply.manualRun : s.manualRun);
  }

  function runBinding() {
    var s = current(), cfg = s && s.config;
    return cfg ? JSON.stringify([s.dbId, s.epoch, cfg.sourceId, cfg.sourceEpoch, cfg.streamId, cfg.scope]) : null;
  }

  function canRun() {
    var s = current(), previous = manualRun();
    return Boolean(s && Object.prototype.hasOwnProperty.call(s, 'manualRun') && s.config && !s.paused && s.mode !== 'off' &&
      !runPending && !(previous && /^(queued|running)$/.test(previous.status)));
  }

  function clearReuse() {
    reusedRun = null;
    if (reuseTimer !== null) cancel(reuseTimer);
    reuseTimer = null;
  }

  function runReuse() {
    var run = manualRun();
    if (!reusedRun || !run || run.runId !== reusedRun.runId) return null;
    return { seconds: reusedRun.until === null ? null : Math.max(0, Math.ceil((reusedRun.until - monotonic()) / 1000)) };
  }

  function tickReuse() {
    reuseTimer = null;
    var left = reusedRun && reusedRun.until - monotonic();
    if (left > 0) reuseTimer = later(tickReuse, left % 1000 || 1000);
    notify(false);
  }

  function run() {
    if (runPending) return runPending;
    if (!canRun()) return Promise.resolve();
    var s = current(), binding = runBinding();
    var previous = manualRun();
    previousRunId = previous && previous.runId;
    runError = '';
    var serverDate = NaN, receivedAt = monotonic();
    var request = S.api(path + 'run', {}, 12000, { 'X-DairyPlan-DbId': s.dbId, 'X-DairyPlan-Epoch': s.epoch }, function (headers) {
      serverDate = Date.parse(headers.get('Date'));
      receivedAt = monotonic();
    });
    runPending = request.then(function (res) {
      var currentBase = current();
      if (!onlineMatch(res) || !currentBase || res.dbId !== s.dbId || res.epoch !== s.epoch || binding !== runBinding()) return;
      if (!res.ok || !res.runId || !res.manualRun || res.manualRun.runId !== res.runId) throw new Error('Сервер не подтвердил запрос на обмен.');
      if (res.rev >= currentBase.rev && res.rev >= S.state.rev && !currentBase.paused && currentBase.mode !== 'off') {
        // Чтение, начатое до ответа POST, может ещё содержать предыдущую заявку.
        serial++;
        pending = null;
        runReply = res;
      }
      var latest = manualRun();
      if (latest && latest.runId === res.runId) {
        clearReuse();
        // Новая заявка из POST всегда queued. Иной статус принадлежит прежней заявке.
        if (res.manualRun.status !== 'queued' || res.runId === previousRunId) {
          var retryAt = res.manualRun.retryAt ? Date.parse(res.manualRun.retryAt) : Date.parse(res.manualRun.finishedAt) + 15000;
          var delay = retryAt - serverDate;
          var deadline = Number.isFinite(delay) ? receivedAt + Math.max(0, Math.min(delay, 15000)) : null;
          reusedRun = { runId: res.runId, dbId: res.dbId, epoch: res.epoch, until: deadline };
          var left = deadline === null ? 0 : deadline - monotonic();
          if (left > 0) reuseTimer = later(tickReuse, left % 1000 || 1000);
        }
      }
    }).catch(function (e) {
      if (onlineMatch(s) && (!current() || binding === runBinding())) {
        runError = e.status === 404 ? 'На сервере нет ручного запуска DairyPlan.' : e.message;
      }
    }).then(function () {
      runPending = null;
      notify(false);
      schedule();
    });
    notify(false);
    return runPending;
  }

  return {
    current: current, day: day, use: use, refresh: refresh, synced: synced, apply: apply, admin: admin, sameDatabase: onlineMatch,
    milkPlan: milkPlan,
    resume: function () { if (snap && !current()) replace(null, 'expired'); schedule(); },
    loadingDays: function () { return rangeChanged; },
    // Рабочий режим: экранам нужны дни всего их периода. Иначе значения в расчёты не идут — хватает показанных причин.
    live: function () { var s = current(); return s ? feeds(s) : wasLive; },
    run: run, canRun: canRun, runBinding: runBinding, contactState: contactState,
    manualRun: manualRun, runReuse: runReuse, runError: function () { return runError; }, runPending: function () { return Boolean(runPending); },
    // GET может вернуть новую заявку раньше задержанного ответа POST.
    awaitingRun: function () {
      var latest = manualRun();
      return Boolean(runPending && (!latest || latest.runId === previousRunId));
    },
    rangeDays: function () { return current() && !rangeChanged ? snap.days.slice() : []; },
    error: function () { return error; },
    onSignal: function (fn) { signal = fn; },
    history: function (date, slot) {
      var q = 'history?date=' + encodeURIComponent(date);
      var expected = current();
      if (slot !== undefined) q += '&slot=' + encodeURIComponent(slot);
      return S.api(path + q, null, 12000).then(function (h) {
        if (!h || !h.ok || (slot === undefined && (h.date !== date || !Array.isArray(h.sessions))) ||
            (slot !== undefined && !Array.isArray(h.events))) throw new Error('История DairyPlan недоступна.');
        if (!onlineMatch(h) || (expected && (expected.dbId !== h.dbId || String(expected.epoch) !== String(h.epoch)))) {
          throw new Error('База изменилась. Откройте историю снова.');
        }
        return h;
      });
    },
    start: function (fn, visible) {
      listener = fn;
      runVisible = visible;
      if (timer !== null) return;
      timer = setInterval(function () { if (!pending) refresh(); }, 20000);
      if (queued === null) refresh();
    }
  };
});
