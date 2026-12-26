/* «Анализ кормления» — маршрутизатор и точка входа. */
(function (root) {
  'use strict';
  var S = root.Store, U = root.UI, V = root.Views;
  var view = document.getElementById('view');

  var routes = {
    '': ['home', V.viewHome],
    'history': ['history', V.viewHistory],
    'trends': ['group', V.viewTrends],
    'group': ['group', V.viewTrends],
    'intake': ['intake', V.viewIntake],
    'walk': ['walk', V.viewWalk],
    'manure': ['manure', V.viewManure],
    'dm': ['dm', V.viewDm],
    'add': ['add', V.viewAdd],
    'summary': ['summary', V.viewCompare],
    'compare': ['summary', V.viewCompare],
    'shifts': ['shifts', V.viewShifts],
    'diag': ['diag', V.viewDiag],
    'settings': ['settings', V.viewSettings],
    'help': ['help', V.viewHelp]
  };

  var curHash = location.hash || '#/';
  var prevHash = '';
  var lastNavKey = 'home';
  var revertingHash = false;
  var renderSeq = 0;
  var pendingRender = false;
  var TITLES = {
    home: 'Анализ кормления',
    add: 'Что внести — Анализ кормления',
    edit: 'Просев корма — Анализ кормления',
    intake: 'Потребление — Анализ кормления',
    walk: 'Обход группы — Анализ кормления',
    manure: 'Промывка навоза — Анализ кормления',
    dm: 'СВ кормов — Анализ кормления',
    group: 'Группы — Анализ кормления',
    history: 'Журнал — Анализ кормления',
    summary: 'Сравнение групп — Анализ кормления',
    shifts: 'График смен — Анализ кормления',
    diag: 'Диагностика МТФ — Анализ кормления',
    settings: 'Настройки — Анализ кормления',
    help: 'Методика — Анализ кормления'
  };

  function decodeId(raw) {
    try { return decodeURIComponent(raw || ''); } catch (e) { return raw || ''; }
  }

  function applyNavHighlight(navKey) {
    var phone = root.innerWidth < 900;
    U.$$('#nav a').forEach(function (a) {
      var k = a.dataset.nav;
      var on = k === navKey || (phone && k === 'add' && /^(edit|intake|manure|dm|walk|shifts)$/.test(navKey)) ||
        (phone && k === 'history' && (navKey === 'summary' || navKey === 'diag'));
      a.classList.toggle('is-on', on);
      if (on) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
    var helpMap = { edit: '#/help/sift', dm: '#/help/dm', intake: '#/help/intake', walk: '#/help/walk', manure: '#/help/manure' };
    var helpHref = helpMap[navKey] || '#/help';
    var helpBtn = document.getElementById('top-help');
    if (helpBtn) {
      helpBtn.setAttribute('href', helpHref);
      helpBtn.classList.toggle('is-on', navKey === 'help');
      if (navKey === 'help') helpBtn.setAttribute('aria-current', 'page');
      else helpBtn.removeAttribute('aria-current');
    }
    var helpNav = U.$('#nav a[data-nav="help"]');
    if (helpNav) helpNav.setAttribute('href', helpHref);
  }

  var badgeSig = '';
  function updateNavBadges(force) {
    var bHome = document.getElementById('nav-badge-home');
    var bDm = document.getElementById('nav-badge-dm');
    var bDiag = document.getElementById('nav-badge-diag');
    var bSet = document.getElementById('nav-badge-settings');
    var qObj = S.quarantine ? S.quarantine() : null;
    var qCnt = qObj ? qObj.records.length : 0;
    var peCnt = S.pushErrors ? S.pushErrors().length : 0;
    var uh = S.state.info && S.state.info.updateHint;
    var hasUpd = Boolean(uh && uh.updateAvailable && uh.latestVersion && S.compareVer(uh.latestVersion, S.NEED_SERVER) > 0);
    if (bSet) {
      if (qCnt > 0 || peCnt > 0) {
        bSet.textContent = '!';
        bSet.className = 'nav-badge is-bad';
        var bParts = [];
        if (peCnt > 0) bParts.push('отклонено при синхронизации: ' + peCnt);
        if (qCnt > 0) bParts.push('отложенных правок: ' + qCnt);
        bSet.title = 'Проверьте Настройки — ' + bParts.join(', ');
        bSet.hidden = false;
      } else if (hasUpd) {
        bSet.textContent = '↑';
        bSet.className = 'nav-badge is-warn';
        bSet.title = 'Доступно обновление на GitHub: v' + uh.latestVersion;
        bSet.hidden = false;
      } else {
        bSet.hidden = true;
      }
    }
    var nextSig = (S.state.user ? '1' : '0') + '|' + (S.dataVer ? S.dataVer() : 0) + '|' + U.todayIso() + '|' + (hasUpd ? uh.latestVersion : '') + '|q' + qCnt + '|pe' + peCnt;
    if (!force && nextSig === badgeSig) return;
    badgeSig = nextSig;
    if (!S.state.user) {
      if (bHome) bHome.hidden = true;
      if (bDm) bDm.hidden = true;
      if (bDiag) bDiag.hidden = true;
      return;
    }
    if (bHome) {
      var counts = V.countHomeAlerts ? V.countHomeAlerts() : { total: 0, bad: 0, warn: 0 };
      if (counts.bad > 0) {
        bHome.textContent = counts.bad > 99 ? '99+' : String(counts.bad);
        bHome.className = 'nav-badge is-bad';
        bHome.title = 'Критичных оповещений: ' + counts.bad + ' (всего ' + counts.total + ')';
        bHome.hidden = false;
      } else if (counts.warn > 0) {
        bHome.textContent = counts.warn > 99 ? '99+' : String(counts.warn);
        bHome.className = 'nav-badge is-warn';
        bHome.title = 'Оповещений для проверки: ' + counts.warn;
        bHome.hidden = false;
      } else {
        bHome.hidden = true;
      }
    }
    if (bDm && root.TMR && typeof root.TMR.dmBoard === 'function') {
      var st = S.settings();
      var dmItems = root.TMR.dmBoard(S.dms(), st, U.todayIso());
      var adjCnt = dmItems.filter(function (x) { return x.needsAdj; }).length;
      if (adjCnt > 0) {
        bDm.textContent = String(adjCnt);
        bDm.className = 'nav-badge is-bad';
        bDm.title = 'Пора обновить СВ в Kepler: ' + adjCnt;
        bDm.hidden = false;
      } else {
        bDm.hidden = true;
      }
    }
    if (bDiag) {
      var diagRes = S.diagnose(14, U.todayIso());
      var badRoots = (diagRes.roots || []).filter(function (r) { return r.level === 'bad'; }).length;
      var warnRoots = (diagRes.roots || []).filter(function (r) { return r.level === 'warn'; }).length;
      if (badRoots > 0) {
        bDiag.textContent = String(badRoots);
        bDiag.className = 'nav-badge is-bad';
        bDiag.title = 'Критичных коренных причин: ' + badRoots;
        bDiag.hidden = false;
      } else if (warnRoots > 0) {
        bDiag.textContent = String(warnRoots);
        bDiag.className = 'nav-badge is-warn';
        bDiag.title = 'Коренных причин для проверки: ' + warnRoots;
        bDiag.hidden = false;
      } else {
        bDiag.hidden = true;
      }
    }
  }

  function render(fromRemote) {
    renderSeq++;
    pendingRender = false;
    V.flushEdit();
    U.hideChartTip();
    view.oninput = view.onclick = view.onkeydown = null;
    if (!fromRemote) V.resetEditState();

    var nextHash = location.hash || '#/';
    if (!fromRemote && nextHash !== curHash) prevHash = curHash;

    var parts = location.hash.replace(/^#\/?/, '').split('/'), key = parts[0], navKey = '';
    document.body.classList.toggle('is-gate', !S.state.user);
    S.updateUserBadge();

    if (!S.state.user) {
      document.title = 'Вход — Анализ кормления';
      V.viewWho();
    } else if (key === 'new') {
      V.newSession(parts[1] ? decodeId(parts[1]) : '', parts[2] ? decodeId(parts.slice(2).join('/')) : '');
      curHash = location.hash;
      return;
    } else if (key === 'edit') {
      navKey = 'edit';
      V.viewEdit(decodeId(parts[1]));
    } else if (key === 's') {
      navKey = /^#\/group(\/|$)/.test(prevHash) ? 'group' : (/^#\/dm(\/|$)/.test(prevHash) ? 'dm' : 'history');
      V.viewReport(decodeId(parts[1]));
    } else {
      if (key === 'group' && parts[1]) {
        try { V.setTrendGroup(decodeURIComponent(parts.slice(1).join('/'))); } catch (e) { /* испорченный адрес */ }
      }
      if (key === 'dm' && parts[1]) {
        try { V.setDmFeed(decodeURIComponent(parts.slice(1).join('/'))); } catch (e) { /* испорченный адрес */ }
        if (!fromRemote && V.setDmPreset) V.setDmPreset(decodeId(parts.slice(1).join('/')));
      }
      if (key === 'walk' && parts[1] && V.setWalkGroup) {
        try { V.setWalkGroup(decodeURIComponent(parts.slice(1).join('/'))); } catch (e) { /* испорченный адрес */ }
      }
      // Только при переходе: перерисовка не должна перебивать группу, выбранную в форме.
      if (!fromRemote && key === 'manure' && parts[1] && V.setManureGroup) {
        try { V.setManureGroup(decodeURIComponent(parts.slice(1).join('/'))); } catch (e) { /* испорченный адрес */ }
      }
      if (key === 'intake' && parts[1] && V.setIntakeMode) {
        V.setIntakeMode(decodeId(parts[1]));
      }
      if (key === 'history' && parts[1] && V.setHistoryTab) {
        V.setHistoryTab(decodeId(parts[1]));
      }
      if (key === 'settings' && parts[1] && V.setSettingsTab) {
        V.setSettingsTab(decodeId(parts[1]));
      }
      if (key === 'help' && parts[1] && V.setHelpTab) {
        V.setHelpTab(decodeId(parts[1]));
      }
      if (key === 'shifts' && parts[1] && V.setShiftMonth) {
        V.setShiftMonth(decodeId(parts[1]));
      }
      if (key === 'diag' && V.setDiagTab) {
        V.setDiagTab(parts[1] ? decodeId(parts[1]) : 'diag');
      }
      var r = routes[key] || routes[''];
      navKey = r[0];
      r[1]();
    }

    lastNavKey = navKey;
    if (S.state.user) document.title = TITLES[navKey] || 'Анализ кормления';
    applyNavHighlight(navKey);
    updateNavBadges();
    if (!fromRemote) {
      root.scrollTo(0, 0);
      var active = document.activeElement;
      if (!active || !view.contains(active)) view.focus({ preventScroll: true });
    }
    curHash = location.hash || '#/';
  }

  function isEditingInView() {
    var a = document.activeElement;
    if (!a || !/INPUT|TEXTAREA|SELECT/.test(a.tagName) || !view.contains(a)) return false;
    if (!S.state.user && a.id === 'who-new' && !(a.value || '').trim()) return false;
    return true;
  }

  // Ссылка из сообщения с датой (data-intake-date) открывает ведомость за эту дату.
  view.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[data-intake-date]');
    if (!a) return;
    var date = a.getAttribute('data-intake-date'), draft = S.LS.get('tmr.intakeSheetDraft', null);
    var unsaved = draft && Array.isArray(draft.rows) && draft.rows.some(function (r) {
      if (!r) return false;
      var df = r.dirtyFields || {};
      return Object.keys(df).some(function (k) { return df[k]; }) ||
        (!r.existingId && [r.fed, r.ref, r.milk].some(root.TMR.isNum));
    });
    // Черновик у ведомости один: ввод или листание дней в другой дате сотрут его без вопроса.
    if (unsaved && draft.date && draft.date !== date) {
      if (!confirm('В ведомости за ' + root.TMR.ruDate(draft.date) + ' остался незаписанный ввод. Открыть её вместо ' + root.TMR.ruDate(date) + ', чтобы сохранить?')) {
        e.preventDefault();
        return;
      }
      date = draft.date;
    }
    V._.setWorkDate('intake', date);
  });

  S.setOnRemote(function () {
    if (isEditingInView() || V.isDirty()) {
      pendingRender = true;
      S.toast('Пришли новые данные с другого устройства');
      return;
    }
    render(true);
  });

  view.addEventListener('focusout', function () {
    if (!pendingRender) return;
    setTimeout(function () {
      if (pendingRender && !isEditingInView() && !V.isDirty()) {
        render(true);
      }
    }, 0);
  });

  root.App = {
    render: render,
    renderSeq: function () { return renderSeq; },
    prevHash: function () { return prevHash; },
    updateBadges: updateNavBadges
  };

  root.addEventListener('hashchange', function () {
    if (!renderSeq) return;                                  // память браузера ещё читается
    if (revertingHash) { revertingHash = false; return; }
    if (V.isDirty() && !confirm('Есть несохранённые данные. Уйти без сохранения?')) {
      revertingHash = true;
      location.hash = curHash;
      return;
    }
    render(false);
  });

  root.addEventListener('online', function () { if (renderSeq) S.sync(); });
  root.addEventListener('pagehide', function () { V.flushEdit(); S.sendBeaconNow(); });
  root.addEventListener('beforeunload', function (e) {
    V.flushEdit();
    S.sendBeaconNow();
    if (V.isDirty()) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  document.addEventListener('visibilitychange', function () { if (renderSeq && !document.hidden) S.sync({ silent: true }); });

  var lastWide = root.innerWidth >= 900, lastCols = root.innerWidth >= 1060, resizeTimer = null;
  root.addEventListener('resize', function () {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      var nowWide = root.innerWidth >= 900, nowCols = root.innerWidth >= 1060;
      if (nowWide !== lastWide || nowCols !== lastCols) {
        if (nowWide !== lastWide) applyNavHighlight(lastNavKey);
        lastWide = nowWide;
        lastCols = nowCols;
        if (!/^#\/(group|trends|s|dm)(\/|$)/.test(location.hash)) return;
        // Заполненную форму не перерисовываем: разметку подстроят стили, остальное — после сохранения или ухода.
        if (isEditingInView() || V.isDirty()) pendingRender = true;
        else render(true);
      }
    }, 200);
  });

  document.getElementById('top-user').onclick = function () {
    if (!S.state.user) return;
    // При несохранённой форме вопрос тот же, что при уходе с экрана.
    var ask = V.isDirty()
      ? 'Есть несохранённые данные. Уйти без сохранения и сменить пользователя «' + S.state.user + '»?'
      : 'Сменить пользователя «' + S.state.user + '»?';
    if (confirm(ask)) {
      V.flushEdit();   // автосохранение просева — ещё под прежним именем
      S.state.user = '';
      S.LS.set('tmr.user', '');
      render(false);
    }
  };

  document.getElementById('sync').onclick = function () {
    if (S.state.info.version && S.state.info.version !== S.NEED_SERVER) {
      if (S.compareVer && S.compareVer(S.state.info.version, S.NEED_SERVER) > 0) {
        V.flushEdit();
        S.persist();
        S.toast('Программа обновлена до v' + S.state.info.version + ' — перезагружаю страницу…');
        setTimeout(function () { location.reload(); }, 350);
        return;
      }
      S.toast('На компьютере фермы запущена другая версия. Закройте «Анализ кормления» (правый клик по иконке возле часов → Выход) и запустите новую версию.');
      return;
    }
    if (S.pushErrors && S.pushErrors().length > 0) {
      var peList = S.pushErrors();
      location.hash = '#/settings/data';
      S.toast('Отклонено сервером записей: ' + peList.length + '. Причина: ' + (peList[0].error || 'см. Настройки'));
      return;
    }
    if (!renderSeq) return;
    S.sync().then(function () {
      var peAfter = S.pushErrors ? S.pushErrors() : [];
      if (peAfter.length > 0) {
        S.toast('Отклонено сервером записей: ' + peAfter.length + '. Подробности в Настройках.');
      } else if (!S.state.online && S.state.serverError) {
        S.toast('Компьютер фермы на связи, но ответил ошибкой ' + S.state.serverError + '. Записи хранятся в устройстве и уйдут позже. Если не проходит, перезапустите на нём программу.');
      } else if (!S.state.online) {
        S.toast('Нет связи с компьютером фермы. Проверьте, что он включён и это устройство в его сети. Записи хранятся в устройстве и уйдут позже.');
      } else if (S.state.outbox.length) {
        S.toast(S.state.lastPushError || 'Отправляю записи…');
      } else {
        S.toast('Всё сохранено в общей базе');
      }
    });
  };

  function start() {
    S.paintSync();
    render(false);
    setInterval(function () { S.sync({ silent: true }); }, 20000);
    Promise.resolve(S.sync()).then(function () { updateNavBadges(); });
  }

  S.api('/api/info').then(function (i) {
    S.state.info = i;
    S.paintSync();
    updateNavBadges();
    if (renderSeq && /^#\/(s|settings|intake|diag)(\/|$)/.test(location.hash) && !isEditingInView() && !V.isDirty()) render(true);
  }).catch(function () { /* нет связи — обойдёмся */ });

  if (navigator.serviceWorker && navigator.serviceWorker.getRegistrations) {
    navigator.serviceWorker.getRegistrations().then(function (regs) {
      regs.forEach(function (r) { r.unregister(); });
    }).catch(function () { /* не критично */ });
  }
  if (root.caches && root.caches.keys) {
    root.caches.keys().then(function (keys) {
      keys.forEach(function (k) {
        if (/^tmr-/i.test(k)) root.caches.delete(k);
      });
    }).catch(function () { /* не критично */ });
  }

  S.ready.then(start);
})(window);
