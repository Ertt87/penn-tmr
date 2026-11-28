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
    'add': ['add', V.viewAdd],
    'summary': ['summary', V.viewSummary],
    'settings': ['settings', V.viewSettings],
    'help': ['help', V.viewHelp]
  };

  var curHash = location.hash || '#/';
  var revertingHash = false;

  function render(fromRemote) {
    V.flushEdit();
    U.hideChartTip();
    view.oninput = view.onclick = view.onkeydown = null;
    if (!fromRemote) V.resetEditState();

    var parts = location.hash.replace(/^#\/?/, '').split('/'), key = parts[0], navKey = '';
    document.body.classList.toggle('is-gate', !S.state.user);
    S.updateUserBadge();

    if (!S.state.user) {
      V.viewWho();
    } else if (key === 'new') {
      V.newSession();
      curHash = location.hash;
      return;
    } else if (key === 'edit') {
      navKey = 'edit';
      V.viewEdit(parts[1]);
    } else if (key === 's') {
      navKey = 'history';
      V.viewReport(parts[1]);
    } else {
      if (key === 'group' && parts[1]) {
        try { V.setTrendGroup(decodeURIComponent(parts.slice(1).join('/'))); } catch (e) { /* испорченный адрес */ }
      }
      var r = routes[key] || routes[''];
      navKey = r[0];
      r[1]();
    }

    U.$$('#nav a').forEach(function (a) {
      a.classList.toggle('is-on', a.dataset.nav === navKey || (a.dataset.nav === 'add' && /^(edit|intake|manure)$/.test(navKey)));
    });
    if (!fromRemote) {
      root.scrollTo(0, 0);
      var active = document.activeElement;
      if (!active || !view.contains(active)) view.focus({ preventScroll: true });
    }
    curHash = location.hash || '#/';
  }

  S.setOnRemote(function () {
    var a = document.activeElement;
    if ((a && /INPUT|TEXTAREA|SELECT/.test(a.tagName) && view.contains(a)) || V.isDirty()) {
      S.toast('Пришли новые данные с другого устройства');
      return;
    }
    render(true);
  });

  root.App = { render: render };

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
  root.addEventListener('beforeunload', function () { V.flushEdit(); S.sendBeaconNow(); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) S.sync(); });

  var lastWide = root.innerWidth >= 900, resizeTimer = null;
  root.addEventListener('resize', function () {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      var nowWide = root.innerWidth >= 900;
      if (nowWide !== lastWide) {
        lastWide = nowWide;
        if (/^#\/(group|trends|s)(\/|$)/.test(location.hash)) render(true);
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
      S.toast('На компьютере фермы запущена прежняя версия. Закройте чёрное окно и снова запустите «Запустить.bat».');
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

  S.paintSync();
  render(false);
  S.sync();
})(window);
