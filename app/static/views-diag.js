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
  var activeRootId = null;    // раскрытая карточка события
  var moreRoots = false;      // «Ещё» под карточками раскрыто
  var activeEventId = null;
  var selectedKey = '';
  var inspectorMode = '';    // '' — выбор по умолчанию, 'cell' — нажатая ячейка, 'closed' — закрыто
  var jumpKey = '';           // клетка, к которой нужно прокрутить матрицу после перерисовки
  var EV_DRAFT = 'tmr.eventDraft';   // черновик прежней формы события: один раз переносим в «Сравнение групп»
  var showBriefModal = false;
  var briefCopied = false;

  var kOper = 'all';
  var kMixer = 'all';
  var kBoardMode = 'shift';   // 'shift' | 'oper' | 'mixer'
  var kDays = 14;             // 7 | 14 | 30 — окно вкладки кормоцеха
  var kDate = '';             // выбранная смена
  var kAllShifts = false;
  var kOnlyBadBatches = true;
  var K_LOG_STEP = 20;        // столько замесов журнал показывает сразу и добавляет по «Показать ещё»
  var kLogShown = K_LOG_STEP;
  var kExpandedBatchId = null;   // раскрытый замес: дата и номер замеса в Kepler
  var kForceTierA = false;
  var kCaps = null;
  var kSyncBusy = false;
  var kSyncMsg = '';
  var kSyncResult = null;

  C.onReset(function () {
    showBriefModal = false;
    briefCopied = false;
    activeRootId = null;
    moreRoots = false;
    activeEventId = null;
    inspectorMode = '';
  });

  // Форма события одна, в «Сравнении групп». Отсюда открываем её с готовыми датой, группой, типом и текстом.
  // Мера по карточке: группы карточки, у карточки одной группы ещё и её день, у карточки про миксер — миксер.
  // Карточка про миксер без групп — мера на все группы.
  function measureOfCard(rc) {
    var groups = (rc.groups || []).map(function (g) { return g.group; });
    var mixer = rc.mixer || '', one = !mixer && groups.length === 1 ? rc.groups[0] : null;
    return {
      date: (one && one.date) || rc.date, groups: groups, mixer: mixer, eventType: 'fix',
      title: rc.title + '. Мера: ' + rc.action.charAt(0).toLowerCase() + rc.action.slice(1)
    };
  }
  // Мера по клетке: в тексте главная причина дня, что сделали — допишет человек.
  function measureOfCell(c) {
    var top = (c.reasons || []).filter(function (r) { return LEVEL_WORD[r.level]; })[0];
    return { date: c.date, group: c.group, mixer: '', eventType: 'fix', title: top ? top.text + '. Мера: ' : '' };
  }
  // Недописанное событие из прежней формы «Диагностики». Ключ удаляем, только когда форма с ним уже открыта.
  function moveOldDraft(d) {
    var title = String(d.title || '').trim(), note = String(d.note || '').trim();
    if (!d.date || !(title || note)) { S.LS.set(EV_DRAFT, null); return; }
    var text = title && note ? title + ' (' + note + ')' : (title || note), tooLong = text.length > 200;
    var moved = function () {
      root.removeEventListener('hashchange', moved);
      if (!/^#\/summary/.test(location.hash)) return;
      // Что не входит в поле, не теряем: исходный черновик остаётся под своим ключом.
      if (tooLong) S.LS.set(EV_DRAFT + '.full', d);
      S.LS.set(EV_DRAFT, null);
      S.toast(tooLong ? 'Черновик длиннее 200 знаков: полный текст — под полем «Что случилось»'
        : 'Недописанное событие из «Диагностики» перенесено сюда');
    };
    root.addEventListener('hashchange', moved);
    V.openCompareEvent({
      date: d.date, group: d.group === '__all' ? '' : d.group, eventType: d.eventType, mixer: d.mixer,
      title: text, note: tooLong ? text : ''
    });
  }

  function setDiagTab(t) {
    diagTab = (t === 'kepler') ? 'kepler' : 'diag';
  }

  var METRIC_HINT = {
    status: 'В клетке — сколько сухого вещества съели на голову за сутки, кг; где «съели меньше», вместо килограммов — на сколько процентов меньше обычного. Цвет — по самой серьёзной причине за день.',
    dmi: 'На сколько процентов съеденное сухое вещество на голову отличается от обычного для группы. Цвет — по причинам про раздачу и потребление.',
    ref: 'Какая доля розданного корма осталась на столе. Цвет — когда остаток вне цели группы; остаток 0 цветом не отмечается.',
    mixer: 'Средняя загрузка бункера за день. Цвет — перегруз и слишком долгий замес; малая загрузка не отмечается.'
  };
  // Причины, которые красят клетку в каждом виде матрицы. В сводном виде цвет даёт cell.status.
  var VIEW_CODES = {
    dmi: ['ATE_LESS', 'MISSED', 'FEWER', 'UNDERFED', 'NORM_CUT', 'LEFTOVERS'],
    ref: ['LEFTOVERS', 'REF_RANGE'],
    mixer: ['OVERLOAD', 'LONG_MIX']
  };
  var LEVEL_WORD = { bad: 'критично', warn: 'проверить' };
  var LEVEL_MARK = { bad: '!!', warn: '!' };   // тот же знак стоит в углу клетки: цвет не единственный признак

  function hasReason(c, code) { return (c.reasons || []).some(function (r) { return r.code === code; }); }
  // Самый серьёзный уровень среди причин с этими кодами: 'bad', 'warn' или ''.
  function levelOf(c, codes) {
    var lv = '';
    (c.reasons || []).forEach(function (r) {
      if (codes.indexOf(r.code) >= 0 && (r.level === 'bad' || (r.level === 'warn' && !lv))) lv = r.level;
    });
    return lv;
  }
  function kgText(x) { return String(Math.round(x)).replace(/\B(?=(\d{3})+$)/g, '\u00A0'); }   // 4 729
  // «Гр 7», «№ 12»: короткое слово и число после него перенос строки не разрывает. Только для показа: ключи и данные прежние.
  function glueNum(name) { return String(name).replace(/(^|\s)(\S{1,4}) (?=\d)/g, '$1$2\u00A0'); }

  // Остаток внесён, а посчитать не из чего: в строке ведомости нет СВ корма или поголовья. [знак в клетке, словами] или null.
  function noDm(c) {
    if (!hasReason(c, 'NO_DM')) return null;
    return c.heads > 0 ? ['СВ\u00A0?', 'нет СВ корма'] : ['гол.\u00A0?', 'нет поголовья'];
  }

  // Состояние клетки словом — для подробностей и для чтения с экрана.
  function stateWord(c) {
    if (!c || c.status === 'empty') return 'нет данных';
    if (LEVEL_WORD[c.status]) return LEVEL_WORD[c.status];
    if (c.status === 'confounder') return 'перевод коров';
    if (c.status === 'unknown') return 'раздача неизвестна';
    if (c.status === 'few') return 'мало истории';
    if (c.status === 'incomplete') {
      if (hasReason(c, 'PART_DAY')) return 'раздача загружена не вся';
      if (noDm(c)) return noDm(c)[1];
      return c.refNone || hasReason(c, 'REF_SKIPPED') ? 'остаток не взвешивали' : 'остаток не внесён';
    }
    return c.status === 'good' ? 'в норме' : 'без оценки';
  }

  // Почему в клетке нет числа: [текст, подпись под ним] или null.
  function gapLabel(c) {
    if (c.feed && c.feed.n === 0) return ['0', 'раздач'];
    if (c.feed && c.feed.unknown) return ['вес ?', ''];
    if (hasReason(c, 'PART_DAY')) return ['не вся', 'раздача'];
    if (noDm(c)) return [noDm(c)[0], ''];
    if (c.hasIntakeNoRef) return [c.refNone ? 'не взв.' : 'ост. ?', ''];
    return null;
  }

  // Цвет и текст клетки. Цвет — только по cell.status и cell.reasons, порогов здесь нет.
  function cellToneAndText(c, metric) {
    if (!c || c.status === 'empty') return { cls: 'is-empty', txt: '—', unit: '', marks: '' };
    var gap = gapLabel(c), zeroRef = c.refPct === 0 || hasReason(c, 'ZERO_REF');
    var lv = metric === 'status' ? (LEVEL_WORD[c.status] ? c.status : '') : levelOf(c, VIEW_CODES[metric]);
    var txt = '—', unit = '', calm = 'is-empty';   // calm — цвет клетки без причин
    if (metric === 'status') {
      calm = c.status === 'good' ? 'is-good' : (c.status === 'confounder' ? 'is-info' : 'is-empty');
      if (c.status === 'confounder') txt = '⇄ ' + (T.isNum(c.prevHeads) ? c.prevHeads + '→' : '') + (T.isNum(c.heads) ? c.heads : '');
      else if (c.feed && c.feed.n === 0) { txt = gap[0]; unit = gap[1]; }
      else if (hasReason(c, 'ATE_LESS') && T.isNum(c.dmiDev)) { txt = T.signed(c.dmiDev, 0) + '%'; unit = 'СВ'; }
      else if (T.isNum(c.dmi)) { txt = T.fix(c.dmi, 1); unit = 'кг СВ'; }
      else if (gap) { txt = gap[0]; unit = gap[1]; }
      else if (T.isNum(c.fillPct)) { txt = T.fmt(c.fillPct, 0) + '%'; unit = 'бункер'; }
      else if (c.status === 'good') txt = 'норма';
    } else if (metric === 'dmi') {
      if (T.isNum(c.dmiDev)) { txt = T.signed(c.dmiDev, 1) + '%'; calm = 'is-good'; }
      else if (c.confounder) { txt = '⇄'; calm = 'is-info'; }
      else if (T.isNum(c.dmi)) { txt = 'мало'; unit = 'истории'; }
      else if (gap) { txt = gap[0]; unit = gap[1]; }
    } else if (metric === 'ref') {
      if (T.isNum(c.refPct)) { txt = T.fix(c.refPct, 1) + '%'; if (!zeroRef) calm = 'is-good'; }
      else if (gap) { txt = gap[0]; unit = gap[1]; }
    } else if (T.isNum(c.fillPct)) {
      txt = T.fmt(c.fillPct, 0) + '%';
      calm = 'is-good';
    }
    // Замеры дня буквами: просев, обход, промывка навоза. Отклонение в замере — по его причине, с «!».
    var marks = [];
    [['sift', 'SIFT', 'П', 'Просев TMR'], ['walk', 'WALK', 'О', 'Обход группы'], ['manure', 'MANURE', 'Н', 'Промывка навоза']].forEach(function (m) {
      if (!c[m[0]]) return;
      var mlv = levelOf(c, [m[1]]);
      marks.push('<i class="dc-mark' + (mlv ? ' is-' + mlv : '') + '" title="' + m[3] + (mlv ? ': есть отклонение' : '') + '">' + m[2] + (mlv ? '!' : '') + '</i>');
    });
    if (c.approx && !(c.feed && c.feed.unknown)) marks.push('<i class="dc-mark is-note" title="Раздача взята по загрузке миксера или исправлена вручную, либо поголовье из Kepler неполное">≈</i>');
    if (zeroRef && metric !== 'ref') marks.push('<i class="dc-mark is-note" title="Остаток 0: съели всё или не взвешивали">ост.\u00A00</i>');
    return { cls: lv ? 'is-' + lv : calm, txt: txt, unit: unit, marks: marks.join('') };
  }

  function renderCellContent(vis) {
    var txt = esc(vis.txt).replace(/(⇄ |→)/g, '$1</span><wbr><span class="nowrap">');
    return '<span><span class="nowrap">' + txt + '</span></span>' + (vis.unit ? '<span class="dc-unit">' + vis.unit + '</span>' : '') + (vis.marks ? '<span class="dc-marks">' + vis.marks + '</span>' : '');
  }

  // Клетка словами: группа, день, состояние и причины.
  function cellLabel(c, key) {
    var cut = key.lastIndexOf('|'), why = c ? (c.reasons || []).map(function (r) { return r.text; }).join('. ') : '';
    return key.slice(0, cut) + ', ' + shortDate(key.slice(cut + 1)) + ': ' + stateWord(c) + (why ? '. ' + why : '');
  }

  function renderInspector(c, diag, st) {
    if (!c) return '<div class="card empty"><b>Выберите ячейку матрицы</b>Нажмите на любой день группы в таблице, чтобы увидеть причины, замеры и ссылки.</div>';
    var f = c.feed, lo = c.refNorm[0], hi = c.refNorm[1];
    var zeroRef = c.refPct === 0 || hasReason(c, 'ZERO_REF'), partDay = hasReason(c, 'PART_DAY');
    var nearEvs = (diag.events || []).filter(function (ev) {
      var df = T.dayNum(c.date) - T.dayNum(ev.date);
      return df >= 0 && df <= 3 && (!ev.groups || !ev.groups.length || ev.groups.indexOf(c.group) >= 0);
    });

    // Причины клетки из расчёта, сначала серьёзные. Текст пишет расчёт; незнакомый код идёт обычной строкой.
    var fixLink = '<a class="link-pill" href="#/intake" data-intake-date="' + esc(c.date) + '">Исправить раздачу в ведомости →</a>';
    var reasons = c.reasons || [];
    var whyHtml = reasons.length ? '<div class="alert-list diag-why">' + reasons.map(function (r) {
      var lv = LEVEL_WORD[r.level] ? r.level : '';
      return '<div class="alert-row ' + lv + '"><span class="alert-txt">' +
        (lv ? '<b aria-hidden="true">' + LEVEL_MARK[lv] + '</b> <span class="sr-only">' + LEVEL_WORD[lv] + ': </span>' : '') + esc(r.text) + '</span>' +
        (r.code === 'UNKNOWN' ? fixLink : '') + '</div>';
    }).join('') + (f && f.unknown && !hasReason(c, 'UNKNOWN') ? '<div class="alert-row">' + fixLink + '</div>' : '') + '</div>'
      : '<div class="insight' + (c.status === 'good' ? ' good' : '') + '"><p>' + (c.status === 'empty' ? 'Записей за этот день нет.' : 'Отклонений за этот день нет.') + '</p></div>';

    // Почему потребление или остаток в процентах не посчитаны.
    var noCalc = f && f.n === 0 ? 'корм не привезли' : (f && f.unknown ? 'раздача неизвестна' : (partDay ? 'раздача загружена не вся'
      : (noDm(c) ? noDm(c)[1] : (c.refNone ? 'остаток не взвешивали' : (c.hasIntakeNoRef ? 'остаток не внесён' : 'нет ведомости')))));
    var dmiNote = T.isNum(c.dmiDev) ? 'к обычному ' + T.signed(c.dmiDev, 1) + '\u00A0%'
      : (T.isNum(c.dmi) ? (c.confounder ? 'перевод коров: с обычным не сравниваем' : 'мало истории') : noCalc);
    var refNote = zeroRef ? '0: съели всё или не взвешивали'
      : (T.isNum(c.refPct) ? (c.refPct < lo ? 'ниже цели' : (c.refPct > hi ? 'выше цели' : 'в цели')) : noCalc);
    var fedKg = c.intake && c.intake.row && T.isNum(c.intake.row.fed) ? c.intake.row.fed : null;
    var feedVal = !f ? (T.isNum(fedKg) ? kgText(fedKg) + '\u00A0кг' : '—')
      : (f.n === 0 ? 'не привезли' : (f.unknown || !T.isNum(f.kg) ? 'неизвестна' : (f.est ? '≈\u00A0' : '') + kgText(f.kg) + '\u00A0кг'));
    var feedNote = !f ? (T.isNum(fedKg) ? 'по ведомости, замесов Kepler нет' : 'нет записей')
      : [f.plan > 0 ? 'норма ' + kgText(f.plan) + '\u00A0кг' : '',
        f.unknown || f.n === 0 ? '' : (f.manual ? 'исправлена вручную в ведомости' : (f.byLoad ? '≈ взята по загрузке миксера: весы ошиблись' : (f.est ? '≈ вес оценён: весы записали не всё' : '')))
      ].filter(Boolean).join(' · ');
    var timesNote = !f ? 'нет замесов Kepler'
      : (f.usualTimes && f.usualTimes.length ? 'обычно ' + f.usualTimes.join(', ')
        : (T.isNum(f.usualN) ? 'обычно ' + f.usualN + ' ' + plural(f.usualN, 'раз', 'раза', 'раз') + ' в день' : 'мало истории'));
    var gm = function (label, value, note) { return '<div class="gm-cell"><span>' + label + '</span><b>' + esc(value) + '</b><small>' + esc(note) + '</small></div>'; };

    return '<div class="card diag-insp">' +
      '<div class="card-head"><div><small class="muted">' + esc(T.ruDate(c.date)) + ' · ' + esc(c.stageLabel) + (T.isNum(c.heads) ? ' · ' + T.fmt(c.heads, 0) + '\u00A0гол.' : '') + '</small>' +
      '<h2><a href="#/group/' + encodeURIComponent(c.group) + '">' + esc(c.group) + '</a></h2></div>' +
      '<div class="actions">' +
      '<span class="tag ' + (LEVEL_WORD[c.status] || c.status === 'good' ? c.status : '') + '">' + stateWord(c) + '</span></div>' +
      '<button type="button" class="x diag-insp-close" aria-label="Закрыть подробности">×</button></div>' +
      '<div class="diag-insp-body">' + whyHtml +
      '<div class="gm-grid">' +
        gm('Потребление СВ', T.isNum(c.dmi) ? T.fix(c.dmi, 1) + '\u00A0кг' : '—', dmiNote) +
        gm('Остаток, цель ' + T.fmt(lo, 1) + '–' + T.fmt(hi, 1) + '\u00A0%', T.isNum(c.refPct) ? T.fix(c.refPct, 1) + '\u00A0%' : '—', refNote) +
        gm('Раздача', feedVal, feedNote) +
        gm('Время раздач', f && f.times.length ? f.times.join(', ') : '—', timesNote) +
      '</div>' +
      '<div class="small diag-insp-obs">' +
        '<div><b>Миксер:</b> ' + esc(c.mixer || 'не указан') + (T.isNum(c.fillPct) ? ' · бункер ' + T.fmt(c.fillPct, 0) + '\u00A0%' : '') + (T.isNum(c.batchKg) ? ' · замес ' + kgText(c.batchKg) + '\u00A0кг' : '') + '</div>' +
        '<div><b>Просев TMR:</b> ' + (c.sift ? ('CV ' + T.fix(c.sift.c.worst, 1) + '\u00A0% · ' + esc(c.sift.c.unif) + ' · ' + esc(c.sift.c.struct === 'В норме' ? 'Структура в норме' : c.sift.c.struct)) : 'нет за этот день') + '</div>' +
        '<div><b>Обход группы:</b> ' + (c.walk ? ((c.walk.c.hasRum ? 'жвачка ' + T.fix(c.walk.c.rumPct, 0) + '\u00A0% · ' : '') + (c.walk.c.hasScore ? 'навоз ' + T.fix(c.walk.c.scoreAvg, 2) + '\u00A0б.' : '')) : 'нет за этот день') + '</div>' +
        '<div><b>Промывка навоза:</b> ' + (c.manure ? ('верх ' + T.fix(c.manure.c.p[0], 1) + '\u00A0%' + (T.isNum(c.manure.m.starch) ? ' · крахмал ' + T.fmt(c.manure.m.starch, 1) + '\u00A0%' : '')) : 'нет за этот день') + '</div>' +
      '</div>' +
      (nearEvs.length ? '<div class="alert-list" style="margin-top:10px;gap:5px">' + nearEvs.map(function (ev) {
        return '<div class="alert-row warn"><span class="alert-txt"><b>' + esc(shortDate(ev.date)) + ' · ' + esc(T.EVENT_TYPE_LABEL[ev.eventType] || ev.eventType) + ':</b> ' + esc(ev.title) + '</span></div>';
      }).join('') + '</div>' : '') +
      '</div><div class="actions diag-insp-actions">' +
        (noDm(c) ? '<a class="btn btn-sm btn-primary" href="#/intake" data-intake-date="' + esc(c.date) + '">Открыть ведомость →</a>'
          : (c.hasIntakeNoRef && !c.refNone ? '<a class="btn btn-sm btn-primary" href="#/intake/refs" data-intake-date="' + esc(c.date) + '">Внести остатки →</a>' : '')) +
        '<a class="btn btn-sm" href="#/group/' + encodeURIComponent(c.group) + '">Карточка группы →</a>' +
        '<button type="button" class="btn btn-sm" data-insp-fix="' + esc(c.group) + '|' + esc(c.date) + '">＋ Записать меру</button>' +
      '</div></div>';
  }

  var SHOW_CARDS = 5;         // столько карточек видно сразу, остальные под «Ещё»

  function plural(n, one, few, many) {
    var m10 = n % 10, m100 = n % 100;
    return m10 === 1 && m100 !== 11 ? one : (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many);
  }
  function groupsWord(n) { return n + ' ' + plural(n, 'группа', 'группы', 'групп'); }
  function ofGroups(n) { return n + ' ' + plural(n, 'группы', 'групп', 'групп'); }   // «у 2 групп»

  // Последний прошедший день окна, где в ведомости есть раздача: сколько в нём строк и сколько с остатком.
  function lastSheetDay(diag) {
    var today = todayIso(), byDate = {}, best = null;
    S.intakes().forEach(function (rec) {
      var r = rec.data || rec;
      if (!r.date || !(r.fed > 0)) return;
      var d = byDate[r.date] || (byDate[r.date] = { date: r.date, rows: 0, refs: 0 });
      d.rows++;
      if (T.isNum(r.ref)) d.refs++;
    });
    (diag.dates || []).forEach(function (d) { if (byDate[d] && d < today) best = byDate[d]; });
    return best;
  }

  // Итог дня: сколько съели и на сколько это отличается от обычного. Нет такого дня — чего не хватает и куда идти.
  function renderDayTotal(diag) {
    var t = diag.total, notes = [], link = '';
    if (t && t.groups) {
      notes.push('В расчёте ' + groupsWord(t.groups) + ' из ' + t.rows + ' с раздачей.' +
        (t.groups < t.rows ? ' Не входят дни перевода коров, неизвестная раздача и группы, где для сравнения мало дней.' : ''));
      if (t.lact && t.lact.groups && T.isNum(t.lact.pct)) {
        notes.push('Дойные и новотельные, ' + groupsWord(t.lact.groups) + ': ' + T.signed(t.lact.pct, 1) + '\u00A0% к обычному, ' +
          T.signed(t.lact.diffKg / 1000, 1) + '\u00A0т СВ.');
      }
    } else if (t) {
      notes.push('Остатки внесены у ' + t.refs + ' из ' + t.rows + ' групп с раздачей. Сравнение появится, когда у группы наберётся 4 дня с остатками.');
    } else {
      var miss = lastSheetDay(diag);
      if (miss) {
        notes.push('За ' + shortDate(miss.date) + ' остатки внесены у ' + miss.refs + ' из ' + miss.rows + ' групп с раздачей, нужно не меньше ' + Math.ceil(miss.rows * 0.8) + '.');
        link = '<a class="btn btn-sm" href="#/intake/refs" data-intake-date="' + esc(miss.date) + '">Внести остатки →</a>';
      } else {
        notes.push('В ведомости за эти дни нет ни одной раздачи.');
        link = '<a class="btn btn-sm" href="#/intake">Открыть ведомость →</a>';
      }
    }
    if (t && t.zeros) notes.push('Остаток 0 у ' + ofGroups(t.zeros) + ': съели всё или не взвешивали.');
    if (t && diag.day && t.date < diag.day) notes.push('Это последний день, где остатки внесены не меньше чем у 80\u00A0% групп.');
    return '<section class="diag-sec"><div class="insight"><h3>' + esc(T.diagTotalText(t)) + '</h3>' +
      '<p class="basis">' + esc(notes.join(' ')) + '</p>' +
      (link ? '<div class="actions rc-act">' + link + '</div>' : '') + '</div>' +
      (diag.dayPartialText ? '<div class="warn-inline"><span>' + esc(diag.dayPartialText) +
        ((S.state.info || {}).pilotReceiver === true ? ' Если кормили, внесите раздачу в ведомость за этот день вручную.' :
          ' Если кормили, откройте ведомость за этот день и нажмите «Подтянуть раздачи из Kepler».') + '</span>' +
        '<a class="btn btn-sm" href="#/intake" data-intake-date="' + esc(diag.dayPartial || diag.day) + '">Ведомость за ' + esc(shortDate(diag.dayPartial || diag.day)) + ' →</a></div>' : '') +
      '</section>';
  }

  // Карточка события: уровень словом, дата или «с 21.12», заголовок, текст и действие. Раскрытая показывает свои группы.
  function renderRootCard(rc, idx, on) {
    var tone = rc.level === 'bad' ? 'bad' : 'warn', groups = rc.groups || [], n = groups.length, listId = 'rc-groups-' + idx;
    return '<div class="card rc-card ' + tone + (n ? ' can-open' : '') + (on ? ' is-on' : '') + '" data-rc="' + esc(rc.id) + '">' +
      '<div class="rc-top"><span class="tag ' + tone + '">' + LEVEL_WORD[tone] + '</span>' +
      '<span class="small muted">' + esc(rc.since ? 'с ' + shortDate(rc.since) : shortDate(rc.date)) + '</span>' +
      '<h3>' + (n ? '<button type="button" class="card-btn" aria-expanded="' + on + '" aria-controls="' + listId + '">' + esc(rc.title) + '</button>' : esc(rc.title)) + '</h3>' +
      (n ? '<span class="small muted" aria-hidden="true">' + groupsWord(n) + ' ' + (on ? '▴' : '▾') + '</span>' : '') + '</div>' +
      '<p class="small">' + esc(rc.text) + '</p>' +
      '<div class="rc-foot"><span><b>Что сделать:</b> ' + esc(rc.action) + '</span>' +
      '<button type="button" class="link-pill" data-rc-fix="' + esc(rc.id) + '">＋ Записать меру</button></div>' +
      (n ? '<div class="alert-list" id="' + listId + '"' + (on ? '' : ' hidden') + '>' + groups.map(function (g) {
        // У группы может быть своя дата: тогда она стоит рядом с названием.
        return '<button type="button" class="alert-row rc-go" data-rc-go="' + esc(g.group + '|' + (g.date || rc.date)) + '"><span class="alert-txt"><b>' + esc(g.group) +
          (g.date && g.date !== rc.date ? ' (' + esc(shortDate(g.date)) + ')' : '') + '</b> — ' + esc(g.text) + '</span><span>К клетке →</span></button>';
      }).join('') + '</div>' : '') +
    '</div>';
  }

  function renderRoots(diag, roots) {
    var card = function (rc, i) { return renderRootCard(rc, i, activeRootId === rc.id); };
    var rest = roots.slice(SHOW_CARDS), day = diag.day || diag.refDay;
    var restOpen = moreRoots || rest.some(function (rc) { return rc.id === activeRootId; });
    // Карточек нет, а красные или жёлтые клетки за этот день есть: «Отклонений нет» писать нельзя.
    var marked = (diag.groups || []).filter(function (g) { var c = diag.cells[g + '|' + day]; return c && LEVEL_WORD[c.status]; }).length;
    var none = !day ? 'Отклонения появятся, когда будут замесы Kepler или остатки в ведомости.'
      : (marked ? 'Крупных событий за ' + shortDate(day) + ' нет. В матрице ниже ' + plural(marked, 'отмечена', 'отмечено', 'отмечено') + ' ' + groupsWord(marked) + '.'
        : 'Отклонений за ' + shortDate(day) + ' нет.');
    return '<section class="diag-sec"><div class="sec-head"><h2>Что случилось</h2></div>' +
      (roots.length ? '<div class="rc-grid">' + roots.slice(0, SHOW_CARDS).map(card).join('') + '</div>' +
        (rest.length ? '<details class="more" id="d-more-roots"' + (restOpen ? ' open' : '') + '><summary>Ещё ' + rest.length + '</summary>' +
          '<div class="rc-grid">' + rest.map(function (rc, i) { return card(rc, SHOW_CARDS + i); }).join('') + '</div></details>' : '')
        : '<p class="muted" style="margin:0">' + esc(none) + '</p>') +
    '</section>';
  }

  function renderFixEffects(diag) {
    if (!diag.fixEffects || !diag.fixEffects.length) return '';
    return '<div class="card" style="border-left:6px solid var(--good)"><div class="card-head"><h2>Контроль эффекта принятых мер (До → После)</h2><small class="muted">3 дня до меры против дня меры и двух следующих</small></div>' +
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

  function renderDiagMain(diag, st) {
    var roots = diag.roots || [];
    var activeRoot = roots.filter(function (r) { return r.id === activeRootId; })[0] || null;
    var activeEv = (diag.events || []).filter(function (e) { return e.id === activeEventId; })[0] || null;

    var highlightSet = {};
    if (activeRoot) activeRoot.cellKeys.forEach(function (k) { highlightSet[k] = true; });
    var lagDatesSet = {};
    // Событие на группы подсвечивает дни только в их строках; без групп оно на всю ферму.
    var evGroups = activeEv && activeEv.groups && activeEv.groups.length ? activeEv.groups : null;
    if (activeEv) {
      var dn = T.dayNum(activeEv.date);
      [0, 1, 2].forEach(function (off) { lagDatesSet[T.isoFromDayNum(dn + off)] = true; });
    }

    var evByDate = {};
    (diag.events || []).forEach(function (ev) {
      if (!evByDate[ev.date]) evByDate[ev.date] = [];
      evByDate[ev.date].push(ev);
    });

    var allDiagGroups = (diag.groups || []).slice();
    if (Array.isArray(diagGroups)) {
      diagGroups = diagGroups.filter(function (g) { return allDiagGroups.indexOf(g) >= 0; });
      if (diagGroups.length === allDiagGroups.length && C.sameSet(diagGroups, allDiagGroups)) diagGroups = null;
    }
    var pickGroups = function () {
      return allDiagGroups.filter(function (g) {
        if (Array.isArray(diagGroups) && diagGroups.indexOf(g) < 0) return false;
        if (onlyBadGroups) {
          return diag.dates.some(function (d) {
            var c = diag.cells[g + '|' + d];
            return c && (c.status === 'bad' || c.status === 'warn' || c.status === 'confounder');
          });
        }
        return true;
      });
    };
    var filtGroups = pickGroups();
    // Переход к клетке из карточки: фильтр, который скрывает её группу, снимаем.
    var jumpGroup = jumpKey.slice(0, Math.max(0, jumpKey.lastIndexOf('|')));
    if (jumpGroup && allDiagGroups.indexOf(jumpGroup) >= 0 && filtGroups.indexOf(jumpGroup) < 0) {
      diagGroups = null;
      onlyBadGroups = false;
      filtGroups = pickGroups();
      S.toast('Фильтр групп снят, чтобы показать «' + jumpGroup + '»');
    }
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
      var lagWho = 'у всех групп';
      if (evGroups) {
        var one = evGroups.length === 1;
        var among = function (list) { return evGroups.some(function (g) { return list.indexOf(g) >= 0; }); };
        lagWho = (one ? 'у группы: ' : 'у групп: ') + evGroups.slice(0, 4).join(', ') + (evGroups.length > 4 ? ' и ещё ' + (evGroups.length - 4) : '');
        if (!among(allDiagGroups)) lagWho += '. В матрице ' + (one ? 'этой группы' : 'этих групп') + ' нет';
        else if (!among(filtGroups)) lagWho += '. Сейчас фильтр скрывает ' + (one ? 'эту группу' : 'все эти группы');
      }
      evInfoHtml = '<div class="warn-inline"><div><b>' + esc(shortDate(activeEv.date) + ' · ' + (T.EVENT_TYPE_LABEL[activeEv.eventType] || activeEv.eventType)) + ':</b> ' + esc(activeEv.title) +
        (activeEv.note ? ' <span class="muted">(' + esc(activeEv.note) + ')</span>' : '') + ' · подсвечены этот день и два следующих ' + esc(lagWho) + '</div>' +
        '<div class="actions">' + (activeEv.id ? '<button type="button" class="btn btn-sm btn-danger" data-ev-del="' + esc(activeEv.id) + '">Удалить</button>' : '') +
        '<button type="button" class="btn btn-sm" id="d-clear-ev">Убрать подсветку</button></div></div>';
    }

    var rootInfoHtml = activeRoot && activeRoot.cellKeys.length ? '<div class="warn-inline"><div>Подсвечены клетки карточки <b>«' + esc(activeRoot.title) + '»</b></div>' +
      '<button type="button" class="btn btn-sm" id="d-clear-root">Убрать подсветку</button></div>' : '';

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
          '<button type="button" class="btn btn-sm" id="d-new-ev">＋ Записать событие</button>' +
        '</div>' +
      '</div>' +
      '<p class="small muted" id="d-metric-hint" style="margin:0 0 8px">' + METRIC_HINT[cellMetric] + '</p>' +
      rootInfoHtml + evInfoHtml +
      (filtGroups.length && dates.length ? (
        // Даты — отдельной полосой над матрицей: строка внутри горизонтальной прокрутки к окну не прилипнет.
        '<div class="diag-dates"><div class="tbl-wrap" id="d-dates"><table class="diag-matrix" style="--diag-dates:' + dates.length + '"><thead><tr><th>Группа</th>' +
        dates.map(function (dIso) {
          return '<th' + (lagDatesSet[dIso] ? ' class="is-lag"' : '') + '>' + esc(shortDate(dIso)) + '</th>';
        }).join('') + '</tr></thead></table></div></div>' +
        '<div class="tbl-wrap"><table class="diag-matrix" id="d-matrix" style="--diag-dates:' + dates.length + '"><tbody>' +
        (dates.some(function (dIso) { return evByDate[dIso]; }) ? '<tr><td class="l"><small class="muted">События</small></td>' + dates.map(function (dIso) {
          return '<td' + (lagDatesSet[dIso] ? ' class="is-lag"' : '') + '>' + (evByDate[dIso] ? '<div class="dm-ev-list">' + evByDate[dIso].map(function (ev) {
            var label = T.EVENT_TYPE_LABEL[ev.eventType] || '';
            return '<button type="button" class="link-pill' + (activeEventId === ev.id ? ' is-on' : '') + '" data-evid="' + esc(ev.id) + '" title="' + esc(label ? label + ': ' + ev.title : ev.title) + '">★ ' + esc(label.split(' ')[0]) + '</button>';
          }).join('') + '</div>' : '') + '</td>';
        }).join('') + '</tr>' : '') +
        filtGroups.map(function (g) {
          var gtLbl = T.GROUP_TYPE_LABEL[T.groupTypeFor(g, st)] || 'Дойные';
          return '<tr><td class="l"><b title="' + esc(g) + '">' + esc(glueNum(g)) + '</b><small class="muted" style="display:block;font-size:11.5px">' + esc(gtLbl) + '</small></td>' +
            dates.map(function (dIso) {
              var key = g + '|' + dIso;
              var cell = diag.cells[key];
              var vis = cellToneAndText(cell, cellMetric);
              var isSel = selectedKey === key && inspectorMode !== 'closed';
              var isMatch = Boolean(highlightSet[key]);
              var isDim = Boolean(activeRoot && !isMatch);
              var isLag = Boolean(lagDatesSet[dIso]) && (!evGroups || evGroups.indexOf(g) >= 0);
              return '<td class="' + (isLag ? 'is-lag' : '') + '">' +
                '<button type="button" class="dc-btn ' + vis.cls + (isSel ? ' is-sel' : '') + (isMatch ? ' is-match' : '') + (isDim ? ' is-dim' : '') +
                  '" data-dcell="' + esc(key) + '" data-tone="' + vis.cls + '" aria-controls="d-inspector" aria-expanded="' + isSel +
                  '" aria-label="' + esc(cellLabel(cell, key) + '. ' + vis.txt + (vis.unit ? ' ' + vis.unit : '')) + '">' +
                  renderCellContent(vis) +
                '</button></td>';
            }).join('') + '</tr>';
        }).join('') + '</tbody></table></div>'
      ) : '<div class="empty"><b>Нет строк для матрицы</b>Уберите фильтр или внесите данные за выбранный период.</div>') +
      (filtGroups.length && dates.length ? '<div class="small muted diag-legend">' +
        '<span><i class="dc-key is-bad">!!</i> критично</span>' +
        '<span><i class="dc-key is-warn">!</i> проверить</span>' +
        '<span><i class="dc-key is-good">\u00A0</i> отклонений нет</span>' +
        '<span><i class="dc-key is-info">⇄</i> перевод коров: день с обычным не сравниваем</span>' +
        '<span><i class="dc-key">—</i> без цвета: записей нет или сравнить не с чем</span>' +
        '<span><b>вес\u00A0?</b> раздача неизвестна</span>' +
        '<span><b>ост.\u00A0?</b> остаток не внесён</span>' +
        '<span><b>не\u00A0взв.</b> остаток не взвешивали</span>' +
        '<span><b>СВ\u00A0?</b> <b>гол.\u00A0?</b> в ведомости нет СВ корма или поголовья</span>' +
        '<span><b>ост.\u00A00</b> съели всё или не взвешивали, цветом не отмечается</span>' +
        '<span><b>0\u00A0раздач</b> корм за день не привезли</span>' +
        '<span><b>не\u00A0вся</b> раздача за день загружена не вся</span>' +
        '<span><b>мало истории</b> для сравнения с обычным не хватает дней</span>' +
        '<span><b>≈</b> раздача взята по загрузке миксера или исправлена вручную, либо поголовье неполное</span>' +
        '<span><b>П О Н</b> в этот день были просев, обход, промывка навоза; с «!» — в замере отклонение</span>' +
        '<span><b>★</b> записанное событие</span>' +
      '</div>' : '') + '</div>';

    return renderDayTotal(diag) + renderRoots(diag, roots) +
      '<div class="grid cols diag-cols"><div>' + matrixCard + '</div><aside id="d-inspector" class="diag-inspector' +
        (anchorInspector ? ' is-anchored' : '') + '"' + (inspectorMode === 'closed' ? ' hidden' : '') + '>' +
        (inspectorMode === 'closed' ? '' : renderInspector(selCell, diag, st)) + '</aside></div>' + renderFixEffects(diag);
  }

  // Полоса дат и матрица прокручиваются вбок вместе, за какую бы ни тянули. Отклик на собственную прокрутку
  // пропускаем: иначе при плавной прокрутке полосы тянут друг друга назад.
  function linkScroll(a, b) {
    var own = [null, null];
    [[a, b, 0, 1], [b, a, 1, 0]].forEach(function (p) {
      p[0].onscroll = function () {
        var x = p[0].scrollLeft, mine = own[p[2]] === x;
        own[p[2]] = null;
        if (!mine && p[1].scrollLeft !== x) { own[p[3]] = x; p[1].scrollLeft = x; }
      };
    });
  }

  function placeDiagInspector(panel, cell) {
    if (!cell || !panel.classList.contains('is-anchored') || root.matchMedia('(min-width: 1060px)').matches) return;
    var row = cell.closest('tr').getBoundingClientRect();
    var cols = panel.parentNode.getBoundingClientRect();
    var datesBar = $('#d-dates', panel.parentNode);
    var pageStyle = root.getComputedStyle(document.documentElement);
    var top = parseFloat(pageStyle.scrollPaddingTop);
    var bottom = root.innerHeight - parseFloat(pageStyle.scrollPaddingBottom);
    var gap = 6;
    var spaceBelow = bottom - row.bottom - gap;
    var table = cell.closest('table');
    // Сверху место кончается у закреплённой полосы с датами.
    var spaceAbove = row.top - Math.max(top, datesBar ? datesBar.getBoundingClientRect().bottom : table.getBoundingClientRect().top) - gap;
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

  function batchKey(b) { return b.date + '|' + b.id; }
  // «на 2 ч 5 мин позже», «на 6 мин раньше» — теми же словами, что причины на первой вкладке.
  function shiftText(min) {
    if (!T.isNum(min)) return '—';
    var m = Math.abs(Math.round(min)), h = Math.floor(m / 60), r = m % 60;
    return m ? 'на ' + (h ? h + '\u00A0ч' : '') + (h && r ? ' ' : '') + (r ? r + '\u00A0мин' : '') + (min > 0 ? ' позже' : ' раньше') : 'вовремя';
  }

  // Сдвиг раздачи: в пределах часа — норма, от часа — «проверить», от двух — «критично». Те же пороги у причин клетки.
  var SHIFT_WARN_MIN = 60, SHIFT_BAD_MIN = 120;
  var SCHED_MAX_MIN = 150;    // шкала графика; столбец длиннее обрезан и помечен стрелкой

  // По дням: самый большой сдвиг 1-й и 2-й раздачи от обычного времени и пропуски 2-й раздачи.
  function renderKeplerSchedSvg(series) {
    if (!series || !series.length) return '<div class="empty">Нет раздач, у которых известно обычное время</div>';
    var svgW = 540, svgH = 236, padL = 46, padR = 14, padT = 28, padB = 36;
    var plotW = svgW - padL - padR, plotH = svgH - padT - padB, lim = SCHED_MAX_MIN;
    var yOf = function (m) { return padT + (lim - Math.max(-lim, Math.min(lim, m))) / (2 * lim) * plotH; };
    var tone = function (m) { var a = Math.abs(m); return a >= SHIFT_BAD_MIN ? 'var(--bad)' : (a >= SHIFT_WARN_MIN ? 'var(--corn)' : 'var(--green)'); };
    var many = series.length > 16, bw = many ? 5 : 8, lblEach = Math.ceil(series.length / 12);
    var y0 = yOf(0), step = series.length > 1 ? (plotW - 28) / (series.length - 1) : plotW;
    var bar = function (left, m) {
      var y1 = yOf(m), h = Math.max(3, Math.abs(y1 - y0)), mid = (left + bw / 2).toFixed(1);
      return '<rect x="' + left.toFixed(1) + '" y="' + Math.min(y0, y1).toFixed(1) + '" width="' + bw + '" height="' + h.toFixed(1) + '" rx="2" fill="' + tone(m) + '"/>' +
        (Math.abs(m) > lim ? '<text x="' + mid + '" y="' + (m > 0 ? padT - 3 : svgH - padB + 10) + '" text-anchor="middle" font-size="9" fill="' + tone(m) + '">' + (m > 0 ? '▲' : '▼') + '</text>' : '');
    };
    var bars = series.map(function (pt, idx) {
      var x = padL + (series.length > 1 ? idx / (series.length - 1) * (plotW - 28) + 14 : plotW / 2);
      var missed = pt.missedT2Groups || [], parts = [];
      if (pt.groupT1) parts.push('1-я раздача: ' + pt.groupT1 + ', ' + shiftText(pt.delayT1));
      if (pt.groupT2) parts.push('2-я раздача: ' + pt.groupT2 + ', ' + shiftText(pt.delayT2));
      if (pt.missedT2) parts.push('пропуск 2-й раздачи: ' + missed.slice(0, 4).join(', ') + (missed.length > 4 ? ' и ещё ' + (missed.length - 4) : ''));
      var tip = shortDate(pt.date) + ' · ' + parts.join(' · ');
      // Нажимать можно по всей полосе дня, а не только по столбику в несколько пикселей.
      var from = Math.max(padL, x - step / 2), to = Math.min(svgW - padR, x + step / 2);
      return '<g class="ch-pt ch-day" tabindex="0" role="img" aria-label="' + esc(tip) + '" data-tip="' + esc(tip) + '">' +
        '<rect class="ch-hit" x="' + from.toFixed(1) + '" y="3" width="' + (to - from).toFixed(1) + '" height="' + (svgH - 6) + '" rx="4" fill="transparent"/>' +
        (pt.groupT1 ? bar(x - bw - 1, pt.delayT1) : '') +
        (pt.groupT2 ? bar(x + 1, pt.delayT2) : '') +
        (pt.missedT2 ? '<text x="' + x.toFixed(1) + '" y="11" text-anchor="middle" font-size="12" font-weight="bold" fill="var(--bad)">✕</text>' : '') +
        ((series.length - 1 - idx) % lblEach === 0 ? '<text x="' + x.toFixed(1) + '" y="' + (svgH - 6) + '" text-anchor="middle" font-size="12" fill="var(--muted)">' + esc(shortDate(pt.date)) + '</text>' : '') + '</g>';
    }).join('');
    var axis = function (m, color) {
      return '<text x="' + (padL - 6) + '" y="' + (yOf(m) + 4).toFixed(1) + '" text-anchor="end" font-size="12" fill="' + color + '">' + (m > 0 ? '+' : (m < 0 ? '−' : '')) + Math.abs(m) + '</text>';
    };
    var limit = function (m) {
      return '<line x1="' + padL + '" y1="' + yOf(m).toFixed(1) + '" x2="' + (svgW - padR) + '" y2="' + yOf(m).toFixed(1) + '" stroke="var(--bad)" stroke-width="1" stroke-dasharray="4 3" opacity="0.6"/>';
    };
    return '<svg viewBox="0 0 ' + svgW + ' ' + svgH + '" style="width:100%;height:auto">' +
      '<rect x="' + padL + '" y="' + yOf(SHIFT_WARN_MIN).toFixed(1) + '" width="' + plotW + '" height="' + (yOf(-SHIFT_WARN_MIN) - yOf(SHIFT_WARN_MIN)).toFixed(1) + '" fill="rgba(34,107,65,0.1)"/>' +
      limit(SHIFT_BAD_MIN) + limit(-SHIFT_BAD_MIN) +
      '<line x1="' + padL + '" y1="' + y0.toFixed(1) + '" x2="' + (svgW - padR) + '" y2="' + y0.toFixed(1) + '" stroke="var(--line)" stroke-width="1.5"/>' +
      axis(SHIFT_BAD_MIN, 'var(--bad)') + axis(SHIFT_WARN_MIN, 'var(--muted)') + axis(0, 'var(--muted)') + axis(-SHIFT_WARN_MIN, 'var(--muted)') + axis(-SHIFT_BAD_MIN, 'var(--bad)') +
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
    var pctCell = function (v) { return '<td>' + (T.isNum(v) ? v + '\u00A0%' : '—') + '</td>'; };
    // Число нарушений: ноль без цвета, остальное — по уровню нарушения, знак тот же, что в журнале.
    var cntCell = function (n, lv) {
      return '<td' + (n ? ' class="' + lv + '"' : '') + '>' + (n ? '<span aria-hidden="true">' + LEVEL_MARK[lv] + ' </span><span class="sr-only">' + LEVEL_WORD[lv] + ': </span>' : '') + (n || 0) + '</td>';
    };
    var cols = [
      { h: fb ? 'Групп' : 'Замесов', t: fb ? 'Строк ведомости: группа за сутки' : 'Число замесов', f: function (r) { return '<td>' + r.n + '</td>'; }, has: true },
      { h: 'Роздано, т', t: 'Раздачи с неизвестным весом не входят: их число стоит рядом', f: function (r) {
        return '<td>' + T.fix(r.kg / 1000, 1) + (r.unknownCount > 0 ? '<small class="muted nowrap" style="display:block">без ' + r.unknownCount + ' ' + plural(r.unknownCount, 'раздачи', 'раздач', 'раздач') + '</small>' : '') + '</td>';
      }, has: true },
      { h: 'Ср. загрузка', t: 'Средняя загрузка бункера по замесам с исправными весами. Малая загрузка нарушением не считается', k: 'avgFill', f: function (r) { return pctCell(r.avgFill); } },
      { h: 'По норме Kepler', t: 'Доля раздач, которые отличаются от нормы Kepler меньше чем на 10 % или не больше чем на 50 кг. Только замесы с исправными весами', k: 'delivOkPct', f: function (r) { return pctCell(r.delivOkPct); } },
      { h: 'Дозировка', t: 'Доля компонентов в допуске. Только замесы с исправными весами', k: 'accPct', f: function (r) { return pctCell(r.accPct); }, has: isTierB ? undefined : false },
      { h: 'Сбои весов', t: 'Замесов, где весы ошиблись: выгрузка не сходится с загрузкой', f: function (r) { return cntCell(r.sensor, 'bad'); }, has: !fb },
      { h: 'Сдвиги от 60\u00A0мин', t: 'Раздач, сдвинутых на час и больше от обычного времени, раньше или позже. «!!» — есть сдвиг на два часа и больше', f: function (r) { return cntCell(r.shiftedCount, r.shiftedBad > 0 ? 'bad' : 'warn'); }, has: !fb },
      { h: 'Пропуски', t: 'Групп за день с пропущенной раздачей: привезли меньше раз, чем обычно, и на голову вышло меньше 75 % обычного', f: function (r) { return cntCell(r.missed, 'bad'); }, has: !fb },
      { h: 'CV просева', t: 'Средний CV по просевам этих смен', k: 'avgCv', f: function (r) {
        return '<td class="' + (T.isNum(r.avgCv) && r.avgCv > st.p.cvLimit ? 'bad' : '') + '">' + (T.isNum(r.avgCv) ? T.fix(r.avgCv, 1) + '\u00A0%' : '—') + '</td>';
      } }
    ].filter(function (c) { return c.has === undefined ? rows.some(function (r) { return T.isNum(r[c.k]); }) : c.has; });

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
      '<small class="muted">' + (kBoardMode === 'oper' ? 'Люди сравниваются внутри одного миксера: у миксеров разные рационы и объём.' : 'Нажмите строку, чтобы увидеть её замесы ниже.') +
        (fb ? '' : ' Загрузка и точность — по замесам с исправными весами, сдвиг — от часа к обычному времени.') + '</small></div>' +
      '<div class="seg" style="flex:0 1 auto">' + modes.map(function (m) {
        return '<button type="button" data-kbmode="' + m[0] + '"' + (kBoardMode === m[0] ? ' class="is-on"' : '') + ' aria-pressed="' + (kBoardMode === m[0] ? 'true' : 'false') + '">' + m[1] + '</button>';
      }).join('') + '</div></div>' +
      (noName.length ? '<div class="warn-inline" style="margin:0 0 10px"><span>Механизатор не указан в сменах: <b>' + noName.length + '</b>. Эти смены не попадут в сравнение людей.</span>' +
        '<a class="btn btn-sm" href="#/shifts/' + esc(firstNoName.slice(0, 7)) + '">Заполнить график</a></div>' : '') +
      (rows.length ? '<div class="tbl-wrap"><table class="kb-tbl"><thead><tr>' + head + '</tr></thead><tbody>' + body + '</tbody></table></div>' +
        (fb ? '<p class="small muted" style="margin:8px 0 0">Сейчас данные только из ведомостей потребления. ' +
          ((S.state.info || {}).pilotReceiver === true ? 'Загрузка замесов из Kepler отключена в пилоте.' :
            'Раздача против нормы Kepler, время раздач и сбои весов появятся после загрузки дней из Kepler.') + '</p>' : '') +
        (ks.kpis.missedNone ? '<p class="small muted" style="margin:8px 0 0">Группы, которым за день не привезли корм ни разу, в таблицу не попадают: у них нет ни замеса, ни смены. Их число — в плитке «Раздач в обычное время».</p>' : '')
        : '<div class="empty">Нет замесов за период</div>') + '</div>';
  }

  // Раздачи одного замеса. «≈» и «неизвестна» — как в подробностях клетки на первой вкладке, время стоит рядом с обычным.
  function renderBatchDeliveries(b) {
    var byLoad = b.weightKind === 'load', badScales = byLoad || b.weightKind === 'unknown';
    return '<div class="tbl-wrap"><table><thead><tr><th class="l">Группа</th><th>Норма Kepler</th><th>Раздали</th><th>К норме</th>' +
      '<th>Время</th><th>Обычное время</th><th>Сдвиг</th></tr></thead><tbody>' +
      b.deliveries.map(function (dl) {
        var kg = dl.unknown || !T.isNum(dl.effKg) ? 'неизвестна' : (dl.approx ? '≈\u00A0' : '') + kgText(dl.effKg) + '\u00A0кг';
        var note = dl.unknown ? 'весы ошиблись' : (dl.approx ? (byLoad ? 'по загрузке миксера' : 'вес оценён: весы записали не всё') : '');
        if (note && badScales && T.isNum(dl.keplerKg)) note += '; на весах ' + kgText(dl.keplerKg) + '\u00A0кг';
        var measured = !badScales && !dl.unknown && !dl.approx && T.isNum(dl.errPct);
        return '<tr><td class="l"><b>' + esc(dl.group) + '</b></td>' +
          '<td>' + (dl.planKg > 0 ? kgText(dl.planKg) + '\u00A0кг' : '—') + '</td>' +
          '<td>' + kg + (note ? '<small class="muted" style="display:block">' + note + '</small>' : '') + '</td>' +
          '<td>' + (measured ? T.signed(dl.errPct, 1) + '\u00A0%' : '—') + '</td>' +
          '<td>' + (dl.time ? (T.isNum(dl.slot) ? (dl.slot + 1) + '-я, ' : '') + esc(dl.time) : '—') + '</td>' +
          '<td>' + esc(dl.usualTime || '—') + '</td>' +
          '<td>' + shiftText(dl.shiftMin) + '</td></tr>';
      }).join('') + '</tbody></table></div>';
  }

  // Журнал замесов: у замеса с нарушением написано, какое именно. Текст и уровень нарушения приходят из расчёта.
  function renderBatchLog(ks, isTierB) {
    var list = kOnlyBadBatches ? ks.batches.filter(function (b) { return b.viol.length; }) : ks.batches;
    var vis = list.slice(0, kLogShown);
    var rows = vis.map(function (b, i) {
      var key = batchKey(b), exp = kExpandedBatchId === key, bodyId = 'kb-body-' + i;
      var lv = b.viol.length && LEVEL_WORD[b.viol[0].level] ? b.viol[0].level : '';   // нарушения идут по серьёзности
      var fillLv = b.viol.filter(function (v) { return v.code === 'FILL'; }).map(function (v) { return v.level; })[0] || '';
      var badScales = b.weightKind === 'load' || b.weightKind === 'unknown';
      return '<div class="kp-batch"><button type="button" class="kp-batch-head" data-kbatch="' + esc(key) + '" aria-expanded="' + exp + '" aria-controls="' + bodyId + '">' +
        '<span><b>' + esc(shortDate(b.date) + (b.t1 ? ', ' + b.t1 : '') + ' · ' + b.groupLabel) + '</b> <small class="muted">(' + esc(b.mixer + ' · ' + b.oper) + ')</small>' +
        '<span class="small muted" style="display:block">Загружено ' + kgText(b.loadKg) + '\u00A0кг, выгружено ' + kgText(b.unlKg) + '\u00A0кг' +
        (T.isNum(b.mixMin) ? ' · замес шёл ' + T.fmt(b.mixMin, 0) + '\u00A0мин' : '') + '</span></span>' +
        '<span class="actions">' +
          (lv ? '<span class="tag ' + lv + '">' + LEVEL_WORD[lv] + '</span>' : '') +
          (b.sharedCount > 1 ? '<span class="tag">Общий на ' + b.sharedCount + ' гр.</span>' : '') +
          (!badScales && T.isNum(b.fillPct) ? '<span class="tag' + (fillLv ? ' ' + fillLv : '') + '">Бункер ' + T.fmt(b.fillPct, 0) + '\u00A0%</span>' : '') +
          '<span class="small muted" aria-hidden="true">' + (exp ? 'Скрыть ▴' : 'Раздачи ▾') + '</span>' +
        '</span></button>' +
        (b.viol.length ? '<div class="alert-list diag-why" style="padding:0 12px 10px;gap:5px">' + b.viol.map(function (v) {
          var vl = LEVEL_WORD[v.level] ? v.level : '';
          return '<div class="alert-row ' + vl + '"><span class="alert-txt">' +
            (vl ? '<b aria-hidden="true">' + LEVEL_MARK[vl] + '</b> <span class="sr-only">' + LEVEL_WORD[vl] + ': </span>' : '') + esc(v.text) + '</span></div>';
        }).join('') + '</div>' : '') +
        (exp ? '<div class="kp-batch-body" id="' + bodyId + '">' +
          (b.deliveries.length ? renderBatchDeliveries(b) : '') +
          (isTierB && b.components.length ? '<div class="tbl-wrap" style="margin-top:8px"><table><thead><tr><th class="l">Компонент</th><th>План, кг</th><th>Факт, кг</th><th>Допуск</th><th>Откл.</th></tr></thead><tbody>' +
            b.components.map(function (c) {
              var cc = Math.abs(c.errPct) > c.tol * 1.75 ? 'bad' : (Math.abs(c.errPct) > c.tol ? 'warn' : 'good');
              return '<tr><td class="l">' + esc(c.name) + '</td><td>' + T.fmt(c.plan, 0) + '</td><td>' + T.fmt(c.fact, 0) + '</td><td>±' + T.fix(c.tol, 1) + '%</td><td class="' + cc + '">' + T.signed(c.errPct, 1) + '%</td></tr>';
            }).join('') + '</tbody></table></div>' : '') +
        '</div>' : '') + '</div>';
    }).join('');

    return '<div class="card" id="k-log"><div class="card-head"><div><h2>Журнал замесов</h2>' +
      '<small class="muted">' + (kOnlyBadBatches ? 'С нарушениями ' + list.length + ' из ' + ks.batches.length : 'Всего ' + ks.batches.length) + '</small></div>' +
      '<button type="button" class="link-pill' + (kOnlyBadBatches ? ' is-on' : '') + '" id="k-only-bad" aria-pressed="' + kOnlyBadBatches + '">Только с нарушениями</button></div>' +
      '<p class="small muted" style="margin:-4px 0 10px"><b>!! критично:</b> весы ошиблись; раздали больше или меньше нормы Kepler на 10\u00A0% и больше чем на 50\u00A0кг; ' +
        'бункер загружен больше 95\u00A0%; раздача на 2 часа и больше раньше или позже обычного времени. ' +
        '<b>! проверить:</b> выгружено 50–80\u00A0% загруженного; бункер больше 85\u00A0%; раздача сдвинута на час и больше; компонент вне допуска. ' +
        'Малая загрузка бункера нарушением не считается.</p>' +
      (vis.length ? '<div style="display:grid;gap:8px">' + rows + '</div>' +
        '<div class="actions" style="margin-top:10px">' +
          (list.length > vis.length ? '<button type="button" class="btn btn-sm" id="k-more-batches">Показать ещё</button>' : '') +
          '<span class="small muted" id="k-log-count">Показано ' + vis.length + ' из ' + list.length + '</span></div>'
        : '<div class="empty">' + (kOnlyBadBatches && ks.batches.length ? 'Замесов с нарушениями по выбранным фильтрам нет' : 'Замесов за период нет') + '</div>') + '</div>';
  }

  function renderKeplerMain(ks, st) {
    var info = S.state.info || {}, pilot = info.pilotReceiver === true;
    var kReady = !pilot && Boolean(info.kepler);
    var isTierB = ks.activeTier === 'B';
    var pct = function (v) { return T.isNum(v) ? v + '\u00A0%' : '—'; };

    var opers = ks.boardOper.map(function (r) { return r.key; });
    var mixers = ks.boardMixer.map(function (r) { return r.key; });
    var result = kSyncResult;
    var canRetry = kReady && !kSyncBusy && result && !result.stopped &&
      S.intakeBaseMatches(result.base) && result.missing.length;
    var resultHtml = result ? '<div class="small" role="status" style="margin-bottom:8px">' +
      '<p>Сохранено дней: ' + result.saved + '.</p>' +
      (result.stopped ? '<p class="t-bad">' + esc(result.stopped) + '</p>' : '') +
      (result.errors.length ? '<ul>' + result.errors.map(function (entry) {
        return '<li>' + esc(T.ruDate(entry.date)) + ' — ' + esc(entry.error) + '</li>';
      }).join('') + '</ul>' : '') +
      (canRetry ? '<button type="button" class="btn btn-sm" id="k-sync-retry">Повторить пропущенные даты (' + result.missing.length + ')</button>' : '') +
      '</div>' : '';
    var incomplete = ks.incompleteDates || [];

    var syncCard = '<div class="card"><div class="card-head"><div><h2>Данные кормоцеха из Kepler</h2>' +
      '<small class="muted">Загружено дней: ' + ks.coveredDays.length + ' из ' + ks.dates.length + ' · замесов: ' + ks.totalBatchesAll + ' (на две группы и больше: ' + ks.sharedCount + ')' +
      (ks.fallbackFromIntake ? ' · сейчас показаны данные из ведомостей потребления' : '') + '</small></div>' +
      '<div class="actions">' +
        (kReady ? (
          '<button type="button" class="btn btn-sm" id="k-check-caps">Что отдаёт Kepler?</button>' +
          '<button type="button" class="btn btn-sm btn-primary" id="k-sync-btn"' + (kSyncBusy ? ' disabled' : '') + '>' +
            (kSyncBusy ? (esc(kSyncMsg) || 'Загружаю…') : (ks.missingDates.length ?
              'Догрузить недостающие (' + ks.missingDates.length + ' дн.)' : 'Обновить последние дни')) +
          '</button>'
        ) : pilot ? '<span class="small muted">Загрузка из Kepler отключена в пилоте.</span>' :
          '<a class="btn btn-sm" href="#/settings/integrations">Настроить ключ Kepler →</a>') +
      '</div></div>' + resultHtml +
      (incomplete.length ? '<p class="small t-warn">Исключены из итогов неполные сводки за ' + esc(incomplete.map(T.ruDate).join(', ')) + '.</p>' : '') +
      (kCaps ? '<div class="small muted" style="margin-bottom:8px">Kepler на ' + esc(T.ruDate(kCaps.date)) + ': состав замеса по компонентам — ' + (kCaps.hasPlannedComponents ? 'есть' : 'нет (считаем по норме Kepler и весу замеса)') + ' · механизатор — ' + (kCaps.hasOperator ? 'есть' : 'нет (берём из просевов)') + '.</div>' : '') +
      '<div class="actions" style="justify-content:space-between;flex-wrap:wrap">' +
        '<div class="actions">' +
          '<select id="k-oper" aria-label="Механизатор" style="width:auto"><option value="all">Все механизаторы (' + opers.length + ')</option>' + opers.map(function (op) {
            return '<option value="' + esc(op) + '"' + (kOper === op ? ' selected' : '') + '>' + esc(op === '—' ? 'Не указан' : op) + '</option>';
          }).join('') + '</select>' +
          '<select id="k-mixer" aria-label="Миксер" style="width:auto"><option value="all">Все миксеры (' + mixers.length + ')</option>' + mixers.map(function (mx) {
            return '<option value="' + esc(mx) + '"' + (kMixer === mx ? ' selected' : '') + '>' + esc(mx) + '</option>';
          }).join('') + '</select>' +
          (kDate || kOper !== 'all' || kMixer !== 'all' ? '<button type="button" class="link-pill" id="k-flt-reset">' + (kDate ? 'Смена ' + esc(shortDate(kDate)) + ' · ' : '') + 'сбросить фильтр ✕</button>' : '') +
        '</div>' +
        (ks.detectedTier === 'B' ? '<label class="mark' + (kForceTierA ? ' is-on' : '') + '"><input type="checkbox" id="k-force-a"' + (kForceTierA ? ' checked' : '') + '> Простой вид, без компонентов</label>'
          : '<span class="tag" style="white-space:normal">Состава замеса по компонентам нет: сравниваем раздачу с нормой Kepler</span>') +
      '</div></div>';

    var k = ks.kpis;
    var kpiTile = function (label, value, note) { return '<div class="kpi"><span>' + label + '</span><b>' + value + '</b><small>' + note + '</small></div>'; };
    var kpis = '<div class="kpis" style="margin-bottom:14px">' +
      (isTierB ? kpiTile('Дозировка компонентов', pct(k.compOkPct), 'в допуске: концентраты ±2\u00A0%, грубые ±3,5\u00A0%')
        : kpiTile('Раздач по норме Kepler', pct(k.delivOkPct), (T.isNum(k.delivAbsAvg) ? 'в среднем отличие ' + T.fix(k.delivAbsAvg, 1) + '\u00A0% · ' : '') +
          'критично: от 10\u00A0% и больше чем на 50\u00A0кг')) +
      kpiTile('Раздач в обычное время', pct(k.schedOkPct), 'сдвиг меньше часа' + (k.maxDelay ? ' · самый большой: ' + shiftText(k.maxDelay) : '') +
        ' · пропусков: ' + k.missedCount + (k.missedNone ? ', из них ' + k.missedNone + ' — не привезли ни разу' : '')) +
      kpiTile('Средняя загрузка бункера', pct(k.avgFill), 'замесов выше 85\u00A0%: ' + k.fillOver + ' · малая загрузка нарушением не считается') +
      (k.batchCount ? kpiTile('Сбои весов', String(k.sensorIssues), 'из ' + k.batchCount + ' ' + plural(k.batchCount, 'замеса', 'замесов', 'замесов') +
        ' · проверить: ' + k.checkCount + ' — выгружено 50–80\u00A0% загруженного') : kpiTile('Сбои весов', '—', 'замесов Kepler нет')) +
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
      leftCard = '<div class="card"><h2>Норма Kepler и факт раздачи</h2><p class="small muted" style="margin:-4px 0 10px">Сколько корма положено группе по норме Kepler и сколько роздано за период. ' +
        '<b>!! критично</b> — отличие от 10\u00A0%. Замесы, где весы ошиблись, в норму и раздачу не входят.</p>' +
        (ks.groupPlanStats.length ? ks.groupPlanStats.map(function (gp) {
          var bad = gp.plan > 0 && Math.abs(gp.diff) * 10 >= gp.plan;   // по килограммам: errPct уже округлён, 9,96 % стало бы 10 %
          return '<div class="live-row"><div><b>' + esc(gp.group) + '</b><div class="small muted">' +
            (gp.plan > 0 ? 'Норма ' + kgText(gp.plan) + ' → роздано ' + kgText(gp.fact) + '\u00A0кг' : 'Измеренных замесов нет') + '</div>' +
            (gp.unmeasured ? '<div class="small t-warn">Не измерено: ' + gp.unmeasured + ' ' + plural(gp.unmeasured, 'замес', 'замеса', 'замесов') + ', весы ошиблись</div>' : '') + '</div>' +
            (gp.plan > 0 ? '<b' + (bad ? ' class="t-bad"' : '') + '>' + (bad ? '<span aria-hidden="true">!! </span><span class="sr-only">критично: </span>' : '') + T.signed(gp.errPct, 1) + '\u00A0%</b>' : '<b class="muted">—</b>') + '</div>';
        }).join('') : '<div class="empty"><b>Нет данных о нормах Kepler</b>' +
          (pilot ? 'В пилоте для учёта раздачи доступна суточная ведомость.' :
            'Когда дни из Kepler загрузятся, здесь появится сравнение раздачи с нормой по группам.') + '</div>') + '</div>';
    }

    var rightCard = '<div class="card"><h2>Время раздач против обычного</h2><p class="small muted" style="margin:-4px 0 8px">По дням — самый большой сдвиг 1-й (левый столбец) и 2-й раздачи, в минутах: ' +
      'вверх — позже обычного времени, вниз — раньше. Зелёная полоса — меньше часа, это норма. От часа — проверить, от двух часов (пунктир) — критично. ' +
      '✕ — пропуск 2-й раздачи. ▲ ▼ — сдвиг больше ' + T.fmt(SCHED_MAX_MIN / 60, 1) + '\u00A0ч, столбец не поместился. ' +
      'Обычное время — из расписания группы в настройках или по прошлым дням.</p>' +
      renderKeplerSchedSvg(ks.schedSeries) + '</div>';

    var boardCard = renderShiftBoard(ks, st, isTierB);

    return syncCard + kpis + '<div class="grid cols-2">' + leftCard + rightCard + '</div>' + boardCard + renderBatchLog(ks, isTierB);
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
    if (kSyncBusy || !datesQueue.length) return;
    var base = S.intakeBase();
    if (!S.intakeBaseMatches(base)) {
      S.toast('Обновите данные о базе перед загрузкой Kepler.');
      return;
    }
    var redraw = function () { if ($('#diag-brief-btn')) viewDiag(); };
    var result = { base: base, saved: 0, missing: [], errors: [], stopped: '' };
    var conflictMsg = 'Во время загрузки изменилась база или настройки Kepler. Обновите данные и запустите загрузку заново.';
    kSyncBusy = true;
    kSyncResult = result;
    function remember(dates, message) {
      dates.forEach(function (date) {
        if (result.missing.indexOf(date) < 0) result.missing.push(date);
        if (message && !result.errors.some(function (error) { return error.date === date; })) {
          result.errors.push({ date: date, error: message });
        }
      });
    }
    function next(dates, context) {
      if (!S.intakeBaseMatches(base)) {
        result.stopped = conflictMsg;
        remember(dates, 'Загрузка остановлена');
        return Promise.resolve();
      }
      kSyncMsg = 'Загружаю (' + dates.length + ' дн.)…';
      redraw();
      var body = { dates: dates, author: S.state.user || '', expectedDbId: base.dbId, expectedEpoch: base.epoch, expectedRev: S.state.rev };
      if (context) body.context = context;
      return S.api('/api/kepler/sync-range', body).then(function (res) {
        if (!res || typeof res !== 'object') {
          result.stopped = 'Сервер не подтвердил ход загрузки Kepler.';
          return;
        }
        result.saved += Array.isArray(res.saved) ? res.saved.length : 0;
        (Array.isArray(res.errors) ? res.errors : []).forEach(function (error) {
          result.errors.push(error);
          remember([error.date]);
        });
        remember(Array.isArray(res.missingDates) ? res.missingDates : [], 'Сводка за день не получена');
        if (res.conflict || !S.intakeBaseMatches(base)) {
          result.stopped = conflictMsg;
          return;
        }
        var rem = res.remainingDates;
        if (!Array.isArray(rem) || rem.length >= dates.length || rem.some(function (d) { return dates.indexOf(d) < 0; })) {
          result.stopped = 'Сервер не подтвердил ход загрузки Kepler.';
          return;
        }
        if (rem.length) {
          if (!res.context || res.context.dbId !== base.dbId || String(res.context.epoch) !== base.epoch) {
            result.stopped = 'Сервер не подтвердил контекст следующей порции Kepler.';
            remember(rem, 'Загрузка остановлена');
            return;
          }
          return next(rem, res.context);
        }
      }, function (err) {
        result.stopped = err.status === 409 ? conflictMsg : (err.message || 'Сервер не подтвердил результат загрузки Kepler.');
        remember(dates, 'Результат загрузки не подтверждён');
      });
    }
    return next(datesQueue).then(function () { return S.sync(); }).then(function () {
      kSyncBusy = false;
      kSyncMsg = '';
      S.toast(result.stopped || (result.missing.length ? 'Kepler: сохранено ' + result.saved + ', пропущено ' + result.missing.length : 'Данные из Kepler загружены'));
      redraw();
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
    U.copyText(text).then(function (ok) { if (ok) done(); else failed(); });
  }

  // Перерисовка заменяет весь экран: запоминаем, на чём стоял фокус, и возвращаем его на такую же кнопку или поле.
  var FOCUS_ATTRS = ['data-ddays', 'data-dtab', 'data-rc-fix', 'data-rc-go', 'data-evid', 'data-ev-del', 'data-dcell', 'data-dmetric',
    'data-insp-fix', 'data-intake-date', 'data-kbmode', 'data-kbpick', 'data-kbatch'];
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
    var oldMatrix = $('#d-matrix', vEl);
    var matrixLeft = oldMatrix ? oldMatrix.parentNode.scrollLeft : 0;
    var today = todayIso();
    var diag = S.diagnose(diagDays, today);
    // Без фильтров за тот же период расчёт «Кормоцеха» уже лежит в диагностике. Свой вызов получает те же today и события,
    // иначе обычное время и пропуски разойдутся с первой вкладкой.
    var ks = null;
    if (diagTab === 'kepler') {
      ks = kDays === diagDays && kOper === 'all' && kMixer === 'all' && !kDate && !kForceTierA ? diag.keplerStat
        : T.analyzeKeplerPeriod(S.keplerDays(), S.sessions(), S.intakes(), st, {
          days: kDays, endDate: diag.anchorDate, oper: kOper, mixer: kMixer, date: kDate, forceTierA: kForceTierA, shifts: S.shifts(),
          today: today, events: S.events().filter(function (r) { return r.data && r.data.date && r.data.title; })
        });
    }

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

    // После перерисовки экрана: сам переход меняет адрес, а маршрутизатор ещё дорисовывает «Диагностику».
    var oldDraft = S.LS.get(EV_DRAFT, null);
    if (oldDraft) setTimeout(function () { if (/^#\/diag/.test(location.hash) && S.LS.get(EV_DRAFT, null)) moveOldDraft(oldDraft); }, 0);

    vEl.innerHTML = '<div class="fade-in">' + headHtml +
      (diagTab === 'diag' ? renderDiagMain(diag, st) : renderKeplerMain(ks, st)) +
      renderBriefingModal(diag) + '</div>';
    restoreFocus(vEl, focusSel);

    $$('[data-ddays]', vEl).forEach(function (b) {
      b.onclick = function () {
        if (diagTab === 'kepler') { kDays = +b.dataset.ddays; kDate = ''; kAllShifts = false; kLogShown = K_LOG_STEP; }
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
      var matrix = $('#d-matrix', vEl), datesBar = $('#d-dates', vEl);
      var panel = $('#d-inspector', vEl);
      var matrixCells = $$('[data-dcell]', vEl);
      var metricButtons = $$('[data-dmetric]', vEl);
      if (matrix) {
        var wrap = matrix.parentNode;
        linkScroll(wrap, datesBar);
        wrap.scrollLeft = datesBar.scrollLeft = matrixLeft;
      }
      var jumpCell = jumpKey ? matrixCells.filter(function (b) { return b.dataset.dcell === jumpKey; })[0] : null;
      jumpKey = '';
      // Сразу, без плавной прокрутки: подробности на узком экране встают по месту строки в окне.
      if (jumpCell) {
        jumpCell.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        // Вбок — в середину видимой части матрицы: слева её закрывает закреплённый столбец с группами.
        var cellBox = jumpCell.getBoundingClientRect(), wrapBox = matrix.parentNode.getBoundingClientRect();
        var groupsEdge = jumpCell.closest('tr').firstElementChild.getBoundingClientRect().right;
        matrix.parentNode.scrollLeft += cellBox.left - (groupsEdge + (wrapBox.right - groupsEdge - cellBox.width) / 2);
        datesBar.scrollLeft = matrix.parentNode.scrollLeft;
      }
      placeDiagInspector(panel, $('.dc-btn.is-sel', vEl));
      if (jumpCell) jumpCell.focus({ preventScroll: true });
      $$('[data-rc].can-open', vEl).forEach(function (card) {
        card.onclick = function (e) {
          if (e.target.closest('[data-rc-fix], [data-rc-go]')) return;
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
      });
      if ($('#d-more-roots', vEl)) $('#d-more-roots', vEl).ontoggle = function () { moreRoots = this.open; };
      // Группа карточки ведёт к своей клетке: матрица прокручивается к ней, открываются подробности.
      $$('[data-rc-go]', vEl).forEach(function (b) {
        b.onclick = function () {
          var key = b.dataset.rcGo, date = key.slice(key.lastIndexOf('|') + 1);
          if (diag.dates.indexOf(date) < 0 && diagDays === 7) diagDays = 14;
          selectedKey = jumpKey = key;
          inspectorMode = 'cell';
          viewDiag();
        };
      });
      $$('[data-rc-fix]', vEl).forEach(function (b) {
        b.onclick = function () {
          var rc = diag.roots.filter(function (x) { return x.id === b.dataset.rcFix; })[0];
          if (rc) V.openCompareEvent(measureOfCard(rc));
        };
      });
      panel.onclick = function (e) {
        if (e.target.closest('.diag-insp-close')) {
          var cell = $('.dc-btn.is-sel', matrix);
          if (cell) selectDiagCell(cell, true);
          return;
        }
        var action = e.target.closest('[data-insp-fix]');
        if (action && diag.cells[action.dataset.inspFix]) V.openCompareEvent(measureOfCell(diag.cells[action.dataset.inspFix]));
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
            cell.setAttribute('aria-label', cellLabel(diag.cells[cell.dataset.dcell], cell.dataset.dcell) + '. ' + vis.txt + (vis.unit ? ' ' + vis.unit : ''));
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
      if ($('#d-new-ev', vEl)) $('#d-new-ev', vEl).onclick = function () {
        V.openCompareEvent({ date: diag.anchorDate || todayIso(), group: '', mixer: '', eventType: T.EVENT_TYPES[0][0], title: '' });
      };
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
      if ($('#k-sync-retry', vEl)) $('#k-sync-retry', vEl).onclick = function () {
        if (kSyncResult && S.intakeBaseMatches(kSyncResult.base)) runSyncBatch(kSyncResult.missing.slice());
      };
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
      if ($('#k-oper', vEl)) $('#k-oper', vEl).onchange = function (e) { kOper = e.target.value; kDate = ''; kLogShown = K_LOG_STEP; viewDiag(); };
      if ($('#k-mixer', vEl)) $('#k-mixer', vEl).onchange = function (e) { kMixer = e.target.value; kDate = ''; kLogShown = K_LOG_STEP; viewDiag(); };
      if ($('#k-force-a', vEl)) $('#k-force-a', vEl).onchange = function (e) { kForceTierA = !!e.target.checked; viewDiag(); };
      $$('[data-kbmode]', vEl).forEach(function (b) { b.onclick = function () { kBoardMode = b.dataset.kbmode; viewDiag(); }; });
      if ($('#k-all-shifts', vEl)) $('#k-all-shifts', vEl).onclick = function () { kAllShifts = true; viewDiag(); };
      if ($('#k-flt-reset', vEl)) $('#k-flt-reset', vEl).onclick = function () { kOper = 'all'; kMixer = 'all'; kDate = ''; kLogShown = K_LOG_STEP; viewDiag(); };
      $$('[data-kbpick]', vEl).forEach(function (tr) {
        var rowsB = boardRows(ks);
        var pick = function () {
          var r = rowsB[+tr.dataset.kbpick], wasSel = tr.classList.contains('is-sel');
          if (!r) return;
          kOper = 'all'; kMixer = 'all'; kDate = '';
          kLogShown = K_LOG_STEP;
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
      // Фильтр, смена, миксер и период начинают журнал сначала; «Показать ещё» и раскрытие замеса — нет.
      if ($('#k-only-bad', vEl)) $('#k-only-bad', vEl).onclick = function () { kOnlyBadBatches = !kOnlyBadBatches; kLogShown = K_LOG_STEP; viewDiag(); };
      if ($('#k-more-batches', vEl)) {
        $('#k-more-batches', vEl).onclick = function () {
          var was = kLogShown;
          kLogShown += K_LOG_STEP;
          viewDiag();
          // Показаны все — кнопки больше нет: фокус встаёт на первый из добавленных замесов.
          var added = $$('[data-kbatch]', vEl)[was];
          if (!$('#k-more-batches', vEl) && added) added.focus({ preventScroll: true });
        };
      }
      $$('[data-kbatch]', vEl).forEach(function (b) {
        b.onclick = function () { kExpandedBatchId = kExpandedBatchId === b.dataset.kbatch ? null : b.dataset.kbatch; viewDiag(); };
      });
      U.bindChartTips(vEl);
      // Подсказка дня встаёт над графиком. Когда график у самой шапки, не даём ей уйти за верх экрана.
      $$('.ch-day', vEl).forEach(function (el) {
        var keep = function () {
          var tip = document.getElementById('chart-tip');
          if (tip && !tip.hidden) tip.style.top = Math.max(parseFloat(tip.style.top), tip.offsetHeight + 4) + 'px';
        };
        el.addEventListener('click', keep);
        el.addEventListener('keydown', keep);
      });
    }
  }

  V.setDiagTab = setDiagTab;
  V.viewDiag = viewDiag;
})(window);
