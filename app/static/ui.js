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
  // Ошибка в числовом поле: красная рамка, а в форме ещё и подпись под полем. Пустой текст снимает ошибку.
  function numError(inp, msg) {
    if (!inp) return;
    if (msg) inp.setAttribute('aria-invalid', 'true'); else inp.removeAttribute('aria-invalid');
    var box = inp.closest('.field');
    if (!box) return;
    var el = $('.field-err', box);
    if (!msg) { if (el) el.remove(); return; }
    if (!el) {
      el = document.createElement('small');
      el.className = 'field-err';
      el.setAttribute('role', 'alert');
      box.appendChild(el);
    }
    el.textContent = msg;
  }
  // Полоска «это черновик»: что восстановлено и кнопка удаления (id кнопки — id + '-del').
  function draftBanner(id, what) {
    return '<div class="warn-inline" id="' + id + '" style="margin-top:0;margin-bottom:14px"><span>Восстановлен черновик: <b>' + esc(what) +
      '</b>. Он ещё не сохранён.</span><button class="btn btn-sm" type="button" id="' + id + '-del">Удалить черновик</button></div>';
  }
  var show = function (v) { return T.isNum(v) ? String(v).replace('.', ',') : ''; };

  // Числовые поля форм помечены data-num (значение атрибута — своя подсказка). Непонятный текст («12O», «80+»)
  // числом не становится и не сохраняется; красным поле делаем после ухода с него, чтобы не мешать набирать «46,».
  var NUM_HINT = 'Введите число, например 46,5';
  var numHint = function (inp) { return inp.getAttribute('data-num') || NUM_HINT; };
  var isBadNum = function (inp) { return T.parseNumInput(inp.value) === undefined; };
  var numInputs = function (box) {
    return $$('input[data-num]', box).filter(function (el) { return !el.closest('[hidden]'); });
  };
  // Значение поля по мере набора. Пока текст непонятен, действует то, что было до правки (before).
  function fieldNum(inp, before) {
    if (inp._before === undefined) inp._before = before === undefined ? null : before;
    var v = T.parseNumInput(inp.value);
    if (v === undefined) return inp._before;
    numError(inp, '');
    return v;
  }
  // Значение от программы: прежний текст и ошибка к нему не относятся.
  function setNum(inp, v) {
    if (!inp) return;
    inp.value = show(v);
    delete inp._before;
    numError(inp, '');
  }
  var hasBadNum = function (box) { return numInputs(box).some(isBadNum); };
  // Перед сохранением: первое непонятное поле краснеет и получает курсор. true — сохранять нельзя.
  function stopOnBadNum(box) {
    var inp = numInputs(box).filter(isBadNum)[0];
    if (!inp) return false;
    var more = inp.closest('details');
    if (more) more.open = true;
    numError(inp, numHint(inp));
    inp.focus();
    inp.select();
    S.toast(numHint(inp));
    return true;
  }
  // Перерисовка блока не должна стирать непонятный текст: вызвать до неё, а возвращённую функцию — после.
  function keepBadNums(box, keyOf) {
    var kept = $$('input[data-num]', box).filter(isBadNum).map(function (el) {
      return { key: keyOf(el), value: el.value, before: el._before };
    });
    return function () {
      $$('input[data-num]', box).forEach(function (el) {
        var key = keyOf(el);
        kept.forEach(function (k) {
          if (k.key[0] !== key[0] || k.key[1] !== key[1]) return;
          el.value = k.value;
          el._before = k.before;
          numError(el, numHint(el));
        });
      });
    };
  }
  document.addEventListener('focusout', function (e) {
    var inp = e.target;
    if (!inp || !inp.getAttribute || inp.getAttribute('data-num') === null) return;
    // Chrome шлёт это и при удалении поля перерисовкой: после неё проверяем, что поле ещё на экране.
    setTimeout(function () {
      if (!inp.isConnected) return;
      if (!isBadNum(inp)) { delete inp._before; numError(inp, ''); return; }
      numError(inp, numHint(inp));
      // У сит и повторностей нет места для подписи под полем.
      if (!inp.closest('.field')) S.toast(numHint(inp));
    }, 0);
  });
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
  function tag(text, title) {
    return text && text !== '—' ? '<span class="tag ' + cls(text) + '"' + (title ? ' title="' + esc(title) + '"' : '') + '>' + esc(nbsp(text)) + '</span>' : '';
  }
  // Рядом может стоять красный CV (однородность), поэтому «В норме» уточняем: это про структуру.
  function structTag(struct, title) {
    return struct === 'В норме' ? '<span class="tag good"' + (title ? ' title="' + esc(title) + '"' : '') + '>Структура в норме</span>' : tag(struct, title);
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
    var cvTip = (c.n >= st.p.nMin && c.kind === 'TMR' && T.isNum(c.worst))
      ? ('Худший CV замеса: CV 8 мм ' + T.fix(c.cv8, 2) + ' %, CV (4 мм + поддон) ' + T.fix(c.cvBot, 2) +
         ' % · цель ≤ ' + T.fmt(st.p.cvTarget, 1) + ' %, допустимо ≤ ' + T.fmt(st.p.cvLimit, 1) + ' %')
      : '';
    var right = cvTip ? '<span class="tag ' + cvClass(c.worst, st) + '" title="' + esc(cvTip) + '">CV ' + T.fix(c.worst, 1) + '\u00A0%</span>' : '';
    var who = [];
    if (s.mixer) who.push('миксер ' + s.mixer);
    if (s.oper) who.push('оператор ' + s.oper);
    if (T.isNum(s.mixmin)) who.push('смеш. ' + T.fmt(s.mixmin, 1) + ' мин');
    if (T.isNum(s.loadkg)) who.push('загр. ' + T.fmt(s.loadkg, 0) + ' кг');
    var tipParts = [T.ruDate(s.date) + ' · ' + title + ' (' + (c.kind === 'TMR' ? 'TMR' : c.kind) + ')'];
    if (who.length) tipParts.push(who.join(', '));
    if (c.n) {
      tipParts.push('сита 19/8/4/поддон: ' + c.mean.map(function (v) { return T.fmt(v, 1); }).join(' / ') + ' %');
      tipParts.push('> 4 мм: ' + T.fmt(c.pef, 1) + ' %' + (T.isNum(c.pendf) ? ', peNDF ' + T.fmt(c.pendf, 1) + ' % СВ' : ''));
    }
    if (s.comment) tipParts.push('Комментарий: ' + s.comment);
    var structTip = '', unifTip = '', sortTip = '';
    if (c.n) {
      structTip = 'Структура (' + c.n + ' проб): ' + T.SIEVES.map(function (nm, i) {
        var lo = c.norms[2 * i], hi = c.norms[2 * i + 1];
        var b = (T.isNum(lo) || T.isNum(hi)) ? ' (' + (T.isNum(lo) ? T.fmt(lo, 0) : '0') + '–' + (T.isNum(hi) ? T.fmt(hi, 0) : '…') + ')' : '';
        return nm + ' ' + T.fmt(c.mean[i], 1) + '%' + b;
      }).join(', ') + ' · > 4 мм: ' + T.fmt(c.pef, 1) + ' %' + (c.normLabel ? ' · ' + c.normLabel : '');
      if (c.kind === 'TMR') {
        unifTip = (T.isNum(c.cv8) && T.isNum(c.cvBot))
          ? ('Однородность (проб: ' + c.n + ', мин. ' + st.p.nMin + '): CV 8 мм ' + T.fix(c.cv8, 2) +
             ' %, CV (4 мм + поддон) ' + T.fix(c.cvBot, 2) + ' % · цель ≤ ' + T.fmt(st.p.cvTarget, 1) +
             ' %, доп. ≤ ' + T.fmt(st.p.cvLimit, 1) + ' %' +
             (c.mixerFill ? ' · миксер ' + T.fmt(c.mixerFill.fillPct, 0) + ' % (' + c.mixerFill.label + ')' : ''))
          : ('Проб: ' + c.n + ' из ' + st.p.nMin + ' минимальных для расчёта CV');
      }
      if (c.sort) {
        sortTip = c.delta
          ? ('Отклонение остатков от свежего корма (порог ±' + T.fmt(st.p.sortThr, 1) + ' п.п.): ' +
             T.SIEVES.map(function (nm, i) { return nm + ' ' + T.signed(c.delta[i], 1); }).join(', ') + ' п.п.')
          : c.sort;
      }
    }
    return '<a class="item" href="#/s/' + esc(encodeURIComponent(rec.id)) + '" title="' + esc(tipParts.join(' · ')) + '"><div><div class="item-title">' + esc(title) + '</div><div class="item-meta">' + esc(line2) +
      (rec.author ? ' · ' + esc(rec.author) : '') + '</div></div><div>' + right + '</div><div class="item-tags">' +
      (c.n ? structTag(c.struct, structTip) + (c.kind === 'TMR' ? tag(c.unif, unifTip) : '') + tag(c.sort, sortTip) : '<span class="tag" title="В замесе пока нет заполненных проб">нет проб</span>') + '</div></a>';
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

  // Копирование текста. Ответ true — только если он действительно оказался в буфере.
  // По http у телефона нет navigator.clipboard, тогда копируем через скрытое поле.
  function copyText(text) {
    return new Promise(function (resolve) {
      var fallback = function () {
        var ta = document.createElement('textarea'), ok = false, back = document.activeElement;
        ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
        document.body.removeChild(ta);
        if (back && back.focus && back !== document.body) back.focus({ preventScroll: true });
        resolve(ok);
      };
      if (root.navigator.clipboard && root.isSecureContext) {
        root.navigator.clipboard.writeText(text).then(function () { resolve(true); }, fallback);
      } else {
        fallback();
      }
    });
  }

  root.UI = {
    copyText: copyText,
    $: $,
    $$: $$,
    esc: esc,
    num: num,
    numError: numError,
    draftBanner: draftBanner,
    fieldNum: fieldNum,
    setNum: setNum,
    isBadNum: isBadNum,
    hasBadNum: hasBadNum,
    stopOnBadNum: stopOnBadNum,
    keepBadNums: keepBadNums,
    show: show,
    pad2: pad2,
    todayIso: todayIso,
    shortDate: shortDate,
    uid: uid,
    nbsp: nbsp,
    cls: cls,
    tag: tag,
    structTag: structTag,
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
