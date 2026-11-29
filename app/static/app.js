/* «Просевы TMR» — маршрутизатор и точка входа. */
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
    'manure': ['manure', V.viewManure],
    'dm': ['dm', V.viewDm],
    'add': ['add', V.viewAdd],
    'summary': ['summary', V.viewSummary],
    'settings': ['settings', V.viewSettings],
    'help': ['help', V.viewHelp]
  };

  var curHash = location.hash || '#/';
  var prevHash = '';
  var lastNavKey = 'home';
  var revertingHash = false;
  var renderSeq = 0;
  var pendingRemoteRender = false;
  var TITLES = {
    home: 'Просевы TMR',
    add: 'Что внести — Просевы TMR',
    edit: 'Просев корма — Просевы TMR',
    intake: 'Потребление — Просевы TMR',
    manure: 'Промывка навоза — Просевы TMR',
    dm: 'СВ кормов — Просевы TMR',
    group: 'Группы — Просевы TMR',
    history: 'Журнал — Просевы TMR',
    summary: 'Сводка — Просевы TMR',
    settings: 'Настройки — Просевы TMR',
    help: 'Методика — Просевы TMR'
  };

  function decodeId(raw) {
    try { return decodeURIComponent(raw || ''); } catch (e) { return raw || ''; }
  }

  function applyNavHighlight(navKey) {
    var phone = root.innerWidth < 900;
    U.$$('#nav a').forEach(function (a) {
      var k = a.dataset.nav;
      var on = k === navKey || (phone && k === 'add' && /^(edit|intake|manure|dm)$/.test(navKey)) ||
        (phone && k === 'history' && navKey === 'summary');
      a.classList.toggle('is-on', on);
      if (on) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
    var helpBtn = document.getElementById('top-help');
    if (helpBtn) {
      helpBtn.classList.toggle('is-on', navKey === 'help');
      if (navKey === 'help') helpBtn.setAttribute('aria-current', 'page');
      else helpBtn.removeAttribute('aria-current');
    }
  }

  function render(fromRemote) {
    renderSeq++;
    pendingRemoteRender = false;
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
      document.title = 'Вход — Просевы TMR';
      V.viewWho();
    } else if (key === 'new') {
      V.newSession();
      curHash = location.hash;
      return;
    } else if (key === 'edit') {
      navKey = 'edit';
      V.viewEdit(decodeId(parts[1]));
    } else if (key === 's') {
      navKey = /^#\/group(\/|$)/.test(prevHash) ? 'group' : 'history';
      V.viewReport(decodeId(parts[1]));
    } else {
      if (key === 'group' && parts[1]) {
        try { V.setTrendGroup(decodeURIComponent(parts.slice(1).join('/'))); } catch (e) { /* испорченный адрес */ }
      }
      if (key === 'dm' && parts[1]) {
        try { V.setDmFeed(decodeURIComponent(parts.slice(1).join('/'))); } catch (e) { /* испорченный адрес */ }
      }
      if (key === 'history' && parts[1] && V.setHistoryTab) {
        V.setHistoryTab(decodeId(parts[1]));
      }
      var r = routes[key] || routes[''];
      navKey = r[0];
      r[1]();
    }

    lastNavKey = navKey;
    if (S.state.user) document.title = TITLES[navKey] || 'Просевы TMR';
    applyNavHighlight(navKey);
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

  S.setOnRemote(function () {
    if (isEditingInView() || V.isDirty()) {
      pendingRemoteRender = true;
      S.toast('Пришли новые данные с другого устройства');
      return;
    }
    render(true);
  });

  view.addEventListener('focusout', function () {
    if (!pendingRemoteRender) return;
    setTimeout(function () {
      if (pendingRemoteRender && !isEditingInView() && !V.isDirty()) {
        render(true);
      }
    }, 0);
  });

  root.App = {
    render: render,
    renderSeq: function () { return renderSeq; },
    prevHash: function () { return prevHash; }
  };

  root.addEventListener('hashchange', function () {
    if (revertingHash) { revertingHash = false; return; }
    if (V.isDirty() && !confirm('Есть несохранённые данные. Уйти без сохранения?')) {
      revertingHash = true;
      location.hash = curHash;
      return;
    }
    render(false);
  });

  root.addEventListener('online', S.sync);
  root.addEventListener('pagehide', function () { V.flushEdit(); S.sendBeaconNow(); });
  root.addEventListener('beforeunload', function (e) {
    V.flushEdit();
    S.sendBeaconNow();
    if (V.isDirty()) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) S.sync(); });

  var lastWide = root.innerWidth >= 900, lastCols = root.innerWidth >= 1060, resizeTimer = null;
  root.addEventListener('resize', function () {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      var nowWide = root.innerWidth >= 900, nowCols = root.innerWidth >= 1060;
      if (nowWide !== lastWide || nowCols !== lastCols) {
        if (nowWide !== lastWide) applyNavHighlight(lastNavKey);
        lastWide = nowWide;
        lastCols = nowCols;
        if (/^#\/(group|trends|s|dm)(\/|$)/.test(location.hash)) render(true);
      }
    }, 200);
  });

  document.getElementById('top-user').onclick = function () {
    if (!S.state.user) return;
    if (confirm('Сменить пользователя «' + S.state.user + '»?')) {
      S.state.user = '';
      S.LS.set('tmr.user', '');
      render(false);
    }
  };

  document.getElementById('sync').onclick = function () {
    if (S.state.info.version && S.state.info.version !== S.NEED_SERVER) {
      S.toast('На компьютере фермы запущена другая версия. Закройте «Просевы TMR» (правый клик по иконке возле часов → Выход) и запустите новую версию.');
      return;
    }
    S.sync().then(function () {
      S.toast(S.state.online ? (S.state.outbox.length ? 'Отправляю записи…' : 'Всё сохранено в общей базе') : 'Нет связи с компьютером фермы. Записи хранятся в устройстве и уйдут позже.');
    });
  };

  setInterval(S.sync, 20000);
  S.api('/api/info').then(function (i) {
    S.state.info = i;
    S.paintSync();
    if (/^#\/(s|settings)/.test(location.hash)) render(true);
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

  S.paintSync();
  render(false);
  S.sync();
})(window);
