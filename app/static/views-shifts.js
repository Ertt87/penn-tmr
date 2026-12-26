/* Экран «График смен»: кто из механизаторов работал на каждом миксере (одна смена в сутки). */
(function (root) {
  'use strict';
  var T = root.TMR, S = root.Store, U = root.UI, V = root.Views, C = V._;
  var $ = U.$, $$ = U.$$, esc = U.esc, todayIso = U.todayIso;

  var RUNS = [[0, 'Каждый день'], [1, 'Через день (1 / 1)'], [2, '2 через 2'], [3, '3 через 3'], [4, '4 через 4'], [7, 'Неделя через неделю']];
  var month = '';
  var allMixers = false;
  var fill = null;      // черновик быстрого заполнения
  var toToday = true;   // на телефоне список длинный: при входе показать сегодняшний день
  var undo = null;      // [{date, mixer, oper}] — как было до последнего заполнения

  C.onReset(function () { fill = null; undo = null; toToday = true; });

  function setShiftMonth(ym) {
    if (/^\d{4}-(0[1-9]|1[0-2])$/.test(ym || '')) month = ym;
  }

  // Работа миксеров по дням: {дата: {ключ миксера: {name, groups, oper}}} — из ведомости, просевов и Kepler.
  function mixerWork(st) {
    var map = {};
    var put = function (date, mixer, group, oper) {
      String(mixer || '').split(',').forEach(function (m) {
        var name = m.trim(), k = T.mixerKey(name);
        if (!date || !k) return;
        if (!map[date]) map[date] = {};
        var e = map[date][k] || (map[date][k] = { name: name, groups: {}, oper: '' });
        if (group) e.groups[group] = true;
        if (oper && !e.oper) e.oper = oper;
      });
    };
    S.intakes().forEach(function (r) { put(r.data.date, r.data.mixer, r.data.group, ''); });
    S.sessions().forEach(function (r) {
      if ((r.data.kind || 'TMR') === 'TMR') put(r.data.date, r.data.mixer, r.data.group, r.data.oper);
    });
    S.keplerDays().forEach(function (r) {
      (r.data.batches || []).forEach(function (b) {
        (b.grps && b.grps.length ? b.grps : [{}]).forEach(function (g) { put(r.data.date, T.localMixer(b.mx, st), g.g || g.kn, b.opSrc === 'shift' ? '' : b.op); });
      });
    });
    return map;
  }

  function plural(n, one, few, many) {
    var a = n % 100, b = n % 10;
    return a > 10 && a < 20 ? many : (b === 1 ? one : (b > 1 && b < 5 ? few : many));
  }

  function viewShifts() {
    var st = S.settings(), vEl = C.getView(), crew = S.shiftCrew(), work = mixerWork(st), today = todayIso();
    if (!month) month = today.slice(0, 7);
    var days = C.monthDays(month);

    // Показываем миксеры, которые работали или стоят в графике; остальные — по кнопке.
    var seen = {}, extra = [];
    Object.keys(work).forEach(function (d) { Object.keys(work[d]).forEach(function (k) { seen[k] = work[d][k].name; }); });
    // Миксер могли убрать из справочника, но его смены остаются в графике.
    S.shifts().forEach(function (r) {
      Object.keys(r.data.crew || {}).forEach(function (m) { var nm = T.localMixer(m, st), k = T.mixerKey(nm); if (k && !seen[k]) seen[k] = nm; });
    });
    var known = st.mixers.map(T.mixerKey);
    Object.keys(seen).forEach(function (k) { if (known.indexOf(k) < 0 && seen[k]) extra.push(seen[k]); });
    var everyMixer = st.mixers.concat(extra);
    var active = everyMixer.filter(function (m) { return Object.prototype.hasOwnProperty.call(seen, T.mixerKey(m)); });
    var mixers = (allMixers || !active.length) ? everyMixer : active;
    var hiddenCnt = everyMixer.length - active.length;

    var gaps = 0, stat = {}, operSet = [];
    var cellHtml = function (iso) {
      var dayCrew = crew[iso] || {}, dayWork = work[iso] || {}, cnt = {};
      mixers.forEach(function (m) { var o = dayCrew[T.mixerKey(m)]; if (o) cnt[o] = (cnt[o] || 0) + 1; });
      var wd = C.weekdayIdx(iso);
      return '<div class="sh-day' + (wd > 4 ? ' is-off' : '') + (iso === today ? ' is-today' : '') + '"><div class="sh-date"><b>' + (+iso.slice(8)) + '</b><span>' + C.WEEKDAYS[wd] + '</span></div><div class="sh-slots">' +
        mixers.map(function (m) {
          var k = T.mixerKey(m), op = dayCrew[k] || '', w = dayWork[k], grpN = w ? Object.keys(w.groups).length : 0;
          var gap = Boolean(w && !op);
          if (gap) gaps++;
          if (op) {
            if (operSet.indexOf(op) < 0) operSet.push(op);
            if (!stat[op]) stat[op] = {};
            stat[op][k] = (stat[op][k] || 0) + 1;
          }
          var hint = [];
          if (grpN) hint.push(grpN + ' ' + plural(grpN, 'группа', 'группы', 'групп'));
          if (op && cnt[op] > 1) hint.push('на двух миксерах');
          if (gap && w.oper) hint.push('в просеве: ' + w.oper);
          return '<label class="sh-slot' + (gap ? ' is-gap' : (op ? ' is-set' : '')) + '"><span>' + esc(m) + '</span>' +
            '<select data-sh-day="' + iso + '" data-sh-mx="' + esc(m) + '" aria-label="' + esc(T.ruDate(iso) + ', ' + m + ': механизатор') + '"' + (op ? ' title="' + esc(op) + '"' : '') + '>' +
            U.options(st.opers, op, '—', 'новый механизатор') + '</select>' +
            (hint.length ? '<small>' + esc(hint.join(' · ')) + '</small>' : '') + '</label>';
        }).join('') + '</div></div>';
    };
    var lead = '';
    for (var i = 0; i < C.weekdayIdx(days[0]); i++) lead += '<div class="sh-day is-empty" aria-hidden="true"></div>';
    var gridHtml = days.map(cellHtml).join('');

    if (!fill) fill = { mixer: '', first: '', second: '', from: '', to: '', run: 0, over: false, cont: true, month: '' };
    if (mixers.indexOf(fill.mixer) < 0) fill.mixer = mixers[0] || '';
    if (fill.month !== month) { fill.month = month; fill.from = days[0]; fill.to = days[days.length - 1]; }

    var opers = operSet.sort(function (a, b) { return a.localeCompare(b, 'ru'); });
    var statHtml = opers.length ? '<div class="tbl-wrap"><table><thead><tr><th class="l">Механизатор</th>' + mixers.map(function (m) { return '<th>' + esc(m) + '</th>'; }).join('') + '<th>Всего смен</th></tr></thead><tbody>' +
      opers.map(function (op) {
        var tot = 0;
        return '<tr><td class="l"><b>' + esc(op) + '</b></td>' + mixers.map(function (m) { var n = stat[op][T.mixerKey(m)] || 0; tot += n; return '<td>' + (n || '—') + '</td>'; }).join('') + '<td><b>' + tot + '</b></td></tr>';
      }).join('') + '</tbody></table></div>' : '<div class="empty">За этот месяц смены ещё не расставлены</div>';

    var fillHtml = '<div class="card"><h2>Заполнить по схеме</h2><p class="small muted" style="margin:-2px 0 10px">Первый работает указанное число смен подряд, затем столько же — сменщик.</p><div class="fields fields-2">' +
      '<label class="field"><span>Миксер</span><select id="sf-mixer">' + mixers.map(function (m) { return '<option' + (m === fill.mixer ? ' selected' : '') + '>' + esc(m) + '</option>'; }).join('') + '</select></label>' +
      '<label class="field"><span>Схема</span><select id="sf-run">' + RUNS.map(function (r) { return '<option value="' + r[0] + '"' + (r[0] === fill.run ? ' selected' : '') + '>' + r[1] + '</option>'; }).join('') + '</select></label>' +
      '<label class="field"><span>Первый</span><select id="sf-first">' + U.options(st.opers, fill.first, '— механизатор —', 'новый механизатор') + '</select></label>' +
      '<label class="field"><span>Сменщик</span><select id="sf-second"' + (fill.run ? '' : ' disabled') + '>' + U.options(st.opers, fill.second, fill.run ? '— нет —' : 'не нужен', 'новый механизатор') + '</select></label>' +
      '<label class="field"><span>С</span><input type="date" id="sf-from" value="' + esc(fill.from) + '"></label>' +
      '<label class="field"><span>По</span><input type="date" id="sf-to" value="' + esc(fill.to) + '"></label></div>' +
      '<div class="actions" style="margin-top:12px"><label class="mark' + (fill.over ? ' is-on' : '') + '"><input type="checkbox" id="sf-over"' + (fill.over ? ' checked' : '') + '> Заменить уже расставленные</label>' +
      (fill.run ? '<label class="mark' + (fill.cont ? ' is-on' : '') + '"><input type="checkbox" id="sf-cont"' + (fill.cont ? ' checked' : '') + '> Продолжить прежнее чередование</label>' : '') +
      '<button type="button" class="btn btn-primary" id="sf-go">Заполнить</button>' +
      (undo ? '<button type="button" class="btn" id="sf-undo">Отменить заполнение</button>' : '') + '</div></div>';

    vEl.innerHTML = '<div class="fade-in"><div class="page-head"><div><a class="back-link only-phone" href="#/add">← Что внести</a><h1>График смен</h1><p>Кто из механизаторов работал на каждом миксере. Одна смена в сутки.</p></div>' +
      '<div class="actions"><a class="btn btn-sm" href="#/diag/kepler">Работа по сменам →</a></div></div>' +
      (mixers.length ? '<div class="card"><div class="card-head"><div class="sh-nav"><button type="button" class="cal-nav" data-shm="-1" aria-label="Предыдущий месяц">‹</button><h2>' + esc(C.monthTitle(month)) + '</h2>' +
        '<button type="button" class="cal-nav" data-shm="1" aria-label="Следующий месяц">›</button></div>' +
        '<div class="actions">' + (month !== today.slice(0, 7) ? '<button type="button" class="link-pill" id="sh-now">Текущий месяц</button>' : '') +
        (hiddenCnt > 0 && active.length ? '<button type="button" class="link-pill' + (allMixers ? ' is-on' : '') + '" id="sh-all" aria-pressed="' + (allMixers ? 'true' : 'false') + '">Все миксеры (' + everyMixer.length + ')</button>' : '') + '</div></div>' +
        (gaps ? '<p class="small t-warn" style="margin:0 0 10px">Выделено: миксер работал, а механизатор не указан — ' + gaps + ' ' + plural(gaps, 'смена', 'смены', 'смен') + '.</p>' : '') +
        '<div class="sh-grid">' + lead + gridHtml + '</div></div>' +
        '<div class="grid cols-2">' + fillHtml + '<div class="card"><h2>Смен за месяц</h2>' + statHtml + '</div></div>'
        : '<div class="card empty"><b>В справочнике нет миксеров</b>Добавьте их в <a href="#/settings/farm">Настройках</a>.</div>') + '</div>';

    if (toToday) {
      toToday = false;
      var tEl = $('.sh-day.is-today', vEl);
      if (tEl && root.innerWidth < 760) setTimeout(function () { if (document.body.contains(tEl)) tEl.scrollIntoView({ block: 'center' }); }, 0);
    }
    $$('[data-shm]', vEl).forEach(function (b) {
      b.onclick = function () {
        var dir = b.dataset.shm;
        goMonth(C.shiftMonth(month, +dir));
        var again = $('[data-shm="' + dir + '"]', vEl);
        if (again) again.focus();
      };
    });
    if ($('#sh-now')) $('#sh-now').onclick = function () { goMonth(today.slice(0, 7)); };
    if ($('#sh-all')) $('#sh-all').onclick = function () { allMixers = !allMixers; viewShifts(); };

    $$('[data-sh-day]', vEl).forEach(function (sel) {
      U.bindSelect(sel, 'opers', function (v) {
        S.setShifts([{ date: sel.dataset.shDay, mixer: sel.dataset.shMx, oper: v }]);
        undo = null;
        repaint('[data-sh-day="' + sel.dataset.shDay + '"][data-sh-mx="' + sel.dataset.shMx.replace(/["\\]/g, '\\$&') + '"]');
      });
    });

    if ($('#sf-go')) {
      $('#sf-mixer').onchange = function (e) { fill.mixer = e.target.value; };
      $('#sf-run').onchange = function (e) { fill.run = +e.target.value; if (!fill.run) fill.second = ''; repaint('#sf-run'); };
      U.bindSelect($('#sf-first'), 'opers', function (v) { fill.first = v; });
      U.bindSelect($('#sf-second'), 'opers', function (v) { fill.second = v; });
      $('#sf-from').onchange = function (e) { fill.from = e.target.value; };
      $('#sf-to').onchange = function (e) { fill.to = e.target.value; };
      $('#sf-over').onchange = function (e) { fill.over = e.target.checked; e.target.parentNode.classList.toggle('is-on', fill.over); };
      if ($('#sf-cont')) $('#sf-cont').onchange = function (e) { fill.cont = e.target.checked; e.target.parentNode.classList.toggle('is-on', fill.cont); };
      $('#sf-go').onclick = function () {
        if (!fill.first) { S.toast('Выберите механизатора'); $('#sf-first').focus(); return; }
        if (!fill.from || !fill.to || fill.to < fill.from) { S.toast('Проверьте даты: «по» не раньше «с»'); $('#sf-from').focus(); return; }
        if (T.dayNum(fill.to) - T.dayNum(fill.from) > 366) { S.toast('За один раз можно заполнить не больше года'); return; }
        if (fill.run && fill.second === fill.first) { S.toast('Сменщик и первый — один и тот же человек'); return; }
        var cur = S.shiftCrew(), k = T.mixerKey(fill.mixer);
        var own = {};
        Object.keys(cur).forEach(function (d) { own[d] = cur[d][k] || ''; });
        var phase = fill.cont ? T.shiftPhase(own, fill.from, fill.first, fill.second, fill.run) : 0;
        var items = T.shiftPattern(fill.from, fill.to, fill.first, fill.second, fill.run, phase)
          .map(function (x) { return { date: x.date, mixer: fill.mixer, oper: x.oper, prev: (cur[x.date] || {})[k] || '' }; })
          .filter(function (x) { return x.prev !== x.oper && (fill.over || !x.prev); });
        if (!items.length) { S.toast(fill.over ? 'График уже такой' : 'Свободных смен в этом периоде нет'); return; }
        S.setShifts(items);
        undo = items.map(function (x) { return { date: x.date, mixer: x.mixer, oper: x.prev }; });
        var gone = items.filter(function (x) { return !x.oper; }).length;
        S.toast('Расставлено смен: ' + (items.length - gone) + (gone ? ' · освобождено: ' + gone : ''));
        repaint('#sf-undo');
      };
      if ($('#sf-undo')) $('#sf-undo').onclick = function () {
        S.setShifts(undo);
        undo = null;
        S.toast('Заполнение отменено');
        repaint('#sf-go');
      };
    }
  }

  function goMonth(ym) {
    month = ym;
    undo = null;
    if (root.history && root.history.replaceState) root.history.replaceState(null, '', '#/shifts/' + ym);
    viewShifts();
  }

  // Перерисовать, сохранив место на странице и фокус.
  function repaint(focusSel) {
    var y = root.scrollY;
    viewShifts();
    root.scrollTo(0, y);
    var el = focusSel && $(focusSel, C.getView());
    if (el) el.focus({ preventScroll: true });
  }

  V.setShiftMonth = setShiftMonth;
  V.viewShifts = viewShifts;
})(window);
