/* Экран диагностики МТФ (матрица причин + дисциплина кормоцеха Kepler). */
(function (root) {
  'use strict';
  var T = root.TMR, S = root.Store, U = root.UI, V = root.Views, C = V._;
  var $ = U.$, $$ = U.$$, esc = U.esc, todayIso = U.todayIso, shortDate = U.shortDate;

  var diagTab = 'diag';       // 'diag' | 'kepler'
  var diagDays = 14;          // 7 | 14
  var cellMetric = 'status';  // 'status' | 'dmi' | 'ref' | 'mixer'
  var diagGroups = null;      // null = все группы
  var onlyBadGroups = false;
  var activeRootId = null;
  var activeEventId = null;
  var selectedKey = '';
  var inspectorMode = '';    // '' — выбор по умолчанию, 'cell' — нажатая ячейка, 'closed' — закрыто
  var showEventForm = false;
  var evDraft = null;
  var evTouched = false;      // человек что-то ввёл в форму меры
  var evRestored = false;     // форма открыта из черновика
  var EV_DRAFT = 'tmr.eventDraft';
  var showBriefModal = false;
  var briefCopied = false;

  var kOper = 'all';
  var kMixer = 'all';
  var kBoardMode = 'shift';   // 'shift' | 'oper' | 'mixer'
  var kDays = 14;             // 7 | 14 | 30 — окно вкладки кормоцеха
  var kDate = '';             // выбранная смена
  var kAllShifts = false;
  var kOnlyBadBatches = true;
  var kExpandedBatchId = null;
  var kForceTierA = false;
  var kCaps = null;
  var kSyncBusy = false;
  var kSyncMsg = '';

  C.onReset(function () {
    showEventForm = false;
    evDraft = null;           // набранное остаётся в черновике и вернётся с экраном
    evTouched = false;
    evRestored = false;
    showBriefModal = false;
    briefCopied = false;
    activeRootId = null;
    activeEventId = null;
    inspectorMode = '';
  });

  var evHasText = function () {
    return Boolean(evTouched && evDraft && (String(evDraft.title || '').trim() || String(evDraft.note || '').trim()));
  };
  function dropEventDraft() {
    evDraft = null;
    evTouched = false;
    evRestored = false;
    S.LS.set(EV_DRAFT, null);
    C.dirtyForm = false;
  }
  // Новая заготовка меры (from — откуда её открыли). Набранное для другой причины или ячейки без вопроса не заменяем.
  function startEventDraft(next) {
    if (evHasText()) {
      if (evDraft.from === next.from ||
          !confirm('Есть незаписанная мера «' + (evDraft.title || evDraft.note).slice(0, 60) + '». Заменить её новой?')) {
        C.dirtyForm = true;
        return;
      }
    }
    dropEventDraft();
    evDraft = next;
  }

  function setDiagTab(t) {
    diagTab = (t === 'kepler') ? 'kepler' : 'diag';
  }

  var METRIC_HINT = {
    status: 'В клетке: «кг СВ» — съедено сухого вещества на голову за сутки; «СВ −7%» — на столько меньше обычного; «миксер» — загрузка бункера.',
    dmi: 'СВ: на сколько процентов съеденное сухое вещество на голову отличается от обычного.',
    ref: 'Остатки: какая доля розданного корма осталась на столе.',
    mixer: 'Миксер: на сколько процентов загружен бункер, рабочая зона 40–85 %.'
  };

  function cellToneAndText(c, metric) {
    if (!c || c.status === 'empty') return { cls: 'is-empty', txt: '—', dots: '' };
    if (c.status === 'incomplete') {
      var incDots = [];
      if (c.sift) incDots.push('<i class="dc-dot ' + (c.sift.c.unif === 'Неоднородно' ? 'is-bad' : 'is-sift') + '" title="Просев: CV ' + T.fix(c.sift.c.worst, 1) + '%"></i>');
      if (c.walk) incDots.push('<i class="dc-dot ' + (c.walk.c.level !== 'good' ? 'is-warn' : 'is-good') + '" title="Обход группы"></i>');
      if (c.manure) incDots.push('<i class="dc-dot ' + (c.manure.c.verdict !== 'В норме' || c.manure.c.starchHigh ? 'is-bad' : 'is-good') + '" title="Промывка навоза"></i>');
      if (metric === 'status') return { cls: 'is-empty', txt: c.refNone ? 'не взв.' : 'ост.?', dots: incDots.join('') };
      if (metric === 'mixer') {
        var mTxt = T.isNum(c.fillPct) ? T.fmt(c.fillPct, 0) + '%' : '—';
        var mCls = !T.isNum(c.fillPct) ? 'is-empty' : ((c.fillPct > 95 || c.fillPct < 30) ? 'is-bad' : ((c.fillPct > 85 || c.fillPct < 40) ? 'is-warn' : 'is-good'));
        return { cls: mCls, txt: mTxt, dots: incDots.join('') };
      }
      return { cls: 'is-empty', txt: '—', dots: incDots.join('') };
    }
    var cls = c.status === 'confounder' ? 'is-info'
      : (c.status === 'bad' ? 'is-bad' : (c.status === 'warn' ? 'is-warn' : 'is-good'));
    var txt = '—', unit = '';
    if (c.status === 'confounder' && metric === 'status') {
      txt = '⇄ ' + (T.isNum(c.prevHeads) ? c.prevHeads + '→' : '') + (T.isNum(c.heads) ? c.heads : '');
    } else if (metric === 'status') {
      if (T.isNum(c.dmiDev) && c.dmiDev <= -5) { txt = T.signed(c.dmiDev, 0) + '%'; unit = 'СВ'; }
      else if (T.isNum(c.dmi)) { txt = T.fix(c.dmi, 1); unit = 'кг СВ'; }
      else if (T.isNum(c.fillPct)) { txt = T.fmt(c.fillPct, 0) + '%'; unit = 'миксер'; }
      else txt = 'норма';
    } else if (metric === 'dmi') {
      txt = T.isNum(c.dmiDev) ? T.signed(c.dmiDev, 1) + '%' : '—';
      if (c.status !== 'confounder') {
        cls = !T.isNum(c.dmiDev) ? 'is-empty' : (c.dmiDev <= -8 ? 'is-bad' : (c.dmiDev <= -5 ? 'is-warn' : 'is-good'));
      }
    } else if (metric === 'ref') {
      txt = T.isNum(c.refPct) ? T.fix(c.refPct, 1) + '%' : '—';
      cls = !T.isNum(c.refPct) ? 'is-empty'
        : ((c.refPct < c.refNorm[0] || c.refPct > c.refNorm[1] + 0.8) ? 'is-bad'
          : (c.refPct > c.refNorm[1] ? 'is-warn' : 'is-good'));
    } else {
      txt = T.isNum(c.fillPct) ? T.fmt(c.fillPct, 0) + '%' : '—';
      cls = !T.isNum(c.fillPct) ? 'is-empty'
        : ((c.fillPct > 95 || c.fillPct < 30) ? 'is-bad'
          : ((c.fillPct > 85 || c.fillPct < 40) ? 'is-warn' : 'is-good'));
    }
    var dots = [];
    if (c.sift) dots.push('<i class="dc-dot ' + (c.sift.c.unif === 'Неоднородно' ? 'is-bad' : 'is-sift') + '" title="Просев: CV ' + T.fix(c.sift.c.worst, 1) + '%"></i>');
    if (c.walk) dots.push('<i class="dc-dot ' + (c.walk.c.level !== 'good' ? 'is-warn' : 'is-good') + '" title="Обход группы"></i>');
    if (c.manure) dots.push('<i class="dc-dot ' + (c.manure.c.verdict !== 'В норме' || c.manure.c.starchHigh ? 'is-bad' : 'is-good') + '" title="Промывка навоза"></i>');
    if (c.confidence > 0 && c.confidence < 55) dots.push('<span class="dc-approx" title="Оценка по неполным данным Kepler, достоверность ' + c.confidence + '%">≈</span>');
    return { cls: cls, txt: txt, unit: unit, dots: dots.join('') };
  }

  function renderCellContent(vis) {
    var txt = esc(vis.txt).replace(/(⇄ |→)/g, '$1</span><wbr><span class="nowrap">');
    return '<span><span class="nowrap">' + txt + '</span></span>' + (vis.unit ? '<span class="dc-unit">' + vis.unit + '</span>' : '') + (vis.dots ? '<span class="dc-dots">' + vis.dots + '</span>' : '');
  }

  function renderInspector(c, diag, st) {
    if (!c) return '<div class="card empty"><b>Выберите ячейку матрицы</b>Нажмите на любой день группы в таблице, чтобы увидеть причины, замеры и ссылки.</div>';
    var badgeCls = c.status === 'confounder' ? '' : (c.status === 'bad' ? 'bad' : ((c.status === 'warn' || c.status === 'incomplete') ? 'warn' : (c.status === 'good' ? 'good' : '')));
    var badgeTxt = c.status === 'confounder' ? 'перегруппировка' : (c.status === 'bad' ? 'критично' : (c.status === 'warn' ? 'проверить' : (c.status === 'incomplete' ? (c.refNone ? 'не взвешивали' : 'ожидаются остатки') : (c.status === 'good' ? 'в норме' : 'нет данных'))));
    var nearEvs = (diag.events || []).filter(function (ev) {
      var df = T.dayNum(c.date) - T.dayNum(ev.date);
      return df >= 0 && df <= 3 && (!ev.groups || !ev.groups.length || ev.groups.indexOf(c.group) >= 0);
    });

    var why = 'Отклонений по доступным замерам этой даты не зафиксировано.';
    var whyCls = c.status === 'good' ? 'good' : '';
    if (c.confounder === 'regroup') {
      why = c.qualityNote + ' Этот день не учитывается: это не сбой корма или миксера.';
      whyCls = '';
    } else if (c.status === 'incomplete') {
      why = c.refNone ? 'В этот день остатки не взвешивали — потребление СВ не рассчитано, день не входит в средние.'
        : 'Раздача внесена, но остатки не указаны — потребление СВ не рассчитано. Внесите утренние остатки.';
      whyCls = c.refNone ? '' : 'warn';
    } else if (c.confidence > 0 && c.confidence < 55 && T.isNum(c.dmiDev) && c.dmiDev <= -5) {
      why = (c.qualityNote || 'Данные Kepler за этот день неполные или оценены.') + ' Проверьте исходные цифры в Kepler.';
      whyCls = 'warn';
    } else if (T.isNum(c.fillPct) && c.fillPct > 85 && c.sift && c.sift.c.unif === 'Неоднородно') {
      why = 'Перегруз миксера ' + c.mixer + ' (' + T.fmt(c.fillPct, 0) + ' %) совпал с неоднородным просевом (CV ' + T.fix(c.sift.c.worst, 1) + ' %).';
      whyCls = 'bad';
    } else if (T.isNum(c.dmiDev) && c.dmiDev <= -5) {
      why = 'Потребление ниже 7-дневного среднего (' + T.signed(c.dmiDev, 1) + ' %, потери −' + c.lostDmKg + ' кг СВ).' +
        (c.qualityNote ? ' ' + c.qualityNote : '');
      whyCls = c.dmiDev < -8 ? 'bad' : 'warn';
    } else if (c.status === 'bad' || c.status === 'warn') {
      why = 'Зафиксировано отклонение в замерах или графике раздачи. Проверьте показатели ниже.';
      whyCls = c.status;
    }

    var hmFmt = function (t) { return t || '—'; };
    return '<div class="card diag-insp">' +
      '<div class="card-head"><div><small class="muted">' + esc(T.ruDate(c.date)) + ' · ' + esc(c.stageLabel) + (T.isNum(c.heads) ? ' · ' + T.fmt(c.heads, 0) + '\u00A0гол.' : '') + '</small>' +
      '<h2><a href="#/group/' + encodeURIComponent(c.group) + '">' + esc(c.group) + '</a></h2></div>' +
      '<div class="actions">' + (c.confidence > 0 ? '<span class="tag" title="Индекс качества исходных данных (не является вероятностью диагноза)">кач.\u00A0' + c.confidence + '%</span>' : '') +
      '<span class="tag ' + badgeCls + '">' + badgeTxt + '</span></div>' +
      '<button type="button" class="x diag-insp-close" aria-label="Закрыть подробности">×</button></div>' +
      '<div class="diag-insp-body">' +
      '<div class="insight ' + whyCls + '" style="margin-bottom:12px"><p>' + esc(why) + '</p></div>' +
      '<div class="gm-grid" style="margin-bottom:10px">' +
        '<div class="gm-cell"><span>Потребление СВ</span><b>' + (T.isNum(c.dmi) ? T.fix(c.dmi, 1) + '\u00A0кг' : '—') + '</b>' +
        '<small>' + (T.isNum(c.dmiDev) ? 'к 7-дн.: ' + T.signed(c.dmiDev, 1) + '\u00A0%' : 'нет остатков') + '</small></div>' +
        '<div class="gm-cell"><span>Остатки (цель ' + T.fmt(c.refNorm[0], 1) + '–' + T.fmt(c.refNorm[1], 1) + '%)</span><b>' + (T.isNum(c.refPct) ? T.fix(c.refPct, 1) + '\u00A0%' : '—') + '</b>' +
        '<small>' + (c.lostDmKg > 0 ? 'потери −' + c.lostDmKg + '\u00A0кг СВ' : 'в допуске/н.д.') + '</small></div>' +
        '<div class="gm-cell"><span>Миксер</span><b>' + (T.isNum(c.fillPct) ? T.fmt(c.fillPct, 0) + '\u00A0%' : '—') + '</b>' +
        '<small>' + esc(c.mixer || 'не указан') + (T.isNum(c.batchKg) ? ' · ' + T.fmt(c.batchKg, 0) + '\u00A0кг' : '') + '</small></div>' +
        '<div class="gm-cell"><span>График (Kepler)</span><b>' + (c.kepler && c.kepler.dl.t1Fact ? hmFmt(c.kepler.dl.t1Fact) : '—') + '</b>' +
        '<small>' + (c.kepler && (c.kepler.dl.t1Fact || c.missedT2) ? ((T.isNum(c.delayT1) ? ('сдвиг ' + (c.delayT1 >= 0 ? '+' : '') + c.delayT1 + 'м') : 'без сдвига') + (c.missedT2 ? ' · пропуск 2-й' : (c.kepler.dl.t2Fact ? ' · 2-я ' + c.kepler.dl.t2Fact : ''))) : 'нет графика Kepler') + '</small></div>' +
      '</div>' +
      '<div class="small" style="display:grid;gap:5px;border-top:1px solid var(--soft);padding-top:8px">' +
        '<div><b>Просев TMR:</b> ' + (c.sift ? ('CV ' + T.fix(c.sift.c.worst, 1) + '\u00A0% · ' + esc(c.sift.c.unif) + ' · ' + esc(c.sift.c.struct)) : 'нет за этот день') + '</div>' +
        '<div><b>Обход группы:</b> ' + (c.walk ? ((c.walk.c.hasRum ? 'жвачка ' + T.fix(c.walk.c.rumPct, 0) + '\u00A0% · ' : '') + (c.walk.c.hasScore ? 'навоз ' + T.fix(c.walk.c.scoreAvg, 2) + '\u00A0б.' : '')) : 'нет за этот день') + '</div>' +
        '<div><b>Промывка навоза:</b> ' + (c.manure ? ('верх ' + T.fix(c.manure.c.p[0], 1) + '\u00A0%' + (T.isNum(c.manure.m.starch) ? ' · крахмал ' + T.fmt(c.manure.m.starch, 1) + '\u00A0%' : '')) : 'нет за этот день') + '</div>' +
      '</div>' +
      (nearEvs.length ? '<div class="alert-list" style="margin-top:10px;gap:5px">' + nearEvs.map(function (ev) {
        return '<div class="alert-row warn"><span class="alert-txt"><b>' + esc(shortDate(ev.date)) + ' · ' + esc(T.EVENT_TYPE_LABEL[ev.eventType] || ev.eventType) + ':</b> ' + esc(ev.title) + '</span></div>';
      }).join('') + '</div>' : '') +
      '</div><div class="actions diag-insp-actions">' +
        (c.hasIntakeNoRef && !c.refNone ? '<a class="btn btn-sm btn-primary" href="#/intake/refs" data-insp-refs="' + esc(c.date) + '">Внести остатки →</a>' : '') +
        '<a class="btn btn-sm" href="#/group/' + encodeURIComponent(c.group) + '">Карточка группы →</a>' +
        '<button type="button" class="btn btn-sm" data-insp-fix="' + esc(c.group) + '|' + esc(c.date) + '">＋ Записать меру</button>' +
      '</div></div>';
  }

  function renderDiagMain(diag, st) {
    var fixHtml = '';
    if (diag.fixEffects && diag.fixEffects.length) {
      fixHtml = '<div class="card" style="border-left:6px solid var(--good)"><div class="card-head"><h2>Контроль эффекта принятых мер (До → После)</h2><small class="muted">3 дня до меры против дня меры и двух следующих</small></div>' +
        '<div class="grid cols-2">' + diag.fixEffects.map(function (fe) {
          var stLbl = fe.status === 'confirmed' ? '<span class="tag good">эффект подтверждён</span>'
            : (fe.status === 'partial' ? '<span class="tag warn">частичный отклик</span>'
              : (fe.status === 'unchanged' ? '<span class="tag">без изменений</span>'
                : (fe.status === 'worse' ? '<span class="tag bad">ухудшение</span>'
                  : '<span class="tag">ожидание 24–48 ч</span>')));
          return '<div class="g-m"><div style="display:flex;justify-content:space-between;gap:6px;align-items:center;flex-wrap:wrap"><b>' + esc(shortDate(fe.date) + ' · ' + fe.title) + '</b>' + stLbl + '</div>' +
            '<small style="margin-top:6px">' +
            (T.isNum(fe.beforeDmi) || T.isNum(fe.afterDmi) ? ('СВ на голову: ' + (T.isNum(fe.beforeDmi) ? T.fix(fe.beforeDmi, 1) : '—') + ' → ' + (T.isNum(fe.afterDmi) ? T.fix(fe.afterDmi, 1) : '—') + '\u00A0кг · ') : '') +
            (T.isNum(fe.beforeDev) || T.isNum(fe.afterDev) ? ('СВ к обычному: ' + (T.isNum(fe.beforeDev) ? T.signed(fe.beforeDev, 1) + '%' : '—') + ' → ' + (T.isNum(fe.afterDev) ? T.signed(fe.afterDev, 1) + '%' : '—') + ' · ') : '') +
            (T.isNum(fe.beforeFill) || T.isNum(fe.afterFill) ? ('Бункер: ' + (T.isNum(fe.beforeFill) ? fe.beforeFill + '%' : '—') + ' → ' + (T.isNum(fe.afterFill) ? fe.afterFill + '%' : '—') + ' · ') : '') +
            (T.isNum(fe.beforeCv) || T.isNum(fe.afterCv) ? ('CV: ' + (T.isNum(fe.beforeCv) ? T.fix(fe.beforeCv, 1) + '%' : '—') + ' → ' + (T.isNum(fe.afterCv) ? T.fix(fe.afterCv, 1) + '%' : '—')) : '') +
            '</small></div>';
        }).join('') + '</div></div>';
    }

    var roots = diag.roots || [];
    var activeRoot = roots.filter(function (r) { return r.id === activeRootId; })[0] || null;
    var activeEv = (diag.events || []).filter(function (e) { return e.id === activeEventId; })[0] || null;

    var highlightSet = {};
    if (activeRoot) activeRoot.cellKeys.forEach(function (k) { highlightSet[k] = true; });
    var lagDatesSet = {};
    if (activeEv) {
      var dn = T.dayNum(activeEv.date);
      [0, 1, 2].forEach(function (off) { lagDatesSet[T.isoFromDayNum(dn + off)] = true; });
    }

    // Ноль без записей — не «потерь нет»: пишем, чего не хватает.
    var lossText = T.diagNoData(diag) || (diag.totalLostDmKg > 0 ? '−' : '') + diag.totalLostDmKg + '\u00A0кг СВ/сут';

    var rootsSection = '<section class="diag-sec"><div class="sec-head"><div><h2>Причины потерь (по кг СВ в сутки)</h2>' +
      '<p class="muted small" style="margin:2px 0 0">Суммарный риск на ' + esc(T.ruDate(diag.anchorDate || todayIso())) + ': <b>' + esc(lossText) + '</b>' +
      (diag.totalMilkRiskKg > 0 ? ' (~' + diag.totalMilkRiskKg + '\u00A0кг молока/сут)' : '') +
      (diag.peakLostDmKg > diag.totalLostDmKg ? ' · пик периода: −' + diag.peakLostDmKg + '\u00A0кг (' + esc(shortDate(diag.peakLostDate)) + ')' : '') +
      (diag.confounders.length ? ' · исключено перегруппировок: ' + diag.confounders.length : '') + '</p></div>' +
      '<div class="actions">' + (activeRoot ? '<button type="button" class="btn btn-sm" id="d-clear-root">Сбросить подсветку</button>' : '') + '</div></div>' +
      (roots.length ? '<div class="rc-grid">' + roots.map(function (rc) {
        var on = activeRootId === rc.id;
        var tCls = rc.level === 'bad' ? 'bad' : (rc.level === 'warn' ? 'warn' : '');
        return '<div class="card rc-card ' + tCls + (on ? ' is-on' : '') + '" data-rc="' + esc(rc.id) + '">' +
          '<div class="rc-top"><span class="tag ' + tCls + '">' + esc(rc.kind) + '</span><span class="small muted">достоверность ' + rc.confidence + '%</span></div>' +
          '<h3><button type="button" class="card-btn" aria-pressed="' + on + '">' + esc(rc.title) + '</button></h3>' +
          (rc.lostDmKg > 0 ? '<div class="rc-loss">Потери: −' + rc.lostDmKg + '\u00A0кг СВ/сут' + (rc.milkRiskKg ? ' · риск ~' + rc.milkRiskKg + '\u00A0кг молока/сут' : '') + '</div>' : '') +
          '<p class="small">' + esc(rc.chain) + '</p>' +
          '<div class="rc-proof"><b>Проверка:</b> ' + esc(rc.diffProof) + '</div>' +
          '<div class="rc-foot"><span><b>Шаг:</b> ' + esc(rc.action) + '</span>' +
          '<button type="button" class="link-pill" data-rc-fix="' + esc(rc.id) + '">＋ Мера</button></div>' +
        '</div>';
      }).join('') + '</div>' : '<div class="card empty"><b>Общих причин не найдено</b>Отклонения за последние ' + diagDays + ' дн. либо единичны, либо ещё не внесены замеры потребления и просевов.</div>') +
    '</section>';

    var evByDate = {};
    (diag.events || []).forEach(function (ev) {
      if (!evByDate[ev.date]) evByDate[ev.date] = [];
      evByDate[ev.date].push(ev);
    });

    var formHtml = '';
    if (showEventForm) {
      var ed = evDraft || { date: diag.anchorDate || todayIso(), eventType: 'pit_layer', title: '', group: '', mixer: '', feed: '', isFix: false, note: '' };
      formHtml = '<div class="diag-ev-form">' +
        (evRestored ? U.draftBanner('ev-draft', 'событие или мера за ' + T.ruDate(ed.date)) : '') + '<div class="fields">' +
        '<label class="field"><span>Дата</span><input type="date" id="ev-date" value="' + esc(ed.date) + '"></label>' +
        '<label class="field"><span>Тип события</span><select id="ev-type">' + T.EVENT_TYPES.map(function (p) {
          return '<option value="' + p[0] + '"' + (ed.eventType === p[0] ? ' selected' : '') + '>' + esc(p[1]) + '</option>';
        }).join('') + '</select></label>' +
        '<label class="field wide"><span>Описание события или меры</span><input type="text" id="ev-title" value="' + esc(ed.title) + '" placeholder="Например: Вскрыли новый слой Ямы 1 или Разделили замес RMH"></label>' +
        '<label class="field"><span>Группа (или все)</span><select id="ev-group"><option value="">— выберите группу —</option>' +
          '<option value="__all"' + (ed.group === '__all' ? ' selected' : '') + '>Все подходящие</option>' + (diag.groups || []).map(function (g) {
          return '<option value="' + esc(g) + '"' + (ed.group === g ? ' selected' : '') + '>' + esc(g) + '</option>';
        }).join('') + '</select></label>' +
        '<label class="field"><span>Миксер</span><select id="ev-mixer"><option value="">— не привязан —</option>' + (st.mixers || []).map(function (m) {
          return '<option value="' + esc(m) + '"' + (ed.mixer === m ? ' selected' : '') + '>' + esc(m) + '</option>';
        }).join('') + '</select></label>' +
        '<label class="field wide"><span>Примечание (необязательно)</span><input type="text" id="ev-note" value="' + esc(ed.note) + '"></label>' +
      '</div><div class="actions" style="margin-top:10px;justify-content:space-between">' +
        '<label class="mark' + (ed.isFix ? ' is-on' : '') + '" id="ev-fix-lbl"><input type="checkbox" id="ev-isfix"' + (ed.isFix ? ' checked' : '') + '> Это корректирующая мера (проверить «До → После»)</label>' +
        '<div class="actions"><button type="button" class="btn btn-sm" id="ev-cancel">Отмена</button><button type="button" class="btn btn-sm btn-primary" id="ev-save">Сохранить событие</button></div>' +
      '</div></div>';
    }

    var allDiagGroups = (diag.groups || []).slice();
    if (Array.isArray(diagGroups)) {
      diagGroups = diagGroups.filter(function (g) { return allDiagGroups.indexOf(g) >= 0; });
      if (diagGroups.length === allDiagGroups.length && C.sameSet(diagGroups, allDiagGroups)) diagGroups = null;
    }
    var filtGroups = allDiagGroups.filter(function (g) {
      if (Array.isArray(diagGroups) && diagGroups.indexOf(g) < 0) return false;
      if (onlyBadGroups) {
        return diag.dates.some(function (d) {
          var c = diag.cells[g + '|' + d];
          return c && (c.status === 'bad' || c.status === 'warn' || c.status === 'confounder');
        });
      }
      return true;
    });
    var diagGrpLbl = Array.isArray(diagGroups)
      ? ('Группы: ' + C.formatGroupPickLabel(diagGroups, allDiagGroups, st))
      : ('Группы: все (' + allDiagGroups.length + ')');

    var dates = diag.dates || [];
    if (!selectedKey && filtGroups.length && dates.length) {
      var cand = null;
      roots.some(function (r) { if (r.focusGroup && r.focusDate) { cand = r.focusGroup + '|' + r.focusDate; return true; } return false; });
      selectedKey = (cand && diag.cells[cand]) ? cand : (filtGroups[0] + '|' + dates[dates.length - 1]);
    }
    var selCell = diag.cells[selectedKey] || (filtGroups.length && dates.length ? diag.cells[filtGroups[0] + '|' + dates[dates.length - 1]] : null);
    var anchorInspector = inspectorMode === 'cell' && selCell && filtGroups.indexOf(selCell.group) >= 0 && dates.indexOf(selCell.date) >= 0;

    var evInfoHtml = '';
    if (activeEv) {
      evInfoHtml = '<div class="warn-inline"><div><b>' + esc(shortDate(activeEv.date) + ' · ' + (T.EVENT_TYPE_LABEL[activeEv.eventType] || activeEv.eventType)) + ':</b> ' + esc(activeEv.title) +
        (activeEv.note ? ' <span class="muted">(' + esc(activeEv.note) + ')</span>' : '') + ' · подсвечены этот день и два следующих</div>' +
        '<div class="actions">' + (activeEv.id ? '<button type="button" class="btn btn-sm btn-danger" data-ev-del="' + esc(activeEv.id) + '">Удалить</button>' : '') +
        '<button type="button" class="btn btn-sm" id="d-clear-ev">Убрать подсветку</button></div></div>';
    }

    var matrixCard = '<div class="card">' +
      '<div class="card-head" style="gap:8px">' +
        '<div class="seg" style="flex:0 1 auto">' +
          [['status', 'Сводный'], ['dmi', 'СВ %'], ['ref', 'Остатки %'], ['mixer', 'Миксер %']].map(function (m) {
            return '<button type="button" data-dmetric="' + m[0] + '"' + (cellMetric === m[0] ? ' class="is-on"' : '') + '>' + m[1] + '</button>';
          }).join('') +
        '</div>' +
        '<div class="actions">' +
          '<button type="button" class="link-pill' + (Array.isArray(diagGroups) ? ' is-on' : '') + '" id="d-grp-flt-btn" aria-haspopup="dialog" aria-expanded="false">' + esc(diagGrpLbl) + ' ▾</button>' +
          '<button type="button" class="link-pill' + (onlyBadGroups ? ' is-on' : '') + '" id="d-only-bad">Только с отклонениями</button>' +
          '<button type="button" class="btn btn-sm" id="d-toggle-ev">' + (showEventForm ? 'Скрыть форму' : '＋ Событие / мера') + '</button>' +
        '</div>' +
      '</div>' +
      '<p class="small muted" id="d-metric-hint" style="margin:0 0 8px">' + METRIC_HINT[cellMetric] + '</p>' +
      formHtml + evInfoHtml +
      (filtGroups.length && dates.length ? (
        '<div class="tbl-wrap"><table class="diag-matrix" style="--diag-dates:' + dates.length + '"><thead><tr><th>Группа / события</th>' +
        dates.map(function (dIso) {
          var evs = evByDate[dIso] || [];
          var isLag = Boolean(lagDatesSet[dIso]);
          return '<th class="' + (isLag ? 'is-lag' : '') + '"><div>' + esc(shortDate(dIso)) + '</div>' +
            (evs.length ? '<div class="dm-ev-list">' + evs.map(function (ev) {
              var on = activeEventId === ev.id;
              var label = T.EVENT_TYPE_LABEL[ev.eventType] || '';
              return '<button type="button" class="link-pill' + (on ? ' is-on' : '') + '" data-evid="' + esc(ev.id) + '" title="' + esc(label ? label + ': ' + ev.title : ev.title) + '">★ ' + esc(label.split(' ')[0]) + '</button>';
            }).join('') + '</div>' : '') +
          '</th>';
        }).join('') + '</tr></thead><tbody>' +
        filtGroups.map(function (g) {
          var gtLbl = T.GROUP_TYPE_LABEL[T.groupTypeFor(g, st)] || 'Дойные';
          return '<tr><td class="l"><b title="' + esc(g) + '">' + esc(g) + '</b><small class="muted" style="display:block;font-size:11.5px">' + esc(gtLbl) + '</small></td>' +
            dates.map(function (dIso) {
              var key = g + '|' + dIso;
              var cell = diag.cells[key];
              var vis = cellToneAndText(cell, cellMetric);
              var isSel = selectedKey === key && inspectorMode !== 'closed';
              var isMatch = Boolean(highlightSet[key]);
              var isDim = Boolean(activeRoot && !isMatch);
              var isLag = Boolean(lagDatesSet[dIso]);
              return '<td class="' + (isLag ? 'is-lag' : '') + '">' +
                '<button type="button" class="dc-btn ' + vis.cls + (isSel ? ' is-sel' : '') + (isMatch ? ' is-match' : '') + (isDim ? ' is-dim' : '') +
                  '" data-dcell="' + esc(key) + '" data-tone="' + vis.cls + '" aria-controls="d-inspector" aria-expanded="' + isSel + '">' +
                  renderCellContent(vis) +
                '</button></td>';
            }).join('') + '</tr>';
        }).join('') + '</tbody></table></div>'
      ) : '<div class="empty"><b>Нет строк для матрицы</b>Уберите фильтр или внесите данные за выбранный период.</div>') +
      '<div class="small muted" style="display:flex;flex-wrap:wrap;gap:10px;margin-top:10px;padding-top:8px;border-top:1px solid var(--soft)">' +
        '<span><i class="dc-dot is-sift"></i> просев</span>' +
        '<span><i class="dc-dot is-good"></i> обход/норма</span>' +
        '<span><i class="dc-dot is-bad"></i> отклонение в замере</span>' +
        '<span><b>⇄</b> перевод коров, день не учитывается · <b>≈</b> оценка по неполным данным Kepler · ★ — событие</span>' +
        '<span style="flex-basis:100%">Цвет клетки: красный — критично · жёлтый — проверить · зелёный — в норме · без цвета — нет данных</span>' +
      '</div></div>';

    return fixHtml + rootsSection +
      '<div class="grid cols diag-cols"><div>' + matrixCard + '</div><aside id="d-inspector" class="diag-inspector' +
        (anchorInspector ? ' is-anchored' : '') + '"' + (inspectorMode === 'closed' ? ' hidden' : '') + '>' +
        (inspectorMode === 'closed' ? '' : renderInspector(selCell, diag, st)) + '</aside></div>';
  }

  function placeDiagInspector(panel, cell) {
    if (!cell || !panel.classList.contains('is-anchored') || root.matchMedia('(min-width: 1060px)').matches) return;
    var row = cell.closest('tr').getBoundingClientRect();
    var cols = panel.parentNode.getBoundingClientRect();
    var pageStyle = root.getComputedStyle(document.documentElement);
    var top = parseFloat(pageStyle.scrollPaddingTop);
    var bottom = root.innerHeight - parseFloat(pageStyle.scrollPaddingBottom);
    var gap = 6;
    var spaceBelow = bottom - row.bottom - gap;
    var table = cell.closest('table');
    var spaceAbove = row.top - Math.max(top, table.getBoundingClientRect().top) - gap;
    var inView = row.top < bottom && row.bottom > top;
    var above = inView && spaceBelow < 220 && spaceAbove > spaceBelow;
    var edge = above ? row.top - gap : row.bottom + gap;
    if (inView && Math.max(spaceAbove, spaceBelow) < 220) {
      // У первых строк оставляем переключатели доступными, поднимая блок над карточкой матрицы.
      var cardTop = table.closest('.card').getBoundingClientRect().top;
      if (cardTop - top - gap > Math.max(spaceAbove, spaceBelow)) {
        edge = cardTop - gap;
        spaceAbove = edge - top;
        above = true;
      }
      if (Math.max(spaceAbove, spaceBelow) < 220 && row.top - top - gap > Math.max(spaceAbove, spaceBelow)) {
        edge = row.top - gap;
        spaceAbove = edge - top;
        above = true;
      }
    }
    panel.classList.toggle('is-above', above);
    panel.style.setProperty('--diag-insp-top', (edge - cols.top) + 'px');
    panel.style.setProperty('--diag-insp-height', Math.min(360, Math.max(0, inView ? (above ? spaceAbove : spaceBelow) : 360)) + 'px');
  }

  root.addEventListener('resize', function () {
    var panel = $('#d-inspector', C.getView());
    if (panel) placeDiagInspector(panel, $('.dc-btn.is-sel', panel.parentNode));
  });

  function renderKeplerSchedSvg(series) {
    if (!series || !series.length) return '<div class="empty">Нет данных о времени раздачи в Kepler</div>';
    var svgW = 540, svgH = 210, padL = 42, padR = 14, padT = 18, padB = 26;
    var plotW = svgW - padL - padR, plotH = svgH - padT - padB;
    var yOf = function (m) { return padT + (90 - Math.max(-90, Math.min(90, m))) / 180 * plotH; };
    var many = series.length > 16, bw = many ? 5 : 8, lblEach = Math.ceil(series.length / 12);
    var bars = series.map(function (pt, idx) {
      var x = padL + (series.length > 1 ? idx / (series.length - 1) * (plotW - 28) + 14 : plotW / 2);
      var y0 = yOf(0), y1 = yOf(pt.delayT1 || 0), h1 = Math.max(3, Math.abs(y1 - y0));
      var c1 = Math.abs(pt.delayT1) > 45 ? 'var(--bad)' : (Math.abs(pt.delayT1) > 30 ? 'var(--corn)' : 'var(--green)');
      var y2 = yOf(pt.delayT2 || 0), h2 = Math.max(3, Math.abs(y2 - y0));
      var c2 = pt.missedT2 ? 'var(--bad)' : (Math.abs(pt.delayT2) > 30 ? 'var(--corn)' : 'var(--green-2)');
      var tip = shortDate(pt.date) + ' · ' + pt.groupLabel + ': 1-я ' + (pt.delayT1 >= 0 ? '+' : '') + pt.delayT1 + ' мин' +
        (pt.missedT2 ? ', ПРОПУСК 2-й!' : (pt.t2 ? ', 2-я ' + (pt.delayT2 >= 0 ? '+' : '') + pt.delayT2 + ' мин' : ''));
      return '<g class="ch-pt" tabindex="0" data-tip="' + esc(tip) + '">' +
        '<rect x="' + (x - bw - 1).toFixed(1) + '" y="' + Math.min(y0, y1).toFixed(1) + '" width="' + bw + '" height="' + h1.toFixed(1) + '" rx="2" fill="' + c1 + '"/>' +
        (pt.t2 || pt.missedT2 ? '<rect x="' + (x + 1).toFixed(1) + '" y="' + Math.min(y0, y2).toFixed(1) + '" width="' + bw + '" height="' + h2.toFixed(1) + '" rx="2" fill="' + c2 + '" opacity="0.85"/>' : '') +
        (pt.missedT2 ? '<text x="' + x.toFixed(1) + '" y="14" text-anchor="middle" font-size="12" font-weight="bold" fill="var(--bad)">✕2</text>' : '') +
        ((series.length - 1 - idx) % lblEach === 0 ? '<text x="' + x.toFixed(1) + '" y="' + (svgH - 6) + '" text-anchor="middle" font-size="12" fill="var(--muted)">' + esc(shortDate(pt.date)) + '</text>' : '') + '</g>';
    }).join('');
    return '<svg viewBox="0 0 ' + svgW + ' ' + svgH + '" style="width:100%;height:auto">' +
      '<rect x="' + padL + '" y="' + yOf(30).toFixed(1) + '" width="' + plotW + '" height="' + (yOf(-30) - yOf(30)).toFixed(1) + '" fill="rgba(34,107,65,0.1)"/>' +
      '<line x1="' + padL + '" y1="' + yOf(0).toFixed(1) + '" x2="' + (svgW - padR) + '" y2="' + yOf(0).toFixed(1) + '" stroke="var(--line)" stroke-width="1.5"/>' +
      '<text x="4" y="' + (yOf(60) + 4).toFixed(1) + '" font-size="12" fill="var(--muted)">+60</text>' +
      '<text x="4" y="' + (yOf(30) + 4).toFixed(1) + '" font-size="12" fill="var(--good)">+30</text>' +
      '<text x="14" y="' + (yOf(0) + 4).toFixed(1) + '" font-size="12" fill="var(--muted)">0</text>' +
      '<text x="4" y="' + (yOf(-30) + 4).toFixed(1) + '" font-size="12" fill="var(--muted)">-30</text>' +
      bars + '</svg>';
  }

  // Группы, которым возили оба миксера, в сравнение людей не входят: непонятно, чья это работа.
  function boardRows(ks) {
    if (kBoardMode === 'shift') return ks.boardShift;
    if (kBoardMode === 'mixer') return ks.boardMixer;
    return ks.boardCrew.filter(function (r) { return r.mixer.indexOf(',') < 0; });
  }

  // Доска смен: каждая смена / механизаторы внутри одного миксера / миксеры целиком.
  function renderShiftBoard(ks, st, isTierB) {
    var modes = [['shift', 'Каждая смена'], ['oper', 'Механизаторы'], ['mixer', 'Миксеры']];
    var rows = boardRows(ks);
    var fb = ks.fallbackFromIntake;
    var pctCell = function (v, lim) { return '<td class="' + (T.isNum(v) && T.isNum(lim) && v < lim ? 'bad' : '') + '">' + (T.isNum(v) ? v + '\u00A0%' : '—') + '</td>'; };
    var cols = [
      { h: fb ? 'Групп' : 'Замесов', t: fb ? 'Строк ведомости: группа за сутки' : 'Число замесов', f: function (r) { return '<td>' + r.n + '</td>'; }, has: true },
      { h: 'Роздано, т', f: function (r) { return '<td>' + T.fix(r.kg / 1000, 1) + '</td>'; }, has: true },
      { h: 'Ср. загрузка', t: 'Средний % загрузки миксера', k: 'avgFill', f: function (r) {
        var lv = (T.mixerFillStatus(r.avgFill, st) || {}).level || '';
        return '<td class="' + (lv === 'good' ? '' : lv) + '">' + (T.isNum(r.avgFill) ? r.avgFill + '\u00A0%' : '—') + '</td>';
      } },
      { h: 'В норме 40–85\u00A0%', t: 'Доля замесов с загрузкой миксера 40–85 %', k: 'fillPct', f: function (r) { return pctCell(r.fillPct); } },
      { h: isTierB ? 'Дозировка' : 'Точность раздачи', t: isTierB ? 'Доля компонентов в допуске' : 'Доля раздач с отклонением от плана до 3 %', k: 'accPct', f: function (r) { return pctCell(r.accPct, 70); } },
      { h: 'График ±30\u00A0м', t: 'Доля раздач вовремя', k: 'schedPct', f: function (r) { return pctCell(r.schedPct); } },
      { h: 'Баланс ±2\u00A0%', t: 'Загружено и выгружено сошлось в пределах 2 %', k: 'residPct', f: function (r) { return pctCell(r.residPct); } },
      { h: 'CV просева', t: 'Средний CV по просевам этих смен', k: 'avgCv', f: function (r) {
        return '<td class="' + (T.isNum(r.avgCv) && r.avgCv > st.p.cvLimit ? 'bad' : '') + '">' + (T.isNum(r.avgCv) ? T.fix(r.avgCv, 1) + '\u00A0%' : '—') + '</td>';
      } }
    ].filter(function (c) { return c.has || rows.some(function (r) { return T.isNum(r[c.k]); }); });

    var pickAttrs = function (r) {
      var sel = kBoardMode === 'shift' ? (kDate === r.date && kMixer === r.mixer)
        : (kBoardMode === 'mixer' ? (kMixer === r.key && kOper === 'all') : (kOper === r.oper && kMixer === r.mixer));
      return ' data-kbpick="' + rows.indexOf(r) + '" tabindex="0" class="kb-row' + (sel ? ' is-sel' : '') + '"';
    };
    var operTxt = function (r) {
      if (r.oper === '—' && r.mixer.indexOf(',') >= 0) return '<span class="muted">два миксера</span>';
      return r.oper === '—' ? '<a class="t-warn" href="#/shifts/' + esc(r.date.slice(0, 7)) + '">не указан</a>' : esc(r.oper);
    };
    var cells = function (r) { return cols.map(function (c) { return c.f(r); }).join(''); };
    var headCells = cols.map(function (c) { return '<th' + (c.t ? ' title="' + esc(c.t) + '"' : '') + '>' + esc(c.h) + '</th>'; }).join('');
    var head = '', body = '';
    if (kBoardMode === 'shift') {
      var LIM = 20, vis = kAllShifts ? rows : rows.slice(0, LIM);
      head = '<th class="l">Дата</th><th class="l">Миксер</th><th class="l">Механизатор</th>' + headCells;
      body = vis.map(function (r) {
        return '<tr' + pickAttrs(r) + '><td class="l"><b>' + esc(shortDate(r.date)) + '</b></td><td class="l">' + esc(r.mixer) + '</td><td class="l">' + operTxt(r) + '</td>' + cells(r) + '</tr>';
      }).join('') + (rows.length > vis.length ? '<tr><td colspan="' + (cols.length + 3) + '" class="l"><button type="button" class="link-pill" id="k-all-shifts">Показать все смены (' + rows.length + ')</button></td></tr>' : '');
    } else if (kBoardMode === 'mixer') {
      head = '<th class="l">Миксер</th><th>Смен</th>' + headCells;
      body = rows.map(function (r) { return '<tr' + pickAttrs(r) + '><td class="l"><b>' + esc(r.key) + '</b></td><td>' + r.shifts + '</td>' + cells(r) + '</tr>'; }).join('');
    } else {
      head = '<th class="l">Механизатор</th><th>Смен</th>' + headCells;
      var lastMx = null;
      body = rows.map(function (r) {
        var sep = r.mixer !== lastMx ? '<tr class="kb-sep"><td class="l" colspan="' + (cols.length + 2) + '">' + esc(r.mixer) + '</td></tr>' : '';
        lastMx = r.mixer;
        return sep + '<tr' + pickAttrs(r) + '><td class="l"><b>' + operTxt(r) + '</b>' +
          (r.shifts < 3 && r.oper !== '—' ? ' <span class="tag" title="Меньше трёх смен — выводы делать рано">мало смен</span>' : '') + '</td><td>' + r.shifts + '</td>' + cells(r) + '</tr>';
      }).join('');
    }
    var noName = ks.boardShift.filter(function (r) { return r.oper === '—' && r.mixer.indexOf(',') < 0; });
    var firstNoName = noName.length ? noName[noName.length - 1].date : '';
    return '<div class="card" id="k-board"><div class="card-head"><div><h2>Работа по сменам</h2>' +
      '<small class="muted">' + (kBoardMode === 'oper' ? 'Люди сравниваются внутри одного миксера: у миксеров разные рационы и объём.' : 'Нажмите строку, чтобы увидеть её замесы ниже.') + '</small></div>' +
      '<div class="seg" style="flex:0 0 auto">' + modes.map(function (m) {
        return '<button type="button" data-kbmode="' + m[0] + '"' + (kBoardMode === m[0] ? ' class="is-on"' : '') + ' aria-pressed="' + (kBoardMode === m[0] ? 'true' : 'false') + '">' + m[1] + '</button>';
      }).join('') + '</div></div>' +
      (noName.length ? '<div class="warn-inline" style="margin:0 0 10px"><span>Механизатор не указан в сменах: <b>' + noName.length + '</b>. Эти смены не попадут в сравнение людей.</span>' +
        '<a class="btn btn-sm" href="#/shifts/' + esc(firstNoName.slice(0, 7)) + '">Заполнить график</a></div>' : '') +
      (rows.length ? '<div class="tbl-wrap"><table class="kb-tbl"><thead><tr>' + head + '</tr></thead><tbody>' + body + '</tbody></table></div>' +
        (fb ? '<p class="small muted" style="margin:8px 0 0">Сейчас данные только из ведомостей потребления. Точность дозировки, время раздач и баланс замесов появятся после загрузки дней из Kepler.</p>' : '')
        : '<div class="empty">Нет замесов за период</div>') + '</div>';
  }

  function renderKeplerMain(ks, st) {
    var kReady = Boolean(S.state.info && S.state.info.kepler);
    var isTierB = ks.activeTier === 'B';
    var pct = function (v) { return T.isNum(v) ? v + '\u00A0%' : '—'; };

    var opers = ks.boardOper.map(function (r) { return r.key; });
    var mixers = ks.boardMixer.map(function (r) { return r.key; });

    var syncCard = '<div class="card"><div class="card-head"><div><h2>Данные кормоцеха из Kepler</h2>' +
      '<small class="muted">Загружено дней: ' + ks.coveredDays.length + ' из ' + ks.dates.length + ' · замесов: ' + ks.totalBatchesAll + ' (на две группы и больше: ' + ks.sharedCount + ')' +
      (ks.fallbackFromIntake ? ' · сейчас показаны данные из ведомостей потребления' : '') + '</small></div>' +
      '<div class="actions">' +
        (kReady ? (
          '<button type="button" class="btn btn-sm" id="k-check-caps">Что отдаёт Kepler?</button>' +
          '<button type="button" class="btn btn-sm btn-primary" id="k-sync-btn"' + (kSyncBusy ? ' disabled' : '') + '>' +
            (kSyncBusy ? (esc(kSyncMsg) || 'Загружаю…') : ('Догрузить недостающие (' + ks.missingDates.length + ' дн.)')) +
          '</button>'
        ) : '<a class="btn btn-sm" href="#/settings">Настроить ключ Kepler →</a>') +
      '</div></div>' +
      (kCaps ? '<div class="small muted" style="margin-bottom:8px">Kepler на ' + esc(T.ruDate(kCaps.date)) + ': состав замеса по компонентам — ' + (kCaps.hasPlannedComponents ? 'есть' : 'нет (считаем по плану раздачи и весу замеса)') + ' · механизатор — ' + (kCaps.hasOperator ? 'есть' : 'нет (берём из просевов)') + '.</div>' : '') +
      '<div class="actions" style="justify-content:space-between;flex-wrap:wrap">' +
        '<div class="actions">' +
          '<select id="k-oper" aria-label="Механизатор" style="width:auto;min-height:38px;height:38px"><option value="all">Все механизаторы (' + opers.length + ')</option>' + opers.map(function (op) {
            return '<option value="' + esc(op) + '"' + (kOper === op ? ' selected' : '') + '>' + esc(op === '—' ? 'Не указан' : op) + '</option>';
          }).join('') + '</select>' +
          '<select id="k-mixer" aria-label="Миксер" style="width:auto;min-height:38px;height:38px"><option value="all">Все миксеры (' + mixers.length + ')</option>' + mixers.map(function (mx) {
            return '<option value="' + esc(mx) + '"' + (kMixer === mx ? ' selected' : '') + '>' + esc(mx) + '</option>';
          }).join('') + '</select>' +
          (kDate || kOper !== 'all' || kMixer !== 'all' ? '<button type="button" class="link-pill" id="k-flt-reset">' + (kDate ? 'Смена ' + esc(shortDate(kDate)) + ' · ' : '') + 'сбросить фильтр ✕</button>' : '') +
        '</div>' +
        (ks.detectedTier === 'B' ? '<label class="mark' + (kForceTierA ? ' is-on' : '') + '"><input type="checkbox" id="k-force-a"' + (kForceTierA ? ' checked' : '') + '> Простой вид, без компонентов</label>'
          : '<span class="tag" style="white-space:normal">Состава замеса по компонентам нет: сравниваем план и выгрузку</span>') +
      '</div></div>';

    var kpis = '<div class="kpis" style="margin-bottom:14px">' +
      '<div class="kpi"><span>' + (isTierB ? 'Дозировка компонентов' : 'Раздача группе по плану') + '</span><b>' + (isTierB ? pct(ks.kpis.compOkPct) : pct(ks.kpis.delivOkPct)) + '</b><small>' + (isTierB ? 'концентраты ±2%, грубые ±3,5%' : (T.isNum(ks.kpis.delivAbsAvg) ? 'среднее отклонение ' + T.fix(ks.kpis.delivAbsAvg, 1) + '%' : 'по плану или норме')) + '</small></div>' +
      '<div class="kpi"><span>График раздач (±30 мин)</span><b>' + pct(ks.kpis.schedOkPct) + '</b><small>самый большой сдвиг ' + (ks.kpis.maxDelay >= 0 ? '+' : '') + ks.kpis.maxDelay + ' мин · пропущено кормлений: ' + ks.kpis.missedCount + '</small></div>' +
      '<div class="kpi"><span>Загрузка миксера 40–85%</span><b>' + pct(ks.kpis.fillOkPct) + '</b><small>перегрузов: ' + ks.kpis.fillOver + ' · малых замесов: ' + ks.kpis.fillLow + '</small></div>' +
      '<div class="kpi"><span>Загружено = выгружено (±2%)</span><b>' + pct(ks.kpis.residOkPct) + '</b><small>сбоев весов (0 кг): ' + ks.kpis.sensorIssues + '</small></div>' +
    '</div>';

    var leftCard = '';
    if (isTierB && ks.compStats.length) {
      leftCard = '<div class="card"><h2>Точность дозировки по компонентам</h2><p class="small muted" style="margin:-4px 0 10px">Среднее отклонение факт/план (допуск ±2,0% концентраты, ±3,5% объёмистые).</p>' +
        ks.compStats.map(function (c) {
          var cl = Math.max(-14, Math.min(14, c.avgErr));
          var wP = Math.abs(cl) / 14 * 50, lP = cl >= 0 ? 50 : (50 - wP);
          var bad = Math.abs(c.avgErr) > c.tol * 1.75, warn = Math.abs(c.avgErr) > c.tol && !bad;
          return '<div style="margin-bottom:9px"><div style="display:flex;justify-content:space-between;font-size:13px"><b>' + esc(c.name) + ' <small class="muted">(±' + T.fix(c.tol, 1) + '%)</small></b>' +
            '<b class="' + (bad ? 't-bad' : (warn ? 't-warn' : 't-good')) + '">' + T.signed(c.avgErr, 1) + '% (' + (c.diffKg > 0 ? '+' : '') + c.diffKg + '\u00A0кг)</b></div>' +
            '<div class="kp-bar"><i class="kp-bar-mid"></i><i class="kp-bar-fill ' + (bad ? 'bad' : (warn ? 'warn' : 'good')) + '" style="left:' + lP.toFixed(1) + '%;width:' + Math.max(1.5, wP).toFixed(1) + '%"></i></div></div>';
        }).join('') + '</div>';
    } else {
      leftCard = '<div class="card"><h2>План Kepler и факт раздачи</h2><p class="small muted" style="margin:-4px 0 10px">Сколько корма по плану Kepler и сколько выгружено, по группам.</p>' +
        (ks.groupPlanStats.length ? ks.groupPlanStats.map(function (gp) {
          var clsT = Math.abs(gp.errPct) > 4 ? 't-bad' : (Math.abs(gp.errPct) > 2 ? 't-warn' : 't-good');
          return '<div class="live-row"><div><b>' + esc(gp.group) + '</b><div class="small muted">План ' + T.fmt(gp.plan, 0) + ' → Факт ' + T.fmt(gp.fact, 0) + '\u00A0кг' + (gp.zeroBugs ? ' · выгрузок с 0 кг (взята оценка): ' + gp.zeroBugs : '') + '</div></div>' +
            '<b class="' + clsT + '">' + T.signed(gp.errPct, 1) + '%</b></div>';
        }).join('') : '<div class="empty"><b>Планы раздачи из Kepler пока не получены</b>Нажмите «Догрузить недостающие» выше — баланс загрузки и разгрузки замесов рассчитается автоматически.</div>') + '</div>';
    }

    var rightCard = '<div class="card"><h2>График 1-й (утро) и 2-й (вечер) раздачи</h2><p class="small muted" style="margin:-4px 0 8px">Зелёный коридор ±30 мин от графика или от обычного времени за 14 дней. Метка ✕2 — пропуск 2-й раздачи.</p>' +
      renderKeplerSchedSvg(ks.schedSeries) + '</div>';

    var boardCard = renderShiftBoard(ks, st, isTierB);

    var visBatches = ks.batches.filter(function (b) {
      if (!kOnlyBadBatches) return true;
      return (T.isNum(b.fillPct) && (b.fillPct > 85 || b.fillPct < 40)) ||
        Math.abs(b.delayT1) > 30 || Math.abs(b.delayT2) > 30 || b.missedT2 || b.hasSensorIssue ||
        (T.isNum(b.residualPct) && Math.abs(b.residualPct) > 2) ||
        b.components.some(function (c) { return Math.abs(c.errPct) > c.tol; }) ||
        b.deliveries.some(function (dl) { return T.isNum(dl.errPct) && Math.abs(dl.errPct) > 3; });
    }).slice(0, 20);

    var logCard = '<div class="card"><div class="card-head"><h2>Журнал замесов Kepler <small>(' + visBatches.length + ' из ' + ks.batches.length + ')</small></h2>' +
      '<button type="button" class="link-pill' + (kOnlyBadBatches ? ' is-on' : '') + '" id="k-only-bad">Только с нарушениями</button></div>' +
      (visBatches.length ? '<div style="display:grid;gap:8px">' + visBatches.map(function (b) {
        var exp = kExpandedBatchId === b.id;
        return '<div class="kp-batch"><button type="button" class="kp-batch-head" data-kbatch="' + esc(b.id) + '">' +
          '<div><b>' + esc(shortDate(b.date) + ' · ' + b.id + ' → ' + b.groupLabel) + '</b> <small class="muted">(' + esc(b.mixer + ' · ' + b.oper) + ')</small>' +
          '<div class="small muted">Загружено ' + T.fmt(b.loadKg, 0) + ' кг → Выгружено ' + T.fmt(b.unlKg, 0) + ' кг' +
          (T.isNum(b.residualKg) ? ' (баланс ' + (b.residualKg > 0 ? '+' : '') + T.fmt(b.residualKg, 0) + ' кг / ' + T.signed(b.residualPct, 1) + '%)' : '') +
          (T.isNum(b.mixMin) ? ' · цикл ' + T.fmt(b.mixMin, 0) + ' мин' : '') + '</div></div>' +
          '<div class="actions">' +
            (b.sharedCount > 1 ? '<span class="tag">Общий на ' + b.sharedCount + ' гр.</span>' : '') +
            (b.hasSensorIssue ? '<span class="tag bad">Сбой весов / 0 кг</span>' : '') +
            (b.missedT2 ? '<span class="tag bad">Пропуск 2-й разд.</span>' : '') +
            (T.isNum(b.fillPct) ? '<span class="tag ' + ((T.mixerFillStatus(b.fillPct, st) || {}).level || '') + '">Бункер ' + T.fmt(b.fillPct, 0) + '%</span>' : '') +
            '<span class="link-pill">' + (exp ? 'Скрыть ▲' : 'Детали ▼') + '</span>' +
          '</div></button>' +
          (exp ? '<div class="kp-batch-body">' +
            (b.deliveries.length ? '<div class="tbl-wrap"><table><thead><tr><th class="l">Группа</th><th>План</th><th>Выгрузка</th><th>Откл.</th><th>1-я разд.</th><th>2-я разд.</th></tr></thead><tbody>' +
              b.deliveries.map(function (dl) {
                return '<tr><td class="l"><b>' + esc(dl.group) + '</b></td>' +
                  '<td>' + (T.isNum(dl.planKg) ? T.fmt(dl.planKg, 0) + '\u00A0кг' : '—') + '</td>' +
                  '<td class="' + (dl.estimated ? 'bad' : '') + '">' + (dl.estimated ? ('оценено ' + T.fmt(dl.effKg, 0) + '\u00A0кг') : (T.fmt(dl.rawKg, 0) + '\u00A0кг')) + '</td>' +
                  '<td>' + (T.isNum(dl.errPct) ? T.signed(dl.errPct, 1) + '%' : '—') + '</td>' +
                  '<td>' + esc(dl.t1Fact || '—') + (dl.t1Fact ? ' (' + (dl.delayT1 >= 0 ? '+' : '') + dl.delayT1 + ' мин)' : '') + '</td>' +
                  '<td class="' + (dl.missedT2 ? 'bad' : '') + '">' + (dl.missedT2 ? 'ПРОПУЩЕНА' : (dl.t2Fact ? esc(dl.t2Fact) + ' (' + (dl.delayT2 >= 0 ? '+' : '') + dl.delayT2 + ' мин)' : '—')) + '</td></tr>';
              }).join('') + '</tbody></table></div>' : '') +
            (isTierB && b.components.length ? '<div class="tbl-wrap" style="margin-top:8px"><table><thead><tr><th class="l">Компонент</th><th>План, кг</th><th>Факт, кг</th><th>Допуск</th><th>Откл.</th></tr></thead><tbody>' +
              b.components.map(function (c) {
                var cc = Math.abs(c.errPct) > c.tol * 1.75 ? 'bad' : (Math.abs(c.errPct) > c.tol ? 'warn' : 'good');
                return '<tr><td class="l">' + esc(c.name) + '</td><td>' + T.fmt(c.plan, 0) + '</td><td>' + T.fmt(c.fact, 0) + '</td><td>±' + T.fix(c.tol, 1) + '%</td><td class="' + cc + '">' + T.signed(c.errPct, 1) + '%</td></tr>';
              }).join('') + '</tbody></table></div>' : '') +
          '</div>' : '') + '</div>';
      }).join('') + '</div>' : '<div class="empty">Нарушений по выбранным фильтрам нет</div>') + '</div>';

    return syncCard + kpis + '<div class="grid cols-2">' + leftCard + rightCard + '</div>' + boardCard + logCard;
  }

  function renderBriefingModal(diag) {
    if (!showBriefModal) return '';
    var text = T.buildMorningBriefing(diag);
    var tgReady = Boolean(S.state.info && S.state.info.telegram);
    return '<div class="brief-backdrop" id="brief-backdrop"><div class="card brief-modal">' +
      '<div class="card-head"><div><h2>Сводка на планёрку 07:30</h2><small class="muted">Готовый отчёт для Telegram и утреннего разбора.</small></div>' +
      '<button type="button" class="btn btn-sm" id="brief-close">Закрыть ✕</button></div>' +
      '<pre class="brief-pre" id="brief-pre">' + esc(text) + '</pre>' +
      '<div class="actions" style="justify-content:flex-end;margin-top:10px">' +
        '<button type="button" class="btn btn-sm" id="brief-copy">' + (briefCopied ? 'Скопировано ✓' : 'Скопировать текст') + '</button>' +
        (tgReady ? '<button type="button" class="btn btn-sm btn-primary" id="brief-tg">Отправить в Telegram</button>' : '') +
      '</div></div></div>';
  }

  function runSyncBatch(datesQueue) {
    if (!datesQueue.length) {
      kSyncBusy = false;
      kSyncMsg = '';
      S.sync().then(function () { viewDiag(); });
      return;
    }
    kSyncBusy = true;
    kSyncMsg = 'Загружаю (' + datesQueue.length + ' дн.)…';
    viewDiag();
    S.api('/api/kepler/sync-range', { dates: datesQueue, author: S.state.user || '' }).then(function (res) {
      var rem = res.remainingDates || [];
      return S.sync().then(function () {
        if (rem.length) {
          runSyncBatch(rem);
        } else {
          kSyncBusy = false;
          kSyncMsg = '';
          S.toast('Данные из Kepler загружены');
          viewDiag();
        }
      });
    }).catch(function (e) {
      kSyncBusy = false;
      kSyncMsg = '';
      S.toast(e.message || 'Ошибка загрузки данных Kepler');
      viewDiag();
    });
  }

  // «Скопировано ✓» — только после настоящего копирования. По http буфера обмена нет: копируем через скрытое поле.
  function copyBrief(btn, pre, text) {
    var box = pre.parentNode;
    var note = function (msg) {
      var old = $('#brief-copy-err', box);
      if (old) old.remove();
      if (!msg) return;
      // Всплывающее сообщение оказалось бы под затемнением окна, поэтому пишем прямо в нём.
      var el = document.createElement('div');
      el.id = 'brief-copy-err';
      el.className = 'warn-inline';
      el.setAttribute('role', 'alert');
      el.textContent = msg;
      box.appendChild(el);
    };
    var done = function () {
      note('');
      briefCopied = true;
      btn.textContent = 'Скопировано ✓';
    };
    var failed = function () {
      briefCopied = false;
      btn.textContent = 'Скопировать текст';
      var sel = root.getSelection && root.getSelection();
      if (sel && pre.isConnected) {
        var range = document.createRange();
        range.selectNodeContents(pre);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      note('Не удалось скопировать. Текст выделен — скопируйте его вручную.');
    };
    var fallback = function () {
      var ta = document.createElement('textarea'), ok = false;
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      if (ok) done(); else failed();
    };
    if (root.navigator.clipboard && root.isSecureContext) {
      root.navigator.clipboard.writeText(text).then(done, fallback);
    } else {
      fallback();
    }
  }

  function scrollToDiag(el, block) {
    el.scrollIntoView({ block: block, inline: 'nearest', behavior: root.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }

  function focusEventTitle(vEl, fromMeasure) {
    var title = $('#ev-title', vEl);
    title.focus({ preventScroll: true });
    if (fromMeasure) scrollToDiag($('.diag-ev-form', vEl), 'start');
    else title.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  // Перерисовка заменяет весь экран: запоминаем, на чём стоял фокус, и возвращаем его на такую же кнопку или поле.
  var FOCUS_ATTRS = ['data-ddays', 'data-dtab', 'data-rc-fix', 'data-evid', 'data-ev-del', 'data-dcell', 'data-dmetric',
    'data-insp-fix', 'data-insp-refs', 'data-kbmode', 'data-kbpick', 'data-kbatch'];
  function focusSelector(vEl) {
    var el = document.activeElement;
    if (!el || el === vEl || !vEl.contains(el) || !$('[data-dtab]', vEl)) return '';
    if (el.id) return '#' + el.id;
    var quote = function (v) { return '"' + String(v).replace(/["\\]/g, '\\$&') + '"'; };
    for (var i = 0; i < FOCUS_ATTRS.length; i++) {
      if (el.hasAttribute(FOCUS_ATTRS[i])) return '[' + FOCUS_ATTRS[i] + '=' + quote(el.getAttribute(FOCUS_ATTRS[i])) + ']';
    }
    var card = el.closest('[data-rc]');
    return card ? '[data-rc=' + quote(card.getAttribute('data-rc')) + '] .card-btn' : '';
  }

  function restoreFocus(vEl, selector) {
    if (!selector) return;
    // Кнопка могла исчезнуть («Сбросить подсветку») — тогда фокус встаёт на открытую вкладку.
    var el = $(selector, vEl) || $('[data-dtab].is-on', vEl);
    if (!el) return;
    el.focus({ preventScroll: true });
    if (el.type === 'text') el.setSelectionRange(el.value.length, el.value.length);
  }

  function closeBrief() {
    showBriefModal = false;
    viewDiag();
    var opener = $('#diag-brief-btn', C.getView());
    if (opener) opener.focus({ preventScroll: true });
  }

  document.addEventListener('keydown', function (e) {
    if ((e.key !== 'Escape' && e.key !== 'Esc') || !showBriefModal || !$('#brief-backdrop', C.getView())) return;
    e.preventDefault();
    closeBrief();
  });

  function viewDiag() {
    var st = S.settings(), vEl = C.getView();
    var focusSel = focusSelector(vEl);
    var oldMatrix = $('.diag-matrix', vEl);
    var matrixLeft = oldMatrix ? oldMatrix.parentNode.scrollLeft : 0;
    var diag = S.diagnose(diagDays, todayIso());
    var ks = T.analyzeKeplerPeriod(S.keplerDays(), S.sessions(), S.intakes(), st, {
      days: kDays, endDate: diag.anchorDate, oper: kOper, mixer: kMixer, date: kDate, forceTierA: kForceTierA, shifts: S.shifts()
    });

    var curDays = diagTab === 'kepler' ? kDays : diagDays;
    var headHtml = '<div class="page-head"><div>' +
      '<a class="back-link only-phone" href="#/summary">← К сравнению групп</a>' +
      '<h1>Диагностика МТФ</h1>' +
      '<p>' + (diag.anchorDate ? ('Окно ' + curDays + '\u00A0дн. по ' + esc(T.ruDate(diag.anchorDate)) + (diag.anchoredToHistory ? ' (исторические данные)' : '')) : 'Сводный анализ корма, секций и кормоцеха') + '</p>' +
      '</div><div class="actions">' +
        '<div class="seg" style="flex:0 0 auto">' +
          (diagTab === 'kepler' ? [7, 14, 30] : [7, 14]).map(function (n) {
            return '<button type="button" data-ddays="' + n + '"' + (curDays === n ? ' class="is-on"' : '') + '>' + n + ' дн.</button>';
          }).join('') +
        '</div>' +
        '<button type="button" class="btn btn-sm" id="diag-brief-btn">Сводка на планёрку</button>' +
      '</div></div>' +
      '<div class="page-tabs">' +
        '<button type="button" data-dtab="diag"' + (diagTab === 'diag' ? ' class="is-on"' : '') + '>Матрица МТФ и причины<span class="tab-cnt">' + diag.roots.length + '</span></button>' +
        '<button type="button" data-dtab="kepler"' + (diagTab === 'kepler' ? ' class="is-on"' : '') + '>Кормоцех Kepler</button>' +
      '</div>';

    // После перезагрузки и возврата на экран поднимаем черновик меры.
    if (diagTab === 'diag' && !evDraft && /^#\/diag/.test(location.hash)) {
      var kept = S.LS.get(EV_DRAFT, null);
      if (kept && kept.date) {
        evDraft = kept;
        evTouched = evRestored = showEventForm = C.dirtyForm = true;
      }
    }

    vEl.innerHTML = '<div class="fade-in">' + headHtml +
      (diagTab === 'diag' ? renderDiagMain(diag, st) : renderKeplerMain(ks, st)) +
      renderBriefingModal(diag) + '</div>';
    restoreFocus(vEl, focusSel);

    $$('[data-ddays]', vEl).forEach(function (b) {
      b.onclick = function () {
        if (diagTab === 'kepler') { kDays = +b.dataset.ddays; kDate = ''; kAllShifts = false; }
        else { diagDays = +b.dataset.ddays; activeRootId = null; selectedKey = ''; inspectorMode = ''; }
        viewDiag();
      };
    });
    $$('[data-dtab]', vEl).forEach(function (b) {
      b.onclick = function () {
        diagTab = b.dataset.dtab;
        if (root.history && root.history.replaceState) root.history.replaceState(null, '', diagTab === 'kepler' ? '#/diag/kepler' : '#/diag');
        viewDiag();
      };
    });
    if ($('#diag-brief-btn', vEl)) {
      $('#diag-brief-btn', vEl).onclick = function () {
        showBriefModal = true;
        briefCopied = false;
        viewDiag();
        $('#brief-close', vEl).focus({ preventScroll: true });
      };
    }
    if ($('#brief-close', vEl)) $('#brief-close', vEl).onclick = closeBrief;
    if ($('#brief-backdrop', vEl)) {
      $('#brief-backdrop', vEl).onclick = function (e) {
        if (e && e.target && e.target.id === 'brief-backdrop') closeBrief();
      };
    }
    if ($('#brief-copy', vEl)) {
      $('#brief-copy', vEl).onclick = function () {
        copyBrief($('#brief-copy', vEl), $('#brief-pre', vEl), T.buildMorningBriefing(diag));
      };
    }
    if ($('#brief-tg', vEl)) {
      $('#brief-tg', vEl).onclick = function () {
        var btn = $('#brief-tg', vEl);
        btn.disabled = true;
        btn.textContent = 'Отправляю…';
        S.api('/api/telegram', { text: T.buildMorningBriefing(diag) }).then(function () {
          S.toast('Сводка отправлена в Telegram');
          closeBrief();
        }).catch(function (e) {
          btn.disabled = false;
          btn.textContent = 'Отправить в Telegram';
          S.toast(e.message || 'Не удалось отправить в Telegram');
        });
      };
    }

    if (diagTab === 'diag') {
      var matrix = $('.diag-matrix', vEl);
      var panel = $('#d-inspector', vEl);
      var matrixCells = $$('[data-dcell]', vEl);
      var metricButtons = $$('[data-dmetric]', vEl);
      if (matrix) matrix.parentNode.scrollLeft = matrixLeft;
      placeDiagInspector(panel, $('.dc-btn.is-sel', vEl));
      $$('[data-rc]', vEl).forEach(function (card) {
        var toggleRc = function (e) {
          if (e && e.target && e.target.closest && e.target.closest('[data-rc-fix]')) return;
          var id = card.dataset.rc;
          activeRootId = activeRootId === id ? null : id;
          if (activeRootId) {
            var hit = diag.roots.filter(function (x) { return x.id === id; })[0];
            if (hit && hit.focusGroup && hit.focusDate) {
              selectedKey = hit.focusGroup + '|' + hit.focusDate;
              inspectorMode = '';
            }
          }
          viewDiag();
        };
        card.onclick = toggleRc;
      });
      $$('[data-rc-fix]', vEl).forEach(function (b) {
        b.onclick = function (e) {
          if (e && e.stopPropagation) e.stopPropagation();
          var rc = diag.roots.filter(function (x) { return x.id === b.dataset.rcFix; })[0];
          // Группу не подставляем: причина обычно касается многих, выбирает человек.
          startEventDraft({
            from: 'rc:' + (rc ? rc.id : ''),
            date: (rc && rc.focusDate) || diag.anchorDate || todayIso(),
            eventType: 'fix',
            title: rc ? ('Мера: ' + rc.action.slice(0, 160)) : '',
            group: '',
            mixer: '', feed: '', isFix: true,
            linkedCauseKey: rc ? rc.id : '',
            note: rc ? rc.title : ''
          });
          showEventForm = true;
          viewDiag();
          focusEventTitle(vEl, true);
        };
      });
      panel.onclick = function (e) {
        if (e.target.closest('.diag-insp-close')) {
          var cell = $('.dc-btn.is-sel', matrix);
          if (cell) selectDiagCell(cell, true);
          return;
        }
        var action = e.target.closest('[data-insp-refs], [data-insp-fix]');
        if (!action) return;
        if (action.dataset.inspRefs) {
          C.setWorkDate('intake', action.dataset.inspRefs);
          return;
        }
        var p = action.dataset.inspFix.split('|');
        startEventDraft({ from: 'cell:' + action.dataset.inspFix, date: p[1] || todayIso(), eventType: 'fix', title: '', group: p[0] || '', mixer: '', feed: '', isFix: true, note: '' });
        showEventForm = true;
        viewDiag();
        focusEventTitle(vEl, true);
      };
      if ($('#d-clear-root', vEl)) $('#d-clear-root', vEl).onclick = function () { activeRootId = null; viewDiag(); };
      metricButtons.forEach(function (b) {
        b.onclick = function () {
          cellMetric = b.dataset.dmetric;
          $('#d-metric-hint', vEl).textContent = METRIC_HINT[cellMetric];
          metricButtons.forEach(function (m) { m.classList.toggle('is-on', m === b); });
          matrixCells.forEach(function (cell) {
            var vis = cellToneAndText(diag.cells[cell.dataset.dcell], cellMetric);
            cell.classList.replace(cell.dataset.tone, vis.cls);
            cell.dataset.tone = vis.cls;
            cell.innerHTML = renderCellContent(vis);
          });
          placeDiagInspector(panel, $('.dc-btn.is-sel', vEl));
          b.focus({ preventScroll: true });
        };
      });
      if ($('#d-grp-flt-btn', vEl)) {
        $('#d-grp-flt-btn', vEl).onclick = function (e) {
          e.stopPropagation();
          C.openGroupFilterPop($('#d-grp-flt-btn', vEl), diag.groups || [], diagGroups, st, function (nextSel) {
            diagGroups = nextSel;
            viewDiag();
          });
        };
      }
      if ($('#d-only-bad', vEl)) $('#d-only-bad', vEl).onclick = function () { onlyBadGroups = !onlyBadGroups; viewDiag(); };
      if ($('#d-toggle-ev', vEl)) $('#d-toggle-ev', vEl).onclick = function () {
        showEventForm = !showEventForm;
        if (showEventForm && !evDraft) evDraft = { from: 'new', date: diag.anchorDate || todayIso(), eventType: 'pit_layer', title: '', group: '', mixer: '', feed: '', isFix: false, note: '' };
        C.dirtyForm = showEventForm && evHasText();
        viewDiag();
        if (showEventForm) focusEventTitle(vEl, false);
      };
      if ($('#ev-cancel', vEl)) $('#ev-cancel', vEl).onclick = function () {
        var causeKey = evDraft && evDraft.linkedCauseKey;
        showEventForm = false;
        dropEventDraft();
        viewDiag();
        if (!causeKey) return;
        var trigger = $$('[data-rc-fix]', vEl).filter(function (b) { return b.dataset.rcFix === causeKey; })[0];
        if (trigger) {
          trigger.focus({ preventScroll: true });
          scrollToDiag(trigger.closest('[data-rc]'), 'start');
        }
      };
      // Набранное запоминаем сразу: экран перерисовывается и от нажатий рядом с формой.
      var evForm = $('.diag-ev-form', vEl);
      if (evForm) evForm.oninput = function (e) {
        var key = { 'ev-date': 'date', 'ev-type': 'eventType', 'ev-title': 'title', 'ev-group': 'group', 'ev-mixer': 'mixer', 'ev-note': 'note', 'ev-isfix': 'isFix' }[e.target.id];
        if (!key || !evDraft) return;
        evDraft[key] = key === 'isFix' ? e.target.checked : e.target.value;
        if (key === 'group') U.numError(e.target, '');
        evTouched = true;
        C.dirtyForm = true;
        S.LS.set(EV_DRAFT, evHasText() ? evDraft : null);
      };
      if ($('#ev-draft-del', vEl)) $('#ev-draft-del', vEl).onclick = function () {
        if (!confirm('Удалить черновик меры?')) return;
        showEventForm = false;
        dropEventDraft();
        viewDiag();
      };
      if ($('#ev-isfix', vEl)) $('#ev-isfix', vEl).onchange = function (e) { var lbl = $('#ev-fix-lbl', vEl); if (lbl) lbl.classList.toggle('is-on', !!e.target.checked); };
      if ($('#ev-save', vEl)) {
        $('#ev-save', vEl).onclick = function () {
          var d = ($('#ev-date', vEl).value || '').trim();
          var tp = $('#ev-type', vEl).value;
          var ttl = ($('#ev-title', vEl).value || '').trim();
          if (!d || !ttl) { S.toast('Укажите дату и описание события'); return; }
          var grp = $('#ev-group', vEl).value;
          if (!grp) {
            var grpMsg = 'Выберите группу или «Все подходящие»';
            U.numError($('#ev-group', vEl), grpMsg);
            $('#ev-group', vEl).focus();
            S.toast(grpMsg);
            return;
          }
          var mx = $('#ev-mixer', vEl).value;
          var note = ($('#ev-note', vEl).value || '').trim();
          var isFx = Boolean($('#ev-isfix', vEl).checked || tp === 'fix' || tp === 'knives');
          var dataObj = { date: d, eventType: tp, title: ttl.slice(0, 200), isFix: isFx };
          if (grp !== '__all') dataObj.groups = [grp];
          if (mx) dataObj.mixer = mx;
          if (note) dataObj.note = note.slice(0, 500);
          if (evDraft && evDraft.linkedCauseKey) dataObj.linkedCauseKey = evDraft.linkedCauseKey;
          var id = 'ev_' + U.uid();
          S.save({ id: id, kind: 'event', data: dataObj });
          showEventForm = false;
          dropEventDraft();
          activeEventId = id;
          S.toast('Событие сохранено');
          viewDiag();
        };
      }
      $$('[data-evid]', vEl).forEach(function (b) { b.onclick = function () { activeEventId = activeEventId === b.dataset.evid ? null : b.dataset.evid; viewDiag(); }; });
      if ($('#d-clear-ev', vEl)) $('#d-clear-ev', vEl).onclick = function () { activeEventId = null; viewDiag(); };
      $$('[data-ev-del]', vEl).forEach(function (b) {
        b.onclick = function () {
          var rec = S.getRec(b.dataset.evDel);
          if (!rec || !confirm('Удалить событие «' + (rec.data && rec.data.title) + '»?')) return;
          rec.deleted = true;
          S.save(rec);
          activeEventId = null;
          S.toast('Событие удалено');
          viewDiag();
        };
      });
      var selectDiagCell = function (b, close) {
        var narrow = !root.matchMedia('(min-width: 1060px)').matches;
        var closed = narrow && (close || (inspectorMode === 'cell' && selectedKey === b.dataset.dcell));
        var old = $('.dc-btn.is-sel', matrix);
        var y = root.scrollY;
        if (old) {
          old.classList.remove('is-sel');
          old.setAttribute('aria-expanded', 'false');
        }
        selectedKey = b.dataset.dcell;
        inspectorMode = closed ? 'closed' : 'cell';
        b.classList.toggle('is-sel', !closed);
        b.setAttribute('aria-expanded', String(!closed));
        panel.classList.toggle('is-anchored', !closed);
        panel.hidden = closed;
        panel.innerHTML = closed ? '' : renderInspector(diag.cells[selectedKey], diag, st);
        if (narrow) {
          // Подробности по умолчанию идут за таблицей. При их сворачивании конец страницы может сдвинуться выше окна.
          var cols = panel.parentNode;
          cols.style.minHeight = '';
          var missing = y + root.innerHeight - document.documentElement.scrollHeight;
          if (missing > 0) cols.style.minHeight = (cols.offsetHeight + missing) + 'px';
        }
        if (root.scrollY !== y) root.scrollTo(0, y);
        placeDiagInspector(panel, b);
        b.focus({ preventScroll: true });
      };
      matrixCells.forEach(function (b) {
        b.onclick = function () { selectDiagCell(b, false); };
      });
    } else {
      if ($('#k-sync-btn', vEl)) {
        $('#k-sync-btn', vEl).onclick = function () {
          var queue = ks.missingDates.length ? ks.missingDates.slice().reverse() : ks.dates.slice(-3).reverse();
          runSyncBatch(queue);
        };
      }
      if ($('#k-check-caps', vEl)) {
        $('#k-check-caps', vEl).onclick = function () {
          var btn = $('#k-check-caps', vEl);
          btn.disabled = true; btn.textContent = 'Проверяю…';
          S.api('/api/kepler/capabilities?date=' + encodeURIComponent(diag.anchorDate || todayIso())).then(function (caps) {
            kCaps = caps;
            S.toast('Kepler проверен');
            viewDiag();
          }).catch(function (e) {
            btn.disabled = false; btn.textContent = 'Что отдаёт Kepler?';
            S.toast(e.message || 'Ошибка проверки Kepler');
          });
        };
      }
      if ($('#k-oper', vEl)) $('#k-oper', vEl).onchange = function (e) { kOper = e.target.value; kDate = ''; viewDiag(); };
      if ($('#k-mixer', vEl)) $('#k-mixer', vEl).onchange = function (e) { kMixer = e.target.value; kDate = ''; viewDiag(); };
      if ($('#k-force-a', vEl)) $('#k-force-a', vEl).onchange = function (e) { kForceTierA = !!e.target.checked; viewDiag(); };
      $$('[data-kbmode]', vEl).forEach(function (b) { b.onclick = function () { kBoardMode = b.dataset.kbmode; viewDiag(); }; });
      if ($('#k-all-shifts', vEl)) $('#k-all-shifts', vEl).onclick = function () { kAllShifts = true; viewDiag(); };
      if ($('#k-flt-reset', vEl)) $('#k-flt-reset', vEl).onclick = function () { kOper = 'all'; kMixer = 'all'; kDate = ''; viewDiag(); };
      $$('[data-kbpick]', vEl).forEach(function (tr) {
        var rowsB = boardRows(ks);
        var pick = function () {
          var r = rowsB[+tr.dataset.kbpick], wasSel = tr.classList.contains('is-sel');
          if (!r) return;
          kOper = 'all'; kMixer = 'all'; kDate = '';
          if (!wasSel) {
            kMixer = kBoardMode === 'mixer' ? r.key : r.mixer;
            if (kBoardMode === 'oper') kOper = r.oper;
            if (kBoardMode === 'shift') { kDate = r.date; kOnlyBadBatches = false; }
          }
          viewDiag();
        };
        tr.onclick = function (e) { if (!(e.target.closest && e.target.closest('a'))) pick(); };
        tr.onkeydown = function (e) { if (e.key === 'Enter' || e.key === ' ') { if (e.target !== tr) return; e.preventDefault(); pick(); } };
      });
      if ($('#k-only-bad', vEl)) $('#k-only-bad', vEl).onclick = function () { kOnlyBadBatches = !kOnlyBadBatches; viewDiag(); };
      $$('[data-kbatch]', vEl).forEach(function (b) {
        b.onclick = function () { kExpandedBatchId = kExpandedBatchId === b.dataset.kbatch ? null : b.dataset.kbatch; viewDiag(); };
      });
      U.bindChartTips(vEl);
    }
  }

  V.setDiagTab = setDiagTab;
  V.viewDiag = viewDiag;
})(window);
