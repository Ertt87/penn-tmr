/* Экраны аналитики: единый журнал, картина по группе (тренды) и сводка за период. */
(function (root) {
  'use strict';
  var T = root.TMR, Ch = root.Charts, S = root.Store, U = root.UI, V = root.Views, C = V._;
  var $ = U.$, $$ = U.$$, esc = U.esc, show = U.show, pad2 = U.pad2;
  var todayIso = U.todayIso, shortDate = U.shortDate, nbsp = U.nbsp, cls = U.cls, tag = U.tag;
  var cvClass = U.cvClass, options = U.options, sessionItem = U.sessionItem;

  var hist = { kind: '', verdict: '' };
  var jFlt = {
    tab: 'session',
    session: { datePreset: 'all', dateFrom: '', dateTo: '', groups: null, kind: null, unif: null, verdict: null },
    dm: { datePreset: 'all', dateFrom: '', dateTo: '', feeds: null, kepler: null, norm: null },
    intake: { datePreset: 'all', dateFrom: '', dateTo: '', groups: null, dmi: null, mixer: null, verdict: null },
    walk: { datePreset: 'all', dateFrom: '', dateTo: '', groups: null, eval: null },
    manure: { datePreset: 'all', dateFrom: '', dateTo: '', groups: null, eval: null }
  };
  var histLimit = 50;
  var trendGroup = '';
  var period = { from: '', to: '', preset: 'all', groups: null };
  var sumMode = 'group';

  var fmtRange = C.fmtRange, dateSpan = C.dateSpan, normBandTxt = C.normBandTxt;

  var popEl = null, popKey = '', popAnchor = null, popDocClick = null, popDocKey = null, popWinResize = null;

  function closeColPop() {
    if (popDocClick) { document.removeEventListener('click', popDocClick, true); popDocClick = null; }
    if (popDocKey) { document.removeEventListener('keydown', popDocKey, true); popDocKey = null; }
    if (popWinResize) { root.removeEventListener('resize', popWinResize); popWinResize = null; }
    if (popAnchor) { popAnchor.setAttribute('aria-expanded', 'false'); popAnchor = null; }
    popKey = '';
    if (popEl) { popEl.hidden = true; popEl.innerHTML = ''; }
  }

  C.onReset(closeColPop);

  function setHistoryTab(t) {
    if (/^(session|dm|intake|walk|manure)$/.test(t)) jFlt.tab = t;
  }

  function shiftIsoDays(baseIso, deltaDays) {
    var d = new Date((baseIso || todayIso()) + 'T12:00:00');
    d.setDate(d.getDate() + deltaDays);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function dateBoundsFor(f, today) {
    var p = (f && f.datePreset) || 'all';
    if (p === 'today') return [today, today];
    if (p === 'yesterday') { var y = shiftIsoDays(today, -1); return [y, y]; }
    if (p === '7') return [shiftIsoDays(today, -6), today];
    if (p === '14') return [shiftIsoDays(today, -13), today];
    if (p === '30') return [shiftIsoDays(today, -29), today];
    if (p === 'custom') return [f.dateFrom || '', f.dateTo || ''];
    return ['', ''];
  }

  function matchDateFilter(iso, f, today) {
    if (!f || !f.datePreset || f.datePreset === 'all') return true;
    var d = String(iso || '');
    if (!d) return false;
    var b = dateBoundsFor(f, today);
    if (b[0] && d < b[0]) return false;
    if (b[1] && d > b[1]) return false;
    return true;
  }

  function dateFilterLabel(f) {
    var p = (f && f.datePreset) || 'all';
    if (p === 'all') return '';
    var map = { today: 'Сегодня', yesterday: 'Вчера', '7': '7 дн.', '14': '14 дн.', '30': '30 дн.' };
    if (map[p]) return map[p];
    var a = f.dateFrom ? T.ruDate(f.dateFrom) : '…';
    var b = f.dateTo ? T.ruDate(f.dateTo) : '…';
    return (f.dateFrom && f.dateFrom === f.dateTo) ? a : (a + ' – ' + b);
  }

  function sameSet(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (b.indexOf(a[i]) < 0) return false;
    }
    return true;
  }

  function toggleInSet(curArr, allKeys, val, checked) {
    var base = Array.isArray(curArr) ? curArr.slice() : allKeys.slice();
    var idx = base.indexOf(val);
    if (checked && idx < 0) base.push(val);
    else if (!checked && idx >= 0) base.splice(idx, 1);
    return base.length === allKeys.length && sameSet(base, allKeys) ? null : base;
  }

  function formatGroupPickLabel(sel, groups, st, forageMap) {
    if (!Array.isArray(sel)) return '';
    if (sel.length === 0) return 'ничего';
    if (forageMap) {
      var fList = groups.filter(function (g) { return Boolean(forageMap[g]); });
      if (fList.length && sameSet(sel, fList)) return 'Корма';
    }
    for (var i = 0; i < T.GROUP_TYPES.length; i++) {
      var gt = T.GROUP_TYPES[i];
      var sub = groups.filter(function (g) { return (!forageMap || !forageMap[g]) && T.groupTypeFor(g, st) === gt[0]; });
      if (sub.length && sameSet(sel, sub)) return gt[1];
    }
    if (sel.length <= 2) {
      return sel.map(function (g) { return (forageMap && forageMap[g]) ? C.feedLabel(g, st) : g; }).join(', ');
    }
    return sel.length + ' из ' + groups.length;
  }

  function thFilterBtnHtml(tab, col, label, active, badgeTxt, alignLeft) {
    var cnt = active && badgeTxt ? '<span class="th-flt-cnt">' + esc(badgeTxt) + '</span>' : '';
    var isOpen = popEl && !popEl.hidden && popKey === (tab + ':' + col);
    return '<button type="button" class="th-flt-btn' + (active ? ' is-filtered' : '') + (alignLeft ? ' is-l' : '') +
      '" data-hflt="' + esc(tab + ':' + col) + '" aria-expanded="' + (isOpen ? 'true' : 'false') + '" aria-haspopup="dialog">' +
      '<span>' + esc(label) + '</span>' + cnt + '<span class="th-flt-caret" aria-hidden="true">▾</span></button>';
  }

  function statusListLabel(sel, opts) {
    if (!Array.isArray(sel)) return '';
    if (sel.length === 0) return 'ничего';
    var labels = opts.filter(function (o) { return sel.indexOf(o.key) >= 0; }).map(function (o) { return o.short || o.label; });
    if (labels.length <= 2) return labels.join(', ');
    return labels.length + ' из ' + opts.length;
  }

  function positionPopover(btn) {
    if (!popEl || !btn || !btn.getBoundingClientRect) return;
    var rect = btn.getBoundingClientRect();
    var vw = root.innerWidth || document.documentElement.clientWidth || 1024;
    var vh = root.innerHeight || document.documentElement.clientHeight || 768;
    var popW = Math.min(316, vw - 16);
    popEl.style.width = popW + 'px';

    var navEl = document.getElementById('nav');
    var navR = navEl && navEl.getBoundingClientRect ? navEl.getBoundingClientRect() : null;
    var minLeft = (navR && navR.width > 0 && navR.width < vw * 0.5 && navR.height > 120 && navR.left <= 2) ? (navR.right + 8) : 8;
    var left = rect.left;
    if (left + popW > vw - 8) left = vw - popW - 8;
    if (left < minLeft) left = Math.min(minLeft, Math.max(8, vw - popW - 8));

    popEl.style.left = Math.round(left) + 'px';
    popEl.style.top = '0px';
    popEl.style.maxHeight = Math.min(440, vh - 20) + 'px';
    var popH = popEl.offsetHeight || 280;
    var top = rect.bottom + 6;
    if (top + popH > vh - 10 && rect.top - 6 - popH >= 10) top = rect.top - 6 - popH;
    if (top + popH > vh - 10) top = Math.max(10, vh - popH - 10);
    popEl.style.top = Math.round(top) + 'px';
  }

  function viewHistory() {
    var st = S.settings(), vEl = C.getView();
    var tab = jFlt.tab || 'session';
    var today = todayIso();
    var allSessions = S.sessions(), allDms = S.dms(), allIntakes = S.intakes(), allWalks = S.walks(), allManures = S.manures();
    var tabs = [
      ['session', 'Просевы', '#/new', '＋ Новый просев', allSessions.length],
      ['dm', 'СВ кормов', '#/dm', '＋ Замер СВ', allDms.length],
      ['intake', 'Потребление', '#/intake', '＋ Потребление', allIntakes.length],
      ['walk', 'Обход', '#/walk', '＋ Обход группы', allWalks.length],
      ['manure', 'Навоз', '#/manure', '＋ Промывка', allManures.length]
    ];
    var curTab = tabs.filter(function (t) { return t[0] === tab; })[0] || tabs[0];
    var tabBar = '<div class="page-tabs" id="h-tabs">' + tabs.map(function (t) {
      var on = t[0] === tab;
      return '<button type="button" data-htab="' + t[0] + '"' + (on ? ' class="is-on"' : '') + ' aria-pressed="' + (on ? 'true' : 'false') + '">' +
        t[1] + '<span class="tab-cnt">' + t[4] + '</span></button>';
    }).join('') + '</div>';

    var sKindKeys = T.KINDS.slice();
    allSessions.forEach(function (r) {
      var kd = (r.data && r.data.kind) || 'TMR';
      if (kd && sKindKeys.indexOf(kd) < 0) sKindKeys.push(kd);
    });
    var SESS_KIND_SHORT = { 'Кукурузный силос': 'Кук. силос', 'Дроблёная солома': 'Солома', 'TMR': 'TMR', 'Сенаж': 'Сенаж' };
    var SESS_KIND_OPTS = sKindKeys.map(function (kd) {
      return { key: kd, label: kd, short: SESS_KIND_SHORT[kd] || kd, cls: '' };
    });
    var SESS_UNIF_OPTS = [
      { key: 'good', label: 'Однородно (CV ≤ ' + T.fmt(st.p.cvTarget, 1) + ' %)', short: 'однор.', cls: 'good' },
      { key: 'warn', label: 'Допустимо (CV ≤ ' + T.fmt(st.p.cvLimit, 1) + ' %)', short: 'допуст.', cls: 'warn' },
      { key: 'bad', label: 'Неоднородно (CV > ' + T.fmt(st.p.cvLimit, 1) + ' %)', short: 'неоднор.', cls: 'bad' },
      { key: 'low_n', label: 'Мало проб (< ' + st.p.nMin + ')', short: 'мало проб', cls: '' },
      { key: 'na', label: 'Не TMR (объёмистый корм)', short: 'не TMR', cls: '' }
    ];
    var SESS_EVAL_OPTS = [
      { key: 'ok', label: 'Без замечаний (в норме)', short: 'норма', cls: 'good' },
      { key: 'struct_bad', label: 'Отклонение по структуре', short: 'структ.', cls: 'bad' },
      { key: 'unif_bad', label: 'Неоднородное смешивание', short: 'неоднор.', cls: 'bad' },
      { key: 'sort_bad', label: 'Сортировка корма', short: 'сортир.', cls: 'bad' },
      { key: 'empty', label: 'Нет заполненных проб', short: 'нет проб', cls: '' }
    ];

    var sessionUnifKeyOf = function (c) {
      if (c.kind !== 'TMR') return 'na';
      if (c.n < st.p.nMin || !T.isNum(c.worst)) return 'low_n';
      if (c.worst <= st.p.cvTarget) return 'good';
      if (c.worst <= st.p.cvLimit) return 'warn';
      return 'bad';
    };
    var sessionEvalMatch = function (c, sel) {
      if (!Array.isArray(sel)) return true;
      if (!c.n) return sel.indexOf('empty') >= 0;
      var structBad = cls(c.struct) === 'bad';
      var unifBad = c.kind === 'TMR' && cls(c.unif) === 'bad';
      var sortBad = cls(c.sort) === 'bad';
      if (!structBad && !unifBad && !sortBad) return sel.indexOf('ok') >= 0;
      return Boolean((structBad && sel.indexOf('struct_bad') >= 0) ||
        (unifBad && sel.indexOf('unif_bad') >= 0) ||
        (sortBad && sel.indexOf('sort_bad') >= 0));
    };

    var INT_DMI_OPTS = [
      { key: 'good', label: 'Рост / без снижения (≥ 0 %)', short: '≥ 0 %', cls: 'good' },
      { key: 'warn', label: 'Спад до −5 % к пред. дню', short: 'до −5 %', cls: 'warn' },
      { key: 'bad', label: 'Спад > 5 % к пред. дню', short: '< −5 %', cls: 'bad' },
      { key: 'flat', label: 'Нет пред. дня для сравнения', short: 'нет базы', cls: '' },
      { key: 'none', label: 'Без остатков (не рассчитано)', short: 'без ост.', cls: '' }
    ];
    var INT_MIX_OPTS = [
      { key: 'good', label: 'В норме (40–85 %)', short: 'норма', cls: 'good' },
      { key: 'warn', label: 'Малый замес / на пределе', short: 'пред.', cls: 'warn' },
      { key: 'bad', label: 'Недогруз (< 30 %) / перегруз (> 95 %)', short: 'пере/недо', cls: 'bad' },
      { key: 'none', label: 'Данные миксера не указаны', short: 'нет', cls: '' }
    ];
    var INT_VERD_OPTS = [
      { key: 'ok', label: 'В норме', short: 'В норме', cls: 'good' },
      { key: 'low', label: 'Мало остатков', short: 'Мало', cls: 'warn' },
      { key: 'high', label: 'Много остатков', short: 'Много', cls: 'warn' },
      { key: 'none', label: 'Нет остатков / не оценено', short: 'Без ост.', cls: '' }
    ];
    var DM_KEP_OPTS = [
      { key: 'adj', label: 'Нужна корректировка в Kepler', short: 'обновить', cls: 'bad' },
      { key: 'applied', label: 'Обновлено в Kepler', short: 'обновлено', cls: 'good' },
      { key: 'ok', label: 'В допуске (без правки)', short: 'в допуске', cls: 'good' },
      { key: 'norat', label: 'СВ рациона не задано', short: 'нет рац.', cls: '' },
      { key: 'invalid', label: 'Не заполнено / ошибка', short: 'ошибка', cls: '' }
    ];
    var DM_NORM_OPTS = [
      { key: 'ok', label: 'В норме (Penn State)', short: 'в норме', cls: 'good' },
      { key: 'low', label: 'Ниже нормы (влажный)', short: 'влажный', cls: 'warn' },
      { key: 'high', label: 'Выше нормы (сухой)', short: 'сухой', cls: 'warn' },
      { key: 'none', label: 'Без нормы', short: 'без нормы', cls: '' }
    ];
    var WALK_EVAL_OPTS = [
      { key: 'ok', label: 'Всё в норме', short: 'норма', cls: 'good' },
      { key: 'rum_bad', label: 'Жвачка ниже нормы', short: 'жвачка', cls: 'bad' },
      { key: 'score_bad', label: 'Навоз вне нормы', short: 'навоз', cls: 'bad' },
      { key: 'varied', label: 'Разброс баллов (1–2 и 4–5 б.)', short: 'разброс', cls: 'warn' },
      { key: 'invalid', label: 'Недостаточно данных', short: 'нет', cls: '' }
    ];
    var MANURE_EVAL_OPTS = [
      { key: 'ok', label: 'В норме (сита и крахмал)', short: 'норма', cls: 'good' },
      { key: 'sieve_bad', label: 'Отклонение по ситам', short: 'сита', cls: 'bad' },
      { key: 'starch_bad', label: 'Повышенный крахмал', short: 'крахмал', cls: 'bad' },
      { key: 'invalid', label: 'Недостаточно данных', short: 'нет', cls: '' }
    ];

    var dmiKeyOf = function (c) {
      if (!T.isNum(c.dmi)) return 'none';
      var tr = T.dmiDayTrendStatus(c.dayDeltaPct);
      return tr ? tr.level : 'flat';
    };
    var mixerKeyOf = function (c) { return c.mixerFill ? c.mixerFill.level : 'none'; };
    var verdictKeyOf = function (c) {
      if (c.verdict === 'В норме') return 'ok';
      if (c.verdict === 'Мало остатков') return 'low';
      if (c.verdict === 'Много остатков') return 'high';
      return 'none';
    };
    var dmKepKeyOf = function (r, c) {
      if (!c.valid) return 'invalid';
      if (c.needsAdj) return (r.data && r.data.applied) ? 'applied' : 'adj';
      return T.isNum(c.rationDm) ? 'ok' : 'norat';
    };
    var dmNormKeyOf = function (c) {
      if (!c.valid || c.normStatus === '—') return 'none';
      if (c.normFl === 0) return 'ok';
      return c.normFl < 0 ? 'low' : 'high';
    };
    var walkEvalMatch = function (c, sel) {
      if (!Array.isArray(sel)) return true;
      if (!c.valid) return sel.indexOf('invalid') >= 0;
      var rumBad = c.hasRum && c.rumVerdict !== 'В норме';
      var scoreBad = c.hasScore && c.scoreVerdict !== 'В норме';
      if (!rumBad && !scoreBad && !c.varied) return sel.indexOf('ok') >= 0;
      return Boolean((rumBad && sel.indexOf('rum_bad') >= 0) ||
        (scoreBad && sel.indexOf('score_bad') >= 0) ||
        (c.varied && sel.indexOf('varied') >= 0));
    };
    var manureEvalMatch = function (c, sel) {
      if (!Array.isArray(sel)) return true;
      if (!c.valid) return sel.indexOf('invalid') >= 0;
      var sieveBad = Boolean(c.fl && (c.fl[0] !== 0 || c.fl[1] !== 0 || c.fl[2] !== 0));
      var starchBad = Boolean(c.starchHigh);
      if (!sieveBad && !starchBad) return sel.indexOf('ok') >= 0;
      return Boolean((sieveBad && sel.indexOf('sieve_bad') >= 0) || (starchBad && sel.indexOf('starch_bad') >= 0));
    };

    var uniqGroupsFor = function (recsList) {
      var arr = st.groups.slice();
      recsList.forEach(function (r) { if (r.data && r.data.group && arr.indexOf(r.data.group) < 0) arr.push(r.data.group); });
      return arr;
    };

    var sGroups = uniqGroupsFor(allSessions);
    var sTmrObj = {};
    st.groups.forEach(function (g) { sTmrObj[g] = true; });
    allSessions.forEach(function (r) {
      var d = r.data || {};
      if ((d.kind || 'TMR') === 'TMR' && d.group) sTmrObj[d.group] = true;
    });
    var sForageCrop = {}, sForageList = [];
    allSessions.forEach(function (r) {
      var d = r.data || {};
      if ((d.kind || 'TMR') !== 'TMR' && d.group && !sTmrObj[d.group]) {
        if (!sForageCrop[d.group]) {
          sForageCrop[d.group] = d.kind || 'Корм';
          sForageList.push(d.group);
        }
      }
    });
    var sAll = tab === 'session' ? allSessions.map(function (r) { return { rec: r, calc: T.sessionCalc(r.data, st) }; }) : [];
    var wGroups = uniqGroupsFor(allWalks);
    var mGroups = uniqGroupsFor(allManures);
    var iGroups = uniqGroupsFor(allIntakes);
    var iAll = tab === 'intake' ? T.intakeAll(allIntakes.map(function (r) { return r.data; }), st).map(function (c, idx) {
      return { id: allIntakes[idx].id, calc: c };
    }) : [];
    var dmFeeds = st.feeds.map(function (f) { return f.name; });
    var dmFeedCrops = {};
    st.feeds.forEach(function (f) { if (f && f.name) dmFeedCrops[f.name] = f.crop || 'Другой корм'; });
    allDms.forEach(function (r) {
      var nm = r.data && r.data.feed;
      if (nm && dmFeeds.indexOf(nm) < 0) dmFeeds.push(nm);
      if (nm && !dmFeedCrops[nm]) dmFeedCrops[nm] = (r.data && r.data.crop) || 'Другой корм';
    });

    var pruneArr = function (arr, validList) {
      if (!Array.isArray(arr)) return null;
      var kept = arr.filter(function (v) { return validList.indexOf(v) >= 0; });
      return (kept.length === validList.length && sameSet(kept, validList)) ? null : kept;
    };
    jFlt.session.groups = pruneArr(jFlt.session.groups, sGroups);
    jFlt.session.kind = pruneArr(jFlt.session.kind, sKindKeys);
    jFlt.dm.feeds = pruneArr(jFlt.dm.feeds, dmFeeds);
    jFlt.intake.groups = pruneArr(jFlt.intake.groups, iGroups);
    jFlt.walk.groups = pruneArr(jFlt.walk.groups, wGroups);
    jFlt.manure.groups = pruneArr(jFlt.manure.groups, mGroups);

    var computeTabData = function () {
      var cf = jFlt[tab];
      var chips = [], hasF = false, countTxt = '', total = 0, filt = [];
      var dateLbl = dateFilterLabel(cf);
      if (dateLbl) {
        hasF = true;
        chips.push({ tab: tab, key: 'date', label: 'Дата: ' + dateLbl });
      }
      if (tab === 'session') {
        total = sAll.length;
        if (Array.isArray(cf.groups)) {
          hasF = true;
          chips.push({ tab: 'session', key: 'group', label: 'Группа: ' + formatGroupPickLabel(cf.groups, sGroups, st, sForageCrop) });
        }
        if (Array.isArray(cf.kind)) { hasF = true; chips.push({ tab: 'session', key: 'kind', label: 'Вид: ' + statusListLabel(cf.kind, SESS_KIND_OPTS) }); }
        if (Array.isArray(cf.unif)) { hasF = true; chips.push({ tab: 'session', key: 'unif', label: 'CV: ' + statusListLabel(cf.unif, SESS_UNIF_OPTS) }); }
        if (Array.isArray(cf.verdict)) { hasF = true; chips.push({ tab: 'session', key: 'verdict', label: 'Оценка: ' + statusListLabel(cf.verdict, SESS_EVAL_OPTS) }); }
        filt = sAll.filter(function (x) {
          var d = x.rec.data || {}, c = x.calc;
          if (!matchDateFilter(d.date, cf, today)) return false;
          if (Array.isArray(cf.groups) && cf.groups.indexOf(d.group || '') < 0) return false;
          if (Array.isArray(cf.kind) && cf.kind.indexOf(d.kind || 'TMR') < 0) return false;
          if (Array.isArray(cf.unif) && cf.unif.indexOf(sessionUnifKeyOf(c)) < 0) return false;
          if (Array.isArray(cf.verdict) && !sessionEvalMatch(c, cf.verdict)) return false;
          return true;
        });
        var sShown = filt.slice(0, histLimit);
        countTxt = 'Просевов: ' + sShown.length + ' из ' + filt.length + (filt.length !== total ? ' (всего ' + total + ')' : '');
        return { total: total, filt: filt, shown: sShown, countTxt: countTxt, chips: chips, hasF: hasF, groups: sGroups };
      }
      if (tab === 'dm') {
        total = allDms.length;
        if (Array.isArray(cf.feeds)) {
          hasF = true;
          var fTxt = cf.feeds.length === 0 ? 'ничего' : (cf.feeds.length <= 2 ? cf.feeds.map(function (n) { return C.feedLabel(n, st); }).join(', ') : (cf.feeds.length + ' из ' + dmFeeds.length));
          chips.push({ tab: 'dm', key: 'feed', label: 'Корм: ' + fTxt });
        }
        if (Array.isArray(cf.kepler)) { hasF = true; chips.push({ tab: 'dm', key: 'kepler', label: 'В Kepler: ' + statusListLabel(cf.kepler, DM_KEP_OPTS) }); }
        if (Array.isArray(cf.norm)) { hasF = true; chips.push({ tab: 'dm', key: 'norm', label: 'Норма: ' + statusListLabel(cf.norm, DM_NORM_OPTS) }); }
        filt = allDms.filter(function (r) {
          if (!matchDateFilter(r.data.date, cf, today)) return false;
          if (Array.isArray(cf.feeds) && cf.feeds.indexOf(r.data.feed || '') < 0) return false;
          if (Array.isArray(cf.kepler) || Array.isArray(cf.norm)) {
            var c = T.dmCalc(r.data, st, S.findFeed(r.data.feed));
            if (Array.isArray(cf.kepler) && cf.kepler.indexOf(dmKepKeyOf(r, c)) < 0) return false;
            if (Array.isArray(cf.norm) && cf.norm.indexOf(dmNormKeyOf(c)) < 0) return false;
          }
          return true;
        });
        var dShown = filt.slice(0, histLimit);
        countTxt = 'Замеров СВ: ' + dShown.length + ' из ' + filt.length + (filt.length !== total ? ' (всего ' + total + ')' : '');
        return { total: total, filt: filt, shown: dShown, countTxt: countTxt, chips: chips, hasF: hasF, feeds: dmFeeds, feedCrops: dmFeedCrops };
      }
      if (tab === 'intake') {
        total = iAll.length;
        if (Array.isArray(cf.groups)) { hasF = true; chips.push({ tab: 'intake', key: 'group', label: 'Группа: ' + formatGroupPickLabel(cf.groups, iGroups, st) }); }
        if (Array.isArray(cf.dmi)) { hasF = true; chips.push({ tab: 'intake', key: 'dmi', label: 'СВ/гол: ' + statusListLabel(cf.dmi, INT_DMI_OPTS) }); }
        if (Array.isArray(cf.mixer)) { hasF = true; chips.push({ tab: 'intake', key: 'mixer', label: 'Миксер: ' + statusListLabel(cf.mixer, INT_MIX_OPTS) }); }
        if (Array.isArray(cf.verdict)) { hasF = true; chips.push({ tab: 'intake', key: 'verdict', label: 'Остатки: ' + statusListLabel(cf.verdict, INT_VERD_OPTS) }); }
        filt = iAll.filter(function (x) {
          var c = x.calc, row = c.row || {};
          if (!matchDateFilter(row.date, cf, today)) return false;
          if (Array.isArray(cf.groups) && cf.groups.indexOf(row.group || '') < 0) return false;
          if (Array.isArray(cf.dmi) && cf.dmi.indexOf(dmiKeyOf(c)) < 0) return false;
          if (Array.isArray(cf.mixer) && cf.mixer.indexOf(mixerKeyOf(c)) < 0) return false;
          if (Array.isArray(cf.verdict) && cf.verdict.indexOf(verdictKeyOf(c)) < 0) return false;
          return true;
        });
        var iShown = filt.slice(0, histLimit);
        countTxt = 'Записей потребления: ' + iShown.length + ' из ' + filt.length + (filt.length !== total ? ' (всего ' + total + ')' : '');
        return { total: total, filt: filt, shown: iShown, countTxt: countTxt, chips: chips, hasF: hasF, groups: iGroups };
      }
      if (tab === 'walk') {
        total = allWalks.length;
        if (Array.isArray(cf.groups)) { hasF = true; chips.push({ tab: 'walk', key: 'group', label: 'Группа: ' + formatGroupPickLabel(cf.groups, wGroups, st) }); }
        if (Array.isArray(cf.eval)) { hasF = true; chips.push({ tab: 'walk', key: 'eval', label: 'Оценка: ' + statusListLabel(cf.eval, WALK_EVAL_OPTS) }); }
        filt = allWalks.filter(function (r) {
          if (!matchDateFilter(r.data.date, cf, today)) return false;
          if (Array.isArray(cf.groups) && cf.groups.indexOf(r.data.group || '') < 0) return false;
          if (Array.isArray(cf.eval) && !walkEvalMatch(T.walkCalc(r.data, st), cf.eval)) return false;
          return true;
        });
        var wShown = filt.slice(0, histLimit);
        countTxt = 'Обходов групп: ' + wShown.length + ' из ' + filt.length + (filt.length !== total ? ' (всего ' + total + ')' : '');
        return { total: total, filt: filt, shown: wShown, countTxt: countTxt, chips: chips, hasF: hasF, groups: wGroups };
      }
      total = allManures.length;
      if (Array.isArray(cf.groups)) { hasF = true; chips.push({ tab: 'manure', key: 'group', label: 'Группа: ' + formatGroupPickLabel(cf.groups, mGroups, st) }); }
      if (Array.isArray(cf.eval)) { hasF = true; chips.push({ tab: 'manure', key: 'eval', label: 'Оценка: ' + statusListLabel(cf.eval, MANURE_EVAL_OPTS) }); }
      filt = allManures.filter(function (r) {
        if (!matchDateFilter(r.data.date, cf, today)) return false;
        if (Array.isArray(cf.groups) && cf.groups.indexOf(r.data.group || '') < 0) return false;
        if (Array.isArray(cf.eval) && !manureEvalMatch(T.manureCalc(r.data, st), cf.eval)) return false;
        return true;
      });
      var mShown = filt.slice(0, histLimit);
      countTxt = 'Промывок навоза: ' + mShown.length + ' из ' + filt.length + (filt.length !== total ? ' (всего ' + total + ')' : '');
      return { total: total, filt: filt, shown: mShown, countTxt: countTxt, chips: chips, hasF: hasF, groups: mGroups };
    };

    var buildTheadHtml = function () {
      var cf = jFlt[tab];
      if (tab === 'session') {
        return C.sessionTableHeadHtml(st, {
          date: thFilterBtnHtml('session', 'date', 'Дата', cf.datePreset !== 'all', dateFilterLabel(cf), true),
          group: thFilterBtnHtml('session', 'group', 'Группа / корм', Array.isArray(cf.groups), Array.isArray(cf.groups) ? (cf.groups.length + '/' + sGroups.length) : '', true),
          kind: thFilterBtnHtml('session', 'kind', 'Вид', Array.isArray(cf.kind), Array.isArray(cf.kind) ? String(cf.kind.length) : '', true),
          unif: thFilterBtnHtml('session', 'unif', 'CV, %', Array.isArray(cf.unif), Array.isArray(cf.unif) ? String(cf.unif.length) : '', false),
          verdict: thFilterBtnHtml('session', 'verdict', 'Оценка', Array.isArray(cf.verdict), Array.isArray(cf.verdict) ? String(cf.verdict.length) : '', true)
        });
      }
      if (tab === 'dm') {
        return C.dmTableHeadHtml(st, false, {
          date: thFilterBtnHtml('dm', 'date', 'Дата', cf.datePreset !== 'all', dateFilterLabel(cf), true),
          feed: thFilterBtnHtml('dm', 'feed', 'Корм / группа', Array.isArray(cf.feeds), Array.isArray(cf.feeds) ? (cf.feeds.length + '/' + dmFeeds.length) : '', true),
          kepler: thFilterBtnHtml('dm', 'kepler', 'В Kepler', Array.isArray(cf.kepler), Array.isArray(cf.kepler) ? String(cf.kepler.length) : '', true),
          norm: thFilterBtnHtml('dm', 'norm', 'Норма Penn State', Array.isArray(cf.norm), Array.isArray(cf.norm) ? String(cf.norm.length) : '', true)
        });
      }
      if (tab === 'intake') {
        return C.intakeTableHeadHtml({
          date: thFilterBtnHtml('intake', 'date', 'Дата', cf.datePreset !== 'all', dateFilterLabel(cf), true),
          group: thFilterBtnHtml('intake', 'group', 'Группа', Array.isArray(cf.groups), Array.isArray(cf.groups) ? (cf.groups.length + '/' + iGroups.length) : '', true),
          dmi: thFilterBtnHtml('intake', 'dmi', 'СВ/гол, кг', Array.isArray(cf.dmi), Array.isArray(cf.dmi) ? String(cf.dmi.length) : '', false),
          mixer: thFilterBtnHtml('intake', 'mixer', 'Миксер, %', Array.isArray(cf.mixer), Array.isArray(cf.mixer) ? String(cf.mixer.length) : '', false),
          verdict: thFilterBtnHtml('intake', 'verdict', 'Остатки', Array.isArray(cf.verdict), Array.isArray(cf.verdict) ? String(cf.verdict.length) : '', true)
        });
      }
      if (tab === 'walk') {
        return C.walkTableHeadHtml(st, {
          date: thFilterBtnHtml('walk', 'date', 'Дата', cf.datePreset !== 'all', dateFilterLabel(cf), true),
          group: thFilterBtnHtml('walk', 'group', 'Группа', Array.isArray(cf.groups), Array.isArray(cf.groups) ? (cf.groups.length + '/' + wGroups.length) : '', true),
          eval: thFilterBtnHtml('walk', 'eval', 'Оценка', Array.isArray(cf.eval), Array.isArray(cf.eval) ? String(cf.eval.length) : '', true)
        });
      }
      return C.manureTableHeadHtml(st, {
        date: thFilterBtnHtml('manure', 'date', 'Дата', cf.datePreset !== 'all', dateFilterLabel(cf), true),
        group: thFilterBtnHtml('manure', 'group', 'Группа', Array.isArray(cf.groups), Array.isArray(cf.groups) ? (cf.groups.length + '/' + mGroups.length) : '', true),
        eval: thFilterBtnHtml('manure', 'eval', 'Оценка', Array.isArray(cf.eval), Array.isArray(cf.eval) ? String(cf.eval.length) : '', true)
      });
    };

    var chipsHtmlFor = function (d) {
      if (!d.chips.length) return '';
      return d.chips.map(function (ch) {
        return '<button type="button" class="link-pill is-on" data-clrchip="' + esc(ch.tab + ':' + ch.key) + '" title="Убрать фильтр">' +
          esc(ch.label) + ' ×</button>';
      }).join('');
    };

    var rowsHtmlFor = function (d) {
      if (!d.shown.length) {
        var emptyMap = {
          session: ['Просевов пока нет', 'Первый просев появится здесь.'],
          dm: ['Замеров СВ пока нет', 'Внесите первый замер — он появится в журнале.'],
          intake: ['Записей пока нет', 'Внесите раздачу и остатки за сутки.'],
          walk: ['Обходов пока нет', 'Внесите подсчёт жвачки и балл навоза (1–5) по группе.'],
          manure: ['Промывок пока нет', 'Внесите первую промывку навоза группы.']
        };
        var em = emptyMap[tab];
        return '<tr><td colspan="12" style="text-align:center;padding:18px 10px;white-space:normal"><div class="empty" style="padding:4px 0"><b>' +
          (d.total ? 'Ничего не найдено' : em[0]) + '</b>' +
          (d.total ? 'Под текущие фильтры строки не подошли.' : em[1]) +
          (d.hasF ? '<div class="actions" style="justify-content:center;margin-top:10px"><button class="btn btn-sm" type="button" data-hreset="1">Сбросить фильтры</button></div>' : '') +
          '</div></td></tr>';
      }
      if (tab === 'session') return d.shown.map(function (it) { return C.sessionTableRowHtml(it.rec, st, it.calc); }).join('');
      if (tab === 'dm') return d.shown.map(function (r) { return C.dmTableRowHtml(r, st, 'data-jedit', 'dm:' + r.id, false); }).join('');
      if (tab === 'intake') return d.shown.map(function (it) { return C.intakeTableRowHtml(it, st, 'data-jedit', 'intake:' + it.id); }).join('');
      if (tab === 'walk') return d.shown.map(function (r) { return C.walkTableRowHtml(r, st, 'data-jedit', 'walk:' + r.id); }).join('');
      return d.shown.map(function (r) { return C.manureTableRowHtml(r, st, 'data-jedit', 'manure:' + r.id); }).join('');
    };

    var moreBtnHtmlFor = function (d) {
      if (d.filt.length <= d.shown.length) return '';
      return '<button class="btn btn-block" type="button" id="h-more" style="margin-top:10px">Показать ещё (+50, осталось ' + (d.filt.length - d.shown.length) + ')</button>';
    };

    var d0 = computeTabData();
    var titleMap = {
      session: 'Просевы кормов',
      dm: 'Замеры СВ',
      intake: 'Потребление за сутки',
      walk: 'Обходы групп',
      manure: 'Промывки навоза'
    };
    var bodyHtml = '<div class="card" id="h-body-card"><div class="card-head"><h2>' + titleMap[tab] + '</h2>' +
      '<div class="actions" id="h-head-acts">' + (d0.hasF ? '<button class="btn btn-sm" type="button" data-hreset="1">Сбросить фильтры</button>' : '') + '</div></div>' +
      '<div class="col-flt-chips" id="h-flt-chips"' + (d0.chips.length ? '' : ' hidden') + '>' + chipsHtmlFor(d0) + '</div>' +
      '<div class="tbl-wrap"><table id="h-tbl"><thead id="h-thead">' + buildTheadHtml() + '</thead><tbody id="h-tbody">' + rowsHtmlFor(d0) + '</tbody></table></div>' +
      '<div id="h-more-wrap">' + moreBtnHtmlFor(d0) + '</div></div>';

    vEl.innerHTML = '<div class="fade-in"><div class="page-head"><div><h1>Журнал</h1><p id="h-count">' + esc(d0.countTxt) + '</p></div>' +
      '<div class="actions"><a class="btn only-phone" href="#/summary">Сводка</a><a class="btn only-phone" href="#/diag">Диагностика</a><a class="btn btn-primary" href="' + curTab[2] + '">' + curTab[3] + '</a></div></div>' +
      tabBar + bodyHtml + '</div>';

    var tblWrap = $('.tbl-wrap', vEl);
    var ignoreTblScroll = false;
    var refreshJournalRows = function () {
      ignoreTblScroll = true;
      setTimeout(function () { ignoreTblScroll = false; }, 100);
      var d = computeTabData();
      if ($('#h-count')) $('#h-count').textContent = d.countTxt;
      var chipsBox = $('#h-flt-chips');
      if (chipsBox) {
        chipsBox.innerHTML = chipsHtmlFor(d);
        chipsBox.hidden = !d.chips.length;
      }
      var actsBox = $('#h-head-acts');
      if (actsBox) {
        actsBox.innerHTML = d.hasF ? '<button class="btn btn-sm" type="button" data-hreset="1">Сбросить фильтры</button>' : '';
      }
      if ($('#h-tbody')) $('#h-tbody').innerHTML = rowsHtmlFor(d);
      var cf2 = jFlt[tab];
      var updateBtnState = function (col, active, badgeTxt) {
        var b = $('[data-hflt="' + tab + ':' + col + '"]', vEl);
        if (!b) return;
        b.classList.toggle('is-filtered', Boolean(active));
        var cntEl = $('.th-flt-cnt', b);
        if (active && badgeTxt) {
          if (!cntEl) {
            cntEl = document.createElement('span');
            cntEl.className = 'th-flt-cnt';
            b.insertBefore(cntEl, b.lastElementChild);
          }
          cntEl.textContent = badgeTxt;
        } else if (cntEl) {
          cntEl.remove();
        }
      };
      updateBtnState('date', cf2.datePreset !== 'all', dateFilterLabel(cf2));
      if (tab === 'session') {
        updateBtnState('group', Array.isArray(cf2.groups), Array.isArray(cf2.groups) ? (cf2.groups.length + '/' + sGroups.length) : '');
        updateBtnState('kind', Array.isArray(cf2.kind), Array.isArray(cf2.kind) ? String(cf2.kind.length) : '');
        updateBtnState('unif', Array.isArray(cf2.unif), Array.isArray(cf2.unif) ? String(cf2.unif.length) : '');
        updateBtnState('verdict', Array.isArray(cf2.verdict), Array.isArray(cf2.verdict) ? String(cf2.verdict.length) : '');
      } else if (tab === 'dm') {
        updateBtnState('feed', Array.isArray(cf2.feeds), Array.isArray(cf2.feeds) ? (cf2.feeds.length + '/' + dmFeeds.length) : '');
        updateBtnState('kepler', Array.isArray(cf2.kepler), Array.isArray(cf2.kepler) ? String(cf2.kepler.length) : '');
        updateBtnState('norm', Array.isArray(cf2.norm), Array.isArray(cf2.norm) ? String(cf2.norm.length) : '');
      } else if (tab === 'intake') {
        updateBtnState('group', Array.isArray(cf2.groups), Array.isArray(cf2.groups) ? (cf2.groups.length + '/' + iGroups.length) : '');
        updateBtnState('dmi', Array.isArray(cf2.dmi), Array.isArray(cf2.dmi) ? String(cf2.dmi.length) : '');
        updateBtnState('mixer', Array.isArray(cf2.mixer), Array.isArray(cf2.mixer) ? String(cf2.mixer.length) : '');
        updateBtnState('verdict', Array.isArray(cf2.verdict), Array.isArray(cf2.verdict) ? String(cf2.verdict.length) : '');
      } else if (tab === 'walk') {
        updateBtnState('group', Array.isArray(cf2.groups), Array.isArray(cf2.groups) ? (cf2.groups.length + '/' + wGroups.length) : '');
        updateBtnState('eval', Array.isArray(cf2.eval), Array.isArray(cf2.eval) ? String(cf2.eval.length) : '');
      } else if (tab === 'manure') {
        updateBtnState('group', Array.isArray(cf2.groups), Array.isArray(cf2.groups) ? (cf2.groups.length + '/' + mGroups.length) : '');
        updateBtnState('eval', Array.isArray(cf2.eval), Array.isArray(cf2.eval) ? String(cf2.eval.length) : '');
      }
      if ($('#h-more-wrap')) $('#h-more-wrap').innerHTML = moreBtnHtmlFor(d);
      if (popEl && !popEl.hidden && popAnchor && document.body.contains(popAnchor)) positionPopover(popAnchor);
    };

    var resetSingleFilter = function (fTab, fCol) {
      var cf = jFlt[fTab];
      if (!cf) return;
      if (fCol === 'date') { cf.datePreset = 'all'; cf.dateFrom = ''; cf.dateTo = ''; }
      else if (fCol === 'group') cf.groups = null;
      else if (fCol === 'feed') cf.feeds = null;
      else if (Object.prototype.hasOwnProperty.call(cf, fCol)) cf[fCol] = null;
    };

    var resetAllTabFilters = function () {
      var cf = jFlt[tab];
      cf.datePreset = 'all'; cf.dateFrom = ''; cf.dateTo = '';
      if (tab === 'session') { cf.groups = null; cf.kind = null; cf.unif = null; cf.verdict = null; }
      else if (tab === 'dm') { cf.feeds = null; cf.kepler = null; cf.norm = null; }
      else if (tab === 'intake') { cf.groups = null; cf.dmi = null; cf.mixer = null; cf.verdict = null; }
      else { cf.groups = null; cf.eval = null; }
      histLimit = 50;
      closeColPop();
      refreshJournalRows();
    };

    var renderPopoverBody = function (fTab, fCol) {
      if (!popEl) return;
      var cf = jFlt[fTab];
      var html = '';

      if (fCol === 'date') {
        var dPresets = [['all', 'Все даты'], ['today', 'Сегодня'], ['yesterday', 'Вчера'], ['7', '7 дн.'], ['14', '14 дн.'], ['30', '30 дн.']];
        var bounds = dateBoundsFor(cf, today);
        html = '<div class="col-flt-head"><b>Фильтр: Дата</b><button type="button" class="link-pill" id="cf-clr-one">Сбросить</button></div>' +
          '<div class="home-grp-tools">' + dPresets.map(function (dp) {
            return '<button type="button" class="link-pill' + (cf.datePreset === dp[0] ? ' is-on' : '') + '" data-cfdp="' + dp[0] + '">' + dp[1] + '</button>';
          }).join('') + '</div>' +
          '<div class="col-flt-dates"><label class="field"><span>С даты</span><input type="date" id="cf-dfrom" value="' + esc(cf.datePreset === 'custom' ? cf.dateFrom : bounds[0]) + '"></label>' +
          '<label class="field"><span>По дату</span><input type="date" id="cf-dto" value="' + esc(cf.datePreset === 'custom' ? cf.dateTo : bounds[1]) + '"></label></div>' +
          '<div class="col-flt-foot"><span class="small muted">' + esc(dateFilterLabel(cf) || 'весь период') + '</span><button type="button" class="btn btn-sm btn-primary" id="cf-done">Готово</button></div>';
        popEl.innerHTML = html;
        $$('[data-cfdp]', popEl).forEach(function (b) {
          b.onclick = function () {
            cf.datePreset = b.dataset.cfdp;
            cf.dateFrom = '';
            cf.dateTo = '';
            histLimit = 50;
            refreshJournalRows();
            renderPopoverBody(fTab, fCol);
          };
        });
        var onCustomDate = function () {
          var df = ($('#cf-dfrom', popEl) && $('#cf-dfrom', popEl).value) || '';
          var dt = ($('#cf-dto', popEl) && $('#cf-dto', popEl).value) || '';
          if (df && dt && df > dt) dt = df;
          cf.dateFrom = df;
          cf.dateTo = dt;
          cf.datePreset = (df || dt) ? 'custom' : 'all';
          histLimit = 50;
          refreshJournalRows();
          renderPopoverBody(fTab, fCol);
        };
        if ($('#cf-dfrom', popEl)) $('#cf-dfrom', popEl).onchange = onCustomDate;
        if ($('#cf-dto', popEl)) $('#cf-dto', popEl).onchange = onCustomDate;
      } else if (fCol === 'group') {
        var isSessGrp = fTab === 'session';
        var gAll = isSessGrp ? sGroups : (fTab === 'intake' ? iGroups : (fTab === 'walk' ? wGroups : mGroups));
        var typePills = T.GROUP_TYPES.map(function (gt) {
          var sub = gAll.filter(function (g) { return (!isSessGrp || !sForageCrop[g]) && T.groupTypeFor(g, st) === gt[0]; });
          if (!sub.length) return '';
          var on = Array.isArray(cf.groups) && sameSet(cf.groups, sub);
          return '<button type="button" class="link-pill' + (on ? ' is-on' : '') + '" data-cfgt="' + gt[0] + '">' + esc(gt[1]) + ' (' + sub.length + ')</button>';
        }).join('');
        var foragePill = (isSessGrp && sForageList.length)
          ? '<button type="button" class="link-pill' + (Array.isArray(cf.groups) && sameSet(cf.groups, sForageList) ? ' is-on' : '') + '" data-cfgt="__forage">Корма (' + sForageList.length + ')</button>'
          : '';
        html = '<div class="col-flt-head"><b>Фильтр: ' + (isSessGrp ? 'Группа / корм' : 'Группа') + '</b><span class="small muted">' + (Array.isArray(cf.groups) ? (cf.groups.length + '/' + gAll.length) : 'все') + '</span></div>' +
          '<div class="home-grp-tools">' +
          '<button type="button" class="link-pill' + (!Array.isArray(cf.groups) ? ' is-on' : '') + '" data-cfgt="__all">Все (' + gAll.length + ')</button>' +
          '<button type="button" class="link-pill" data-cfgt="__none">Снять все</button>' + typePills + foragePill + '</div>' +
          (gAll.length > 8 ? '<input type="text" class="inline-search" id="cf-q" placeholder="' + (isSessGrp ? 'Поиск группы или корма…' : 'Поиск группы…') + '" autocomplete="off" style="margin:6px 0 4px">' : '') +
          '<div class="home-grp-list col-flt-list">' + (gAll.length ? gAll.map(function (g) {
            var chk = !Array.isArray(cf.groups) || cf.groups.indexOf(g) >= 0;
            var isForage = isSessGrp && Boolean(sForageCrop[g]);
            var disp = isForage ? C.feedLabel(g, st) : g;
            var gLbl = isForage ? sForageCrop[g] : (T.GROUP_TYPE_LABEL[T.groupTypeFor(g, st)] || 'Дойные');
            return '<label class="home-grp-item" data-cflbl="' + esc((disp + ' ' + gLbl).toLowerCase()) + '"><input type="checkbox" data-cfval="' + esc(g) + '"' + (chk ? ' checked' : '') + '>' +
              '<span class="home-grp-name">' + esc(disp) + '</span><span class="muted small">' + esc(gLbl) + '</span></label>';
          }).join('') : '<p class="small muted" style="margin:6px 0">Групп пока нет</p>') + '</div>' +
          '<div class="col-flt-foot"><button type="button" class="link-pill" id="cf-clr-one">Показать все</button><button type="button" class="btn btn-sm btn-primary" id="cf-done">Готово</button></div>';
        popEl.innerHTML = html;
        $$('[data-cfgt]', popEl).forEach(function (b) {
          b.onclick = function () {
            var gt = b.dataset.cfgt;
            cf.groups = gt === '__all' ? null
              : (gt === '__none' ? []
                : (gt === '__forage' ? sForageList.slice()
                  : gAll.filter(function (g) { return (!isSessGrp || !sForageCrop[g]) && T.groupTypeFor(g, st) === gt; })));
            histLimit = 50;
            refreshJournalRows();
            renderPopoverBody(fTab, fCol);
          };
        });
        $$('[data-cfval]', popEl).forEach(function (cb) {
          cb.onchange = function () {
            cf.groups = toggleInSet(cf.groups, gAll, cb.dataset.cfval, cb.checked);
            histLimit = 50;
            refreshJournalRows();
            renderPopoverBody(fTab, fCol);
          };
        });
      } else if (fCol === 'feed') {
        var cropsSeen = [];
        dmFeeds.forEach(function (nm) {
          var cr = dmFeedCrops[nm] || 'Другой корм';
          if (cropsSeen.indexOf(cr) < 0) cropsSeen.push(cr);
        });
        html = '<div class="col-flt-head"><b>Фильтр: Корм / группа</b><span class="small muted">' + (Array.isArray(cf.feeds) ? (cf.feeds.length + '/' + dmFeeds.length) : 'все') + '</span></div>' +
          '<div class="home-grp-tools">' +
          '<button type="button" class="link-pill' + (!Array.isArray(cf.feeds) ? ' is-on' : '') + '" data-cfcrop="__all">Все (' + dmFeeds.length + ')</button>' +
          '<button type="button" class="link-pill" data-cfcrop="__none">Снять все</button>' +
          cropsSeen.map(function (cr) {
            var sub = dmFeeds.filter(function (nm) { return (dmFeedCrops[nm] || 'Другой корм') === cr; });
            var on = Array.isArray(cf.feeds) && sameSet(cf.feeds, sub);
            return '<button type="button" class="link-pill' + (on ? ' is-on' : '') + '" data-cfcrop="' + esc(cr) + '">' + esc(cr) + ' (' + sub.length + ')</button>';
          }).join('') + '</div>' +
          (dmFeeds.length > 8 ? '<input type="text" class="inline-search" id="cf-q" placeholder="Поиск корма…" autocomplete="off" style="margin:6px 0 4px">' : '') +
          '<div class="home-grp-list col-flt-list">' + (dmFeeds.length ? dmFeeds.map(function (nm) {
            var chk = !Array.isArray(cf.feeds) || cf.feeds.indexOf(nm) >= 0;
            var disp = C.feedLabel(nm, st);
            return '<label class="home-grp-item" data-cflbl="' + esc((disp + ' ' + (dmFeedCrops[nm] || '')).toLowerCase()) + '"><input type="checkbox" data-cfval="' + esc(nm) + '"' + (chk ? ' checked' : '') + '>' +
              '<span class="home-grp-name">' + esc(disp) + '</span><span class="muted small">' + esc(dmFeedCrops[nm] || '') + '</span></label>';
          }).join('') : '<p class="small muted" style="margin:6px 0">Кормов пока нет</p>') + '</div>' +
          '<div class="col-flt-foot"><button type="button" class="link-pill" id="cf-clr-one">Показать все</button><button type="button" class="btn btn-sm btn-primary" id="cf-done">Готово</button></div>';
        popEl.innerHTML = html;
        $$('[data-cfcrop]', popEl).forEach(function (b) {
          b.onclick = function () {
            var cr = b.dataset.cfcrop;
            cf.feeds = cr === '__all' ? null : (cr === '__none' ? [] : dmFeeds.filter(function (nm) { return (dmFeedCrops[nm] || 'Другой корм') === cr; }));
            histLimit = 50;
            refreshJournalRows();
            renderPopoverBody(fTab, fCol);
          };
        });
        $$('[data-cfval]', popEl).forEach(function (cb) {
          cb.onchange = function () {
            cf.feeds = toggleInSet(cf.feeds, dmFeeds, cb.dataset.cfval, cb.checked);
            histLimit = 50;
            refreshJournalRows();
            renderPopoverBody(fTab, fCol);
          };
        });
      } else {
        var optMeta = {
          'session:kind': ['Вид корма', 'kind', SESS_KIND_OPTS],
          'session:unif': ['Однородность (CV)', 'unif', SESS_UNIF_OPTS],
          'session:verdict': ['Оценка просева', 'verdict', SESS_EVAL_OPTS],
          'intake:dmi': ['СВ/гол, кг', 'dmi', INT_DMI_OPTS],
          'intake:mixer': ['Загрузка миксера', 'mixer', INT_MIX_OPTS],
          'intake:verdict': ['Статус остатков', 'verdict', INT_VERD_OPTS],
          'dm:kepler': ['Статус в Kepler', 'kepler', DM_KEP_OPTS],
          'dm:norm': ['Норма Penn State', 'norm', DM_NORM_OPTS],
          'walk:eval': ['Оценка обхода', 'eval', WALK_EVAL_OPTS],
          'manure:eval': ['Оценка навоза', 'eval', MANURE_EVAL_OPTS]
        }[fTab + ':' + fCol];
        if (!optMeta) return;
        var title = optMeta[0], fieldKey = optMeta[1], opts = optMeta[2];
        var allKeys = opts.map(function (o) { return o.key; });
        var curSel = cf[fieldKey];
        html = '<div class="col-flt-head"><b>Фильтр: ' + esc(title) + '</b><span class="small muted">' + (Array.isArray(curSel) ? (curSel.length + '/' + allKeys.length) : 'все') + '</span></div>' +
          '<div class="home-grp-tools">' +
          '<button type="button" class="link-pill' + (!Array.isArray(curSel) ? ' is-on' : '') + '" data-cfsall="1">Выбрать все</button>' +
          '<button type="button" class="link-pill" data-cfsall="0">Снять все</button></div>' +
          '<div class="home-grp-list col-flt-list">' + opts.map(function (o) {
            var chk = !Array.isArray(curSel) || curSel.indexOf(o.key) >= 0;
            return '<label class="home-grp-item"><input type="checkbox" data-cfval="' + esc(o.key) + '"' + (chk ? ' checked' : '') + '>' +
              (o.cls ? '<span class="home-grp-dot ' + o.cls + '"></span>' : '<span class="home-grp-dot"></span>') +
              '<span class="home-grp-name">' + esc(o.label) + '</span></label>';
          }).join('') + '</div>' +
          '<div class="col-flt-foot"><button type="button" class="link-pill" id="cf-clr-one">Показать все</button><button type="button" class="btn btn-sm btn-primary" id="cf-done">Готово</button></div>';
        popEl.innerHTML = html;
        $$('[data-cfsall]', popEl).forEach(function (b) {
          b.onclick = function () {
            cf[fieldKey] = b.dataset.cfsall === '1' ? null : [];
            histLimit = 50;
            refreshJournalRows();
            renderPopoverBody(fTab, fCol);
          };
        });
        $$('[data-cfval]', popEl).forEach(function (cb) {
          cb.onchange = function () {
            cf[fieldKey] = toggleInSet(cf[fieldKey], allKeys, cb.dataset.cfval, cb.checked);
            histLimit = 50;
            refreshJournalRows();
            renderPopoverBody(fTab, fCol);
          };
        });
      }

      if ($('#cf-q', popEl)) {
        $('#cf-q', popEl).oninput = function (e) {
          var q = e.target.value.trim().toLowerCase();
          $$('.home-grp-item[data-cflbl]', popEl).forEach(function (lbl) {
            lbl.hidden = Boolean(q && (lbl.dataset.cflbl || '').indexOf(q) < 0);
          });
        };
      }
      if ($('#cf-clr-one', popEl)) {
        $('#cf-clr-one', popEl).onclick = function () {
          resetSingleFilter(fTab, fCol);
          histLimit = 50;
          refreshJournalRows();
          renderPopoverBody(fTab, fCol);
        };
      }
      if ($('#cf-done', popEl)) {
        $('#cf-done', popEl).onclick = closeColPop;
      }
      if (popAnchor) positionPopover(popAnchor);
    };

    var openColPop = function (btn) {
      var full = btn.dataset.hflt || '';
      var parts = full.split(':');
      var fTab = parts[0], fCol = parts[1];
      if (!fTab || !fCol) return;
      if (popEl && !popEl.hidden && popKey === full) {
        closeColPop();
        return;
      }
      closeColPop();
      if (!popEl) {
        popEl = document.createElement('div');
        popEl.id = 'col-flt-pop';
        popEl.className = 'col-flt-pop';
        popEl.hidden = true;
        popEl.setAttribute('role', 'dialog');
        document.body.appendChild(popEl);
      }
      popKey = full;
      popAnchor = btn;
      btn.setAttribute('aria-expanded', 'true');
      popEl.hidden = false;
      renderPopoverBody(fTab, fCol);

      popDocClick = function (e) {
        if (!popEl || popEl.hidden) return;
        if (popEl.contains(e.target) || (popAnchor && popAnchor.contains(e.target))) return;
        closeColPop();
      };
      popDocKey = function (e) {
        if (e.key === 'Escape') closeColPop();
      };
      popWinResize = function () {
        if (popAnchor && document.body.contains(popAnchor)) positionPopover(popAnchor);
        else closeColPop();
      };
      setTimeout(function () {
        document.addEventListener('click', popDocClick, true);
        document.addEventListener('keydown', popDocKey, true);
        root.addEventListener('resize', popWinResize);
      }, 0);
    };

    if (tblWrap) {
      tblWrap.addEventListener('scroll', function () {
        if (!ignoreTblScroll) closeColPop();
      });
    }

    $$('[data-htab]', vEl).forEach(function (b) {
      b.onclick = function () {
        closeColPop();
        jFlt.tab = b.dataset.htab;
        histLimit = 50;
        if (root.history && root.history.replaceState) root.history.replaceState(null, '', '#/history/' + jFlt.tab);
        viewHistory();
      };
    });

    vEl.onclick = function (e) {
      var fltBtn = e.target.closest('[data-hflt]');
      if (fltBtn) {
        e.stopPropagation();
        openColPop(fltBtn);
        return;
      }
      var chipBtn = e.target.closest('[data-clrchip]');
      if (chipBtn) {
        var cp = chipBtn.dataset.clrchip.split(':');
        resetSingleFilter(cp[0], cp[1]);
        histLimit = 50;
        refreshJournalRows();
        return;
      }
      if (e.target.closest('[data-hreset]')) {
        resetAllTabFilters();
        return;
      }
      if (e.target.closest('#h-more')) {
        histLimit += 50;
        refreshJournalRows();
        return;
      }
      var ed = e.target.closest('[data-jedit]');
      if (ed) {
        var p = ed.dataset.jedit.split(':');
        C.pendingEdit = { kind: p[0], id: p.slice(1).join(':') };
        location.hash = '#/' + p[0];
      }
    };
  }

  function groupPicture(group, st) {
    var g = T.groupInsights(group, S.allData(), st), ch = g.chain, today = todayIso();
    var isStale = function (date) {
      if (!date) return false;
      return Math.round((new Date(today + 'T12:00:00') - new Date(date + 'T12:00:00')) / 86400000) > 14;
    };
    var tile = function (title, href, main, sub, level, date) {
      var stale = isStale(date);
      return '<a class="tile ' + (level || '') + (stale ? ' is-stale' : '') + '" href="' + href + '"><span class="tile-t">' + title + '</span><b>' + main + '</b><span class="tile-s">' + sub + '</span>' +
        '<span class="tile-d">' + (date ? esc(T.ruDate(date)) + (stale ? '<span class="tile-stale"> · &gt; 2\u00A0нед.</span>' : '') : 'нет данных') + '</span></a>';
    };
    var lvl = function (text) { var c2 = cls(text); return c2 === 'good' ? 'good' : c2 === 'warn' ? 'warn' : c2 === 'bad' ? 'bad' : ''; };
    var recOf = function (data) { var r = S.list('session').filter(function (x) { return x.data === data; })[0]; return r ? '#/s/' + esc(encodeURIComponent(r.id)) : '#/history'; };
    var h = '<div class="chain">';
    h += ch.feed ? tile('Корм на столе', recOf(ch.feed.s), esc(nbsp(ch.feed.c.struct)), 'однородность: ' + esc(ch.feed.c.unif.toLowerCase()) + (T.isNum(ch.feed.c.worst) ? ', CV\u00A0' + T.fix(ch.feed.c.worst, 1) + '\u00A0%' : ''),
      lvl(ch.feed.c.unif) === 'bad' ? 'bad' : lvl(ch.feed.c.struct) || lvl(ch.feed.c.unif), ch.feed.s.date)
      : tile('Корм на столе', '#/new', 'Не просеивали', 'нажмите, чтобы внести просев', '', '');
    h += ch.refs ? tile('Остатки', recOf(ch.refs.s), esc(ch.refs.c.sort.split(':')[0]), ch.refs.c.delta ? '19\u00A0мм ' + T.signed(ch.refs.c.delta[0], 1) + '\u00A0п.п., поддон ' + T.signed(ch.refs.c.delta[3], 1) + '\u00A0п.п.' : '', lvl(ch.refs.c.sort), ch.refs.s.date)
      : tile('Остатки', '#/new', 'Не просеивали', 'проба остатков покажет сортировку', '', '');
    var iDev = ch.intake ? (T.isNum(ch.intake.effDev) ? ch.intake.effDev : ch.intake.dev) : null;
    var iDevLbl = ch.intake && ch.intake.prevCnt >= 2 ? ' к пред. 7\u00A0дн.' : ' к среднему';
    var iEstLbl = ch.intake && T.intakeDataQuality(ch.intake.row).isEstimated ? ' · оценочно' : '';
    h += ch.intake ? tile('Потребление', '#/intake', T.fix(ch.intake.dmi, 1) + '\u00A0кг СВ', 'на голову; остаток ' + T.fix(ch.intake.refpct, 1) + '\u00A0%' + (T.isNum(iDev) ? ', ' + T.signed(iDev, 1) + '\u00A0%' + iDevLbl : '') + iEstLbl,
      T.isNum(iDev) && iDev < -5 ? 'warn' : lvl(ch.intake.verdict), ch.intake.row.date)
      : tile('Потребление', '#/intake', 'Не вносили', 'роздано, остатки и поголовье', '', '');
    var walkHref = '#/walk/' + encodeURIComponent(group);
    if (ch.walk) {
      var wc = ch.walk.c, wMainParts = [], wSubParts = [];
      if (wc.hasRum) { wMainParts.push('жвачка ' + T.fix(wc.rumPct, 0) + '\u00A0%'); wSubParts.push(wc.chewing + '/' + wc.rumTotal + '\u00A0гол.'); }
      if (wc.hasScore) { wMainParts.push('навоз ' + T.fix(wc.scoreAvg, 2) + '\u00A0б.'); wSubParts.push('1–2 б. ' + T.fix(wc.loosePct, 0) + '\u00A0%'); }
      h += tile('Обход группы', walkHref, esc(wMainParts.join(' · ')), esc(wSubParts.join(' · ')), wc.level, ch.walk.row.date);
    } else {
      h += tile('Обход группы', walkHref, 'Не проводили', 'жвачка и балл навоза (1–5)', '', '');
    }
    h += ch.manure ? tile('Промывка навоза', '#/manure', esc(ch.manure.c.verdict), 'верхнее ' + T.fix(ch.manure.c.p[0], 1) + '\u00A0%, нижнее ' + T.fix(ch.manure.c.p[2], 1) + '\u00A0%' + (T.isNum(ch.manure.row.starch) ? ', крахмал ' + T.fmt(ch.manure.row.starch, 1) + '\u00A0%' : ''),
      ch.manure.c.starchHigh ? 'bad' : lvl(ch.manure.c.verdict), ch.manure.row.date)
      : tile('Промывка навоза', '#/manure', 'Не промывали', 'нажмите, чтобы внести промывку', '', '');
    h += '</div>';
    h += '<div class="card"><h2>Выводы <small>сопоставление фактов; причины — возможные</small></h2><div class="insights">' + g.items.map(function (it) {
      return '<div class="insight ' + it.level + '"><h3>' + esc(it.title) + '</h3><p>' + esc(nbsp(it.text)) + '</p>' + (it.basis ? '<p class="basis">Основание: ' + esc(nbsp(it.basis)) + '</p>' : '') + '</div>';
    }).join('') + '</div></div>';
    if (g.compare) {
      var a1 = g.compare.prev, b1 = g.compare.last, names = ['Навоз: верхнее сито, %', 'Навоз: среднее сито, %', 'Навоз: нижнее сито, %'];
      var row = function (name, x, y, d, goodWhenDown) {
        var diff = T.isNum(x) && T.isNum(y) ? y - x : null, c3 = diff === null || Math.abs(diff) < 0.05 ? '' : ((diff < 0) === goodWhenDown ? 'good' : 'bad');
        return '<tr><td>' + name + '</td><td>' + T.fix(x, d) + '</td><td>' + T.fix(y, d) + '</td><td class="' + (goodWhenDown === null ? '' : c3) + '">' + T.signed(diff, d) + '</td></tr>';
      };
      h += '<div class="card"><h2>Было → стало <small>две последние промывки</small></h2><div class="tbl-wrap"><table><thead><tr><th></th><th>' + esc(T.ruDate(a1.date)) + '</th><th>' + esc(T.ruDate(b1.date)) + '</th><th>Изменение</th></tr></thead><tbody>' +
        row(names[0], a1.p[0], b1.p[0], 1, true) + row(names[1], a1.p[1], b1.p[1], 1, true) + row(names[2], a1.p[2], b1.p[2], 1, false) +
        (T.isNum(a1.starch) || T.isNum(b1.starch) ? row('Крахмал в навозе, %', a1.starch, b1.starch, 1, true) : '') +
        (a1.feed || b1.feed ? row('Корм: крупнее 4 мм, %', a1.feed && a1.feed.pef, b1.feed && b1.feed.pef, 1, null) + row('Корм: худший CV, %', a1.feed && a1.feed.worst, b1.feed && b1.feed.worst, 2, true) : '') +
        '</tbody></table></div><p class="small muted" style="margin:10px 0 0">Корм берётся из просева за ' + st.m.lagDays + '\u00A0дн. до промывки: навоз отражает то, что коровы ели накануне.</p></div>';
    }
    return h;
  }

  function setTrendGroup(g) { trendGroup = g; }

  function viewTrends() {
    var st = S.settings(), all = S.sessions().filter(function (r) { return (r.data.kind || 'TMR') === 'TMR' && T.sessionCalc(r.data, st).n > 0; }), vEl = C.getView();
    var groups = [];
    all.forEach(function (r) { if (r.data.group && groups.indexOf(r.data.group) < 0) groups.push(r.data.group); });
    S.list('intake').concat(S.list('walk')).concat(S.list('manure')).forEach(function (r) { if (r.data.group && groups.indexOf(r.data.group) < 0) groups.push(r.data.group); });
    if (!trendGroup || groups.indexOf(trendGroup) < 0) trendGroup = (S.state.lastGroup && groups.indexOf(S.state.lastGroup) >= 0 ? S.state.lastGroup : groups[0]) || '';
    var gIdx = groups.indexOf(trendGroup);
    var head = '<div class="page-head"><div><h1>' + esc(trendGroup || 'Группы') + '</h1><p>' +
      (trendGroup ? esc(C.groupTypeBadge(trendGroup, st, 'intake')) : 'Общая картина: корм на столе, остатки, потребление, обход и навоз.') + '</p></div>' +
      (groups.length ? '<div class="step-group" style="min-width:220px">' +
        '<button type="button" class="step-btn" id="t-prev" title="Предыдущая группа" aria-label="Предыдущая группа"' + (gIdx <= 0 ? ' disabled' : '') + '>‹</button>' +
        '<select id="t-group" aria-label="Группа стада">' + options(groups, trendGroup, '— группа —') + '</select>' +
        '<button type="button" class="step-btn" id="t-next" title="Следующая группа" aria-label="Следующая группа"' + (gIdx < 0 || gIdx >= groups.length - 1 ? ' disabled' : '') + '>›</button>' +
        '</div>' : '') + '</div>';
    if (!groups.length) {
      vEl.innerHTML = '<div class="fade-in">' + head + '<div class="empty card"><b>Данных пока нет</b>Картина по группе появится после первых просевов.</div></div>';
      return;
    }
    var ss = all.filter(function (r) { return r.data.group === trendGroup; }).reverse().slice(-30);
    var cs = ss.map(function (r) { return T.sessionCalc(r.data, st); }).filter(function (c) { return c.n; });
    var labels = ss.map(function (r) { return shortDate(r.data.date); });
    var ia = T.intakeAll(S.list('intake').map(function (r) { return r.data; }), st).filter(function (c) { return c.row.group === trendGroup && T.isNum(c.dmi); })
      .sort(function (a, b) { return a.row.date.localeCompare(b.row.date); }).slice(-30);
    var wl = S.walks().filter(function (r) { return r.data.group === trendGroup; }).reverse().map(function (r) { return { row: r.data, c: T.walkCalc(r.data, st) }; }).filter(function (x) { return x.c.valid; }).slice(-30);
    var ml = S.manures().filter(function (r) { return r.data.group === trendGroup; }).reverse().map(function (r) { return { row: r.data, c: T.manureCalc(r.data, st) }; }).filter(function (x) { return x.c.valid; }).slice(-30);
    var wRumVals = wl.map(function (x) { return x.c.hasRum ? x.c.rumPct : null; });
    var wScoreVals = wl.map(function (x) { return x.c.hasScore ? x.c.scoreAvg : null; });
    var hasRumSeries = wRumVals.some(T.isNum), hasScoreSeries = wScoreVals.some(T.isNum);

    var encG = encodeURIComponent(trendGroup);
    var jumpBtns = '<button type="button" class="link-pill" data-jump-sec="grp-sec-chain">Цепочка</button>' +
      (cs.length ? '<button type="button" class="link-pill" data-jump-sec="grp-sec-sift">Просевы (' + cs.length + ')</button>' : '') +
      (ia.length ? '<button type="button" class="link-pill" data-jump-sec="grp-sec-intake">Потребление (' + ia.length + ')</button>' : '') +
      ((hasRumSeries || hasScoreSeries) ? '<button type="button" class="link-pill" data-jump-sec="grp-sec-walk">Обход (' + wl.length + ')</button>' : '') +
      (ml.length ? '<button type="button" class="link-pill" data-jump-sec="grp-sec-manure">Навоз (' + ml.length + ')</button>' : '');
    var quickLinks = '<a class="link-pill" style="text-decoration:none" href="#/new/TMR/' + encG + '">＋ Просев</a>' +
      '<a class="link-pill" style="text-decoration:none" href="#/walk/' + encG + '">＋ Обход</a>' +
      '<a class="link-pill" style="text-decoration:none" href="#/manure">＋ Навоз</a>';

    var html = '<div class="fade-in">' + head +
      '<div class="jump-bar"><div class="jump-pills">' + jumpBtns + '</div><div class="jump-pills">' + quickLinks + '</div></div>' +
      '<div id="grp-sec-chain">' + groupPicture(trendGroup, st) + '</div>';
    if (cs.length) {
      html += '<h2 id="grp-sec-sift" style="margin:18px 0 10px">Корм: динамика</h2>';
      var last = cs[cs.length - 1], good = cs.filter(function (c) { return c.unif === 'Однородно'; }).length, rated = cs.filter(function (c) { return !/Мало/.test(c.unif); }).length;
      html += '<div class="kpis"><div class="kpi"><span>Просевов TMR</span><b>' + cs.length + '</b><small>на графиках</small></div>' +
        '<div class="kpi"><span>Однородных</span><b>' + (rated ? Math.round(good / rated * 100) + '\u00A0%' : '—') + '</b><small>' + (rated ? good + ' из ' + rated + ' оценённых' : 'мало проб в замесах') + '</small></div>' +
        '<div class="kpi"><span>Последний CV</span><b class="t-' + cvClass(last.worst, st) + '">' + (T.isNum(last.worst) ? T.fix(last.worst, 1) + '\u00A0%' : '—') + '</b><small>худший из двух сит</small></div>' +
        '<div class="kpi"><span>Крупнее 4\u00A0мм</span><b>' + T.fix(last.pef, 1) + '\u00A0%</b><small>последний замес</small></div></div><div class="grid cols-2" style="margin-top:14px">';
      var cvCol = function (v) { return v <= st.p.cvTarget ? Ch.C.good : v <= st.p.cvLimit ? Ch.C.corn : Ch.C.rust; };
      html += '<div class="card">' + Ch.bars({
        compact: true,
        title: 'Однородность: худший CV замеса, %', unit: '%', labels: labels,
        series: [{ name: 'CV (8 мм или 4 мм + поддон)', color: Ch.C.green, colorFn: cvCol, vals: cs.map(function (c) { return c.worst; }) }],
        lines: [{ name: 'цель ' + T.fmt(st.p.cvTarget, 1), val: st.p.cvTarget, color: Ch.C.good }, { name: 'допустимо ' + T.fmt(st.p.cvLimit, 1), val: st.p.cvLimit, color: Ch.C.rust }]
      }) + '</div>';
      html += '<div class="card">' + Ch.stack({
        compact: true,
        title: 'Структура: распределение по ситам, %', unit: '%', labels: labels,
        parts: T.SIEVES.map(function (n, i) { return { name: n, color: Ch.C.sieve[i], vals: cs.map(function (c) { return c.mean[i]; }) }; })
      }) + '</div>';
      var gProf = T.tmrProfileFor(trendGroup, st);
      html += '<div class="card">' + Ch.line({
        compact: true,
        title: 'Доля частиц крупнее 4 мм, %', unit: '%', labels: labels, bands: [{ from: gProf.pef[0], to: gProf.pef[1] }],
        series: [{ name: 'крупнее 4 мм', color: Ch.C.green, vals: cs.map(function (c) { return c.pef; }) }]
      }) + '</div>';
      if (cs.some(function (c) { return c.pendf !== null; })) {
        html += '<div class="card">' + Ch.line({
          compact: true,
          title: 'peNDF, % СВ', unit: '% СВ', labels: labels, bands: [{ from: gProf.peNdf[0], to: gProf.peNdf[1] }],
          series: [{ name: 'peNDF', color: Ch.C.blue, vals: cs.map(function (c) { return c.pendf; }) }]
        }) + '</div>';
      }
      html += '</div>';
    }
    if (ia.length) {
      var il = ia.map(function (c) { return shortDate(c.row.date); });
      var gRef = T.intakeRefNormFor(T.groupTypeFor(trendGroup, st), st);
      html += '<h2 id="grp-sec-intake" style="margin:18px 0 10px">Потребление</h2><div class="grid cols-2"><div class="card">' + Ch.line({
        compact: true,
        title: 'Сухое вещество на голову, кг в сутки', unit: 'кг', labels: il,
        series: [{ name: 'за сутки', color: Ch.C.green, vals: ia.map(function (c) { return c.dmi; }) }, { name: 'среднее за 7 дней', color: Ch.C.corn, dash: true, vals: ia.map(function (c) { return c.avg7; }) }]
      }) + '</div>' +
        '<div class="card">' + Ch.bars({
          compact: true,
          title: 'Остатки корма, % от раздачи', unit: '%', labels: il, bands: [{ from: gRef[0], to: gRef[1] }],
          series: [{ name: 'остаток', color: Ch.C.green, colorFn: function (v) { return v < gRef[0] || v > gRef[1] ? Ch.C.corn : Ch.C.good; }, vals: ia.map(function (c) { return c.refpct; }) }]
        }) + '</div>';
      var hasMilkChart = ia.some(function (c) { return T.isNum(c.milk); });
      var hasFeChart = ia.some(function (c) { return T.isNum(c.fe); });
      if (hasMilkChart || hasFeChart) {
        var mSeries = [];
        if (hasMilkChart) mSeries.push({ name: 'надой, кг/гол', color: Ch.C.blue, vals: ia.map(function (c) { return c.milk; }) });
        if (hasFeChart) mSeries.push({ name: 'FE (×10)', color: Ch.C.green, vals: ia.map(function (c) { return T.isNum(c.fe) ? Math.round(c.fe * 100) / 10 : null; }) });
        html += '<div class="card">' + Ch.line({
          compact: true,
          title: 'Надой (кг/гол) и конверсия корма (FE × 10)', unit: '', labels: il,
          series: mSeries
        }) + '</div>';
      }
      html += '</div>';
    }
    if (wl.length) {
      var wlab = wl.map(function (x) { return shortDate(x.row.date); });
      if (hasRumSeries || hasScoreSeries) {
        var gWalk = T.walkNormsFor(T.groupTypeFor(trendGroup, st), st);
        html += '<h2 id="grp-sec-walk" style="margin:18px 0 10px">Обход группы: динамика</h2><div class="grid cols-2">';
        if (hasRumSeries) {
          html += '<div class="card">' + Ch.line({
            compact: true,
            title: 'Жвачка в стойлах, % лежащих коров', unit: '%', labels: wlab,
            min: 0, max: 100,
            bands: [{ from: gWalk.rumTarget, to: 100 }],
            lines: [{ name: 'мин. ' + T.fmt(gWalk.rumMin, 0) + ' %', val: gWalk.rumMin, color: Ch.C.rust }],
            series: [{ name: 'жуют', color: Ch.C.green, vals: wRumVals }]
          }) + '</div>';
        }
        if (hasScoreSeries) {
          var lastSc = wl.filter(function (x) { return x.c.hasScore; }).pop();
          var sNorm = lastSc ? lastSc.c.scoreNorm : gWalk.scoreNorm;
          html += '<div class="card">' + Ch.line({
            compact: true,
            title: 'Консистенция навоза, средний балл (1–5)', unit: 'б.', labels: wlab,
            min: 1, max: 5,
            bands: [{ from: sNorm[0], to: sNorm[1] }],
            series: [{ name: 'балл 1–5', color: Ch.C.corn, vals: wScoreVals }]
          }) + '</div>';
        }
        html += '</div>';
      }
    }
    if (ml.length) {
      var mlab = ml.map(function (x) { return shortDate(x.row.date); }), mcol = [Ch.C.rust, Ch.C.corn, Ch.C.good];
      html += '<h2 id="grp-sec-manure" style="margin:18px 0 10px">Навоз: динамика</h2><div class="grid cols-2"><div class="card">' + Ch.stack({
        compact: true,
        title: 'Остаток на ситах при промывке, %', unit: '%', labels: mlab,
        parts: [0, 1, 2].map(function (i) { return { name: (['верхнее ', 'среднее ', 'нижнее '][i]) + (st.m.sieves[i] || ''), color: mcol[i], vals: ml.map(function (x) { return x.c.p[i]; }) }; })
      }) + '</div>';
      if (ml.some(function (x) { return T.isNum(x.row.starch); })) {
        html += '<div class="card">' + Ch.bars({
          compact: true,
          title: 'Крахмал в навозе, %', unit: '%', labels: mlab,
          series: [{ name: 'крахмал', color: Ch.C.corn, colorFn: function (v) { return v > st.m.starchMax ? Ch.C.rust : Ch.C.good; }, vals: ml.map(function (x) { return x.row.starch; }) }],
          lines: [{ name: 'ориентир ' + T.fmt(st.m.starchMax, 1), val: st.m.starchMax, color: Ch.C.rust }]
        }) + '</div>';
      }
      html += '</div>';
    }
    vEl.innerHTML = html + '</div>';
    U.bindChartTips(vEl);
    var switchTrendGroup = function (nextG) {
      if (!nextG) return;
      trendGroup = nextG;
      S.state.lastGroup = trendGroup;
      S.LS.set('tmr.lastGroup', trendGroup);
      viewTrends();
    };
    $('#t-group').onchange = function (e) { switchTrendGroup(e.target.value); };
    if ($('#t-prev')) $('#t-prev').onclick = function () { if (gIdx > 0) switchTrendGroup(groups[gIdx - 1]); };
    if ($('#t-next')) $('#t-next').onclick = function () { if (gIdx >= 0 && gIdx < groups.length - 1) switchTrendGroup(groups[gIdx + 1]); };
    $$('[data-jump-sec]', vEl).forEach(function (jb) {
      jb.onclick = function () {
        var el = $('#' + jb.dataset.jumpSec);
        if (el && el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth' });
      };
    });
  }

  function viewSummary() {
    var st = S.settings(), vEl = C.getView();
    var inPeriod = function (d) { return (!period.from || d >= period.from) && (!period.to || d <= period.to); };
    var allSessions = S.sessions().filter(function (r) { return (r.data.kind || 'TMR') === 'TMR'; });
    var rawSs = allSessions.filter(function (r) { return inPeriod(r.data.date || ''); })
      .map(function (r) { return { s: r.data, c: T.sessionCalc(r.data, st) }; }).filter(function (x) { return x.c.n; });
    var forageAll = S.sessions().filter(function (r) { return (r.data.kind || 'TMR') !== 'TMR'; });
    var forageSs = forageAll.filter(function (r) { return inPeriod(r.data.date || ''); })
      .map(function (r) { return { s: r.data, c: T.sessionCalc(r.data, st) }; }).filter(function (x) { return x.c.n; });
    var rawIa = T.intakeAll(S.list('intake').map(function (r) { return r.data; }), st).filter(function (c) { return inPeriod(c.row.date); });
    var rawWa = S.walks().filter(function (r) { return inPeriod(r.data.date || ''); })
      .map(function (r) { return { row: r.data, c: T.walkCalc(r.data, st) }; }).filter(function (x) { return x.c.valid; });
    var rawMa = S.manures().filter(function (r) { return inPeriod(r.data.date || ''); })
      .map(function (r) { return { row: r.data, c: T.manureCalc(r.data, st) }; }).filter(function (x) { return x.c.valid; });
    var rawDma = S.dms().filter(function (r) { return inPeriod(r.data.date || ''); })
      .map(function (r) { return { row: r.data, c: T.dmCalc(r.data, st, S.findFeed(r.data.feed)) }; }).filter(function (x) { return x.c.valid; });

    var sumGroupsAll = st.groups.slice();
    var pushSumGrp = function (g) { if (g && sumGroupsAll.indexOf(g) < 0) sumGroupsAll.push(g); };
    rawSs.forEach(function (x) { pushSumGrp(x.s.group); });
    rawIa.forEach(function (c) { pushSumGrp(c.row.group); });
    rawWa.forEach(function (x) { pushSumGrp(x.row.group); });
    rawMa.forEach(function (x) { pushSumGrp(x.row.group); });
    rawDma.forEach(function (x) { if (x.c.crop === 'Готовый TMR') pushSumGrp(x.c.group); });
    if (Array.isArray(period.groups)) {
      period.groups = period.groups.filter(function (g) { return sumGroupsAll.indexOf(g) >= 0; });
      if (period.groups.length === sumGroupsAll.length && C.sameSet(period.groups, sumGroupsAll)) period.groups = null;
    }
    var inGrp = function (g) { return !Array.isArray(period.groups) || period.groups.indexOf(g || '') >= 0; };
    var ss = rawSs.filter(function (x) { return inGrp(x.s.group); });
    var ia = rawIa.filter(function (c) { return inGrp(c.row.group); });
    var wa = rawWa.filter(function (x) { return inGrp(x.row.group); });
    var ma = rawMa.filter(function (x) { return inGrp(x.row.group); });
    var dma = rawDma.filter(function (x) { return x.c.crop === 'Готовый TMR' ? inGrp(x.c.group) : true; });
    var avg = function (a) { var v = a.filter(T.isNum); return v.length ? T.mean(v) : null; };
    var pct = function (n, d) { return d ? Math.round(n / d * 100) + '\u00A0%' : ''; };

    var intakeMixerSplit = function (row) {
      return String(row && row.mixer || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean);
    };

    var mode = /^(group|mixer|oper)$/.test(sumMode) ? sumMode : 'group';
    var modes = [
      ['group', 'По группам', 'Группа'],
      ['mixer', 'По миксерам', 'Миксер'],
      ['oper', 'По операторам', 'Оператор']
    ];
    var curMode = modes.filter(function (m) { return m[0] === mode; })[0];
    var keys = [];
    if (mode === 'group') {
      st.groups.forEach(function (g) {
        if (ss.some(function (x) { return x.s.group === g; })) keys.push(g);
      });
      ss.forEach(function (x) { if (x.s.group && keys.indexOf(x.s.group) < 0) keys.push(x.s.group); });
    } else if (mode === 'mixer') {
      var hasMixerIntake = function (m) { return ia.some(function (c) { return c.mixerFill && intakeMixerSplit(c.row).indexOf(m) >= 0; }); };
      (st.mixers || []).forEach(function (m) {
        if (ss.some(function (x) { return x.s.mixer === m; }) || hasMixerIntake(m)) keys.push(m);
      });
      ss.forEach(function (x) { if (x.s.mixer && keys.indexOf(x.s.mixer) < 0) keys.push(x.s.mixer); });
      ia.forEach(function (c) {
        if (!c.mixerFill) return;
        intakeMixerSplit(c.row).forEach(function (m) { if (keys.indexOf(m) < 0) keys.push(m); });
      });
    } else {
      ss.forEach(function (x) { var k = x.s.oper; if (k && keys.indexOf(k) < 0) keys.push(k); });
    }

    var siftCard = '';
    if (ss.length || (mode === 'mixer' && ia.some(function (c) { return c.mixerFill; }))) {
      var modeSeg = '<div class="seg" id="sum-mode">' + modes.map(function (m) {
        var on = m[0] === mode;
        return '<button type="button" data-smode="' + m[0] + '"' + (on ? ' class="is-on"' : '') + ' aria-pressed="' + (on ? 'true' : 'false') + '">' + m[1] + '</button>';
      }).join('') + '</div>';
      var tblHtml = '';
      if (keys.length) {
        var bodyRows = keys.map(function (k) {
          var rows = ss.filter(function (x) { return x.s[mode] === k; }), rated = rows.filter(function (x) { return x.c.n >= st.p.nMin; });
          var label = mode === 'group' ? '<a href="#/group/' + encodeURIComponent(k) + '"><b>' + esc(k) + '</b></a>' : '<b>' + esc(k) + '</b>';
          var datesTxt = dateSpan(rows.map(function (x) { return x.s.date; }));
          var keyTitle = '';
          if (mode === 'group') {
            keyTitle = k + ' · ' + C.groupTypeBadge(k, st, 'sift');
          } else if (mode === 'mixer') {
            var spMx = T.mixerSpecFor(k, st);
            var spParts = [];
            if (spMx.volumeM3) spParts.push('объём ' + T.fmt(spMx.volumeM3, 1) + ' м³');
            if (spMx.maxKg) spParts.push('макс. ' + T.fmt(spMx.maxKg, 0) + ' кг');
            keyTitle = 'Вертикальный миксер ' + k + (spParts.length ? ' (' + spParts.join(', ') + ')' : '');
          } else {
            keyTitle = 'Оператор: ' + k + ' · просевов: ' + rows.length;
          }
          var cntTitle = 'Всего просевов TMR: ' + rows.length + ' · оценённых по CV (≥ ' + st.p.nMin + ' проб): ' + rated.length +
            (datesTxt ? ' · ' + datesTxt : '');
          var cv8Vals = rated.map(function (x) { return x.c.cv8; }), cv8Avg = avg(cv8Vals), cv8Rng = fmtRange(cv8Vals, 2, '%');
          var cv8Title = T.isNum(cv8Avg)
            ? ('Средний CV 8 мм: ' + T.fix(cv8Avg, 2) + ' % по ' + rated.length + ' замесам' + (cv8Rng ? ' (мин–макс ' + cv8Rng + ')' : '') +
               ' · цель ≤ ' + T.fmt(st.p.cvTarget, 1) + ' %, допустимо ≤ ' + T.fmt(st.p.cvLimit, 1) + ' %')
            : ('Нет замесов с числом проб ≥ ' + st.p.nMin + ' для оценки CV 8 мм');
          var cvBVals = rated.map(function (x) { return x.c.cvBot; }), cvBAvg = avg(cvBVals), cvBRng = fmtRange(cvBVals, 2, '%');
          var cvBTitle = T.isNum(cvBAvg)
            ? ('Средний CV (4 мм + поддон): ' + T.fix(cvBAvg, 2) + ' % по ' + rated.length + ' замесам' + (cvBRng ? ' (мин–макс ' + cvBRng + ')' : '') +
               ' · цель ≤ ' + T.fmt(st.p.cvTarget, 1) + ' %, допустимо ≤ ' + T.fmt(st.p.cvLimit, 1) + ' %')
            : ('Нет замесов с числом проб ≥ ' + st.p.nMin + ' для оценки CV (4 мм + поддон)');
          var unifOk = rated.filter(function (x) { return x.c.unif === 'Однородно'; }).length;
          var unifWarn = rated.filter(function (x) { return x.c.unif === 'Допустимо'; }).length;
          var unifBad = rated.filter(function (x) { return x.c.unif === 'Неоднородно'; }).length;
          var unifTitle = rated.length
            ? ('Однородных: ' + unifOk + ' из ' + rated.length + ' (' + pct(unifOk, rated.length) + ') · допустимо: ' + unifWarn + ', неоднородно: ' + unifBad)
            : ('Нет замесов с числом проб ≥ ' + st.p.nMin);
          var stOk = rows.filter(function (x) { return x.c.struct === 'В норме'; }).length;
          var stTitle = rows.length
            ? ('В норме по структуре: ' + stOk + ' из ' + rows.length + ' (' + pct(stOk, rows.length) + ')')
            : 'Просевов за период нет';
          var t = '<tr><td class="l" title="' + esc(keyTitle) + '">' + label + '</td>' +
            '<td title="' + esc(cntTitle) + '">' + rows.length + '</td>' +
            '<td class="' + cvClass(cv8Avg, st) + '" title="' + esc(cv8Title) + '">' + T.fix(cv8Avg, 2) + '</td>' +
            '<td class="' + cvClass(cvBAvg, st) + '" title="' + esc(cvBTitle) + '">' + T.fix(cvBAvg, 2) + '</td>' +
            '<td title="' + esc(unifTitle) + '">' + pct(unifOk, rated.length) + '</td>' +
            '<td title="' + esc(stTitle) + '">' + pct(stOk, rows.length) + '</td>';
          if (mode === 'group') {
            var gProf = T.tmrProfileFor(k, st);
            var pefVals = rows.map(function (x) { return x.c.pef; }), pefAvg = avg(pefVals), pefRng = fmtRange(pefVals, 1, '%');
            var pefTitle = T.isNum(pefAvg)
              ? ('Доля частиц > 4 мм: ср. ' + T.fix(pefAvg, 1) + ' %' + (pefRng ? ' (' + pefRng + ')' : '') +
                 ' · целевой коридор для группы: ' + T.fmt(gProf.pef[0], 0) + '–' + T.fmt(gProf.pef[1], 0) + ' %')
              : 'Данных по > 4 мм нет';
            var pnVals = rows.map(function (x) { return x.c.pendf; }).filter(T.isNum), pnAvg = avg(pnVals), pnRng = fmtRange(pnVals, 1, '%');
            var pnTitle = T.isNum(pnAvg)
              ? ('peNDF: ср. ' + T.fix(pnAvg, 1) + ' % СВ по ' + pnVals.length + ' замесам с NDF' + (pnRng ? ' (' + pnRng + ')' : '') +
                 ' · цель: ' + T.fmt(gProf.peNdf[0], 0) + '–' + T.fmt(gProf.peNdf[1], 0) + ' % СВ')
              : 'NDF в просевах этой группы не указывался';
            t += '<td title="' + esc(pefTitle) + '">' + T.fix(pefAvg, 1) + '</td><td title="' + esc(pnTitle) + '">' + T.fix(pnAvg, 1) + '</td>';
          } else if (mode === 'mixer') {
            var siftFills = rows.filter(function (x) { return x.c.mixerFill; }).map(function (x) {
              return { pct: x.c.mixerFill.fillPct, ok: x.c.mixerFill.status === 'ok' };
            });
            var keplerFills = [];
            ia.forEach(function (c) {
              if (c.mixerFill && intakeMixerSplit(c.row).indexOf(k) >= 0) {
                keplerFills.push({ pct: c.mixerFill.pct, ok: c.mixerFill.status === 'ok' });
              }
            });
            var fillSamples = siftFills.concat(keplerFills);
            var mixVals = rows.map(function (x) { return x.s.mixmin; }).filter(T.isNum), mixAvg = avg(mixVals), mixRng = fmtRange(mixVals, 1, 'мин');
            var loadVals = rows.map(function (x) { return x.s.loadkg; }).filter(T.isNum), loadAvg = avg(loadVals), loadRng = fmtRange(loadVals, 0, 'кг');
            var fPcts = fillSamples.map(function (f) { return f.pct; }), avgFill = avg(fPcts), fillRng = fmtRange(fPcts, 0, '%');
            var fillSt = T.isNum(avgFill) ? T.mixerFillStatus(avgFill, st) : null;
            var mixTitle = T.isNum(mixAvg)
              ? ('Время смешивания: ср. ' + T.fix(mixAvg, 1) + ' мин по ' + mixVals.length + ' замесам' + (mixRng ? ' (' + mixRng + ')' : ''))
              : 'Время смешивания не указано';
            var loadTitle = T.isNum(loadAvg)
              ? ('Масса замеса: ср. ' + T.fix(loadAvg, 0) + ' кг по ' + loadVals.length + ' замесам' + (loadRng ? ' (' + loadRng + ')' : ''))
              : 'Масса загрузки в просевах не указана';
            var fillTitle = T.isNum(avgFill)
              ? ('Средняя загрузка миксера: ' + T.fix(avgFill, 0) + ' % (' + fillSt.label + ', норма 40–85 %)' + (fillRng ? ' · диапазон ' + fillRng : '') +
                 ' · замеров: ' + fillSamples.length + ' (просевов: ' + siftFills.length + ', раздач Kepler: ' + keplerFills.length + ')')
              : 'Данных по % загрузки миксера нет';
            var okFillCnt = fillSamples.filter(function (f) { return f.ok; }).length;
            var fillOkTitle = fillSamples.length
              ? ('Загрузка в рабочей зоне (40–85 %): ' + okFillCnt + ' из ' + fillSamples.length + ' (' + pct(okFillCnt, fillSamples.length) + ')')
              : 'Оценённых по загрузке замесов нет';
            var fillCell = T.isNum(avgFill)
              ? ('<td class="' + (fillSt ? fillSt.level : '') + '" title="' + esc(fillTitle) + '">' + T.fix(avgFill, 0) + '</td>')
              : '<td title="' + esc(fillTitle) + '"></td>';
            t += '<td title="' + esc(mixTitle) + '">' + T.fix(mixAvg, 1) + '</td><td title="' + esc(loadTitle) + '">' + T.fix(loadAvg, 0) + '</td>' +
              fillCell + '<td title="' + esc(fillOkTitle) + '">' + pct(okFillCnt, fillSamples.length) + '</td>';
          } else {
            var opMixVals = rows.map(function (x) { return x.s.mixmin; }).filter(T.isNum), opMixAvg = avg(opMixVals), opMixRng = fmtRange(opMixVals, 1, 'мин');
            var opLoadVals = rows.map(function (x) { return x.s.loadkg; }).filter(T.isNum), opLoadAvg = avg(opLoadVals), opLoadRng = fmtRange(opLoadVals, 0, 'кг');
            var opFills = rows.filter(function (x) { return x.c.mixerFill; }).map(function (x) { return x.c.mixerFill.fillPct; });
            var opAvgFill = avg(opFills), opFillRng = fmtRange(opFills, 0, '%');
            var opSt = T.isNum(opAvgFill) ? T.mixerFillStatus(opAvgFill, st) : null;
            var opMixTitle = T.isNum(opMixAvg)
              ? ('Время смешивания: ср. ' + T.fix(opMixAvg, 1) + ' мин по ' + opMixVals.length + ' замесам' + (opMixRng ? ' (' + opMixRng + ')' : ''))
              : 'Время смешивания не указано';
            var opLoadTitle = T.isNum(opLoadAvg)
              ? ('Масса замеса: ср. ' + T.fix(opLoadAvg, 0) + ' кг по ' + opLoadVals.length + ' замесам' + (opLoadRng ? ' (' + opLoadRng + ')' : ''))
              : 'Масса загрузки в просевах не указана';
            var opFillTitle = T.isNum(opAvgFill)
              ? ('Средняя загрузка миксера: ' + T.fix(opAvgFill, 0) + ' % (' + opSt.label + ', норма 40–85 %)' + (opFillRng ? ' · диапазон ' + opFillRng : '') +
                 ' · замесов с миксером и массой: ' + opFills.length)
              : 'Данных по % загрузки миксера нет';
            t += '<td title="' + esc(opMixTitle) + '">' + T.fix(opMixAvg, 1) + '</td><td title="' + esc(opLoadTitle) + '">' + T.fix(opLoadAvg, 0) + '</td>' +
              '<td class="' + (opSt ? opSt.level : '') + '" title="' + esc(opFillTitle) + '">' + T.fix(opAvgFill, 0) + '</td>';
          }
          return t + '</tr>';
        }).join('');
        var thHead = '<tr>' +
          '<th title="' + esc(mode === 'group' ? 'Группа стада (переход к карточке группы)' : (mode === 'mixer' ? 'Миксер-смеситель' : 'Оператор смешивания')) + '">' + curMode[2] + '</th>' +
          '<th title="Число просевов TMR за период">Просевов</th>' +
          '<th title="Средний коэффициент вариации на сите 8 мм (цель ≤ ' + T.fmt(st.p.cvTarget, 1) + ' %, допустимо ≤ ' + T.fmt(st.p.cvLimit, 1) + ' %)">CV 8 мм</th>' +
          '<th title="Средний коэффициент вариации суммы 4 мм + поддон (цель ≤ ' + T.fmt(st.p.cvTarget, 1) + ' %, допустимо ≤ ' + T.fmt(st.p.cvLimit, 1) + ' %)">CV 4 мм + поддон</th>' +
          '<th title="Доля однородных замесов среди имеющих ≥ ' + st.p.nMin + ' проб">Однородных</th>' +
          '<th title="Доля замесов, где среднее по всем 4 ситам в пределах норм группы">В норме по структуре</th>' +
          (mode === 'group'
            ? '<th title="Средняя доля частиц крупнее 4 мм (сумма сит 19 + 8 + 4 мм)">&gt; 4 мм, %</th>' +
              '<th title="Физически эффективная клетчатка (peNDF = доля &gt; 4 мм × NDF рациона)">peNDF, % СВ</th>'
            : (mode === 'mixer'
              ? '<th title="Среднее время смешивания после загрузки последнего компонента">Смешивание, мин</th>' +
                '<th title="Средняя масса замеса в просевах TMR">Загрузка, кг</th>' +
                '<th title="Средний % загрузки вертикального миксера по просевам и раздачам Kepler (норма 40–85 %)">Загрузка, %</th>' +
                '<th title="Доля замесов с загрузкой в рабочей зоне 40–85 %">Загр. в норме</th>'
              : '<th title="Среднее время смешивания после загрузки последнего компонента">Смешивание, мин</th>' +
                '<th title="Средняя масса замеса в просевах TMR">Загрузка, кг</th>' +
                '<th title="Средний % загрузки вертикального миксера (норма 40–85 %)">Загрузка, %</th>')) +
          '</tr>';
        tblHtml = '<div class="tbl-wrap"><table><thead>' + thHead + '</thead><tbody>' + bodyRows + '</tbody></table></div>';
      } else {
        var emptyWhy = mode === 'group'
          ? 'Просевов TMR за этот период ещё нет.'
          : (mode === 'mixer'
            ? 'Миксеры за этот период не указаны — заполняйте «Миксер» в просеве или подтяните раздачи из Kepler в «Потреблении».'
            : 'Операторы за этот период не указаны — заполняйте поле «Оператор» в параметрах просева TMR, чтобы сравнивать смешивание по сменам.');
        tblHtml = '<div class="empty"><b>Данных пока нет</b>' + emptyWhy + '</div>';
      }
      siftCard = '<div class="card" id="sum-sec-sift"><div class="card-head"><h2>Просевы TMR</h2>' + modeSeg + '</div>' + tblHtml + '</div>';
    }

    var intakeTable = '';
    if (ia.length) {
      var iGroups = [];
      st.groups.forEach(function (g) { if (ia.some(function (c) { return c.row.group === g; })) iGroups.push(g); });
      ia.forEach(function (c) { if (c.row.group && iGroups.indexOf(c.row.group) < 0) iGroups.push(c.row.group); });
      var iBody = iGroups.map(function (g) {
        var rows = ia.filter(function (c) { return c.row.group === g; });
        var dmiRows = rows.filter(function (c) { return T.isNum(c.dmi); });
        var estRows = rows.filter(function (c) { return T.intakeDataQuality(c.row).isEstimated; }).length;
        var wGrp = T.weightedIntakeStats(rows);
        var refOk = dmiRows.filter(function (c) { return c.verdict === 'В норме'; }).length;
        var refLow = dmiRows.filter(function (c) { return c.verdict === 'Мало остатков'; }).length;
        var refHigh = dmiRows.filter(function (c) { return c.verdict === 'Много остатков'; }).length;
        var mfPcts = rows.filter(function (c) { return c.mixerFill; }).map(function (c) { return c.mixerFill.pct; });
        var mfAvg = avg(mfPcts);
        var mfSt = T.isNum(mfAvg) ? T.mixerFillStatus(mfAvg, st) : null;
        var gType = T.groupTypeFor(g, st), gRefN = T.intakeRefNormFor(gType, st);
        var iDates = dateSpan(rows.map(function (c) { return c.row.date; }));
        var grpTitle = g + ' · ' + C.groupTypeBadge(g, st, 'intake');
        var daysTitle = 'Суток в периоде: ' + rows.length + ' · с остатками (рассчитано СВ/гол): ' + dmiRows.length + (iDates ? ' · ' + iDates : '');
        var hVals = rows.map(function (c) { return c.row.heads; }), hAvg = avg(hVals), hRng = fmtRange(hVals, 0, 'гол.');
        var headsTitle = T.isNum(hAvg) ? ('Среднее поголовье: ' + T.fix(hAvg, 0) + ' гол.' + (hRng ? ' (' + hRng + ')' : '')) : 'Поголовье не указано';
        var fedVals = rows.map(function (c) { return c.row.fed; }), fedAvg = avg(fedVals), fedRng = fmtRange(fedVals, 0, 'кг');
        var fedPerHead = (T.isNum(fedAvg) && T.isNum(hAvg) && hAvg > 0) ? (fedAvg / hAvg) : null;
        var fedTitle = T.isNum(fedAvg)
          ? ('Среднесуточная раздача: ' + T.fix(fedAvg, 0) + ' кг' + (fedRng ? ' (' + fedRng + ')' : '') +
             (T.isNum(fedPerHead) ? ' · ~' + T.fmt(fedPerHead, 1) + ' кг корма/гол' : ''))
          : 'Раздача не указана';
        var dmiVals = dmiRows.map(function (c) { return c.dmi; }), dmiAvg = T.isNum(wGrp.dmiWeighted) ? wGrp.dmiWeighted : avg(dmiVals), dmiRng = fmtRange(dmiVals, 1, 'кг');
        var milkAvg = wGrp.milkWeighted;
        var feAvg = wGrp.feWeighted;
        var dmiTitle = T.isNum(dmiAvg)
          ? ('Средневзвешенное потребление СВ: ' + T.fix(dmiAvg, 1) + ' кг/гол (' + wGrp.rowsCount + ' сут., ' + T.fmt(wGrp.headDays, 0) + ' гол.-сут.)' + (dmiRng ? ' (' + dmiRng + ')' : '') +
             (T.isNum(milkAvg) ? (' · ср. надой ' + T.fmt(milkAvg, 1) + ' кг') : '') +
             (T.isNum(feAvg) ? (' · FE ' + T.fmt(feAvg, 2) + ' (' + wGrp.feRowsCount + ' дн.)') : '') +
             (estRows ? ' · оценочных записей: ' + estRows + ' из ' + rows.length : ''))
          : 'Остатки не внесены — потребление СВ не рассчитано';
        var refVals = dmiRows.map(function (c) { return c.refpct; }), refAvg = avg(refVals), refRng = fmtRange(refVals, 1, '%');
        var refTitle = T.isNum(refAvg)
          ? ('Средний остаток: ' + T.fix(refAvg, 1) + ' %' + (refRng ? ' (' + refRng + ')' : '') +
             ' · цель для «' + (T.GROUP_TYPE_LABEL[gType] || 'Дойные') + '»: ' + T.fmt(gRefN[0], 1) + '–' + T.fmt(gRefN[1], 1) + ' %')
          : 'Остатки не внесены';
        var refOkTitle = dmiRows.length
          ? ('Остатки в норме: ' + refOk + ' из ' + dmiRows.length + ' (' + pct(refOk, dmiRows.length) + ') · мало: ' + refLow + ', много: ' + refHigh)
          : 'Суток с внесёнными остатками нет';
        var mfRng = fmtRange(mfPcts, 0, '%');
        var mfTitle = T.isNum(mfAvg)
          ? ('Средняя загрузка вертикального миксера: ' + T.fix(mfAvg, 0) + ' % (' + mfSt.label + ', норма 40–85 %)' +
             (mfRng ? ' · диапазон ' + mfRng : '') + ' · суток с данными миксера: ' + mfPcts.length)
          : 'Данные по миксеру за этот период не указаны';
        return '<tr><td class="l" title="' + esc(grpTitle) + '"><a href="#/group/' + encodeURIComponent(g) + '"><b>' + esc(g) + '</b></a></td>' +
          '<td title="' + esc(daysTitle) + '">' + rows.length + '</td>' +
          '<td title="' + esc(headsTitle) + '">' + T.fix(hAvg, 0) + '</td>' +
          '<td title="' + esc(fedTitle) + '">' + T.fix(fedAvg, 0) + '</td>' +
          '<td title="' + esc(dmiTitle) + '"><b>' + T.fix(dmiAvg, 1) + '</b>' + (estRows ? ' <span class="t-warn" aria-hidden="true">≈</span>' : '') +
          (T.isNum(feAvg) ? (' <small class="muted">FE\u00A0' + T.fmt(feAvg, 2) + '</small>') : '') + '</td>' +
          '<td title="' + esc(refTitle) + '">' + T.fix(refAvg, 1) + '</td>' +
          '<td title="' + esc(refOkTitle) + '">' + pct(refOk, dmiRows.length) + '</td>' +
          '<td class="' + (mfSt ? mfSt.level : '') + '" title="' + esc(mfTitle) + '">' + T.fix(mfAvg, 0) + '</td></tr>';
      }).join('');
      intakeTable = '<div class="card" id="sum-sec-intake"><h2>Потребление за период</h2><div class="tbl-wrap"><table><thead><tr>' +
        '<th title="Группа стада и целевой коридор остатков">Группа</th>' +
        '<th title="Количество учтённых кормовых суток за период">Суток</th>' +
        '<th title="Среднее поголовье группы за период">Голов ср.</th>' +
        '<th title="Среднесуточная раздача корма группе">Роздано ср., кг</th>' +
        '<th title="Среднее потребление сухого вещества на голову (≈ — есть оценочные дни)">СВ/гол, кг</th>' +
        '<th title="Средняя доля утренних остатков от розданного корма">Остаток, %</th>' +
        '<th title="Доля суток, когда остатки попали в норму группы">Ост. в норме</th>' +
        '<th title="Средняя загрузка вертикального миксера (норма 40–85 %)">Миксер ср., %</th>' +
        '</tr></thead><tbody>' + iBody + '</tbody></table></div></div>';
    }

    var forageTable = '';
    if (forageSs.length) {
      var fKeys = [], fByKey = {};
      forageSs.forEach(function (x) {
        var obj = x.s.group || 'Без объекта', kd = x.s.kind || 'Корм';
        var k = obj + '|' + kd;
        if (!fByKey[k]) { fByKey[k] = { obj: obj, kind: kd, rows: [] }; fKeys.push(k); }
        fByKey[k].rows.push(x);
      });
      var fBody = fKeys.map(function (k) {
        var it = fByKey[k], rows = it.rows;
        var okCnt = rows.filter(function (x) { return x.c.struct === 'В норме'; }).length;
        var fNorm = (st.forage && st.forage[it.kind]) || [];
        var fDates = dateSpan(rows.map(function (x) { return x.s.date; }));
        var objTitle = C.feedLabel(it.obj, st) + ' · ' + it.kind + ' · просевов: ' + rows.length;
        var kindTitle = 'Вид корма: ' + it.kind;
        var cntTitle = 'Просевов за период: ' + rows.length + (fDates ? ' · ' + fDates : '');
        var sCells = [0, 1, 2, 3].map(function (i) {
          var sVals = rows.map(function (x) { return x.c.mean[i]; }), sAvg = avg(sVals), sRng = fmtRange(sVals, 1, '%');
          var sBand = normBandTxt(fNorm[2 * i], fNorm[2 * i + 1], 0);
          var sTitle = T.SIEVES[i] + ': ср. ' + T.fix(sAvg, 1) + ' %' + (sRng ? ' (' + sRng + ')' : '') +
            (sBand !== '—' ? ' · норма для «' + it.kind + '»: ' + sBand + ' %' : '');
          return '<td title="' + esc(sTitle) + '">' + T.fix(sAvg, 1) + '</td>';
        }).join('');
        var okTitle = 'Просевов со структурой в норме: ' + okCnt + ' из ' + rows.length + ' (' + pct(okCnt, rows.length) + ')';
        return '<tr><td class="l" title="' + esc(objTitle) + '"><a href="#/dm/' + encodeURIComponent(it.obj) + '"><b>' + esc(C.feedLabel(it.obj, st)) + '</b></a></td>' +
          '<td class="l" title="' + esc(kindTitle) + '">' + esc(it.kind) + '</td>' +
          '<td title="' + esc(cntTitle) + '">' + rows.length + '</td>' + sCells +
          '<td title="' + esc(okTitle) + '">' + pct(okCnt, rows.length) + '</td></tr>';
      }).join('');
      forageTable = '<div class="card" id="sum-sec-forage"><h2>Просевы объёмистых кормов</h2><div class="tbl-wrap"><table><thead><tr>' +
        '<th title="Траншея, рукав или партия корма">Корм / яма</th>' +
        '<th class="l" title="Вид объёмистого корма и его эталонная резка">Вид</th>' +
        '<th title="Количество просевов корма за период">Просевов</th>' +
        '<th title="Средний остаток на верхнем сите 19 мм (длинная фракция)">19 мм, %</th>' +
        '<th title="Средний остаток на среднем сите 8 мм">8 мм, %</th>' +
        '<th title="Средний остаток на нижнем сите 4 мм">4 мм, %</th>' +
        '<th title="Средняя доля мелкой фракции в поддоне">Поддон, %</th>' +
        '<th title="Доля просевов, соответствующих нормам вида корма">В норме</th>' +
        '</tr></thead><tbody>' + fBody + '</tbody></table></div></div>';
    }

    var walkTable = '';
    if (wa.length) {
      var wGroups = [];
      wa.forEach(function (x) { if (wGroups.indexOf(x.row.group) < 0) wGroups.push(x.row.group); });
      var wSpreadThr = (st.w && T.isNum(st.w.spreadThr)) ? st.w.spreadThr : 15;
      var wBody = wGroups.map(function (g) {
        var rows = wa.filter(function (x) { return x.row.group === g; });
        var rRows = rows.filter(function (x) { return x.c.hasRum; });
        var sRows = rows.filter(function (x) { return x.c.hasScore; });
        var rOk = rRows.filter(function (x) { return x.c.rumVerdict === 'В норме'; }).length;
        var sOk = sRows.filter(function (x) { return x.c.scoreVerdict === 'В норме'; }).length;
        var wN = T.walkNormsFor(T.groupTypeFor(g, st), st);
        var wDates = dateSpan(rows.map(function (x) { return x.row.date; }));
        var grpTitle = g + ' · ' + C.groupTypeBadge(g, st, 'walk');
        var cntTitle = 'Обходов всего: ' + rows.length + ' · со жвачкой: ' + rRows.length + ', с оценкой навоза: ' + sRows.length + (wDates ? ' · ' + wDates : '');
        var rVals = rRows.map(function (x) { return x.c.rumPct; }), rAvg = avg(rVals), rRng = fmtRange(rVals, 1, '%');
        var rTitle = T.isNum(rAvg)
          ? ('Средний индекс жвачки: ' + T.fix(rAvg, 1) + ' % по ' + rRows.length + ' обходам' + (rRng ? ' (' + rRng + ')' : '') +
             ' · цель ≥ ' + T.fmt(wN.rumTarget, 0) + ' %, тревога < ' + T.fmt(wN.rumMin, 0) + ' %')
          : 'Жвачка в этой группе за период не подсчитывалась';
        var rOkTitle = rRows.length
          ? ('Жвачка не ниже цели (≥ ' + T.fmt(wN.rumTarget, 0) + ' %): ' + rOk + ' из ' + rRows.length + ' (' + pct(rOk, rRows.length) + ')')
          : 'Данных по жвачке нет';
        var scVals = sRows.map(function (x) { return x.c.scoreAvg; }), scAvg = avg(scVals), scRng = fmtRange(scVals, 2, '');
        var scTitle = T.isNum(scAvg)
          ? ('Средний балл навоза: ' + T.fix(scAvg, 2) + ' по ' + sRows.length + ' обходам' + (scRng ? ' (' + scRng + ')' : '') +
             ' · норма ' + T.fmt(wN.scoreNorm[0], 1) + '–' + T.fmt(wN.scoreNorm[1], 1))
          : 'Балл навоза (1–5) не оценивался';
        var lVals = sRows.map(function (x) { return x.c.loosePct; }), lAvg = avg(lVals), lRng = fmtRange(lVals, 0, '%');
        var lTitle = T.isNum(lAvg)
          ? ('Средняя доля жидких куч (1–2 б.): ' + T.fix(lAvg, 0) + ' %' + (lRng ? ' (' + lRng + ')' : '') +
             (T.isNum(wN.looseMax) ? ' · допустимо ≤ ' + T.fmt(wN.looseMax, 0) + ' %' : ''))
          : 'Балл навоза не оценивался';
        var fVals = sRows.map(function (x) { return x.c.firmPct; }), fAvg = avg(fVals), fRng = fmtRange(fVals, 0, '%');
        var fTitle = T.isNum(fAvg)
          ? ('Средняя доля плотных куч (4–5 б.): ' + T.fix(fAvg, 0) + ' %' + (fRng ? ' (' + fRng + ')' : '') +
             ' · порог разброса ' + T.fmt(wSpreadThr, 0) + ' %')
          : 'Балл навоза не оценивался';
        var sOkTitle = sRows.length
          ? ('Оценка навоза в норме: ' + sOk + ' из ' + sRows.length + ' (' + pct(sOk, sRows.length) + ')')
          : 'Оценок навоза за период нет';
        return '<tr><td class="l" title="' + esc(grpTitle) + '"><a href="#/group/' + encodeURIComponent(g) + '"><b>' + esc(g) + '</b></a></td>' +
          '<td title="' + esc(cntTitle) + '">' + rows.length + '</td>' +
          '<td title="' + esc(rTitle) + '">' + T.fix(rAvg, 1) + '</td>' +
          '<td title="' + esc(rOkTitle) + '">' + pct(rOk, rRows.length) + '</td>' +
          '<td title="' + esc(scTitle) + '">' + T.fix(scAvg, 2) + '</td>' +
          '<td title="' + esc(lTitle) + '">' + T.fix(lAvg, 0) + '</td>' +
          '<td title="' + esc(fTitle) + '">' + T.fix(fAvg, 0) + '</td>' +
          '<td title="' + esc(sOkTitle) + '">' + pct(sOk, sRows.length) + '</td></tr>';
      }).join('');
      walkTable = '<div class="card" id="sum-sec-walk"><h2>Обход групп за период</h2><div class="tbl-wrap"><table><thead><tr>' +
        '<th title="Группа стада и нормы обхода">Группа</th>' +
        '<th title="Число полевых обходов за период">Обходов</th>' +
        '<th title="Средняя доля жующих среди лежащих коров">Жвачка ср., %</th>' +
        '<th title="Доля обходов, где жвачка достигла целевого порога группы">Жвачка в норме</th>' +
        '<th title="Средний балл консистенции навоза по шкале 1–5">Балл навоза ср.</th>' +
        '<th title="Средняя доля жидких куч (1–2 балла)">1–2 б., %</th>' +
        '<th title="Средняя доля плотных куч (4–5 баллов)">4–5 б., %</th>' +
        '<th title="Доля обходов с нормальной консистенцией навоза без разброса">Навоз в норме</th>' +
        '</tr></thead><tbody>' + wBody + '</tbody></table></div></div>';
    }

    var manureTable = '';
    if (ma.length) {
      var mGroups = [];
      ma.forEach(function (x) { if (mGroups.indexOf(x.row.group) < 0) mGroups.push(x.row.group); });
      var mBody = mGroups.map(function (g) {
        var rows = ma.filter(function (x) { return x.row.group === g; });
        var stVals = rows.map(function (x) { return x.row.starch; }).filter(T.isNum);
        var okCount = rows.filter(function (x) { return x.c.verdict === 'В норме'; }).length;
        var mNorm = T.manureNormsFor(T.groupTypeFor(g, st), st);
        var mDates = dateSpan(rows.map(function (x) { return x.row.date; }));
        var grpTitle = g + ' · ' + C.groupTypeBadge(g, st, 'manure');
        var cntTitle = 'Промывок за период: ' + rows.length + (mDates ? ' · ' + mDates : '');
        var sTds = [0, 1, 2].map(function (i) {
          var vals = rows.map(function (x) { return x.c.p[i]; }), mAvg = avg(vals), mRng = fmtRange(vals, 1, '%');
          var sName = st.m.sieves[i] || ['Верхнее сито', 'Среднее сито', 'Нижнее сито'][i];
          var sNorm = i < 2 ? ('≤ ' + T.fmt(mNorm[i], 0) + ' %') : ('≥ ' + T.fmt(mNorm[i], 0) + ' %');
          var sTitle = sName + ': ср. ' + T.fix(mAvg, 1) + ' %' + (mRng ? ' (' + mRng + ')' : '') + ' · норма ' + sNorm;
          return '<td title="' + esc(sTitle) + '">' + T.fix(mAvg, 1) + '</td>';
        }).join('');
        var okTitle = 'Промывок в норме: ' + okCount + ' из ' + rows.length + ' (' + pct(okCount, rows.length) + ')';
        var stAvg = avg(stVals), stRng = fmtRange(stVals, 1, '%');
        var stTitle = T.isNum(stAvg)
          ? ('Средний крахмал в навозе: ' + T.fix(stAvg, 1) + ' % по ' + stVals.length + ' анализам' + (stRng ? ' (' + stRng + ')' : '') +
             ' · ориентир ≤ ' + T.fmt(st.m.starchMax, 1) + ' %')
          : 'Крахмал в навозе за этот период не измерялся';
        return '<tr><td class="l" title="' + esc(grpTitle) + '"><a href="#/group/' + encodeURIComponent(g) + '"><b>' + esc(g) + '</b></a></td>' +
          '<td title="' + esc(cntTitle) + '">' + rows.length + '</td>' + sTds +
          '<td title="' + esc(okTitle) + '">' + pct(okCount, rows.length) + '</td>' +
          '<td title="' + esc(stTitle) + '">' + T.fix(stAvg, 1) + '</td></tr>';
      }).join('');
      manureTable = '<div class="card" id="sum-sec-manure"><h2>Промывка навоза по группам</h2><div class="tbl-wrap"><table><thead><tr>' +
        '<th title="Группа стада и нормы промывки (Nasco)">Группа</th>' +
        '<th title="Количество промывок навоза за период">Промывок</th>' +
        '<th title="Средняя доля остатка на верхнем сите (' + esc(st.m.sieves[0] || '') + ')">Верх, %</th>' +
        '<th title="Средняя доля остатка на среднем сите (' + esc(st.m.sieves[1] || '') + ')">Сред, %</th>' +
        '<th title="Средняя доля на нижнем сите (' + esc(st.m.sieves[2] || '') + ')">Низ, %</th>' +
        '<th title="Доля промывок, соответствующих нормам группы">В норме</th>' +
        '<th title="Среднее содержание крахмала в навозе (ориентир ≤ ' + T.fmt(st.m.starchMax, 1) + ' %)">Крахмал, %</th>' +
        '</tr></thead><tbody>' + mBody + '</tbody></table></div></div>';
    }

    var dmTable = '';
    if (dma.length) {
      var dFeeds = [];
      dma.forEach(function (x) { if (dFeeds.indexOf(x.row.feed) < 0) dFeeds.push(x.row.feed); });
      var dmAdjThr = (st.dm && T.isNum(st.dm.adjThr)) ? st.dm.adjThr : 2;
      var dBody = dFeeds.map(function (fn) {
        var rows = dma.filter(function (x) { return x.row.feed === fn; });
        var vals = rows.map(function (x) { return x.c.dm; });
        var cfg = S.findFeed(fn);
        var rat = cfg && T.isNum(cfg.rationDm) ? cfg.rationDm : avg(rows.map(function (x) { return x.c.rationDm; }));
        var adjCnt = rows.filter(function (x) { return x.c.needsAdj && !x.row.applied; }).length;
        var dmAvg = avg(vals), dmMin = Math.min.apply(null, vals), dmMax = Math.max.apply(null, vals);
        var lastCalc = rows[0].c, normObj = lastCalc.norm || {};
        var normBand = (T.isNum(normObj.lo) || T.isNum(normObj.hi)) ? (normBandTxt(normObj.lo, normObj.hi, 0) + ' %') : '';
        var stName = (lastCalc.crop === 'Готовый TMR' || lastCalc.crop === 'Дроблёная солома') ? '' : (T.DM_STORAGE_LABEL[lastCalc.storage] || lastCalc.storage || '');
        var dDates = dateSpan(rows.map(function (x) { return x.row.date; }));
        var fTitle = C.feedLabel(fn, st) + ' · ' + lastCalc.crop + (stName ? ' · ' + stName : '') + (normBand ? ' · норма СВ ' + normBand : '');
        var cropTitle = 'Вид корма: ' + lastCalc.crop + (stName ? ' (' + stName + ')' : '');
        var cntTitle = 'Замеров СВ за период: ' + rows.length + (dDates ? ' · ' + dDates : '');
        var avgTitle = 'Среднее СВ: ' + T.fix(dmAvg, 1) + ' % (влажность ' + T.fix(100 - dmAvg, 1) + ' %)' +
          (normBand ? ' · норма ' + normBand : '') +
          (T.isNum(rat) ? ' · к рациону ' + T.signed(dmAvg - rat, 1) + ' п.п.' : '');
        var rngTitle = rows.length > 1
          ? ('Разброс по замерам: от ' + T.fix(dmMin, 1) + ' до ' + T.fix(dmMax, 1) + ' % (размах ' + T.fmt(dmMax - dmMin, 1) + ' п.п.)')
          : 'В периоде только 1 замер СВ';
        var ratTitle = T.isNum(rat)
          ? ('Текущее СВ в рационе Kepler: ' + T.fix(rat, 1) + ' % · порог корректировки ±' + T.fmt(dmAdjThr, 1) + ' п.п.')
          : 'СВ в рационе Kepler для этого корма не задано';
        var adjTitle = adjCnt
          ? ('Замеров с отклонением > ±' + T.fmt(dmAdjThr, 1) + ' п.п. без отметки об обновлении в Kepler: ' + adjCnt + ' из ' + rows.length)
          : 'Необновлённых отклонений > ±' + T.fmt(dmAdjThr, 1) + ' п.п. нет';
        return '<tr><td class="l" title="' + esc(fTitle) + '"><a href="#/dm/' + encodeURIComponent(fn) + '"><b>' + esc(C.feedLabel(fn, st)) + '</b></a></td>' +
          '<td class="l" title="' + esc(cropTitle) + '">' + esc(lastCalc.crop) + '</td>' +
          '<td title="' + esc(cntTitle) + '">' + rows.length + '</td>' +
          '<td title="' + esc(avgTitle) + '"><b>' + T.fix(dmAvg, 1) + '</b></td>' +
          '<td title="' + esc(rngTitle) + '">' + T.fix(dmMin, 1) + '–' + T.fix(dmMax, 1) + '</td>' +
          '<td title="' + esc(ratTitle) + '">' + (T.isNum(rat) ? T.fix(rat, 1) : '') + '</td>' +
          '<td class="' + (adjCnt ? 'warn' : '') + '" title="' + esc(adjTitle) + '">' + (adjCnt ? adjCnt : '0') + '</td></tr>';
      }).join('');
      dmTable = '<div class="card" id="sum-sec-dm"><h2>СВ кормов за период</h2><div class="tbl-wrap"><table><thead><tr>' +
        '<th title="Корм / траншея или группа TMR">Корм / группа</th>' +
        '<th class="l" title="Культура или вид корма">Вид</th>' +
        '<th title="Количество замеров СВ за период">Замеров</th>' +
        '<th title="Среднее сухое вещество за период">Среднее СВ, %</th>' +
        '<th title="Минимальное и максимальное СВ за период">Мин–макс, %</th>' +
        '<th title="Целевое СВ, заданное в рационе Kepler">В рационе, %</th>' +
        '<th title="Число замеров с отклонением &gt; ±' + T.fmt(dmAdjThr, 1) + ' п.п., не отмеченных как обновлённые в Kepler">Нужно обновл. в Kepler</th>' +
        '</tr></thead><tbody>' + dBody + '</tbody></table></div></div>';
    }

    var body = siftCard + intakeTable + forageTable + walkTable + manureTable + dmTable;
    var hasAnyData = allSessions.length > 0 || forageAll.length > 0 || S.list('intake').length > 0 || S.list('walk').length > 0 || S.list('manure').length > 0 || S.list('dm').length > 0;
    var pBtn = function (days, label) {
      var key = days ? String(days) : 'all';
      var on = period.preset === key;
      return '<button type="button" data-days="' + days + '" class="' + (on ? 'is-on' : '') + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + label + '</button>';
    };

    var sumKpisHtml = '';
    var sumJumpHtml = '';
    if (body) {
      var ssRated = ss.filter(function (x) { return x.c.n >= st.p.nMin; });
      var ssUnifOk = ssRated.filter(function (x) { return x.c.unif === 'Однородно'; }).length;
      var iaDmiRows = ia.filter(function (c) { return T.isNum(c.dmi); });
      var wSum = T.weightedIntakeStats(iaDmiRows);
      var iaDmiAvg = wSum.dmiWeighted;
      var iaRefOk = iaDmiRows.filter(function (c) { return c.verdict === 'В норме'; }).length;
      var waRumRows = wa.filter(function (x) { return x.c.hasRum; });
      var waRumOk = waRumRows.filter(function (x) { return x.c.rumVerdict === 'В норме'; }).length;
      var dmAdjCnt = dma.filter(function (x) { return x.c.needsAdj && !x.row.applied; }).length;
      sumKpisHtml = '<div class="kpis" style="margin-bottom:14px">' +
        '<div class="kpi"><span>Просевов TMR</span><b>' + ss.length + '</b><small>' + (ssRated.length ? ('однородных: ' + pct(ssUnifOk, ssRated.length)) : 'за период') + '</small></div>' +
        '<div class="kpi" title="' + (wSum.headDays ? ('Взвешено по ' + T.fmt(wSum.headDays, 0) + ' гол.-сут.') : '') + '"><span>Среднее СВ/гол</span><b>' + (T.isNum(iaDmiAvg) ? (T.fix(iaDmiAvg, 1) + '\u00A0кг') : '—') + '</b><small>' + (iaDmiRows.length ? ('взвеш. · ост. в норме: ' + pct(iaRefOk, iaDmiRows.length)) : 'нет замеров с ост.') + '</small></div>' +
        '<div class="kpi"><span>Обходов групп</span><b>' + wa.length + '</b><small>' + (waRumRows.length ? ('жвачка в норме: ' + pct(waRumOk, waRumRows.length)) : 'за период') + '</small></div>' +
        '<div class="kpi"><span>Замеров СВ</span><b>' + dma.length + '</b><small>' + (dmAdjCnt ? ('к обновл. в Kepler: ' + dmAdjCnt) : 'отклонений нет') + '</small></div></div>';

      var sumJumps = [
        [siftCard, 'sum-sec-sift', 'Просевы TMR'],
        [intakeTable, 'sum-sec-intake', 'Потребление'],
        [forageTable, 'sum-sec-forage', 'Объёмистые корма'],
        [walkTable, 'sum-sec-walk', 'Обход групп'],
        [manureTable, 'sum-sec-manure', 'Промывка навоза'],
        [dmTable, 'sum-sec-dm', 'СВ кормов']
      ].filter(function (p) { return Boolean(p[0]); });
      if (sumJumps.length > 1) {
        sumJumpHtml = '<div class="jump-bar"><div class="jump-pills">' + sumJumps.map(function (p) {
          return '<button type="button" class="link-pill" data-sum-jump="' + p[1] + '">' + p[2] + '</button>';
        }).join('') + '</div></div>';
      }
    }

    var sumGrpLbl = Array.isArray(period.groups)
      ? C.formatGroupPickLabel(period.groups, sumGroupsAll, st)
      : ('все (' + sumGroupsAll.length + ')');
    vEl.innerHTML = '<div class="fade-in"><div class="page-head"><div><a class="back-link only-phone" href="#/history">← К журналу</a><h1>Сводка</h1><p>Средние за период. CV и доля однородных — по замесам с ' + st.p.nMin + ' и более пробами.</p></div>' +
      '<div class="actions no-print"><a class="btn" href="#/diag">Диагностика причин →</a>' + (hasAnyData ? '<button class="btn" type="button" id="sum-xlsx">Скачать Excel</button>' : '') + '</div></div>' +
      '<div class="card"><div class="fields"><label class="field"><span>Период с</span><input type="date" id="p-from" value="' + esc(period.from) + '"></label>' +
      '<label class="field"><span>по</span><input type="date" id="p-to" value="' + esc(period.to) + '"></label>' +
      '<div class="field"><span>Группы</span><button type="button" class="h-flt-btn' + (Array.isArray(period.groups) ? ' is-filtered' : '') + '" id="sum-grp-btn" aria-haspopup="dialog" aria-expanded="false"><span>' + esc(sumGrpLbl) + '</span><span class="th-flt-caret">▾</span></button></div>' +
      '<div class="field seg-field"><span>Быстро</span><div class="seg">' + pBtn(7, '7 дней') + pBtn(30, '30 дней') + pBtn(90, '90 дней') + pBtn(0, 'всё') + '</div></div></div></div>' +
      sumKpisHtml + sumJumpHtml +
      (body || '<div class="empty card"><b>За этот период данных нет</b>' + (hasAnyData && (period.preset !== 'all' || Array.isArray(period.groups)) ? 'Попробуйте выбрать другой интервал или группы.<br><br><button class="btn" type="button" id="p-all">Показать всё</button>' : '') + '</div>') + '</div>';

    $$('[data-sum-jump]', vEl).forEach(function (jb) {
      jb.onclick = function () {
        var el = $('#' + jb.dataset.sumJump);
        if (el && el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth' });
      };
    });

    if ($('#sum-grp-btn', vEl)) {
      $('#sum-grp-btn', vEl).onclick = function (e) {
        e.stopPropagation();
        C.openGroupFilterPop($('#sum-grp-btn', vEl), sumGroupsAll, period.groups, st, function (nextSel) {
          period.groups = nextSel;
          viewSummary();
        });
      };
    }

    if ($('#sum-xlsx')) {
      $('#sum-xlsx').onclick = function () {
        C.runExcelDownload($('#sum-xlsx'), {
          from: period.from, to: period.to,
          sections: ['tmr', 'forage', 'dm', 'intake', 'walk', 'manure', 'events', 'kepler'],
          filterGroups: Array.isArray(period.groups),
          groups: Array.isArray(period.groups) ? period.groups.slice() : []
        });
      };
    }

    $$('[data-smode]', vEl).forEach(function (b) {
      b.onclick = function () { sumMode = b.dataset.smode; viewSummary(); };
    });

    $('#p-from').onchange = function (e) { period.from = e.target.value; period.preset = 'custom'; viewSummary(); };
    $('#p-to').onchange = function (e) { period.to = e.target.value; period.preset = 'custom'; viewSummary(); };
    $$('[data-days]', vEl).forEach(function (b) {
      b.onclick = function () {
        var n = +b.dataset.days;
        period.to = '';
        period.preset = n ? String(n) : 'all';
        period.from = n ? C.shiftIsoDays(todayIso(), -(n - 1)) : '';
        viewSummary();
      };
    });
    if ($('#p-all')) $('#p-all').onclick = function () { period.from = ''; period.to = ''; period.preset = 'all'; period.groups = null; viewSummary(); };
  }

  V.setHistoryTab = setHistoryTab;
  V.viewHistory = viewHistory;
  V.setTrendGroup = setTrendGroup;
  V.viewTrends = viewTrends;
  V.viewSummary = viewSummary;
})(window);
