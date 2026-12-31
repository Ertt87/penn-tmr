/* Экраны входа, главной панели и быстрого выбора ввода (телефон). */
(function (root) {
  'use strict';
  var T = root.TMR, S = root.Store, U = root.UI, V = root.Views, C = V._;
  var $ = U.$, $$ = U.$$, esc = U.esc, show = U.show, todayIso = U.todayIso;
  var nbsp = U.nbsp, cls = U.cls, tag = U.tag, cvClass = U.cvClass;

  var alertsExpanded = false;
  var onlyIssueGroups = false;
  var HOME_GROUPS_KEY = 'tmr.homeGroups';
  var closeHomeMenuClick = null, closeHomeMenuKey = null;

  function clearHomeMenuListeners() {
    if (typeof document === 'undefined' || !document.removeEventListener) return;
    if (closeHomeMenuClick) { document.removeEventListener('click', closeHomeMenuClick); closeHomeMenuClick = null; }
    if (closeHomeMenuKey) { document.removeEventListener('keydown', closeHomeMenuKey); closeHomeMenuKey = null; }
  }
  C.onReset(clearHomeMenuListeners);

  function loadHomeGroupFilter() {
    var saved = S.LS.get(HOME_GROUPS_KEY, null);
    if (!Array.isArray(saved)) return null;
    var out = [], seen = {};
    saved.forEach(function (g) {
      var s = String(g || '');
      if (s && !seen[s]) { seen[s] = true; out.push(s); }
    });
    return out;
  }

  function saveHomeGroupFilter(selectedArr, allGroups) {
    if (!Array.isArray(selectedArr)) {
      S.LS.set(HOME_GROUPS_KEY, null);
      return;
    }
    var selSet = {};
    selectedArr.forEach(function (g) { selSet[g] = true; });
    var hasAll = allGroups && allGroups.length > 0 && allGroups.every(function (g) { return !!selSet[g]; });
    S.LS.set(HOME_GROUPS_KEY, hasAll ? null : selectedArr.slice());
  }

  // Форма живёт до ухода с экрана. При синхронизации меняется только список имён.
  var disposeWho = null;
  C.onReset(function () {
    if (disposeWho) disposeWho();
    disposeWho = V.refreshWho = null;
  });

  function viewWho() {
    if (V.refreshWho) { V.refreshWho(); return; }
    var vEl = C.getView(), hash = root.location.hash;
    vEl.innerHTML = '<div><div class="hero"><h1>Здравствуйте!</h1><p></p></div>' +
      '<div class="card"><h2>Кто вносит данные</h2><div class="actions" id="who-list" style="margin-bottom:10px"></div>' +
      '<div class="add-row"><input type="text" id="who-new" placeholder="Имя и фамилия, например: Иванова А."><button class="btn btn-primary" type="button" id="who-add">Войти</button></div></div></div>';
    var input = $('#who-new'), add = $('#who-add'), list = $('#who-list');
    var users, press, dbId, epoch;
    function changedBase() {
      var s = S.state, i = s.info || {};
      return (dbId && (dbId !== s.dbId || (i.dbId && dbId !== i.dbId))) ||
        (epoch && (epoch !== s.epoch || (i.epoch && epoch !== String(i.epoch))));
    }
    function refresh() {
      var next = S.settings().users, reset = changedBase();
      if (reset) input.value = '';
      dbId = S.state.dbId;
      epoch = S.state.epoch;
      // Перестановка даже соседних кнопок способна сдвинуть цель до нативного click.
      if (press && (reset || (press.name && next.indexOf(press.name) < 0))) press.cancelled = true;
      if (press ? !press.cancelled : input.value.trim()) return;
      if (!reset && JSON.stringify(users) === JSON.stringify(next)) return;
      users = next;
      $('.hero p', vEl).textContent = users.length
        ? 'Выберите своё имя или введите новое — оно будет подписывать ваши записи. Пароль не нужен.'
        : 'Введите своё имя — оно будет подписывать ваши записи. Пароль не нужен.';
      list.hidden = !users.length;
      list.innerHTML = users.map(function (u) {
        return '<button class="btn" type="button" data-user="' + esc(u) + '">' + esc(u) + '</button>';
      }).join('');
      $$('[data-user]', list).forEach(function (b) { bind(b, b.dataset.user); });
    }
    function pick(button, saved) {
      if (!button.isConnected || S.state.user || document.hidden || root.location.hash !== hash) return;
      var p = press;
      press = null;
      if ((p && (p.cancelled || p.button !== button || p.value !== (saved || input.value))) || changedBase() ||
          (button !== add && (!saved || button.dataset.user !== saved || S.settings().users.indexOf(saved) < 0))) {
        refresh();
        return;
      }
      var name = saved || input.value;
      name = (name || '').trim();
      if (!name) { refresh(); S.toast('Введите имя'); return; }
      S.state.user = name;
      S.LS.set('tmr.user', name);
      S.ensureInList('users', name);
      S.updateUserBadge();
      if (root.App && root.App.render) root.App.render();
    }
    function cancel() {
      if (!press || press.cancelled) return;
      press.cancelled = true;
      refresh();
    }
    function pointerEnd(e) {
      if (!press || press.id !== e.pointerId) return;
      if (e.type === 'pointercancel' || !press.button.contains(document.elementFromPoint(e.clientX, e.clientY))) cancel();
    }
    function bind(button, saved) {
      function begin(id) {
        press = { button: button, name: saved, value: saved || input.value, id: id };
      }
      button.onpointerdown = function (e) {
        if (e.isPrimary && e.button === 0) begin(e.pointerId);
      };
      button.onkeydown = function (e) {
        if (e.key !== ' ' && e.key !== 'Enter') return;
        if (e.repeat) e.preventDefault();
        else begin();
      };
      button.onblur = function () { if (press && press.button === button && press.id === undefined) cancel(); };
      button.onclick = function () { pick(button, saved); };
    }
    function escape(e) { if (e.key === 'Escape') cancel(); }
    function hidden() { if (document.hidden) cancel(); }
    var events = { pointerup: pointerEnd, pointercancel: pointerEnd, blur: cancel, pagehide: cancel, keydown: escape };
    Object.keys(events).forEach(function (key) { root.addEventListener(key, events[key]); });
    document.addEventListener('visibilitychange', hidden);
    V.refreshWho = refresh;
    disposeWho = function () {
      Object.keys(events).forEach(function (key) { root.removeEventListener(key, events[key]); });
      document.removeEventListener('visibilitychange', hidden);
    };
    bind(add);
    input.onpointerdown = function (e) {
      if (e.isPrimary && e.button === 0) press = { button: input, id: e.pointerId };
    };
    input.onclick = function () { press = null; refresh(); };
    input.oninput = function () { if (!input.value.trim()) refresh(); };
    input.onkeydown = function (e) {
      if (e.key === 'Enter' && !e.repeat && !e.isComposing) { press = null; pick(add); }
    };
    refresh();
    if (!users.length) input.focus();
  }

  // Сводка по хозяйству нужна и экрану, и счётчику в меню — считается один раз на каждую версию данных.
  var snapKey = '', snapCache = null;
  function homeSnapshot(st, today) {
    var key = S.dataVer() + '|' + today;
    if (key !== snapKey) { snapCache = computeHomeSnapshot(st, today); snapKey = key; }
    return snapCache;
  }

  // Карточки «Диагностики» про раздачу корма: их причину плитка группы называет в строке «Потребление».
  var FEED_CARDS = ['MIXER_IDLE', 'MISSED', 'FEWER', 'UNDERFED', 'SHIFT', 'NORM_CUT', 'SCALES'];

  function computeHomeSnapshot(st, today) {
    var allSessions = S.sessions(), dmRecs = S.dms(), intakeRecs = S.intakes(), walkRecs = S.walks(), manureRecs = S.manures();
    var intakeAll = S.intakeFixed ? S.intakeFixed(today) : S.intakeAllCalc();
    var intakeMap = {};
    intakeAll.forEach(function (c) {
      var g = c.row.group;
      if (!g) return;
      var prev = intakeMap[g];
      if (!prev || (c.row.date || '') > (prev.row.date || '')) intakeMap[g] = c;
    });

    var tmrByGroup = {}, tmrLastDay = {};
    allSessions.forEach(function (r) {
      var g = r.data.group;
      if (!g || (r.data.kind || 'TMR') !== 'TMR' || !r.data.date) return;
      var c = T.sessionCalc(r.data, st);
      if (c.n <= 0) return;
      if (!tmrLastDay[g]) tmrLastDay[g] = { date: r.data.date, items: [] };
      if (r.data.date === tmrLastDay[g].date) tmrLastDay[g].items.push({ rec: r, s: r.data, c: c });
    });
    Object.keys(tmrLastDay).forEach(function (g) {
      var agg = T.siftDay(tmrLastDay[g].items, st);
      if (agg) tmrByGroup[g] = { rec: agg.items[agg.items.length - 1].rec, calc: agg.c };
    });

    var walkByGroup = {};
    walkRecs.forEach(function (r) {
      var g = r.data.group;
      if (!g || walkByGroup[g]) return;
      var c = T.walkCalc(r.data, st);
      if (c.valid) walkByGroup[g] = { rec: r, calc: c };
    });

    var manureByGroup = {};
    manureRecs.forEach(function (r) {
      var g = r.data.group;
      if (!g || manureByGroup[g]) return;
      var c = T.manureCalc(r.data, st);
      if (c.valid) manureByGroup[g] = { rec: r, calc: c };
    });

    var allGroups = [];
    var pushGroup = function (g) { if (g && allGroups.indexOf(g) < 0) allGroups.push(g); };
    st.groups.forEach(pushGroup);
    Object.keys(tmrByGroup).forEach(pushGroup);
    intakeRecs.forEach(function (r) { pushGroup(r.data.group); });
    walkRecs.forEach(function (r) { pushGroup(r.data.group); });
    manureRecs.forEach(function (r) { pushGroup(r.data.group); });
    dmRecs.forEach(function (r) {
      if (r.data.crop === 'Готовый TMR') {
        var g = r.data.group || (S.findFeed(r.data.feed) && S.findFeed(r.data.feed).group) || '';
        pushGroup(g);
      }
    });

    var dmItems = T.dmBoard(dmRecs, st, today);
    var forageItems = dmItems.filter(function (x) { return x.crop !== 'Готовый TMR'; });
    var todayIntakeGroups = intakeRecs.filter(function (r) { return r.data.date === today && r.data.group; }).length;
    var hasIntakeToday = todayIntakeGroups > 0;
    var hasAny = Boolean(allSessions.length || dmRecs.length || intakeRecs.length || walkRecs.length || manureRecs.length || allGroups.length || forageItems.length);

    var agoLabel = function (iso) {
      if (!iso) return '';
      var days = T.dayNum(today) - T.dayNum(iso);
      if (!T.isNum(days)) return T.ruDate(iso);
      return days === 0 ? 'сегодня' : days === 1 ? 'вчера' : (days > 0 && days <= 60 ? days + '\u00A0дн. назад' : T.ruDate(iso));
    };

    var alerts = [], intakeAlerts = {}, cardLevel = {}, feedCause = {}, siftHits = {};
    var diag = S.diagnose(14, today);
    // Карточка объединяет группы, но для каждой строки нужны её дата, причина и уровень клетки.
    // Просев в уровень плитки здесь не берём: о нём судит правило самой плитки.
    diag.roots.forEach(function (root) {
      root.groups.forEach(function (hit) {
        if (root.code === 'SIFT') { siftHits[hit.group] = hit; return; }
        var cell = diag.cells[hit.group + '|' + hit.date];
        // Пометки о весах цвета не имеют — тогда уровень карточки. Простой миксера — одно событие на многие группы:
        // выше «проверить» он плитку не поднимает, красный остаётся за причинами самой группы.
        var reason = cell && cell.reasons.filter(function (r) { return r.code === root.code; })[0];
        var idle = root.code === 'MIXER_IDLE';
        var level = idle ? 'warn' : (reason && reason.level !== 'info' ? reason.level : root.level);
        if (cardLevel[hit.group] !== 'bad') cardLevel[hit.group] = level;
        var was = feedCause[hit.group];
        // Своя красная причина называется вместо простоя, даже если это остатки
        if (FEED_CARDS.indexOf(root.code) >= 0 || (level === 'bad' && was && was.idle)) {
          if (!was || (was.level !== 'bad' && level === 'bad') || (was.level === level && hit.date > was.date)) {
            feedCause[hit.group] = { level: level, date: hit.date, name: root.name, text: hit.text, idle: idle };
          }
        }
        if (root.code !== 'ATE_LESS' && root.code !== 'LEFTOVERS') return;
        var alert = {
          cls: level, day: T.dayNum(hit.date),
          href: '#/intake', intakeDate: hit.date, text: hit.group + ' · ' + T.ruDate(hit.date) + ' · ' + hit.text,
          act: 'В ведомость →'
        };
        alerts.push(alert);
        var previous = intakeAlerts[hit.group];
        if (!previous || (previous.cls !== 'bad' && alert.cls === 'bad') || (previous.cls === alert.cls && alert.day > previous.day)) {
          intakeAlerts[hit.group] = alert;
        }
      });
    });
    var adjItems = dmItems.filter(function (x) { return x.needsAdj; });
    adjItems.forEach(function (x) {
      var lc = x.last.calc, ld = x.last.data;
      alerts.push({
        cls: 'bad',
        day: T.dayNum(ld.date),
        href: '#/dm/' + encodeURIComponent(x.name),
        text: x.name + ': обновить СВ в Kepler · ' + T.fix(lc.dm, 1) + ' vs ' + T.fix(lc.rationDm, 1) + '\u00A0% (' + T.signed(lc.delta, 1) + '\u00A0п.п.) · ' + agoLabel(ld.date),
        act: 'В СВ →'
      });
    });
    var recent = function (date) { return T.dayNum(today) - T.dayNum(date) <= 14; };
    // Тревога о просеве: what — что не так, m — замес, о котором она (запись и расчёт), sort — итог с сортировкой или пусто.
    var siftAlert = function (g, what, date, m, sort, cv) {
      var det = [];
      if (T.isNum(cv)) det.push('CV\u00A0' + T.fix(cv, 1) + '\u00A0% (> ' + T.fmt(st.p.cvLimit, 0) + ')');
      if (m.s.mixer) det.push(m.s.mixer + (m.c.mixerFill ? ' (' + T.fmt(m.c.mixerFill.fillPct, 0) + '\u00A0%)' : ''));
      if (sort) det.push(sort.replace(/^Сортировка:\s*/, ''));
      alerts.push({
        cls: 'bad', day: T.dayNum(date), href: '#/group/' + encodeURIComponent(g),
        text: g + ': ' + what + (det.length ? ' · ' + det.join(' · ') : '') + ' · ' + agoLabel(date), act: 'Группа →'
      });
    };
    allGroups.forEach(function (g) {
      var tm = tmrByGroup[g];
      var sort = tm && recent(tm.rec.data.date) && /^Сортировка/.test(tm.calc.sort || '') ? tm.calc.sort : '';
      // Неоднородность — только у групп карточки: нормальный просев этой группы или миксера тревогу снимает.
      var hit = siftHits[g], sameDay = false;
      if (hit && recent(hit.date)) {
        var sf = diag.cells[g + '|' + hit.date].sift;
        sameDay = Boolean(tm && tm.rec.data.date === hit.date);
        siftAlert(g, 'смешивание неоднородно', hit.date, sf, sameDay ? sort : '', sf.c.worst);
      }
      if (sort && !sameDay) siftAlert(g, 'сортировка корма', tm.rec.data.date, { s: tm.rec.data, c: tm.calc }, sort, null);
      var wk = walkByGroup[g];
      if (wk) {
        var dWk = T.dayNum(today) - T.dayNum(wk.rec.data.date);
        if (dWk <= 7 && (wk.calc.level === 'bad' || wk.calc.varied)) {
          var wParts = [];
          if (wk.calc.hasRum && wk.calc.rumVerdict !== 'В норме') wParts.push('жвачка ' + T.fmt(wk.calc.rumPct, 0) + '\u00A0% (≥\u00A0' + T.fmt(wk.calc.rumTarget, 0) + ')');
          if (wk.calc.bolusFl === -2) wParts.push('жеваний ' + T.fmt(wk.calc.chewsPerBolus, 0) + ' (<\u00A0' + T.fmt(wk.calc.bolusWarn, 0) + ')');
          if (wk.calc.hasScore && (wk.calc.varied || wk.calc.scoreVerdict !== 'В норме')) {
            wParts.push('навоз ' + T.fmt(wk.calc.scoreAvg, 1) + '\u00A0б. (' + T.fmt(wk.calc.scoreNorm[0], 1) + '–' + T.fmt(wk.calc.scoreNorm[1], 1) +
              (wk.calc.varied ? '; разброс' : (T.isNum(wk.calc.loosePct) && wk.calc.loosePct >= 20 ? '; 1–2\u00A0б. ' + T.fmt(wk.calc.loosePct, 0) + '\u00A0%' : '')) + ')');
          }
          if (wParts.length) {
            alerts.push({
              cls: wk.calc.level === 'bad' ? 'bad' : 'warn',
              day: T.dayNum(wk.rec.data.date),
              href: '#/group/' + encodeURIComponent(g),
              text: g + ': обход — ' + wParts.join(', ') + ' · ' + agoLabel(wk.rec.data.date),
              act: 'Группа →'
            });
          }
        }
      }
      var mn = manureByGroup[g];
      if (mn) {
        var dMn = T.dayNum(today) - T.dayNum(mn.rec.data.date);
        if (dMn <= 14 && T.manureOff(mn.calc)) {
          var mnParts = [], mnN = mn.calc.norms || [st.m.topMax, st.m.midMax, st.m.botMin];
          if (mn.calc.fl[0]) mnParts.push('верх ' + T.fmt(mn.calc.p[0], 1) + '\u00A0% (>\u00A0' + T.fmt(mnN[0], 0) + ')');
          if (mn.calc.fl[1]) mnParts.push('сред ' + T.fmt(mn.calc.p[1], 1) + '\u00A0% (>\u00A0' + T.fmt(mnN[1], 0) + ')');
          if (mn.calc.fl[2]) mnParts.push('низ ' + T.fmt(mn.calc.p[2], 1) + '\u00A0% (<\u00A0' + T.fmt(mnN[2], 0) + ')');
          if (mn.calc.starchHigh) mnParts.push('крахмал ' + T.fmt(mn.rec.data.starch, 1) + '\u00A0% (>\u00A0' + T.fmt(st.m.starchMax, 0) + ')');
          if (mn.calc.marks && mn.calc.marks.length) mnParts.push(mn.calc.marks.slice(0, 2).join(', '));
          alerts.push({
            cls: 'bad',
            day: T.dayNum(mn.rec.data.date),
            href: '#/group/' + encodeURIComponent(g),
            text: g + ': навоз — ' + (mnParts.length ? mnParts.join(', ') : mn.calc.verdict.toLowerCase()) + ' · ' + agoLabel(mn.rec.data.date),
            act: 'Группа →'
          });
        }
      }
    });
    // Перегруз берём из клеток «Диагностики»: там учтены и замесы Kepler, и ведомость, и исправность весов.
    var overloads = {};
    diag.cellList.forEach(function (c) {
      var age = T.dayNum(today) - T.dayNum(c.date);
      if (!(age >= 0 && age < 3)) return;
      var reason = c.reasons.filter(function (r) { return r.code === 'OVERLOAD'; })[0];
      if (!reason) return;
      var key = c.date + '|' + c.mixer;
      var o = overloads[key] || (overloads[key] = { date: c.date, mixer: c.mixer || 'Миксер', groups: [] });
      if (!o.reason || reason.fill > o.reason.fill) o.reason = reason;
      o.groups.push(c.group);
    });
    Object.keys(overloads).forEach(function (k) {
      var o = overloads[k];
      var grpTxt = o.groups.slice(0, 2).join(', ') + (o.groups.length > 2 ? ' +' + (o.groups.length - 2) : '');
      alerts.push({
        cls: o.reason.level, day: T.dayNum(o.date), href: '#/intake', intakeDate: o.date,
        text: o.mixer + ' · ' + o.reason.text + ' · ' + grpTxt + ' · ' + agoLabel(o.date),
        act: 'В ведомость →'
      });
    });
    var staleItems = dmItems.filter(function (x) { return !x.needsAdj && x.stale; });
    if (staleItems.length) {
      var stPreview = staleItems.slice(0, 4).map(function (x) {
        return x.name + (x.daysAgo !== null ? ' (' + x.daysAgo + '\u00A0дн.)' : ' (нет зам.)');
      }).join(', ') + (staleItems.length > 4 ? ' и ещё ' + (staleItems.length - 4) : '');
      alerts.push({
        cls: 'warn',
        day: -1,
        href: '#/dm/' + encodeURIComponent(staleItems[0].name),
        text: 'Замер СВ (> ' + st.dm.remindDays + '\u00A0дн.): ' + stPreview,
        act: 'Замерить →'
      });
    }
    if (intakeRecs.length && !hasIntakeToday) {
      var lastIDate = intakeRecs[0] && intakeRecs[0].data ? intakeRecs[0].data.date : '';
      alerts.push({
        cls: 'warn',
        day: -2,
        href: '#/intake',
        intakeDate: today,
        text: 'Потребление корма за сегодня не внесено' + (lastIDate ? ' (посл. ' + agoLabel(lastIDate) + ')' : ''),
        act: 'Внести →'
      });
    }
    alerts.sort(function (a, b) {
      var wa = a.cls === 'bad' ? 0 : 1, wb = b.cls === 'bad' ? 0 : 1;
      if (wa !== wb) return wa - wb;
      return (b.day || 0) - (a.day || 0);
    });
    return {
      allSessions: allSessions, dmRecs: dmRecs, intakeRecs: intakeRecs, walkRecs: walkRecs, manureRecs: manureRecs,
      cells: diag.cells, cardLevel: cardLevel, feedCause: feedCause, siftHits: siftHits, intakeAlerts: intakeAlerts, intakeMap: intakeMap, tmrByGroup: tmrByGroup, walkByGroup: walkByGroup, manureByGroup: manureByGroup,
      allGroups: allGroups, dmItems: dmItems, forageItems: forageItems, adjItems: adjItems, staleItems: staleItems,
      todayIntakeGroups: todayIntakeGroups, hasIntakeToday: hasIntakeToday, hasAny: hasAny,
      agoLabel: agoLabel, alerts: alerts
    };
  }

  function countHomeAlerts() {
    var st = S.settings(), today = todayIso();
    var snap = homeSnapshot(st, today);
    var bad = snap.alerts.filter(function (a) { return a.cls === 'bad'; }).length;
    return { total: snap.alerts.length, bad: bad, warn: snap.alerts.length - bad };
  }

  function viewHome() {
    var st = S.settings(), today = todayIso(), vEl = C.getView();
    var snap = homeSnapshot(st, today);
    var allSessions = snap.allSessions, dmRecs = snap.dmRecs, intakeRecs = snap.intakeRecs;
    var walkRecs = snap.walkRecs, manureRecs = snap.manureRecs;
    var intakeMap = snap.intakeMap, tmrByGroup = snap.tmrByGroup, walkByGroup = snap.walkByGroup, manureByGroup = snap.manureByGroup;
    var allGroups = snap.allGroups, forageItems = snap.forageItems, adjItems = snap.adjItems, staleItems = snap.staleItems;
    var agoLabel = snap.agoLabel, alerts = snap.alerts, hasAny = snap.hasAny;

    var quickActions = '<div class="hero-actions only-phone">' +
      '<a class="hero-act" href="#/new">＋ Просев корма</a>' +
      '<a class="hero-act" href="#/dm">СВ кормов</a>' +
      '<a class="hero-act" href="#/intake">Потребление</a>' +
      '<a class="hero-act" href="#/walk">Обход группы</a>' +
      '<a class="hero-act" href="#/manure">Промывка навоза</a></div>';

    var html = '<div class="fade-in"><div class="hero"><div class="hero-top"><div><h1>' + (hasAny ? 'Сводка по ферме' : 'Анализ кормления') + '</h1>' +
      '<p>' + (hasAny ? 'Данные на ' + esc(T.ruDate(today)) + ' и оперативный контроль.' : 'Просев корма, сухое вещество ям и TMR, потребление, обход групп и промывка навоза в одной базе.') + '</p></div>' +
      (hasAny ? '<div class="hero-desktop-acts"><a class="btn btn-corn" href="#/new">＋ Просев корма</a><a class="btn hero-btn" href="#/intake">Потребление</a></div>' : '') +
      '</div>' + quickActions + '</div>';

    if (!hasAny) {
      clearHomeMenuListeners();
      html += '<div class="card"><h2>С чего начать</h2><ol class="steps">' +
        '<li>Откройте «Настройки» и добавьте группы коров и основные корма (траншеи, рукава, партии).</li>' +
        '<li>Вносите замеры СВ силоса, сенажа и готового TMR — приложение подскажет, когда пора обновить СВ в Kepler.</li>' +
        '<li>Просевайте корм и остатки, фиксируйте потребление, обход группы (жвачка + балл навоза) и промывку — картина по каждой группе соберётся сама.</li>' +
        '</ol><a class="btn" href="#/help">Открыть методику</a></div>' +
        '<div class="actions" style="margin-top:16px"><a class="btn btn-ghost" href="#/settings">Настройки</a><a class="btn btn-ghost" href="#/summary">Сравнение групп</a></div>';
      vEl.innerHTML = html + '</div>';
      return;
    }

    var groupItems = [], groupCardsMap = {};
    var typeCounts = {};
    var goodGroupsCnt = 0, warnGroupsCnt = 0, badGroupsCnt = 0, withDataCnt = 0;

    if (allGroups.length) {
      allGroups.forEach(function (g) {
        var ic = intakeMap[g], tm = tmrByGroup[g], wk = walkByGroup[g], mn = manureByGroup[g];
        var tmrDm = S.latestTmrDm ? S.latestTmrDm(g, today) : null;
        var gType = T.groupTypeFor(g, st);
        typeCounts[gType] = (typeCounts[gType] || 0) + 1;

        // Числа — из клетки «Диагностики» за день последней строки: раздача по загрузке или исправленная — «≈».
        // Клетка без расчёта — раздача неизвестна или загружена не вся. Нет клетки за этот день — числа ведомости.
        var cell = ic && snap.cells[g + '|' + ic.row.date], calc = cell ? cell.intake : (ic && ic.noFeed ? null : ic);
        var approx = (cell && cell.feed && cell.feed.est) || (ic && ic.fix && (ic.fix.kind === 'load' || ic.fix.kind === 'est')) ? '≈\u00A0' : '';
        var noFeedMain = (cell && cell.feed && cell.feed.unknown) || (ic && ic.fix && ic.fix.kind === 'unknown') ? 'раздача неизвестна'
          : ((cell && cell.feed && cell.feed.part) || (ic && ic.fix && ic.fix.kind === 'part') ? 'раздача не вся' : 'вес не подтв.');
        var intakeMain = !ic ? '—' : (!calc ? noFeedMain
          : (T.isNum(calc.dmi) ? approx + T.fix(calc.dmi, 1) + '\u00A0кг СВ' : (T.isNum(calc.feddm) ? approx + 'розд. ' + T.fix(calc.feddm, 1) + '\u00A0кг' : '—')));
        var intakeFeSub = ic && T.isNum(ic.fe) ? 'FE\u00A0' + T.fmt(ic.fe, 2) + ' · ' : '';
        var intakeSub = ic ? (intakeFeSub + (calc && T.isNum(calc.refpct) ? 'ост. ' + approx + T.fix(calc.refpct, 1) + '\u00A0% · ' : '') + (ic.mixerFill ? 'микс. ' + T.fmt(ic.mixerFill.pct, 0) + '\u00A0% · ' : '') + agoLabel(ic.row.date)) : 'не вносили';
        var cause = snap.feedCause[g], causeName = cause ? cause.name.charAt(0).toLowerCase() + cause.name.slice(1) : '';
        var intakeAlert = snap.intakeAlerts[g], intakeCls = intakeAlert ? ' t-' + intakeAlert.cls : '';

        var dmMain = tmrDm ? T.fix(tmrDm.dm, 1) + '\u00A0%' : '—';
        var dmSub = tmrDm ? (tmrDm.source === 'СВ кормов' ? 'СВ кормов · ' : 'из просева · ') + agoLabel(tmrDm.date) : 'не мерили';

        var siftMain = tm ? (tm.calc.struct === 'В норме' ? 'Структура в норме' : nbsp(tm.calc.struct)) : '—';
        var siftSub = tm ? ((tm.calc.unif !== '—' ? (T.isNum(tm.calc.worst) ? 'CV ' + T.fix(tm.calc.worst, 1) + '\u00A0% · ' : tm.calc.unif.toLowerCase() + ' · ') : '') + agoLabel(tm.rec.data.date)) : 'не сеяли';
        var siftCls = tm ? (cls(tm.calc.unif) === 'bad' || cls(tm.calc.struct) === 'bad' ? ' t-bad' : (cls(tm.calc.sort) === 'bad' ? ' t-warn' : '')) : '';

        var manMain = mn ? mn.calc.verdict : '—';
        var manSub = mn ? ((T.isNum(mn.rec.data.starch) ? 'крахмал ' + T.fmt(mn.rec.data.starch, 1) + '\u00A0% · ' : '') + agoLabel(mn.rec.data.date)) : 'не промывали';
        var manCls = mn && T.manureOff(mn.calc) ? ' t-bad' : '';

        var walkMain = '—', walkSub = 'не проводили', walkCls = '';
        if (wk) {
          var wc = wk.calc, wp = [], ws = [];
          if (wc.hasRum) { wp.push('жвачка ' + T.fix(wc.rumPct, 0) + '\u00A0%'); if (wc.rumVerdict !== 'В норме') ws.push(wc.rumVerdict.toLowerCase()); }
          if (wc.hasScore) { wp.push('навоз ' + T.fix(wc.scoreAvg, 2) + '\u00A0б.'); if (wc.scoreVerdict !== 'В норме') ws.push(wc.scoreVerdict.toLowerCase()); }
          walkMain = wp.join(' · ') || '—';
          walkSub = (ws.length ? ws.join(', ') : 'в норме') + ' · ' + agoLabel(wk.rec.data.date);
          walkCls = wc.level === 'bad' ? ' t-bad' : (wc.level === 'warn' ? ' t-warn' : '');
        }

        var card = snap.cardLevel[g];
        // Открытая карточка просева — тоже «смешивание неоднородно», даже если после неё был замер с одной пробой
        var isBad = Boolean(snap.siftHits[g]) || (tm && (cls(tm.calc.unif) === 'bad' || cls(tm.calc.sort) === 'bad')) ||
          (wk && wk.calc.level === 'bad') ||
          (mn && T.manureOff(mn.calc)) ||
          card === 'bad';
        var isWarn = (tm && (cls(tm.calc.struct) === 'bad' || T.dayNum(today) - T.dayNum(tm.rec.data.date) > 14)) ||
          (wk && wk.calc.level === 'warn') ||
          card === 'warn';
        var hasData = Boolean(ic || tmrDm || tm || wk || mn || card || snap.siftHits[g]);
        if (hasData) withDataCnt++;
        var gLevel = isBad ? 'bad' : isWarn ? 'warn' : hasData ? 'good' : '';
        if (gLevel === 'bad') badGroupsCnt++;
        else if (gLevel === 'warn') warnGroupsCnt++;
        else if (gLevel === 'good') goodGroupsCnt++;

        var gTag = isBad ? '<span class="tag bad">критично</span>' : isWarn ? '<span class="tag warn">проверить</span>' : hasData ? '<span class="tag good">в норме</span>' : '<span class="tag">нет данных</span>';
        var gTypeLbl = T.GROUP_TYPE_LABEL[gType] || 'Дойные';

        var cardHtml = '<a class="card group-card ' + gLevel + '" href="#/group/' + encodeURIComponent(g) + '">' +
          '<h2><span class="gc-title"><span>' + esc(g) + '</span><span class="gc-type">' + esc(gTypeLbl) + '</span></span>' + gTag + '</h2>' +
          '<div class="gm-grid">' +
          '<div class="gm-cell"><span>Потребление</span><b class="' + intakeCls + '">' + esc(intakeMain) + '</b><small title="' + esc(intakeSub) + '">' + esc(intakeSub) + '</small>' +
          // Цвет — на вложенном span: у самого small его перебивает правило .gm-cell > small
          (cause ? '<small style="white-space:normal" title="' + esc(cause.text) + '"><span class="t-' + cause.level + '">' + esc(causeName) + '</span> · ' + esc(agoLabel(cause.date)) + '</small>' : '') + '</div>' +
          '<div class="gm-cell"><span>СВ TMR</span><b>' + esc(dmMain) + '</b><small title="' + esc(dmSub) + '">' + esc(dmSub) + '</small></div>' +
          '<div class="gm-cell"><span>Просев TMR</span><b class="' + siftCls + '">' + esc(siftMain) + '</b><small title="' + esc(siftSub) + '">' + esc(siftSub) + '</small></div>' +
          '<div class="gm-cell"><span>Промывка</span><b class="' + manCls + '">' + esc(manMain) + '</b><small title="' + esc(manSub) + '">' + esc(manSub) + '</small></div>' +
          '</div>' +
          '<div class="gm-walk"><span class="muted">Обход: <b class="' + walkCls + '">' + esc(walkMain) + '</b></span><small class="muted">' + esc(walkSub) + '</small></div>' +
          '</a>';
        var item = {
          name: g,
          type: gType,
          typeLabel: gTypeLbl,
          level: gLevel,
          cardHtml: cardHtml
        };
        groupItems.push(item);
        groupCardsMap[g] = item;
      });
    }

    var badCnt = alerts.filter(function (a) { return a.cls === 'bad'; }).length;
    var warnCnt = alerts.length - badCnt;
    var countParts = [];
    if (badCnt) countParts.push('критично:\u00A0' + badCnt);
    if (warnCnt) countParts.push('проверить:\u00A0' + warnCnt);
    var lastIDate = intakeRecs[0] && intakeRecs[0].data ? intakeRecs[0].data.date : '';
    var kpiGrpLvl = badGroupsCnt ? 'bad' : (warnGroupsCnt ? 'warn' : (goodGroupsCnt ? 'good' : ''));
    var kpiAlertLvl = badCnt ? 'bad' : (warnCnt ? 'warn' : 'good');
    var kpiDmLvl = adjItems.length ? 'bad' : (staleItems.length ? 'warn' : 'good');
    var kpiIntLvl = snap.hasIntakeToday ? 'good' : (intakeRecs.length ? 'warn' : '');
    // Пустое место — это не ноль и не «всё в порядке»: если замеров нет неделю, так и пишем.
    var lastData = '';
    [allSessions, dmRecs, intakeRecs, walkRecs, manureRecs].forEach(function (recs) {
      recs.forEach(function (r) { if (r.data.date && r.data.date > lastData && r.data.date <= today) lastData = r.data.date; });
    });
    var sinceTxt = lastData ? 'с ' + T.ruDate(lastData) : 'записей ещё нет';
    var noFresh = !alerts.length && (!lastData || T.dayNum(today) - T.dayNum(lastData) > 7);
    var noDm = !dmRecs.length;
    if (noFresh) kpiAlertLvl = '';
    if (noDm) kpiDmLvl = '';

    html += '<div class="home-kpis">' +
      '<button type="button" class="home-kpi ' + kpiGrpLvl + '" id="kpi-groups"><span>Группы в норме</span><b>' +
      (withDataCnt ? (goodGroupsCnt + ' из ' + withDataCnt) : 'нет данных') + '</b><small>' +
      (badGroupsCnt || warnGroupsCnt ? ('критично: ' + badGroupsCnt + ' · проверить: ' + warnGroupsCnt) : (withDataCnt ? 'все проверенные в норме' : (allGroups.length ? sinceTxt : 'группы не заведены'))) + '</small></button>' +
      '<button type="button" class="home-kpi ' + kpiAlertLvl + '" id="kpi-alerts"><span>Требует внимания</span><b>' + (noFresh ? 'нет данных' : alerts.length) + '</b><small>' +
      (noFresh ? sinceTxt : (countParts.length ? countParts.join(' · ') : 'отклонений нет')) + '</small></button>' +
      '<a class="home-kpi ' + kpiDmLvl + '" href="#/dm"><span>СВ для Kepler</span><b>' +
      (noDm ? 'нет данных' : (adjItems.length ? (adjItems.length + '\u00A0к обновл.') : (staleItems.length ? ('>' + st.dm.remindDays + ' дн.: ' + staleItems.length) : 'Актуально'))) + '</b><small>' +
      (noDm ? 'замеров СВ ещё не было' : (adjItems.length ? 'пора внести в рацион' : (staleItems.length ? 'давно не мерили' : (forageItems.length ? 'все корма в допуске' : 'перейти в СВ кормов')))) + '</small></a>' +
      '<a class="home-kpi ' + kpiIntLvl + '" href="#/intake"><span>Потребление</span><b>' +
      (snap.todayIntakeGroups ? ('сегодня ' + snap.todayIntakeGroups + '\u00A0гр.') : (lastIDate ? 'Не внесено' : 'нет данных')) + '</b><small>' +
      (lastIDate ? ('посл. ввод: ' + agoLabel(lastIDate)) : 'внести за сутки') + '</small></a>' +
      '</div>';

    if (alerts.length) {
      var visibleAlerts = alertsExpanded ? alerts : alerts.slice(0, 6);
      html += '<div class="card" id="home-alerts-sec"><h2><span>Требует внимания <small>' + alerts.length + (countParts.length ? ' (' + countParts.join(' · ') + ')' : '') + '</small></span><a class="link-pill" style="text-decoration:none" href="#/diag">Матрица и причины →</a></h2><div class="alert-list">' +
        visibleAlerts.map(function (a) {
          return '<a class="alert-row ' + a.cls + '" href="' + a.href + '"' + (a.intakeDate ? ' data-intake-date="' + esc(a.intakeDate) + '"' : '') + '><span class="alert-txt">' + esc(a.text) + '</span><span>' + esc(a.act) + '</span></a>';
        }).join('') + '</div>' +
        (alerts.length > 6 ? '<button class="btn btn-sm btn-block alert-toggle" type="button" id="alerts-toggle">' +
          (alertsExpanded ? 'Свернуть до 6' : 'Показать все (ещё ' + (alerts.length - 6) + ')') + '</button>' : '') +
        '</div>';
    }

    if (allGroups.length) {
      var savedFilter = loadHomeGroupFilter();
      var selectedMap = {};
      if (savedFilter === null) {
        allGroups.forEach(function (g) { selectedMap[g] = true; });
      } else {
        var fSet = {};
        savedFilter.forEach(function (g) { fSet[g] = true; });
        allGroups.forEach(function (g) { if (fSet[g]) selectedMap[g] = true; });
      }

      var presentTypes = T.GROUP_TYPES.filter(function (gt) { return (typeCounts[gt[0]] || 0) > 0; });
      var typeBtnsHtml = presentTypes.length >= 2 ? presentTypes.map(function (gt) {
        return '<button type="button" class="link-pill" data-hgrp-type="' + esc(gt[0]) + '" title="' +
          esc('Отметить или снять все группы типа «' + gt[1] + '» (' + typeCounts[gt[0]] + ')') + '">' +
          esc(gt[1]) + '</button>';
      }).join('') : '';

      var menuItemsHtml = groupItems.map(function (it) {
        var on = !!selectedMap[it.name];
        return '<label class="home-grp-item">' +
          '<input type="checkbox" data-hgrp="' + esc(it.name) + '"' + (on ? ' checked' : '') + '>' +
          '<span class="home-grp-dot ' + esc(it.level) + '" aria-hidden="true"></span>' +
          '<span class="home-grp-name">' + esc(it.name) + '</span>' +
          '<small class="muted">' + esc(it.typeLabel) + '</small></label>';
      }).join('');

      html += '<div class="sec-head home-groups-head" id="home-groups-sec"><h2>Группы коров <small class="muted" style="font:400 13px var(--body)">нажмите на карточку для подробностей</small></h2>' +
        '<div class="home-groups-ctrl">' +
        '<button type="button" class="link-pill' + (onlyIssueGroups ? ' is-on' : '') + '" id="home-grp-issues" hidden>С замечаниями</button>' +
        '<div class="home-grp-dd" id="home-grp-dd">' +
        '<button type="button" class="btn btn-sm home-grp-btn" id="home-grp-btn" aria-expanded="false" aria-haspopup="true" title="Выбрать группы, карточки которых отображаются на главной"><span id="home-grp-lbl"></span> <span aria-hidden="true">▾</span></button>' +
        '<div class="home-grp-menu" id="home-grp-menu" hidden>' +
        '<div class="home-grp-tools">' +
        '<button type="button" class="link-pill" data-hgrp-act="all">Все</button>' +
        '<button type="button" class="link-pill" data-hgrp-act="none">Сбросить</button>' +
        typeBtnsHtml +
        '</div>' +
        '<div class="home-grp-list">' + menuItemsHtml + '</div>' +
        '<div class="home-grp-foot"><span class="small muted" id="home-grp-stat"></span>' +
        '<button type="button" class="btn btn-sm btn-primary" id="home-grp-done">Готово</button></div>' +
        '</div></div>' +
        '<a class="link-pill" style="text-decoration:none" href="#/summary">Сравнение групп →</a>' +
        '</div></div>' +
        '<div id="home-groups-wrap"></div>';
    }

    if (forageItems.length) {
      html += '<div class="sec-head"><h2>Ямы и основные корма <small class="muted" style="font:400 13px var(--body)">контроль СВ</small></h2>' +
        '<a class="link-pill" style="text-decoration:none" href="#/dm">Все замеры СВ →</a></div><div class="dm-cards">';
      forageItems.slice(0, 6).forEach(function (it) {
        var level = it.needsAdj ? 'bad' : (it.stale ? 'warn' : (it.last ? 'good' : ''));
        var stTxt = it.crop + (it.storage ? ' · ' + (T.DM_STORAGE_LABEL[it.storage] || it.storage) : '');
        var ago = it.daysAgo === null ? 'ещё не замеряли' : agoLabel(it.last.data.date);
        var rightTag = it.last ? C.dmOpTag(it.last.calc, it.last.data) : '<span class="tag">нет замеров</span>';
        html += '<a class="dm-card ' + level + '" style="text-decoration:none;color:inherit" href="#/dm/' + encodeURIComponent(it.name) + '">' +
          '<div class="dm-card-head"><b>' + esc(it.name) + '</b><span class="dm-card-val">' + (it.last ? T.fix(it.last.calc.dm, 1) + '\u00A0%' : '—') + '</span></div>' +
          '<div class="dm-card-meta">' + esc(stTxt) + '</div>' +
          '<div class="dm-card-meta">' + esc(ago) + (T.isNum(it.rationDm) ? ' · в рационе ' + T.fix(it.rationDm, 1) + '\u00A0%' : '') + '</div>' +
          '<div class="item-tags" style="margin-top:4px">' + rightTag + '</div></a>';
      });
      html += '</div>';
    }

    // Показать нужно пять последних записей — остальные годы журнала не перебираем.
    var FEED_N = 5, feedEvents = [];
    var addRecent = function (recs, build) {                     // recs — от новых к старым
      var cnt = 0, edge = '';
      for (var i = 0; i < recs.length; i++) {
        var r = recs[i], day = r.data.date || '';
        if (cnt >= FEED_N && day < edge) break;
        var ev = build(r);
        if (!ev) continue;
        ev.date = day;
        ev.updatedAt = String(r.updatedAt || r.data.createdAt || '');
        feedEvents.push(ev);
        cnt++;
        if (cnt === FEED_N) edge = day;
      }
    };
    addRecent(allSessions, function (r) {
      var c = T.sessionCalc(r.data, st);
      if (!c.n) return null;
      return {
        href: '#/s/' + encodeURIComponent(r.id),
        title: (r.data.kind || 'TMR') + ' · ' + (r.data.group || 'без группы'),
        meta: T.ruDate(r.data.date) + ' · Просев (' + c.n + '\u00A0проб)' + (r.author ? ' · ' + r.author : ''),
        right: c.kind === 'TMR' && T.isNum(c.worst) ? '<span class="tag ' + cvClass(c.worst, st) + '">CV ' + T.fix(c.worst, 1) + '\u00A0%</span>' : '',
        tags: C.structTag(c.struct) + (c.kind === 'TMR' ? tag(c.unif) : '')
      };
    });
    addRecent(dmRecs, function (r) {
      var c = T.dmCalc(r.data, st, S.findFeed(r.data.feed));
      if (!c.valid) return null;
      return {
        href: '#/dm/' + encodeURIComponent(r.data.feed || ''),
        title: r.data.feed || c.crop,
        meta: T.ruDate(r.data.date) + ' · СВ кормов · ' + c.crop + (r.author ? ' · ' + r.author : ''),
        right: '<span class="tag ' + (c.needsAdj ? 'bad' : 'good') + '">' + T.fix(c.dm, 1) + '\u00A0% СВ</span>',
        tags: C.dmOpTag(c, r.data) + (c.normStatus !== '—' ? tag(c.normStatus) : '')
      };
    });
    addRecent(intakeRecs, function (r) {
      var c = S.intakeCalcOf(r, today);
      var approx = c.fix && (c.fix.kind === 'load' || c.fix.kind === 'est') ? '≈\u00A0' : '';
      return {
        href: '#/intake',
        title: c.row.group || 'Потребление',
        meta: T.ruDate(c.row.date) + ' · Потребление · ' + show(c.row.heads) + '\u00A0гол.' + (T.isNum(c.fe) ? ' · FE\u00A0' + T.fmt(c.fe, 2) : '') + (r.author ? ' · ' + r.author : ''),
        right: T.isNum(c.dmi) ? '<b>' + approx + T.fix(c.dmi, 1) + '\u00A0кг СВ</b>' : (c.noFeed ? '<span class="muted small">вес не подтв.</span>' : ''),
        tags: (c.verdict ? tag(c.verdict) : '') + (T.isNum(c.refpct) ? '<span class="tag">остаток ' + approx + T.fix(c.refpct, 1) + '\u00A0%</span>' : '')
      };
    });
    addRecent(walkRecs, function (r) {
      var c = T.walkCalc(r.data, st);
      if (!c.valid) return null;
      var wRight = c.hasRum ? '<b>' + T.fix(c.rumPct, 0) + '\u00A0% жвачка</b>' : (c.hasScore ? '<b>' + T.fix(c.scoreAvg, 2) + '\u00A0б. навоз</b>' : '');
      var wTags = (c.hasRum ? tag(c.rumVerdict) : '') + (c.hasScore ? tag(c.scoreVerdict) : '');
      return {
        href: '#/walk',
        title: r.data.group || 'Обход группы',
        meta: T.ruDate(r.data.date) + ' · Обход группы' + (c.hasRum ? ' · ' + c.rumTotal + '\u00A0гол.' : '') + (c.hasScore ? ' · ' + c.scoreTotal + '\u00A0леп.' : '') + (r.author ? ' · ' + r.author : ''),
        right: wRight,
        tags: wTags
      };
    });
    addRecent(manureRecs, function (r) {
      var c = T.manureCalc(r.data, st);
      if (!c.valid) return null;
      return {
        href: '#/manure',
        title: r.data.group || 'Навоз',
        meta: T.ruDate(r.data.date) + ' · Промывка навоза' + (r.author ? ' · ' + r.author : ''),
        right: T.isNum(r.data.starch) ? '<span class="tag ' + (c.starchHigh ? 'bad' : '') + '">крахмал ' + T.fmt(r.data.starch, 1) + '\u00A0%</span>' : '',
        tags: tag(c.verdict)
      };
    });
    feedEvents.sort(function (a, b) {
      return b.date.localeCompare(a.date) || b.updatedAt.localeCompare(a.updatedAt);
    });
    if (feedEvents.length) {
      html += '<div class="sec-head"><h2>Последние записи</h2><a class="link-pill" style="text-decoration:none" href="#/history">Весь журнал →</a></div>' +
        feedEvents.slice(0, FEED_N).map(function (ev) {
          return '<a class="item" href="' + ev.href + '"><div><div class="item-title">' + esc(ev.title) + '</div>' +
            '<div class="item-meta">' + esc(ev.meta) + '</div></div><div>' + ev.right + '</div>' +
            (ev.tags ? '<div class="item-tags">' + ev.tags + '</div>' : '') + '</a>';
        }).join('');
    }
    vEl.innerHTML = html + '</div>';
    clearHomeMenuListeners();
    if ($('#kpi-groups')) {
      $('#kpi-groups').onclick = function () {
        var el = $('#home-groups-sec');
        if (el && el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth' });
      };
    }
    if ($('#kpi-alerts')) {
      $('#kpi-alerts').onclick = function () {
        var el = $('#home-alerts-sec') || $('#home-groups-sec');
        if (el && el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth' });
      };
    }
    if ($('#alerts-toggle')) {
      $('#alerts-toggle').onclick = function () { alertsExpanded = !alertsExpanded; viewHome(); };
    }
    if (allGroups.length) {
      var dd = $('#home-grp-dd', vEl), btnMenu = $('#home-grp-btn', vEl), menuEl = $('#home-grp-menu', vEl);
      var lblEl = $('#home-grp-lbl', vEl), statEl = $('#home-grp-stat', vEl), wrapEl = $('#home-groups-wrap', vEl);
      var issuesBtn = $('#home-grp-issues', vEl);

      var setMenuOpen = function (open) {
        if (!menuEl || !btnMenu) return;
        menuEl.hidden = !open;
        btnMenu.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (open && menuEl.getBoundingClientRect && typeof window !== 'undefined') {
          menuEl.style.left = '';
          menuEl.style.right = '';
          var navEl = $('#nav');
          var navR = navEl && navEl.getBoundingClientRect ? navEl.getBoundingClientRect() : null;
          var minLeft = (navR && navR.width > 0 && navR.width < window.innerWidth * 0.5 && navR.height > 120 && navR.left <= 2) ? (navR.right + 8) : 8;
          var maxRight = window.innerWidth - 8;
          var r = menuEl.getBoundingClientRect();
          if (r.left < minLeft) {
            menuEl.style.left = '0';
            menuEl.style.right = 'auto';
            r = menuEl.getBoundingClientRect();
            if (r.right > maxRight) {
              var shift = Math.max(minLeft - r.left, maxRight - r.right);
              menuEl.style.left = Math.round(shift) + 'px';
            }
          } else if (r.right > maxRight) {
            menuEl.style.left = 'auto';
            menuEl.style.right = '0';
            r = menuEl.getBoundingClientRect();
            if (r.left < minLeft) {
              var delta = Math.min(minLeft - r.left, maxRight - r.right);
              menuEl.style.right = Math.round(-delta) + 'px';
            }
          }
        }
      };

      var syncGroupsUi = function (persist) {
        var selectedList = allGroups.filter(function (g) { return !!selectedMap[g]; });
        if (persist) saveHomeGroupFilter(selectedList, allGroups);

        var issueSelected = selectedList.filter(function (g) {
          var lv = groupCardsMap[g].level;
          return lv === 'bad' || lv === 'warn';
        });
        if (issuesBtn) {
          if (issueSelected.length > 0) {
            issuesBtn.hidden = false;
            issuesBtn.textContent = 'С замечаниями (' + issueSelected.length + ')';
            issuesBtn.classList.toggle('is-on', onlyIssueGroups);
          } else {
            onlyIssueGroups = false;
            issuesBtn.hidden = true;
            issuesBtn.classList.remove('is-on');
          }
        }
        var displayList = (onlyIssueGroups && issueSelected.length > 0) ? issueSelected : selectedList;

        if (wrapEl) {
          if (displayList.length) {
            wrapEl.innerHTML = '<div class="' + (displayList.length === 1 ? 'grid' : 'grid cols-2') + '">' +
              displayList.map(function (g) { return groupCardsMap[g].cardHtml; }).join('') + '</div>';
          } else {
            wrapEl.innerHTML = '<div class="card"><div class="empty" style="padding:18px 12px"><b>Карточки групп скрыты</b>' +
              'Отметьте нужные группы в выпадающем меню «Группы» выше.<br><br>' +
              '<button type="button" class="btn btn-sm" id="home-grp-show-all">Показать все группы</button></div></div>';
            if ($('#home-grp-show-all', wrapEl)) {
              $('#home-grp-show-all', wrapEl).onclick = function () {
                allGroups.forEach(function (g) { selectedMap[g] = true; });
                onlyIssueGroups = false;
                syncGroupsUi(true);
              };
            }
          }
        }

        if (lblEl) {
          lblEl.textContent = selectedList.length === allGroups.length
            ? ('Группы: все (' + allGroups.length + ')')
            : (selectedList.length === 0
              ? ('Группы: скрыты (0 из ' + allGroups.length + ')')
              : ('Группы: ' + selectedList.length + ' из ' + allGroups.length));
        }
        if (btnMenu) btnMenu.classList.toggle('is-filtered', selectedList.length < allGroups.length);
        if (statEl) statEl.textContent = 'Показано ' + selectedList.length + ' из ' + allGroups.length;

        $$('[data-hgrp]', menuEl).forEach(function (cb) {
          cb.checked = !!selectedMap[cb.dataset.hgrp];
        });
        $$('[data-hgrp-type]', menuEl).forEach(function (tb) {
          var tp = tb.dataset.hgrpType;
          var ofType = groupItems.filter(function (it) { return it.type === tp; });
          var allTypeOn = ofType.length > 0 && ofType.every(function (it) { return !!selectedMap[it.name]; });
          tb.classList.toggle('is-on', allTypeOn);
        });
      };

      syncGroupsUi(false);

      if (issuesBtn) {
        issuesBtn.onclick = function () {
          onlyIssueGroups = !onlyIssueGroups;
          syncGroupsUi(false);
        };
      }
      if (btnMenu) {
        btnMenu.onclick = function (e) {
          if (e && e.stopPropagation) e.stopPropagation();
          setMenuOpen(Boolean(menuEl && menuEl.hidden));
        };
      }
      if ($('#home-grp-done', menuEl)) {
        $('#home-grp-done', menuEl).onclick = function () { setMenuOpen(false); };
      }
      $$('[data-hgrp]', menuEl).forEach(function (cb) {
        cb.onchange = function () {
          selectedMap[cb.dataset.hgrp] = !!cb.checked;
          syncGroupsUi(true);
        };
      });
      $$('[data-hgrp-act]', menuEl).forEach(function (ab) {
        ab.onclick = function () {
          var on = ab.dataset.hgrpAct === 'all';
          allGroups.forEach(function (g) { selectedMap[g] = on; });
          syncGroupsUi(true);
        };
      });
      $$('[data-hgrp-type]', menuEl).forEach(function (tb) {
        tb.onclick = function () {
          var tp = tb.dataset.hgrpType;
          var ofType = groupItems.filter(function (it) { return it.type === tp; });
          var allOn = ofType.length > 0 && ofType.every(function (it) { return !!selectedMap[it.name]; });
          ofType.forEach(function (it) { selectedMap[it.name] = !allOn; });
          syncGroupsUi(true);
        };
      });

      if (typeof document !== 'undefined' && document.addEventListener) {
        closeHomeMenuClick = function (e) {
          if (!menuEl || menuEl.hidden) return;
          if (dd && dd.contains && e && e.target && dd.contains(e.target)) return;
          setMenuOpen(false);
        };
        closeHomeMenuKey = function (e) {
          if (e && e.key === 'Escape' && menuEl && !menuEl.hidden) setMenuOpen(false);
        };
        document.addEventListener('click', closeHomeMenuClick);
        document.addEventListener('keydown', closeHomeMenuKey);
      }
    }
  }

  function viewAdd() {
    var card = function (href, title, text, mark) {
      return '<a class="pick" href="' + href + '"><span class="pick-mark">' + mark + '</span><span><b>' + title + '</b><span>' + text + '</span></span></a>';
    };
    C.getView().innerHTML = '<div class="fade-in"><div class="page-head"><div><h1>Что внести</h1><p>Замеры и график смен — в общую базу фермы.</p></div></div><div class="grid cols-2">' +
      card('#/new', 'Просев корма', 'Массы на четырёх ситах: структура, однородность смешивания, сортировка.', '19·8·4') +
      card('#/dm', 'СВ кормов', 'Кукурузный силос, сенаж, TMR: расчёт по сушке или готовый %, контроль СВ для Kepler.', 'СВ %') +
      card('#/intake', 'Потребление за сутки', 'Роздано, остатки и поголовье: сухое вещество на голову.', 'кг') +
      card('#/walk', 'Обход группы', 'Подсчёт жвачки в стойлах и оценка консистенции навоза (1–5 баллов).', '1–5') +
      card('#/manure', 'Промывка навоза', 'Остаток на трёх ситах, зерно, слизь, крахмал: как корм переварился.', '3 сита') +
      card('#/shifts', 'График смен', 'Кто из механизаторов работал на каждом миксере: для разбора работы по сменам.', 'смена') + '</div>' +
      '<div class="sec-head" style="margin-top:20px"><h2>Аналитика и справка</h2></div>' +
      '<div class="grid cols-2">' +
      card('#/diag', 'Диагностика МТФ', 'Что случилось по дням и группам, и кормоцех Kepler.', 'МТФ') +
      card('#/summary', 'Сравнение групп', 'Один показатель по любым группам в динамике: график, цифры и выгрузка в Excel.', '≷') +
      card('#/help', 'Методика и нормы', 'Как отбирать пробы, нормы Penn State и подсказки по всем разделам.', '?') +
      '</div></div>';
  }

  V.countHomeAlerts = countHomeAlerts;
  V.viewWho = viewWho;
  V.viewHome = viewHome;
  V.viewAdd = viewAdd;
})(window);
