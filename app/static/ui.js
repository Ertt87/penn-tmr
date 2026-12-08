/* Общие компоненты и помощники интерфейса «Анализ кормления». */
(function (root) {
  'use strict';
  var T = root.TMR, S = root.Store;

  var $ = function (sel, el) { return (el || document).querySelector(sel); };
  var $$ = function (sel, el) { return Array.prototype.slice.call((el || document).querySelectorAll(sel)); };
  var esc = function (s) {
    return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  var num = function (v) {
    if (v === null || v === undefined || v === '') return null;
    var x = parseFloat(String(v).replace(',', '.').replace(/\s/g, ''));
    return isFinite(x) ? x : null;
  };
  var show = function (v) { return T.isNum(v) ? String(v).replace('.', ',') : ''; };
  var pad2 = function (n) { return String(n).padStart(2, '0'); };
  var todayIso = function () { var d = new Date(); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); };
  var shortDate = function (iso) { var a = iso.split('-'); return a[2] + '.' + a[1]; };
  var uid = function () {
    var a = new Uint8Array(16);
    crypto.getRandomValues(a);
    return Array.prototype.map.call(a, function (b) { return pad2(b.toString(16)); }).join('');
  };
  var nbsp = function (str) {
    return String(str === null || str === undefined ? '' : str).replace(/(\d)\s+(%|кг|г|мм|п\.п\.|мин|дн\.|шт\.|гол\.|б\.|ч)/g, '$1\u00A0$2');
  };

  function cls(text) {
    if (!text || text === '—') return '';
    if (/^(В норме|Однородно|Нет сортировки|ОК|В допуске|Скорректировано|Обновлено в Kepler)/.test(text)) return 'good';
    if (/^(Допустимо|Мало|Много|Нет остатков|Ниже нормы|Выше нормы|Ниже цели|Разброс баллов|СВ рациона не задано)/.test(text)) return 'warn';
    return 'bad';
  }
  function tag(text) {
    return text && text !== '—' ? '<span class="tag ' + cls(text) + '">' + esc(nbsp(text)) + '</span>' : '';
  }
  function cvClass(v, st) {
    return !T.isNum(v) ? '' : v <= st.p.cvTarget ? 'good' : v <= st.p.cvLimit ? 'warn' : 'bad';
  }
  function options(items, value, placeholder, addLabel) {
    var strVal = String(value === null || value === undefined ? '' : value);
    var has = items.indexOf(strVal) >= 0;
    var s = '<option value="">' + esc(placeholder || '— выберите —') + '</option>';
    if (value && !has) s += '<option selected>' + esc(value) + '</option>';
    items.forEach(function (it) { s += '<option' + (strVal === it ? ' selected' : '') + '>' + esc(it) + '</option>'; });
    if (addLabel) s += '<option value="__add">＋ ' + esc(addLabel) + '</option>';
    return s;
  }

  function bindSelect(sel, listKey, onPick) {
    sel.addEventListener('change', function () {
      if (sel.value === '__add') {
        var v = (prompt('Новое значение:') || '').trim();
        if (v) {
          S.ensureInList(listKey, v);
          var exists = Array.prototype.some.call(sel.options, function (o) { return o.value !== '__add' && (o.value === v || o.textContent === v); });
          if (!exists) {
            var o = document.createElement('option');
            o.textContent = v;
            sel.insertBefore(o, sel.lastElementChild);
          }
          sel.value = v;
        } else {
          sel.value = '';
        }
      }
      onPick(sel.value);
    });
  }

  // Полосы «сколько на сите» с рамкой нормы. rows: [{name, val, lo, hi, bad, arrow}]
  function trayRows(rows) {
    var nums = [];
    rows.forEach(function (r) { nums.push(r.val); if (T.isNum(r.lo)) nums.push(r.lo); if (T.isNum(r.hi) && r.hi < 100) nums.push(r.hi); });
    var scale = Math.max(60, Math.ceil(Math.max.apply(null, nums) / 10) * 10);
    return '<div class="stack">' + rows.map(function (r) {
      var band = '', has = T.isNum(r.lo) || T.isNum(r.hi);
      if (has) {
        var x = T.isNum(r.lo) ? r.lo : 0, y = Math.min(T.isNum(r.hi) ? r.hi : scale, scale);
        band = '<span class="tray-norm" style="left:' + (x / scale * 100) + '%;width:' + ((y - x) / scale * 100) + '%"></span>';
      }
      var normTxt = !has ? 'без нормы' : !T.isNum(r.lo) ? 'норма до ' + T.fmt(r.hi, 1) : !T.isNum(r.hi) || r.hi >= 100 ? 'норма от ' + T.fmt(r.lo, 1) : 'норма ' + T.fmt(r.lo, 1) + '–' + T.fmt(r.hi, 1);
      return '<div class="tray' + (r.bad ? ' bad' : '') + '"><span class="tray-name">' + esc(r.name) + '</span><span class="tray-bar">' + band +
        '<span class="tray-val" style="width:' + (Math.min(r.val, scale) / scale * 100) + '%"></span></span>' +
        '<span class="tray-num">' + T.fix(r.val, 1) + '\u00A0%' + (r.arrow || '') + '<small>' + esc(normTxt) + '</small></span></div>';
    }).join('') + '</div>';
  }
  function trays(mean, norms, fl) {
    return trayRows(T.SIEVES.map(function (name, i) {
      return { name: name, val: mean[i], lo: norms[2 * i], hi: norms[2 * i + 1], bad: !!fl[i], arrow: fl[i] ? (fl[i] > 0 ? ' ↑' : ' ↓') : '' };
    }));
  }
  function manureTrays(c, st) {
    var M = st.m, lims = c.norms || [M.topMax, M.midMax, M.botMin], lim = [[null, lims[0]], [null, lims[1]], [lims[2], 100]];
    return trayRows(c.p.map(function (v, i) {
      return { name: M.sieves[i] || '', val: v, lo: lim[i][0], hi: lim[i][1], bad: !!c.fl[i], arrow: c.fl[i] ? (c.fl[i] > 0 ? ' ↑' : ' ↓') : '' };
    }));
  }

  function sessionItem(rec, st) {
    var s = rec.data, c = T.sessionCalc(s, st);
    var title = (s.group || 'без группы') + (s.loadNo && s.loadNo !== 1 ? ' · замес ' + s.loadNo : '');
    var line2 = T.ruDate(s.date) + ' · ' + (c.kind === 'TMR' ? 'TMR' : c.kind) + ' · проб: ' + c.n + (c.nref ? ' + остатки' : '');
    var right = c.n >= st.p.nMin && c.kind === 'TMR' && T.isNum(c.worst) ? '<span class="tag ' + cvClass(c.worst, st) + '">CV ' + T.fix(c.worst, 1) + '\u00A0%</span>' : '';
    return '<a class="item" href="#/s/' + esc(encodeURIComponent(rec.id)) + '"><div><div class="item-title">' + esc(title) + '</div><div class="item-meta">' + esc(line2) +
      (rec.author ? ' · ' + esc(rec.author) : '') + '</div></div><div>' + right + '</div><div class="item-tags">' +
      (c.n ? tag(c.struct) + (c.kind === 'TMR' ? tag(c.unif) : '') + tag(c.sort) : '<span class="tag">нет проб</span>') + '</div></a>';
  }

  var tipTimer = null;
  function hideChartTip() {
    var tip = document.getElementById('chart-tip');
    if (tip) tip.hidden = true;
    clearTimeout(tipTimer);
  }
  function showChartTip(target) {
    var tip = document.getElementById('chart-tip');
    if (!tip || !target || !target.dataset || !target.dataset.tip) return;
    var rect = target.getBoundingClientRect();
    tip.textContent = target.dataset.tip;
    tip.style.left = '50%';
    tip.style.top = Math.max(rect.top - 8, 64) + 'px';
    tip.hidden = false;
    var half = Math.ceil(tip.offsetWidth / 2) + 8;
    var x = Math.min(Math.max(rect.left + rect.width / 2, half), root.innerWidth - half);
    tip.style.left = x + 'px';
    var box = tip.getBoundingClientRect();
    if (box.left < 8) tip.style.left = (x + (8 - box.left)) + 'px';
    else if (box.right > root.innerWidth - 8) tip.style.left = (x - (box.right - (root.innerWidth - 8))) + 'px';
    clearTimeout(tipTimer);
    tipTimer = setTimeout(hideChartTip, 4000);
  }
  function bindChartTips(container) {
    hideChartTip();
    $$('.ch-pt', container).forEach(function (el) {
      el.addEventListener('click', function (e) { e.stopPropagation(); showChartTip(el); });
      el.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); showChartTip(el); } });
    });
  }
  document.addEventListener('click', function (e) {
    if (!e.target.closest || !e.target.closest('.ch-pt')) hideChartTip();
  });

  root.UI = {
    $: $,
    $$: $$,
    esc: esc,
    num: num,
    show: show,
    pad2: pad2,
    todayIso: todayIso,
    shortDate: shortDate,
    uid: uid,
    nbsp: nbsp,
    cls: cls,
    tag: tag,
    cvClass: cvClass,
    options: options,
    bindSelect: bindSelect,
    trayRows: trayRows,
    trays: trays,
    manureTrays: manureTrays,
    sessionItem: sessionItem,
    bindChartTips: bindChartTips,
    hideChartTip: hideChartTip
  };
})(window);
