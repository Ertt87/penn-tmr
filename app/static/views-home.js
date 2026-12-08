/* Экраны входа, главной панели и быстрого выбора ввода (телефон). */
(function (root) {
  'use strict';
  var T = root.TMR, S = root.Store, U = root.UI, V = root.Views, C = V._;
  var $ = U.$, $$ = U.$$, esc = U.esc, show = U.show, todayIso = U.todayIso, shortDate = U.shortDate;
  var nbsp = U.nbsp, cls = U.cls, tag = U.tag, cvClass = U.cvClass;

  var alertsExpanded = false;

  function viewWho() {
    var st = S.settings(), vEl = C.getView(), hasUsers = st.users.length > 0;
    vEl.innerHTML = '<div class="fade-in"><div class="hero"><h1>Здравствуйте!</h1><p>' +
      (hasUsers ? 'Выберите своё имя или введите новое — оно будет подписывать ваши записи. Пароль не нужен.'
        : 'Введите своё имя — оно будет подписывать ваши записи. Пароль не нужен.') + '</p></div>' +
      '<div class="card"><h2>Кто вносит данные</h2>' +
      (hasUsers ? '<div class="actions" id="who-list" style="margin-bottom:10px">' + st.users.map(function (u) {
        return '<button class="btn" type="button" data-user="' + esc(u) + '">' + esc(u) + '</button>';
      }).join('') + '</div>' : '') +
      '<div class="add-row"><input type="text" id="who-new" placeholder="Имя и фамилия, например: Иванова А."><button class="btn btn-primary" type="button" id="who-add">Войти</button></div></div></div>';
    var pick = function (name) {
      name = (name || '').trim();
      if (!name) { S.toast('Введите имя'); return; }
      S.state.user = name;
      S.LS.set('tmr.user', name);
      S.ensureInList('users', name);
      S.updateUserBadge();
      if (root.App && root.App.render) root.App.render();
    };
    $$('[data-user]', vEl).forEach(function (b) { b.onclick = function () { pick(b.dataset.user); }; });
    $('#who-add').onclick = function () { pick($('#who-new').value); };
    $('#who-new').onkeydown = function (e) { if (e.key === 'Enter') pick(e.target.value); };
    if (!hasUsers) setTimeout(function () { var inp = $('#who-new'); if (inp) inp.focus(); }, 0);
  }

  function viewHome() {
    var st = S.settings(), today = todayIso(), vEl = C.getView();
    var allSessions = S.sessions(), dmRecs = S.dms(), intakeRecs = S.intakes(), walkRecs = S.walks(), manureRecs = S.manures();
    var intakeAll = T.intakeAll(S.list('intake').map(function (r) { return r.data; }), st);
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
      var arr = tmrLastDay[g].items.slice().sort(function (a, b) {
        return ((a.s.loadNo || 1) - (b.s.loadNo || 1)) || String(a.s.createdAt || '').localeCompare(String(b.s.createdAt || ''));
      });
      var agg = T.dayFeedSummary(arr.map(function (x) { return { s: x.s, c: x.c }; }), st);
      if (agg) tmrByGroup[g] = { rec: arr[arr.length - 1].rec, calc: agg.c };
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
    var hasIntakeToday = intakeRecs.some(function (r) { return r.data.date === today; });
    var hasAny = allSessions.length || dmRecs.length || intakeRecs.length || walkRecs.length || manureRecs.length || allGroups.length || forageItems.length;

    var agoLabel = function (iso) {
      if (!iso) return '';
      var days = T.dayNum(today) - T.dayNum(iso);
      if (!T.isNum(days)) return T.ruDate(iso);
      return days === 0 ? 'сегодня' : days === 1 ? 'вчера' : (days > 0 && days <= 60 ? days + '\u00A0дн. назад' : T.ruDate(iso));
    };

    var quickActions = '<div class="hero-actions">' +
      '<a class="hero-act" href="#/new">＋ Просев корма</a>' +
      '<a class="hero-act" href="#/dm">СВ кормов</a>' +
      '<a class="hero-act" href="#/intake">Потребление</a>' +
      '<a class="hero-act" href="#/walk">Обход группы</a>' +
      '<a class="hero-act" href="#/manure">Промывка навоза</a></div>';

    var html = '<div class="fade-in"><div class="hero"><h1>' + (hasAny ? 'Сводка по ферме' : 'Анализ кормления') + '</h1>' +
      '<p>' + (hasAny ? 'Данные на ' + esc(T.ruDate(today)) + ' и быстрый ввод замеров.' : 'Просев корма, сухое вещество ям и TMR, потребление, обход групп и промывка навоза в одной базе.') + '</p>' +
      quickActions + '</div>';

    if (!hasAny) {
      html += '<div class="card"><h2>С чего начать</h2><ol class="steps">' +
        '<li>Откройте «Настройки» и добавьте группы коров и основные корма (траншеи, рукава, партии).</li>' +
        '<li>Вносите замеры СВ силоса, сенажа и готового TMR — приложение подскажет, когда пора обновить СВ в Kepler.</li>' +
        '<li>Просевайте корм и остатки, фиксируйте потребление, обход группы (жвачка + балл навоза) и промывку — картина по каждой группе соберётся сама.</li>' +
        '</ol><a class="btn" href="#/help">Открыть методику</a></div>' +
        '<div class="actions" style="margin-top:16px"><a class="btn btn-ghost" href="#/settings">Настройки</a><a class="btn btn-ghost" href="#/summary">Сводка за период</a></div>';
      vEl.innerHTML = html + '</div>';
      return;
    }

    var alerts = [];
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
    allGroups.forEach(function (g) {
      var tm = tmrByGroup[g];
      if (tm) {
        var dTm = T.dayNum(today) - T.dayNum(tm.rec.data.date);
        if (dTm <= 14 && (tm.calc.unif === 'Неоднородно' || (tm.calc.sort && /^Сортировка/.test(tm.calc.sort)))) {
          var isUnifBad = tm.calc.unif === 'Неоднородно';
          var tDet = [];
          if (isUnifBad && T.isNum(tm.calc.worst)) tDet.push('CV\u00A0' + T.fix(tm.calc.worst, 1) + '\u00A0% (> ' + T.fmt(st.p.cvLimit, 0) + ')');
          if (tm.rec.data.mixer) tDet.push(tm.rec.data.mixer + (tm.calc.mixerFill ? ' (' + T.fmt(tm.calc.mixerFill.fillPct, 0) + '\u00A0%)' : ''));
          if (tm.calc.sort && /^Сортировка/.test(tm.calc.sort)) tDet.push(tm.calc.sort.replace(/^Сортировка:\s*/, ''));
          alerts.push({
            cls: 'bad',
            day: T.dayNum(tm.rec.data.date),
            href: '#/group/' + encodeURIComponent(g),
            text: g + ': ' + (isUnifBad ? 'смешивание неоднородно' : 'сортировка корма') + (tDet.length ? ' · ' + tDet.join(' · ') : '') + ' · ' + agoLabel(tm.rec.data.date),
            act: 'Группа →'
          });
        }
      }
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
        if (dMn <= 14 && (cls(mn.calc.verdict) === 'bad' || mn.calc.starchHigh)) {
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
      var ic = intakeMap[g];
      var icDev = ic ? (T.isNum(ic.effDev) ? ic.effDev : ic.dev) : null;
      var icBase = ic ? (ic.prevCnt >= 2 ? ic.prevAvg7 : ic.avg7) : null;
      if (ic && T.isNum(icDev) && icDev < -5 && T.dayNum(today) - T.dayNum(ic.row.date) <= 7) {
        var icDet = T.signed(icDev, 1) + '\u00A0%';
        if (T.isNum(ic.dmi) && T.isNum(icBase)) icDet += ' (' + T.fix(ic.dmi, 1) + ' vs ' + T.fix(icBase, 1) + '\u00A0кг СВ)';
        if (T.isNum(ic.refpct)) icDet += ' · ост. ' + T.fix(ic.refpct, 1) + '\u00A0%';
        alerts.push({
          cls: 'warn',
          day: T.dayNum(ic.row.date),
          href: '#/group/' + encodeURIComponent(g),
          text: g + ': потребление ' + icDet + ' · ' + agoLabel(ic.row.date),
          act: 'Группа →'
        });
      }
    });
    var badMixers = {};
    intakeAll.forEach(function (c) {
      var mf = c.mixerFill;
      if (!mf || mf.level !== 'bad' || !c.row.date) return;
      var age = T.dayNum(today) - T.dayNum(c.row.date);
      if (!T.isNum(age) || age < 0 || age > 3) return;
      var mx = mf.mixer || 'Миксер';
      var key = c.row.date + '|' + mx;
      if (!badMixers[key]) {
        badMixers[key] = { date: c.row.date, mixer: mx, pct: mf.pct, batchKg: mf.batchKg, label: mf.label, groups: [] };
      }
      if (c.row.group && badMixers[key].groups.indexOf(c.row.group) < 0) badMixers[key].groups.push(c.row.group);
    });
    Object.keys(badMixers).forEach(function (k) {
      var bm = badMixers[k];
      var grpTxt = bm.groups.slice(0, 2).join(', ') + (bm.groups.length > 2 ? ' +' + (bm.groups.length - 2) : '');
      alerts.push({
        cls: 'bad',
        day: T.dayNum(bm.date),
        href: '#/intake',
        text: bm.mixer + ': ' + bm.label.toLowerCase() + ' ' + T.fmt(bm.pct, 0) + '\u00A0%' +
          (bm.batchKg ? ' (' + T.fmt(bm.batchKg, 0) + '\u00A0кг' + (grpTxt ? ', ' + grpTxt : '') + ')' : '') + ' · ' + agoLabel(bm.date),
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
        text: 'Потребление корма за сегодня не внесено' + (lastIDate ? ' (посл. ' + agoLabel(lastIDate) + ')' : ''),
        act: 'Внести →'
      });
    }
    if (alerts.length) {
      alerts.sort(function (a, b) {
        var wa = a.cls === 'bad' ? 0 : 1, wb = b.cls === 'bad' ? 0 : 1;
        if (wa !== wb) return wa - wb;
        return (b.day || 0) - (a.day || 0);
      });
      var badCnt = alerts.filter(function (a) { return a.cls === 'bad'; }).length;
      var warnCnt = alerts.length - badCnt;
      var countParts = [];
      if (badCnt) countParts.push(badCnt + '\u00A0крит.');
      if (warnCnt) countParts.push(warnCnt + '\u00A0пров.');
      var visibleAlerts = alertsExpanded ? alerts : alerts.slice(0, 6);
      html += '<div class="card"><h2>Требует внимания <small>' + alerts.length + (countParts.length ? ' (' + countParts.join(' · ') + ')' : '') + '</small></h2><div class="alert-list">' +
        visibleAlerts.map(function (a) {
          return '<a class="alert-row ' + a.cls + '" href="' + a.href + '"><span class="alert-txt">' + esc(a.text) + '</span><span>' + esc(a.act) + '</span></a>';
        }).join('') + '</div>' +
        (alerts.length > 6 ? '<button class="btn btn-sm btn-block alert-toggle" type="button" id="alerts-toggle">' +
          (alertsExpanded ? 'Свернуть до 6' : 'Показать все (ещё ' + (alerts.length - 6) + ')') + '</button>' : '') +
        '</div>';
    }

    if (allGroups.length) {
      html += '<div class="sec-head"><h2>Группы коров <small class="muted" style="font:400 13px var(--body)">нажмите — подробная картина и графики</small></h2>' +
        '<a class="link-pill" style="text-decoration:none" href="#/summary">Сводка за период →</a></div>' +
        '<div class="' + (allGroups.length === 1 ? 'grid' : 'grid cols-2') + '">';
      allGroups.forEach(function (g) {
        var ic = intakeMap[g], tm = tmrByGroup[g], wk = walkByGroup[g], mn = manureByGroup[g];
        var tmrDm = S.latestTmrDm ? S.latestTmrDm(g, today) : null;

        var intakeMain = ic && T.isNum(ic.dmi) ? T.fix(ic.dmi, 1) + '\u00A0кг СВ' : (ic && T.isNum(ic.feddm) ? 'роздано ' + T.fix(ic.feddm, 1) + '\u00A0кг' : '—');
        var intakeSub = ic ? ((T.isNum(ic.refpct) ? 'ост. ' + T.fix(ic.refpct, 1) + '\u00A0% · ' : '') + (ic.mixerFill ? 'микс. ' + T.fmt(ic.mixerFill.pct, 0) + '\u00A0% · ' : '') + agoLabel(ic.row.date)) : 'не вносили';

        var dmMain = tmrDm ? T.fix(tmrDm.dm, 1) + '\u00A0%' : '—';
        var dmSub = tmrDm ? (tmrDm.source === 'СВ кормов' ? 'СВ кормов · ' : 'из просева · ') + agoLabel(tmrDm.date) : 'не мерили';

        var siftMain = tm ? nbsp(tm.calc.struct) : '—';
        var siftSub = tm ? ((tm.calc.unif !== '—' ? (T.isNum(tm.calc.worst) ? 'CV ' + T.fix(tm.calc.worst, 1) + '\u00A0% · ' : tm.calc.unif.toLowerCase() + ' · ') : '') + agoLabel(tm.rec.data.date)) : 'не сеяли';

        var manMain = mn ? mn.calc.verdict : '—';
        var manSub = mn ? ((T.isNum(mn.rec.data.starch) ? 'крахмал ' + T.fmt(mn.rec.data.starch, 1) + '\u00A0% · ' : '') + agoLabel(mn.rec.data.date)) : 'не промывали';

        var walkMain = '—', walkSub = 'не проводили';
        if (wk) {
          var wc = wk.calc, wp = [], ws = [];
          if (wc.hasRum) { wp.push('жвачка ' + T.fix(wc.rumPct, 0) + '\u00A0%'); if (wc.rumVerdict !== 'В норме') ws.push(wc.rumVerdict.toLowerCase()); }
          if (wc.hasScore) { wp.push('навоз ' + T.fix(wc.scoreAvg, 2) + '\u00A0б.'); if (wc.scoreVerdict !== 'В норме') ws.push(wc.scoreVerdict.toLowerCase()); }
          walkMain = wp.join(' · ') || '—';
          walkSub = (ws.length ? ws.join(', ') : 'в норме') + ' · ' + agoLabel(wk.rec.data.date);
        }

        var isBad = (tm && (cls(tm.calc.unif) === 'bad' || cls(tm.calc.sort) === 'bad')) ||
          (wk && wk.calc.level === 'bad') ||
          (mn && (cls(mn.calc.verdict) === 'bad' || mn.calc.starchHigh));
        var icDev2 = ic ? (T.isNum(ic.effDev) ? ic.effDev : ic.dev) : null;
        var isWarn = (tm && (cls(tm.calc.struct) === 'bad' || T.dayNum(today) - T.dayNum(tm.rec.data.date) > 14)) ||
          (wk && wk.calc.level === 'warn') ||
          (ic && T.isNum(icDev2) && icDev2 < -5);
        var hasData = Boolean(ic || tmrDm || tm || wk || mn);
        var gLevel = isBad ? 'bad' : isWarn ? 'warn' : hasData ? 'good' : '';
        var gTag = isBad ? '<span class="tag bad">внимание</span>' : isWarn ? '<span class="tag warn">проверить</span>' : hasData ? '<span class="tag good">в норме</span>' : '<span class="tag">нет данных</span>';

        html += '<a class="card group-card ' + gLevel + '" href="#/group/' + encodeURIComponent(g) + '">' +
          '<h2><span>' + esc(g) + '</span>' + gTag + '</h2>' +
          '<div class="g-metrics">' +
          '<div class="g-m"><span>Потребление</span><b>' + esc(intakeMain) + '</b><small>' + esc(intakeSub) + '</small></div>' +
          '<div class="g-m"><span>СВ TMR</span><b>' + esc(dmMain) + '</b><small>' + esc(dmSub) + '</small></div>' +
          '<div class="g-m"><span>Просев TMR</span><b>' + esc(siftMain) + '</b><small>' + esc(siftSub) + '</small></div>' +
          '<div class="g-m"><span>Промывка навоза</span><b>' + esc(manMain) + '</b><small>' + esc(manSub) + '</small></div>' +
          '<div class="g-m wide"><span>Обход (жвачка и балл 1–5)</span><b>' + esc(walkMain) + '</b><small>' + esc(walkSub) + '</small></div>' +
          '</div></a>';
      });
      html += '</div>';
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

    var feedEvents = [];
    allSessions.forEach(function (r) {
      var c = T.sessionCalc(r.data, st);
      if (!c.n) return;
      feedEvents.push({
        date: r.data.date || '', updatedAt: String(r.updatedAt || r.data.createdAt || ''),
        href: '#/s/' + encodeURIComponent(r.id),
        title: (r.data.kind || 'TMR') + ' · ' + (r.data.group || 'без группы'),
        meta: T.ruDate(r.data.date) + ' · Просев (' + c.n + '\u00A0проб)' + (r.author ? ' · ' + r.author : ''),
        right: c.kind === 'TMR' && T.isNum(c.worst) ? '<span class="tag ' + cvClass(c.worst, st) + '">CV ' + T.fix(c.worst, 1) + '\u00A0%</span>' : '',
        tags: tag(c.struct) + (c.kind === 'TMR' ? tag(c.unif) : '')
      });
    });
    dmRecs.forEach(function (r) {
      var c = T.dmCalc(r.data, st, S.findFeed(r.data.feed));
      if (!c.valid) return;
      feedEvents.push({
        date: r.data.date || '', updatedAt: String(r.updatedAt || ''),
        href: '#/dm/' + encodeURIComponent(r.data.feed || ''),
        title: r.data.feed || c.crop,
        meta: T.ruDate(r.data.date) + ' · СВ кормов · ' + c.crop + (r.author ? ' · ' + r.author : ''),
        right: '<span class="tag ' + (c.needsAdj ? 'bad' : 'good') + '">' + T.fix(c.dm, 1) + '\u00A0% СВ</span>',
        tags: C.dmOpTag(c, r.data) + (c.normStatus !== '—' ? tag(c.normStatus) : '')
      });
    });
    intakeAll.forEach(function (c, idx) {
      var r = S.list('intake')[idx];
      if (!r) return;
      feedEvents.push({
        date: c.row.date || '', updatedAt: String(r.updatedAt || ''),
        href: '#/intake',
        title: c.row.group || 'Потребление',
        meta: T.ruDate(c.row.date) + ' · Потребление · ' + show(c.row.heads) + '\u00A0гол.' + (r.author ? ' · ' + r.author : ''),
        right: T.isNum(c.dmi) ? '<b>' + T.fix(c.dmi, 1) + '\u00A0кг СВ</b>' : '',
        tags: (c.verdict ? tag(c.verdict) : '') + (T.isNum(c.refpct) ? '<span class="tag">остаток ' + T.fix(c.refpct, 1) + '\u00A0%</span>' : '')
      });
    });
    walkRecs.forEach(function (r) {
      var c = T.walkCalc(r.data, st);
      if (!c.valid) return;
      var wRight = c.hasRum ? '<b>' + T.fix(c.rumPct, 0) + '\u00A0% жвачка</b>' : (c.hasScore ? '<b>' + T.fix(c.scoreAvg, 2) + '\u00A0б. навоз</b>' : '');
      var wTags = (c.hasRum ? tag(c.rumVerdict) : '') + (c.hasScore ? tag(c.scoreVerdict) : '');
      feedEvents.push({
        date: r.data.date || '', updatedAt: String(r.updatedAt || ''),
        href: '#/walk',
        title: r.data.group || 'Обход группы',
        meta: T.ruDate(r.data.date) + ' · Обход группы' + (c.hasRum ? ' · ' + c.rumTotal + '\u00A0гол.' : '') + (c.hasScore ? ' · ' + c.scoreTotal + '\u00A0леп.' : '') + (r.author ? ' · ' + r.author : ''),
        right: wRight,
        tags: wTags
      });
    });
    manureRecs.forEach(function (r) {
      var c = T.manureCalc(r.data, st);
      if (!c.valid) return;
      feedEvents.push({
        date: r.data.date || '', updatedAt: String(r.updatedAt || ''),
        href: '#/manure',
        title: r.data.group || 'Навоз',
        meta: T.ruDate(r.data.date) + ' · Промывка навоза' + (r.author ? ' · ' + r.author : ''),
        right: T.isNum(r.data.starch) ? '<span class="tag ' + (c.starchHigh ? 'bad' : '') + '">крахмал ' + T.fmt(r.data.starch, 1) + '\u00A0%</span>' : '',
        tags: tag(c.verdict)
      });
    });
    feedEvents.sort(function (a, b) {
      return b.date.localeCompare(a.date) || b.updatedAt.localeCompare(a.updatedAt);
    });
    if (feedEvents.length) {
      html += '<div class="sec-head"><h2>Последние записи</h2><a class="link-pill" style="text-decoration:none" href="#/history">Весь журнал →</a></div>' +
        feedEvents.slice(0, 6).map(function (ev) {
          return '<a class="item" href="' + ev.href + '"><div><div class="item-title">' + esc(ev.title) + '</div>' +
            '<div class="item-meta">' + esc(ev.meta) + '</div></div><div>' + ev.right + '</div>' +
            (ev.tags ? '<div class="item-tags">' + ev.tags + '</div>' : '') + '</a>';
        }).join('') +
        '<div class="actions" style="margin-top:12px"><a class="btn btn-ghost" href="#/history">Весь журнал</a><a class="btn btn-ghost" href="#/summary">Сводка за период</a></div>';
    }
    vEl.innerHTML = html + '</div>';
    if ($('#alerts-toggle')) {
      $('#alerts-toggle').onclick = function () { alertsExpanded = !alertsExpanded; viewHome(); };
    }
  }

  function viewAdd() {
    var card = function (href, title, text, mark) {
      return '<a class="pick" href="' + href + '"><span class="pick-mark">' + mark + '</span><span><b>' + title + '</b><span>' + text + '</span></span></a>';
    };
    C.getView().innerHTML = '<div class="fade-in"><div class="page-head"><div><h1>Что внести</h1><p>Пять видов замеров — в общую базу фермы.</p></div></div><div class="grid cols-2">' +
      card('#/new', 'Просев корма', 'Массы на четырёх ситах: структура, однородность смешивания, сортировка.', '19·8·4') +
      card('#/dm', 'СВ кормов', 'Кукурузный силос, сенаж, TMR: расчёт по сушке или готовый %, контроль СВ для Kepler.', 'СВ %') +
      card('#/intake', 'Потребление за сутки', 'Роздано, остатки и поголовье: сухое вещество на голову.', 'кг') +
      card('#/walk', 'Обход группы', 'Подсчёт жвачки в стойлах и оценка консистенции навоза (1–5 баллов).', '1–5') +
      card('#/manure', 'Промывка навоза', 'Остаток на трёх ситах, зерно, слизь, крахмал: как корм переварился.', '3 сита') + '</div></div>';
  }

  V.viewWho = viewWho;
  V.viewHome = viewHome;
  V.viewAdd = viewAdd;
})(window);
