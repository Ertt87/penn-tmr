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
    else if (has(row.milk) && (row.milk <= 0 || row.milk > 120)) r.check = 'Надой должен быть от 0 до 120 кг/гол';
    else if (has(row.batchKg) && (row.batchKg <= 0 || row.batchKg > 1000000)) r.check = 'Масса замеса должна быть от 0 до 1 000 000 кг';
    else if (has(row.mixerFillPct) && (row.mixerFillPct <= 0 || row.mixerFillPct > 300)) r.check = 'Загрузка миксера должна быть от 0 до 300 %';
    else if (has(row.mixerFillMinPct) && (row.mixerFillMinPct <= 0 || row.mixerFillMinPct > 300)) r.check = 'Мин. загрузка миксера должна быть от 0 до 300 %';
    else if (has(row.mixerFillMaxPct) && (row.mixerFillMaxPct <= 0 || row.mixerFillMaxPct > 300)) r.check = 'Макс. загрузка миксера должна быть от 0 до 300 %';
    if (r.check) return r;
    var hasExplicitType = Boolean(st && st.groupTypes && row.group && normalizeGroupType(st.groupTypes[row.group]));
    var stage = hasExplicitType ? groupTypeFor(row.group, st) : (normalizeGroupType(row.stage) || groupTypeFor(row.group, st));
    var refNorm = intakeRefNormFor(stage, st);
    var refLo = refNorm[0], refHi = refNorm[1];
    r.stage = stage;
    r.refNorm = [refLo, refHi];
    r.feddm = row.fed * row.dm / 100 / row.heads;
    r.mixerFill = intakeMixerFill(row, st);
    if (has(row.milk) && row.milk > 0) r.milk = row.milk;
    if (!has(row.ref)) { r.valid = true; r.check = row.refNone ? 'Остатки не взвешивали — потребление не считается' : 'Нет остатков — потребление не считается'; return r; }
    var dmi = (row.fed * row.dm - row.ref * (has(row.refdm) ? row.refdm : row.dm)) / 100 / row.heads;
    if (dmi < 0) { r.check = 'Потребление СВ меньше нуля — проверьте массу и СВ остатков'; return r; }
    r.valid = true;
    r.refpct = row.ref / row.fed * 100;
    r.asfed = (row.fed - row.ref) / row.heads;
    r.dmi = dmi;
    if (has(r.milk) && r.milk > 0 && dmi > 0) {
      r.fe = r.milk / dmi;
      r.feStatus = feStatus(r.fe, stage);
    }
    r.verdict = r.refpct < refLo ? 'Мало остатков' : (r.refpct > refHi ? 'Много остатков' : 'В норме');
    r.check = 'ОК';
    return r;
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
    var mSum = 0, mDmSum = 0, mHeads = 0, feDays = 0;
    order.forEach(function (item) {
      var c = typeof item === 'string' ? dedup[item] : item;
      if (!c || !c.row) return;
      var h = c.row.heads;
      if (!isNum(h) || h <= 0) return;
      if (isNum(c.dmi)) {
        dmSum += c.dmi * h;
        dmHeads += h;
        dmDays++;
        if (isNum(c.milk) && c.milk > 0 && c.dmi > 0) {
          mSum += c.milk * h;
          mDmSum += c.dmi * h;
          mHeads += h;
          feDays++;
        }
      }
    });
    return {
      dmiWeighted: dmHeads > 0 ? (dmSum / dmHeads) : null,
      totalDmKg: dmSum,
      headDays: dmHeads,
      rowsCount: dmDays,
      milkWeighted: mHeads > 0 ? (mSum / mHeads) : null,
      feWeighted: mDmSum > 0 ? (mSum / mDmSum) : null,
      feHeadDays: mHeads,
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
     стали новым уровнем, и возврат — настоящий скачок. */
  var JUMP_PCT = 8, JUMP_SAME_PCT = 3;
  var JUMP_ORDERS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  function intakeJumps(calcs, opts) {
    var o = opts || {}, asfed = o.metric === 'asfed', key = asfed ? 'asfed' : 'dmi', byDay = {};
    (calcs || []).forEach(function (c) {
      var d = c && c.valid && c.row ? dayNum(c.row.date) : NaN;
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
    var judge = function (x, prev, base, thr) {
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
      r.jump = Boolean(r.kind) && Math.abs(r.pct) > thr;
      return r;
    };
    var run = null, past = null;       // отклонение, которое держится сейчас, и последнее закончившееся
    // Вернулся ли показатель к уровню до закончившегося отклонения; null — нет или судить не по чему.
    var backTo = function (x, near, base, thr) {
      var before = near.filter(function (b) { return b.i < past.from; });
      var level = before.length < 2 ? null : medianNum(before.map(function (b) { return b.v; }));
      if (!(level > 0)) return null;
      // Дни отклонения: пока оно держалось и позже, если показатель так и не вернулся, а просто стал привычным.
      var off = base.filter(function (b) {
        return b.i >= past.from && (b.i <= past.to || (b.v / level - 1) * 100 * past.dir > thr / 2);
      }).length;
      if (!off || off * 2 > base.length || Math.abs(x.v / level - 1) * 100 > thr + 1e-9) return null;
      return { since: past.date, dir: past.dir, level: level };
    };
    return days.map(function (x, i) {
      var near = days.slice(Math.max(0, i - 14), i).filter(function (b) { return b.day >= x.day - 14; }), steps = [];
      for (var k = 1; k < near.length; k++) if (near[k - 1].v > 0) steps.push(Math.abs(near[k].v / near[k - 1].v - 1) * 100);
      var thr = Math.max(JUMP_PCT, 2 * (medianNum(steps) || 0));
      var base = near.filter(function (b) { return b.day >= x.day - 7; }), p = x.i ? all[x.i - 1] : null;
      var prev = p && p.day >= x.day - 7 ? { heads: p.row.heads, fed: p.row.fed, vs: 'prev' } : null;
      var r = judge(x, prev, base, thr), dir = r.pct < 0 ? -1 : 1;
      r.date = x.row.date; r.value = x.v; r.now = { feed: x.f[0], ref: x.f[1].kg, dm: x.f[2] }; r.days = base.length; r.thr = thr; r.doubt = '';
      if (r.jump) {
        var sure = base.filter(function (b) { return b.row.ref !== 0; });
        if (r.kind === 'appetite' && x.row.ref === 0) r.doubt = 'today';
        else if (sure.length < base.length) {
          var r2 = judge(x, prev, sure, thr);
          if (!r2.jump || r2.kind !== r.kind || r2.pct * r.pct < 0) r.doubt = 'base';
        }
      }
      // Пока отклонение той же стороны не вернулось хотя бы к половине порога, это всё ещё тот же скачок.
      if (run && (r.pct === null || run.dir !== dir || Math.abs(r.pct) <= thr / 2)) { past = run; run = null; }
      r.back = r.jump && !run && past && past.dir !== dir ? backTo(x, near, base, thr) : null;
      if (r.back) { r.jump = false; r.doubt = ''; }
      r.since = run ? run.date : '';
      r.deeper = r.jump && run && Math.abs(r.pct) > Math.abs(run.last.pct) + thr ? run.last : null;
      r.mark = r.jump && (!run || Boolean(r.deeper));
      if (r.mark) {
        if (!run) run = { dir: dir, date: r.date, from: x.i, marks: [] };
        run.last = { date: r.date, pct: r.pct };
        run.marks.push(r.date);
      }
      if (run) run.to = x.i;
      r.marks = run ? run.marks.slice() : [];
      return r;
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
        estimated: Boolean(last.row.headsSource === 'current' || last.row.fedEstimated || last.row.headsIncomplete || last.row.headsPartial)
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

  function hmDiffSigned(actualMin, targetMin) {
    if (!isNum(actualMin) || !isNum(targetMin)) return 0;
    var d = actualMin - targetMin;
    if (d > 720) d -= 1440;
    if (d < -720) d += 1440;
    return Math.round(d);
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

  function matchScheduleSlots(planMinsRaw, factMinsRaw, opts) {
    var plans = (planMinsRaw || []).filter(isNum).slice().sort(function (a, b) { return a - b; });
    if (!plans.length) return null;
    var facts = [];
    (factMinsRaw || []).filter(isNum).sort(function (a, b) { return a - b; }).forEach(function (m) {
      if (!facts.length || facts[facts.length - 1] !== m) facts.push(m);
    });
    var o = opts || {};
    var isToday = Boolean(o.isToday);
    var nowMin = isNum(o.nowMin) ? o.nowMin : null;
    var slots = [], matchedCount = 0, missedCount = 0, pendingCount = 0, maxAbsDelay = 0, worstSignedDelay = 0;
    for (var i = 0; i < plans.length; i++) {
      var p = plans[i];
      var lo = i === 0 ? Math.max(0, p - 210) : Math.round((plans[i - 1] + p) / 2);
      var hi = i === plans.length - 1 ? Math.min(1439, p + 210) : Math.round((p + plans[i + 1]) / 2) - 1;
      var bestF = null, bestAbs = Infinity;
      facts.forEach(function (f) {
        if (f >= lo && f <= hi) {
          var ad = Math.abs(f - p);
          if (ad < bestAbs) { bestAbs = ad; bestF = f; }
        }
      });
      if (bestF !== null) {
        var del = Math.round(bestF - p);
        matchedCount++;
        if (Math.abs(del) > maxAbsDelay) maxAbsDelay = Math.abs(del);
        if (Math.abs(del) > Math.abs(worstSignedDelay)) worstSignedDelay = del;
        slots.push({ planMin: p, factMin: bestF, delayMin: del, status: 'matched' });
      } else if (isToday && nowMin !== null && nowMin <= Math.min(1439, p + 45)) {
        pendingCount++;
        slots.push({ planMin: p, factMin: null, delayMin: 0, status: 'pending' });
      } else {
        missedCount++;
        slots.push({ planMin: p, factMin: null, delayMin: 0, status: 'missed' });
      }
    }
    return {
      slots: slots,
      planCount: plans.length,
      matchedCount: matchedCount,
      missedCount: missedCount,
      pendingCount: pendingCount,
      maxAbsDelay: maxAbsDelay,
      worstSignedDelay: worstSignedDelay,
      onTime: missedCount === 0 && maxAbsDelay <= 30 && (matchedCount > 0 || pendingCount === plans.length)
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

  function sanitizeKeplerDayData(kd, maxBytes) {
    if (!kd || typeof kd !== 'object') return null;
    var dateStr = String(kd.date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
    var tier = kd.tier === 'B' ? 'B' : 'A';
    var target = (isNum(maxBytes) && maxBytes > 1024) ? Math.min(63000, Math.round(maxBytes)) : 63000;

    var groupsOut = [];
    (Array.isArray(kd.groups) ? kd.groups : []).slice(0, 100).forEach(function (g) {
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
    (Array.isArray(kd.batches) ? kd.batches : []).slice(0, 120).forEach(function (b) {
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

  function buildKeplerDayData(unloadsRes, st, sessionsForDate) {
    if (!unloadsRes || !unloadsRes.date) return null;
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
        return String(rec.localGroup || '').trim();
      }
      if (isKeplerWarehouseName(kn)) return '';
      return String(kn || '').trim();
    };
    var groupsOut = [];
    (unloadsRes.items || []).forEach(function (it) {
      var gid = String(it.groupId || ''), kn = String(it.keplerName || '');
      var loc = resolveLocal(gid, kn);
      if (!loc && !kgMap[gid] && isKeplerWarehouseName(kn)) return;
      var slots = clusterUnloadSlots(it.unloadObs, it.firstAt, it.lastAt, it.unloadTimes);
      var ge = {
        gid: gid.slice(0, 40), kn: kn.slice(0, 200), g: (loc || kn).slice(0, 200),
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
    var batchesOut = (unloadsRes.batches || []).slice(0, 120).map(function (b) {
      var mx = localMixer(b.mixerName, cfg);
      var op = String(b.operator || '').trim();
      var opSrc = op ? 'kepler' : '';
      if (!op && siftOpsByMixer[mixerKey(mx)]) { op = siftOpsByMixer[mixerKey(mx)]; opSrc = 'sift'; }
      else if (!op && shiftOp) { op = shiftOp; opSrc = 'shift'; }
      var grpsOut = (b.groupDeliveries || []).slice(0, 20).map(function (dl) {
        var gid = String(dl.groupId || ''), kn = String(dl.keplerName || '');
        var outD = {
          gid: gid.slice(0, 40), kn: kn.slice(0, 200), g: (resolveLocal(gid, kn) || kn).slice(0, 200),
          rawKg: Math.round((dl.rawKg || 0) * 10) / 10, effKg: Math.round((dl.effKg || 0) * 10) / 10,
          est: Boolean(dl.estimated)
        };
        if (isNum(dl.plannedKg) && dl.plannedKg > 0) outD.planKg = Math.round(dl.plannedKg * 10) / 10;
        if (dl.time && isNum(parseHmMin(dl.time))) outD.t = dl.time;
        return outD;
      });
      var be = {
        pid: String(b.processId || '').slice(0, 80), mx: mx.slice(0, 200),
        loadKg: Math.round((b.loadKg || 0) * 10) / 10,
        unlKg: Math.round((isNum(b.rawUnloadedKg) ? b.rawUnloadedKg : (b.unloadedKg || 0)) * 10) / 10,
        effUnlKg: Math.round((b.unloadedKg || 0) * 10) / 10,
        loadsCnt: Math.round(b.loadsCount || 0),
        zeroCnt: Math.round(b.zeroCount || 0),
        iss: Math.round(b.issuesCount || 0),
        grps: grpsOut
      };
      if (op) { be.op = op.slice(0, 200); be.opSrc = opSrc; }
      if (isNum(b.plannedKg) && b.plannedKg > 0) be.planKg = Math.round(b.plannedKg * 10) / 10;
      if (isNum(b.fillPct)) be.fill = Math.round(b.fillPct * 10) / 10;
      if (isNum(b.mixMin)) be.mixMin = Math.round(b.mixMin * 10) / 10;
      if (b.firstLoadAt && isNum(parseHmMin(b.firstLoadAt))) be.t0 = b.firstLoadAt;
      if (b.firstAt && isNum(parseHmMin(b.firstAt))) be.t1 = b.firstAt;
      if (b.lastAt && isNum(parseHmMin(b.lastAt)) && b.lastAt !== b.firstAt) be.t2 = b.lastAt;
      if (Array.isArray(b.components) && b.components.length) be.comps = b.components.slice(0, 25);
      return be;
    });
    return sanitizeKeplerDayData({
      date: unloadsRes.date,
      tier: unloadsRes.tier || (batchesOut.some(function (b) { return b.comps && b.comps.length; }) ? 'B' : 'A'),
      groups: groupsOut.slice(0, 100),
      batches: batchesOut
    });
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

  function analyzeKeplerPeriod(keplerDaysRaw, sessionsRaw, intakesRaw, st, opts) {
    var cfg = st || defaults();
    var o = opts || {};
    var daysN = (o.days === 7 || o.days === 30) ? o.days : 14;
    var crewMap = shiftCrewMap(o.shifts, cfg);
    var kgMap = cfg.keplerGroups || {};
    var fSched = cfg.feedingSchedule || {};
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

    // Карта просевов TMR по (date|group) и (date|mixer) для ср. CV и атрибуции смены
    var siftByDM = {}, siftByDG = {};
    sessions.forEach(function (s) {
      if (!dateSet[s.date]) return;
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

    var resolveLocal = function (gid, kn, gRaw) {
      var rec = gid ? kgMap[String(gid)] : null;
      if (rec && typeof rec === 'object') {
        if (rec.enabled === false) return '';
        return String(rec.localGroup || gRaw || kn || '').trim();
      }
      if (kn && isKeplerWarehouseName(kn)) return '';
      return String(gRaw || kn || '').trim();
    };

    // Сбор базовых окон кормления по каждой группе (от 1 до 4 слотов)
    var slotObsByGrp = {}, mealCountsByGrp = {};
    var kDayMap = {};
    var extractGrpFactMins = function (g) {
      if (g && Array.isArray(g.times) && g.times.length) {
        return g.times.map(parseHmMin).filter(isNum).sort(function (a, b) { return a - b; });
      }
      return [g && g.t1, g && g.t2].map(parseHmMin).filter(isNum).sort(function (a, b) { return a - b; });
    };
    keplerList.forEach(function (d) {
      if (!dateSet[d.date]) return;
      kDayMap[d.date] = d;
      (d.groups || []).forEach(function (g) {
        var loc = resolveLocal(g.gid, g.kn, g.g);
        if (!loc) return;
        var fms = extractGrpFactMins(g);
        if (!fms.length) return;
        if (!slotObsByGrp[loc]) slotObsByGrp[loc] = [];
        for (var si = 0; si < Math.min(4, fms.length); si++) {
          if (!slotObsByGrp[loc][si]) slotObsByGrp[loc][si] = [];
          slotObsByGrp[loc][si].push(fms[si]);
        }
        (mealCountsByGrp[loc] = mealCountsByGrp[loc] || []).push(Math.min(4, fms.length));
      });
    });

    var baselineByGrp = {};
    Object.keys(slotObsByGrp).concat(Object.keys(fSched)).forEach(function (loc) {
      if (baselineByGrp[loc]) return;
      var custom = Array.isArray(fSched[loc]) ? fSched[loc].map(parseHmMin).filter(isNum).sort(function (a, b) { return a - b; }).slice(0, 4) : [];
      var histSlots = (slotObsByGrp[loc] || []).map(function (arr) { return arr && arr.length ? Math.round(medianNum(arr)) : null; }).filter(isNum);
      var mArr = mealCountsByGrp[loc] || [];
      var bMeals = custom.length ? custom.length : (mArr.length ? Math.max(1, Math.min(4, Math.round(medianNum(mArr)))) : Math.max(1, histSlots.length));
      var planMins = custom.length ? custom : histSlots.slice(0, bMeals);
      baselineByGrp[loc] = {
        t1Min: isNum(planMins[0]) ? planMins[0] : null,
        t2Min: isNum(planMins[1]) ? planMins[1] : null,
        planMins: planMins,
        meals: Math.max(1, planMins.length || bMeals),
        isCustom: custom.length > 0
      };
    });

    var batches = [];
    var hasCompsAny = false;
    var todayNowIso = o.todayIso || '';
    var todayNowMin = isNum(o.nowMin) ? o.nowMin : null;
    dates.forEach(function (dIso) {
      var kd = kDayMap[dIso];
      if (!kd) return;
      var kGrpSections = {};
      (kd.groups || []).forEach(function (g) {
        var loc = resolveLocal(g.gid, g.kn, g.g);
        if (!loc) return;
        if (!kGrpSections[loc]) kGrpSections[loc] = [];
        kGrpSections[loc].push(g);
      });
      Object.keys(kGrpSections).forEach(function (loc) {
        kGrpSections[loc].sort(function (a, b) {
          return String(a.gid || '').localeCompare(String(b.gid || '')) ||
            String(a.kn || a.g || '').localeCompare(String(b.kn || b.g || ''), 'ru');
        });
      });

      (kd.batches || []).forEach(function (b) {
        var mx = localMixer(b.mx, cfg) || 'Миксер';
        var op = String(b.op || '').trim();
        var opSrc = b.opSrc || (op ? 'kepler' : '');
        var dmHits = siftByDM[dIso + '|' + mixerKey(mx)] || [];
        var planOp = shiftOperFor(crewMap, dIso, mx);
        if (planOp) { op = planOp; opSrc = 'plan'; }
        if (!op && dmHits.length && dmHits[0].s.oper) { op = dmHits[0].s.oper; opSrc = 'sift'; }
        if (!op && cfg.shiftMap && cfg.shiftMap[dIso]) { op = String(cfg.shiftMap[dIso]); opSrc = 'shift'; }
        if (!op) { op = 'Смена ' + dIso.slice(8); opSrc = 'date'; }

        var grps = (b.grps || []).map(function (dl) {
          var loc = resolveLocal(dl.gid, dl.kn, dl.g) || String(dl.g || dl.kn || '');
          var secs = kGrpSections[loc] || [];
          var matchedSec = (dl.gid && secs.filter(function (s0) { return String(s0.gid || '') === String(dl.gid); })[0]) || secs[0] || null;
          var checkSecs = matchedSec && secs.length <= 1 ? [matchedSec] : (secs.length ? secs : (matchedSec ? [matchedSec] : []));
          var base = baselineByGrp[loc] || {};
          var planMins = Array.isArray(base.planMins) ? base.planMins : [];
          var d1 = 0, d2 = 0, missedSlots = 0, maxDelayAbsGrp = 0, worstSignedGrp = 0;
          var schedOnTime = true, hasSchedEval = false;
          var primaryInfo = matchedSec || {};
          var t1Fact = primaryInfo.t1 || dl.t || b.t1 || '';
          var t2Fact = primaryInfo.t2 || '';

          if (planMins.length && checkSecs.length) {
            hasSchedEval = true;
            checkSecs.forEach(function (secInfo) {
              var fms = extractGrpFactMins(secInfo);
              if (!fms.length && (dl.t || b.t1)) {
                var fbM = parseHmMin(dl.t || b.t1);
                if (isNum(fbM)) fms = [fbM];
              }
              var ms = matchScheduleSlots(planMins, fms, {
                isToday: Boolean(todayNowIso && dIso === todayNowIso),
                nowMin: todayNowMin
              });
              if (ms) {
                if (ms.missedCount > 0) missedSlots = Math.max(missedSlots, ms.missedCount);
                if (!ms.onTime) schedOnTime = false;
                if (ms.maxAbsDelay > maxDelayAbsGrp) maxDelayAbsGrp = ms.maxAbsDelay;
                if (Math.abs(ms.worstSignedDelay) > Math.abs(worstSignedGrp)) worstSignedGrp = ms.worstSignedDelay;
                if (ms.slots[0] && ms.slots[0].status === 'matched' && Math.abs(ms.slots[0].delayMin) >= Math.abs(d1)) {
                  d1 = ms.slots[0].delayMin;
                }
                if (ms.slots[1] && ms.slots[1].status === 'matched' && Math.abs(ms.slots[1].delayMin) >= Math.abs(d2)) {
                  d2 = ms.slots[1].delayMin;
                }
              }
            });
          } else {
            d1 = (t1Fact && isNum(base.t1Min)) ? hmDiffSigned(parseHmMin(t1Fact), base.t1Min) : 0;
            d2 = (t2Fact && isNum(base.t2Min)) ? hmDiffSigned(parseHmMin(t2Fact), base.t2Min) : 0;
            if ((base.meals || 1) >= 2 && !t2Fact) missedSlots = 1;
            maxDelayAbsGrp = Math.max(Math.abs(d1), Math.abs(d2));
            schedOnTime = missedSlots === 0 && maxDelayAbsGrp <= 30;
            hasSchedEval = Boolean(t1Fact || missedSlots > 0);
          }

          var missed2 = missedSlots > 0;
          var gPlan = isNum(dl.planKg) && dl.planKg > 0 ? dl.planKg : null;
          var errPct = (gPlan && isNum(dl.effKg)) ? Math.round(((dl.effKg / gPlan) - 1) * 1000) / 10 : null;
          return {
            gid: dl.gid || '', group: loc, rawKg: dl.rawKg || 0, effKg: dl.effKg || 0,
            planKg: gPlan, errPct: errPct, estimated: Boolean(dl.est),
            t1Plan: fmtHmMin(base.t1Min), t1Fact: t1Fact, delayT1: d1,
            t2Plan: fmtHmMin(base.t2Min), t2Fact: t2Fact, delayT2: d2,
            missedT2: missed2, missedSlots: missedSlots, planSlotsCount: planMins.length || (base.meals || 1),
            onTime: schedOnTime, hasSchedEval: hasSchedEval, maxDelayAbs: maxDelayAbsGrp,
            schedSource: base.isCustom ? 'custom' : 'history'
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

        var loadKg = b.loadKg || 0;
        var unlKg = isNum(b.unlKg) ? b.unlKg : (b.effUnlKg || 0);
        var residKg = loadKg > 0 ? Math.round((unlKg - loadKg) * 10) / 10 : null;
        var residPct = (loadKg > 0 && isNum(residKg)) ? Math.round((residKg / loadKg) * 1000) / 10 : null;
        var worstD1 = 0, worstD2 = 0, anyMissed2 = false, maxMissedSlots = 0, allGrpsOnTime = true, anySchedEval = false;
        grps.forEach(function (dg) {
          if (Math.abs(dg.delayT1) > Math.abs(worstD1)) worstD1 = dg.delayT1;
          if (Math.abs(dg.delayT2) > Math.abs(worstD2)) worstD2 = dg.delayT2;
          if (dg.missedT2) anyMissed2 = true;
          if ((dg.missedSlots || 0) > maxMissedSlots) maxMissedSlots = dg.missedSlots;
          if (dg.hasSchedEval) anySchedEval = true;
          if (dg.hasSchedEval && !dg.onTime) allGrpsOnTime = false;
        });
        batches.push({
          id: b.pid, date: dIso, mixer: mx, oper: op, opSrc: opSrc,
          groupLabel: grps.map(function (x) { return x.group; }).join(' + ') || '—',
          sharedCount: grps.length,
          loadKg: loadKg, unlKg: unlKg, effUnlKg: b.effUnlKg || unlKg,
          planKg: isNum(b.planKg) ? b.planKg : null,
          residualKg: residKg, residualPct: residPct,
          fillPct: isNum(b.fill) ? b.fill : null,
          mixMin: isNum(b.mixMin) ? b.mixMin : null,
          t0: b.t0 || '', t1: b.t1 || '', t2: b.t2 || '',
          delayT1: worstD1, delayT2: worstD2, missedT2: anyMissed2, missedSlots: maxMissedSlots,
          onTime: anySchedEval ? allGrpsOnTime : (Math.abs(worstD1) <= 30 && Math.abs(worstD2) <= 30 && !anyMissed2),
          zeroCnt: b.zeroCnt || 0, issCnt: b.iss || 0,
          hasSensorIssue: (b.zeroCnt || 0) > 0 || (b.iss || 0) > 0,
          cv: isNum(avgCv) ? Math.round(avgCv * 10) / 10 : null,
          deliveries: grps, components: comps
        });
      });
    });

    // Fallback: если keplerDays ещё не подтянуты, собираем сводку по имеющимся intake + session с миксерами
    var fallbackFromIntake = !batches.length;
    if (fallbackFromIntake) {
      var seenFB = {};
      intakes.forEach(function (rw) {
        if (!dateSet[rw.date] || !rw.mixer) return;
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
          residualKg: null, residualPct: null, fillPct: isNum(rw.mixerFillPct) ? rw.mixerFillPct : null,
          mixMin: null, t0: '', t1: '', t2: '', delayT1: 0, delayT2: 0, missedT2: false,
          zeroCnt: rw.fedEstimated ? 1 : 0, issCnt: 0, hasSensorIssue: Boolean(rw.fedEstimated),
          cv: (dmH[0] && isNum(dmH[0].c.worst)) ? Math.round(dmH[0].c.worst * 10) / 10 : null,
          deliveries: [{ group: rw.group, rawKg: rw.fed || 0, effKg: rw.fed || 0, planKg: null, errPct: null, estimated: Boolean(rw.fedEstimated) }],
          components: []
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
    var schedTot = 0, schedOk = 0, maxDelay = 0, missedCnt = 0;
    var fillTot = 0, fillOk = 0, fillOver = 0, fillLow = 0;
    var residTot = 0, residOk = 0, sensorCnt = 0;
    var compMap = {}, grpPlanMap = {}, daySchedMap = {}, boardOper = {}, boardMixer = {}, boardCrew = {}, boardShift = {};

    var updBoard = function (map, key, b) {
      if (!map[key]) {
        map[key] = {
          key: key, date: b.date, mixer: b.mixer || '—', oper: b.oper || '—', opSrc: b.opSrc || '', days: {}, kg: 0,
          n: 0, mOk: 0, mTot: 0, fillOk: 0, fillTot: 0, fillSum: 0, schOk: 0, schTot: 0, cvSum: 0, cvCnt: 0, residOk: 0, residTot: 0, missed: 0, sensor: 0
        };
      }
      var r = map[key];
      r.n++;
      r.days[b.date] = true;
      r.kg += b.effUnlKg || 0;
      if (b.missedT2) r.missed++;
      if (b.hasSensorIssue) r.sensor++;
      if (isNum(b.fillPct)) { r.fillTot++; r.fillSum += b.fillPct; if (b.fillPct >= 40 && b.fillPct <= 85) r.fillOk++; }
      if (b.t1 || b.missedT2) { r.schTot++; if (b.onTime !== undefined ? b.onTime : (Math.abs(b.delayT1) <= 30 && Math.abs(b.delayT2) <= 30 && !b.missedT2)) r.schOk++; }
      if (isNum(b.residualPct)) { r.residTot++; if (Math.abs(b.residualPct) <= 2.0) r.residOk++; }
      if (isNum(b.cv)) { r.cvSum += b.cv; r.cvCnt++; }
      if (activeTier === 'B') {
        b.components.forEach(function (c) { r.mTot++; if (Math.abs(c.errPct) <= c.tol) r.mOk++; });
      } else {
        b.deliveries.forEach(function (dl) { if (isNum(dl.errPct)) { r.mTot++; if (Math.abs(dl.errPct) <= 3.0) r.mOk++; } });
      }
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
      if (isNum(b.fillPct)) {
        fillTot++;
        if (b.fillPct >= 40 && b.fillPct <= 85) fillOk++;
        else if (b.fillPct > 85) fillOver++;
        else fillLow++;
      }
      if (b.t1 || b.missedT2) {
        schedTot++;
        if (b.onTime !== undefined ? b.onTime : (Math.abs(b.delayT1) <= 30 && Math.abs(b.delayT2) <= 30 && !b.missedT2)) schedOk++;
        if (Math.abs(b.delayT1) > Math.abs(maxDelay)) maxDelay = b.delayT1;
        if (Math.abs(b.delayT2) > Math.abs(maxDelay)) maxDelay = b.delayT2;
        if (b.missedT2) missedCnt++;
        var prevS = daySchedMap[b.date];
        if (!prevS || b.missedT2 || Math.abs(b.delayT1) > Math.abs(prevS.delayT1)) daySchedMap[b.date] = b;
      }
      if (isNum(b.residualPct)) { residTot++; if (Math.abs(b.residualPct) <= 2.0) residOk++; }
      if (b.hasSensorIssue) sensorCnt++;
      b.deliveries.forEach(function (dl) {
        if (isNum(dl.errPct)) {
          delivTot++;
          if (Math.abs(dl.errPct) <= 3.0) delivOk++;
          delivAbs += Math.abs(dl.errPct);
        }
        if (dl.group && isNum(dl.planKg) && dl.planKg > 0) {
          var gp = grpPlanMap[dl.group] || (grpPlanMap[dl.group] = { group: dl.group, plan: 0, fact: 0, zeroBugs: 0 });
          gp.plan += dl.planKg;
          gp.fact += dl.effKg;
          if (dl.estimated) gp.zeroBugs++;
        }
      });
      b.components.forEach(function (c) {
        compTot++;
        if (Math.abs(c.errPct) <= c.tol) compOk++;
        var cs = compMap[c.name] || (compMap[c.name] = { name: c.name, tol: c.tol, errs: [], diffKg: 0 });
        cs.errs.push(c.errPct);
        cs.diffKg += c.diff;
      });
    });

    var finishBoard = function (m) {
      return Object.keys(m).map(function (k) {
        var r = m[k];
        return {
          key: r.key, n: r.n,
          date: r.date, mixer: r.mixer, oper: r.oper, opSrc: r.opSrc,
          shifts: Object.keys(r.days).length, kg: Math.round(r.kg), missed: r.missed, sensor: r.sensor,
          avgFill: r.fillTot ? Math.round(r.fillSum / r.fillTot) : null,
          accPct: r.mTot ? Math.round(r.mOk / r.mTot * 100) : null,
          fillPct: r.fillTot ? Math.round(r.fillOk / r.fillTot * 100) : null,
          schedPct: r.schTot ? Math.round(r.schOk / r.schTot * 100) : null,
          residPct: r.residTot ? Math.round(r.residOk / r.residTot * 100) : null,
          avgCv: r.cvCnt ? Math.round(r.cvSum / r.cvCnt * 10) / 10 : null
        };
      }).sort(function (a, b) { return b.n - a.n || String(a.key).localeCompare(String(b.key), 'ru'); });
    };

    var coveredDays = dates.filter(function (d) { return Boolean(kDayMap[d]); });
    var missingDates = dates.filter(function (d) { return !kDayMap[d]; });

    return {
      anchorDate: anchorDate, dates: dates, coveredDays: coveredDays, missingDates: missingDates,
      hasKeplerDays: !fallbackFromIntake, fallbackFromIntake: fallbackFromIntake,
      detectedTier: detectedTier, activeTier: activeTier,
      batches: filtered, totalBatchesAll: batches.length,
      sharedCount: filtered.filter(function (b) { return b.sharedCount > 1; }).length,
      kpis: {
        compOkPct: compTot ? Math.round(compOk / compTot * 100) : null,
        delivOkPct: delivTot ? Math.round(delivOk / delivTot * 100) : null,
        delivAbsAvg: delivTot ? Math.round(delivAbs / delivTot * 10) / 10 : null,
        schedOkPct: schedTot ? Math.round(schedOk / schedTot * 100) : null,
        maxDelay: maxDelay, missedCount: missedCnt,
        fillOkPct: fillTot ? Math.round(fillOk / fillTot * 100) : null,
        fillOver: fillOver, fillLow: fillLow,
        residOkPct: residTot ? Math.round(residOk / residTot * 100) : null,
        sensorIssues: sensorCnt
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
          zeroBugs: gp.zeroBugs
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
      }),
      baselineByGrp: baselineByGrp
    };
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
    var dms = (data.dms || []).map(function (r) { return (r && r.data) ? r.data : r; }).filter(Boolean);
    var events = (data.events || []).map(function (r) { return (r && r.data) ? Object.assign({ id: r.id }, r.data) : r; }).filter(function (d) { return d && d.date && d.title; });
    var keplerDays = (data.keplerDays || []).map(function (r) { return (r && r.data) ? r.data : r; }).filter(function (d) { return d && d.date; });

    var intakeCalcs = data.intakeCalcs || intakeAll(intakesRaw, cfg);

    var allDates = [];
    intakeCalcs.forEach(function (ic) { if (ic.row && ic.row.date) allDates.push(ic.row.date); });
    sessions.forEach(function (s) { if (s.date) allDates.push(s.date); });
    walks.forEach(function (w) { if (w.date) allDates.push(w.date); });
    manures.forEach(function (m) { if (m.date) allDates.push(m.date); });
    events.forEach(function (e) { if (e.date) allDates.push(e.date); });
    keplerDays.forEach(function (k) { if (k.date) allDates.push(k.date); });
    allDates.sort();
    var latestDataDate = allDates.length ? allDates[allDates.length - 1] : '';
    var todayStr = o.today || latestDataDate || '';
    var hasRecentToday = Boolean(todayStr && latestDataDate && (dayNum(todayStr) - dayNum(latestDataDate)) <= daysN);
    var anchorDate = hasRecentToday ? todayStr : (latestDataDate || todayStr);
    var anchoredToHistory = Boolean(!hasRecentToday && latestDataDate);
    var dates = anchorDate ? dateListEndingAt(anchorDate, daysN) : [];
    var dateSet = {};
    dates.forEach(function (d) { dateSet[d] = true; });

    var groups = (cfg.groups || []).slice();
    var pushG = function (g) { if (g && groups.indexOf(g) < 0) groups.push(g); };
    intakeCalcs.forEach(function (ic) { if (ic.row && dateSet[ic.row.date]) pushG(ic.row.group); });
    sessions.forEach(function (s) { if (dateSet[s.date] && (s.kind || 'TMR') === 'TMR') pushG(s.group); });
    walks.forEach(function (w) { if (dateSet[w.date]) pushG(w.group); });
    manures.forEach(function (m) { if (dateSet[m.date]) pushG(m.group); });

    var keplerStat = analyzeKeplerPeriod(keplerDays, sessions, intakesRaw, cfg, { days: daysN, endDate: anchorDate, shifts: data.shifts });
    var kBatchByDG = {};
    keplerStat.batches.forEach(function (b) {
      b.deliveries.forEach(function (dl) {
        if (!dl.group) return;
        var k = dl.group + '|' + b.date;
        if (!kBatchByDG[k]) kBatchByDG[k] = [];
        kBatchByDG[k].push({ batch: b, dl: dl });
      });
    });

    // Индексация по group|date (для всех дат, включая -3 дн. до окна для До->После)
    var intByGD = {}, siftByGD = {}, walkByGD = {}, manByGD = {}, lastMixerByG = {};
    intakeCalcs.slice().sort(function (a, b) {
      var da = a.row.date || '', db = b.row.date || '';
      return da < db ? -1 : (da > db ? 1 : 0);
    }).forEach(function (ic) {
      if (!ic.row || !ic.row.group || !ic.row.date) return;
      intByGD[ic.row.group + '|' + ic.row.date] = ic;
      if (ic.row.mixer) lastMixerByG[ic.row.group] = ic.row.mixer;
    });
    sessions.forEach(function (s) {
      if ((s.kind || 'TMR') !== 'TMR' || !s.group || !s.date) return;
      var sc = sessionCalc(s, cfg);
      if (sc.n <= 0) return;
      if (s.mixer) lastMixerByG[s.group] = s.mixer;
      var k = s.group + '|' + s.date;
      if (!siftByGD[k] || sc.n > siftByGD[k].c.n) siftByGD[k] = { s: s, c: sc };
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
    var allCheckDates = dates.slice();
    if (dates.length) {
      var firstDn = dayNum(dates[0]);
      for (var pre = 3; pre >= 1; pre--) allCheckDates.unshift(isoFromDayNum(firstDn - pre));
    }

    groups.forEach(function (g) {
      var gt = groupTypeFor(g, cfg);
      var refNorm = intakeRefNormFor(gt, cfg);
      var mNorm = manureNormsFor(gt, cfg);
      var wNorm = walkNormsFor(gt, cfg);
      var isLact = gt === 'lact' || gt === 'fresh';

      allCheckDates.forEach(function (dIso) {
        var key = g + '|' + dIso;
        var ic = intByGD[key] || null;
        var row = ic ? ic.row : {};
        var sf = siftByGD[key] || null;
        var wk = walkByGD[key] || null;
        var mn = manByGD[key] || null;
        var kbHits = kBatchByDG[key] || [];
        var kbMain = kbHits[0] || null;

        var dmi = ic && isNum(ic.dmi) ? ic.dmi : null;
        var baseAvg = ic && isNum(ic.prevAvg7) ? ic.prevAvg7 : (ic && isNum(ic.avg7) ? ic.avg7 : null);
        var dmiDev = ic && isNum(ic.effDev) ? Math.round(ic.effDev * 10) / 10 : (ic && isNum(ic.dev) ? Math.round(ic.dev * 10) / 10 : null);
        var refPct = ic && isNum(ic.refpct) ? Math.round(ic.refpct * 10) / 10 : null;
        var mixer = (kbMain && kbMain.batch.mixer) || row.mixer || (sf && sf.s.mixer) || lastMixerByG[g] || '';
        var icFill = ic && ic.mixerFill ? (isNum(ic.mixerFill.pct) ? ic.mixerFill.pct : (isNum(ic.mixerFill.fillPct) ? ic.mixerFill.fillPct : null)) : null;
        var sfFill = sf && sf.c.mixerFill ? (isNum(sf.c.mixerFill.fillPct) ? sf.c.mixerFill.fillPct : (isNum(sf.c.mixerFill.pct) ? sf.c.mixerFill.pct : null)) : null;
        var fillPct = isNum(icFill) ? icFill : (kbMain && isNum(kbMain.batch.fillPct) ? kbMain.batch.fillPct : sfFill);
        var delayT1 = (kbMain && isNum(kbMain.dl.delayT1)) ? kbMain.dl.delayT1 : 0;
        var delayT2 = (kbMain && isNum(kbMain.dl.delayT2)) ? kbMain.dl.delayT2 : 0;
        var missedT2 = Boolean(kbMain && kbMain.dl.missedT2);
        var mixDurMin = kbMain ? kbMain.batch.mixMin : null;
        var heads = ic && isNum(row.heads) ? row.heads : null;
        var prevHeads = ic && isNum(ic.prevDayHeads) ? ic.prevDayHeads : null;
        var headsRange = (ic && Array.isArray(row.headsRange) && row.headsRange.length === 2) ? row.headsRange : null;

        // Проверка конфаундера «Перегруппировка / скачок поголовья»
        var confounder = null;
        var qualityNote = '';
        if (isNum(heads) && heads > 0) {
          var jumpPct = (isNum(prevHeads) && prevHeads > 0) ? Math.abs(heads - prevHeads) / prevHeads : 0;
          var rangePct = headsRange ? Math.abs(headsRange[1] - headsRange[0]) / heads : 0;
          if (jumpPct >= 0.08 || rangePct >= 0.08) {
            var nextIso = isoFromDayNum(dayNum(dIso) + 1);
            var nextIc = intByGD[g + '|' + nextIso];
            var recoveredNext = Boolean(nextIc && isNum(nextIc.effDev) && nextIc.effDev > -4);
            var hasRegroupEv = events.some(function (ev) {
              return ev.eventType === 'regroup' && Math.abs(dayNum(dIso) - dayNum(ev.date)) <= 1 &&
                (!ev.groups || !ev.groups.length || ev.groups.indexOf(g) >= 0);
            });
            var prevIso = ic ? ic.prevDayDate : '';
            var prevIc = prevIso ? intByGD[g + '|' + prevIso] : null;
            var fedJumpPct = (prevIc && prevIc.row && isNum(prevIc.row.fed) && prevIc.row.fed > 0 && isNum(row.fed))
              ? Math.abs(row.fed - prevIc.row.fed) / prevIc.row.fed : 0;
            if (hasRegroupEv || recoveredNext || (fedJumpPct < Math.max(jumpPct, rangePct) * 0.5)) {
              confounder = 'regroup';
              qualityNote = 'Скачок поголовья (' + (isNum(prevHeads) ? prevHeads + '→' + heads : (headsRange ? headsRange[0] + '–' + headsRange[1] : heads)) + ' гол.): расход на голову за этот день неточный.';
            }
          }
        }

        // Индекс достоверности
        var hasIntakeNoRef = Boolean(ic && !isNum(dmi));
        var dqRow = ic ? intakeDataQuality(row) : null;
        var conf = 95;
        if (!ic && !sf && !wk && !mn && !kbMain) conf = 0;
        else {
          if (hasIntakeNoRef) { conf -= 35; qualityNote = (qualityNote ? qualityNote + ' ' : '') + (row.refNone ? 'Остатки в этот день не взвешивали — потребление СВ не рассчитано.' : 'Не внесены остатки — потребление СВ не рассчитано.'); }
          if (row.headsIncomplete) { conf -= 25; qualityNote = (qualityNote ? qualityNote + ' ' : '') + (row.headsIncompleteNote || 'Неполное поголовье секций Kepler.'); }
          if (row.headsPartial) { conf -= 15; qualityNote = (qualityNote ? qualityNote + ' ' : '') + (row.headsPartialNote || 'Поголовье из Kepler неполное.'); }
          if (row.headsSource === 'current') { conf -= 15; qualityNote = (qualityNote ? qualityNote + ' ' : '') + 'Поголовье взято из текущего справочника Kepler.'; }
          if (row.fedEstimated) { conf -= 20; qualityNote = (qualityNote ? qualityNote + ' ' : '') + (row.fedEstimatedNote || 'Выгрузка оценена по загрузке миксера.'); }
          if (!sf && !wk && !mn) conf -= 10;
          conf = Math.max(20, conf);
        }

        var lostDmKg = (!confounder && isNum(heads) && isNum(dmi) && isNum(baseAvg) && isNum(dmiDev) && dmiDev < -3)
          ? Math.round(heads * Math.max(0, baseAvg - dmi)) : 0;

        var hasAnyObs = Boolean(ic || sf || wk || mn || kbMain);
        var status = 'empty';
        if (hasAnyObs) {
          status = 'good';
          if (confounder === 'regroup') {
            status = 'confounder';
          } else if (conf < 55 && isNum(dmiDev) && dmiDev <= -5) {
            status = 'warn';
          } else if (
            (sf && sf.c.unif === 'Неоднородно') ||
            (isNum(fillPct) && (fillPct > 95 || fillPct < 30)) ||
            (wk && (wk.c.varied || (wk.c.hasRum && wk.c.rumPct < wNorm.rumMin))) ||
            (mn && ((isNum(mn.m.starch) && mn.m.starch > cfg.m.starchMax) || mn.c.p[0] > mNorm[0])) ||
            (isNum(dmiDev) && dmiDev < -8) || Math.abs(delayT1) > 45 || Math.abs(delayT2) > 45 || missedT2
          ) {
            status = 'bad';
          } else if (
            (isNum(dmiDev) && dmiDev <= -5) ||
            (isNum(fillPct) && (fillPct > 85 || fillPct < 40)) ||
            (isNum(refPct) && (refPct < refNorm[0] || refPct > refNorm[1])) ||
            (wk && wk.c.hasRum && wk.c.rumPct < wNorm.rumTarget) ||
            Math.abs(delayT1) > 30 || Math.abs(delayT2) > 30 || (isNum(mixDurMin) && mixDurMin > 75)
          ) {
            status = 'warn';
          } else if (hasIntakeNoRef) {
            status = 'incomplete';
          }
        }

        var cellObj = {
          key: key, group: g, stage: gt, stageLabel: GROUP_TYPE_LABEL[gt] || 'Дойные', isLact: isLact,
          date: dIso, heads: heads, prevHeads: prevHeads, headsRange: headsRange,
          dmi: dmi, baseAvg: baseAvg, dmiDev: dmiDev, lostDmKg: lostDmKg,
          refPct: refPct, refNorm: refNorm,
          mixer: mixer, fillPct: fillPct, batchKg: row.batchKg || (kbMain ? kbMain.batch.loadKg : null),
          mixDurMin: mixDurMin, delayT1: delayT1, delayT2: delayT2, missedT2: missedT2,
          sift: sf, walk: wk, manure: mn, kepler: kbMain, intake: ic,
          hasIntakeNoRef: hasIntakeNoRef, refNone: Boolean(hasIntakeNoRef && row.refNone), isEstimated: dqRow ? dqRow.isEstimated : false,
          confounder: confounder, qualityNote: qualityNote, confidence: conf, status: status
        };
        cells[key] = cellObj;
        if (dateSet[dIso]) cellList.push(cellObj);
      });
    });

    // Сборка коренных причин по кластерам
    var roots = [];
    var minD = dates[0] || '', maxD = dates[dates.length - 1] || '';

    var summarizeKeys = function (keys) {
      var latestByG = {};
      keys.forEach(function (k) {
        var c = cells[k];
        if (!c || c.confounder) return;
        if (!latestByG[c.group] || c.date > latestByG[c.group].date) latestByG[c.group] = c;
      });
      var lostDm = 0, milkRisk = 0, confArr = [], gNames = [], latestDate = minD;
      Object.keys(latestByG).forEach(function (g) {
        var c = latestByG[g];
        lostDm += c.lostDmKg || 0;
        if (c.isLact) milkRisk += Math.round((c.lostDmKg || 0) * 1.6);
        if (c.confidence > 0) confArr.push(c.confidence);
        gNames.push(g);
        if (c.date > latestDate) latestDate = c.date;
      });
      return {
        lostDmKg: lostDm, milkRiskKg: milkRisk,
        confidence: confArr.length ? Math.round(mean(confArr)) : 80,
        groupsCount: gNames.length, groups: gNames, latestDate: latestDate
      };
    };

    // 1) Кластер FEED_WEATHER: синхронная просадка на >= 2 миксерах (или >= 3 группах)
    var dmIssues = dms.length && anchorDate ? dmBoard(dms, cfg, anchorDate).filter(function (x) {
      return x.crop !== 'Готовый TMR' && x.needsAdj && x.daysAgo !== null && x.daysAgo >= 0 && x.daysAgo <= 14;
    }) : [];
    var allowedStageForFeed = function (stage) {
      if (!dmIssues.length || !cfg.feedStages) return true;
      return dmIssues.some(function (fi) {
        var stList = cfg.feedStages[fi.name];
        return !Array.isArray(stList) || !stList.length || stList.indexOf(stage) >= 0;
      });
    };
    var feedByDayMixers = {};
    cellList.forEach(function (c) {
      if (c.confounder || c.confidence < 55 || !isNum(c.dmiDev) || c.dmiDev > -5) return;
      if (!allowedStageForFeed(c.stage)) return;
      var mKey = c.mixer || c.group;
      if (!feedByDayMixers[c.date]) feedByDayMixers[c.date] = {};
      feedByDayMixers[c.date][mKey] = true;
    });
    var crossDates = Object.keys(feedByDayMixers).filter(function (d) { return Object.keys(feedByDayMixers[d]).length >= 2; }).sort();
    if (crossDates.length) {
      var feedKeys = [];
      crossDates.forEach(function (d) {
        groups.forEach(function (g) {
          var c = cells[g + '|' + d];
          if (c && !c.confounder && c.confidence >= 55 && isNum(c.dmiDev) && c.dmiDev <= -5 && allowedStageForFeed(c.stage)) {
            feedKeys.push(c.key);
          }
        });
      });
      var imp1 = summarizeKeys(feedKeys);
      var nearFeedEv = events.filter(function (e) {
        return (e.eventType === 'pit_layer' || e.eventType === 'weather' || e.eventType === 'ration') &&
          dayNum(e.date) <= dayNum(crossDates[0]) && dayNum(e.date) >= dayNum(crossDates[0]) - 2;
      })[0];
      var nonAffected = groups.filter(function (g) {
        return imp1.groups.indexOf(g) < 0 && crossDates.some(function (d) { var c = cells[g + '|' + d]; return c && c.status === 'good'; });
      });
      var feedNames = dmIssues.map(function (x) { return x.name + ' (' + signed(x.last.calc.delta, 1) + ' п.п.)'; });
      roots.push({
        id: 'rc-feed-sync', code: 'FEED_WEATHER',
        level: imp1.confidence < 55 ? 'warn' : 'bad',
        kind: 'Корм / погода · ' + imp1.groupsCount + ' гр. (' + Object.keys(feedByDayMixers[crossDates[0]]).length + ' миксера)',
        title: nearFeedEv ? nearFeedEv.title : (dmIssues.length ? ('Не обновлено СВ: ' + dmIssues[0].name) : 'Одновременное падение СВ на разных миксерах'),
        chain: 'Синхронная просадка потребления с ' + ruDate(crossDates[0]) + (nearFeedEv ? ' после события «' + (EVENT_TYPE_LABEL[nearFeedEv.eventType] || nearFeedEv.eventType) + '»' : '') + (feedNames.length ? '; сдвиг СВ в замерах: ' + feedNames.join(', ') : '') + '.',
        diffProof: 'Почему не один миксер: затронуты группы разных миксеров' + (nonAffected.length ? '; группы в норме: ' + nonAffected.slice(0, 3).join(', ') + '.' : '.'),
        action: dmIssues.length ? ('Обновить фактическое СВ «' + dmIssues[0].name + '» в Kepler до утреннего замеса.') : 'Проверить СВ силоса/сенажа и срез траншеи на нагрев и влажность.',
        cellKeys: feedKeys, focusGroup: imp1.groups[0] || groups[0] || '', focusDate: imp1.latestDate,
        lostDmKg: imp1.lostDmKg, milkRiskKg: imp1.milkRiskKg, confidence: imp1.confidence
      });
    }

    // 2) Кластер MIXER_DOSING: группировка по миксеру
    var mxCellsMap = {};
    cellList.forEach(function (c) {
      if (!c.mixer || c.confounder) return;
      var hasTechSign = (isNum(c.fillPct) && (c.fillPct > 85 || c.fillPct < 35)) ||
        (c.sift && c.sift.c.unif === 'Неоднородно') ||
        (c.walk && c.walk.c.varied) ||
        (c.manure && isNum(c.manure.m.starch) && c.manure.m.starch > cfg.m.starchMax);
      if (hasTechSign) {
        if (!mxCellsMap[c.mixer]) mxCellsMap[c.mixer] = [];
        mxCellsMap[c.mixer].push(c.key);
      }
    });
    Object.keys(mxCellsMap).forEach(function (mx) {
      var keys = mxCellsMap[mx];
      var imp2 = summarizeKeys(keys);
      var fillVals = keys.map(function (k) { return cells[k].fillPct; }).filter(isNum);
      var maxFill = fillVals.length ? Math.max.apply(null, fillVals) : null;
      var cvVals = keys.map(function (k) { return cells[k].sift ? cells[k].sift.c.worst : null; }).filter(isNum);
      var maxCv = cvVals.length ? Math.max.apply(null, cvVals) : null;
      var otherMixersOk = (cfg.mixers || []).filter(function (m2) { return m2 !== mx && !mxCellsMap[m2]; });
      var level2 = (isNum(maxFill) && maxFill > 95) || (isNum(maxCv) && maxCv > cfg.p.cvLimit) ? 'bad' : 'warn';
      roots.push({
        id: 'rc-mx-' + mx.replace(/[^A-Za-zА-Яа-я0-9]+/g, '_'), code: 'MIXER_DOSING',
        level: level2,
        kind: 'Миксер · ' + mx + ' · ' + imp2.groupsCount + ' гр.',
        title: (isNum(maxFill) && maxFill > 85 ? ('Перегруз ' + mx + ' (до ' + fmt(maxFill, 0) + '%)') : ('Нарушение смешивания на ' + mx)) + (isNum(maxCv) ? (' · CV до ' + fmt(maxCv, 1) + '%') : ''),
        chain: 'Отклонения по миксеру ' + mx + ': загрузка бункера / неоднородность просева и физиологический след (жвачка, разброс навоза, крахмал) у групп ' + imp2.groups.join(', ') + '.',
        diffProof: otherMixersOk.length ? ('Почему не остальные миксеры: ' + otherMixersOk.slice(0, 3).join(', ') + ' работают без системного срыва CV и перегруза.') : 'Подтверждено несколькими независимыми замерами на одном миксере.',
        action: isNum(maxFill) && maxFill > 85 ? ('Делить замес ' + mx + ' на 2 загрузки (в коридор 40–85%), проверить ножи шнека.') : ('Проверить время смешивания, порядок загрузки и ножи ' + mx + '.'),
        cellKeys: keys, focusGroup: imp2.groups[0] || '', focusDate: imp2.latestDate,
        lostDmKg: imp2.lostDmKg, milkRiskKg: imp2.milkRiskKg, confidence: imp2.confidence
      });
    });

    // 3) Кластер SCHEDULE: сбой времени раздач или пропуск 2-й раздачи
    var schedKeys = [], missedTotal = 0, maxDelayAbs = 0;
    cellList.forEach(function (c) {
      if (Math.abs(c.delayT1) > 30 || Math.abs(c.delayT2) > 30 || c.missedT2 || (isNum(c.mixDurMin) && c.mixDurMin > 75)) {
        schedKeys.push(c.key);
        if (c.missedT2) missedTotal++;
        maxDelayAbs = Math.max(maxDelayAbs, Math.abs(c.delayT1), Math.abs(c.delayT2));
      }
    });
    if (schedKeys.length) {
      var imp3 = summarizeKeys(schedKeys);
      roots.push({
        id: 'rc-sched', code: 'SCHEDULE',
        level: missedTotal > 0 || maxDelayAbs > 45 ? 'bad' : 'warn',
        kind: 'График и кратность · ' + imp3.groupsCount + ' гр.',
        title: 'Сбой графика раздач (сдвиг до ' + maxDelayAbs + ' мин)' + (missedTotal ? ' и пропуск 2-й раздачи' : ''),
        chain: 'Выявлены смещения утренней/вечерней раздачи от нормы' + (missedTotal ? ' и пропущенные кормления (' + missedTotal + ' шт.)' : '') + ' — провоцируют жадный захват и сдвиг рубцового pH.',
        diffProof: 'Подтверждается фактическими отметками времени выгрузок в Kepler по слотам кормления.',
        action: 'Выровнять график первого выезда (допустимо ±30 мин) и закрыть все плановые кратности раздачи.',
        cellKeys: schedKeys, focusGroup: imp3.groups[0] || '', focusDate: imp3.latestDate,
        lostDmKg: Math.round(imp3.lostDmKg * 0.4), milkRiskKg: Math.round(imp3.milkRiskKg * 0.4), confidence: imp3.confidence
      });
    }

    // 4) Кластер PEN_LOCAL: метод исключения (локальная просадка при контрольной группе в норме на том же миксере)
    groups.forEach(function (g) {
      var badKeys = [], controlsSeen = [];
      dates.forEach(function (dIso) {
        var c = cells[g + '|' + dIso];
        if (!c || c.confounder || c.confidence < 55 || !isNum(c.dmiDev) || c.dmiDev > -5) return;
        if (isNum(c.fillPct) && c.fillPct > 85) return;
        var controls = groups.filter(function (g2) {
          if (g2 === g) return false;
          var c2 = cells[g2 + '|' + dIso];
          if (!c2 || c2.confounder || !isNum(c2.dmiDev) || c2.dmiDev <= -3) return false;
          if (c.mixer && c2.mixer) return c2.mixer === c.mixer && (!isNum(c2.fillPct) || c2.fillPct <= 85);
          return c2.stage === c.stage;
        });
        if (controls.length > 0 && !(crossDates.indexOf(dIso) >= 0 && feedByDayMixers[dIso] && Object.keys(feedByDayMixers[dIso]).length >= 2)) {
          badKeys.push(c.key);
          controls.forEach(function (nm) { if (controlsSeen.indexOf(nm) < 0) controlsSeen.push(nm); });
        }
      });
      if (badKeys.length) {
        var imp4 = summarizeKeys(badKeys);
        var lastC = cells[badKeys[badKeys.length - 1]];
        roots.push({
          id: 'rc-local-' + g.replace(/[^A-Za-zА-Яа-я0-9]+/g, '_'), code: 'PEN_LOCAL',
          level: lastC.dmiDev <= -8 ? 'bad' : 'warn',
          kind: 'Секция · метод исключения',
          title: 'Локальная просадка в «' + g + '» (' + signed(lastC.dmiDev, 1) + '%)',
          chain: 'Снижение потребления при штатной загрузке миксера' + (isNum(lastC.refPct) ? (' и остатках ' + fmt(lastC.refPct, 1) + '% (цель ' + fmt(lastC.refNorm[0], 1) + '–' + fmt(lastC.refNorm[1], 1) + '%)') : '') + '.',
          diffProof: 'Почему не корм и не миксер: контрольная группа на том же ' + (lastC.mixer || 'рационе') + ' (' + controlsSeen.slice(0, 3).join(', ') + ') отклонений не дала.',
          action: 'Осмотреть секцию «' + g + '»: поилки, вентиляцию, скученность, хромоту и ночное подталкивание корма.',
          cellKeys: badKeys, focusGroup: g, focusDate: lastC.date,
          lostDmKg: imp4.lostDmKg, milkRiskKg: imp4.milkRiskKg, confidence: imp4.confidence
        });
      }
    });

    // 5) Предохранитель качества данных Kepler
    var lowConfCells = cellList.filter(function (c) { return !c.confounder && c.confidence > 0 && c.confidence < 55 && isNum(c.dmiDev) && c.dmiDev <= -5; });
    if (lowConfCells.length) {
      var imp5 = summarizeKeys(lowConfCells.map(function (c) { return c.key; }));
      var sampleL = lowConfCells[lowConfCells.length - 1];
      roots.push({
        id: 'rc-data-quality', code: 'DATA_QUALITY', level: 'info',
        kind: 'Сверка Kepler · ' + imp5.groupsCount + ' гр.',
        title: 'Требуется сверка «' + sampleL.group + '» (достоверность ' + sampleL.confidence + '%)',
        chain: sampleL.qualityNote || 'Расчёт по оценке: данные Kepler за день неполные.',
        diffProof: 'Оценочные цифры показаны отдельно от настоящих сбоев кормления.',
        action: 'Сверить поголовье и выгрузки группы в Kepler за ' + ruDate(sampleL.date) + '.',
        cellKeys: lowConfCells.map(function (c) { return c.key; }),
        focusGroup: sampleL.group, focusDate: sampleL.date,
        lostDmKg: imp5.lostDmKg, milkRiskKg: imp5.milkRiskKg, confidence: sampleL.confidence
      });
    }

    // 6) Верификация «До → После» для корректирующих мер (на фиксированной базе и фактическом DMI)
    var fixEffects = [];
    events.filter(function (ev) { return ev.isFix || ev.eventType === 'fix' || ev.eventType === 'knives'; }).forEach(function (ev) {
      var evDn = dayNum(ev.date);
      if (!isNum(evDn) || !dates.length || evDn < dayNum(minD) - 2 || evDn > dayNum(maxD)) return;
      var targetGroups = (ev.groups && ev.groups.length) ? ev.groups : groups.filter(function (g) {
        if (ev.mixer) return lastMixerByG[g] === ev.mixer;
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

    var rank = { bad: 3, warn: 2, info: 1 };
    roots.sort(function (a, b) {
      return (rank[b.level] - rank[a.level]) || (b.lostDmKg - a.lostDmKg) || (b.confidence - a.confidence);
    });

    var confounders = cellList.filter(function (c) { return c.confounder === 'regroup'; });
    var calcDateLoss = function (targetDateIso) {
      var dm = 0, mr = 0;
      if (!targetDateIso) return { dm: 0, milkRisk: 0 };
      groups.forEach(function (g) {
        var c = cells[g + '|' + targetDateIso];
        if (!c || c.confounder || c.confidence < 55 || !(c.lostDmKg > 0)) return;
        dm += c.lostDmKg;
        if (c.isLact) mr += Math.round(c.lostDmKg * 1.6);
      });
      return { dm: dm, milkRisk: mr };
    };
    var curLoss = calcDateLoss(anchorDate);
    var totalLostDmKg = curLoss.dm;
    var totalMilkRiskKg = curLoss.milkRisk;
    var peakLostDmKg = 0, peakMilkRiskKg = 0, peakLostDate = '';
    dates.forEach(function (dIso) {
      var dl = calcDateLoss(dIso);
      if (dl.dm > peakLostDmKg) {
        peakLostDmKg = dl.dm;
        peakMilkRiskKg = dl.milkRisk;
        peakLostDate = dIso;
      }
    });

    return {
      anchorDate: anchorDate, anchoredToHistory: anchoredToHistory,
      dates: dates, groups: groups, cells: cells, cellList: cellList,
      events: events.filter(function (e) { return dateSet[e.date]; }),
      roots: roots, confounders: confounders, fixEffects: fixEffects,
      keplerStat: keplerStat,
      totalLostDmKg: totalLostDmKg, totalMilkRiskKg: totalMilkRiskKg,
      peakLostDmKg: peakLostDmKg, peakMilkRiskKg: peakMilkRiskKg, peakLostDate: peakLostDate
    };
  }

  // Когда число потерь нельзя читать как «потерь нет»: за последний день СВ на голову нет или есть не по всем группам.
  // '' — число показывать как есть.
  function diagNoData(diag) {
    var last = '', all = {}, now = 0;
    ((diag && diag.cellList) || []).forEach(function (c) {
      if (!isNum(c.dmi)) return;
      all[c.group] = true;
      if (c.date > last) last = c.date;
      if (c.date === diag.anchorDate) now++;
    });
    var total = Object.keys(all).length;
    if (!now) return 'нет данных ' + (last ? 'с ' + ruDate(last) : 'за эти дни');
    if (!diag.totalLostDmKg && now < total) return '0 кг СВ/сут, но посчитано только по ' + now + ' из ' + total + ' гр.';
    return '';
  }

  function buildMorningBriefing(diag, opts) {
    if (!diag) return '';
    var dLabel = diag.anchorDate ? ruDate(diag.anchorDate) : 'сегодня';
    var noData = diagNoData(diag);
    var peakTxt = diag.peakLostDmKg > 0 ? (' (пик ' + ruDate(diag.peakLostDate) + ': −' + diag.peakLostDmKg + ' кг СВ/сут)') : '';
    var lossHead = noData
      ? 'потери на ' + dLabel + ': ' + noData + peakTxt
      : diag.totalLostDmKg > 0
      ? ('риск потерь на ' + dLabel + ': −' + diag.totalLostDmKg + ' кг СВ/сут' + (diag.totalMilkRiskKg > 0 ? ' (~' + diag.totalMilkRiskKg + ' кг молока/сут)' : ''))
      : (diag.peakLostDmKg > 0 ? ('на ' + dLabel + ' потери СВ не зафиксированы' + peakTxt) : 'риск потерь: 0 кг СВ/сут');
    var lines = [
      'ПЛАНЁРКА МТФ · ' + dLabel + (diag.anchoredToHistory ? ' (последние данные)' : ''),
      diag.roots.length
        ? ('Выявлено причин: ' + diag.roots.length + ' · ' + lossHead)
        : 'Системных отклонений за выбранный период не выявлено.'
    ];
    if (diag.roots.length) lines.push('');
    diag.roots.forEach(function (r, idx) {
      var lbl = r.level === 'bad' ? 'КРИТИЧНО' : (r.level === 'warn' ? 'ПРОВЕРИТЬ' : 'СВЕРКА');
      lines.push((idx + 1) + ') [' + lbl + '] ' + r.title);
      if (r.lostDmKg > 0) lines.push('   Потери (' + (r.latestDate ? 'на ' + ruDate(r.latestDate) : 'эпизод') + '): −' + r.lostDmKg + ' кг СВ/сут' + (r.milkRiskKg ? ' · ~' + r.milkRiskKg + ' кг молока/сут' : '') + ' · достоверность ' + r.confidence + '%');
      lines.push('   Шаг: ' + r.action);
    });
    if (diag.confounders && diag.confounders.length) {
      lines.push('');
      lines.push('Исключено перегруппировок: ' + diag.confounders.map(function (c) {
        return c.group + ' (' + ruDate(c.date) + ')';
      }).join(', '));
    }
    if (diag.fixEffects && diag.fixEffects.length) {
      lines.push('');
      lines.push('Контроль мер (До → После): ' + diag.fixEffects.map(function (fe) {
        var stTxt = fe.status === 'confirmed' ? 'эффект подтверждён'
          : (fe.status === 'partial' ? 'частичный отклик'
            : (fe.status === 'unchanged' ? 'без изменений'
              : (fe.status === 'worse' ? 'ухудшение' : 'ожидание')));
        return fe.title + ' — ' + stTxt;
      }).join('; '));
    }
    if (opts && opts.footer) lines.push('', opts.footer);
    return lines.join('\n');
  }

  return {
    MARKS: MARKS, manureNormsFor: manureNormsFor, manureCalc: manureCalc, groupInsights: groupInsights,
    EVENT_TYPES: EVENT_TYPES, EVENT_TYPE_LABEL: EVENT_TYPE_LABEL,
    parseHmMin: parseHmMin, fmtHmMin: fmtHmMin, isoFromDayNum: isoFromDayNum, dateListEndingAt: dateListEndingAt,
    medianNum: medianNum, clusterUnloadSlots: clusterUnloadSlots, matchScheduleSlots: matchScheduleSlots,
    sanitizeKeplerDayData: sanitizeKeplerDayData, buildKeplerDayData: buildKeplerDayData, analyzeKeplerPeriod: analyzeKeplerPeriod,
    mixerKey: mixerKey, shiftCrewMap: shiftCrewMap, localMixer: localMixer, shiftOperFor: shiftOperFor, shiftPattern: shiftPattern, shiftPhase: shiftPhase,
    diagnoseFarm: diagnoseFarm, diagNoData: diagNoData, buildMorningBriefing: buildMorningBriefing,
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
    dmRepCalc: dmRepCalc, dmCalc: dmCalc, dmEditMark: dmEditMark, dmBoard: dmBoard, dmSummaryText: dmSummaryText,
    SIEVES: SIEVES, KINDS: KINDS, defaults: defaults, isNum: isNum, mean: mean, sd: sd, cv: cv,
    fmt: fmt, fix: fix, signed: signed, sampleCalc: sampleCalc, dgm: dgm, sgm: sgm, normsFor: normsFor,
    flags: flags, verdictText: verdictText, sessionCalc: sessionCalc, sessionHints: sessionHints, dayFeedSummary: dayFeedSummary,
    parseSumInput: parseSumInput, parseNumInput: parseNumInput, sanitizeIntakeMixerFields: sanitizeIntakeMixerFields,
    intakeDefaultStage: intakeDefaultStage, intakeCalc: intakeCalc, feStatus: feStatus,
    intakePrev: intakePrev, intakeDoubts: intakeDoubts,
    intakeDataQuality: intakeDataQuality, weightedIntakeStats: weightedIntakeStats, dmiDayTrendStatus: dmiDayTrendStatus,
    intakeAll: intakeAll, intakeJumps: intakeJumps, jumpText: jumpText, roundParts: roundParts, dmShiftText: dmShiftText, summaryText: summaryText, ruDate: ruDate, dayNum: dayNum
  };
});
