/* Общие хелперы и состояние экранов «Анализ кормления». */
(function (root) {
  'use strict';
  var T = root.TMR, S = root.Store, U = root.UI;
  var $ = U.$, $$ = U.$$, esc = U.esc, show = U.show, pad2 = U.pad2;
  var todayIso = U.todayIso, tag = U.tag;

  var V = root.Views = root.Views || {};
  var view = null;
  var workDates = {};
  var resetHooks = [];

  var C = V._ = {
    dirtyForm: false,
    editFlush: null,
    pendingEdit: { kind: '', id: '' },
    filters: { dm: '', intake: '', walk: '', manure: '' },
    xlsxOpts: {
      from: '', to: '', preset: 'all',
      sections: ['tmr', 'forage', 'dm', 'intake', 'walk', 'manure', 'events', 'kepler'],
      filterGroups: false, groups: null
    },
    onReset: function (fn) { resetHooks.push(fn); }
  };

  C.getView = function () { return view || (view = document.getElementById('view')); };

  // Причина блокировки FE по корму — коротко, для ячейки таблицы. Полный текст остаётся в подсказке.
  var FE_SHORT = {
    'Сводка Kepler по группе неполная или неоднозначная': 'сводка Kepler неполная',
    'Вес раздачи группы по Kepler неизвестен': 'вес неизвестен',
    'Раздача группы по Kepler загружена не полностью': 'раздачи не все',
    'Для поправки по загрузке нет плана по всем получателям замеса': 'нет плана замеса',
    'Часть раздачи группы оценочная после поправки по загрузке': 'вес по загрузке',
    'Вес раздачи группы оценочный': 'вес оценочный'
  };
  C.feShort = function (reason) { return FE_SHORT[reason] || reason || ''; };

  C.shiftIsoDays = function (baseIso, deltaDays) {
    var d = new Date((baseIso || todayIso()) + 'T12:00:00');
    d.setDate(d.getDate() + deltaDays);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  };

  C.sameSet = function (a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (b.indexOf(a[i]) < 0) return false;
    }
    return true;
  };

  C.formatGroupPickLabel = function (sel, groups, st) {
    if (!Array.isArray(sel)) return '';
    if (sel.length === 0) return 'ничего';
    for (var i = 0; i < T.GROUP_TYPES.length; i++) {
      var gt = T.GROUP_TYPES[i];
      var sub = groups.filter(function (g) { return T.groupTypeFor(g, st) === gt[0]; });
      if (sub.length && C.sameSet(sel, sub)) return gt[1];
    }
    if (sel.length <= 2) return sel.join(', ');
    return sel.length + ' из ' + groups.length;
  };

  var gPopEl = null, gPopAnchor = null, gPopDocClick = null, gPopDocKey = null, gPopWinResize = null;
  C.closeGroupFilterPop = function () {
    if (gPopDocClick) { document.removeEventListener('click', gPopDocClick, true); gPopDocClick = null; }
    if (gPopDocKey) { document.removeEventListener('keydown', gPopDocKey, true); gPopDocKey = null; }
    if (gPopWinResize) { root.removeEventListener('resize', gPopWinResize); gPopWinResize = null; }
    if (gPopAnchor) { gPopAnchor.setAttribute('aria-expanded', 'false'); gPopAnchor = null; }
    if (gPopEl) { gPopEl.hidden = true; gPopEl.innerHTML = ''; }
  };
  C.onReset(C.closeGroupFilterPop);

  C.positionFloatPop = function (el, btn) {
    if (!el || !btn || !btn.getBoundingClientRect) return;
    var rect = btn.getBoundingClientRect();
    var vw = root.innerWidth || document.documentElement.clientWidth || 1024;
    var vh = root.innerHeight || document.documentElement.clientHeight || 768;
    var popW = Math.min(316, vw - 16);
    // Окно выбора групп графика на телефоне занимает экран по высоте: иначе в списке видно две строки.
    var tall = el.getAttribute('data-tall') === '1' && vw < 600;
    el.classList.toggle('is-tall', tall);
    el.style.height = tall ? (vh - 16) + 'px' : '';
    el.style.width = popW + 'px';
    var navEl = document.getElementById('nav');
    var navR = navEl && navEl.getBoundingClientRect ? navEl.getBoundingClientRect() : null;
    var minLeft = (navR && navR.width > 0 && navR.width < vw * 0.5 && navR.height > 120 && navR.left <= 2) ? (navR.right + 8) : 8;
    var left = rect.left;
    if (left + popW > vw - 8) left = vw - popW - 8;
    if (left < minLeft) left = Math.min(minLeft, Math.max(8, vw - popW - 8));
    el.style.left = Math.round(left) + 'px';
    el.style.top = '0px';
    el.style.maxHeight = (tall ? vh - 16 : Math.min(440, vh - 20)) + 'px';
    if (tall) { el.style.top = '8px'; return; }
    var popH = el.offsetHeight || 280;
    var top = rect.bottom + 6;
    if (top + popH > vh - 10 && rect.top - 6 - popH >= 10) top = rect.top - 6 - popH;
    if (top + popH > vh - 10) top = Math.max(10, vh - popH - 10);
    el.style.top = Math.round(top) + 'px';
  };

  // Открыть общее всплывающее окно у кнопки. Повторное нажатие на ту же кнопку закрывает его.
  function openPopAt(btn) {
    if (!btn) return false;
    if (gPopEl && !gPopEl.hidden && gPopAnchor === btn) {
      C.closeGroupFilterPop();
      return false;
    }
    C.closeGroupFilterPop();
    gPopEl = document.getElementById('col-flt-pop');
    if (!gPopEl) {
      gPopEl = document.createElement('div');
      gPopEl.id = 'col-flt-pop';
      gPopEl.className = 'col-flt-pop';
      gPopEl.hidden = true;
      gPopEl.setAttribute('role', 'dialog');
      document.body.appendChild(gPopEl);
    }
    gPopAnchor = btn;
    btn.setAttribute('aria-expanded', 'true');
    gPopEl.removeAttribute('data-tall');
    gPopEl.hidden = false;
    return true;
  }

  function listenPop() {
    gPopDocClick = function (e) {
      if (!gPopEl || gPopEl.hidden) return;
      if (gPopEl.contains(e.target) || (gPopAnchor && gPopAnchor.contains(e.target))) return;
      C.closeGroupFilterPop();
    };
    gPopDocKey = function (e) {
      if (e.key !== 'Escape') return;
      var back = gPopAnchor;
      C.closeGroupFilterPop();
      if (back && back.focus) back.focus();
    };
    gPopWinResize = function () {
      if (gPopAnchor && document.body.contains(gPopAnchor)) C.positionFloatPop(gPopEl, gPopAnchor);
      else C.closeGroupFilterPop();
    };
    setTimeout(function () {
      if (!gPopDocClick) return;
      document.addEventListener('click', gPopDocClick, true);
      document.addEventListener('keydown', gPopDocKey, true);
      root.addEventListener('resize', gPopWinResize);
    }, 0);
  }

  var MONTHS = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];
  var WEEKDAYS = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
  C.WEEKDAYS = WEEKDAYS;
  C.weekdayIdx = function (iso) { return (new Date(iso + 'T12:00:00').getDay() + 6) % 7; };
  C.monthTitle = function (ym) { return MONTHS[+ym.slice(5, 7) - 1] + ' ' + ym.slice(0, 4); };
  C.shiftMonth = function (ym, delta) {
    var m = +ym.slice(0, 4) * 12 + (+ym.slice(5, 7) - 1) + delta;
    return Math.floor(m / 12) + '-' + pad2(m % 12 + 1);
  };
  C.monthDays = function (ym) {
    var n = new Date(+ym.slice(0, 4), +ym.slice(5, 7), 0).getDate(), out = [];
    for (var d = 1; d <= n; d++) out.push(ym + '-' + pad2(d));
    return out;
  };

  /* Выпадающий календарь для периода.
     o: {from, to, marks: {iso: true}, presets: [{label, from, to, id}], active: id, onPick(from, to, presetId)} */
  C.openRangePop = function (btn, o) {
    if (!openPopAt(btn)) return;
    var ym = (o.to || o.from || todayIso()).slice(0, 7), start = null, focusIso = '';
    var marks = o.marks || {};
    var paintCal = function () {
      var days = C.monthDays(ym), lead = C.weekdayIdx(days[0]), cells = '';
      var a = start || o.from, b = start ? start : o.to, tabIso = focusIso || (days.indexOf(b) >= 0 ? b : days[0]);
      for (var i = 0; i < lead; i++) cells += '<span></span>';
      days.forEach(function (iso) {
        var on = a && b && iso >= a && iso <= b;
        cells += '<button type="button" class="cal-day' + (on ? ' is-in' : '') + (iso === a || iso === b ? ' is-edge' : '') + (marks[iso] ? ' has-data' : '') + (iso === todayIso() ? ' is-today' : '') +
          '" data-cal="' + iso + '" tabindex="' + (iso === tabIso ? '0' : '-1') + '" aria-pressed="' + (on ? 'true' : 'false') + '" aria-label="' + T.ruDate(iso) + (marks[iso] ? ', есть данные' : ', данных нет') + '">' + (+iso.slice(8)) + '</button>';
      });
      gPopEl.innerHTML = '<div class="cal-presets">' + (o.presets || []).map(function (p, i) {
          return '<button type="button" class="link-pill' + (!start && o.active === p.id ? ' is-on' : '') + '" data-calp="' + i + '">' + esc(p.label) + '</button>';
        }).join('') + '</div>' +
        '<div class="cal-head"><button type="button" class="cal-nav" data-calm="-1" aria-label="Предыдущий месяц">‹</button><b>' + esc(C.monthTitle(ym)) + '</b>' +
        '<button type="button" class="cal-nav" data-calm="1" aria-label="Следующий месяц">›</button></div>' +
        '<div class="cal-grid" role="group" aria-label="Дни месяца">' + WEEKDAYS.map(function (w) { return '<i>' + w + '</i>'; }).join('') + cells + '</div>' +
        '<div class="cal-foot small muted">' + (start ? 'Начало ' + esc(T.ruDate(start)) + '. Теперь выберите последний день.' : 'Нажмите первый и последний день. Точка — есть данные.') + '</div>';
      $$('[data-calp]', gPopEl).forEach(function (b) {
        b.onclick = function () {
          var p = o.presets[+b.dataset.calp];
          C.closeGroupFilterPop();
          o.onPick(p.from, p.to, p.id);
        };
      });
      $$('[data-calm]', gPopEl).forEach(function (b) {
        b.onclick = function () {
          var dir = b.dataset.calm;
          ym = C.shiftMonth(ym, +dir);
          focusIso = '';
          paintCal();
          var again = $('[data-calm="' + dir + '"]', gPopEl);
          if (again) again.focus();
        };
      });
      $$('[data-cal]', gPopEl).forEach(function (b) {
        b.onclick = function () {
          var iso = b.dataset.cal;
          if (!start) {
            start = iso;
            focusIso = iso;
            paintCal();
            var f = $('[data-cal="' + iso + '"]', gPopEl);
            if (f) f.focus();
            return;
          }
          var lo = start < iso ? start : iso, hi = start < iso ? iso : start;
          C.closeGroupFilterPop();
          o.onPick(lo, hi, '');
        };
        b.onkeydown = function (e) {
          var step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
          if (!step) return;
          e.preventDefault();
          focusIso = C.shiftIsoDays(b.dataset.cal, step);
          ym = focusIso.slice(0, 7);
          paintCal();
          var f = $('[data-cal="' + focusIso + '"]', gPopEl);
          if (f) f.focus();
        };
      });
      C.positionFloatPop(gPopEl, btn);
    };
    paintCal();
    listenPop();
  };

  // Экран перерисовали, а окно осталось открытым: привязать его к новой кнопке.
  C.reanchorPop = function (btn) {
    if (!btn || !gPopEl || gPopEl.hidden) return;
    gPopAnchor = btn;
    btn.setAttribute('aria-expanded', 'true');
    C.positionFloatPop(gPopEl, btn);
  };

  /* o (необязательно): title; sets: [{label, groups}] — готовые наборы вместо типов групп; mark(g) — значок у выбранной группы;
     none(g) — подпись вместо типа; extra: {title, items: [{id, label, mark, on}], onToggle(id)} — дополнительные переключатели;
     tall — на телефоне окно во всю высоту экрана, список занимает всё свободное место. */
  C.openGroupFilterPop = function (btn, allGroups, curSelOrNull, st, onChange, o) {
    if (!openPopAt(btn)) return;
    o = o || {};
    if (o.tall) gPopEl.setAttribute('data-tall', '1');
    var sets = o.sets || T.GROUP_TYPES.map(function (gt) {
      return { label: gt[1], groups: allGroups.filter(function (g) { return T.groupTypeFor(g, st) === gt[0]; }) };
    });
    var curSel = Array.isArray(curSelOrNull) ? curSelOrNull.slice() : null;

    var paintPop = function () {
      // Поиск, прокрутка и фокус переживают перерисовку списка.
      var oldQ = $('#cgp-q', gPopEl), q0 = oldQ ? oldQ.value : '', oldList = $('.col-flt-list', gPopEl), top0 = oldList ? oldList.scrollTop : 0;
      var act = document.activeElement, focusSel = '';
      if (act && gPopEl.contains(act)) ['cgpval', 'cgpGt', 'cgpExtra'].forEach(function (k) {
        if (act.dataset[k] !== undefined) focusSel = '[data-' + k.replace(/[A-Z]/g, function (x) { return '-' + x.toLowerCase(); }) + '="' + act.dataset[k].replace(/["\\]/g, '\\$&') + '"]';
      });
      var typePills = sets.map(function (x, i) {
        if (!x.groups.length) return '';
        var on = Array.isArray(curSel) && C.sameSet(curSel, x.groups);
        return '<button type="button" class="link-pill' + (on ? ' is-on' : '') + '" data-cgp-gt="' + i + '">' + esc(x.label) + ' (' + x.groups.length + ')</button>';
      }).join('');
      var extraHtml = o.extra ? '<div class="cgp-extra"><span class="small muted">' + esc(o.extra.title) + '</span>' + o.extra.items.map(function (x) {
        return '<button type="button" class="link-pill' + (x.on ? ' is-on' : '') + '" data-cgp-extra="' + esc(x.id) + '" aria-pressed="' + Boolean(x.on) + '">' + (x.mark || '') + esc(x.label) + '</button>';
      }).join('') + '</div>' : '';
      gPopEl.innerHTML = '<div class="col-flt-head"><b>' + esc(o.title || 'Фильтр: Группы') + '</b><span class="small muted">' + (Array.isArray(curSel) ? (curSel.length + '/' + allGroups.length) : 'все') + '</span></div>' +
        '<div class="home-grp-tools">' +
        '<button type="button" class="link-pill' + (!Array.isArray(curSel) ? ' is-on' : '') + '" data-cgp-gt="__all">Все (' + allGroups.length + ')</button>' +
        '<button type="button" class="link-pill" data-cgp-gt="__none">Снять все</button>' + typePills + '</div>' + extraHtml +
        (allGroups.length > 8 ? '<input type="text" class="inline-search" id="cgp-q" placeholder="Поиск группы…" autocomplete="off" style="margin:6px 0 4px">' : '') +
        '<div class="home-grp-list col-flt-list">' + (allGroups.length ? allGroups.map(function (g) {
          var chk = !Array.isArray(curSel) || curSel.indexOf(g) >= 0;
          var gLbl = (o.none && o.none(g)) || T.GROUP_TYPE_LABEL[T.groupTypeFor(g, st)] || 'Дойные';
          return '<label class="home-grp-item" data-cgplbl="' + esc(g.toLowerCase()) + '"><input type="checkbox" data-cgpval="' + esc(g) + '"' + (chk ? ' checked' : '') + '>' +
            (o.mark ? o.mark(g) : '') + '<span class="home-grp-name">' + esc(g) + '</span><span class="muted small">' + esc(gLbl) + '</span></label>';
        }).join('') : '<p class="small muted" style="margin:6px 0">Групп пока нет</p>') + '</div>' +
        '<div class="col-flt-foot"><button type="button" class="link-pill" id="cgp-clr">Показать все</button><button type="button" class="btn btn-sm btn-primary" id="cgp-done">Готово</button></div>';

      $$('[data-cgp-gt]', gPopEl).forEach(function (b) {
        b.onclick = function () {
          var gt = b.dataset.cgpGt;
          curSel = gt === '__all' ? null : (gt === '__none' ? [] : sets[+gt].groups.slice());
          changed();
        };
      });
      $$('[data-cgpval]', gPopEl).forEach(function (cb) {
        cb.onchange = function () {
          var base = Array.isArray(curSel) ? curSel.slice() : allGroups.slice();
          var v = cb.dataset.cgpval, idx = base.indexOf(v);
          if (cb.checked && idx < 0) base.push(v);
          else if (!cb.checked && idx >= 0) base.splice(idx, 1);
          curSel = (base.length === allGroups.length && C.sameSet(base, allGroups)) ? null : base;
          changed();
        };
      });
      $$('[data-cgp-extra]', gPopEl).forEach(function (b) {
        b.onclick = function () { o.extra.onToggle(b.dataset.cgpExtra); paintPop(); };
      });
      if ($('#cgp-q', gPopEl)) {
        var search = function () {
          var q = $('#cgp-q', gPopEl).value.trim().toLowerCase();
          $$('.home-grp-item[data-cgplbl]', gPopEl).forEach(function (lbl) {
            lbl.hidden = Boolean(q && (lbl.dataset.cgplbl || '').indexOf(q) < 0);
          });
        };
        $('#cgp-q', gPopEl).oninput = search;
        $('#cgp-q', gPopEl).value = q0;
        if (q0) search();
      }
      if ($('#cgp-clr', gPopEl)) {
        $('#cgp-clr', gPopEl).onclick = function () { curSel = null; changed(); };
      }
      if ($('#cgp-done', gPopEl)) {
        $('#cgp-done', gPopEl).onclick = C.closeGroupFilterPop;
      }
      C.positionFloatPop(gPopEl, gPopAnchor);
      if ($('.col-flt-list', gPopEl)) $('.col-flt-list', gPopEl).scrollTop = top0;
      var back = focusSel && $(focusSel, gPopEl);
      if (back) back.focus({ preventScroll: true });
    };
    // Сначала экран: от него зависят значки групп в списке.
    var changed = function () { if (onChange) onChange(curSel); paintPop(); };

    paintPop();
    listenPop();
  };

  C.getWorkDate = function (scope) {
    var td = todayIso(), cur = workDates[scope];
    if (cur && cur.day === td && cur.val) return cur.val;
    return td;
  };
  C.hasWorkDate = function (scope) { return Boolean(workDates[scope]); };
  C.setWorkDate = function (scope, val) {
    if (val) workDates[scope] = { day: todayIso(), val: val };
  };

  C.feedLabel = function (name, st) {
    if (!name) return '';
    var feeds = (st && st.feeds) || [];
    for (var i = 0; i < feeds.length; i++) {
      var f = feeds[i];
      if (f && f.name === name && f.crop !== 'Готовый TMR' && T.isNum(f.harvestYear)) {
        var yrStr = String(Math.round(f.harvestYear));
        return name.indexOf(yrStr) >= 0 ? name : (name + ' (' + yrStr + '\u00A0г.)');
      }
    }
    return name;
  };

  C.feedSelectHtml = function (list, curVal, placeholder, addLabel, st) {
    var html = placeholder ? '<option value="">' + esc(placeholder) + '</option>' : '';
    var seen = false;
    (list || []).forEach(function (v) {
      if (v === curVal) seen = true;
      html += '<option value="' + esc(v) + '"' + (v === curVal ? ' selected' : '') + '>' + esc(C.feedLabel(v, st)) + '</option>';
    });
    if (curVal && !seen) html += '<option value="' + esc(curVal) + '" selected>' + esc(C.feedLabel(curVal, st)) + '</option>';
    if (addLabel) html += '<option value="__add">＋ ' + esc(addLabel) + '…</option>';
    return html;
  };

  C.yearOptionsHtml = function (val, emptyLabel) {
    var curY = new Date().getFullYear(), opts = '<option value="">' + esc(emptyLabel || '— год —') + '</option>';
    var seen = false;
    for (var y = curY + 1; y >= curY - 7; y--) {
      if (T.isNum(val) && Math.round(val) === y) seen = true;
      opts += '<option value="' + y + '"' + (T.isNum(val) && Math.round(val) === y ? ' selected' : '') + '>' + y + '</option>';
    }
    if (T.isNum(val) && !seen) opts += '<option value="' + Math.round(val) + '" selected>' + Math.round(val) + '</option>';
    return opts;
  };

  C.groupTypeBadge = function (group, st, kind) {
    if (!group) return '';
    var gt = T.groupTypeFor(group, st), lbl = T.GROUP_TYPE_LABEL[gt] || 'Дойные';
    if (kind === 'intake') {
      var refN = T.intakeRefNormFor(gt, st);
      return lbl + ' · цель ' + T.fmt(refN[0], 1) + '–' + T.fmt(refN[1], 1) + '\u00A0%';
    }
    if (kind === 'walk') {
      var wN = T.walkNormsFor(gt, st);
      return lbl + ' · жвачка ≥ ' + T.fmt(wN.rumTarget, 0) + '\u00A0% · навоз ' + T.fmt(wN.scoreNorm[0], 1) + '–' + T.fmt(wN.scoreNorm[1], 1);
    }
    if (kind === 'manure') {
      var mN = T.manureNormsFor(gt, st);
      return lbl + ' · верх ≤ ' + T.fmt(mN[0], 0) + '\u00A0%, ср. ≤ ' + T.fmt(mN[1], 0) + '\u00A0%, низ ≥ ' + T.fmt(mN[2], 0) + '\u00A0%';
    }
    if (kind === 'sift') {
      var pr = T.tmrProfileFor(group, st);
      return lbl + (pr.groupProfile ? (' · 19\u00A0мм ' + T.fmt(pr.sieves[0], 0) + '–' + T.fmt(pr.sieves[1], 0) + '\u00A0%') : '');
    }
    return lbl;
  };

  C.dmOpTag = function (c, rowData, title) {
    if (!c || !c.valid) return '';
    if (c.needsAdj) return tag(rowData && rowData.applied ? 'Обновлено в Kepler' : 'Пора обновить СВ в Kepler', title);
    return tag(c.opStatus, title);
  };

  C.mixerOptionsHtml = function (st, curVal) {
    var labelFor = function (m) {
      var sp = T.mixerSpecFor(m, st);
      var parts = [];
      if (sp.volumeM3) parts.push(T.fmt(sp.volumeM3, 1) + '\u00A0м³');
      if (sp.maxKg) parts.push('до ' + T.fmt(sp.maxKg, 0) + '\u00A0кг');
      return parts.length ? (m + ' (' + parts.join(' · ') + ')') : m;
    };
    var html = '<option value="">—</option>';
    var seen = false;
    ((st && st.mixers) || []).forEach(function (m) {
      if (m === curVal) seen = true;
      html += '<option value="' + esc(m) + '"' + (m === curVal ? ' selected' : '') + '>' + esc(labelFor(m)) + '</option>';
    });
    if (curVal && !seen) html += '<option value="' + esc(curVal) + '" selected>' + esc(labelFor(curVal)) + '</option>';
    html += '<option value="__add">＋ новый миксер…</option>';
    return html;
  };

  C.fmtBytes = function (n) {
    if (!T.isNum(n) || n < 0) return '—';
    if (n < 1024) return n + '\u00A0Б';
    if (n < 1024 * 1024) return T.fmt(n / 1024, 0) + '\u00A0КБ';
    return T.fmt(n / (1024 * 1024), 1) + '\u00A0МБ';
  };

  C.runExcelDownload = function (btn, opts) {
    if (!opts.sections || !opts.sections.length) {
      S.toast('Выберите хотя бы один раздел для выгрузки в Excel');
      return;
    }
    if (opts.filterGroups && (!opts.groups || !opts.groups.length)) {
      S.toast('Выберите хотя бы одну группу для выгрузки');
      return;
    }
    var params = [];
    if (opts.from) params.push('from=' + encodeURIComponent(opts.from));
    if (opts.to) params.push('to=' + encodeURIComponent(opts.to));
    if (opts.sections.length < 8) params.push('sections=' + encodeURIComponent(opts.sections.join(',')));
    if (opts.filterGroups) {
      params.push('filterGroups=1');
      opts.groups.forEach(function (g) { params.push('g=' + encodeURIComponent(g)); });
    }
    var url = '/api/export.xlsx' + (params.length ? '?' + params.join('&') : '');
    var origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Собираю книгу…';
    S.toast('Собираю книгу Excel — это займёт до полуминуты');
    fetch(url).then(function (r) {
      if (!r.ok) {
        return r.json().catch(function () { return {}; }).then(function (j) {
          throw new Error(j.error || ('Ошибка сборки (' + r.status + ')'));
        });
      }
      return r.blob();
    }).then(function (blob) {
      var objUrl = URL.createObjectURL(blob), a = document.createElement('a');
      a.href = objUrl;
      a.download = 'Анализ кормления ' + T.ruDate(todayIso()) + '.xlsx';
      a.click();
      setTimeout(function () { URL.revokeObjectURL(objUrl); }, 5000);
    }).catch(function (e) {
      S.toast(e.message);
    }).then(function () {
      btn.disabled = false;
      btn.textContent = origText;
    });
  };

  C.renderExcelConfigurator = function (box, st) {
    if (!box) return;
    var xlsxOpts = C.xlsxOpts;
    if (!xlsxOpts.groups) xlsxOpts.groups = st.groups.slice();
    var allSecs = [
      ['tmr', 'Просевы TMR'],
      ['forage', 'Силос / сенаж / солома'],
      ['dm', 'СВ кормов'],
      ['intake', 'Потребление'],
      ['walk', 'Обход группы'],
      ['manure', 'Промывка навоза'],
      ['events', 'События и меры'],
      ['kepler', 'Кормоцех Kepler']
    ];
    var daysPresets = [['all', 'Весь период', 0], ['7', '7 дн.', 7], ['30', '30 дн.', 30], ['90', '90 дн.', 90]];
    box.innerHTML =
      '<div class="field" style="margin-bottom:8px"><span>Период данных</span>' +
      '<div class="actions" style="margin-top:4px">' + daysPresets.map(function (p) {
        return '<button type="button" class="btn btn-sm' + (xlsxOpts.preset === p[0] ? ' btn-primary' : '') + '" data-xp="' + p[0] + '">' + p[1] + '</button>';
      }).join('') + '</div>' +
      '<div class="fields" style="margin-top:8px"><label class="field"><span>С даты</span><input type="date" id="x-from" value="' + esc(xlsxOpts.from) + '"></label>' +
      '<label class="field"><span>По дату</span><input type="date" id="x-to" value="' + esc(xlsxOpts.to) + '"></label></div></div>' +
      '<div class="field" style="margin-bottom:8px"><span>Разделы в книге</span><div class="xlsx-cfg-list">' +
      allSecs.map(function (sc) {
        var on = xlsxOpts.sections.indexOf(sc[0]) >= 0;
        return '<label class="mark' + (on ? ' is-on' : '') + '"><input type="checkbox" data-xsec="' + sc[0] + '"' + (on ? ' checked' : '') + '>' + esc(sc[1]) + '</label>';
      }).join('') + '</div></div>' +
      '<div class="field"><span>Группы коров</span><div class="seg" id="x-gmode" style="max-width:340px">' +
      '<button type="button" data-xgmode="all"' + (!xlsxOpts.filterGroups ? ' class="is-on"' : '') + '>Все группы (' + st.groups.length + ')</button>' +
      '<button type="button" data-xgmode="pick"' + (xlsxOpts.filterGroups ? ' class="is-on"' : '') + '>Выбрать (' + xlsxOpts.groups.length + ')</button></div>' +
      (xlsxOpts.filterGroups ? '<div class="actions" style="margin-top:8px">' +
        T.GROUP_TYPES.map(function (gt) { return '<button type="button" class="btn btn-sm" data-xgt="' + gt[0] + '">' + esc(gt[1]) + '</button>'; }).join('') +
        '<button type="button" class="btn btn-sm" data-xgt="__all">Все</button>' +
        '<button type="button" class="btn btn-sm" data-xgt="__none">Сбросить</button></div>' +
        '<div class="xlsx-cfg-list xlsx-grp-scroll" style="margin-top:6px">' + (st.groups.length ? st.groups.map(function (g) {
          var on = xlsxOpts.groups.indexOf(g) >= 0;
          return '<label class="mark' + (on ? ' is-on' : '') + '"><input type="checkbox" data-xgrp="' + esc(g) + '"' + (on ? ' checked' : '') + '>' + esc(g) + '</label>';
        }).join('') : '<span class="muted small">В справочнике пока нет групп</span>') + '</div>' : '') +
      '</div>';

    $$('[data-xp]', box).forEach(function (b) {
      b.onclick = function () {
        var p = b.dataset.xp;
        xlsxOpts.preset = p;
        xlsxOpts.to = '';
        if (p === 'all') { xlsxOpts.from = ''; }
        else {
          xlsxOpts.from = C.shiftIsoDays(todayIso(), -((+p) - 1));
        }
        C.renderExcelConfigurator(box, st);
      };
    });
    $('#x-from', box).onchange = function (e) { xlsxOpts.from = e.target.value; xlsxOpts.preset = 'custom'; C.renderExcelConfigurator(box, st); };
    $('#x-to', box).onchange = function (e) { xlsxOpts.to = e.target.value; xlsxOpts.preset = 'custom'; C.renderExcelConfigurator(box, st); };
    $$('[data-xsec]', box).forEach(function (cb) {
      cb.onchange = function () {
        var k = cb.dataset.xsec, idx = xlsxOpts.sections.indexOf(k);
        if (cb.checked && idx < 0) xlsxOpts.sections.push(k);
        else if (!cb.checked && idx >= 0) xlsxOpts.sections.splice(idx, 1);
        cb.parentNode.classList.toggle('is-on', cb.checked);
      };
    });
    $$('[data-xgmode]', box).forEach(function (b) {
      b.onclick = function () {
        xlsxOpts.filterGroups = b.dataset.xgmode === 'pick';
        if (xlsxOpts.filterGroups && !xlsxOpts.groups.length && st.groups.length) xlsxOpts.groups = st.groups.slice();
        C.renderExcelConfigurator(box, st);
      };
    });
    $$('[data-xgt]', box).forEach(function (b) {
      b.onclick = function () {
        var gt = b.dataset.xgt;
        if (gt === '__all') xlsxOpts.groups = st.groups.slice();
        else if (gt === '__none') xlsxOpts.groups = [];
        else xlsxOpts.groups = st.groups.filter(function (g) { return T.groupTypeFor(g, st) === gt; });
        C.renderExcelConfigurator(box, st);
      };
    });
    $$('[data-xgrp]', box).forEach(function (cb) {
      cb.onchange = function () {
        var g = cb.dataset.xgrp, idx = xlsxOpts.groups.indexOf(g);
        if (cb.checked && idx < 0) xlsxOpts.groups.push(g);
        else if (!cb.checked && idx >= 0) xlsxOpts.groups.splice(idx, 1);
        C.renderExcelConfigurator(box, st);
      };
    });
  };

  C.intakeTableHeadHtml = function (fltBtns) {
    var f = fltBtns || null;
    return '<tr>' +
      '<th title="Дата кормовых суток">' + (f && f.date ? f.date : 'Дата') + '</th>' +
      '<th class="l" title="Группа стада и норма остатков">' + (f && f.group ? f.group : 'Группа') + '</th>' +
      '<th title="Поголовье группы на дату и изменение ко дню ранее">Голов</th>' +
      '<th title="Всего роздано корма за сутки и расчёт СВ на голову">Роздано, кг</th>' +
      '<th title="Доля утренних остатков от розданного корма">Остаток, %</th>' +
      '<th title="Потребление сухого вещества на голову (подсветка к предыдущему дню: зелёный ≥ 0 %, рыжий до −5 %, красный < −5 %)">' + (f && f.dmi ? f.dmi : 'СВ/гол, кг') + '</th>' +
      '<th title="Базовое среднее СВ/гол за 7 предыдущих дней">Среднее 7 дн.</th>' +
      '<th title="Отклонение текущего СВ/гол от 7-дневного среднего">Откл., %</th>' +
      '<th title="Загрузка вертикальных миксеров (норма 40–85 %)">' + (f && f.mixer ? f.mixer : 'Миксер, %') + '</th>' +
      '<th class="l" title="Оценка остатков по норме для типа группы">' + (f && f.verdict ? f.verdict : 'Остатки') + '</th>' +
      '<th class="row-act"><span class="sr-only">Действия</span></th></tr>';
  };

  C.intakeTableRowHtml = function (it, st, editAttrName, editAttrVal) {
    var c = it.calc;
    var row = c.row || {};
    var origRec = it.id && S.getRec ? S.getRec(it.id) : null;
    var rawRow = (origRec && origRec.data) || row;
    var fix = c.fix || null;
    var fixTxt = fix ? T.intakeFixText(fix) : '';
    var gt = c.stage || T.groupTypeFor(row.group, st);
    var stageLbl = T.GROUP_TYPE_LABEL[gt] || 'Дойные';
    var refNorm = c.refNorm || T.intakeRefNormFor(gt, st);
    var normTxt = (refNorm && T.isNum(refNorm[0]) && T.isNum(refNorm[1])) ? (T.fmt(refNorm[0], 1) + '–' + T.fmt(refNorm[1], 1)) : '';
    var devShown = T.isNum(c.effDev) ? c.effDev : c.dev;
    var baseShown = c.prevCnt >= 2 ? c.prevAvg7 : c.avg7;

    var dateTitle = 'Кормовые сутки ' + T.ruDate(row.date) + ' · ' + stageLbl + (row.comment ? ' · Комментарий: ' + row.comment : '');
    var grpTitle = (row.group || '—') + ' · ' + stageLbl + (normTxt ? ' · норма остатков ' + normTxt + ' %' : '');

    var headsTitle = T.isNum(row.heads) ? (T.fmt(row.heads, 0) + ' гол.') : 'Поголовье не указано';
    if (T.isNum(row.heads) && T.isNum(c.prevDayHeads) && c.prevDayDate) {
      var hDiff = row.heads - c.prevDayHeads;
      headsTitle += ' (' + (hDiff === 0 ? 'без изменений' : ((hDiff > 0 ? '+' : '') + T.fmt(hDiff, 0) + ' гол.')) + ' к ' + U.shortDate(c.prevDayDate) + ')';
    }
    var hsMap = {
      manual: 'скорректировано вручную',
      snapshot: 'снимок Kepler на дату',
      leftovers: 'остатки Kepler на дату',
      current: 'оценочно: текущий справочник Kepler',
      prev: 'с предыдущего дня'
    };
    if (row.headsManual || row.headsSource === 'manual') headsTitle += ' · ' + hsMap.manual;
    else if (row.headsSource && hsMap[row.headsSource]) headsTitle += ' · ' + hsMap[row.headsSource];
    var hasHeadsTransfer = Array.isArray(row.headsRange) && row.headsRange.length === 2 && row.headsRange[0] !== row.headsRange[1];
    if (hasHeadsTransfer) headsTitle += ' · перевод за сутки: ' + row.headsRange[0] + '–' + row.headsRange[1] + ' гол.';
    if (row.headsIncomplete) headsTitle += ' · НЕПОЛНО: ' + (row.headsIncompleteNote || 'не по всем секциям Kepler получено поголовье');
    if (row.headsPartial) headsTitle += ' · ЧАСТИЧНЫЕ СНИМКИ: ' + (row.headsPartialNote || 'снимки получены не по всем раздачам');
    var headsWarnMark = row.headsIncomplete
      ? ' <span class="t-warn" aria-hidden="true">⚠</span>'
      : ((row.headsSource === 'current' || row.headsPartial || hasHeadsTransfer) ? ' <span class="t-warn" aria-hidden="true">≈</span>' : '');

    var fedShown = row.fed, fedSubHtml = '';
    var fedApprox = Boolean(row.fedEstimated || (fix && (fix.kind === 'load' || fix.kind === 'est')));
    if (fix && (fix.kind === 'load' || fix.kind === 'est') && T.isNum(fix.kg)) {
      fedShown = fix.kg;
      if (T.isNum(rawRow.fed) && Math.abs(rawRow.fed - fix.kg) >= 0.5) {
        fedSubHtml = '<span class="is-submeta">скорр. Kepler · введ. ' + show(rawRow.fed) + '</span>';
      } else {
        fedSubHtml = '<span class="is-submeta">скорр. Kepler</span>';
      }
    } else if (fix && fix.kind === 'manual') {
      fedSubHtml = '<span class="is-submeta">подтв. вручную</span>';
    } else if (rawRow.fedManual && !rawRow.fedEstimated) {
      fedSubHtml = '<span class="is-submeta">вручную</span>';
    } else if (fix && (fix.kind === 'unknown' || fix.kind === 'part' || fix.kind === 'bad')) {
      fedShown = rawRow.fed;
      fedApprox = false;
      var fixShort = fix.kind === 'unknown' ? 'вес Kepler неизв.' : (fix.kind === 'part' ? 'не все разд.' : 'ост. > разд.');
      fedSubHtml = '<span class="is-submeta t-warn">введ. · ' + fixShort + '</span>';
    }
    var fedTitle = T.isNum(fedShown) ? ('Роздано ' + (fedApprox ? '≈ ' : '') + T.fmt(fedShown, 0) + ' кг') : 'Раздача не указана';
    if (fix && T.isNum(rawRow.fed) && T.isNum(fix.kg) && Math.abs(rawRow.fed - fix.kg) >= 0.5) {
      fedTitle += ' (скорректировано по Kepler; в ведомости введено ' + T.fmt(rawRow.fed, 0) + ' кг)';
    }
    if (T.isNum(fedShown) && T.isNum(row.heads) && row.heads > 0 && !c.noFeed) fedTitle += ' · ' + T.fmt(fedShown / row.heads, 1) + ' кг корма/гол';
    if (T.isNum(c.feddm)) fedTitle += ' · ' + T.fmt(c.feddm, 1) + ' кг СВ/гол';
    if (T.isNum(row.dm)) fedTitle += ' · СВ корма ' + T.fmt(row.dm, 1) + ' %';
    if (fixTxt) fedTitle += ' · ' + fixTxt;
    else if (row.fedEstimated) fedTitle += ' · ОЦЕНОЧНО: ' + (row.fedEstimatedNote || 'вес взят из загрузки миксера');
    var fedWarnMark = fedApprox ? ' <span class="t-warn" aria-hidden="true">≈</span>' : '';

    var refTitle = T.isNum(c.refpct)
      ? ('Остатки: ' + T.fmt(row.ref, 0) + ' кг (' + T.fmt(c.refpct, 1) + ' % от ' + T.fmt(row.fed, 0) + ' кг)' +
          (normTxt ? ' · цель для «' + stageLbl + '»: ' + normTxt + ' %' : '') +
          ' · СВ остатков ' + (T.isNum(row.refdm) ? (T.fmt(row.refdm, 1) + ' %') : (T.isNum(row.dm) ? 'как у корма (' + T.fmt(row.dm, 1) + ' %)' : '—')))
      : (row.refNone ? 'Остатки не взвешивали — потребление СВ не рассчитано' : 'Остатки не внесены — потребление СВ не рассчитано');

    // Надой DairyPlan, разошедшийся с поголовьем, за надой не выдаём: в итоги и FE он не идёт.
    var dp = c.milkDpMismatch ? T.milkDpState(rawRow) : null;
    var milkCell = dp ? '<span class="is-submeta t-warn">надой не подтверждён</span>' : V.dairyplan.milk(c);
    var milkWarn = dp ? 'Надой не подтверждён: из DairyPlan ' + T.fmt(dp.kg, 3) + ' кг на ' + dp.heads + ' гол., в записи ' +
      show(rawRow.heads) + ' гол. и ' + T.fmt(c.milk, 2) + ' кг/гол — в итоги и FE не идёт. Откройте запись и проверьте поголовье и надой' : '';

    var dmiCell, dmiTitle;
    if (T.isNum(c.dmi)) {
      var trend = T.dmiDayTrendStatus(c.dayDeltaPct);
      var dmiApprox = fix && (fix.kind === 'load' || fix.kind === 'est') ? '≈\u00A0' : '';
      dmiCell = '<span class="tag' + (trend ? ' ' + trend.level : '') + '">' + dmiApprox + T.fix(c.dmi, 1) + '</span>';
      if (T.isNum(c.fe)) {
        dmiCell += '<span class="is-submeta">FE\u00A0' + T.fmt(c.fe, 2) + ' · ' + V.dairyplan.source(c.milkSource) + '</span>';
      } else if (T.isNum(c.milk) && c.feFeedReason) {
        dmiCell += '<span class="is-submeta t-warn" title="' + esc(c.feFeedReason) + '">FE нет · ' + esc(C.feShort(c.feFeedReason)) + '</span>';
      }
      dmiCell += milkCell;
      var groupDmTxt = T.isNum(row.heads) && row.heads > 0 ? (', всего ' + T.fmt(c.dmi * row.heads, 1) + ' кг СВ') : '';
      dmiTitle = 'Потребление: ' + dmiApprox + T.fmt(c.dmi, 1) + ' кг СВ/гол' + groupDmTxt + (T.isNum(c.asfed) ? ' (' + T.fmt(c.asfed, 1) + ' кг корма/гол)' : '');
      if (dp) {
        dmiTitle += ' · ' + milkWarn;
      } else if (T.isNum(c.milk)) {
        dmiTitle += ' · надой ' + T.fmt(c.milk, 1) + ' кг/гол · ' + V.dairyplan.source(c.milkSource) +
          (T.isNum(c.fe) ? (' · конверсия (FE) ' + T.fmt(c.fe, 2) + (c.feStatus ? ' — ' + c.feStatus.label : ''))
            : (c.feFeedReason ? (' · FE не рассчитан: ' + c.feFeedReason) : ''));
      }
      if (fixTxt) dmiTitle += ' · ' + fixTxt;
      if (trend && T.isNum(c.prevDayDmi) && c.prevDayDate) {
        dmiTitle += ' · к ' + U.shortDate(c.prevDayDate) + ' (' + T.fmt(c.prevDayDmi, 1) + ' кг): ' +
          T.signed(c.dayDeltaKg, 1) + ' кг (' + T.signed(c.dayDeltaPct, 1) + ' %) — ' + trend.label.toLowerCase();
      } else if (c.prevDayDate && c.prevDayGap > 7) {
        dmiTitle += ' · пред. запись ' + T.ruDate(c.prevDayDate) + ' (> 7 дн. назад), динамика не оценивается';
      } else {
        dmiTitle += ' · нет предыдущего дня для сравнения';
      }
      if (row.headsSource === 'current' || row.fedEstimated || row.headsIncomplete || row.headsPartial) dmiTitle += ' · расчёт по оценочным или неполным данным';
    } else if (c.noFeed) {
      var noFeedLbl = fix && fix.kind === 'part' ? 'не все разд.' : (fix && fix.kind === 'bad' ? 'ост. > разд.' : 'вес не подтв.');
      dmiCell = '<span class="muted small">' + esc(noFeedLbl) + '</span>';
      if (T.isNum(c.milk) && c.feFeedReason) {
        dmiCell += '<span class="is-submeta t-warn" title="' + esc(c.feFeedReason) + '">FE нет</span>';
      }
      dmiCell += milkCell;
      dmiTitle = (fixTxt || c.feFeedReason || c.check || 'Потребление СВ не рассчитано') +
        (dp ? ' · ' + milkWarn : (T.isNum(c.milk) ? (' · надой ' + T.fmt(c.milk, 1) + ' кг/гол (' + V.dairyplan.source(c.milkSource) + '), FE не рассчитывается') : ''));
    } else {
      dmiCell = '<span class="muted">роздано ' + T.fix(c.feddm, 1) + '</span>';
      dmiCell += milkCell;
      dmiTitle = T.isNum(c.feddm)
        ? ('Роздано ' + T.fmt(c.feddm, 1) + ' кг СВ/гол · остатки не внесены')
        : ('Недостаточно данных для расчёта СВ/гол: ' + (c.check || '—'));
      if (dp) dmiTitle += ' · ' + milkWarn;
    }

    var baseTitle = T.isNum(baseShown)
      ? (c.prevCnt >= 2
          ? ('База за предыдущие 7 суток до ' + U.shortDate(row.date) + ' (учтено дней: ' + c.prevCnt + '): ' + T.fmt(baseShown, 1) + ' кг СВ/гол')
          : ('Скользящее среднее за 7 суток с учётом текущего дня: ' + T.fmt(baseShown, 1) + ' кг СВ/гол'))
      : 'Недостаточно данных с остатками для расчёта 7-дневного среднего';

    var devTitle = (T.isNum(devShown) && T.isNum(baseShown) && T.isNum(c.dmi))
      ? ('Отклонение текущего СВ/гол (' + T.fmt(c.dmi, 1) + ' кг) от 7-дневного среднего (' + T.fmt(baseShown, 1) + ' кг): ' +
          T.signed(c.dmi - baseShown, 1) + ' кг (' + T.signed(devShown, 1) + ' %)')
      : 'Отклонение от 7-дневного среднего не рассчитано';

    var mf = c.mixerFill, mfTitle, mfCell;
    if (mf) {
      var mxParts = [];
      if (mf.mixer) mxParts.push(mf.mixer);
      if (mf.batchKg) mxParts.push('замес ' + T.fmt(mf.batchKg, 0) + ' кг');
      if (mf.batchCount) mxParts.push(mf.batchCount + ' зам.');
      if (T.isNum(mf.minPct) && T.isNum(mf.maxPct) && Math.abs(mf.maxPct - mf.minPct) >= 1) {
        mxParts.push('диапазон ' + T.fmt(mf.minPct, 0) + '–' + T.fmt(mf.maxPct, 0) + ' %');
      }
      mxParts.push(mf.label + ' (норма верт. миксеров 40–85 %)');
      mfTitle = mxParts.join(' · ');
      mfCell = '<span class="tag ' + mf.level + '" title="' + esc(mfTitle) + '">' + T.fmt(mf.pct, 0) + '\u00A0%</span>';
    } else {
      mfTitle = 'Данные по миксеру и массе замеса не указаны';
      mfCell = '<span class="muted">—</span>';
    }

    var verdTitle, verdCell;
    if (c.verdict) {
      var vMeaning = c.verdict === 'В норме' ? 'кормушка в целевом коридоре'
        : (c.verdict === 'Мало остатков' ? 'ниже цели — коровы могли доедать впроголодь' : 'выше цели — возможен избыток корма или перебор по раздаче');
      verdTitle = c.verdict + ': ' + T.fmt(c.refpct, 1) + ' % (' + T.fmt(row.ref, 0) + ' кг)' +
        (normTxt ? ' при норме ' + normTxt + ' % (' + stageLbl + ')' : '') + ' — ' + vMeaning;
      verdCell = '<span class="tag ' + U.cls(c.verdict) + '" title="' + esc(verdTitle) + '">' + esc(U.nbsp(c.verdict)) + '</span>';
    } else {
      verdTitle = c.check || 'Остатки не оценены';
      verdCell = '<span class="muted small">' + esc(c.check) + '</span>';
    }

    return '<tr>' +
      '<td title="' + esc(dateTitle) + '">' + esc(T.ruDate(row.date)) + '</td>' +
      '<td class="l" title="' + esc(grpTitle) + '">' + esc(row.group) + '</td>' +
      '<td title="' + esc(headsTitle) + '">' + show(row.heads) + headsWarnMark + '</td>' +
      '<td title="' + esc(fedTitle) + '">' + show(fedShown) + fedWarnMark + fedSubHtml + '</td>' +
      '<td title="' + esc(refTitle) + '">' + T.fix(c.refpct, 1) + '</td>' +
      '<td title="' + esc(dmiTitle) + '">' + dmiCell + '</td>' +
      '<td title="' + esc(baseTitle) + '">' + T.fix(baseShown, 1) + '</td>' +
      '<td title="' + esc(devTitle) + '">' + T.signed(devShown, 1) + '</td>' +
      '<td title="' + esc(mfTitle) + '">' + mfCell + '</td>' +
      '<td class="l" title="' + esc(verdTitle) + '">' + verdCell + '</td>' +
      '<td class="row-act"><button class="btn btn-sm" type="button" aria-label="Изменить" ' + editAttrName + '="' + esc(editAttrVal) + '">Изменить</button></td>' +
      '</tr>';
  };

  C.normBandTxt = function (lo, hi, d) {
    if (T.isNum(lo) && T.isNum(hi)) return T.fmt(lo, d) + '–' + T.fmt(hi, d);
    if (T.isNum(lo)) return '≥ ' + T.fmt(lo, d);
    if (T.isNum(hi)) return '≤ ' + T.fmt(hi, d);
    return '—';
  };

  C.dmTableHeadHtml = function (st, showTagsCol, fltBtns) {
    var dmAdjThr = (st.dm && T.isNum(st.dm.adjThr)) ? st.dm.adjThr : 2;
    var f = fltBtns || null;
    return '<tr>' +
      '<th title="Дата замера сухого вещества">' + (f && f.date ? f.date : 'Дата') + '</th>' +
      '<th class="l" title="Корм / траншея или группа TMR и вид хранения">' + (f && f.feed ? f.feed : 'Корм / группа') + '</th>' +
      '<th title="Фактическое сухое вещество и влажность (100 − СВ)">СВ, %</th>' +
      '<th title="Целевое СВ в рационе Kepler и поправка навески">В рационе</th>' +
      '<th title="Отклонение фактического СВ от рациона (порог корректировки ±' + T.fmt(dmAdjThr, 1) + ' п.п.)">Откл., п.п.</th>' +
      '<th class="l" title="Статус корректировки влажности в рационе Kepler">' + (f && f.kepler ? f.kepler : 'В Kepler') + '</th>' +
      '<th class="l" title="Оценка СВ по нормам Penn State Extension / NASEM">' + (f && f.norm ? f.norm : 'Норма Penn State') + '</th>' +
      (showTagsCol ? '<th class="l" title="Условия отбора пробы">Пометки</th>' : '') +
      '<th class="row-act"><span class="sr-only">Действия</span></th></tr>';
  };

  C.dmTableRowHtml = function (r, st, editAttrName, editAttrVal, showTagsCol) {
    var d = r.data, cfg = S.findFeed(d.feed), c = T.dmCalc(d, st, cfg);
    var dmAdjThr = (st.dm && T.isNum(st.dm.adjThr)) ? st.dm.adjThr : 2;
    var methodTxt = c.method === 'direct' ? 'готовый %' : ('сушка' + (c.reps.length > 1 ? ' (' + c.reps.length + ' повт.)' : ''));
    var tagsArr = Array.isArray(c.tags) ? c.tags : [];
    var dateTitle = 'Замер СВ от ' + T.ruDate(d.date) + ' · ' + methodTxt +
      (tagsArr.length ? ' · ' + tagsArr.join(', ') : '') +
      (d.comment ? ' · Комментарий: ' + d.comment : '');
    var stName = (c.crop === 'Готовый TMR' || c.crop === 'Дроблёная солома') ? '' : (T.DM_STORAGE_LABEL[c.storage] || c.storage || '');
    var normB = (c.norm && (T.isNum(c.norm.lo) || T.isNum(c.norm.hi))) ? (C.normBandTxt(c.norm.lo, c.norm.hi, 0) + ' %') : '';
    var feedTitle = C.feedLabel(d.feed, st) + ' · ' + c.crop + (stName ? ' · ' + stName : '') +
      (normB ? ' · норма СВ ' + normB : '');
    var dmTitle = c.valid
      ? ('СВ ' + T.fmt(c.dm, 1) + ' % · влажность ' + T.fmt(c.moisture, 1) + ' % · ' + methodTxt +
         (T.isNum(c.spread) ? ' (разброс ' + T.fmt(c.spread, 1) + ' п.п.)' : ''))
      : (c.check || 'Недостаточно данных');
    var ratTitle = T.isNum(c.rationDm)
      ? ('СВ в рационе Kepler: ' + T.fmt(c.rationDm, 1) + ' %' +
         (T.isNum(c.baseBatchKg) && T.isNum(c.newBatchKg) ? ' · навеска: ' + T.fmt(c.baseBatchKg, 0) + ' → ' + T.fmt(c.newBatchKg, 0) + ' кг' : ''))
      : 'СВ в рационе Kepler не задано';
    var deltaTitle = T.isNum(c.delta)
      ? ('Отклонение от рациона: ' + T.signed(c.delta, 1) + ' п.п. (порог ±' + T.fmt(dmAdjThr, 1) + ' п.п.)' +
         (T.isNum(c.pctChange) ? ' · поправка навески ' + T.signed(c.pctChange, 1) + ' %' : ''))
      : 'Отклонение не рассчитано — не задано СВ рациона';
    var opTitle = c.valid
      ? ((c.needsAdj ? (d.applied ? 'Обновлено в Kepler' : 'Пора обновить СВ в Kepler') : c.opStatus) +
         (T.isNum(c.diffBatchKg) ? ' · навеска ' + T.signed(c.diffBatchKg, 0) + ' кг' : '') +
         (T.isNum(c.delta) ? ' (' + T.signed(c.delta, 1) + ' п.п. при пороге ±' + T.fmt(dmAdjThr, 1) + ' п.п.)' : ''))
      : (c.check || 'Недостаточно данных');
    var normTitle = c.valid && c.normStatus !== '—'
      ? (c.normStatus + (normB ? ' (норма ' + normB + ')' : '') + (c.norm && c.norm.source ? ' · ' + c.norm.source : '') +
         (c.riskHint ? ' — ' + c.riskHint : ''))
      : 'Норма СВ для этого корма не задана';
    var tagsTxt = tagsArr.join(', ');
    return '<tr><td title="' + esc(dateTitle) + '">' + esc(T.ruDate(d.date)) + '</td>' +
      '<td class="l" title="' + esc(feedTitle) + '"><b>' + esc(C.feedLabel(d.feed, st)) + '</b><br><span class="muted small">' + esc(c.crop) + '</span></td>' +
      '<td title="' + esc(dmTitle) + '"><b>' + (c.valid ? T.fix(c.dm, 1) : '—') + '</b></td>' +
      '<td title="' + esc(ratTitle) + '">' + (T.isNum(c.rationDm) ? T.fix(c.rationDm, 1) : '') + '</td>' +
      '<td class="' + (c.needsAdj ? 'bad' : '') + '" title="' + esc(deltaTitle) + '">' + T.signed(c.delta, 1) + '</td>' +
      '<td class="l" title="' + esc(opTitle) + '">' + (c.valid ? C.dmOpTag(c, d, opTitle) : '<span class="muted small">' + esc(c.check) + '</span>') + '</td>' +
      '<td class="l" title="' + esc(normTitle) + '">' + (c.valid && c.normStatus !== '—' ? tag(c.normStatus, normTitle) : '') + '</td>' +
      (showTagsCol ? '<td class="l small" title="' + esc(tagsTxt || 'Без пометок') + '">' + esc(tagsTxt) + '</td>' : '') +
      '<td class="row-act"><button class="btn btn-sm" type="button" aria-label="Изменить" ' + editAttrName + '="' + esc(editAttrVal) + '">Изменить</button></td></tr>';
  };

  C.walkTableHeadHtml = function (st, fltBtns) {
    var wSpreadThr = (st.w && T.isNum(st.w.spreadThr)) ? st.w.spreadThr : 15;
    var f = fltBtns || null;
    return '<tr>' +
      '<th title="Дата обхода группы">' + (f && f.date ? f.date : 'Дата') + '</th>' +
      '<th class="l" title="Группа стада и нормы обхода (жвачка и балл навоза)">' + (f && f.group ? f.group : 'Группа') + '</th>' +
      '<th title="Доля жующих среди лежащих коров (индекс жвачки Penn State)">Жвачка, %</th>' +
      '<th title="Число жеваний на 1 жвачный ком">Жеваний/ком</th>' +
      '<th title="Средний балл консистенции навоза по шкале 1–5">Навоз (ср.)</th>' +
      '<th title="Доля жидких куч с баллом 1–2">1–2 б., %</th>' +
      '<th title="Доля плотных куч с баллом 4–5 (порог разброса ≥ ' + T.fmt(wSpreadThr, 0) + ' % при одновременных 1–2 б.)">4–5 б., %</th>' +
      '<th class="l" title="Итоговая оценка жвачки и навоза по нормам группы">' + (f && f.eval ? f.eval : 'Оценка') + '</th>' +
      '<th class="row-act"><span class="sr-only">Действия</span></th></tr>';
  };

  C.walkTableRowHtml = function (r, st, editAttrName, editAttrVal) {
    var d = r.data, c = T.walkCalc(d, st);
    var wSpreadThr = (st.w && T.isNum(st.w.spreadThr)) ? st.w.spreadThr : 15;
    var stLbl = T.GROUP_TYPE_LABEL[c.stage] || 'Дойные';
    var dateTitle = 'Обход от ' + T.ruDate(d.date) + ' · ' + stLbl +
      (T.isNum(d.afterFeedHours) ? ' · через ' + T.fmt(d.afterFeedHours, 1) + ' ч после раздачи' : '') +
      (d.comment ? ' · Комментарий: ' + d.comment : '');
    var grpTitle = (d.group || '—') + ' · ' + C.groupTypeBadge(d.group, st, 'walk');
    var rumTitle = c.hasRum
      ? ('Жвачка: жуют ' + c.chewing + ' из ' + c.rumTotal + ' лежащих (' + T.fmt(c.rumPct, 1) + ' %) · цель ≥ ' + T.fmt(c.rumTarget, 0) + ' %, тревога < ' + T.fmt(c.rumMin, 0) + ' %' +
         (c.rumLowSample ? ' · мало коров (< ' + st.w.rumCowsMin + ')' : ''))
      : 'Жвачка при обходе не подсчитывалась';
    var bolusTitle = T.isNum(d.chewsPerBolus)
      ? ('Жеваний на 1 ком: ' + T.fmt(d.chewsPerBolus, 0) + ' · норма ' + c.bolusRange[0] + '–' + c.bolusRange[1] + ' (тревога < ' + c.bolusWarn + ')')
      : 'Число жеваний на 1 ком не измерялось';
    var distTxt = c.hasScore ? [1, 2, 3, 4, 5].map(function (b, idxB) { return b + 'б: ' + c.scores[idxB]; }).join(', ') : '';
    var scTitle = c.hasScore
      ? ('Навоз: ср. балл ' + T.fix(c.scoreAvg, 2) + ' по ' + c.scoreTotal + ' лепёшкам (' + distTxt + ') · норма ' + T.fmt(c.scoreNorm[0], 1) + '–' + T.fmt(c.scoreNorm[1], 1) +
         (c.scoreLowSample ? ' · мало куч (< ' + st.w.scoreCowsMin + ')' : ''))
      : 'Навоз (1–5) при обходе не оценивался';
    var looseCnt = c.hasScore ? (c.scores[0] + c.scores[1]) : 0;
    var firmCnt = c.hasScore ? (c.scores[3] + c.scores[4]) : 0;
    var looseTitle = c.hasScore
      ? ('Жидкий навоз (1–2 б.): ' + T.fmt(c.loosePct, 1) + ' % (' + looseCnt + ' из ' + c.scoreTotal + ')' +
         (T.isNum(c.looseMax) ? ' · макс. ≤ ' + T.fmt(c.looseMax, 0) + ' %' : ''))
      : 'Балл навоза не оценивался';
    var firmTitle = c.hasScore
      ? ('Плотный навоз (4–5 б.): ' + T.fmt(c.firmPct, 1) + ' % (' + firmCnt + ' из ' + c.scoreTotal + ') · порог разброса ' + T.fmt(wSpreadThr, 0) + ' %')
      : 'Балл навоза не оценивался';
    var evalParts = [];
    if (c.hasRum) evalParts.push('жвачка: ' + c.rumVerdict + ' (' + T.fmt(c.rumPct, 1) + ' %, цель ≥ ' + T.fmt(c.rumTarget, 0) + ' %)');
    if (c.hasScore) evalParts.push('навоз: ' + c.scoreVerdict + ' (' + T.fix(c.scoreAvg, 2) + ', норма ' + T.fmt(c.scoreNorm[0], 1) + '–' + T.fmt(c.scoreNorm[1], 1) + ')');
    if (c.varied) evalParts.push('одновременно много 1–2 и 4–5 б. — возможна сортировка');
    var evalTitle = c.valid ? evalParts.join(' · ') : (c.check || 'Недостаточно данных');
    var rumCell = c.hasRum ? ('<b class="' + (c.rumFl ? (c.rumFl === -2 ? 'bad' : 'warn') : 'good') + '">' + T.fix(c.rumPct, 1) + '</b> <span class="muted small">(' + c.chewing + '/' + c.rumTotal + ')</span>') : '—';
    var scCell = c.hasScore ? ('<b class="' + (c.scoreVerdict === 'В норме' ? 'good' : (c.scoreVerdict === 'Жидкий навоз' || c.scoreVerdict === 'Плотный навоз' ? 'bad' : 'warn')) + '">' + T.fix(c.scoreAvg, 2) + '</b> <span class="muted small">(' + c.scoreTotal + ')</span>') : '—';
    var wTags = c.valid ? ((c.hasRum ? tag(c.rumVerdict, rumTitle) : '') + (c.hasScore ? tag(c.scoreVerdict, scTitle + (c.varied ? ' · разброс баллов' : '')) : '')) : '<span class="muted small">' + esc(c.check) + '</span>';
    return '<tr><td title="' + esc(dateTitle) + '">' + esc(T.ruDate(d.date)) + '</td><td class="l" title="' + esc(grpTitle) + '">' + esc(d.group) + '</td><td title="' + esc(rumTitle) + '">' + rumCell + '</td>' +
      '<td title="' + esc(bolusTitle) + '">' + (T.isNum(d.chewsPerBolus) ? T.fmt(d.chewsPerBolus, 0) : '') + '</td><td title="' + esc(scTitle) + '">' + scCell + '</td>' +
      '<td title="' + esc(looseTitle) + '">' + (c.hasScore ? T.fix(c.loosePct, 0) : '') + '</td><td title="' + esc(firmTitle) + '">' + (c.hasScore ? T.fix(c.firmPct, 0) : '') + '</td>' +
      '<td class="l" title="' + esc(evalTitle) + '"><div class="item-tags" style="margin-top:0">' + wTags + '</div></td><td class="row-act"><button class="btn btn-sm" type="button" aria-label="Изменить" ' + editAttrName + '="' + esc(editAttrVal) + '">Изменить</button></td></tr>';
  };

  C.manureTableHeadHtml = function (st, fltBtns) {
    var f = fltBtns || null;
    return '<tr>' +
      '<th title="Дата промывки навоза">' + (f && f.date ? f.date : 'Дата') + '</th>' +
      '<th class="l" title="Группа стада и нормы сит (Nasco)">' + (f && f.group ? f.group : 'Группа') + '</th>' +
      '<th title="Доля крупного непереваренного остатка на верхнем сите (' + esc(st.m.sieves[0] || '') + ')">Верх, %</th>' +
      '<th title="Доля остатка на среднем сите (' + esc(st.m.sieves[1] || '') + ')">Сред, %</th>' +
      '<th title="Доля мелкой хорошо переваренной фракции на нижнем сите (' + esc(st.m.sieves[2] || '') + ')">Низ, %</th>' +
      '<th title="Крахмал в навозе (ориентир ≤ ' + T.fmt(st.m.starchMax, 1) + ' %)">Крахмал, %</th>' +
      '<th class="l" title="Оценка переваривания по профильным нормам группы">' + (f && f.eval ? f.eval : 'Оценка') + '</th>' +
      '<th class="l" title="Наблюдения на ситах при промывке">На ситах</th>' +
      '<th class="row-act"><span class="sr-only">Действия</span></th></tr>';
  };

  C.manureTableRowHtml = function (r, st, editAttrName, editAttrVal) {
    var d = r.data, c = T.manureCalc(d, st);
    var stLbl = T.GROUP_TYPE_LABEL[c.stage] || 'Дойные';
    var dateTitle = 'Промывка от ' + T.ruDate(d.date) + ' · ' + stLbl +
      (T.isNum(d.cows) ? ' · коров в пробе: ' + T.fmt(d.cows, 0) : '') +
      (d.comment ? ' · Комментарий: ' + d.comment : '');
    var grpTitle = (d.group || '—') + ' · ' + C.groupTypeBadge(d.group, st, 'manure');
    var sieveTds = c.valid ? c.p.map(function (p, i) {
      var sName = st.m.sieves[i] || ['Верхнее', 'Среднее', 'Нижнее'][i];
      var sNorm = i < 2 ? ('≤ ' + T.fmt(c.norms[i], 0) + ' %') : ('≥ ' + T.fmt(c.norms[i], 0) + ' %');
      var sSt = c.fl[i] === 0 ? 'в норме' : (c.fl[i] > 0 ? 'выше нормы' : 'ниже нормы');
      var sTitle = sName + ': ' + T.fix(p, 1) + ' % (' + T.fmt(d.w[i], 0) + ' из ' + T.fmt(c.total, 0) + ' г) · норма ' + sNorm + ' — ' + sSt;
      return '<td class="' + (c.fl[i] ? 'bad' : '') + '" title="' + esc(sTitle) + '">' + T.fix(p, 1) + '</td>';
    }).join('') : '<td title="Некорректные данные пробы"></td><td title="Некорректные данные пробы"></td><td title="Некорректные данные пробы"></td>';
    var starchTitle = T.isNum(d.starch)
      ? ('Крахмал в навозе: ' + T.fmt(d.starch, 1) + ' % (ориентир ≤ ' + T.fmt(st.m.starchMax, 1) + ' %)' + (c.starchHigh ? ' — повышен' : ' — в норме'))
      : 'Крахмал в навозе не измерялся';
    var verdTitle = c.valid
      ? (c.verdict + (c.starchHigh ? ' · повышенный крахмал (' + T.fmt(d.starch, 1) + ' %)' : '') +
         ' · нормы ' + stLbl + ': верх ≤ ' + T.fmt(c.norms[0], 0) + ' %, сред ≤ ' + T.fmt(c.norms[1], 0) + ' %, низ ≥ ' + T.fmt(c.norms[2], 0) + ' %')
      : (c.check || 'Недостаточно данных');
    var marksTxt = (c.marks || []).join(', ');
    var marksTitle = marksTxt ? ('Отмечено на ситах: ' + marksTxt) : 'Включений на ситах не отмечено';
    return '<tr><td title="' + esc(dateTitle) + '">' + esc(T.ruDate(d.date)) + '</td><td class="l" title="' + esc(grpTitle) + '">' + esc(d.group) + '</td>' + sieveTds +
      '<td class="' + (c.starchHigh ? 'bad' : '') + '" title="' + esc(starchTitle) + '">' + (T.isNum(d.starch) ? T.fmt(d.starch, 1) : '') + '</td>' +
      '<td class="l" title="' + esc(verdTitle) + '">' + (c.valid ? tag(c.verdict, verdTitle) : '<span class="muted small">' + esc(c.check) + '</span>') + '</td>' +
      '<td class="l small" title="' + esc(marksTitle) + '">' + esc(marksTxt) + '</td><td class="row-act"><button class="btn btn-sm" type="button" aria-label="Изменить" ' + editAttrName + '="' + esc(editAttrVal) + '">Изменить</button></td></tr>';
  };

  C.sessionTableHeadHtml = function (st, fltBtns) {
    var f = fltBtns || null;
    var P = (st && st.p) || T.defaults().p;
    return '<tr>' +
      '<th title="Дата раздачи (для TMR) или отбора пробы корма">' + (f && f.date ? f.date : 'Дата') + '</th>' +
      '<th class="l" title="Группа коров (для TMR) или траншея / партия объёмистого корма">' + (f && f.group ? f.group : 'Группа / корм') + '</th>' +
      '<th class="l" title="Вид просеиваемого корма (TMR, силос, сенаж, солома)">' + (f && f.kind ? f.kind : 'Вид') + '</th>' +
      '<th title="Средний остаток на верхнем сите 19 мм (длинная фракция)">19\u00A0мм, %</th>' +
      '<th title="Средний остаток на среднем сите 8 мм">8\u00A0мм, %</th>' +
      '<th title="Средний остаток на нижнем сите 4 мм">4\u00A0мм, %</th>' +
      '<th title="Средняя доля мелкой фракции в поддоне">Поддон, %</th>' +
      '<th title="Худший коэффициент вариации смешивания TMR (цель ≤ ' + T.fmt(P.cvTarget, 1) + ' %, допустимо ≤ ' + T.fmt(P.cvLimit, 1) + ' %)">' + (f && f.unif ? f.unif : 'CV, %') + '</th>' +
      '<th class="l" title="Итоговая оценка структуры по ситам и сортировки остатков">' + (f && f.verdict ? f.verdict : 'Оценка') + '</th>' +
      '<th class="row-act"><span class="sr-only">Действия</span></th></tr>';
  };

  C.structTag = U.structTag;

  C.sessionTableRowHtml = function (r, st, calcOpt) {
    var s = r.data || {}, c = calcOpt || T.sessionCalc(s, st), encId = esc(encodeURIComponent(r.id));
    var P = (st && st.p) || T.defaults().p;
    var dispName = s.group ? (c.kind === 'TMR' ? s.group : C.feedLabel(s.group, st)) : 'Без группы';
    var loadSuffix = (s.loadNo && s.loadNo !== 1) ? ((c.kind === 'TMR' ? ' · замес ' : ' · проба ') + s.loadNo) : '';

    var who = [];
    if (s.mixer) who.push('миксер ' + s.mixer);
    if (s.oper) who.push('оператор ' + s.oper);
    if (T.isNum(s.mixmin)) who.push('смеш. ' + T.fmt(s.mixmin, 1) + ' мин');
    if (T.isNum(s.loadkg)) {
      who.push('загр. ' + T.fmt(s.loadkg, 0) + ' кг' + (c.mixerFill ? ' (' + T.fmt(c.mixerFill.fillPct, 0) + ' %)' : ''));
    }
    var dateParts = [T.ruDate(s.date) + ' · ' + dispName + loadSuffix + ' (' + c.kind + ')'];
    if (who.length) dateParts.push(who.join(', '));
    if (r.author) dateParts.push('внёс(ла) ' + r.author);
    if (s.comment) dateParts.push('Комментарий: ' + s.comment);
    var dateTitle = dateParts.join(' · ');

    var metaParts = ['проб: ' + c.n + (c.nref ? ' + ост.' : '')];
    if (s.mixer) metaParts.push(s.mixer);
    var grpParts = [dispName + loadSuffix];
    if (c.kind === 'TMR' && s.group) grpParts.push(C.groupTypeBadge(s.group, st, 'sift'));
    grpParts.push('проб: ' + c.n + (c.nref ? ' + остатки (' + c.nref + ')' : ''));
    if (c.n) {
      grpParts.push('> 4 мм: ' + T.fmt(c.pef, 1) + ' %' + (T.isNum(c.pendf) ? ', peNDF ' + T.fmt(c.pendf, 1) + ' % СВ' : ''));
    }
    var grpTitle = grpParts.join(' · ');

    var kindTitle = 'Вид корма: ' + c.kind + ' · ' + (c.kind === 'TMR' ? (c.normLabel || st.activeNorm || 'нормы TMR') : 'нормы вида корма');

    var sieveTds = '';
    if (c.n > 0) {
      sieveTds = [0, 1, 2, 3].map(function (i) {
        var band = C.normBandTxt(c.norms[2 * i], c.norms[2 * i + 1], 0);
        var sSt = c.fl[i] === 0 ? 'в норме' : (c.fl[i] > 0 ? 'выше нормы' : 'ниже нормы');
        var sTitle = T.SIEVES[i] + ': ' + T.fix(c.mean[i], 1) + ' %' + (band !== '—' ? ' · норма ' + band + ' % — ' + sSt : '');
        return '<td class="' + (c.fl[i] ? 'bad' : '') + '" title="' + esc(sTitle) + '">' + T.fix(c.mean[i], 1) + '</td>';
      }).join('');
    } else {
      var noS = '<td title="В замесе пока нет заполненных проб"></td>';
      sieveTds = noS + noS + noS + noS;
    }

    var unifTip = '', unifCell = '';
    if (c.kind !== 'TMR') {
      unifTip = 'Однородность (CV) рассчитывается только для TMR';
      unifCell = '<td title="' + esc(unifTip) + '"><span class="muted">—</span></td>';
    } else if (c.n >= P.nMin && T.isNum(c.worst)) {
      unifTip = 'Однородность (проб: ' + c.n + ', мин. ' + P.nMin + '): CV 8 мм ' + T.fix(c.cv8, 2) +
        ' %, CV (4 мм + поддон) ' + T.fix(c.cvBot, 2) + ' % · цель ≤ ' + T.fmt(P.cvTarget, 1) +
        ' %, доп. ≤ ' + T.fmt(P.cvLimit, 1) + ' %' +
        (c.mixerFill ? ' · миксер ' + T.fmt(c.mixerFill.fillPct, 0) + ' % (' + c.mixerFill.label + ')' : '');
      unifCell = '<td title="' + esc(unifTip) + '"><span class="tag ' + U.cvClass(c.worst, st) + '" title="' + esc(unifTip) + '">' + T.fix(c.worst, 1) + '\u00A0%</span></td>';
    } else {
      unifTip = 'Проб: ' + c.n + ' из ' + P.nMin + ' минимальных для расчёта CV';
      unifCell = '<td title="' + esc(unifTip) + '"><span class="muted small">n=' + c.n + '</span></td>';
    }

    var structTip = '', sortTip = '', evalCell = '', evalTitle = '';
    if (c.n > 0) {
      structTip = 'Структура (' + c.n + ' проб): ' + T.SIEVES.map(function (nm, i) {
        var lo = c.norms[2 * i], hi = c.norms[2 * i + 1];
        var b = (T.isNum(lo) || T.isNum(hi)) ? ' (' + (T.isNum(lo) ? T.fmt(lo, 0) : '0') + '–' + (T.isNum(hi) ? T.fmt(hi, 0) : '…') + ')' : '';
        return nm + ' ' + T.fmt(c.mean[i], 1) + '%' + b;
      }).join(', ') + ' · > 4 мм: ' + T.fmt(c.pef, 1) + ' %' + (c.normLabel ? ' · ' + c.normLabel : '');
      if (c.sort) {
        sortTip = c.delta
          ? ('Отклонение остатков от свежего корма (порог ±' + T.fmt(P.sortThr, 1) + ' п.п.): ' +
             T.SIEVES.map(function (nm, i) { return nm + ' ' + T.signed(c.delta[i], 1); }).join(', ') + ' п.п.')
          : c.sort;
      }
      var eParts = [c.struct];
      if (c.kind === 'TMR' && c.unif && c.unif !== '—') eParts.push('однородность: ' + c.unif.toLowerCase());
      if (c.sort) eParts.push(c.sort);
      evalTitle = eParts.join(' · ');
      evalCell = '<div class="item-tags" style="margin-top:0">' + C.structTag(c.struct, structTip) + (c.sort ? tag(c.sort, sortTip) : '') + '</div>';
    } else {
      evalTitle = 'В замесе пока нет заполненных проб';
      evalCell = '<span class="muted small">нет проб</span>';
    }

    return '<tr>' +
      '<td title="' + esc(dateTitle) + '">' + esc(T.ruDate(s.date)) + '</td>' +
      '<td class="l" title="' + esc(grpTitle) + '"><a href="#/s/' + encId + '"><b>' + esc(dispName) + '</b></a>' + esc(loadSuffix) + '<br><span class="muted small">' + esc(metaParts.join(' · ')) + '</span></td>' +
      '<td class="l" title="' + esc(kindTitle) + '">' + esc(c.kind) + '</td>' +
      sieveTds + unifCell +
      '<td class="l" title="' + esc(evalTitle) + '">' + evalCell + '</td>' +
      '<td class="row-act"><a class="btn btn-sm" aria-label="Открыть" href="#/s/' + encId + '">Открыть</a></td></tr>';
  };

  // Широкую таблицу без кнопок и ссылок нечем прокрутить с клавиатуры: фокус получает сама область.
  function markScrollRegions() {
    $$('.tbl-wrap:not([tabindex])', C.getView()).forEach(function (w) {
      if (w.scrollWidth <= w.clientWidth || w.querySelector('a[href], button, input, select, textarea')) return;
      var card = w.closest('.card'), h = card && card.querySelector('h2, h3');
      w.setAttribute('tabindex', '0');
      w.setAttribute('role', 'region');
      w.setAttribute('aria-label', h ? h.textContent.trim() : 'Таблица');
    });
  }
  if (root.MutationObserver && C.getView()) {
    var scrollTimer = null;
    new root.MutationObserver(function () {
      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(markScrollRegions, 100);
    }).observe(C.getView(), { childList: true, subtree: true });
  }

  // Телефон, журнал: запись открывается нажатием на любое место строки, а не только на кнопку у края.
  if (root.document && root.document.addEventListener) {
    root.document.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest || t.closest('a, button, input, select, textarea, label')) return;
      var tr = t.closest('#h-tbl tbody tr');
      if (!tr || !root.matchMedia || !root.matchMedia('(max-width: 899px)').matches) return;
      var open = tr.querySelector('.row-act .btn');
      if (open) open.click();
    });
  }

  // Только что удалённую запись можно вернуть, пока человек на том же экране и не сменил дату.
  // Возврат — обычное сохранение той же записи: работает и без связи, а прежние версии сервер хранит сам.
  var gone = null;
  C.onReset(function () { gone = null; });
  C.forgetGone = function () {
    gone = null;
    var el = $('#gone-banner', C.getView());
    if (el) el.remove();
  };
  var baseKey = function () { return S.state.dbId + '|' + S.state.epoch; };
  C.recName = function (rec) {
    var d = rec.data || {};
    var what = { intake: 'потребление', walk: 'обход группы', manure: 'промывка навоза', dm: 'замер СВ' }[rec.kind] || 'запись';
    var whom = rec.kind === 'dm' ? 'корм «' + (d.feed || 'не выбран') + '»' : 'группа «' + (d.group || 'не выбрана') + '»';
    return what + ', ' + whom + ', ' + (d.date ? T.ruDate(d.date) : 'без даты');
  };
  // Спросить, называя запись, и удалить. false — не удаляли.
  C.removeRec = function (id, screen) {
    var r = S.state.recs[id];
    if (!r || r.deleted) { S.toast('Этой записи уже нет'); return false; }
    var name = C.recName(r);
    if (!confirm('Удалить запись: ' + name + '?')) return false;
    r.deleted = true;
    S.save(r);
    gone = { rec: r, screen: screen, name: name, base: baseKey() };
    S.toast('Удалено: ' + name);
    return true;
  };
  C.goneBanner = function (screen) {
    return gone && gone.screen === screen
      ? '<div class="warn-inline" id="gone-banner" style="margin-top:0;margin-bottom:14px"><span>Удалено: <b>' + esc(gone.name) + '</b>.</span>' +
        '<button class="btn btn-sm" type="button" id="gone-undo">↶ Вернуть</button></div>'
      : '';
  };
  // true — экран надо перерисовать.
  function restoreGone() {
    var g = gone;
    if (!g) return false;
    if (U.stopOnBadNum(C.getView())) return false;          // перерисовка стёрла бы непонятный текст в новой записи
    var r = g.rec, d = r.data || {};
    if (g.base !== baseKey()) {
      C.forgetGone();
      S.toast('База на компьютере фермы сменилась — не возвращаю. Проверьте корзину в «Настройках».');
      return false;
    }
    var now = S.state.recs[r.id];
    if (now && !now.deleted) { C.forgetGone(); S.toast('Запись уже возвращена'); return true; }
    var taken = r.kind !== 'dm' && S.list(r.kind).some(function (x) { return x.data.date === d.date && x.data.group === d.group; });
    if (taken) {
      S.toast('За этот день по группе «' + d.group + '» уже внесена другая запись — поверх неё не возвращаю. Удалённая лежит в корзине: «Настройки» → «Данные и профиль».');
      return false;
    }
    var back = { id: r.id, kind: r.kind, data: JSON.parse(JSON.stringify(d)), deleted: false };
    if (r.rev > 0) back.rev = r.rev;
    S.save(back);
    gone = null;
    S.toast('Возвращено: ' + g.name);
    return true;
  }
  C.bindGone = function (redraw) {
    var btn = $('#gone-undo', C.getView());
    if (btn) btn.onclick = function () { if (restoreGone()) redraw(); };
  };

  V.setDmFeed = function (f) { C.filters.dm = f || ''; };
  V.isDirty = function () { return !!C.dirtyForm; };
  V.flushEdit = function () {
    if (C.editFlush) {
      var fn = C.editFlush;
      C.editFlush = null;
      fn();
    }
  };
  V.resetEditState = function () {
    C.dirtyForm = false;
    for (var i = 0; i < resetHooks.length; i++) resetHooks[i]();
  };
})(window);
