/* Экран «Сравнение групп»: один показатель, любые группы, выбранный период — график и таблица. */
(function (root) {
  'use strict';
  var T = root.TMR, S = root.Store, U = root.UI, V = root.Views, C = V._;
  var $ = U.$, $$ = U.$$, esc = U.esc, shortDate = U.shortDate;

  // Цвета проверены на различимость. После восьмого цвета меняется штрих линии.
  var COLORS = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'];
  var DASH = ['', '7 4', '2 4', '10 3 2 3'];
  var CATS = [
    { id: 'milk', label: 'Дойные', avg: 'Среднее по дойным', short: 'Ср. дойные', types: ['fresh', 'lact'], dash: '' },
    { id: 'dry', label: 'Сухостой', avg: 'Среднее по сухостою', short: 'Ср. сухост.', types: ['dry1', 'dry2'], dash: '8 4' },
    { id: 'heif', label: 'Молодняк', avg: 'Среднее по молодняку', short: 'Ср. молодн.', types: ['heif_3_6', 'heif_6_9', 'heif_9_12', 'heif_12'], dash: '2 4' }
  ];
  /* get возвращает [числитель, знаменатель]: среднее по группам и дням считается по суммам,
     поэтому показатели «на голову» взвешены по поголовью, а проценты — по корму. */
  var METRICS = [
    { id: 'dmi', label: 'Съедено СВ на голову, кг', dec: 1, ref: true, get: function (c) { return T.isNum(c.dmi) ? [c.dmi * c.row.heads, c.row.heads] : null; } },
    { id: 'asfed', label: 'Съедено корма на голову, кг', dec: 1, ref: true, get: function (c) { return T.isNum(c.asfed) ? [c.asfed * c.row.heads, c.row.heads] : null; } },
    { id: 'ref', label: 'Остаток, %', dec: 1, pct: true, ref: true, get: function (c) { return T.isNum(c.refpct) ? [c.row.ref * 100, c.row.fed] : null; } },
    { id: 'fed', label: 'Роздано корма на голову, кг', dec: 1, get: function (c) { return [c.row.fed, c.row.heads]; } },
    { id: 'dm', label: 'СВ корма в ведомости, %', dec: 1, pct: true, get: function (c) { return [c.row.dm * c.row.fed, c.row.fed]; } },
    { id: 'heads', label: 'Голов в группе', dec: 0, get: function (c) { return [c.row.heads, 1]; } },
    { id: 'fill', label: 'Загрузка миксера, %', dec: 0, pct: true, get: function (c) { return c.mixerFill && T.isNum(c.mixerFill.pct) ? [c.mixerFill.pct, 1] : null; } },
    { id: 'milk', label: 'Надой на голову, кг', dec: 1, get: function (c) { return T.isNum(c.milk) ? [c.milk * c.row.heads, c.row.heads] : null; } },
    { id: 'fe', label: 'Молока на кг СВ, кг', dec: 2, ref: true, get: function (c) { return T.isNum(c.milk) && c.dmi > 0 ? [c.milk * c.row.heads, c.dmi * c.row.heads] : null; } },
    { id: 'cv', label: 'Однородность TMR: CV, %', dec: 1, pct: true, src: 'sift', get: function (c, st) { return c.n >= st.p.nMin && T.isNum(c.worst) ? [c.worst, 1] : null; } },
    { id: 'pef', label: 'Частиц крупнее 4 мм, %', dec: 1, pct: true, src: 'sift', get: function (c) { return T.isNum(c.pef) ? [c.pef, 1] : null; } },
    { id: 'rum', label: 'Коров жуёт жвачку, %', dec: 0, pct: true, src: 'walk', get: function (c) { return c.hasRum ? [c.chewing * 100, c.rumTotal] : null; } },
    { id: 'score', label: 'Балл навоза', dec: 1, src: 'walk', get: function (c) { return T.isNum(c.scoreAvg) ? [c.scoreAvg, 1] : null; } },
    { id: 'mantop', label: 'Навоз: крупный остаток, %', dec: 1, pct: true, src: 'manure', get: function (c) { return c.p ? [c.p[0], 1] : null; } }
  ];
  var MARK_LIMIT = 5; // при большем числе линий метки дней видны только у выделенной
  var WEEK_FROM = 46; // с какой длины периода таблица идёт по неделям

  var state = null, openCats = {};
  var hoverIdx = -1, pinned = '', onResize = null;

  C.onReset(function () {
    hoverIdx = -1;
    pinned = '';
    if (onResize) { root.removeEventListener('resize', onResize); onResize = null; }
  });

  function save() { S.LS.set('tmr.compare', state); }

  // ---------- данные ----------
  var idx = null, idxVer = -1;
  function buildIndex(st) {
    if (idx && idxVer === S.dataVer()) return idx;
    var by = { intake: {}, sift: {}, walk: {}, manure: {} }, groups = {};
    var put = function (src, group, date, calc) {
      if (!group || !date) return;
      if (!by[src][group]) by[src][group] = {};
      (by[src][group][date] = by[src][group][date] || []).push(calc);
      groups[group] = true;
    };
    S.intakeAllCalc().forEach(function (c) { if (c && c.valid && c.row) put('intake', c.row.group, c.row.date, c); });
    S.sessions().forEach(function (r) {
      if ((r.data.kind || 'TMR') !== 'TMR') return;
      var c = T.sessionCalc(r.data, st);
      if (c.n) put('sift', r.data.group, r.data.date, c);
    });
    S.walks().forEach(function (r) { var c = T.walkCalc(r.data, st); if (c.valid) put('walk', r.data.group, r.data.date, c); });
    S.manures().forEach(function (r) { var c = T.manureCalc(r.data, st); if (c.valid) put('manure', r.data.group, r.data.date, c); });
    var order = st.groups.filter(function (g) { return groups[g]; });
    Object.keys(groups).forEach(function (g) { if (order.indexOf(g) < 0) order.push(g); });
    idx = { by: by, groups: order };
    idxVer = S.dataVer();
    return idx;
  }

  function metricOf(id) { return METRICS.filter(function (m) { return m.id === id; })[0] || METRICS[0]; }

  // Сумма по группам и дням; n — сколько пар «группа + день» вошло.
  function agg(D, m, groups, dates, st) {
    var a = 0, b = 0, n = 0, src = D.by[m.src || 'intake'];
    groups.forEach(function (g) {
      var days = src[g];
      if (!days) return;
      dates.forEach(function (d) {
        var hit = false;
        (days[d] || []).forEach(function (c) {
          if (m.ref && state.zeros === 'skip' && c.row.ref === 0) return;
          var p = m.get(c, st);
          if (!p || !T.isNum(p[0]) || !(p[1] > 0)) return;
          a += p[0]; b += p[1]; hit = true;
        });
        if (hit) n++;
      });
    });
    return { v: b > 0 ? a / b : null, n: n };
  }

  // Значения по дням. Средняя по набору рисуется, если есть данные хотя бы по 60 % его групп.
  function daily(D, m, groups, dates, st) {
    var need = 1;
    if (groups.length > 1 && !m.src) {
      need = 0.6 * groups.filter(function (g) { return agg(D, m, [g], dates, st).n > 0; }).length;
    }
    return dates.map(function (d) { var r = agg(D, m, groups, [d], st); return r.n && r.n >= need ? r.v : null; });
  }
  function smooth(vals, w) {
    if (w < 2) return vals;
    return vals.map(function (x, i) {
      if (x === null) return null;
      var p = vals.slice(Math.max(0, i - w + 1), i + 1).filter(function (y) { return y !== null; });
      return p.reduce(function (s, y) { return s + y; }, 0) / p.length;
    });
  }

  function num(v, d) { return T.isNum(v) ? v.toFixed(d).replace('.', ',') : '—'; }
  function sgn(v, d) {
    if (!T.isNum(v)) return '—';
    var t = Math.abs(v).toFixed(d);
    return (+t === 0 ? '' : (v > 0 ? '+' : '−')) + t.replace('.', ',');
  }
  function daysWord(n) {
    var a = n % 100, b = n % 10;
    return n + '\u00A0' + (a > 10 && a < 20 ? 'дней' : (b === 1 ? 'день' : (b > 1 && b < 5 ? 'дня' : 'дней')));
  }
  function catOf(g, st) {
    var t = T.groupTypeFor(g, st);
    return CATS.filter(function (c) { return c.types.indexOf(t) >= 0; })[0] || CATS[0];
  }

  // ---------- выбор групп: цвет закреплён за группой и не меняется при снятии других ----------
  function isOn(g) { return Object.prototype.hasOwnProperty.call(state.groups, g); }
  function pick(g, on) {
    if (!on) { delete state.groups[g]; if (pinned === g) pinned = ''; return; }
    if (isOn(g)) return;
    var used = Object.keys(state.groups).map(function (k) { return state.groups[k]; }), slot = 0;
    while (used.indexOf(slot) >= 0) slot++;
    state.groups[g] = slot;
  }
  function lookOf(g) {
    var s = state.groups[g] || 0;
    return { color: COLORS[s % COLORS.length], dash: DASH[Math.floor(s / COLORS.length) % DASH.length] };
  }

  function loadState(D, st) {
    var s = S.LS.get('tmr.compare', null);
    state = {
      metric: s && metricOf(s.metric).id === s.metric ? s.metric : 'dmi',
      preset: s && typeof s.preset === 'string' ? s.preset : '14',
      from: (s && s.from) || '', to: (s && s.to) || '',
      view: s && s.view === 'each' ? 'each' : 'one',
      line: s && s.line === 3 ? 3 : 1,
      zeros: s && s.zeros === 'skip' ? 'skip' : 'keep',
      avg: s && Array.isArray(s.avg) ? s.avg.filter(function (a) { return CATS.some(function (c) { return c.id === a; }); }) : ['milk'],
      groups: {}, sort: 'name', desc: false
    };
    if (['7', '14', '30', '90', 'all'].indexOf(state.preset) < 0 && !(T.isNum(T.dayNum(state.from)) && T.isNum(T.dayNum(state.to)) && state.from <= state.to)) state.preset = '14';
    if (s && s.groups && typeof s.groups === 'object') {
      Object.keys(s.groups).forEach(function (g) {
        if (D.groups.indexOf(g) >= 0 && T.isNum(s.groups[g]) && s.groups[g] >= 0) state.groups[g] = Math.floor(s.groups[g]);
      });
    } else {
      D.groups.forEach(function (g) { if (catOf(g, st).id === 'milk') pick(g, true); });
    }
  }

  // Период: готовые отрезки считаются от последнего дня, за который есть выбранный показатель.
  function rangeOf(D, m, st) {
    var src = D.by[m.src || 'intake'], marks = {};
    Object.keys(src).forEach(function (g) {
      Object.keys(src[g]).forEach(function (d) { if (!marks[d] && src[g][d].some(function (c) { return m.get(c, st); })) marks[d] = true; });
    });
    var ds = Object.keys(marks).sort(), t = U.todayIso();
    return { first: ds[0] || t, last: ds[ds.length - 1] || t, marks: marks, any: ds.length > 0 };
  }
  function lastDays(rg, n) { var from = C.shiftIsoDays(rg.last, -(n - 1)); return from < rg.first ? rg.first : from; }
  function periodOf(rg) {
    var to = rg.last, from;
    if (state.preset === 'all') from = rg.first;
    else if (state.preset) from = lastDays(rg, +state.preset);
    else { from = state.from; to = state.to; }
    return { from: from, to: to };
  }
  function datesBetween(a, b) { return T.dateListEndingAt(b, T.dayNum(b) - T.dayNum(a) + 1); }

  // ---------- экран ----------
  function viewCompare() {
    var st = S.settings(), vEl = C.getView(), D = buildIndex(st);
    if (!state) loadState(D, st);
    Object.keys(state.groups).forEach(function (g) { if (D.groups.indexOf(g) < 0) delete state.groups[g]; });

    var headHtml = '<div class="page-head"><div><a class="back-link only-phone" href="#/history">← К журналу</a><h1>Сравнение групп</h1><p>Один показатель по любым группам за выбранный период.</p></div>' +
      '<div class="actions"><a class="btn btn-sm" href="#/diag/kepler">Миксеры и механизаторы →</a><button class="btn btn-sm" type="button" id="sum-xlsx">Скачать Excel</button></div></div>';
    if (!D.groups.length) {
      vEl.innerHTML = '<div class="fade-in">' + headHtml + '<div class="card empty"><b>Пока нечего сравнивать</b>Внесите раздачу и остатки в разделе <a href="#/intake">«Потребление»</a>.</div></div>';
      $('#sum-xlsx').disabled = true;
      return;
    }

    var m = metricOf(state.metric), rg = rangeOf(D, m, st), P = periodOf(rg), dates = datesBetween(P.from, P.to);
    var hasAny = {};
    METRICS.forEach(function (x) { hasAny[x.id] = rangeOf(D, x, st).any; });
    var metricOpts = function (rare) {
      return METRICS.filter(function (x) { return Boolean(x.src) === rare; }).map(function (x) {
        return '<option value="' + x.id + '"' + (x.id === m.id ? ' selected' : '') + (hasAny[x.id] || x.id === m.id ? '' : ' disabled') + '>' + esc(x.label) + (hasAny[x.id] ? '' : ' — нет данных') + '</option>';
      }).join('');
    };
    var seg = function (key, items, label) {
      return '<div class="field"><span>' + label + '</span><div class="seg" role="group" aria-label="' + label + '">' + items.map(function (it) {
        var on = String(state[key]) === String(it[0]);
        return '<button type="button" data-cmp="' + key + '" data-val="' + it[0] + '"' + (on ? ' class="is-on"' : '') + ' aria-pressed="' + on + '">' + it[1] + '</button>';
      }).join('') + '</div></div>';
    };

    // На телефоне список групп свёрнут, пока что-то выбрано: график должен быть близко.
    var series0 = state.avg.length + Object.keys(state.groups).length;
    var chipsHtml = CATS.map(function (cat) {
      var gs = D.groups.filter(function (g) { return catOf(g, st) === cat; });
      if (!gs.length) return '';
      var onCnt = gs.filter(isOn).length, avgOn = state.avg.indexOf(cat.id) >= 0;
      var open = Object.prototype.hasOwnProperty.call(openCats, cat.id) ? openCats[cat.id] : (root.innerWidth < 760 ? (cat.id === 'milk' && !series0) : (cat.id === 'milk' || onCnt > 0 || avgOn));
      return '<details class="cmp-cat" data-cat="' + cat.id + '"' + (open ? ' open' : '') + '><summary><b>' + cat.label + '</b> <span class="muted small">' + (onCnt ? 'выбрано ' + onCnt + ' из ' + gs.length : gs.length + ' гр.') + '</span></summary><div class="cmp-chips">' +
        '<button type="button" class="cmp-chip is-avg' + (avgOn ? ' is-on' : '') + '" data-avg="' + cat.id + '" aria-pressed="' + avgOn + '"><svg width="18" height="8" aria-hidden="true"><line x1="0" y1="4" x2="18" y2="4" stroke="currentColor" stroke-width="3" stroke-dasharray="' + cat.dash + '"/></svg>Среднее</button>' +
        gs.map(function (g) {
          var on = isOn(g), lk = lookOf(g), none = !agg(D, m, [g], dates, st).n;
          return '<button type="button" class="cmp-chip' + (on ? ' is-on' : '') + (none ? ' is-none' : '') + '" data-grp="' + esc(g) + '" aria-pressed="' + on + '"' + (none ? ' title="За период данных нет"' : '') + '>' +
            '<svg width="18" height="8" aria-hidden="true"><line x1="0" y1="4" x2="18" y2="4" stroke="' + (on ? lk.color : 'var(--line)') + '" stroke-width="3" stroke-dasharray="' + (on ? lk.dash : '') + '"/></svg>' + esc(g) + '</button>';
        }).join('') +
        '<button type="button" class="link-pill" data-catall="' + cat.id + '">' + (onCnt === gs.length ? 'Снять все' : 'Выбрать все') + '</button></div></details>';
    }).join('');

    // ряды графика: средние, затем выбранные группы
    var series = [];
    CATS.forEach(function (cat) {
      if (state.avg.indexOf(cat.id) < 0) return;
      var gs = D.groups.filter(function (g) { return catOf(g, st) === cat; });
      if (!gs.length) return;
      series.push({ key: 'avg:' + cat.id, name: cat.avg, short: cat.short, avg: true, cat: cat, groups: gs, color: 'var(--ink)', dash: cat.dash });
    });
    D.groups.filter(isOn).forEach(function (g) {
      var lk = lookOf(g);
      series.push({ key: g, name: g, short: g, groups: [g], color: lk.color, dash: lk.dash });
    });
    series.forEach(function (s) {
      s.raw = daily(D, m, s.groups, dates, st);
      s.v = smooth(s.raw, state.line);
      if (s.avg) return;
      s.marks = dates.map(function (d, i) {
        var c = ((D.by.intake[s.key] || {})[d] || [])[0], prev = i && ((D.by.intake[s.key] || {})[dates[i - 1]] || [])[0];
        if (!c) return null;
        var jump = prev && Math.abs(c.row.dm - prev.row.dm) >= 2;
        return { zero: c.row.ref === 0, dm: jump ? [prev.row.dm, c.row.dm] : null };
      });
    });
    var drawn = series.filter(function (s) { return s.v.some(function (x) { return x !== null; }); });

    var notes = [], many = drawn.length > MARK_LIMIT && state.view === 'one', each = state.view === 'each';
    var touch = root.matchMedia && root.matchMedia('(hover: none)').matches;
    if (many) notes.push(touch ? 'Нажмите на линию, чтобы выделить её.' : 'Наведите на линию или группу, чтобы выделить её; нажатие закрепит выделение.');
    if (state.line === 3) notes.push('Линия — среднее за последние 3 дня.');
    if (m.id === 'dmi' && !each && drawn.some(function (s) { return s.marks && s.marks.some(function (k) { return k && k.dm; }); })) notes.push('Кружок' + (many ? ' у выделенной группы' : '') + ' — в этот день СВ корма в ведомости изменили на 2 п.п. или больше: потребление СВ сдвигается из-за расчёта, а не из-за аппетита.');
    var zeroN = 0, refN = 0;
    if (m.ref) {
      D.groups.filter(isOn).forEach(function (g) { dates.forEach(function (d) { ((D.by.intake[g] || {})[d] || []).forEach(function (c) { if (T.isNum(c.row.ref)) { refN++; if (c.row.ref === 0) zeroN++; } }); }); });
      if (zeroN) notes.push((state.zeros === 'skip' ? 'Пропущены дни' : (each ? 'Дней' : 'Крестик — день')) + ' с нулевым остатком: ' + zeroN + ' из ' + refN + '. Ноль может означать и «съели всё», и «не взвешивали».');
    }

    // Рост или спад СВ на голову, который дала правка СВ корма в ведомости, а не аппетит.
    var dmNote = '';
    if (m.id === 'dmi' && dates.length > 3) {
      var who = D.groups.filter(isOn), whoTxt = 'По выбранным группам', hf = Math.floor(dates.length / 2);
      if (!who.length && drawn.length) { who = drawn[0].groups; whoTxt = drawn[0].name; }
      var pair = function (id) { var mm = metricOf(id); return [agg(D, mm, who, dates.slice(0, hf), st).v, agg(D, mm, who, dates.slice(dates.length - hf), st).v]; };
      var pDm = pair('dm'), pAs = pair('asfed'), pD = pair('dmi');
      if ([pDm, pAs, pD].every(function (p) { return p[0] && p[1]; }) && Math.abs(pDm[1] - pDm[0]) >= 1) {
        dmNote = whoTxt + ' СВ корма в ведомости изменилось с ' + num(pDm[0], 1) + ' до ' + num(pDm[1], 1) + ' %. Поэтому съеденное СВ сдвинулось на ' + sgn((pD[1] / pD[0] - 1) * 100, 1) +
          ' %, а самого корма съели ' + num(pAs[0], 1) + ' и ' + num(pAs[1], 1) + ' кг на голову (' + sgn((pAs[1] / pAs[0] - 1) * 100, 1) + ' %). Сравнены первая и вторая половины периода.';
      }
    }

    var pTxt = shortDate(P.from) + ' – ' + shortDate(P.to) + ' · ' + daysWord(dates.length);
    vEl.innerHTML = '<div class="fade-in">' + headHtml +
      '<div class="card cmp-ctl"><div class="cmp-top">' +
        '<label class="field cmp-metric"><span>Показатель</span><select id="cmp-metric"><optgroup label="Каждый день">' + metricOpts(false) + '</optgroup><optgroup label="Редкие замеры">' + metricOpts(true) + '</optgroup></select></label>' +
        '<div class="field cmp-period"><span id="cmp-per-l">Период</span><button type="button" class="h-flt-btn" id="cmp-period" aria-haspopup="dialog" aria-expanded="false" aria-labelledby="cmp-per-l cmp-per-t"><span id="cmp-per-t">' + esc(pTxt) + '</span><span class="th-flt-caret" aria-hidden="true">▼</span></button></div>' +
        seg('view', [['one', 'Вместе'], ['each', 'Отдельно']], 'Вид') +
        seg('line', [[1, 'По дням'], [3, 'За 3 дня']], 'Линия') +
        (m.ref && (zeroN || state.zeros === 'skip') ? seg('zeros', [['keep', 'Учитывать'], ['skip', 'Пропускать']], 'Нулевые остатки') : '') +
      '</div>' + chipsHtml + '</div>' +
      '<div class="card"><div class="card-head"><h2>' + esc(m.label) + '</h2><span class="small muted">' + esc(pTxt) + '</span></div>' +
        (drawn.length ? '<div id="cmp-plot" class="' + (state.view === 'each' ? 'cmp-minis' : 'cmp-plot') + '"></div>' : '<div class="empty"><b>' + (series.length ? 'За этот период данных нет' : 'Группы не выбраны') + '</b>' + (series.length ? 'Выберите другой период или показатель.' : 'Отметьте группы или среднее выше.') + '</div>') +
        (dmNote ? '<div class="warn-inline" style="margin:10px 0 0"><span>' + esc(dmNote) + '</span></div>' : '') +
        (notes.length ? '<p class="small muted" style="margin:8px 0 0">' + notes.map(esc).join(' ') + '</p>' : '') + '</div>' +
      (drawn.length ? '<div class="card" id="cmp-tbl"></div>' : '') + '</div>';

    var ctx = { D: D, m: m, st: st, dates: dates, series: drawn };
    if (drawn.length) {
      var paintPlot = function () { if (state.view === 'each') drawMinis($('#cmp-plot'), ctx); else drawChart($('#cmp-plot'), ctx); };
      paintPlot();
      drawTable($('#cmp-tbl'), ctx);
      if (onResize) root.removeEventListener('resize', onResize);
      var lastW = $('#cmp-plot').clientWidth;
      onResize = function () {
        var box = $('#cmp-plot');
        if (!box || !box.clientWidth || box.clientWidth === lastW) return;
        lastW = box.clientWidth;
        paintPlot();
      };
      root.addEventListener('resize', onResize);
    }
    bindControls(vEl, ctx, P, rg);
  }

  // Перерисовать экран, не теряя места на странице и фокуса.
  function again(focusSel) {
    save();
    var y = root.scrollY;
    viewCompare();
    root.scrollTo(0, y);
    var el = focusSel && $(focusSel, C.getView());
    if (el) el.focus({ preventScroll: true });
  }

  function bindControls(vEl, ctx, P, rg) {
    var D = ctx.D, st = ctx.st;
    var q = function (v) { return String(v).replace(/["\\]/g, '\\$&'); };
    $('#cmp-metric').onchange = function (e) { state.metric = e.target.value; hoverIdx = -1; again('#cmp-metric'); };
    $('#cmp-period').onclick = function () {
      var end = rg.last;
      var presets = [7, 14, 30, 90].map(function (n) { return { id: String(n), label: n + ' дней', from: lastDays(rg, n), to: end }; });
      presets.push({ id: 'all', label: 'Всё время', from: rg.first, to: end });
      C.openRangePop($('#cmp-period'), {
        from: P.from, to: P.to, marks: rg.marks, presets: presets, active: state.preset,
        onPick: function (a, b, id) {
          state.preset = id; state.from = a; state.to = b;
          hoverIdx = -1;
          again('#cmp-period');
        }
      });
    };
    $$('[data-cmp]', vEl).forEach(function (b) {
      b.onclick = function () {
        var k = b.dataset.cmp;
        state[k] = k === 'line' ? +b.dataset.val : b.dataset.val;
        again('[data-cmp="' + k + '"][data-val="' + b.dataset.val + '"]');
      };
    });
    $$('[data-cat]', vEl).forEach(function (d) { d.ontoggle = function () { openCats[d.dataset.cat] = d.open; }; });
    $$('[data-avg]', vEl).forEach(function (b) {
      b.onclick = function () {
        var i = state.avg.indexOf(b.dataset.avg);
        if (i >= 0) state.avg.splice(i, 1); else state.avg.push(b.dataset.avg);
        again('[data-avg="' + b.dataset.avg + '"]');
      };
    });
    $$('[data-catall]', vEl).forEach(function (b) {
      b.onclick = function () {
        var gs = D.groups.filter(function (g) { return catOf(g, st).id === b.dataset.catall; });
        var on = !gs.every(isOn);
        gs.forEach(function (g) { pick(g, on); });
        openCats[b.dataset.catall] = true;
        again('[data-catall="' + b.dataset.catall + '"]');
      };
    });
    $$('[data-grp]', vEl).forEach(function (b) {
      var g = b.dataset.grp;
      b.onclick = function () { pick(g, !isOn(g)); again('[data-grp="' + q(g) + '"]'); };
      b.onmouseenter = function () { if (isOn(g)) paintHot(g); };
      b.onmouseleave = function () { paintHot(pinned); };
    });
    $('#sum-xlsx').onclick = function () {
      var gs = D.groups.filter(isOn);
      C.runExcelDownload($('#sum-xlsx'), {
        from: P.from, to: P.to,
        sections: ['tmr', 'forage', 'dm', 'intake', 'walk', 'manure', 'events', 'kepler'],
        filterGroups: gs.length > 0, groups: gs
      });
    };
  }

  // ---------- график ----------
  function scaleOf(ctx) {
    var vals = [];
    ctx.series.forEach(function (s) { s.v.forEach(function (x) { if (x !== null) vals.push(x); }); });
    var lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals), band = normBand(ctx);
    if (ctx.m.id === 'ref') lo = 0;
    if (band && ctx.m.id === 'ref') hi = Math.max(hi, band[1] * 1.2);
    var step = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500].filter(function (s) { return (hi - lo) / s <= 6; })[0] || 1000;
    lo = Math.floor(lo / step + 1e-9) * step;
    hi = Math.ceil(hi / step - 1e-9) * step;
    if (hi - lo < step) hi = lo + step;
    return { lo: lo, hi: hi, step: step, dec: step < 1 ? 1 : 0, band: band };
  }
  // Коридор нормы показываем, только если он общий для всех рядов.
  function normBand(ctx) {
    if (ctx.m.id === 'fill') return [40, 85];
    if (ctx.m.id !== 'ref') return null;
    var out = null, same = true;
    ctx.series.forEach(function (s) {
      s.groups.forEach(function (g) {
        if (s.avg && s.cat.id !== 'milk') { same = false; return; }
        if (s.avg) return;
        var n = T.intakeRefNormFor(T.groupTypeFor(g, ctx.st), ctx.st);
        if (!out) out = n;
        else if (out[0] !== n[0] || out[1] !== n[1]) same = false;
      });
    });
    if (!out && same) out = T.intakeRefNormFor('lact', ctx.st);
    return same ? out : null;
  }
  function pathOf(v, X, Y) {
    var d = '';
    v.forEach(function (x, i) { if (x !== null) d += (d ? 'L' : 'M') + X(i).toFixed(1) + ' ' + Y(x).toFixed(1); });
    return d;
  }

  function drawChart(box, ctx) {
    var W = Math.max(280, box.clientWidth), small = W < 560, H = small ? 300 : 380, n = ctx.dates.length, m = ctx.m;
    var sc = scaleOf(ctx), T0 = 12, B = 28, L = 42;
    var fits = ctx.series.length * 15 <= H - T0 - B;
    var labels = fits && !(small && ctx.series.length > 7);
    var longest = ctx.series.reduce(function (a, s) { return Math.max(a, s.short.length); }, 0);
    var R = labels ? Math.min(small ? 78 : 130, 26 + longest * 7) : 14;
    var X = function (i) { return n < 2 ? L + (W - L - R) / 2 : L + (W - L - R) * i / (n - 1); };
    var Y = function (v) { return T0 + (H - T0 - B) * (1 - (v - sc.lo) / (sc.hi - sc.lo)); };
    var h = '';
    if (sc.band) {
      var y1 = Y(Math.min(sc.hi, sc.band[1])), y0 = Y(Math.max(sc.lo, sc.band[0]));
      if (y0 > y1) h += '<rect x="' + L + '" y="' + y1.toFixed(1) + '" width="' + (W - L - R) + '" height="' + (y0 - y1).toFixed(1) + '" fill="var(--good)" opacity=".1"/>' +
        '<text x="' + (L + 6) + '" y="' + (y1 + 14).toFixed(1) + '" font-size="12" fill="var(--good)" stroke="var(--card)" stroke-width="3" paint-order="stroke">норма ' + T.fmt(sc.band[0], 1) + '–' + T.fmt(sc.band[1], 1) + ' %</text>';
    }
    for (var t = sc.lo; t <= sc.hi + 1e-9; t += sc.step) {
      h += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + Y(t).toFixed(1) + '" y2="' + Y(t).toFixed(1) + '" stroke="var(--soft)"/>' +
        '<text x="' + (L - 8) + '" y="' + (Y(t) + 4).toFixed(1) + '" text-anchor="end" font-size="12" fill="var(--muted)">' + num(t, sc.dec) + '</text>';
    }
    var each = Math.max(1, Math.ceil(n * 46 / (W - L - R)));
    for (var i = n - 1; i >= 0; i -= each) h += '<text x="' + X(i).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="12" fill="var(--muted)">' + shortDate(ctx.dates[i]) + '</text>';

    var showDots = Boolean(m.src) || n === 1, many = ctx.series.length > MARK_LIMIT;
    ctx.series.slice().reverse().forEach(function (s) {
      h += '<g class="cmp-line" data-key="' + esc(s.key) + '"><path d="' + pathOf(s.v, X, Y) + '" fill="none" stroke="' + s.color + '" stroke-width="' + (s.avg ? 3 : 2) + '" stroke-dasharray="' + s.dash + '" stroke-linejoin="round" stroke-linecap="' + (s.dash ? 'butt' : 'round') + '"/>';
      s.v.forEach(function (v, k) {
        if (v === null) return;
        var x = X(k), y = Y(v), mk = s.marks && s.marks[k];
        if (m.id === 'dmi' && mk && mk.dm) h += '<circle class="cmp-mark" cx="' + x.toFixed(1) + '" cy="' + y.toFixed(1) + '" r="5" fill="var(--card)" stroke="' + s.color + '" stroke-width="2"/>';
        else if (m.ref && mk && mk.zero && state.zeros !== 'skip') h += '<path class="cmp-mark" d="M' + (x - 3.5).toFixed(1) + ' ' + (y - 3.5).toFixed(1) + 'l7 7m0 -7l-7 7" stroke="' + s.color + '" stroke-width="2"/>';
        else if (showDots) h += '<circle cx="' + x.toFixed(1) + '" cy="' + y.toFixed(1) + '" r="4" fill="' + s.color + '" stroke="var(--card)" stroke-width="2"/>';
      });
      h += '</g>';
    });
    if (labels) {
      var ends = ctx.series.map(function (s) {
        var k = n - 1;
        while (k > 0 && s.v[k] === null) k--;
        return { s: s, y: Y(s.v[k]) };
      }).sort(function (a, b) { return a.y - b.y; });
      ends.forEach(function (e, k) { if (k && e.y < ends[k - 1].y + 15) e.y = ends[k - 1].y + 15; });
      var over = ends[ends.length - 1].y - (H - B);
      if (over > 0) for (var j = ends.length - 1, lim = H - B; j >= 0; j--) { ends[j].y = Math.min(ends[j].y, lim); lim = ends[j].y - 15; }
      ends.forEach(function (e) {
        h += '<g class="cmp-line cmp-lbl" data-key="' + esc(e.s.key) + '"><line x1="' + (W - R + 6) + '" x2="' + (W - R + 18) + '" y1="' + e.y.toFixed(1) + '" y2="' + e.y.toFixed(1) + '" stroke="' + e.s.color + '" stroke-width="3" stroke-dasharray="' + e.s.dash + '"/>' +
          '<text x="' + (W - R + 22) + '" y="' + (e.y + 4).toFixed(1) + '" font-size="12" fill="var(--ink)">' + esc(e.s.short) + '</text></g>';
      });
    }
    h += '<line id="cmp-cross" y1="' + T0 + '" y2="' + (H - B) + '" stroke="var(--muted)" visibility="hidden"/>';
    box.innerHTML = '<svg class="cmp-svg' + (many ? ' is-many' : '') + '" id="cmp-svg" viewBox="0 0 ' + W + ' ' + H + '" width="' + W + '" height="' + H + '" tabindex="0" role="img" aria-label="' + esc(m.label) + '. Стрелки влево и вправо переключают дни, все цифры есть в таблице ниже.">' + h + '</svg><div class="cmp-tip" id="cmp-tip" hidden></div>';

    var svg = $('#cmp-svg', box), tip = $('#cmp-tip', box), cross = $('#cmp-cross', box);
    var showTip = function (k, hot) {
      hoverIdx = k;
      if (k < 0 || k >= n) { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); paintHot(pinned); return; }
      var x = X(k);
      cross.setAttribute('x1', x); cross.setAttribute('x2', x); cross.setAttribute('visibility', 'visible');
      var rows = ctx.series.filter(function (s) { return s.v[k] !== null; }).sort(function (a, b) { return (b.avg ? 1 : 0) - (a.avg ? 1 : 0) || b.v[k] - a.v[k]; });
      var key = hot || pinned;
      tip.innerHTML = '<b class="cmp-tip-d">' + esc(T.ruDate(ctx.dates[k])) + '</b><div class="cmp-tip-rows' + (rows.length > 20 ? ' is-three' : (rows.length > 10 ? ' is-two' : '')) + '">' + (rows.length ? rows.map(function (s) {
        var mk = s.marks && s.marks[k], extra = '';
        if (m.id === 'dmi' && mk && mk.dm) extra = 'СВ ' + T.fmt(mk.dm[0], 1) + '→' + T.fmt(mk.dm[1], 1) + ' %';
        else if (m.ref && m.id !== 'ref' && mk && mk.zero) extra = 'остаток 0';
        return '<div' + (s.key === key ? ' class="is-hot"' : '') + '><svg width="14" height="8" aria-hidden="true"><line x1="0" y1="4" x2="14" y2="4" stroke="' + s.color + '" stroke-width="3" stroke-dasharray="' + s.dash + '"/></svg><span>' + esc(s.short) + (extra ? ' <small>' + esc(extra) + '</small>' : '') + '</span><b>' + num(s.v[k], m.dec) + '</b></div>';
      }).join('') : '<div>Данных нет</div>') + '</div>';
      tip.hidden = false;
      var tw = tip.offsetWidth, left = x + 14;
      if (left + tw > W - 4) left = x - 14 - tw;
      tip.style.left = Math.max(0, Math.min(left, W - tw)) + 'px';
      paintHot(key);
    };
    var at = function (e) {
      var r = svg.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top;
      var k = n < 2 ? 0 : Math.max(0, Math.min(n - 1, Math.round((px - L) / (W - L - R) * (n - 1)))), best = '', bd = 18;
      ctx.series.forEach(function (s) { if (s.v[k] === null) return; var d = Math.abs(Y(s.v[k]) - py); if (d < bd) { bd = d; best = s.key; } });
      return { k: k, key: best };
    };
    svg.onpointermove = function (e) { var a = at(e); showTip(a.k, a.key); };
    svg.onpointerdown = function (e) { var a = at(e); showTip(a.k, a.key); };
    svg.onpointerleave = function (e) { if (e.pointerType === 'mouse') showTip(-1); };
    svg.onclick = function (e) {
      var lbl = e.target.closest && e.target.closest('.cmp-lbl'), a = at(e), key = lbl ? lbl.dataset.key : a.key;
      pinned = key && key !== pinned ? key : '';
      paintHot(pinned);
    };
    svg.onkeydown = function (e) {
      if (e.key === 'Escape') { pinned = ''; showTip(-1); return; }
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      showTip(Math.max(0, Math.min(n - 1, (hoverIdx < 0 ? n : hoverIdx) + (e.key === 'ArrowLeft' ? -1 : 1))));
    };
    if (hoverIdx >= 0) showTip(hoverIdx); else paintHot(pinned);
  }

  // Подсветить один ряд, остальные приглушить.
  function paintHot(key) {
    var svg = $('#cmp-svg');
    if (svg) {
      var any = false;
      $$('.cmp-line', svg).forEach(function (el) { var on = Boolean(key) && el.dataset.key === key; if (on) any = true; el.classList.toggle('is-hot', on); });
      svg.classList.toggle('has-hot', any);
    }
    $$('#cmp-tbl tr[data-key]').forEach(function (tr) { tr.classList.toggle('is-hot', Boolean(key) && tr.dataset.key === key); });
  }

  // Мини-графики с общей шкалой: группа цветом, среднее своей категории — серым.
  function drawMinis(box, ctx) {
    var m = ctx.m, n = ctx.dates.length, sc = scaleOf(ctx), dates = ctx.dates;
    var items = ctx.series.filter(function (s) { return !s.avg; }), base = {};
    if (!items.length) items = ctx.series;
    CATS.forEach(function (cat) {
      var gs = ctx.D.groups.filter(function (g) { return catOf(g, ctx.st) === cat; });
      if (items.some(function (s) { return !s.avg && catOf(s.key, ctx.st) === cat; })) base[cat.id] = smooth(daily(ctx.D, m, gs, dates, ctx.st), state.line);
    });
    Object.keys(base).forEach(function (k) { base[k].forEach(function (x) { if (x !== null) { sc.lo = Math.min(sc.lo, x); sc.hi = Math.max(sc.hi, x); } }); });
    var cols = Math.max(1, Math.floor((box.clientWidth + 10) / 230)), w = Math.floor((box.clientWidth - 10 * (cols - 1)) / cols) - 22, h = 96;
    var X = function (i) { return n < 2 ? w / 2 : 4 + (w - 8) * i / (n - 1); };
    var Y = function (v) { return 6 + (h - 12) * (1 - (v - sc.lo) / (sc.hi - sc.lo)); };
    box.style.gridTemplateColumns = 'repeat(' + cols + ', minmax(0, 1fr))';
    box.innerHTML = items.map(function (s, k) {
      var avgLine = s.avg ? null : base[catOf(s.key, ctx.st).id], all = agg(ctx.D, m, s.groups, dates, ctx.st).v;
      return '<figure class="cmp-mini" data-mini="' + k + '"><figcaption><b>' + (s.avg ? esc(s.name) : '<a href="#/group/' + encodeURIComponent(s.key) + '">' + esc(s.name) + '</a>') + '</b><span><b class="mv">' + num(all, m.dec) + '</b> <small class="muted">в среднем</small></span></figcaption>' +
        '<svg viewBox="0 0 ' + w + ' ' + h + '" width="' + w + '" height="' + h + '" role="img" aria-label="' + esc(s.name + ': ' + m.label) + '">' +
        '<line x1="0" x2="' + w + '" y1="' + (h - 1) + '" y2="' + (h - 1) + '" stroke="var(--line)"/>' +
        (avgLine ? '<path d="' + pathOf(avgLine, X, Y) + '" fill="none" stroke="var(--muted)" stroke-width="1.5" opacity=".55"/>' : '') +
        '<path d="' + pathOf(s.v, X, Y) + '" fill="none" stroke="var(--green-2)" stroke-width="2.2" stroke-linejoin="round"/>' +
        s.v.map(function (v, i) { return v !== null && (m.src || n === 1) ? '<circle cx="' + X(i).toFixed(1) + '" cy="' + Y(v).toFixed(1) + '" r="3.5" fill="var(--green-2)"/>' : ''; }).join('') +
        '<line class="mc" y1="4" y2="' + (h - 2) + '" stroke="var(--muted)" visibility="hidden"/><circle class="md" r="4" fill="var(--green-2)" stroke="var(--card)" stroke-width="2" visibility="hidden"/></svg></figure>';
    }).join('') + '<p class="small muted cmp-minis-note">Шкала у всех одна: от ' + num(sc.lo, sc.dec) + ' до ' + num(sc.hi, sc.dec) + '. Серая линия — среднее по своей категории. Наведите на день, чтобы увидеть его цифры у всех групп.</p>';
    var show = function (i) {
      $$('.cmp-mini', box).forEach(function (f, k) {
        var s = items[k], v = i < 0 ? null : s.v[i], mc = $('.mc', f), md = $('.md', f), on = i >= 0;
        mc.setAttribute('visibility', on ? 'visible' : 'hidden');
        if (on) { mc.setAttribute('x1', X(i)); mc.setAttribute('x2', X(i)); }
        md.setAttribute('visibility', T.isNum(v) ? 'visible' : 'hidden');
        if (T.isNum(v)) { md.setAttribute('cx', X(i)); md.setAttribute('cy', Y(v)); }
        $('.mv', f).textContent = on ? num(v, m.dec) : num(agg(ctx.D, m, s.groups, dates, ctx.st).v, m.dec);
        $('figcaption small', f).textContent = on ? shortDate(dates[i]) : 'в среднем';
      });
    };
    $$('.cmp-mini svg', box).forEach(function (svg) {
      svg.onpointermove = svg.onpointerdown = function (e) {
        var r = svg.getBoundingClientRect();
        show(n < 2 ? 0 : Math.max(0, Math.min(n - 1, Math.round((e.clientX - r.left - 4) / (r.width - 8) * (n - 1)))));
      };
      svg.onpointerleave = function (e) { if (e.pointerType === 'mouse') show(-1); };
    });
  }

  // ---------- таблица ----------
  function drawTable(box, ctx) {
    var m = ctx.m, D = ctx.D, st = ctx.st, dates = ctx.dates, n = dates.length, half = Math.floor(n / 2);
    var d1 = dates.slice(0, half), d2 = dates.slice(n - half);
    var span = function (a) { return shortDate(a[0]) + (a.length > 1 ? '–' + shortDate(a[a.length - 1]) : ''); };
    var catAvg = {};
    CATS.forEach(function (cat) { catAvg[cat.id] = agg(D, m, D.groups.filter(function (g) { return catOf(g, st) === cat; }), dates, st).v; });
    var rows = ctx.series.map(function (s, i) {
      var a = half ? agg(D, m, s.groups, d1, st).v : null, b = half ? agg(D, m, s.groups, d2, st).v : null, all = agg(D, m, s.groups, dates, st).v;
      var diff = a !== null && b !== null ? (m.pct || m.id === 'heads' || m.id === 'score' ? b - a : (a ? (b / a - 1) * 100 : null)) : null;
      var base = s.avg ? null : catAvg[catOf(s.key, st).id];
      return { s: s, i: i, name: i, avg: all, a: a, b: b, diff: diff, dev: base !== null && all !== null ? all - base : null };
    });
    var cmp = function (x, y) {
      if (state.sort === 'name') return (x.i - y.i) * (state.desc ? -1 : 1);
      var u = x[state.sort], w = y[state.sort];
      if (u === null || w === null) return (u === null ? 1 : 0) - (w === null ? 1 : 0);
      return (u - w) * (state.desc ? -1 : 1);
    };
    rows = rows.filter(function (r) { return r.s.avg; }).concat(rows.filter(function (r) { return !r.s.avg; }).sort(cmp));
    var bins = [], aDec = Math.max(1, m.dec); // средние — с десятыми, чтобы разница сходилась
    if (n >= WEEK_FROM) for (var e = n; e > 0; e -= 7) bins.unshift(dates.slice(Math.max(0, e - 7), e));
    else bins = dates.map(function (d) { return [d]; });
    var dUnit = m.pct ? ' п.п.' : (m.id === 'heads' ? ' гол.' : (m.id === 'score' ? '' : ' %'));
    var cols = [['name', 'Группа', ''], ['avg', 'В среднем', 'За весь период']];
    if (rows.some(function (r) { return !r.s.avg; })) cols.push(['dev', 'К среднему', 'Разница со средним по своей категории: дойные, сухостой или молодняк']);
    if (half) cols.push(['a', span(d1), 'Первая половина периода'], ['b', span(d2), 'Вторая половина периода'], ['diff', 'Изменение', 'Вторая половина периода к первой']);
    box.innerHTML = '<div class="card-head"><h2>Цифры</h2><span class="small muted">' + (n >= WEEK_FROM ? 'справа — по неделям' : 'справа — по дням') + '</span></div>' +
      '<div class="tbl-wrap"><table class="cmp-tbl"><thead><tr>' + cols.map(function (c) {
        var on = state.sort === c[0];
        return '<th' + (c[0] === 'name' ? ' class="l"' : '') + ' aria-sort="' + (on ? (state.desc ? 'descending' : 'ascending') : 'none') + '"><button type="button" class="th-flt-btn" data-sort="' + c[0] + '"' + (c[2] ? ' title="' + c[2] + '"' : '') + '>' + c[1] + (on ? (state.desc ? ' ↓' : ' ↑') : '') + '</button></th>';
      }).join('') + bins.map(function (b, k) { return '<th' + (k ? '' : ' class="cmp-first"') + '>' + (n >= WEEK_FROM ? 'с ' : '') + shortDate(b[0]) + '</th>'; }).join('') + '</tr></thead><tbody>' +
      rows.map(function (r) {
        return '<tr data-key="' + esc(r.s.key) + '"' + (r.s.avg ? ' class="is-avg"' : '') + '><td class="l"><svg width="14" height="8" aria-hidden="true"><line x1="0" y1="4" x2="14" y2="4" stroke="' + r.s.color + '" stroke-width="3" stroke-dasharray="' + r.s.dash + '"/></svg> ' +
          (r.s.avg ? '<b>' + esc(r.s.name) + '</b>' : '<a href="#/group/' + encodeURIComponent(r.s.key) + '">' + esc(r.s.name) + '</a>') + '</td>' +
          cols.slice(1).map(function (c) {
            if (c[0] === 'diff') return '<td><b>' + (r.diff === null ? '—' : sgn(r.diff, 1) + dUnit) + '</b></td>';
            if (c[0] === 'dev') return '<td>' + (r.dev === null ? '' : sgn(r.dev, aDec)) + '</td>';
            return '<td>' + (c[0] === 'avg' ? '<b>' + num(r.avg, aDec) + '</b>' : num(r[c[0]], aDec)) + '</td>';
          }).join('') +
          bins.map(function (b, k) {
            var v = b.length === 1 ? r.s.raw[dates.indexOf(b[0])] : agg(D, m, r.s.groups, b, st).v;
            return '<td class="muted' + (k ? '' : ' cmp-first') + '">' + (v === null ? '' : num(v, m.dec)) + '</td>';
          }).join('') + '</tr>';
      }).join('') + '</tbody></table></div>' +
      '<p class="small muted" style="margin:8px 0 0">' + (m.src ? 'Среднее — по числу замеров.' : (m.id === 'heads' || m.id === 'fill' ? 'Среднее — по дням.' : (m.pct ? 'Проценты взвешены по розданному корму.' : 'Показатели на голову взвешены по поголовью.'))) + '</p>';
    $$('[data-sort]', box).forEach(function (b) {
      b.onclick = function () {
        var k = b.dataset.sort;
        if (state.sort === k) state.desc = !state.desc; else { state.sort = k; state.desc = k !== 'name'; }
        drawTable(box, ctx);
        paintHot(pinned);
        var f = $('[data-sort="' + k + '"]', box);
        if (f) f.focus();
      };
    });
    $$('tr[data-key]', box).forEach(function (tr) {
      tr.onmouseenter = function () { paintHot(tr.dataset.key); };
      tr.onmouseleave = function () { paintHot(pinned); };
    });
  }

  V.viewCompare = viewCompare;
})(window);
