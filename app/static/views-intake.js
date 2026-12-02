/* Экран потребления корма и суточной ведомости (Kepler). */
(function (root) {
  'use strict';
  var T = root.TMR, Ch = root.Charts, S = root.Store, U = root.UI, V = root.Views, C = V._;
  var $ = U.$, $$ = U.$$, esc = U.esc, num = U.num, show = U.show, pad2 = U.pad2;
  var todayIso = U.todayIso, shortDate = U.shortDate, uid = U.uid, nbsp = U.nbsp;
  var cls = U.cls, tag = U.tag, cvClass = U.cvClass, options = U.options, bindSelect = U.bindSelect;
  var trays = U.trays, manureTrays = U.manureTrays, sessionItem = U.sessionItem;

  var intakeEdit = null, intakeLimit = 60, intakeMode = 'sheet', intakeSheetState = null, keplerPullMeta = {};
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

    var makeSheetRow = function (group, date, existingRec, ov) {
      var prev = recs.filter(function (r) { return r.data.group === group && (!existingRec || r.id !== existingRec.id); })[0];
      var meta = (keplerPullMeta[date] && keplerPullMeta[date][group]) || {};
      var d = existingRec ? (existingRec.data || {}) : {};
      var dmInfo = autoDmForGroup(group, date, prev);
      var heads = existingRec && T.isNum(d.heads)
        ? d.heads
        : (ov && T.isNum(ov.bodies) ? ov.bodies : (prev && T.isNum(prev.data.heads) ? prev.data.heads : null));
      var fed = (ov && T.isNum(ov.fedKg)) ? ov.fedKg : (existingRec && T.isNum(d.fed) ? d.fed : null);
      var dm = (existingRec && T.isNum(d.dm)) ? d.dm : dmInfo.dm;
      var dmHint = (existingRec && T.isNum(d.dm)) ? '' : dmInfo.hint;
      return {
        existingId: existingRec ? existingRec.id : '',
        group: group,
        heads: heads,
        headsManual: Boolean(existingRec && T.isNum(d.heads)),
        fed: fed,
        unloadCount: (ov && ov.unloadCount) ? ov.unloadCount : (meta.unloadCount || 0),
        firstAt: (ov && ov.firstAt) || meta.firstAt || '',
        lastAt: (ov && ov.lastAt) || meta.lastAt || '',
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
        var prev = recs.filter(function (r) { return r.data.group === cur.group; })[0];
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
        (curShown.length ? '<div class="tbl-wrap"><table><thead><tr><th>Дата</th><th class="l">Группа</th><th>Голов</th><th>Роздано, кг</th><th>Остаток, %</th><th>СВ/гол, кг</th><th>Среднее 7 дн.</th><th>Откл., %</th><th class="l">Остатки</th><th></th></tr></thead><tbody>' +
          curShown.map(function (it) {
            var c = it.calc, devShown = T.isNum(c.effDev) ? c.effDev : c.dev, baseShown = c.prevCnt >= 2 ? c.prevAvg7 : c.avg7;
            return '<tr><td>' + esc(T.ruDate(c.row.date)) + '</td><td class="l">' + esc(c.row.group) + '</td><td>' + show(c.row.heads) + '</td><td>' + show(c.row.fed) + '</td><td>' + T.fix(c.refpct, 1) + '</td><td><b>' +
              (T.isNum(c.dmi) ? T.fix(c.dmi, 1) : '<span class="muted">роздано ' + T.fix(c.feddm, 1) + '</span>') + '</b></td><td>' + T.fix(baseShown, 1) + '</td><td>' + T.signed(devShown, 1) + '</td><td class="l">' +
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
            refdm: rw.refdm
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

        var tblHtml = rows.length ? '<div class="tbl-wrap"><table class="intake-sheet-tbl"><thead><tr>' +
          '<th class="l">Группа</th><th>Голов</th><th>Роздано, кг</th><th>СВ корма, %</th><th class="is-ref-col">Остатки, кг</th><th>СВ ост., %</th><th class="l">Остаток, %</th><th>СВ/гол, кг</th>' +
          '</tr></thead><tbody>' + rows.map(function (rw, idx) {
          var c = calcRow(rw), cells = rowOutcomeCells(rw, c);
          var badge = C.groupTypeBadge(rw.group, st, 'intake');
          var unloadSub = rw.unloadCount ? ('<span class="is-submeta">' + rw.unloadCount + '\u00A0разд.' + (rw.firstAt && rw.lastAt && rw.firstAt !== rw.lastAt ? (' ' + rw.firstAt + '–' + rw.lastAt) : (rw.firstAt ? ' ' + rw.firstAt : '')) + '</span>') : '';
          var dmSub = rw.dmHint ? ('<span class="is-submeta">' + esc(rw.dmHint) + '</span>') : '';
          return '<tr data-is-row="' + idx + '">' +
            '<td class="l is-grp-cell"><b>' + esc(rw.group) + '</b><small>' + esc(badge) + '</small></td>' +
            '<td><input type="text" inputmode="numeric" class="is-inp" data-is-idx="' + idx + '" data-is-field="heads" value="' + show(rw.heads) + '" aria-label="Голов ' + esc(rw.group) + '"></td>' +
            '<td><input type="text" inputmode="decimal" class="is-inp is-inp-wide" data-is-idx="' + idx + '" data-is-field="fed" value="' + show(rw.fed) + '" aria-label="Роздано кг ' + esc(rw.group) + '">' + unloadSub + '</td>' +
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
          '</div>' + unmappedHtml + tblHtml;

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

        var applyKeplerItemsToSheet = function (items, curSt, dateIso) {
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
                bodies: it.bodies,
                unloadCount: 0,
                firstAt: it.firstAt || '',
                lastAt: it.lastAt || ''
              };
            }
            var ag = byLocal[target];
            ag.fedKg = Math.round((ag.fedKg + (T.isNum(it.fedKg) ? it.fedKg : 0)) * 10) / 10;
            ag.unloadCount += it.unloadCount || 0;
            if (!T.isNum(ag.bodies) && T.isNum(it.bodies)) ag.bodies = it.bodies;
            if (it.firstAt && (!ag.firstAt || it.firstAt < ag.firstAt)) ag.firstAt = it.firstAt;
            if (it.lastAt && (!ag.lastAt || it.lastAt > ag.lastAt)) ag.lastAt = it.lastAt;
          });

          if (!keplerPullMeta[dateIso]) keplerPullMeta[dateIso] = {};
          var rowMap = {};
          intakeSheetState.rows.forEach(function (rw) { rowMap[rw.group] = rw; });
          var updatedCount = 0;
          Object.keys(byLocal).forEach(function (grp) {
            var ag = byLocal[grp];
            keplerPullMeta[dateIso][grp] = { unloadCount: ag.unloadCount, firstAt: ag.firstAt, lastAt: ag.lastAt };
            var existingRow = rowMap[grp];
            if (existingRow) {
              // Не затираем остатки, СВ и уже сохранённое/отредактированное вручную поголовье.
              existingRow.fed = ag.fedKg;
              existingRow.unloadCount = ag.unloadCount;
              existingRow.firstAt = ag.firstAt;
              existingRow.lastAt = ag.lastAt;
              if (!existingRow.existingId && !existingRow.headsManual && T.isNum(ag.bodies)) {
                existingRow.heads = ag.bodies;
              }
            } else {
              var dbRec = findDayRec(dateIso, grp);
              var nr = makeSheetRow(grp, dateIso, dbRec, ag);
              intakeSheetState.rows.push(nr);
              rowMap[grp] = nr;
            }
            updatedCount++;
          });
          sortSheetRows(intakeSheetState.rows, curSt);
          intakeSheetState.unmapped = stillUnmapped;
          return updatedCount;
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
            st = S.settings();
            intakeSheetState.keplerGroups = res.groups || [];
            intakeSheetState.totalUnloads = res.totalUnloads || 0;
            var cnt = applyKeplerItemsToSheet(res.items || [], st, reqDate);
            if (cnt > 0) C.dirtyForm = true;
            renderSheetCard();
            if (!(res.items || []).length) {
              S.toast('За ' + T.ruDate(reqDate) + ' в Kepler нет раздач');
            } else if (cnt > 0 && intakeSheetState.unmapped.length) {
              S.toast('Подтянуто групп: ' + cnt + ' · непривязанных: ' + intakeSheetState.unmapped.length);
            } else if (cnt > 0) {
              S.toast('Подтянуто раздач за ' + T.ruDate(reqDate) + ': групп ' + cnt);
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
            var addedRows = applyKeplerItemsToSheet(intakeSheetState.unmapped || [], stAfter, intakeSheetState.date);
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
            if (field === 'heads') rw.headsManual = inp.value.trim() !== '';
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
      if (!intakeEdit && !dmManual) {
        prefill(true);
        var dmInp = $('[data-i="dm"]', vEl);
        if (dmInp) dmInp.value = show(cur.dm);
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
    $$('[data-i]', vEl).forEach(function (inp) {
      inp.oninput = function () {
        var key = inp.dataset.i;
        cur[key] = num(inp.value);
        if (key === 'dm') dmManual = inp.value.trim() !== '';
        if (key === 'heads') headsManual = inp.value.trim() !== '';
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
