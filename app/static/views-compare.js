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
    { id: 'dmi', label: 'Съедено СВ на голову, кг', dec: 1, ref: true, jumps: true, get: function (c) { return T.isNum(c.dmi) ? [c.dmi * c.row.heads, c.row.heads] : null; } },
    { id: 'asfed', label: 'Съедено корма на голову, кг', dec: 1, ref: true, jumps: true, get: function (c) { return T.isNum(c.asfed) ? [c.asfed * c.row.heads, c.row.heads] : null; } },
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

  // Причины скачка: у каждой свой знак. Порядок — как в подписи под графиком.
  var CAUSES = [
    { id: 'feed', label: 'раздача', hint: 'Корма на голову раздали заметно больше или меньше обычного.' },
    { id: 'appetite', label: 'остаток', hint: 'Раздача объясняет скачок хуже, чем остаток: съели больше или меньше обычного.' },
    { id: 'heads', label: 'поголовье', hint: 'Голов стало больше или меньше, а корма раздали почти столько же.' },
    { id: 'calc', label: 'СВ корма', hint: 'Изменили СВ корма в ведомости. Сдвинулся расчёт, а не аппетит.' }
  ];
  var TAPE = [['mixer', 'Миксер сменился'], ['oper', 'Механизатор сменился'], ['dm', 'СВ корма изменили'], ['events', 'Журнал']];

  var state = null;
  var hoverIdx = -1, pinned = '', onResize = null;
  var zoom = null, lastDay = '';       // видимое окно {a, b} в днях календаря (null — весь период) и последний выбранный день
  var card = null, draft = null;       // открытый день {date, group} и недописанное событие
  var onPin = null;                    // перерисовать то, что зависит от выделенной группы

  C.onReset(function () {
    hoverIdx = -1;
    pinned = '';
    zoom = null; lastDay = '';
    card = null; draft = null;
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
    idx = { by: by, groups: order, jumps: {}, facts: {}, events: null };
    idxVer = S.dataVer();
    return idx;
  }

  // Скачки потребления группы по дням: {дата: разбор}. m — «СВ на голову» или «корм на голову».
  function jumpsOf(D, m, g) {
    var k = m.id + '|' + state.zeros + '|' + g;
    if (!D.jumps[k]) {
      var days = D.by.intake[g] || {}, list = [], map = {};
      Object.keys(days).forEach(function (d) { list = list.concat(days[d]); });
      T.intakeJumps(list, { metric: m.id, skipZeros: state.zeros === 'skip' }).forEach(function (j) { map[j.date] = j; });
      D.jumps[k] = map;
    }
    return D.jumps[k];
  }
  // Что в этот день было у группы: миксер, механизатор, СВ корма — и на что сменилось. Прошлое значение ищем не дальше недели.
  function factsOf(D, g, st) {
    if (D.facts[g]) return D.facts[g];
    var days = D.by.intake[g] || {}, out = {}, last = {};
    var mixKey = function (x) { return x.split(',').map(T.mixerKey).sort().join(','); };
    Object.keys(days).sort().forEach(function (d) {
      var row = days[d][days[d].length - 1].row, mixer = T.localMixer(row.mixer || '', st), f = { row: row, mixer: mixer, oper: mixer ? S.shiftOper(d, mixer) : '' };
      var was = function (k) { return last[k] && T.dayNum(d) - T.dayNum(last[k].d) <= 7 ? last[k].v : null; };
      if (f.mixer && was('mixer') && mixKey(was('mixer')) !== mixKey(f.mixer)) f.mixerWas = was('mixer');
      if (f.oper && was('oper') && was('oper') !== f.oper) f.operWas = was('oper');
      if (was('dm') !== null && Math.abs(row.dm - was('dm')) >= 2 - 1e-9) f.dmWas = was('dm');
      if (f.mixer) last.mixer = { d: d, v: f.mixer };
      if (f.oper) last.oper = { d: d, v: f.oper };
      last.dm = { d: d, v: row.dm };
      out[d] = f;
    });
    return (D.facts[g] = out);
  }
  // Записи журнала за день; g — только общие и относящиеся к этой группе.
  function eventsOn(D, d, groups) {
    if (!D.events) {
      D.events = {};
      S.events().forEach(function (r) { (D.events[r.data.date] = D.events[r.data.date] || []).push(r.data); });
    }
    return (D.events[d] || []).filter(function (e) {
      return !e.groups || !e.groups.length || e.groups.some(function (g) { return groups.indexOf(g) >= 0; });
    });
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

  // Значения по дням. Средняя по набору рисуется, если за день есть данные хотя бы по 60 % групп, у которых они бывают за период.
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
  function setPin(key) {
    pinned = key;
    paintHot(pinned);
    if (onPin) onPin();
  }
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
      tall: Boolean(s && s.tall === true),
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
    var lineOf = function (s, w) {
      return '<svg width="' + (w || 18) + '" height="8" aria-hidden="true"><line x1="0" y1="4" x2="' + (w || 18) + '" y2="4" stroke="' + s.color + '" stroke-width="3" stroke-dasharray="' + (s.dash || '') + '"/></svg>';
    };
    var seg = function (key, items, label) {
      return '<div class="field"><span>' + label + '</span><div class="seg" role="group" aria-label="' + label + '">' + items.map(function (it) {
        var on = String(state[key]) === String(it[0]);
        return '<button type="button" data-cmp="' + key + '" data-val="' + it[0] + '"' + (on ? ' class="is-on"' : '') + ' aria-pressed="' + on + '">' + it[1] + '</button>';
      }).join('') + '</div></div>';
    };

    var cats = CATS.map(function (cat) { return { cat: cat, label: cat.label, groups: D.groups.filter(function (g) { return catOf(g, st) === cat; }) }; })
      .filter(function (x) { return x.groups.length; });
    var picked = D.groups.filter(isOn);
    // Надпись на кнопке выбора: «Дойные (12)», «Гр 1, Гр 2» или «9 из 30»; средние — отдельно.
    var pickTxt = function () {
      var set = cats.filter(function (x) { return C.sameSet(x.groups, picked); })[0];
      var avg = cats.filter(function (x) { return state.avg.indexOf(x.cat.id) >= 0; });
      var txt = !picked.length ? '' : (picked.length === D.groups.length ? 'Все (' + picked.length + ')' : (set ? set.label + ' (' + picked.length + ')'
        : (picked.length < 3 ? picked.join(', ') : picked.length + ' из ' + D.groups.length)));
      var avgTxt = !avg.length ? '' : (avg.length > 1 ? 'средние (' + avg.length + ')' : (set === avg[0] ? 'среднее' : avg[0].cat.short.toLowerCase()));
      return [txt, avgTxt].filter(Boolean).join(' + ') || 'не выбраны';
    };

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
    var w3 = state.line === 3 && !m.src;      // редкие замеры не сглаживаем: за три дня их почти всегда один
    series.forEach(function (s) {
      s.raw = daily(D, m, s.groups, dates, st);
      s.v = smooth(s.raw, w3 ? 3 : 1);
      if (s.avg) return;
      s.marks = dates.map(function (d, i) {
        var c = ((D.by.intake[s.key] || {})[d] || [])[0], prev = i && ((D.by.intake[s.key] || {})[dates[i - 1]] || [])[0];
        if (!c) return null;
        var jump = prev && Math.abs(c.row.dm - prev.row.dm) >= 2;
        return { zero: c.row.ref === 0, dm: jump ? [prev.row.dm, c.row.dm] : null };
      });
      if (m.jumps) {
        var js = jumpsOf(D, m, s.key);
        s.jumps = dates.map(function (d, i) { return s.v[i] !== null && js[d] && js[d].mark ? js[d] : null; });
      }
    });
    var drawn = series.filter(function (s) { return s.v.some(function (x) { return x !== null; }); });

    var notes = [], many = drawn.length > MARK_LIMIT && state.view === 'one', each = state.view === 'each';
    var touch = root.matchMedia && root.matchMedia('(hover: none)').matches;
    if (m.jumps && !each && drawn.length) notes.push('Нажмите на знак или день, чтобы увидеть разбор.' + (many ? ' Чтобы выделить группу, нажмите на её название.' : ''));
    else if (many) notes.push(touch ? 'Нажмите на линию или название, чтобы выделить группу.' : 'Наведите на линию или название, чтобы выделить группу; нажатие закрепит выделение.');
    if (w3) notes.push('Линия сглажена: каждая точка — среднее за этот день и два предыдущих. В таблице цифры за сами дни.');
    var zeroN = 0, refN = 0;
    if (m.ref) picked.forEach(function (g) {
      dates.forEach(function (d) { ((D.by.intake[g] || {})[d] || []).forEach(function (c) { if (T.isNum(c.row.ref)) { refN++; if (c.row.ref === 0) zeroN++; } }); });
    });
    // Условные знаки графика: рисунок и короткая подпись, подробности — в подсказке.
    var signs = [], draw = function (inner) { return '<svg width="22" height="14" viewBox="0 0 22 14" aria-hidden="true">' + inner + '</svg>'; };
    var flat = function (color, wd) { return '<line x1="0" x2="22" y1="7" y2="7" stroke="' + color + '" stroke-width="' + wd + '"/>'; };
    if (each) {
      if (picked.length) signs.push([draw(flat('var(--green-2)', 2.5)), 'группа', ''], [draw(flat('var(--muted)', 1.5)), 'среднее по категории', 'Дойные сравниваются с дойными, сухостой — с сухостоем, молодняк — с молодняком.']);
    } else {
      if (zeroN && state.zeros !== 'skip' && !m.jumps) {
        signs.push([draw(flat('var(--muted)', 2) + '<path d="M7 3l8 8m0 -8l-8 8" stroke="var(--muted)" stroke-width="2"/>'), 'остаток 0 кг',
          'Дней с нулевым остатком: ' + zeroN + ' из ' + refN + '. Ноль может означать и «съели всё», и «не взвешивали».' + (many ? ' Знак виден у выделенной группы.' : '')]);
      }
    }
    if (zeroN && state.zeros === 'skip') notes.push('Пропущены дни с нулевым остатком: ' + zeroN + ' из ' + refN + '.');
    var signsOf = function (arr) {
      return arr.map(function (x) {
        return x[2] ? '<button type="button" class="cmp-sign has-hint" data-hint="' + esc(x[2]) + '" aria-label="' + esc(x[1] + '. ' + x[2]) + '">' + x[0] + '<span>' + x[1] + '</span></button>'
          : '<span class="cmp-sign">' + x[0] + '<span>' + x[1] + '</span></span>';
      }).join('');
    };
    // Знаки причин: только те, что сейчас есть на графике. Когда линий много — у выделенной группы.
    var jumpSigns = function () {
      var seen = {}, pale = false, own = many && drawn.some(function (s) { return s.key === pinned && s.jumps; });
      drawn.forEach(function (s) {
        if (s.jumps && (!own || s.key === pinned)) s.jumps.forEach(function (j) { if (j) { seen[j.kind] = true; if (j.doubt) pale = true; } });
      });
      var tail = many && !own ? ' Знак виден у выделенной группы.' : '', out = CAUSES.filter(function (c) { return seen[c.id]; }).map(function (c) {
        return [draw(flat('var(--muted)', 2) + markSvg(c.id, 11, 7, 'var(--muted)', false)), c.label, c.hint + tail];
      });
      if (pale) out.push([draw(flat('var(--muted)', 2) + markSvg('appetite', 11, 7, 'var(--muted)', true)), 'бледный — проверьте остаток',
        'Вывод держится на нулевом остатке, а ноль может означать и «съели всё», и «не взвешивали». Дней с нулём: ' + zeroN + ' из ' + refN + '.' + tail]);
      return out.length ? '<span class="cmp-sign">Почему скачок:</span>' + signsOf(out) : '';
    };
    var signsHtml = signsOf(signs);
    var btn = function (attrs, on, hint, icon) {
      return '<button type="button" class="cmp-tool has-hint' + (on ? ' is-on' : '') + '" ' + attrs + ' data-hint="' + esc(hint) + '" aria-label="' + esc(hint) + '">' +
        '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + icon + '</svg></button>';
    };
    var tool = function (key, val, on, hint, icon) { return btn('data-cmp="' + key + '" data-val="' + val + '"', on, hint, icon); };
    var how = each ? '' : (touch ? '. Можно двумя пальцами на графике' : '. Можно колесом мыши с клавишей Ctrl');
    var toolsHtml = (dates.length > ZOOM_MIN ? btn('data-zoom="all"', false, 'Показать весь период', '<path d="M3 5v14M21 5v14M7 12h10M10 9l-3 3l3 3M14 9l3 3l-3 3"/>') +
        btn('data-zoom="out"', false, 'Показать больше дней', '<path d="M5 12h14"/>') + btn('data-zoom="in"', false, 'Приблизить: меньше дней, но крупнее' + how, '<path d="M5 12h14M12 5v14"/>') : '') +
      (m.src ? '' : tool('line', w3 ? 1 : 3, w3, w3 ? 'Сглаживание включено: точка — среднее за 3 дня. Нажмите, чтобы показать каждый день.' : 'Сгладить скачки: каждая точка станет средним за 3 дня',
        '<path d="M2 17l4 -11l4 12l4 -13l4 11l4 -8" stroke-width="1.5" opacity=".45"/><path d="M2 14c4 0 6 -4 10 -3s6 1 10 -2" stroke-width="2.8"/>')) +
      (each ? '' : tool('tall', state.tall ? 0 : 1, state.tall, state.tall ? 'График высокий. Нажмите, чтобы вернуть обычную высоту.' : 'Сделать график выше: линии не так слипаются', '<path d="M12 3v18M8 7l4 -4l4 4M8 17l4 4l4 -4"/>')) +
      (each ? tool('view', 'one', false, 'Показать все группы на одном графике', '<path d="M4 4v16h16"/><path d="M7 15l4 -5l3 3l6 -7"/><path d="M7 11l4 3l3 -5l6 4"/>')
        : tool('view', 'each', false, 'Показать отдельный график для каждой группы', '<rect x="3" y="3" width="8" height="8" rx="1.5"/><rect x="13" y="3" width="8" height="8" rx="1.5"/><rect x="3" y="13" width="8" height="8" rx="1.5"/><rect x="13" y="13" width="8" height="8" rx="1.5"/>'));

    // Что в изменении СВ на голову дала правка СВ корма в ведомости, а что — количество корма.
    var dmNote = '';
    if (m.id === 'dmi' && dates.length > 3) {
      var who = D.groups.filter(isOn), whoTxt = 'По выбранным группам', hf = Math.floor(dates.length / 2);
      if (!who.length && drawn.length) { who = drawn[0].groups; whoTxt = drawn[0].name; }
      var pair = function (id) { var mm = metricOf(id); return [agg(D, mm, who, dates.slice(0, hf), st).v, agg(D, mm, who, dates.slice(dates.length - hf), st).v]; };
      dmNote = T.dmShiftText(pair('dm'), pair('asfed'), pair('dmi'));
      if (dmNote) dmNote = whoTxt + ', вторая половина периода против первой. ' + dmNote;
    }

    var pTxt = shortDate(P.from) + ' – ' + shortDate(P.to) + ' · ' + daysWord(dates.length);
    vEl.innerHTML = '<div class="fade-in">' + headHtml +
      '<div class="card cmp-ctl"><div class="cmp-top">' +
        '<label class="field cmp-metric"><span>Показатель</span><select id="cmp-metric"><optgroup label="Каждый день">' + metricOpts(false) + '</optgroup><optgroup label="Редкие замеры">' + metricOpts(true) + '</optgroup></select></label>' +
        '<div class="field cmp-period"><span id="cmp-per-l">Период</span><button type="button" class="h-flt-btn" id="cmp-period" aria-haspopup="dialog" aria-expanded="false" aria-labelledby="cmp-per-l cmp-per-t"><span id="cmp-per-t">' + esc(pTxt) + '</span><span class="th-flt-caret" aria-hidden="true">▼</span></button></div>' +
        '<div class="field cmp-groups"><span id="cmp-grp-l">Группы на графике</span><button type="button" class="h-flt-btn" id="cmp-groups" aria-haspopup="dialog" aria-expanded="false" aria-labelledby="cmp-grp-l cmp-grp-t"><span id="cmp-grp-t">' + esc(pickTxt()) + '</span><span class="th-flt-caret" aria-hidden="true">▼</span></button></div>' +
        (m.ref && (zeroN || state.zeros === 'skip') ? seg('zeros', [['keep', 'Учитывать'], ['skip', 'Пропускать']], 'Нулевые остатки') : '') +
      '</div></div>' +
      '<div class="card"><div class="card-head"><h2>' + esc(m.label) + '</h2><span class="small muted cmp-when">' + esc(pTxt) + ' <b id="cmp-seen"></b></span>' + (drawn.length ? '<div class="cmp-tools">' + toolsHtml + '</div>' : '') + '</div>' +
        (drawn.length ? '<div id="cmp-plot" class="' + (state.view === 'each' ? 'cmp-minis' : 'cmp-plot') + '"></div>' : '<div class="empty"><b>' + (series.length ? 'За этот период данных нет' : 'Группы не выбраны') + '</b>' + (series.length ? 'Выберите другой период или показатель.' : 'Откройте «Группы на графике» и отметьте нужные.') + '</div>') +
        (drawn.length ? '<div class="cmp-legend"><div id="cmp-names" class="cmp-names"></div>' + (signsHtml || (m.jumps && !each) ? '<div class="cmp-signs" id="cmp-signs">' + signsHtml + '</div>' : '') + '</div>' : '') +
        '<div id="cmp-card"></div>' +
        (dmNote ? '<div class="warn-inline" style="margin:10px 0 0"><span>' + esc(dmNote) + '</span></div>' : '') +
        (notes.length ? '<p class="small muted" style="margin:8px 0 0">' + notes.map(esc).join(' ') + '</p>' : '') + '</div>' +
      (drawn.length ? '<div class="card" id="cmp-tbl"></div>' : '') + '</div>';

    var ctx = { D: D, m: m, st: st, dates: dates, series: drawn, cats: cats, lineOf: lineOf, w: w3 ? 3 : 1 };
    fitWin(ctx);
    if (pinned && !drawn.some(function (s) { return s.key === pinned; })) pinned = '';
    // Карточка живёт, пока её день и группа на графике. С недописанным событием не закрывается сама.
    if (card && !C.dirtyForm && (each || dates.indexOf(card.date) < 0 || !drawn.some(function (s) { return s.key === card.group; }))) { card = null; draft = null; }
    onPin = !each && drawn.length ? function () {
      var el = $('#cmp-signs'), html = m.jumps ? jumpSigns() : '';
      if (m.jumps && el && el.innerHTML !== html) el.innerHTML = html;
      if (ctx.tape) ctx.tape();
    } : null;
    if (drawn.length) {
      var paintPlot = function () { if (state.view === 'each') drawMinis($('#cmp-plot'), ctx); else drawChart($('#cmp-plot'), ctx); };
      paintPlot();
      if (onPin) onPin();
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
    paintCard(ctx);
  }

  // Перерисовать экран, не теряя места на странице и фокуса.
  function again(focusSel) {
    save();
    var y = root.scrollY;
    viewCompare();
    $$('.fade-in', C.getView()).forEach(function (el) { el.classList.remove('fade-in'); });      // появление — только при открытии экрана
    root.scrollTo(0, y);
    var el = focusSel && $(focusSel, C.getView());
    if (el) el.focus({ preventScroll: true });
  }

  // Подсказка после нажатия закрывала бы график: снова появится, когда на значок наведут ещё раз.
  function hushHint(tool) {
    if (!tool) return;
    tool.classList.add('hint-off');
    tool.onmouseleave = function () { tool.classList.remove('hint-off'); };
  }

  function bindControls(vEl, ctx, P, rg) {
    var D = ctx.D, st = ctx.st, m = ctx.m;
    $('#cmp-metric').onchange = function (e) { state.metric = e.target.value; hoverIdx = -1; again('#cmp-metric'); };
    $('#cmp-period').onclick = function () {
      var end = rg.last;
      var presets = [7, 14, 30, 90].map(function (n) { return { id: String(n), label: n + ' дней', from: lastDays(rg, n), to: end }; });
      presets.push({ id: 'all', label: 'Всё время', from: rg.first, to: end });
      C.openRangePop($('#cmp-period'), {
        from: P.from, to: P.to, marks: rg.marks, presets: presets, active: state.preset,
        onPick: function (a, b, id) {
          state.preset = id; state.from = a; state.to = b;
          hoverIdx = -1; zoom = null; lastDay = '';
          again('#cmp-period');
        }
      });
    };
    $('#cmp-groups').onclick = function () {
      var picked = D.groups.filter(isOn);
      // Окно остаётся открытым, а график за ним перерисовывается сразу.
      var redraw = function () { again(); C.reanchorPop($('#cmp-groups')); };
      var avgs = ctx.cats.map(function (x) {
        return { id: x.cat.id, label: x.label, on: state.avg.indexOf(x.cat.id) >= 0, mark: ctx.lineOf({ color: 'currentColor', dash: x.cat.dash }) };
      });
      C.openGroupFilterPop($('#cmp-groups'), D.groups, picked.length === D.groups.length ? null : picked, st, function (sel) {
        D.groups.forEach(function (g) { pick(g, !sel || sel.indexOf(g) >= 0); });
        redraw();
      }, {
        title: 'Группы на графике',
        sets: ctx.cats,
        mark: function (g) { return isOn(g) ? ctx.lineOf(lookOf(g)) : '<svg width="18" height="8" aria-hidden="true"></svg>'; },
        none: function (g) { return agg(D, m, [g], ctx.dates, st).n ? '' : 'нет данных'; },
        extra: {
          title: 'Линия среднего:', items: avgs,
          onToggle: function (id) {
            var i = state.avg.indexOf(id);
            if (i >= 0) state.avg.splice(i, 1); else state.avg.push(id);
            avgs.forEach(function (x) { x.on = state.avg.indexOf(x.id) >= 0; });
            redraw();
          }
        }
      });
    };
    $$('[data-cmp]', vEl).forEach(function (b) {
      b.onclick = function () {
        var k = b.dataset.cmp;
        state[k] = k === 'line' ? +b.dataset.val : (k === 'tall' ? b.dataset.val === '1' : b.dataset.val);
        again('.cmp-tool[data-cmp="' + k + '"], [data-cmp="' + k + '"][data-val="' + b.dataset.val + '"]');
        hushHint($('.cmp-tool[data-cmp="' + k + '"]', C.getView()));
      };
    });
    $$('[data-zoom]', vEl).forEach(function (b) {
      b.onclick = function () {
        var k = b.dataset.zoom;
        hushHint(b);
        if (k !== 'all') { zoomBy(ctx, k === 'in' ? 1 : -1, zoomDay(ctx)); return; }
        zoom = null;
        ctx.paint();
        if (document.activeElement === b || document.activeElement === document.body) $('[data-zoom="in"]', vEl).focus({ preventScroll: true });
      };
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

  // ---------- окно по дням ----------
  /* Масштаб меняет только вид. Окно хранится в днях календаря, поэтому переживает смену показателя и групп.
     Внутри графика это индексы дней {a, b}; пока окно тянут, они дробные. */
  var ZOOM_MIN = 3;
  function canZoom(ctx) { return ctx.dates.length > ZOOM_MIN; }
  function winOf(ctx) {
    var d0 = T.dayNum(ctx.dates[0]);
    return zoom ? { a: zoom.a - d0, b: zoom.b - d0 } : { a: 0, b: ctx.dates.length - 1 };
  }
  function setWin(ctx, a, b, live) {
    var last = ctx.dates.length - 1, d0 = T.dayNum(ctx.dates[0]), span = Math.max(ZOOM_MIN - 1, b - a);
    if (!live) { span = Math.round(span); a = Math.round(a); }
    if (!canZoom(ctx) || span >= last - 1e-6) { zoom = null; return; }
    a = Math.max(0, Math.min(last - span, a));
    zoom = { a: d0 + a, b: d0 + a + span };
  }
  // После смены показателя период мог сдвинуться: окно остаётся внутри него, а если дни не совпали — показываем всё.
  function fitWin(ctx) {
    if (!zoom) return;
    var w = winOf(ctx), last = ctx.dates.length - 1;
    if (w.b < 0 || w.a > last) zoom = null;
    else setWin(ctx, Math.max(0, w.a), Math.min(last, w.b));
  }
  function seenDays(w) { return { from: Math.ceil(w.a - 1e-6), to: Math.floor(w.b + 1e-6) }; }
  // Приблизить (dir > 0) или отдалить; k — день, к которому приближать, или −1.
  function zoomBy(ctx, dir, k) {
    var w = winOf(ctx), last = ctx.dates.length - 1, len = Math.round(w.b - w.a) + 1;
    var next = dir > 0 ? Math.max(ZOOM_MIN, Math.min(len - 1, Math.round(len * 0.6))) : Math.min(last + 1, Math.max(len + 1, Math.round(len / 0.6)));
    var a = dir > 0 && k >= 0 ? k - (next - 1) / 2 : (w.b >= last - 1e-6 ? last - next + 1 : (w.a + w.b - next + 1) / 2);
    setWin(ctx, a, a + next - 1);
    ctx.paint();
  }
  // К какому дню приближать кнопкой: открытая карточка, день под курсором, последний выбранный.
  function zoomDay(ctx) {
    var k = card ? ctx.dates.indexOf(card.date) : -1, s = seenDays(winOf(ctx));
    if (k >= 0) return k;
    k = hoverIdx >= 0 ? hoverIdx : ctx.dates.indexOf(lastDay);
    return k >= s.from && k <= s.to ? k : -1;
  }
  // Кнопки масштаба и надпись «видно …» рядом с периодом.
  function paintZoom(ctx) {
    var seen = $('#cmp-seen'), s = seenDays(winOf(ctx)), txt = zoom ? 'видно ' + shortDate(ctx.dates[s.from]) + ' – ' + shortDate(ctx.dates[s.to]) : '';
    if (!seen) return;
    if (seen.textContent !== txt) seen.textContent = txt;
    $$('[data-zoom]').forEach(function (b) {
      if (b.dataset.zoom === 'all') b.classList.toggle('is-gone', !zoom);
      else b.disabled = b.dataset.zoom === 'out' ? !zoom : s.to - s.from + 1 <= ZOOM_MIN;
    });
  }
  // Значение линии в точке x между днями: пропуски линия проходит напрямую, за крайними точками её нет.
  function lineAtX(v, x) {
    var i = Math.floor(x + 1e-6), j = Math.ceil(x - 1e-6);
    while (i >= 0 && v[i] === null) i--;
    while (j < v.length && v[j] === null) j++;
    if (i < 0 || j >= v.length) return null;
    return i === j ? v[i] : v[i] + (v[j] - v[i]) * (x - i) / (j - i);
  }
  // Видимые значения линии вместе с краями окна.
  function seenVals(v, w) {
    var s = seenDays(w);
    return v.slice(s.from, s.to + 1).concat([lineAtX(v, w.a), lineAtX(v, w.b)]).filter(function (x) { return x !== null && x !== undefined; });
  }

  // ---------- график ----------
  function scaleOf(ctx, w) {
    var vals = [];
    ctx.series.forEach(function (s) { vals = vals.concat(seenVals(s.v, w)); });
    if (!vals.length) ctx.series.forEach(function (s) { s.v.forEach(function (x) { if (x !== null) vals.push(x); }); });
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

  // Ширина подписи на графике, px.
  var ruler = null;
  function textWidth(txt, el) {
    if (!ruler) ruler = document.createElement('canvas').getContext('2d');
    if (!ruler) return txt.length * 7.5;
    ruler.font = '12px ' + root.getComputedStyle(el).fontFamily;
    return ruler.measureText(txt).width;
  }

  function drawChart(box, ctx) {
    var W = Math.max(280, box.clientWidth), small = W < 560, H = Math.round((small ? 300 : 380) * (state.tall ? 1.7 : 1)), n = ctx.dates.length, m = ctx.m;
    var T0 = 12, B = 28, L = 42, zoomable = canZoom(ctx);
    // Названия справа — только если каждое помещается целиком, иначе они идут под графиком.
    var need = Math.ceil(ctx.series.reduce(function (a, s) { return Math.max(a, textWidth(s.short, box)); }, 0)) + 28;
    var labels = ctx.series.length * 15 <= H - T0 - B && !(small && ctx.series.length > 7) && need <= (small ? 78 : Math.min(260, W * 0.3));
    var R = labels ? need : 14, PW = W - L - R, many = ctx.series.length > MARK_LIMIT;
    var w, sc, s0, tip, cross, hotKey = '', frame = 0;
    var X = function (i) { return w.b > w.a ? L + PW * (i - w.a) / (w.b - w.a) : L + PW / 2; };
    var Y = function (v) { return T0 + (H - T0 - B) * (1 - (v - sc.lo) / (sc.hi - sc.lo)); };
    var inWin = function (k) { return k >= s0.from && k <= s0.to; };

    box.innerHTML = '<svg class="cmp-svg cmp-main' + (many ? ' is-many' : '') + '" id="cmp-svg" viewBox="0 0 ' + W + ' ' + H + '" width="' + W + '" height="' + H + '" tabindex="0" role="img" aria-label="' + esc(m.label) + '. Стрелки влево и вправо переключают дни, ' + (m.jumps ? 'Enter открывает разбор дня, ' : '') +
      (zoomable ? 'плюс и минус меняют масштаб, ноль показывает весь период, ' : '') + 'все цифры есть в таблице ниже."></svg><div id="cmp-tape"></div><div class="cmp-tip" id="cmp-tip" hidden></div>';
    var svg = $('#cmp-svg', box);
    tip = $('#cmp-tip', box);

    var plotHtml = function () {
      var h = '', cl = w.a > 1e-6 ? L : L - 4, cr = w.b < n - 1 - 1e-6 ? W - R : W - R + 4;
      if (sc.band) {
        var y1 = Y(Math.min(sc.hi, sc.band[1])), y0 = Y(Math.max(sc.lo, sc.band[0]));
        if (y0 > y1) h += '<rect x="' + L + '" y="' + y1.toFixed(1) + '" width="' + PW + '" height="' + (y0 - y1).toFixed(1) + '" fill="var(--good)" opacity=".1"/>' +
          '<text x="' + (L + 6) + '" y="' + (y1 + 14).toFixed(1) + '" font-size="12" fill="var(--good)" stroke="var(--card)" stroke-width="3" paint-order="stroke">норма ' + T.fmt(sc.band[0], 1) + '–' + T.fmt(sc.band[1], 1) + ' %</text>';
      }
      for (var t = sc.lo; t <= sc.hi + 1e-9; t += sc.step) {
        h += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + Y(t).toFixed(1) + '" y2="' + Y(t).toFixed(1) + '" stroke="var(--soft)"/>' +
          '<text x="' + (L - 8) + '" y="' + (Y(t) + 4).toFixed(1) + '" text-anchor="end" font-size="12" fill="var(--muted)">' + num(t, sc.dec) + '</text>';
      }
      var each = Math.max(1, Math.ceil((w.b - w.a + 1) * 46 / PW));
      for (var i = n - 1; i >= 0; i -= each) if (inWin(i)) h += '<text x="' + X(i).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="12" fill="var(--muted)">' + shortDate(ctx.dates[i]) + '</text>';

      h += '<line id="cmp-day" y1="' + T0 + '" y2="' + (H - B) + '" stroke="var(--corn)" stroke-width="2" visibility="hidden"/>';
      h += '<clipPath id="cmp-clip"><rect x="' + cl + '" y="0" width="' + (cr - cl) + '" height="' + H + '"/></clipPath>';
      var showDots = Boolean(m.src) || n === 1;
      ctx.series.slice().reverse().forEach(function (s) {
        var marks = '';
        h += '<g class="cmp-line" data-key="' + esc(s.key) + '"><path clip-path="url(#cmp-clip)" d="' + pathOf(s.v, X, Y) + '" fill="none" stroke="' + s.color + '" stroke-width="' + (s.avg ? 3 : 2) + '" stroke-dasharray="' + s.dash + '" stroke-linejoin="round" stroke-linecap="' + (s.dash ? 'butt' : 'round') + '"/>';
        s.v.forEach(function (v, k) {
          if (v === null || !inWin(k)) return;
          var x = X(k), y = Y(v), mk = s.marks && s.marks[k];
          if (s.jumps && s.jumps[k]) marks += '<g class="cmp-mark">' + markSvg(s.jumps[k].kind, x, y, s.color, s.jumps[k].doubt) + '</g>';
          else if (m.ref && !m.jumps && mk && mk.zero && state.zeros !== 'skip') h += '<path class="cmp-mark" d="M' + (x - 3.5).toFixed(1) + ' ' + (y - 3.5).toFixed(1) + 'l7 7m0 -7l-7 7" stroke="' + s.color + '" stroke-width="2"/>';
          else if (showDots) h += '<circle cx="' + x.toFixed(1) + '" cy="' + y.toFixed(1) + '" r="4" fill="' + s.color + '" stroke="var(--card)" stroke-width="2"/>';
        });
        h += marks + '</g>';
      });
      if (labels) h += endLabels();
      return h + '<line id="cmp-cross" y1="' + T0 + '" y2="' + (H - B) + '" stroke="var(--muted)" visibility="hidden"/>';
    };
    // Название стоит там, где линия выходит из окна или где её последняя видимая точка.
    var endLabels = function () {
      var ends = [], h = '';
      ctx.series.forEach(function (s) {
        var v = lineAtX(s.v, w.b), k = s0.to;
        while (v === null && k >= s0.from) v = s.v[k--];
        if (v !== null) ends.push({ s: s, y: Y(v) });
      });
      ends.sort(function (a, b) { return a.y - b.y; });
      ends.forEach(function (e, k) { if (k && e.y < ends[k - 1].y + 15) e.y = ends[k - 1].y + 15; });
      var over = ends.length ? ends[ends.length - 1].y - (H - B) : 0;
      if (over > 0) for (var j = ends.length - 1, lim = H - B; j >= 0; j--) { ends[j].y = Math.min(ends[j].y, lim); lim = ends[j].y - 15; }
      ends.forEach(function (e) {
        h += '<g class="cmp-line cmp-lbl" data-key="' + esc(e.s.key) + '"><line x1="' + (W - R + 6) + '" x2="' + (W - R + 18) + '" y1="' + e.y.toFixed(1) + '" y2="' + e.y.toFixed(1) + '" stroke="' + e.s.color + '" stroke-width="3" stroke-dasharray="' + e.s.dash + '"/>' +
          '<text x="' + (W - R + 22) + '" y="' + (e.y + 4).toFixed(1) + '" font-size="12" fill="var(--ink)">' + esc(e.s.short) + '</text></g>';
      });
      return h;
    };

    ctx.tape = function () { drawTape($('#cmp-tape', box), ctx, { W: W, X: X, seen: s0, small: small }); };
    ctx.showDay = function () {
      var k = card ? ctx.dates.indexOf(card.date) : -1, el = $('#cmp-day', box), on = k >= 0 && inWin(k);
      el.setAttribute('visibility', on ? 'visible' : 'hidden');
      if (on) { el.setAttribute('x1', X(k)); el.setAttribute('x2', X(k)); }
    };
    // Перерисовать только график и ленту. Сам элемент svg остаётся: на нём держатся фокус, палец и перетаскивание.
    ctx.paint = function () {
      if (frame) { root.cancelAnimationFrame(frame); frame = 0; }
      w = winOf(ctx); s0 = seenDays(w); sc = scaleOf(ctx, w);
      svg.innerHTML = plotHtml();
      svg.classList.toggle('is-zoomed', Boolean(zoom));
      cross = $('#cmp-cross', box);
      ctx.tape();
      ctx.showDay();
      showTip(drag ? -1 : hoverIdx, hotKey);
      paintZoom(ctx);
    };
    var paintSoon = function () {
      if (!frame) frame = root.requestAnimationFrame(function () { frame = 0; if (document.body.contains(svg)) ctx.paint(); });
    };

    // Подписи у концов линий не поместились — названия групп идут под графиком.
    var names = $('#cmp-names');
    if (names) {
      names.innerHTML = labels ? '' : ctx.series.map(function (s) {
        return '<button type="button" data-name="' + esc(s.key) + '" aria-pressed="false">' + ctx.lineOf(s) + esc(s.short) + '</button>';
      }).join('');
      $$('button', names).forEach(function (b) {
        b.onmouseenter = function () { paintHot(b.dataset.name); };
        b.onmouseleave = function () { paintHot(pinned); };
        b.onclick = function () { setPin(pinned === b.dataset.name ? '' : b.dataset.name); };
      });
    }

    var showTip = function (k, hot) {
      hoverIdx = k = inWin(k) ? k : -1;
      hotKey = k < 0 ? '' : hot || '';
      if (k < 0) { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); paintHot(pinned); return; }
      var x = X(k);
      cross.setAttribute('x1', x); cross.setAttribute('x2', x); cross.setAttribute('visibility', 'visible');
      var rows = ctx.series.filter(function (s) { return s.v[k] !== null; }).sort(function (a, b) { return (b.avg ? 1 : 0) - (a.avg ? 1 : 0) || b.v[k] - a.v[k]; });
      var key = hot || pinned;
      tip.innerHTML = '<b class="cmp-tip-d">' + esc(T.ruDate(ctx.dates[k])) + '</b><div class="cmp-tip-rows' + (rows.length > 20 ? ' is-three' : (rows.length > 10 ? ' is-two' : '')) + '">' + (rows.length ? rows.map(function (s) {
        var mk = s.marks && s.marks[k], extra = '';
        if (s.jumps && s.jumps[k]) extra = tipCause(s.jumps[k]);
        else if (m.id === 'dmi' && mk && mk.dm) extra = 'СВ ' + T.fmt(mk.dm[0], 1) + '→' + T.fmt(mk.dm[1], 1) + ' %';
        else if (m.ref && m.id !== 'ref' && mk && mk.zero) extra = 'остаток 0';
        return '<div' + (s.key === key ? ' class="is-hot"' : '') + '><svg width="14" height="8" aria-hidden="true"><line x1="0" y1="4" x2="14" y2="4" stroke="' + s.color + '" stroke-width="3" stroke-dasharray="' + s.dash + '"/></svg><span>' + esc(s.short) + (extra ? ' <small>' + esc(extra) + '</small>' : '') + '</span><b>' + num(s.v[k], m.dec) + '</b></div>';
      }).join('') : '<div>Данных нет</div>') + '</div>';
      tip.hidden = false;
      var tw = tip.offsetWidth, left = x + 14;
      if (left + tw > W - 4) left = x - 14 - tw;
      tip.style.left = Math.max(0, Math.min(left, W - tw)) + 'px';
      paintHot(key);
    };
    var dayAt = function (px) { return Math.max(s0.from, Math.min(s0.to, Math.round(w.a + (px - L) / PW * (w.b - w.a)))); };
    var at = function (e) {
      var r = svg.getBoundingClientRect(), py = e.clientY - r.top, k = dayAt(e.clientX - r.left), best = '', bd = 18;
      ctx.series.forEach(function (s) { if (s.v[k] === null) return; var d = Math.abs(Y(s.v[k]) - py); if (d < bd) { bd = d; best = s.key; } });
      return { k: k, key: best };
    };
    // Палец редко попадает точно в знак: берём ближайший видимый.
    var markAt = function (e) {
      var r = svg.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top, best = null, bd = touchy(e) ? 22 : 12;
      ctx.series.forEach(function (s) {
        if (!s.jumps || (many && s.key !== pinned)) return;
        s.jumps.forEach(function (j, k) {
          var d = j && inWin(k) ? Math.sqrt(Math.pow(X(k) - px, 2) + Math.pow(Y(s.v[k]) - py, 2)) : bd;
          if (d < bd) { bd = d; best = { k: k, key: s.key }; }
        });
      });
      return best;
    };
    // Нажали мимо линий: выделенная группа, иначе ближайшая по высоте линия группы.
    var lineAt = function (e, k) {
      if (pinned) return pinned;
      var py = e.clientY - svg.getBoundingClientRect().top, best = '', bd = Infinity;
      ctx.series.forEach(function (s) {
        var d = s.v[k] === null ? 1e6 : Math.abs(Y(s.v[k]) - py) + (s.avg ? 1e5 : 0);
        if (d < bd) { bd = d; best = s.key; }
      });
      return best;
    };

    /* Жесты. Все обработчики — на самом svg, он исчезает вместе с ними. Вертикальную прокрутку пальцем
       оставляет браузеру touch-action: pan-y; если она началась, придёт pointercancel. */
    var ptrs = {}, drag = null, dragged = false, wheel = null;
    var ids = function () { return Object.keys(ptrs); };
    var grab = function () {
      ids().forEach(function (id) { try { svg.setPointerCapture(+id); } catch (err) { /* палец уже убрали */ } });
      svg.classList.add('is-drag');
      dragged = true;
      showTip(-1);
    };
    var startPan = function (id) { drag = { id: id, x: ptrs[id].x, w: winOf(ctx) }; grab(); };
    var startPinch = function (two) {
      var p = ptrs[two[0]], q = ptrs[two[1]], now = winOf(ctx), mid = (p.x + q.x) / 2 - svg.getBoundingClientRect().left;
      drag = { two: two, dist: Math.max(20, gap(p, q)), w: now, day: now.a + (mid - L) / PW * (now.b - now.a) };
      grab();
    };
    var gap = function (p, q) { return Math.sqrt(Math.pow(p.x - q.x, 2) + Math.pow(p.y - q.y, 2)); };
    var moveDrag = function () {
      var span = drag.w.b - drag.w.a, a;
      if (drag.two) {
        var p = ptrs[drag.two[0]], q = ptrs[drag.two[1]], mid = (p.x + q.x) / 2 - svg.getBoundingClientRect().left;
        span = Math.max(ZOOM_MIN - 1, Math.min(n - 1, span * drag.dist / Math.max(20, gap(p, q))));
        a = drag.day - (mid - L) / PW * span;
      } else a = drag.w.a - (ptrs[drag.id].x - drag.x) / PW * span;
      setWin(ctx, a, a + span, true);
      paintSoon();
    };
    var release = function (e) {
      delete ptrs[e.pointerId];
      if (!drag) return;
      var left = ids();
      if (drag.two && left.length === 1 && zoom) { startPan(left[0]); return; }
      if (left.length && !drag.two && ptrs[drag.id]) return;
      drag = null;
      svg.classList.remove('is-drag');
      var end = winOf(ctx);
      setWin(ctx, end.a, end.b);            // остановиться на целых днях
      paintSoon();
    };
    svg.onpointerdown = function (e) {
      if (e.pointerType === 'mouse' && e.button) return;
      if (e.isPrimary) { ptrs = {}; drag = null; dragged = false; }
      ptrs[e.pointerId] = { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY };
      var two = ids();
      if (two.length === 2 && zoomable) { startPinch(two); return; }
      if (two.length > 1) return;
      // Знак важнее линии, проходящей рядом: иначе у выделенной группы он пропадал бы прямо под мышью.
      var a = markAt(e) || at(e);
      showTip(a.k, a.key);
    };
    svg.onpointermove = function (e) {
      var p = ptrs[e.pointerId];
      if (p && e.pointerType === 'mouse' && !(e.buttons & 1)) { release(e); p = null; }
      if (p) { p.x = e.clientX; p.y = e.clientY; }
      if (drag) { if (p) moveDrag(); return; }
      if (p && zoom) {
        var dx = Math.abs(p.x - p.x0), dy = Math.abs(p.y - p.y0);
        if (dx > (touchy(e) ? 8 : 4) && (dx > dy || !touchy(e))) { startPan(String(e.pointerId)); return; }
        if (touchy(e)) return;
      }
      var a = markAt(e) || at(e);
      showTip(a.k, a.key);
    };
    svg.onpointerup = svg.onpointercancel = release;
    svg.onpointerleave = function (e) { if (e.pointerType === 'mouse' && !drag) showTip(-1); };
    // Второй палец — всегда масштаб, а не прокрутка страницы.
    svg.addEventListener('touchmove', function (e) { if (zoomable && e.touches.length > 1 && e.cancelable) e.preventDefault(); }, { passive: false });
    svg.addEventListener('wheel', function (e) {
      if (!e.ctrlKey || !zoomable) return;
      e.preventDefault();
      if (drag) return;
      var now = winOf(ctx), px = e.clientX - svg.getBoundingClientRect().left, turn = e.deltaY * (e.deltaMode === 1 ? 33 : (e.deltaMode === 2 ? 400 : 1));
      // Пока мышь на месте, день под ней один и тот же, а мелкие движения тачпада складываются.
      if (!wheel || Math.abs(wheel.px - px) > 3 || wheel.zoom !== zoom) wheel = { px: px, k: dayAt(px), part: Math.max(0, Math.min(1, (px - L) / PW)), len: now.b - now.a + 1 };
      wheel.len = Math.max(ZOOM_MIN, Math.min(n, wheel.len * Math.exp(turn * 0.0022)));
      var span = Math.round(wheel.len) - 1, a = wheel.k - wheel.part * span;
      if (span !== Math.round(now.b - now.a)) { setWin(ctx, a, a + span); paintSoon(); }
      wheel.zoom = zoom;
    }, { passive: false });

    svg.onclick = function (e) {
      if (dragged) { dragged = false; return; }           // это было перетаскивание, а не нажатие
      var lbl = e.target.closest && e.target.closest('.cmp-lbl'), a = at(e), key = lbl ? lbl.dataset.key : a.key;
      if (!lbl) lastDay = ctx.dates[a.k];
      if (m.jumps && !lbl) {
        var hit = markAt(e) || { k: a.k, key: key || lineAt(e, a.k) };
        if (hit.key) {
          openDay(ctx, ctx.dates[hit.k], hit.key);
          if (touchy(e)) showTip(-1);          // на телефоне подсказка закрывала бы график, а всё нужное уже в карточке
          return;
        }
      }
      setPin(key && key !== pinned ? key : '');
    };
    svg.onkeydown = function (e) {
      if (e.key === 'Escape') { if (card) { closeCard(ctx); return; } setPin(''); showTip(-1); return; }
      if ((e.key === 'Enter' || e.key === ' ') && m.jumps && hoverIdx >= 0) {
        e.preventDefault();
        var at0 = ctx.series.filter(function (s) { return s.jumps && s.jumps[hoverIdx]; })[0] || ctx.series.filter(function (s) { return !s.avg && s.v[hoverIdx] !== null; })[0] || ctx.series.filter(function (s) { return !s.avg; })[0] || ctx.series[0];
        openDay(ctx, ctx.dates[hoverIdx], pinned || at0.key, true);
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;       // Ctrl и «+» — масштаб всей страницы
      if (zoomable && (e.key === '+' || e.key === '=' || e.key === '-' || e.key === '0')) {
        e.preventDefault();
        if (e.key === '0') { zoom = null; ctx.paint(); } else zoomBy(ctx, e.key === '-' ? -1 : 1, hoverIdx >= 0 ? hoverIdx : zoomDay(ctx));
        return;
      }
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      var k = hoverIdx < 0 ? s0.to : Math.max(0, Math.min(n - 1, hoverIdx + (e.key === 'ArrowLeft' ? -1 : 1)));
      if (!inWin(k)) { var mv = k < s0.from ? k - s0.from : k - s0.to; setWin(ctx, w.a + mv, w.b + mv); hoverIdx = -1; ctx.paint(); }
      lastDay = ctx.dates[k];
      showTip(k);
    };
    ctx.paint();
  }

  function touchy(e) { return e.pointerType ? e.pointerType !== 'mouse' : Boolean(root.matchMedia && root.matchMedia('(hover: none)').matches); }

  // Знак причины. Сомнительный — бледный: под ним подложка, чтобы линия не просвечивала.
  function markSvg(kind, x, y, color, pale) {
    var p = function (a, b) { return (x + a).toFixed(1) + ' ' + (y + b).toFixed(1); };
    var d = kind === 'feed' ? 'M' + p(0, -6.5) + 'L' + p(6.5, 5) + 'L' + p(-6.5, 5) + 'Z'
      : (kind === 'heads' ? 'M' + p(-5, -5) + 'L' + p(5, -5) + 'L' + p(5, 5) + 'L' + p(-5, 5) + 'Z'
        : (kind === 'calc' ? 'M' + p(0, -6.5) + 'L' + p(6.5, 0) + 'L' + p(0, 6.5) + 'L' + p(-6.5, 0) + 'Z'
          : 'M' + p(-5.2, 0) + 'a5.2 5.2 0 1 0 10.4 0a5.2 5.2 0 1 0 -10.4 0Z'));
    var hollow = kind === 'calc';
    return '<path d="' + d + '" fill="var(--card)" stroke="var(--card)" stroke-width="4" stroke-linejoin="round"/>' +
      '<path d="' + d + '" fill="' + (hollow ? 'var(--card)' : color) + '" stroke="' + color + '" stroke-width="' + (hollow ? 2.2 : 1) + '" stroke-linejoin="round"' + (pale ? ' opacity=".42"' : '') + '/>';
  }
  function tipCause(j) {
    var up = j.pct > 0, t = j.kind === 'feed' ? 'раздали ' + (up ? 'больше' : 'меньше') : (j.kind === 'appetite' ? 'съели ' + (up ? 'больше' : 'меньше')
      : (j.kind === 'heads' ? 'голов ' + (j.headsShift.to > j.headsShift.from ? 'больше' : 'меньше') : 'СВ корма ' + (up ? 'повысили' : 'понизили')));
    return t + (j.doubt ? '?' : '');
  }

  // ---------- лента событий под графиком ----------
  // Что случилось по дням: у одной группы — само событие, без выделения — у скольких групп.
  function tapeRow(ctx, id, groups) {
    return ctx.dates.map(function (d) {
      if (id === 'events') {
        var ev = eventsOn(ctx.D, d, groups);
        return ev.length ? { n: ev.length, text: ev.map(eventText).join('; ') } : null;
      }
      var hit = groups.filter(function (g) { var f = factsOf(ctx.D, g, ctx.st)[d]; return f && f[id + 'Was'] !== undefined; });
      if (!hit.length) return null;
      var f0 = factsOf(ctx.D, hit[0], ctx.st)[d];
      return { n: hit.length, groups: hit, text: groups.length > 1 ? hit.join(', ') : changeText(id, f0) };
    });
  }
  function changeText(id, f) {
    return id === 'dm' ? T.fmt(f.dmWas, 1) + ' → ' + T.fmt(f.row.dm, 1) + ' %' : f[id + 'Was'] + ' → ' + f[id];
  }
  function eventText(e) { return (T.EVENT_TYPE_LABEL[e.eventType] || e.eventType) + ': ' + e.title; }

  function drawTape(box, ctx, geo) {
    var own = ctx.series.filter(function (s) { return !s.avg; }), focus = own.filter(function (s) { return s.key === pinned; })[0] || (own.length === 1 ? own[0] : null);
    var groups = focus ? [focus.key] : own.map(function (s) { return s.key; });
    if (!groups.length) ctx.series.forEach(function (s) { groups = groups.concat(s.groups); });
    var rowH = geo.small ? 42 : 36, h = '', rows = [], merged = false, sig = groups.join('\n');
    if (!ctx.cells || ctx.cells.sig !== sig) ctx.cells = { sig: sig, rows: TAPE.map(function (row) { return tapeRow(ctx, row[0], groups); }) };
    TAPE.forEach(function (row, r) {
      var cells = ctx.cells.rows[r], days = [], prev = null;
      // Строка остаётся, если событие есть хоть где-то в периоде: при сдвиге окна страница не прыгает.
      if (!cells.some(Boolean)) return;
      cells.forEach(function (c, i) {
        if (!c || i < geo.seen.from || i > geo.seen.to) return;
        // Дни стоят слишком тесно — соседние события сливаются в одну плашку с числом.
        if (prev && geo.X(i) - geo.X(prev.from) < 26) { prev.to = i; prev.days.push(i); return; }
        prev = { from: i, to: i, days: [i] };
        days.push(prev);
      });
      var top = rows.length * rowH, y = top + rowH - 10;
      rows.push({ id: row[0], cells: cells, days: days });
      h += '<line x1="0" x2="' + geo.W + '" y1="' + (top + 0.5) + '" y2="' + (top + 0.5) + '" stroke="var(--soft)"/><text x="0" y="' + (top + 13) + '" font-size="12" fill="var(--muted)">' + row[1] + '</text>';
      days.forEach(function (p) {
        var x0 = geo.X(p.from), x1 = geo.X(p.to), all = p.days.length > 1, w = Math.min(x1 + 8, x0 + 16) - x0 + 8, x = x0 - 8 + w / 2;
        var uniq = {}, num1 = cells[p.from].n;
        if (all) {
          merged = true;
          num1 = p.days.length;
          if (!focus && row[0] !== 'events') { p.days.forEach(function (i) { cells[i].groups.forEach(function (g) { uniq[g] = true; }); }); num1 = Object.keys(uniq).length; }
          if (row[0] === 'events') num1 = p.days.reduce(function (a, i) { return a + cells[i].n; }, 0);
        }
        var say = p.days.map(function (i) { return shortDate(ctx.dates[i]) + ' — ' + cells[i].text; }).join('\n');
        h += '<g><title>' + esc(row[1] + '\n' + say) + '</title><rect x="' + (x - w / 2).toFixed(1) + '" y="' + (y - 8) + '" width="' + w.toFixed(1) + '" height="16" rx="' + (row[0] === 'events' ? 3 : 8) + '" fill="' + (row[0] === 'events' ? 'var(--warn)' : 'var(--green-2)') + '"/>' +
          (num1 > 1 ? '<text x="' + x.toFixed(1) + '" y="' + (y + 4) + '" text-anchor="middle" font-size="11" font-weight="700" fill="var(--card)">' + num1 + '</text>' : '') + '</g>';
      });
    });
    if (!rows.length) { box.innerHTML = ''; return; }
    box.innerHTML = '<p class="small muted cmp-tape-h">' + (focus ? 'Что менялось: ' + esc(focus.name) + (merged ? '. Цифра — сколько раз за соседние дни' : '') : 'Что менялось: цифра — у скольких групп; в журнале — сколько записей') + '</p>' +
      '<svg class="cmp-svg cmp-tape" width="' + geo.W + '" height="' + rows.length * rowH + '" viewBox="0 0 ' + geo.W + ' ' + rows.length * rowH + '" role="img" aria-label="' +
      esc(rows.map(function (r) { return TAPE.filter(function (t) { return t[0] === r.id; })[0][1] + ': ' + r.days.length; }).join('. ') + '. Подробности — в разборе дня.') + '">' + h + '</svg>';
    $('svg', box).onclick = function (e) {
      var r = e.currentTarget.getBoundingClientRect(), px = e.clientX - r.left, row = rows[Math.max(0, Math.min(rows.length - 1, Math.floor((e.clientY - r.top) / rowH)))];
      var best = -1, bd = 24;
      row.cells.forEach(function (c, i) { var d = c && i >= geo.seen.from && i <= geo.seen.to ? Math.abs(geo.X(i) - px) : bd; if (d < bd) { bd = d; best = i; } });
      if (best < 0) return;
      openDay(ctx, ctx.dates[best], focus ? focus.key : (!own.length ? ctx.series[0].key : ((row.cells[best].groups || groups.filter(function (g) { return (ctx.D.by.intake[g] || {})[ctx.dates[best]]; }))[0] || own[0].key)));
    };
  }

  // ---------- карточка дня ----------
  function mayLeave() { return !C.dirtyForm || confirm('Событие не сохранено. Закрыть его без сохранения?'); }
  function openDay(ctx, date, group, byKey) {
    var same = card && card.date === date && card.group === group;
    if (same && !byKey) { closeCard(ctx); return; }
    if (!same) {
      if (!mayLeave()) return;
      C.dirtyForm = false; draft = null;
      card = { date: date, group: group };
    }
    lastDay = date;
    setPin(ctx.series.length > 1 && ctx.series.some(function (s) { return s.key === group; }) ? group : pinned);
    if (ctx.showDay) ctx.showDay();
    paintCard(ctx);
    var el = $('#cmp-card .cmp-day');
    if (!el) return;
    if (byKey) el.focus({ preventScroll: true });
    if (el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
  }
  function closeCard(ctx, force) {
    if (!force && !mayLeave()) return;
    var inside = $('#cmp-card') && $('#cmp-card').contains(document.activeElement);
    C.dirtyForm = false; draft = null; card = null;
    setPin('');
    if (ctx.showDay) ctx.showDay();
    paintCard(ctx);
    if (inside && $('#cmp-svg')) $('#cmp-svg').focus({ preventScroll: true });
  }

  // Карточка показателя, у которого скачки не разбираются: только значение за день.
  function valueHtml(ctx) {
    var m = ctx.m, cut = m.label.lastIndexOf(', '), unit = cut > 0 ? m.label.slice(cut + 2) : '', name = cut > 0 ? m.label.slice(0, cut) : m.label;
    var s = ctx.series.filter(function (x) { return x.key === card.group; })[0], k = ctx.dates.indexOf(card.date);
    var v = s && k >= 0 ? s.raw[k] : agg(ctx.D, m, [card.group], [card.date], ctx.st).v;
    var c0 = ((ctx.D.by.intake[card.group] || {})[card.date] || [])[0];
    if (v === null && m.ref && state.zeros === 'skip' && c0 && c0.row.ref === 0) return '<p>Остаток 0 кг, а дни с нулевым остатком сейчас пропускаются.</p>';
    if (v === null) return '<p>' + esc(name) + ': ' + (m.src ? 'в этот день замера нет.' : 'за этот день данных нет.') + '</p>';
    return '<p class="cmp-day-v"><b>' + num(v, m.dec) + '</b> ' + esc((unit ? unit + ' ' : '') + '· ' + name) + (ctx.w > 1 ? ' (за сам день)' : '') + '</p>';
  }

  function dayHtml(ctx, m, unit) {
    var D = ctx.D, d = card.date, g = card.group, j = jumpsOf(D, m, g)[d], f = factsOf(D, g, ctx.st)[d], h = '';
    if (!f) return '<p>За этот день по группе нет записи о раздаче.</p>';
    if (!j) {
      return '<p>' + (f.row.ref === 0 && state.zeros === 'skip' ? 'Остаток 0 кг, а дни с нулевым остатком сейчас пропускаются.'
        : (f.row.refNone ? 'Остатки в этот день не взвешивали — потребление не посчитано.' : 'Остатки за этот день не внесены — потребление не посчитано.')) + '</p>';
    }
    if (j.base === null || !j.parts) return '<p class="cmp-day-v"><b>' + num(j.value, 1) + '</b> ' + unit + ' на голову</p><p>Сравнить не с чем: за неделю до этого дня потребление посчитано меньше чем за два дня.</p>';
    var dec = j.base < 10 ? 2 : 1, q = Math.pow(10, dec), diff = (Math.round(j.value * q) - Math.round(j.base * q)) / q;
    h += '<p class="cmp-day-v"><b>' + num(j.value, dec) + '</b> ' + unit + ' на голову' + (ctx.w > 1 ? ' за сам день' : '') + ', ' + (diff ? sgn(diff, dec) + ' кг (' + sgn(j.pct, 0) + ' %) к обычным ' + num(j.base, dec) : 'как обычно') + '</p>';
    if (j.jump) {
      h += '<p class="cmp-day-why"><b>' + esc(T.jumpText(j)) + (j.doubt ? ' — проверьте остаток' : '') + '</b></p>';
      if (j.doubt) h += '<p class="small muted">' + (j.doubt === 'today' ? 'Остаток записан 0 кг: это и «съели всё», и «не взвешивали».' : 'За неделю до этого дня есть нулевые остатки. Без тех дней вывод меняется или скачка нет.') + '</p>';
      if (j.deeper) h += '<p class="small muted">Отклонение держится с ' + shortDate(j.since) + ', а в этот день усилилось: ' + shortDate(j.deeper.date) + ' было ' + sgn(j.deeper.pct, 0) + ' %, стало ' + sgn(j.pct, 0) + ' %. Поэтому здесь ещё один знак.</p>';
      else if (j.since) h += '<p class="small muted">Отклонение держится с ' + shortDate(j.since) + (j.marks.length > 1 ? ', знаки стоят в первый день и там, где оно заметно усилилось: ' + j.marks.map(shortDate).join(', ') + '.' : ', знак стоит в первый день.') + '</p>';
    } else if (j.back) {
      h += '<p class="cmp-day-why"><b>' + (j.back.dir < 0 ? 'Вернулось к обычному после просадки с ' : 'Вернулось к обычному после подъёма с ') + shortDate(j.back.since) + '</b></p>' +
        '<p>До ' + (j.back.dir < 0 ? 'просадки' : 'подъёма') + ' обычно было ' + num(j.back.level, dec) + '. Среднее за 7 дней сейчас ' + (j.back.dir < 0 ? 'занижено' : 'завышено') + ' теми днями, поэтому отклонение от него большое. Скачка нет: для этой группы обычны отклонения до ' + num(j.thr, 0) + ' %.</p>';
    } else h += '<p>Скачка нет: для этой группы обычны отклонения до ' + num(j.thr, 0) + ' %.</p>';
    if (j.headsShift && j.kind === 'heads') h += '<p>Голов ' + T.fmt(j.headsShift.to, 0) + ', ' + (j.headsShift.vs === 'prev' ? 'в прошлый раз ' : 'обычно ') + T.fmt(j.headsShift.from, 0) + '. Раздача ' + (Math.abs(j.headsShift.fedPct) < 0.5 ? 'не изменилась.' : 'в килограммах: ' + sgn(j.headsShift.fedPct, 0) + ' %.') + '</p>';
    var rows = [['feed', 'Раздача на голову', num(j.now.feed, 1) + ' кг', num(j.was.feed, 1)], ['appetite', 'Остаток на голову', num(j.now.ref, 1) + ' кг', num(j.was.ref, 1)]];
    if (m.id === 'dmi') rows.push(['calc', 'СВ корма в ведомости', num(j.now.dm, 1) + ' %', num(j.was.dm, 1)]);
    var parts = T.roundParts(rows.map(function (r) { return j.parts[r[0]]; }), diff, dec), top = Math.max.apply(null, parts.map(Math.abs).concat([1e-9]));
    h += '<table class="cmp-parts"><caption>Из чего сложилось отклонение, ' + unit + ' на голову</caption><tbody>' + rows.map(function (r, i) {
      var p = parts[i], w = (Math.abs(p) / top * 50).toFixed(1);
      return '<tr' + (j.jump && (j.kind === r[0] || (j.kind === 'heads' && r[0] === 'feed')) ? ' class="is-main"' : '') + '><th scope="row">' + r[1] + '<small>' + r[2] + ', обычно ' + r[3] + '</small></th>' +
        '<td class="cmp-bar" aria-hidden="true"><i class="' + (p < 0 ? 'is-neg' : 'is-pos') + '" style="width:' + w + '%"></i></td><td>' + (p ? sgn(p, dec) : '0') + '</td></tr>';
    }).join('') + '<tr class="is-sum"><th scope="row">Всего</th><td></td><td>' + (diff ? sgn(diff, dec) : '0') + '</td></tr></tbody></table>';
    return h;
  }
  function alsoHtml(ctx) {
    var D = ctx.D, d = card.date, isGroup = D.groups.indexOf(card.group) >= 0, s = ctx.series.filter(function (x) { return x.key === card.group; })[0];
    var f = isGroup ? factsOf(D, card.group, ctx.st)[d] : null, items = [];
    if (f) {
      if (f.mixer) items.push('Миксер: ' + f.mixer + (f.mixerWas ? ' (сменился, был ' + f.mixerWas + ')' : ''));
      if (f.oper) items.push('Механизатор: ' + f.oper + (f.operWas ? ' (сменился, был ' + f.operWas + ')' : ''));
      if (f.dmWas !== undefined) items.push('СВ корма изменили: ' + changeText('dm', f));
      if (f.row.ref === 0) items.push('Остаток записан 0 кг');
    }
    eventsOn(D, d, isGroup ? [card.group] : (s ? s.groups : [])).forEach(function (e) { items.push(eventText(e) + (e.mixer ? ' (' + e.mixer + ')' : '') + (e.note ? ' — ' + e.note : '')); });
    if (f && f.row.comment) items.push('Комментарий: ' + f.row.comment);
    // Общая перемена у нескольких групп видна сразу, без перебора карточек.
    var others = [];
    ctx.series.forEach(function (x) { x.groups.forEach(function (g) { if (g !== card.group && others.indexOf(g) < 0 && (!x.avg || !isGroup)) others.push(g); }); });
    var rest = TAPE.slice(0, 3).map(function (t) {
      var hit = others.filter(function (g) { var o = factsOf(D, g, ctx.st)[d]; return o && o[t[0] + 'Was'] !== undefined; });
      return hit.length ? t[1].toLowerCase().replace('св', 'СВ') + ' — ' + hit.join(', ') : '';
    }).filter(Boolean);
    return (items.length ? '<h4>В этот день также</h4><ul>' + items.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>' : '') +
      (rest.length ? '<p class="small muted">' + (isGroup ? 'У других групп на графике: ' : 'У групп: ') + esc(rest.join('; ')) + '.</p>' : '');
  }

  function paintCard(ctx) {
    var box = $('#cmp-card');
    if (!box) return;
    if (!card) { box.innerHTML = ''; return; }
    var D = ctx.D, m = ctx.m.jumps ? ctx.m : METRICS[0], unit = m.id === 'dmi' ? 'кг СВ' : 'кг корма', plain = !ctx.m.jumps, isGroup = D.groups.indexOf(card.group) >= 0;
    var own = ctx.series.filter(function (s) { return !s.avg; }).map(function (s) { return s.key; }), avg = ctx.series.filter(function (s) { return s.key === card.group; })[0];
    if (isGroup && own.indexOf(card.group) < 0) own.push(card.group);
    var name = isGroup ? card.group : (avg ? avg.name : ''), k = ctx.dates.indexOf(card.date);
    var body = plain ? valueHtml(ctx) : isGroup ? dayHtml(ctx, m, unit) : '<p class="cmp-day-v"><b>' + num(avg && k >= 0 ? avg.raw[k] : null, 1) + '</b> ' + unit + ' на голову</p><p>Причину скачка программа считает по каждой группе отдельно: ' + (own.length ? 'выберите группу в списке выше' : 'добавьте группу на график') + '.</p>';
    var opt = function (v, label, on) { return '<option value="' + esc(v) + '"' + (on ? ' selected' : '') + '>' + esc(label) + '</option>'; };
    box.innerHTML = '<section class="cmp-day" tabindex="-1" aria-label="' + (plain ? 'Сведения за день ' : 'Разбор дня ') + esc(T.ruDate(card.date) + ', ' + name) + '"><div class="cmp-day-h"><h3>' + esc(T.ruDate(card.date)) + '</h3>' +
      (own.length > 1 || (own.length && !isGroup) ? '<select id="cmp-day-g" aria-label="Группа">' + (isGroup ? '' : opt(card.group, name, true)) + own.map(function (g) { return opt(g, g, g === card.group); }).join('') + '</select>' : '<b>' + esc(name) + '</b>') +
      '<button type="button" class="btn btn-sm" id="cmp-day-x">Закрыть</button></div>' + body + alsoHtml(ctx) +
      (draft ? '<div class="cmp-ev"><div class="fields">' +
          '<label class="field"><span>Дата</span><input type="date" id="cev-date" value="' + esc(draft.date) + '"></label>' +
          '<label class="field"><span>Группа</span><select id="cev-group">' + (isGroup ? opt(card.group, card.group, draft.group === card.group) : '') + opt('', 'Все группы', !draft.group) + '</select></label>' +
          '<label class="field"><span>Тип события</span><select id="cev-type">' + T.EVENT_TYPES.map(function (p) { return opt(p[0], p[1], p[0] === draft.eventType); }).join('') + '</select></label>' +
          '<label class="field wide"><span>Что случилось</span><input type="text" id="cev-title" maxlength="200" value="' + esc(draft.title) + '" placeholder="Например: вскрыли новый слой ямы"></label></div>' +
          '<div class="actions"><button type="button" class="btn btn-sm btn-primary" id="cev-save">Сохранить событие</button><button type="button" class="btn btn-sm" id="cev-cancel">Отмена</button></div></div>'
        : '<div class="actions"><button type="button" class="btn btn-sm" id="cmp-ev-new">Записать событие</button></div>') + '</section>';

    $('.cmp-day', box).onkeydown = function (e) { if (e.key === 'Escape') { e.stopPropagation(); closeCard(ctx); } };
    $('#cmp-day-x').onclick = function () { closeCard(ctx); };
    if ($('#cmp-day-g')) $('#cmp-day-g').onchange = function (e) {
      var g = e.target.value;
      if (!mayLeave()) { e.target.value = card.group; return; }
      C.dirtyForm = false; draft = null;
      card = { date: card.date, group: g };
      setPin(g);
      paintCard(ctx);
      $('#cmp-day-g').focus({ preventScroll: true });
    };
    if (!draft) {
      $('#cmp-ev-new').onclick = function () {
        draft = { date: card.date, group: isGroup ? card.group : '', eventType: T.EVENT_TYPES[0][0], title: '' };
        paintCard(ctx);
        $('#cev-title').focus({ preventScroll: true });
        $('.cmp-ev').scrollIntoView({ block: 'nearest' });
      };
      return;
    }
    [['date', 'date'], ['group', 'group'], ['type', 'eventType'], ['title', 'title']].forEach(function (p) {
      var el = $('#cev-' + p[0]), keep = function () { draft[p[1]] = el.value; C.dirtyForm = Boolean(draft.title.trim()); };
      el.oninput = keep;
      el.onchange = keep;
    });
    $('#cev-title').onkeydown = function (e) { if (e.key === 'Enter') { e.preventDefault(); $('#cev-save').click(); } };
    $('#cev-cancel').onclick = function () { C.dirtyForm = false; draft = null; paintCard(ctx); $('#cmp-ev-new').focus({ preventScroll: true }); };
    $('#cev-save').onclick = function () {
      var title = draft.title.trim();
      if (!draft.date || !title) { S.toast('Укажите дату и что случилось'); $(draft.date ? '#cev-title' : '#cev-date').focus(); return; }
      var data = { date: draft.date, eventType: draft.eventType, title: title.slice(0, 200), isFix: draft.eventType === 'fix' || draft.eventType === 'knives' };
      if (draft.group) data.groups = [draft.group];
      S.save({ id: 'ev_' + U.uid(), kind: 'event', data: data });
      C.dirtyForm = false; draft = null;
      S.toast('Событие сохранено');
      again('#cmp-ev-new');
    };
  }

  // Подсветить один ряд, остальные приглушить.
  function paintHot(key) {
    var svg = $('#cmp-svg');
    if (svg) {
      var any = false;
      $$('.cmp-line', svg).forEach(function (el) { var on = Boolean(key) && el.dataset.key === key; if (on) any = true; el.classList.toggle('is-hot', on); });
      svg.classList.toggle('has-hot', any);
    }
    $$('#cmp-names button').forEach(function (b) { b.classList.toggle('is-hot', Boolean(key) && b.dataset.name === key); b.setAttribute('aria-pressed', String(b.dataset.name === pinned)); });
    $$('#cmp-tbl tr[data-key]').forEach(function (tr) { tr.classList.toggle('is-hot', Boolean(key) && tr.dataset.key === key); });
  }

  // Мини-графики с общей шкалой: группа цветом, среднее своей категории — серым.
  function drawMinis(box, ctx) {
    var m = ctx.m, n = ctx.dates.length, w0 = winOf(ctx), s0 = seenDays(w0), sc = scaleOf(ctx, w0), dates = ctx.dates;
    var items = ctx.series.filter(function (s) { return !s.avg; }), base = {};
    if (!items.length) items = ctx.series;
    CATS.forEach(function (cat) {
      var gs = ctx.D.groups.filter(function (g) { return catOf(g, ctx.st) === cat; });
      if (items.some(function (s) { return !s.avg && catOf(s.key, ctx.st) === cat; })) base[cat.id] = smooth(daily(ctx.D, m, gs, dates, ctx.st), ctx.w);
    });
    Object.keys(base).forEach(function (k) { seenVals(base[k], w0).forEach(function (x) { sc.lo = Math.min(sc.lo, x); sc.hi = Math.max(sc.hi, x); }); });
    var cols = Math.max(1, Math.floor((box.clientWidth + 10) / 230)), w = Math.floor((box.clientWidth - 10 * (cols - 1)) / cols) - 22, h = 96;
    var X = function (i) { return n < 2 ? w / 2 : 4 + (w - 8) * (i - w0.a) / (w0.b - w0.a); };
    var Y = function (v) { return 6 + (h - 12) * (1 - (v - sc.lo) / (sc.hi - sc.lo)); };
    box.style.gridTemplateColumns = 'repeat(' + cols + ', minmax(0, 1fr))';
    box.innerHTML = items.map(function (s, k) {
      var avgLine = s.avg ? null : base[catOf(s.key, ctx.st).id], all = agg(ctx.D, m, s.groups, dates, ctx.st).v;
      return '<figure class="cmp-mini" data-mini="' + k + '"><figcaption><b>' + (s.avg ? esc(s.name) : '<a href="#/group/' + encodeURIComponent(s.key) + '">' + esc(s.name) + '</a>') + '</b><span><b class="mv">' + num(all, m.dec) + '</b> <small class="muted">в среднем</small></span></figcaption>' +
        '<svg viewBox="0 0 ' + w + ' ' + h + '" width="' + w + '" height="' + h + '" role="img" aria-label="' + esc(s.name + ': ' + m.label) + '">' +
        '<line x1="0" x2="' + w + '" y1="' + (h - 1) + '" y2="' + (h - 1) + '" stroke="var(--line)"/>' +
        '<clipPath id="cmp-clip-' + k + '"><rect x="' + (w0.a > 0 ? 4 : 0) + '" y="0" width="' + (w - (w0.a > 0 ? 4 : 0) - (w0.b < n - 1 ? 4 : 0)) + '" height="' + h + '"/></clipPath><g clip-path="url(#cmp-clip-' + k + ')">' +
        (avgLine ? '<path d="' + pathOf(avgLine, X, Y) + '" fill="none" stroke="var(--muted)" stroke-width="1.5" opacity=".55"/>' : '') +
        '<path d="' + pathOf(s.v, X, Y) + '" fill="none" stroke="var(--green-2)" stroke-width="2.2" stroke-linejoin="round"/></g>' +
        s.v.map(function (v, i) { return v !== null && i >= s0.from && i <= s0.to && (m.src || n === 1) ? '<circle cx="' + X(i).toFixed(1) + '" cy="' + Y(v).toFixed(1) + '" r="3.5" fill="var(--green-2)"/>' : ''; }).join('') +
        '<line class="mc" y1="4" y2="' + (h - 2) + '" stroke="var(--muted)" visibility="hidden"/><circle class="md" r="4" fill="var(--green-2)" stroke="var(--card)" stroke-width="2" visibility="hidden"/></svg></figure>';
    }).join('') + '<p class="small muted cmp-minis-note">Шкала у всех одна: от ' + num(sc.lo, sc.dec) + ' до ' + num(sc.hi, sc.dec) + '. Наведите на день, чтобы увидеть его цифры у всех групп.</p>';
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
        show(Math.max(s0.from, Math.min(s0.to, Math.round(w0.a + (e.clientX - r.left - 4) / (r.width - 8) * (w0.b - w0.a)))));
      };
      svg.onpointerleave = function (e) { if (e.pointerType === 'mouse') show(-1); };
    });
    ctx.paint = function () { drawMinis(box, ctx); };
    paintZoom(ctx);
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
      '<p class="small muted" style="margin:8px 0 0">' + (m.id === 'rum' ? 'Процент — от всех осмотренных коров.' : m.src ? 'Среднее — по числу замеров.' : (m.id === 'heads' || m.id === 'fill' ? 'Среднее — по дням.' : (m.pct ? 'Проценты взвешены по розданному корму.' : 'Показатели на голову взвешены по поголовью.'))) + '</p>';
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
