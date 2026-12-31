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
      mixerAliases: {},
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
    var specs = st && st.mixerSpecs, raw = (specs && mixer) ? (specs[mixer] || specs[localMixer(mixer, st)]) : null;
    if (!raw) return { volumeM3: null, maxKg: null };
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

  // Просев полноценный: по нему можно сказать, однороден ли замес. «Мало проб» этого не говорит.
  function siftJudged(c) { return c.unif === 'Однородно' || c.unif === 'Допустимо' || c.unif === 'Неоднородно'; }

  // Просевы группы за день — один итог для «Главной» и «Диагностики»: по номеру замеса и времени записи, порядок записей
  // в базе не важен. Однородность решают только полноценные просевы. items: [{ s, c }]; в ответе они же по порядку.
  function siftDay(items, st) {
    var sorted = items.slice().sort(function (a, b) {
      return (a.s.loadNo || 1) - (b.s.loadNo || 1) || String(a.s.createdAt || '').localeCompare(String(b.s.createdAt || '')) ||
        JSON.stringify(a.s).localeCompare(JSON.stringify(b.s));
    });
    var agg = dayFeedSummary(sorted, st);
    if (!agg) return null;
    var judged = sorted.filter(function (x) { return siftJudged(x.c); });
    if (judged.length && judged.length < sorted.length) {
      var j = dayFeedSummary(judged, st);
      agg.c = Object.assign({}, agg.c, { unif: j.c.unif, worst: j.c.worst });
    }
    agg.items = sorted;
    return agg;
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

  var KEPLER_WAREHOUSE_RE = /склад|(?:^|[\s.,()\-–_/·])(?:зерно|комбикорм|шрот|премикс)(?:$|[\s.,()\-–_/·])/i;

  function isKeplerWarehouseName(name) {
    return Boolean(name && KEPLER_WAREHOUSE_RE.test(String(name)));
  }

  function _keplerGroupKey(name) {
    return String(name || '').toLowerCase().replace(/ё/g, 'е').replace(/группа/g, 'гр')
      .split(/[\s.,()\-–_/·]+/).filter(Boolean).sort().join(' ');
  }

  // Точное имя без учёта регистра, иначе все группы с тем же набором слов.
  function _keplerGroupCandidates(keplerName, localGroups) {
    var kTrim = String(keplerName || '').trim();
    if (!kTrim || !Array.isArray(localGroups) || !localGroups.length) return [];
    var kLow = kTrim.toLowerCase();
    for (var i = 0; i < localGroups.length; i++) {
      if (String(localGroups[i] || '').trim().toLowerCase() === kLow) return [localGroups[i]];
    }
    var key = _keplerGroupKey(kTrim);
    if (!key) return [];
    return localGroups.filter(function (g) { return _keplerGroupKey(g) === key; });
  }

  function matchKeplerGroupToLocal(keplerName, localGroups) {
    var hits = _keplerGroupCandidates(keplerName, localGroups);
    return hits.length === 1 ? hits[0] : '';
  }

  function aggregateKeplerItemsByLocal(items, batches, st, snapshots) {
    var curSt = st || {};
    var batchMap = {};
    (batches || []).forEach(function (b) { if (b && b.processId) batchMap[b.processId] = b; });
    var snapInput = (snapshots && typeof snapshots === 'object') ? snapshots : {};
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
          bodiesPartial: false,
          bodiesPartialNote: '',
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
          fallbackBatchKgs: [],
          rawItems: []
        };
      }
      var ag = byLocal[target];
      ag.rawItems.push(it);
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
      if (it.mixer) ag.fallbackMixers.push(localMixer(it.mixer, curSt));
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
        ag.bodiesPartial = false;
        ag.bodiesPartialNote = '';
        ag.bodiesIncompleteNote = 'Нет поголовья в Kepler для: ' + ag.bodiesMissingNames.join(', ') +
          ' (неполная сумма по объединённым группам не подставлена)';
      } else {
        ag.bodiesDated = ag.bodiesPresentCount > 0 && !ag.bodiesHasCurrent;
        ag.bodiesSource = !ag.bodiesPresentCount ? '' : (ag.bodiesHasCurrent ? 'current' : (ag.bodiesHasLeftovers ? 'leftovers' : 'snapshot'));
        ag.bodiesRange = (ag.bodiesHasRange && ag.bodiesRangeMin !== ag.bodiesRangeMax) ? [ag.bodiesRangeMin, ag.bodiesRangeMax] : null;
        ag.bodiesNote = ag.bodiesNotes.join('; ');
        ag.bodiesIncompleteNote = '';

        var partialNotes = [];
        ag.rawItems.forEach(function (it0) {
          if (it0.bodiesPartial) {
            partialNotes.push(it0.bodiesPartialNote || ((it0.keplerName || 'Секция') + ': снимки получены не по всем раздачам'));
          }
        });
        if (ag.rawItems.length === 1) {
          ag.bodiesPartial = Boolean(ag.rawItems[0].bodiesPartial);
          ag.bodiesPartialNote = ag.bodiesPartial
            ? (ag.rawItems[0].bodiesPartialNote || 'Не по всем раздачам получены снимки Kepler — поголовье оценочное')
            : '';
        } else {
          var gids = [];
          ag.rawItems.forEach(function (it0) {
            var gid0 = it0.groupId !== undefined && it0.groupId !== null ? String(it0.groupId) : '';
            if (gid0 && gids.indexOf(gid0) < 0) gids.push(gid0);
          });
          var hasUnloadObs = ag.rawItems.some(function (it0) { return Array.isArray(it0.unloadObs) && it0.unloadObs.length > 0; });
          var allSnapSource = ag.rawItems.every(function (it0) { return (it0.bodiesSource || '') === 'snapshot'; });
          if (gids.length >= 2 && hasUnloadObs && allSnapSource) {
            var snapLookup = {};
            Object.keys(snapInput).forEach(function (sid) {
              var sm = snapInput[sid];
              if (!sm || typeof sm !== 'object') return;
              snapLookup[sid] = Object.assign({}, sm);
            });
            var occLookup = {};
            var allObs = [];
            ag.rawItems.forEach(function (it0) {
              var gid0 = String(it0.groupId || '');
              (it0.unloadObs || []).forEach(function (obs) {
                if (!obs) return;
                var sid0 = obs.sid ? String(obs.sid) : '';
                var occ0 = obs.occ ? String(obs.occ) : '';
                var bObs = isNum(obs.bodies) && obs.bodies > 0 ? Math.round(obs.bodies) : null;
                if (gid0 && bObs !== null) {
                  if (sid0) {
                    if (!snapLookup[sid0]) snapLookup[sid0] = {};
                    if (!snapLookup[sid0][gid0]) snapLookup[sid0][gid0] = bObs;
                  }
                  if (occ0) {
                    if (!occLookup[occ0]) occLookup[occ0] = {};
                    if (!occLookup[occ0][gid0]) occLookup[occ0][gid0] = bObs;
                  }
                }
                if (isNum(obs.fedKg) && obs.fedKg > 0) {
                  allObs.push({ occ: occ0, sid: sid0, fedKg: obs.fedKg });
                }
              });
            });
            var simObs = [], covUnloads = 0, missUnloads = 0, covKg = 0, missKg = 0;
            allObs.forEach(function (o) {
              var mapForMoment = null;
              if (o.sid && snapLookup[o.sid] && gids.every(function (g) { return isNum(snapLookup[o.sid][g]) && snapLookup[o.sid][g] > 0; })) {
                mapForMoment = snapLookup[o.sid];
              } else if (o.occ && occLookup[o.occ] && gids.every(function (g) { return isNum(occLookup[o.occ][g]) && occLookup[o.occ][g] > 0; })) {
                mapForMoment = occLookup[o.occ];
              }
              if (mapForMoment) {
                var sumB = 0;
                gids.forEach(function (g) { sumB += Math.round(mapForMoment[g]); });
                covUnloads++;
                covKg += o.fedKg;
                simObs.push({ occ: o.occ, sid: o.sid, totalBodies: sumB, fedKg: o.fedKg });
              } else {
                missUnloads++;
                missKg += o.fedKg;
              }
            });
            if (simObs.length > 0) {
              simObs.sort(function (a, b) {
                if (a.occ !== b.occ) return a.occ.localeCompare(b.occ);
                var na = /^\d+$/.test(a.sid) ? +a.sid : 0, nb = /^\d+$/.test(b.sid) ? +b.sid : 0;
                if (na !== nb) return na - nb;
                return a.sid.localeCompare(b.sid);
              });
              var minH = simObs[0].totalBodies, maxH = simObs[0].totalBodies;
              var totW = 0, denom = 0, seqVals = [];
              simObs.forEach(function (so) {
                if (so.totalBodies < minH) minH = so.totalBodies;
                if (so.totalBodies > maxH) maxH = so.totalBodies;
                totW += so.fedKg;
                denom += so.fedKg / so.totalBodies;
                if (!seqVals.length || seqVals[seqVals.length - 1] !== so.totalBodies) seqVals.push(so.totalBodies);
              });
              var hEff = denom > 0 ? Math.round(totW / denom) : simObs[simObs.length - 1].totalBodies;
              hEff = Math.max(minH, Math.min(maxH, hEff));
              ag.bodies = hEff;
              ag.bodiesDated = true;
              ag.bodiesSource = 'snapshot';
              ag.bodiesRange = minH !== maxH ? [minH, maxH] : null;
              ag.bodiesNote = minH !== maxH
                ? ('За сутки суммарное поголовье менялось (' + seqVals.join(' → ') + '): средневзв. ' + hEff + ' гол.')
                : '';
              if (missUnloads > 0) {
                ag.bodiesPartial = true;
                ag.bodiesPartialNote = 'Снимки Kepler по всем секциям получены для ' + covUnloads + ' из ' + (covUnloads + missUnloads) +
                  ' раздач (' + fmt(covKg, 0) + ' из ' + fmt(covKg + missKg, 0) + ' кг) — поголовье оценочное';
              } else {
                ag.bodiesPartial = false;
                ag.bodiesPartialNote = '';
              }
            } else {
              ag.bodiesPartial = partialNotes.length > 0 || ag.bodiesHasRange;
              ag.bodiesPartialNote = partialNotes.length
                ? partialNotes.join('; ')
                : (ag.bodiesHasRange ? 'Снимки секций сняты в разное время — суммарное поголовье оценочное, проверьте' : '');
            }
          } else {
            if (!allSnapSource && gids.length >= 2) {
              partialNotes.push('Смешанные источники поголовья секций (снимки + остатки/справочник) — суммарное поголовье оценочное');
            }
            ag.bodiesPartial = partialNotes.length > 0;
            ag.bodiesPartialNote = partialNotes.join('; ');
          }
        }
      }

      var bObjs = ag.processIds.map(function (pid) { return batchMap[pid]; }).filter(Boolean);
      var mNames = [], fills = [], bkgs = [];
      bObjs.forEach(function (bo) {
        var bName = localMixer(bo.mixerName, curSt);
        if (bName && mNames.indexOf(bName) < 0) mNames.push(bName);
        if (isNum(bo.batchKg) && bo.batchKg > 0) bkgs.push(bo.batchKg);
        var fPct = bo.fillPct;
        if (!isNum(fPct) && bo.mixerName && isNum(bo.batchKg) && bo.batchKg > 0) {
          var spB = mixerSpecFor(bo.mixerName, curSt);
          var fcB = mixerFillCalc(bo.batchKg, spB.volumeM3, null, spB.maxKg, curSt);
          if (fcB) fPct = Math.round(fcB.fillPct * 10) / 10;
        }
        if (isNum(fPct) && fPct > 0) fills.push(Math.min(300, Math.round(fPct * 10) / 10));
      });
      if (!mNames.length && ag.fallbackMixers.length) {
        mNames = ag.fallbackMixers.filter(function (x, i, a) { return a.indexOf(x) === i; });
      }
      if (!bkgs.length && ag.fallbackBatchKgs.length) bkgs = ag.fallbackBatchKgs;
      if (!fills.length && ag.fallbackFills.length) {
        fills = ag.fallbackFills.map(function (fv) { return isNum(fv) && fv > 0 ? Math.min(300, Math.round(fv * 10) / 10) : null; }).filter(isNum);
      }
      ag.mixer = mNames.join(', ');
      ag.batchCount = bObjs.length || (ag.fallbackBatchKgs.length || 0);
      ag.batchKg = bkgs.length ? Math.min(1000000, Math.round(mean(bkgs) * 10) / 10) : null;
      ag.mixerFillPct = fills.length ? Math.min(300, Math.round(mean(fills) * 10) / 10) : null;
      ag.mixerFillMinPct = fills.length ? Math.min(300, Math.min.apply(null, fills)) : null;
      ag.mixerFillMaxPct = fills.length ? Math.min(300, Math.max.apply(null, fills)) : null;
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
        headsPartial: false,
        headsPartialNote: '',
        keplerHeadsHint: null,
        keplerHeadsSource: '',
        keplerHeadsRange: null,
        keplerHeadsNote: '',
        keplerHeadsPartial: false,
        keplerHeadsPartialNote: '',
        changed: false,
        usedCurrent: false,
        protectedManual: false,
        partialHeads: false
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
        headsPartial: false,
        headsPartialNote: '',
        keplerHeadsHint: differs ? inB : null,
        keplerHeadsSource: differs ? (inc.bodiesSource || '') : '',
        keplerHeadsRange: differs ? (inc.bodiesRange || null) : null,
        keplerHeadsNote: differs ? (inc.bodiesNote || '') : '',
        keplerHeadsPartial: differs ? Boolean(inc.bodiesPartial) : false,
        keplerHeadsPartialNote: differs ? (inc.bodiesPartialNote || '') : '',
        changed: false,
        usedCurrent: false,
        protectedManual: differs,
        partialHeads: false
      };
    }
    if (inB && (inc.bodiesDated || !hasDb)) {
      var incomingApprox = Boolean(inc.bodiesPartial) || (Boolean(inc.bodiesSource) && inc.bodiesSource !== 'snapshot');
      var existingFullSnap = Boolean(hasDb && exHeads !== null && ex.headsSource === 'snapshot' && !ex.headsPartial && !ex.headsIncomplete);
      if (existingFullSnap && incomingApprox) {
        var differsApprox = inB !== exHeads;
        return {
          heads: exHeads,
          headsEdited: false,
          headsSource: 'snapshot',
          headsRange: ex.headsRange || null,
          headsPrev: null,
          headsKeplerNote: ex.headsKeplerNote || '',
          headsIncomplete: false,
          headsIncompleteNote: '',
          headsPartial: false,
          headsPartialNote: '',
          keplerHeadsHint: differsApprox ? inB : null,
          keplerHeadsSource: differsApprox ? (inc.bodiesSource || '') : '',
          keplerHeadsRange: differsApprox ? (inc.bodiesRange || null) : null,
          keplerHeadsNote: differsApprox ? (inc.bodiesPartialNote || inc.bodiesNote || 'Новые данные Kepler оценочные — прежний полный снимок сохранён') : '',
          keplerHeadsPartial: differsApprox ? Boolean(inc.bodiesPartial) : false,
          keplerHeadsPartialNote: differsApprox ? (inc.bodiesPartialNote || '') : '',
          changed: false,
          usedCurrent: false,
          protectedManual: differsApprox,
          partialHeads: false
        };
      }
      var changed = Boolean(hasDb && exHeads !== null && exHeads !== inB);
      var isPart = Boolean(inc.bodiesPartial);
      return {
        heads: inB,
        headsEdited: false,
        headsSource: inc.bodiesSource || '',
        headsRange: inc.bodiesRange || null,
        headsPrev: changed ? exHeads : null,
        headsKeplerNote: inc.bodiesNote || '',
        headsIncomplete: false,
        headsIncompleteNote: '',
        headsPartial: isPart,
        headsPartialNote: isPart ? (inc.bodiesPartialNote || '') : '',
        keplerHeadsHint: null,
        keplerHeadsSource: '',
        keplerHeadsRange: null,
        keplerHeadsNote: '',
        keplerHeadsPartial: false,
        keplerHeadsPartialNote: '',
        changed: changed,
        usedCurrent: inc.bodiesSource === 'current',
        protectedManual: false,
        partialHeads: isPart
      };
    }
    return {
      heads: exHeads,
      headsEdited: isManual,
      headsSource: ex.headsSource || '',
      headsRange: ex.headsRange || null,
      headsPrev: null,
      headsKeplerNote: '',
      headsIncomplete: Boolean(ex.headsIncomplete),
      headsIncompleteNote: ex.headsIncompleteNote || '',
      headsPartial: Boolean(ex.headsPartial),
      headsPartialNote: ex.headsPartialNote || '',
      keplerHeadsHint: null,
      keplerHeadsSource: '',
      keplerHeadsRange: null,
      keplerHeadsNote: '',
      keplerHeadsPartial: false,
      keplerHeadsPartialNote: '',
      changed: false,
      usedCurrent: false,
      protectedManual: false,
      partialHeads: Boolean(ex.headsPartial)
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

  function parseSumInput(raw) {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'number') return isNum(raw) ? raw : null;
    var s = String(raw).trim();
    if (!s) return null;
    if (s.indexOf('+') >= 0) {
      var parts = s.split('+'), sum = 0;
      for (var i = 0; i < parts.length; i++) {
        var t = parts[i].replace(/\s+/g, '').replace(',', '.');
        if (!/^\d+(?:\.\d+)?$/.test(t)) return null;
        sum += parseFloat(t);
      }
      return isFinite(sum) ? Math.round(sum * 10) / 10 : null;
    }
    var clean = s.replace(/\s+/g, '').replace(',', '.');
    if (!/^-?\d+(?:\.\d+)?$/.test(clean)) return null;
    var v = parseFloat(clean);
    return isFinite(v) ? v : null;
  }

  // Число из поля ввода. Пустое поле — null, непонятный текст («12O», «80+») — undefined:
  // его нельзя молча превращать в число. Сумму «80+45» понимаем только там, где она разрешена.
  function parseNumInput(raw, allowSum) {
    var s = String(raw === null || raw === undefined ? '' : raw).trim();
    if (!s) return null;
    if (!allowSum && s.indexOf('+') >= 0) return undefined;
    // «46,» — число ещё набирают.
    var v = parseSumInput(s.replace(/(\d)[.,]$/, '$1'));
    return v === null ? undefined : v;
  }

  function sanitizeIntakeMixerFields(data) {
    if (!data || typeof data !== 'object') return false;
    var changed = false;
    ['mixerFillPct', 'mixerFillMinPct', 'mixerFillMaxPct'].forEach(function (k) {
      if (data[k] === undefined || data[k] === null) return;
      if (!isNum(data[k]) || data[k] <= 0) {
        delete data[k];
        changed = true;
      } else if (data[k] > 300) {
        data[k] = 300;
        changed = true;
      }
    });
    if (data.batchKg !== undefined && data.batchKg !== null) {
      if (!isNum(data.batchKg) || data.batchKg <= 0) {
        delete data.batchKg;
        changed = true;
      } else if (data.batchKg > 1000000) {
        data.batchKg = 1000000;
        changed = true;
      }
    }
    if (data.batchCount !== undefined && data.batchCount !== null) {
      if (!isNum(data.batchCount) || data.batchCount <= 0) {
        delete data.batchCount;
        changed = true;
      } else {
        var nextBc = Math.min(100, Math.max(1, Math.round(data.batchCount)));
        if (nextBc !== data.batchCount) {
          data.batchCount = nextBc;
          changed = true;
        }
      }
    }
    return changed;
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

  // Надой, перенесённый из DairyPlan: milkDp = {kg, heads} — прочитанные кг всей группы и поголовье, на которое их делили.
  function milkDpValue(kg, heads) {
    return isNum(kg) && kg > 0 && validIntakeHeads(heads) ? Math.round(kg / heads * 100) / 100 : null;
  }

  // null — привязки нет. ok — голов и надой в строке всё ещё те, что получены из этих килограммов.
  function milkDpState(row) {
    var dp = row && row.milkDp;
    if (!dp) return null;
    var value = milkDpValue(dp.kg, dp.heads);
    return { kg: dp.kg, heads: dp.heads, ok: value !== null && row.heads === dp.heads && row.milk === value };
  }

  // Тот же надой на другое поголовье: {milk, milkDp} из исходных килограммов. null — пересчитывать нельзя
  // (нет привязки, надой меняли, голов или кг/гол вне допустимого). Строку не меняет.
  function milkDpRebind(row, heads) {
    var dp = row && row.milkDp;
    if (!dp || row.milk == null || row.milk !== milkDpValue(dp.kg, dp.heads)) return null;
    var milk = milkDpValue(dp.kg, heads);
    return milk > 0 && validIntakeMilk(milk) ? { milk: milk, milkDp: { kg: dp.kg, heads: heads } } : null;
  }

  // Потребление: одна группа за сутки.
  function milkIndicators(calc, row, dairy, verifiedRation) {
    var manual = isNum(row.milk) && row.milk > 0 && row.milk <= 120;
    var automatic = dairy && dairy.source === 'dairyplan' && dairy.complete === true &&
      isNum(dairy.autoMilk) && dairy.autoMilk >= 0 && isNum(dairy.kg) && dairy.kg >= 0 && dairy.heads > 0;
    var heads = manual ? row.heads : (automatic ? dairy.heads : null);
    var sameHerd = !row.headsIncomplete && !row.headsPartial && row.headsSource !== 'current' &&
      !(Array.isArray(row.headsRange) && row.headsRange[0] !== row.headsRange[1]);
    var milk = manual ? row.milk : (automatic ? dairy.autoMilk : null);
    // Перенесённый надой считаем по исходным килограммам. Разошедшийся с поголовьем в итоги и FE не идёт.
    var bound = manual ? milkDpState(row) : null;
    var mismatch = Boolean(bound && !bound.ok);
    var kg = manual ? (bound ? bound.kg : row.milk * heads) : (automatic ? dairy.kg : null);
    var weighted = heads > 0 && (!manual || (sameHerd && !mismatch));
    var fixKind = calc.fix && calc.fix.kind;
    var coverage = sameHerd && !mismatch && (manual || (verifiedRation && heads === row.heads));
    var feedReason = calc.feFeedReason || (row.fedEstimated && fixKind !== 'load' ? 'Вес раздачи группы оценочный' : '');
    var usableFeed = !feedReason && !row.refNone && !row.noFeed && !calc.noFeed && !/^(unknown|part|bad|est)$/.test(fixKind || '');
    var dm = calc.valid && usableFeed && calc.dmi > 0 && coverage ? calc.dmi * heads : null;
    return {
      milkDpMismatch: mismatch,
      milk: milk, milkSource: manual ? 'manual' : (automatic ? 'dairyplan' : null),
      milkPair: milk !== null && weighted ? [kg, heads] : null,
      fePair: milk !== null && dm > 0 ? [kg, dm] : null,
      feReason: milk === null || dm > 0 ? null : (!coverage ? 'coverage' : 'dry_matter'),
      feFeedReason: feedReason
    };
  }

  function applyMilk(calc, row, dairy, verifiedRation) {
    var m = milkIndicators(calc, row, dairy, verifiedRation);
    Object.assign(calc, m);
    if (!m.milkDpMismatch) delete calc.milkDpMismatch;
    if (m.milk === null) delete calc.milk;
    if (m.fePair) {
      calc.fe = m.fePair[0] / m.fePair[1];
      calc.feStatus = feStatus(calc.fe, calc.stage);
    } else {
      delete calc.fe;
      if (calc.noFeed || /^(unknown|part|bad|est)$/.test((calc.fix || {}).kind || '')) delete calc.fePair;
      delete calc.feStatus;
    }
    return calc;
  }

  function validIntakeHeads(value) {
    return isNum(value) && value >= 1 && value <= 1000000 && Math.floor(value) === value;
  }

  function validIntakeMilk(value) {
    return value == null || (isNum(value) && value > 0 && value <= 120);
  }

  function intakeCalc(row, st) {
    var r = { valid: false, check: '' };
    var has = function (x) { return isNum(x); };
    if (!row.date) r.check = 'Нет даты';
    else if (!row.group) r.check = 'Нет группы';
    else if (!validIntakeHeads(row.heads)) r.check = 'Укажите поголовье';
    else if (!(has(row.fed) && row.fed > 0)) r.check = 'Укажите, сколько корма роздано';
    else if (!has(row.dm)) r.check = 'Укажите СВ корма';
    else if (row.dm <= 0 || row.dm > 100) r.check = 'СВ корма должно быть от 0 до 100 %';
    else if (has(row.ref) && row.ref < 0) r.check = 'Остатки не могут быть отрицательными';
    else if (has(row.ref) && row.ref > row.fed) r.check = 'Остатков больше, чем роздано';
    else if (has(row.refdm) && (row.refdm <= 0 || row.refdm > 100)) r.check = 'СВ остатков должно быть от 0 до 100 %';
    else if (!validIntakeMilk(row.milk)) r.check = 'Ручной надой должен быть больше 0 и не больше 120 кг/гол';
    else if (has(row.batchKg) && (row.batchKg <= 0 || row.batchKg > 1000000)) r.check = 'Масса замеса должна быть от 0 до 1 000 000 кг';
    else if (has(row.mixerFillPct) && (row.mixerFillPct <= 0 || row.mixerFillPct > 300)) r.check = 'Загрузка миксера должна быть от 0 до 300 %';
    else if (has(row.mixerFillMinPct) && (row.mixerFillMinPct <= 0 || row.mixerFillMinPct > 300)) r.check = 'Мин. загрузка миксера должна быть от 0 до 300 %';
    else if (has(row.mixerFillMaxPct) && (row.mixerFillMaxPct <= 0 || row.mixerFillMaxPct > 300)) r.check = 'Макс. загрузка миксера должна быть от 0 до 300 %';
    if (r.check) return applyMilk(r, row);
    var hasExplicitType = Boolean(st && st.groupTypes && row.group && normalizeGroupType(st.groupTypes[row.group]));
    var stage = hasExplicitType ? groupTypeFor(row.group, st) : (normalizeGroupType(row.stage) || groupTypeFor(row.group, st));
    var refNorm = intakeRefNormFor(stage, st);
    var refLo = refNorm[0], refHi = refNorm[1];
    r.stage = stage;
    r.refNorm = [refLo, refHi];
    r.feddm = row.fed * row.dm / 100 / row.heads;
    r.mixerFill = intakeMixerFill(row, st);
    if (!has(row.ref)) { r.valid = true; r.check = row.refNone ? 'Остатки не взвешивали — потребление не считается' : 'Нет остатков — потребление не считается'; return applyMilk(r, row); }
    var dmi = (row.fed * row.dm - row.ref * (has(row.refdm) ? row.refdm : row.dm)) / 100 / row.heads;
    if (dmi < 0) { r.check = 'Потребление СВ меньше нуля — проверьте массу и СВ остатков'; return applyMilk(r, row); }
    r.valid = true;
    r.refpct = row.ref / row.fed * 100;
    r.asfed = (row.fed - row.ref) / row.heads;
    r.dmi = dmi;
    r.verdict = r.refpct < refLo ? 'Мало остатков' : (r.refpct > refHi ? 'Много остатков' : 'В норме');
    r.check = 'ОК';
    return applyMilk(r, row);
  }

  // Неправдоподобное в записи потребления — не запрет, а повод переспросить перед сохранением.
  var INTAKE_ASK_DM_KG = 28;      // СВ на голову больше этого
  var INTAKE_ASK_HEADS_PCT = 30;  // голов на столько процентов больше или меньше прошлого раза

  // «Прошлый раз»: последняя запись этой группы за более раннюю дату.
  function intakePrev(recs, group, date) {
    var best = null;
    (recs || []).forEach(function (r) {
      var d = (r && r.data) || {};
      if (r.deleted || d.group !== group || !d.date || !(d.date < date)) return;
      if (!best || d.date > best.date) best = d;
    });
    return best;
  }

  // calc — результат intakeCalc этой записи. СВ на голову берётся то, что видно на экране: потребление,
  // а пока остатков нет — розданное. prev — запись из intakePrev или null.
  function intakeDoubts(calc, heads, prev) {
    var out = [];
    if (isNum(heads) && prev && isNum(prev.heads) && prev.heads > 0 &&
        Math.abs(heads - prev.heads) * 100 >= INTAKE_ASK_HEADS_PCT * prev.heads) {
      out.push({ kind: 'heads', heads: heads, prevHeads: prev.heads, prevDate: prev.date });
    }
    var kg = calc ? (isNum(calc.dmi) ? calc.dmi : calc.feddm) : null;
    // Сравниваем с тем же округлением, что на экране: при «28,0» вопроса нет.
    if (isNum(kg) && Math.round(kg * 10) / 10 > INTAKE_ASK_DM_KG) out.push({ kind: 'dm', kg: kg });
    return out;
  }

  function feStatus(fe, stage) {
    if (!isNum(fe) || fe <= 0) return null;
    if (stage !== 'lact' && stage !== 'fresh') return null;
    if (fe < 1.2) return { status: 'low', level: 'bad', label: 'Низкая конверсия корма (< 1,2 кг/кг СВ)' };
    if (fe < 1.35) return { status: 'below', level: 'warn', label: 'Ниже оптимума (1,2–1,35)' };
    if (fe <= 1.8) return { status: 'ok', level: 'good', label: 'Оптимальная конверсия (1,35–1,8)' };
    return { status: 'high', level: 'warn', label: 'Высокая (> 1,8 — возможна потеря упитанности или ошибка в СВ)' };
  }

  function intakeDataQuality(row) {
    if (!row) return { level: 'incomplete', reasons: ['Нет данных'], hasRef: false, isEstimated: false };
    var hasRef = isNum(row.ref);
    var reasons = [];
    if (row.headsSource === 'current') reasons.push('поголовье из текущего справочника Kepler');
    if (row.fedEstimated) reasons.push(row.fedEstimatedNote || 'масса раздачи оценена по загрузке миксера');
    if (row.headsPartial) reasons.push(row.headsPartialNote || 'частичные снимки поголовья Kepler');
    if (row.headsIncomplete) reasons.push(row.headsIncompleteNote || 'неполное поголовье секций Kepler');
    if (isNum(row.unrecoveredZeroCount) && row.unrecoveredZeroCount > 0) {
      reasons.push('невосстановленная нулевая выгрузка Kepler');
    }
    var isEstimated = reasons.length > 0;
    if (!hasRef) reasons.unshift(row.refNone ? 'остатки не взвешивали' : 'не внесены остатки');
    return {
      level: !hasRef ? 'incomplete' : (isEstimated ? 'approx' : 'ok'),
      reasons: reasons,
      hasRef: hasRef,
      isEstimated: isEstimated
    };
  }

  function weightedIntakeStats(calcRows) {
    var dedup = {};
    var order = [];
    (calcRows || []).forEach(function (c) {
      if (!c || !c.row) return;
      var k = (c.row.group || '') + '|' + (c.row.date || '');
      if (!k || k === '|') {
        order.push(c);
        return;
      }
      if (!(k in dedup)) order.push(k);
      dedup[k] = c;
    });
    var dmSum = 0, dmHeads = 0, dmDays = 0;
    var milkKg = 0, milkHeads = 0, feMilkKg = 0, feDmKg = 0, feHeads = 0, feDays = 0;
    order.forEach(function (item) {
      var c = typeof item === 'string' ? dedup[item] : item;
      if (!c || !c.row) return;
      var h = c.row.heads;
      if (!isNum(h) || h <= 0) return;
      if (isNum(c.dmi)) {
        dmSum += c.dmi * h;
        dmHeads += h;
        dmDays++;
      }
      if (c.milkPair) {
        milkKg += c.milkPair[0];
        milkHeads += c.milkPair[1];
      }
      if (c.fePair) {
        feMilkKg += c.fePair[0];
        feDmKg += c.fePair[1];
        feHeads += c.milkPair[1];
        feDays++;
      }
    });
    return {
      dmiWeighted: dmHeads > 0 ? (dmSum / dmHeads) : null,
      totalDmKg: dmSum,
      headDays: dmHeads,
      rowsCount: dmDays,
      milkWeighted: milkHeads > 0 ? (milkKg / milkHeads) : null,
      feWeighted: feDmKg > 0 ? (feMilkKg / feDmKg) : null,
      feHeadDays: feHeads,
      feRowsCount: feDays
    };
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

  /* Почему потребление на голову отличается от обычного. calcs — результаты intakeAll по одной группе.
     Дни noFeed и дни перевода коров moved (и то и другое отдаёт intakeFixed) не участвуют ни в чём: ни в обычном уровне
     и пороге, ни как «прошлый раз» для поголовья. «Диагностика» дни перевода отбирает сама, в diagJumps.
     Обычный уровень — среднее за 7 предыдущих суток. Разница раскладывается на раздачу на голову, остаток на голову
     и СВ корма: каждый из прошлых дней сравнивается с сегодняшним, вклады усредняются по всем порядкам замены
     и по дням, поэтому их сумма всегда равна показанному отклонению.
     Порог скачка: 8 %, а у группы с большим разбросом — удвоенная обычная разница между соседними днями за две недели.
     Знак (mark) ставится в первый день отклонения. Пока оно держится, новый знак появляется, только если отклонение
     усилилось против дня последнего знака ещё больше чем на порог, в процентных пунктах (deeper — что было в тот день);
     marks — все дни со знаками этого отклонения, since — его первый день.
     После просадки среднее за 7 дней занижено, и обычный день похож на скачок вверх (после подъёма — наоборот). Такой день
     сравнивается с обычным уровнем до просадки: медианой дней до её начала, не старше двух недель. Если он в пределах
     порога, это возврат к обычному (back), а не скачок. Но когда дни просадки составляют больше половины базы, они уже
     стали новым уровнем, и возврат — настоящий скачок.
     dropMax — предел порога просадки, %: у дойных просадкой считаем и то, что меньше разброса группы. Он действует везде,
     где судится просадка: сам скачок, «усилилось», конец отклонения и возврат к прежнему уровню. Подъёмы — по обычному порогу.
     minDays — сколько дней должно быть в «обычном», чтобы показать сравнение (без настройки — два). Если их два и больше,
     но меньше minDays, день возвращается как день без истории, но отклонения начинает и заканчивает как обычный —
     выводы о соседних днях от настройки не зависят. Переезжает только знак: если первый пришёлся на скрытый день, он
     ставится на следующий показанный день того же отклонения со скачком; since, marks, deeper и back.since считаются
     от показанных знаков. Отклонение без единого показанного знака остаётся для back с датой своего начала.
     thr — порог в ту сторону, куда отклонился день; capped — день ниже обычного, и его порог урезан до dropMax. */
  var JUMP_PCT = 8, JUMP_SAME_PCT = 3;
  var JUMP_ORDERS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  function intakeJumps(calcs, opts) {
    var o = opts || {}, asfed = o.metric === 'asfed', key = asfed ? 'asfed' : 'dmi', byDay = {};
    (calcs || []).forEach(function (c) {
      var d = c && c.valid && !c.noFeed && !c.moved && c.row ? dayNum(c.row.date) : NaN;
      if (isNum(d)) byDay[d] = c;
    });
    // Все дни с раздачей — для поголовья; дни с посчитанным потреблением — для уровня.
    var all = Object.keys(byDay).map(Number).sort(function (a, b) { return a - b; }).map(function (d, i) {
      var c = byDay[d], r = c.row;
      return { i: i, day: d, row: r, v: isNum(c[key]) && !(o.skipZeros && r.ref === 0) ? c[key] : null,
        f: [r.fed / r.heads, { kg: isNum(r.ref) ? r.ref / r.heads : 0, dm: isNum(r.refdm) ? r.refdm : null }, r.dm] };
    });
    var days = all.filter(function (x) { return x.v !== null; });
    var val = function (f) { return asfed ? f[0] - f[1].kg : (f[0] * f[2] - f[1].kg * (f[1].dm === null ? f[2] : f[1].dm)) / 100; };
    var avg = function (arr, get) { return arr.reduce(function (s, x) { return s + get(x); }, 0) / arr.length; };
    var split = function (from, to) {
      var out = [0, 0, 0];
      JUMP_ORDERS.forEach(function (ord) {
        var cur = from.slice(), was = val(cur);
        ord.forEach(function (k) {
          cur[k] = to[k];
          var now = val(cur);
          out[k] += (now - was) / JUMP_ORDERS.length;
          was = now;
        });
      });
      return out;
    };
    var headsShift = function (x, from, feedPart) {
      if (!from || !(from.heads > 0) || !(from.fed > 0)) return null;
      var dh = x.row.heads / from.heads - 1, df = x.row.fed / from.fed - 1;
      if (Math.abs(dh) < 0.08 - 1e-9 || Math.abs(df) >= Math.abs(dh) * 0.5 || dh * feedPart >= 0) return null;
      return { from: from.heads, to: x.row.heads, fedPct: df * 100, vs: from.vs };
    };
    // lim — пороги дня: up для подъёма, down для просадки.
    var limOf = function (lim, pct) { return pct < 0 ? lim.down : lim.up; };
    var judge = function (x, prev, base, lim) {
      var r = { base: null, diff: null, pct: null, parts: null, feedPct: null, fedPct: null, was: null, kind: '', headsShift: null, jump: false };
      if (base.length < 2) return r;
      r.base = avg(base, function (b) { return b.v; });
      if (!(r.base > 0)) return r;
      r.diff = x.v - r.base;
      r.pct = (x.v / r.base - 1) * 100;
      var sum = [0, 0, 0];
      base.forEach(function (b) { split(b.f, x.f).forEach(function (p, k) { sum[k] += p / base.length; }); });
      r.parts = { feed: sum[0], appetite: sum[1], calc: asfed ? 0 : sum[2] };
      var usual = { heads: avg(base, function (b) { return b.row.heads; }), fed: avg(base, function (b) { return b.row.fed; }), vs: 'base' };
      r.was = { feed: avg(base, function (b) { return b.f[0]; }), ref: avg(base, function (b) { return b.f[1].kg; }), dm: avg(base, function (b) { return b.f[2]; }) };
      r.feedPct = (x.f[0] / r.was.feed - 1) * 100;
      r.fedPct = (x.row.fed / usual.fed - 1) * 100;
      var dir = r.diff < 0 ? -1 : 1, best = 0;
      ['feed', 'appetite', 'calc'].forEach(function (k) { if (r.parts[k] * dir > best + 1e-9) { best = r.parts[k] * dir; r.kind = k; } });
      if (r.kind === 'feed') {
        r.headsShift = headsShift(x, prev, r.parts.feed) || headsShift(x, usual, r.parts.feed);
        if (r.headsShift) r.kind = 'heads';
      }
      r.jump = Boolean(r.kind) && Math.abs(r.pct) > limOf(lim, r.pct);
      return r;
    };
    var run = null, past = null;       // отклонение, которое держится сейчас, и последнее закончившееся
    // Вернулся ли показатель к уровню до закончившегося отклонения; null — нет или судить не по чему.
    var backTo = function (x, near, base, lim) {
      var before = near.filter(function (b) { return b.i < past.from; });
      var level = before.length < 2 ? null : medianNum(before.map(function (b) { return b.v; }));
      if (!(level > 0)) return null;
      // Дни отклонения: пока оно держалось и позже, если показатель так и не вернулся, а просто стал привычным.
      var off = base.filter(function (b) {
        return b.i >= past.from && (b.i <= past.to || (b.v / level - 1) * 100 * past.dir > limOf(lim, past.dir) / 2);
      }).length, dev = (x.v / level - 1) * 100;
      if (!off || off * 2 > base.length || Math.abs(dev) > limOf(lim, dev) + 1e-9) return null;
      return { since: past.date, dir: past.dir, level: level };
    };
    return days.map(function (x, i) {
      var near = days.slice(Math.max(0, i - 14), i).filter(function (b) { return b.day >= x.day - 14; }), steps = [];
      for (var k = 1; k < near.length; k++) if (near[k - 1].v > 0) steps.push(Math.abs(near[k].v / near[k - 1].v - 1) * 100);
      var thr = Math.max(JUMP_PCT, 2 * (medianNum(steps) || 0));
      var lim = { up: thr, down: isNum(o.dropMax) ? Math.min(o.dropMax, thr) : thr };
      var base = near.filter(function (b) { return b.day >= x.day - 7; }), p = x.i ? all[x.i - 1] : null;
      var prev = p && p.day >= x.day - 7 ? { heads: p.row.heads, fed: p.row.fed, vs: 'prev' } : null;
      // Мало истории для показа: день считается как обычно, но прячется.
      var few = base.length >= 2 && base.length < o.minDays;
      var r = judge(x, prev, base, lim), dir = r.pct < 0 ? -1 : 1, own = limOf(lim, r.pct);
      r.date = x.row.date; r.value = x.v; r.now = { feed: x.f[0], ref: x.f[1].kg, dm: x.f[2] }; r.days = base.length; r.thr = own; r.capped = own < thr; r.doubt = '';
      if (r.jump) {
        var sure = base.filter(function (b) { return b.row.ref !== 0; });
        if (r.kind === 'appetite' && x.row.ref === 0) r.doubt = 'today';
        else if (sure.length < base.length) {
          var r2 = judge(x, prev, sure, lim);
          if (!r2.jump || r2.kind !== r.kind || r2.pct * r.pct < 0) r.doubt = 'base';
        }
      }
      // Пока отклонение той же стороны не вернулось хотя бы к половине порога, это всё ещё тот же скачок.
      if (run && (r.pct === null || run.dir !== dir || Math.abs(r.pct) <= own / 2)) { past = run; run = null; }
      r.back = r.jump && !run && past && past.dir !== dir ? backTo(x, near, base, lim) : null;
      if (r.back) { r.jump = false; r.doubt = ''; }
      // Отклонение могло начаться в скрытый день: тогда знаков у него ещё нет.
      var seen = Boolean(run && run.marks.length);
      r.since = seen ? run.date : '';
      r.deeper = r.jump && seen && Math.abs(r.pct) > Math.abs(run.last.pct) + own ? run.last : null;
      r.mark = r.jump && !few && (!seen || Boolean(r.deeper));
      if (r.jump && !run) run = { dir: dir, date: r.date, from: x.i, marks: [] };
      if (r.mark) {
        if (!seen) run.date = r.date;
        run.last = { date: r.date, pct: r.pct };
        run.marks.push(r.date);
      }
      if (run) run.to = x.i;
      r.marks = run ? run.marks.slice() : [];
      if (!few) return r;
      // Скрытый день: выводы по нему учтены выше, а наружу он выходит как день без истории.
      var hid = judge(x, prev, [], lim);
      hid.date = r.date; hid.value = r.value; hid.now = r.now; hid.days = r.days; hid.thr = thr; hid.capped = false;
      hid.doubt = ''; hid.back = null; hid.since = ''; hid.deeper = null; hid.mark = false; hid.marks = [];
      return hid;
    });
  }

  // Вывод о скачке одной фразой.
  function jumpText(j) {
    if (!j || !j.jump) return '';
    var up = j.pct > 0, f = j.feedPct;
    if (j.kind === 'calc') return 'Сдвинулся расчёт: СВ в ведомости ' + (up ? 'повысили' : 'понизили');
    // Всего корма могли раздать и больше, но на голову вышло меньше — тогда так и пишем.
    if (j.kind === 'feed') return (j.fedPct * j.pct > 0 ? 'Раздали ' : 'На голову раздали ') + (up ? 'больше' : 'меньше') + ' обычного';
    if (j.kind === 'heads') {
      var h = j.headsShift, more = h.to > h.from;
      return 'Голов стало ' + (more ? 'больше' : 'меньше') + ', а корма ' + (Math.abs(h.fedPct) <= JUMP_SAME_PCT ? 'столько же'
        : (more ? (h.fedPct > 0 ? 'прибавили мало' : 'дали меньше') : (h.fedPct > 0 ? 'дали больше' : 'убавили мало')));
    }
    if (Math.abs(f) <= JUMP_SAME_PCT) return 'Раздали как обычно, а съели ' + (up ? 'больше' : 'меньше');
    if (up) return f > 0 ? 'Остаток меньше обычного, и раздали больше' : 'Раздали меньше обычного, а съели больше';
    return f > 0 ? 'Раздали больше обычного, а съели меньше' : 'Остаток больше обычного, и раздали меньше';
  }

  // Округлить вклады так, чтобы на экране они складывались ровно в показанное отклонение.
  function roundParts(parts, total, dec) {
    var q = Math.pow(10, dec), want = Math.round(total * q), raw = parts.map(function (p) { return p * q; }), out = raw.map(Math.floor);
    var left = want - out.reduce(function (a, b) { return a + b; }, 0);
    var order = raw.map(function (x, i) { return i; }).sort(function (a, b) { return (raw[b] - out[b]) - (raw[a] - out[a]); });
    for (var i = 0; left !== 0 && i < 20; i++) { var s = left > 0 ? 1 : -1; out[order[s > 0 ? i % order.length : order.length - 1 - i % order.length]] += s; left -= s; }
    return out.map(function (x) { return x / q; });
  }

  /* Что дала правка СВ корма в ведомости, а что — количество съеденного корма. Каждый аргумент — [было, стало]:
     СВ в ведомости (%), съедено корма и съедено СВ (кг на голову). Вклады в сумме дают изменение съеденного СВ.
     Пустая строка — СВ корма почти не менялось или его правка на съеденное СВ не повлияла. */
  var DM_SHIFT_PP = 1, FEED_SAME_PCT = 1;
  function dmShiftText(dm, asfed, dmi) {
    var ok = [dm, asfed, dmi].every(function (p) { return p && p[0] > 0 && p[1] > 0; });
    if (!ok || Math.abs(dm[1] - dm[0]) < DM_SHIFT_PP) return '';
    var dec = dmi[0] < 10 ? 2 : 1, q = Math.pow(10, dec), up = dm[1] > dm[0];
    var n = function (v, d) { return v.toFixed(d).replace('.', ','); };
    var total = (Math.round(dmi[1] * q) - Math.round(dmi[0] * q)) / q;
    var s0 = dmi[0] / asfed[0], s1 = dmi[1] / asfed[1];                       // СВ в съеденном корме
    var parts = roundParts([(s1 - s0) * (asfed[0] + asfed[1]) / 2, (asfed[1] - asfed[0]) * (s0 + s1) / 2], total, dec);
    if (parts[0] === 0 || parts[0] > 0 !== up) return '';
    var feedPct = (asfed[1] / asfed[0] - 1) * 100, more = feedPct > 0, same = Math.abs(feedPct) < FEED_SAME_PCT || parts[1] === 0;
    var pct = (dmi[1] / dmi[0] - 1) * 100;
    return 'СВ корма в ведомости ' + (up ? 'повысили' : 'понизили') + ' с ' + n(dm[0], 1) + ' до ' + n(dm[1], 1) + ' %: от этого съеденное СВ по расчёту ' +
      (up ? 'выросло' : 'снизилось') + ' на ' + n(Math.abs(parts[0]), dec) + ' кг на голову. ' +
      (same ? 'Самого корма съели почти столько же: ' + n(asfed[1], 1) + ' кг, было ' + n(asfed[0], 1) + ' кг' + (parts[1] ? ' (' + (parts[1] > 0 ? '+' : '−') + n(Math.abs(parts[1]), dec) + ' кг СВ).' : '.')
        : 'Самого корма съели ' + (more ? 'больше' : 'меньше') + ', ' + n(asfed[1], 1) + ' кг вместо ' + n(asfed[0], 1) + ' кг: это ' + (more ? 'прибавило' : 'убавило') + ' ' + n(Math.abs(parts[1]), dec) + ' кг СВ.') +
      ' Итог: съеденное СВ ' + (total ? (total > 0 ? 'выросло' : 'снизилось') + ' с ' : 'почти не изменилось: было ') + n(dmi[0], dec) + (total ? ' до ' : ', стало ') + n(dmi[1], dec) + ' кг' +
      (total ? ' (' + (total > 0 ? '+' : '−') + n(Math.abs(pct), 1) + ' %)' : '') + '.';
  }

  function ruDate(iso) {
    if (!iso || typeof iso !== 'string') return '';
    var a = iso.split('-');
    return a.length === 3 ? a[2] + '.' + a[1] + '.' + a[0] : iso;
  }

  // ---------- погода ----------
  // Сутки погоды: [средняя, минимум, максимум, влажность], °C и %.
  function tempText(v) {
    var r = Math.round(v);
    return (r > 0 ? '+' : (r < 0 ? '−' : '')) + Math.abs(r) + '\u00A0°C';
  }
  // У сегодняшних суток часть часов ещё не прошла: там прогноз.
  function weatherText(w, forecast) {
    var bare = function (v) { return tempText(v).replace('\u00A0°C', ''); };
    return tempText(w[0]) + ' (от ' + bare(w[1]) + ' до ' + bare(w[2]) + ')' + (isNum(w[3]) ? ', влажность ' + w[3] + '\u00A0%' : '') + (forecast ? ', часть суток по прогнозу' : '');
  }
  // Поиск населённого пункта: «п.Омск», «г. Омск» и «омск» — одно и то же, «ё» и «е» не различаем.
  // places — строки places.json [номер, название, …] по убыванию числа жителей.
  var PLACE_KIND = /^(?:п\.? ?г\.? ?т|р\.? ?п|город|г|поселок|пос|п|село|с|деревня|дер|д|станица|ст|аул|хутор|х)(?:\. ?| )/;
  function findPlaces(places, query, limit) {
    var key = function (s) { return String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/[\s-]+/g, ' ').trim(); };
    var q = key(query).replace(PLACE_KIND, ''), hits = [[], [], []];
    if (q.length < 2) return { list: [], total: 0 };
    places.forEach(function (p) {
      var k = key(p[1]), at = k.indexOf(q);
      if (at >= 0) hits[k === q ? 0 : (at ? 2 : 1)].push(p);
    });
    var all = hits[0].concat(hits[1], hits[2]);
    return { list: all.slice(0, limit), total: all.length };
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

  // Промывка не в норме — одно правило для плитки «Главной» и «Диагностики». c — ответ manureCalc.
  function manureOff(c) { return c.verdict !== 'В норме' || c.starchHigh; }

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
  function groupInsights(group, data, st, opts) {
    var P = st.p, M = st.m, W = (st && st.w) || defaults().w, items = [];
    var optObj = typeof opts === 'string' ? { today: opts } : (opts || {});
    var todayStr = typeof optObj.today === 'string' ? optObj.today : '';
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
    var intakes;
    if (Array.isArray(optObj.intakesFixed)) {
      intakes = optObj.intakesFixed.filter(function (c) { return c && c.row && c.row.group === group && c.row.date; }).slice();
    } else if (Array.isArray(data.keplerDays) && data.keplerDays.length) {
      intakes = intakeFixed(data.intakes || [], data.keplerDays, st, data.events || [], todayStr)
        .filter(function (c) { return c && c.row && c.row.group === group && c.row.date; });
    } else {
      intakes = intakeAll((data.intakes || []).filter(function (r) { return r.group === group && r.date; }), st);
    }
    intakes.sort(function (a, b) { return a.row.date.localeCompare(b.row.date); });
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
        estimated: Boolean(last.row.headsSource === 'current' || last.row.fedEstimated || last.row.headsIncomplete || last.row.headsPartial)
      };
    };
    var lastFeed = feeds.length ? feeds[feeds.length - 1] : null;
    var lastIntake = null, lastIntakeAny = intakes.length ? intakes[intakes.length - 1] : null;
    for (var i = intakes.length - 1; i >= 0 && !lastIntake; i--) if (isNum(intakes[i].dmi)) lastIntake = intakes[i];
    var withRefs = null;
    for (var j = feeds.length - 1; j >= 0 && !withRefs; j--) if (feeds[j].c.sort) withRefs = feeds[j];
    var lastW = walks.length ? walks[walks.length - 1] : null;
    var lastM = mans.length ? mans[mans.length - 1] : null, prevM = mans.length > 1 ? mans[mans.length - 2] : null;
    var chain = { feed: lastFeed, refs: withRefs, intake: lastIntake, lastIntakeAny: lastIntakeAny, walk: lastW, manure: lastM };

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
    var r = { valid: false, check: '', method: method, crop: crop, storage: storage, group: grp, reps: [], tags: [] };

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

  // Правка замера с отметкой «внесено в Kepler»: держится ли отметка и какой «СВ в рационе» записать в замер.
  // was — {dm, rationDm} до правки, dm — новый процент, feedDm — процент корма в рационе сейчас, rationDm — поле формы.
  function dmEditMark(was, dm, feedDm, rationDm) {
    var tenth = function (x) { return Math.round(x * 10) / 10; };   // с такой точностью процент пишется корму
    var known = isNum(feedDm) && feedDm > 0;
    // Процент не менялся, или в Kepler уже не прежний (внесли новый или это более поздний замер).
    if (tenth(dm) === tenth(was.dm) || (known && tenth(feedDm) !== tenth(was.dm))) return { applied: true, rationDm: rationDm };
    // В Kepler остался прежний процент замера: корректировку считаем от него, если человек не вписал своё число.
    var untouched = isNum(rationDm) ? rationDm === was.rationDm : !isNum(was.rationDm);
    return { applied: false, rationDm: untouched ? tenth(was.dm) : rationDm };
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

  var EVENT_TYPES = [
    ['pit_layer', 'Новый слой ямы'],
    ['weather', 'Погода (дождь / жара)'],
    ['ration', 'Смена рациона'],
    ['knives', 'Заточка / замена ножей'],
    ['regroup', 'Перегруппировка'],
    ['equipment', 'Ремонт / сбой техники'],
    ['fix', 'Корректирующая мера']
  ];
  var EVENT_TYPE_LABEL = {};
  EVENT_TYPES.forEach(function (pair) { EVENT_TYPE_LABEL[pair[0]] = pair[1]; });

  function parseHmMin(hhmm) {
    if (typeof hhmm !== 'string') return null;
    var m = hhmm.trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    var hh = +m[1], mm = +m[2];
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
    return hh * 60 + mm;
  }

  function fmtHmMin(totalMin) {
    if (!isNum(totalMin)) return '';
    var m = ((Math.round(totalMin) % 1440) + 1440) % 1440;
    var hh = Math.floor(m / 60), mm = m % 60;
    return (hh < 10 ? '0' : '') + hh + ':' + (mm < 10 ? '0' : '') + mm;
  }

  function isoFromDayNum(dn) {
    if (!isNum(dn)) return '';
    var dt = new Date(dn * 86400000);
    var y = dt.getUTCFullYear(), m = dt.getUTCMonth() + 1, d = dt.getUTCDate();
    return y + '-' + (m < 10 ? '0' : '') + m + '-' + (d < 10 ? '0' : '') + d;
  }

  function dateListEndingAt(endIso, days) {
    var endDn = dayNum(endIso);
    var n = isNum(days) && days > 0 ? Math.round(days) : 14;
    if (!isNum(endDn)) return [];
    var out = [];
    for (var i = n - 1; i >= 0; i--) out.push(isoFromDayNum(endDn - i));
    return out;
  }

  function medianNum(arr) {
    var nums = (arr || []).filter(isNum).slice().sort(function (a, b) { return a - b; });
    if (!nums.length) return null;
    var mid = Math.floor(nums.length / 2);
    return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
  }

  function clusterUnloadSlots(unloadObs, firstAt, lastAt, extraTimes) {
    var mins = [];
    (unloadObs || []).forEach(function (o) {
      var occ = String((o && o.occ) || '');
      var hm = occ.length >= 16 ? occ.slice(11, 16) : occ;
      var m = parseHmMin(hm);
      if (isNum(m) && mins.indexOf(m) < 0) mins.push(m);
    });
    if (!mins.length && Array.isArray(extraTimes)) {
      extraTimes.forEach(function (t) {
        var m = parseHmMin(t);
        if (isNum(m) && mins.indexOf(m) < 0) mins.push(m);
      });
    }
    mins.sort(function (a, b) { return a - b; });
    if (!mins.length) {
      var m1 = parseHmMin(firstAt), m2 = parseHmMin(lastAt);
      var has2 = isNum(m2) && isNum(m1) && m2 !== m1 && m2 >= 720;
      var t1s = isNum(m1) ? fmtHmMin(m1) : '';
      var t2s = has2 ? fmtHmMin(m2) : '';
      var outT = [];
      if (t1s) outT.push(t1s);
      if (t2s) outT.push(t2s);
      return {
        t1: t1s,
        t2: t2s,
        times: outT,
        mealsCount: (t1s ? 1 : 0) + (t2s ? 1 : 0)
      };
    }
    var morning = mins.filter(function (m) { return m < 720; });
    var later = mins.filter(function (m) { return m >= 720; });
    var t1m = morning.length ? morning[0] : mins[0];
    var t2m = (later.length && later[0] !== t1m) ? later[0] : null;
    return {
      t1: fmtHmMin(t1m),
      t2: isNum(t2m) ? fmtHmMin(t2m) : '',
      times: mins.slice(0, 12).map(fmtHmMin),
      mealsCount: (morning.length ? 1 : 0) + (later.length ? 1 : 0) || 1
    };
  }

  function utf8ByteLen(str) {
    var s = String(str || '');
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(s).length;
    try { return unescape(encodeURIComponent(s)).length; } catch (e) { return s.length * 2; }
  }

  function _cleanHm(val) {
    var m = parseHmMin(val);
    return isNum(m) ? fmtHmMin(m) : '';
  }

  function _clampNum(val, lo, hi, dec) {
    if (!isNum(val)) return 0;
    var v = val < lo ? lo : (val > hi ? hi : val);
    if (dec === 0) return Math.round(v);
    var k = Math.pow(10, dec || 1);
    return Math.round(v * k) / k;
  }

  function _keplerStrictLimitsIssue(kd) {
    if (!kd || typeof kd !== 'object') return 'Пустой ответ сводки Kepler';
    var dateStr = String(kd.date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return 'Некорректная дата сводки Kepler';
    if (kd.incomplete) return 'Сводка Kepler помечена как неполная';
    var groups = Array.isArray(kd.groups) ? kd.groups : [];
    var batches = Array.isArray(kd.batches) ? kd.batches : [];
    if (groups.length > 100) return 'Сводка Kepler превышает лимит групп (' + groups.length + ' из 100)';
    if (batches.length > 120) return 'Сводка Kepler превышает лимит замесов (' + batches.length + ' из 120)';
    for (var i = 0; i < groups.length; i++) {
      var g = groups[i];
      if (!g || typeof g !== 'object') continue;
      var gid = String(g.gid || '');
      if (gid.length > 40) return 'Идентификатор группы Kepler превышает 40 символов (' + gid.length + ')';
      if (String(g.kn || '').length > 200 || String(g.g || g.kn || '').length > 200) {
        return 'Название группы Kepler превышает 200 символов';
      }
      if (Array.isArray(g.times)) {
        var validTimes = 0;
        g.times.forEach(function (tv) { if (_cleanHm(tv)) validTimes++; });
        if (validTimes > 12) return 'Сводка Kepler превышает лимит раздач группы (' + validTimes + ' из 12)';
      }
    }
    for (var j = 0; j < batches.length; j++) {
      var b = batches[j];
      if (!b || typeof b !== 'object') continue;
      var pid = String(b.pid || '');
      if (pid.length > 80) return 'Идентификатор замеса Kepler превышает 80 символов (' + pid.length + ')';
      if (String(b.mx || '').length > 200 || (b.op && String(b.op).length > 200)) {
        return 'Название миксера или механизатора в сводке Kepler превышает 200 символов';
      }
      var grps = Array.isArray(b.grps) ? b.grps : [];
      if (grps.length > 20) return 'Сводка Kepler превышает лимит групп замеса (' + grps.length + ' из 20)';
      for (var k = 0; k < grps.length; k++) {
        var dg = grps[k];
        if (!dg || typeof dg !== 'object') continue;
        var dgid = String(dg.gid || '');
        if (dgid.length > 40) return 'Идентификатор группы Kepler превышает 40 символов (' + dgid.length + ')';
        if (String(dg.kn || '').length > 200 || String(dg.g || dg.kn || '').length > 200) {
          return 'Название группы в раздаче замеса Kepler превышает 200 символов';
        }
      }
      var comps = Array.isArray(b.comps) ? b.comps : [];
      if (comps.length > 25) return 'Сводка Kepler превышает лимит компонентов замеса (' + comps.length + ' из 25)';
      for (var cIdx = 0; cIdx < comps.length; cIdx++) {
        var cp = comps[cIdx];
        if (cp && typeof cp === 'object' && typeof cp.name === 'string' && cp.name.length > 200) {
          return 'Название компонента замеса Kepler превышает 200 символов';
        }
      }
    }
    return '';
  }

  function _keplerRawIdIssue(unloadsRes) {
    if (!unloadsRes || typeof unloadsRes !== 'object') return 'Пустой ответ Kepler';
    var items = Array.isArray(unloadsRes.items) ? unloadsRes.items : [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it || typeof it !== 'object') continue;
      var gid = String(it.groupId || '');
      if (gid.length > 40) return 'Идентификатор группы Kepler превышает 40 символов (' + gid.length + ')';
    }
    var batches = Array.isArray(unloadsRes.batches) ? unloadsRes.batches : [];
    for (var j = 0; j < batches.length; j++) {
      var b = batches[j];
      if (!b || typeof b !== 'object') continue;
      var pid = String(b.processId || '');
      if (pid.length > 80) return 'Идентификатор замеса Kepler превышает 80 символов (' + pid.length + ')';
      var dls = Array.isArray(b.groupDeliveries) ? b.groupDeliveries : [];
      for (var k = 0; k < dls.length; k++) {
        var dl = dls[k];
        if (!dl || typeof dl !== 'object') continue;
        var dgid = String(dl.groupId || '');
        if (dgid.length > 40) return 'Идентификатор группы Kepler превышает 40 символов (' + dgid.length + ')';
      }
    }
    return '';
  }

  function sanitizeKeplerDayData(kd, maxBytes, strict) {
    if (!kd || typeof kd !== 'object') return null;
    var dateStr = String(kd.date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
    var tier = kd.tier === 'B' ? 'B' : 'A';
    var limit = strict ? 65536 : 63000;
    var target = (isNum(maxBytes) && maxBytes > 1024) ? Math.min(limit, Math.round(maxBytes)) : limit;
    var groups = Array.isArray(kd.groups) ? kd.groups : [];
    var batches = Array.isArray(kd.batches) ? kd.batches : [];
    var strictIssue = _keplerStrictLimitsIssue(kd);
    var incomplete = Boolean(strictIssue);
    if (strict && incomplete) return null;

    var groupsOut = [];
    groups.slice(0, 100).forEach(function (g) {
      if (!g || typeof g !== 'object') return;
      var ge = {
        gid: String(g.gid || '').slice(0, 40),
        kn: String(g.kn || '').slice(0, 200),
        g: String(g.g || g.kn || '').slice(0, 200),
        fed: _clampNum(g.fed, 0, 100000000, 1),
        n: _clampNum(g.n, 0, 1000000, 0),
        est: _clampNum(g.est, 0, 1000000, 0),
        sCov: _clampNum(g.sCov, 0, 1000000, 0),
        sTot: _clampNum(g.sTot, 0, 1000000, 0),
        iss: _clampNum(g.iss, 0, 1000000, 0)
      };
      if (isNum(g.unrecZero) && g.unrecZero > 0) ge.unrecZero = _clampNum(g.unrecZero, 0, 1000000, 0);
      if (isNum(g.bodies) && g.bodies > 0) ge.bodies = _clampNum(g.bodies, 0, 1000000, 0);
      if (isNum(g.plan) && g.plan > 0) {
        ge.plan = _clampNum(g.plan, 0, 100000000, 1);
        ge.planCov = _clampNum(g.planCov, 0, 100000000, 1);
        ge.planSrc = g.planSrc === 'norma' ? 'norma' : 'snapshot';
      }
      var t1 = _cleanHm(g.t1), t2 = _cleanHm(g.t2);
      if (t1) ge.t1 = t1;
      if (t2) ge.t2 = t2;
      if (Array.isArray(g.times)) {
        var cleanTimes = [];
        g.times.forEach(function (tv) {
          var h = _cleanHm(tv);
          if (h && cleanTimes.length < 12) cleanTimes.push(h);
        });
        if (cleanTimes.length) ge.times = cleanTimes;
      }
      groupsOut.push(ge);
    });

    var batchesOut = [];
    batches.slice(0, 120).forEach(function (b) {
      if (!b || typeof b !== 'object') return;
      var grpsOut = [];
      (Array.isArray(b.grps) ? b.grps : []).slice(0, 20).forEach(function (dg) {
        if (!dg || typeof dg !== 'object') return;
        var outD = {
          gid: String(dg.gid || '').slice(0, 40),
          kn: String(dg.kn || '').slice(0, 200),
          g: String(dg.g || dg.kn || '').slice(0, 200),
          rawKg: _clampNum(dg.rawKg, 0, 100000000, 1),
          effKg: _clampNum(dg.effKg, 0, 100000000, 1),
          est: Boolean(dg.est)
        };
        if (isNum(dg.planKg) && dg.planKg > 0) outD.planKg = _clampNum(dg.planKg, 0, 100000000, 1);
        var dt = _cleanHm(dg.t);
        if (dt) outD.t = dt;
        grpsOut.push(outD);
      });
      var be = {
        pid: String(b.pid || '').slice(0, 80),
        mx: String(b.mx || '').slice(0, 200),
        loadKg: _clampNum(b.loadKg, 0, 100000000, 1),
        unlKg: _clampNum(b.unlKg, 0, 100000000, 1),
        effUnlKg: _clampNum(b.effUnlKg, 0, 100000000, 1),
        loadsCnt: _clampNum(b.loadsCnt, 0, 1000, 0),
        zeroCnt: _clampNum(b.zeroCnt, 0, 1000, 0),
        iss: _clampNum(b.iss, 0, 1000, 0),
        grps: grpsOut
      };
      if (b.op) {
        be.op = String(b.op).slice(0, 200);
        if (b.opSrc === 'kepler' || b.opSrc === 'sift' || b.opSrc === 'shift') be.opSrc = b.opSrc;
      }
      if (isNum(b.planKg) && b.planKg > 0) be.planKg = _clampNum(b.planKg, 0, 100000000, 1);
      if (isNum(b.fill) && b.fill >= 0) be.fill = _clampNum(b.fill, 0, 300, 1);
      if (isNum(b.mixMin) && b.mixMin >= 0 && b.mixMin <= 1440) be.mixMin = _clampNum(b.mixMin, 0, 1440, 1);
      var t0 = _cleanHm(b.t0), bt1 = _cleanHm(b.t1), bt2 = _cleanHm(b.t2);
      if (t0) be.t0 = t0;
      if (bt1) be.t1 = bt1;
      if (bt2 && bt2 !== bt1) be.t2 = bt2;
      if (Array.isArray(b.comps) && b.comps.length) {
        var compsOut = [];
        b.comps.slice(0, 25).forEach(function (cp) {
          if (!cp || typeof cp !== 'object' || typeof cp.name !== 'string') return;
          compsOut.push({
            name: cp.name.slice(0, 200),
            plan: _clampNum(cp.plan, 0, 100000000, 1),
            fact: _clampNum(cp.fact, 0, 100000000, 1),
            tol: _clampNum(cp.tol, 0, 100, 1)
          });
        });
        if (compsOut.length) be.comps = compsOut;
      }
      batchesOut.push(be);
    });

    var out = { date: dateStr, tier: tier, groups: groupsOut, batches: batchesOut };
    var sizeOf = function () { return utf8ByteLen(JSON.stringify(out)); };
    if (strict) return sizeOf() <= target ? out : null;
    if (sizeOf() > Math.min(58000, target)) incomplete = true;
    if (incomplete) out.incomplete = true;
    if (sizeOf() > Math.min(58000, target)) {
      out.batches.forEach(function (be) { delete be.comps; });
    }
    if (sizeOf() > Math.min(58000, target)) {
      out.batches.forEach(function (be) {
        be.grps.forEach(function (dg) { delete dg.kn; });
      });
    }
    if (sizeOf() > Math.min(60000, target)) {
      out.groups.forEach(function (ge) { delete ge.kn; });
    }
    if (sizeOf() > Math.min(62000, target)) {
      out.batches.forEach(function (be) { be.grps = be.grps.slice(0, 6); });
    }
    while (sizeOf() > target && out.batches.length > 0) {
      var cut = Math.max(1, Math.floor(out.batches.length * 0.2));
      out.batches = out.batches.slice(0, Math.max(0, out.batches.length - cut));
    }
    while (sizeOf() > target && out.groups.length > 0) {
      var cutG = Math.max(1, Math.floor(out.groups.length * 0.2));
      out.groups = out.groups.slice(0, Math.max(0, out.groups.length - cutG));
    }
    return out;
  }

  function _assembleKeplerDayRaw(unloadsRes, st, sessionsForDate) {
    var cfg = st || defaults();
    var kgMap = cfg.keplerGroups || {};
    var shiftOp = String((cfg.shiftMap && cfg.shiftMap[unloadsRes.date]) || '').trim();
    var siftOpsByMixer = {};
    (sessionsForDate || []).forEach(function (s) {
      var mx = String((s && s.mixer) || '').trim(), op = String((s && s.oper) || '').trim();
      if (mx && op && !siftOpsByMixer[mixerKey(mx)]) siftOpsByMixer[mixerKey(mx)] = op;
    });
    var resolveLocal = function (gid, kn) {
      var rec = kgMap[String(gid)];
      if (rec && typeof rec === 'object') {
        if (rec.enabled === false) return '';
        return String(rec.localGroup || '').trim() || matchKeplerGroupToLocal(kn, cfg.groups);
      }
      if (isKeplerWarehouseName(kn)) return '';
      return matchKeplerGroupToLocal(kn, cfg.groups) || String(kn || '').trim();
    };
    var groupsOut = [];
    (unloadsRes.items || []).forEach(function (it) {
      var gid = String(it.groupId || ''), kn = String(it.keplerName || '');
      var loc = resolveLocal(gid, kn);
      if (!loc && !kgMap[gid] && isKeplerWarehouseName(kn)) return;
      var slots = clusterUnloadSlots(it.unloadObs, it.firstAt, it.lastAt, it.unloadTimes);
      var ge = {
        gid: gid, kn: kn, g: loc || kn,
        fed: Math.round((it.fedKg || 0) * 10) / 10,
        n: Math.round(it.unloadCount || 0),
        est: Math.round(it.estimatedCount || 0),
        sCov: Math.round(it.snapCoveredUnloads || 0),
        sTot: Math.round((it.snapCoveredUnloads || 0) + (it.snapMissingUnloads || 0)),
        iss: Math.round(it.issuesCount || 0)
      };
      if (isNum(it.unrecoveredZeroCount) && it.unrecoveredZeroCount > 0) ge.unrecZero = Math.round(it.unrecoveredZeroCount);
      if (isNum(it.bodies) && it.bodies > 0) ge.bodies = Math.round(it.bodies);
      if (isNum(it.plannedKg) && it.plannedKg > 0) {
        ge.plan = Math.round(it.plannedKg * 10) / 10;
        ge.planCov = Math.round((it.planCoveredKg || 0) * 10) / 10;
        ge.planSrc = it.planSource || 'snapshot';
      }
      if (slots.t1) ge.t1 = slots.t1;
      if (slots.t2) ge.t2 = slots.t2;
      if (slots.times && slots.times.length) ge.times = slots.times;
      groupsOut.push(ge);
    });
    var batchesOut = (unloadsRes.batches || []).map(function (b) {
      var mx = localMixer(b.mixerName, cfg);
      var op = String(b.operator || '').trim();
      var opSrc = op ? 'kepler' : '';
      if (!op && siftOpsByMixer[mixerKey(mx)]) { op = siftOpsByMixer[mixerKey(mx)]; opSrc = 'sift'; }
      else if (!op && shiftOp) { op = shiftOp; opSrc = 'shift'; }
      var grpsOut = (b.groupDeliveries || []).map(function (dl) {
        var gid = String(dl.groupId || ''), kn = String(dl.keplerName || '');
        var outD = {
          gid: gid, kn: kn, g: resolveLocal(gid, kn) || kn,
          rawKg: Math.round((dl.rawKg || 0) * 10) / 10, effKg: Math.round((dl.effKg || 0) * 10) / 10,
          est: Boolean(dl.estimated)
        };
        if (isNum(dl.plannedKg) && dl.plannedKg > 0) outD.planKg = Math.round(dl.plannedKg * 10) / 10;
        if (dl.time && isNum(parseHmMin(dl.time))) outD.t = dl.time;
        return outD;
      });
      var be = {
        pid: String(b.processId || ''), mx: mx,
        loadKg: Math.round((b.loadKg || 0) * 10) / 10,
        unlKg: Math.round((isNum(b.rawUnloadedKg) ? b.rawUnloadedKg : (b.unloadedKg || 0)) * 10) / 10,
        effUnlKg: Math.round((b.unloadedKg || 0) * 10) / 10,
        loadsCnt: Math.round(b.loadsCount || 0),
        zeroCnt: Math.round(b.zeroCount || 0),
        iss: Math.round(b.issuesCount || 0),
        grps: grpsOut
      };
      if (op) { be.op = op; be.opSrc = opSrc; }
      if (isNum(b.plannedKg) && b.plannedKg > 0) be.planKg = Math.round(b.plannedKg * 10) / 10;
      if (isNum(b.fillPct)) be.fill = Math.round(b.fillPct * 10) / 10;
      if (isNum(b.mixMin)) be.mixMin = Math.round(b.mixMin * 10) / 10;
      if (b.firstLoadAt && isNum(parseHmMin(b.firstLoadAt))) be.t0 = b.firstLoadAt;
      if (b.firstAt && isNum(parseHmMin(b.firstAt))) be.t1 = b.firstAt;
      if (b.lastAt && isNum(parseHmMin(b.lastAt)) && b.lastAt !== b.firstAt) be.t2 = b.lastAt;
      if (Array.isArray(b.components) && b.components.length) be.comps = b.components;
      return be;
    });
    return {
      date: unloadsRes.date,
      tier: unloadsRes.tier || (batchesOut.some(function (b) { return b.comps && b.comps.length; }) ? 'B' : 'A'),
      groups: groupsOut,
      batches: batchesOut
    };
  }

  function keplerDayIssue(unloadsRes, st, sessionsForDate) {
    if (!unloadsRes || !unloadsRes.date) return 'Некорректная дата сводки Kepler';
    if (unloadsRes.leftoversIncomplete) return 'Kepler не вернул все страницы данных по остаткам';
    if (unloadsRes.missingSnapshots || unloadsRes.invalidRows || unloadsRes.mixerWarning || unloadsRes.incomplete) {
      return 'Kepler вернул неполные данные за день';
    }
    var idIssue = _keplerRawIdIssue(unloadsRes);
    if (idIssue) return idIssue;
    var raw = _assembleKeplerDayRaw(unloadsRes, st, sessionsForDate);
    var limIssue = _keplerStrictLimitsIssue(raw);
    if (limIssue) return limIssue;
    if (!sanitizeKeplerDayData(raw, null, true)) {
      return 'Размер суточной сводки Kepler превышает 64 КиБ';
    }
    return '';
  }

  function buildKeplerDayData(unloadsRes, st, sessionsForDate) {
    if (!unloadsRes || !unloadsRes.date || unloadsRes.incomplete || unloadsRes.leftoversIncomplete ||
        unloadsRes.missingSnapshots || unloadsRes.mixerWarning) return null;
    if (_keplerRawIdIssue(unloadsRes)) return null;
    return sanitizeKeplerDayData(_assembleKeplerDayRaw(unloadsRes, st, sessionsForDate), null, true);
  }

  // ---------- график смен ----------
  // Одна смена в сутки на миксере: запись shift = {date, crew: {миксер: механизатор}}.
  function mixerKey(name) { return String(name || '').trim().toLowerCase().replace(/\s+/g, ' '); }
  // Название миксера в программе. Kepler присылает своё и после того, как миксер здесь переименовали.
  function localMixer(name, st) {
    var al = (st && st.mixerAliases) || {};
    return String(name || '').split(',').map(function (x) {
      var k = mixerKey(x);
      return Object.prototype.hasOwnProperty.call(al, k) ? al[k] : x.trim();
    }).filter(Boolean).join(', ');
  }
  function shiftCrewMap(shiftsRaw, st) {
    var map = {};
    (shiftsRaw || []).forEach(function (r) {
      var d = (r && r.data) ? r.data : r;
      if (!d || !d.date || !d.crew || typeof d.crew !== 'object') return;
      Object.keys(d.crew).forEach(function (mx) {
        var op = String(d.crew[mx] || '').trim(), mk = mixerKey(localMixer(mx, st));
        if (!op || !mk || (mk !== mixerKey(mx) && map[d.date] && map[d.date][mk])) return;
        if (!map[d.date]) map[d.date] = {};
        map[d.date][mk] = op;
      });
    });
    return map;
  }
  // Механизатор по дате и миксеру. «Хозяин 18, Koblik 18» относим к человеку, только если на обоих миксерах работал он.
  function shiftOperFor(crewMap, dIso, mixer) {
    var day = crewMap && crewMap[dIso];
    if (!day) return '';
    var names = String(mixer || '').split(',').map(mixerKey).filter(Boolean);
    if (!names.length) return '';
    var op = day[names[0]] || '';
    return op && names.every(function (n) { return day[n] === op; }) ? op : '';
  }
  // Сколько смен схемы уже отработано к дню fromIso — чтобы продолжить чередование, а не начать его заново.
  // days = {дата: механизатор} этого миксера.
  function shiftPhase(days, fromIso, first, second, run) {
    var a = dayNum(fromIso), n = isNum(run) && run > 0 ? Math.round(run) : 0;
    if (!isNum(a) || !n || !first) return 0;
    var at = function (d) { return String(days[isoFromDayNum(d)] || ''); };
    var last = at(a - 1), k = 1;
    if (last !== first && last !== (second || '')) return 0;
    while (k <= n && at(a - 1 - k) === last) k++;
    if (last === first) return Math.min(k, n);
    if (!last && (k > n || at(a - 1 - k) !== first)) return 0;           // пустые дни — не выходные по схеме, а конец графика
    return k >= n ? 0 : n + k;
  }
  // Заполнение графика по схеме: run смен подряд работает первый, затем столько же — сменщик (или никто: oper = '').
  function shiftPattern(fromIso, toIso, first, second, run, phase) {
    var a = dayNum(fromIso), b = dayNum(toIso), out = [];
    if (!isNum(a) || !isNum(b) || b < a || !first) return out;
    var n = isNum(run) && run > 0 ? Math.round(run) : 0;
    for (var d = a; d <= b; d++) {
      var isFirst = !n || Math.floor((d - a + (phase || 0)) / n) % 2 === 0;
      out.push({ date: isoFromDayNum(d), oper: isFirst ? first : (second || '') });
    }
    return out;
  }

  // Доля годных. 100 — только когда нарушений нет, 0 — только когда годных нет совсем: округление этого не скрывает.
  function keplerPct(n, total) {
    if (!total) return null;
    var p = Math.round(n / total * 100);
    return n < total && p > 99 ? 99 : (n > 0 && p < 1 ? 1 : p);
  }

  // errPct пуст, когда сравнивать нечего: вес неизвестен, нормы нет или показания весов отвергнуты правкой в ведомости.
  function keplerMeasuredDelivery(badScales, delivery) {
    return !badScales && !delivery.approx && delivery.errPct !== null;
  }

  // Составу из замеса со сбоем весов не верим ни в показателе дозировки, ни в доске смен.
  function keplerComps(batch) { return batch.hasSensorIssue ? [] : batch.components; }

  function keplerBatchViolations(entry, deliveries, components) {
    var out = [];
    var add = function (code, level, text) { out.push({ code: code, level: level, text: text }); };
    if (entry.bad) {
      add('SCALES', 'bad', 'Весы ошиблись: загружено ' + diagKg(entry.loadKg) + ' кг, выгружено ' + diagKg(entry.unlKg) + ' кг');
    } else {
      if (entry.kind === 'check') {
        add('CHECK', 'warn', 'Выгружено ' + fmt(entry.unlKg / entry.loadKg * 100, 1) + ' % загруженного (' + diagKg(entry.unlKg) + ' из ' + diagKg(entry.loadKg) + ' кг)');
      }
      var overload = diagOverloadReason(entry.fill, 1);
      if (overload) add('FILL', overload.level, overload.text);
    }
    deliveries.forEach(function (d) {
      var diff = d.effKg - d.planKg;
      if (keplerMeasuredDelivery(entry.bad, d) && diagPlanOutside(d.planKg, Math.abs(diff))) {
        add('PLAN', 'bad', d.group + ': ' + (diff < 0 ? 'недодали ' : 'дали лишние ') + diagKg(Math.abs(diff)) +
          ' кг. Дали ' + diagKg(d.effKg) + ' кг при норме ' + diagKg(d.planKg) + ' кг (' + signed(d.errPct, 1) + ' %)');
      }
      var shift = diagShiftReason(d.shiftMin, d.slot, d.planSlotsCount, d.time);
      if (shift) add(shift.code, shift.level, d.group + ': ' + shift.text);
    });
    components.forEach(function (c) {
      if (Math.abs(c.errPct) > c.tol) {
        add('COMP', 'warn', c.name + ': отклонение ' + signed(c.errPct, 1) + ' % (' + signed(c.diff, 1) + ' кг), допуск ±' + fmt(c.tol, 1) + ' %');
      }
    });
    return out.sort(function (a, b) { return DIAG_RANK[a.level] - DIAG_RANK[b.level] || KEPLER_VIOL_ORDER.indexOf(a.code) - KEPLER_VIOL_ORDER.indexOf(b.code); });
  }

  var KEPLER_VIOL_ORDER = ['SCALES', 'CHECK', 'PLAN', 'FILL', 'SHIFT', 'COMP'];

  // Номер замеса в отчёте: по нему идёт порядок замесов, а значит и то, чей миксер показывает клетка за день.
  function diagBatchId(batch, date, i) { return String(batch.pid || date + '#' + i); }

  function analyzeKeplerPeriod(keplerDaysRaw, sessionsRaw, intakesRaw, st, opts, context) {
    var cfg = st || defaults();
    var o = opts || {};
    var daysN = (o.days === 7 || o.days === 30) ? o.days : 14;
    var crewMap = shiftCrewMap(o.shifts, cfg);
    var keplerList = (keplerDaysRaw || []).map(function (r) { return (r && r.data) ? r.data : r; }).filter(function (d) { return d && d.date; });
    var sessions = (sessionsRaw || []).map(function (r) { return (r && r.data) ? r.data : r; }).filter(function (d) { return d && d.date && (d.kind || 'TMR') === 'TMR'; });
    var intakes = (intakesRaw || []).map(function (r) { return (r && r.data) ? r.data : r; }).filter(function (d) { return d && d.date; });

    var allDates = [];
    keplerList.forEach(function (d) { allDates.push(d.date); });
    if (!allDates.length) {
      intakes.forEach(function (d) { allDates.push(d.date); });
      sessions.forEach(function (d) { allDates.push(d.date); });
    }
    allDates.sort();
    var anchorDate = o.endDate || (allDates.length ? allDates[allDates.length - 1] : '');
    var dates = anchorDate ? dateListEndingAt(anchorDate, daysN) : [];
    var dateSet = {};
    dates.forEach(function (d) { dateSet[d] = true; });

    var groupAllowed = keplerReportGroups(cfg);
    var groups = context ? context.groups : (cfg.groups || []).slice();
    if (!context) {
      intakes.concat(sessions).forEach(function (row) {
        if (dateSet[row.date] && row.group && groups.indexOf(row.group) < 0) groups.push(row.group);
      });
      groups = groups.filter(groupAllowed);
      var events = (o.events || []).map(function (row) { return row && row.data ? row.data : row; }).filter(Boolean);
      context = diagFeedContext(keplerList, cfg, groups, intakes, events, o.today || o.todayIso || '');
    }
    var kDayMap = {};
    var incompleteSet = new Set(keplerList.filter(function (d) { return d.incomplete; }).map(function (d) { return d.date; }));
    var incompleteDates = dates.filter(function (d) { return incompleteSet.has(d); });
    keplerList.forEach(function (d) { if (dateSet[d.date] && !d.incomplete) kDayMap[d.date] = d; });
    // В «Кормоцехе» есть и группы, известные только по Kepler; в клетки «Диагностики» они не идут.
    var reportGroups = groups.slice();
    Object.keys(context.model).forEach(function (d) {
      Object.keys(context.model[d].feeds).forEach(function (g) {
        if (reportGroups.indexOf(g) < 0) reportGroups.push(g);
      });
    });

    // Карта просевов TMR по (date|group) и (date|mixer) для ср. CV и атрибуции смены
    var siftByDM = {}, siftByDG = {};
    sessions.forEach(function (s) {
      if (!dateSet[s.date] || (s.group && !groupAllowed(s.group))) return;
      var sc = sessionCalc(s, cfg);
      if (sc.n <= 0) return;
      if (s.mixer) {
        var km = s.date + '|' + mixerKey(s.mixer);
        if (!siftByDM[km]) siftByDM[km] = [];
        siftByDM[km].push({ s: s, c: sc });
      }
      if (s.group) {
        var kg = s.date + '|' + s.group;
        if (!siftByDG[kg]) siftByDG[kg] = [];
        siftByDG[kg].push({ s: s, c: sc });
      }
    });

    var batches = [];
    var hasCompsAny = false;
    dates.forEach(function (dIso) {
      var day = context.model[dIso];
      if (!day) return;
      day.batches.forEach(function (entry, i) {
        if (!entry.recips.length) return;
        var b = entry.source, mx = entry.mixer;
        var op = String(b.op || '').trim();
        var opSrc = b.opSrc || (op ? 'kepler' : '');
        var dmHits = siftByDM[dIso + '|' + mixerKey(mx)] || [];
        var planOp = shiftOperFor(crewMap, dIso, mx);
        if (planOp) { op = planOp; opSrc = 'plan'; }
        if (!op && dmHits.length && dmHits[0].s.oper) { op = dmHits[0].s.oper; opSrc = 'sift'; }
        if (!op && cfg.shiftMap && cfg.shiftMap[dIso]) { op = String(cfg.shiftMap[dIso]); opSrc = 'shift'; }
        if (!op) { op = 'Смена ' + dIso.slice(8); opSrc = 'date'; }

        var grps = entry.recips.map(function (r) {
          var daily = diagDailyFeed(context, r.group, dIso);
          var f = daily.feed, shift = daily.shifts[r.slot], times = f.usualTimes;
          var known = r.kg !== null;
          // Весы под вопросом, а раздачу за день исправили в ведомости: их показание — не недодача
          var rejected = entry.kind === 'check' && f.manual;
          var errPct = known && !rejected && r.planKg > 0 ? (r.kg - r.planKg) / r.planKg * 100 : null;
          return {
            group: r.group, effKg: r.kg, keplerKg: r.keplerKg,
            planKg: r.planKg || null, errPct: isNum(errPct) ? Math.round(errPct * 10) / 10 : null,
            unknown: !known, approx: known && r.est,
            time: fmtHmMin(r.at), usualTime: times[r.slot] || '', shiftMin: isNum(shift) ? shift : null,
            slot: r.slot,
            missedSlots: diagHas(daily.reasons, 'MISSED') ? f.usualN - f.n : 0, planSlotsCount: f.usualN,
            onTime: isNum(shift) && !diagShiftLevel(shift), hasSchedEval: isNum(shift)
          };
        });

        var cvVals = [];
        grps.forEach(function (dg) {
          (siftByDG[dIso + '|' + dg.group] || []).forEach(function (x) {
            if (isNum(x.c.worst)) cvVals.push(x.c.worst);
          });
        });
        if (!cvVals.length) dmHits.forEach(function (x) { if (isNum(x.c.worst)) cvVals.push(x.c.worst); });
        var avgCv = cvVals.length ? mean(cvVals) : null;

        var comps = Array.isArray(b.comps) ? b.comps.map(function (cp) {
          var p = cp.plan || 0, f = cp.fact || 0;
          var ePct = p > 0 ? Math.round(((f / p) - 1) * 1000) / 10 : 0;
          return { name: cp.name, plan: p, fact: f, diff: Math.round((f - p) * 10) / 10, errPct: ePct, tol: cp.tol || 2.0 };
        }) : [];
        if (comps.length) hasCompsAny = true;

        batches.push({
          id: diagBatchId(b, dIso, i), date: dIso, mixer: mx, oper: op, opSrc: opSrc,
          groupLabel: grps.map(function (x) { return x.group; }).join(' + ') || '—',
          sharedCount: grps.length,
          loadKg: entry.loadKg, unlKg: entry.unlKg,
          effUnlKg: grps.reduce(function (sum, dl) { return sum + dl.effKg; }, 0),
          planKg: grps.reduce(function (sum, dl) { return sum + (dl.planKg || 0); }, 0) || null,
          fillPct: entry.fill, mixMin: entry.mixMin, t1: b.t1 || '',
          weightKind: entry.kind, hasSensorIssue: entry.bad,
          viol: keplerBatchViolations(entry, grps, comps),
          cv: isNum(avgCv) ? Math.round(avgCv * 10) / 10 : null,
          deliveries: grps, components: comps
        });
      });
    });

    // Fallback: если keplerDays ещё не подтянуты, собираем сводку по имеющимся intake + session с миксерами
    var fallbackFromIntake = !dates.some(function (d) {
      return kDayMap[d] && (kDayMap[d].batches || []).length;
    });
    if (fallbackFromIntake) {
      var seenFB = {};
      intakes.forEach(function (rw) {
        if (!dateSet[rw.date] || !rw.mixer || !groupAllowed(rw.group)) return;
        var keyFB = rw.date + '|' + rw.mixer + '|' + rw.group;
        if (seenFB[keyFB]) return;
        seenFB[keyFB] = true;
        var dmH = siftByDG[rw.date + '|' + rw.group] || siftByDM[rw.date + '|' + mixerKey(rw.mixer)] || [];
        var planOpFb = shiftOperFor(crewMap, rw.date, rw.mixer);
        var siftOpFb = '';
        (siftByDM[rw.date + '|' + mixerKey(rw.mixer)] || []).forEach(function (x) { if (!siftOpFb && x.s.oper) siftOpFb = x.s.oper; });
        // «Koblik 18, Хозяин 18» и «Хозяин 18, Koblik 18» — одна и та же пара миксеров.
        var mxFb = String(rw.mixer).split(',').map(function (x) { return x.trim(); }).filter(Boolean).sort().join(', ');
        var grpSift = dmH[0] && (!dmH[0].s.mixer || mixerKey(dmH[0].s.mixer) === mixerKey(rw.mixer)) ? dmH[0].s.oper : '';
        var op = planOpFb || siftOpFb || grpSift || '—';
        batches.push({
          id: 'IN-' + rw.date.slice(5) + '-' + rw.group, date: rw.date, mixer: mxFb,
          oper: op, opSrc: planOpFb ? 'plan' : (op !== '—' ? 'sift' : ''),
          groupLabel: rw.group, sharedCount: 1,
          loadKg: rw.batchKg || rw.fed || 0, unlKg: rw.fed || 0, effUnlKg: rw.fed || 0, planKg: null,
          fillPct: isNum(rw.mixerFillPct) ? rw.mixerFillPct : null,
          mixMin: null, t1: '', hasSensorIssue: Boolean(rw.fedEstimated),
          cv: (dmH[0] && isNum(dmH[0].c.worst)) ? Math.round(dmH[0].c.worst * 10) / 10 : null,
          deliveries: [{
            group: rw.group, effKg: rw.fed || 0, planKg: null, errPct: null,
            approx: Boolean(rw.fedEstimated), unknown: false,
            time: '', usualTime: '', shiftMin: null, slot: null
          }],
          components: [], viol: [], weightKind: null
        });
      });
    }

    var detectedTier = hasCompsAny ? 'B' : 'A';
    var activeTier = o.forceTierA ? 'A' : detectedTier;
    var filtered = batches.filter(function (b) {
      if (o.oper === '—' ? (b.oper !== '—' && b.opSrc !== 'date') : (o.oper && o.oper !== 'all' && b.oper !== o.oper)) return false;
      if (o.date && b.date !== o.date) return false;
      if (o.mixer && o.mixer !== 'all' && b.mixer !== o.mixer) return false;
      return true;
    }).sort(function (a, b) { return b.date.localeCompare(a.date) || b.id.localeCompare(a.id); });

    var compTot = 0, compOk = 0, delivTot = 0, delivOk = 0, delivAbs = 0;
    var schedTot = 0, schedOk = 0, maxDelay = 0, missedCnt = 0, missedNone = 0;
    var fillTot = 0, fillSum = 0, fillOver = 0, sensorCnt = 0, checkCnt = 0;
    var compMap = {}, grpPlanMap = {}, daySchedMap = {}, selectedFeeds = {};
    var boardOper = {}, boardMixer = {}, boardCrew = {}, boardShift = {};

    var scheduleDay = function (date) {
      return daySchedMap[date] || (daySchedMap[date] = {
        date: date, delayT1: 0, delayT2: 0, groupT1: '', groupT2: '', missedT2: false, missedT2Groups: []
      });
    };

    var updBoard = function (map, key, b) {
      if (!map[key]) {
        map[key] = {
          key: key, date: b.date, mixer: b.mixer || '—', oper: b.oper || '—', days: {}, kg: 0,
          n: 0, compOk: 0, compTot: 0, delivOk: 0, delivTot: 0, fillTot: 0, fillSum: 0,
          schOk: 0, schTot: 0, schBad: 0, cvSum: 0, cvCnt: 0, missed: {}, sensor: 0, unknown: 0
        };
      }
      var r = map[key];
      r.n++;
      r.days[b.date] = true;
      r.kg += b.effUnlKg || 0;
      if (b.hasSensorIssue) r.sensor++;
      if ((!b.hasSensorIssue || fallbackFromIntake) && isNum(b.fillPct)) {
        r.fillTot++;
        r.fillSum += b.fillPct;
      }
      if (isNum(b.cv)) { r.cvSum += b.cv; r.cvCnt++; }
      b.deliveries.forEach(function (dl) {
        if (dl.missedSlots) r.missed[dl.group + '|' + b.date] = true;
        if (dl.unknown) r.unknown++;
        if (dl.hasSchedEval) { r.schTot++; if (dl.onTime) r.schOk++; if (diagShiftLevel(dl.shiftMin) === 'bad') r.schBad++; }
        if (keplerMeasuredDelivery(b.hasSensorIssue, dl)) {
          r.delivTot++;
          if (!diagPlanOutside(dl.planKg, Math.abs(dl.effKg - dl.planKg))) r.delivOk++;
        }
      });
      keplerComps(b).forEach(function (c) { r.compTot++; if (Math.abs(c.errPct) <= c.tol) r.compOk++; });
    };

    batches.forEach(function (b) {
      updBoard(boardMixer, b.mixer || '—', b);
      // «Смена 05» — подпись по дате, а не человек: в сравнении людей это «не указан».
      var known = b.opSrc === 'date' ? Object.assign({}, b, { oper: '—' }) : b;
      updBoard(boardOper, known.oper || '—', known);
      updBoard(boardCrew, (b.mixer || '—') + '|' + (known.oper || '—'), known);
      updBoard(boardShift, b.date + '|' + (b.mixer || '—'), known);
    });

    filtered.forEach(function (b) {
      if ((!b.hasSensorIssue || fallbackFromIntake) && isNum(b.fillPct)) {
        fillTot++;
        fillSum += b.fillPct;
        if (diagOverloadReason(b.fillPct, 1)) fillOver++;
      }
      if (b.hasSensorIssue) sensorCnt++;
      if (b.weightKind === 'check') checkCnt++;
      b.deliveries.forEach(function (dl) {
        selectedFeeds[dl.group + '|' + b.date] = true;
        if (dl.hasSchedEval) {
          schedTot++;
          if (dl.onTime) schedOk++;
          if (Math.abs(dl.shiftMin) > Math.abs(maxDelay)) maxDelay = dl.shiftMin;
          var point = scheduleDay(b.date);
          if (dl.slot === 0 && (!point.groupT1 || Math.abs(dl.shiftMin) > Math.abs(point.delayT1))) {
            point.delayT1 = dl.shiftMin;
            point.groupT1 = dl.group;
          }
          if (dl.slot === 1 && (!point.groupT2 || Math.abs(dl.shiftMin) > Math.abs(point.delayT2))) {
            point.delayT2 = dl.shiftMin;
            point.groupT2 = dl.group;
          }
        }
        if (keplerMeasuredDelivery(b.hasSensorIssue, dl)) {
          var diff = Math.abs(dl.effKg - dl.planKg);
          delivTot++;
          if (!diagPlanOutside(dl.planKg, diff)) delivOk++;
          delivAbs += diff / dl.planKg * 100;
        }
        if (!fallbackFromIntake && (b.hasSensorIssue || dl.planKg > 0)) {
          var gp = grpPlanMap[dl.group] || (grpPlanMap[dl.group] = { group: dl.group, plan: 0, fact: 0, unmeasured: 0 });
          // Сюда же раздача, чьё показание весов отвергнуто правкой в ведомости: сравнивать с нормой нечего
          if (b.hasSensorIssue || dl.errPct === null) gp.unmeasured++;
          else { gp.plan += dl.planKg; gp.fact += dl.effKg; }
        }
      });
      keplerComps(b).forEach(function (c) {
        compTot++;
        if (Math.abs(c.errPct) <= c.tol) compOk++;
        var cs = compMap[c.name] || (compMap[c.name] = { name: c.name, tol: c.tol, errs: [], diffKg: 0 });
        cs.errs.push(c.errPct);
        cs.diffKg += c.diff;
      });
    });

    var limited = (o.oper && o.oper !== 'all') || (o.mixer && o.mixer !== 'all');
    dates.forEach(function (d) {
      if ((o.date && o.date !== d) || !context.model[d]) return;
      reportGroups.forEach(function (g) {
        if (!groupAllowed(g) || (limited && !selectedFeeds[g + '|' + d])) return;
        var daily = diagDailyFeed(context, g, d), f = daily.feed;
        if (!diagHas(daily.reasons, 'MISSED')) return;
        missedCnt++;
        if (!f.n) missedNone++;   // корм не привезли ни разу: у такого пропуска нет ни замеса, ни смены
        if (f.usualN >= 2 && f.n < 2) {
          var point = scheduleDay(d);
          point.missedT2 = true;
          point.missedT2Groups.push(g);
        }
      });
    });

    var finishBoard = function (m) {
      return Object.keys(m).map(function (k) {
        var r = m[k];
        return {
          key: r.key, n: r.n,
          date: r.date, mixer: r.mixer, oper: r.oper,
          shifts: Object.keys(r.days).length, kg: Math.round(r.kg), missed: Object.keys(r.missed).length, sensor: r.sensor,
          shiftedCount: r.schTot - r.schOk, shiftedBad: r.schBad, unknownCount: r.unknown,
          avgFill: r.fillTot ? Math.round(r.fillSum / r.fillTot) : null,
          accPct: activeTier === 'B' ? keplerPct(r.compOk, r.compTot) : keplerPct(r.delivOk, r.delivTot),
          delivOkPct: keplerPct(r.delivOk, r.delivTot),
          avgCv: r.cvCnt ? Math.round(r.cvSum / r.cvCnt * 10) / 10 : null
        };
      }).sort(function (a, b) { return b.n - a.n || String(a.key).localeCompare(String(b.key), 'ru'); });
    };

    var coveredDays = dates.filter(function (d) { return Boolean(kDayMap[d]); });
    var missingDates = dates.filter(function (d) { return !kDayMap[d]; });

    return {
      dates: dates, coveredDays: coveredDays, missingDates: missingDates, incompleteDates: incompleteDates, fallbackFromIntake: fallbackFromIntake,
      detectedTier: detectedTier, activeTier: activeTier,
      batches: filtered, totalBatchesAll: batches.length,
      sharedCount: filtered.filter(function (b) { return b.sharedCount > 1; }).length,
      kpis: {
        compOkPct: keplerPct(compOk, compTot),
        delivOkPct: keplerPct(delivOk, delivTot),
        delivAbsAvg: delivTot ? Math.round(delivAbs / delivTot * 10) / 10 : null,
        schedOkPct: keplerPct(schedOk, schedTot),
        maxDelay: maxDelay, missedCount: missedCnt, missedNone: missedNone,
        avgFill: fillTot ? Math.round(fillSum / fillTot) : null, fillOver: fillOver,
        sensorIssues: sensorCnt, checkCount: checkCnt, batchCount: fallbackFromIntake ? 0 : filtered.length
      },
      compStats: Object.keys(compMap).map(function (k) {
        var cs = compMap[k];
        return { name: cs.name, tol: cs.tol, avgErr: Math.round(mean(cs.errs) * 10) / 10, diffKg: Math.round(cs.diffKg) };
      }).sort(function (a, b) { return Math.abs(b.avgErr) - Math.abs(a.avgErr); }),
      groupPlanStats: Object.keys(grpPlanMap).map(function (k) {
        var gp = grpPlanMap[k];
        return {
          group: gp.group, plan: Math.round(gp.plan), fact: Math.round(gp.fact),
          diff: Math.round(gp.fact - gp.plan),
          errPct: gp.plan > 0 ? Math.round(((gp.fact / gp.plan) - 1) * 1000) / 10 : 0,
          unmeasured: gp.unmeasured
        };
      }).sort(function (a, b) { return Math.abs(b.errPct) - Math.abs(a.errPct); }),
      schedSeries: Object.keys(daySchedMap).sort().map(function (d) { return daySchedMap[d]; }),
      boardOper: finishBoard(boardOper),
      boardMixer: finishBoard(boardMixer),
      boardCrew: finishBoard(boardCrew).sort(function (a, b) {
        return a.mixer.localeCompare(b.mixer, 'ru') || (a.oper === '—' ? 1 : 0) - (b.oper === '—' ? 1 : 0) || b.shifts - a.shifts || a.oper.localeCompare(b.oper, 'ru');
      }),
      boardShift: finishBoard(boardShift).sort(function (a, b) {
        return b.date.localeCompare(a.date) || a.mixer.localeCompare(b.mixer, 'ru');
      })
    };
  }

  // ---------- диагностика: раздача по замесам Kepler, обычное, причины клеток ----------
  var DIAG_PAST_DAYS = 14;     // столько прошлых дней берём в «обычное»
  var DIAG_MIN_DAYS = 4;       // меньше годных дней — «мало истории»
  var DIAG_MOVED_PCT = 8;      // перевод коров: поголовье изменилось на столько процентов
  var DIAG_LACT_DROP = 12;     // дойные и новотельные: «съели меньше» не строже этого порога, %
  var DIAG_RANK = { bad: 0, warn: 1, info: 2 };
  var DIAG_EPS = 1e-6;         // пороги сравниваются с точными значениями; допуск гасит только ошибку двоичной дроби
  var DIAG_CODES = ['MISSED', 'FEWER', 'UNDERFED', 'LEFTOVERS', 'ATE_LESS', 'SHIFT', 'NORM_CUT', 'SIFT', 'WALK', 'MANURE', 'OVERLOAD',
    'REF_RANGE', 'LONG_MIX', 'SCALES', 'UNKNOWN', 'CHECK', 'PART_DAY', 'MOVED', 'ZERO_REF', 'NO_DM', 'NO_REF', 'REF_SKIPPED', 'FEW_DAYS', 'HEADS'];

  // Килограммы для текста: целое число с пробелами между тысячами.
  function diagKg(x) { return String(Math.round(x)).replace(/\B(?=(\d{3})+(?!\d))/g, '\u00A0'); }
  // Слово по числу: 1 замес, 2 замеса, 5 замесов.
  function plural(n, one, few, many) {
    var a = Math.abs(n) % 100, b = a % 10;
    return a > 10 && a < 20 ? many : (b === 1 ? one : (b >= 2 && b <= 4 ? few : many));
  }
  // Минуты для текста: «2 ч 35 мин».
  function diagDur(min) {
    var m = Math.abs(Math.round(min)), h = Math.floor(m / 60), r = m % 60;
    return (h ? h + ' ч' : '') + (h && r ? ' ' : '') + (r || !h ? r + ' мин' : '');
  }
  // Дата для текста: «22.12».
  function diagDm(iso) { return ruDate(iso).slice(0, 5); }
  // До десятых, в обе стороны одинаково.
  function diagRound1(x) { return (x < 0 ? -1 : 1) * Math.round(Math.abs(x) * 10) / 10 || 0; }
  function diagHas(list, code) { return list.some(function (r) { return r.code === code; }); }
  // Причина клетки с этим кодом или null.
  function diagReason(cell, code) {
    return ((cell && cell.reasons) || []).filter(function (r) { return r.code === code; })[0] || null;
  }

  // Группа программы для получателя замеса Kepler. '' — склад или отключённая группа.
  // Как в ведомости: правило из настроек главнее названия «Склад…».
  function diagLocalGroup(dl, cfg) {
    var rec = dl.gid ? (cfg.keplerGroups || {})[String(dl.gid)] : null;
    if (rec && rec.enabled === false) return '';
    var local = String((rec && rec.localGroup) || '').trim();
    if (local) return local;
    var kn = String(dl.kn || '').trim(), g = String(dl.g || '').trim(), group = g || kn;
    if ([kn, rec && rec.name, group].some(isKeplerWarehouseName)) return rec ? matchKeplerGroupToLocal(kn, cfg.groups) : '';
    if (g && kn && g !== kn) return g; // имя распознали ещё при сборке сводки
    return matchKeplerGroupToLocal(group, cfg.groups) || group;
  }

  // Группы, между которыми нельзя выбрать получателя без явной привязки.
  function diagAmbiguousGroups(dl, cfg) {
    var rec = dl.gid ? (cfg.keplerGroups || {})[String(dl.gid)] : null;
    if (rec && (rec.enabled === false || String(rec.localGroup || '').trim())) return [];
    var kn = String(dl.kn || '').trim(), g = String(dl.g || '').trim(), name = kn || g;
    if ((g && kn && g !== kn) || (!rec && isKeplerWarehouseName(name))) return [];
    var hits = _keplerGroupCandidates(name, cfg.groups);
    return hits.length > 1 ? hits : [];
  }

  // В ведомости и просевах нет gid. Если локальное имя общее у нескольких секций, достаточно одной включённой.
  function keplerReportGroups(cfg) {
    var rules = cfg.keplerGroups || {}, enabled = {}, disabled = {};
    Object.keys(rules).forEach(function (gid) {
      var rec = rules[gid];
      if (!rec || typeof rec !== 'object') return;
      var own = rec.localGroup || (isKeplerWarehouseName(rec.name) ? matchKeplerGroupToLocal(rec.name, cfg.groups) : rec.name);
      var group = String(own || rec.name || '').trim();
      if (group) (rec.enabled === false || !own ? disabled : enabled)[group] = true;
    });
    return function (group) { return Boolean(enabled[group]) || (!disabled[group] && !isKeplerWarehouseName(group)); };
  }

  // Правило весов для замеса. 'ok' — выгрузке верим; 'check' — выгружено 50–80 % загруженного, вес берём как есть;
  // 'load' — весы выгрузки ошиблись, раздачу берём по загрузке; 'unknown' — загружено больше предела, раздача неизвестна.
  function diagBatchKind(loadKg, unlKg, limitKg) {
    if (!(loadKg > 0)) return 'ok';
    if (loadKg > limitKg) return 'unknown';
    if (unlKg > limitKg || unlKg * 2 < loadKg || unlKg * 10 > loadKg * 12) return 'load';
    return unlKg * 10 <= loadKg * 8 ? 'check' : 'ok';
  }

  // Раздача группе по загрузке: её доля в норме замеса. null — нормы нет или вес расходится с ней больше чем на 20 %.
  function diagLoadShare(loadKg, planKg, planSum, single) {
    if (!(planKg > 0)) return null;
    var kg = loadKg * (single ? 1 : planKg / planSum);
    return Math.abs(kg - planKg) * 5 <= planKg + 1e-6 ? kg : null;
  }

  // Замесы фермы за день Kepler: миксер программы, правило весов, получатели — все группы фермы.
  // Замес из одних складов и отключённых групп пропускаем. Время замеса — первая выгрузка, в минутах.
  function diagDayBatches(kd, cfg) {
    var out = [];
    (kd.batches || []).forEach(function (b) {
      var grps = b.grps || [], planSum = 0, planComplete = true, farm = false, byGroup = {}, recips = [];
      var mixer = localMixer(b.mx, cfg) || 'Миксер', maxKg = mixerMaxKgFor(mixer, cfg);
      var loadKg = b.loadKg || 0, unlKg = isNum(b.unlKg) ? b.unlKg : (b.effUnlKg || 0);
      var kind = diagBatchKind(loadKg, unlKg, maxKg ? Math.round(maxKg * 105) / 100 : 20000);
      var at = parseHmMin(b.t1), first = null;
      grps.forEach(function (dl) {
        var g = diagLocalGroup(dl, cfg), t = parseHmMin(dl.t), plan = dl.planKg > 0 ? dl.planKg : 0;
        planSum += plan;
        if (!plan) planComplete = false;
        if (isNum(t) && (first === null || t < first)) first = t;
        if (!g) return;
        farm = true;
        var r = byGroup[g];
        if (!r) { r = byGroup[g] = { group: g, planKg: 0, kg: 0, keplerKg: 0, est: false, at: null, slot: null }; recips.push(r); }
        r.planKg += plan;
        r.kg += dl.effKg || 0;
        r.keplerKg += dl.effKg || 0;
        if (dl.est) r.est = true;
        if (isNum(t) && (r.at === null || t < r.at)) r.at = t;
      });
      if (!farm) return;
      if (!isNum(at)) at = first;
      recips.forEach(function (r) {
        if (!isNum(r.at)) r.at = at;
        if (kind === 'unknown') r.kg = null;
        if (kind !== 'load') return;
        r.kg = diagLoadShare(loadKg, r.planKg, planSum, grps.length === 1);
        r.est = r.kg !== null;
        r.unverifiedSplit = r.est && !planComplete;
      });
      out.push({
        source: b, mixer: mixer, loadKg: loadKg, unlKg: unlKg, kind: kind, bad: kind === 'load' || kind === 'unknown', at: at,
        fill: isNum(b.fill) ? b.fill : null, mixMin: isNum(b.mixMin) ? b.mixMin : null, recips: recips
      });
    });
    return out;
  }

  // Раздача групп за день: число раздач, времена, вес и норма. «Неизвестна» и «≈» достаются дню от любого замеса.
  // fills — загрузка бункера только по замесам с исправными весами. keplerKg — вес по Kepler без поправок,
  // suspect — есть замес, весам которого нельзя верить вполне: плохой или выгруженный на 50–80 %.
  function diagDayFeeds(batches) {
    var feeds = {}, timed = {};
    batches.forEach(function (b) {
      b.recips.forEach(function (r) {
        var f = feeds[r.group] || (feeds[r.group] = {
          badMixers: [],
          n: 0, ats: [], kg: 0, keplerKg: 0, plan: 0, est: false, unknown: false, check: false, byLoad: false, manual: false, suspect: false,
          fills: [], mixMin: null, part: false
        });
        f.n++;
        if (isNum(r.at)) (timed[r.group] || (timed[r.group] = [])).push(r);
        f.plan += r.planKg;
        f.keplerKg += r.keplerKg;
        if (b.kind !== 'ok') f.suspect = true;
        if (r.kg === null) f.unknown = true; else f.kg += r.kg;
        if (r.est) f.est = true;
        if (b.kind === 'load' && r.kg !== null) f.byLoad = true;
        if (r.unverifiedSplit) f.unverifiedSplit = true;
        if (!b.bad && (r.est || r.kg <= 0)) f.estimatedDelivery = true;
        if (b.kind === 'check') f.check = true;
        if (!b.bad && isNum(b.fill)) f.fills.push(b.fill);
        if (b.bad && f.badMixers.indexOf(b.mixer) < 0) f.badMixers.push(b.mixer);
        if (isNum(b.mixMin) && (f.mixMin === null || b.mixMin > f.mixMin)) f.mixMin = b.mixMin;
      });
    });
    Object.keys(timed).forEach(function (g) {
      var recips = timed[g], feed = feeds[g];
      recips.sort(function (a, b) { return a.at - b.at; });
      feed.ats = recips.map(function (r, slot) {
        if (recips.length === feed.n) r.slot = slot;
        return r.at;
      });
    });
    return feeds;
  }

  // Раздачи по всем дням Kepler: { дата: { batches, feeds } }. Для «обычного» нужны и дни до окна экрана.
  function diagFeedModel(keplerDays, cfg) {
    var model = {};
    keplerDays.forEach(function (kd) {
      var batches = diagDayBatches(kd, cfg);
      if (!batches.length) return;
      model[kd.date] = {
        mixers: diagMixerDay(batches),
        batches: batches, feeds: diagDayFeeds(batches)
      };
    });
    return model;
  }

  // Весы ошибаются, и человек сам правит раздачу в ведомости: его вес главнее весов миксера и оценки.
  // За пределами 60–140 % нормы это опечатка или ведомость, загруженная до второй раздачи.
  function diagManualFeeds(model, rowByGD) {
    Object.keys(model).forEach(function (d) {
      var feeds = model[d].feeds;
      Object.keys(feeds).forEach(function (g) {
        var rec = feeds[g], row = rowByGD[g + '|' + d], kg = row ? row.fed : 0;
        if (!(kg > 0)) return;
        if (rec.plan > 0 && (kg * 5 < rec.plan * 3 - 1e-6 || kg * 5 > rec.plan * 7 + 1e-6)) return;
        var explicit = Boolean(row && row.fedManual && !row.fedEstimated);
        var apply = (explicit && (rec.suspect || rec.estimatedDelivery)) ||
          (rec.suspect && Math.abs(kg - rec.keplerKg) * 50 > rec.keplerKg + 1e-6);
        if (!apply) return;
        rec.kg = kg;
        rec.est = true;
        rec.manual = true;
        rec.unknown = false;
        rec.byLoad = false;
      });
    });
  }

  // Раздача загружена не вся: день ещё идёт или загружен не полностью, раздач группе меньше обычного, а в ведомости
  // не больше, чем по Kepler (до 2 % сверх). Исправленную вручную не трогаем. isOpen(дата) — идущий или неполный день,
  // usualN(группа, дата) — обычное число раздач.
  function diagPartFeeds(model, rowByGD, isOpen, usualN) {
    Object.keys(model).filter(isOpen).forEach(function (d) {
      var feeds = model[d].feeds;
      Object.keys(feeds).forEach(function (g) {
        var rec = feeds[g], row = rowByGD[g + '|' + d];
        rec.part = !rec.manual && rec.n < usualN(g, d) && !(row && row.fed > rec.keplerKg * 1.02 + 1e-6);
      });
    });
  }

  function diagFeedContext(keplerDays, cfg, groups, intakes, events, today) {
    var model = diagFeedModel(keplerDays.filter(function (d) { return !d.incomplete; }), cfg), rawByGD = {};
    intakes.forEach(function (r) { if (r.group && r.date) rawByGD[r.group + '|' + r.date] = r; });
    diagManualFeeds(model, rawByGD);
    var headsAt = function (g, d) { var r = rawByGD[g + '|' + d]; return r && isNum(r.heads) ? r.heads : null; };
    var moved = diagMovedDays(intakes, events), partial = diagPartialDays(model, today);
    var pastByDay = {}, usualByGD = {}, dailyByGD = {};
    var pastOf = function (d) { return pastByDay[d] || (pastByDay[d] = diagPastDays(model, partial, d)); };
    var isOpen = function (d) { return d === today || Boolean(partial[d]); };
    var usualOf = function (g, d) {
      var key = g + '|' + d;
      return usualByGD[key] || (usualByGD[key] = diagUsualFeed(g, pastOf(d), model, headsAt, moved.at, cfg));
    };
    diagPartFeeds(model, rawByGD, isOpen, function (g, d) { return usualOf(g, d).n; });
    return {
      model: model, groups: groups, rawByGD: rawByGD, headsAt: headsAt, moved: moved, partial: partial,
      pastOf: pastOf, isOpen: isOpen, usualOf: usualOf, dailyByGD: dailyByGD
    };
  }

  // Обычная раздача, сдвиги и пропуски группы за день для обоих экранов.
  function diagDailyFeed(context, g, date) {
    var key = g + '|' + date;
    if (context.dailyByGD[key]) return context.dailyByGD[key];
    var row = context.rawByGD[key] || {}, day = context.model[date], open = context.isOpen(date);
    var rec = day && day.feeds[g], usual = null, feed = null, shifts = [];
    if (rec) {
      feed = diagCellFeed(rec, row.heads);
      usual = context.usualOf(g, date);
      diagFeedUsual(feed, usual);
      if (!open) shifts = diagFeedShift(feed, rec, usual);
    } else if (day && !open && !context.moved.at(g, date) && !(row.fed > 0) && row.heads !== 0 &&
        diagNoFeedDay(g, context.pastOf(date), context.model)) {
      feed = diagCellFeed({ n: 0, ats: [], kg: 0, plan: 0, est: false, unknown: false, check: false, byLoad: false, manual: false }, null);
      usual = context.usualOf(g, date);
      diagFeedUsual(feed, usual);
    }
    return (context.dailyByGD[key] = { feed: feed, usual: usual, shifts: shifts, reasons: diagCountReasons(feed, open) });
  }

  // Строки ведомости для расчёта потребления: раздача «≈» заменяет fed, день с неизвестной или загруженной не вся
  // раздачей в расчёт не идёт.
  function diagIntakeRows(rows, model) {
    var out = [];
    rows.forEach(function (r) {
      var rec = model[r.date] ? model[r.date].feeds[r.group] : null;
      if (!rec) out.push(r);
      else if (!rec.unknown && !rec.part) out.push(rec.est ? Object.assign({}, r, { fed: rec.kg }) : r);
    });
    return out;
  }

  /* Потребление с тем же весом раздачи, что в «Диагностике»: по расчёту на каждую строку ведомости, в том же порядке.
     Записи — сами данные или { data }. Исходные строки не меняются: у исправленной раздачи в c.row новая строка.
     c.fix — что с весом раздачи: null или { kind, was, kg, n, usualN, today }. was — кг в ведомости, kg — по модели раздач:
       'load' — весы выгрузки ошиблись, вес взят по загрузке; 'est' — вес оценён; 'manual' — исправлен вручную в ведомости;
       'unknown' — раздача неизвестна; 'part' — раздачи загружены не все; 'bad' — с исправленным весом строка не считается.
     У трёх последних видов c.noFeed: потребления нет, и в средние соседних дней такой день не входит.
     c.moved — был ли в этот день перевод коров ('' | 'prev' | 'range' | 'event', как в diagMovedDays), c.prevHeads —
     поголовье прошлой записи ведомости или null. */
  function intakeFixed(rows, keplerDays, st, events, today) {
    var cfg = st || defaults(), bare = function (r) { return (r && r.data) ? r.data : r; };
    var list = (rows || []).map(function (r) { return bare(r) || {}; });
    var days = (keplerDays || []).map(bare).filter(function (d) { return d && d.date; });
    var evs = (events || []).map(bare).filter(function (d) { return d && d.date && d.title; });
    var dayCount = new Map(), incompleteGroups = new Set(), ambiguousGroups = new Set();
    days.forEach(function (d) { dayCount.set(d.date, (dayCount.get(d.date) || 0) + 1); });
    var complete = function (d) { return !d.incomplete && dayCount.get(d.date) === 1; };
    var context = diagFeedContext(days.filter(complete), cfg, cfg.groups || [], list, evs, today || ''), model = context.model;
    days.forEach(function (d) {
      var feeds = model[d.date] && model[d.date].feeds;
      var recipients = (d.groups || []).slice();
      if (!complete(d)) (d.batches || []).forEach(function (b) { recipients = recipients.concat(b.grps || []); });
      recipients.forEach(function (recipient) {
        var g = diagLocalGroup(recipient, cfg);
        if (g && !(feeds && feeds[g])) incompleteGroups.add(d.date + '|' + g);
      });
      (d.batches || []).reduce(function (all, b) { return all.concat(b.grps || []); }, d.groups || []).forEach(function (dl) {
        diagAmbiguousGroups(dl, cfg).forEach(function (g) { ambiguousGroups.add(d.date + '|' + g); });
      });
    });
    // Строка с исправленным весом, которая не считается, в общий расчёт не идёт
    var used = list.map(function (r) {
      var u = diagIntakeRows([r], model)[0] || null;
      return u && u !== r && !intakeCalc(u, cfg).valid ? null : u;
    });
    var calcs = intakeAll(used.filter(Boolean), cfg), at = 0;
    var out = list.map(function (r, i) {
      var c = used[i] ? calcs[at++] : null, rec = model[r.date] ? model[r.date].feeds[r.group] : null;
      var kind = !rec ? '' : (rec.unknown ? 'unknown' : (rec.part ? 'part' : (!rec.est ? '' : (rec.manual ? 'manual' : (rec.byLoad ? 'load' : 'est')))));
      if (!c) {
        // Без веса раздачи остаётся то, что от него не зависит: голов, СВ корма, загрузка миксера, надой
        c = intakeCalc(r, cfg);
        c.row = r;
        c.fix = null;
        if (!c.valid) return c;
        if (kind !== 'unknown' && kind !== 'part') kind = 'bad';
        c.noFeed = true;
        ['dmi', 'asfed', 'refpct', 'feddm', 'verdict'].forEach(function (k) { delete c[k]; });
      }
      c.feFeedReason = '';
      // Неоднозначного получателя снимает только вес, подтверждённый человеком.
      if (incompleteGroups.has(r.date + '|' + r.group) ||
          (ambiguousGroups.has(r.date + '|' + r.group) && !(r.fedManual && !r.fedEstimated))) c.feFeedReason = 'Сводка Kepler по группе неполная или неоднозначная';
      else if (kind === 'unknown') c.feFeedReason = 'Вес раздачи группы по Kepler неизвестен';
      else if (kind === 'part') c.feFeedReason = 'Раздача группы по Kepler загружена не полностью';
      else if (rec && !rec.manual) {
        if (rec.unverifiedSplit) c.feFeedReason = 'Для поправки по загрузке нет плана по всем получателям замеса';
        else if (rec.estimatedDelivery) c.feFeedReason = rec.byLoad ? 'Часть раздачи группы оценочная после поправки по загрузке' : 'Вес раздачи группы оценочный';
      }
      c.fix = kind ? {
        kind: kind, was: isNum(r.fed) ? r.fed : null, kg: rec.unknown ? null : rec.kg,
        n: rec.n, usualN: context.usualOf(r.group, r.date).n, today: r.date === today
      } : null;
      if (c.noFeed) c.check = intakeFixText(c.fix);
      return applyMilk(c, r);
    });
    out.forEach(function (c, i) {
      var r = list[i], was = context.moved.prev[r.group + '|' + r.date];
      c.moved = context.moved.at(r.group, r.date);
      c.prevHeads = isNum(was) ? was : null;
    });
    return out;
  }

  // Что с весом раздачи за день — фраза для разбора дня. Слова те же, что в «Диагностике».
  function intakeFixText(fix) {
    if (!fix) return '';
    var instead = isNum(fix.was) && isNum(fix.kg) && Math.abs(fix.was - fix.kg) >= 1 ? ' вместо ' + diagKg(fix.was) + ' кг в ведомости' : '';
    if (fix.kind === 'load') return 'Весы ошиблись: раздачу взяли по загрузке, ≈ ' + diagKg(fix.kg) + ' кг' + instead + '.';
    if (fix.kind === 'est') return 'Весы не записали часть выгрузки: вес оценён, ≈ ' + diagKg(fix.kg) + ' кг' + instead + '.';
    if (fix.kind === 'manual') return 'Весы ошиблись, раздача исправлена вручную: ' + diagKg(fix.kg) + ' кг.';
    if (fix.kind === 'unknown') return 'Весы ошиблись, раздача неизвестна. Исправьте её в ведомости, тогда посчитаем потребление.';
    if (fix.kind === 'part') {
      return fix.today ? 'День ещё идёт: привезли ' + diagTimes(fix.n) + ' из ' + fix.usualN + '. Потребление посчитаем, когда придут все раздачи.'
        : 'Замесы за этот день загружены не все: раздач ' + fix.n + ' из ' + fix.usualN + '. Потребление не посчитано.';
    }
    return fix.kind === 'bad' ? 'Остатков записано больше, чем роздано. Проверьте ведомость, тогда посчитаем потребление.' : '';
  }

  // Предел порога просадки для intakeJumps: у дойных и новотельных он есть, у остальных — null.
  function intakeDropMax(group, st) {
    var gt = groupTypeFor(group, st);
    return gt === 'lact' || gt === 'fresh' ? DIAG_LACT_DROP : null;
  }

  // Раздача группы за день для клетки. Времена — «ЧЧ:ММ» по порядку, вес неизвестной раздачи пуст.
  function diagCellFeed(rec, heads) {
    return {
      n: rec.n, times: rec.ats.map(fmtHmMin), kg: rec.unknown ? null : rec.kg, plan: rec.plan,
      est: rec.est, unknown: rec.unknown, check: rec.check, byLoad: rec.byLoad, manual: rec.manual,
      usualN: null, usualTimes: [], usualPerHead: null,
      shiftMin: null, shiftIdx: null,
      usualPlanPerHead: null,
      perHead: !rec.unknown && heads > 0 ? rec.kg / heads : null,
      planPerHead: rec.plan > 0 && heads > 0 ? rec.plan / heads : null
    };
  }

  // Последний миксер группы из замесов, ведомости и просевов не позже дня d. byDate — { дата: миксер }.
  function diagMixerAt(byDate, d) {
    var last = Object.keys(byDate || {}).filter(function (x) { return x <= d; }).sort().pop();
    return last ? byDate[last] : '';
  }

  // Перевод коров. at(группа, дата): 'prev' — поголовье отличается от предыдущей записи ведомости на 8 % и больше,
  // 'range' — размах за день не меньше 8 % поголовья, 'event' — на этот день записана перегруппировка, '' — перевода нет.
  // prev['группа|дата'] — поголовье предыдущей записи.
  function diagMovedDays(rows, events) {
    var byGroup = {}, prev = {}, how = {};
    rows.forEach(function (r) {
      if (r.group && r.date && r.heads > 0) (byGroup[r.group] = byGroup[r.group] || []).push(r);
    });
    Object.keys(byGroup).forEach(function (g) {
      var last = null;
      byGroup[g].sort(function (a, b) { return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0); }).forEach(function (r) {
        var key = g + '|' + r.date, hr = r.headsRange;
        if (last && last.date < r.date) {
          prev[key] = last.heads;
          if (Math.abs(r.heads - last.heads) * 100 >= DIAG_MOVED_PCT * last.heads) how[key] = 'prev';
        }
        if (!how[key] && Array.isArray(hr) && hr.length === 2 && Math.abs(hr[1] - hr[0]) * 100 >= DIAG_MOVED_PCT * r.heads) how[key] = 'range';
        last = r;
      });
    });
    var regroup = (events || []).filter(function (ev) { return ev.eventType === 'regroup'; });
    return {
      prev: prev,
      at: function (g, d) {
        return how[g + '|' + d] || (regroup.some(function (ev) {
          return ev.date === d && (!ev.groups || !ev.groups.length || ev.groups.indexOf(g) >= 0);
        }) ? 'event' : '');
      }
    };
  }

  // Что было в день перевода (x.moved — как в diagMovedDays). «гол.» — сокращение, поэтому в первых двух случаях точка уже стоит.
  function diagMovedHow(x) {
    if (x.moved === 'prev') return 'было ' + x.prevHeads + ' гол., стало ' + x.heads + ' гол.';
    if (x.moved === 'range') return 'за день от ' + x.headsRange[0] + ' до ' + x.headsRange[1] + ' гол.';
    return x.moved ? 'записано событие' : '';
  }
  // Фраза для «Диагностики» и разбора дня в «Сравнении групп».
  function intakeMovedNote(how) { return 'Перевод коров: ' + how + (how.slice(-1) === '.' ? '' : '.') + ' День с обычным не сравниваем'; }
  // То же, что diagMovedHow, для расчёта из intakeFixed.
  function intakeMovedHow(c) {
    return c && c.moved ? diagMovedHow({ moved: c.moved, prevHeads: c.prevHeads, heads: c.row.heads, headsRange: c.row.headsRange }) : '';
  }

  // Потребление против обычного по каждой группе, без дней перевода: { 'группа|дата': результат intakeJumps }.
  function diagJumps(calcs, movedAt) {
    var byGroup = {}, out = {};
    calcs.forEach(function (c) {
      var r = c.row;
      if (r && r.group && r.date && !movedAt(r.group, r.date)) (byGroup[r.group] = byGroup[r.group] || []).push(c);
    });
    Object.keys(byGroup).forEach(function (g) {
      intakeJumps(byGroup[g]).forEach(function (j) { out[g + '|' + j.date] = j; });
    });
    return out;
  }

  // Дни, загруженные не полностью: последний замес фермы раньше обычного на 2 часа и больше.
  // Обычное — медиана за прошлые дни (нужно 4), сами неполные дни в неё не идут. Сегодняшний день не проверяем.
  function diagPartialDays(model, today) {
    var out = {}, full = [];
    Object.keys(model).sort().forEach(function (d) {
      var dn = dayNum(d), last = null;
      model[d].batches.forEach(function (b) { if (isNum(b.at) && (last === null || b.at > last)) last = b.at; });
      if (!isNum(last) || (today && d >= today)) return;
      var hist = full.filter(function (x) { return x.dn >= dn - DIAG_PAST_DAYS; }).map(function (x) { return x.last; });
      var usual = hist.length >= DIAG_MIN_DAYS ? medianNum(hist) : null;
      if (isNum(usual) && usual - last >= 120) out[d] = { lastAt: last, usualAt: usual };
      else full.push({ dn: dn, last: last });
    });
    return out;
  }

  // Прошлые дни для дня d: до 14 календарных дней назад, с замесами и загруженные полностью.
  function diagPastDays(model, partial, dIso) {
    var dn = dayNum(dIso), out = [];
    for (var k = DIAG_PAST_DAYS; k >= 1; k--) {
      var p = isoFromDayNum(dn - k);
      if (model[p] && !partial[p]) out.push(p);
    }
    return out;
  }

  // Обычное для раздач группы по прошлым дням: число раздач, их времена в минутах и кг на голову. Нужно 4 прошлых дня,
  // а для кг на голову — 4 дня с известной раздачей и без перевода коров.
  // Число и времена берём из графика группы в настройках, если он задан.
  function diagUsualFeed(group, past, model, headsAt, movedAt, cfg) {
    var recs = [], perHead = [], u = { n: null, ats: [], perHead: null };
    past.forEach(function (p) {
      var rec = model[p].feeds[group], h = headsAt(group, p);
      if (!rec) return;
      recs.push(rec);
      if (!rec.unknown && h > 0 && !movedAt(group, p)) perHead.push(rec.kg / h);
    });
    var custom = (cfg.feedingSchedule || {})[group];
    var sched = Array.isArray(custom) ? custom.map(parseHmMin).filter(isNum).sort(function (a, b) { return a - b; }) : [];
    var enough = recs.length >= DIAG_MIN_DAYS;
    if (sched.length) {
      u.n = sched.length;
      u.ats = sched;
      u.isCustom = true;
    } else if (enough) {
      u.n = Math.round(medianNum(recs.map(function (rec) { return rec.n; })));
      var same = recs.filter(function (rec) { return rec.n === u.n && rec.ats.length === u.n; });
      u.ats = same.length ? same[0].ats.map(function (x, s) { return medianNum(same.map(function (rec) { return rec.ats[s]; })); }) : [];
    }
    if (perHead.length >= DIAG_MIN_DAYS) u.perHead = medianNum(perHead);
    return u;
  }

  function diagFeedUsual(feed, usual) {
    feed.usualN = usual.n;
    feed.usualTimes = usual.ats.map(fmtHmMin);
    feed.usualPerHead = usual.perHead;
  }

  // Самый большой сдвиг раздачи против обычного времени, раньше или позже. Считаем, только когда раздач столько же, сколько обычно.
  function diagFeedShift(feed, rec, usual) {
    if (rec.n !== usual.n || rec.ats.length !== rec.n || usual.ats.length !== rec.n) return [];
    var most = -1;
    return rec.ats.map(function (at, s) {
      // Обычное время бывает с половиной минуты: отбрасываем её к нулю, чтобы 59,5 не стало часом ни в какую сторону.
      // Самый большой сдвиг выбираем по точному значению, иначе 120 и 120,5 минуты равны и названа будет первая раздача
      var exact = at - usual.ats[s], d = (exact < 0 ? -1 : 1) * Math.floor(Math.abs(exact) + DIAG_EPS) || 0;
      if (Math.abs(exact) > most + DIAG_EPS) { most = Math.abs(exact); feed.shiftMin = d; feed.shiftIdx = s; }
      return d;
    });
  }

  // Группе за день не привезли ни разу, хотя обычно возят: из пяти последних прошлых дней раздача была хотя бы в четырёх,
  // в том числе в самом последнем. Так расформированная группа не висит две недели, а кормление через день не даёт пропусков.
  function diagNoFeedDay(group, past, model) {
    var last = past.slice(-5), had = last.filter(function (p) { return model[p].feeds[group]; });
    return had.length >= 4 && had[had.length - 1] === last[last.length - 1];
  }

  // «1 раз», «2 раза».
  function diagTimes(n) { return n + ' ' + plural(n, 'раз', 'раза', 'раз'); }

  function diagShiftLevel(min) {
    var abs = Math.abs(min);
    return abs >= 120 ? 'bad' : (abs >= 60 ? 'warn' : '');
  }

  function diagShiftReason(min, slot, usualN, time) {
    var level = diagShiftLevel(min);
    return level ? {
      code: 'SHIFT', level: level,
      text: (usualN > 1 ? (slot + 1) + '-я раздача' : 'Раздача') + ' в ' + time + ', на ' +
        diagDur(min) + (min > 0 ? ' позже' : ' раньше') + ' обычного'
    } : null;
  }

  // Причины клетки про число и время раздач. open — день ещё идёт или загружен не полностью: судить рано.
  function diagCountReasons(feed, open) {
    var out = [];
    if (!feed || open || !isNum(feed.usualN)) return out;
    if (!feed.n) {
      out.push({ code: 'MISSED', level: 'bad', text: 'Не привезли ни разу, обычно ' + diagTimes(feed.usualN) + ' в день' });
    } else if (feed.n < feed.usualN) {
      var known = isNum(feed.perHead) && isNum(feed.usualPerHead);
      var came = 'Привезли ' + diagTimes(feed.n) + ' вместо ' + feed.usualN;
      var kg = known ? 'на голову ' + fmt(feed.perHead, 1) + ' кг, обычно ' + fmt(feed.usualPerHead, 1) : '';
      if (known && feed.perHead < 0.75 * feed.usualPerHead - DIAG_EPS) out.push({ code: 'MISSED', level: 'bad', text: came + ': ' + kg });
      else {
        var why = known ? ', но корма хватило: ' + kg : (feed.unknown ? ', вес раздачи неизвестен'
          : (isNum(feed.usualPerHead) ? '' : ', на голову сравнить не с чем: мало истории'));
        out.push({ code: 'FEWER', level: 'warn', text: came + why });
      }
    } else {
      var shift = diagShiftReason(feed.shiftMin, feed.shiftIdx, feed.usualN, feed.times[feed.shiftIdx]);
      if (shift) out.push(shift);
    }
    return out;
  }

  // Обычная норма Kepler на голову: медиана по последним 7 прошлым дням без перевода и с тем же числом раздач. Нужно 4 дня.
  function diagUsualPlan(group, n, past, model, headsAt, movedAt) {
    var vals = [];
    for (var i = past.length - 1; i >= 0 && vals.length < 7; i--) {
      var rec = model[past[i]].feeds[group], h = headsAt(group, past[i]);
      if (rec && rec.n === n && rec.plan > 0 && h > 0 && !movedAt(group, past[i])) vals.push(rec.plan / h);
    }
    return vals.length >= DIAG_MIN_DAYS ? medianNum(vals) : null;
  }

  function diagPlanOutside(plan, diff) {
    return plan > 0 && diff > 50 + DIAG_EPS && diff * 10 >= plan - DIAG_EPS;
  }

  // Причины клетки про норму Kepler: недодали и норму снизили. Видно в тот же день, без остатков.
  // У «норму снизили» since — первый день снижения: x.prevCut — такая же причина этой группы за вчера.
  function diagPlanReasons(x, list) {
    var out = [], f = x.feed;
    if (!f) return out;
    var short = f.plan - f.kg;
    if (!f.est && !f.unknown && diagPlanOutside(f.plan, short) && !diagHas(list, 'MISSED')) {
      out.push({
        code: 'UNDERFED', level: 'bad',
        text: 'Недодали ' + diagKg(short) + ' кг: дали ' + diagKg(f.kg) + ' при норме ' + diagKg(f.plan) + ' (−' + fmt(short / f.plan * 100, 0) + ' %)' +
          (f.check ? '. Выгрузка не сходится с загрузкой: проверьте весы' : '')
      });
    }
    var cut = isNum(f.planPerHead) && f.usualPlanPerHead > 0 ? (1 - f.planPerHead / f.usualPlanPerHead) * 100 : null;
    if (isNum(cut) && cut >= 10 - DIAG_EPS && !x.moved && !diagHas(list, 'MISSED') && !diagHas(list, 'FEWER')) {
      var since = x.prevCut ? x.prevCut.since : x.date;
      out.push({
        code: 'NORM_CUT', level: 'warn', since: since,
        text: 'Норму на голову снизили на ' + fmt(cut, 0) + ' % с ' + diagDm(since) + ': ' + fmt(f.planPerHead, 1) + ' кг вместо ' + fmt(f.usualPlanPerHead, 1)
      });
    }
    return out;
  }

  // Причины клетки про остатки и потребление. «Съели меньше» пишем, только когда другой причины за день нет.
  function diagIntakeReasons(x, list) {
    var out = [], f = x.feed, j = x.jump, lo = x.refNorm[0], hi = x.refNorm[1];
    var goal = ' %, цель ' + fmt(lo, 1) + '–' + fmt(hi, 1) + ' %';
    // В день перевода остаток — корм ушедших коров: это только «вне нормы», без карточки
    var much = isNum(x.refPct) && x.refPct > 2 * hi + DIAG_EPS && !x.moved && !(f && (f.unknown || (f.est && !f.manual)));
    if (much) out.push({ code: 'LEFTOVERS', level: x.isLact ? 'bad' : 'warn', text: 'Много осталось: ' + fmt(x.refPct, 1) + goal });
    var other = much || ['MISSED', 'FEWER', 'UNDERFED', 'NORM_CUT'].some(function (code) { return diagHas(list, code); });
    if (j && !x.moved && !other && j.days >= DIAG_MIN_DAYS && !j.back && isNum(j.pct) &&
        -j.pct > (x.isLact ? Math.min(DIAG_LACT_DROP, j.thr) : j.thr) + DIAG_EPS) {
      var why = j.kind ? jumpText(Object.assign({}, j, { jump: true })) : '';
      out.push({ code: 'ATE_LESS', level: 'bad', text: 'Съели на ' + fmt(-j.pct, 1) + ' % меньше обычного' + (why ? '. ' + why : '') });
    }
    if (isNum(x.refPct) && !much && x.raw.ref !== 0 && (x.refPct < lo - DIAG_EPS || x.refPct > hi + DIAG_EPS)) {
      out.push({ code: 'REF_RANGE', level: 'warn', text: (x.refPct < lo ? 'Остаток меньше цели: ' : 'Остаток больше цели: ') + fmt(x.refPct, 1) + goal });
    }
    return out;
  }

  function diagOverloadReason(fill, digits) {
    if (!(fill > 85 + DIAG_EPS)) return null;
    var bad = fill > 95 + DIAG_EPS;
    return { code: 'OVERLOAD', level: bad ? 'bad' : 'warn', fill: fill,
      text: (bad ? 'Бункер перегружен: ' : 'Бункер загружен почти до предела: ') + fmt(fill, digits) + ' %' };
  }

  // Что не так на обходе: всё, по чему walkCalc снизил уровень, с числом и нормой.
  function diagWalkText(c, spreadThr) {
    var parts = [], n0 = function (x) { return fmt(x, 0) + ' %'; };
    var avg = 'средний балл ' + fmt(c.scoreAvg, 2) + ' при норме ' + (c.scoreNorm ? fmt(c.scoreNorm[0], 1) + '–' + fmt(c.scoreNorm[1], 1) : '');
    if (c.rumVerdict === 'Низкая жвачка') parts.push('жуют мало, ' + n0(c.rumPct) + ' при норме от ' + n0(c.rumMin));
    else if (c.rumVerdict === 'Ниже цели') parts.push('жвачка ' + n0(c.rumPct) + ', цель от ' + n0(c.rumTarget));
    if (c.bolusFl) parts.push('жеваний на ком ' + fmt(c.chewsPerBolus, 0) + ', норма ' + c.bolusRange[0] + '–' + c.bolusRange[1]);
    if (c.scoreVerdict === 'Жидкий навоз') parts.push('навоз жидкий: ' + (c.scorePct[0] >= 10 ? 'водянистого (1 балл) ' + n0(c.scorePct[0]) + ', а должно быть меньше 10 %' : avg));
    else if (c.scoreVerdict === 'Плотный навоз') parts.push('навоз плотный: ' + (c.scorePct[4] >= 15 ? 'твёрдого (5 баллов) ' + n0(c.scorePct[4]) + ', а должно быть меньше 15 %' : avg));
    else if (c.scoreVerdict === 'Разброс баллов') parts.push('навоз очень разный: жидкого (1–2 балла) ' + n0(c.loosePct) + ', плотного (4–5) ' + n0(c.firmPct) + ', разброс считаем с ' + n0(spreadThr));
    else if (c.scoreVerdict === 'Много жидких (1–2 б.)') parts.push('много жидкого навоза (1–2 балла): ' + n0(c.loosePct) + ', норма до ' + n0(c.looseMax));
    else if (c.hasScore && c.scoreVerdict !== 'В норме') parts.push('навоз ' + (c.scoreAvg < c.scoreNorm[0] ? 'жидковат' : 'густоват') + ': ' + avg);
    return 'Обход: ' + parts.join('; ');
  }

  // Крахмал и каждое сито вне нормы, с числом и нормой.
  function diagManureText(m, c, starchMax) {
    var parts = c.starchHigh ? ['крахмал ' + fmt(m.starch, 1) + ' %, допустимо до ' + fmt(starchMax, 1) + ' %'] : [];
    c.fl.forEach(function (f, i) {
      if (f) parts.push('на ' + ['верхнем', 'среднем', 'нижнем'][i] + ' сите ' + fmt(c.p[i], 1) + ' %, норма ' + (f < 0 ? 'от ' : 'до ') + fmt(c.norms[i], 1) + ' %');
    });
    return 'Промывка навоза: ' + parts.join('; ');
  }

  // Причины клетки из замеров: просев, обход, промывка навоза, бункер и время смешивания. Малая загрузка бункера причиной не считается.
  // Обход и промывка — по тем же правилам, что у плитки «Главной».
  function diagObsReasons(x) {
    var out = [], sf = x.sift, wk = x.walk, mn = x.manure;
    var add = function (code, level, text) { out.push({ code: code, level: level, text: text }); };
    if (sf && sf.c.unif === 'Неоднородно') add('SIFT', 'bad', 'Просев TMR неоднородный: CV ' + fmt(sf.c.worst, 1) + ' %');
    if (wk && wk.c.level !== 'good') add('WALK', wk.c.level, diagWalkText(wk.c, x.spreadThr));
    if (mn && manureOff(mn.c)) add('MANURE', 'bad', diagManureText(mn.m, mn.c, x.starchMax));
    var overload = diagOverloadReason(x.fillMax, 0);
    if (overload) out.push(overload);
    if (x.mixDurMin > 75 + DIAG_EPS) add('LONG_MIX', 'warn', 'Замес шёл ' + fmt(x.mixDurMin, 0) + ' мин, это дольше 75');
    return out;
  }

  // Пометки клетки про весы миксера. Цвет клетки они не меняют.
  function diagScaleReasons(feed) {
    var out = [];
    if (!feed) return out;
    if (feed.unknown) out.push({ code: 'UNKNOWN', level: 'info', text: 'Весы ошиблись, раздача неизвестна. Исправьте её в ведомости, тогда посчитаем потребление' });
    else if (feed.manual) out.push({ code: 'SCALES', level: 'info', text: 'Весы ошиблись, раздача исправлена вручную: ' + diagKg(feed.kg) + ' кг' });
    else if (feed.est) {
      out.push({
        code: 'SCALES', level: 'info',
        text: (feed.byLoad ? 'Весы ошиблись: раздачу взяли по загрузке' : 'Весы не записали часть выгрузки: вес оценён') + ', ≈ ' + diagKg(feed.kg) + ' кг'
      });
    }
    if (feed.check) out.push({ code: 'CHECK', level: 'info', text: 'Выгружено 50–80 % загруженного: проверьте весы миксера' });
    return out;
  }

  // Пометки клетки: перевод коров, остаток, история, поголовье.
  function diagInfoReasons(x) {
    var out = [], raw = x.raw;
    var info = function (code, text) { out.push({ code: code, level: 'info', text: text }); };
    if (x.part && raw && isNum(raw.ref)) info('PART_DAY', 'Раздача за день загружена не вся: потребление не считаем');
    if (x.moved) info('MOVED', intakeMovedNote(diagMovedHow(x)));
    if (raw && raw.ref === 0) info('ZERO_REF', 'Остаток 0: съели всё или не взвешивали');
    // Остаток внесён, а посчитать не из чего
    if (raw && isNum(raw.ref) && !(raw.dm > 0 && raw.heads > 0)) {
      info('NO_DM', (raw.dm > 0 ? 'Поголовье не внесено' : 'СВ корма не внесено') + ': потребление не посчитано');
    }
    if (raw && !isNum(raw.ref)) {
      info(raw.refNone ? 'REF_SKIPPED' : 'NO_REF', (raw.refNone ? 'Остаток не взвешивали' : 'Остаток не внесён') + ': потребление не посчитано');
    }
    if (isNum(x.dmi) && !x.moved && !(x.jump && x.jump.days >= DIAG_MIN_DAYS)) {
      info('FEW_DAYS', 'Мало истории: для сравнения нужно ' + DIAG_MIN_DAYS + ' дня, есть ' + (x.jump ? x.jump.days : 0));
    }
    if (raw && (raw.headsIncomplete || raw.headsPartial)) {
      info('HEADS', raw.headsIncompleteNote || raw.headsPartialNote || 'Поголовье из Kepler неполное: расчёт на голову приблизительный');
    }
    return out;
  }

  // Раздач меньше обычного, а остаток не меньше цели: коровы корм получили, и раздачу могли просто не записать.
  // Причины про число раздач общие с «Кормоцехом», поэтому их не меняем на месте.
  // unrecorded — оговорка дописана: по нему карточка пропуска выбирает действие.
  function diagMissedNote(x) {
    var note = x.feed && x.feed.n && isNum(x.refPct) && x.raw.ref !== 0 && x.refPct >= x.refNorm[0] - DIAG_EPS;
    return x.countReasons.map(function (r) {
      return note && r.code === 'MISSED' ? { code: r.code, level: r.level, text: r.text + '. Остаток при этом ' + fmt(x.refPct, 1) + ' %: возможно, одну раздачу не записали', unrecorded: true } : r;
    });
  }

  // Причины клетки, сначала серьёзные. Из них получаются и цвет клетки, и карточки.
  function diagCellReasons(x) {
    var list = diagMissedNote(x);
    list = list.concat(diagPlanReasons(x, list));
    list = list.concat(diagIntakeReasons(x, list));
    list = list.concat(diagObsReasons(x));
    list = list.concat(diagScaleReasons(x.feed));
    list = list.concat(diagInfoReasons(x));
    return list.sort(function (a, b) {
      return DIAG_RANK[a.level] - DIAG_RANK[b.level] || DIAG_CODES.indexOf(a.code) - DIAG_CODES.indexOf(b.code);
    });
  }

  // Цвет клетки по самой серьёзной причине; без красных и жёлтых — по пометкам.
  function diagCellStatus(reasons, hasObs) {
    if (!hasObs) return 'empty';
    if (reasons.length && reasons[0].level !== 'info') return reasons[0].level;
    var status = 'good';
    [['FEW_DAYS', 'few'], ['PART_DAY', 'incomplete'], ['NO_DM', 'incomplete'], ['NO_REF', 'incomplete'], ['REF_SKIPPED', 'incomplete'], ['UNKNOWN', 'unknown'], ['MOVED', 'confounder']]
      .forEach(function (p) { if (diagHas(reasons, p[0])) status = p[1]; });
    return status;
  }

  // ---------- диагностика: миксеры, карточки событий, итог дня ----------
  var DIAG_SHOW_CARDS = 5;     // столько карточек показывают экран и сводка, остальные под «Ещё»
  var DIAG_BRIEF_MAX = 3900;   // Telegram не принимает больше 4 096 знаков
  var DIAG_CARD_ORDER = ['MIXER_IDLE', 'MISSED', 'UNDERFED', 'LEFTOVERS', 'ATE_LESS', 'SHIFT', 'NORM_CUT', 'FEWER', 'SCALES', 'SIFT'];
  // Слова карточек по причинам клеток: заголовок, текст до даты и после неё, действие. Поилки — только в «много осталось».
  // Пятое слово — как сказать, с какого дня это длится; по умолчанию «Повторяется с».
  var DIAG_CARD_TEXT = {
    MISSED: ['Пропущена раздача', '', ' корм не привезли совсем или привезли меньше раз, чем обычно, и на голову вышло меньше 75 % обычного', 'Выяснить, почему не привезли корм, и проследить за раздачей сегодня'],
    FEWER: ['Раздач меньше обычного', '', ' привезли меньше раз, чем обычно', 'Уточнить у механизатора, почему раздач меньше обычного'],
    UNDERFED: ['Недодали корма', '', ' раздали меньше нормы Kepler на 10 % и больше', 'Узнать у механизатора, почему выгрузили меньше нормы'],
    SHIFT: ['Раздача не по времени', '', ' корм привезли на час и больше раньше или позже обычного', 'Выяснить причину и вернуть обычное время раздачи'],
    LEFTOVERS: ['Много осталось корма', 'За ', ' остаток вдвое выше цели', 'Проверить поилки, свежесть корма на столе и здоровье коров'],
    ATE_LESS: ['Съели меньше обычного', 'За ', ' съели заметно меньше обычного', 'Осмотреть группы: корм на столе, подталкивание, самочувствие коров'],
    NORM_CUT: ['Норму на голову снизили', '', ' норма Kepler на голову ниже обычной на 10 % и больше', 'Проверить в Kepler, специально ли снизили норму', 'Снижена с']
  };

  // Действие у «съели меньше», когда причина спада (kind из intakeJumps) у всех групп карточки одна.
  var DIAG_ATE_ACTION = { feed: 'Выяснить, почему раздали меньше обычного', calc: 'Проверить СВ корма в ведомости', heads: 'Сверить поголовье и раздачу' };

  // «у 9 групп», «раздача 1 группы».
  function diagOfGroups(n) { return n + ' ' + plural(n, 'группы', 'групп', 'групп'); }
  // Названия групп для текста: первые шесть, остальные числом. С date — у группы с другой датой она стоит рядом.
  function diagNames(hits, date) {
    return hits.slice(0, 6).map(function (h) { return h.group + (date && h.date !== date ? ' (' + diagDm(h.date) + ')' : ''); }).join(', ') +
      (hits.length > 6 ? ' и ещё ' + (hits.length - 6) : '');
  }

  // Работа миксеров за день: { миксер: { n — замесов, ats — их времена по порядку, bad — замесов с неверными весами } }.
  function diagMixerDay(batches) {
    var out = {};
    batches.forEach(function (b) {
      var m = out[b.mixer] || (out[b.mixer] = { n: 0, ats: [], bad: 0 });
      m.n++;
      if (isNum(b.at)) m.ats.push(b.at);
      if (b.bad) m.bad++;
    });
    Object.keys(out).forEach(function (mx) { out[mx].ats.sort(function (a, b) { return a - b; }); });
    return out;
  }

  // Простой миксера за день или null. now — его работа за день (пусто, если замесов не было).
  // Обычное число замесов — медиана по прошлым дням, когда миксер работал, времени первого и последнего — по тем из них,
  // где время известно; и там и там нужно 4 дня. Замесы без времени в счёт идут, время по ним не судим.
  // kind: 'day' — не работал весь день; 'start' — начал на 90 минут позже обычного и больше, стоял с from до to;
  // 'end' — закончил на 120 минут раньше и больше, стоял с from; 'few' — сделал не больше половины обычного числа замесов.
  // Позднее начало и ранний конец судим порознь; если было и то и другое, называем тот сдвиг, что больше.
  function diagMixerIdle(mixer, now, past, model) {
    var hist = [], timed = [];
    past.forEach(function (p) {
      var m = model[p].mixers[mixer];
      if (!m) return;
      hist.push(m);
      if (m.ats.length) timed.push(m);
    });
    if (hist.length < DIAG_MIN_DAYS) return null;
    var usualN = medianNum(hist.map(function (m) { return m.n; })), usualFirst = null, usualLast = null;
    if (timed.length >= DIAG_MIN_DAYS) {
      usualFirst = medianNum(timed.map(function (m) { return m.ats[0]; }));
      usualLast = medianNum(timed.map(function (m) { return m.ats[m.ats.length - 1]; }));
    }
    var ats = now ? now.ats : [], n = now ? now.n : 0, seen = ats.length > 0 && isNum(usualFirst);
    var late = seen ? ats[0] - usualFirst : 0, early = seen ? usualLast - ats[ats.length - 1] : 0;
    var idle = { mixer: mixer, n: n, usualN: Math.round(usualN), usualLast: usualLast, kind: 'day', from: null, to: null };
    if (!n) return idle;
    if (late >= 90 && (early < 120 || late >= early)) { idle.kind = 'start'; idle.from = usualFirst; idle.to = ats[0]; }
    else if (early >= 120) { idle.kind = 'end'; idle.from = ats[ats.length - 1]; }
    else if (n * 2 <= usualN) idle.kind = 'few';
    else return null;
    return idle;
  }

  // Простои всех миксеров за день: и тех, что в этот день не сделали ни одного замеса.
  function diagIdleMixers(dIso, model, past) {
    var names = {}, out = [];
    past.concat([dIso]).forEach(function (p) {
      Object.keys(model[p].mixers).forEach(function (mx) { names[mx] = true; });
    });
    Object.keys(names).sort().forEach(function (mx) {
      var idle = diagMixerIdle(mx, model[dIso].mixers[mx], past, model);
      if (idle) out.push(idle);
    });
    return out;
  }

  // Последний день окна с замесами раньше сегодняшнего; без today — просто последний день с замесами.
  function diagLastDay(dates, model, today) {
    for (var i = dates.length - 1; i >= 0; i--) {
      if (model[dates[i]] && !(today && dates[i] >= today)) return dates[i];
    }
    return '';
  }

  // Последний день окна, где остатки внесены не меньше чем у 80 % строк ведомости с раздачей, или null.
  // rows — строк с раздачей, refs — из них с остатком, zeros — с остатком 0.
  function diagRefDay(rows, dates) {
    var byDate = {}, best = null;
    rows.forEach(function (r) {
      if (!r.date || !(r.fed > 0)) return;
      var s = byDate[r.date] || (byDate[r.date] = { date: r.date, rows: 0, refs: 0, zeros: 0 });
      s.rows++;
      if (isNum(r.ref)) s.refs++;
      if (r.ref === 0) s.zeros++;
    });
    dates.forEach(function (d) {
      if (byDate[d] && byDate[d].refs * 5 >= byDate[d].rows * 4) best = byDate[d];
    });
    return best;
  }

  // Группы дня с причиной code: { group, date, text, level, since, unrecorded, cell }.
  function diagHits(cells, groups, dIso, code) {
    var out = [];
    groups.forEach(function (g) {
      var cell = cells[g + '|' + dIso], r = diagReason(cell, code);
      if (r) out.push({ group: g, date: dIso, text: r.text, level: r.level, since: r.since || '', unrecorded: Boolean(r.unrecorded), cell: cell });
    });
    return out;
  }

  // Группы с причиной code в свой последний день окна с посчитанным остатком, если он не старше дня раздач больше чем на 3 дня.
  function diagLastRefHits(cells, groups, dates, day, code) {
    var out = [];
    groups.forEach(function (g) {
      var last = dates.filter(function (d) { var c = cells[g + '|' + d]; return Boolean(c && isNum(c.refPct)); }).pop();
      if (last && (!day || dayNum(day) - dayNum(last) <= 3)) out = out.concat(diagHits(cells, [g], last, code));
    });
    return out;
  }

  // Первый день события, если оно длится несколько дней подряд; '' — началось в этот день.
  function diagSince(dIso, isOn) {
    var dn = dayNum(dIso), first = dn;
    while (dn - first < DIAG_PAST_DAYS && isOn(isoFromDayNum(first - 1))) first--;
    return first < dn ? isoFromDayNum(first) : '';
  }

  // Карточка события. hits — её группы, o — уровень, слова и миксер. mixer — название миксера у карточек про миксер, иначе пусто.
  // name — название события без списка групп: так его называет плитка группы на «Главной».
  function diagCard(code, date, hits, o) {
    return {
      // Прочие знаки названия миксера пишем их кодом: «А 1» и «А-1» — разные карточки
      id: 'rc-' + code + '-' + date + (o.mixer ? '-' + o.mixer.replace(/[^A-Za-zА-Яа-яЁё0-9]/g, function (ch) { return '_' + ch.charCodeAt(0).toString(16) + '_'; }) : ''),
      code: code, level: o.level, date: date, since: o.since || '', mixer: o.mixer || '', name: o.name || o.title, title: o.title, text: o.text, action: o.action,
      groups: hits.map(function (h) { return { group: h.group, date: h.date, text: h.text }; }),
      cellKeys: hits.map(function (h) { return h.group + '|' + h.date; }),
      focusGroup: hits.length ? hits[0].group : '', focusDate: hits.length ? hits[0].date : date
    };
  }

  // Карточка по причине клеток: все группы с этой причиной в одной, уровень — по самой серьёзной клетке.
  function diagGroupCard(code, date, hits, since) {
    var w = DIAG_CARD_TEXT[code];
    // У «много осталось» и «съели меньше» дни у групп бывают разные
    var names = diagNames(hits, code === 'LEFTOVERS' || code === 'ATE_LESS' ? date : '');
    var repeated = hits.filter(function (h) { return h.since; });
    var repeatText = '';
    if (since && hits.length > 1) {
      // «Самое раннее» нужно, только когда дни начала разные
      var sameStart = repeated.every(function (h) { return h.since === since; });
      if (repeated.length === hits.length && sameStart) {
        repeatText = ' ' + (w[4] || 'Повторяется с') + ' ' + diagDm(since) + '.';
      } else if (repeated.length) {
        repeatText = ' У ' + diagOfGroups(repeated.length) + (w[4] ? ' норма снижена' : ' повторяется') + (sameStart ? ' с ' : ', самое раннее с ') + diagDm(since) + '.';
      }
    }
    return diagCard(code, date, hits, {
      level: hits.some(function (h) { return h.level === 'bad'; }) ? 'bad' : 'warn', since: since,
      name: w[0], title: w[0] + ': ' + (hits.length <= 2 ? names : hits.length + ' ' + plural(hits.length, 'группа', 'группы', 'групп')),
      text: hits.length === 1 ? diagDm(hits[0].date) + '. ' + hits[0].text + (/[.!?]$/.test(hits[0].text) ? '' : '.')
        : w[1] + diagDm(date) + w[2] + ': ' + names + '.' + repeatText,
      // Если у всех групп есть оговорка про незаписанную раздачу, пропуск сначала нужно проверить
      action: hits.every(function (h) { return h.unrecorded; }) ? 'Проверить в Kepler и у механизатора, была ли раздача' : w[3]
    });
  }

  // Карточка простоя миксера: когда стоял и заработал, сколько замесов сделал, у кого сдвинулась раздача.
  function diagIdleCard(idle, date, hits, since) {
    var worst = 0;
    hits.forEach(function (h) { worst = Math.max(worst, Math.abs(h.cell.feed.shiftMin)); });
    var how = idle.kind === 'day' ? 'не работал весь день, обычно делает ' + idle.usualN + ' ' + plural(idle.usualN, 'замес', 'замеса', 'замесов')
      : (idle.kind === 'start' ? 'стоял с начала дня и заработал в ' + fmtHmMin(idle.to) + ', обычно начинает в ' + fmtHmMin(idle.from)
        : (idle.kind === 'end' ? 'стоял с ' + fmtHmMin(idle.from) + ' и больше не работал, обычно работает до ' + fmtHmMin(idle.usualLast)
          : 'работал меньше обычного'));
    return diagCard('MIXER_IDLE', date, hits, {
      level: 'bad', since: since, mixer: idle.mixer,
      title: 'Миксер «' + idle.mixer + '» простаивал',
      text: diagDm(date) + ' ' + how + '.' +
        (idle.n ? ' Сделал ' + idle.n + ' ' + plural(idle.n, 'замес', 'замеса', 'замесов') + ', обычно ' + idle.usualN + '.' : '') +
        (hits.length ? ' Раздача сдвинулась у ' + diagOfGroups(hits.length) + ', самое большее на ' + diagDur(worst) + '.' : '') +
        (since ? ' Простаивает с ' + diagDm(since) + '.' : ''),
      action: 'Узнать у механизатора, почему стоял миксер'
    });
  }

  // Карточки ошибок весов за день: своя на каждый миксер, где плохих замесов три и больше.
  function diagScalesCards(dIso, q) {
    var day = q.model[dIso], out = [];
    Object.keys(day.mixers).sort().forEach(function (mx) {
      var m = day.mixers[mx], hits = [];
      if (m.bad < 3) return;
      q.groups.forEach(function (g) {
        var rec = day.feeds[g], cell = q.cells[g + '|' + dIso];
        var r = diagReason(cell, 'UNKNOWN') || diagReason(cell, 'SCALES');
        if (rec && r && rec.badMixers.indexOf(mx) >= 0) hits.push({ group: g, date: dIso, text: r.text, unknown: r.code === 'UNKNOWN' });
      });
      // Сначала те, у кого раздача осталась неизвестной: её нужно исправить в ведомости
      var unknown = hits.filter(function (h) { return h.unknown; }), rest = hits.filter(function (h) { return !h.unknown; });
      hits = unknown.concat(rest);
      var since = diagSince(dIso, function (d) { return Boolean(q.model[d] && q.model[d].mixers[mx] && q.model[d].mixers[mx].bad >= 3); });
      out.push(diagCard('SCALES', dIso, hits, {
        level: 'warn', since: since, mixer: mx,
        title: 'Весы миксера «' + mx + '» ошибались',
        text: diagDm(dIso) + ' у ' + m.bad + ' ' + plural(m.bad, 'замеса', 'замесов', 'замесов') + ' из ' + m.n + ' вес выгрузки не сходится с загрузкой.' +
          (unknown.length ? ' Раздача неизвестна у ' + diagOfGroups(unknown.length) + ': ' + diagNames(unknown) +
            '. Исправьте её в ведомости, тогда посчитаем потребление.' : '') +
          (rest.length ? (unknown.length ? ' Ещё у ' : ' Раздача у ') + diagOfGroups(rest.length) + ' взята по загрузке или исправлена вручную.' : '') +
          (since ? ' Так с ' + diagDm(since) + '.' : ''),
        action: 'Проверить весы миксера и их обнуление перед загрузкой'
      }));
    });
    return out;
  }

  // Карточка просева: последний полноценный просев группы за 14 дней неоднородный, и после него не было нормального
  // просева этой группы или этого же миксера. sifts — итог просевов каждой группы за день (siftDay) и их миксеры:
  // у неоднородного дня — тех замесов, что не прошли.
  function diagSiftCard(sifts, endIso) {
    var end = dayNum(endIso), lastOf = {}, hits = [], date = '', since = [];
    var seen = sifts.filter(function (x) { var dn = dayNum(x.s.date); return siftJudged(x.c) && dn <= end && dn > end - DIAG_PAST_DAYS; });
    seen.forEach(function (x) {
      if (!lastOf[x.s.group] || x.s.date > lastOf[x.s.group].s.date) lastOf[x.s.group] = x;
    });
    Object.keys(lastOf).sort().forEach(function (g) {
      var x = lastOf[g];
      if (x.c.unif !== 'Неоднородно') return;
      var closed = seen.some(function (y) {
        return y.s.date > x.s.date && y.c.unif !== 'Неоднородно' && y.mixers.some(function (mx) { return x.mixers.indexOf(mx) >= 0; });
      });
      if (closed) return;
      hits.push({ group: g, date: x.s.date, text: 'Просев TMR ' + diagDm(x.s.date) + ' неоднородный: CV ' + fmt(x.c.worst, 1) + ' %' });
      var first = diagSince(x.s.date, function (d) { return seen.some(function (y) { return y.s.group === g && y.s.date === d && y.c.unif === 'Неоднородно'; }); });
      if (first) since.push(first);
      if (x.s.date > date) date = x.s.date;
    });
    if (!hits.length) return null;
    return diagCard('SIFT', date, hits, {
      level: 'warn', since: since.sort()[0],
      name: 'Неоднородный просев', title: 'Неоднородный просев: ' + (hits.length <= 2 ? diagNames(hits) : hits.length + ' ' + plural(hits.length, 'группа', 'группы', 'групп')),
      text: 'Просев TMR неоднородный, повторного пока нет: ' + hits.slice(0, 6).map(function (h) { return h.group + ' (' + diagDm(h.date) + ')'; }).join(', ') +
        (hits.length > 6 ? ' и ещё ' + (hits.length - 6) : '') + '.',
      action: 'Повторить просев и проверить порядок загрузки и время смешивания'
    });
  }

  // Карточки событий, сначала важные. q: cells, groups, model, day — последний прошедший день с замесами, today — идущий день,
  // dates — дни окна, idleOn(дата) — простои миксеров, sifts, endDate, jumps.
  function diagCards(q) {
    var cards = [], day = q.day, today = q.today && q.model[q.today] ? q.today : '';
    var hitsOf = function (d, code) { return d ? diagHits(q.cells, q.groups, d, code) : []; };
    var add = function (code, d, hits, fallbackSince) {
      if (!hits.length) return;
      hits.forEach(function (h) {
        h.since = diagSince(h.date, function (p) { return diagReason(q.cells[h.group + '|' + p], code); });
      });
      var since = hits.map(function (h) { return h.since; }).filter(Boolean).sort()[0];
      cards.push(diagGroupCard(code, d, hits, since || fallbackSince || ''));
    };
    if (day) {
      var shifts = hitsOf(day, 'SHIFT'), idle = q.idleOn(day);
      idle.forEach(function (it, i) {
        // Сдвинутые группы идут в карточку своего миксера, а если стоял не он — в первую.
        var mine = shifts.filter(function (h) {
          var own = idle.filter(function (o) { return o.mixer === h.cell.mixer; })[0] || idle[0];
          return own === it;
        });
        cards.push(diagIdleCard(it, day, mine, diagSince(day, function (p) {
          return q.idleOn(p).some(function (o) { return o.mixer === it.mixer; });
        })));
      });
      if (!idle.length && shifts.length >= 3) add('SHIFT', day, shifts);
      ['MISSED', 'FEWER', 'UNDERFED'].forEach(function (code) { add(code, day, hitsOf(day, code)); });
      cards = cards.concat(diagScalesCards(day, q));
    }
    if (today) {
      add('UNDERFED', today, hitsOf(today, 'UNDERFED'));
      cards = cards.concat(diagScalesCards(today, q));
    }
    // Снижение нормы за прошедший и за идущий день — одна карточка, группа в ней один раз.
    var cutBy = {}, cutDay = hitsOf(day, 'NORM_CUT').length ? day : today;
    hitsOf(day, 'NORM_CUT').concat(hitsOf(today, 'NORM_CUT')).forEach(function (h) { cutBy[h.group] = h; });
    var cuts = q.groups.filter(function (g) { return cutBy[g]; }).map(function (g) { return cutBy[g]; });
    // Виден и за прошедший, и за идущий день, пусть даже у разных групп, — значит, длится уже два дня
    var cutDates = cuts.map(function (h) { return h.date; }).sort();
    add('NORM_CUT', cutDay, cuts, cutDates[0] < cutDates[cutDates.length - 1] ? cutDates[0] : '');
    // Остатки — сразу после ввода, у каждой группы свой последний день; дата карточки — самая поздняя из них
    ['LEFTOVERS', 'ATE_LESS'].forEach(function (code) {
      var hits = diagLastRefHits(q.cells, q.groups, q.dates, day, code);
      add(code, hits.map(function (h) { return h.date; }).sort().pop(), hits);
      if (code !== 'ATE_LESS' || !hits.length) return;
      var kinds = hits.map(function (h) { return q.jumps[h.group + '|' + h.date].kind; });
      if (kinds.every(function (k) { return k === kinds[0]; }) && DIAG_ATE_ACTION[kinds[0]]) cards[cards.length - 1].action = DIAG_ATE_ACTION[kinds[0]];
    });
    var sift = diagSiftCard(q.sifts, q.endDate);
    if (sift) cards.push(sift);
    return cards.sort(function (a, b) {
      return DIAG_RANK[a.level] - DIAG_RANK[b.level] || DIAG_CARD_ORDER.indexOf(a.code) - DIAG_CARD_ORDER.indexOf(b.code) ||
        b.groups.length - a.groups.length || (a.date < b.date ? 1 : (a.date > b.date ? -1 : 0)) || (a.id < b.id ? -1 : 1);
    });
  }

  // Итог дня: сколько СВ съели и сколько едят обычно одни и те же группы, плюсы вместе с минусами.
  // Входят группы без перевода, с известной раздачей и хотя бы 4 днями для сравнения. ref — день из diagRefDay.
  function diagDayTotal(ref, groups, cells, jumps) {
    if (!ref) return null;
    var all = { n: 0, eaten: 0, usual: 0 }, lact = { n: 0, eaten: 0, usual: 0 };
    groups.forEach(function (g) {
      var cell = cells[g + '|' + ref.date], j = jumps[g + '|' + ref.date];
      if (!cell || cell.confounder || !(cell.heads > 0) || !j || !(j.days >= DIAG_MIN_DAYS) || !isNum(j.base)) return;
      [all, cell.isLact ? lact : null].forEach(function (s) {
        if (!s) return;
        s.n++;
        s.eaten += j.value * cell.heads;
        s.usual += j.base * cell.heads;
      });
    });
    var kg = function (x) { return Math.round(x) || 0; };
    var pct = function (s) { return s.usual > 0 ? diagRound1((s.eaten / s.usual - 1) * 100) : null; };
    return {
      date: ref.date, groups: all.n, rows: ref.rows, refs: ref.refs, zeros: ref.zeros,
      eatenKg: kg(all.eaten), usualKg: kg(all.usual), diffKg: kg(all.eaten - all.usual), pct: pct(all),
      asUsual: all.usual > 0 && Math.abs(all.eaten / all.usual - 1) * 100 < 3 - DIAG_EPS,
      lact: { groups: lact.n, diffKg: kg(lact.eaten - lact.usual), pct: pct(lact) }
    };
  }

  // Итог дня одной строкой — для экрана и сводки.
  function diagTotalText(total) {
    if (!total) return 'Итог дня не посчитан: нет дня, где остатки внесены хотя бы у 80 % групп.';
    if (!total.groups) return 'Итог за ' + diagDm(total.date) + ' не посчитан: сравнивать пока не с чем.';
    return 'Съели за ' + diagDm(total.date) + ': ' + fmt(total.eatenKg / 1000, 1) + ' т СВ, ' +
      (total.asUsual ? 'как обычно' : 'на ' + fmt(Math.abs(total.pct), 1) + ' % ' + (total.pct < 0 ? 'меньше' : 'больше') + ' обычного') +
      ', ' + total.groups + ' ' + plural(total.groups, 'группа', 'группы', 'групп');
  }

  function diagnoseFarm(allData, st, opts) {
    var cfg = st || defaults();
    var o = opts || {};
    var daysN = o.days === 7 ? 7 : 14;
    var data = allData || {};
    var sessions = (data.sessions || []).map(function (r) { return (r && r.data) ? r.data : r; }).filter(Boolean);
    var intakesRaw = (data.intakes || []).map(function (r) { return (r && r.data) ? r.data : r; }).filter(Boolean);
    var walks = (data.walks || []).map(function (r) { return (r && r.data) ? r.data : r; }).filter(Boolean);
    var manures = (data.manures || []).map(function (r) { return (r && r.data) ? r.data : r; }).filter(Boolean);
    var events = (data.events || []).map(function (r) { return (r && r.data) ? Object.assign({ id: r.id }, r.data) : r; }).filter(function (d) { return d && d.date && d.title; });
    var keplerDays = (data.keplerDays || []).map(function (r) { return (r && r.data) ? r.data : r; }).filter(function (d) { return d && d.date; });

    var allDates = [];
    intakesRaw.forEach(function (r) { if (r.date) allDates.push(r.date); });
    sessions.forEach(function (s) { if (s.date) allDates.push(s.date); });
    walks.forEach(function (w) { if (w.date) allDates.push(w.date); });
    manures.forEach(function (m) { if (m.date) allDates.push(m.date); });
    events.forEach(function (e) { if (e.date) allDates.push(e.date); });
    keplerDays.forEach(function (k) { if (k.date) allDates.push(k.date); });
    allDates.sort();
    var latestDataDate = allDates.length ? allDates[allDates.length - 1] : '';
    var todayStr = o.today || latestDataDate || '';
    var hasRecentToday = Boolean(todayStr && latestDataDate && (dayNum(todayStr) - dayNum(latestDataDate)) < daysN);
    var anchorDate = hasRecentToday ? todayStr : (latestDataDate || todayStr);
    var anchoredToHistory = Boolean(!hasRecentToday && latestDataDate);
    // Считаем всегда за 14 дней: от ширины окна зависит только то, что показано, а не причины, карточки и итог.
    var calcDates = anchorDate ? dateListEndingAt(anchorDate, DIAG_PAST_DAYS) : [];
    var dates = calcDates.slice(-daysN);
    var calcSet = {}, dateSet = {};
    calcDates.forEach(function (d) { calcSet[d] = true; });
    dates.forEach(function (d) { dateSet[d] = true; });

    var groupsIn = function (set) {
      var list = (cfg.groups || []).slice();
      var push = function (row) { if (set[row.date] && row.group && list.indexOf(row.group) < 0) list.push(row.group); };
      intakesRaw.forEach(push);
      sessions.forEach(function (s) { if ((s.kind || 'TMR') === 'TMR') push(s); });
      walks.forEach(push);
      manures.forEach(push);
      return list;
    };
    var groups = groupsIn(calcSet);

    var liveDay = o.today || '';
    var context = diagFeedContext(keplerDays, cfg, groups, intakesRaw, events, liveDay);
    var model = context.model, rawByGD = context.rawByGD, moved = context.moved, partial = context.partial, pastOf = context.pastOf;
    var keplerReport = function (days) {
      return analyzeKeplerPeriod(keplerDays, sessions, intakesRaw, cfg, { days: days, endDate: anchorDate, shifts: data.shifts }, context);
    };
    var calcStat = keplerReport(DIAG_PAST_DAYS), keplerStat = daysN === DIAG_PAST_DAYS ? calcStat : keplerReport(daysN);
    var kBatchByDG = {};
    calcStat.batches.forEach(function (b) {
      b.deliveries.forEach(function (dl) {
        if (!dl.group) return;
        var k = dl.group + '|' + b.date;
        if (!kBatchByDG[k]) kBatchByDG[k] = [];
        kBatchByDG[k].push({ batch: b, dl: dl });
      });
    });

    var intakeCalcs = intakeAll(diagIntakeRows(intakesRaw, model), cfg);
    var jumps = diagJumps(intakeCalcs, moved.at);

    // Индексация по group|date (для всех дат, включая -3 дн. до окна для До->После)
    var intByGD = {}, siftByGD = {}, walkByGD = {}, manByGD = {}, lastMixerByG = {}, mixerDays = {};
    var seeMixer = function (g, d, mixer) { (mixerDays[g] || (mixerDays[g] = {}))[d] = mixer; };
    // Миксеры группы за самый поздний день из ведомостей и просевов: порядок записей на ответ не влияет.
    // В записи может стоять несколько миксеров через запятую.
    var seeLastMixer = function (g, d, mixer) {
      var names = String(mixer || '').split(',').map(mixerKey).filter(Boolean);
      if (!names.length) return;
      var last = lastMixerByG[g];
      if (!last || d > last.date) lastMixerByG[g] = { date: d, names: names };
      else if (d === last.date) last.names = last.names.concat(names);
    };
    intakeCalcs.slice().sort(function (a, b) {
      var da = a.row.date || '', db = b.row.date || '';
      return da < db ? -1 : (da > db ? 1 : 0);
    }).forEach(function (ic) {
      if (!ic.row || !ic.row.group || !ic.row.date) return;
      intByGD[ic.row.group + '|' + ic.row.date] = ic;
      seeLastMixer(ic.row.group, ic.row.date, ic.row.mixer);
    });
    var siftItems = {};
    sessions.forEach(function (s) {
      if ((s.kind || 'TMR') !== 'TMR' || !s.group || !s.date) return;
      var sc = sessionCalc(s, cfg);
      if (sc.n <= 0) return;
      seeLastMixer(s.group, s.date, s.mixer);
      var k = s.group + '|' + s.date;
      (siftItems[k] || (siftItems[k] = [])).push({ s: s, c: sc });
    });
    Object.keys(siftItems).forEach(function (k) {
      var agg = siftDay(siftItems[k], cfg), bad = agg.c.unif === 'Неоднородно';
      agg.items.forEach(function (x) { if (x.s.mixer) seeMixer(x.s.group, x.s.date, x.s.mixer); });
      siftByGD[k] = {
        s: agg.s, c: agg.c,
        mixers: agg.items.filter(function (x) { return bad ? x.c.unif === 'Неоднородно' : siftJudged(x.c); })
          .map(function (x) { return mixerKey(localMixer(x.s.mixer, cfg)); }).filter(Boolean)
      };
    });
    intakesRaw.forEach(function (r) { if (r.group && r.date && r.mixer) seeMixer(r.group, r.date, r.mixer); });
    // Замес главнее ведомости и просева, как и в самой клетке за этот день. Если группу кормили два миксера,
    // помним тот же замес, что показывает клетка: первый в списке замесов, то есть с наибольшим номером.
    Object.keys(model).forEach(function (d) {
      var shown = {};
      model[d].batches.forEach(function (b, i) {
        var id = diagBatchId(b.source, d, i);
        b.recips.forEach(function (r) {
          if (!shown[r.group] || id.localeCompare(shown[r.group].id) > 0) shown[r.group] = { id: id, batch: b };
        });
      });
      Object.keys(shown).forEach(function (g) {
        var b = shown[g].batch;
        if (b.source.mx) seeMixer(g, d, b.mixer);
      });
    });
    walks.forEach(function (w) {
      if (!w.group || !w.date) return;
      var wc = walkCalc(w, cfg);
      if (wc.valid) walkByGD[w.group + '|' + w.date] = { w: w, c: wc };
    });
    manures.forEach(function (m) {
      if (!m.group || !m.date) return;
      var mc = manureCalc(m, cfg);
      if (mc.valid) manByGD[m.group + '|' + m.date] = { m: m, c: mc };
    });

    var cells = {}, cellList = [];
    // Ещё три дня до окна расчёта — для «До → После»; дни идут по порядку, «норму снизили» помнит вчерашнее.
    var allCheckDates = calcDates.slice();
    if (calcDates.length) {
      var firstDn = dayNum(calcDates[0]);
      for (var pre = 1; pre <= 3; pre++) allCheckDates.unshift(isoFromDayNum(firstDn - pre));
    }

    groups.forEach(function (g) {
      var gt = groupTypeFor(g, cfg);
      var refNorm = intakeRefNormFor(gt, cfg);
      var isLact = gt === 'lact' || gt === 'fresh';

      allCheckDates.forEach(function (dIso) {
        var key = g + '|' + dIso;
        var ic = intByGD[key] || null;
        var raw = rawByGD[key] || null, row = raw || {};
        var rec = model[dIso] ? (model[dIso].feeds[g] || null) : null;
        var sf = siftByGD[key] || null;
        var wk = walkByGD[key] || null;
        var mn = manByGD[key] || null;
        var kbHits = kBatchByDG[key] || [];
        var kbMain = kbHits[0] || null;

        var dmi = ic && isNum(ic.dmi) ? ic.dmi : null;
        var j = jumps[key] || null, cmp = Boolean(j && j.days >= DIAG_MIN_DAYS && isNum(j.pct));
        var baseAvg = cmp ? j.base : null, dmiDev = cmp ? diagRound1(j.pct) : null;
        var refPct = ic && isNum(ic.refpct) ? Math.round(ic.refpct * 10) / 10 : null;
        var mixer = (kbMain && kbMain.batch.mixer) || row.mixer || (sf && sf.s.mixer) || diagMixerAt(mixerDays[g], dIso);
        var icFill = ic && ic.mixerFill ? (isNum(ic.mixerFill.pct) ? ic.mixerFill.pct : (isNum(ic.mixerFill.fillPct) ? ic.mixerFill.fillPct : null)) : null;
        var sfFill = sf && sf.c.mixerFill ? (isNum(sf.c.mixerFill.fillPct) ? sf.c.mixerFill.fillPct : (isNum(sf.c.mixerFill.pct) ? sf.c.mixerFill.pct : null)) : null;
        var fillPct = rec ? (rec.fills.length ? Math.round(mean(rec.fills) * 10) / 10 : null) : (isNum(icFill) ? icFill : sfFill);
        // Перегруз — по самому загруженному замесу группы, а в клетке — средняя загрузка
        var fillMax = rec ? Math.max.apply(null, rec.fills) : fillPct;
        var mixDurMin = rec ? rec.mixMin : null;
        var heads = isNum(row.heads) ? row.heads : null;
        var mv = moved.at(g, dIso), prevHeads = isNum(moved.prev[key]) ? moved.prev[key] : null;
        var headsRange = (Array.isArray(row.headsRange) && row.headsRange.length === 2) ? row.headsRange : null;

        var confounder = mv ? 'regroup' : null;

        var hasIntakeNoRef = Boolean(ic && !isNum(dmi));
        var daily = diagDailyFeed(context, g, dIso), feed = daily.feed;
        if (rec) feed.usualPlanPerHead = diagUsualPlan(g, rec.n, pastOf(dIso), model, context.headsAt, moved.at);
        var hasAnyObs = Boolean(raw || sf || wk || mn || kbMain || feed);
        var reasons = diagCellReasons({
          raw: raw, heads: heads, prevHeads: prevHeads, headsRange: headsRange, moved: mv, dmi: dmi, jump: j,
          countReasons: daily.reasons, part: Boolean(rec && rec.part),
          date: dIso, prevCut: diagReason(cells[g + '|' + isoFromDayNum(dayNum(dIso) - 1)], 'NORM_CUT'),
          refPct: ic && isNum(ic.refpct) ? ic.refpct : null, refNorm: refNorm, isLact: isLact,
          sift: sf, walk: wk, manure: mn, fillMax: fillMax, mixDurMin: mixDurMin, spreadThr: cfg.w.spreadThr, starchMax: cfg.m.starchMax,
          feed: feed
        });
        var status = diagCellStatus(reasons, hasAnyObs);

        var cellObj = {
          key: key, group: g, stage: gt, stageLabel: GROUP_TYPE_LABEL[gt] || 'Дойные', isLact: isLact,
          date: dIso, heads: heads, prevHeads: prevHeads, headsRange: headsRange,
          reasons: reasons, approx: Boolean((feed && feed.est) || row.headsIncomplete || row.headsPartial), feed: feed,
          dmi: dmi, baseAvg: baseAvg, dmiDev: dmiDev,
          refPct: refPct, refNorm: refNorm,
          mixer: mixer, fillPct: fillPct, batchKg: row.batchKg || (kbMain ? kbMain.batch.loadKg : null),
          mixDurMin: mixDurMin,
          sift: sf, walk: wk, manure: mn, kepler: kbMain, intake: ic,
          hasIntakeNoRef: hasIntakeNoRef, refNone: Boolean(hasIntakeNoRef && row.refNone),
          confounder: confounder, status: status
        };
        cells[key] = cellObj;
        if (dateSet[dIso]) cellList.push(cellObj);
      });
    });

    var minD = dates[0] || '', maxD = dates[dates.length - 1] || '';
    var siftList = Object.keys(siftByGD).map(function (k) { return siftByGD[k]; });
    var day = diagLastDay(calcDates, model, liveDay), refStat = diagRefDay(intakesRaw, calcDates);
    var roots = diagCards({
      cells: cells, groups: groups, model: model, sifts: siftList, endDate: anchorDate,
      day: day, today: liveDay, dates: calcDates, jumps: jumps,
      idleOn: function (d) { return model[d] && !partial[d] && d !== liveDay ? diagIdleMixers(d, model, pastOf(d)) : []; }
    });

    // 6) Верификация «До → После» для корректирующих мер (на фиксированной базе и фактическом DMI)
    var fixEffects = [];
    events.filter(function (ev) { return ev.isFix || ev.eventType === 'fix' || ev.eventType === 'knives'; }).forEach(function (ev) {
      var evDn = dayNum(ev.date);
      if (!isNum(evDn) || !dates.length || evDn < dayNum(minD) - 2 || evDn > dayNum(maxD)) return;
      var targetGroups = (ev.groups && ev.groups.length) ? ev.groups : groups.filter(function (g) {
        if (ev.mixer) return Boolean(lastMixerByG[g]) && lastMixerByG[g].names.indexOf(mixerKey(ev.mixer)) >= 0;
        var gt = groupTypeFor(g, cfg);
        return gt === 'lact' || gt === 'fresh';
      });
      var beforeDmis = [], afterDmis = [], beforeDevs = [], afterDevs = [];
      var beforeFills = [], afterFills = [], beforeCvs = [], afterCvs = [];
      targetGroups.forEach(function (g) {
        var pre7Vals = [];
        for (var offP = -10; offP <= -4; offP++) {
          var cp = intByGD[g + '|' + isoFromDayNum(evDn + offP)];
          var cpCell = cells[g + '|' + isoFromDayNum(evDn + offP)];
          if (cp && isNum(cp.dmi) && !(cpCell && cpCell.confounder)) pre7Vals.push(cp.dmi);
        }
        var fixedBase = pre7Vals.length ? mean(pre7Vals) : null;
        if (fixedBase === null) {
          for (var off0 = -3; off0 <= -1; off0++) {
            var c0 = cells[g + '|' + isoFromDayNum(evDn + off0)];
            if (c0 && !c0.confounder && isNum(c0.baseAvg) && c0.baseAvg > 0) {
              fixedBase = c0.baseAvg;
              break;
            }
          }
        }
        for (var off = -3; off <= -1; off++) {
          var cb = cells[g + '|' + isoFromDayNum(evDn + off)];
          if (cb && !cb.confounder) {
            if (isNum(cb.dmi)) {
              beforeDmis.push(cb.dmi);
              beforeDevs.push(fixedBase > 0 ? ((cb.dmi / fixedBase - 1) * 100) : (isNum(cb.dmiDev) ? cb.dmiDev : 0));
            } else if (isNum(cb.dmiDev)) {
              beforeDevs.push(cb.dmiDev);
            }
            if (isNum(cb.fillPct)) beforeFills.push(cb.fillPct);
            if (cb.sift && isNum(cb.sift.c.worst)) beforeCvs.push(cb.sift.c.worst);
          }
        }
        for (var offA = 0; offA <= 2; offA++) {
          var ca = cells[g + '|' + isoFromDayNum(evDn + offA)];
          if (ca && !ca.confounder) {
            if (isNum(ca.dmi)) {
              afterDmis.push(ca.dmi);
              afterDevs.push(fixedBase > 0 ? ((ca.dmi / fixedBase - 1) * 100) : (isNum(ca.dmiDev) ? ca.dmiDev : 0));
            } else if (isNum(ca.dmiDev)) {
              afterDevs.push(ca.dmiDev);
            }
            if (isNum(ca.fillPct)) afterFills.push(ca.fillPct);
            if (ca.sift && isNum(ca.sift.c.worst)) afterCvs.push(ca.sift.c.worst);
          }
        }
      });
      var bDmi = beforeDmis.length ? Math.round(mean(beforeDmis) * 10) / 10 : null;
      var aDmi = afterDmis.length ? Math.round(mean(afterDmis) * 10) / 10 : null;
      var dmiDiffKg = (isNum(bDmi) && isNum(aDmi)) ? Math.round((aDmi - bDmi) * 10) / 10 : null;
      var bDev = beforeDevs.length ? Math.round(mean(beforeDevs) * 10) / 10 : null;
      var aDev = afterDevs.length ? Math.round(mean(afterDevs) * 10) / 10 : null;
      var maxBFill = beforeFills.length ? Math.max.apply(null, beforeFills) : null;
      var bFill = beforeFills.length ? Math.round(isNum(maxBFill) && maxBFill > 85 ? maxBFill : mean(beforeFills)) : null;
      var aFill = afterFills.length ? Math.round(mean(afterFills)) : null;
      var maxBCv = beforeCvs.length ? Math.max.apply(null, beforeCvs) : null;
      var bCv = beforeCvs.length ? Math.round((isNum(maxBCv) && maxBCv > cfg.p.cvLimit ? maxBCv : mean(beforeCvs)) * 10) / 10 : null;
      var aCv = afterCvs.length ? Math.round(mean(afterCvs) * 10) / 10 : null;
      var statusFix = 'pending';
      if (afterDmis.length || afterDevs.length || afterCvs.length || afterFills.length) {
        var dmiImproved = isNum(bDmi) && isNum(aDmi) &&
          ((aDmi - bDmi >= 0.5) || (isNum(bDev) && isNum(aDev) && (aDev - bDev >= 3.0) && aDmi > bDmi));
        var dmiWorse = isNum(bDmi) && isNum(aDmi) && ((aDmi - bDmi <= -0.5) || (isNum(bDev) && isNum(aDev) && (aDev - bDev <= -3.0) && aDmi < bDmi));
        var cvImproved = isNum(bCv) && isNum(aCv) && aCv <= cfg.p.cvLimit && bCv > cfg.p.cvLimit;
        var fillImproved = isNum(bFill) && isNum(aFill) && bFill > 85 && aFill <= 85;
        var hadDropBefore = isNum(bDev) && bDev <= -4.0;
        if (dmiWorse) statusFix = 'worse';
        else if (dmiImproved) statusFix = 'confirmed';
        else if (fillImproved || cvImproved) statusFix = hadDropBefore ? 'partial' : 'confirmed';
        else statusFix = 'unchanged';
      }
      fixEffects.push({
        eventId: ev.id || '', date: ev.date, title: ev.title,
        status: statusFix,
        beforeDmi: bDmi, afterDmi: aDmi, dmiDiffKg: dmiDiffKg,
        beforeDev: bDev, afterDev: aDev,
        beforeFill: bFill, afterFill: aFill,
        beforeCv: bCv, afterCv: aCv
      });
    });

    var confounders = cellList.filter(function (c) { return c.confounder === 'regroup'; });

    // Строки матрицы: группы с записями в показанные дни и группы из карточек.
    var rowGroups = groupsIn(dateSet);
    roots.forEach(function (r) { r.groups.forEach(function (h) { rowGroups.push(h.group); }); });

    return {
      anchorDate: anchorDate, anchoredToHistory: anchoredToHistory,
      dates: dates, groups: groups.filter(function (g) { return rowGroups.indexOf(g) >= 0; }), cells: cells, cellList: cellList,
      events: events.filter(function (e) { return dateSet[e.date]; }),
      roots: roots, confounders: confounders, fixEffects: fixEffects,
      day: day, refDay: refStat ? refStat.date : '',
      dayPartial: partial[day] ? day : '',
      dayPartialText: partial[day] ? 'За ' + diagDm(day) + ' замесы есть только до ' + fmtHmMin(partial[day].lastAt) + ', обычно последний около ' +
        fmtHmMin(partial[day].usualAt) + '. Либо день загружен не полностью, либо вечером не кормили. Пропуски, сдвиги и простой за него не считаем.' : '',
      total: diagDayTotal(refStat, groups, cells, jumps),
      keplerStat: keplerStat
    };
  }

  // Сводка на планёрку: итог дня, до пяти карточек с действием, переводы коров и контроль мер. Не длиннее 3 900 знаков.
  function buildMorningBriefing(diag, opts) {
    if (!diag) return '';
    var roots = diag.roots || [], clip = function (s, n) { return s.length > n ? s.slice(0, n - 1) + '…' : s; };
    var lines = ['ПЛАНЁРКА МТФ · ' + (diag.anchorDate ? ruDate(diag.anchorDate) : 'сегодня') + (diag.anchoredToHistory ? ' (последние данные)' : '')];
    lines.push(diagTotalText(diag.total));
    if (diag.dayPartialText) lines.push(diag.dayPartialText);
    if (!roots.length) lines.push('Событий, которые нужно разобрать, нет.');
    roots.slice(0, DIAG_SHOW_CARDS).forEach(function (r, idx) {
      lines.push('', (idx + 1) + ') [' + (r.level === 'bad' ? 'КРИТИЧНО' : 'ПРОВЕРИТЬ') + '] ' + r.title, '   ' + clip(r.text, 400), '   Шаг: ' + r.action);
    });
    if (roots.length > DIAG_SHOW_CARDS) lines.push('', 'Ещё ' + (roots.length - DIAG_SHOW_CARDS) + ' — в программе');
    var movedCells = (diag.confounders || []).filter(function (c) { return c.date === diag.day || c.date === diag.refDay; });
    if (movedCells.length) {
      lines.push('', 'Перевод коров, день с обычным не сравниваем: ' + clip(movedCells.map(function (c) {
        return c.group + ' (' + diagDm(c.date) + ')';
      }).join(', '), 500));
    }
    if (diag.fixEffects && diag.fixEffects.length) {
      lines.push('', 'Контроль мер (До → После): ' + clip(diag.fixEffects.map(function (fe) {
        var stTxt = fe.status === 'confirmed' ? 'эффект подтверждён'
          : (fe.status === 'partial' ? 'частичный отклик'
            : (fe.status === 'unchanged' ? 'без изменений'
              : (fe.status === 'worse' ? 'ухудшение' : 'ожидание')));
        return fe.title + ' — ' + stTxt;
      }).join('; '), 700));
    }
    var foot = opts && opts.footer ? '\n\n' + opts.footer : '';
    return clip(lines.join('\n'), DIAG_BRIEF_MAX - foot.length) + foot;
  }

  return {
    MARKS: MARKS, manureNormsFor: manureNormsFor, manureCalc: manureCalc, manureOff: manureOff, groupInsights: groupInsights,
    EVENT_TYPES: EVENT_TYPES, EVENT_TYPE_LABEL: EVENT_TYPE_LABEL,
    parseHmMin: parseHmMin, fmtHmMin: fmtHmMin, isoFromDayNum: isoFromDayNum, dateListEndingAt: dateListEndingAt,
    medianNum: medianNum, clusterUnloadSlots: clusterUnloadSlots,
    sanitizeKeplerDayData: sanitizeKeplerDayData, buildKeplerDayData: buildKeplerDayData, keplerDayIssue: keplerDayIssue, analyzeKeplerPeriod: analyzeKeplerPeriod,
    mixerKey: mixerKey, shiftCrewMap: shiftCrewMap, localMixer: localMixer, shiftOperFor: shiftOperFor, shiftPattern: shiftPattern, shiftPhase: shiftPhase,
    diagnoseFarm: diagnoseFarm, diagTotalText: diagTotalText, buildMorningBriefing: buildMorningBriefing,
    GROUP_TYPES: GROUP_TYPES, GROUP_TYPE_LABEL: GROUP_TYPE_LABEL,
    GROUP_TMR_NORMS: GROUP_TMR_NORMS, HEIFER_TMR_NORMS: HEIFER_TMR_NORMS, tmrProfileFor: tmrProfileFor,
    isHeiferGroupType: isHeiferGroupType, groupTypeFor: groupTypeFor, intakeRefNormFor: intakeRefNormFor, walkNormsFor: walkNormsFor,
    isKeplerWarehouseName: isKeplerWarehouseName, matchKeplerGroupToLocal: matchKeplerGroupToLocal,
    milkDpValue: milkDpValue, milkDpState: milkDpState, milkDpRebind: milkDpRebind,
    aggregateKeplerItemsByLocal: aggregateKeplerItemsByLocal, mergeKeplerHeads: mergeKeplerHeads,
    VERTICAL_MIXER_FILL_SOURCE: VERTICAL_MIXER_FILL_SOURCE,
    mixerSpecFor: mixerSpecFor, mixerVolumeFor: mixerVolumeFor, mixerMaxKgFor: mixerMaxKgFor, mixerFillStatus: mixerFillStatus, mixerFillCalc: mixerFillCalc,
    MANURE_SCORES: MANURE_SCORES, walkDefaultStage: walkDefaultStage, walkCalc: walkCalc, walkSummaryText: walkSummaryText,
    DM_CROPS: DM_CROPS, DM_STORAGES: DM_STORAGES, DM_STORAGE_LABEL: DM_STORAGE_LABEL, DM_TAGS: DM_TAGS,
    DM_NORMS_PSU: DM_NORMS_PSU, TMR_DM_NORMS: TMR_DM_NORMS, tmrDmNormFor: tmrDmNormFor,
    dmStoragesForCrop: dmStoragesForCrop, dmNormFor: dmNormFor,
    cropsForKind: cropsForKind, kindForCrop: kindForCrop, defaultCropForKind: defaultCropForKind,
    sampleWeightRange: sampleWeightRange,
    dmRepCalc: dmRepCalc, dmCalc: dmCalc, dmEditMark: dmEditMark, dmBoard: dmBoard, dmSummaryText: dmSummaryText,
    SIEVES: SIEVES, KINDS: KINDS, defaults: defaults, isNum: isNum, mean: mean, sd: sd, cv: cv,
    fmt: fmt, fix: fix, signed: signed, sampleCalc: sampleCalc, dgm: dgm, sgm: sgm, normsFor: normsFor,
    flags: flags, verdictText: verdictText, sessionCalc: sessionCalc, sessionHints: sessionHints, dayFeedSummary: dayFeedSummary, siftDay: siftDay,
    parseSumInput: parseSumInput, parseNumInput: parseNumInput, sanitizeIntakeMixerFields: sanitizeIntakeMixerFields,
    intakeDefaultStage: intakeDefaultStage, intakeCalc: intakeCalc, validIntakeHeads: validIntakeHeads, validIntakeMilk: validIntakeMilk, applyMilk: applyMilk, feStatus: feStatus,
    intakePrev: intakePrev, intakeDoubts: intakeDoubts,
    intakeDataQuality: intakeDataQuality, weightedIntakeStats: weightedIntakeStats, dmiDayTrendStatus: dmiDayTrendStatus,
    intakeAll: intakeAll, intakeFixed: intakeFixed, intakeFixText: intakeFixText, intakeDropMax: intakeDropMax,
    intakeMovedHow: intakeMovedHow, intakeMovedNote: intakeMovedNote, DIAG_MIN_DAYS: DIAG_MIN_DAYS,
    intakeJumps: intakeJumps, jumpText: jumpText, roundParts: roundParts, dmShiftText: dmShiftText, summaryText: summaryText, ruDate: ruDate, dayNum: dayNum,
    tempText: tempText, weatherText: weatherText, findPlaces: findPlaces
  };
});
