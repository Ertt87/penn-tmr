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
      bodyHtml = '<div class="card"><div class="card-head"><h2>Замеры СВ</h2><select id="h-dmfeed" aria-label="Фильтр по корму">' + options(feedsSeen, flt.dm, 'все корма') + '</select></div>' +
        (dmShown.length ? '<div class="tbl-wrap"><table><thead><tr><th>Дата</th><th class="l">Корм / группа</th><th>СВ, %</th><th>В рационе</th><th>Откл., п.п.</th><th class="l">В Kepler</th><th class="l">Норма Penn State</th><th></th></tr></thead><tbody>' +
          dmShown.map(function (r) {
            var c = T.dmCalc(r.data, st, S.findFeed(r.data.feed));
            return '<tr><td>' + esc(T.ruDate(r.data.date)) + '</td><td class="l"><b>' + esc(r.data.feed) + '</b><br><span class="muted small">' + esc(c.crop) + '</span></td>' +
              '<td><b>' + (c.valid ? T.fix(c.dm, 1) : '—') + '</b></td><td>' + (T.isNum(c.rationDm) ? T.fix(c.rationDm, 1) : '') + '</td>' +
              '<td class="' + (c.needsAdj ? 'bad' : '') + '">' + T.signed(c.delta, 1) + '</td>' +
              '<td class="l">' + (c.valid ? C.dmOpTag(c, r.data) : '<span class="muted small">' + esc(c.check) + '</span>') + '</td>' +
              '<td class="l">' + (c.valid && c.normStatus !== '—' ? tag(c.normStatus) : '') + '</td>' +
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
        (iShown.length ? '<div class="tbl-wrap"><table><thead><tr><th>Дата</th><th class="l">Группа</th><th>Голов</th><th>Роздано, кг</th><th>Остаток, %</th><th>СВ/гол, кг</th><th>Среднее 7 дн.</th><th>Откл., %</th><th>Миксер, %</th><th class="l">Остатки</th><th></th></tr></thead><tbody>' +
          iShown.map(function (it) {
            var c = it.calc, devShown = T.isNum(c.effDev) ? c.effDev : c.dev, baseShown = c.prevCnt >= 2 ? c.prevAvg7 : c.avg7;
            var mf = c.mixerFill;
            var mfCell = mf ? ('<span class="tag ' + mf.level + '" title="' + esc((mf.mixer ? mf.mixer + ': ' : '') + (mf.batchKg ? T.fmt(mf.batchKg, 0) + ' кг · ' : '') + mf.label) + '">' + T.fmt(mf.pct, 0) + '\u00A0%</span>') : '<span class="muted">—</span>';
            return '<tr><td>' + esc(T.ruDate(c.row.date)) + '</td><td class="l">' + esc(c.row.group) + '</td><td>' + show(c.row.heads) + '</td><td>' + show(c.row.fed) + '</td><td>' + T.fix(c.refpct, 1) + '</td><td><b>' +
              (T.isNum(c.dmi) ? T.fix(c.dmi, 1) : '<span class="muted">роздано ' + T.fix(c.feddm, 1) + '</span>') + '</b></td><td>' + T.fix(baseShown, 1) + '</td><td>' + T.signed(devShown, 1) + '</td><td>' + mfCell + '</td><td class="l">' +
              (c.verdict ? tag(c.verdict) : '<span class="muted small">' + esc(c.check) + '</span>') + '</td><td><button class="btn btn-sm" type="button" data-jedit="intake:' + esc(it.id) + '">Изменить</button></td></tr>';
          }).join('') + '</tbody></table></div>' +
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
      bodyHtml = '<div class="card"><div class="card-head"><h2>Обходы групп</h2><select id="h-wgroup" aria-label="Фильтр по группе">' + options(wGroups, flt.walk, 'все группы') + '</select></div>' +
        (wShown.length ? '<div class="tbl-wrap"><table><thead><tr><th>Дата</th><th class="l">Группа</th><th>Жвачка, %</th><th>Жеваний/ком</th><th>Навоз (ср.)</th><th>1–2 б., %</th><th>4–5 б., %</th><th class="l">Оценка</th><th></th></tr></thead><tbody>' +
          wShown.map(function (r) {
            var c = T.walkCalc(r.data, st);
            var rumCell = c.hasRum ? ('<b class="' + (c.rumFl ? (c.rumFl === -2 ? 'bad' : 'warn') : 'good') + '">' + T.fix(c.rumPct, 1) + '</b> <span class="muted small">(' + c.chewing + '/' + c.rumTotal + ')</span>') : '—';
            var scCell = c.hasScore ? ('<b class="' + (c.scoreVerdict === 'В норме' ? 'good' : (c.scoreVerdict === 'Жидкий навоз' || c.scoreVerdict === 'Плотный навоз' ? 'bad' : 'warn')) + '">' + T.fix(c.scoreAvg, 2) + '</b> <span class="muted small">(' + c.scoreTotal + ')</span>') : '—';
            var wTags = c.valid ? ((c.hasRum ? tag(c.rumVerdict) : '') + (c.hasScore ? tag(c.scoreVerdict) : '')) : '<span class="muted small">' + esc(c.check) + '</span>';
            return '<tr><td>' + esc(T.ruDate(r.data.date)) + '</td><td class="l">' + esc(r.data.group) + '</td><td>' + rumCell + '</td>' +
              '<td>' + (T.isNum(r.data.chewsPerBolus) ? T.fmt(r.data.chewsPerBolus, 0) : '') + '</td><td>' + scCell + '</td>' +
              '<td>' + (c.hasScore ? T.fix(c.loosePct, 0) : '') + '</td><td>' + (c.hasScore ? T.fix(c.firmPct, 0) : '') + '</td>' +
              '<td class="l"><div class="item-tags" style="margin-top:0">' + wTags + '</div></td><td><button class="btn btn-sm" type="button" data-jedit="walk:' + esc(r.id) + '">Изменить</button></td></tr>';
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
        (mShown.length ? '<div class="tbl-wrap"><table><thead><tr><th>Дата</th><th class="l">Группа</th><th>Верх, %</th><th>Сред, %</th><th>Низ, %</th><th>Крахмал, %</th><th class="l">Оценка</th><th class="l">На ситах</th><th></th></tr></thead><tbody>' +
          mShown.map(function (r) {
            var c = T.manureCalc(r.data, st);
            return '<tr><td>' + esc(T.ruDate(r.data.date)) + '</td><td class="l">' + esc(r.data.group) + '</td>' + (c.valid ? c.p.map(function (p, i) { return '<td class="' + (c.fl[i] ? 'bad' : '') + '">' + T.fix(p, 1) + '</td>'; }).join('') : '<td></td><td></td><td></td>') +
              '<td class="' + (c.starchHigh ? 'bad' : '') + '">' + (T.isNum(r.data.starch) ? T.fmt(r.data.starch, 1) : '') + '</td><td class="l">' + (c.valid ? tag(c.verdict) : '<span class="muted small">' + esc(c.check) + '</span>') + '</td><td class="l small">' + esc((c.marks || []).join(', ')) + '</td><td><button class="btn btn-sm" type="button" data-jedit="manure:' + esc(r.id) + '">Изменить</button></td></tr>';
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
    h += ch.intake ? tile('Потребление', '#/intake', T.fix(ch.intake.dmi, 1) + '\u00A0кг СВ', 'на голову; остаток ' + T.fix(ch.intake.refpct, 1) + '\u00A0%' + (T.isNum(iDev) ? ', ' + T.signed(iDev, 1) + '\u00A0%' + iDevLbl : ''),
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
          var t = '<tr><td class="l">' + label + '</td><td>' + rows.length + '</td><td class="' + cvClass(avg(rated.map(function (x) { return x.c.cv8; })), st) + '">' + T.fix(avg(rated.map(function (x) { return x.c.cv8; })), 2) + '</td>' +
            '<td class="' + cvClass(avg(rated.map(function (x) { return x.c.cvBot; })), st) + '">' + T.fix(avg(rated.map(function (x) { return x.c.cvBot; })), 2) + '</td><td>' + pct(rated.filter(function (x) { return x.c.unif === 'Однородно'; }).length, rated.length) + '</td>' +
            '<td>' + pct(rows.filter(function (x) { return x.c.struct === 'В норме'; }).length, rows.length) + '</td>';
          if (mode === 'group') {
            t += '<td>' + T.fix(avg(rows.map(function (x) { return x.c.pef; })), 1) + '</td><td>' + T.fix(avg(rows.map(function (x) { return x.c.pendf; })), 1) + '</td>';
          } else if (mode === 'mixer') {
            var fillSamples = rows.filter(function (x) { return x.c.mixerFill; }).map(function (x) {
              return { pct: x.c.mixerFill.fillPct, ok: x.c.mixerFill.status === 'ok' };
            });
            ia.forEach(function (c) {
              if (c.mixerFill && intakeMixerSplit(c.row).indexOf(k) >= 0) {
                fillSamples.push({ pct: c.mixerFill.pct, ok: c.mixerFill.status === 'ok' });
              }
            });
            var avgFill = avg(fillSamples.map(function (f) { return f.pct; }));
            var fillSt = T.isNum(avgFill) ? T.mixerFillStatus(avgFill, st) : null;
            var fillCell = T.isNum(avgFill) ? ('<td class="' + (fillSt ? fillSt.level : '') + '">' + T.fix(avgFill, 0) + '</td>') : '<td></td>';
            t += '<td>' + T.fix(avg(rows.map(function (x) { return x.s.mixmin; })), 1) + '</td><td>' + T.fix(avg(rows.map(function (x) { return x.s.loadkg; })), 0) + '</td>' +
              fillCell + '<td>' + pct(fillSamples.filter(function (f) { return f.ok; }).length, fillSamples.length) + '</td>';
          } else {
            var opFills = rows.filter(function (x) { return x.c.mixerFill; }).map(function (x) { return x.c.mixerFill.fillPct; });
            var opAvgFill = avg(opFills);
            var opSt = T.isNum(opAvgFill) ? T.mixerFillStatus(opAvgFill, st) : null;
            t += '<td>' + T.fix(avg(rows.map(function (x) { return x.s.mixmin; })), 1) + '</td><td>' + T.fix(avg(rows.map(function (x) { return x.s.loadkg; })), 0) + '</td>' +
              '<td class="' + (opSt ? opSt.level : '') + '">' + T.fix(opAvgFill, 0) + '</td>';
          }
          return t + '</tr>';
        }).join('');
        tblHtml = '<div class="tbl-wrap"><table><thead><tr><th>' + curMode[2] + '</th><th>Просевов</th><th>CV 8 мм</th><th>CV 4 мм + поддон</th><th>Однородных</th><th>В норме по структуре</th>' +
          (mode === 'group' ? '<th>&gt; 4 мм, %</th><th>peNDF, % СВ</th>'
            : (mode === 'mixer' ? '<th>Смешивание, мин</th><th>Загрузка, кг</th><th>Загрузка, %</th><th>Загр. в норме</th>'
              : '<th>Смешивание, мин</th><th>Загрузка, кг</th><th>Загрузка, %</th>')) + '</tr></thead><tbody>' + bodyRows + '</tbody></table></div>';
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
        var refOk = dmiRows.filter(function (c) { return c.verdict === 'В норме'; }).length;
        var mfPcts = rows.filter(function (c) { return c.mixerFill; }).map(function (c) { return c.mixerFill.pct; });
        var mfAvg = avg(mfPcts);
        var mfSt = T.isNum(mfAvg) ? T.mixerFillStatus(mfAvg, st) : null;
        return '<tr><td class="l"><a href="#/group/' + encodeURIComponent(g) + '"><b>' + esc(g) + '</b></a></td><td>' + rows.length + '</td>' +
          '<td>' + T.fix(avg(rows.map(function (c) { return c.row.heads; })), 0) + '</td>' +
          '<td>' + T.fix(avg(rows.map(function (c) { return c.row.fed; })), 0) + '</td>' +
          '<td><b>' + T.fix(avg(dmiRows.map(function (c) { return c.dmi; })), 1) + '</b></td>' +
          '<td>' + T.fix(avg(dmiRows.map(function (c) { return c.refpct; })), 1) + '</td>' +
          '<td>' + pct(refOk, dmiRows.length) + '</td>' +
          '<td class="' + (mfSt ? mfSt.level : '') + '">' + T.fix(mfAvg, 0) + '</td></tr>';
      }).join('');
      intakeTable = '<div class="card"><h2>Потребление за период</h2><div class="tbl-wrap"><table><thead><tr><th>Группа</th><th>Суток</th><th>Голов ср.</th><th>Роздано ср., кг</th><th>СВ/гол, кг</th><th>Остаток, %</th><th>Ост. в норме</th><th>Миксер ср., %</th></tr></thead><tbody>' + iBody + '</tbody></table></div></div>';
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
        return '<tr><td class="l"><a href="#/dm/' + encodeURIComponent(it.obj) + '"><b>' + esc(C.feedLabel(it.obj, st)) + '</b></a></td><td class="l">' + esc(it.kind) + '</td><td>' + rows.length + '</td>' +
          '<td>' + T.fix(avg(rows.map(function (x) { return x.c.mean[0]; })), 1) + '</td>' +
          '<td>' + T.fix(avg(rows.map(function (x) { return x.c.mean[1]; })), 1) + '</td>' +
          '<td>' + T.fix(avg(rows.map(function (x) { return x.c.mean[2]; })), 1) + '</td>' +
          '<td>' + T.fix(avg(rows.map(function (x) { return x.c.mean[3]; })), 1) + '</td>' +
          '<td>' + pct(okCnt, rows.length) + '</td></tr>';
      }).join('');
      forageTable = '<div class="card"><h2>Просевы объёмистых кормов</h2><div class="tbl-wrap"><table><thead><tr><th>Корм / яма</th><th class="l">Вид</th><th>Просевов</th><th>19 мм, %</th><th>8 мм, %</th><th>4 мм, %</th><th>Поддон, %</th><th>В норме</th></tr></thead><tbody>' + fBody + '</tbody></table></div></div>';
    }

    var walkTable = '';
    if (wa.length) {
      var wGroups = [];
      wa.forEach(function (x) { if (wGroups.indexOf(x.row.group) < 0) wGroups.push(x.row.group); });
      var wBody = wGroups.map(function (g) {
        var rows = wa.filter(function (x) { return x.row.group === g; });
        var rRows = rows.filter(function (x) { return x.c.hasRum; });
        var sRows = rows.filter(function (x) { return x.c.hasScore; });
        var rOk = rRows.filter(function (x) { return x.c.rumVerdict === 'В норме'; }).length;
        var sOk = sRows.filter(function (x) { return x.c.scoreVerdict === 'В норме'; }).length;
        return '<tr><td class="l"><a href="#/group/' + encodeURIComponent(g) + '"><b>' + esc(g) + '</b></a></td><td>' + rows.length + '</td>' +
          '<td>' + T.fix(avg(rRows.map(function (x) { return x.c.rumPct; })), 1) + '</td>' +
          '<td>' + pct(rOk, rRows.length) + '</td>' +
          '<td>' + T.fix(avg(sRows.map(function (x) { return x.c.scoreAvg; })), 2) + '</td>' +
          '<td>' + T.fix(avg(sRows.map(function (x) { return x.c.loosePct; })), 0) + '</td>' +
          '<td>' + T.fix(avg(sRows.map(function (x) { return x.c.firmPct; })), 0) + '</td>' +
          '<td>' + pct(sOk, sRows.length) + '</td></tr>';
      }).join('');
      walkTable = '<div class="card"><h2>Обход групп за период</h2><div class="tbl-wrap"><table><thead><tr><th>Группа</th><th>Обходов</th><th>Жвачка ср., %</th><th>Жвачка в норме</th><th>Балл навоза ср.</th><th>1–2 б., %</th><th>4–5 б., %</th><th>Навоз в норме</th></tr></thead><tbody>' + wBody + '</tbody></table></div></div>';
    }

    var manureTable = '';
    if (ma.length) {
      var mGroups = [];
      ma.forEach(function (x) { if (mGroups.indexOf(x.row.group) < 0) mGroups.push(x.row.group); });
      var mBody = mGroups.map(function (g) {
        var rows = ma.filter(function (x) { return x.row.group === g; });
        var stVals = rows.map(function (x) { return x.row.starch; });
        var okCount = rows.filter(function (x) { return x.c.verdict === 'В норме'; }).length;
        return '<tr><td class="l"><a href="#/group/' + encodeURIComponent(g) + '"><b>' + esc(g) + '</b></a></td><td>' + rows.length + '</td>' +
          '<td>' + T.fix(avg(rows.map(function (x) { return x.c.p[0]; })), 1) + '</td>' +
          '<td>' + T.fix(avg(rows.map(function (x) { return x.c.p[1]; })), 1) + '</td>' +
          '<td>' + T.fix(avg(rows.map(function (x) { return x.c.p[2]; })), 1) + '</td>' +
          '<td>' + pct(okCount, rows.length) + '</td>' +
          '<td>' + T.fix(avg(stVals), 1) + '</td></tr>';
      }).join('');
      manureTable = '<div class="card"><h2>Промывка навоза по группам</h2><div class="tbl-wrap"><table><thead><tr><th>Группа</th><th>Промывок</th><th>Верх, %</th><th>Сред, %</th><th>Низ, %</th><th>В норме</th><th>Крахмал, %</th></tr></thead><tbody>' + mBody + '</tbody></table></div></div>';
    }

    var dmTable = '';
    if (dma.length) {
      var dFeeds = [];
      dma.forEach(function (x) { if (dFeeds.indexOf(x.row.feed) < 0) dFeeds.push(x.row.feed); });
      var dBody = dFeeds.map(function (fn) {
        var rows = dma.filter(function (x) { return x.row.feed === fn; });
        var vals = rows.map(function (x) { return x.c.dm; });
        var cfg = S.findFeed(fn);
        var rat = cfg && T.isNum(cfg.rationDm) ? cfg.rationDm : avg(rows.map(function (x) { return x.c.rationDm; }));
        var adjCnt = rows.filter(function (x) { return x.c.needsAdj && !x.row.applied; }).length;
        return '<tr><td class="l"><a href="#/dm/' + encodeURIComponent(fn) + '"><b>' + esc(C.feedLabel(fn, st)) + '</b></a></td><td class="l">' + esc(rows[0].c.crop) + '</td><td>' + rows.length + '</td>' +
          '<td><b>' + T.fix(avg(vals), 1) + '</b></td><td>' + T.fix(Math.min.apply(null, vals), 1) + '–' + T.fix(Math.max.apply(null, vals), 1) + '</td>' +
          '<td>' + (T.isNum(rat) ? T.fix(rat, 1) : '') + '</td><td class="' + (adjCnt ? 'warn' : '') + '">' + (adjCnt ? adjCnt : '0') + '</td></tr>';
      }).join('');
      dmTable = '<div class="card"><h2>СВ кормов за период</h2><div class="tbl-wrap"><table><thead><tr><th>Корм / группа</th><th class="l">Вид</th><th>Замеров</th><th>Среднее СВ, %</th><th>Мин–макс, %</th><th>В рационе, %</th><th>Нужно обновл. в Kepler</th></tr></thead><tbody>' + dBody + '</tbody></table></div></div>';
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
