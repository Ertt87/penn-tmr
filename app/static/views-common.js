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
      sections: ['tmr', 'forage', 'dm', 'intake', 'walk', 'manure'],
      filterGroups: false, groups: null
    },
    onReset: function (fn) { resetHooks.push(fn); }
  };

  C.getView = function () { return view || (view = document.getElementById('view')); };

  C.getWorkDate = function (scope) {
    var td = todayIso(), cur = workDates[scope];
    if (cur && cur.day === td && cur.val) return cur.val;
    return td;
  };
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

  C.dmOpTag = function (c, rowData) {
    if (!c || !c.valid) return '';
    if (c.needsAdj) return tag(rowData && rowData.applied ? 'Обновлено в Kepler' : 'Пора обновить СВ в Kepler');
    return tag(c.opStatus);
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
    if (opts.sections.length < 6) params.push('sections=' + encodeURIComponent(opts.sections.join(',')));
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
      ['manure', 'Промывка навоза']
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
          var d = new Date(Date.now() - (+p) * 86400000);
          xlsxOpts.from = d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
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
