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
  var GROUP_TYPES = [
    ['fresh', 'Новотел'],
    ['lact', 'Дойные'],
    ['dry1', 'Сух 1'],
    ['dry2', 'Сух 2'],
    ['heif_3_6', 'Телята 3–6 мес.'],
    ['heif_6_9', 'Молодняк 6–9 мес.'],
    ['heif_9_12', 'Молодняк 9–12 мес.'],
    ['heif_12', 'Тёлки > 12 мес. / нетели']
  ];
  var GROUP_TYPE_LABEL = {};
  GROUP_TYPES.forEach(function (tp) { GROUP_TYPE_LABEL[tp[0]] = tp[1]; });
  var GROUP_TMR_NORMS = {
    dry1:      { sieves: [5, 15, 35, 55, 10, 25, 15, 35], pef: [65, 85], peNdf: [25, 35] },
    dry2:      { sieves: [3, 10, 35, 55, 10, 25, 20, 35], pef: [65, 80], peNdf: [22, 30] },
    heif_3_6:  { sieves: [0, 5, 25, 45, 20, 35, 30, 45],  pef: [55, 70], peNdf: [16, 22] },
    heif_6_9:  { sieves: [2, 10, 30, 50, 15, 30, 25, 40], pef: [60, 75], peNdf: [18, 25] },
    heif_9_12: { sieves: [4, 15, 35, 55, 15, 30, 15, 35], pef: [65, 85], peNdf: [22, 30] },
    heif_12:   { sieves: [5, 18, 35, 55, 15, 30, 10, 30], pef: [70, 90], peNdf: [24, 34] }
  };
  var HEIFER_TMR_NORMS = {
    heif_3_6:  GROUP_TMR_NORMS.heif_3_6,
    heif_6_9:  GROUP_TMR_NORMS.heif_6_9,
    heif_9_12: GROUP_TMR_NORMS.heif_9_12,
    heif_12:   GROUP_TMR_NORMS.heif_12
  };
  var VERTICAL_MIXER_FILL_SOURCE = 'T. Oelberg & W. Stone (Diamond V TMR Audit); Penn State Extension; Purdue Extension; Kuhn / Trioliet (вертикальные шнековые миксеры)';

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
        mixerFillMinBad: 30, mixerFillMinWarn: 40, mixerFillMaxOk: 85, mixerFillMaxWarn: 95,
        d: [30, 12.33, 5.66, 2],
        refMin: 1, refMax: 3, refFreshMin: 3, refFreshMax: 5, refDryMin: 0.5, refDryMax: 2,
        refDry2Min: 2, refDry2Max: 4,
        refHeif3Min: 2, refHeif3Max: 4, refHeif6Min: 1, refHeif6Max: 3,
        refHeif9Min: 0.5, refHeif9Max: 2, refHeif12Min: 0.5, refHeif12Max: 2
      },
      // промывка навоза: нормы долей остатка на трёх ситах и подписи сит (Nasco Digestion Analyzer: 3/16", 1/8", 1/16")
      m: {
        topMax: 10, topFreshMax: 20, topDryMax: 15,
        midMax: 20, midDryMax: 25,
        botMin: 50, starchMax: 3, lagDays: 3,
        sieves: ['4,76 мм', '3,18 мм', '1,59 мм']
      },
      // контроль сухого вещества основных кормов (нормы: Penn State Extension)
      dm: { adjThr: 2, repDiffMax: 2, remindDays: 3 },
      // обход группы: подсчёт жвачки и балльная оценка консистенции навоза (1–5)
      w: {
        rumTarget: 60, rumMin: 50, rumCowsMin: 30,
        rumFreshTarget: 55, rumFreshMin: 45,
        rumHeif3Target: 50, rumHeif3Min: 40,
        rumHeif6Target: 55, rumHeif6Min: 45,
        bolusMin: 55, bolusMax: 70, bolusWarn: 50,
        bolusHeif3Min: 45, bolusHeif3Max: 65, bolusHeif3Warn: 40,
        scoreMin: 2.5, scoreMax: 3.2,
        scoreFreshMin: 2.2, scoreFreshMax: 3.0, looseFreshMax: 35,
        scoreDryMin: 3.0, scoreDryMax: 3.8,
        scoreDry2Min: 2.8, scoreDry2Max: 3.5,
        scoreHeif3Min: 2.5, scoreHeif3Max: 3.2,
        scoreHeif6Min: 2.8, scoreHeif6Max: 3.5,
        scoreHeif9Min: 3.0, scoreHeif9Max: 3.8,
        scoreHeif12Min: 3.0, scoreHeif12Max: 3.8,
        looseMax: 20, spreadThr: 15, scoreCowsMin: 15, lagDays: 3
      },
      feeds: [],
      groupTypes: {},
      mixerSpecs: {},
      keplerGroups: {},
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
    return { total: total, p: p, bot: p[2] + p[3], pef: p[0] + p[1] + p[2], pef8: p[0] + p[1] };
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

  function mixerSpecFor(mixer, st) {
    var specs = st && st.mixerSpecs;
    if (!specs || !mixer || !specs[mixer]) return { volumeM3: null, maxKg: null };
    var raw = specs[mixer];
    if (typeof raw === 'number') {
      return { volumeM3: (isNum(raw) && raw > 0) ? raw : null, maxKg: null };
    }
    return {
      volumeM3: (isNum(raw.volumeM3) && raw.volumeM3 > 0) ? raw.volumeM3 : null,
      maxKg: (isNum(raw.maxKg) && raw.maxKg > 0) ? raw.maxKg : null
    };
  }

  function mixerVolumeFor(mixer, st) {
    return mixerSpecFor(mixer, st).volumeM3;
  }

  function mixerMaxKgFor(mixer, st) {
    var sp = mixerSpecFor(mixer, st);
    if (sp.maxKg) return sp.maxKg;
    if (sp.volumeM3) return Math.round(sp.volumeM3 * 360);
    return null;
  }

  function mixerFillStatus(fillPct, st) {
    if (!isNum(fillPct) || fillPct <= 0) return null;
    var P = (st && st.p) || defaults().p;
    var minBad = isNum(P.mixerFillMinBad) ? P.mixerFillMinBad : 30;
    var minWarn = isNum(P.mixerFillMinWarn) ? P.mixerFillMinWarn : 40;
    var maxOk = isNum(P.mixerFillMaxOk) ? P.mixerFillMaxOk : 85;
    var maxWarn = isNum(P.mixerFillMaxWarn) ? P.mixerFillMaxWarn : 95;
    if (fillPct < minBad) return { status: 'underload', label: 'Недогруз', level: 'bad' };
    if (fillPct < minWarn) return { status: 'underload', label: 'Малый замес', level: 'warn' };
    if (fillPct <= maxOk) return { status: 'ok', label: 'В рабочей зоне', level: 'good' };
    if (fillPct <= maxWarn) return { status: 'high', label: 'Близко к перегрузу', level: 'warn' };
    return { status: 'overload', label: 'Перегруз бункера', level: 'bad' };
  }

  function mixerFillCalc(loadkg, volumeM3, dm, maxKg, st) {
    var vol = (isNum(volumeM3) && volumeM3 > 0) ? volumeM3 : null;
    var specMax = (isNum(maxKg) && maxKg > 0) ? maxKg : null;
    var effMaxKg = specMax || (vol ? vol * 360 : null);
    if (!isNum(loadkg) || loadkg <= 0 || !effMaxKg) return null;
    var fillPct = loadkg / effMaxKg * 100;
    var density = vol ? (loadkg / vol) : null;
    var dmDensity = (density !== null && isNum(dm) && dm > 0) ? (loadkg * dm / 100 / vol) : null;
    var stInfo = mixerFillStatus(fillPct, st) || { status: 'ok', label: 'В рабочей зоне', level: 'good' };
    return {
      volumeM3: vol,
      maxKg: effMaxKg,
      maxKgSource: specMax ? 'spec' : 'volume',
      loadkg: loadkg,
      fillPct: fillPct,
      density: density,
      dmDensity: dmDensity,
      status: stInfo.status,
      label: stInfo.label,
      level: stInfo.level
    };
  }

  function tmrProfileFor(group, st) {
    var cfg = st || defaults();
    var P = cfg.p || defaults().p;
    var gt = group ? groupTypeFor(group, cfg) : 'lact';
    var pr = GROUP_TMR_NORMS[gt];
    if (pr && cfg.activeNorm !== 'TMR — свои нормы') {
      return {
        custom: false,
        groupProfile: true,
        groupType: gt,
        sieves: pr.sieves,
        pef: pr.pef,
        peNdf: pr.peNdf,
        label: 'PSPS · ' + GROUP_TYPE_LABEL[gt]
      };
    }
    var sets = cfg.normSets || defaults().normSets;
    var active = cfg.activeNorm || 'TMR — Penn State';
    return {
      custom: active === 'TMR — свои нормы',
      groupProfile: false,
      groupType: gt,
      sieves: sets[active] || sets['TMR — Penn State'],
      pef: [P.pefMin, P.pefMax],
      peNdf: [P.peMin, P.peMax],
      label: active
    };
  }

  function normsFor(kind, st, group) {
    if (kind === 'TMR') {
      return tmrProfileFor(group, st).sieves;
    }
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
    var P = st.p, wRange = sampleWeightRange(kind, st);
    var prof = kind === 'TMR' ? tmrProfileFor(session.group, st) : null;
    var gt = prof ? prof.groupType : 'lact';
    var norms = prof ? prof.sieves : normsFor(kind, st, session.group);
    var pefRange = prof ? prof.pef : [P.pefMin, P.pefMax];
    var peNdfRange = prof ? prof.peNdf : [P.peMin, P.peMax];
    var normLabel = prof ? prof.label : '';
    var mSpec = kind === 'TMR' ? mixerSpecFor(session.mixer, st) : { volumeM3: null, maxKg: null };
    var mixerVol = mSpec.volumeM3;
    var mixerFill = kind === 'TMR' ? mixerFillCalc(session.loadkg, mSpec.volumeM3, session.dm, mSpec.maxKg, st) : null;
    var rows = [], refs = [];
    (session.samples || []).forEach(function (s, idx) {
      var c = sampleCalc(s.w);
      if (!c) return;
      var row = { idx: idx, point: s.point, total: c.total, p: c.p, bot: c.bot, pef: c.pef, pef8: c.pef8, dgm: dgm(c.p, P.d) };
      if (s.type === 'ref') { row.hours = s.hours; row.refpct = s.refpct; row.refdm = isNum(s.refdm) ? s.refdm : null; refs.push(row); }
      else {
        row.fl = flags(c.p, norms);
        row.verdict = verdictText(row.fl);
        row.weightWarn = c.total < wRange.min || c.total > wRange.max;
        rows.push(row);
      }
    });
    var r = {
      kind: kind, norms: norms, pefRange: pefRange, peNdfRange: peNdfRange, normLabel: normLabel, groupType: gt,
      mixerVol: mixerVol, mixerFill: mixerFill,
      wRange: wRange, rows: rows, refRows: refs, n: rows.length, nref: refs.length
    };
    if (rows.length) {
      var col = function (i) { return rows.map(function (x) { return x.p[i]; }); };
      var bots = rows.map(function (x) { return x.bot; });
      r.mean = [0, 1, 2, 3].map(function (i) { return mean(col(i)); });
      r.sd = [0, 1, 2, 3].map(function (i) { return sd(col(i)); });
      r.cvAll = [0, 1, 2, 3].map(function (i) { return cv(col(i)); });
      r.meanBot = mean(bots); r.sdBot = sd(bots);
      r.pef = r.mean[0] + r.mean[1] + r.mean[2];
      r.pef8 = r.mean[0] + r.mean[1];
      r.cv19 = cv(col(0)); r.cv8 = cv(col(1)); r.cvBot = cv(bots);
      r.dgm = dgm(r.mean, P.d); r.sgm = sgm(r.mean, P.d);
      r.fl = flags(r.mean, norms);
      r.struct = verdictText(r.fl);
      r.pendf = isNum(session.ndf) ? r.pef * session.ndf / 100 : null;
      r.pendf8 = isNum(session.ndf) ? r.pef8 * session.ndf / 100 : null;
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
          x.dmAdjusted = false;
          x.indexClamped = false;
          // индекс сортировки (Leonardi & Armentano, 2003): съедено фракции / ожидалось * 100
          if (isNum(x.refpct) && x.refpct < 100) {
            var rEff = x.refpct / 100;
            if (isNum(session.dm) && session.dm > 0 && isNum(x.refdm) && x.refdm > 0) {
              rEff = Math.min(0.999, rEff * (x.refdm / session.dm));
              x.dmAdjusted = true;
            }
            var clamped = false;
            x.index = x.p.map(function (v, i) {
              var po = r.mean[i];
              if (!po) return null;
              var raw = 100 * (po - rEff * v) / ((1 - rEff) * po);
              if (raw < 0) { clamped = true; return 0; }
              return raw;
            });
            x.indexClamped = clamped;
          } else {
            x.index = null;
          }
        });
      }
    }
    // замечания
    var notes = [];
    if (kind === 'TMR' && r.n && r.n < P.nRec) notes.push('Проб меньше ' + P.nRec + ' — оценка однородности ориентировочная.');
    if (kind === 'TMR' && isNum(session.dm) && session.dm < P.dmMin) notes.push('СВ ниже ' + P.dmMin + ' % — просев может быть неточным.');
    if (r.mean && r.mean[0] > P.topMax) notes.push('На сите 19 мм больше ' + P.topMax + ' % — средний размер частиц неточен.');
    var s4Hi = isNum(norms[5]) ? norms[5] : 20;
    var pef8Min = isHeiferGroupType(gt) ? ((isNum(norms[0]) ? norms[0] : 0) + (isNum(norms[2]) ? norms[2] : 0)) : 45;
    if (kind === 'TMR' && r.mean && r.mean[2] > s4Hi && r.pef8 < pef8Min) {
      notes.push('На сите 4 мм ' + fmt(r.mean[2], 1) + ' %, а крупнее 8 мм всего ' + fmt(r.pef8, 1) + ' % — зерно и гранулы на 4 мм могут завышать оценку peNDF.');
    }
    if (mixerFill) {
      var mfCap = isNum(mixerFill.density)
        ? (fmt(mixerFill.density, 0) + ' кг/м³, ' + fmt(session.loadkg, 0) + ' кг на ' + fmt(mixerVol, 1) + ' м³')
        : (fmt(session.loadkg, 0) + ' из ' + fmt(mixerFill.maxKg, 0) + ' кг');
      if (mixerFill.status === 'overload') {
        notes.push('Перегруз вертикального миксера: ' + fmt(mixerFill.fillPct, 0) + ' % (' + mfCap + ') — мало места над шнеками, возможна «шапка» и плохое смешивание верхнего слоя.');
      } else if (mixerFill.status === 'high') {
        notes.push('Высокая загрузка вертикального миксера: ' + fmt(mixerFill.fillPct, 0) + ' % (' + mfCap + ') — близко к верхнему пределу (оптимум 60–85 %), следите за порядком загрузки.');
      } else if (mixerFill.status === 'underload') {
        notes.push('Малая загрузка вертикального миксера: ' + fmt(mixerFill.fillPct, 0) + ' % (' + mfCap + ') — малый замес хуже доходит до верхних витков шнека.');
      }
    }
    if (rows.some(function (x) { return x.weightWarn; })) notes.push('Есть пробы с навеской вне ' + wRange.min + '–' + wRange.max + ' г.');
    r.notes = notes;
    return r;
  }

  // Суточная агрегация замесов одной группы: сохраняет худший CV и факт сортировки за день.
  function dayFeedSummary(dayItems, st) {
    if (!dayItems || !dayItems.length) return null;
    if (dayItems.length === 1) {
      var one = dayItems[0];
      return { s: one.s, c: one.c, count: 1, worstLoad: null };
    }
    var last = dayItems[dayItems.length - 1];
    var c = Object.assign({}, last.c);
    var P = (st && st.p) || defaults().p;
    c.mean = [0, 1, 2, 3].map(function (i) { return mean(dayItems.map(function (x) { return x.c.mean[i]; })); });
    c.pef = c.mean[0] + c.mean[1] + c.mean[2];
    c.pef8 = c.mean[0] + c.mean[1];
    var ndfVals = dayItems.map(function (x) { return x.s.ndf; }).filter(isNum);
    if (ndfVals.length) {
      var avgNdf = mean(ndfVals);
      c.pendf = c.pef * avgNdf / 100;
      c.pendf8 = c.pef8 * avgNdf / 100;
    }
    var prof = (c.kind || 'TMR') === 'TMR' ? tmrProfileFor(last.s.group, st) : null;
    c.norms = prof ? prof.sieves : (c.norms || normsFor(c.kind || 'TMR', st, last.s.group));
    if (prof) {
      c.pefRange = prof.pef;
      c.peNdfRange = prof.peNdf;
      c.normLabel = prof.label;
    }
    c.fl = flags(c.mean, c.norms);
    c.struct = verdictText(c.fl);

    var worstItem = null;
    dayItems.forEach(function (x) {
      if (isNum(x.c.worst) && (!worstItem || x.c.worst > worstItem.c.worst)) worstItem = x;
    });
    var badUnif = dayItems.filter(function (x) { return x.c.unif === 'Неоднородно'; })[0];
    var warnUnif = dayItems.filter(function (x) { return x.c.unif === 'Допустимо'; })[0];
    if (badUnif) {
      c.unif = 'Неоднородно';
      c.worst = worstItem ? worstItem.c.worst : badUnif.c.worst;
      c.failedLoadNo = badUnif.s.loadNo || 1;
    } else if (warnUnif && c.unif === 'Однородно') {
      c.unif = 'Допустимо';
      c.worst = worstItem ? worstItem.c.worst : warnUnif.c.worst;
    } else if (worstItem) {
      c.worst = worstItem.c.worst;
    }
    var sortedItem = null;
    for (var i = dayItems.length - 1; i >= 0; i--) {
      if (dayItems[i].c.sort && /^Сортировка/.test(dayItems[i].c.sort)) { sortedItem = dayItems[i]; break; }
    }
    if (sortedItem && !(c.sort && /^Сортировка/.test(c.sort))) {
      c.sort = sortedItem.c.sort;
      c.delta = sortedItem.c.delta;
    }
    return {
      s: last.s,
      c: c,
      count: dayItems.length,
      worstLoad: worstItem ? (worstItem.s.loadNo || 1) : null,
      worstLimitNote: worstItem && isNum(worstItem.c.worst) && worstItem.c.worst > P.cvLimit
    };
  }

  function normalizeGroupType(t) {
    if (t === 'dry') return 'dry1';
    if (GROUP_TYPE_LABEL[t]) return t;
    return null;
  }

  function isHeiferGroupType(t) {
    return t === 'heif_3_6' || t === 'heif_6_9' || t === 'heif_9_12' || t === 'heif_12';
  }

  function groupTypeFor(group, st) {
    var gt = st && st.groupTypes;
    if (gt && group && gt[group]) {
      var mapped = normalizeGroupType(gt[group]);
      if (mapped) return mapped;
    }
    var g = String(group || '');
    if (/новотел|раздой\s*0|fresh/i.test(g)) return 'fresh';
    if (/сух\S*\s*2|поздн\S*\s*сух|предотел|перед\s+от[её]л|транзит|close[\s-]*up|dry\s*2/i.test(g)) return 'dry2';
    if (/(?:^|\D)(?:2\s*[–-]\s*4|3\s*[–-]\s*[456]|4\s*[–-]\s*[56]|5\s*[–-]\s*7)(?:\D|$)|телят/i.test(g)) return 'heif_3_6';
    if (/(?:^|\D)(?:6\s*[–-]\s*(?:8|9|12)|7\s*[–-]\s*[89]|8\s*[–-]\s*9)(?:\D|$)/i.test(g)) return 'heif_6_9';
    if (/(?:^|\D)(?:8\s*[–-]\s*10|9\s*[–-]\s*(?:11|12)|10\s*[–-]\s*(?:11|12))(?:\D|$)/i.test(g)) return 'heif_9_12';
    if (/(?:^|\D)(?:1[2-9]\s*[–-]\s*(?:1[3-9]|2[0-9])|1[2-9]\+|2[0-4]\s*[–-]\s*2[0-9])(?:\D|$)|>\s*12|старш\S*\s*(тел|молодн)|т[её]лк\S*\s*1[2-9]|нетел/i.test(g)) return 'heif_12';
    if (/сухост|сух|dry/i.test(g)) return 'dry1';
    return 'lact';
  }

  function isKeplerWarehouseName(name) {
    return Boolean(name && /склад/i.test(String(name)));
  }

  function _keplerGroupKey(name) {
    return String(name || '').toLowerCase().replace(/ё/g, 'е').replace(/группа/g, 'гр')
      .split(/[\s.,()\-–_/·]+/).filter(Boolean).sort().join(' ');
  }

  function matchKeplerGroupToLocal(keplerName, localGroups) {
    var kTrim = String(keplerName || '').trim();
    if (!kTrim || !Array.isArray(localGroups) || !localGroups.length) return '';
    var kLow = kTrim.toLowerCase();
    for (var i = 0; i < localGroups.length; i++) {
      if (String(localGroups[i] || '').trim().toLowerCase() === kLow) return localGroups[i];
    }
    var key = _keplerGroupKey(kTrim);
    if (!key) return '';
    var hits = [];
    for (var j = 0; j < localGroups.length; j++) {
      if (_keplerGroupKey(localGroups[j]) === key) hits.push(localGroups[j]);
    }
    return hits.length === 1 ? hits[0] : '';
  }

  function aggregateKeplerItemsByLocal(items, batches, st) {
    var curSt = st || {};
    var batchMap = {};
    (batches || []).forEach(function (b) { if (b && b.processId) batchMap[b.processId] = b; });
    var byLocal = {}, stillUnmapped = [];
    (items || []).forEach(function (it) {
      if (!it) return;
      var m = (curSt.keplerGroups || {})[it.groupId];
      var target = '';
      if (m) {
        if (m.enabled === false) return;
        target = m.localGroup || matchKeplerGroupToLocal(it.keplerName, curSt.groups);
      } else {
        if (isKeplerWarehouseName(it.keplerName)) return;
        target = matchKeplerGroupToLocal(it.keplerName, curSt.groups);
      }
      if (!target) {
        stillUnmapped.push(it);
        return;
      }
      if (!byLocal[target]) {
        byLocal[target] = {
          group: target,
          fedKg: 0,
          bodies: null,
          bodiesDated: false,
          bodiesHasCurrent: false,
          bodiesHasLeftovers: false,
          bodiesHasAny: false,
          bodiesPresentCount: 0,
          bodiesMissingCount: 0,
          bodiesMissingNames: [],
          bodiesIncomplete: false,
          bodiesIncompleteNote: '',
          bodiesRangeMin: 0,
          bodiesRangeMax: 0,
          bodiesHasRange: false,
          bodiesRange: null,
          bodiesNotes: [],
          bodiesNote: '',
          bodiesSource: '',
          unloadCount: 0,
          estimatedCount: 0,
          estimatedKg: 0,
          estimatedNotes: [],
          firstAt: it.firstAt || '',
          lastAt: it.lastAt || '',
          processIds: [],
          fallbackMixers: [],
          fallbackFills: [],
          fallbackBatchKgs: []
        };
      }
      var ag = byLocal[target];
      ag.fedKg = Math.round((ag.fedKg + (isNum(it.fedKg) ? it.fedKg : 0)) * 10) / 10;
      ag.unloadCount += it.unloadCount || 0;
      ag.estimatedCount += it.estimatedCount || 0;
      ag.estimatedKg = Math.round((ag.estimatedKg + (isNum(it.estimatedKg) ? it.estimatedKg : 0)) * 10) / 10;
      if (it.estimatedNote) ag.estimatedNotes.push(it.estimatedNote);
      if (isNum(it.bodies) && it.bodies > 0) {
        var bVal = Math.round(it.bodies);
        ag.bodies = (ag.bodies || 0) + bVal;
        ag.bodiesHasAny = true;
        ag.bodiesPresentCount++;
        var bSrc = it.bodiesSource || 'current';
        if (bSrc === 'leftovers') ag.bodiesHasLeftovers = true;
        else if (bSrc !== 'snapshot') ag.bodiesHasCurrent = true;
        if (Array.isArray(it.bodiesRange) && it.bodiesRange.length === 2 && isNum(it.bodiesRange[0]) && isNum(it.bodiesRange[1])) {
          ag.bodiesRangeMin += Math.round(it.bodiesRange[0]);
          ag.bodiesRangeMax += Math.round(it.bodiesRange[1]);
          ag.bodiesHasRange = true;
        } else {
          ag.bodiesRangeMin += bVal;
          ag.bodiesRangeMax += bVal;
        }
        if (it.bodiesNote) ag.bodiesNotes.push(it.bodiesNote);
      } else {
        ag.bodiesMissingCount++;
        ag.bodiesMissingNames.push(it.keplerName || ('Группа #' + (it.groupId || '')));
      }
      if (it.firstAt && (!ag.firstAt || it.firstAt < ag.firstAt)) ag.firstAt = it.firstAt;
      if (it.lastAt && (!ag.lastAt || it.lastAt > ag.lastAt)) ag.lastAt = it.lastAt;
      if (Array.isArray(it.processIds)) {
        it.processIds.forEach(function (pid) { if (pid && ag.processIds.indexOf(pid) < 0) ag.processIds.push(pid); });
      }
      if (it.mixer) ag.fallbackMixers.push(it.mixer);
      if (isNum(it.mixerFillPct)) ag.fallbackFills.push(it.mixerFillPct);
      if (isNum(it.batchKg)) ag.fallbackBatchKgs.push(it.batchKg);
    });

    Object.keys(byLocal).forEach(function (grp) {
      var ag = byLocal[grp];
      ag.estimatedNote = ag.estimatedNotes.join('; ');
      ag.bodiesIncomplete = ag.bodiesMissingCount > 0;
      if (ag.bodiesIncomplete) {
        ag.bodies = null;
        ag.bodiesDated = false;
        ag.bodiesSource = '';
        ag.bodiesRange = null;
        ag.bodiesNote = '';
        ag.bodiesIncompleteNote = 'Нет поголовья в Kepler для: ' + ag.bodiesMissingNames.join(', ') +
          ' (неполная сумма по объединённым группам не подставлена)';
      } else {
        ag.bodiesDated = ag.bodiesPresentCount > 0 && !ag.bodiesHasCurrent;
        ag.bodiesSource = !ag.bodiesPresentCount ? '' : (ag.bodiesHasCurrent ? 'current' : (ag.bodiesHasLeftovers ? 'leftovers' : 'snapshot'));
        ag.bodiesRange = (ag.bodiesHasRange && ag.bodiesRangeMin !== ag.bodiesRangeMax) ? [ag.bodiesRangeMin, ag.bodiesRangeMax] : null;
        ag.bodiesNote = ag.bodiesNotes.join('; ');
        ag.bodiesIncompleteNote = '';
      }

      var bObjs = ag.processIds.map(function (pid) { return batchMap[pid]; }).filter(Boolean);
      var mNames = [], fills = [], bkgs = [];
      bObjs.forEach(function (bo) {
        if (bo.mixerName && mNames.indexOf(bo.mixerName) < 0) mNames.push(bo.mixerName);
        if (isNum(bo.batchKg) && bo.batchKg > 0) bkgs.push(bo.batchKg);
        var fPct = bo.fillPct;
        if (!isNum(fPct) && bo.mixerName && isNum(bo.batchKg) && bo.batchKg > 0) {
          var spB = mixerSpecFor(bo.mixerName, curSt);
          var fcB = mixerFillCalc(bo.batchKg, spB.volumeM3, null, spB.maxKg, curSt);
          if (fcB) fPct = Math.round(fcB.fillPct * 10) / 10;
        }
        if (isNum(fPct) && fPct > 0) fills.push(fPct);
      });
      if (!mNames.length && ag.fallbackMixers.length) {
        mNames = ag.fallbackMixers.filter(function (x, i, a) { return a.indexOf(x) === i; });
      }
      if (!bkgs.length && ag.fallbackBatchKgs.length) bkgs = ag.fallbackBatchKgs;
      if (!fills.length && ag.fallbackFills.length) fills = ag.fallbackFills;
      ag.mixer = mNames.join(', ');
      ag.batchCount = bObjs.length || (ag.fallbackBatchKgs.length || 0);
      ag.batchKg = bkgs.length ? Math.round(mean(bkgs) * 10) / 10 : null;
      ag.mixerFillPct = fills.length ? Math.round(mean(fills) * 10) / 10 : null;
      ag.mixerFillMinPct = fills.length ? Math.min.apply(null, fills) : null;
      ag.mixerFillMaxPct = fills.length ? Math.max.apply(null, fills) : null;
    });

    return { byLocal: byLocal, unmapped: stillUnmapped };
  }

  function mergeKeplerHeads(existing, incoming) {
    var ex = existing || {}, inc = incoming || {};
    var exHeads = (isNum(ex.heads) && ex.heads > 0) ? Math.round(ex.heads) : null;
    var hasDb = Boolean(ex.existingId);
    var isManual = Boolean(ex.headsManual);
    if (inc.bodiesIncomplete) {
      return {
        heads: exHeads,
        headsEdited: isManual,
        headsSource: ex.headsSource || '',
        headsRange: ex.headsRange || null,
        headsPrev: null,
        headsKeplerNote: '',
        headsIncomplete: true,
        headsIncompleteNote: inc.bodiesIncompleteNote || '',
        keplerHeadsHint: null,
        keplerHeadsSource: '',
        keplerHeadsRange: null,
        keplerHeadsNote: '',
        changed: false,
        usedCurrent: false,
        protectedManual: false
      };
    }
    var inB = (isNum(inc.bodies) && inc.bodies > 0) ? Math.round(inc.bodies) : null;
    if (isManual) {
      var differs = Boolean(inB && exHeads !== inB);
      return {
        heads: exHeads,
        headsEdited: true,
        headsSource: 'manual',
        headsRange: null,
        headsPrev: null,
        headsKeplerNote: '',
        headsIncomplete: false,
        headsIncompleteNote: '',
        keplerHeadsHint: differs ? inB : null,
        keplerHeadsSource: differs ? (inc.bodiesSource || '') : '',
        keplerHeadsRange: differs ? (inc.bodiesRange || null) : null,
        keplerHeadsNote: differs ? (inc.bodiesNote || '') : '',
        changed: false,
        usedCurrent: false,
        protectedManual: differs
      };
    }
    if (inB && (inc.bodiesDated || !hasDb)) {
      var changed = Boolean(hasDb && exHeads !== null && exHeads !== inB);
      return {
        heads: inB,
        headsEdited: false,
        headsSource: inc.bodiesSource || '',
        headsRange: inc.bodiesRange || null,
        headsPrev: changed ? exHeads : null,
        headsKeplerNote: inc.bodiesNote || '',
        headsIncomplete: false,
        headsIncompleteNote: '',
        keplerHeadsHint: null,
        keplerHeadsSource: '',
        keplerHeadsRange: null,
        keplerHeadsNote: '',
        changed: changed,
        usedCurrent: inc.bodiesSource === 'current',
        protectedManual: false
      };
    }
    return {
      heads: exHeads,
      headsEdited: isManual,
      headsSource: ex.headsSource || '',
      headsRange: ex.headsRange || null,
      headsPrev: null,
      headsKeplerNote: '',
      headsIncomplete: false,
      headsIncompleteNote: '',
      keplerHeadsHint: null,
      keplerHeadsSource: '',
      keplerHeadsRange: null,
      keplerHeadsNote: '',
      changed: false,
      usedCurrent: false,
      protectedManual: false
    };
  }

  function intakeDefaultStage(group, st) {
    return groupTypeFor(group, st);
  }

  function intakeRefNormFor(stage, st) {
    var P = (st && st.p) || defaults().p;
    var map = {
      fresh: [isNum(P.refFreshMin) ? P.refFreshMin : 3, isNum(P.refFreshMax) ? P.refFreshMax : 5],
      dry1: [isNum(P.refDryMin) ? P.refDryMin : 0.5, isNum(P.refDryMax) ? P.refDryMax : 2],
      dry2: [isNum(P.refDry2Min) ? P.refDry2Min : 2, isNum(P.refDry2Max) ? P.refDry2Max : 4],
      heif_3_6: [isNum(P.refHeif3Min) ? P.refHeif3Min : 2, isNum(P.refHeif3Max) ? P.refHeif3Max : 4],
      heif_6_9: [isNum(P.refHeif6Min) ? P.refHeif6Min : 1, isNum(P.refHeif6Max) ? P.refHeif6Max : 3],
      heif_9_12: [isNum(P.refHeif9Min) ? P.refHeif9Min : 0.5, isNum(P.refHeif9Max) ? P.refHeif9Max : 2],
      heif_12: [isNum(P.refHeif12Min) ? P.refHeif12Min : 0.5, isNum(P.refHeif12Max) ? P.refHeif12Max : 2]
    };
    return map[stage] || [P.refMin, P.refMax];
  }

  function intakeMixerFill(row, st) {
    if (!row) return null;
    if (isNum(row.mixerFillPct) && row.mixerFillPct > 0) {
      var mfSt = mixerFillStatus(row.mixerFillPct, st);
      if (!mfSt) return null;
      return {
        pct: row.mixerFillPct,
        minPct: (isNum(row.mixerFillMinPct) && row.mixerFillMinPct > 0) ? row.mixerFillMinPct : null,
        maxPct: (isNum(row.mixerFillMaxPct) && row.mixerFillMaxPct > 0) ? row.mixerFillMaxPct : null,
        mixer: row.mixer || '',
        batchKg: (isNum(row.batchKg) && row.batchKg > 0) ? row.batchKg : null,
        batchCount: (isNum(row.batchCount) && row.batchCount > 0) ? Math.round(row.batchCount) : null,
        status: mfSt.status,
        label: mfSt.label,
        level: mfSt.level
      };
    }
    if (row.mixer && isNum(row.batchKg) && row.batchKg > 0) {
      var mSp = mixerSpecFor(row.mixer, st);
      var mFc = mixerFillCalc(row.batchKg, mSp.volumeM3, row.dm, mSp.maxKg, st);
      if (!mFc) return null;
      return {
        pct: Math.round(mFc.fillPct * 10) / 10,
        minPct: null,
        maxPct: null,
        mixer: row.mixer,
        batchKg: row.batchKg,
        batchCount: (isNum(row.batchCount) && row.batchCount > 0) ? Math.round(row.batchCount) : null,
        status: mFc.status,
        label: mFc.label,
        level: mFc.level
      };
    }
    return null;
  }

  // Потребление: одна группа за сутки.
  function intakeCalc(row, st) {
    var r = { valid: false, check: '' };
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
    var hasExplicitType = Boolean(st && st.groupTypes && row.group && normalizeGroupType(st.groupTypes[row.group]));
    var stage = hasExplicitType ? groupTypeFor(row.group, st) : (normalizeGroupType(row.stage) || groupTypeFor(row.group, st));
    var refNorm = intakeRefNormFor(stage, st);
    var refLo = refNorm[0], refHi = refNorm[1];
    r.stage = stage;
    r.refNorm = [refLo, refHi];
    r.feddm = row.fed * row.dm / 100 / row.heads;
    r.mixerFill = intakeMixerFill(row, st);
    if (!has(row.ref)) { r.valid = true; r.check = 'Нет остатков — потребление не считается'; return r; }
    var dmi = (row.fed * row.dm - row.ref * (has(row.refdm) ? row.refdm : row.dm)) / 100 / row.heads;
    if (dmi < 0) { r.check = 'Потребление СВ меньше нуля — проверьте массу и СВ остатков'; return r; }
    r.valid = true;
    r.refpct = row.ref / row.fed * 100;
    r.asfed = (row.fed - row.ref) / row.heads;
    r.dmi = dmi;
    r.verdict = r.refpct < refLo ? 'Мало остатков' : (r.refpct > refHi ? 'Много остатков' : 'В норме');
    r.check = 'ОК';
    return r;
  }

  function dayNum(iso) {
    if (!iso || typeof iso !== 'string') return NaN;
    var a = iso.split('-');
    if (a.length !== 3) return NaN;
    return Math.round(Date.UTC(+a[0], +a[1] - 1, +a[2]) / 86400000);
  }

  function dmiDayTrendStatus(dayDeltaPct) {
    if (!isNum(dayDeltaPct)) return null;
    if (dayDeltaPct >= -1e-9) {
      var isUp = dayDeltaPct > 0.05;
      return {
        status: isUp ? 'up' : 'same',
        label: isUp ? 'Рост к пред. дню' : 'На уровне пред. дня',
        level: 'good'
      };
    }
    if (dayDeltaPct >= -5 - 1e-9) {
      return { status: 'down_mild', label: 'Снижение до 5 % к пред. дню', level: 'warn' };
    }
    return { status: 'down_sharp', label: 'Снижение более 5 % к пред. дню', level: 'bad' };
  }

  // Потребление по всем строкам: среднее за 7 дней (Excel) + несмещённая база предыдущих 7 суток [d-7, d-1].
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
      var left = 0, right = 0, pLeft = 0, pRight = 0;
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
        while (pRight < arr.length && arr[pRight].day < d) pRight++;
        while (pLeft < pRight && arr[pLeft].day < d - 7) pLeft++;
        var pCnt = pRight - pLeft;
        arr[i].c.prevCnt = pCnt;
        if (pCnt > 0) {
          var ps = 0;
          for (var pj = pLeft; pj < pRight; pj++) ps += arr[pj].c.dmi;
          arr[i].c.prevAvg7 = ps / pCnt;
          arr[i].c.prevDev = arr[i].c.prevAvg7 > 0 ? (arr[i].c.dmi / arr[i].c.prevAvg7 - 1) * 100 : null;
        } else {
          arr[i].c.prevAvg7 = null;
          arr[i].c.prevDev = null;
        }
        if (pRight > 0) {
          var prevItem = arr[pRight - 1], gap = d - prevItem.day, prevC = prevItem.c;
          arr[i].c.prevDayDate = prevC.row.date;
          arr[i].c.prevDayGap = gap;
          arr[i].c.prevDayHeads = prevC.row.heads;
          if (gap <= 7 && isNum(prevC.dmi) && prevC.dmi > 0) {
            arr[i].c.prevDayDmi = prevC.dmi;
            arr[i].c.dayDeltaKg = arr[i].c.dmi - prevC.dmi;
            arr[i].c.dayDeltaPct = (arr[i].c.dmi / prevC.dmi - 1) * 100;
          } else {
            arr[i].c.prevDayDmi = null;
            arr[i].c.dayDeltaKg = null;
            arr[i].c.dayDeltaPct = null;
          }
        } else {
          arr[i].c.prevDayDate = null;
          arr[i].c.prevDayGap = null;
          arr[i].c.prevDayHeads = null;
          arr[i].c.prevDayDmi = null;
          arr[i].c.dayDeltaKg = null;
          arr[i].c.dayDeltaPct = null;
        }
        arr[i].c.effDev = pCnt >= 2 ? arr[i].c.prevDev : arr[i].c.dev;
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
    if (session.mixer) who.push('миксер ' + session.mixer + (c.mixerVol ? ' (' + fmt(c.mixerVol, 1) + ' м³)' : ''));
    if (session.oper) who.push('оператор ' + session.oper);
    if (isNum(session.mixmin)) who.push('смешивание ' + fmt(session.mixmin, 1) + ' мин');
    if (isNum(session.loadkg)) {
      var fillTxt = '';
      if (c.mixerFill) {
        fillTxt = (isNum(c.mixerFill.density) ? ' (' + fmt(c.mixerFill.density, 0) + ' кг/м³)' : '') + ' · ' + fmt(c.mixerFill.fillPct, 0) + ' %';
      }
      who.push('загрузка ' + fmt(session.loadkg, 0) + ' кг' + fillTxt);
    }
    if (who.length) L.push(who.join(', '));
    if (!c.n) { L.push('Проб свежего корма нет.'); return L.join('\n'); }
    L.push('');
    L.push('Структура (' + c.n + ' проб): 19 мм ' + fmt(c.mean[0], 1) + ' % · 8 мм ' + fmt(c.mean[1], 1) + ' % · 4 мм ' +
      fmt(c.mean[2], 1) + ' % · поддон ' + fmt(c.mean[3], 1) + ' %');
    L.push('Оценка: ' + c.struct + (c.kind === 'TMR' ? ' (нормы: ' + (c.normLabel || st.activeNorm) + ')' : ''));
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

  // Профильные практические подсказки по результатам просева: раздельно для TMR, силоса, сенажа и соломы.
  function sessionHints(c, st) {
    var P = (st && st.p) || defaults().p;
    var h = {};
    if (c.kind === 'TMR' && /Неоднородно|Допустимо/.test(c.unif)) {
      var fillPrefix = '';
      if (c.mixerFill && (c.mixerFill.status === 'overload' || c.mixerFill.status === 'high')) {
        var densH = isNum(c.mixerFill.density) ? (fmt(c.mixerFill.density, 0) + ' кг/м³, ') : '';
        var capH = c.mixerFill.volumeM3 ? ('бункер ' + fmt(c.mixerFill.volumeM3, 1) + ' м³') : ('макс. ' + fmt(c.mixerFill.maxKg, 0) + ' кг');
        fillPrefix = 'Загрузка миксера ' + fmt(c.mixerFill.fillPct, 0) + ' % (' + densH + capH + ') — ' +
          (c.mixerFill.status === 'overload' ? 'вероятен перегруз вертикального шнека и «шапка» в верхней части. ' : 'высокое заполнение бункера. ');
      } else if (c.mixerFill && c.mixerFill.status === 'underload') {
        var densU = isNum(c.mixerFill.density) ? (fmt(c.mixerFill.density, 0) + ' кг/м³, ') : '';
        var capU = c.mixerFill.volumeM3 ? ('бункер ' + fmt(c.mixerFill.volumeM3, 1) + ' м³') : ('макс. ' + fmt(c.mixerFill.maxKg, 0) + ' кг');
        fillPrefix = 'Загрузка миксера всего ' + fmt(c.mixerFill.fillPct, 0) + ' % (' + densU + capU + ') — малый замес хуже удерживается на вертикальных шнеках. ';
      }
      h.unif = fillPrefix + 'Что проверить: время смешивания после последнего компонента (обычно 3–5 мин), не перегружен ли миксер, износ ножей и шнеков, ровно ли стоит миксер, порядок загрузки.';
    }
    if (c.kind === 'TMR' && isNum(c.drift) && Math.abs(c.drift) >= 3 && c.n >= P.nMin) {
      h.drift = 'Доля мелкой фракции ' + (c.drift > 0 ? 'растёт' : 'падает') + ' от начала раздачи к концу на ' + fmt(Math.abs(c.drift), 1) + ' п.п. — так бывает при перекосе миксера или загрузке не по центру.';
    }
    var f = c.fl || [], structParts = [];
    if (c.kind === 'Дроблёная солома') {
      if (f[0] > 0) structParts.push('На сите 19 мм длиннее нормы (> 25 %): слишком длинная резка — коровы будут сортировать солому в кормушке.');
      else if (f[0] < 0) structParts.push('На сите 19 мм меньше 5 % — солома мелко нарезана, проверяйте, хватает ли структурного волокна.');
      if (f[3] > 0) structParts.push('В поддоне больше 20 %: солома переизмельчена в труху и теряет эффект стимуляции жвачки.');
      if (f[1] < 0) structParts.push('На сите 8 мм меньше 30 % — проверьте остроту ножей и режим измельчения соломы.');
      if (f[2] > 0) structParts.push('На сите 4 мм больше 35 % — много мелкой фракции соломы.');
      else if (f[2] < 0) structParts.push('На сите 4 мм меньше 20 % — основная масса соломы осталась на верхних ситах.');
    } else if (c.kind === 'Кукурузный силос') {
      if (f[0] > 0) structParts.push('На сите 19 мм больше нормы (> 8 %): крупная резка комбайна — проверьте теоретическую длину резки (ТДР) и зазор ножей. Длинные частицы хуже трамбуются в траншее (выше риск согревания среза) и легче сортируются коровами в TMR.');
      else if (f[0] < 0) structParts.push('На сите 19 мм меньше 3 % — мало длинной фракции силоса; убедитесь, что рациону хватает структурного волокна за счёт сенажа или соломы.');
      if (f[1] < 0 || f[3] > 0) structParts.push('Силос переизмельчён (мало на сите 8 мм или > 10 % в поддоне) — проверьте ТДР на комбайне и не была ли масса пересушена при уборке; структурная ценность корма снижена.');
      if (f[2] > 0) structParts.push('На сите 4 мм больше 30 % — проверьте настройку корн-крекера (степень дробления зерна) и долю зерновой части в силосе.');
      else if (f[2] < 0) structParts.push('На сите 4 мм меньше 20 % — масса смещена в верхние фракции или мелкий поддон.');
    } else if (c.kind === 'Сенаж') {
      if (f[0] > 0) structParts.push('На сите 19 мм длиннее нормы (> 20 %): проверьте длину резки и заточку ножей подборщика/комбайна. Длинные стебли хуже трамбуются (риск воздушных карманов и согревания) и требуют доизмельчения в миксере.');
      else if (f[0] < 0) structParts.push('На сите 19 мм меньше 10 % — сенаж коротко нарезан, его вклад в стимуляцию жвачки снижен.');
      if (f[1] < 0 || f[3] > 0) structParts.push('Сенаж мельче нормы (мало на 8 мм или > 10 % в поддоне) — часто бывает при пересушивании валка и осыпании листа бобовых; теряется физически эффективная клетчатка.');
      if (f[2] > 0) structParts.push('На сите 4 мм больше нормы — повышена доля мелкой листовой и стеблевой крошки, проверьте влажность валка при подборе.');
      else if (f[2] < 0) structParts.push('На сите 4 мм меньше нормы — основная масса сенажа осталась на ситах 19 и 8 мм.');
    } else {
      if (f[0] > 0) structParts.push('Длинных частиц больше нормы — их легче отсортировать. Проверьте измельчение сена и соломы.');
      if (f[1] < 0 || f[3] > 0) structParts.push('Корм мельче нормы — меньше структурной клетчатки. Проверьте длину резки и не слишком ли долго идёт смешивание.');
      else if (f[0] < 0) structParts.push('Длинных частиц меньше нормы — возможен недостаток структурной клетчатки.');
      if (f[2] > 0) structParts.push('На сите 4 мм больше нормы — проверьте, нет ли избытка дроблёного зерна, гранул или коротко нарезанного силоса (зерно на сите 4 мм завышает оценку > 4 мм).');
      else if (f[2] < 0) structParts.push('На сите 4 мм меньше нормы — проверьте распределение средних фракций корма.');
    }
    if (structParts.length) h.struct = structParts.join(' ');
    if (c.sort && c.delta) {
      h.sort = c.delta[0] > P.sortThr
        ? 'В остатках больше длинных частиц, чем в свежем корме: коровы их оставляют. Помогают более мелкая резка грубых кормов, добавление воды или патоки, более частое подталкивание.'
        : /^Сортировка/.test(c.sort) ? 'Состав остатков заметно отличается от розданного корма — коровы выбирают часть рациона.' : '';
    }
    return h;
  }

  // ------------------------------------------------------------ промывка навоза
  var MARKS = [['grainWhole', 'целое зерно'], ['grainCracked', 'дроблёное зерно'], ['longFiber', 'длинное волокно'], ['mucin', 'слизь'], ['gas', 'пузырьки газа']];

  function manureNormsFor(stage, st) {
    var M = (st && st.m) || defaults().m;
    var topMax = isNum(M.topMax) ? M.topMax : 10;
    var topFreshMax = isNum(M.topFreshMax) ? M.topFreshMax : 20;
    var topDryMax = isNum(M.topDryMax) ? M.topDryMax : 15;
    var midMax = isNum(M.midMax) ? M.midMax : 20;
    var midDryMax = isNum(M.midDryMax) ? M.midDryMax : 25;
    var botMin = isNum(M.botMin) ? M.botMin : 50;
    if (stage === 'fresh') return [topFreshMax, midMax, botMin];
    if (stage === 'dry1' || stage === 'heif_9_12' || stage === 'heif_12') return [topDryMax, midDryMax, botMin];
    if (stage === 'dry2') return [topDryMax, midMax, botMin];
    return [topMax, midMax, botMin];
  }

  // Одна сборная проба группы: массы остатка на трёх ситах -> доли и оценка.
  function manureCalc(row, st) {
    var M = (st && st.m) || defaults().m, r = { valid: false, check: '' }, w = row.w || [];
    if (!row.date) r.check = 'Нет даты';
    else if (!row.group) r.check = 'Нет группы';
    else if (w.length !== 3 || !w.every(isNum)) r.check = 'Нужны все три массы (пустое сито — 0)';
    else if (w.some(function (x) { return x < 0; }) || w[0] + w[1] + w[2] <= 0) r.check = 'Сумма масс должна быть больше нуля';
    else if (isNum(row.starch) && (row.starch < 0 || row.starch > 100)) r.check = 'Крахмал должен быть от 0 до 100 %';
    else if (isNum(row.cows) && row.cows <= 0) r.check = 'Число коров должно быть больше нуля';
    if (r.check) return r;
    var hasExplicitType = Boolean(st && st.groupTypes && row.group && normalizeGroupType(st.groupTypes[row.group]));
    var stage = hasExplicitType ? groupTypeFor(row.group, st) : (normalizeGroupType(row.stage) || groupTypeFor(row.group, st));
    var mn = manureNormsFor(stage, st);
    r.valid = true;
    r.stage = stage;
    r.norms = mn;
    r.total = w[0] + w[1] + w[2];
    r.p = w.map(function (x) { return x / r.total * 100; });
    r.fl = [r.p[0] > mn[0] ? 1 : 0, r.p[1] > mn[1] ? 1 : 0, r.p[2] < mn[2] ? -1 : 0];
    var names = ['верхнее', 'среднее', 'нижнее'], out = [];
    r.fl.forEach(function (f, i) { if (f) out.push(names[i] + (f < 0 ? ' ↓' : ' ↑')); });
    r.verdict = out.length ? out.join(' ') : 'В норме';
    r.starchHigh = isNum(row.starch) && row.starch > M.starchMax;
    var mk = row.marks || {};
    r.marks = MARKS.filter(function (m) { return mk[m[0]]; }).map(function (m) { return m[1]; });
    r.check = 'ОК';
    return r;
  }

  // ------------------------------------------------------------ обход группы: жвачка + балльная оценка навоза (1–5)
  var MANURE_SCORES = [
    [1, 'Водянистый', 'лужа без формы, течёт'],
    [2, 'Жидкий', 'тонкий блин < 2,5 см, брызжет'],
    [3, 'Оптимум', 'лепёшка 3–4 см, кольца, ямка'],
    [4, 'Плотный', 'густая куча > 5 см, без колец'],
    [5, 'Твёрдый', 'сухие плотные комки («конский»)']
  ];

  function walkDefaultStage(group, st) {
    return groupTypeFor(group, st);
  }

  function walkNormsFor(stage, st) {
    var W = (st && st.w) || defaults().w;
    var rumTarget = W.rumTarget, rumMin = W.rumMin;
    if (stage === 'fresh') {
      rumTarget = isNum(W.rumFreshTarget) ? W.rumFreshTarget : 55;
      rumMin = isNum(W.rumFreshMin) ? W.rumFreshMin : 45;
    } else if (stage === 'heif_3_6') {
      rumTarget = isNum(W.rumHeif3Target) ? W.rumHeif3Target : 50;
      rumMin = isNum(W.rumHeif3Min) ? W.rumHeif3Min : 40;
    } else if (stage === 'heif_6_9') {
      rumTarget = isNum(W.rumHeif6Target) ? W.rumHeif6Target : 55;
      rumMin = isNum(W.rumHeif6Min) ? W.rumHeif6Min : 45;
    }
    var scoreMap = {
      fresh: [isNum(W.scoreFreshMin) ? W.scoreFreshMin : 2.2, isNum(W.scoreFreshMax) ? W.scoreFreshMax : 3.0],
      dry1: [W.scoreDryMin, W.scoreDryMax],
      dry2: [isNum(W.scoreDry2Min) ? W.scoreDry2Min : 2.8, isNum(W.scoreDry2Max) ? W.scoreDry2Max : 3.5],
      heif_3_6: [isNum(W.scoreHeif3Min) ? W.scoreHeif3Min : 2.5, isNum(W.scoreHeif3Max) ? W.scoreHeif3Max : 3.2],
      heif_6_9: [isNum(W.scoreHeif6Min) ? W.scoreHeif6Min : 2.8, isNum(W.scoreHeif6Max) ? W.scoreHeif6Max : 3.5],
      heif_9_12: [isNum(W.scoreHeif9Min) ? W.scoreHeif9Min : 3.0, isNum(W.scoreHeif9Max) ? W.scoreHeif9Max : 3.8],
      heif_12: [isNum(W.scoreHeif12Min) ? W.scoreHeif12Min : 3.0, isNum(W.scoreHeif12Max) ? W.scoreHeif12Max : 3.8]
    };
    var checkLooseMax = stage === 'lact' || stage === 'fresh' || stage === 'heif_3_6' || stage === 'heif_6_9';
    var looseMax = checkLooseMax
      ? (stage === 'fresh' ? (isNum(W.looseFreshMax) ? W.looseFreshMax : 35) : W.looseMax)
      : null;
    var bolus = stage === 'heif_3_6'
      ? [isNum(W.bolusHeif3Min) ? W.bolusHeif3Min : 45, isNum(W.bolusHeif3Max) ? W.bolusHeif3Max : 65, isNum(W.bolusHeif3Warn) ? W.bolusHeif3Warn : 40]
      : [W.bolusMin, W.bolusMax, W.bolusWarn];
    return {
      rumTarget: rumTarget,
      rumMin: rumMin,
      scoreNorm: scoreMap[stage] || [W.scoreMin, W.scoreMax],
      checkLooseMax: checkLooseMax,
      looseMax: looseMax,
      bolus: bolus
    };
  }

  function walkCalc(row, st) {
    var W = (st && st.w) || defaults().w;
    var r = { valid: false, check: '' };
    if (!row || !row.date) { r.check = 'Нет даты'; return r; }
    if (!row.group) { r.check = 'Нет группы'; return r; }
    if (isNum(row.afterFeedHours) && (row.afterFeedHours < 0 || row.afterFeedHours > 24)) {
      r.check = 'Часы после раздачи должны быть от 0 до 24'; return r;
    }
    if ((isNum(row.chewing) && row.chewing < 0) || (isNum(row.resting) && row.resting < 0)) {
      r.check = 'Число коров не может быть отрицательным'; return r;
    }
    if (isNum(row.chewsPerBolus) && (row.chewsPerBolus < 10 || row.chewsPerBolus > 150)) {
      r.check = 'Жеваний на ком должно быть от 10 до 150'; return r;
    }
    var sc = Array.isArray(row.scores) ? row.scores : [];
    for (var i = 0; i < sc.length; i++) {
      if (isNum(sc[i]) && sc[i] < 0) { r.check = 'Количество лепёшек не может быть отрицательным'; return r; }
    }

    var cChew = isNum(row.chewing) ? Math.round(row.chewing) : 0;
    var cRest = isNum(row.resting) ? Math.round(row.resting) : 0;
    var rumTotal = cChew + cRest;
    var hasRum = (isNum(row.chewing) || isNum(row.resting)) && rumTotal > 0;

    var cleanScores = [0, 1, 2, 3, 4].map(function (k) {
      return k < sc.length && isNum(sc[k]) ? Math.round(sc[k]) : 0;
    });
    var scoreTotal = cleanScores[0] + cleanScores[1] + cleanScores[2] + cleanScores[3] + cleanScores[4];
    var hasScore = scoreTotal > 0;

    if (!hasRum && !hasScore) {
      r.check = 'Посчитайте жвачку или оцените навоз (1–5 баллов)';
      return r;
    }

    var hasExplicitType = Boolean(st && st.groupTypes && row.group && normalizeGroupType(st.groupTypes[row.group]));
    var stage = hasExplicitType ? groupTypeFor(row.group, st) : (normalizeGroupType(row.stage) || groupTypeFor(row.group, st));
    var wNorm = walkNormsFor(stage, st);

    r.valid = true;
    r.check = 'ОК';
    r.chewing = cChew;
    r.resting = cRest;
    r.rumTotal = rumTotal;
    r.hasRum = hasRum;
    r.rumPct = null;
    r.rumTarget = wNorm.rumTarget;
    r.rumMin = wNorm.rumMin;
    r.rumFl = 0;
    r.rumVerdict = '—';
    r.rumLowSample = false;
    r.chewsPerBolus = isNum(row.chewsPerBolus) ? row.chewsPerBolus : null;
    r.bolusRange = [wNorm.bolus[0], wNorm.bolus[1]];
    r.bolusWarn = wNorm.bolus[2];
    r.looseMax = wNorm.looseMax;
    r.bolusFl = 0;

    if (hasRum) {
      r.rumPct = cChew / rumTotal * 100;
      r.rumFl = r.rumPct < wNorm.rumMin ? -2 : (r.rumPct < wNorm.rumTarget ? -1 : 0);
      r.rumVerdict = r.rumFl === 0 ? 'В норме' : (r.rumFl === -1 ? 'Ниже цели' : 'Низкая жвачка');
      r.rumLowSample = rumTotal < W.rumCowsMin;
    }
    if (r.chewsPerBolus !== null) {
      r.bolusFl = r.chewsPerBolus < wNorm.bolus[2] ? -2 : (r.chewsPerBolus < wNorm.bolus[0] ? -1 : (r.chewsPerBolus > wNorm.bolus[1] ? 1 : 0));
    }

    var scoreNorm = wNorm.scoreNorm;
    r.stage = stage;
    r.scoreNorm = scoreNorm;
    r.scores = cleanScores;
    r.scoreTotal = scoreTotal;
    r.hasScore = hasScore;
    r.scorePct = [0, 0, 0, 0, 0];
    r.scoreAvg = null;
    r.scoreSd = null;
    r.loosePct = null;
    r.optPct = null;
    r.firmPct = null;
    r.varied = false;
    r.scoreVerdict = '—';
    r.scoreLowSample = false;

    if (hasScore) {
      r.scorePct = cleanScores.map(function (x) { return x / scoreTotal * 100; });
      r.scoreAvg = (cleanScores[0] + 2 * cleanScores[1] + 3 * cleanScores[2] + 4 * cleanScores[3] + 5 * cleanScores[4]) / scoreTotal;
      if (scoreTotal >= 2) {
        var sq = 0;
        for (var j = 0; j < 5; j++) sq += cleanScores[j] * Math.pow((j + 1) - r.scoreAvg, 2);
        r.scoreSd = Math.sqrt(sq / (scoreTotal - 1));
      }
      r.loosePct = (cleanScores[0] + cleanScores[1]) / scoreTotal * 100;
      r.optPct = cleanScores[2] / scoreTotal * 100;
      r.firmPct = (cleanScores[3] + cleanScores[4]) / scoreTotal * 100;
      r.varied = r.loosePct >= W.spreadThr && r.firmPct >= W.spreadThr;
      var lo = scoreNorm[0], hi = scoreNorm[1];
      if (r.scorePct[0] >= 10 || r.scoreAvg < lo - 0.3) r.scoreVerdict = 'Жидкий навоз';
      else if (r.scorePct[4] >= 15 || r.scoreAvg > hi + 0.4) r.scoreVerdict = 'Плотный навоз';
      else if (r.varied) r.scoreVerdict = 'Разброс баллов';
      else if (r.scoreAvg < lo) r.scoreVerdict = 'Ниже нормы (жидковат)';
      else if (r.scoreAvg > hi) r.scoreVerdict = 'Выше нормы (густоват)';
      else if (wNorm.checkLooseMax && r.loosePct > wNorm.looseMax) r.scoreVerdict = 'Много жидких (1–2 б.)';
      else r.scoreVerdict = 'В норме';
      r.scoreLowSample = scoreTotal < W.scoreCowsMin;
    }

    var isBad = (hasRum && r.rumVerdict === 'Низкая жвачка') ||
      (hasScore && (r.scoreVerdict === 'Жидкий навоз' || r.scoreVerdict === 'Плотный навоз')) ||
      r.bolusFl === -2;
    var isWarn = (hasRum && r.rumVerdict !== 'В норме') ||
      (hasScore && r.scoreVerdict !== 'В норме') ||
      r.bolusFl === -1 || r.bolusFl === 1;
    r.level = isBad ? 'bad' : (isWarn ? 'warn' : 'good');
    return r;
  }

  function walkSummaryText(row, c, st) {
    var L = [];
    L.push('Обход группы · ' + ruDate(row.date) + ' · ' + (row.group || '') +
      (isNum(row.afterFeedHours) ? ' · через ' + fmt(row.afterFeedHours, 1) + ' ч после раздачи' : ''));
    if (c.hasRum) {
      var rumLine = '• Жвачка: ' + fmt(c.rumPct, 1) + ' % (' + c.chewing + ' из ' + c.rumTotal + ' леж. коров) — ' + c.rumVerdict;
      if (isNum(c.chewsPerBolus)) rumLine += '; жеваний/ком: ' + fmt(c.chewsPerBolus, 0);
      L.push(rumLine);
    } else if (isNum(c.chewsPerBolus)) {
      L.push('• Жеваний на ком: ' + fmt(c.chewsPerBolus, 0));
    }
    if (c.hasScore) {
      var br = [0, 1, 2, 3, 4].map(function (i) { return (i + 1) + 'б — ' + c.scores[i]; }).join(', ');
      L.push('• Навоз (1–5): ср. балл ' + fmt(c.scoreAvg, 2) + ' (оценено ' + c.scoreTotal + ' лепёшек: ' + br +
        '; 1–2 б. ' + fmt(c.loosePct, 0) + ' %, 4–5 б. ' + fmt(c.firmPct, 0) + ' %) — ' + c.scoreVerdict);
    }
    if (row.comment) L.push(row.comment);
    return L.join('\n');
  }

  /*
   * Общая картина по группе: корм на столе -> остатки -> потребление -> обход группы -> навоз.
   * data = { sessions: [замесы], intakes: [строки потребления], walks: [обходы], manures: [промывки] } — по всем группам.
   * Возвращает плитки цепочки, список выводов и сравнение двух последних промывок.
   * Выводы — сопоставление фактов, а не диагноз: в тексте они названы возможными причинами.
   */
  function groupInsights(group, data, st) {
    var P = st.p, M = st.m, W = (st && st.w) || defaults().w, items = [];
    var add = function (level, title, text, basis) { items.push({ level: level, title: title, text: text, basis: basis || '' }); };
    var rawFeeds = (data.sessions || []).filter(function (s) { return s.group === group && (s.kind || 'TMR') === 'TMR' && s.date; })
      .map(function (s) { return { s: s, c: sessionCalc(s, st) }; }).filter(function (x) { return x.c.n; })
      .sort(function (a, b) {
        return a.s.date.localeCompare(b.s.date) ||
          ((a.s.loadNo || 1) - (b.s.loadNo || 1)) ||
          String(a.s.createdAt || '').localeCompare(String(b.s.createdAt || ''));
      });
    var feedsByDate = {}, feedDates = [];
    rawFeeds.forEach(function (x) {
      if (!feedsByDate[x.s.date]) { feedsByDate[x.s.date] = []; feedDates.push(x.s.date); }
      feedsByDate[x.s.date].push(x);
    });
    var feeds = feedDates.map(function (d) { return dayFeedSummary(feedsByDate[d], st); }).filter(Boolean);
    var intakes = intakeAll((data.intakes || []).filter(function (r) { return r.group === group && r.date; }), st)
      .sort(function (a, b) { return a.row.date.localeCompare(b.row.date); });
    var walks = (data.walks || []).filter(function (r) { return r.group === group && r.date; })
      .map(function (r) { return { row: r, c: walkCalc(r, st) }; }).filter(function (x) { return x.c.valid; })
      .sort(function (a, b) { return a.row.date.localeCompare(b.row.date) || String(a.row.createdAt || '').localeCompare(String(b.row.createdAt || '')); });
    var mans = (data.manures || []).filter(function (r) { return r.group === group && r.date; })
      .map(function (r) { return { row: r, c: manureCalc(r, st) }; }).filter(function (x) { return x.c.valid; })
      .sort(function (a, b) { return a.row.date.localeCompare(b.row.date); });

    // корм и потребление, относящиеся к промывке/обходу: за lagDays дней до события
    var feedFor = function (date, maxDays) {
      var d = dayNum(date), bestPrev = null, bestSame = null, lim = isNum(maxDays) ? maxDays : M.lagDays;
      feeds.forEach(function (f) {
        var k = d - dayNum(f.s.date);
        if (k >= 1 && k <= lim) bestPrev = f;
        else if (k === 0) bestSame = f;
      });
      return isNum(maxDays) ? (bestSame || bestPrev) : (bestPrev || bestSame);
    };
    var intakeFor = function (date, maxDays) {
      var d = dayNum(date), lim = isNum(maxDays) ? maxDays : M.lagDays;
      var rows = intakes.filter(function (c) { var k = d - dayNum(c.row.date); return k >= 0 && k <= lim && isNum(c.dmi); });
      if (!rows.length) return null;
      var last = rows[rows.length - 1];
      return {
        n: rows.length,
        dmi: mean(rows.map(function (c) { return c.dmi; })),
        refpct: mean(rows.map(function (c) { return c.refpct; })),
        dev: last.dev,
        prevDev: last.prevDev,
        effDev: isNum(last.effDev) ? last.effDev : last.dev,
        date: last.row.date,
        estimated: Boolean(last.row.headsSource === 'current' || last.row.fedEstimated)
      };
    };
    var lastFeed = feeds.length ? feeds[feeds.length - 1] : null;
    var lastIntake = null;
    for (var i = intakes.length - 1; i >= 0 && !lastIntake; i--) if (isNum(intakes[i].dmi)) lastIntake = intakes[i];
    var withRefs = null;
    for (var j = feeds.length - 1; j >= 0 && !withRefs; j--) if (feeds[j].c.sort) withRefs = feeds[j];
    var lastW = walks.length ? walks[walks.length - 1] : null;
    var lastM = mans.length ? mans[mans.length - 1] : null, prevM = mans.length > 1 ? mans[mans.length - 2] : null;
    var chain = { feed: lastFeed, refs: withRefs, intake: lastIntake, walk: lastW, manure: lastM };

    var wLag = isNum(W.lagDays) ? W.lagDays : 3;
    var I = lastM ? intakeFor(lastM.row.date) : null;
    var IW = lastW ? intakeFor(lastW.row.date, wLag) : null;
    var FW = lastW ? feedFor(lastW.row.date, wLag) : lastFeed;
    var F = lastM ? feedFor(lastM.row.date) : (lastW ? FW : lastFeed);
    var fTag = F ? 'просев ' + ruDate(F.s.date) : '', mTag = lastM ? 'промывка ' + ruDate(lastM.row.date) : '';
    var sortLong = F && F.c.delta && F.c.delta[0] > P.sortThr;
    var structMentioned = false, sortMentioned = false;

    if (!lastM && !lastW) add('info', 'Промывок навоза по группе ещё нет', 'Внесите промывку или проведите обход группы (жвачка и балл навоза 1–5) — приложение сопоставит реакцию коров с кормом и потреблением.');
    else if (lastM && !F) add('warn', 'Промывку не с чем сопоставить', 'За ' + M.lagDays + ' дн. до промывки нет просева корма по этой группе. Просейте корм за день до следующей промывки — тогда будет видно, что в навозе идёт от структуры рациона.', mTag);

    var FMix = F || FW;
    if (FMix && FMix.c.unif === 'Неоднородно') {
      var mixTag = 'просев ' + ruDate(FMix.s.date) + (FMix.c.failedLoadNo && FMix.count > 1 ? ' (замес ' + FMix.c.failedLoadNo + ')' : '');
      add('bad', 'Сначала смешивание', 'Замес неоднороден: разные коровы получают разный корм, поэтому навоз по группе получается пёстрым и по нему трудно судить о рационе. Начните с миксера: время смешивания, загрузка, ножи.',
        mixTag + ': CV ' + fmt(FMix.c.worst, 1) + ' % при допустимых ' + fmt(P.cvLimit, 1) + ' %');
    }

    // Обход группы: жвачка и балльная оценка навоза (1–5)
    if (lastW) {
      var wc = lastW.c, wr = lastW.row, wTag = 'обход ' + ruDate(wr.date);
      var fwTag = FW ? 'просев ' + ruDate(FW.s.date) : '';
      var fwPefMin = (FW && FW.c.pefRange) ? FW.c.pefRange[0] : P.pefMin;
      var fwPeMin = (FW && FW.c.peNdfRange) ? FW.c.peNdfRange[0] : P.peMin;
      var fwShort = FW && (FW.c.pef < fwPefMin || (FW.c.pendf !== null && FW.c.pendf < fwPeMin));
      var fwSort = FW && FW.c.sort && /^Сортировка/.test(FW.c.sort);
      var fwOk = FW && FW.c.struct === 'В норме' && !fwSort;
      var lowRum = wc.hasRum && wc.rumFl === -2;
      var lowBolus = wc.bolusFl === -2;
      var looseMan = wc.hasScore && (wc.scoreVerdict === 'Жидкий навоз' || wc.scoreVerdict === 'Много жидких (1–2 б.)' || (isNum(wc.looseMax) && wc.loosePct > wc.looseMax));

      if ((lowRum || lowBolus) && looseMan) {
        var rBasis = [];
        if (wc.hasRum) rBasis.push('жвачка ' + fmt(wc.rumPct, 1) + ' % (< ' + fmt(wc.rumMin || W.rumMin, 0) + ' %)');
        if (lowBolus) rBasis.push('жеваний/ком ' + fmt(wc.chewsPerBolus, 0) + ' (< ' + fmt(wc.bolusWarn || W.bolusWarn, 0) + ')');
        rBasis.push('навоз ср. ' + fmt(wc.scoreAvg, 2) + ', 1–2 б. ' + fmt(wc.loosePct, 0) + ' %');
        if (FW) rBasis.push(fwTag + ': > 4 мм ' + fmt(FW.c.pef, 1) + ' %' + (FW.c.pendf !== null ? ', peNDF ' + fmt(FW.c.pendf, 1) + ' % СВ' : ''));
        add('bad', 'Риск ацидоза (СХКР): слабая жвачка и жидкий навоз',
          'Одновременное снижение жвачки и разжижение навоза — прямой сигнал нехватки буфера и перегрузки рубца ферментируемым кормом.' +
          (fwShort ? ' Просев корма это подтверждает: структура мельче нормы.' : (fwSort ? ' Коровы сортируют рацион и выбирают мелкие концентраты.' : ' Проверьте сортировку у кормового стола, влажность силоса и уровень быстрого крахмала.')) +
          (wc.varied ? ' При этом в секции сильный разброс баллов (есть и жидкие 1–2 б., и плотные 4–5 б.) — вероятна сортировка рациона или неоднородный замес.' : ''),
          wTag + ': ' + rBasis.join('; '));
      } else {
        if (wc.hasRum && (wc.rumFl < 0 || wc.bolusFl < 0)) {
          var rLvl = (wc.rumFl === -2 || wc.bolusFl === -2) ? 'bad' : 'warn';
          var rB = [];
          var bRng = wc.bolusRange || [W.bolusMin, W.bolusMax];
          if (wc.hasRum) rB.push('жвачка ' + fmt(wc.rumPct, 1) + ' % (' + wc.chewing + ' из ' + wc.rumTotal + ' гол., цель ≥ ' + fmt(wc.rumTarget || W.rumTarget, 0) + ' %)');
          if (wc.bolusFl < 0) rB.push('жеваний/ком ' + fmt(wc.chewsPerBolus, 0) + ' (цель ' + fmt(bRng[0], 0) + '–' + fmt(bRng[1], 0) + ')');
          if (FW) rB.push(fwTag + ': > 4 мм ' + fmt(FW.c.pef, 1) + ' %');
          var rWhy = fwShort
            ? 'Корм мелкий — рубцу не хватает длинного волокна для стимуляции жвачки.'
            : (fwOk
              ? 'Структура корма на столе в норме, но жвачка ниже цели — возможны сортировка в сторону мелочи, тепловой стресс или дискомфорт в стойлах.'
              : 'Возможные причины: нехватка эффективной клетчатки, сортировка корма, скученность или тепловой стресс.');
          add(rLvl, wc.rumFl === -2 || wc.bolusFl === -2 ? 'Низкая жвачка в секции' : 'Жвачка ниже целевой', rWhy, wTag + ': ' + rB.join('; '));
        }
        if (wc.hasScore && wc.varied) {
          var vB = '1–2 б. ' + fmt(wc.loosePct, 0) + ' %, 4–5 б. ' + fmt(wc.firmPct, 0) + ' % (ср. ' + fmt(wc.scoreAvg, 2) + ')';
          if (FW && isNum(FW.c.worst)) vB += '; ' + fwTag + ': CV ' + fmt(FW.c.worst, 1) + ' %';
          add('warn', 'Разброс консистенции навоза в группе',
            'В одной секции одновременно лежат жидкие (1–2 б.) и плотные (4–5 б.) кучи — признак того, что коровы едят разный по составу корм (сортировка у кормового стола или неоднородное смешивание в миксере).',
            wTag + ': ' + vB);
        } else if (wc.hasScore && wc.scoreVerdict !== 'В норме') {
          var sLvl = (wc.scoreVerdict === 'Жидкий навоз' || wc.scoreVerdict === 'Плотный навоз') ? 'bad' : 'warn';
          var isFirm = wc.scoreVerdict === 'Плотный навоз' || wc.scoreVerdict === 'Выше нормы (густоват)';
          var sText = isFirm
            ? 'Навоз плотнее ориентира — проверьте достаточность и чистоту поилок, баланс расщепляемого протеина в рубце и долю соломы/грубого корма.'
            : 'Навоз жидковат — проверьте избыток быстрого крахмала и расщепляемого протеина, влажный силос или сортировку мелкой фракции.';
          add(sLvl, wc.scoreVerdict + ' (балл ' + fmt(wc.scoreAvg, 2) + ')', sText,
            wTag + ': ср. ' + fmt(wc.scoreAvg, 2) + ' при норме ' + fmt(wc.scoreNorm[0], 1) + '–' + fmt(wc.scoreNorm[1], 1) +
            ' (1–2 б. ' + fmt(wc.loosePct, 0) + ' %, 4–5 б. ' + fmt(wc.firmPct, 0) + ' %)');
        }
      }
    }

    if (lastM) {
      var mc = lastM.c, mr = lastM.row;
      var mTop = mc.norms ? mc.norms[0] : M.topMax;
      var mMid = mc.norms ? mc.norms[1] : M.midMax;
      var mBot = mc.norms ? mc.norms[2] : M.botMin;
      var fPefLo = (F && F.c.pefRange) ? F.c.pefRange[0] : P.pefMin;
      var fPeLo = (F && F.c.peNdfRange) ? F.c.peNdfRange[0] : P.peMin;
      if (mc.fl[0]) {
        var base = mTag + ': на верхнем сите ' + fmt(mc.p[0], 1) + ' % при норме до ' + fmt(mTop, 1) + ' %' +
          (mc.fl[1] ? '; на среднем сите ' + fmt(mc.p[1], 1) + ' % (норма ≤ ' + fmt(mMid, 1) + ' %)' : '');
        if (sortLong) {
          sortMentioned = true;
          add('bad', 'Длинное остаётся на столе и выходит в навозе', 'В остатках длинных частиц больше, чем в розданном корме, а в навозе много крупного остатка. Возможная причина: коровы выбирают мелкое, съеденный рацион беднее структурой, чем розданный, и жвачка хуже перетирает корм.',
            base + '; ' + fTag + ': в остатках 19 мм +' + fmt(F.c.delta[0], 1) + ' п.п.');
        } else if (F && (F.c.pef < fPefLo || (F.c.pendf !== null && F.c.pendf < fPeLo))) {
          structMentioned = true;
          add('bad', 'Корму не хватает структуры', 'Корм мелкий, а в навозе много крупного остатка. Возможная причина: мало физически эффективной клетчатки, корм быстро проходит через рубец и не успевает перевариться.',
            base + '; ' + fTag + ': крупнее 4 мм ' + fmt(F.c.pef, 1) + ' % при цели от ' + fmt(fPefLo, 1) + ' %' + (F.c.pendf !== null ? ', peNDF ' + fmt(F.c.pendf, 1) + ' % СВ' : ''));
        } else if (F && F.c.struct === 'В норме' && !(F.c.sort && /^Сортировка/.test(F.c.sort))) {
          structMentioned = true;
          add('warn', 'Причина не в резке', 'Структура корма в норме и сортировки не видно, но крупного остатка в навозе много. Возможные причины: плохо переваримая клетчатка объёмистых кормов, нехватка азота для рубца, скученность или тепловой стресс. Это вопрос к рациону, а не к миксеру.',
            base + '; ' + fTag + ': структура в норме');
        } else {
          add('warn', 'Крупного остатка в навозе больше нормы', 'Часть корма выходит плохо переваренной. Сопоставьте со структурой корма и остатками на столе.', base);
        }
      } else if (mc.fl[1]) {
        add('warn', 'Много остатка на среднем сите', 'Клетчатка переваривается не полностью. Возможная причина: рубец закисляется быстрее, чем успевают работать бактерии, расщепляющие клетчатку.',
          mTag + ': на среднем сите ' + fmt(mc.p[1], 1) + ' % при норме до ' + fmt(mMid, 1) + ' %');
      } else if (mc.fl[2]) {
        add('warn', 'Мало остатка на нижнем сите', 'На нижнем сите меньше нормы — клетчатка переваривается не полностью. Сопоставьте со структурой корма и сортировкой.',
          mTag + ': на нижнем сите ' + fmt(mc.p[2], 1) + ' % при норме от ' + fmt(mBot, 1) + ' %');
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
        (F && (F.c.fl[3] > 0 || F.c.pef < fPefLo || sortLong) ? ' С кормом это согласуется: ' + (sortLong ? 'коровы сортируют корм.' : 'в нём много мелкой фракции.') : ''),
        mTag + ': ' + [mk.mucin ? 'слизь' : '', mk.gas ? 'пузырьки газа' : ''].filter(Boolean).join(', '));
      if (mk.longFiber && !mc.fl[0]) add('info', 'В навозе заметно длинное волокно', 'Доля крупного остатка в норме, но длинные частицы видны. Понаблюдайте в следующих промывках: рост доли на верхнем сите покажет, что жвачки не хватает.', mTag);
    }

    if (lastW && lastM && Math.abs(dayNum(lastM.row.date) - dayNum(lastW.row.date)) <= 4) {
      if (lastM.c.verdict === 'В норме' && lastW.c.varied) {
        add('warn', 'Сборная промывка скрыла разброс в секции',
          'В общей пробе из ведра фракции усреднились до нормы, однако при обходе секции видны одновременно жидкие (1–2 б.) и плотные (4–5 б.) кучи — часть коров получает разный корм.',
          mTag + ' (в норме), обход ' + ruDate(lastW.row.date) + ' (1–2 б. ' + fmt(lastW.c.loosePct, 0) + ' %, 4–5 б. ' + fmt(lastW.c.firmPct, 0) + ' %)');
      }
    }

    // Интеграция с «СВ кормов»: готовый TMR группы и нескорректированные основные корма
    var dmList = Array.isArray(data.dms) ? data.dms : [];
    if (dmList.length) {
      var datesAll = [];
      if (lastM) datesAll.push(lastM.row.date);
      if (lastW) datesAll.push(lastW.row.date);
      if (lastFeed) datesAll.push(lastFeed.s.date);
      if (lastIntake) datesAll.push(lastIntake.row.date);
      if (!datesAll.length) dmList.forEach(function (d) { if (d && d.date) datesAll.push(d.date); });
      datesAll.sort();
      var anchorDate = datesAll.length ? datesAll[datesAll.length - 1] : '';
      var anchorDay = anchorDate ? dayNum(anchorDate) : NaN;
      var tmrDmBest = null;
      dmList.forEach(function (d) {
        if (!d || d.crop !== 'Готовый TMR' || !d.date) return;
        var dg = d.group || '';
        if (!dg && d.feed) {
          var mt = String(d.feed).match(/^TMR\s*[·—-]\s*(.+)$/i);
          if (mt) dg = mt[1].trim();
        }
        if (dg !== group) return;
        var dc = dmCalc(d, st);
        if (!dc.valid) return;
        if (isNum(anchorDay)) {
          var diff = anchorDay - dayNum(d.date);
          if (diff < 0 || diff > 7) return;
        }
        if (!tmrDmBest || d.date > tmrDmBest.date) tmrDmBest = { date: d.date, dm: dc.dm };
      });
      if (tmrDmBest) {
        var tmrFeedsCfg = (st && st.feeds) || [];
        var tmrCfg = null;
        for (var fi = 0; fi < tmrFeedsCfg.length; fi++) {
          var fc = tmrFeedsCfg[fi];
          if (fc && fc.crop === 'Готовый TMR' && (fc.group === group || fc.name === ('TMR · ' + group))) { tmrCfg = fc; break; }
        }
        var tmrNorm = dmNormFor('Готовый TMR', '', tmrCfg, group, st);
        if (isNum(tmrNorm.hi) && tmrDmBest.dm > tmrNorm.hi) {
          add('warn', 'Сухой TMR усиливает риск сортировки',
            'СВ готового TMR выше ориентира (' + fmt(tmrNorm.lo, 0) + '–' + fmt(tmrNorm.hi, 0) + ' %): сухой корм легче перебирают на столе, оставляя длинные частицы.',
            'СВ TMR ' + ruDate(tmrDmBest.date) + ': ' + fmt(tmrDmBest.dm, 1) + ' %');
        } else if (isNum(tmrNorm.lo) && tmrDmBest.dm < tmrNorm.lo) {
          add('warn', 'Влажный TMR (< ' + fmt(tmrNorm.lo, 0) + ' % СВ)',
            'СВ готового TMR ниже ' + fmt(tmrNorm.lo, 0) + ' %: повышенная влажность может ограничивать потребление СВ, вызывать вторичную ферментацию на столе и склеивать частицы при просеве.',
            'СВ TMR ' + ruDate(tmrDmBest.date) + ': ' + fmt(tmrDmBest.dm, 1) + ' %');
        }
      }
      if (anchorDate) {
        var brd = dmBoard(dmList, st, anchorDate).filter(function (x) {
          return x.crop !== 'Готовый TMR' && x.needsAdj && x.daysAgo !== null && x.daysAgo >= 0 && x.daysAgo <= 7;
        });
        if (brd.length) {
          add('warn', 'Не скорректировано СВ основных кормов в миксере',
            'Поменялась влажность ямы без отметки об обновлении СВ в рационе (Kepler): без актуализации СВ сдвигается реальное соотношение грубых кормов и концентратов в сухом веществе рациона.',
            brd.map(function (x) { return x.name + ' (' + signed(x.last.calc.delta, 1) + ' п.п.)'; }).join(', '));
        }
      }
    }

    if (F) {
      if (F.c.struct !== 'В норме' && !structMentioned) {
        add('warn', 'Структура корма вне нормы', 'Распределение частиц свежего корма выходит за выбранные нормы (' + F.c.struct + '). Проверьте длину резки и время смешивания.', fTag + ': ' + F.c.struct);
      }
      if (F.c.sort && /^Сортировка/.test(F.c.sort) && !sortMentioned) {
        add('warn', 'Коровы сортируют корм', 'Состав остатков заметно отличается от розданного корма — коровы выбирают часть рациона.', fTag + ': ' + F.c.sort);
      }
    }
    var ICheck = I || IW;
    if (ICheck && isNum(ICheck.effDev) && ICheck.effDev < -5) {
      add('warn', 'Потребление упало', 'Сухого вещества на голову съедено меньше обычного. Сопоставьте с изменениями в корме и с реакцией коров за те же дни.' +
        (ICheck.estimated ? ' Внимание: часть исходных цифр за этот день оценочная (текущее поголовье или загрузка миксера вместо выгрузки) — проверьте фактические данные.' : ''),
        'потребление ' + ruDate(ICheck.date) + ': ' + fmt(ICheck.effDev, 1) + ' % к предыдущим 7 дням' + (ICheck.estimated ? ' (оценочно)' : ''));
    }

    var okFeed = lastM ? F : (lastW ? FW : F);
    if ((lastM || lastW) && !items.some(function (x) { return x.level === 'bad' || x.level === 'warn'; })) {
      if (okFeed) {
        var okTitle = (lastM && lastW)
          ? (I ? 'Корм, потребление, жвачка и навоз согласованы' : 'Корм, жвачка и навоз согласованы')
          : (lastM
            ? (I ? 'Корм, потребление и навоз согласованы' : 'Корм и навоз согласованы')
            : 'Корм и обход группы согласованы');
        var okPart = lastM && lastW
          ? 'остаток на ситах при промывке и показатели обхода (жвачка, балл навоза)'
          : (lastM ? 'остаток на ситах при промывке' : 'показатели обхода (жвачка и балл навоза)');
        var okText = okFeed.c.unif === 'Однородно'
          ? 'Структура корма, однородность и ' + okPart + ' в пределах норм.'
          : (okFeed.c.unif === 'Допустимо'
            ? 'Структура корма и ' + okPart + ' в пределах норм; однородность замеса допустимая.'
            : 'Структура корма и ' + okPart + ' в пределах норм (для оценки однородности нужно не менее ' + P.nMin + ' проб).');
        var basisParts = ['просев ' + ruDate(okFeed.s.date)];
        if (lastW) basisParts.push('обход ' + ruDate(lastW.row.date));
        if (lastM) basisParts.push(mTag);
        add('good', okTitle, okText, basisParts.join(', '));
      } else if (lastW) {
        add('good', 'Обход группы в норме',
          'Жвачка и консистенция навоза в пределах ориентиров. Свежего просева корма за последние ' + wLag + ' дн. нет — просейте TMR, чтобы сопоставить со столом.',
          'обход ' + ruDate(lastW.row.date));
      }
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
  // Нормы СВ (%) по Penn State Extension:
  // «From Harvest to Feed: Understanding Silage Management», табл. 4 (пересчёт из рекомендуемой влажности: 100 - влажн.),
  // для рулонов в плёнке — Penn State «Making Quality Baleage» (40–55 % СВ), для соломы — NASEM (84–92 % СВ),
  // а для готового TMR — Penn State Extension (45–55 % СВ) и профили молодняка.
  var DM_NORMS_PSU = {
    'Кукурузный силос':          { bunker: [30, 35], bag: [30, 40], balage: [30, 40] },
    'Сенаж (люцерна / бобовые)': { bunker: [30, 35], bag: [30, 40], balage: [40, 55] },
    'Сенаж (злаки / травы)':     { bunker: [30, 35], bag: [30, 40], balage: [40, 55] },
    'Зерносенаж (однолетние)':   { bunker: [30, 40], bag: [30, 40], balage: [40, 55] },
    'Дроблёная солома':         { bunker: [84, 92], bag: [84, 92], balage: [84, 92] },
    'Готовый TMR':               { bunker: [45, 55], bag: [45, 55], balage: [45, 55] },
    'Другой корм':               { bunker: [null, null], bag: [null, null], balage: [null, null] }
  };
  var TMR_DM_NORMS = {
    fresh:     [45, 55],
    lact:      [45, 55],
    dry1:      [45, 55],
    dry2:      [45, 55],
    heif_3_6:  [50, 85],
    heif_6_9:  [45, 65],
    heif_9_12: [45, 55],
    heif_12:   [45, 55]
  };
  function tmrDmNormFor(stage) {
    return (TMR_DM_NORMS[stage] || [45, 55]).slice();
  }

  function dmStoragesForCrop(crop) {
    if (crop === 'Готовый TMR' || crop === 'Дроблёная солома') return [];
    if (crop === 'Кукурузный силос') return DM_STORAGES.slice(0, 2);
    return DM_STORAGES;
  }

  function dmNormFor(crop, storage, feedCfg, group, st) {
    if (feedCfg && (isNum(feedCfg.minDm) || isNum(feedCfg.maxDm))) {
      return {
        lo: isNum(feedCfg.minDm) ? feedCfg.minDm : null,
        hi: isNum(feedCfg.maxDm) ? feedCfg.maxDm : null,
        custom: true,
        source: 'свои границы хозяйства'
      };
    }
    if (crop === 'Готовый TMR') {
      var grp = group || (feedCfg && feedCfg.group) || '';
      var gt = grp ? groupTypeFor(grp, st) : 'lact';
      var tPair = tmrDmNormFor(gt);
      var tSrc = (gt === 'heif_3_6' || gt === 'heif_6_9')
        ? ('Профильный ориентир TMR (' + GROUP_TYPE_LABEL[gt] + ')')
        : 'Penn State Extension (TMR)';
      return { lo: tPair[0], hi: tPair[1], custom: false, source: tSrc };
    }
    var byCrop = DM_NORMS_PSU[crop] || DM_NORMS_PSU['Другой корм'];
    var stKey = storage && byCrop[storage] ? storage : 'bunker';
    var pair = byCrop[stKey] || [null, null];
    var src = crop === 'Дроблёная солома'
      ? 'NASEM / Cornell (сухая солома 84–92 % СВ)'
      : (pair[0] !== null ? 'Penn State Extension (From Harvest to Feed, табл. 4 / Baleage)' : '');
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
    var grp = row.group || (feedCfg && feedCfg.group) || '';
    if (!grp && crop === 'Готовый TMR' && row.feed) {
      var mt = String(row.feed).match(/^TMR\s*[·—-]\s*(.+)$/i);
      if (mt) grp = mt[1].trim();
    }
    var r = { valid: false, check: '', method: method, crop: crop, storage: storage, group: grp, reps: [] };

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
    var targetDmKg = (isNum(row.targetDmKg) && row.targetDmKg > 0) ? row.targetDmKg
      : (feedCfg && isNum(feedCfg.targetDmKg) && feedCfg.targetDmKg > 0 ? feedCfg.targetDmKg
        : (rationDm !== null && isNum(row.batchKg) && row.batchKg > 0 ? row.batchKg * rationDm / 100 : null));
    r.targetDmKg = targetDmKg;
    if (rationDm !== null) {
      r.delta = dmVal - rationDm;
      r.factor = rationDm / dmVal;
      r.pctChange = (r.factor - 1) * 100;
      r.needsAdj = Math.abs(r.delta) > D.adjThr;
      r.opStatus = r.needsAdj ? (row.applied ? 'Скорректировано' : 'Нужна корректировка') : 'В допуске';
      if (isNum(row.batchKg) && row.batchKg > 0) {
        r.baseBatchKg = row.batchKg;
        r.newBatchKg = row.batchKg * r.factor;
        r.diffBatchKg = r.newBatchKg - row.batchKg;
      } else if (targetDmKg !== null) {
        r.baseBatchKg = targetDmKg / (rationDm / 100);
        r.newBatchKg = targetDmKg / (dmVal / 100);
        r.diffBatchKg = r.newBatchKg - r.baseBatchKg;
      } else {
        r.baseBatchKg = null;
        r.newBatchKg = null;
        r.diffBatchKg = null;
      }
    } else {
      r.delta = null;
      r.factor = null;
      r.pctChange = null;
      r.needsAdj = false;
      r.opStatus = 'СВ рациона не задано';
      r.baseBatchKg = null;
      r.newBatchKg = null;
      r.diffBatchKg = null;
    }

    var norm = dmNormFor(crop, storage, feedCfg, grp, st);
    r.norm = norm;
    r.normFl = (isNum(norm.lo) && dmVal < norm.lo) ? -1 : ((isNum(norm.hi) && dmVal > norm.hi) ? 1 : 0);
    if (!isNum(norm.lo) && !isNum(norm.hi)) r.normStatus = '—';
    else if (r.normFl === 0) r.normStatus = 'В норме';
    else if (r.normFl < 0) r.normStatus = 'Ниже нормы (влажный)';
    else r.normStatus = 'Выше нормы (сухой)';

    r.riskHint = '';
    if (r.normFl !== 0) {
      var loTxt = isNum(norm.lo) ? fmt(norm.lo, 0) + ' %' : 'нижней границы';
      var hiTxt = isNum(norm.hi) ? fmt(norm.hi, 0) + ' %' : 'верхней границы';
      if (crop === 'Готовый TMR') {
        r.riskHint = r.normFl < 0
          ? 'СВ готового TMR ниже ' + loTxt + ' — влажная смесь, выше риск вторичной ферментации и неточного разделения на ситах.'
          : 'СВ готового TMR выше ' + hiTxt + ' — сухая смесь, повышается риск сортировки длинной клетчатки у кормового стола.';
      } else if (crop === 'Дроблёная солома') {
        r.riskHint = r.normFl < 0
          ? 'СВ соломы ниже ' + loTxt + ' — повышенная влажность, выше риск плесени и самосогревания при хранении.'
          : 'СВ соломы выше ' + hiTxt + ' — очень сухая и ломкая солома, легко переизмельчается в труху при дроблении.';
      } else {
        r.riskHint = r.normFl < 0
          ? 'Ниже ориентира (' + loTxt + ') — повышенная влажность: выше риск вытекания сока, потерь питательных веществ и клостридиального (маслянокислого) брожения.'
          : 'Выше ориентира (' + hiTxt + ') — слишком сухой корм для этого вида хранения: хуже трамбовка, выше риск согревания на срезе, плесени и потерь СВ.';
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
        harvestYear: (crop !== 'Готовый TMR' && cfg && isNum(cfg.harvestYear)) ? Math.round(cfg.harvestYear) : null,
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
        line += ' (в рационе ' + fmt(c.rationDm, 1) + ' %, ' + signed(c.delta, 1) + ' п.п. — ' + c.opStatus.toLowerCase() + ')';
      }
      if (c.normFl !== 0 && c.norm && (isNum(c.norm.lo) || isNum(c.norm.hi))) {
        line += ' [Penn State: ' + fmt(c.norm.lo, 0) + '–' + fmt(c.norm.hi, 0) + ' %]';
      }
      if (c.tags.length) line += ' · ' + c.tags.join(', ');
      L.push(line);
    });
    L.push('Порог обновления СВ в Kepler: ±' + fmt(D.adjThr, 1) + ' п.п.');
    return L.join('\n');
  }

  return {
    MARKS: MARKS, manureNormsFor: manureNormsFor, manureCalc: manureCalc, groupInsights: groupInsights,
    GROUP_TYPES: GROUP_TYPES, GROUP_TYPE_LABEL: GROUP_TYPE_LABEL,
    GROUP_TMR_NORMS: GROUP_TMR_NORMS, HEIFER_TMR_NORMS: HEIFER_TMR_NORMS, tmrProfileFor: tmrProfileFor,
    isHeiferGroupType: isHeiferGroupType, groupTypeFor: groupTypeFor, intakeRefNormFor: intakeRefNormFor, walkNormsFor: walkNormsFor,
    isKeplerWarehouseName: isKeplerWarehouseName, matchKeplerGroupToLocal: matchKeplerGroupToLocal,
    aggregateKeplerItemsByLocal: aggregateKeplerItemsByLocal, mergeKeplerHeads: mergeKeplerHeads,
    VERTICAL_MIXER_FILL_SOURCE: VERTICAL_MIXER_FILL_SOURCE,
    mixerSpecFor: mixerSpecFor, mixerVolumeFor: mixerVolumeFor, mixerMaxKgFor: mixerMaxKgFor, mixerFillStatus: mixerFillStatus, mixerFillCalc: mixerFillCalc,
    MANURE_SCORES: MANURE_SCORES, walkDefaultStage: walkDefaultStage, walkCalc: walkCalc, walkSummaryText: walkSummaryText,
    DM_CROPS: DM_CROPS, DM_STORAGES: DM_STORAGES, DM_STORAGE_LABEL: DM_STORAGE_LABEL, DM_TAGS: DM_TAGS,
    DM_NORMS_PSU: DM_NORMS_PSU, TMR_DM_NORMS: TMR_DM_NORMS, tmrDmNormFor: tmrDmNormFor,
    dmStoragesForCrop: dmStoragesForCrop, dmNormFor: dmNormFor,
    cropsForKind: cropsForKind, kindForCrop: kindForCrop, defaultCropForKind: defaultCropForKind,
    sampleWeightRange: sampleWeightRange,
    dmRepCalc: dmRepCalc, dmCalc: dmCalc, dmBoard: dmBoard, dmSummaryText: dmSummaryText,
    SIEVES: SIEVES, KINDS: KINDS, defaults: defaults, isNum: isNum, mean: mean, sd: sd, cv: cv,
    fmt: fmt, fix: fix, signed: signed, sampleCalc: sampleCalc, dgm: dgm, sgm: sgm, normsFor: normsFor,
    flags: flags, verdictText: verdictText, sessionCalc: sessionCalc, sessionHints: sessionHints, dayFeedSummary: dayFeedSummary,
    intakeDefaultStage: intakeDefaultStage, intakeCalc: intakeCalc, dmiDayTrendStatus: dmiDayTrendStatus,
    intakeAll: intakeAll, summaryText: summaryText, ruDate: ruDate, dayNum: dayNum
  };
});
