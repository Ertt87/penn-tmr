/*
 * Расчётное ядро «Анализ кормления»: те же формулы, что в книге Excel.
 * Без интерфейса и без сети — работает и в браузере, и в Node (тесты в tests/core.test.js).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TMR = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var SIEVES = ['19 мм', '8 мм', '4 мм', 'Поддон'];
  var KINDS = ['TMR', 'Кукурузный силос', 'Сенаж', 'Дроблёная солома'];

  // Значения по умолчанию и их источники — те же, что на листе «Настройки» книги.
  function defaults() {
    return {
      normSets: {
        'TMR — Penn State': [2, 8, 30, 50, 10, 20, 30, 40],
        'TMR — Miner Institute': [2, 5, 50, 60, 10, 20, null, null],
        'TMR — свои нормы': [2, 8, 30, 50, 10, 20, 30, 40]
      },
      activeNorm: 'TMR — Penn State',
      forage: {
        'Кукурузный силос': [3, 8, 45, 65, 20, 30, null, 10],
        'Сенаж': [10, 20, 45, 75, 30, 40, null, 10],
        'Дроблёная солома': [5, 25, 30, 50, 20, 35, null, 20]
      },
      p: {
        cvTarget: 2.5, cvLimit: 5, nMin: 5, nRec: 10, sortThr: 5,
        pefMin: 60, pefMax: 70, peMin: 19, peMax: 23,
        wMin: 350, wMax: 550, topMax: 8, dmMin: 45,
        d: [30, 12.33, 5.66, 2],
        refMin: 1, refMax: 3
      },
      // промывка навоза: нормы долей остатка на трёх ситах и подписи сит
      m: { topMax: 10, midMax: 20, botMin: 50, starchMax: 3, lagDays: 3, sieves: ['4,76 мм', '2,38 мм', '1,59 мм'] },
      // контроль сухого вещества основных кормов (нормы: Penn State Extension)
      dm: { adjThr: 2, repDiffMax: 2, remindDays: 3 },
      feeds: [],
      groups: [], mixers: [], opers: [], users: []
    };
  }

  function isNum(x) { return typeof x === 'number' && isFinite(x); }
  function mean(a) { var s = 0; for (var i = 0; i < a.length; i++) s += a[i]; return a.length ? s / a.length : null; }
  function sd(a) {
    if (a.length < 2) return null;
    var m = mean(a), s = 0;
    for (var i = 0; i < a.length; i++) s += (a[i] - m) * (a[i] - m);
    return Math.sqrt(s / (a.length - 1));
  }
  function cv(a) { var m = mean(a), s = sd(a); return (s === null || !m) ? null : s / m * 100; }
  function log10(x) { return Math.log(x) / Math.LN10; }

  // Число для текста: запятая вместо точки, без хвостовых нулей (как ROUND(x; d) & "" в Excel).
  function fmt(x, d) {
    if (!isNum(x)) return '—';
    var k = Math.pow(10, d === undefined ? 1 : d);
    return String(Math.round(x * k) / k).replace('.', ',');
  }
  // Число для таблиц: ровно d знаков.
  function fix(x, d) { return isNum(x) ? x.toFixed(d === undefined ? 1 : d).replace('.', ',') : ''; }
  function signed(x, d) { return !isNum(x) ? '' : (x > 0 ? '+' : (x < 0 ? '−' : '')) + fix(Math.abs(x), d); }

  // Одна проба: массы на четырёх ситах -> проценты.
  function sampleCalc(w) {
    if (!w || w.length !== 4) return null;
    var total = 0;
    for (var i = 0; i < 4; i++) { if (!isNum(w[i]) || w[i] < 0) return null; total += w[i]; }
    if (total <= 0) return null;
    var p = w.map(function (x) { return x / total * 100; });
    return { total: total, p: p, bot: p[2] + p[3], pef: p[0] + p[1] + p[2] };
  }

  // Геометрическое среднее и геометрическое стандартное отклонение размера частиц (метод ASABE S424.1).
  function dgm(p, d) {
    var s = 0;
    for (var i = 0; i < 4; i++) s += p[i] * log10(d[i]);
    return Math.pow(10, s / 100);
  }
  function sgm(p, d) {
    var g = log10(dgm(p, d)), s = 0;
    for (var i = 0; i < 4; i++) s += p[i] * Math.pow(log10(d[i]) - g, 2);
    return Math.pow(10, Math.sqrt(s / 100));
  }

  function normsFor(kind, st) {
    if (kind === 'TMR') return st.normSets[st.activeNorm] || st.normSets['TMR — Penn State'];
    return st.forage[kind] || [null, null, null, null, null, null, null, null];
  }
  // -1 ниже нормы, 1 выше, 0 в норме; пустая граница не проверяется.
  function flags(p, norms) {
    return p.map(function (x, i) {
      var lo = norms[2 * i], hi = norms[2 * i + 1];
      if (isNum(lo) && x < lo) return -1;
      if (isNum(hi) && x > hi) return 1;
      return 0;
    });
  }
  function verdictText(fl) {
    var names = ['19 мм', '8 мм', '4 мм', 'поддон'], out = [];
    fl.forEach(function (f, i) { if (f) out.push(names[i] + (f < 0 ? ' ↓' : ' ↑')); });
    return out.length ? out.join(' ') : 'В норме';
  }

  function slope(xs, ys) {
    var n = xs.length;
    if (n < 2) return null;
    var mx = mean(xs), my = mean(ys), a = 0, b = 0;
    for (var i = 0; i < n; i++) { a += (xs[i] - mx) * (ys[i] - my); b += (xs[i] - mx) * (xs[i] - mx); }
    return b ? a / b : null;
  }

  function sampleWeightRange(kind, st) {
    var P = (st && st.p) || defaults().p;
    if (kind === 'TMR') return { min: P.wMin, max: P.wMax, note: '~1,4 л — мерный стакан Penn State' };
    if (kind === 'Дроблёная солома') return { min: 60, max: 150, note: '~1,4–2 л сухой рыхлой соломы, без уплотнения' };
    return { min: 250, max: 500, note: '~1,4 л рыхлой массы без утрамбовки' };
  }

  /*
   * Замес целиком. session = {kind, ndf, dm, samples:[{type:'fresh'|'ref', point, w:[4], hours, refpct}]}
   */
  function sessionCalc(session, st) {
    var kind = session.kind || 'TMR';
    var norms = normsFor(kind, st), P = st.p, wRange = sampleWeightRange(kind, st);
    var rows = [], refs = [];
    (session.samples || []).forEach(function (s, idx) {
      var c = sampleCalc(s.w);
      if (!c) return;
      var row = { idx: idx, point: s.point, total: c.total, p: c.p, bot: c.bot, pef: c.pef, dgm: dgm(c.p, P.d) };
      if (s.type === 'ref') { row.hours = s.hours; row.refpct = s.refpct; refs.push(row); }
      else {
        row.fl = flags(c.p, norms);
        row.verdict = verdictText(row.fl);
        row.weightWarn = c.total < wRange.min || c.total > wRange.max;
        rows.push(row);
      }
    });
    var r = { kind: kind, norms: norms, wRange: wRange, rows: rows, refRows: refs, n: rows.length, nref: refs.length };
    if (rows.length) {
      var col = function (i) { return rows.map(function (x) { return x.p[i]; }); };
      var bots = rows.map(function (x) { return x.bot; });
      r.mean = [0, 1, 2, 3].map(function (i) { return mean(col(i)); });
      r.sd = [0, 1, 2, 3].map(function (i) { return sd(col(i)); });
      r.cvAll = [0, 1, 2, 3].map(function (i) { return cv(col(i)); });
      r.meanBot = mean(bots); r.sdBot = sd(bots);
      r.pef = r.mean[0] + r.mean[1] + r.mean[2];
      r.cv19 = cv(col(0)); r.cv8 = cv(col(1)); r.cvBot = cv(bots);
      r.dgm = dgm(r.mean, P.d); r.sgm = sgm(r.mean, P.d);
      r.fl = flags(r.mean, norms);
      r.struct = verdictText(r.fl);
      r.pendf = isNum(session.ndf) ? r.pef * session.ndf / 100 : null;
      r.worst = (r.cv8 === null || r.cvBot === null) ? null : Math.max(r.cv8, r.cvBot);
      if (kind !== 'TMR') r.unif = '—';
      else if (r.n < P.nMin || r.worst === null) r.unif = 'Мало проб (n=' + r.n + ')';
      else if (r.worst <= P.cvTarget) r.unif = 'Однородно';
      else if (r.worst <= P.cvLimit) r.unif = 'Допустимо';
      else r.unif = 'Неоднородно';
      // дрейф доли «4 мм + поддон» от первой точки к последней
      var xs = rows.map(function (x, i) { return isNum(x.point) ? x.point : i + 1; });
      var k = slope(xs, bots);
      r.drift = k === null ? null : k * (Math.max.apply(null, xs) - Math.min.apply(null, xs));
    }
    if (refs.length) {
      r.refMean = [0, 1, 2, 3].map(function (i) { return mean(refs.map(function (x) { return x.p[i]; })); });
      if (rows.length) {
        r.delta = r.refMean.map(function (x, i) { return x - r.mean[i]; });
        var names = ['19 мм', '8 мм', '4 мм', 'поддон'], parts = [];
        r.delta.forEach(function (d, i) {
          if (d > P.sortThr) parts.push(names[i] + ' +' + fmt(d, 1));
          else if (d < -P.sortThr) parts.push(names[i] + ' −' + fmt(-d, 1));
        });
        r.sort = parts.length ? 'Сортировка: ' + parts.join('; ') : 'Нет сортировки';
        refs.forEach(function (x) {
          x.delta = x.p.map(function (v, i) { return v - r.mean[i]; });
          // индекс сортировки (Leonardi & Armentano, 2003): съедено фракции / ожидалось * 100
          x.index = (isNum(x.refpct) && x.refpct < 100) ? x.p.map(function (v, i) {
            var po = r.mean[i];
            return po ? 100 * (po - x.refpct / 100 * v) / ((1 - x.refpct / 100) * po) : null;
          }) : null;
        });
      }
    }
    // замечания
    var notes = [];
    if (kind === 'TMR' && r.n && r.n < P.nRec) notes.push('Проб меньше ' + P.nRec + ' — оценка однородности ориентировочная.');
    if (isNum(session.dm) && session.dm < P.dmMin) notes.push('СВ ниже ' + P.dmMin + ' % — просев может быть неточным.');
    if (r.mean && r.mean[0] > P.topMax) notes.push('На сите 19 мм больше ' + P.topMax + ' % — средний размер частиц неточен.');
    if (rows.some(function (x) { return x.weightWarn; })) notes.push('Есть пробы с навеской вне ' + wRange.min + '–' + wRange.max + ' г.');
    r.notes = notes;
    return r;
  }

  // Потребление: одна группа за сутки.
  function intakeCalc(row, st) {
    var P = st.p, r = { valid: false, check: '' };
    var has = function (x) { return isNum(x); };
    if (!row.date) r.check = 'Нет даты';
    else if (!row.group) r.check = 'Нет группы';
    else if (!(has(row.heads) && row.heads > 0)) r.check = 'Укажите поголовье';
    else if (!(has(row.fed) && row.fed > 0)) r.check = 'Укажите, сколько корма роздано';
    else if (!has(row.dm)) r.check = 'Укажите СВ корма';
    else if (row.dm <= 0 || row.dm > 100) r.check = 'СВ корма должно быть от 0 до 100 %';
    else if (has(row.ref) && row.ref < 0) r.check = 'Остатки не могут быть отрицательными';
    else if (has(row.ref) && row.ref > row.fed) r.check = 'Остатков больше, чем роздано';
    else if (has(row.refdm) && (row.refdm <= 0 || row.refdm > 100)) r.check = 'СВ остатков должно быть от 0 до 100 %';
    if (r.check) return r;
    r.feddm = row.fed * row.dm / 100 / row.heads;
    if (!has(row.ref)) { r.valid = true; r.check = 'Нет остатков — потребление не считается'; return r; }
    var dmi = (row.fed * row.dm - row.ref * (has(row.refdm) ? row.refdm : row.dm)) / 100 / row.heads;
    if (dmi < 0) { r.check = 'Потребление СВ меньше нуля — проверьте массу и СВ остатков'; return r; }
    r.valid = true;
    r.refpct = row.ref / row.fed * 100;
    r.asfed = (row.fed - row.ref) / row.heads;
    r.dmi = dmi;
    r.verdict = r.refpct < P.refMin ? 'Мало остатков' : (r.refpct > P.refMax ? 'Много остатков' : 'В норме');
    r.check = 'ОК';
    return r;
  }

  function dayNum(iso) {
    if (!iso || typeof iso !== 'string') return NaN;
    var a = iso.split('-');
    if (a.length !== 3) return NaN;
    return Math.round(Date.UTC(+a[0], +a[1] - 1, +a[2]) / 86400000);
  }

  // Потребление по всем строкам: добавляет среднее за 7 дней по группе и отклонение от него (O(N log N)).
  function intakeAll(rows, st) {
    var out = rows.map(function (row) { var c = intakeCalc(row, st); c.row = row; return c; });
    var byGroup = {};
    out.forEach(function (c) {
      if (!isNum(c.dmi)) return;
      var d = dayNum(c.row.date);
      if (!isNum(d)) return;
      var g = String(c.row.group || '');
      if (!byGroup[g]) byGroup[g] = [];
      byGroup[g].push({ day: d, c: c });
    });
    Object.keys(byGroup).forEach(function (g) {
      var arr = byGroup[g];
      arr.sort(function (a, b) { return a.day - b.day; });
      var left = 0, right = 0;
      for (var i = 0; i < arr.length; i++) {
        var d = arr[i].day;
        while (right < arr.length && arr[right].day <= d) right++;
        while (left < right && arr[left].day < d - 6) left++;
        var cnt = right - left;
        if (cnt > 0) {
          var s = 0;
          for (var j = left; j < right; j++) s += arr[j].c.dmi;
          arr[i].c.avg7 = s / cnt;
          arr[i].c.dev = arr[i].c.avg7 > 0 ? (arr[i].c.dmi / arr[i].c.avg7 - 1) * 100 : null;
        }
      }
    });
    return out;
  }

  function ruDate(iso) {
    if (!iso || typeof iso !== 'string') return '';
    var a = iso.split('-');
    return a.length === 3 ? a[2] + '.' + a[1] + '.' + a[0] : iso;
  }

  // Текст итога по замесу — для Telegram и для копирования.
  function summaryText(session, c, st, intake) {
    var P = st.p, L = [];
    L.push('Просев ' + (c.kind === 'TMR' ? 'TMR' : c.kind) + ' · ' + ruDate(session.date) + ' · ' + (session.group || '') +
      (session.loadNo && session.loadNo !== 1 ? ' · замес ' + session.loadNo : ''));
    var who = [];
    if (session.mixer) who.push('миксер ' + session.mixer);
    if (session.oper) who.push('оператор ' + session.oper);
    if (isNum(session.mixmin)) who.push('смешивание ' + fmt(session.mixmin, 1) + ' мин');
    if (who.length) L.push(who.join(', '));
    if (!c.n) { L.push('Проб свежего корма нет.'); return L.join('\n'); }
    L.push('');
    L.push('Структура (' + c.n + ' проб): 19 мм ' + fmt(c.mean[0], 1) + ' % · 8 мм ' + fmt(c.mean[1], 1) + ' % · 4 мм ' +
      fmt(c.mean[2], 1) + ' % · поддон ' + fmt(c.mean[3], 1) + ' %');
    L.push('Оценка: ' + c.struct + (c.kind === 'TMR' ? ' (нормы: ' + st.activeNorm + ')' : ''));
    if (c.kind === 'TMR') {
      if (c.n >= 2 && c.cv8 !== null) L.push('Однородность: ' + c.unif + ' — CV 8 мм ' + fix(c.cv8, 2) + ' %, CV 4 мм + поддон ' +
        fix(c.cvBot, 2) + ' % (цель ≤ ' + fmt(P.cvTarget, 1) + ' %)');
      else L.push('Однородность: мало проб (n=' + c.n + '), нужно ' + P.nRec);
    }
    if (c.sort) L.push(c.sort + ' (порог ' + fmt(P.sortThr, 1) + ' п.п.)');
    var pe = 'Частиц крупнее 4 мм: ' + fmt(c.pef, 1) + ' %';
    if (c.pendf !== null) pe += '; peNDF ' + fmt(c.pendf, 1) + ' % СВ';
    L.push(pe);
    if (intake && isNum(intake.dmi)) {
      var t = 'Потребление СВ: ' + fmt(intake.dmi, 1) + ' кг на голову; остаток ' + fmt(intake.refpct, 1) + ' %';
      if (c.pendf !== null) t += '; peNDF ' + fmt(intake.dmi * c.pendf / 100, 2) + ' кг на голову';
      L.push(t);
    }
    if (c.notes.length) { L.push(''); c.notes.forEach(function (n) { L.push('⚠ ' + n); }); }
    return L.join('\n');
  }

  // ------------------------------------------------------------ промывка навоза
  var MARKS = [['grainWhole', 'целое зерно'], ['grainCracked', 'дроблёное зерно'], ['longFiber', 'длинное волокно'], ['mucin', 'слизь'], ['gas', 'пузырьки газа']];

  // Одна сборная проба группы: массы остатка на трёх ситах -> доли и оценка.
  function manureCalc(row, st) {
    var M = st.m, r = { valid: false, check: '' }, w = row.w || [];
    if (!row.date) r.check = 'Нет даты';
    else if (!row.group) r.check = 'Нет группы';
    else if (w.length !== 3 || !w.every(isNum)) r.check = 'Нужны все три массы (пустое сито — 0)';
    else if (w.some(function (x) { return x < 0; }) || w[0] + w[1] + w[2] <= 0) r.check = 'Сумма масс должна быть больше нуля';
    else if (isNum(row.starch) && (row.starch < 0 || row.starch > 100)) r.check = 'Крахмал должен быть от 0 до 100 %';
    else if (isNum(row.cows) && row.cows <= 0) r.check = 'Число коров должно быть больше нуля';
    if (r.check) return r;
    r.valid = true;
    r.total = w[0] + w[1] + w[2];
    r.p = w.map(function (x) { return x / r.total * 100; });
    r.fl = [r.p[0] > M.topMax ? 1 : 0, r.p[1] > M.midMax ? 1 : 0, r.p[2] < M.botMin ? -1 : 0];
    var names = ['верхнее', 'среднее', 'нижнее'], out = [];
    r.fl.forEach(function (f, i) { if (f) out.push(names[i] + (f < 0 ? ' ↓' : ' ↑')); });
    r.verdict = out.length ? out.join(' ') : 'В норме';
    r.starchHigh = isNum(row.starch) && row.starch > M.starchMax;
    var mk = row.marks || {};
    r.marks = MARKS.filter(function (m) { return mk[m[0]]; }).map(function (m) { return m[1]; });
    r.check = 'ОК';
    return r;
  }

  /*
   * Общая картина по группе: корм на столе -> остатки -> потребление -> навоз.
   * data = { sessions: [замесы], intakes: [строки потребления], manures: [промывки] } — по всем группам.
   * Возвращает плитки цепочки, список выводов и сравнение двух последних промывок.
   * Выводы — сопоставление фактов, а не диагноз: в тексте они названы возможными причинами.
   */
  function groupInsights(group, data, st) {
    var P = st.p, M = st.m, items = [];
    var add = function (level, title, text, basis) { items.push({ level: level, title: title, text: text, basis: basis || '' }); };
    var feeds = (data.sessions || []).filter(function (s) { return s.group === group && (s.kind || 'TMR') === 'TMR' && s.date; })
      .map(function (s) { return { s: s, c: sessionCalc(s, st) }; }).filter(function (x) { return x.c.n; })
      .sort(function (a, b) { return a.s.date.localeCompare(b.s.date) || String(a.s.createdAt || '').localeCompare(String(b.s.createdAt || '')); });
    var intakes = intakeAll((data.intakes || []).filter(function (r) { return r.group === group && r.date; }), st)
      .sort(function (a, b) { return a.row.date.localeCompare(b.row.date); });
    var mans = (data.manures || []).filter(function (r) { return r.group === group && r.date; })
      .map(function (r) { return { row: r, c: manureCalc(r, st) }; }).filter(function (x) { return x.c.valid; })
      .sort(function (a, b) { return a.row.date.localeCompare(b.row.date); });

    // корм и потребление, относящиеся к промывке: за lagDays дней до неё (навоз отражает корм предыдущих суток)
    var feedFor = function (date) {
      var d = dayNum(date), bestPrev = null, bestSame = null;
      feeds.forEach(function (f) {
        var k = d - dayNum(f.s.date);
        if (k >= 1 && k <= M.lagDays) bestPrev = f;
        else if (k === 0) bestSame = f;
      });
      return bestPrev || bestSame;
    };
    var intakeFor = function (date) {
      var d = dayNum(date), rows = intakes.filter(function (c) { var k = d - dayNum(c.row.date); return k >= 0 && k <= M.lagDays && isNum(c.dmi); });
      if (!rows.length) return null;
      var last = rows[rows.length - 1];
      return { n: rows.length, dmi: mean(rows.map(function (c) { return c.dmi; })), refpct: mean(rows.map(function (c) { return c.refpct; })), dev: last.dev, date: last.row.date };
    };
    var lastFeed = feeds.length ? feeds[feeds.length - 1] : null;
    var lastIntake = null;
    for (var i = intakes.length - 1; i >= 0 && !lastIntake; i--) if (isNum(intakes[i].dmi)) lastIntake = intakes[i];
    var withRefs = null;
    for (var j = feeds.length - 1; j >= 0 && !withRefs; j--) if (feeds[j].c.sort) withRefs = feeds[j];
    var lastM = mans.length ? mans[mans.length - 1] : null, prevM = mans.length > 1 ? mans[mans.length - 2] : null;
    var chain = { feed: lastFeed, refs: withRefs, intake: lastIntake, manure: lastM };

    var F = lastM ? feedFor(lastM.row.date) : lastFeed, I = lastM ? intakeFor(lastM.row.date) : null;
    var fTag = F ? 'просев ' + ruDate(F.s.date) : '', mTag = lastM ? 'промывка ' + ruDate(lastM.row.date) : '';
    var sortLong = F && F.c.delta && F.c.delta[0] > P.sortThr;
    var structMentioned = false, sortMentioned = false;

    if (!lastM) add('info', 'Промывок навоза по группе ещё нет', 'Внесите промывку — приложение сопоставит её с кормом и потреблением за предыдущие дни.');
    else if (!F) add('warn', 'Промывку не с чем сопоставить', 'За ' + M.lagDays + ' дн. до промывки нет просева корма по этой группе. Просейте корм за день до следующей промывки — тогда будет видно, что в навозе идёт от структуры рациона.', mTag);

    if (F && F.c.unif === 'Неоднородно') add('bad', 'Сначала смешивание', 'Замес неоднороден: разные коровы получают разный корм, поэтому навоз по группе получается пёстрым и по нему трудно судить о рационе. Начните с миксера: время смешивания, загрузка, ножи.',
      fTag + ': CV ' + fmt(F.c.worst, 1) + ' % при допустимых ' + fmt(P.cvLimit, 1) + ' %');

    if (lastM) {
      var mc = lastM.c, mr = lastM.row;
      if (mc.fl[0]) {
        var base = mTag + ': на верхнем сите ' + fmt(mc.p[0], 1) + ' % при норме до ' + fmt(M.topMax, 1) + ' %';
        if (sortLong) {
          sortMentioned = true;
          add('bad', 'Длинное остаётся на столе и выходит в навозе', 'В остатках длинных частиц больше, чем в розданном корме, а в навозе много крупного остатка. Возможная причина: коровы выбирают мелкое, съеденный рацион беднее структурой, чем розданный, и жвачка хуже перетирает корм.',
            base + '; ' + fTag + ': в остатках 19 мм +' + fmt(F.c.delta[0], 1) + ' п.п.');
        } else if (F && (F.c.pef < P.pefMin || (F.c.pendf !== null && F.c.pendf < P.peMin))) {
          structMentioned = true;
          add('bad', 'Корму не хватает структуры', 'Корм мелкий, а в навозе много крупного остатка. Возможная причина: мало физически эффективной клетчатки, корм быстро проходит через рубец и не успевает перевариться.',
            base + '; ' + fTag + ': крупнее 4 мм ' + fmt(F.c.pef, 1) + ' % при цели от ' + fmt(P.pefMin, 1) + ' %' + (F.c.pendf !== null ? ', peNDF ' + fmt(F.c.pendf, 1) + ' % СВ' : ''));
        } else if (F && F.c.struct === 'В норме' && !(F.c.sort && /^Сортировка/.test(F.c.sort))) {
          structMentioned = true;
          add('warn', 'Причина не в резке', 'Структура корма в норме и сортировки не видно, но крупного остатка в навозе много. Возможные причины: плохо переваримая клетчатка объёмистых кормов, нехватка азота для рубца, скученность или тепловой стресс. Это вопрос к рациону, а не к миксеру.',
            base + '; ' + fTag + ': структура в норме');
        } else {
          add('warn', 'Крупного остатка в навозе больше нормы', 'Часть корма выходит плохо переваренной. Сопоставьте со структурой корма и остатками на столе.', base);
        }
      } else if (mc.fl[1]) {
        add('warn', 'Много остатка на среднем сите', 'Клетчатка переваривается не полностью. Возможная причина: рубец закисляется быстрее, чем успевают работать бактерии, расщепляющие клетчатку.',
          mTag + ': на среднем сите ' + fmt(mc.p[1], 1) + ' % при норме до ' + fmt(M.midMax, 1) + ' %');
      } else if (mc.fl[2]) {
        add('warn', 'Мало остатка на нижнем сите', 'На нижнем сите меньше нормы — клетчатка переваривается не полностью. Сопоставьте со структурой корма и сортировкой.',
          mTag + ': на нижнем сите ' + fmt(mc.p[2], 1) + ' % при норме от ' + fmt(M.botMin, 1) + ' %');
      }
      var mk = mr.marks || {}, grain = mk.grainWhole || mk.grainCracked;
      if (grain || mc.starchHigh) {
        var seen = [];
        if (mk.grainWhole) seen.push('целое зерно'); if (mk.grainCracked) seen.push('дроблёное зерно');
        if (isNum(mr.starch)) seen.push('крахмал ' + fmt(mr.starch, 1) + ' % при ориентире до ' + fmt(M.starchMax, 1) + ' %');
        add(mc.starchHigh ? 'bad' : 'warn', 'Крахмал уходит в навоз', 'Зерно переваривается не полностью — это потерянная энергия и молоко. Проверьте степень дробления зерна и обработку зерна в кукурузном силосе.' +
          (F && F.c.fl[3] > 0 ? ' В корме при этом много мелкой фракции: возможно, концентраты проходят рубец слишком быстро.' : ''), mTag + ': ' + seen.join(', '));
      }
      if (mk.mucin || mk.gas) add('warn', (mk.mucin ? 'Слизь' : 'Пузырьки газа') + ' в навозе', 'Признак брожения в заднем отделе кишечника: туда попадает непереваренный в рубце корм. Возможные причины: быстрый проход корма, избыток быстрого крахмала, сортировка.' +
        (F && (F.c.fl[3] > 0 || F.c.pef < P.pefMin || sortLong) ? ' С кормом это согласуется: ' + (sortLong ? 'коровы сортируют корм.' : 'в нём много мелкой фракции.') : ''),
        mTag + ': ' + [mk.mucin ? 'слизь' : '', mk.gas ? 'пузырьки газа' : ''].filter(Boolean).join(', '));
      if (mk.longFiber && !mc.fl[0]) add('info', 'В навозе заметно длинное волокно', 'Доля крупного остатка в норме, но длинные частицы видны. Понаблюдайте в следующих промывках: рост доли на верхнем сите покажет, что жвачки не хватает.', mTag);
    }
    if (F) {
      if (F.c.struct !== 'В норме' && !structMentioned) {
        add('warn', 'Структура корма вне нормы', 'Распределение частиц свежего корма выходит за выбранные нормы (' + F.c.struct + '). Проверьте длину резки и время смешивания.', fTag + ': ' + F.c.struct);
      }
      if (F.c.sort && /^Сортировка/.test(F.c.sort) && !sortMentioned) {
        add('warn', 'Коровы сортируют корм', 'Состав остатков заметно отличается от розданного корма — коровы выбирают часть рациона.', fTag + ': ' + F.c.sort);
      }
    }
    if (I && isNum(I.dev) && I.dev < -5) add('warn', 'Потребление упало', 'Сухого вещества на голову съедено меньше обычного. Сопоставьте с изменениями в корме и с навозом за те же дни.',
      'потребление ' + ruDate(I.date) + ': ' + fmt(I.dev, 1) + ' % к среднему за 7 дней');
    if (lastM && F && !items.some(function (x) { return x.level === 'bad' || x.level === 'warn'; })) {
      var okTitle = I ? 'Корм, потребление и навоз согласованы' : 'Корм и навоз согласованы';
      var okText = F.c.unif === 'Однородно'
        ? 'Структура корма, однородность и остаток на ситах при промывке в пределах норм.'
        : (F.c.unif === 'Допустимо'
          ? 'Структура корма и промывка навоза в пределах норм; однородность замеса допустимая.'
          : 'Структура корма и промывка навоза в пределах норм (для оценки однородности нужно не менее ' + P.nMin + ' проб).');
      add('good', okTitle, okText, fTag + ', ' + mTag);
    }

    var compare = null;
    if (lastM && prevM) {
      var side = function (m) { var f = feedFor(m.row.date); return { date: m.row.date, p: m.c.p, starch: m.row.starch, feed: f ? { date: f.s.date, pef: f.c.pef, worst: f.c.worst, struct: f.c.struct } : null }; };
      compare = { prev: side(prevM), last: side(lastM) };
    }
    return { chain: chain, items: items, compare: compare, feedForManure: F, intakeForManure: I };
  }

  // ------------------------------------------------------------ сухое вещество основных кормов (Penn State Extension)
  var DM_CROPS = [
    'Кукурузный силос',
    'Сенаж (люцерна / бобовые)',
    'Сенаж (злаки / травы)',
    'Зерносенаж (однолетние)',
    'Дроблёная солома',
    'Готовый TMR',
    'Другой корм'
  ];
  var KIND_CROPS = {
    'TMR': ['Готовый TMR'],
    'Кукурузный силос': ['Кукурузный силос'],
    'Сенаж': ['Сенаж (люцерна / бобовые)', 'Сенаж (злаки / травы)', 'Зерносенаж (однолетние)'],
    'Дроблёная солома': ['Дроблёная солома']
  };
  function cropsForKind(kind) { return (KIND_CROPS[kind] || []).slice(); }
  function kindForCrop(crop) {
    for (var k in KIND_CROPS) if (KIND_CROPS[k].indexOf(crop) >= 0) return k;
    return null;
  }
  function defaultCropForKind(kind) { return (KIND_CROPS[kind] && KIND_CROPS[kind][0]) || 'Кукурузный силос'; }
  var DM_STORAGES = [
    ['bunker', 'Траншея / курган'],
    ['bag', 'Рукав'],
    ['balage', 'Рулоны в плёнке']
  ];
  var DM_STORAGE_LABEL = { bunker: 'Траншея / курган', bag: 'Рукав', balage: 'Рулоны в плёнке' };
  var DM_TAGS = [
    ['rain', 'после дождя / снега'],
    ['layer', 'новый слой / срез'],
    ['heating', 'греется край'],
    ['newPit', 'новая яма / рукав']
  ];
  // Нормы СВ (%) строго по Penn State Extension:
  // «From Harvest to Feed: Understanding Silage Management», табл. 4 (пересчёт из рекомендуемой влажности: 100 - влажн.),
  // а для готового TMR — Penn State Extension (45–55 % СВ).
  var DM_NORMS_PSU = {
    'Кукурузный силос':          { bunker: [30, 35], bag: [30, 40], balage: [30, 40] },
    'Сенаж (люцерна / бобовые)': { bunker: [30, 35], bag: [30, 40], balage: [40, 50] },
    'Сенаж (злаки / травы)':     { bunker: [30, 35], bag: [30, 40], balage: [40, 50] },
    'Зерносенаж (однолетние)':   { bunker: [30, 40], bag: [30, 40], balage: [30, 40] },
    'Дроблёная солома':         { bunker: [84, 90], bag: [84, 90], balage: [84, 90] },
    'Готовый TMR':               { bunker: [45, 55], bag: [45, 55], balage: [45, 55] },
    'Другой корм':               { bunker: [null, null], bag: [null, null], balage: [null, null] }
  };

  function dmStoragesForCrop(crop) {
    if (crop === 'Готовый TMR' || crop === 'Дроблёная солома') return [];
    if (crop === 'Кукурузный силос' || crop === 'Зерносенаж (однолетние)') return DM_STORAGES.slice(0, 2);
    return DM_STORAGES;
  }

  function dmNormFor(crop, storage, feedCfg) {
    if (feedCfg && (isNum(feedCfg.minDm) || isNum(feedCfg.maxDm))) {
      return {
        lo: isNum(feedCfg.minDm) ? feedCfg.minDm : null,
        hi: isNum(feedCfg.maxDm) ? feedCfg.maxDm : null,
        custom: true,
        source: 'свои границы хозяйства'
      };
    }
    var byCrop = DM_NORMS_PSU[crop] || DM_NORMS_PSU['Другой корм'];
    var stKey = storage && byCrop[storage] ? storage : 'bunker';
    var pair = byCrop[stKey] || [null, null];
    var src = crop === 'Готовый TMR'
      ? 'Penn State Extension (TMR)'
      : crop === 'Дроблёная солома'
        ? 'Penn State / Cornell (сухая солома 84–90 % СВ)'
        : (pair[0] !== null ? 'Penn State Extension (From Harvest to Feed, табл. 4)' : '');
    return { lo: pair[0], hi: pair[1], custom: false, source: src };
  }

  function dmRepCalc(rep) {
    if (!rep) return null;
    var tare = isNum(rep.tare) ? rep.tare : 0;
    if (tare < 0) return { valid: false, error: 'Масса тары не может быть отрицательной' };
    if (!isNum(rep.wet) || !isNum(rep.dry)) return null;
    var netWet = rep.wet - tare;
    var netDry = rep.dry - tare;
    if (netWet <= 0) return { valid: false, error: 'Сырая масса должна быть больше тары' };
    if (netDry <= 0) return { valid: false, error: 'Сухая масса должна быть больше тары' };
    if (netDry > netWet) return { valid: false, error: 'Сухая масса не может превышать сырую' };
    return { valid: true, tare: tare, netWet: netWet, netDry: netDry, dm: netDry / netWet * 100 };
  }

  function dmCalc(row, st, feedCfg) {
    var D = (st && st.dm) || { adjThr: 2, repDiffMax: 2, remindDays: 3 };
    var method = row.method === 'direct' ? 'direct' : 'dry';
    var crop = row.crop || (feedCfg && feedCfg.crop) || 'Кукурузный силос';
    var storage = row.storage || (feedCfg && feedCfg.storage) || 'bunker';
    var r = { valid: false, check: '', method: method, crop: crop, storage: storage, reps: [] };

    if (!row.date) { r.check = 'Нет даты'; return r; }
    if (!row.feed || !String(row.feed).trim()) {
      r.check = row.crop === 'Готовый TMR' ? 'Выберите группу коров для TMR' : 'Укажите корм / траншею';
      return r;
    }

    var dmVal = null;
    if (method === 'direct') {
      if (!isNum(row.dm)) { r.check = 'Укажите сухое вещество, %'; return r; }
      if (row.dm <= 0 || row.dm > 100) { r.check = 'СВ должно быть от 0 до 100 %'; return r; }
      dmVal = row.dm;
    } else {
      var rawReps = Array.isArray(row.reps) ? row.reps : [];
      var vals = [], err = '';
      for (var i = 0; i < rawReps.length; i++) {
        var rc = dmRepCalc(rawReps[i]);
        if (!rc) continue;
        if (!rc.valid) { if (!err) err = rc.error; continue; }
        r.reps.push(rc);
        vals.push(rc.dm);
      }
      if (err) { r.check = err; return r; }
      if (!vals.length) { r.check = 'Введите сырую и сухую массу пробы'; return r; }
      dmVal = mean(vals);
      if (vals.length >= 2) {
        r.spread = Math.max.apply(null, vals) - Math.min.apply(null, vals);
        r.repWarn = r.spread > D.repDiffMax;
      } else {
        r.spread = null;
        r.repWarn = false;
      }
    }

    r.valid = true;
    r.dm = dmVal;
    r.moisture = 100 - dmVal;
    r.check = 'ОК';

    var rationDm = isNum(row.rationDm) && row.rationDm > 0 ? row.rationDm
      : (feedCfg && isNum(feedCfg.rationDm) && feedCfg.rationDm > 0 ? feedCfg.rationDm : null);
    r.rationDm = rationDm;
    if (rationDm !== null) {
      r.delta = dmVal - rationDm;
      r.factor = rationDm / dmVal;
      r.pctChange = (r.factor - 1) * 100;
      r.needsAdj = Math.abs(r.delta) > D.adjThr;
      r.opStatus = r.needsAdj ? (row.applied ? 'Скорректировано' : 'Нужна корректировка') : 'В допуске';
      if (isNum(row.batchKg) && row.batchKg > 0) {
        r.newBatchKg = row.batchKg * r.factor;
        r.diffBatchKg = r.newBatchKg - row.batchKg;
      } else {
        r.newBatchKg = null;
        r.diffBatchKg = null;
      }
    } else {
      r.delta = null;
      r.factor = null;
      r.pctChange = null;
      r.needsAdj = false;
      r.opStatus = 'СВ рациона не задано';
      r.newBatchKg = null;
      r.diffBatchKg = null;
    }

    var norm = dmNormFor(crop, storage, feedCfg);
    r.norm = norm;
    r.normFl = (isNum(norm.lo) && dmVal < norm.lo) ? -1 : ((isNum(norm.hi) && dmVal > norm.hi) ? 1 : 0);
    if (!isNum(norm.lo) && !isNum(norm.hi)) r.normStatus = '—';
    else if (r.normFl === 0) r.normStatus = 'В норме';
    else if (r.normFl < 0) r.normStatus = 'Ниже нормы (влажный)';
    else r.normStatus = 'Выше нормы (сухой)';

    r.riskHint = '';
    if (r.normFl !== 0) {
      if (crop === 'Готовый TMR') {
        r.riskHint = r.normFl < 0
          ? 'СВ готового TMR ниже 45 % — влажная смесь, выше риск вторичной ферментации и неточного разделения на ситах (Penn State Extension).'
          : 'СВ готового TMR выше 55 % — сухая смесь, коровы сильнее сортируют длинную клетчатку (Penn State Extension).';
      } else if (crop === 'Дроблёная солома') {
        r.riskHint = r.normFl < 0
          ? 'СВ соломы ниже 84 % — повышенная влажность, выше риск плесени и самосогревания при хранении.'
          : 'СВ соломы выше 90 % — очень сухая и ломкая солома, легко переизмельчается в труху при дроблении.';
      } else {
        r.riskHint = r.normFl < 0
          ? 'Ниже ориентира Penn State — повышенная влажность: выше риск вытекания сока, потерь питательных веществ и клостридиального (маслянокислого) брожения.'
          : 'Выше ориентира Penn State — слишком сухой корм для этого вида хранения: хуже трамбовка, выше риск согревания на срезе, плесени и потерь СВ.';
      }
    }

    var tg = row.tags || {};
    r.tags = DM_TAGS.filter(function (t) { return tg[t[0]]; }).map(function (t) { return t[1]; });
    return r;
  }

  function dmBoard(dmRecords, st, todayIso) {
    var D = (st && st.dm) || { adjThr: 2, repDiffMax: 2, remindDays: 3 };
    var feedsCfg = (st && st.feeds) || [];
    var cfgMap = {};
    feedsCfg.forEach(function (f) { if (f && f.name) cfgMap[f.name] = f; });
    var byFeed = {};
    (dmRecords || []).forEach(function (rec) {
      var d = rec.data || rec;
      if (!d || !d.feed) return;
      var c = dmCalc(d, st, cfgMap[d.feed]);
      if (!c.valid) return;
      if (!byFeed[d.feed]) byFeed[d.feed] = [];
      byFeed[d.feed].push({ rec: rec, data: d, calc: c });
    });
    var names = [];
    feedsCfg.forEach(function (f) { if (f && f.name && names.indexOf(f.name) < 0) names.push(f.name); });
    Object.keys(byFeed).forEach(function (n) { if (names.indexOf(n) < 0) names.push(n); });
    var todayD = todayIso ? dayNum(todayIso) : NaN;
    return names.map(function (name) {
      var list = (byFeed[name] || []).slice().sort(function (a, b) {
        return (b.data.date || '').localeCompare(a.data.date || '') || String(b.rec.updatedAt || '').localeCompare(String(a.rec.updatedAt || ''));
      });
      var last = list[0] || null;
      var prev = list[1] || null;
      var cfg = cfgMap[name] || null;
      var crop = (cfg && cfg.crop) || (last && last.calc.crop) || 'Кукурузный силос';
      var storage = (crop === 'Готовый TMR' || crop === 'Дроблёная солома') ? '' : ((cfg && cfg.storage) || (last && last.calc.storage) || 'bunker');
      var daysAgo = (last && isNum(todayD) && isNum(dayNum(last.data.date))) ? todayD - dayNum(last.data.date) : null;
      var stale = crop === 'Дроблёная солома'
        ? (daysAgo !== null && daysAgo > Math.max(D.remindDays, 14))
        : (daysAgo !== null ? daysAgo > D.remindDays : Boolean(cfg));
      var needsAdj = Boolean(last && last.calc.needsAdj && !last.data.applied);
      return {
        name: name,
        cfg: cfg,
        crop: crop,
        storage: storage,
        rationDm: cfg && isNum(cfg.rationDm) ? cfg.rationDm : (last ? last.calc.rationDm : null),
        last: last,
        prev: prev,
        count: list.length,
        daysAgo: daysAgo,
        stale: stale,
        needsAdj: needsAdj
      };
    });
  }

  function dmSummaryText(date, items, st) {
    var D = (st && st.dm) || { adjThr: 2 };
    var L = ['СВ кормов · ' + ruDate(date)];
    items.forEach(function (it) {
      var d = it.data, c = it.calc;
      var line = '• ' + d.feed + ': ' + fmt(c.dm, 1) + ' %';
      if (isNum(c.rationDm)) {
        line += ' (в рационе ' + fmt(c.rationDm, 1) + ' %, ' + signed(c.delta, 1) + ' п.п. — ' + c.opStatus.toLowerCase();
        if (c.needsAdj && isNum(c.pctChange)) {
          line += ': ' + signed(c.pctChange, 1) + ' % к массе';
          if (isNum(c.newBatchKg)) line += ', ' + fmt(d.batchKg, 0) + ' → ' + fmt(c.newBatchKg, 0) + ' кг';
        }
        line += ')';
      }
      if (c.normFl !== 0 && c.norm && (isNum(c.norm.lo) || isNum(c.norm.hi))) {
        line += ' [Penn State: ' + fmt(c.norm.lo, 0) + '–' + fmt(c.norm.hi, 0) + ' %]';
      }
      if (c.tags.length) line += ' · ' + c.tags.join(', ');
      L.push(line);
    });
    L.push('Порог корректировки: ±' + fmt(D.adjThr, 1) + ' п.п.');
    return L.join('\n');
  }

  return {
    MARKS: MARKS, manureCalc: manureCalc, groupInsights: groupInsights,
    DM_CROPS: DM_CROPS, DM_STORAGES: DM_STORAGES, DM_STORAGE_LABEL: DM_STORAGE_LABEL, DM_TAGS: DM_TAGS,
    DM_NORMS_PSU: DM_NORMS_PSU, dmStoragesForCrop: dmStoragesForCrop, dmNormFor: dmNormFor,
    cropsForKind: cropsForKind, kindForCrop: kindForCrop, defaultCropForKind: defaultCropForKind,
    sampleWeightRange: sampleWeightRange,
    dmRepCalc: dmRepCalc, dmCalc: dmCalc, dmBoard: dmBoard, dmSummaryText: dmSummaryText,
    SIEVES: SIEVES, KINDS: KINDS, defaults: defaults, isNum: isNum, mean: mean, sd: sd, cv: cv,
    fmt: fmt, fix: fix, signed: signed, sampleCalc: sampleCalc, dgm: dgm, sgm: sgm, normsFor: normsFor,
    flags: flags, verdictText: verdictText, sessionCalc: sessionCalc, intakeCalc: intakeCalc,
    intakeAll: intakeAll, summaryText: summaryText, ruDate: ruDate, dayNum: dayNum
  };
});
