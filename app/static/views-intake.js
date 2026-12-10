/* Экран потребления корма и суточной ведомости (Kepler). */
(function (root) {
  'use strict';
  var T = root.TMR, Ch = root.Charts, S = root.Store, U = root.UI, V = root.Views, C = V._;
  var $ = U.$, $$ = U.$$, esc = U.esc, num = U.num, show = U.show, pad2 = U.pad2;
  var todayIso = U.todayIso, shortDate = U.shortDate, uid = U.uid, nbsp = U.nbsp;
  var cls = U.cls, tag = U.tag, cvClass = U.cvClass, options = U.options, bindSelect = U.bindSelect;
  var trays = U.trays, manureTrays = U.manureTrays, sessionItem = U.sessionItem;

  var intakeEdit = null, intakeLimit = 60, intakeMode = 'sheet', intakeSheetState = null, keplerPullMeta = {}, keplerDayBatches = {};
  C.onReset(function () { intakeEdit = null; intakeMode = 'sheet'; intakeSheetState = null; });

  function viewIntake() {
    if (C.pendingEdit.kind === 'intake') {
      intakeEdit = C.pendingEdit.id;
      C.pendingEdit = { kind: '', id: '' };
      intakeMode = 'single';
    }
    var st = S.settings(), recs = S.intakes(), vEl = C.getView();
    if (intakeEdit && (!S.state.recs[intakeEdit] || S.state.recs[intakeEdit].deleted)) intakeEdit = null;
    if (intakeEdit) intakeMode = 'single';
    var allCalc = T.intakeAll(recs.map(function (r) { return r.data; }), st).map(function (c, idx) {
      return { id: recs[idx].id, calc: c };
    });
    var groupsSeen = st.groups.slice();
    recs.forEach(function (r) { if (r.data.group && groupsSeen.indexOf(r.data.group) < 0) groupsSeen.push(r.data.group); });
    if (C.filters.intake && groupsSeen.indexOf(C.filters.intake) < 0) C.filters.intake = '';

    var sheetMode = intakeMode === 'sheet' && !intakeEdit;

    var autoDmForGroup = function (group, date, prevRec) {
      var tmrInfo = (S.latestTmrDm && group) ? S.latestTmrDm(group, date) : null;
      if (tmrInfo && T.isNum(tmrInfo.dm)) {
        return { dm: tmrInfo.dm, hint: tmrInfo.source + ' ' + shortDate(tmrInfo.date) };
      }
      if (prevRec && T.isNum(prevRec.data.dm)) {
        return { dm: prevRec.data.dm, hint: 'пред. ' + shortDate(prevRec.data.date || date) };
      }
      return { dm: null, hint: '' };
    };

    var findDayRec = function (date, group) {
      for (var i = 0; i < recs.length; i++) {
        var d = recs[i].data || {};
        if (d.date === date && d.group === group) return recs[i];
      }
      return null;
    };

    var findPrevRec = function (group, date, excludeId) {
      if (!group) return null;
      var fallback = null;
      for (var i = 0; i < recs.length; i++) {
        var r = recs[i];
        if (excludeId && r.id === excludeId) continue;
        var d = r.data || {};
        if (d.group !== group) continue;
        if (!fallback) fallback = r;
        if (!date || !d.date || d.date <= date) return r;
      }
      return fallback;
    };

    var makeSheetRow = function (group, date, existingRec, ov) {
      var prev = findPrevRec(group, date, existingRec ? existingRec.id : '');
      var meta = (keplerPullMeta[date] && keplerPullMeta[date][group]) || {};
      var d = existingRec ? (existingRec.data || {}) : {};
      var dmInfo = autoDmForGroup(group, date, prev);
      var ovBodies = ov && T.isNum(ov.bodies) && ov.bodies > 0 ? Math.round(ov.bodies) : null;
      var ovDated = Boolean(ov && ov.bodiesDated);
      var hasDbHeads = Boolean(existingRec && T.isNum(d.heads) && d.heads > 0);
      var heads = hasDbHeads
        ? ((ovBodies && ovDated) ? ovBodies : d.heads)
        : (ovBodies || (prev && T.isNum(prev.data.heads) ? prev.data.heads : null));
      var headsPrev = (hasDbHeads && ovBodies && ovDated && ovBodies !== d.heads) ? d.heads : null;
      var headsSource = (ovBodies && (!hasDbHeads || ovDated)) ? (ov.bodiesSource || '') : (meta.bodiesSource || '');
      var fed = (ov && T.isNum(ov.fedKg)) ? ov.fedKg : (existingRec && T.isNum(d.fed) ? d.fed : null);
      var dm = (existingRec && T.isNum(d.dm)) ? d.dm : dmInfo.dm;
      var dmHint = (existingRec && T.isNum(d.dm)) ? '' : dmInfo.hint;
      return {
        existingId: existingRec ? existingRec.id : '',
        group: group,
        heads: heads,
        headsEdited: false,
        headsSource: headsSource,
        headsPrev: headsPrev,
        fed: fed,
        unloadCount: (ov && ov.unloadCount) ? ov.unloadCount : (meta.unloadCount || 0),
        firstAt: (ov && ov.firstAt) || meta.firstAt || '',
        lastAt: (ov && ov.lastAt) || meta.lastAt || '',
        mixer: (ov && ov.mixer !== undefined) ? ov.mixer : (existingRec && d.mixer ? d.mixer : (meta.mixer || '')),
        batchKg: (ov && T.isNum(ov.batchKg)) ? ov.batchKg : (existingRec && T.isNum(d.batchKg) ? d.batchKg : (T.isNum(meta.batchKg) ? meta.batchKg : null)),
        batchCount: (ov && T.isNum(ov.batchCount)) ? ov.batchCount : (existingRec && T.isNum(d.batchCount) ? d.batchCount : (T.isNum(meta.batchCount) ? meta.batchCount : null)),
        mixerFillPct: (ov && T.isNum(ov.mixerFillPct)) ? ov.mixerFillPct : (existingRec && T.isNum(d.mixerFillPct) ? d.mixerFillPct : (T.isNum(meta.mixerFillPct) ? meta.mixerFillPct : null)),
        mixerFillMinPct: (ov && T.isNum(ov.mixerFillMinPct)) ? ov.mixerFillMinPct : (existingRec && T.isNum(d.mixerFillMinPct) ? d.mixerFillMinPct : (T.isNum(meta.mixerFillMinPct) ? meta.mixerFillMinPct : null)),
        mixerFillMaxPct: (ov && T.isNum(ov.mixerFillMaxPct)) ? ov.mixerFillMaxPct : (existingRec && T.isNum(d.mixerFillMaxPct) ? d.mixerFillMaxPct : (T.isNum(meta.mixerFillMaxPct) ? meta.mixerFillMaxPct : null)),
        dm: dm,
        dmHint: dmHint,
        ref: (existingRec && T.isNum(d.ref)) ? d.ref : null,
        refdm: (existingRec && T.isNum(d.refdm)) ? d.refdm : null,
        comment: existingRec ? (d.comment || '') : ''
      };
    };

    var sortSheetRows = function (rows, curSt) {
      var order = {};
      (curSt.groups || []).forEach(function (g, i) { order[g] = i; });
      rows.sort(function (a, b) {
        var ia = Object.prototype.hasOwnProperty.call(order, a.group) ? order[a.group] : 999999;
        var ib = Object.prototype.hasOwnProperty.call(order, b.group) ? order[b.group] : 999999;
        if (ia !== ib) return ia - ib;
        return String(a.group || '').localeCompare(String(b.group || ''), 'ru');
      });
    };

    var initSheetForDate = function (date) {
      var rows = [];
      recs.forEach(function (r) {
        if ((r.data || {}).date === date && (r.data || {}).group) {
          rows.push(makeSheetRow(r.data.group, date, r, null));
        }
      });
      sortSheetRows(rows, st);
      intakeSheetState = {
        date: date,
        rows: rows,
        unmapped: [],
        keplerGroups: [],
        batches: keplerDayBatches[date] || [],
        totalUnloads: 0
      };
    };

    var cur = null, dmManual = false, headsManual = false, prefill = null, tmrDmInfo = null;
    if (sheetMode) {
      var targetDate = C.getWorkDate('intake');
      if (!intakeSheetState || intakeSheetState.date !== targetDate) {
        initSheetForDate(targetDate);
      }
      C.dirtyForm = false;
    } else {
      cur = intakeEdit ? Object.assign({}, S.state.recs[intakeEdit].data) : { date: C.getWorkDate('intake'), group: S.state.lastGroup || '' };
      cur.stage = T.groupTypeFor(cur.group, st);
      dmManual = Boolean(intakeEdit && T.isNum(cur.dm));
      headsManual = Boolean(intakeEdit && T.isNum(cur.heads));
      tmrDmInfo = function () {
        return S.latestTmrDm ? S.latestTmrDm(cur.group, cur.date) : null;
      };
      prefill = function (forceSwap) {
        cur.stage = T.groupTypeFor(cur.group, S.settings());
        if (intakeEdit) return;
        if (!cur.group) {
          if (forceSwap) {
            if (!headsManual) cur.heads = null;
            if (!dmManual) cur.dm = null;
          }
          return;
        }
        var prev = findPrevRec(cur.group, cur.date, '');
        if (!headsManual) cur.heads = (prev && T.isNum(prev.data.heads)) ? prev.data.heads : null;
        if (!dmManual) {
          var tmrInfo = tmrDmInfo();
          if (tmrInfo && T.isNum(tmrInfo.dm)) cur.dm = tmrInfo.dm;
          else if (prev && T.isNum(prev.data.dm)) cur.dm = prev.data.dm;
          else cur.dm = null;
        }
      };
      prefill(false);
      C.dirtyForm = false;
    }

    var modeBarHtml = !intakeEdit ? '<div class="seg" id="i-mode-seg" style="max-width:340px">' +
      '<button type="button" data-imode="sheet"' + (sheetMode ? ' class="is-on"' : '') + '>Суточная ведомость</button>' +
      '<button type="button" data-imode="single"' + (!sheetMode ? ' class="is-on"' : '') + '>Одна группа</button></div>' : '';

    var headHtml = '<div class="page-head"><div><h1>Потребление</h1><p>' +
      (sheetMode ? 'Раздачи за сутки из Kepler и утренние остатки с кормового стола в одной таблице.'
        : 'Одна запись — одна группа за сутки. Считается сухое вещество на голову.') +
      '</p></div><div class="actions">' + modeBarHtml +
      (recs.length ? '<button class="btn btn-sm only-phone" type="button" id="i-jump">К записям ↓</button>' : '') +
      '</div></div>';

    if (sheetMode) {
      vEl.innerHTML = headHtml +
        '<div class="card" id="is-card"></div>' +
        '<div class="card" id="i-list-card"></div>';
    } else {
      vEl.innerHTML = headHtml +
        '<div class="grid cols"><div><div class="card"><h2>' + (intakeEdit ? 'Правка записи' : 'Новая запись') + '</h2><div class="fields">' +
        '<label class="field"><span>Дата</span><input type="date" id="i-date" value="' + esc(cur.date) + '"></label>' +
        '<div class="field"><div class="field-top"><span>Группа</span><span class="muted small" id="i-gtype-info">' + esc(C.groupTypeBadge(cur.group, st, 'intake')) + '</span></div><select id="i-group">' + options(st.groups, cur.group, '— группа —', 'новая группа') + '</select></div>' +
        '<label class="field"><span>Голов</span><input type="text" inputmode="numeric" data-i="heads" value="' + show(cur.heads) + '"></label>' +
        '<label class="field"><span>Роздано за сутки, кг</span><input type="text" inputmode="decimal" data-i="fed" value="' + show(cur.fed) + '"></label>' +
        '<div class="field"><div class="field-top"><span>СВ корма, %</span><button type="button" class="link-pill" id="i-dm-tmr" hidden></button></div><input type="text" inputmode="decimal" data-i="dm" value="' + show(cur.dm) + '"></div>' +
        '<label class="field"><span>Остатки, кг</span><input type="text" inputmode="decimal" data-i="ref" value="' + show(cur.ref) + '" placeholder="нет — 0"></label>' +
        '<label class="field"><span>СВ остатков, %</span><input type="text" inputmode="decimal" data-i="refdm" value="' + show(cur.refdm) + '" placeholder="как у корма"></label>' +
        '<label class="field"><span>Миксер</span><select id="i-mixer">' + C.mixerOptionsHtml(st, cur.mixer) + '</select></label>' +
        '<label class="field"><span>Масса замеса, кг</span><input type="text" inputmode="decimal" data-i="batchKg" value="' + show(cur.batchKg) + '" placeholder="весь замес (даже на 2–3 гр.)"></label>' +
        '<label class="field"><span>Загрузка миксера, %</span><input type="text" inputmode="decimal" data-i="mixerFillPct" value="' + show(cur.mixerFillPct) + '" placeholder="авто по миксеру"></label>' +
        '<label class="field"><span>Комментарий</span><input type="text" id="i-comment" value="' + esc(cur.comment || '') + '"></label></div>' +
        '<div class="actions" style="margin-top:14px"><button class="btn btn-primary" type="button" id="i-save">Сохранить</button>' +
        (intakeEdit ? '<button class="btn" type="button" id="i-cancel">Отмена</button><button class="btn btn-danger" type="button" id="i-del">Удалить</button>' : '') + '</div></div></div>' +
        '<aside><div class="card live"><h2>Получается</h2><div id="i-live"></div></div></aside></div>' +
        '<div class="card" id="i-list-card"></div>';
    }

    $$('[data-imode]', vEl).forEach(function (btn) {
      btn.onclick = function () {
        var nextM = btn.dataset.imode;
        if (nextM === intakeMode) return;
        if (C.dirtyForm && !confirm('Есть несохранённые изменения. Переключить режим без сохранения?')) return;
        intakeMode = nextM;
        C.dirtyForm = false;
        viewIntake();
      };
    });

    var renderList = function () {
      var listCard = $('#i-list-card');
      if (!listCard) return;
      var curFiltered = C.filters.intake ? allCalc.filter(function (x) { return x.calc.row.group === C.filters.intake; }) : allCalc;
      var curShown = curFiltered.slice(0, intakeLimit);
      listCard.innerHTML = '<div class="card-head"><h2>Записи <small>показано ' + curShown.length + ' из ' + curFiltered.length + '</small></h2>' +
        '<select id="i-fgroup" aria-label="Фильтр по группе">' + options(groupsSeen, C.filters.intake, 'все группы') + '</select></div>' +
        (curShown.length ? '<div class="tbl-wrap"><table><thead><tr><th>Дата</th><th class="l">Группа</th><th>Голов</th><th>Роздано, кг</th><th>Остаток, %</th><th>СВ/гол, кг</th><th>Среднее 7 дн.</th><th>Откл., %</th><th>Миксер, %</th><th class="l">Остатки</th><th></th></tr></thead><tbody>' +
          curShown.map(function (it) {
            var c = it.calc, devShown = T.isNum(c.effDev) ? c.effDev : c.dev, baseShown = c.prevCnt >= 2 ? c.prevAvg7 : c.avg7;
            var mf = c.mixerFill;
            var mfCell = mf ? ('<span class="tag ' + mf.level + '" title="' + esc((mf.mixer ? mf.mixer + ': ' : '') + (mf.batchKg ? T.fmt(mf.batchKg, 0) + ' кг · ' : '') + mf.label) + '">' + T.fmt(mf.pct, 0) + '\u00A0%</span>') : '<span class="muted">—</span>';
            return '<tr><td>' + esc(T.ruDate(c.row.date)) + '</td><td class="l">' + esc(c.row.group) + '</td><td>' + show(c.row.heads) + '</td><td>' + show(c.row.fed) + '</td><td>' + T.fix(c.refpct, 1) + '</td><td><b>' +
              (T.isNum(c.dmi) ? T.fix(c.dmi, 1) : '<span class="muted">роздано ' + T.fix(c.feddm, 1) + '</span>') + '</b></td><td>' + T.fix(baseShown, 1) + '</td><td>' + T.signed(devShown, 1) + '</td><td>' + mfCell + '</td><td class="l">' +
              (c.verdict ? tag(c.verdict) : '<span class="muted small">' + esc(c.check) + '</span>') + '</td><td><button class="btn btn-sm" type="button" data-edit="' + esc(it.id) + '">Изменить</button></td></tr>';
          }).join('') + '</tbody></table></div>' +
          (curFiltered.length > curShown.length ? '<button class="btn btn-block" type="button" id="i-more" style="margin-top:10px">Показать ещё (+60, осталось ' + (curFiltered.length - curShown.length) + ')</button>' : '')
          : '<div class="empty"><b>Записей пока нет</b>Внесите раздачу и остатки за сутки.</div>');
      $('#i-fgroup').onchange = function (e) { C.filters.intake = e.target.value; intakeLimit = 60; renderList(); };
      if ($('#i-more')) $('#i-more').onclick = function () { intakeLimit += 60; renderList(); };
      $$('[data-edit]', listCard).forEach(function (b) {
        b.onclick = function () {
          if (C.dirtyForm && !confirm('Есть несохранённые изменения. Перейти к другой записи без сохранения?')) return;
          intakeEdit = b.dataset.edit;
          intakeMode = 'single';
          viewIntake();
          root.scrollTo(0, 0);
        };
      });
    };

    if (sheetMode) {
      var renderSheetCard = function () {
        var card = $('#is-card');
        if (!card) return;
        st = S.settings();
        var sDate = intakeSheetState.date;
        var rows = intakeSheetState.rows;
        var unmapped = intakeSheetState.unmapped || [];
        var keplerOn = Boolean(S.state.info && S.state.info.kepler);
        var calcRow = function (rw) {
          return T.intakeCalc({
            date: sDate,
            group: rw.group,
            stage: T.groupTypeFor(rw.group, st),
            heads: rw.heads,
            fed: rw.fed,
            dm: rw.dm,
            ref: rw.ref,
            refdm: rw.refdm,
            mixer: rw.mixer || '',
            batchKg: rw.batchKg,
            batchCount: rw.batchCount,
            mixerFillPct: rw.mixerFillPct,
            mixerFillMinPct: rw.mixerFillMinPct,
            mixerFillMaxPct: rw.mixerFillMaxPct
          }, st);
        };
        var rowOutcomeCells = function (rw, c) {
          var pctCell = '<span class="muted">—</span>';
          var dmiCell = '<span class="muted">—</span>';
          if (c.valid) {
            if (T.isNum(c.refpct)) {
              pctCell = '<b>' + T.fix(c.refpct, 1) + '\u00A0%</b> ' + tag(c.verdict);
              dmiCell = '<b>' + T.fix(c.dmi, 1) + '</b>';
            } else {
              pctCell = '<span class="muted small">ожид. ост.</span>';
              dmiCell = '<span class="muted small">розд. ' + T.fix(c.feddm, 1) + '</span>';
            }
          } else if (T.isNum(rw.fed) && T.isNum(rw.heads)) {
            pctCell = '<span class="small t-bad">' + esc(c.check) + '</span>';
          }
          return { pctCell: pctCell, dmiCell: dmiCell };
        };
        var buildFooterHtml = function () {
          var withFed = 0, withRef = 0, ready = 0;
          rows.forEach(function (rw) {
            if (T.isNum(rw.fed) && rw.fed > 0) withFed++;
            if (T.isNum(rw.ref)) withRef++;
            var emptyRow = rw.fed === null && rw.ref === null && rw.refdm === null && !rw.existingId;
            if (!emptyRow && calcRow(rw).valid) ready++;
          });
          return '<span>Групп в ведомости: <b>' + rows.length + '</b> · с раздачей: <b>' + withFed + '</b> · с остатками: <b>' + withRef + '</b> · готовы к сохранению: <b>' + ready + '</b></span>';
        };
        var updateRowUi = function (idx) {
          var rw = rows[idx];
          if (!rw) return;
          var tr = $('tr[data-is-row="' + idx + '"]', card);
          if (!tr) return;
          tr.classList.remove('is-row-err');
          var cells = rowOutcomeCells(rw, calcRow(rw));
          var cPct = $('.is-cell-refpct', tr), cDmi = $('.is-cell-dmi', tr);
          if (cPct) cPct.innerHTML = cells.pctCell;
          if (cDmi) cDmi.innerHTML = cells.dmiCell;
          var footSum = $('#is-summary', card);
          if (footSum) footSum.innerHTML = buildFooterHtml();
        };

        var unmappedHtml = unmapped.length ? '<div class="kp-unmapped-box" id="is-unmapped-box">' +
          '<div><b>Новые группы из Kepler не привязаны (' + unmapped.length + '):</b> ' +
          esc(unmapped.slice(0, 6).map(function (u) { return u.keplerName + ' (' + T.fmt(u.fedKg, 0) + ' кг)'; }).join(', ')) +
          (unmapped.length > 6 ? ' и ещё ' + (unmapped.length - 6) : '') + '</div>' +
          '<div class="actions"><button class="btn btn-sm btn-primary" type="button" id="is-quick-map">Завести в справочник и добавить в ведомость</button>' +
          '<a class="btn btn-sm" href="#/settings">Настройки</a></div></div>' : '';

        var renderMixerFillCell = function (rw) {
          var pct = rw.mixerFillPct;
          if (!T.isNum(pct) && rw.mixer && T.isNum(rw.batchKg) && rw.batchKg > 0) {
            var sp0 = T.mixerSpecFor(rw.mixer, st);
            var fc0 = T.mixerFillCalc(rw.batchKg, sp0.volumeM3, rw.dm, sp0.maxKg, st);
            if (fc0) pct = Math.round(fc0.fillPct * 10) / 10;
          }
          var mfSt = T.isNum(pct) ? T.mixerFillStatus(pct, st) : null;
          var sub = [];
          if (rw.mixer) sub.push(rw.mixer);
          if (T.isNum(rw.batchKg) && rw.batchKg > 0) sub.push(T.fmt(rw.batchKg, 0) + '\u00A0кг');
          if (!mfSt) {
            return sub.length ? ('<span class="muted small">' + esc(sub.join(' · ')) + '</span>') : '<span class="muted">—</span>';
          }
          var pctTxt = T.fmt(pct, 0) + '\u00A0%';
          if (T.isNum(rw.mixerFillMinPct) && T.isNum(rw.mixerFillMaxPct) && Math.abs(rw.mixerFillMaxPct - rw.mixerFillMinPct) >= 3) {
            pctTxt += ' <small>(' + T.fmt(rw.mixerFillMinPct, 0) + '–' + T.fmt(rw.mixerFillMaxPct, 0) + ')</small>';
          }
          return '<span class="tag ' + mfSt.level + '" title="' + esc(mfSt.label) + '">' + pctTxt + '</span>' +
            (sub.length ? '<span class="is-submeta">' + esc(sub.join(' · ')) + '</span>' : '');
        };

        var tblHtml = rows.length ? '<div class="tbl-wrap"><table class="intake-sheet-tbl"><thead><tr>' +
          '<th class="l">Группа</th><th>Голов</th><th>Роздано, кг</th><th>Загрузка микс.</th><th>СВ корма, %</th><th class="is-ref-col">Остатки, кг</th><th>СВ ост., %</th><th class="l">Остаток, %</th><th>СВ/гол, кг</th>' +
          '</tr></thead><tbody>' + rows.map(function (rw, idx) {
          var c = calcRow(rw), cells = rowOutcomeCells(rw, c);
          var badge = C.groupTypeBadge(rw.group, st, 'intake');
          var unloadSub = rw.unloadCount ? ('<span class="is-submeta">' + rw.unloadCount + '\u00A0разд.' + (rw.firstAt && rw.lastAt && rw.firstAt !== rw.lastAt ? (' ' + rw.firstAt + '–' + rw.lastAt) : (rw.firstAt ? ' ' + rw.firstAt : '')) + '</span>') : '';
          var headsSubTxt = '';
          if (T.isNum(rw.headsPrev) && rw.headsPrev !== rw.heads) {
            headsSubTxt = 'Kepler · было ' + rw.headsPrev;
          } else if (rw.headsSource === 'snapshot' || rw.headsSource === 'leftovers') {
            headsSubTxt = 'на ' + shortDate(sDate);
          } else if (rw.headsSource === 'current') {
            headsSubTxt = 'тек. справ.';
          }
          var headsSub = headsSubTxt ? ('<span class="is-submeta is-heads-sub">' + esc(headsSubTxt) + '</span>') : '<span class="is-submeta is-heads-sub"></span>';
          var dmSub = rw.dmHint ? ('<span class="is-submeta">' + esc(rw.dmHint) + '</span>') : '';
          return '<tr data-is-row="' + idx + '">' +
            '<td class="l is-grp-cell"><b>' + esc(rw.group) + '</b><small>' + esc(badge) + '</small></td>' +
            '<td><input type="text" inputmode="numeric" class="is-inp" data-is-idx="' + idx + '" data-is-field="heads" value="' + show(rw.heads) + '" aria-label="Голов ' + esc(rw.group) + '">' + headsSub + '</td>' +
            '<td><input type="text" inputmode="decimal" class="is-inp is-inp-wide" data-is-idx="' + idx + '" data-is-field="fed" value="' + show(rw.fed) + '" aria-label="Роздано кг ' + esc(rw.group) + '">' + unloadSub + '</td>' +
            '<td>' + renderMixerFillCell(rw) + '</td>' +
            '<td><input type="text" inputmode="decimal" class="is-inp" data-is-idx="' + idx + '" data-is-field="dm" value="' + show(rw.dm) + '" placeholder="СВ %" aria-label="СВ корма % ' + esc(rw.group) + '">' + dmSub + '</td>' +
            '<td class="is-ref-col"><input type="text" inputmode="decimal" class="is-inp is-inp-wide is-inp-ref" data-is-idx="' + idx + '" data-is-field="ref" value="' + show(rw.ref) + '" placeholder="остатки" aria-label="Остатки кг ' + esc(rw.group) + '"></td>' +
            '<td><input type="text" inputmode="decimal" class="is-inp" data-is-idx="' + idx + '" data-is-field="refdm" value="' + show(rw.refdm) + '" placeholder="= корм" aria-label="СВ остатков % ' + esc(rw.group) + '"></td>' +
            '<td class="l is-cell-refpct">' + cells.pctCell + '</td>' +
            '<td class="is-cell-dmi">' + cells.dmiCell + '</td>' +
            '</tr>';
        }).join('') + '</tbody></table></div>' +
          '<div class="intake-sheet-foot"><div class="small muted" id="is-summary">' + buildFooterHtml() + '</div>' +
          '<div class="actions"><button class="btn btn-primary" type="button" id="is-save">Сохранить ведомость за сутки</button></div></div>'
          : '<div class="empty"><b>Ведомость за ' + esc(T.ruDate(sDate)) + ' пока пуста</b>' +
            (keplerOn ? 'Нажмите «Подтянуть раздачи из Kepler», чтобы загрузить суточные раздачи и поголовье, или добавьте все группы вручную.'
              : 'Подключите Kepler в <a href="#/settings">Настройках</a> для автозагрузки раздач или нажмите «＋ Все группы стада».') + '</div>';

        var batches = intakeSheetState.batches || [];
        var mixerDayHtml = '';
        if (batches.length) {
          var byMx = {};
          batches.forEach(function (b) {
            var mn = b.mixerName || 'Без миксера';
            if (!byMx[mn]) byMx[mn] = { name: mn, cnt: 0, pcts: [], bad: 0, warn: 0 };
            byMx[mn].cnt++;
            var pVal = b.fillPct;
            if (!T.isNum(pVal) && b.mixerName && b.batchKg > 0) {
              var spB = T.mixerSpecFor(b.mixerName, st);
              var fcB = T.mixerFillCalc(b.batchKg, spB.volumeM3, null, spB.maxKg, st);
              if (fcB) pVal = Math.round(fcB.fillPct * 10) / 10;
            }
            if (T.isNum(pVal)) {
              byMx[mn].pcts.push(pVal);
              var stB = T.mixerFillStatus(pVal, st);
              if (stB && stB.level === 'bad') byMx[mn].bad++;
              else if (stB && stB.level === 'warn') byMx[mn].warn++;
            }
          });
          var chips = Object.keys(byMx).map(function (mn) {
            var info = byMx[mn];
            var avgP = info.pcts.length ? T.mean(info.pcts) : null;
            var stMx = T.isNum(avgP) ? T.mixerFillStatus(avgP, st) : null;
            var clsTag = info.bad ? 'bad' : (info.warn ? 'warn' : (stMx ? stMx.level : ''));
            var rng = info.pcts.length > 1 ? (' (' + T.fmt(Math.min.apply(null, info.pcts), 0) + '–' + T.fmt(Math.max.apply(null, info.pcts), 0) + ')') : '';
            return '<span class="mixer-day-chip"><b>' + esc(mn) + '</b> · ' + info.cnt + '\u00A0зам.' +
              (T.isNum(avgP) ? (' · ср. <span class="tag ' + clsTag + '">' + T.fmt(avgP, 0) + '\u00A0%' + rng + '</span>') : '') + '</span>';
          }).join('');
          var batchRowsHtml = batches.map(function (b) {
            var pVal = b.fillPct;
            if (!T.isNum(pVal) && b.mixerName && b.batchKg > 0) {
              var spB = T.mixerSpecFor(b.mixerName, st);
              var fcB = T.mixerFillCalc(b.batchKg, spB.volumeM3, null, spB.maxKg, st);
              if (fcB) pVal = Math.round(fcB.fillPct * 10) / 10;
            }
            var stB = T.isNum(pVal) ? T.mixerFillStatus(pVal, st) : null;
            return '<tr><td class="l">' + esc(b.firstAt || '—') + '</td><td class="l"><b>' + esc(b.mixerName || '—') + '</b></td>' +
              '<td>' + T.fmt(b.batchKg, 0) + '</td><td>' + (b.payloadKg ? T.fmt(b.payloadKg, 0) : (b.mixerName && T.mixerMaxKgFor(b.mixerName, st) ? T.fmt(T.mixerMaxKgFor(b.mixerName, st), 0) : '—')) + '</td>' +
              '<td>' + (stB ? ('<span class="tag ' + stB.level + '">' + T.fmt(pVal, 0) + '\u00A0% · ' + esc(stB.label) + '</span>') : '—') + '</td>' +
              '<td class="l small">' + esc((b.groupNames || []).join(', ')) + '</td></tr>';
          }).join('');
          mixerDayHtml = '<div class="mixer-day-bar"><span><b>Вертикальные миксеры:</b></span>' + chips + '</div>' +
            '<details class="more" style="margin-top:8px"><summary>Замесы миксеров из Kepler за ' + esc(T.ruDate(sDate)) + ' (' + batches.length + ')</summary>' +
            '<div class="tbl-wrap" style="margin-top:8px"><table><thead><tr><th class="l">Время</th><th class="l">Миксер</th><th>Замес, кг</th><th>Макс., кг</th><th>Загрузка</th><th class="l">Группы в замесе</th></tr></thead><tbody>' +
            batchRowsHtml + '</tbody></table></div>' +
            '<p class="small muted" style="margin:6px 0 0">Оптимально для вертикальных миксеров: <b>40–85 %</b> (60–85 % оптимум; &lt; 30 % недогруз, &gt; 95 % перегруз). Если один замес раздан нескольким группам, его % загрузки прописывается в каждую из них.</p></details>';
        }

        card.innerHTML = '<div class="intake-sheet-bar">' +
          '<div class="intake-sheet-ctrl">' +
          '<label class="field" style="width:165px"><span>Дата кормовых суток</span><input type="date" id="is-date" value="' + esc(sDate) + '"></label>' +
          '<button class="btn ' + (keplerOn ? 'btn-primary' : '') + '" type="button" id="is-pull">Подтянуть раздачи из Kepler</button>' +
          '<button class="btn" type="button" id="is-fill-groups">＋ Все группы стада</button>' +
          '</div>' +
          (rows.length ? '<div class="intake-sheet-bulk">' +
            '<input type="text" inputmode="decimal" id="is-bulk-dm" placeholder="СВ %" aria-label="СВ корма для пустых строк, %">' +
            '<button class="btn btn-sm" type="button" id="is-apply-dm">Заполнить пустые СВ</button>' +
            '</div>' : '') +
          '</div>' + unmappedHtml + tblHtml + mixerDayHtml;

        $('#is-date', card).onchange = function (e) {
          var nextD = e.target.value;
          if (!nextD || nextD === intakeSheetState.date) return;
          if (C.dirtyForm && !confirm('Есть несохранённые данные в ведомости. Перейти к дате ' + T.ruDate(nextD) + ' без сохранения?')) {
            e.target.value = intakeSheetState.date;
            return;
          }
          C.setWorkDate('intake', nextD);
          C.dirtyForm = false;
          initSheetForDate(nextD);
          renderSheetCard();
        };

        var applyKeplerItemsToSheet = function (items, batches, curSt, dateIso) {
          var batchMap = {};
          (batches || []).forEach(function (b) { if (b && b.processId) batchMap[b.processId] = b; });
          var byLocal = {}, stillUnmapped = [];
          (items || []).forEach(function (it) {
            var m = (curSt.keplerGroups || {})[it.groupId];
            var target = '';
            if (m) {
              if (m.enabled === false) return;
              target = m.localGroup || T.matchKeplerGroupToLocal(it.keplerName, curSt.groups);
            } else {
              if (T.isKeplerWarehouseName(it.keplerName)) return;
              target = T.matchKeplerGroupToLocal(it.keplerName, curSt.groups);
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
                bodiesDated: true,
                bodiesHasCurrent: false,
                bodiesHasLeftovers: false,
                bodiesHasAny: false,
                bodiesSource: '',
                unloadCount: 0,
                firstAt: it.firstAt || '',
                lastAt: it.lastAt || '',
                processIds: [],
                fallbackMixers: [],
                fallbackFills: [],
                fallbackBatchKgs: []
              };
            }
            var ag = byLocal[target];
            ag.fedKg = Math.round((ag.fedKg + (T.isNum(it.fedKg) ? it.fedKg : 0)) * 10) / 10;
            ag.unloadCount += it.unloadCount || 0;
            if (T.isNum(it.bodies) && it.bodies > 0) {
              ag.bodies = (ag.bodies || 0) + Math.round(it.bodies);
              ag.bodiesHasAny = true;
              var bSrc = it.bodiesSource || 'current';
              if (bSrc === 'leftovers') ag.bodiesHasLeftovers = true;
              else if (bSrc !== 'snapshot') ag.bodiesHasCurrent = true;
            }
            if (it.firstAt && (!ag.firstAt || it.firstAt < ag.firstAt)) ag.firstAt = it.firstAt;
            if (it.lastAt && (!ag.lastAt || it.lastAt > ag.lastAt)) ag.lastAt = it.lastAt;
            if (Array.isArray(it.processIds)) {
              it.processIds.forEach(function (pid) { if (pid && ag.processIds.indexOf(pid) < 0) ag.processIds.push(pid); });
            }
            if (it.mixer) ag.fallbackMixers.push(it.mixer);
            if (T.isNum(it.mixerFillPct)) ag.fallbackFills.push(it.mixerFillPct);
            if (T.isNum(it.batchKg)) ag.fallbackBatchKgs.push(it.batchKg);
          });

          if (!keplerPullMeta[dateIso]) keplerPullMeta[dateIso] = {};
          var rowMap = {};
          intakeSheetState.rows.forEach(function (rw) { rowMap[rw.group] = rw; });
          var updatedCount = 0, headsChanged = 0, fallbackCurrent = 0;
          Object.keys(byLocal).forEach(function (grp) {
            var ag = byLocal[grp];
            ag.bodiesDated = ag.bodiesHasAny && !ag.bodiesHasCurrent;
            ag.bodiesSource = !ag.bodiesHasAny ? '' : (ag.bodiesHasCurrent ? 'current' : (ag.bodiesHasLeftovers ? 'leftovers' : 'snapshot'));
            var bObjs = ag.processIds.map(function (pid) { return batchMap[pid]; }).filter(Boolean);
            var mNames = [], fills = [], bkgs = [];
            bObjs.forEach(function (bo) {
              if (bo.mixerName && mNames.indexOf(bo.mixerName) < 0) mNames.push(bo.mixerName);
              if (T.isNum(bo.batchKg) && bo.batchKg > 0) bkgs.push(bo.batchKg);
              var fPct = bo.fillPct;
              if (!T.isNum(fPct) && bo.mixerName && T.isNum(bo.batchKg) && bo.batchKg > 0) {
                var spB = T.mixerSpecFor(bo.mixerName, curSt);
                var fcB = T.mixerFillCalc(bo.batchKg, spB.volumeM3, null, spB.maxKg, curSt);
                if (fcB) fPct = Math.round(fcB.fillPct * 10) / 10;
              }
              if (T.isNum(fPct) && fPct > 0) fills.push(fPct);
            });
            if (!mNames.length && ag.fallbackMixers.length) mNames = ag.fallbackMixers.filter(function (x, i, a) { return a.indexOf(x) === i; });
            if (!bkgs.length && ag.fallbackBatchKgs.length) bkgs = ag.fallbackBatchKgs;
            if (!fills.length && ag.fallbackFills.length) fills = ag.fallbackFills;
            ag.mixer = mNames.join(', ');
            ag.batchCount = bObjs.length || (ag.fallbackBatchKgs.length || 0);
            ag.batchKg = bkgs.length ? Math.round(T.mean(bkgs) * 10) / 10 : null;
            ag.mixerFillPct = fills.length ? Math.round(T.mean(fills) * 10) / 10 : null;
            ag.mixerFillMinPct = fills.length ? Math.min.apply(null, fills) : null;
            ag.mixerFillMaxPct = fills.length ? Math.max.apply(null, fills) : null;

            keplerPullMeta[dateIso][grp] = {
              unloadCount: ag.unloadCount, firstAt: ag.firstAt, lastAt: ag.lastAt,
              mixer: ag.mixer, batchKg: ag.batchKg, batchCount: ag.batchCount,
              mixerFillPct: ag.mixerFillPct, mixerFillMinPct: ag.mixerFillMinPct, mixerFillMaxPct: ag.mixerFillMaxPct,
              bodiesSource: ag.bodiesSource
            };
            var existingRow = rowMap[grp];
            if (existingRow) {
              // Не затираем остатки, СВ и отредактированное вручную в текущей сессии поголовье.
              existingRow.fed = ag.fedKg;
              existingRow.unloadCount = ag.unloadCount;
              existingRow.firstAt = ag.firstAt;
              existingRow.lastAt = ag.lastAt;
              if (ag.mixer) existingRow.mixer = ag.mixer;
              if (T.isNum(ag.batchKg)) existingRow.batchKg = ag.batchKg;
              if (T.isNum(ag.batchCount) && ag.batchCount > 0) existingRow.batchCount = ag.batchCount;
              if (T.isNum(ag.mixerFillPct)) {
                existingRow.mixerFillPct = ag.mixerFillPct;
                existingRow.mixerFillMinPct = ag.mixerFillMinPct;
                existingRow.mixerFillMaxPct = ag.mixerFillMaxPct;
              }
              if (!existingRow.headsEdited && T.isNum(ag.bodies) && ag.bodies > 0) {
                if (ag.bodiesDated || !existingRow.existingId) {
                  var prevH = existingRow.heads;
                  if (existingRow.existingId && T.isNum(prevH) && prevH !== ag.bodies) {
                    if (!T.isNum(existingRow.headsPrev)) existingRow.headsPrev = prevH;
                    headsChanged++;
                  }
                  existingRow.heads = ag.bodies;
                  existingRow.headsSource = ag.bodiesSource;
                  if (ag.bodiesSource === 'current') fallbackCurrent++;
                }
              }
            } else {
              var dbRec = findDayRec(dateIso, grp);
              var nr = makeSheetRow(grp, dateIso, dbRec, ag);
              if (T.isNum(nr.headsPrev) && nr.headsPrev !== nr.heads) headsChanged++;
              if (nr.headsSource === 'current') fallbackCurrent++;
              intakeSheetState.rows.push(nr);
              rowMap[grp] = nr;
            }
            updatedCount++;
          });
          sortSheetRows(intakeSheetState.rows, curSt);
          intakeSheetState.unmapped = stillUnmapped;
          return { updated: updatedCount, headsChanged: headsChanged, fallbackCurrent: fallbackCurrent };
        };

        $('#is-pull', card).onclick = function () {
          var btn = $('#is-pull', card);
          var reqDate = intakeSheetState.date;
          var seq = root.App && root.App.renderSeq ? root.App.renderSeq() : 0;
          btn.disabled = true;
          btn.textContent = 'Загружаю из Kepler…';
          S.api('/api/kepler/unloads?date=' + encodeURIComponent(reqDate)).then(function (res) {
            if (root.App && root.App.renderSeq && root.App.renderSeq() !== seq) return;
            if (!intakeSheetState || intakeSheetState.date !== reqDate) return;
            if (Array.isArray(res.mixers) && res.mixers.length) S.syncKeplerMixers(res.mixers);
            st = S.settings();
            intakeSheetState.keplerGroups = res.groups || [];
            intakeSheetState.batches = res.batches || [];
            keplerDayBatches[reqDate] = intakeSheetState.batches;
            intakeSheetState.totalUnloads = res.totalUnloads || 0;
            var pullStat = applyKeplerItemsToSheet(res.items || [], res.batches || [], st, reqDate);
            var cnt = pullStat.updated;
            if (cnt > 0) C.dirtyForm = true;
            renderSheetCard();
            if (!(res.items || []).length) {
              S.toast('За ' + T.ruDate(reqDate) + ' в Kepler нет раздач');
            } else if (cnt > 0 && intakeSheetState.unmapped.length) {
              S.toast('Подтянуто групп: ' + cnt + ' · непривязанных: ' + intakeSheetState.unmapped.length);
            } else if (cnt > 0) {
              S.toast('Подтянуто раздач за ' + T.ruDate(reqDate) + ': групп ' + cnt +
                (intakeSheetState.batches.length ? ' · замесов ' + intakeSheetState.batches.length : '') +
                (pullStat.headsChanged ? ' · обновл. голов: ' + pullStat.headsChanged : '') +
                (pullStat.fallbackCurrent ? ' · для ' + pullStat.fallbackCurrent + ' гр. тек. справочник' : ''));
            } else if (intakeSheetState.unmapped.length) {
              S.toast('В Kepler найдено новых групп: ' + intakeSheetState.unmapped.length + ' — нажмите кнопку над таблицей');
            } else {
              S.toast('Активных групп с раздачами за ' + T.ruDate(reqDate) + ' не найдено');
            }
          }).catch(function (e) {
            if (root.App && root.App.renderSeq && root.App.renderSeq() !== seq) return;
            btn.disabled = false;
            btn.textContent = 'Подтянуть раздачи из Kepler';
            S.toast(e.message || 'Не удалось получить раздачи из Kepler');
          });
        };

        if ($('#is-quick-map', card)) {
          $('#is-quick-map', card).onclick = function () {
            st = S.settings();
            var dirGroups = intakeSheetState.keplerGroups || [];
            var mapObj = Object.assign({}, st.keplerGroups || {});
            dirGroups.forEach(function (g) {
              if (mapObj[g.id]) return;
              var isWh = T.isKeplerWarehouseName(g.name) || g.archived;
              mapObj[g.id] = {
                name: g.name,
                localGroup: isWh ? '' : (T.matchKeplerGroupToLocal(g.name, st.groups) || '__self'),
                enabled: !isWh
              };
            });
            (intakeSheetState.unmapped || []).forEach(function (u) {
              if (T.isKeplerWarehouseName(u.keplerName)) return;
              mapObj[u.groupId] = {
                name: u.keplerName,
                localGroup: T.matchKeplerGroupToLocal(u.keplerName, st.groups) || '__self',
                enabled: true
              };
            });
            var mRes = S.saveKeplerMapping(mapObj, false);
            var stAfter = S.settings();
            var qStat = applyKeplerItemsToSheet(intakeSheetState.unmapped || [], intakeSheetState.batches || [], stAfter, intakeSheetState.date);
            var addedRows = qStat.updated;
            if (addedRows > 0) C.dirtyForm = true;
            S.toast('Добавлено групп: ' + mRes.addedGroups + ' · перенесено в ведомость: ' + addedRows);
            renderSheetCard();
          };
        }

        $('#is-fill-groups', card).onclick = function () {
          st = S.settings();
          if (!st.groups.length) {
            S.toast('В справочнике пока нет групп — добавьте их в Настройках');
            return;
          }
          var seen = {};
          intakeSheetState.rows.forEach(function (rw) { seen[rw.group] = true; });
          var added = 0;
          st.groups.forEach(function (grp) {
            if (!seen[grp]) {
              intakeSheetState.rows.push(makeSheetRow(grp, intakeSheetState.date, findDayRec(intakeSheetState.date, grp), null));
              seen[grp] = true;
              added++;
            }
          });
          if (!added) {
            S.toast('Все группы стада уже есть в таблице');
            return;
          }
          sortSheetRows(intakeSheetState.rows, st);
          C.dirtyForm = true;
          renderSheetCard();
        };

        if ($('#is-apply-dm', card)) {
          $('#is-apply-dm', card).onclick = function () {
            var val = num($('#is-bulk-dm', card).value);
            if (val === null || val <= 0 || val > 100) {
              S.toast('Укажите корректное СВ корма (от 0 до 100 %)');
              return;
            }
            var filled = 0;
            intakeSheetState.rows.forEach(function (rw, idx) {
              if (!T.isNum(rw.dm)) {
                rw.dm = val;
                rw.dmHint = 'общ.';
                filled++;
                var inp = $('input[data-is-idx="' + idx + '"][data-is-field="dm"]', card);
                if (inp) inp.value = show(val);
                updateRowUi(idx);
              }
            });
            if (filled) {
              C.dirtyForm = true;
              S.toast('СВ ' + T.fmt(val, 1) + ' % проставлено в строках: ' + filled);
            } else {
              S.toast('Пустых полей СВ нет');
            }
          };
        }

        $$('[data-is-field]', card).forEach(function (inp) {
          inp.oninput = function () {
            var idx = +inp.dataset.isIdx, field = inp.dataset.isField;
            var rw = rows[idx];
            if (!rw) return;
            rw[field] = num(inp.value);
            if (field === 'heads') {
              rw.headsEdited = inp.value.trim() !== '';
              rw.headsSource = '';
              rw.headsPrev = null;
              var trH = $('tr[data-is-row="' + idx + '"]', card);
              var hSub = trH && $('.is-heads-sub', trH);
              if (hSub) hSub.textContent = '';
            }
            if (field === 'dm') rw.dmHint = '';
            C.dirtyForm = true;
            updateRowUi(idx);
          };
          inp.onkeydown = function (e) {
            if (e.key !== 'Enter' && e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
            e.preventDefault();
            var idx = +inp.dataset.isIdx, field = inp.dataset.isField;
            var nextIdx = e.key === 'ArrowUp' ? idx - 1 : idx + 1;
            var targetInp = $('input[data-is-idx="' + nextIdx + '"][data-is-field="' + field + '"]', card);
            if (targetInp) {
              targetInp.focus();
              targetInp.select();
            }
          };
        });

        if ($('#is-save', card)) {
          $('#is-save', card).onclick = function () {
            st = S.settings();
            $$('.is-row-err', card).forEach(function (el) { el.classList.remove('is-row-err'); });
            var batch = [], errRow = null;
            for (var i = 0; i < rows.length; i++) {
              var rw = rows[i];
              var emptyRow = rw.fed === null && rw.ref === null && rw.refdm === null && !rw.existingId;
              if (emptyRow) continue;
              var recData = {
                date: sDate,
                group: rw.group,
                stage: T.groupTypeFor(rw.group, st),
                heads: rw.heads,
                fed: rw.fed,
                dm: rw.dm,
                ref: rw.ref,
                refdm: rw.refdm,
                comment: rw.comment || ''
              };
              if (rw.mixer) recData.mixer = rw.mixer;
              if (T.isNum(rw.batchKg) && rw.batchKg > 0) recData.batchKg = rw.batchKg;
              if (T.isNum(rw.batchCount) && rw.batchCount > 0) recData.batchCount = rw.batchCount;
              if (T.isNum(rw.mixerFillPct) && rw.mixerFillPct > 0) recData.mixerFillPct = rw.mixerFillPct;
              if (T.isNum(rw.mixerFillMinPct) && rw.mixerFillMinPct > 0) recData.mixerFillMinPct = rw.mixerFillMinPct;
              if (T.isNum(rw.mixerFillMaxPct) && rw.mixerFillMaxPct > 0) recData.mixerFillMaxPct = rw.mixerFillMaxPct;
              var c = T.intakeCalc(recData, st);
              if (!c.valid) {
                errRow = { idx: i, rw: rw, msg: c.check };
                break;
              }
              batch.push({
                id: rw.existingId || findDayRec(sDate, rw.group) && findDayRec(sDate, rw.group).id || uid(),
                kind: 'intake',
                data: recData
              });
            }
            if (errRow) {
              var trErr = $('tr[data-is-row="' + errRow.idx + '"]', card);
              if (trErr) trErr.classList.add('is-row-err');
              var focusField = !T.isNum(errRow.rw.heads) || errRow.rw.heads <= 0 ? 'heads'
                : (!T.isNum(errRow.rw.fed) || errRow.rw.fed <= 0 ? 'fed'
                  : (!T.isNum(errRow.rw.dm) || errRow.rw.dm <= 0 || errRow.rw.dm > 100 ? 'dm' : 'ref'));
              var fInp = $('input[data-is-idx="' + errRow.idx + '"][data-is-field="' + focusField + '"]', card);
              if (fInp) { fInp.focus(); fInp.select(); }
              S.toast(errRow.rw.group + ': ' + errRow.msg);
              return;
            }
            if (!batch.length) {
              S.toast('Нет заполненных строк для сохранения');
              return;
            }
            C.setWorkDate('intake', sDate);
            S.saveBatch(batch);
            C.dirtyForm = false;
            intakeSheetState = null;
            S.toast('Сохранено групп: ' + batch.length);
            viewIntake();
          };
        }
      };

      renderSheetCard();
      renderList();
      if ($('#i-jump')) $('#i-jump').onclick = function () { var c = $('#i-list-card'); if (c) c.scrollIntoView({ behavior: 'smooth' }); };
      return;
    }

    var paintGroupType = function () {
      var el = $('#i-gtype-info');
      if (el) el.textContent = C.groupTypeBadge(cur.group, S.settings(), 'intake');
    };

    var live = function () {
      var c = T.intakeCalc(cur, st), el = $('#i-live');
      if (!c.valid) {
        el.innerHTML = '<p class="' + (c.check && cur.group && T.isNum(cur.heads) && T.isNum(cur.fed) ? 't-bad' : 'muted') + '" style="margin:0">' +
          esc(c.check && cur.group && T.isNum(cur.heads) && T.isNum(cur.fed) ? c.check : 'Заполните группу, поголовье, розданный корм и его СВ — здесь появится потребление на голову.') + '</p>';
        return;
      }
      var series = recs.filter(function (r) { return r.id !== intakeEdit; }).map(function (r) { return r.data; }).concat([cur]);
      var cAll = T.intakeAll(series, st).slice(-1)[0] || {};
      var normHint = c.refNorm ? ' <small class="muted">(цель ' + T.fmt(c.refNorm[0], 1) + '–' + T.fmt(c.refNorm[1], 1) + '\u00A0%)</small>' : '';
      el.innerHTML = '<div class="live-row"><span>Потребление СВ</span><b>' + (T.isNum(c.dmi) ? T.fix(c.dmi, 1) + '\u00A0кг на голову' : '—') + '</b></div>' +
        '<div class="live-row"><span>Роздано СВ</span><b>' + T.fix(c.feddm, 1) + '\u00A0кг на голову</b></div>' +
        (T.isNum(c.asfed) ? '<div class="live-row"><span>Съедено корма</span><b>' + T.fix(c.asfed, 1) + '\u00A0кг на голову</b></div>' : '') +
        (T.isNum(c.refpct) ? '<div class="live-row"><span>Остаток' + normHint + '</span><span><b>' + T.fix(c.refpct, 1) + '\u00A0%</b> ' + tag(c.verdict) + '</span></div>' : '') +
        (c.mixerFill ? '<div class="live-row"><span>Загрузка миксера' + (c.mixerFill.mixer ? ' (' + esc(c.mixerFill.mixer) + ')' : '') + '</span><span><b>' + T.fmt(c.mixerFill.pct, 0) + '\u00A0%</b> <span class="tag ' + c.mixerFill.level + '">' + esc(c.mixerFill.label) + '</span></span></div>' : '') +
        (cAll.prevCnt >= 2 && T.isNum(cAll.prevDev) ? '<div class="live-row"><span>К пред. 7\u00A0дням</span><span><b>' + T.signed(cAll.prevDev, 1) + '\u00A0%</b> <small class="muted">(ср. ' + T.fix(cAll.prevAvg7, 1) + '\u00A0кг)</small></span></div>' : '') +
        (c.check !== 'ОК' ? '<p class="small t-warn" style="margin:8px 0 0">' + esc(c.check) + '</p>' : '') +
        (T.isNum(c.refpct) && !T.isNum(cur.refdm) ? '<p class="small muted" style="margin:8px 0 0">СВ остатков принято как у корма. Остатки обычно суше, поэтому потребление слегка завышено.</p>' : '');
    };
    var updateTmrDmBtn = function () {
      var btn = $('#i-dm-tmr');
      if (!btn) return;
      var info = tmrDmInfo();
      if (info) {
        btn.hidden = false;
        btn.textContent = 'Из TMR: ' + T.fmt(info.dm, 1) + '\u00A0% (' + shortDate(info.date) + ')';
        btn.title = 'Подтянуть СВ готового TMR из раздела «' + info.source + '» от ' + T.ruDate(info.date);
      } else {
        btn.hidden = true;
      }
    };
    updateTmrDmBtn();
    $('#i-dm-tmr').onclick = function () {
      var info = tmrDmInfo();
      if (!info) return;
      cur.dm = info.dm;
      dmManual = false;
      var inp = $('[data-i="dm"]', vEl);
      if (inp) inp.value = show(cur.dm);
      C.dirtyForm = true;
      live();
      S.toast('СВ из TMR: ' + T.fmt(info.dm, 1) + ' % (' + T.ruDate(info.date) + ')');
    };
    $('#i-date').onchange = function (e) {
      cur.date = e.target.value;
      if (!intakeEdit && cur.date) C.setWorkDate('intake', cur.date);
      C.dirtyForm = true;
      if (!intakeEdit && (!dmManual || !headsManual)) {
        prefill(true);
        if (!headsManual) {
          var hInp = $('[data-i="heads"]', vEl);
          if (hInp) hInp.value = show(cur.heads);
        }
        if (!dmManual) {
          var dmInp = $('[data-i="dm"]', vEl);
          if (dmInp) dmInp.value = show(cur.dm);
        }
      }
      updateTmrDmBtn();
      live();
    };
    bindSelect($('#i-group'), 'groups', function (v) {
      cur.group = v; S.state.lastGroup = v; S.LS.set('tmr.lastGroup', v);
      C.dirtyForm = true;
      prefill(true);
      paintGroupType();
      if (!headsManual) {
        var hInp = $('[data-i="heads"]', vEl);
        if (hInp) hInp.value = show(cur.heads);
      }
      if (!dmManual) {
        var dInp = $('[data-i="dm"]', vEl);
        if (dInp) dInp.value = show(cur.dm);
      }
      updateTmrDmBtn();
      live();
    });
    var syncSingleMixerPct = function () {
      if (cur.mixer && T.isNum(cur.batchKg) && cur.batchKg > 0) {
        var curSt = S.settings();
        var sp = T.mixerSpecFor(cur.mixer, curSt);
        var fc = T.mixerFillCalc(cur.batchKg, sp.volumeM3, cur.dm, sp.maxKg, curSt);
        if (fc) {
          cur.mixerFillPct = Math.round(fc.fillPct * 10) / 10;
          var pInp = $('[data-i="mixerFillPct"]', vEl);
          if (pInp) pInp.value = show(cur.mixerFillPct);
        }
      }
    };
    if ($('#i-mixer')) {
      bindSelect($('#i-mixer'), 'mixers', function (v) {
        cur.mixer = v;
        C.dirtyForm = true;
        syncSingleMixerPct();
        live();
      });
    }
    $$('[data-i]', vEl).forEach(function (inp) {
      inp.oninput = function () {
        var key = inp.dataset.i;
        cur[key] = num(inp.value);
        if (key === 'dm') dmManual = inp.value.trim() !== '';
        if (key === 'heads') headsManual = inp.value.trim() !== '';
        if (key === 'batchKg') syncSingleMixerPct();
        C.dirtyForm = true;
        live();
      };
    });
    $('#i-comment').oninput = function (e) { cur.comment = e.target.value; C.dirtyForm = true; };
    $('#i-save').onclick = function () {
      st = S.settings();
      cur.stage = T.groupTypeFor(cur.group, st);
      var c = T.intakeCalc(cur, st);
      if (!c.valid) { S.toast(c.check); return; }
      var same = recs.filter(function (r) { return r.data.date === cur.date && r.data.group === cur.group && r.id !== intakeEdit; })[0];
      if (same && !confirm('За ' + T.ruDate(cur.date) + ' по группе «' + cur.group + '» запись уже есть. Заменить её?')) return;
      if (!intakeEdit && cur.date) C.setWorkDate('intake', cur.date);
      var id = intakeEdit || (same ? same.id : uid());
      if (same && intakeEdit) { same.deleted = true; S.save(same); }
      S.save({ id: id, kind: 'intake', data: cur });
      intakeEdit = null;
      C.dirtyForm = false;
      S.toast('Сохранено');
      viewIntake();
    };
    if ($('#i-cancel')) $('#i-cancel').onclick = function () { intakeEdit = null; C.dirtyForm = false; viewIntake(); };
    if ($('#i-del')) $('#i-del').onclick = function () {
      if (!confirm('Удалить запись?')) return;
      var r = S.state.recs[intakeEdit]; r.deleted = true; S.save(r);
      intakeEdit = null; C.dirtyForm = false; viewIntake();
    };
    if ($('#i-jump')) $('#i-jump').onclick = function () { var c = $('#i-list-card'); if (c) c.scrollIntoView({ behavior: 'smooth' }); };
    renderList();
    live();
  }

  V.viewIntake = viewIntake;
})(window);
