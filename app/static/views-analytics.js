/* Экраны аналитики: единый журнал, картина по группе (тренды) и сводка за период. */
(function (root) {
  'use strict';
  var T = root.TMR, Ch = root.Charts, S = root.Store, U = root.UI, V = root.Views, C = V._;
  var $ = U.$, $$ = U.$$, esc = U.esc, show = U.show, pad2 = U.pad2;
  var todayIso = U.todayIso, shortDate = U.shortDate, nbsp = U.nbsp, cls = U.cls, tag = U.tag;
  var cvClass = U.cvClass, options = U.options, sessionItem = U.sessionItem;

  var hist = { tab: 'session', group: '', kind: '', verdict: '' }, histLimit = 50;
  var trendGroup = '';
  var period = { from: '', to: '', preset: 'all' };
  var sumMode = 'group';

  function fmtRange(vals, d, unit) {
    var nums = vals.filter(T.isNum);
    if (!nums.length) return '';
    var lo = Math.min.apply(null, nums), hi = Math.max.apply(null, nums);
    if (Math.abs(hi - lo) < (d >= 2 ? 0.005 : 0.05)) return '';
    return T.fmt(lo, d) + '–' + T.fmt(hi, d) + (unit ? ' ' + unit : '');
  }

  function dateSpan(dates) {
    var ds = dates.filter(Boolean).sort();
    if (!ds.length) return '';
    var d0 = ds[0], d1 = ds[ds.length - 1];
    return d0 === d1 ? T.ruDate(d0) : ('с ' + T.ruDate(d0) + ' по ' + T.ruDate(d1));
  }

  function normBandTxt(lo, hi, d) {
    if (T.isNum(lo) && T.isNum(hi)) return T.fmt(lo, d) + '–' + T.fmt(hi, d);
    if (T.isNum(lo)) return '≥ ' + T.fmt(lo, d);
    if (T.isNum(hi)) return '≤ ' + T.fmt(hi, d);
    return '—';
  }

  function setHistoryTab(t) {
    if (/^(session|dm|intake|walk|manure)$/.test(t)) hist.tab = t;
  }

  function viewHistory() {
    var st = S.settings(), vEl = C.getView(), flt = C.filters;
    var tab = hist.tab || 'session';
    var tabs = [
      ['session', 'Просевы', '#/new', '＋ Новый просев'],
      ['dm', 'СВ кормов', '#/dm', '＋ Замер СВ'],
      ['intake', 'Потребление', '#/intake', '＋ Потребление'],
      ['walk', 'Обход', '#/walk', '＋ Обход группы'],
      ['manure', 'Навоз', '#/manure', '＋ Промывка']
    ];
    var curTab = tabs.filter(function (t) { return t[0] === tab; })[0] || tabs[0];
    var tabBar = '<div class="seg" id="h-tabs" style="margin-bottom:14px">' + tabs.map(function (t) {
      var on = t[0] === tab;
      return '<button type="button" data-htab="' + t[0] + '"' + (on ? ' class="is-on"' : '') + ' aria-pressed="' + (on ? 'true' : 'false') + '">' + t[1] + '</button>';
    }).join('') + '</div>';

    var countText = '', bodyHtml = '';
    if (tab === 'session') {
      var all = S.sessions();
      var groups = [];
      all.forEach(function (r) { if (r.data.group && groups.indexOf(r.data.group) < 0) groups.push(r.data.group); });
      var rows = all.filter(function (r) {
        if (hist.group && r.data.group !== hist.group) return false;
        if (hist.kind && r.data.kind !== hist.kind) return false;
        if (hist.verdict) {
          var c = T.sessionCalc(r.data, st);
          if (hist.verdict === 'bad' ? !(cls(c.struct) === 'bad' || cls(c.unif) === 'bad' || cls(c.sort) === 'bad')
            : !(c.n && cls(c.struct) === 'good' && cls(c.unif) !== 'bad' && cls(c.sort) !== 'bad')) return false;
        }
        return true;
      });
      var shown = rows.slice(0, histLimit);
      countText = 'Показано ' + shown.length + ' из ' + rows.length + ' (всего ' + all.length + ' просевов)';
      bodyHtml = '<div class="card"><div class="fields fields-3"><label class="field"><span>Группа</span><select id="h-group">' + options(groups, hist.group, 'все группы') + '</select></label>' +
        '<label class="field"><span>Что сеяли</span><select id="h-kind">' + options(T.KINDS, hist.kind, 'всё') + '</select></label>' +
        '<label class="field"><span>Показать</span><select id="h-verdict"><option value="">все</option><option value="bad"' + (hist.verdict === 'bad' ? ' selected' : '') + '>только с замечаниями</option><option value="good"' + (hist.verdict === 'good' ? ' selected' : '') + '>только без замечаний</option></select></label></div></div>' +
        (shown.length ? shown.map(function (r) { return sessionItem(r, st); }).join('') +
          (rows.length > shown.length ? '<button class="btn btn-block" type="button" id="h-more">Показать ещё (+50, осталось ' + (rows.length - shown.length) + ')</button>' : '')
          : '<div class="empty card"><b>' + (all.length ? 'Ничего не найдено' : 'Замесов пока нет') + '</b>' + (all.length ? 'Измените отбор.' : 'Первый просев появится здесь.') + '</div>');
    } else if (tab === 'dm') {
      var dmRecs = S.dms(), feedsSeen = st.feeds.map(function (f) { return f.name; });
      dmRecs.forEach(function (r) { if (r.data.feed && feedsSeen.indexOf(r.data.feed) < 0) feedsSeen.push(r.data.feed); });
      if (flt.dm && feedsSeen.indexOf(flt.dm) < 0) flt.dm = '';
      var dmFilt = flt.dm ? dmRecs.filter(function (r) { return r.data.feed === flt.dm; }) : dmRecs;
      var dmShown = dmFilt.slice(0, histLimit);
      countText = 'Замеров СВ: ' + dmShown.length + ' из ' + dmFilt.length;
      var dmAdjThr = (st.dm && T.isNum(st.dm.adjThr)) ? st.dm.adjThr : 2;
      bodyHtml = '<div class="card"><div class="card-head"><h2>Замеры СВ</h2><select id="h-dmfeed" aria-label="Фильтр по корму">' + options(feedsSeen, flt.dm, 'все корма') + '</select></div>' +
        (dmShown.length ? '<div class="tbl-wrap"><table><thead><tr>' +
          '<th title="Дата замера сухого вещества">Дата</th>' +
          '<th class="l" title="Корм / траншея или группа TMR и вид хранения">Корм / группа</th>' +
          '<th title="Фактическое сухое вещество и влажность (100 − СВ)">СВ, %</th>' +
          '<th title="Целевое СВ в рационе Kepler и поправка навески">В рационе</th>' +
          '<th title="Отклонение фактического СВ от рациона (порог корректировки ±' + T.fmt(dmAdjThr, 1) + ' п.п.)">Откл., п.п.</th>' +
          '<th class="l" title="Статус корректировки влажности в рационе Kepler">В Kepler</th>' +
          '<th class="l" title="Оценка СВ по нормам Penn State Extension / NASEM">Норма Penn State</th>' +
          '<th></th></tr></thead><tbody>' +
          dmShown.map(function (r) {
            var d = r.data, cfg = S.findFeed(d.feed), c = T.dmCalc(d, st, cfg);
            var methodTxt = c.method === 'direct' ? 'готовый %' : ('сушка' + (c.reps.length > 1 ? ' (' + c.reps.length + ' повт.)' : ''));
            var dateTitle = 'Замер СВ от ' + T.ruDate(d.date) + ' · ' + methodTxt +
              (c.tags.length ? ' · ' + c.tags.join(', ') : '') +
              (d.comment ? ' · Комментарий: ' + d.comment : '');
            var stName = (c.crop === 'Готовый TMR' || c.crop === 'Дроблёная солома') ? '' : (T.DM_STORAGE_LABEL[c.storage] || c.storage || '');
            var normB = (c.norm && (T.isNum(c.norm.lo) || T.isNum(c.norm.hi))) ? (normBandTxt(c.norm.lo, c.norm.hi, 0) + ' %') : '';
            var feedTitle = C.feedLabel(d.feed, st) + ' · ' + c.crop + (stName ? ' · ' + stName : '') +
              (normB ? ' · норма СВ ' + normB : '');
            var dmTitle = c.valid
              ? ('СВ ' + T.fmt(c.dm, 1) + ' % · влажность ' + T.fmt(c.moisture, 1) + ' % · ' + methodTxt +
                 (T.isNum(c.spread) ? ' (разброс ' + T.fmt(c.spread, 1) + ' п.п.)' : ''))
              : (c.check || 'Недостаточно данных');
            var ratTitle = T.isNum(c.rationDm)
              ? ('СВ в рационе Kepler: ' + T.fmt(c.rationDm, 1) + ' %' +
                 (T.isNum(c.baseBatchKg) && T.isNum(c.newBatchKg) ? ' · навеска: ' + T.fmt(c.baseBatchKg, 0) + ' → ' + T.fmt(c.newBatchKg, 0) + ' кг' : ''))
              : 'СВ в рационе Kepler не задано';
            var deltaTitle = T.isNum(c.delta)
              ? ('Отклонение от рациона: ' + T.signed(c.delta, 1) + ' п.п. (порог ±' + T.fmt(dmAdjThr, 1) + ' п.п.)' +
                 (T.isNum(c.pctChange) ? ' · поправка навески ' + T.signed(c.pctChange, 1) + ' %' : ''))
              : 'Отклонение не рассчитано — не задано СВ рациона';
            var opTitle = c.valid
              ? ((c.needsAdj ? (d.applied ? 'Обновлено в Kepler' : 'Пора обновить СВ в Kepler') : c.opStatus) +
                 (T.isNum(c.diffBatchKg) ? ' · навеска ' + T.signed(c.diffBatchKg, 0) + ' кг' : '') +
                 (T.isNum(c.delta) ? ' (' + T.signed(c.delta, 1) + ' п.п. при пороге ±' + T.fmt(dmAdjThr, 1) + ' п.п.)' : ''))
              : (c.check || 'Недостаточно данных');
            var normTitle = c.valid && c.normStatus !== '—'
              ? (c.normStatus + (normB ? ' (норма ' + normB + ')' : '') + (c.norm && c.norm.source ? ' · ' + c.norm.source : '') +
                 (c.riskHint ? ' — ' + c.riskHint : ''))
              : 'Норма СВ для этого корма не задана';
            return '<tr><td title="' + esc(dateTitle) + '">' + esc(T.ruDate(d.date)) + '</td>' +
              '<td class="l" title="' + esc(feedTitle) + '"><b>' + esc(C.feedLabel(d.feed, st)) + '</b><br><span class="muted small">' + esc(c.crop) + '</span></td>' +
              '<td title="' + esc(dmTitle) + '"><b>' + (c.valid ? T.fix(c.dm, 1) : '—') + '</b></td>' +
              '<td title="' + esc(ratTitle) + '">' + (T.isNum(c.rationDm) ? T.fix(c.rationDm, 1) : '') + '</td>' +
              '<td class="' + (c.needsAdj ? 'bad' : '') + '" title="' + esc(deltaTitle) + '">' + T.signed(c.delta, 1) + '</td>' +
              '<td class="l" title="' + esc(opTitle) + '">' + (c.valid ? C.dmOpTag(c, d, opTitle) : '<span class="muted small">' + esc(c.check) + '</span>') + '</td>' +
              '<td class="l" title="' + esc(normTitle) + '">' + (c.valid && c.normStatus !== '—' ? tag(c.normStatus, normTitle) : '') + '</td>' +
              '<td><button class="btn btn-sm" type="button" data-jedit="dm:' + esc(r.id) + '">Изменить</button></td></tr>';
          }).join('') + '</tbody></table></div>' +
          (dmFilt.length > dmShown.length ? '<button class="btn btn-block" type="button" id="h-more" style="margin-top:10px">Показать ещё (+50, осталось ' + (dmFilt.length - dmShown.length) + ')</button>' : '')
          : '<div class="empty"><b>Замеров СВ пока нет</b>Внесите первый замер — он появится в журнале.</div>') + '</div>';
    } else if (tab === 'intake') {
      var iRecs = S.intakes();
      var iAll = T.intakeAll(iRecs.map(function (r) { return r.data; }), st).map(function (c, idx) { return { id: iRecs[idx].id, calc: c }; });
      var iGroups = st.groups.slice();
      iRecs.forEach(function (r) { if (r.data.group && iGroups.indexOf(r.data.group) < 0) iGroups.push(r.data.group); });
      if (flt.intake && iGroups.indexOf(flt.intake) < 0) flt.intake = '';
      var iFilt = flt.intake ? iAll.filter(function (x) { return x.calc.row.group === flt.intake; }) : iAll;
      var iShown = iFilt.slice(0, histLimit);
      countText = 'Записей потребления: ' + iShown.length + ' из ' + iFilt.length;
      bodyHtml = '<div class="card"><div class="card-head"><h2>Потребление за сутки</h2><select id="h-igroup" aria-label="Фильтр по группе">' + options(iGroups, flt.intake, 'все группы') + '</select></div>' +
        (iShown.length ? '<div class="tbl-wrap"><table><thead>' + C.intakeTableHeadHtml() + '</thead><tbody>' +
          iShown.map(function (it) { return C.intakeTableRowHtml(it, st, 'data-jedit', 'intake:' + it.id); }).join('') +
          '</tbody></table></div>' +
          (iFilt.length > iShown.length ? '<button class="btn btn-block" type="button" id="h-more" style="margin-top:10px">Показать ещё (+50, осталось ' + (iFilt.length - iShown.length) + ')</button>' : '')
          : '<div class="empty"><b>Записей пока нет</b>Внесите раздачу и остатки за сутки.</div>') + '</div>';
    } else if (tab === 'walk') {
      var wRecs = S.walks();
      var wGroups = st.groups.slice();
      wRecs.forEach(function (r) { if (r.data.group && wGroups.indexOf(r.data.group) < 0) wGroups.push(r.data.group); });
      if (flt.walk && wGroups.indexOf(flt.walk) < 0) flt.walk = '';
      var wFilt = flt.walk ? wRecs.filter(function (r) { return r.data.group === flt.walk; }) : wRecs;
      var wShown = wFilt.slice(0, histLimit);
      countText = 'Обходов групп: ' + wShown.length + ' из ' + wFilt.length;
      var wSpreadThr = (st.w && T.isNum(st.w.spreadThr)) ? st.w.spreadThr : 15;
      bodyHtml = '<div class="card"><div class="card-head"><h2>Обходы групп</h2><select id="h-wgroup" aria-label="Фильтр по группе">' + options(wGroups, flt.walk, 'все группы') + '</select></div>' +
        (wShown.length ? '<div class="tbl-wrap"><table><thead><tr>' +
          '<th title="Дата обхода группы">Дата</th>' +
          '<th class="l" title="Группа стада и нормы обхода (жвачка и балл навоза)">Группа</th>' +
          '<th title="Доля жующих среди лежащих коров (индекс жвачки Penn State)">Жвачка, %</th>' +
          '<th title="Число жеваний на 1 жвачный ком">Жеваний/ком</th>' +
          '<th title="Средний балл консистенции навоза по шкале 1–5">Навоз (ср.)</th>' +
          '<th title="Доля жидких куч с баллом 1–2">1–2 б., %</th>' +
          '<th title="Доля плотных куч с баллом 4–5 (порог разброса ≥ ' + T.fmt(wSpreadThr, 0) + ' % при одновременных 1–2 б.)">4–5 б., %</th>' +
          '<th class="l" title="Итоговая оценка жвачки и навоза по нормам группы">Оценка</th>' +
          '<th></th></tr></thead><tbody>' +
          wShown.map(function (r) {
            var d = r.data, c = T.walkCalc(d, st);
            var stLbl = T.GROUP_TYPE_LABEL[c.stage] || 'Дойные';
            var dateTitle = 'Обход от ' + T.ruDate(d.date) + ' · ' + stLbl +
              (T.isNum(d.afterFeedHours) ? ' · через ' + T.fmt(d.afterFeedHours, 1) + ' ч после раздачи' : '') +
              (d.comment ? ' · Комментарий: ' + d.comment : '');
            var grpTitle = (d.group || '—') + ' · ' + C.groupTypeBadge(d.group, st, 'walk');
            var rumTitle = c.hasRum
              ? ('Жвачка: жуют ' + c.chewing + ' из ' + c.rumTotal + ' лежащих (' + T.fmt(c.rumPct, 1) + ' %) · цель ≥ ' + T.fmt(c.rumTarget, 0) + ' %, тревога < ' + T.fmt(c.rumMin, 0) + ' %' +
                 (c.rumLowSample ? ' · мало коров (< ' + st.w.rumCowsMin + ')' : ''))
              : 'Жвачка при обходе не подсчитывалась';
            var bolusTitle = T.isNum(d.chewsPerBolus)
              ? ('Жеваний на 1 ком: ' + T.fmt(d.chewsPerBolus, 0) + ' · норма ' + c.bolusRange[0] + '–' + c.bolusRange[1] + ' (тревога < ' + c.bolusWarn + ')')
              : 'Число жеваний на 1 ком не измерялось';
            var distTxt = c.hasScore ? [1, 2, 3, 4, 5].map(function (b, idxB) { return b + 'б: ' + c.scores[idxB]; }).join(', ') : '';
            var scTitle = c.hasScore
              ? ('Навоз: ср. балл ' + T.fix(c.scoreAvg, 2) + ' по ' + c.scoreTotal + ' лепёшкам (' + distTxt + ') · норма ' + T.fmt(c.scoreNorm[0], 1) + '–' + T.fmt(c.scoreNorm[1], 1) +
                 (c.scoreLowSample ? ' · мало куч (< ' + st.w.scoreCowsMin + ')' : ''))
              : 'Навоз (1–5) при обходе не оценивался';
            var looseCnt = c.hasScore ? (c.scores[0] + c.scores[1]) : 0;
            var firmCnt = c.hasScore ? (c.scores[3] + c.scores[4]) : 0;
            var looseTitle = c.hasScore
              ? ('Жидкий навоз (1–2 б.): ' + T.fmt(c.loosePct, 1) + ' % (' + looseCnt + ' из ' + c.scoreTotal + ')' +
                 (T.isNum(c.looseMax) ? ' · макс. ≤ ' + T.fmt(c.looseMax, 0) + ' %' : ''))
              : 'Балл навоза не оценивался';
            var firmTitle = c.hasScore
              ? ('Плотный навоз (4–5 б.): ' + T.fmt(c.firmPct, 1) + ' % (' + firmCnt + ' из ' + c.scoreTotal + ') · порог разброса ' + T.fmt(wSpreadThr, 0) + ' %')
              : 'Балл навоза не оценивался';
            var evalParts = [];
            if (c.hasRum) evalParts.push('жвачка: ' + c.rumVerdict + ' (' + T.fmt(c.rumPct, 1) + ' %, цель ≥ ' + T.fmt(c.rumTarget, 0) + ' %)');
            if (c.hasScore) evalParts.push('навоз: ' + c.scoreVerdict + ' (' + T.fix(c.scoreAvg, 2) + ', норма ' + T.fmt(c.scoreNorm[0], 1) + '–' + T.fmt(c.scoreNorm[1], 1) + ')');
            if (c.varied) evalParts.push('одновременно много 1–2 и 4–5 б. — возможна сортировка');
            var evalTitle = c.valid ? evalParts.join(' · ') : (c.check || 'Недостаточно данных');
            var rumCell = c.hasRum ? ('<b class="' + (c.rumFl ? (c.rumFl === -2 ? 'bad' : 'warn') : 'good') + '">' + T.fix(c.rumPct, 1) + '</b> <span class="muted small">(' + c.chewing + '/' + c.rumTotal + ')</span>') : '—';
            var scCell = c.hasScore ? ('<b class="' + (c.scoreVerdict === 'В норме' ? 'good' : (c.scoreVerdict === 'Жидкий навоз' || c.scoreVerdict === 'Плотный навоз' ? 'bad' : 'warn')) + '">' + T.fix(c.scoreAvg, 2) + '</b> <span class="muted small">(' + c.scoreTotal + ')</span>') : '—';
            var wTags = c.valid ? ((c.hasRum ? tag(c.rumVerdict, rumTitle) : '') + (c.hasScore ? tag(c.scoreVerdict, scTitle + (c.varied ? ' · разброс баллов' : '')) : '')) : '<span class="muted small">' + esc(c.check) + '</span>';
            return '<tr><td title="' + esc(dateTitle) + '">' + esc(T.ruDate(d.date)) + '</td><td class="l" title="' + esc(grpTitle) + '">' + esc(d.group) + '</td><td title="' + esc(rumTitle) + '">' + rumCell + '</td>' +
              '<td title="' + esc(bolusTitle) + '">' + (T.isNum(d.chewsPerBolus) ? T.fmt(d.chewsPerBolus, 0) : '') + '</td><td title="' + esc(scTitle) + '">' + scCell + '</td>' +
              '<td title="' + esc(looseTitle) + '">' + (c.hasScore ? T.fix(c.loosePct, 0) : '') + '</td><td title="' + esc(firmTitle) + '">' + (c.hasScore ? T.fix(c.firmPct, 0) : '') + '</td>' +
              '<td class="l" title="' + esc(evalTitle) + '"><div class="item-tags" style="margin-top:0">' + wTags + '</div></td><td><button class="btn btn-sm" type="button" data-jedit="walk:' + esc(r.id) + '">Изменить</button></td></tr>';
          }).join('') + '</tbody></table></div>' +
          (wFilt.length > wShown.length ? '<button class="btn btn-block" type="button" id="h-more" style="margin-top:10px">Показать ещё (+50, осталось ' + (wFilt.length - wShown.length) + ')</button>' : '')
          : '<div class="empty"><b>Обходов пока нет</b>Внесите подсчёт жвачки и балл навоза (1–5) по группе.</div>') + '</div>';
    } else if (tab === 'manure') {
      var mRecs = S.manures();
      var mGroups = st.groups.slice();
      mRecs.forEach(function (r) { if (r.data.group && mGroups.indexOf(r.data.group) < 0) mGroups.push(r.data.group); });
      if (flt.manure && mGroups.indexOf(flt.manure) < 0) flt.manure = '';
      var mFilt = flt.manure ? mRecs.filter(function (r) { return r.data.group === flt.manure; }) : mRecs;
      var mShown = mFilt.slice(0, histLimit);
      countText = 'Промывок навоза: ' + mShown.length + ' из ' + mFilt.length;
      bodyHtml = '<div class="card"><div class="card-head"><h2>Промывки навоза</h2><select id="h-mgroup" aria-label="Фильтр по группе">' + options(mGroups, flt.manure, 'все группы') + '</select></div>' +
        (mShown.length ? '<div class="tbl-wrap"><table><thead><tr>' +
          '<th title="Дата промывки навоза">Дата</th>' +
          '<th class="l" title="Группа стада и нормы сит (Nasco)">Группа</th>' +
          '<th title="Доля крупного непереваренного остатка на верхнем сите (' + esc(st.m.sieves[0] || '') + ')">Верх, %</th>' +
          '<th title="Доля остатка на среднем сите (' + esc(st.m.sieves[1] || '') + ')">Сред, %</th>' +
          '<th title="Доля мелкой хорошо переваренной фракции на нижнем сите (' + esc(st.m.sieves[2] || '') + ')">Низ, %</th>' +
          '<th title="Крахмал в навозе (ориентир ≤ ' + T.fmt(st.m.starchMax, 1) + ' %)">Крахмал, %</th>' +
          '<th class="l" title="Оценка переваривания по профильным нормам группы">Оценка</th>' +
          '<th class="l" title="Наблюдения на ситах при промывке">На ситах</th>' +
          '<th></th></tr></thead><tbody>' +
          mShown.map(function (r) {
            var d = r.data, c = T.manureCalc(d, st);
            var stLbl = T.GROUP_TYPE_LABEL[c.stage] || 'Дойные';
            var dateTitle = 'Промывка от ' + T.ruDate(d.date) + ' · ' + stLbl +
              (T.isNum(d.cows) ? ' · коров в пробе: ' + T.fmt(d.cows, 0) : '') +
              (d.comment ? ' · Комментарий: ' + d.comment : '');
            var grpTitle = (d.group || '—') + ' · ' + C.groupTypeBadge(d.group, st, 'manure');
            var sieveTds = c.valid ? c.p.map(function (p, i) {
              var sName = st.m.sieves[i] || ['Верхнее', 'Среднее', 'Нижнее'][i];
              var sNorm = i < 2 ? ('≤ ' + T.fmt(c.norms[i], 0) + ' %') : ('≥ ' + T.fmt(c.norms[i], 0) + ' %');
              var sSt = c.fl[i] === 0 ? 'в норме' : (c.fl[i] > 0 ? 'выше нормы' : 'ниже нормы');
              var sTitle = sName + ': ' + T.fix(p, 1) + ' % (' + T.fmt(d.w[i], 0) + ' из ' + T.fmt(c.total, 0) + ' г) · норма ' + sNorm + ' — ' + sSt;
              return '<td class="' + (c.fl[i] ? 'bad' : '') + '" title="' + esc(sTitle) + '">' + T.fix(p, 1) + '</td>';
            }).join('') : '<td title="Некорректные данные пробы"></td><td title="Некорректные данные пробы"></td><td title="Некорректные данные пробы"></td>';
            var starchTitle = T.isNum(d.starch)
              ? ('Крахмал в навозе: ' + T.fmt(d.starch, 1) + ' % (ориентир ≤ ' + T.fmt(st.m.starchMax, 1) + ' %)' + (c.starchHigh ? ' — повышен' : ' — в норме'))
              : 'Крахмал в навозе не измерялся';
            var verdTitle = c.valid
              ? (c.verdict + (c.starchHigh ? ' · повышенный крахмал (' + T.fmt(d.starch, 1) + ' %)' : '') +
                 ' · нормы ' + stLbl + ': верх ≤ ' + T.fmt(c.norms[0], 0) + ' %, сред ≤ ' + T.fmt(c.norms[1], 0) + ' %, низ ≥ ' + T.fmt(c.norms[2], 0) + ' %')
              : (c.check || 'Недостаточно данных');
            var marksTxt = (c.marks || []).join(', ');
            var marksTitle = marksTxt ? ('Отмечено на ситах: ' + marksTxt) : 'Включений на ситах не отмечено';
            return '<tr><td title="' + esc(dateTitle) + '">' + esc(T.ruDate(d.date)) + '</td><td class="l" title="' + esc(grpTitle) + '">' + esc(d.group) + '</td>' + sieveTds +
              '<td class="' + (c.starchHigh ? 'bad' : '') + '" title="' + esc(starchTitle) + '">' + (T.isNum(d.starch) ? T.fmt(d.starch, 1) : '') + '</td>' +
              '<td class="l" title="' + esc(verdTitle) + '">' + (c.valid ? tag(c.verdict, verdTitle) : '<span class="muted small">' + esc(c.check) + '</span>') + '</td>' +
              '<td class="l small" title="' + esc(marksTitle) + '">' + esc(marksTxt) + '</td><td><button class="btn btn-sm" type="button" data-jedit="manure:' + esc(r.id) + '">Изменить</button></td></tr>';
          }).join('') + '</tbody></table></div>' +
          (mFilt.length > mShown.length ? '<button class="btn btn-block" type="button" id="h-more" style="margin-top:10px">Показать ещё (+50, осталось ' + (mFilt.length - mShown.length) + ')</button>' : '')
          : '<div class="empty"><b>Промывок пока нет</b>Внесите первую промывку навоза группы.</div>') + '</div>';
    }

    vEl.innerHTML = '<div class="page-head"><div><h1>Журнал</h1><p>' + esc(countText) + '</p></div>' +
      '<div class="actions"><a class="btn only-phone" href="#/summary">Сводка</a><a class="btn btn-primary" href="' + curTab[2] + '">' + curTab[3] + '</a></div></div>' +
      tabBar + bodyHtml;

    $$('[data-htab]', vEl).forEach(function (b) {
      b.onclick = function () { hist.tab = b.dataset.htab; histLimit = 50; viewHistory(); };
    });
    if ($('#h-group')) $('#h-group').onchange = function (e) { hist.group = e.target.value; histLimit = 50; viewHistory(); };
    if ($('#h-kind')) $('#h-kind').onchange = function (e) { hist.kind = e.target.value; histLimit = 50; viewHistory(); };
    if ($('#h-verdict')) $('#h-verdict').onchange = function (e) { hist.verdict = e.target.value; histLimit = 50; viewHistory(); };
    if ($('#h-dmfeed')) $('#h-dmfeed').onchange = function (e) { flt.dm = e.target.value; histLimit = 50; viewHistory(); };
    if ($('#h-igroup')) $('#h-igroup').onchange = function (e) { flt.intake = e.target.value; histLimit = 50; viewHistory(); };
    if ($('#h-wgroup')) $('#h-wgroup').onchange = function (e) { flt.walk = e.target.value; histLimit = 50; viewHistory(); };
    if ($('#h-mgroup')) $('#h-mgroup').onchange = function (e) { flt.manure = e.target.value; histLimit = 50; viewHistory(); };
    if ($('#h-more')) $('#h-more').onclick = function () { histLimit += 50; viewHistory(); };
    $$('[data-jedit]', vEl).forEach(function (b) {
      b.onclick = function () {
        var p = b.dataset.jedit.split(':');
        C.pendingEdit = { kind: p[0], id: p.slice(1).join(':') };
        location.hash = '#/' + p[0];
      };
    });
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
    var iEstLbl = ch.intake && (ch.intake.row.headsSource === 'current' || ch.intake.row.fedEstimated) ? ' · оценочно' : '';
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
    var head = '<div class="page-head"><div><h1>' + esc(trendGroup || 'Группы') + '</h1><p>Общая картина: корм на столе, остатки, потребление, обход и навоз.</p></div>' +
      '<label class="field" style="min-width:220px"><span>Группа</span><select id="t-group">' + options(groups, trendGroup, '— группа —') + '</select></label></div>';
    if (!groups.length) {
      vEl.innerHTML = head + '<div class="empty card"><b>Данных пока нет</b>Картина по группе появится после первых просевов.</div>';
      return;
    }
    var ss = all.filter(function (r) { return r.data.group === trendGroup; }).reverse().slice(-30);
    var cs = ss.map(function (r) { return T.sessionCalc(r.data, st); }).filter(function (c) { return c.n; });
    var labels = ss.map(function (r) { return shortDate(r.data.date); });
    var html = head + groupPicture(trendGroup, st);
    if (cs.length) {
      html += '<h2 style="margin:18px 0 10px">Корм: динамика</h2>';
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
    var ia = T.intakeAll(S.list('intake').map(function (r) { return r.data; }), st).filter(function (c) { return c.row.group === trendGroup && T.isNum(c.dmi); })
      .sort(function (a, b) { return a.row.date.localeCompare(b.row.date); }).slice(-30);
    if (ia.length) {
      var il = ia.map(function (c) { return shortDate(c.row.date); });
      var gRef = T.intakeRefNormFor(T.groupTypeFor(trendGroup, st), st);
      html += '<h2 style="margin:18px 0 10px">Потребление</h2><div class="grid cols-2"><div class="card">' + Ch.line({
        compact: true,
        title: 'Сухое вещество на голову, кг в сутки', unit: 'кг', labels: il,
        series: [{ name: 'за сутки', color: Ch.C.green, vals: ia.map(function (c) { return c.dmi; }) }, { name: 'среднее за 7 дней', color: Ch.C.corn, dash: true, vals: ia.map(function (c) { return c.avg7; }) }]
      }) + '</div>' +
        '<div class="card">' + Ch.bars({
          compact: true,
          title: 'Остатки корма, % от раздачи', unit: '%', labels: il, bands: [{ from: gRef[0], to: gRef[1] }],
          series: [{ name: 'остаток', color: Ch.C.green, colorFn: function (v) { return v < gRef[0] || v > gRef[1] ? Ch.C.corn : Ch.C.good; }, vals: ia.map(function (c) { return c.refpct; }) }]
        }) + '</div></div>';
    }
    var wl = S.walks().filter(function (r) { return r.data.group === trendGroup; }).reverse().map(function (r) { return { row: r.data, c: T.walkCalc(r.data, st) }; }).filter(function (x) { return x.c.valid; }).slice(-30);
    if (wl.length) {
      var wlab = wl.map(function (x) { return shortDate(x.row.date); });
      var wRumVals = wl.map(function (x) { return x.c.hasRum ? x.c.rumPct : null; });
      var wScoreVals = wl.map(function (x) { return x.c.hasScore ? x.c.scoreAvg : null; });
      var hasRumSeries = wRumVals.some(T.isNum), hasScoreSeries = wScoreVals.some(T.isNum);
      if (hasRumSeries || hasScoreSeries) {
        var gWalk = T.walkNormsFor(T.groupTypeFor(trendGroup, st), st);
        html += '<h2 style="margin:18px 0 10px">Обход группы: динамика</h2><div class="grid cols-2">';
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
    var ml = S.manures().filter(function (r) { return r.data.group === trendGroup; }).reverse().map(function (r) { return { row: r.data, c: T.manureCalc(r.data, st) }; }).filter(function (x) { return x.c.valid; }).slice(-30);
    if (ml.length) {
      var mlab = ml.map(function (x) { return shortDate(x.row.date); }), mcol = [Ch.C.rust, Ch.C.corn, Ch.C.good];
      html += '<h2 style="margin:18px 0 10px">Навоз: динамика</h2><div class="grid cols-2"><div class="card">' + Ch.stack({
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
    vEl.innerHTML = html;
    U.bindChartTips(vEl);
    $('#t-group').onchange = function (e) { trendGroup = e.target.value; S.state.lastGroup = trendGroup; S.LS.set('tmr.lastGroup', trendGroup); viewTrends(); };
  }

  function viewSummary() {
    var st = S.settings(), vEl = C.getView();
    var inPeriod = function (d) { return (!period.from || d >= period.from) && (!period.to || d <= period.to); };
    var allSessions = S.sessions().filter(function (r) { return (r.data.kind || 'TMR') === 'TMR'; });
    var ss = allSessions.filter(function (r) { return inPeriod(r.data.date || ''); })
      .map(function (r) { return { s: r.data, c: T.sessionCalc(r.data, st) }; }).filter(function (x) { return x.c.n; });
    var forageAll = S.sessions().filter(function (r) { return (r.data.kind || 'TMR') !== 'TMR'; });
    var forageSs = forageAll.filter(function (r) { return inPeriod(r.data.date || ''); })
      .map(function (r) { return { s: r.data, c: T.sessionCalc(r.data, st) }; }).filter(function (x) { return x.c.n; });
    var ia = T.intakeAll(S.list('intake').map(function (r) { return r.data; }), st).filter(function (c) { return inPeriod(c.row.date); });
    var wa = S.walks().filter(function (r) { return inPeriod(r.data.date || ''); })
      .map(function (r) { return { row: r.data, c: T.walkCalc(r.data, st) }; }).filter(function (x) { return x.c.valid; });
    var ma = S.manures().filter(function (r) { return inPeriod(r.data.date || ''); })
      .map(function (r) { return { row: r.data, c: T.manureCalc(r.data, st) }; }).filter(function (x) { return x.c.valid; });
    var dma = S.dms().filter(function (r) { return inPeriod(r.data.date || ''); })
      .map(function (r) { return { row: r.data, c: T.dmCalc(r.data, st, S.findFeed(r.data.feed)) }; }).filter(function (x) { return x.c.valid; });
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
      siftCard = '<div class="card"><div class="card-head"><h2>Просевы TMR</h2>' + modeSeg + '</div>' + tblHtml + '</div>';
    }

    var intakeTable = '';
    if (ia.length) {
      var iGroups = [];
      st.groups.forEach(function (g) { if (ia.some(function (c) { return c.row.group === g; })) iGroups.push(g); });
      ia.forEach(function (c) { if (c.row.group && iGroups.indexOf(c.row.group) < 0) iGroups.push(c.row.group); });
      var iBody = iGroups.map(function (g) {
        var rows = ia.filter(function (c) { return c.row.group === g; });
        var dmiRows = rows.filter(function (c) { return T.isNum(c.dmi); });
        var estRows = rows.filter(function (c) { return c.row.headsSource === 'current' || c.row.fedEstimated; }).length;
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
        var dmiVals = dmiRows.map(function (c) { return c.dmi; }), dmiAvg = avg(dmiVals), dmiRng = fmtRange(dmiVals, 1, 'кг');
        var dmiTitle = T.isNum(dmiAvg)
          ? ('Среднее потребление СВ: ' + T.fix(dmiAvg, 1) + ' кг/гол по ' + dmiRows.length + ' сут.' + (dmiRng ? ' (' + dmiRng + ')' : '') +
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
          '<td title="' + esc(dmiTitle) + '"><b>' + T.fix(dmiAvg, 1) + '</b>' + (estRows ? ' <span class="t-warn" aria-hidden="true">≈</span>' : '') + '</td>' +
          '<td title="' + esc(refTitle) + '">' + T.fix(refAvg, 1) + '</td>' +
          '<td title="' + esc(refOkTitle) + '">' + pct(refOk, dmiRows.length) + '</td>' +
          '<td class="' + (mfSt ? mfSt.level : '') + '" title="' + esc(mfTitle) + '">' + T.fix(mfAvg, 0) + '</td></tr>';
      }).join('');
      intakeTable = '<div class="card"><h2>Потребление за период</h2><div class="tbl-wrap"><table><thead><tr>' +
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
      forageTable = '<div class="card"><h2>Просевы объёмистых кормов</h2><div class="tbl-wrap"><table><thead><tr>' +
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
      walkTable = '<div class="card"><h2>Обход групп за период</h2><div class="tbl-wrap"><table><thead><tr>' +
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
      manureTable = '<div class="card"><h2>Промывка навоза по группам</h2><div class="tbl-wrap"><table><thead><tr>' +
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
      dmTable = '<div class="card"><h2>СВ кормов за период</h2><div class="tbl-wrap"><table><thead><tr>' +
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

    vEl.innerHTML = '<div class="page-head"><div><a class="back-link only-phone" href="#/history">← К журналу</a><h1>Сводка</h1><p>Средние за период. CV и доля однородных — по замесам с ' + st.p.nMin + ' и более пробами.</p></div>' +
      (hasAnyData ? '<div class="actions no-print"><button class="btn" type="button" id="sum-xlsx">Скачать Excel</button></div>' : '') + '</div>' +
      '<div class="card"><div class="fields"><label class="field"><span>Период с</span><input type="date" id="p-from" value="' + esc(period.from) + '"></label>' +
      '<label class="field"><span>по</span><input type="date" id="p-to" value="' + esc(period.to) + '"></label>' +
      '<div class="field seg-field"><span>Быстро</span><div class="seg">' + pBtn(30, '30 дней') + pBtn(90, '90 дней') + pBtn(0, 'всё') + '</div></div></div></div>' +
      (body || '<div class="empty card"><b>За этот период данных нет</b>' + (hasAnyData && period.preset !== 'all' ? 'Попробуйте выбрать другой интервал.<br><br><button class="btn" type="button" id="p-all">Показать за всё время</button>' : '') + '</div>');

    if ($('#sum-xlsx')) {
      $('#sum-xlsx').onclick = function () {
        C.runExcelDownload($('#sum-xlsx'), {
          from: period.from, to: period.to,
          sections: ['tmr', 'forage', 'dm', 'intake', 'walk', 'manure'],
          filterGroups: false, groups: []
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
        if (n) {
          var d = new Date(Date.now() - n * 86400000);
          period.from = d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
        } else {
          period.from = '';
        }
        viewSummary();
      };
    });
    if ($('#p-all')) $('#p-all').onclick = function () { period.from = ''; period.to = ''; period.preset = 'all'; viewSummary(); };
  }

  V.setHistoryTab = setHistoryTab;
  V.viewHistory = viewHistory;
  V.setTrendGroup = setTrendGroup;
  V.viewTrends = viewTrends;
  V.viewSummary = viewSummary;
})(window);
