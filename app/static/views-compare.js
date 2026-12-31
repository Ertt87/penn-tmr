/* Экран «Сравнение групп»: один показатель, любые группы, выбранный период — график и таблица. */
(function (root) {
  'use strict';
  var T = root.TMR, S = root.Store, U = root.UI, V = root.Views, C = V._;
  var $ = U.$, $$ = U.$$, esc = U.esc, shortDate = U.shortDate;

  // Цвета проверены на различимость. После восьмого цвета меняется штрих линии.
  var COLORS = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'];
  var DASH = ['', '7 4', '2 4', '10 3 2 3'];
  var CATS = [
    { id: 'milk', label: 'Дойные', types: ['fresh', 'lact'] },
    { id: 'dry', label: 'Сухостой', types: ['dry1', 'dry2'] },
    { id: 'heif', label: 'Молодняк', types: ['heif_3_6', 'heif_6_9', 'heif_9_12', 'heif_12'] }
  ];
  var AVG_KEY = 'avg:sel';   // ряд «Среднее по выбранным»
  var CARD_GROUPS = '*card'; // пункт поля «Группа»: сразу все группы карточки из «Диагностики»
  /* get возвращает [числитель, знаменатель]: среднее по группам и дням считается по суммам,
     поэтому показатели «на голову» взвешены по поголовью, а проценты — по корму.
     Вес раздачи — как в «Диагностике» (S.intakeFixed): день со сбоем весов исправлен, а если раздача неизвестна (noFeed),
     у него нет ни съеденного, ни остатка в процентах, ни розданного. Голов, СВ корма, загрузка миксера и надой остаются. */
  var METRICS = [
    { id: 'dmi', label: 'Съедено СВ на голову, кг', dec: 1, ref: true, jumps: true, get: function (c) { return T.isNum(c.dmi) ? [c.dmi * c.row.heads, c.row.heads] : null; } },
    { id: 'asfed', label: 'Съедено корма на голову, кг', dec: 1, ref: true, jumps: true, get: function (c) { return T.isNum(c.asfed) ? [c.asfed * c.row.heads, c.row.heads] : null; } },
    { id: 'ref', label: 'Остаток, %', dec: 1, pct: true, ref: true, get: function (c) { return T.isNum(c.refpct) ? [c.row.ref * 100, c.row.fed] : null; } },
    { id: 'fed', label: 'Роздано корма на голову, кг', dec: 1, get: function (c) { return c.noFeed ? null : [c.row.fed, c.row.heads]; } },
    { id: 'dm', label: 'СВ корма в ведомости, %', dec: 1, pct: true, get: function (c) { return c.valid ? [c.row.dm * c.row.fed, c.row.fed] : null; } },
    { id: 'heads', label: 'Голов в группе', dec: 0, get: function (c) { return c.valid ? [c.row.heads, 1] : null; } },
    { id: 'fill', label: 'Загрузка миксера, %', dec: 0, pct: true, get: function (c) { return c.valid && c.mixerFill && T.isNum(c.mixerFill.pct) ? [c.mixerFill.pct, 1] : null; } },
    { id: 'milk', label: 'Надой на голову, кг', dec: 1, get: function (c) { return c.milkPair; } },
    { id: 'fe', label: 'Молока на кг СВ, кг', dec: 2, ref: true, get: function (c) { return c.fePair; } },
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
  var listDay = '', listAll = false;   // день списка групп ('' — последний с данными) и раскрыт ли список целиком
  var panelClosed = false, plotObserver = null;
  var onPin = null;                    // перерисовать то, что зависит от выделенной группы
  var pending = null;                  // форма события, которую попросили открыть с другого экрана
  var live = null;                     // график, который сейчас на экране

  /* Вне рабочего режима цифры DairyPlan в расчёты не идут, нужна только причина в карточке дня: запрашиваем одни её сутки,
     а не всю историю. */
  var dpBuiltLive = false;                       // режим DairyPlan, с которым построен экран
  function useDairyCard() { if (!root.DairyPlan.live()) root.DairyPlan.use(card ? card.date : ''); }

  C.onReset(function () {
    hoverIdx = -1;
    pinned = '';
    zoom = null; lastDay = '';
    card = null; draft = null; live = null;
    listDay = ''; listAll = false; panelClosed = false;
    stopWatchingPlot();
  });

  function stopWatchingPlot() {
    if (onResize) { root.removeEventListener('resize', onResize); onResize = null; }
    root.removeEventListener('scroll', placeTip);
    if (plotObserver) { plotObserver.disconnect(); plotObserver = null; }
  }

  // Обе строки имеют постоянное место. Под шапкой оставляем хотя бы одну строку
  // значений, затем используем место инструкции под осями. Сам SVG не двигаем.
  function placeTip() {
    if (live && live.placeTip) live.placeTip();
  }

  // Пока сравнивать нечего, выбор групп пуст сам собой: такой не запоминаем.
  function save() { if (idx.groups.length) S.LS.set('tmr.compare', state); }

  // ---------- данные ----------
  var idx = null, idxVer = -1, idxDay = '';
  function buildIndex(st) {
    // Вес раздачи зависит и от дня: после полуночи вчерашний «идущий» день считается иначе без новых записей.
    var today = U.todayIso();
    if (idx && idxVer === S.dataVer() && idxDay === today) return idx;
    var by = { intake: {}, sift: {}, walk: {}, manure: {} }, groups = {};
    var put = function (src, group, date, calc) {
      if (!group || !date) return;
      if (!by[src][group]) by[src][group] = {};
      (by[src][group][date] = by[src][group][date] || []).push(calc);
      groups[group] = true;
    };
    S.intakeFixed(today).forEach(function (c) {
      if (c && c.row && (c.valid || c.milkPair)) put('intake', c.row.group, c.row.date, c.valid ? c : Object.assign({}, c, { noFeed: true }));
    });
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
    idxDay = today;
    return idx;
  }

  // Скачки потребления группы по дням: {дата: разбор}. m — «СВ на голову» или «корм на голову».
  function jumpsOf(D, m, g) {
    var k = m.id + '|' + state.zeros + '|' + g;
    if (!D.jumps[k]) {
      var days = D.by.intake[g] || {}, list = [], map = {};
      Object.keys(days).forEach(function (d) { list = list.concat(days[d]); });
      // У дойных порог просадки не больше 12 %, а для сравнения нужно столько же дней истории — как в «Диагностике».
      T.intakeJumps(list, { metric: m.id, skipZeros: state.zeros === 'skip', dropMax: T.intakeDropMax(g, S.settings()), minDays: T.DIAG_MIN_DAYS }).forEach(function (j) { map[j.date] = j; });
      D.jumps[k] = map;
    }
    return D.jumps[k];
  }
  // Расчёт дня, если в этот день коров переводили: с обычным он не сравнивается. Иначе null.
  function movedOn(D, g, d) {
    var cs = (D.by.intake[g] || {})[d], c = cs && cs[cs.length - 1];
    return c && c.moved ? c : null;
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

  /* Сумма по группам и дням; n — сколько пар «группа + день» вошло. skip — пары { 'группа|день': true }, которые
     не берутся: так среднее по выбранным считается без ошибочных записей. */
  function agg(D, m, groups, dates, st, skip) {
    var a = 0, b = 0, n = 0, src = D.by[m.src || 'intake'], sources = {};
    groups.forEach(function (g) {
      var days = src[g];
      if (!days) return;
      dates.forEach(function (d) {
        if (skip && skip[g + '|' + d]) return;
        var hit = false;
        (days[d] || []).forEach(function (c) {
          if (m.ref && state.zeros === 'skip' && c.row.ref === 0) return;
          var p = m.get(c, st);
          if (!p || !T.isNum(p[0]) || !(p[1] > 0)) return;
          a += p[0]; b += p[1]; hit = true;
          if (milkMetric(m) && c.milkSource) sources[c.milkSource] = true;
        });
        if (hit) n++;
      });
    });
    return { v: b > 0 ? a / b : null, n: n, sources: Object.keys(sources).map(V.dairyplan.source).join(' / ') };
  }

  // Значения по дням. Средняя по набору рисуется, если за день есть данные хотя бы по 60 % групп, у которых они бывают за период.
  // Ошибочные записи (skip) не в счёт ни в числе групп за день, ни среди тех, у кого данные бывают.
  function daily(D, m, groups, dates, st, skip) {
    var need = 1;
    if (groups.length > 1 && !m.src) {
      need = 0.6 * groups.filter(function (g) { return agg(D, m, [g], dates, st, skip).n > 0; }).length;
    }
    return dates.map(function (d) { var r = agg(D, m, groups, [d], st, skip); return r.n && r.n >= need ? r.v : null; });
  }
  /* Сглаживание за три дня: этот день, день до и день после, сам день — дважды; без соседа — по тому, что есть.
     Так одиночный провал остаётся самой низкой точкой и не съезжает, даже рядом с пропуском. */
  function smooth(vals, w) {
    if (w < 2) return vals;
    return vals.map(function (x, i) {
      if (x === null) return null;
      var sum = 2 * x, n = 2;
      [vals[i - 1], vals[i + 1]].forEach(function (y) { if (T.isNum(y)) { sum += y; n++; } });
      return sum / n;
    });
  }

  function num(v, d) { return T.isNum(v) ? v.toFixed(d).replace('.', ',') : '—'; }
  function sgn(v, d) {
    if (!T.isNum(v)) return '—';
    var t = Math.abs(v).toFixed(d);
    return (+t === 0 ? '' : (v > 0 ? '+' : '−')) + t.replace('.', ',');
  }
  // Число не отрывается от «%», «кг» и «°» при переносе строки. «</b>» — когда число выделено.
  function glue(html) { return html.replace(/(\d(?:<\/b>)?) (?=%|кг|°)/g, '$1\u00A0'); }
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
    showName();
    if (live && live.hasList) explainDay();
    if (onPin) onPin();
  }
  // На телефоне названия идут одной строкой с прокруткой вбок: закреплённая группа должна быть в ней видна.
  function showName() {
    var box = $('#cmp-names'), b = box && pinned ? $$('button', box).filter(function (x) { return x.dataset.name === pinned; })[0] : null;
    if (!b || box.scrollWidth <= box.clientWidth) return;
    var l = b.offsetLeft, r = l + b.offsetWidth;
    if (l < box.scrollLeft) box.scrollLeft = Math.max(0, l - 12);
    else if (r > box.scrollLeft + box.clientWidth) box.scrollLeft = r - box.clientWidth + 12;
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
      // Что показано под графиком: скрывает только явное false.
      showWx: !(s && s.showWx === false), showDm: !(s && s.showDm === false), showLog: !(s && s.showLog === false),
      // Раньше здесь был список категорий с линией среднего: непустой — линия включена, пустой — выключена.
      avg: s && Array.isArray(s.avg) ? s.avg.length > 0 : !(s && s.avg === false),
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
    stopWatchingPlot();
    dpBuiltLive = root.DairyPlan.live();
    // До расчётов: в рабочем режиме надои берутся за все дни. В остальных день карточки запросит paintCard.
    if (dpBuiltLive) S.useDairyPlanDates(S.intakes().map(function (r) { return r.data.date; }));
    var st = S.settings(), vEl = C.getView(), D = buildIndex(st), place = tablePlace();
    if (!state) loadState(D, st);
    Object.keys(state.groups).forEach(function (g) { if (D.groups.indexOf(g) < 0) delete state.groups[g]; });

    var headHtml = '<div class="page-head cmp-head"><div><a class="back-link only-phone" href="#/history">← К журналу</a><h1>Сравнение групп</h1><p>Один показатель по любым группам за выбранный период.</p></div></div>';
    var ask = pending;
    pending = null;
    if (ask) {
      panelClosed = false;
      // off — день или группа могут быть не на графике: такую карточку не закрываем.
      card = { date: ask.date, group: ask.group || AVG_KEY, off: true };
      draft = { date: ask.date, group: ask.groups.length ? CARD_GROUPS : ask.group, groups: ask.groups, eventType: ask.eventType, title: ask.title, mixer: ask.mixer, asked: ask.mixer, note: ask.note };
      C.dirtyForm = Boolean(ask.title.trim());
      lastDay = ask.date; pinned = ask.group;
    }
    if (!D.groups.length && !card) {
      useDairyCard();
      vEl.innerHTML = '<div class="fade-in">' + headHtml + '<div class="card empty"><b>Пока нечего сравнивать</b>Внесите раздачу и остатки в разделе <a href="#/intake">«Потребление»</a>.</div></div>';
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
    var seg = function (key, items, label, more) {
      return '<div class="field cmp-' + key + '"><span>' + label + (more || '') + '</span><div class="seg" role="group" aria-label="' + label + '">' + items.map(function (it) {
        var on = String(state[key]) === String(it[0]);
        return '<button type="button" data-cmp="' + key + '" data-val="' + it[0] + '"' + (on ? ' class="is-on"' : '') + ' aria-pressed="' + on + '">' + it[1] + '</button>';
      }).join('') + '</div></div>';
    };

    var cats = CATS.map(function (cat) { return { cat: cat, label: cat.label, groups: D.groups.filter(function (g) { return catOf(g, st) === cat; }) }; })
      .filter(function (x) { return x.groups.length; });
    var picked = D.groups.filter(isOn);
    // Среднее по выбранным есть от двух групп с данными: с одной оно совпало бы с самой группой.
    var multi = picked.filter(function (g) { return agg(D, m, [g], dates, st).n > 0; }).length > 1, avgOn = state.avg && multi;
    var narrow = root.innerWidth < 600, avgName = narrow ? 'Среднее' : 'Среднее по выбранным';
    // Надпись на кнопке выбора: «Дойные (12)», «Гр 1, Гр 2» или «9 из 30»; среднее — отдельно.
    var pickTxt = function () {
      var set = cats.filter(function (x) { return C.sameSet(x.groups, picked); })[0];
      var txt = !picked.length ? '' : (picked.length === D.groups.length ? 'Все (' + picked.length + ')' : (set ? set.label + ' (' + picked.length + ')'
        : (picked.length < 3 ? picked.join(', ') : picked.length + ' из ' + D.groups.length)));
      // «+ среднее» и число дней на телефоне скрывают стили: кнопки там в половину ширины.
      return txt ? esc(txt) + (avgOn && !m.src ? '<span class="cmp-wide"> + среднее</span>' : '') : 'не выбраны';
    };

    // ряды графика: среднее по выбранным, затем сами группы
    var series = [];
    if (avgOn) series.push({ key: AVG_KEY, name: avgName, short: avgName, avg: true, groups: picked, color: 'var(--ink)', dash: '' });
    D.groups.filter(isOn).forEach(function (g) {
      var lk = lookOf(g);
      series.push({ key: g, name: g, short: g, groups: [g], color: lk.color, dash: lk.dash });
    });
    var w3 = state.line === 3 && !m.src && !milkMetric(m);  // надой и FE считаются по согласованным массам за день
    // Сначала точки групп и ошибочные среди них, потом среднее — уже без них.
    var own = series.filter(function (s) { return !s.avg; });
    own.forEach(function (s) { s.raw = daily(D, m, s.groups, dates, st); });
    var skip = markWild(own, m, D, dates);
    series.forEach(function (s) {
      if (!s.avg) return;
      s.skip = skip;
      s.raw = daily(D, m, s.groups, dates, st, skip);
      s.over = dates.map(function () { return 0; });
    });
    series.forEach(function (s) {
      // Ошибочная запись не идёт ни в линию, ни в сглаживание: её показывает стрелка у края графика.
      s.v = smooth(s.raw.map(function (x, k) { return s.over[k] ? null : x; }), w3 ? 3 : 1);
      if (s.avg) return;
      s.marks = dates.map(function (d, i) {
        var c = ((D.by.intake[s.key] || {})[d] || [])[0], prev = i && ((D.by.intake[s.key] || {})[dates[i - 1]] || [])[0];
        if (!c) return null;
        var jump = prev && Math.abs(c.row.dm - prev.row.dm) >= 2;
        return { zero: !c.noFeed && c.row.ref === 0, dm: jump ? [prev.row.dm, c.row.dm] : null };
      });
      if (m.jumps) {
        var js = jumpsOf(D, m, s.key);
        s.jumps = dates.map(function (d, i) { return s.v[i] !== null && js[d] && js[d].mark ? js[d] : null; });
      }
    });
    var drawn = series.filter(function (s) { return s.raw.some(function (x) { return x !== null; }); });
    // У редких замеров среднее по выбранным — только в таблице: день ото дня оно считается по разным группам и скачет.
    var lines = m.src ? drawn.filter(function (s) { return !s.avg; }) : drawn;

    var notes = [], many = lines.length > MARK_LIMIT && state.view === 'one', each = state.view === 'each';
    var touch = root.matchMedia && root.matchMedia('(hover: none)').matches;
    // Список групп за день есть у показателей со скачками в общем виде: тогда панель рядом с графиком не пустует.
    var hasList = Boolean(m.jumps) && !each && drawn.some(function (s) { return !s.avg; });
    if (m.jumps && !each && drawn.length) notes.push('Нажмите на знак или линию, чтобы увидеть разбор дня.' + (many ? ' Чтобы выделить группу, нажмите на её название.' : ''));
    else if (many) notes.push(touch ? 'Нажмите на линию или название, чтобы выделить группу.' : 'Наведите на линию или название, чтобы выделить группу; нажатие закрепит выделение.');
    if (w3) notes.push('Линия сглажена: каждая точка — среднее за этот день, день до и день после, сам день считается дважды. В таблице цифры за сами дни.');
    var zeroN = 0, refN = 0;
    if (m.ref) picked.forEach(function (g) {
      // Только дни, которые входят в показатель: без дней с неизвестной раздачей.
      dates.forEach(function (d) { ((D.by.intake[g] || {})[d] || []).forEach(function (c) { if (!c.noFeed && T.isNum(c.row.ref)) { refN++; if (c.row.ref === 0) zeroN++; } }); });
    });
    // Условные знаки графика: рисунок и короткая подпись, подробности — в подсказке.
    var signs = [], draw = function (inner) { return '<svg width="22" height="14" viewBox="0 0 22 14" aria-hidden="true">' + inner + '</svg>'; };
    var flat = function (color, wd) { return '<line x1="0" x2="22" y1="7" y2="7" stroke="' + color + '" stroke-width="' + wd + '"/>'; };
    if (each) {
      if (picked.length) signs.push([draw(flat('var(--green-2)', 2.5)), 'группа', '']);
      if (avgOn && !m.src) signs.push([draw(flat('var(--muted)', 1.5)), avgName.toLowerCase(), 'Серая линия на всех графиках одна: среднее по всем выбранным группам.']);
    } else {
      if (zeroN && state.zeros !== 'skip' && !m.jumps) {
        signs.push([draw(flat('var(--muted)', 2) + '<path d="M7 3l8 8m0 -8l-8 8" stroke="var(--muted)" stroke-width="2"/>'), 'остаток 0 кг',
          'Дней с нулевым остатком: ' + zeroN + ' из ' + refN + '. Ноль может означать и «съели всё», и «не взвешивали».']);
      }
    }
    if (zeroN && state.zeros === 'skip') notes.push('Пропущены дни с нулевым остатком: ' + zeroN + ' из ' + refN + '.');
    var signsOf = function (arr) {
      return arr.map(function (x) {
        return x[2] ? '<button type="button" class="cmp-sign has-hint" data-hint="' + esc(x[2]) + '" aria-label="' + esc(x[1] + '. ' + x[2]) + '">' + x[0] + '<span>' + x[1] + '</span></button>'
          : '<span class="cmp-sign">' + x[0] + '<span>' + x[1] + '</span></span>';
      }).join('');
    };
    // Знаки причин: только те, что сейчас видны. У закреплённой группы — только её знаки, при приближении — только дни окна.
    var jumpSigns = function () {
      var seen = {}, pale = false, s0 = seenDays(winOf(ctx));
      drawn.forEach(function (s) {
        if (s.jumps && (!pinned || s.key === pinned)) s.jumps.forEach(function (j, k) { if (j && k >= s0.from && k <= s0.to) { seen[j.kind] = true; if (j.doubt) pale = true; } });
      });
      var out = CAUSES.filter(function (c) { return seen[c.id]; }).map(function (c) {
        return [draw(flat('var(--muted)', 2) + markSvg(c.id, 11, 7, 'var(--muted)', false)), c.label, c.hint];
      });
      if (pale) out.push([draw(flat('var(--muted)', 2) + markSvg('appetite', 11, 7, 'var(--muted)', true)), 'бледный — проверьте остаток',
        'Вывод держится на нулевом остатке, а ноль может означать и «съели всё», и «не взвешивали». Дней с нулём: ' + zeroN + ' из ' + refN + '.']);
      return out.length ? '<span class="cmp-sign">Почему скачок:</span>' + signsOf(out) : '';
    };
    var signsHtml = signsOf(signs), signsNow = null;
    var btn = function (attrs, on, hint, icon) {
      return '<button type="button" class="cmp-tool has-hint' + (on ? ' is-on' : '') + '" ' + attrs + ' data-hint="' + esc(hint) + '" aria-label="' + esc(hint) + '">' +
        '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + icon + '</svg></button>';
    };
    var tool = function (key, val, on, hint, icon) { return btn('data-cmp="' + key + '" data-val="' + val + '"', on, hint, icon); };
    var how = each ? '' : (touch ? '. Можно двумя пальцами на графике' : '. Можно колесом мыши с клавишей Ctrl');
    var toolsHtml = (dates.length > ZOOM_MIN ? btn('data-zoom="all"', false, 'Показать весь период', '<path d="M3 5v14M21 5v14M7 12h10M10 9l-3 3l3 3M14 9l3 3l-3 3"/>') +
        btn('data-zoom="out"', false, 'Показать больше дней', '<path d="M5 12h14"/>') + btn('data-zoom="in"', false, 'Приблизить: меньше дней, но крупнее' + how, '<path d="M5 12h14M12 5v14"/>') : '') +
      (m.src ? '' : tool('line', w3 ? 1 : 3, w3, w3 ? 'Сглаживание включено: каждая точка — среднее за этот день, день до и день после, сам день считается дважды. Нажмите, чтобы показать каждый день.' : 'Сгладить скачки: каждая точка — среднее за этот день, день до и день после, сам день считается дважды',
        '<path d="M2 17l4 -11l4 12l4 -13l4 11l4 -8" stroke-width="1.5" opacity=".45"/><path d="M2 14c4 0 6 -4 10 -3s6 1 10 -2" stroke-width="2.8"/>')) +
      (each ? '' : tool('tall', state.tall ? 0 : 1, state.tall, state.tall ? 'График высокий. Нажмите, чтобы вернуть обычную высоту.' : 'Сделать график выше: линии не так слипаются', '<path d="M12 3v18M8 7l4 -4l4 4M8 17l4 4l4 -4"/>')) +
      (each ? tool('view', 'one', false, 'Показать все группы на одном графике', '<path d="M4 4v16h16"/><path d="M7 15l4 -5l3 3l6 -7"/><path d="M7 11l4 3l3 -5l6 4"/>')
        : tool('view', 'each', false, 'Показать отдельный график для каждой группы', '<rect x="3" y="3" width="8" height="8" rx="1.5"/><rect x="13" y="3" width="8" height="8" rx="1.5"/><rect x="3" y="13" width="8" height="8" rx="1.5"/><rect x="13" y="13" width="8" height="8" rx="1.5"/>'));

    /* Что в изменении СВ на голову дала правка СВ корма в ведомости, а что — количество корма. Считаем по группам,
       где СВ корма между половинами периода изменилось на 1 п.п. и больше: где повысили и где понизили — порознь.
       Веса групп в обеих половинах одни и те же (среднее поголовье за период, для СВ корма — поголовье × роздано
       на голову), иначе переход коров из группы в группу менял бы «повысили» на «понизили».
       Дни, когда у группы ошибочная запись «Съедено СВ», не берутся. */
    var dmNote = [];
    if (m.id === 'dmi' && dates.length > 3) {
      var who = D.groups.filter(isOn), hf = Math.floor(dates.length / 2), up = [], down = [];
      var one = function (g, id, ds) { return agg(D, metricOf(id), [g], ds, st, skip).v; };
      who.forEach(function (g) {
        var p = { name: g, heads: one(g, 'heads', dates), feed: 0 }, whole = true;
        ['dm', 'asfed', 'dmi'].forEach(function (id) {
          p[id] = [one(g, id, dates.slice(0, hf)), one(g, id, dates.slice(dates.length - hf))];
          if (p[id][0] === null || p[id][1] === null) whole = false;
        });
        if (!whole || Math.abs(p.dm[1] - p.dm[0]) < 1 - 1e-9) return;
        p.feed = p.heads * one(g, 'fed', dates);
        (p.dm[1] > p.dm[0] ? up : down).push(p);
      });
      [up, down].forEach(function (list) {
        var pair = function (id, w) {
          return [0, 1].map(function (i) {
            return list.reduce(function (a, p) { return a + p[id][i] * p[w]; }, 0) / list.reduce(function (a, p) { return a + p[w]; }, 0);
          });
        };
        var text = list.length ? T.dmShiftText(pair('dm', 'feed'), pair('asfed', 'heads'), pair('dmi', 'heads')) : '';
        var names = list.slice(0, 4).map(function (p) { return p.name; }).join(', ') + (list.length > 4 ? ' и ещё ' + (list.length - 4) : '');
        if (text) dmNote.push((who.length === 1 ? names : 'По ' + list.length + ' из ' + ofGroups(who.length) + ' (' + names + ')') +
          ', вторая половина периода против первой. ' + text);
      });
    }

    var pShort = shortDate(P.from) + ' – ' + shortDate(P.to), pTxt = pShort + ' · ' + daysWord(dates.length);
    var ctx = { D: D, m: m, st: st, dates: dates, series: lines, tableSeries: drawn, from: P.from, to: P.to, cats: cats, lineOf: lineOf, w: w3 ? 3 : 1, picked: picked, multi: multi, hasList: hasList, skip: skip };
    // Условные знаки под графиком: меняются вместе с выделением и приближением.
    ctx.signs = function () {
      var s0 = seenDays(winOf(ctx)), gap = false;
      if (!each && !m.src) for (var k = s0.from; k <= s0.to && !gap; k++) gap = noData(ctx, k);
      var wrong = ctx.series.some(function (s) { return !s.avg && s.over.some(function (o, k) { return o && k >= s0.from && k <= s0.to; }); });
      var el = $('#cmp-signs'), html = signsHtml + (m.jumps && !each ? jumpSigns() : '') +
        (wrong ? signsOf([[draw('<path d="M11 2l7 11h-14z" fill="var(--bad)"/>'), 'проверьте запись', 'Число за этот день сильно не сходится с обычным: в шкалу графика и в среднее по выбранным оно не входит. Само число — у стрелки и в подсказке дня.']]) : '') +
        (gap ? signsOf([[draw('<rect x="4" y="1" width="14" height="12" rx="2" fill="var(--soft)" stroke="var(--line)"/>'), 'нет данных', 'За этот день показатель не посчитан ни у одной группы на графике.']]) : '');
      if (el && html !== signsNow) { el.innerHTML = html; signsNow = html; }
    };
    // Галочки под графиком. Есть ли что скрывать — по всем группам графика: выделение группы их не меняет.
    var all = graphGroups(ctx), has = function (id) { return !each && tapeRow(ctx, id, all).some(Boolean); }, under = [];
    if (!each && (S.state.info || {}).pilotReceiver === false) under.push(['showWx', 'Погода']);
    if (dmNote.length || has('dm')) under.push(['showDm', 'СВ корма']);
    if (['mixer', 'oper', 'events'].some(has)) under.push(['showLog', 'Что менялось']);
    ctx.under = function () {
      return under.length ? '<div class="cmp-under" role="group" aria-label="Под графиком"><span class="small muted" aria-hidden="true">Под графиком:</span>' + under.map(function (u) {
        return '<label class="mark' + (state[u[0]] ? ' is-on' : '') + '"><input type="checkbox" data-under="' + u[0] + '"' + (state[u[0]] ? ' checked' : '') + '>' + u[1] + '</label>';
      }).join('') + '</div>' : '';
    };
    var plotHtml = each ? '<div id="cmp-plot" class="cmp-minis"></div>' :
      '<div class="cmp-chart"><div class="cmp-tip" id="cmp-tip"><b class="cmp-tip-d"></b>' +
        '<div class="cmp-tip-rows" tabindex="0" role="region" aria-label="Значения за день"></div></div>' +
        '<div id="cmp-plot" class="cmp-plot"></div>' +
        '<div class="cmp-how small muted">Нажмите на график, чтобы выбрать день. Прокручивайте значения в полосе.</div></div>';
    vEl.innerHTML = '<div class="fade-in">' + headHtml +
      '<div class="card cmp-ctl"><div class="cmp-top">' +
        '<label class="field cmp-metric"><span>Показатель</span><select id="cmp-metric"><optgroup label="Каждый день">' + metricOpts(false) + '</optgroup><optgroup label="Редкие замеры">' + metricOpts(true) + '</optgroup></select></label>' +
        '<div class="field cmp-period"><span id="cmp-per-l">Период</span><button type="button" class="h-flt-btn" id="cmp-period" aria-haspopup="dialog" aria-expanded="false" aria-labelledby="cmp-per-l cmp-per-t"><span id="cmp-per-t">' + esc(pShort) + '<span class="cmp-wide">' + esc(' · ' + daysWord(dates.length)) + '</span></span><span class="th-flt-caret" aria-hidden="true">▼</span></button></div>' +
        '<div class="field cmp-groups"><span id="cmp-grp-l">Группы на графике</span><button type="button" class="h-flt-btn" id="cmp-groups" aria-haspopup="dialog" aria-expanded="false" aria-labelledby="cmp-grp-l cmp-grp-t"><span id="cmp-grp-t">' + pickTxt() + '</span><span class="th-flt-caret" aria-hidden="true">▼</span></button></div>' +
        (m.ref && (zeroN || state.zeros === 'skip') ? seg('zeros', [['keep', 'Учитывать'], ['skip', 'Пропускать']], 'Нулевые остатки', ': <span id="cmp-zeros-n">' + zeroN + ' из ' + refN + '</span>') : '') +
      '</div></div>' +
      /* Порядок блоков — как на телефоне: график, названия, панель, знаки, полосы. На широком экране панель встаёт справа стилями.
         Без списка панель появляется только с разбором дня и стоит под полосами, как раньше. */
      '<div class="card cmp-side" id="cmp-graph"><div class="card-head"><h2>' + esc(m.label) + '</h2><span class="small muted cmp-when"><span class="cmp-when-p">' + esc(pTxt) + '</span> <b id="cmp-seen"></b></span>' + (drawn.length ? '<div class="cmp-tools">' + toolsHtml + '</div>' : '') +
        (hasList ? '<button type="button" class="btn btn-sm" id="cmp-panel-toggle" aria-controls="cmp-card"></button>' : '') + '</div>' +
        (drawn.length ? plotHtml + '<div id="cmp-names" class="cmp-names"></div>' : '<div class="empty"><b>' + (series.length ? 'За этот период данных нет' : 'Группы не выбраны') + '</b>' + (series.length ? 'Выберите другой период или показатель.' : 'Откройте «Группы на графике» и отметьте нужные.') + '</div>') +
        (hasList ? '<div id="cmp-card"></div>' : '') +
        (drawn.length ? '<div class="cmp-signs" id="cmp-signs"></div><div id="cmp-zeros-low"></div><div id="cmp-strips" class="cmp-strips">' + (each ? ctx.under() : '') + '</div>' : '') +
        (hasList ? '' : '<div id="cmp-card"></div>') +
        (dmNote.length ? '<div class="warn-inline" id="cmp-dmnote" style="margin:10px 0 0"' + (state.showDm ? '' : ' hidden') + '><div>' + dmNote.map(function (t) { return '<p>' + glue(esc(t)) + '</p>'; }).join('') + '</div></div>' : '') +
        (notes.length ? '<p class="small muted" style="margin:8px 0 0">' + notes.map(esc).join(' ') + '</p>' : '') + '</div>' +
      (drawn.length ? '<div class="card" id="cmp-tbl"></div>' : '') + '</div>';

    live = ctx;
    if (pinned && !lines.some(function (s) { return s.key === pinned; })) pinned = '';
    if (hasList) {
      setPanel(ctx, panelClosed);
      $('#cmp-panel-toggle').onclick = function () { setPanel(ctx, !panelClosed); };
    }
    placeZeros();
    fitWin(ctx);
    // Карточка живёт, пока её день и группа на графике. С недописанным событием не закрывается сама.
    if (card) {
      var onGraph = !each && dates.indexOf(card.date) >= 0 && lines.some(function (s) { return s.key === card.group; });
      if (onGraph) card.off = false;
      else if (!card.off && !C.dirtyForm) { card = null; draft = null; }
    }
    onPin = !each && drawn.length ? function () {
      ctx.signs();
      if (ctx.tape) ctx.tape();
    } : null;
    if (drawn.length) {
      var paintPlot = function () { if (state.view === 'each') drawMinis($('#cmp-plot'), ctx); else drawChart($('#cmp-plot'), ctx); };
      paintPlot();
      ctx.signs();
      if (!each) loadWeather(dates);
      drawTable($('#cmp-tbl'), ctx, place);
      var lastW = $('#cmp-plot').clientWidth, lastH = root.innerHeight;
      onResize = function () {
        var box = $('#cmp-plot');
        // Экран стал телефонным или перестал им быть (поворот): короткие названия и место переключателя нулей зависят от этого.
        if (!box) { stopWatchingPlot(); return; }
        if ((root.innerWidth < 600) !== narrow) { again(); return; }
        if (!box.clientWidth) return;
        if (box.clientWidth !== lastW || (!each && lastH !== root.innerHeight)) {
          lastW = box.clientWidth;
          lastH = root.innerHeight;
          paintPlot();
        }
        if (!each) placeTip();
        if ($('#cmp-card')) fitPanel($('#cmp-card'));
      };
      root.addEventListener('resize', onResize);
      if (!each) root.addEventListener('scroll', placeTip, { passive: true });
      if (root.ResizeObserver) {
        plotObserver = new root.ResizeObserver(onResize);
        plotObserver.observe($('#cmp-plot'));
      }
    }
    bindControls(vEl, ctx, P, rg);
    paintCard(ctx);
    if (ask) setTimeout(showEventForm, 0);      // после маршрутизатора: он прокручивает новый экран в начало
  }

  // ---------- вход в форму события с других экранов ----------
  V.openCompareEvent = function (o) {
    o = o || {};
    var here = /^(summary|compare)$/.test(location.hash.replace(/^#\/?/, '').split('/')[0]);   // разбор адреса как в маршрутизаторе
    if (here && !mayLeave()) return;             // с других экранов спросит сам маршрутизатор
    // o.groups — список групп события. Одна группа из списка — это обычный выбор группы. Сервер принимает до 100.
    var list = (o.groups || []).filter(function (g, i, all) { return g && all.indexOf(g) === i; }).slice(0, 100);
    pending = {
      date: T.isNum(T.dayNum(o.date)) ? o.date : U.todayIso(),
      group: list.length === 1 ? String(list[0]) : String(o.group || ''),
      groups: list.length > 1 ? list.map(String) : [],
      eventType: T.EVENT_TYPES.some(function (p) { return p[0] === o.eventType; }) ? o.eventType : T.EVENT_TYPES[0][0],
      title: String(o.title || '').replace(/[\r\n]+/g, ' ').slice(0, 200),
      mixer: String(o.mixer || ''),
      note: String(o.note || '')                  // полный текст, который не вошёл в название: уйдёт в примечание события
    };
    if (here) { root.App.render(false); pending = null; return; }
    // Не дошли до экрана (отказались уходить, не выбран пользователь) — просьбу забываем.
    root.addEventListener('hashchange', function done() { root.removeEventListener('hashchange', done); pending = null; });
    location.hash = '#/summary';
  };
  function showEventForm() {
    var el = $('#cev-title');
    if (!el) return;
    el.focus({ preventScroll: true });
    $('.cmp-ev').scrollIntoView({ block: 'nearest' });
  }

  // На телефоне переключатель нулей стоит под панелью, перед полосами; на остальных экранах — в строке полей.
  function placeZeros() {
    var z = $('.cmp-zeros'), low = $('#cmp-zeros-low'), top = $('.cmp-top'), to = root.innerWidth < 600 && low ? low : top;
    if (z && to && z.parentNode !== to) to.appendChild(z);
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
          hoverIdx = -1; zoom = null; lastDay = ''; listDay = '';
          again('#cmp-period');
        }
      });
    };
    $('#cmp-groups').onclick = function () {
      var picked = D.groups.filter(isOn);
      // Окно остаётся открытым, а график за ним перерисовывается сразу.
      var redraw = function () { again(); C.reanchorPop($('#cmp-groups')); };
      // У редких замеров линии среднего нет, и переключать нечего.
      var avgs = [{ id: 'avg', label: 'Среднее по выбранным', on: state.avg, mark: ctx.lineOf({ color: 'currentColor' }) }];
      C.openGroupFilterPop($('#cmp-groups'), D.groups, picked.length === D.groups.length ? null : picked, st, function (sel) {
        D.groups.forEach(function (g) { pick(g, !sel || sel.indexOf(g) >= 0); });
        redraw();
      }, {
        title: 'Группы на графике',
        tall: true,
        sets: ctx.cats,
        mark: function (g) { return isOn(g) ? ctx.lineOf(lookOf(g)) : '<svg width="18" height="8" aria-hidden="true"></svg>'; },
        none: function (g) { return agg(D, m, [g], ctx.dates, st).n ? '' : 'нет данных'; },
        extra: m.src ? null : {
          title: '', items: avgs,
          onToggle: function () {
            state.avg = !state.avg;
            avgs[0].on = state.avg;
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
    // Без перерисовки экрана: галочка остаётся той же, на ней держится фокус.
    vEl.firstChild.onchange = function (e) {
      var key = e.target.getAttribute('data-under'), page = e.currentTarget, note = $('#cmp-dmnote');
      if (!key) return;
      // Внизу страницы браузер подвинул бы прокрутку, и галочка ушла бы из-под пальца.
      page.style.minHeight = (root.innerHeight - page.getBoundingClientRect().top) + 'px';
      state[key] = e.target.checked;
      save();
      e.target.parentNode.classList.toggle('is-on', state[key]);
      if (note) note.hidden = !state.showDm;
      if (state.view !== 'each') ctx.paint();
    };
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
    // Все точки ошибочные (замесы по 300 % весь период): шкала — по ним самим.
    if (!vals.length) ctx.series.forEach(function (s) { vals = vals.concat(sortedVals(s.raw)); });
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
        if (s.avg) return;                       // среднее складывается из групп, которые и так проверены
        var n = T.intakeRefNormFor(T.groupTypeFor(g, ctx.st), ctx.st);
        if (!out) out = n;
        else if (out[0] !== n[0] || out[1] !== n[1]) same = false;
      });
    });
    if (!out && same) out = T.intakeRefNormFor('lact', ctx.st);
    return same ? out : null;
  }
  // Линия рвётся на днях без данных. joined — редкие замеры: их точки соединяются напрямую, как раньше.
  function pathOf(v, X, Y, joined) {
    var d = '', pen = false;
    v.forEach(function (x, i) {
      if (x === null) { if (!joined) pen = false; return; }
      d += (pen ? 'L' : 'M') + X(i).toFixed(1) + ' ' + Y(x).toFixed(1);
      pen = true;
    });
    return d;
  }
  // Связки через пропуски: от последней точки до следующей.
  function gapOf(v, X, Y) {
    var d = '', p = -1;
    v.forEach(function (x, i) {
      if (x === null) return;
      if (p >= 0 && i - p > 1) d += 'M' + X(p).toFixed(1) + ' ' + Y(v[p]).toFixed(1) + 'L' + X(i).toFixed(1) + ' ' + Y(x).toFixed(1);
      p = i;
    });
    return d;
  }
  function gapSvg(v, X, Y, color, clip) {
    var d = gapOf(v, X, Y);
    return d ? '<path class="cmp-gap" clip-path="url(#' + clip + ')" d="' + d + '" fill="none" stroke="' + color + '" stroke-width="1.6" stroke-dasharray="1 5" stroke-linecap="round" opacity=".5"/>' : '';
  }
  // Точка без соседей с обеих сторон: отрезка у неё нет, без кружка её не видно.
  function lone(v, i) { return v[i] !== null && (i === 0 || v[i - 1] === null) && (i === v.length - 1 || v[i + 1] === null); }
  function noData(ctx, k) { return ctx.series.every(function (s) { return s.raw[k] === null; }); }

  /* Ошибочные записи: точка группы далеко от всех точек периода (дальше трёх размахов между четвертями)
     и больше чем вдвое выше или ниже обычного уровня своей группы. Группа со своим уровнем сюда не попадает.
     У загрузки миксера ошибочна и точка с замесом, упёршимся в 300 %: до этого числа программа обрезает.
     Набор считается по всему периоду. over[k]: 1 — выше графика, −1 — ниже, 0 — обычная точка.
     Отмечает over у рядов групп и возвращает те же точки парами { 'группа|день': true }: в среднее они не входят. */
  var WILD = ['dmi', 'asfed', 'fed', 'dm', 'heads', 'fill', 'milk', 'fe'];
  function quantile(sorted, p) { var i = (sorted.length - 1) * p, a = Math.floor(i); return sorted[a] + (sorted[Math.min(a + 1, sorted.length - 1)] - sorted[a]) * (i - a); }
  function sortedVals(v) { return v.filter(function (x) { return x !== null; }).sort(function (a, b) { return a - b; }); }
  function markWild(series, m, D, dates) {
    var all = [], wrong = {};
    series.forEach(function (s) { s.over = s.raw.map(function () { return 0; }); });
    if (WILD.indexOf(m.id) < 0) return wrong;
    series.forEach(function (s) { all = all.concat(sortedVals(s.raw)); });
    all.sort(function (a, b) { return a - b; });
    var far = all.length >= 8, q1 = far && quantile(all, 0.25), q3 = far && quantile(all, 0.75);
    var side = function (x) { return !far ? 0 : (x > q3 + 3 * (q3 - q1) ? 1 : (x < q1 - 3 * (q3 - q1) ? -1 : 0)); };
    var capped = function (g, d) { return m.id === 'fill' && ((D.by.intake[g] || {})[d] || []).some(function (c) { return c.row.mixerFillMaxPct >= 300; }); };
    series.forEach(function (s) {
      var mine = sortedVals(s.raw), usual = mine.length < 3 ? quantile(all, 0.5) : quantile(mine, 0.5);
      s.raw.forEach(function (x, k) {
        if (x === null) return;
        if (capped(s.key, dates[k])) s.over[k] = 1;
        else if (side(x) && (x > usual * 2 || x < usual / 2)) s.over[k] = side(x);
        if (s.over[k]) wrong[s.key + '|' + dates[k]] = true;
      });
    });
    return wrong;
  }
  // Ошибочная запись в разборе дня: что обычно у этой группы и где проверить.
  function wrongHtml(ctx, s, k) {
    if (!s || s.avg || k < 0 || !s.over[k]) return '';
    var m = ctx.m, unit = unitOf(m) || (m.id === 'heads' ? 'гол.' : ''), mine = sortedVals(s.raw);
    var usual = mine.length < 3 ? '.' : ': обычно у этой группы около ' + bigNum(quantile(mine, 0.5), m.dec) + (unit ? '\u00A0' + unit : '') + (unit === 'гол.' ? '' : '.');
    return '<p class="cmp-day-wrong">Похоже на ошибку в записи' + usual + ' Проверьте «Потребление» за этот день.</p>';
  }
  // Единица из названия показателя: «Съедено СВ на голову, кг» — «кг».
  function unitOf(m) { var cut = m.label.lastIndexOf(', '); return cut > 0 ? m.label.slice(cut + 2) : ''; }
  // Число для подписи у стрелки: «1 244», «89», «0,4».
  function bigNum(v, d) {
    var t = v.toFixed(Math.abs(v) >= 100 ? 0 : d).split('.');
    return t[0].replace(/\B(?=(\d{3})+$)/g, '\u00A0') + (t[1] ? ',' + t[1] : '');
  }

  // Ширина подписи на графике, px.
  var ruler = null;
  function textWidth(txt, el, font) {
    if (!ruler) ruler = document.createElement('canvas').getContext('2d');
    if (!ruler) return txt.length * 7.5;
    ruler.font = (font || '12px') + ' ' + root.getComputedStyle(el).fontFamily;
    return ruler.measureText(txt).width;
  }

  function drawChart(box, ctx) {
    var W = box.clientWidth || 280, small = W < 560, H = Math.round((small ? 300 : 380) * (state.tall ? 1.7 : 1)), n = ctx.dates.length, m = ctx.m;
    var T0 = 12, B = 28, L = 42, zoomable = canZoom(ctx), tip = $('#cmp-tip');
    var chart = box.parentNode, values = $('.cmp-tip-rows', tip);
    var head = $('.top'), nav = $('#nav'), top = head ? head.offsetHeight : 0;
    var bottom = root.innerHeight - (nav && nav.offsetWidth > root.innerWidth / 2 ? nav.offsetHeight : 0);
    // В тесном окне достаточно одной строки с каждой стороны в момент переноса.
    var row = state.tall ? 26 : 32, gapY = 4, room = bottom - top;
    H = Math.min(H, Math.max(120, room - 2 * (row + gapY)));
    var full = room < 500 || ctx.series.length <= (small ? 2 : 4) ? 54 : 76;
    var foot = small && room - H >= 54 + row + 2 * gapY ? 54 : row;
    chart.style.setProperty('--tip-h', full + 'px');
    chart.style.setProperty('--foot-h', foot + 'px');
    // Названия справа — только если каждое помещается целиком, иначе они идут под графиком.
    var need = Math.ceil(ctx.series.reduce(function (a, s) { return Math.max(a, textWidth(s.short, box)); }, 0)) + 28;
    var labels = !small && ctx.series.length * 15 <= H - T0 - B && need <= Math.min(260, W * 0.3);
    var R = labels ? need : 20, PW = W - L - R, strips = $('#cmp-strips');
    var w, sc, s0, hotKey = '', tipAt = '', frame = 0;
    var X = function (i) { return w.b > w.a ? L + PW * (i - w.a) / (w.b - w.a) : L + PW / 2; };
    var Y = function (v) { return T0 + (H - T0 - B) * (1 - (v - sc.lo) / (sc.hi - sc.lo)); };
    var inWin = function (k) { return k >= s0.from && k <= s0.to; };

    // Полосы под графиком — в своём блоке: на узком экране между ним и графиком стоит панель. Ширина и дни у них общие.
    box.innerHTML = '<svg class="cmp-svg cmp-main" id="cmp-svg" viewBox="0 0 ' + W + ' ' + H + '" width="' + W + '" height="' + H + '" tabindex="0" role="img" aria-describedby="cmp-tip" aria-label="' + esc(m.label) + '. Стрелки влево и вправо переключают дни, ' + (m.jumps ? 'Enter открывает ' + (ctx.hasList ? 'список групп за день или разбор выделенной группы, ' : 'разбор дня, ') : '') +
      (zoomable ? 'плюс и минус меняют масштаб, ноль показывает весь период, ' : '') + 'все цифры есть в таблице ниже."></svg>';
    strips.innerHTML = ctx.under() + '<div id="cmp-wx"></div><div id="cmp-dm"></div><div id="cmp-tape"></div>';
    var svg = $('#cmp-svg', box);
    var fitValues = function () {
      var selected = $('.is-hot', values);
      values.scrollTop = selected && selected.offsetTop + selected.offsetHeight > values.clientHeight ? selected.offsetTop : 0;
      var scrollable = values.scrollHeight > values.clientHeight;
      if (scrollable !== tip.classList.contains('can-scroll')) {
        tip.classList.toggle('can-scroll', scrollable);
        if (ctx.hasList) explainDay();
      }
    };
    ctx.placeTip = function () {
      var pos = chart.getBoundingClientRect(), space = Math.floor(pos.top + full - top);
      var below = space < row, height = below ? foot : Math.min(full, space);
      var wxSvg = tipAt === 'wx' && $('#cmp-wx-svg', strips);
      var wxBox = wxSvg && wxSvg.getBoundingClientRect();
      // Полоса погоды на телефоне бывает на несколько экранов ниже графика.
      // Пока на неё указывают, переносим туда единственную полосу значений.
      var nearWeather = wxBox && pos.bottom - foot < top && wxBox.bottom > top && wxBox.top < bottom;
      if (nearWeather) {
        height = full;
        var afterDays = wxSvg.parentNode.getBoundingClientRect().bottom + gapY;
        var y = afterDays + full <= bottom ? afterDays : wxBox.top - gapY - full;
        tip.style.top = (y - pos.top) + 'px';
      } else tip.style.top = '';
      chart.classList.toggle('tip-below', below && !nearWeather);
      tip.classList.toggle('is-short', height < 54);
      if (tip.style.height !== height + 'px') {
        tip.style.height = height + 'px';
        fitValues();
      }
    };

    // Подписи дней: под графиком и ещё раз под полосами, когда те стоят далеко от него.
    var dayTicks = function (y) {
      var h = '', each = Math.max(1, Math.ceil((w.b - w.a + 1) * 46 / PW));
      for (var i = n - 1; i >= 0; i -= each) if (inWin(i)) h += '<text x="' + X(i).toFixed(1) + '" y="' + y + '" text-anchor="middle" font-size="12" fill="var(--muted)">' + shortDate(ctx.dates[i]) + '</text>';
      return h;
    };
    var daysHtml = function () { return '<svg class="cmp-days" width="' + W + '" height="20" viewBox="0 0 ' + W + ' 20" aria-hidden="true">' + dayTicks(14) + '</svg>'; };

    var plotHtml = function () {
      var h = '', marks = '', cl = w.a > 1e-6 ? L : L - 4, cr = w.b < n - 1 - 1e-6 ? W - R : W - R + 4;
      if (sc.band) {
        var y1 = Y(Math.min(sc.hi, sc.band[1])), y0 = Y(Math.max(sc.lo, sc.band[0]));
        if (y0 > y1) h += '<rect x="' + L + '" y="' + y1.toFixed(1) + '" width="' + PW + '" height="' + (y0 - y1).toFixed(1) + '" fill="var(--good)" opacity=".1"/>' +
          '<text x="' + (L + 6) + '" y="' + (y1 + 14).toFixed(1) + '" font-size="12" fill="var(--good)" stroke="var(--card)" stroke-width="3" paint-order="stroke">норма ' + T.fmt(sc.band[0], 1) + '–' + T.fmt(sc.band[1], 1) + ' %</text>';
      }
      for (var t = sc.lo; t <= sc.hi + 1e-9; t += sc.step) {
        h += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + Y(t).toFixed(1) + '" y2="' + Y(t).toFixed(1) + '" stroke="var(--soft)"/>' +
          '<text x="' + (L - 8) + '" y="' + (Y(t) + 4).toFixed(1) + '" text-anchor="end" font-size="12" fill="var(--muted)">' + num(t, sc.dec) + '</text>';
      }
      h += dayTicks(H - 8);

      h += '<line class="cmp-l-day" y1="' + T0 + '" y2="' + (H - B) + '" stroke="var(--corn)" stroke-width="2" visibility="hidden"/>';
      h += '<clipPath id="cmp-clip"><rect x="' + cl + '" y="0" width="' + (cr - cl) + '" height="' + H + '"/></clipPath>';
      // День, за который нет ни одной точки ни у одной линии. У редких замеров такие дни — обычное дело, их не отмечаем.
      var step = w.b > w.a ? PW / (w.b - w.a) : PW, half = step / 2;
      if (!m.src) for (var q = s0.from; q <= s0.to; q++) {
        if (!noData(ctx, q)) continue;
        var x0 = Math.max(L, X(q) - half), x1 = Math.min(W - R, X(q) + half), fits = x1 - x0 >= textWidth('данных', box, root.innerWidth < 900 ? '13px' : '11px') + 2;
        h += '<g class="cmp-nodata" data-day="' + ctx.dates[q] + '"><rect x="' + x0.toFixed(1) + '" y="' + T0 + '" width="' + Math.max(2, x1 - x0).toFixed(1) + '" height="' + (H - T0 - B) + '" fill="var(--soft)" opacity=".8"/>' +
          (fits ? '<text text-anchor="middle" font-size="11" fill="var(--muted)"><tspan x="' + ((x0 + x1) / 2).toFixed(1) + '" y="' + (T0 + 14) + '">нет</tspan><tspan x="' + ((x0 + x1) / 2).toFixed(1) + '" y="' + (T0 + 27) + '">данных</tspan></text>' : '') + '</g>';
      }
      var showDots = Boolean(m.src) || n === 1;
      ctx.series.slice().reverse().forEach(function (s) {
        h += '<g class="cmp-line" data-key="' + esc(s.key) + '"><path clip-path="url(#cmp-clip)" d="' + pathOf(s.v, X, Y, Boolean(m.src)) + '" fill="none" stroke="' + s.color + '" stroke-width="' + (s.avg ? 3 : 2) + '" stroke-dasharray="' + s.dash + '" stroke-linejoin="round" stroke-linecap="' + (s.dash ? 'butt' : 'round') + '"/>' +
          (m.src ? '' : gapSvg(s.v, X, Y, s.color, 'cmp-clip'));
        s.v.forEach(function (v, k) {
          if (v === null || !inWin(k)) return;
          var x = X(k), y = Y(v), mk = s.marks && s.marks[k];
          if (s.jumps && s.jumps[k]) marks += '<g class="cmp-mark" data-g="' + esc(s.key) + '" data-day="' + ctx.dates[k] + '">' + markSvg(s.jumps[k].kind, x, y, s.color, s.jumps[k].doubt) + '</g>';
          else if (m.ref && !m.jumps && mk && mk.zero && state.zeros !== 'skip') h += '<path class="cmp-zero" d="M' + (x - 3.5).toFixed(1) + ' ' + (y - 3.5).toFixed(1) + 'l7 7m0 -7l-7 7" stroke="' + s.color + '" stroke-width="2"/>';
          else if (showDots || lone(s.v, k)) h += '<circle cx="' + x.toFixed(1) + '" cy="' + y.toFixed(1) + '" r="4" fill="' + s.color + '" stroke="var(--card)" stroke-width="2"/>';
        });
        h += '</g>';
      });
      // Знаки скачков — отдельным слоем поверх всех линий: чужие линии бледнеют, а в знак по-прежнему можно попасть.
      h += '<g class="cmp-marks">' + marks + '</g>';
      if (labels) h += endLabels();
      return h + oversHtml() + '<line class="cmp-l-cross" y1="' + T0 + '" y2="' + (H - B) + '" stroke="var(--muted)" visibility="hidden"/>';
    };
    /* Ошибочная запись: стрелка у края графика и подпись с настоящим числом. Подпись встаёт справа от стрелки,
       а если там занято или край — слева; не помещается — остаётся стрелка, число есть в подсказке.
       Несколько записей в один день идут стопкой, у одного края — не больше трёх подписей; когда стрелок больше
       четырёх, вместо лишних — одна «ещё N групп». */
    var oversHtml = function () {
      var found = [], edges = {}, items = [], used = {}, unit = unitOf(m), h = '';
      ctx.series.forEach(function (s) { s.over.forEach(function (o, k) { if (o && inWin(k)) found.push({ s: s, k: k, up: o > 0, x: X(k) }); }); });
      found.sort(function (a, b) { return a.x - b.x; });
      found.forEach(function (it) { var key = it.k + (it.up ? 'u' : 'd'); (edges[key] = edges[key] || []).push(it); });
      Object.keys(edges).forEach(function (key) {
        var list = edges[key];
        if (list.length > 3) {
          if (list.length === 4) list[3].mute = true;
          else list = list.slice(0, 3).concat({ more: list.length - 3, k: list[0].k, up: list[0].up, x: list[0].x });
        }
        list.forEach(function (it, row) {
          it.row = row;
          it.txt = it.more ? 'ещё ' + it.more + '\u00A0' + groupsWord(it.more) + ': проверьте записи'
            : it.s.short + ': ' + bigNum(it.s.raw[it.k], m.dec) + (unit ? '\u00A0' + unit : '') + ' — проверьте запись';
          items.push(it);
        });
      });
      items.forEach(function (it) {
        var tw = textWidth(it.txt, box, 'bold 13px') + 2, line = (it.up ? 'u' : 'd') + it.row, busy = used[line] = used[line] || [];
        var free = function (a, b) {
          return a >= L - 2 && b <= W - 2 && !busy.some(function (u) { return a < u[1] + 6 && b > u[0] - 6; }) &&
            !items.some(function (o) { return o !== it && o.up === it.up && o.row === it.row && a < o.x + 10 && b > o.x - 10; });
        };
        var a = it.x + 12, b = it.x - 12 - tw;
        if (!it.mute && free(a, a + tw)) { it.tx = a; it.anchor = 'start'; busy.push([a, a + tw]); }
        else if (!it.mute && free(b, b + tw)) { it.tx = it.x - 12; it.anchor = 'end'; busy.push([b, b + tw]); }
        var color = 'var(--bad)', dy = it.row * 14, tip = it.up ? T0 - 8 + dy : H - B + 6 - dy, ty = it.up ? T0 + 4 + dy : H - B - 3 - dy;
        var left = it.tx === undefined ? it.x - 12 : Math.min(it.x - 12, it.anchor === 'end' ? b : it.tx), right = it.tx === undefined ? it.x + 12 : Math.max(it.x + 12, it.anchor === 'end' ? it.tx : it.tx + tw);
        h += '<g class="cmp-over"' + (it.s ? ' data-g="' + esc(it.s.key) + '"' : '') + ' data-day="' + ctx.dates[it.k] + '" aria-label="' + esc(it.txt) + '">' +
          '<rect x="' + left.toFixed(1) + '" y="' + ((it.up ? tip : tip - 11) - 3).toFixed(1) + '" width="' + (right - left).toFixed(1) + '" height="17" fill="transparent"/>' +
          '<path d="M' + it.x.toFixed(1) + ' ' + tip + (it.up ? 'l7 11h-14z' : 'l7 -11h-14z') + '" fill="' + color + '" stroke="var(--card)" stroke-width="1.5" paint-order="stroke"/>' +
          (it.tx === undefined ? '' : '<text x="' + it.tx.toFixed(1) + '" y="' + ty + '" text-anchor="' + it.anchor + '" font-size="12.5" font-weight="700" fill="' + color + '" stroke="var(--card)" stroke-width="4" paint-order="stroke">' + esc(it.txt) + '</text>') + '</g>';
      });
      return h;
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

    ctx.tape = function () { drawTape(strips, ctx, { W: W, X: X, seen: s0, small: small, days: daysHtml }); };
    ctx.wx = function () { drawWeather($('#cmp-wx', strips), ctx, { W: W, L: L, R: R, X: X, w: w, small: small, dayAt: dayAt, days: daysHtml, tip: function (k) { showTip(k, '', 'wx'); } }); };
    // Вертикаль дня на графике и на полосе погоды — одна и та же.
    var lineAtDay = function (id, k) {
      $$(id, box).concat($$(id, strips)).forEach(function (el) {
        el.setAttribute('visibility', k >= 0 ? 'visible' : 'hidden');
        if (k >= 0) { el.setAttribute('x1', X(k)); el.setAttribute('x2', X(k)); }
      });
    };
    // Вертикаль стоит на дне панели: и у списка групп, и у разбора.
    ctx.showDay = function (painting) {
      var k = ctx.dates.indexOf(panelDay(ctx));
      lineAtDay('.cmp-l-day', inWin(k) ? k : -1);
      if (!painting) showTip(hoverIdx < 0 ? -1 : k, hotKey, tipAt);
    };
    // Перерисовать только график и ленту. Сам элемент svg остаётся: на нём держатся фокус, палец и перетаскивание.
    ctx.paint = function () {
      if (frame) { root.cancelAnimationFrame(frame); frame = 0; }
      w = winOf(ctx); s0 = seenDays(w); sc = scaleOf(ctx, w);
      svg.innerHTML = plotHtml();
      svg.classList.toggle('is-zoomed', Boolean(zoom));
      ctx.wx();
      ctx.tape();
      ctx.showDay(true);
      showTip(drag ? -1 : hoverIdx, hotKey, tipAt);
      paintZoom(ctx);
      ctx.signs();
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
        b.onclick = function () { pinName(ctx, b.dataset.name); };
      });
      showName();
    }

    // Наведение временное. При переходе к цифрам по диагонали возвращаем день,
    // выбранный нажатием, даже если мышь успела пройти над соседними датами.
    var showTip = function (k, hot, from) {
      var wasWeather = tipAt === 'wx';
      hoverIdx = k = inWin(k) ? k : -1;
      hotKey = k < 0 ? '' : hot || '';
      tipAt = k < 0 ? '' : from || '';
      var day = k < 0 ? panelDay(ctx) : '';
      if (k < 0) {
        k = ctx.dates.indexOf(day || lastDay);
        if (!inWin(k)) k = s0.to;
      }
      lineAtDay('.cmp-l-cross', ctx.dates[k] === day ? -1 : k);
      var out = weatherOn(ctx.dates[k]), cnt = avgCount(ctx, k);
      // У ошибочной записи точки на линии нет, но в подсказке стоит её настоящее число.
      var val = function (s) { return s.over[k] ? s.raw[k] : s.v[k]; };
      var rows = ctx.series.filter(function (s) { return val(s) !== null; }).sort(function (a, b) { return (b.avg ? 1 : 0) - (a.avg ? 1 : 0) || val(b) - val(a); });
      var key = hotKey || pinned;
      var html = (rows.length ? rows.map(function (s) {
        var mk = s.marks && s.marks[k], extra = '';
        if (s.avg) extra = cnt.n + ' из ' + ofGroups(cnt.of);
        else if (m.jumps && movedOn(ctx.D, s.key, ctx.dates[k])) extra = 'перевод' + (s.over[k] ? ', проверьте запись' : '');
        else if (s.over[k]) extra = 'проверьте запись';
        else if (s.jumps && s.jumps[k]) extra = tipCause(s.jumps[k]);
        else if (m.id === 'dmi' && mk && mk.dm) extra = 'СВ ' + T.fmt(mk.dm[0], 1) + '→' + T.fmt(mk.dm[1], 1) + ' %';
        else if (m.ref && m.id !== 'ref' && mk && mk.zero) extra = 'остаток 0';
        if (milkMetric(m)) {
          var source = s.avg ? agg(ctx.D, m, s.groups, [ctx.dates[k]], ctx.st, s.skip).sources : milkSource(ctx, s.key, ctx.dates[k]);
          extra = [source, extra].filter(Boolean).join(' · ');
        }
        return '<div' + (s.key === key ? ' class="is-hot"' : '') + '>' + ctx.lineOf(s, 14) + '<span>' + esc(s.short) + (extra ? ' <small>' + esc(extra) + '</small>' : '') + '</span><b>' + num(val(s), m.dec) + '</b></div>';
      }).join('') : '<div>Данных нет</div>') +
        (cnt.wrong && rows.some(function (s) { return s.avg; }) ? '<div class="cmp-tip-wx">Среднее — ' + withoutWrong(cnt) + '</div>' : '') +
        (!m.src && rows.length && cnt.none ? '<div class="cmp-tip-wx">Нет данных: ' + cnt.none + ' из ' + ofGroups(cnt.of) + '</div>' : '') + (out ? '<div class="cmp-tip-wx">На улице ' + esc(out) + '</div>' : '');
      $('.cmp-tip-d', tip).textContent = T.ruDate(ctx.dates[k]);
      values.innerHTML = html;
      if (wasWeather || tipAt === 'wx') placeTip();
      fitValues();
      paintHot(key);
    };
    var dayAt = function (px) { return Math.max(s0.from, Math.min(s0.to, Math.round(w.a + (px - L) / PW * (w.b - w.a)))); };
    /* Что под мышью или пальцем: ближайшее из двух — точка линии в нажатом столбце дня (до 18 px по высоте)
       или знак скачка (22 px пальцем, 12 px мышью). Без сравнения знак выигрывает, только если нажали в него самого.
       У закреплённой группы знак не ищем: палец рядом с её знаком в соседнем дне открыл бы не тот день. */
    var aim = function (e) {
      // Текст возле стрелки может заходить в соседние дни. Показываем день самой записи.
      var over = e.target.closest && e.target.closest('.cmp-over');
      if (over) return { k: ctx.dates.indexOf(over.dataset.day), key: over.dataset.g || '' };
      var r = svg.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top, k = dayAt(px);
      var far = function (i, v) { return Math.sqrt(Math.pow(X(i) - px, 2) + Math.pow(Y(v) - py, 2)); };
      var line = null, ld = Infinity, mark = null, md = touchy(e) ? 22 : 12;
      ctx.series.forEach(function (s) {
        if (s.v[k] !== null && Math.abs(Y(s.v[k]) - py) < 18 && far(k, s.v[k]) < ld) { ld = far(k, s.v[k]); line = { k: k, key: s.key }; }
        if (s.jumps && !pinned) s.jumps.forEach(function (j, i) {
          if (j && inWin(i) && far(i, s.v[i]) < md) { md = far(i, s.v[i]); mark = { k: i, key: s.key }; }
        });
      });
      return (mark && (!line || md <= 8 || md <= ld) ? mark : line) || { k: k, key: '' };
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
      var a = aim(e);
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
      var a = aim(e);
      if (a.k !== hoverIdx || a.key !== hotKey || tipAt) showTip(a.k, a.key);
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
      var lbl = e.target.closest && e.target.closest('.cmp-lbl'), a = aim(e);
      if (lbl) { pinName(ctx, lbl.dataset.key); return; }
      lastDay = ctx.dates[a.k];
      if (!m.jumps) { setPin(a.key && a.key !== pinned ? a.key : ''); return; }
      /* Что открыть: стрелку ошибочной записи — её группу и день; закреплена группа — её, где бы в столбце дня
         ни нажали; иначе то, что ближе (знак или линия); мимо — список групп за день.
         У стрелки «ещё N групп» группы нет: за ней тоже список. */
      var over = e.target.closest && e.target.closest('.cmp-over');
      var day = over ? over.dataset.day : ctx.dates[a.k], g = (over && over.dataset.g) || pinned || (over ? '' : a.key);
      lastDay = day;
      if (g) openDay(ctx, day, g); else openList(ctx, day);
    };
    svg.onkeydown = function (e) {
      if (e.key === 'Escape') { if (card) { closeCard(ctx); return; } setPin(''); showTip(-1); return; }
      if ((e.key === 'Enter' || e.key === ' ') && m.jumps) {
        e.preventDefault();
        // День не выбран стрелками — тот, что стоит в панели.
        var day = hoverIdx >= 0 ? ctx.dates[hoverIdx] : panelDay(ctx);
        if (ctx.dates.indexOf(day) < 0) day = listDate(ctx);
        if (pinned || !ctx.hasList) openDay(ctx, day, pinned || ctx.series[0].key, true);
        else openList(ctx, day, true);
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
    placeTip();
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

  // ---------- погода под графиком ----------
  /* Сутки приходят с компьютера фермы отдельно от записей: {дата: [средняя, минимум, максимум, влажность]}.
     Последний ответ живёт между открытиями экрана, чтобы полоса не мигала. */
  var WX_KEEP = 30 * 60000, WX_H = 78;
  var wx = { key: '', at: 0, data: null, fail: false };
  function loadWeather(dates) {
    if ((S.state.info || {}).pilotReceiver !== false) return;
    // На два дня раньше: погода накануне нужна карточке первого дня.
    var a = C.shiftIsoDays(dates[0], -2), b = dates[dates.length - 1], key = a + '|' + b;
    if (wx.key === key && Date.now() - wx.at < WX_KEEP) return;
    wx.key = key; wx.at = Date.now(); wx.fail = false;
    S.api('/api/weather?from=' + a + '&to=' + b).then(function (r) {
      if (wx.key !== key) return;            // пока ждали, период сменили
      wx.data = r;
      if (r.error) wx.at -= WX_KEEP / 2;     // без связи сервер повторяет раз в 15 минут
      S.LS.set('tmr.wx', Boolean(r.place));
    }, function () {
      if (wx.key === key) { wx.at = 0; wx.fail = true; }
    }).then(function () {
      if (wx.key !== key || !live || !live.wx || !document.body.contains($('#cmp-wx'))) return;
      live.paint();
      paintDayWeather();
    });
  }
  V.resetWeather = function () { wx = { key: '', at: 0, data: null, fail: false }; };
  function weatherDay(d) { return wx.data && wx.data.place && wx.data.days[d] || null; }
  function weatherOn(d) { var w = weatherDay(d); return w ? T.weatherText(w, d === U.todayIso()) : ''; }

  // Полоса — от самой низкой до самой высокой за сутки, линия — средняя. Дни стоят ровно под днями графика.
  function drawWeather(box, ctx, geo) {
    var r = wx.data, head = function (html) { return '<p class="small muted cmp-tape-h">' + html + '</p>'; };
    if (!state.showWx || (S.state.info || {}).pilotReceiver !== false) { box.innerHTML = ''; return; }
    if (!r) { box.innerHTML = !wx.fail && S.LS.get('tmr.wx', false) ? head('Загружаю погоду…') + '<div style="height:' + WX_H + 'px"></div>' : ''; return; }
    if (!r.place) { box.innerHTML = head('Здесь может быть температура на улице: <a href="#/settings/integrations">выберите место в настройках</a>.'); return; }
    var days = ctx.dates.map(weatherDay), known = days.filter(Boolean), last = ctx.dates[ctx.dates.length - 1];
    var trouble = r.error && !weatherDay(last) ? r.error + '.' : '';
    if (!known.length) { box.innerHTML = head('Температуры на улице за эти дни нет. ' + esc(trouble)); return; }
    // Шкала — по всему периоду: при приближении она не прыгает.
    var lo = Math.min.apply(null, known.map(function (d) { return d[1]; })), hi = Math.max.apply(null, known.map(function (d) { return d[2]; }));
    if (hi - lo < 4) { hi = (hi + lo) / 2 + 2; lo = hi - 4; }
    var step = [1, 2, 5, 10].filter(function (s) { return Math.floor(hi / s) - Math.ceil(lo / s) < 4; })[0] || 20;
    var W = geo.W, L = geo.L, X = geo.X, n = days.length, Y = function (v) { return 8 + (WX_H - 16) * (1 - (v - lo) / (hi - lo)); };
    var at = function (i, k) { return X(i).toFixed(1) + ' ' + Y(days[i][k]).toFixed(1); }, h = '';
    for (var t = Math.ceil(lo / step) * step; t <= hi; t += step) {
      h += '<line x1="' + L + '" x2="' + (W - geo.R) + '" y1="' + Y(t).toFixed(1) + '" y2="' + Y(t).toFixed(1) + '" stroke="var(--' + (t === 0 ? 'line' : 'soft') + ')"/>' +
        '<text x="' + (L - 8) + '" y="' + (Y(t) + 4).toFixed(1) + '" text-anchor="end" font-size="12" fill="var(--muted)">' + T.tempText(t).replace('\u00A0°C', '') + '</text>';
    }
    var cl = geo.w.a > 1e-6 ? L : L - 4, cr = geo.w.b < n - 1 - 1e-6 ? W - geo.R : W - geo.R + 4;
    h += '<clipPath id="cmp-wx-clip"><rect x="' + cl + '" y="0" width="' + (cr - cl) + '" height="' + WX_H + '"/></clipPath><g clip-path="url(#cmp-wx-clip)">';
    // День без данных разрывает полосу: выдумывать погоду между днями нельзя.
    var runs = [], run = null;
    days.forEach(function (d, i) { if (!d) { run = null; return; } if (!run) runs.push(run = []); run.push(i); });
    runs.forEach(function (ids) {
      if (ids.length === 1) {
        var i = ids[0], y = Y(days[i][2]);
        h += '<rect x="' + (X(i) - 3).toFixed(1) + '" y="' + y.toFixed(1) + '" width="6" height="' + Math.max(2, Y(days[i][1]) - y).toFixed(1) + '" fill="var(--muted)" opacity=".22"/>' +
          '<circle cx="' + X(i).toFixed(1) + '" cy="' + Y(days[i][0]).toFixed(1) + '" r="2.5" fill="var(--muted)"/>';
        return;
      }
      h += '<path d="M' + ids.map(function (i) { return at(i, 2); }).join('L') + 'L' + ids.slice().reverse().map(function (i) { return at(i, 1); }).join('L') + 'Z" fill="var(--muted)" opacity=".22"/>' +
        '<path d="M' + ids.map(function (i) { return at(i, 0); }).join('L') + '" fill="none" stroke="var(--muted)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>';
    });
    h += '</g>' + ['day', 'cross'].map(function (id) {
      return '<line class="cmp-l-' + id + '" y1="0" y2="' + WX_H + '" stroke="var(--' + (id === 'day' ? 'corn' : 'muted') + ')"' + (id === 'day' ? ' stroke-width="2"' : '') + ' visibility="hidden"/>';
    }).join('');
    var avg = known.map(function (d) { return d[0]; }), from = (r.place.stationName || '№\u00A0' + r.place.station) + ', ' + r.place.km + '\u00A0км';
    box.innerHTML = head('На улице, °C' + (geo.small ? '' : ': линия — средняя за сутки, полоса — от самой низкой до самой высокой') + ' · станция ' + esc(from) + ' · Meteostat' + (trouble ? '. ' + esc(trouble) : '')) +
      '<svg class="cmp-svg" id="cmp-wx-svg" width="' + W + '" height="' + WX_H + '" viewBox="0 0 ' + W + ' ' + WX_H + '" role="img" aria-label="Температура на улице по дням: средняя за сутки от ' +
      T.tempText(Math.min.apply(null, avg)) + ' до ' + T.tempText(Math.max.apply(null, avg)) + '. Значения за день — в подсказке графика и в разборе дня.">' + h + '</svg>' + geo.days();
    var svg = $('#cmp-wx-svg', box), dayOf = function (e) { return geo.dayAt(e.clientX - svg.getBoundingClientRect().left); };
    svg.onpointerdown = svg.onpointermove = function (e) { geo.tip(dayOf(e)); };
    svg.onpointerleave = function (e) { if (e.pointerType === 'mouse') geo.tip(-1); };
    svg.onpointercancel = function () { geo.tip(-1); };
    svg.onclick = function (e) {
      var k = dayOf(e);
      lastDay = ctx.dates[k];
      if (!ctx.m.jumps) return;
      // Закреплена группа — её разбор, иначе список групп за день.
      if (pinned || !ctx.hasList) openDay(ctx, ctx.dates[k], pinned || ctx.series[0].key); else openList(ctx, ctx.dates[k]);
    };
  }
  // Строка погоды в карточке дня: с двумя предыдущими днями, потому что корова отвечает на погоду не сразу.
  function paintDayWeather() {
    var el = $('#cmp-day-wx'), d = card && card.date, txt = d ? weatherOn(d) : '';
    if (!el) return;
    var w1 = d && weatherDay(C.shiftIsoDays(d, -1)), w2 = d && weatherDay(C.shiftIsoDays(d, -2));
    el.hidden = !txt;
    el.textContent = txt ? 'На улице ' + txt + '.' + (w1 ? ' Накануне ' + T.tempText(w1[0]) + (w2 ? ', днём раньше ' + T.tempText(w2[0]) : '') + '.' : '') : '';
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

  function graphGroups(ctx) {
    var out = ctx.series.filter(function (s) { return !s.avg; }).map(function (s) { return s.key; });
    if (!out.length) ctx.series.forEach(function (s) { out = out.concat(s.groups); });
    return out;
  }

  // Два блока: СВ корма и «Что менялось». Каждый скрывается своей галочкой.
  function drawTape(box, ctx, geo) {
    var own = ctx.series.filter(function (s) { return !s.avg; }), focus = own.filter(function (s) { return s.key === pinned; })[0] || (own.length === 1 ? own[0] : null);
    var groups = focus ? [focus.key] : graphGroups(ctx), sig = groups.join('\n');
    if (!ctx.cells || ctx.cells.sig !== sig) ctx.cells = { sig: sig, rows: TAPE.map(function (row) { return tapeRow(ctx, row[0], groups); }) };
    var at = { own: own, focus: focus, groups: groups }, dmBox = $('#cmp-dm', box), tapeBox = $('#cmp-tape', box);
    var hasDm = drawBlock(dmBox, ctx, geo, at, ['dm']), hasTape = drawBlock(tapeBox, ctx, geo, at, ['mixer', 'oper', 'events']);
    if (hasDm || hasTape) (hasTape ? tapeBox : dmBox).insertAdjacentHTML('beforeend', geo.days());
  }
  function drawBlock(box, ctx, geo, at, ids) {
    var own = at.own, focus = at.focus, groups = at.groups, dm = ids[0] === 'dm';
    // У блока СВ один ряд, и он назван в заголовке: подписи внутри рисунка нет.
    var rowH = dm ? (geo.small ? 36 : 24) : (geo.small ? 42 : 36), h = '', rows = [], merged = false;
    TAPE.forEach(function (row, r) {
      var cells = ctx.cells.rows[r], days = [], prev = null;
      // Строка остаётся, если событие есть хоть где-то в периоде: при сдвиге окна страница не прыгает.
      if (ids.indexOf(row[0]) < 0 || !(dm ? state.showDm : state.showLog) || !cells.some(Boolean)) return;
      cells.forEach(function (c, i) {
        if (!c || i < geo.seen.from || i > geo.seen.to) return;
        // Дни стоят слишком тесно — соседние события сливаются в одну плашку с числом.
        if (prev && geo.X(i) - geo.X(prev.from) < 26) { prev.to = i; prev.days.push(i); return; }
        prev = { from: i, to: i, days: [i] };
        days.push(prev);
      });
      var top = rows.length * rowH, y = dm ? top + rowH / 2 : top + rowH - 10;
      rows.push({ id: row[0], cells: cells, days: days });
      h += '<line x1="0" x2="' + geo.W + '" y1="' + (top + 0.5) + '" y2="' + (top + 0.5) + '" stroke="var(--soft)"/>' + (dm ? '' : '<text x="0" y="' + (top + 13) + '" font-size="12" fill="var(--muted)">' + row[1] + '</text>');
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
    if (!rows.length) { box.innerHTML = ''; return false; }
    var title = dm ? 'СВ корма изменили' : 'Что менялось', times = merged ? '. Цифра — сколько раз за соседние дни' : '';
    var say = focus ? title + ': ' + esc(focus.name) + times : title + (dm ? ': цифра — у скольких групп' : ': цифра — у скольких групп; в журнале — сколько записей');
    var head = '<p class="small muted cmp-tape-h">' + say + '</p>';
    if (!dm) head = '<div class="cmp-tape-head">' + head + '<a class="link-pill" id="cmp-kepler" href="#/diag/kepler">Миксеры и механизаторы →</a></div>';
    box.innerHTML = head +
      '<svg class="cmp-svg cmp-tape" width="' + geo.W + '" height="' + rows.length * rowH + '" viewBox="0 0 ' + geo.W + ' ' + rows.length * rowH + '" role="img" aria-label="' +
      esc(rows.map(function (r) { return TAPE.filter(function (t) { return t[0] === r.id; })[0][1] + ': ' + r.days.length; }).join('. ') + '. Подробности — в разборе дня.') + '">' + h + '</svg>';
    $('svg', box).onclick = function (e) {
      var r = e.currentTarget.getBoundingClientRect(), px = e.clientX - r.left, row = rows[Math.max(0, Math.min(rows.length - 1, Math.floor((e.clientY - r.top) / rowH)))];
      var best = -1, bd = 24;
      row.cells.forEach(function (c, i) { var d = c && i >= geo.seen.from && i <= geo.seen.to ? Math.abs(geo.X(i) - px) : bd; if (d < bd) { bd = d; best = i; } });
      if (best < 0) return;
      openDay(ctx, ctx.dates[best], focus ? focus.key : (!own.length ? ctx.series[0].key : ((row.cells[best].groups || groups.filter(function (g) { return (ctx.D.by.intake[g] || {})[ctx.dates[best]]; }))[0] || own[0].key)));
    };
    return true;
  }

  // ---------- карточка дня ----------
  function mayLeave() { return !C.dirtyForm || confirm('Событие не сохранено. Закрыть его без сохранения?'); }
  function openDay(ctx, date, group, byKey) {
    var same = card && card.date === date && card.group === group;
    if (same && !byKey && !(ctx.hasList && panelClosed)) { closeCard(ctx); return; }
    if (!same) {
      if (!mayLeave()) return;
      C.dirtyForm = false; draft = null;
      card = { date: date, group: group };
    }
    lastDay = date;
    setPin(ctx.series.length > 1 && ctx.series.some(function (s) { return s.key === group; }) ? group : pinned);
    if (ctx.showDay) ctx.showDay();
    paintCard(ctx);
    if (ctx.hasList && panelClosed) setPanel(ctx, false);
    var el = $('#cmp-card .cmp-day');
    if (!el) return;
    if (byKey) el.focus({ preventScroll: true });
    showPanel(ctx);
  }
  // toList — закрыли кнопкой «← Все группы»: фокус остаётся в панели, на строке этой группы.
  function closeCard(ctx, force, toList) {
    if (!force && !mayLeave()) return;
    var inside = $('#cmp-card') && $('#cmp-card').contains(document.activeElement), was = card;
    // Список открывается за тот же день, что был в разборе.
    if (was) listDay = ctx.dates.indexOf(was.date) >= 0 ? was.date : '';
    C.dirtyForm = false; draft = null; card = null;
    setPin('');
    if (ctx.showDay) ctx.showDay();
    paintCard(ctx);
    if (!inside) return;
    var row = toList && was && $$('#cmp-card .cmp-list tr[data-g]').filter(function (tr) { return tr.dataset.g === was.group && !tr.hidden; })[0];
    var to = row ? $('button', row) : (toList && $('#cmp-card .cmp-list')) || $('#cmp-svg');
    if (to) to.focus({ preventScroll: true });
  }

  // ---------- панель: список групп за день или разбор дня ----------
  function explainDay() {
    var hint = 'Нажмите на пустое место, чтобы выбрать день.';
    if (pinned) hint = 'Нажмите на график для разбора выделенной группы за день.';
    else if (panelClosed) hint += ' Список останется скрытым.';
    else if ($('#cmp-tip').classList.contains('can-scroll')) hint += ' Значения можно прокрутить.';
    $('.cmp-how').textContent = hint;
  }
  // Скрываем саму колонку. Список, разбор и поля незаконченного события остаются в DOM.
  function setPanel(ctx, closed) {
    var button = $('#cmp-panel-toggle');
    panelClosed = closed;
    $('#cmp-card').hidden = closed;
    $('#cmp-graph').classList.toggle('has-panel', !closed);
    button.setAttribute('aria-expanded', String(!closed));
    button.textContent = (closed ? 'Показать' : 'Скрыть') + ' группы (' + ctx.picked.length + ')';
    explainDay();
    if (onResize) onResize();   // Новую ширину и координаты получаем в том же обработчике нажатия.
  }

  // День списка: выбранный, а пока не выбирали — последний, за который посчитано среднее: те же 60 %, без ошибочных записей.
  function listDate(ctx) {
    if (listDay && ctx.dates.indexOf(listDay) >= 0) return listDay;
    var own = ctx.series.filter(function (s) { return !s.avg; }), any = -1;
    for (var k = ctx.dates.length - 1; k >= 0; k--) {
      if (any < 0 && own.some(function (s) { return s.raw[k] !== null; })) any = k;
      var cnt = avgCount(ctx, k);
      if (cnt.n && cnt.n >= 0.6 * cnt.of) return ctx.dates[k];
    }
    return ctx.dates[any < 0 ? ctx.dates.length - 1 : any];
  }
  function panelDay(ctx) { return card ? card.date : (ctx.hasList ? listDate(ctx) : ''); }
  function openList(ctx, date, byKey) {
    if (!ctx.hasList) return;
    if (card) {
      if (!mayLeave()) return;
      C.dirtyForm = false; draft = null; card = null;
      setPin('');
    }
    listDay = lastDay = date;
    if (ctx.showDay) ctx.showDay();
    paintCard(ctx);
    if (panelClosed && !byKey) return;
    if (panelClosed) setPanel(ctx, false);
    var el = $('#cmp-card .cmp-list');
    if (el && byKey) el.focus({ preventScroll: true });
    showPanel(ctx);
  }
  // Название группы под графиком или у конца линии. Пока открыт разбор, оно ведёт разбор на эту группу; повторное нажатие закрывает его.
  function pinName(ctx, key) {
    if (!card || card.off) { setPin(pinned === key ? '' : key); return; }
    if (card.group === key) { closeCard(ctx); return; }
    if (!mayLeave()) return;
    C.dirtyForm = false; draft = null;
    card = { date: card.date, group: key };
    setPin(key);
    paintCard(ctx);
  }
  // День ушёл за край приближенного окна — окно сдвигается к нему.
  function bringDay(ctx, k) {
    var w = winOf(ctx), s = seenDays(w), mv = k < s.from ? k - s.from : (k > s.to ? k - s.to : 0);
    if (mv) { setWin(ctx, w.a + mv, w.b + mv); ctx.paint(); }
  }
  // Соседний день: в разборе — та же группа, в списке — тот же список. О недописанном событии спрашиваем, как при любом уходе с него.
  function stepDay(ctx, dir) {
    var k = ctx.dates.indexOf(panelDay(ctx)), id = dir < 0 ? '#cmp-prev' : '#cmp-next';
    if (k < 0 || k + dir < 0 || k + dir >= ctx.dates.length) return;
    var d = ctx.dates[k + dir];
    if (card) {
      if (!mayLeave()) return;
      C.dirtyForm = false; draft = null;
      card = { date: d, group: card.group, off: card.off };
    } else listDay = d;
    lastDay = d;
    bringDay(ctx, k + dir);
    if (ctx.showDay) ctx.showDay();
    paintCard(ctx);
    var to = $(id);
    if (to && to.disabled) to = $(dir < 0 ? '#cmp-next' : '#cmp-prev');
    if (to) to.focus({ preventScroll: true });
  }
  function navHtml(ctx, d) {
    var k = ctx.dates.indexOf(d), btn = function (id, label, sign, on) {
      return '<button type="button" class="btn btn-sm" id="' + id + '" aria-label="' + label + '" title="' + label + '"' + (on ? '' : ' disabled') + '>' + sign + '</button>';
    };
    return '<div class="cmp-nav">' + btn('cmp-prev', 'Предыдущий день', '←', k > 0) + '<h3>' + esc(T.ruDate(d)) + '</h3>' + btn('cmp-next', 'Следующий день', '→', k >= 0 && k < ctx.dates.length - 1) + '</div>';
  }
  function bindNav(ctx) {
    $('#cmp-prev').onclick = function () { stepDay(ctx, -1); };
    $('#cmp-next').onclick = function () { stepDay(ctx, 1); };
  }
  /* Показать панель, не уводя график. Панель сбоку и её верх на экране — страница стоит. Панель под графиком —
     сдвиг ровно такой, чтобы были видны её первые 240 px, а верх графика не ушёл под шапку.
     Графика на экране нет (нажали ниже, в полосах или в таблице) — сначала к началу карточки с графиком. */
  function showPanel(ctx) {
    var box = $('#cmp-card'), plot = $('.cmp-chart'), head = $('.top'), nav = document.getElementById('nav');
    if (!box || !box.firstChild) return;
    if (!plot || !ctx.hasList) { box.firstChild.scrollIntoView({ block: 'nearest' }); return; }
    var nr = nav ? nav.getBoundingClientRect() : null, lo = (head ? head.getBoundingClientRect().bottom : 0) + 8;
    var hi = nr && nr.width > root.innerWidth / 2 ? nr.top : root.innerHeight;       // на телефоне меню снизу закрывает экран
    var r = box.getBoundingClientRect(), p = plot.getBoundingClientRect(), side = r.left >= p.right, dy = 0;
    if (p.bottom <= lo || p.top >= hi || (side && (r.top < lo - 10 || r.top >= hi))) dy = $('#cmp-graph').getBoundingClientRect().top - lo;
    if (!side) dy += Math.max(0, Math.min(r.top - dy + 240 - hi, p.top - dy - lo));
    if (Math.abs(dy) >= 1) root.scrollBy(0, dy);
  }
  function groupsWord(n) { var a = n % 100, b = n % 10; return a > 10 && a < 20 ? 'групп' : (b === 1 ? 'группа' : (b > 1 && b < 5 ? 'группы' : 'групп')); }
  function ofGroups(n) { return n + '\u00A0' + (n % 10 === 1 && n % 100 !== 11 ? 'группы' : 'групп'); }       // «из 11 групп», «из 21 группы»
  // Почему у группы за день нет точки.
  function noDataText(ctx, g, d) {
    var cs = (ctx.D.by.intake[g] || {})[d], c = cs && cs[cs.length - 1];
    if (!c) return 'нет записи о раздаче';
    if (c.noFeed) return c.fix && c.fix.kind === 'part' ? 'раздачи загружены не все' : (c.fix && c.fix.kind === 'bad' ? 'остатков больше, чем роздано' : 'вес раздачи неизвестен');
    if (c.row.ref === 0 && state.zeros === 'skip') return 'остаток 0 — пропущен';
    return c.row.refNone ? 'остатки не взвешивали' : 'остатки не внесены';
  }
  /* Группы графика в среднем за день k: n — вошли, none — числа нет, wrong — запись ошибочная.
     of — у скольких за период есть хотя бы одна обычная точка: от них считаются и 60 %. */
  function avgCount(ctx, k) {
    var out = { n: 0, none: 0, wrong: 0, of: 0 };
    ctx.series.forEach(function (s) {
      if (s.avg) return;
      var usual = s.raw.some(function (x, i) { return x !== null && !s.over[i]; });
      if (usual) out.of++;
      if (s.over[k]) out.wrong++;
      else if (usual) out[s.raw[k] === null ? 'none' : 'n']++;
    });
    return out;
  }
  function withoutWrong(cnt) { return cnt.wrong > 1 ? 'без ошибочных записей' : 'без ошибочной записи'; }
  // Фраза о среднем s за день k; lead — её начало, когда среднее посчитано.
  function avgWords(ctx, s, k, lead) {
    var cnt = avgCount(ctx, k);
    if (!cnt.n && cnt.wrong) return 'Среднее не посчитано: за этот день есть только ' + (cnt.wrong > 1 ? 'ошибочные записи' : 'ошибочная запись') + '.';
    return (s.raw[k] === null ? 'Среднее не посчитано: данные есть по ' : lead) + cnt.n + ' из ' + ofGroups(cnt.of) + (cnt.wrong ? ', ' + withoutWrong(cnt) : '');
  }
  /* Строки списка: сначала вне обычного, затем остальные — в обеих частях по тому, насколько день вышел за обычное
     для группы (отклонение к её порогу), по убыванию; дальше группы с малой историей и переводом коров, в конце —
     без данных. rank: 0 — вне обычного, 1 — в пределах, 2 — не сравниваем, 3 — нет данных. */
  function listRows(ctx, d) {
    var k = ctx.dates.indexOf(d), rows = ctx.series.filter(function (s) { return !s.avg; }).map(function (s, i) {
      var v = s.raw[k], j = v === null ? null : jumpsOf(ctx.D, ctx.m, s.key)[d] || null;
      var r = { s: s, i: i, v: v, j: j, rank: 2, ratio: 0, note: '' }, moved = movedOn(ctx.D, s.key, d);
      if (v === null) { r.rank = 3; r.note = noDataText(ctx, s.key, d); }
      else if (moved) r.note = 'перевод коров: ' + T.intakeMovedHow(moved);
      else if (!j || j.pct === null || !j.parts) r.note = 'мало истории';
      else {
        r.rank = j.jump ? 0 : 1; r.ratio = Math.abs(j.pct) / j.thr;
        // Держится не первый день — с какого числа.
        if (j.jump) r.note = T.jumpText(j) + (j.since && j.since < d ? ', с ' + shortDate(j.since) : '') + (j.doubt ? ' — проверьте остаток' : '');
        else if (j.back) r.note = 'вернулось к обычному после ' + (j.back.dir < 0 ? 'просадки' : 'подъёма');
        // Отклонение заметное, а строка не выделена — пишем, что для этой группы обычно.
        else if (+Math.abs(j.pct).toFixed(0) >= 10) r.note = (j.capped ? 'просадкой считаем больше ' : 'для этой группы обычно до ') + num(j.thr, 0) + '\u00A0%';
      }
      return r;
    });
    return rows.sort(function (a, b) { return a.rank - b.rank || b.ratio - a.ratio || a.i - b.i; });
  }
  var LIST_MAX = 12;
  function paintList(box, ctx) {
    var d = listDate(ctx), k = ctx.dates.indexOf(d), rows = listRows(ctx, d), m = ctx.m;
    var judged = rows.filter(function (r) { return r.rank < 2; }), out = judged.filter(function (r) { return r.rank === 0; }).length;
    var sum = out ? 'Вне обычного: ' + out + ' из ' + ofGroups(judged.length)
      : (judged.length === rows.length ? 'Все группы как обычно'
        : (judged.length ? 'Вне обычного нет: сравнили ' + judged.length + ' из ' + ofGroups(rows.length) : (rows.some(function (r) { return r.v !== null; }) ? 'Сравнить пока не с чем' : 'За этот день данных нет')));
    // Длинный список: вне обычного и первые строки, остальное — под кнопкой.
    var seen = 0, more = 0;
    rows.forEach(function (r, i) { r.hide = !listAll && rows.length > LIST_MAX && i >= LIST_MAX && !(r.j && r.j.jump); if (r.hide) more++; else seen++; });
    var avg = ctx.series.filter(function (s) { return s.avg; })[0];
    box.innerHTML = '<section class="cmp-day cmp-list" data-day="' + d + '" tabindex="-1" aria-label="Группы за ' + esc(T.ruDate(d)) + '"><div class="cmp-day-h">' + navHtml(ctx, d) + '</div>' +
      '<p class="cmp-list-sum">' + sum + '</p>' +
      '<table class="cmp-dl"><thead><tr><th scope="col">Группа</th><th scope="col">Съели, кг</th><th scope="col">К обычному</th></tr></thead><tbody>' + rows.map(function (r) {
        var j = r.j, on = r.rank < 2, dec = on && j.base < 10 ? 2 : 1;
        return '<tr data-g="' + esc(r.s.key) + '" class="' + (r.rank === 3 ? 'is-none' : (r.rank === 0 ? (j.pct < 0 ? 'is-low' : 'is-high') : '')) + '"' + (r.hide ? ' hidden' : '') + '>' +
          '<th scope="row"><button type="button" class="cmp-row-b">' + ctx.lineOf(r.s, 14) + '<span>' + esc(r.s.name) + '</span></button>' +
          (r.note || r.s.over[k] ? '<small>' + [r.note, r.s.over[k] ? 'проверьте запись' : ''].filter(Boolean).map(esc).join('<br>') + '</small>' : '') + '</th>' +
          '<td>' + (r.v === null ? '' : num(r.v, dec)) + '</td><td>' + (on ? '<b>' + sgn(j.pct, 0) + '\u00A0%</b>' : '—') + '</td></tr>';
      }).join('') + '</tbody></table>' +
      (more ? '<button type="button" class="link-pill" id="cmp-list-more">Ещё ' + more + '\u00A0' + groupsWord(more) + '</button>' : '') +
      (avg ? '<p class="small muted">' + avgWords(ctx, avg, k, 'В среднем ' + num(avg.raw[k], m.dec) + ' — по ') + '</p>' : '') + '</section>';
    bindNav(ctx);
    $('.cmp-list', box).onkeydown = function (e) { if (e.key === 'Escape' && $('#cmp-svg')) { e.stopPropagation(); $('#cmp-svg').focus({ preventScroll: true }); } };
    if (more) $('#cmp-list-more').onclick = function () {
      listAll = true;
      paintCard(ctx);
      var next = $$('#cmp-card .cmp-list tr[data-g] button')[seen];
      if (next) next.focus({ preventScroll: true });
    };
    $$('tr[data-g]', box).forEach(function (tr) {
      var g = tr.dataset.g, b = $('button', tr);
      tr.onmouseenter = b.onfocus = function () { paintHot(g); };
      tr.onmouseleave = b.onblur = function () { paintHot(pinned); };
      // Нажатие клавишей приходит без координат: тогда фокус идёт в разбор.
      tr.onclick = function (e) { openDay(ctx, d, g, e.detail === 0); };
    });
    paintHot(pinned);
  }

  // Карточка показателя, у которого скачки не разбираются: только значение за день.
  function milkMetric(m) { return m.id === 'milk' || m.id === 'fe'; }
  function milkSource(ctx, group, date) {
    var c = ((ctx.D.by.intake[group] || {})[date] || [])[0];
    return c ? V.dairyplan.source(c.milkSource) : '';
  }
  function valueHtml(ctx) {
    var m = ctx.m, unit = unitOf(m), name = unit ? m.label.slice(0, m.label.lastIndexOf(', ')) : m.label;
    var s = ctx.series.filter(function (x) { return x.key === card.group; })[0], k = ctx.dates.indexOf(card.date);
    var v = s && k >= 0 ? s.raw[k] : agg(ctx.D, m, [card.group], [card.date], ctx.st).v;
    var c0 = ((ctx.D.by.intake[card.group] || {})[card.date] || [])[0];
    // У среднего без числа фраза о нём всё объясняет сама: по группам данные за день есть.
    if (v === null && s && s.avg && k >= 0 && (avgCount(ctx, k).n || avgCount(ctx, k).wrong)) return avgNote(ctx, s, k);
    if (v === null && milkMetric(m)) {
      var dairy = root.DairyPlan.day(card.date, card.group);
      var why = (c0 && (m.id === 'fe' ? c0.feReason : (c0.milkSource && !c0.milkPair ? 'coverage' : ''))) || (dairy && dairy.reason);
      if (m.id === 'fe' && c0 && T.isNum(c0.milk) && c0.feFeedReason && why !== 'coverage') return '<p>' + esc(c0.feFeedReason) + '</p>';
      if (why) return '<p>' + esc(V.dairyplan.reason(why)) + '</p>';
    }
    if (v === null && c0 && c0.noFeed && !m.src && !m.get(c0, ctx.st)) return '<p>' + esc(T.intakeFixText(c0.fix)) + '</p>';
    if (v === null && m.ref && state.zeros === 'skip' && c0 && c0.row.ref === 0) return '<p>Остаток 0 кг, а дни с нулевым остатком сейчас пропускаются.</p>';
    if (v === null) return '<p>' + esc(name) + ': ' + (m.src ? 'в этот день замера нет.' : 'за этот день данных нет.') + '</p>' + (s && s.avg ? avgNote(ctx, s, k) : '');
    var source = milkMetric(m) ? (s && s.avg ? agg(ctx.D, m, s.groups, [card.date], ctx.st, s.skip).sources : milkSource(ctx, card.group, card.date)) : '';
    return '<p class="cmp-day-v"><b>' + num(v, m.dec) + '</b> ' + esc((unit ? unit + ' ' : '') + '· ' + name) + (source ? ' · ' + esc(source) : '') + (ctx.w > 1 ? ' (за сам день)' : '') + '</p>' + (s && s.avg ? avgNote(ctx, s, k) : '');
  }
  // По скольким группам посчитано среднее за день.
  function avgNote(ctx, s, k) {
    var cnt = k >= 0 ? avgCount(ctx, k) : null;
    if (!cnt || !(cnt.of || cnt.wrong)) return '';
    var txt = cnt.n || cnt.wrong ? avgWords(ctx, s, k, 'Среднее по ') : 'Ни у одной из ' + ofGroups(cnt.of) + ' данных за этот день нет';
    return '<p class="small muted">' + txt.replace(/\.?$/, '.') + '</p>';
  }

  function dayHtml(ctx, m, unit) {
    var D = ctx.D, d = card.date, g = card.group, j = jumpsOf(D, m, g)[d], f = factsOf(D, g, ctx.st)[d], h = '';
    if (!f) return '<p>За этот день по группе нет записи о раздаче.</p>';
    // Что сделано с весом раздачи: исправлен по загрузке, оценён, исправлен вручную — или неизвестен, и тогда потребления нет.
    var cs = (D.by.intake[g] || {})[d], c = cs[cs.length - 1], fixed = c.fix ? T.intakeFixText(c.fix) : '', fixP = fixed ? '<p class="small muted cmp-day-fix">' + esc(fixed) + '</p>' : '';
    var feP = T.isNum(c.fe)
      ? '<p class="small muted cmp-day-fe">FE <b>' + num(c.fe, 2) + '</b>' + (c.milkSource ? ' · ' + esc(V.dairyplan.source(c.milkSource)) : '') +
        (c.fePair ? ' (' + T.fmt(c.fePair[1], 1) + '\u00A0кг СВ)' : '') + '</p>'
      : (T.isNum(c.milk) && c.feFeedReason ? '<p class="small t-warn cmp-day-fe">FE нет: ' + esc(c.feFeedReason) + '</p>' : '');
    fixP += feP;
    if (!j) {
      // Перевод коров: число есть, но с обычным не сравнивается. Без числа — пишем, почему его нет.
      if (c.moved && T.isNum(c[m.id]) && !(state.zeros === 'skip' && c.row.ref === 0)) {
        return '<p class="cmp-day-v"><b>' + num(c[m.id], 1) + '</b> ' + unit + ' на голову' + (ctx.w > 1 ? ' за сам день' : '') + '</p>' + fixP +
          '<p>' + esc(T.intakeMovedNote(T.intakeMovedHow(c))) + '.</p>';
      }
      return '<p>' + (c.noFeed && fixed ? esc(fixed) : (f.row.ref === 0 && state.zeros === 'skip' ? 'Остаток 0 кг, а дни с нулевым остатком сейчас пропускаются.'
        : (f.row.refNone ? 'Остатки в этот день не взвешивали — потребление не посчитано.' : 'Остатки за этот день не внесены — потребление не посчитано.'))) + '</p>' + (c.noFeed ? '' : fixP);
    }
    if (j.base === null || !j.parts) {
      return '<p class="cmp-day-v"><b>' + num(j.value, 1) + '</b> ' + unit + ' на голову' + (ctx.w > 1 ? ' за сам день' : '') + '</p>' + fixP +
        (j.days < T.DIAG_MIN_DAYS ? '<p>Мало истории: для сравнения с обычным нужно ' + daysWord(T.DIAG_MIN_DAYS) + ' за неделю до этого, а ' + (j.days ? 'есть ' + j.days : 'их нет') + '.</p>' +
          '<p class="small muted">Дни перевода коров' + (state.zeros === 'skip' ? ', дни с нулевым остатком' : '') + ' и дни, где потребление не посчитано, сюда не входят.</p>' : '');
    }
    var dec = j.base < 10 ? 2 : 1, q = Math.pow(10, dec), diff = (Math.round(j.value * q) - Math.round(j.base * q)) / q;
    // У дойных порог просадки урезан до 12 %: тогда так и пишем, а не «обычны отклонения до…».
    var calm = 'Скачка нет: ' + (j.capped ? 'у дойных просадкой считаем отклонение больше ' + num(j.thr, 0) + ' %.' : 'для этой группы обычны отклонения до ' + num(j.thr, 0) + ' %.');
    h += '<p class="cmp-day-v"><b>' + num(j.value, dec) + '</b> ' + unit + ' на голову' + (ctx.w > 1 ? ' за сам день' : '') + ', ' + (diff ? sgn(diff, dec) + ' кг (' + sgn(j.pct, 0) + ' %) к обычным ' + num(j.base, dec) : 'как обычно') + '</p>' + fixP;
    if (j.jump) {
      h += '<p class="cmp-day-why"><b>' + esc(T.jumpText(j)) + (j.doubt ? ' — проверьте остаток' : '') + '</b></p>';
      if (j.doubt) h += '<p class="small muted">' + (j.doubt === 'today' ? 'Остаток записан 0 кг: это и «съели всё», и «не взвешивали».' : 'За неделю до этого дня есть нулевые остатки. Без тех дней вывод меняется или скачка нет.') + '</p>';
      if (j.deeper) h += '<p class="small muted">Отклонение держится с ' + shortDate(j.since) + ', а в этот день усилилось: ' + shortDate(j.deeper.date) + ' было ' + sgn(j.deeper.pct, 0) + ' %, стало ' + sgn(j.pct, 0) + ' %. Поэтому здесь ещё один знак.</p>';
      else if (j.since) h += '<p class="small muted">Отклонение держится с ' + shortDate(j.since) + (j.marks.length > 1 ? ', знаки стоят в первый день и там, где оно заметно усилилось: ' + j.marks.map(shortDate).join(', ') + '.' : ', знак стоит в первый день.') + '</p>';
    } else if (j.back) {
      h += '<p class="cmp-day-why"><b>' + (j.back.dir < 0 ? 'Вернулось к обычному после просадки с ' : 'Вернулось к обычному после подъёма с ') + shortDate(j.back.since) + '</b></p>' +
        '<p>До ' + (j.back.dir < 0 ? 'просадки' : 'подъёма') + ' обычно было ' + num(j.back.level, dec) + '. Среднее за 7 дней сейчас ' + (j.back.dir < 0 ? 'занижено' : 'завышено') + ' теми днями, поэтому отклонение от него большое. ' + calm + '</p>';
    } else h += '<p>' + calm + '</p>';
    if (j.headsShift && j.kind === 'heads') h += '<p>Голов ' + T.fmt(j.headsShift.to, 0) + ', ' + (j.headsShift.vs === 'prev' ? 'раньше было ' : 'обычно ') + T.fmt(j.headsShift.from, 0) + '. Раздача ' + (Math.abs(j.headsShift.fedPct) < 0.5 ? 'не изменилась.' : 'в килограммах: ' + sgn(j.headsShift.fedPct, 0) + ' %.') + '</p>';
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
    var D = ctx.D, d = card.date, isGroup = card.group !== AVG_KEY, s = ctx.series.filter(function (x) { return x.key === card.group; })[0];
    var f = isGroup ? factsOf(D, card.group, ctx.st)[d] : null, items = [];
    if (f) {
      if (f.mixer) items.push('Миксер: ' + f.mixer + (f.mixerWas ? ' (сменился, был ' + f.mixerWas + ')' : ''));
      if (f.oper) items.push('Механизатор: ' + f.oper + (f.operWas ? ' (сменился, был ' + f.operWas + ')' : ''));
      if (f.dmWas !== undefined) items.push(glue('СВ корма изменили: ' + changeText('dm', f)));
      if (f.row.ref === 0) items.push(glue('Остаток записан 0 кг'));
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

  // «Группы карточки: Гр 6, Гр 8 и ещё 4»: названия, пока помещаются в поле, остальные числом.
  // На телефоне поле узкое: подпись и список короче.
  function cardGroupsText(list) {
    var narrow = root.innerWidth < 600, max = narrow ? 12 : 36, names = list[0], n = 1;
    while (n < list.length && names.length + list[n].length + 2 <= max) names += ', ' + list[n++];
    return (narrow ? 'Карточка: ' : 'Группы карточки: ') + names + (n < list.length ? ' и ещё ' + (list.length - n) : '');
  }

  function paintCard(ctx) {
    var box = $('#cmp-card');
    if (!box) return;
    useDairyCard();                              // до разбора: причина берётся из суток этой карточки
    var was = box.getBoundingClientRect().top;
    if (!card) {
      if (ctx.hasList) paintList(box, ctx); else box.innerHTML = '';
      fitPanel(box, was);
      return;
    }
    var D = ctx.D, m = ctx.m.jumps ? ctx.m : METRICS[0], unit = m.id === 'dmi' ? 'кг СВ' : 'кг корма', plain = !ctx.m.jumps, isGroup = card.group !== AVG_KEY;
    var own = ctx.series.filter(function (s) { return !s.avg; }).map(function (s) { return s.key; }), avg = ctx.series.filter(function (s) { return s.key === card.group; })[0];
    if (isGroup && own.indexOf(card.group) < 0) own.push(card.group);
    var name = isGroup ? card.group : (avg ? avg.name : 'Все группы'), k = ctx.dates.indexOf(card.date);
    var body = !isGroup && !avg ? '<p>Разбор дня есть по каждой группе отдельно: ' + (own.length ? 'выберите группу в списке выше' : 'добавьте группу на график') + '.</p>'
      : plain ? valueHtml(ctx) : isGroup ? dayHtml(ctx, m, unit) : '<p class="cmp-day-v"><b>' + num(avg && k >= 0 ? avg.raw[k] : null, 1) + '</b> ' + unit + ' на голову</p>' + avgNote(ctx, avg, k) + '<p>Причину скачка программа считает по каждой группе отдельно: ' + (own.length ? 'выберите группу в списке выше' : 'добавьте группу на график') + '.</p>';
    // После числа за день — что запись похожа на ошибочную (у ряда card.group, если он на графике).
    body = body.replace(/(<p class="cmp-day-v">.*?<\/p>)/, function (p) { return p + wrongHtml(ctx, avg, k); });
    var opt = function (v, label, on) { return '<option value="' + esc(v) + '"' + (on ? ' selected' : '') + '>' + esc(label) + '</option>'; };
    // Переданный миксер, которого нет в настройках, остаётся в списке, чтобы не потеряться.
    var mixers = (ctx.st.mixers || []).slice();
    if (draft && draft.asked && mixers.indexOf(draft.asked) < 0) mixers.push(draft.asked);
    // В поле «Группа» — все группы фермы: из настроек и те, что есть только в записях.
    var farm = [];
    if (draft) ctx.st.groups.concat(D.groups, isGroup ? [card.group] : [], [draft.group]).forEach(function (g) { if (g && g !== CARD_GROUPS && farm.indexOf(g) < 0) farm.push(g); });
    box.innerHTML = '<section class="cmp-day" tabindex="-1" data-g="' + esc(card.group) + '" data-day="' + esc(card.date) + '" aria-label="' + (plain ? 'Сведения за день ' : 'Разбор дня ') + esc(T.ruDate(card.date) + ', ' + name) + '"><div class="cmp-day-h">' + navHtml(ctx, card.date) + '</div>' +
      '<div class="cmp-day-g">' + (own.length > 1 || (own.length && !isGroup) ? '<select id="cmp-day-g" aria-label="Группа">' + (isGroup ? '' : opt(card.group, name, true)) + own.map(function (g) { return opt(g, g, g === card.group); }).join('') + '</select>' : '<b>' + esc(name) + '</b>') +
      '<button type="button" class="btn btn-sm" id="cmp-day-x">' + (ctx.hasList ? '← Все группы' : 'Закрыть') + '</button></div><div id="cmp-day-values">' + glue(body) + '</div><p id="cmp-day-wx" hidden></p>' + alsoHtml(ctx) +
      (draft ? '<div class="cmp-ev"><div class="fields">' +
          '<label class="field"><span>Дата</span><input type="date" id="cev-date" value="' + esc(draft.date) + '"></label>' +
          '<label class="field' + (draft.groups && draft.groups.length ? ' seg-field' : '') + '"><span>Группа</span><select id="cev-group">' +
            (draft.groups && draft.groups.length ? opt(CARD_GROUPS, cardGroupsText(draft.groups), draft.group === CARD_GROUPS) : '') +
            opt('', 'Все группы', !draft.group) + farm.map(function (g) { return opt(g, g, g === draft.group); }).join('') + '</select></label>' +
          '<label class="field"><span>Тип события</span><select id="cev-type">' + T.EVENT_TYPES.map(function (p) { return opt(p[0], p[1], p[0] === draft.eventType); }).join('') + '</select></label>' +
          (mixers.length ? '<label class="field"><span>Миксер</span><select id="cev-mixer">' + opt('', '— не привязан —', !draft.mixer) + mixers.map(function (x) { return opt(x, x, x === draft.mixer); }).join('') + '</select></label>' : '') +
          '<label class="field wide"><span>Что случилось</span><input type="text" id="cev-title" maxlength="200" value="' + esc(draft.title) + '" placeholder="Например: вскрыли новый слой ямы"></label>' +
          (draft.note ? '<p class="small muted wide" style="margin:0;white-space:pre-wrap">' + (draft.note.length > 500 ? 'Первые 500 знаков этого текста сохранятся' : 'Этот текст сохранится') +
            ' в примечании события: ' + esc(draft.note) + '</p>' : '') + '</div>' +
          '<div class="actions"><button type="button" class="btn btn-sm btn-primary" id="cev-save">Сохранить событие</button><button type="button" class="btn btn-sm" id="cev-cancel">Отмена</button></div></div>'
        : '<div class="actions"><button type="button" class="btn btn-sm" id="cmp-ev-new">Записать событие</button></div>') + '</section>';

    paintDayWeather();
    fitPanel(box, was);
    bindNav(ctx);
    $('.cmp-day', box).onkeydown = function (e) { if (e.key === 'Escape') { e.stopPropagation(); closeCard(ctx); } };
    $('#cmp-day-x').onclick = function () { closeCard(ctx, false, true); };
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
        draft = { date: card.date, group: isGroup ? card.group : '', eventType: T.EVENT_TYPES[0][0], title: '', mixer: '' };
        paintCard(ctx);
        showEventForm();
      };
      return;
    }
    [['date', 'date'], ['group', 'group'], ['type', 'eventType'], ['mixer', 'mixer'], ['title', 'title']].forEach(function (p) {
      var el = $('#cev-' + p[0]), keep = function () { draft[p[1]] = el.value; C.dirtyForm = Boolean(draft.title.trim()); };
      if (!el) return;                        // миксеры не заведены
      el.oninput = keep;
      el.onchange = keep;
    });
    $('#cev-title').onkeydown = function (e) { if (e.key === 'Enter') { e.preventDefault(); $('#cev-save').click(); } };
    $('#cev-cancel').onclick = function () { C.dirtyForm = false; draft = null; paintCard(ctx); $('#cmp-ev-new').focus({ preventScroll: true }); };
    $('#cev-save').onclick = function () {
      var title = draft.title.trim();
      if (!draft.date || !title) { S.toast('Укажите дату и что случилось'); $(draft.date ? '#cev-title' : '#cev-date').focus(); return; }
      var data = { date: draft.date, eventType: draft.eventType, title: title.slice(0, 200), isFix: draft.eventType === 'fix' || draft.eventType === 'knives' };
      if (draft.group) data.groups = draft.group === CARD_GROUPS ? draft.groups : [draft.group];
      if (draft.mixer) data.mixer = draft.mixer;
      if (draft.note) data.note = draft.note.slice(0, 500);
      S.save({ id: 'ev_' + U.uid(), kind: 'event', data: data });
      C.dirtyForm = false; draft = null;
      S.toast('Событие сохранено');
      again('#cmp-ev-new');
    };
  }

  // Панель сбоку липкая, пока помещается в окно: длинную иначе нельзя было бы дочитать до конца.
  /* was — где был верх панели до перерисовки. Панель, которая стала выше окна, уже не липкая и уезжает вверх,
     на своё место в карточке. Страница сдвигается следом: строки остаются под рукой, а график — рядом. */
  function fitPanel(box, was) {
    var head = $('.top');
    box.classList.toggle('is-long', box.offsetHeight > root.innerHeight - (head ? head.offsetHeight : 0) - 20);
    var moved = was === undefined ? 0 : box.getBoundingClientRect().top - was;
    if (moved <= -1) root.scrollBy(0, moved);
  }

  /* Подсветить один ряд, остальные приглушить: это наведение. Закреплённая группа видна ещё и по знакам:
     на графике остаются только её знаки скачков, у наведённой — знаки всех групп. */
  function paintHot(key) {
    var svg = $('#cmp-svg');
    if (svg) {
      var any = false, pin = false;
      $$('.cmp-line', svg).forEach(function (el) {
        var on = Boolean(key) && el.dataset.key === key;
        if (on) any = true;
        if (pinned && el.dataset.key === pinned) pin = true;
        el.classList.toggle('is-hot', on);
      });
      svg.classList.toggle('has-hot', any);
      svg.classList.toggle('has-pin', pin);
      $$('.cmp-mark', svg).forEach(function (el) { el.classList.toggle('is-pin', pin && el.dataset.g === pinned); });
    }
    $$('#cmp-names button').forEach(function (b) { b.classList.toggle('is-hot', Boolean(key) && b.dataset.name === key); b.setAttribute('aria-pressed', String(b.dataset.name === pinned)); });
    $$('#cmp-tbl tr[data-key]').forEach(function (tr) { tr.classList.toggle('is-hot', Boolean(key) && tr.dataset.key === key); });
    $$('#cmp-card .cmp-list tr[data-g]').forEach(function (tr) { tr.classList.toggle('is-hot', Boolean(key) && tr.dataset.g === key); });
  }

  // Мини-графики с общей шкалой: группа цветом, среднее по выбранным — серым.
  function drawMinis(box, ctx) {
    var m = ctx.m, n = ctx.dates.length, w0 = winOf(ctx), s0 = seenDays(w0), sc = scaleOf(ctx, w0), dates = ctx.dates;
    var items = ctx.series.filter(function (s) { return !s.avg; }), base = null;
    if (!items.length) items = ctx.series;
    var avgS = ctx.series.filter(function (s) { return s.avg; })[0];
    if (avgS) base = avgS.v;
    if (base) seenVals(base, w0).forEach(function (x) { sc.lo = Math.min(sc.lo, x); sc.hi = Math.max(sc.hi, x); });
    var cols = Math.max(1, Math.floor((box.clientWidth + 10) / 230)), w = Math.floor((box.clientWidth - 10 * (cols - 1)) / cols) - 22, h = 96;
    var X = function (i) { return n < 2 ? w / 2 : 4 + (w - 8) * (i - w0.a) / (w0.b - w0.a); };
    var Y = function (v) { return 6 + (h - 12) * (1 - (v - sc.lo) / (sc.hi - sc.lo)); };
    box.style.gridTemplateColumns = 'repeat(' + cols + ', minmax(0, 1fr))';
    box.innerHTML = items.map(function (s, k) {
      var avgLine = s.avg ? null : base, all = agg(ctx.D, m, s.groups, dates, ctx.st, s.skip).v;
      return '<figure class="cmp-mini" data-mini="' + k + '"><figcaption><b>' + (s.avg ? esc(s.name) : '<a href="#/group/' + encodeURIComponent(s.key) + '">' + esc(s.name) + '</a>') + '</b><span><b class="mv">' + num(all, m.dec) + '</b> <small class="muted">в среднем</small></span></figcaption>' +
        '<svg viewBox="0 0 ' + w + ' ' + h + '" width="' + w + '" height="' + h + '" role="img" aria-label="' + esc(s.name + ': ' + m.label) + '">' +
        '<line x1="0" x2="' + w + '" y1="' + (h - 1) + '" y2="' + (h - 1) + '" stroke="var(--line)"/>' +
        '<clipPath id="cmp-clip-' + k + '"><rect x="' + (w0.a > 0 ? 4 : 0) + '" y="0" width="' + (w - (w0.a > 0 ? 4 : 0) - (w0.b < n - 1 ? 4 : 0)) + '" height="' + h + '"/></clipPath><g clip-path="url(#cmp-clip-' + k + ')">' +
        (avgLine ? '<path d="' + pathOf(avgLine, X, Y, Boolean(m.src)) + '" fill="none" stroke="var(--muted)" stroke-width="1.5" opacity=".55"/>' : '') +
        '<path d="' + pathOf(s.v, X, Y, Boolean(m.src)) + '" fill="none" stroke="var(--green-2)" stroke-width="2.2" stroke-linejoin="round"/>' + (m.src ? '' : gapSvg(s.v, X, Y, 'var(--green-2)', 'cmp-clip-' + k)) + '</g>' +
        s.v.map(function (v, i) { return v !== null && i >= s0.from && i <= s0.to && (m.src || n === 1 || lone(s.v, i)) ? '<circle cx="' + X(i).toFixed(1) + '" cy="' + Y(v).toFixed(1) + '" r="3.5" fill="var(--green-2)"/>' : ''; }).join('') +
        // Ошибочная запись: только стрелка у края, число — в подписи при наведении на день.
        s.over.map(function (o, i) {
          return o && i >= s0.from && i <= s0.to ? '<path class="cmp-over" data-g="' + esc(s.key) + '" data-day="' + dates[i] + '" d="M' + X(i).toFixed(1) + ' ' + (o > 0 ? '1l5 8h-10z' : (h - 2) + 'l5 -8h-10z') + '" fill="var(--bad)" aria-label="' + esc(s.name + ': ' + bigNum(s.raw[i], m.dec) + ' — проверьте запись') + '"/>' : '';
        }).join('') +
        '<line class="mc" y1="4" y2="' + (h - 2) + '" stroke="var(--muted)" visibility="hidden"/><circle class="md" r="4" fill="var(--green-2)" stroke="var(--card)" stroke-width="2" visibility="hidden"/></svg></figure>';
    }).join('') + '<p class="small muted cmp-minis-note">Шкала у всех одна: от ' + num(sc.lo, sc.dec) + ' до ' + num(sc.hi, sc.dec) + '. Наведите на день, чтобы увидеть его цифры у всех групп.</p>';
    var show = function (i) {
      $$('.cmp-mini', box).forEach(function (f, k) {
        var s = items[k], v = i < 0 ? null : s.v[i], mc = $('.mc', f), md = $('.md', f), on = i >= 0;
        mc.setAttribute('visibility', on ? 'visible' : 'hidden');
        if (on) { mc.setAttribute('x1', X(i)); mc.setAttribute('x2', X(i)); }
        md.setAttribute('visibility', T.isNum(v) ? 'visible' : 'hidden');
        if (T.isNum(v)) { md.setAttribute('cx', X(i)); md.setAttribute('cy', Y(v)); }
        if (on && s.over[i]) v = s.raw[i];         // настоящее число ошибочной записи
        $('.mv', f).textContent = on ? num(v, m.dec) : num(agg(ctx.D, m, s.groups, dates, ctx.st, s.skip).v, m.dec);
        $('figcaption small', f).textContent = on ? (s.over[i] ? '⚠ ' : '') + shortDate(dates[i]) : 'в среднем';
      });
    };
    $$('.cmp-mini svg', box).forEach(function (svg) {
      svg.onpointermove = svg.onpointerdown = function (e) {
        var r = svg.getBoundingClientRect();
        show(Math.max(s0.from, Math.min(s0.to, Math.round(w0.a + (e.clientX - r.left - 4) / (r.width - 8) * (w0.b - w0.a)))));
      };
      svg.onpointerleave = function (e) { if (e.pointerType === 'mouse') show(-1); };
    });
    ctx.paint = function () { drawMinis(box, ctx); ctx.signs(); };
    paintZoom(ctx);
  }

  // ---------- таблица ----------
  // Где стоит прокрутка таблицы и насколько расширен первый столбец.
  function tablePlace() {
    var w = $('#cmp-tbl .tbl-wrap');
    return w && w.clientWidth ? { span: w.dataset.span, left: w.scrollLeft, pad: parseFloat($('table', w).style.getPropertyValue('--cmp-pad')) || 0, end: w.scrollWidth - w.clientWidth - w.scrollLeft < 2 } : null;
  }
  /* Открывается таблица прокрученной до конца: видны итоги и последние дни. Если итоги вместе с двумя последними днями
     не помещаются (телефон), у правого края стоит последний день, а итоги — дальше вправо. */
  function openAt(wrap) {
    var days = $$('thead th.cmp-bin', wrap), totals = $$('thead th.cmp-total', wrap), end = wrap.scrollWidth - wrap.clientWidth;
    var wide = function (list) { return list.reduce(function (a, th) { return a + th.offsetWidth; }, 0); };
    if (!days.length || wide([$('thead th', wrap)].concat(days.slice(-2), totals)) <= wrap.clientWidth) return end;
    return days[days.length - 1].getBoundingClientRect().right - wrap.getBoundingClientRect().left + wrap.scrollLeft - wrap.clientWidth;
  }
  /* Прокрутить и не оставить слева обрезанных чисел: первый столбец закреплён, поэтому на видимый остаток столбца,
     ушедшего под него, он расширяется, а прокрутка сдвигается на столько же — остальное на экране не двигается. */
  function scrollTable(wrap, to) {
    var table = $('table', wrap), heads = $$('thead th', wrap);
    table.style.removeProperty('--cmp-pad');
    wrap.scrollLeft = to;
    var at = wrap.scrollLeft, edge = heads[0].getBoundingClientRect().right;
    var cut = heads.slice(1).filter(function (th) { var r = th.getBoundingClientRect(); return r.left < edge - 1 && r.right > edge + 1; })[0];
    if (!cut) return;
    var rest = cut.getBoundingClientRect().right - edge;
    table.style.setProperty('--cmp-pad', rest + 'px');
    wrap.scrollLeft = at + rest;
  }
  // Значок причины в ячейке дня: просадка красным, подъём зелёным.
  function cellMark(j) {
    return '<svg class="cmp-cell-mark" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">' + markSvg(j.kind, 8, 8, j.pct < 0 ? 'var(--bad)' : 'var(--green-2)', j.doubt) + '</svg>';
  }
  // place — где стояла прокрутка до перерисовки (tablePlace).
  function drawTable(box, ctx, place) {
    var m = ctx.m, D = ctx.D, st = ctx.st, dates = ctx.dates, n = dates.length, half = Math.floor(n / 2);
    var d1 = dates.slice(0, half), d2 = dates.slice(n - half);
    var span = function (a) { return shortDate(a[0]) + (a.length > 1 ? '–' + shortDate(a[a.length - 1]) : ''); };
    var selAvg = ctx.multi ? agg(D, m, ctx.picked, dates, st, ctx.skip).v : null;
    /* «Без скачков» — то же изменение без дней, когда группа была вне обычного (те же, что выделены в списке групп),
       без дней перевода коров и без ошибочных записей. same — таких дней нет. null — среднее или в половине осталось меньше трёх дней. */
    var calmDiff = function (s) {
      if (s.avg) return null;
      var js = jumpsOf(D, m, s.key);
      var calm = function (part) { return part.filter(function (d) { return !(js[d] && js[d].jump) && !movedOn(D, s.key, d) && !s.over[dates.indexOf(d)]; }); };
      var c1 = calm(d1), c2 = calm(d2), a = agg(D, m, s.groups, c1, st), b = agg(D, m, s.groups, c2, st);
      if (a.n < 3 || b.n < 3 || !a.v) return null;
      return { v: (b.v / a.v - 1) * 100, same: c1.length === d1.length && c2.length === d2.length };
    };
    var rows = ctx.tableSeries.map(function (s, i) {
      var a = half ? agg(D, m, s.groups, d1, st, s.skip).v : null, b = half ? agg(D, m, s.groups, d2, st, s.skip).v : null;
      var all = agg(D, m, s.groups, dates, st, s.skip).v;
      var diff = a !== null && b !== null ? (m.pct || m.id === 'heads' || m.id === 'score' ? b - a : (a ? (b / a - 1) * 100 : null)) : null;
      var base = s.avg ? null : selAvg, calm = m.jumps && half ? calmDiff(s) : null;
      return { s: s, i: i, name: i, avg: all, a: a, b: b, diff: diff, calm: calm && calm.v, same: Boolean(calm && calm.same), dev: base !== null && all !== null ? all - base : null };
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
    var daily = n < WEEK_FROM;
    var binValue = function (r, b) { return b.length === 1 ? r.s.raw[dates.indexOf(b[0])] : agg(D, m, r.s.groups, b, st, r.s.skip).v; };
    // Отметки — только у дней, по неделям их нет. Крестик — там, где остаток 0 кг участвует в числе.
    var jumpAt = function (r, k) { return daily && r.s.jumps ? r.s.jumps[k] : null; };
    var zeroAt = function (r, k) { return daily && m.ref && r.s.raw[k] !== null && Boolean(r.s.marks && r.s.marks[k] && r.s.marks[k].zero); };
    // Место под значок и крестик есть во всех ячейках, если они есть хоть в одной: столбцы одной ширины.
    var anyMark = false, anyPale = false, anyZero = false;
    rows.forEach(function (r) {
      dates.forEach(function (d, k) {
        var j = jumpAt(r, k);
        if (j) { anyMark = true; if (j.doubt) anyPale = true; }
        if (zeroAt(r, k)) anyZero = true;
      });
    });
    var dayCell = function (r, b) {
      var v = binValue(r, b), txt = v === null ? '—' : num(v, m.dec), cls = 'muted';
      if (!daily) return '<td class="' + cls + '">' + txt + '</td>';
      var i = dates.indexOf(b[0]), j = jumpAt(r, i), tap = m.jumps && v !== null;
      var inner = (anyMark ? '<span class="cmp-cell-slot">' + (j ? cellMark(j) : '') + '</span>' : '') + txt +
        (anyZero ? '<span class="cmp-cell-slot is-zero">' + (zeroAt(r, i) ? '<span class="cmp-cell-zero" title="остаток 0 кг">×</span>' : '') + '</span>' : '');
      // Кнопки не в очереди Tab: их полтораста.
      if (tap) inner = '<button type="button" class="cmp-cell" tabindex="-1"' + (j ? ' title="' + esc(T.jumpText(j)) + '"' : '') + '>' + inner + '</button>';
      return '<td class="' + cls + (tap ? ' has-cell' : '') + '" data-day="' + b[0] + '">' + inner + '</td>';
    };
    // Вес раздачи в показанные дни исправлен: в файле Excel он другой.
    var anyFix = !m.src && ctx.picked.some(function (g) { return dates.some(function (d) { return ((D.by.intake[g] || {})[d] || []).some(function (c) { return c.fix; }); }); });
    // Для Excel: те же строки и столбцы, единица — в заголовке, минус обычный, пустые ячейки пустые.
    var tableText = function () {
      var unit = unitOf(m) || (m.id === 'heads' ? 'гол.' : ''), head = [], dates4 = function (b) { return (daily ? '' : 'с ') + T.ruDate(b[0]); };
      var titled = function (t, u) { return u ? t + ', ' + u : t; };
      var totals = cols.slice(1).map(function (c) {
        if (c[0] === 'calm') return 'Изменение без скачков, %';
        return titled(c[1], c[0] === 'diff' ? dUnit.trim() : (c[0] === 'dev' && m.pct ? 'п.п.' : unit));
      });
      head = [cols[0][1]].concat(bins.map(dates4), totals);
      // «−» и неразрывный пробел меняем только в числах: в названии группы они остаются как есть.
      var xl = function (t) { return t.replace(/−/g, '-').replace(/\u00A0/g, ' '); };
      var lines = [head].concat(rows.map(function (r) {
        var out = bins.map(function (b) { var v = binValue(r, b); return v === null ? '' : num(v, m.dec); });
        cols.slice(1).forEach(function (c) {
          if (c[0] === 'diff' || c[0] === 'calm') out.push(r[c[0]] === null ? '' : sgn(r[c[0]], 1));
          else if (c[0] === 'dev') out.push(r.dev === null ? '' : sgn(r.dev, aDec));
          else out.push(r[c[0]] === null ? '' : num(r[c[0]], aDec));
        });
        return [r.s.name.replace(/[\t\r\n]+/g, ' ')].concat(out.map(xl));
      }));
      return lines.map(function (l) { return l.join('\t'); }).join('\n');
    };
    var cols = [['name', 'Группа', ''], ['avg', 'В среднем', 'За весь период']];
    if (selAvg !== null && rows.some(function (r) { return !r.s.avg; })) cols.push(['dev', 'К среднему', 'Разница со средним по выбранным группам']);
    if (half) cols.push(['a', span(d1), 'Первая половина периода'], ['b', span(d2), 'Вторая половина периода'], ['diff', 'Изменение', 'Вторая половина периода к первой']);
    if (half && m.jumps) cols.push(['calm', 'Без скачков', 'То же без дней, когда группа была вне обычного, без дней перевода коров и без ошибочных записей']);
    var headCell = function (c, k) {
      var on = state.sort === c[0];
      return '<th class="' + (c[0] === 'name' ? 'l' : 'cmp-total' + (k ? '' : ' cmp-first')) + '" aria-sort="' + (on ? (state.desc ? 'descending' : 'ascending') : 'none') +
        '"><button type="button" class="th-flt-btn" data-sort="' + c[0] + '"' + (c[2] ? ' title="' + c[2] + '"' : '') + '>' + c[1] + (on ? (state.desc ? ' ↓' : ' ↑') : '') + '</button></th>';
    };
    var totalCell = function (r, c, k) {
      var cls = k ? '' : 'cmp-first';
      if (c[0] === 'calm') cls = 'cmp-diff2' + (r.same ? ' muted' : '');
      var txt = c[0] === 'diff' ? '<b>' + (r.diff === null ? '—' : sgn(r.diff, 1) + dUnit) + '</b>'
        : c[0] === 'calm' ? (r.calm === null ? '—' : sgn(r.calm, 1) + dUnit)
          : c[0] === 'dev' ? (r.dev === null ? '—' : sgn(r.dev, aDec))
            : c[0] === 'avg' ? '<b>' + num(r.avg, aDec) + '</b>' : num(r[c[0]], aDec);
      return '<td' + (cls ? ' class="' + cls + '"' : '') + '>' + txt + '</td>';
    };
    box.innerHTML = '<div class="card-head"><h2>Цифры <small>' + (daily ? 'по дням' : 'по неделям') + ', справа — итоги</small></h2>' +
      '<div class="actions cmp-tbl-acts"><button type="button" class="btn btn-sm" id="cmp-copy">Скопировать таблицу</button>' +
      '<button type="button" class="btn btn-sm" id="sum-xlsx" title="Все записи за период. Вес раздачи — как в ведомости">Скачать Excel</button></div></div>' +
      '<div class="tbl-wrap" data-span="' + ctx.from + '|' + ctx.to + '"><table class="cmp-tbl"><thead><tr>' + headCell(cols[0]) +
      bins.map(function (b) { return '<th class="cmp-bin">' + (daily ? '' : 'с ') + shortDate(b[0]) + '</th>'; }).join('') + cols.slice(1).map(headCell).join('') + '</tr></thead><tbody>' +
      rows.map(function (r) {
        return '<tr data-key="' + esc(r.s.key) + '"' + (r.s.avg ? ' class="is-avg"' : '') + '><td class="l"><svg width="14" height="8" aria-hidden="true"><line x1="0" y1="4" x2="14" y2="4" stroke="' + r.s.color + '" stroke-width="3" stroke-dasharray="' + r.s.dash + '"/></svg> ' +
          (r.s.avg ? '<b>' + esc(r.s.name) + '</b>' : '<a href="#/group/' + encodeURIComponent(r.s.key) + '">' + esc(r.s.name) + '</a>') + '</td>' +
          bins.map(function (b) { return dayCell(r, b); }).join('') + cols.slice(1).map(function (c, k) { return totalCell(r, c, k); }).join('') + '</tr>';
      }).join('') + '</tbody></table></div>' +
      '<p class="small muted" style="margin:8px 0 0">' + (m.id === 'rum' ? 'Процент — от всех осмотренных коров.' : m.src ? 'Среднее — по числу замеров.' : (m.id === 'heads' || m.id === 'fill' ? 'Среднее — по дням.' : (m.pct ? 'Проценты взвешены по розданному корму.' : 'Показатели на голову взвешены по поголовью.'))) +
        (half && m.jumps ? ' Без скачков — изменение без дней, когда группа была вне обычного, и без дней перевода коров.' : '') +
        (anyMark ? ' Значок перед числом — скачок в этот день, как на графике: красный — просадка, зелёный — подъём' + (anyPale ? ', бледный — проверьте остаток' : '') + '.' : '') +
        (anyZero ? ' «×» после числа — остаток записан 0 кг.' : '') +
        (Object.keys(ctx.skip).length && rows.some(function (r) { return r.s.avg; }) ? ' Ошибочные записи в среднее по выбранным не входят.' : '') +
        (anyFix ? ' Вес раздачи исправлен, как в «Диагностике». В файле Excel он как в ведомости.' : '') + '</p>';
    var wrap = $('.tbl-wrap', box);
    // Тот же период — остаёмся на том же месте, новый — открываем заново.
    var same = place && place.span === wrap.dataset.span;
    scrollTable(wrap, same ? (place.end ? wrap.scrollWidth - wrap.clientWidth : place.left - place.pad) : openAt(wrap));
    $('#cmp-copy', box).onclick = function () {
      U.copyText(tableText()).then(function (ok) { S.toast(ok ? 'Таблица скопирована: вставьте её в Excel' : 'Не получилось скопировать'); });
    };
    $('#sum-xlsx', box).onclick = function () {
      var gs = D.groups.filter(isOn);
      C.runExcelDownload($('#sum-xlsx', box), {
        from: ctx.from, to: ctx.to,
        sections: ['tmr', 'forage', 'dm', 'intake', 'walk', 'manure', 'events', 'kepler'],
        filterGroups: gs.length > 0, groups: gs
      });
    };
    // Из таблицы разбор только открывается: панель может быть за краем экрана, закрывать её вслепую незачем.
    $$('button.cmp-cell', box).forEach(function (b) {
      b.onclick = function () {
        var d = b.parentNode.dataset.day, g = b.parentNode.parentNode.dataset.key;
        // Сначала вопрос о недописанном событии: после отказа график не должен сдвинуться.
        if (!(card && card.date === d && card.group === g)) {
          if (!mayLeave()) return;
          C.dirtyForm = false;
        }
        lastDay = d;
        bringDay(ctx, ctx.dates.indexOf(d));
        openDay(ctx, d, g, true);
      };
    });
    $$('[data-sort]', box).forEach(function (b) {
      b.onclick = function () {
        var k = b.dataset.sort;
        if (state.sort === k) state.desc = !state.desc; else { state.sort = k; state.desc = k !== 'name'; }
        drawTable(box, ctx, tablePlace());
        paintHot(pinned);
        var f = $('[data-sort="' + k + '"]', box);
        if (f) f.focus({ preventScroll: true });
      };
    });
    $$('tr[data-key]', box).forEach(function (tr) {
      tr.onmouseenter = function () { paintHot(tr.dataset.key); };
      tr.onmouseleave = function () { paintHot(pinned); };
    });
  }

  V.viewCompare = viewCompare;
  /* Ответ DairyPlan при открытом экране. Вне рабочего режима графики от него не зависят: обновляем одну причину в карточке,
     не трогая остального и формы события. false — экран перерисовывается целиком, как обычно. */
  V.refreshDairyPlanComparison = function () {
    if (root.DairyPlan.live() || dpBuiltLive) return false;
    var box = $('#cmp-day-values');
    // Есть число за день — причины в карточке нет и менять нечего.
    if (box && card && card.group !== AVG_KEY && live && milkMetric(live.m) && !$('.cmp-day-v', box)) box.innerHTML = glue(valueHtml(live));
    return true;
  };
  V.hideDairyPlanComparison = function () {
    if (!live || !milkMetric(live.m)) return;
    ['#cmp-plot', '#cmp-tip', '.cmp-how', '#cmp-tbl', '#cmp-day-values'].forEach(function (sel) { var el = $(sel); if (el) el.hidden = true; });
  };
})(window);
