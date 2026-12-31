/* Экран потребления корма и суточной ведомости (Kepler). */
(function (root) {
  'use strict';
  var T = root.TMR, S = root.Store, U = root.UI, V = root.Views, C = V._;
  var $ = U.$, $$ = U.$$, esc = U.esc, numError = U.numError, show = U.show, pad2 = U.pad2;
  var todayIso = U.todayIso, shortDate = U.shortDate, uid = U.uid;
  var tag = U.tag, options = U.options, bindSelect = U.bindSelect;

  // Массу можно вводить суммой ковшей, остальные поля — одним числом.
  var SUM_FIELDS = { fed: true, ref: true, batchKg: true };
  var headsHint = 'Поголовье — целое число от 1 до 1 000 000 голов';
  function inputCalc(row, st) {
    var c = T.intakeCalc(row, st);
    if (row.date && row.group && !T.validIntakeHeads(row.heads)) c.check = headsHint;
    return c;
  }
  function readNum(inp, field) { return T.parseNumInput(inp.value, SUM_FIELDS[field]); }
  function numHint(field) {
    if (field === 'heads') return headsHint;
    if (field === 'milk') return milkHint;
    return SUM_FIELDS[field] ? 'Введите число или сумму, например 120 или 80+45' : 'Введите число, например 46,5';
  }
  // Поле числа: пока набирают, ошибку не показываем; при уходе с поля сумма сворачивается в итог, непонятное краснеет.
  function bindNumBlur(inp, field) {
    inp.onblur = function () {
      var v = readNum(inp, field);
      if (v === undefined || (field === 'heads' && v !== null && !T.validIntakeHeads(v)) || (field === 'milk' && !T.validIntakeMilk(v))) { numError(inp, numHint(field)); return; }
      numError(inp, '');
      if (SUM_FIELDS[field] && inp.value.indexOf('+') >= 0) inp.value = show(v);
    };
  }

  // Перед сохранением неправдоподобного задаём один вопрос: это не запрет.
  function doubtLines(group, doubts) {
    return doubts.map(function (d) {
      return group + ': ' + (d.kind === 'heads'
        ? 'голов ' + d.heads + ', прошлый раз ' + d.prevHeads + ' (' + shortDate(d.prevDate) + ')'
        : 'СВ ' + T.fix(d.kg, 1) + ' кг на голову');
    });
  }
  function confirmDoubts(lines) {
    var shown = lines.slice(0, 10);
    if (lines.length > shown.length) shown.push('и ещё ' + (lines.length - shown.length));
    return confirm(shown.join('\n') + '\n\nСохранить всё равно? «Отмена» — вернуться и проверить.');
  }

  var intakeEdit = null, intakeLimit = 10, intakeMode = 'sheet', refsOnlyEmpty = false, intakeSheetState = null, keplerPullMeta = {}, keplerDayBatches = {}, keplerLastRaw = {}, keplerLastRev = {}, keplerPullTicket = {}, keplerPullSeq = 0;
  // Что и когда человек набирал в ведомости: поздний ответ Kepler такие значения не трогает.
  // sheetPaint — номер отрисовки таблицы, paintSheet — отрисовка той, что сейчас на экране.
  var sheetTick = 0, sheetTyped = {}, sheetPaint = 0, paintSheet = null;
  var refreshDairyPlan = null;
  // followSheet подхватывает свежие записи в открытую ведомость, freshSeen — отметка данных, по которой она уже сверена.
  var followSheet = null, freshSeen = null, freshTimer = null, typedAt = 0, savingSheet = false, busySince = 0;
  var SLOW_SYNC_MS = 400;
  var FRESH_WAIT_STEPS = 50;  // по 100 мс: идущую синхронизацию перед сохранением ждём не дольше пяти секунд
  var milkSheetApi = null;    // строки открытой суточной ведомости для переноса молока из DairyPlan
  var keplerBase = null;
  var intakeOpened = false;   // экран уже открывали после загрузки страницы
  var typedKey = function (date, group, field) { return date + '|' + group + '|' + field; };
  function markTyped(date, group, field) { sheetTyped[typedKey(date, group, field)] = ++sheetTick; typedAt = Date.now(); }
  function typedSince(since, date, group, field) { return (sheetTyped[typedKey(date, group, field)] || 0) > since; }
  // Перерисовка по ответу Kepler: курсор и недописанный текст остаются в своей строке.
  function paintSheetKeepingInput(date, since) {
    var card = $('#is-card'), a = document.activeElement, keep = null;
    if (card && a && card.contains(a) && a.dataset.grp !== undefined) {
      keep = { group: a.dataset.grp, field: a.dataset.isField || 'ref', value: a.value, from: a.selectionStart, to: a.selectionEnd };
    }
    paintSheet();
    if (!keep) return;
    var inp = $$('input[data-grp]', $('#is-card')).filter(function (el) {
      return el.dataset.grp === keep.group && (el.dataset.isField || 'ref') === keep.field;
    })[0];
    if (!inp) return;
    inp.closest('tr').hidden = false;   // «Только пустые» не должно прятать строку из-под пальцев
    inp.focus({ preventScroll: true });
    if (!typedSince(since, date, keep.group, keep.field)) return;
    inp.value = keep.value;
    inp.setSelectionRange(keep.from, keep.to);
  }

  // Перерисовка по свежим записям: курсор на месте, непонятный или недосчитанный текст не пропадает.
  function paintSheetKeepingText() {
    var card = $('#is-card'), active = document.activeElement;
    var before = $$('input[data-grp]', card).map(function (el) {
      return { group: el.dataset.grp, field: el.dataset.isField || 'ref', raw: el.value, focused: el === active, from: el.selectionStart, to: el.selectionEnd };
    });
    paintSheet();
    var after = $$('input[data-grp]', $('#is-card'));
    before.forEach(function (was) {
      var inp = after.filter(function (el) { return el.dataset.grp === was.group && (el.dataset.isField || 'ref') === was.field; })[0];
      if (!inp) return;
      var parsed = readNum({ value: was.raw }, was.field), same = parsed !== undefined && parsed === readNum(inp, was.field);
      if (parsed === undefined) { inp.value = was.raw; numError(inp, numHint(was.field)); }
      else if (was.focused && same) inp.value = was.raw;
      if (!was.focused) return;
      inp.closest('tr').hidden = false;
      inp.focus({ preventScroll: true });
      if (parsed === undefined || same) { if (inp.setSelectionRange) inp.setSelectionRange(was.from, was.to); }
      else if (inp.select) inp.select();   // пришло другое значение: дописать цифры к нему нельзя
    });
  }
  // Меняется, когда есть что сверять: версия данных Store и отметки записей самих строк.
  // Квитанция сервера меняет у записи только rev, версия данных при этом остаётся прежней.
  function sheetStamp() {
    return S.dataVer() + (intakeSheetState ? intakeSheetState.rows : []).map(function (rw) {
      var r = S.state.recs[rw.existingId || rw.pendingSaveId];
      return r ? '|' + r.rev + ' ' + r.updatedAt + ' ' + r.opId : '|';
    }).join('');
  }
  function watchSheet() {
    clearTimeout(freshTimer);
    freshTimer = setTimeout(function () {
      if (!$('#is-card') || !followSheet) return;
      busySince = S.state.busy ? busySince || Date.now() : 0;
      if (sheetStamp() !== freshSeen) followSheet();
      watchSheet();
    }, 500);
  }
  // Ждать есть смысл, пока после загрузки страницы базу ещё не прочитали или идущая синхронизация затянулась:
  // она может нести чужую правку этих суток. Короткую отправку своих записей и работу без связи не задерживаем.
  function syncExpected() {
    if (!S.state.busy) { busySince = 0; return false; }
    return S.state.online === null || (busySince > 0 && Date.now() - busySince >= SLOW_SYNC_MS);
  }
  function whenSynced(done) {
    var left = FRESH_WAIT_STEPS;
    S.sync({ silent: true });   // идущую дополняет повторной: прежняя могла прочитать базу до чужой правки
    (function poll() {
      if (!S.state.busy || S.state.online === false || !left--) done();
      else setTimeout(poll, 100);
    })();
  }

  var milkHint = 'Ручной надой должен быть больше 0 и не больше 120 кг/гол';
  var milkRebindHint = 'Надой из DairyPlan нельзя пересчитать. Проверьте поголовье или введите надой вручную.';
  function milkRebind(row) {
    if (row.headsIncomplete || row.headsPartial || row.headsSource === 'current') return null;
    return T.milkDpRebind(row, row.heads);
  }
  function milkRebindLine(row, next) {
    return row.group + ': ' + T.fmt(next.milkDp.kg, 3) + ' кг из DairyPlan ÷ ' + next.milkDp.heads + ' гол. = ' + T.fmt(next.milk, 2) + ' кг/гол';
  }
  function confirmMilkRebind(lines) {
    return confirm('Пересчитать ручной надой из DairyPlan по новому поголовью?\n\n' + lines.join('\n'));
  }
  function milkFromNote(row) {
    if (!row.milkDp) return '';
    var state = T.milkDpState(row);
    if (state.ok) return '<span class="is-submeta muted" data-dp-milk-from>DairyPlan: ' + T.fmt(state.kg, 3) + ' кг ÷ ' + state.heads + ' гол.</span>';
    var next = milkRebind(row);
    // Длинное предупреждение переносится по словам, иначе оно растягивает ведомость шире экрана.
    return '<span class="is-submeta t-warn" data-dp-milk-from style="white-space:normal;max-width:180px;margin-left:auto">' + esc(next
      ? 'Голов изменено: молоко загружено на ' + state.heads + ' гол. При сохранении подтвердите пересчёт. ' + milkRebindLine(row, next)
      : milkRebindHint) + '</span>';
  }

  function saveIntakeItems(attempt, items, write) {
    var signature = JSON.stringify(items);
    // Store уже принял этот пакет в память. Повторяем запись очереди без новой операции.
    var retry = attempt.signature === signature && typeof S.retryPendingStorage === 'function';
    var ok = retry ? S.retryPendingStorage() : write.call(S, items);
    if (ok === false || (ok !== true && typeof S.hasVolatilePending === 'function' && S.hasVolatilePending())) {
      attempt.signature = signature;
      C.dirtyForm = true;
      S.toast('Правка пока не записана в память браузера. Освободите место и нажмите «Сохранить» ещё раз.');
      return false;
    }
    delete attempt.signature;
    return true;
  }
  function checkOpenBase(base) {
    if (S.intakeBaseMatches(base)) return true;
    S.toast('База изменилась или ещё не определена. Черновики доступны для сверки в Настройках.');
    return false;
  }

  function _normIntakeField(v) {
    return v === undefined || v === null || v === false || v === '' ? null : v;
  }

  function milkDpKey(dp) { return dp ? JSON.stringify([dp.kg, dp.heads]) : ''; }

  function sameRation(row, rec) {
    return Boolean(rec && ['date', 'group', 'stage', 'fed', 'dm', 'ref', 'refdm', 'heads', 'headsManual', 'headsSource', 'headsRange', 'headsIncomplete', 'headsPartial', 'fedManual', 'fedEstimated', 'refNone'].every(function (k) {
      if (k === 'stage' && !Object.prototype.hasOwnProperty.call(rec.data, 'stage')) return !row.stage || row.stage === 'lact';
      return JSON.stringify(_normIntakeField(row[k])) === JSON.stringify(_normIntakeField(rec.data[k]));
    }));
  }

  function sameMilk(row, rec) {
    return Boolean(rec && _normIntakeField(row.milk) === _normIntakeField(rec.data.milk) &&
      milkDpKey(row.milkDp) === milkDpKey(rec.data.milkDp));
  }

  var SIGNIFICANT_DP_KEYS = ['date', 'group', 'stage', 'heads', 'fed', 'dm', 'ref', 'refdm', 'refNone', 'mixer', 'milk', 'milkDp', 'batchKg', 'batchCount',
    'mixerFillPct', 'mixerFillMinPct', 'mixerFillMaxPct', 'headsManual', 'headsSource', 'headsRange', 'headsIncomplete', 'headsIncompleteNote',
    'headsPartial', 'headsPartialNote', 'fedManual', 'fedEstimated', 'fedEstimatedNote'];

  function dpHeadsEditNotice(row, rec) {
    if (!rec || !rec.data || !root.DairyPlan || typeof root.DairyPlan.day !== 'function') return null;
    var dpDay = root.DairyPlan.day(rec.data.date, rec.data.group);
    if (!dpDay) return null;
    var confirmed = T.isNum(dpDay.heads) && dpDay.heads > 0 &&
      (dpDay.intakeId === undefined || (dpDay.intakeId === rec.id && dpDay.intakeRev === rec.rev));
    if (!confirmed) return null;
    var curSt = S.settings ? S.settings() : null;
    var nextGroup = row.group !== undefined ? row.group : rec.data.group;
    var liveStage = curSt ? T.groupTypeFor(nextGroup, curSt) : row.stage;
    var effStage = curSt ? liveStage : (row.stage !== undefined ? row.stage : rec.data.stage);
    var recStage = Object.prototype.hasOwnProperty.call(rec.data, 'stage') ? rec.data.stage : 'lact';
    var stageChanged = JSON.stringify(_normIntakeField(effStage)) !== JSON.stringify(_normIntakeField(recStage)) ||
      (row.stage !== undefined && JSON.stringify(_normIntakeField(row.stage)) !== JSON.stringify(_normIntakeField(recStage)));
    var sigChanged = stageChanged || SIGNIFICANT_DP_KEYS.some(function (k) {
      if (k === 'stage') return false;
      return JSON.stringify(_normIntakeField(row[k])) !== JSON.stringify(_normIntakeField(rec.data[k]));
    });
    if (sigChanged) {
      return {
        kind: 'reset',
        level: 't-warn',
        text: 'Поголовье в DairyPlan подтверждено для текущей версии строки (' + dpDay.heads + '\u00A0гол.). Сохранение изменений значимых полей (включая тип группы, поголовье, раздачу, остатки и др.) снимет подтверждение — после проверки потребуется подтвердить поголовье заново.'
      };
    }
    var commentChanged = String(row.comment || '') !== String(rec.data.comment || '');
    if (commentChanged) {
      return {
        kind: 'comment',
        level: 'muted',
        text: 'Поголовье в DairyPlan подтверждено для текущей версии строки (' + dpDay.heads + '\u00A0гол.). Изменён только комментарий при тех же значениях строки — подтверждение поголовья не снимается (ручной надой не меняется; учёт молока зависит от режима и проверок приёмника).'
      };
    }
    return {
      kind: 'active',
      level: 'muted',
      text: 'Поголовье в DairyPlan подтверждено для текущей версии строки (' + dpDay.heads + '\u00A0гол.). Сохранение изменений значимых полей снимет подтверждение; чистая правка только комментария его не снимает.'
    };
  }

  function setIntakeMode(m) {
    if (/^(sheet|refs|single)$/.test(m)) {
      intakeMode = m;
      intakeEdit = null;
    }
  }
  C.onReset(function () { intakeEdit = null; intakeMode = 'sheet'; refsOnlyEmpty = false; intakeSheetState = null; followSheet = null; savingSheet = false; });

  function viewIntake() {
    refreshDairyPlan = null;
    followSheet = null;
    milkSheetApi = null;
    if (C.pendingEdit.kind === 'intake') {
      intakeEdit = C.pendingEdit.id;
      C.pendingEdit = { kind: '', id: '' };
      intakeMode = 'single';
    }
    var st = S.settings(), recs = S.intakes(), vEl = C.getView();
    var openedBase = S.intakeBase();
    if (intakeSheetState && !S.intakeBaseMatches(intakeSheetState.base)) intakeSheetState = null;
    if (!S.intakeBaseMatches(keplerBase)) {
      keplerBase = openedBase;
      keplerPullMeta = {};
      keplerDayBatches = {};
      keplerLastRaw = {};
      keplerLastRev = {};
      keplerPullTicket = {};
      sheetTyped = {};
    }
    var sheetDraft = function () { return S.intakeDraft('sheet'); };
    var pilot = (S.state.info || {}).pilotReceiver === true;
    if (intakeEdit && (!S.state.recs[intakeEdit] || S.state.recs[intakeEdit].deleted)) intakeEdit = null;
    if (intakeEdit) intakeMode = 'single';
    var groupsSeen = st.groups.slice();
    recs.forEach(function (r) { if (r.data.group && groupsSeen.indexOf(r.data.group) < 0) groupsSeen.push(r.data.group); });
    if (C.filters.intake && groupsSeen.indexOf(C.filters.intake) < 0) C.filters.intake = '';

    var sheetMode = intakeMode === 'sheet' && !intakeEdit;
    var refsMode = intakeMode === 'refs' && !intakeEdit;
    var gridMode = sheetMode || refsMode;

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

    var intakeDaySig = function (date) {
      return recs.filter(function (r) { return (r.data || {}).date === date; })
        .map(function (r) {
          return r.id + '@' + (r.rev || 0) + '|' + (r.updatedAt || '') + '|' + JSON.stringify(r.data || {});
        })
        .sort()
        .join(';');
    };

    // Строки, записанные из этой ведомости и оставшиеся на экране: после ответа сервера у записи новый номер версии,
    // без него их следующая правка после перезагрузки выглядела бы сделанной поверх чужой.
    var followSavedRows = function (rows) {
      rows.forEach(function (rw) {
        var rec = rw.savedAt ? S.state.recs[rw.existingId] : null;
        if (rec && rec.updatedAt === rw.savedAt) rw.baseRev = rec.rev || 0;
      });
    };
    var syncSheetConflicts = function (stateObj) {
      if (!stateObj || !Array.isArray(stateObj.rows)) return [];
      var list = [];
      stateObj.rows.forEach(function (rw) {
        if (!rw || !rw.draftConflicts) return;
        DRAFT_FIELDS.forEach(function (fk) {
          var cf = rw.draftConflicts[fk];
          if (cf) list.push(cf);
        });
        if (!Object.keys(rw.draftConflicts).length) delete rw.draftConflicts;
      });
      stateObj.draftConflicts = list;
      return list;
    };
    var saveSheetDraft = function () {
      if (!intakeSheetState) return;
      if (S.intakeBaseMatches(intakeSheetState.base)) followSavedRows(intakeSheetState.rows);
      syncSheetConflicts(intakeSheetState);
      S.writeIntakeDraft('sheet', {
        date: intakeSheetState.date,
        rows: intakeSheetState.rows,
        partial: intakeSheetState.partial || undefined
      }, intakeSheetState.base);
    };
    var clearSheetDraft = function () {
      S.writeIntakeDraft('sheet', null, intakeSheetState ? intakeSheetState.base : openedBase);
    };
    var pruneSheetDraftGroup = function (date, group) {
      var dr = sheetDraft();
      if (!dr || dr.date !== date || !Array.isArray(dr.rows)) return;
      var left = dr.rows.filter(function (r) { return r && r.group !== group; });
      var hasDirty = left.some(function (r) {
        return (r.dirtyFields && Object.keys(r.dirtyFields).length > 0) ||
          (r.draftConflicts && Object.keys(r.draftConflicts).length > 0) ||
          !r.existingId;
      });
      if (!left.length || !hasDirty) clearSheetDraft();
      else S.writeIntakeDraft('sheet', Object.assign({}, dr, { rows: left }), openedBase);
    };

    // Строка ведомости в том виде, в котором она сохраняется.
    var sheetRecData = function (rw, date) {
      var recData = {
        date: date,
        group: rw.group,
        stage: T.groupTypeFor(rw.group, S.settings()),
        heads: rw.heads,
        fed: rw.fed,
        dm: rw.dm,
        ref: rw.ref,
        refdm: rw.refdm,
        comment: rw.comment || ''
      };
      if (rw.refNone && !T.isNum(rw.ref)) recData.refNone = true;
      if (rw.mixer) recData.mixer = rw.mixer;
      if (T.isNum(rw.milk) && rw.milk > 0) recData.milk = rw.milk;
      if (rw.milkDp !== undefined) recData.milkDp = rw.milkDp;
      if (T.isNum(rw.batchKg) && rw.batchKg > 0) recData.batchKg = Math.min(1000000, Math.round(rw.batchKg * 10) / 10);
      if (T.isNum(rw.batchCount) && rw.batchCount > 0) recData.batchCount = Math.min(100, Math.round(rw.batchCount));
      if (T.isNum(rw.mixerFillPct) && rw.mixerFillPct > 0) recData.mixerFillPct = Math.min(300, Math.round(rw.mixerFillPct * 10) / 10);
      if (T.isNum(rw.mixerFillMinPct) && rw.mixerFillMinPct > 0) recData.mixerFillMinPct = Math.min(300, Math.round(rw.mixerFillMinPct * 10) / 10);
      if (T.isNum(rw.mixerFillMaxPct) && rw.mixerFillMaxPct > 0) recData.mixerFillMaxPct = Math.min(300, Math.round(rw.mixerFillMaxPct * 10) / 10);
      if (rw.headsEdited) {
        recData.headsManual = true;
        recData.headsSource = 'manual';
      } else {
        if (rw.headsSource) recData.headsSource = rw.headsSource;
        if (Array.isArray(rw.headsRange) && rw.headsRange.length === 2 && rw.headsRange[0] !== rw.headsRange[1]) {
          recData.headsRange = [Math.round(rw.headsRange[0]), Math.round(rw.headsRange[1])];
        }
        if (rw.headsIncomplete) {
          recData.headsIncomplete = true;
          if (rw.headsIncompleteNote) recData.headsIncompleteNote = String(rw.headsIncompleteNote).slice(0, 500);
        }
        if (rw.headsPartial) {
          recData.headsPartial = true;
          if (rw.headsPartialNote) recData.headsPartialNote = String(rw.headsPartialNote).slice(0, 500);
        }
      }
      if ((rw.estimatedCount || 0) > 0) {
        recData.fedEstimated = true;
        if (rw.estimatedNote) recData.fedEstimatedNote = String(rw.estimatedNote).slice(0, 500);
      } else if (rw.fedEdited && T.isNum(rw.fed) && rw.fed > 0) {
        recData.fedManual = true;
      }
      return recData;
    };
    // Что в новой строке подставила программа (Kepler, вчерашние поголовье и СВ), а не внёс человек: если эти сутки
    // уже заполнили на другом устройстве, подставленное уступает внесённому.
    var SHEET_LINKED = {
      heads: ['heads', 'headsManual', 'headsSource', 'headsRange', 'headsIncomplete', 'headsIncompleteNote', 'headsPartial', 'headsPartialNote'],
      fed: ['fed', 'fedManual', 'fedEstimated', 'fedEstimatedNote'],
      ref: ['ref', 'refNone'],
      refNone: ['ref', 'refNone'],
      milk: ['milk', 'milkDp']
    };
    var DRAFT_FIELDS = ['heads', 'fed', 'dm', 'ref', 'refdm', 'milk', 'comment'];
    var DRAFT_META = {
      heads: ['headsEdited', 'headsSource', 'headsRange', 'headsPrev', 'headsIncomplete', 'headsIncompleteNote', 'headsPartial', 'headsPartialNote'],
      fed: ['fedEdited', 'estimatedCount', 'estimatedKg', 'estimatedNote'],
      dm: ['dmHint'],
      ref: ['refNone', 'refBefore'],
      milk: ['milkDp']
    };
    var draftFieldMeta = function (rw, field) {
      var meta = {};
      (DRAFT_META[field] || []).forEach(function (key) { meta[key] = rw[key]; });
      if (field === 'heads' && meta.headsEdited === undefined) meta.headsEdited = !meta.headsSource || meta.headsSource === 'manual';
      if (field === 'fed' && meta.fedEdited === undefined) meta.fedEdited = !(meta.estimatedCount > 0);
      return meta;
    };
    var applyDraftField = function (rw, field, val, meta) {
      rw[field] = val;
      (DRAFT_META[field] || []).forEach(function (key) {
        if (meta[key] === undefined) delete rw[key];
        else rw[key] = meta[key];
      });
    };
    // Строка, которую не меняли, в базу не уходит. Пустое и отсутствующее значение — одно и то же.
    var SHEET_KEYS = ['heads', 'fed', 'dm', 'ref', 'refdm', 'comment', 'refNone', 'mixer', 'milk', 'milkDp', 'batchKg', 'batchCount', 'mixerFillPct', 'mixerFillMinPct',
      'mixerFillMaxPct', 'headsManual', 'headsSource', 'headsRange', 'headsIncomplete', 'headsIncompleteNote', 'headsPartial', 'headsPartialNote',
      'fedManual', 'fedEstimated', 'fedEstimatedNote'];
    var dataChanged = function (was, data, keys) {
      var norm = function (v) { return v === undefined || v === null || v === false ? '' : (typeof v === 'object' ? JSON.stringify(v) : v); };
      return keys.some(function (k) {
        return k === 'milkDp' ? milkDpKey(was[k]) !== milkDpKey(data[k]) : norm(was[k]) !== norm(data[k]);
      });
    };
    var sheetRowChanged = function (rw, recData) {
      if (rw.pendingSaveId || !rw.existingId || !rw.was) return true;
      return dataChanged(rw.was, recData, SHEET_KEYS);
    };
    var markAutoFilled = function (rw, date) {
      if (rw.existingId) return;
      var was = rw.base || {}, base = sheetRecData(rw, date), dirty = rw.dirtyFields || {};
      Object.keys(dirty).forEach(function (f) {
        if (!dirty[f]) return;
        (SHEET_LINKED[f] || [f]).forEach(function (k) { if (was[k] === undefined) delete base[k]; else base[k] = was[k]; });
      });
      rw.base = base;
    };

    // Запись, которой уходит строка ведомости.
    var sheetItem = function (rw, recData) {
      var item = { id: rw.existingId || rw.pendingSaveId || uid(), kind: 'intake', data: recData, rev: rw.baseRev || undefined, base: rw.existingId ? undefined : rw.base };
      // Строка, уже записанная из этой ведомости: сервер должен взять из неё только то, что поменяли после записи.
      var rec = rw.savedAt ? S.state.recs[rw.existingId] : null;
      if (rec) {
        var pendingFromThisRow = rec.updatedAt === rw.savedAt && S.state.outbox.indexOf(rec.id) >= 0;
        if (!pendingFromThisRow) {
          if (rec.updatedAt === rw.savedAt) item.rev = rec.rev || item.rev;
          item.base = rw.was;
        }
      }
      return item;
    };
    // Строка записана, но ведомость остаётся на экране: дальше это уже существующая запись.
    var markRowSaved = function (rw, item) {
      var rec = S.state.recs[item.id] || {};
      rw.existingId = item.id;
      rw.was = JSON.parse(JSON.stringify(item.data));
      rw.dirtyFields = {};
      rw.savedAt = rec.updatedAt || '';
      rw.baseRev = rec.rev || 0;
      rw.baseUpdatedAt = rec.updatedAt || '';
      rw.milk = item.data.milk;
      rw.milkDp = item.data.milkDp;
      delete rw.pendingSaveId;
      delete rw.pendingOp;
      delete rw.base;
    };
    // Поля строки ведомости на экране. В «Остатках» поле в строке одно.
    var rowInputs = function (rw) {
      return $$('input[data-grp]', $('#is-card')).filter(function (el) { return el.dataset.grp === rw.group; });
    };
    var focusRow = function (rw, field, block) {
      var inputs = rowInputs(rw);
      if (!inputs.length) return;
      inputs[0].closest('tr').hidden = false;   // «Только пустые» не должно прятать строку с курсором
      var inp = inputs.filter(function (el) { return el.dataset.isField === field; })[0] || inputs[0];
      inp.focus();
      inp.select();
      inp.scrollIntoView({ block: block });
    };
    // Отметить строку, которую нельзя сохранить; scroll — куда прокрутить и поставить курсор.
    var markRowErr = function (rw, scroll) {
      var inputs = rowInputs(rw);
      if (!inputs.length) return;
      var tr = inputs[0].closest('tr');
      tr.hidden = false;
      tr.classList.add('is-row-err');
      if (!scroll) return;
      focusRow(rw, !T.validIntakeHeads(rw.heads) ? 'heads'
        : (!T.isNum(rw.fed) || rw.fed <= 0 ? 'fed' : (!T.isNum(rw.dm) || rw.dm <= 0 || rw.dm > 100 ? 'dm' : 'ref')), scroll);
    };
    // «Сохранено 2, не сохранены: …» — первые три группы с причиной, остальные числом.
    var skippedText = function (savedCnt, skipped) {
      var list = skipped.slice(0, 3).map(function (x) {
        var msg = x.msg.charAt(1) === x.msg.charAt(1).toLowerCase() ? x.msg.charAt(0).toLowerCase() + x.msg.slice(1) : x.msg;
        return x.rw.group + ' — ' + msg;
      }).join('; ');
      var noFed = refsMode && skipped.some(function (x) { return !T.isNum(x.rw.fed); });
      return 'Сохранено групп: ' + savedCnt + '. Не сохранены: ' + list + (skipped.length > 3 ? ' и ещё ' + (skipped.length - 3) : '') + '.' +
        (noFed ? (pilot ? ' Внесите раздачу в «Суточной ведомости».' : ' Раздачу подтяните из Kepler или внесите в «Суточной ведомости».') : '');
    };

    var makeSheetRow = function (group, date, existingRec, ov) {
      var prev = findPrevRec(group, date, existingRec ? existingRec.id : '');
      var meta = (keplerPullMeta[date] && keplerPullMeta[date][group]) || {};
      var d = existingRec ? (existingRec.data || {}) : {};
      var dmInfo = autoDmForGroup(group, date, prev);
      var dbHeads = (existingRec && T.isNum(d.heads) && d.heads > 0) ? Math.round(d.heads) : null;
      var dbHeadsManual = Boolean(existingRec && (d.headsManual || d.headsSource === 'manual'));
      var dbHeadsSource = existingRec ? (d.headsSource || '') : '';
      var dbHeadsRange = (existingRec && Array.isArray(d.headsRange) && d.headsRange.length === 2) ? d.headsRange.slice() : null;
      var dbHeadsIncomplete = Boolean(existingRec && d.headsIncomplete && !dbHeadsManual);
      var dbHeadsIncompleteNote = existingRec ? (d.headsIncompleteNote || '') : '';
      var dbHeadsPartial = Boolean(existingRec && d.headsPartial && !dbHeadsManual && !dbHeadsIncomplete);
      var dbHeadsPartialNote = existingRec ? (d.headsPartialNote || '') : '';
      var dbFedEstimated = Boolean(existingRec && d.fedEstimated);
      var dbFedEstimatedNote = existingRec ? (d.fedEstimatedNote || '') : '';
      var dbFedManual = Boolean(existingRec && d.fedManual && !dbFedEstimated);
      var heads, headsEdited, headsSource, headsRange, headsPrev = null, headsKeplerNote = '';
      var headsIncomplete = false, headsIncompleteNote = '';
      var headsPartial = false, headsPartialNote = '';
      var keplerHeadsHint = null, keplerHeadsSource = '', keplerHeadsRange = null, keplerHeadsNote = '';
      var keplerHeadsPartial = false, keplerHeadsPartialNote = '';
      if (ov) {
        var mh0 = T.mergeKeplerHeads({
          heads: dbHeads,
          existingId: existingRec ? existingRec.id : '',
          headsManual: dbHeadsManual,
          headsSource: dbHeadsSource,
          headsRange: dbHeadsRange,
          headsIncomplete: dbHeadsIncomplete,
          headsIncompleteNote: dbHeadsIncompleteNote,
          headsPartial: dbHeadsPartial,
          headsPartialNote: dbHeadsPartialNote
        }, ov);
        heads = mh0.heads;
        headsEdited = mh0.headsEdited;
        headsSource = mh0.headsSource;
        headsRange = mh0.headsRange;
        headsPrev = mh0.headsPrev;
        headsKeplerNote = mh0.headsKeplerNote;
        headsIncomplete = mh0.headsIncomplete;
        headsIncompleteNote = mh0.headsIncompleteNote;
        headsPartial = mh0.headsPartial;
        headsPartialNote = mh0.headsPartialNote;
        keplerHeadsHint = mh0.keplerHeadsHint;
        keplerHeadsSource = mh0.keplerHeadsSource;
        keplerHeadsRange = mh0.keplerHeadsRange;
        keplerHeadsNote = mh0.keplerHeadsNote;
        keplerHeadsPartial = mh0.keplerHeadsPartial;
        keplerHeadsPartialNote = mh0.keplerHeadsPartialNote;
      } else {
        heads = dbHeads !== null ? dbHeads : (prev && T.isNum(prev.data.heads) ? Math.round(prev.data.heads) : null);
        headsEdited = dbHeadsManual;
        headsSource = dbHeads !== null ? (dbHeadsManual ? 'manual' : (dbHeadsSource || meta.bodiesSource || '')) : (heads !== null ? 'prev' : '');
        headsRange = dbHeadsRange || meta.bodiesRange || null;
        headsKeplerNote = meta.bodiesNote || '';
        headsIncomplete = dbHeadsIncomplete || Boolean(meta.bodiesIncomplete && !dbHeadsManual);
        headsIncompleteNote = dbHeadsIncomplete ? (dbHeadsIncompleteNote || meta.bodiesIncompleteNote || '') : (meta.bodiesIncompleteNote || '');
        headsPartial = !headsIncomplete && (dbHeadsPartial || Boolean(meta.bodiesPartial && !dbHeadsManual));
        headsPartialNote = headsPartial ? (dbHeadsPartial ? (dbHeadsPartialNote || meta.bodiesPartialNote || '') : (meta.bodiesPartialNote || '')) : '';
      }
      var protectDbFed = Boolean(ov && dbFedManual && T.isNum(d.fed) && d.fed > 0);
      var fed = protectDbFed ? d.fed : ((ov && T.isNum(ov.fedKg)) ? ov.fedKg : (existingRec && T.isNum(d.fed) ? d.fed : null));
      var fedEdited = protectDbFed || (!ov && dbFedManual);
      var keplerFedHint = (protectDbFed && T.isNum(ov.fedKg) && Math.abs(ov.fedKg - d.fed) >= 0.1) ? ov.fedKg : null;
      var dm = (existingRec && T.isNum(d.dm)) ? d.dm : dmInfo.dm;
      var dmHint = (existingRec && T.isNum(d.dm)) ? '' : dmInfo.hint;
      var row = {
        existingId: existingRec ? existingRec.id : '',
        baseRev: existingRec ? (existingRec.rev || 0) : 0,
        baseUpdatedAt: existingRec ? (existingRec.updatedAt || '') : '',
        savedAt: existingRec && S.state.outbox.indexOf(existingRec.id) >= 0 ? existingRec.updatedAt : '',
        was: existingRec ? JSON.parse(JSON.stringify(d)) : null,
        dirtyFields: {},
        group: group,
        heads: heads,
        headsEdited: headsEdited,
        headsSource: headsSource,
        headsRange: headsRange,
        headsPrev: headsPrev,
        headsKeplerNote: headsKeplerNote,
        headsIncomplete: headsIncomplete,
        headsIncompleteNote: headsIncompleteNote,
        headsPartial: headsPartial,
        headsPartialNote: headsPartialNote,
        keplerHeadsHint: keplerHeadsHint,
        keplerHeadsSource: keplerHeadsSource,
        keplerHeadsRange: keplerHeadsRange,
        keplerHeadsNote: keplerHeadsNote,
        keplerHeadsPartial: keplerHeadsPartial,
        keplerHeadsPartialNote: keplerHeadsPartialNote,
        fed: fed,
        fedEdited: fedEdited,
        keplerFedHint: keplerFedHint,
        keplerFedEstCount: protectDbFed ? (ov.estimatedCount || 0) : 0,
        keplerFedEstKg: protectDbFed ? (T.isNum(ov.estimatedKg) ? ov.estimatedKg : 0) : 0,
        keplerFedEstNote: protectDbFed ? (ov.estimatedNote || '') : '',
        unloadCount: (ov && ov.unloadCount) ? ov.unloadCount : (meta.unloadCount || 0),
        estimatedCount: protectDbFed ? 0 : (ov ? (ov.estimatedCount || 0) : (meta.estimatedCount || (dbFedEstimated ? 1 : 0))),
        estimatedKg: protectDbFed ? 0 : (ov ? (T.isNum(ov.estimatedKg) ? ov.estimatedKg : 0) : (T.isNum(meta.estimatedKg) ? meta.estimatedKg : 0)),
        estimatedNote: protectDbFed ? '' : (ov ? (ov.estimatedNote || '') : (meta.estimatedNote || dbFedEstimatedNote)),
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
        refNone: Boolean(existingRec && d.refNone && !T.isNum(d.ref)),
        refdm: (existingRec && T.isNum(d.refdm)) ? d.refdm : null,
        milk: (existingRec && T.isNum(d.milk)) ? d.milk : null,
        milkDp: d.milkDp,
        comment: existingRec ? (d.comment || '') : ''
      };
      markAutoFilled(row, date);
      return row;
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

    var draftMatchesOpenBase = function (dr) {
      if (!dr || typeof dr !== 'object') return false;
      if (!dr.dbId && !dr.epoch) {
        return !S || typeof S.intakeBaseMatches !== 'function' || S.intakeBaseMatches(openedBase);
      }
      if (S && typeof S.intakeBaseMatches === 'function') return S.intakeBaseMatches(dr);
      return Boolean(openedBase && dr.dbId === openedBase.dbId && String(dr.epoch) === String(openedBase.epoch));
    };

    var initSheetForDate = function (date, draftOnScreen) {
      var rows = [];
      recs.forEach(function (r) {
        if ((r.data || {}).date === date && (r.data || {}).group) {
          rows.push(makeSheetRow(r.data.group, date, r, null));
        }
      });
      sortSheetRows(rows, st);
      var restoredDraft = false;
      var hasConflicts = function () { return rows.some(function (r) { return Boolean(r.draftConflicts); }); };
      var savedDraft = draftOnScreen || sheetDraft();
      var baseOk = draftMatchesOpenBase(savedDraft);
      if (savedDraft && baseOk && savedDraft.date === date && Array.isArray(savedDraft.rows) && savedDraft.rows.length) {
        var freshByG = {};
        rows.forEach(function (fr) { freshByG[fr.group] = fr; });
        var hasDirtyAny = false;
        savedDraft.rows.forEach(function (dr) {
          if (!dr || !dr.group) return;
          var fresh = freshByG[dr.group];
          var df = (dr.dirtyFields && typeof dr.dirtyFields === 'object') ? dr.dirtyFields : null;
          if (fresh) {
            var sameRecord = dr.existingId === fresh.existingId;
            var sameBase = sameRecord && (
              (dr.baseRev || 0) === (fresh.baseRev || 0) &&
              String(dr.baseUpdatedAt || '') === String(fresh.baseUpdatedAt || '')
            );
            DRAFT_FIELDS.forEach(function (fk) {
              var prevCf = dr.draftConflicts && dr.draftConflicts[fk];
              var keys = SHEET_LINKED[fk] || [fk];
              var dirty = df ? Boolean(df[fk] || (fk === 'ref' && df.refNone)) :
                (dr.was ? dataChanged(dr.was, sheetRecData(dr, date), keys) : fk in dr);
              if (!prevCf && !dirty) return;
              var value = prevCf ? prevCf.draftVal : dr[fk];
              var meta = prevCf ? (prevCf.meta || {}) : draftFieldMeta(dr, fk);
              var candidate = Object.assign({}, fresh);
              applyDraftField(candidate, fk, value, meta);
              if (!dataChanged(fresh.was, sheetRecData(candidate, date), keys)) return;
              // Снимок поля позволяет сохранить независимый ввод и принять ACK нашей же строки.
              // У старого черновика без снимка расхождение ревизий требует выбора.
              var baseChanged = sameRecord && dr.was ? dataChanged(dr.was, fresh.was, keys) : !sameBase;
              if (prevCf || baseChanged) {
                addDraftConflict(fresh, fk, value, prevCf ? prevCf.draftRev : dr.baseRev,
                  prevCf ? prevCf.draftUpdatedAt : dr.baseUpdatedAt, meta);
                return;
              }
              applyDraftField(fresh, fk, value, meta);
              fresh.dirtyFields[fk] = true;
              hasDirtyAny = true;
            });
          } else {
            var hasVal = T.isNum(dr.fed) || T.isNum(dr.ref) || T.isNum(dr.dm) || T.isNum(dr.milk) || (df && Object.keys(df).length);
            if (hasVal) {
              rows.push(dr);
              freshByG[dr.group] = dr;
              hasDirtyAny = true;
            }
          }
        });
        sortSheetRows(rows, st);
        restoredDraft = hasDirtyAny;
        if (!hasDirtyAny && !hasConflicts()) clearSheetDraft();
      }
      intakeSheetState = {
        base: openedBase,
        date: date,
        dbSig: intakeDaySig(date),
        rows: rows,
        restoredDraft: restoredDraft,
        draftConflicts: [],
        storageAttempt: {},
        partial: Boolean((restoredDraft || hasConflicts()) && savedDraft && savedDraft.partial),
        refBulkUndo: null,
        unmapped: [],
        missingFromKepler: [],
        keplerGroups: [],
        snapshots: {},
        batches: keplerDayBatches[date] || [],
        totalUnloads: 0
      };
      syncSheetConflicts(intakeSheetState);
    };

    var addDraftConflict = function (targetRow, fk, draftVal, draftRev, draftUpdatedAt, meta) {
      targetRow.draftConflicts = targetRow.draftConflicts || {};
      var entry = {
        group: targetRow.group,
        field: fk,
        draftVal: draftVal,
        serverVal: targetRow.was[fk],
        draftRev: Number(draftRev) || 0,
        serverRev: targetRow.baseRev || 0,
        draftUpdatedAt: String(draftUpdatedAt || ''),
        serverUpdatedAt: String(targetRow.baseUpdatedAt || ''),
        meta: meta,
        serverMeta: draftFieldMeta(targetRow, fk)
      };
      applyDraftField(targetRow, fk, entry.serverVal, entry.serverMeta);
      targetRow.draftConflicts[fk] = entry;
    };

    var MIXER_KEYS = ['mixer', 'batchKg', 'batchCount', 'mixerFillPct', 'mixerFillMinPct', 'mixerFillMaxPct'];
    var KEPLER_KEYS = ['unloadCount', 'firstAt', 'lastAt', 'keplerFedHint', 'keplerFedEstCount', 'keplerFedEstKg', 'keplerFedEstNote',
      'keplerHeadsHint', 'keplerHeadsSource', 'keplerHeadsRange', 'keplerHeadsNote', 'keplerHeadsPartial', 'keplerHeadsPartialNote'];

    // Строка открытой ведомости поверх новой версии записи: нетронутое берётся из базы, своё остаётся,
    // а изменённое с обеих сторон ждёт выбора.
    var rebaseRow = function (rw, rec, date) {
      var fresh = makeSheetRow(rw.group, date, rec, null);
      var opened = rw.existingId && rw.was ? makeSheetRow(rw.group, date, { id: rw.existingId, rev: rw.baseRev, data: rw.was }, null) : null;
      var local = sheetRecData(rw, date), base = opened && sheetRecData(opened, date);
      var filled = function (data, k) { return _normIntakeField(data[k]) !== null; };
      // В новой строке подставленное программой уступает записанному на другом устройстве.
      var touched = function (keys) {
        if (base) return dataChanged(base, local, keys);
        return keys.some(function (k) { return filled(local, k); }) && !keys.some(function (k) { return filled(rec.data, k); });
      };
      var dirty = rw.dirtyFields || {};
      if (!rec.data.fedEstimated) { fresh.estimatedCount = 0; fresh.estimatedKg = 0; fresh.estimatedNote = ''; }
      KEPLER_KEYS.forEach(function (k) { if (rw[k] !== undefined) fresh[k] = rw[k]; });
      if (touched(MIXER_KEYS)) MIXER_KEYS.forEach(function (k) { fresh[k] = rw[k]; });
      DRAFT_FIELDS.forEach(function (fk) {
        var keys = SHEET_LINKED[fk] || [fk];
        var prev = rw.draftConflicts && rw.draftConflicts[fk];
        var typed = Boolean(dirty[fk] || (fk === 'ref' && dirty.refNone));
        if (!prev && !typed && !touched(keys)) return;
        // Набранное уже после появления расхождения новее значения, которое в нём лежит.
        var value = prev && !typed ? prev.draftVal : rw[fk];
        var meta = prev && !typed ? (prev.meta || {}) : draftFieldMeta(rw, fk);
        var candidate = Object.assign({}, fresh);
        applyDraftField(candidate, fk, value, meta);
        if (!dataChanged(fresh.was, sheetRecData(candidate, date), keys)) return;
        var remoteChanged = opened ? dataChanged(rw.was, rec.data, keys) : keys.some(function (k) { return filled(rec.data, k); });
        if (prev || remoteChanged) {
          addDraftConflict(fresh, fk, value, prev ? prev.draftRev : rw.baseRev, prev ? prev.draftUpdatedAt : rw.baseUpdatedAt, meta);
          return;
        }
        applyDraftField(fresh, fk, value, meta);
        if (dirty[fk]) fresh.dirtyFields[fk] = true;
        if (fk === 'ref' && dirty.refNone) fresh.dirtyFields.refNone = true;
      });
      return fresh;
    };

    var rowEdited = function (rw, date) {
      return Boolean(rw.draftConflicts) || Object.keys(rw.dirtyFields || {}).some(function (k) { return Boolean(rw.dirtyFields[k]); }) ||
        sheetRowChanged(rw, sheetRecData(rw, date));
    };

    // Сверить открытую ведомость со свежими записями Store. null — на экране менять нечего.
    var rebaseSheet = function () {
      var state = intakeSheetState;
      if (!state || !S.intakeBaseMatches(state.base)) return null;
      var date = state.date, rows = state.rows, changed = [], conflicted = false;
      recs = S.intakes();
      var dayRecs = recs.filter(function (r) { return r.data.date === date && r.data.group; });
      var taken = {};
      rows.forEach(function (rw) { if (rw.existingId) taken[rw.existingId] = true; });
      rows.slice().forEach(function (rw) {
        // Своя правка, ещё не записанная в память браузера: её повторяет «Сохранить», чужой она не считается.
        var mine = S.state.recs[rw.existingId || rw.pendingSaveId];
        if (rw.pendingOp && mine && mine.opId === rw.pendingOp) return;
        var same = dayRecs.filter(function (r) { return r.data.group === rw.group; });
        var rec = same.filter(function (r) { return r.id === rw.existingId; })[0] || same.filter(function (r) { return !taken[r.id]; })[0];
        if (!rec) {
          if (rw.existingId && !rowEdited(rw, date)) { rows.splice(rows.indexOf(rw), 1); changed.push(rw.group); }
          return;
        }
        if (rec.id === rw.existingId && !dataChanged(rw.was || {}, rec.data, SHEET_KEYS)) {
          rw.baseRev = rec.rev || 0;
          rw.baseUpdatedAt = rec.updatedAt || '';
          return;
        }
        var next = rebaseRow(rw, rec, date);
        conflicted = conflicted || Boolean(rw.draftConflicts || next.draftConflicts);
        changed.push(rw.group);
        Object.keys(rw).forEach(function (k) { delete rw[k]; });
        Object.assign(rw, next);
      });
      dayRecs.forEach(function (r) {
        if (rows.some(function (rw) { return rw.existingId === r.id || rw.group === r.data.group; })) return;
        rows.push(makeSheetRow(r.data.group, date, r, null));
        changed.push(r.data.group);
      });
      state.dbSig = intakeDaySig(date);
      if (changed.length) sortSheetRows(rows, st);
      freshSeen = sheetStamp();
      if (!changed.length) return null;
      if (state.refBulkUndo) {
        state.refBulkUndo.entries = state.refBulkUndo.entries.filter(function (ent) { return changed.indexOf(ent.group) < 0; });
        if (!state.refBulkUndo.entries.length) state.refBulkUndo = null;
      }
      var conflicts = syncSheetConflicts(state).length > 0;
      if (C.dirtyForm || conflicts) {
        var badText = $$('input[data-grp]', $('#is-card') || C.getView()).some(function (el) { return readNum(el, el.dataset.isField || 'ref') === undefined; });
        if (conflicts || rows.some(function (rw) { return rowEdited(rw, date); })) {
          saveSheetDraft();
          C.dirtyForm = true;
        } else {
          state.restoredDraft = false;
          clearSheetDraft();
          C.dirtyForm = badText;
        }
      }
      return { conflicted: conflicted };
    };

    var cur = null, openedRev, dmManual = false, headsManual = false, origHeads = null, origFed = null, headsTouched = false, fedTouched = false, prefill = null, tmrDmInfo = null, draft = null;
    if (!intakeOpened) {
      // После перезагрузки открываем ту дату, за которую часть групп сохранить не получилось: иначе их ввод не виден.
      // Дату, уже выбранную ссылкой (data-intake-date), не подменяем.
      intakeOpened = true;
      var leftDraft = gridMode ? sheetDraft() : null;
      if (leftDraft && leftDraft.partial && leftDraft.date && !C.hasWorkDate('intake')) C.setWorkDate('intake', leftDraft.date);
    }
    if (gridMode) {
      var targetDate = C.getWorkDate('intake');
      var hasConflictsNow = Boolean(intakeSheetState && intakeSheetState.draftConflicts && intakeSheetState.draftConflicts.length);
      if (!intakeSheetState || intakeSheetState.date !== targetDate || (!C.dirtyForm && !intakeSheetState.restoredDraft && !hasConflictsNow && intakeSheetState.dbSig !== intakeDaySig(targetDate))) {
        initSheetForDate(targetDate);
        C.dirtyForm = false;
      } else rebaseSheet();
      // Переключение «Ведомость» ↔ «Остатки» признак несохранённого не сбрасывает.
      C.dirtyForm = Boolean(C.dirtyForm || (intakeSheetState && (intakeSheetState.restoredDraft || (intakeSheetState.draftConflicts && intakeSheetState.draftConflicts.length))));
    } else {
      openedRev = intakeEdit ? S.revOf(intakeEdit) : undefined;
      draft = intakeEdit ? null : S.intakeDraft('single');
      if (draft && !draft.cur) draft = null;
      var editInitRec = intakeEdit ? S.state.recs[intakeEdit] : null;
      cur = editInitRec ? Object.assign({}, editInitRec.data) : (draft ? draft.cur : { date: C.getWorkDate('intake'), group: S.state.lastGroup || '' });
      var initGroupStage = T.groupTypeFor(cur.group, st);
      if (!editInitRec || !editInitRec.data || Object.prototype.hasOwnProperty.call(editInitRec.data, 'stage') || initGroupStage !== 'lact') {
        cur.stage = initGroupStage;
      }
      dmManual = Boolean(intakeEdit && T.isNum(cur.dm));
      headsManual = Boolean(intakeEdit && T.isNum(cur.heads));
      if (draft) {
        dmManual = Boolean(draft.dmManual);
        headsManual = Boolean(draft.headsManual);
        headsTouched = Boolean(draft.headsTouched);
        fedTouched = Boolean(draft.fedTouched);
      }
      origHeads = intakeEdit ? cur.heads : null;
      origFed = intakeEdit ? cur.fed : null;
      tmrDmInfo = function () {
        return S.latestTmrDm ? S.latestTmrDm(cur.group, cur.date) : null;
      };
      prefill = function (forceSwap) {
        var pSt = S.settings();
        var pStage = T.groupTypeFor(cur.group, pSt);
        var pRec = intakeEdit ? S.state.recs[intakeEdit] : null;
        if (!pRec || !pRec.data || Object.prototype.hasOwnProperty.call(pRec.data, 'stage') || cur.group !== pRec.data.group || pStage !== 'lact') {
          cur.stage = pStage;
        }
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
      C.dirtyForm = Boolean(draft);
    }
    var ownDraft = Boolean(draft);
    var singleStorageAttempt = {};
    // Признак несохранённого и черновик «Одной группы». Подставленные программой голов и СВ черновика не создают.
    var changed = function () {
      C.dirtyForm = true;
      if (intakeEdit) return;
      var has = [cur.fed, cur.ref, cur.refdm, cur.batchKg, cur.mixerFillPct, cur.milk].some(T.isNum) ||
        Boolean(cur.refNone || cur.mixer || String(cur.comment || '').trim()) ||
        (headsManual && T.isNum(cur.heads)) || (dmManual && T.isNum(cur.dm));
      if (has) S.writeIntakeDraft('single', { cur: cur, dmManual: dmManual, headsManual: headsManual, headsTouched: headsTouched, fedTouched: fedTouched }, openedBase);
      else if (ownDraft) S.writeIntakeDraft('single', null, openedBase);
      ownDraft = has;
    };

    // Остатки по группе решены: внесена масса или отмечено «не взвешивали».
    var refDone = function (rw) { return T.isNum(rw.ref) || rw.refNone === true; };
    var prepareSheetRows = function (rows, date) {
      var ready = [], skipped = [], sameCnt = 0;
      followSavedRows(rows);
      rows.forEach(function (rw) {
        // Проверяем исходное значение до того, как пустой надой будет опущен в записи.
        if (!T.validIntakeMilk(rw.milk)) {
          skipped.push({ rw: rw, msg: milkHint });
          return;
        }
        var emptyRow = rw.fed === null && !refDone(rw) && rw.refdm === null && !rw.existingId;
        if (emptyRow && !T.isNum(rw.milk) && !(rw.headsEdited && !T.validIntakeHeads(rw.heads))) return;
        var data = sheetRecData(rw, date);
        var rebind = null;
        if (data.milkDp && !T.milkDpState(data).ok) {
          rebind = milkRebind(data);
          if (!rebind) {
            skipped.push({ rw: rw, msg: milkRebindHint });
            return;
          }
          Object.assign(data, rebind);
        }
        if (!sheetRowChanged(rw, data)) { sameCnt++; return; }
        var c = inputCalc(data, st);
        if (!c.valid) {
          skipped.push({ rw: rw, msg: c.check });
          return;
        }
        ready.push({ rw: rw, item: sheetItem(rw, data), rebind: rebind });
      });
      return { ready: ready, skipped: skipped, sameCnt: sameCnt };
    };
    var setRefNone = function (rw, on) {
      rw.refNone = Boolean(on);
      rw.dirtyFields = rw.dirtyFields || {};
      rw.dirtyFields.refNone = true;
      // Прежнее число запоминаем: повторное нажатие вернёт его.
      if (on) {
        rw.refBefore = rw.ref;
        rw.ref = null;
        rw.dirtyFields.ref = true;
      } else if (rw.ref === null && T.isNum(rw.refBefore)) {
        rw.ref = rw.refBefore;
      }
    };

    var refsTabBadgeText = function () {
      var totalG = st.groups.length;
      if (intakeSheetState && intakeSheetState.rows) {
        var extra = 0, filled = 0;
        intakeSheetState.rows.forEach(function (rw) {
          if (rw.group && st.groups.indexOf(rw.group) < 0) extra++;
          if (refDone(rw)) filled++;
        });
        totalG += extra;
        return totalG ? (filled + '/' + totalG) : '';
      }
      return totalG ? ('0/' + totalG) : '';
    };
    var tabBarHtml = !intakeEdit ? '<div class="page-tabs" id="i-tabs">' +
      '<button type="button" data-imode="sheet"' + (sheetMode ? ' class="is-on"' : '') + ' aria-pressed="' + (sheetMode ? 'true' : 'false') + '">Суточная ведомость</button>' +
      '<button type="button" data-imode="refs"' + (refsMode ? ' class="is-on"' : '') + ' aria-pressed="' + (refsMode ? 'true' : 'false') + '">Остатки<span class="tab-cnt" id="i-refs-tab-cnt">' + esc(refsTabBadgeText()) + '</span></button>' +
      '<button type="button" data-imode="single"' + (!gridMode ? ' class="is-on"' : '') + ' aria-pressed="' + (!gridMode ? 'true' : 'false') + '">Одна группа</button></div>' : '';

    var notes = S.mergeNotes();
    var mergeNotesHtml = notes.length ? '<div class="card" id="i-merge-notes" style="border-left:6px solid var(--corn);margin-bottom:14px"><h2>Правки с двух устройств не сошлись</h2>' +
      notes.slice().reverse().map(function (n) { return '<p class="small" style="margin:6px 0">' + esc(n.text) + '</p>'; }).join('') +
      '<div class="actions"><button class="btn btn-sm" type="button" id="i-notes-ok">Понятно</button></div></div>' : '';
    var headHtml = '<div class="page-head"><div><h1>Потребление</h1><p>' +
      (refsMode ? 'Быстрый ввод остатков с кормового стола по всем группам — вводите число и жмите Enter.'
        : (sheetMode ? (pilot ? 'Внесите суточную раздачу, поголовье и утренние остатки для каждой группы.' : 'Раздачи за сутки из Kepler и утренние остатки с кормового стола в одной таблице.')
          : 'Одна запись — одна группа за сутки. Считается сухое вещество на голову.')) +
      '</p></div><div class="actions">' +
      (recs.length ? '<button class="btn btn-sm only-phone" type="button" id="i-jump">К записям ↓</button>' : '') +
      '</div></div>' + mergeNotesHtml +
      (S.intakeDraftArchives().length ? '<p class="small"><a href="#/settings/data">Отложенные черновики потребления</a></p>' : '') + tabBarHtml;

    if (gridMode) {
      var grid = '<div class="fade-in' + (refsMode ? ' is-refs' : '') + '">' + headHtml +
        '<div class="card" id="is-card"></div>' +
        '<div class="card" id="i-list-card"></div></div>';
      if (sheetMode && $('[data-dp-sheet]', vEl)) V.dairyplan.paintAround(vEl, grid, ['#is-card']);
      else vEl.innerHTML = grid;
    } else {
      vEl.innerHTML = '<div class="fade-in">' + headHtml +
        C.goneBanner('intake') +
        (draft ? U.draftBanner('i-draft', (cur.group || 'группа не выбрана') + ' за ' + T.ruDate(cur.date)) : '') +
        '<div class="grid cols"><div><div class="card"><h2>' + (intakeEdit ? 'Правка записи' : 'Новая запись') + '</h2><div class="fields">' +
        '<label class="field"><span>Дата</span><input type="date" id="i-date" value="' + esc(cur.date) + '"></label>' +
        '<div class="field"><div class="field-top"><span>Группа</span><span class="muted small" id="i-gtype-info">' + esc(C.groupTypeBadge(cur.group, st, 'intake')) + '</span></div><select id="i-group" aria-label="Группа">' + options(st.groups, cur.group, '— группа —', 'новая группа') + '</select></div>' +
        '<label class="field"><span>Голов</span><input type="text" inputmode="numeric" data-i="heads" value="' + show(cur.heads) + '"></label>' +
        '<label class="field"><span>Роздано за сутки, кг</span><input type="text" inputmode="decimal" data-i="fed" value="' + show(cur.fed) + '"></label>' +
        '<div class="field"><div class="field-top"><span>СВ корма, %</span><button type="button" class="link-pill" id="i-dm-tmr" hidden></button></div><input type="text" inputmode="decimal" data-i="dm" aria-label="СВ корма, %" value="' + show(cur.dm) + '"></div>' +
        '<div class="field"><div class="field-top"><span>Остатки, кг</span><button type="button" class="link-pill' + (cur.refNone ? ' is-on' : '') + '" id="i-ref-none" aria-pressed="' + (cur.refNone ? 'true' : 'false') + '" title="Остатки в этот день не взвешивали — день не войдёт в средние">не взвешивали</button></div><input type="text" inputmode="decimal" data-i="ref" value="' + show(cur.ref) + '" placeholder="съели всё — 0" aria-label="Остатки, кг"></div>' +
        '<label class="field"><span>СВ остатков, %</span><input type="text" inputmode="decimal" data-i="refdm" value="' + show(cur.refdm) + '" placeholder="как у корма"></label>' +
        '<label class="field"><span>Миксер</span><select id="i-mixer">' + C.mixerOptionsHtml(st, cur.mixer) + '</select></label>' +
        '<label class="field"><span>Масса замеса, кг</span><input type="text" inputmode="decimal" data-i="batchKg" value="' + show(cur.batchKg) + '" placeholder="весь замес (даже на 2–3 гр.)"></label>' +
        '<label class="field"><span>Загрузка миксера, %</span><input type="text" inputmode="decimal" data-i="mixerFillPct" value="' + show(cur.mixerFillPct) + '" placeholder="авто по миксеру"></label>' +
        '<label class="field"><span>Ручной надой, кг/гол <small class="muted">(необяз.)</small></span><input type="text" inputmode="decimal" data-i="milk" value="' + show(cur.milk) + '" placeholder="например 32,5"></label>' +
        '<label class="field"><span>Комментарий</span><input type="text" id="i-comment" value="' + esc(cur.comment || '') + '"></label></div>' +
        '<div class="actions" style="margin-top:14px"><button class="btn btn-primary" type="button" id="i-save">Сохранить</button>' +
        (intakeEdit ? '<button class="btn" type="button" id="i-cancel">Отмена</button><button class="btn btn-danger" type="button" id="i-del">Удалить</button>' : '') + '</div></div></div>' +
        '<aside><div class="card live"><h2>Получается</h2><div id="i-live"></div></div></aside></div>' +
        '<div class="card" id="i-list-card"></div></div>';
    }

    if ($('#i-notes-ok')) $('#i-notes-ok').onclick = function () { S.clearMergeNotes(); $('#i-merge-notes').remove(); };
    $$('[data-imode]', vEl).forEach(function (btn) {
      btn.onclick = function () {
        var nextM = btn.dataset.imode;
        if (nextM === intakeMode) return;
        var stayInGrid = (intakeMode === 'sheet' || intakeMode === 'refs') && (nextM === 'sheet' || nextM === 'refs');
        if (!stayInGrid) {
          if (C.dirtyForm && !confirm('Есть несохранённые изменения. Переключить режим без сохранения?')) return;
          // Из «Одной группы» черновик ведомости не стираем: о нём здесь не спрашивали.
          if (intakeMode !== 'single') clearSheetDraft();
          intakeSheetState = null;
          C.dirtyForm = false;
        }
        intakeMode = nextM;
        C.forgetGone();
        if (root.history && root.history.replaceState) {
          root.history.replaceState(null, '', '#/intake' + (nextM === 'sheet' ? '' : '/' + nextM));
        }
        viewIntake();
      };
    });

    var recentRecords = function () {
      return C.filters.intake ? recs.filter(function (r) { return r.data.group === C.filters.intake; }) : recs;
    };
    var useIntakeDates = function () {
      var active = gridMode ? intakeSheetState.date : cur.date;
      // Вне рабочего режима в списке ниже нет ничего из DairyPlan: нужны только сутки ведомости,
      // а при правке записи — её сутки (подсказка о подтверждённом поголовье).
      if (!root.DairyPlan.live()) {
        var edited = !gridMode && intakeEdit && S.getRec(intakeEdit);
        S.useDairyPlanDates([edited ? edited.data.date : active]);
        return;
      }
      S.useDairyPlanDates(recentRecords().slice(0, intakeLimit).map(function (r) { return r.data.date; }).concat(active));
    };
    var hasFreshLocalKeplerRaw = function (targetDate) {
      if (!targetDate || !keplerLastRaw[targetDate]) return false;
      if (!Object.prototype.hasOwnProperty.call(keplerLastRev, targetDate)) return true;
      return (S.revOf('kp_' + targetDate) || 0) === (keplerLastRev[targetDate] || 0);
    };
    var effectiveKeplerDaysFor = function (targetDate, curSt) {
      var baseDays = S.allData ? (S.allData().keplerDays || []).slice() : (S.list ? S.list('kepler_day').map(function (r) { return r.data; }) : []);
      var raw = hasFreshLocalKeplerRaw(targetDate) ? keplerLastRaw[targetDate] : null;
      if (!raw) return baseDays;
      var sessions = S.sessions ? S.sessions().map(function (r) { return r.data; }).filter(function (x) { return x && x.date === targetDate; }) : [];
      var built = typeof T.buildKeplerDayData === 'function' ? T.buildKeplerDayData(raw, curSt, sessions) : null;
      var replacement = built || {
        date: targetDate,
        incomplete: true,
        groups: (raw.items || []).map(function (it) {
          return { gid: String(it.groupId || ''), kn: String(it.keplerName || ''), g: String(it.keplerName || '') };
        }),
        batches: []
      };
      return baseDays.filter(function (d) { return d && d.date !== targetDate; }).concat([replacement]);
    };

    var formFixedCalc = function (row, rec, curSt, todayStr) {
      var td = todayStr || todayIso();
      var rawCalc = inputCalc(row, curSt);
      var isSavedSame = Boolean(rec && sameRation(row, rec) && sameMilk(row, rec) && !hasFreshLocalKeplerRaw(row.date));
      if (isSavedSame) {
        var savedC = S.intakeCalcOf ? S.intakeCalcOf(rec, td) : null;
        if (!savedC) {
          var kDays0 = effectiveKeplerDaysFor(row.date, curSt);
          var evs0 = S.allData ? (S.allData().events || []) : [];
          var allIn0 = recs.length ? recs.map(function (r) { return r.data; }) : [rec.data];
          var idx0 = recs.findIndex(function (r) { return r.id === rec.id; });
          var fixed0 = T.intakeFixed(allIn0, kDays0, curSt, evs0, td);
          savedC = fixed0[idx0 >= 0 ? idx0 : 0];
          if (savedC && root.DairyPlan) root.DairyPlan.apply(savedC, rec.data, rec, true);
        }
        return { calc: savedC, isPreview: false, rawCalc: rawCalc };
      }
      if (!rawCalc.valid) {
        var inv = root.DairyPlan ? root.DairyPlan.apply(Object.assign({}, rawCalc), row, rec, false) : rawCalc;
        return { calc: inv, isPreview: true, rawCalc: rawCalc };
      }
      // T.intakeFixed считает раздачи, переводы и средние внутри группы: чужие записи на строку не влияют,
      // а без отбора вся история считалась бы на каждую строку и каждое нажатие клавиши.
      var others = recs.filter(function (r) {
        if (rec && r.id === rec.id) return false;
        var d = r.data || {};
        return String(d.group || '') === String(row.group || '') && d.date !== row.date;
      }).map(function (r) { return r.data; });
      var series = others.concat([row]);
      var kDays = effectiveKeplerDaysFor(row.date, curSt);
      var evs = S.allData ? (S.allData().events || []) : [];
      var fixedList = T.intakeFixed(series, kDays, curSt, evs, td);
      var c = fixedList[fixedList.length - 1] || Object.assign({}, rawCalc, { row: row });
      if (root.DairyPlan) root.DairyPlan.apply(c, row, rec, sameRation(row, rec));
      return { calc: c, isPreview: true, rawCalc: rawCalc };
    };

    var renderList = function () {
      var listCard = $('#i-list-card');
      if (!listCard) return;
      useIntakeDates();
      var td = todayIso();
      var curFiltered = recentRecords();
      var curShown = curFiltered.slice(0, intakeLimit).map(function (r) { return { id: r.id, calc: S.intakeCalcOf(r, td) }; }).filter(function (x) { return x.calc; });
      listCard.innerHTML = '<div class="card-head"><h2>Последние записи <small>показано ' + curShown.length + ' из ' + curFiltered.length + '</small></h2>' +
        '<div class="actions"><select id="i-fgroup" aria-label="Фильтр по группе">' + options(groupsSeen, C.filters.intake, 'все группы') + '</select>' +
        '<a class="link-pill" style="text-decoration:none" href="#/history/intake">Весь журнал →</a></div></div>' +
        (root.DairyPlan.live() && root.DairyPlan.loadingDays() ? '<p class="small muted">Загружаем надои DairyPlan за показанные дни…</p>' : '') +
        (curShown.length ? '<div class="tbl-wrap"><table><thead>' + C.intakeTableHeadHtml() + '</thead><tbody>' +
          curShown.map(function (it) { return C.intakeTableRowHtml(it, st, 'data-edit', it.id); }).join('') +
          '</tbody></table></div>' +
          (curFiltered.length > curShown.length ? '<button class="btn btn-block" type="button" id="i-more" style="margin-top:10px">Показать ещё (+30, осталось ' + (curFiltered.length - curShown.length) + ')</button>' : '')
          : '<div class="empty"><b>Записей пока нет</b>Внесите раздачу и остатки за сутки.</div>');
      $('#i-fgroup').onchange = function (e) { C.filters.intake = e.target.value; intakeLimit = 10; renderList(); };
      if ($('#i-more')) $('#i-more').onclick = function () { intakeLimit += 30; renderList(); };
      $$('[data-edit]', listCard).forEach(function (b) {
        b.onclick = function () {
          if (C.dirtyForm && !confirm('Есть несохранённые изменения. Перейти к другой записи без сохранения?')) return;
          if (gridMode) clearSheetDraft();
          intakeSheetState = null;
          C.dirtyForm = false;
          intakeEdit = b.dataset.edit;
          intakeMode = 'single';
          C.forgetGone();
          viewIntake();
          root.scrollTo(0, 0);
        };
      });
    };

    if (gridMode) {
      // Незаписанный ввод за другую дату: черновик у ведомости один, перенос не должен его затереть.
      var otherDraftDate = function (date) {
        var draft = sheetDraft();
        if (!draft || !draft.date || draft.date === date || !Array.isArray(draft.rows)) return '';
        return draft.rows.some(function (r) {
          if (!r) return false;
          var df = r.dirtyFields || {};
          return Object.keys(df).some(function (k) { return df[k]; }) || Boolean(r.draftConflicts && Object.keys(r.draftConflicts).length) ||
            (!r.existingId && [r.fed, r.ref, r.milk].some(T.isNum));
        }) ? draft.date : '';
      };
      var readMilkSheet = function (date) {
        var state = intakeSheetState;
        if (!state || state.date !== date || !S.intakeBaseMatches(state.base) || !$('#is-dp-milk')) return null;
        followSavedRows(state.rows);
        var saved = {};
        S.intakes().forEach(function (r) { if ((r.data || {}).date === date) saved[r.data.group] = r; });
        var rows = state.rows.map(function (rw) {
          var rec = saved[rw.group];
          var own = rec && rw.savedAt && rec.updatedAt === rw.savedAt;
          return {
            group: rw.group, heads: rw.heads, headsIncomplete: Boolean(rw.headsIncomplete), headsPartial: Boolean(rw.headsPartial),
            headsSource: rw.headsSource || '', headsRange: rw.headsRange || null, milk: rw.milk, milkDp: rw.milkDp,
            incomplete: !(T.isNum(rw.fed) && rw.fed > 0 && T.isNum(rw.dm)),
            stale: Boolean(rec && !own && (rec.id !== rw.existingId || (rec.rev || 0) !== (rw.baseRev || 0) ||
              String(rec.updatedAt || '') !== String(rw.baseUpdatedAt || '')))
          };
        });
        var other = otherDraftDate(date);
        return {
          rows: rows,
          blocked: other ? 'В ведомости за ' + T.ruDate(other) + ' остался незаписанный ввод. Сначала сохраните или сбросьте его.' :
            (syncSheetConflicts(state).length ? 'Сначала разрешите расхождение черновика с базой в ведомости.' : ''),
          signature: JSON.stringify([rows, Object.keys(saved).sort().map(function (g) {
            return [saved[g].id, saved[g].rev || 0, saved[g].updatedAt || ''];
          })])
        };
      };
      var applyMilkSheet = function (date, items) {
        var view = readMilkSheet(date);
        if (!view || view.blocked) return 0;
        var rows = intakeSheetState.rows, targets = [];
        var fits = items.every(function (item) {
          var found = rows.filter(function (rw) { return rw.group === item.group; });
          var candidate = { heads: item.heads, milk: item.perHead, milkDp: { kg: item.kg, heads: item.heads } };
          if (found.length !== 1 || found[0].heads !== item.heads || !(item.perHead > 0 && item.perHead <= 120) ||
              !T.milkDpState(candidate).ok) return false;
          targets.push([found[0], candidate]);
          return true;
        });
        if (!fits || !targets.length) return 0;
        // То, что человек увидел и подтвердил, дальше живёт как обычный ручной ввод: черновик и «Сохранить».
        targets.forEach(function (pair) {
          var rw = pair[0];
          rw.milk = pair[1].milk;
          rw.milkDp = pair[1].milkDp;
          rw.dirtyFields = rw.dirtyFields || {};
          rw.dirtyFields.milk = true;
        });
        C.dirtyForm = true;
        saveSheetDraft();
        paintSheet();
        return targets.length;
      };

      var saveSheetNow = null;
      var renderSheetCard = function () {
        var card = $('#is-card');
        if (!card) return;
        var paintNo = ++sheetPaint;
        st = S.settings();
        var sDate = intakeSheetState.date;
        useIntakeDates();
        var rows = intakeSheetState.rows;
        var unmapped = intakeSheetState.unmapped || [];
        var keplerOn = Boolean(S.state.info && S.state.info.kepler);
        var shiftSheetIso = function (iso, delta) {
          var d = new Date(iso + 'T12:00:00');
          d.setDate(d.getDate() + delta);
          return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
        };
        var displayRows = rows;
        if (refsMode) {
          var byG = {};
          rows.forEach(function (rw) { if (rw.group) byG[rw.group] = rw; });
          var allRefGroups = st.groups.slice();
          rows.forEach(function (rw) { if (rw.group && allRefGroups.indexOf(rw.group) < 0) allRefGroups.push(rw.group); });
          displayRows = allRefGroups.map(function (g) {
            if (byG[g]) return byG[g];
            var vr = makeSheetRow(g, sDate, null, null);
            vr._virtual = true;
            return vr;
          });
        }
        var materializeRow = function (rw) {
          if (!rw || !rw._virtual) return;
          delete rw._virtual;
          if (rows.indexOf(rw) < 0) {
            rows.push(rw);
            sortSheetRows(rows, st);
          }
        };
        var updateRefsTabBadge = function () {
          var el = $('#i-refs-tab-cnt');
          if (!el) return;
          el.textContent = refsTabBadgeText();
        };
        var calcRowInfo = function (rw) {
          var row = sheetRecData(rw, sDate), rec = rw.existingId && S.getRec(rw.existingId);
          row.milk = rw.milk;
          return formFixedCalc(row, rec, st, todayIso());
        };
        var calcRow = function (rw) {
          return calcRowInfo(rw).calc;
        };
        var rowOutcomeCells = function (rw, cOrInfo) {
          var info = (cOrInfo && Object.prototype.hasOwnProperty.call(cOrInfo, 'calc')) ? cOrInfo : { calc: cOrInfo, isPreview: false };
          var c = info.calc || { valid: false, check: '' };
          var isPreview = Boolean(info.isPreview);
          var fix = c.fix || null;
          var fixTxt = fix ? T.intakeFixText(fix) : '';
          var pctCell = '<span class="muted">—</span>';
          var dmiCell = '<span class="muted">—</span>';
          if (c.valid) {
            if (c.noFeed) {
              var nfLbl = fix && fix.kind === 'part' ? 'не все разд.' : (fix && fix.kind === 'bad' ? 'ост. > разд.' : 'вес не подтв.');
              pctCell = '<span class="muted small" title="' + esc(fixTxt || c.check) + '">' + esc(nfLbl) + '</span>';
              dmiCell = '<span class="muted small" title="' + esc(fixTxt || c.feFeedReason || c.check) + '">— (' + esc(nfLbl) + ')</span>';
              if (T.isNum(rw.fed)) {
                dmiCell += '<span class="is-submeta muted">введ. ' + show(rw.fed) + '\u00A0кг</span>';
              }
              if (T.isNum(c.milk) && c.feFeedReason) {
                dmiCell += '<span class="is-submeta t-warn" title="' + esc(c.feFeedReason) + '">FE нет · ' + esc(C.feShort(c.feFeedReason)) + '</span>';
              }
            } else if (T.isNum(c.refpct)) {
              var approx = fix && (fix.kind === 'load' || fix.kind === 'est') ? '≈\u00A0' : '';
              var hiWarn = c.refpct > 25 ? ' <span class="t-warn" title="Подозрительно высокий остаток (> 25 %) — проверьте вес">⚠</span>' : '';
              pctCell = '<b>' + approx + T.fix(c.refpct, 1) + '\u00A0%</b>' + hiWarn + ' ' + tag(c.verdict);
              var grpDm = (c.row && T.isNum(c.row.heads) && c.row.heads > 0) ? ('Расход СВ группы: ' + T.fmt(c.dmi * c.row.heads, 1) + ' кг СВ') : '';
              dmiCell = '<b' + (grpDm ? ' title="' + esc(grpDm) + '"' : '') + '>' + approx + T.fix(c.dmi, 1) + '</b>';
              if (fix && (fix.kind === 'load' || fix.kind === 'est') && T.isNum(fix.kg)) {
                var rawNote = T.isNum(rw.fed) && Math.abs(rw.fed - fix.kg) >= 0.5 ? (' · введ.\u00A0' + show(rw.fed)) : '';
                dmiCell += '<span class="is-submeta" title="' + esc(fixTxt) + '">скорр.\u00A0' + T.fmt(fix.kg, 0) + '\u00A0кг' + rawNote + '</span>';
              } else if (fix && fix.kind === 'manual') {
                dmiCell += '<span class="is-submeta" title="' + esc(fixTxt) + '">подтв. вручную</span>';
              }
              if (T.isNum(c.fe)) {
                var fePref = isPreview ? 'предв. FE\u00A0' : 'FE\u00A0';
                dmiCell += '<span class="is-submeta" title="' + esc((isPreview ? 'Предварительный расчёт до сохранения · ' : '') + (c.feStatus ? c.feStatus.label : 'Конверсия корма')) + '">' + fePref + T.fmt(c.fe, 2) + ' · ' + V.dairyplan.source(c.milkSource) + '</span>';
              } else if (T.isNum(c.milk) && c.feFeedReason) {
                dmiCell += '<span class="is-submeta t-warn" title="' + esc(c.feFeedReason) + '">FE нет · ' + esc(C.feShort(c.feFeedReason)) + '</span>';
              } else if (T.isNum(c.milk) && c.feReason === 'coverage' && c.milkSource === 'manual') {
                dmiCell += '<span class="is-submeta t-warn" title="Поголовье неполное, оценочное или менялось за сутки — молоко и корм нельзя отнести к одним коровам">FE нет · поголовье под вопросом</span>';
              } else if (isPreview) {
                dmiCell += '<span class="is-submeta muted">предв. (не сохр.)</span>';
              }
            } else {
              pctCell = '<span class="muted small">' + (rw.refNone ? 'не взвешивали' : 'ожид. ост.') + '</span>';
              dmiCell = '<span class="muted small">розд. ' + T.fix(c.feddm, 1) + (isPreview ? ' · предв.' : '') + '</span>';
            }
          } else if (T.isNum(rw.fed) && T.isNum(rw.heads)) {
            pctCell = '<span class="small t-bad">' + esc(c.check) + '</span>';
          } else if (refsMode && T.isNum(rw.ref)) {
            pctCell = '<span class="muted small">нет раздачи</span>';
          }
          return { pctCell: pctCell, dmiCell: dmiCell, milkCell: V.dairyplan.milk(c) + milkFromNote(rw) };
        };
        // Вес раздачи можно подтвердить, только если это действительно снимает запрет FE (в том числе у старых записей без пометки).
        var confirmUnblocks = function (rw, c) {
          if (!c || !c.feFeedReason || !T.isNum(rw.fed) || rw.fed <= 0) return false;
          var data = sheetRecData(rw, sDate);
          if (data.fedManual) return false;
          data.fedManual = true;
          delete data.fedEstimated;
          delete data.fedEstimatedNote;
          data.milk = rw.milk;
          var after = formFixedCalc(data, rw.existingId && S.getRec(rw.existingId), st, todayIso()).calc;
          return Boolean(after && after.valid && !after.noFeed && !after.feFeedReason);
        };
        var buildSummaryParts = function () {
          var srcRows = refsMode ? displayRows : rows;
          var withFed = 0, withRef = 0, noneRef = 0, ready = 0, mxPcts = [];
          srcRows.forEach(function (rw) {
            if (T.isNum(rw.fed) && rw.fed > 0) withFed++;
            if (T.isNum(rw.ref)) withRef++;
            else if (rw.refNone) noneRef++;
            var emptyRow = rw.fed === null && !refDone(rw) && rw.refdm === null && !rw.existingId;
            if (!emptyRow && T.validIntakeMilk(rw.milk) && inputCalc(sheetRecData(rw, sDate), st).valid) ready++;
            if (T.isNum(rw.mixerFillPct)) mxPcts.push(rw.mixerFillPct);
          });
          var emptyRefCnt = srcRows.length - withRef - noneRef;
          var noneTxt = noneRef ? ' · не взвешивали: <b>' + noneRef + '</b>' : '';
          var topHtml = '<span>Групп: <b>' + srcRows.length + '</b></span>' +
            '<span>Остатки внесены: <b>' + withRef + ' / ' + srcRows.length + '</b>' + noneTxt + '</span>' +
            '<span>Раздача: <b>' + withFed + ' / ' + srcRows.length + '</b></span>' +
            (!refsMode && mxPcts.length ? '<span>Ср. загрузка миксера: <b>' + T.fmt(T.mean(mxPcts), 0) + '\u00A0%</b></span>' : '');
          var footHtml = refsMode
            ? ('<span>Заполнено остатков: <b>' + withRef + '</b> из <b>' + srcRows.length + '</b>' + noneTxt + ' · с раздачей: <b>' + withFed + '</b> · готовы к сохранению: <b>' + ready + '</b></span>')
            : ('<span>Групп в ведомости: <b>' + srcRows.length + '</b> · с раздачей: <b>' + withFed + '</b> · с остатками: <b>' + withRef + '</b>' + noneTxt + ' · готовы к сохранению: <b>' + ready + '</b></span>');
          return { topHtml: topHtml, footHtml: footHtml, withFed: withFed, withRef: withRef, emptyRefCnt: emptyRefCnt };
        };
        // Снимок массовой отметки остатков храним только в памяти (не в черновике).
        var cloneDirty = function (df) {
          var out = {};
          if (df && typeof df === 'object') {
            Object.keys(df).forEach(function (k) { out[k] = df[k]; });
          }
          return out;
        };
        var bulkUndoTitle = function (u) {
          if (!u || !u.entries || !u.entries.length) return '';
          var n = u.entries.length;
          return u.kind === 'none'
            ? ('Вернуть ' + n + ' стр. к состоянию до «Остальные не взвешивали»')
            : ('Вернуть ' + n + ' стр. к состоянию до «Остальные съели всё (0)»');
        };
        var captureBulkUndo = function (kind, list) {
          return {
            kind: kind,
            entries: list.map(function (rw) {
              return {
                group: rw.group,
                ref: rw.ref,
                refNone: rw.refNone === true,
                hasRefBefore: Object.prototype.hasOwnProperty.call(rw, 'refBefore'),
                refBefore: rw.refBefore,
                dirtyFields: cloneDirty(rw.dirtyFields),
                wasVirtual: Boolean(rw._virtual)
              };
            })
          };
        };
        var dropBulkUndoGroup = function (group) {
          var u = intakeSheetState && intakeSheetState.refBulkUndo;
          if (!u || !u.entries || !u.entries.length) return;
          var next = u.entries.filter(function (ent) { return ent.group !== group; });
          if (next.length === u.entries.length) return;
          if (next.length) u.entries = next;
          else intakeSheetState.refBulkUndo = null;
          var uBtn = $('#ir-bulk-undo', card);
          if (uBtn) {
            if (next.length) {
              uBtn.textContent = '↶ Отменить (' + next.length + ')';
              uBtn.title = bulkUndoTitle(u);
            } else {
              uBtn.remove();
            }
          }
        };
        var buildSheetDpHeadsNoticeHtml = function () {
          var resetGroups = [];
          rows.forEach(function (rw) {
            if (!rw.existingId) return;
            var rec = S.getRec && S.getRec(rw.existingId);
            if (!rec) return;
            var rowData = sheetRecData(rw, sDate);
            if (!sheetRowChanged(rw, rowData)) return;
            rowData.milk = rw.milk;
            var n = dpHeadsEditNotice(rowData, rec);
            if (n && n.kind === 'reset') resetGroups.push(rw.group + ' (' + rec.data.heads + '\u00A0гол.)');
          });
          if (!resetGroups.length) return '';
          return '<span><b>DairyPlan (' + esc(resetGroups.join(', ')) + '):</b> поголовье подтверждено для текущей версии строки. Сохранение изменений значимых полей (поголовье, раздача, остатки и др.) снимет подтверждение — после проверки потребуется подтвердить поголовье заново; ручной надой не изменится.</span>';
        };
        var refreshSheetDpHeadsNotice = function () {
          var box = $('#is-dp-heads-warn', card);
          if (!box) return;
          var inner = buildSheetDpHeadsNoticeHtml();
          box.innerHTML = inner;
          box.hidden = !inner;
        };
        var updateRowUi = function (idx, keepBulkUndo) {
          var rw = (refsMode ? displayRows : rows)[idx];
          if (!rw) return;
          if (!keepBulkUndo) dropBulkUndoGroup(rw.group);
          var tr = $(refsMode ? ('tr[data-ir-row="' + idx + '"]') : ('tr[data-is-row="' + idx + '"]'), card);
          if (!tr) return;
          tr.classList.remove('is-row-err');
          var cells = rowOutcomeCells(rw, calcRowInfo(rw));
          var cPct = $('.is-cell-refpct', tr), cDmi = $('.is-cell-dmi', tr);
          if (cPct) cPct.innerHTML = cells.pctCell;
          if (cDmi) cDmi.innerHTML = cells.dmiCell;
          var cMilk = $('.dp-milk', tr);
          if (cMilk) cMilk.innerHTML = cells.milkCell;
          refreshSheetDpHeadsNotice();
          var noneBtn = $(refsMode ? '[data-ir-none]' : '[data-is-none]', tr);
          if (noneBtn) {
            noneBtn.classList.toggle('is-on', rw.refNone === true);
            noneBtn.setAttribute('aria-pressed', rw.refNone ? 'true' : 'false');
            if (!refsMode) noneBtn.textContent = rw.refNone ? '✓ не взвешивали' : 'не взвешивали';
          }
          var refInp = $(refsMode ? 'input[data-ir-idx]' : 'input[data-is-field="ref"]', tr);
          if (refInp) refInp.placeholder = rw.refNone ? '—' : (refsMode ? 'кг' : 'остатки');
          var parts = buildSummaryParts();
          var footSum = $('#is-summary', card), topSum = $('#is-top-summary', card);
          if (footSum) footSum.innerHTML = parts.footHtml;
          if (topSum) topSum.innerHTML = parts.topHtml;
          var empBtn = $('#ir-only-empty', card);
          if (empBtn) empBtn.textContent = 'Только пустые (' + parts.emptyRefCnt + ')';
          updateRefsTabBadge();
        };

        var missingK = intakeSheetState.missingFromKepler || [];
        var estRowsCnt = rows.filter(function (rw) { return (rw.estimatedCount || 0) > 0; }).length;
        var incHeadsCnt = rows.filter(function (rw) { return rw.headsIncomplete; }).length;
        var partHeadsCnt = rows.filter(function (rw) { return rw.headsPartial; }).length;
        var unmappedHtml = unmapped.length ? '<div class="kp-unmapped-box" id="is-unmapped-box">' +
          '<div><b>Новые группы из Kepler не привязаны (' + unmapped.length + '):</b> ' +
          esc(unmapped.slice(0, 6).map(function (u) { return u.keplerName + ' (' + T.fmt(u.fedKg, 0) + ' кг)'; }).join(', ')) +
          (unmapped.length > 6 ? ' и ещё ' + (unmapped.length - 6) : '') + '</div>' +
          '<div class="actions"><button class="btn btn-sm btn-primary" type="button" id="is-quick-map">Завести в справочник и добавить в ведомость</button>' +
          '<a class="btn btn-sm" href="#/settings/integrations">Настройки</a></div></div>' : '';
        var estWarnHtml = estRowsCnt ? '<div class="warn-inline" id="is-est-warn" style="margin:0 0 10px">' +
          '<span>В Kepler у <b>' + estRowsCnt + '</b> групп(ы) вес выгрузки ≤ 0 — масса взята из фактической загрузки миксера (отмечено «по загр. · проверьте»).</span></div>' : '';
        var incWarnHtml = incHeadsCnt ? '<div class="warn-inline" id="is-inc-warn" style="margin:0 0 10px">' +
          '<span>У <b>' + incHeadsCnt + '</b> объединённ(ой/ых) групп не по всем секциям Kepler получено поголовье — неполная сумма не подставлена, проверьте поле «Голов».</span></div>' : '';
        var partWarnHtml = partHeadsCnt ? '<div class="warn-inline" id="is-part-warn" style="margin:0 0 10px">' +
          '<span>У <b>' + partHeadsCnt + '</b> групп(ы) снимки Kepler получены не по всем раздачам — поголовье оценочное, проверьте и при необходимости подтвердите поле «Голов».</span></div>' : '';
        var missingHtml = missingK.length ? '<div class="kp-unmapped-box" id="is-missing-box" style="margin-bottom:10px">' +
          '<div><b>Нет раздач в Kepler за ' + esc(T.ruDate(sDate)) + ' (' + missingK.length + '):</b> ' +
          esc(missingK.slice(0, 8).join(', ')) + (missingK.length > 8 ? ' и ещё ' + (missingK.length - 8) : '') +
          ' <span class="muted">(возможна задержка синхронизации планшета или раздача вне Kepler)</span></div>' +
          '<div class="actions"><button class="btn btn-sm" type="button" id="is-add-missing">Добавить в ведомость</button></div></div>' : '';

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

        var renderHeadsSub = function (rw, idx) {
          if (rw.headsEdited && !T.validIntakeHeads(rw.heads)) {
            return '<span class="is-submeta is-heads-sub t-bad">' + headsHint + '</span>';
          }
          if (rw.headsIncomplete) {
            var confirmInc = (T.isNum(rw.heads) && rw.heads > 0)
              ? ' · <button type="button" class="link-inline" data-is-confirm-h="' + idx + '" title="Подтвердить это фактическое поголовье и снять предупреждение">подтв.</button>'
              : '';
            return '<span class="is-submeta is-heads-sub t-warn" title="' + esc(rw.headsIncompleteNote || 'Не по всем группам Kepler получено поголовье') + '">неполн. · проверьте' + confirmInc + '</span>';
          }
          if (rw.headsPartial) {
            var partTip = [rw.headsPartialNote || 'Не по всем раздачам получены снимки Kepler', rw.headsKeplerNote || ''].filter(Boolean).join(' · ');
            var confirmPart = (T.isNum(rw.heads) && rw.heads > 0)
              ? ' · <button type="button" class="link-inline" data-is-confirm-h="' + idx + '" title="Подтвердить это фактическое поголовье и снять предупреждение">подтв.</button>'
              : '';
            return '<span class="is-submeta is-heads-sub t-warn" title="' + esc(partTip) + '">ч. снимки · проверьте' + confirmPart + '</span>';
          }
          if (rw.headsEdited && T.isNum(rw.keplerHeadsHint) && rw.keplerHeadsHint !== rw.heads) {
            var khTitle = 'В Kepler: ' + rw.keplerHeadsHint + ' гол.' + (rw.keplerHeadsNote ? ' (' + rw.keplerHeadsNote + ')' : '') + '. Нажмите, чтобы применить';
            return '<span class="is-submeta is-heads-sub">вручную · <button type="button" class="link-inline" data-is-apply-kh="' + idx + '" title="' + esc(khTitle) + '">Kepler: ' + rw.keplerHeadsHint + '</button></span>';
          }
          if (rw.headsEdited) {
            return '<span class="is-submeta is-heads-sub">вручную</span>';
          }
          if (T.isNum(rw.headsPrev) && rw.headsPrev !== rw.heads) {
            return '<span class="is-submeta is-heads-sub"' + (rw.headsKeplerNote ? ' title="' + esc(rw.headsKeplerNote) + '"' : '') + '>Kepler · было ' + rw.headsPrev + '</span>';
          }
          if (Array.isArray(rw.headsRange) && rw.headsRange.length === 2 && rw.headsRange[0] !== rw.headsRange[1]) {
            var rgTitle = rw.headsKeplerNote || ('За сутки поголовье менялось: ' + rw.headsRange[0] + '–' + rw.headsRange[1] + ' гол.');
            return '<span class="is-submeta is-heads-sub t-warn" title="' + esc(rgTitle) + '">ср. ' + rw.headsRange[0] + '–' + rw.headsRange[1] + '</span>';
          }
          if (rw.headsSource === 'snapshot' || rw.headsSource === 'leftovers') {
            return '<span class="is-submeta is-heads-sub">на ' + esc(shortDate(sDate)) + '</span>';
          }
          if (rw.headsSource === 'current') {
            return '<span class="is-submeta is-heads-sub t-warn" title="Исторический снимок недоступен — взят текущий справочник Kepler">тек. справ.</span>';
          }
          if (rw.headsSource === 'prev') {
            return '<span class="is-submeta is-heads-sub">с пред. дня</span>';
          }
          return '<span class="is-submeta is-heads-sub"></span>';
        };

        // Снимок строки на момент входа в поле: пока текст непонятен, строка целиком остаётся прежней.
        var cloneSnapVal = function (v) {
          if (v === null || typeof v !== 'object') return v;
          return JSON.parse(JSON.stringify(v));
        };
        var cloneRowSnap = function (rw) {
          var snap = {};
          Object.keys(rw).forEach(function (k) { snap[k] = cloneSnapVal(rw[k]); });
          return snap;
        };
        var restoreRowSnap = function (rw, snap) {
          Object.keys(rw).forEach(function (k) {
            if (!Object.prototype.hasOwnProperty.call(snap, k)) delete rw[k];
          });
          Object.keys(snap).forEach(function (k) { rw[k] = cloneSnapVal(snap[k]); });
          if (snap._virtual) {
            rw._virtual = true;
            var pos = rows.indexOf(rw);
            if (pos >= 0) rows.splice(pos, 1);
          }
        };
        // При удалении поля с фокусом приходит запоздалый blur: дата или ведомость уже другие, а rows здесь прежние.
        var cardStale = function () {
          return !intakeSheetState || intakeSheetState.rows !== rows || paintNo !== sheetPaint || !S.intakeBaseMatches(intakeSheetState.base);
        };
        var conflictLabel = { heads: 'Поголовье', fed: 'Раздача', dm: 'СВ корма', ref: 'Остатки', refdm: 'СВ остатков', milk: 'Надой', comment: 'Комментарий' };
        var conflictUnit = { heads: ' гол.', fed: ' кг', dm: ' %', ref: ' кг', refdm: ' %', milk: ' кг/гол' };
        var conflictValue = function (field, val, meta) {
          if (field === 'ref' && meta.refNone && !T.isNum(val)) return 'не взвешивали';
          if (_normIntakeField(val) === null) return 'пусто';
          var unit = conflictUnit[field] || '';
          if (field === 'fed') unit += meta.estimatedCount > 0 ? ' (оценка)' : (meta.fedEdited ? ' (подтв. вручную)' : ' (без ручного подтверждения)');
          if (field === 'milk' && meta.milkDp) unit += ' (DairyPlan, ' + T.fmt(meta.milkDp.kg, 3) + ' кг на ' + meta.milkDp.heads + ' гол.)';
          return (field === 'comment' ? String(val) : show(val)) + unit;
        };
        var renderDraftConflictInline = function (rw, field) {
          var cf = rw.draftConflicts && rw.draftConflicts[field];
          if (!cf) return '';
          var fromDraft = esc(conflictValue(field, cf.draftVal, cf.meta));
          var fromServer = esc(conflictValue(field, cf.serverVal, cf.serverMeta));
          return '<span class="is-submeta t-warn" data-draft-field="' + field + '">черновик: <b>' + fromDraft + '</b> (в базе ' + fromServer + ')' +
            ' · <button type="button" class="link-inline" data-draft-pick="draft" data-draft-grp="' + esc(rw.group) + '" data-draft-fk="' + field + '">взять ' + fromDraft + '</button>' +
            ' · <button type="button" class="link-inline" data-draft-pick="server" data-draft-grp="' + esc(rw.group) + '" data-draft-fk="' + field + '">оставить ' + fromServer + '</button></span>';
        };

        var renderFedSub = function (rw, idx) {
          var unloadParts = [];
          if (rw.unloadCount) {
            unloadParts.push(rw.unloadCount + '\u00A0разд.' + (rw.firstAt && rw.lastAt && rw.firstAt !== rw.lastAt ? (' ' + rw.firstAt + '–' + rw.lastAt) : (rw.firstAt ? ' ' + rw.firstAt : '')));
          }
          var baseSub = unloadParts.length ? '<span class="is-submeta">' + unloadParts.join('') + '</span>' : '';
          var estHtml;
          var calc = (rw.estimatedCount || 0) > 0 ? null : calcRow(rw);
          if ((rw.estimatedCount || 0) > 0) {
            var confirmFed = (T.isNum(rw.fed) && rw.fed > 0)
              ? ' · <button type="button" class="link-inline" data-is-confirm-f="' + idx + '" title="Подтвердить фактическую массу раздачи этой группы">подтв.</button>'
              : '';
            estHtml = '<span class="is-submeta is-fed-est t-warn" title="' + esc(rw.estimatedNote || 'Вес выгрузки в Kepler ≤ 0 — взята фактическая загрузка миксера') + '">по загр. · проверьте' + confirmFed + '</span>';
          } else if (rw.fedEdited && T.isNum(rw.keplerFedHint) && Math.abs(rw.keplerFedHint - (rw.fed || 0)) >= 0.1) {
            var kfTitle = 'В Kepler: ' + T.fmt(rw.keplerFedHint, 0) + ' кг. Нажмите, чтобы подставить значение Kepler';
            estHtml = '<span class="is-submeta is-fed-est">подтв. вручную · <button type="button" class="link-inline" data-is-apply-kf="' + idx + '" title="' + esc(kfTitle) + '">Kepler: ' + T.fmt(rw.keplerFedHint, 0) + '</button></span>';
          } else if (rw.fedEdited && T.isNum(rw.fed) && rw.fed > 0) {
            estHtml = '<span class="is-submeta is-fed-est">подтв. вручную</span>';
          } else {
            estHtml = '<span class="is-submeta is-fed-est" hidden></span>';
          }
          if (calc && confirmUnblocks(rw, calc)) {
            estHtml = '<span class="is-submeta is-fed-est t-warn" title="' + esc(calc.feFeedReason + '. Если ' + show(rw.fed) + ' кг — фактическая раздача этой группы, подтвердите и сохраните ведомость') + '">' +
              esc(C.feShort(calc.feFeedReason)) + ' · <button type="button" class="link-inline" data-is-confirm-f="' + idx + '">подтв. ' + show(rw.fed) + '\u00A0кг</button></span>';
          }
          return baseSub + estHtml + renderDraftConflictInline(rw, 'fed');
        };

        var refreshDraftAfterRestore = function (forceDirty) {
          if (!intakeSheetState) return;
          var conflictsLeft = syncSheetConflicts(intakeSheetState).length > 0;
          var hasUnsaved = conflictsLeft || rows.some(function (rw) {
            if (!rw.existingId) return true;
            if (rw.dirtyFields && Object.keys(rw.dirtyFields).some(function (k) { return Boolean(rw.dirtyFields[k]); })) return true;
            return sheetRowChanged(rw, sheetRecData(rw, sDate));
          });
          if (hasUnsaved) {
            saveSheetDraft();
          } else {
            intakeSheetState.restoredDraft = false;
            clearSheetDraft();
          }
          C.dirtyForm = Boolean(hasUnsaved || forceDirty);
        };
        var snapDomEl = function (el) {
          if (!el) return null;
          return { el: el, cls: el.className, title: el.getAttribute('title'), hidden: el.hidden, nodes: Array.prototype.slice.call(el.childNodes) };
        };
        var restoreDomEl = function (sn) {
          if (!sn || !sn.el) return;
          var el = sn.el;
          el.className = sn.cls;
          if (sn.title === null) el.removeAttribute('title'); else el.setAttribute('title', sn.title);
          el.hidden = Boolean(sn.hidden);
          while (el.firstChild) el.removeChild(el.firstChild);
          sn.nodes.forEach(function (n) { el.appendChild(n); });
        };

        var initSummaryParts = buildSummaryParts();
        var topSummaryHtml = (refsMode ? displayRows.length : rows.length) ? ('<div class="sheet-summary-bar" id="is-top-summary">' + initSummaryParts.topHtml + '</div>') : '';
        var yestIso = shiftSheetIso(todayIso(), -1);
        var yestPendingCnt = refsMode && sDate !== yestIso
          ? recs.filter(function (r) { var d = r.data || {}; return d.date === yestIso && T.isNum(d.fed) && d.fed > 0 && !refDone(d); }).length
          : 0;
        var yestBannerHtml = yestPendingCnt
          ? '<div class="kp-unmapped-box" id="ir-yest-hint" style="margin:0 0 10px"><div>За вчера (<b>' + esc(shortDate(yestIso)) + '</b>) раздачи есть, но не внесены остатки у <b>' + yestPendingCnt + '</b> гр.</div>' +
            '<div class="actions"><button class="btn btn-sm btn-primary" type="button" id="ir-open-yest">Открыть вчера</button></div></div>'
          : '';
        var draftConflictsList = syncSheetConflicts(intakeSheetState);
        var draftConflictsHtml = draftConflictsList.length
          ? '<div class="kp-unmapped-box" id="is-draft-conflicts" style="margin:0 0 10px;border-left:4px solid var(--corn)">' +
            '<div><b>Черновик за ' + esc(T.ruDate(sDate)) + ' расходится с обновлённой записью в базе (' + draftConflictsList.length + '):</b>' +
            '<div class="small" style="margin-top:4px">' + draftConflictsList.map(function (cf) {
              var fromDraft = esc(conflictValue(cf.field, cf.draftVal, cf.meta));
              var fromServer = esc(conflictValue(cf.field, cf.serverVal, cf.serverMeta));
              return '<div style="margin:3px 0" data-conflict-item="' + esc(cf.group + ':' + cf.field) + '"><b>' + esc(cf.group) + '</b> · ' + conflictLabel[cf.field] +
                ': в черновике <b>' + fromDraft + '</b> (рев.\u00A0' + cf.draftRev + '), в базе <b>' + fromServer + '</b> (рев.\u00A0' + cf.serverRev + ') — ' +
                '<button type="button" class="link-inline" data-draft-pick="draft" data-draft-grp="' + esc(cf.group) + '" data-draft-fk="' + cf.field + '">взять из черновика (' + fromDraft + ')</button> · ' +
                '<button type="button" class="link-inline" data-draft-pick="server" data-draft-grp="' + esc(cf.group) + '" data-draft-fk="' + cf.field + '">оставить из базы (' + fromServer + ')</button></div>';
            }).join('') + '</div></div>' +
            '<div class="actions"><button class="btn btn-sm" type="button" id="is-accept-all-draft">Применить все из черновика</button>' +
            '<button class="btn btn-sm" type="button" id="is-keep-all-server">Оставить все из базы</button></div></div>'
          : '';
        var draftBannerHtml = intakeSheetState.restoredDraft
          ? '<div class="warn-inline" id="is-draft-banner" style="margin:0 0 10px"><span>Восстановлен несохранённый черновик ведомости за ' + esc(T.ruDate(sDate)) + '.</span>' +
            '<button class="btn btn-sm" type="button" id="is-clear-draft">Сбросить черновик</button></div>'
          : '';
        var dpHeadsNoticeInner = buildSheetDpHeadsNoticeHtml();
        var dpHeadsWarnHtml = '<div class="warn-inline" id="is-dp-heads-warn" data-dp-heads-hint="sheet" style="margin:0 0 10px"' + (dpHeadsNoticeInner ? '' : ' hidden') + '>' + dpHeadsNoticeInner + '</div>';
        var allNoticesRaw = yestBannerHtml + draftConflictsHtml + draftBannerHtml + dpHeadsWarnHtml + unmappedHtml + (refsMode ? '' : (estWarnHtml + incWarnHtml + partWarnHtml + missingHtml));
        var noticesWrapHtml = '<div class="sheet-notices">' + allNoticesRaw + '</div>';

        var tblHtml = '';
        if (refsMode) {
          var visIdxList = [];
          displayRows.forEach(function (rw, idx) {
            if (!refsOnlyEmpty || !refDone(rw)) visIdxList.push(idx);
          });
          var lastVisIdx = visIdxList.length ? visIdxList[visIdxList.length - 1] : -1;
          tblHtml = displayRows.length ? '<div class="tbl-wrap"><table class="intake-sheet-tbl intake-refs-tbl"><thead><tr>' +
            '<th class="ir-num-col">№</th><th class="l">Группа</th><th class="is-ref-col">Остатки, кг</th><th class="l">Остаток, %</th><th>СВ/гол, кг</th>' +
            '</tr></thead><tbody>' + displayRows.map(function (rw, idx) {
            var cInfo = calcRowInfo(rw), cells = rowOutcomeCells(rw, cInfo);
            var gtLbl = T.GROUP_TYPE_LABEL[T.groupTypeFor(rw.group, st)] || 'Дойные';
            var grpSub = gtLbl + (T.isNum(rw.fed) && rw.fed > 0 ? (' · розд. ' + T.fmt(rw.fed, 0) + '\u00A0кг') : ' · раздача не внесена');
            var hasRef = T.isNum(rw.ref);
            var isHidden = refsOnlyEmpty && refDone(rw);
            return '<tr data-ir-row="' + idx + '"' + (isHidden ? ' hidden' : '') + '>' +
              '<td class="ir-num-col muted small">' + (idx + 1) + '</td>' +
              '<td class="l is-grp-cell"><b>' + esc(rw.group) + '</b><small>' + esc(grpSub) + '</small></td>' +
              '<td class="is-ref-col"><div class="ir-ref-wrap">' +
                '<input type="text" inputmode="decimal" enterkeyhint="' + (idx === lastVisIdx ? 'done' : 'next') + '" class="is-inp ir-ref-inp' + (hasRef ? ' is-filled' : '') + '" data-ir-idx="' + idx + '" data-grp="' + esc(rw.group) + '" value="' + show(rw.ref) + '" placeholder="' + (rw.refNone ? '—' : 'кг') + '" aria-label="Остатки кг ' + esc(rw.group) + '" autocomplete="off">' +
                '<button type="button" class="ir-zero-btn" tabindex="-1" data-ir-zero="' + idx + '" title="Съели всё, остатков нет (0 кг)">0</button>' +
                '<button type="button" class="ir-zero-btn ir-none-btn' + (rw.refNone ? ' is-on' : '') + '" tabindex="-1" data-ir-none="' + idx + '" aria-pressed="' + (rw.refNone ? 'true' : 'false') + '" title="Остатки в этот день не взвешивали — группа не попадёт в средние">не взв.</button>' +
              '</div></td>' +
              '<td class="l is-cell-refpct">' + cells.pctCell + '</td>' +
              '<td class="is-cell-dmi">' + cells.dmiCell + '</td>' +
              '</tr>';
          }).join('') +
            (refsOnlyEmpty && !visIdxList.length ? '<tr><td colspan="5" style="text-align:center;padding:18px 10px;white-space:normal"><div class="empty" style="padding:4px 0"><b>Все остатки заполнены</b>Пустых окошек не осталось — можно сохранять.</div></td></tr>' : '') +
            '</tbody></table></div>' +
            '<p class="small muted" style="margin:8px 0 0">Enter переходит к следующей группе · можно вводить сумму ковшей, например <code>80+45</code> · «0» — съели всё, «не взв.» — остатки не взвешивали, такой день не входит в средние.</p>' +
            '<div class="intake-sheet-foot"><div class="small muted" id="is-summary">' + initSummaryParts.footHtml + '</div>' +
            '<div class="actions"><button class="btn btn-primary" type="button" id="is-save">Сохранить остатки</button></div></div>'
            : '<div class="empty"><b>В справочнике пока нет групп</b>Добавьте группы стада в <a href="#/settings/farm">Настройках</a>, чтобы появилась ведомость остатков.</div>';
        } else {
          tblHtml = rows.length ? '<div class="tbl-wrap intake-sheet-wrap"><table class="intake-sheet-tbl"><thead><tr>' +
            '<th class="l">Группа</th><th>Голов</th><th>Роздано, кг</th><th>Загрузка микс.</th><th>СВ корма, %</th><th class="is-ref-col">Остатки, кг</th><th>СВ ост., %</th><th class="is-milk-col" title="Ручной надой имеет приоритет">Надой, кг/гол</th><th class="l">Остаток, %</th><th>СВ/гол, кг</th>' +
            '</tr></thead><tbody>' + rows.map(function (rw, idx) {
            var cInfo = calcRowInfo(rw), cells = rowOutcomeCells(rw, cInfo);
            var badge = C.groupTypeBadge(rw.group, st, 'intake');
            var unloadSub = renderFedSub(rw, idx);
            var headsSub = renderHeadsSub(rw, idx) + renderDraftConflictInline(rw, 'heads');
            var dmSub = rw.dmHint ? ('<span class="is-submeta">' + esc(rw.dmHint) + '</span>') : '';
            return '<tr data-is-row="' + idx + '">' +
              '<td class="l is-grp-cell"><b>' + esc(rw.group) + '</b><small>' + esc(badge) + '</small></td>' +
              '<td><input type="text" inputmode="numeric" class="is-inp" data-grp="' + esc(rw.group) + '" data-is-idx="' + idx + '" data-is-field="heads" value="' + show(rw.heads) + '" aria-label="Голов ' + esc(rw.group) + '" aria-description="' + headsHint + '"' +
              (rw.headsEdited && !T.validIntakeHeads(rw.heads) ? ' aria-invalid="true"' : '') + '>' + headsSub + '</td>' +
              '<td><input type="text" inputmode="decimal" class="is-inp is-inp-wide" data-grp="' + esc(rw.group) + '" data-is-idx="' + idx + '" data-is-field="fed" value="' + show(rw.fed) + '" aria-label="Роздано кг ' + esc(rw.group) + '">' + unloadSub + '</td>' +
              '<td>' + renderMixerFillCell(rw) + '</td>' +
              '<td><input type="text" inputmode="decimal" class="is-inp" data-grp="' + esc(rw.group) + '" data-is-idx="' + idx + '" data-is-field="dm" value="' + show(rw.dm) + '" placeholder="СВ %" aria-label="СВ корма % ' + esc(rw.group) + '">' + dmSub + '</td>' +
              '<td class="is-ref-col"><input type="text" inputmode="decimal" class="is-inp is-inp-wide is-inp-ref" data-grp="' + esc(rw.group) + '" data-is-idx="' + idx + '" data-is-field="ref" value="' + show(rw.ref) + '" placeholder="' + (rw.refNone ? '—' : 'остатки') + '" aria-label="Остатки кг ' + esc(rw.group) + '">' +
                '<span class="is-submeta"><button type="button" class="link-inline is-none-link' + (rw.refNone ? ' is-on' : '') + '" tabindex="-1" data-is-none="' + idx + '" aria-pressed="' + (rw.refNone ? 'true' : 'false') + '" title="Остатки в этот день не взвешивали — группа не попадёт в средние">' + (rw.refNone ? '✓ не взвешивали' : 'не взвешивали') + '</button></span></td>' +
              '<td><input type="text" inputmode="decimal" class="is-inp" data-grp="' + esc(rw.group) + '" data-is-idx="' + idx + '" data-is-field="refdm" value="' + show(rw.refdm) + '" placeholder="= корм" aria-label="СВ остатков % ' + esc(rw.group) + '"></td>' +
              '<td class="is-milk-col"><input type="text" inputmode="decimal" class="is-inp" data-grp="' + esc(rw.group) + '" data-is-idx="' + idx + '" data-is-field="milk" value="' + show(rw.milk) + '" placeholder="вручную" aria-label="Ручной надой кг/гол ' + esc(rw.group) + '"><div class="dp-milk">' + cells.milkCell + '</div>' + renderDraftConflictInline(rw, 'milk') + '</td>' +
              '<td class="l is-cell-refpct">' + cells.pctCell + '</td>' +
              '<td class="is-cell-dmi">' + cells.dmiCell + '</td>' +
              '</tr>';
          }).join('') + '</tbody></table></div>' +
            '<div class="intake-sheet-foot"><div class="small muted" id="is-summary">' + initSummaryParts.footHtml + '</div>' +
            '<div class="actions"><button class="btn btn-primary" type="button" id="is-save">Сохранить ведомость за сутки</button></div></div>'
            : '<div class="empty"><b>Ведомость за ' + esc(T.ruDate(sDate)) + ' пока пуста</b>' +
              (pilot ? 'Нажмите «＋ Все группы стада» и заполните ведомость вручную.' :
                keplerOn ? 'Нажмите «Подтянуть раздачи из Kepler», чтобы загрузить суточные раздачи и поголовье, или добавьте все группы вручную.'
                : 'Подключите Kepler в <a href="#/settings/integrations">Настройках</a> для автозагрузки раздач или нажмите «＋ Все группы стада».') + '</div>';
        }

        var batches = (intakeSheetState.batches || []).map(function (b) { return Object.assign({}, b, { mixerName: T.localMixer(b.mixerName, st) }); });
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

        var bulkUndo = intakeSheetState.refBulkUndo;
        var bulkUndoCnt = (bulkUndo && bulkUndo.entries) ? bulkUndo.entries.length : 0;
        var bulkUndoHtml = bulkUndoCnt
          ? '<button class="btn btn-sm" type="button" id="ir-bulk-undo" title="' + esc(bulkUndoTitle(bulkUndo)) + '">↶ Отменить (' + bulkUndoCnt + ')</button>'
          : '';
        var rightToolsHtml = refsMode
          ? (displayRows.length ? '<div class="intake-sheet-bulk">' +
            '<button class="btn btn-sm" type="button" id="ir-zero-rest" title="Съели всё: поставить 0 кг во все пустые остатки">Остальные съели всё (0)</button>' +
            '<button class="btn btn-sm" type="button" id="ir-none-rest" title="Отметить все пустые остатки как «не взвешивали»">Остальные не взвешивали</button>' +
            bulkUndoHtml +
            '<button type="button" class="link-pill' + (refsOnlyEmpty ? ' is-on' : '') + '" id="ir-only-empty">Только пустые (' + initSummaryParts.emptyRefCnt + ')</button>' +
            '</div>' : '')
          : (rows.length ? '<div class="intake-sheet-bulk">' +
            '<input type="text" inputmode="decimal" id="is-bulk-dm" placeholder="СВ %" aria-label="СВ корма для пустых строк, %">' +
            '<button class="btn btn-sm" type="button" id="is-apply-dm">Заполнить пустые СВ</button>' +
            '</div>' : '');

        V.dairyplan.paintAround(card, '<div class="intake-sheet-bar">' +
          '<div class="intake-sheet-ctrl">' +
          '<div class="field"><span>Дата кормовых суток</span><div class="step-group">' +
          '<button type="button" class="step-btn" id="is-prev-day" title="Предыдущий день" aria-label="Предыдущий день">‹</button>' +
          '<input type="date" id="is-date" aria-label="Дата кормовых суток" value="' + esc(sDate) + '" style="width:155px">' +
          '<button type="button" class="step-btn" id="is-next-day" title="Следующий день" aria-label="Следующий день">›</button>' +
          '</div></div>' +
          (pilot ? '' : '<button class="btn ' + (keplerOn && (!refsMode || !initSummaryParts.withFed) ? 'btn-primary' : '') + '" type="button" id="is-pull">Подтянуть раздачи из Kepler</button>') +
          (!refsMode ? '<button class="btn" type="button" id="is-fill-groups">＋ Все группы стада</button>' : '') +
          (!refsMode ? '<button class="btn" type="button" id="is-dp-milk" hidden>Загрузить молоко из DairyPlan</button>' : '') +
          '</div>' + rightToolsHtml +
          '</div>' + noticesWrapHtml + topSummaryHtml + tblHtml + (refsMode ? '' : '<section class="dp-sheet" data-dp-sheet hidden></section>' + mixerDayHtml), ['[data-dp-sheet]']);
        var paintMilkButton = function () {
          var milkBtn = $('#is-dp-milk', card), dp = root.DairyPlan && root.DairyPlan.current && root.DairyPlan.current();
          if (milkBtn) milkBtn.hidden = !(dp && dp.config && V.dairyplan.loadMilk);
        };
        if (!refsMode) {
          milkSheetApi = {
            read: readMilkSheet,
            apply: applyMilkSheet
          };
          if ($('#is-dp-milk', card)) $('#is-dp-milk', card).onclick = function () {
            if (!checkOpenBase(openedBase) || cardStale()) return;
            var date = sDate;
            V.dairyplan.loadMilk({
              date: date,
              read: function () { return milkSheetApi && milkSheetApi.read(date); },
              apply: function (items) { return milkSheetApi ? milkSheetApi.apply(date, items) : 0; }
            });
          };
        }
        paintMilkButton();
        refreshDairyPlan = function () {
          if (cardStale()) return;
          paintMilkButton();
          var panel = $('[data-dp-sheet]', card);
          if (panel) V.dairyplan.sheet(panel, sDate);
          $$('tr[data-is-row], tr[data-ir-row]', card).forEach(function (tr) {
            var rw = displayRows[Number(refsMode ? tr.dataset.irRow : tr.dataset.isRow)];
            var cells = rowOutcomeCells(rw, calcRowInfo(rw));
            var dmi = $('.is-cell-dmi', tr), milk = $('.dp-milk', tr);
            if (dmi) dmi.innerHTML = cells.dmiCell;
            if (milk) milk.innerHTML = cells.milkCell;
          });
          refreshSheetDpHeadsNotice();
          renderList();
        };
        var panel = $('[data-dp-sheet]', card);
        if (panel) V.dairyplan.sheet(panel, sDate);
        updateRefsTabBadge();

        var switchSheetDate = function (nextD) {
          if (!nextD || nextD === intakeSheetState.date) return false;
          if (C.dirtyForm && !confirm('Есть несохранённые данные в ведомости. Перейти к дате ' + T.ruDate(nextD) + ' без сохранения?')) {
            $('#is-date', card).value = intakeSheetState.date;
            return false;
          }
          // Стираем только черновик покидаемой даты: черновик другой даты после перезагрузки ещё ждёт своей.
          var drLeft = sheetDraft();
          if (drLeft && drLeft.date === intakeSheetState.date) clearSheetDraft();
          C.setWorkDate('intake', nextD);
          initSheetForDate(nextD);
          C.dirtyForm = Boolean(intakeSheetState.restoredDraft || (intakeSheetState.draftConflicts && intakeSheetState.draftConflicts.length));
          renderSheetCard();
          return true;
        };
        var resolveOneDraftConflict = function (grp, fk, choice) {
          var rw = rows.filter(function (r) { return r && r.group === grp; })[0];
          var cf = rw && rw.draftConflicts && rw.draftConflicts[fk];
          if (!cf) return false;
          rw.dirtyFields = rw.dirtyFields || {};
          if (choice === 'draft') {
            var detachMilk = fk === 'milk' && !cf.meta.milkDp && Boolean(cf.serverMeta.milkDp);
            applyDraftField(rw, fk, cf.draftVal, cf.meta);
            if (detachMilk) rw.milkDp = null;
            rw.dirtyFields[fk] = true;
          } else {
            applyDraftField(rw, fk, cf.serverVal, cf.serverMeta);
            delete rw.dirtyFields[fk];
          }
          if (fk === 'ref') delete rw.dirtyFields.refNone;
          delete rw.draftConflicts[fk];
          if (!Object.keys(rw.draftConflicts).length) delete rw.draftConflicts;
          return true;
        };
        var commitConflictResolution = function () {
          var left = syncSheetConflicts(intakeSheetState);
          var hasDirtyRows = rows.some(function (rw) {
            if (!rw.existingId) return true;
            if (rw.dirtyFields && Object.keys(rw.dirtyFields).some(function (k) { return Boolean(rw.dirtyFields[k]); })) return true;
            return sheetRowChanged(rw, sheetRecData(rw, sDate));
          });
          if (left.length || hasDirtyRows) {
            intakeSheetState.restoredDraft = hasDirtyRows;
            C.dirtyForm = true;
            saveSheetDraft();
          } else {
            intakeSheetState.restoredDraft = false;
            C.dirtyForm = false;
            clearSheetDraft();
          }
          renderSheetCard();
        };
        var canChooseDraft = function () {
          if (!checkOpenBase(openedBase) || cardStale()) return false;
          var newer = rebaseSheet();
          if (!newer) return true;
          paintSheetKeepingText();
          renderList();
          if (!newer.conflicted) return true;
          S.toast('Запись снова обновилась. Проверьте текущие значения черновика и базы.');
          return false;
        };
        $$('[data-draft-pick]', card).forEach(function (btn) {
          btn.onclick = function () {
            if (!canChooseDraft()) return;
            if (resolveOneDraftConflict(btn.dataset.draftGrp, btn.dataset.draftFk, btn.dataset.draftPick)) {
              commitConflictResolution();
            }
          };
        });
        if ($('#is-accept-all-draft', card)) {
          $('#is-accept-all-draft', card).onclick = function () {
            if (!canChooseDraft()) return;
            syncSheetConflicts(intakeSheetState).slice().forEach(function (cf) {
              resolveOneDraftConflict(cf.group, cf.field, 'draft');
            });
            commitConflictResolution();
          };
        }
        if ($('#is-keep-all-server', card)) {
          $('#is-keep-all-server', card).onclick = function () {
            if (!canChooseDraft()) return;
            syncSheetConflicts(intakeSheetState).slice().forEach(function (cf) {
              resolveOneDraftConflict(cf.group, cf.field, 'server');
            });
            commitConflictResolution();
          };
        }
        if ($('#ir-open-yest', card)) {
          $('#ir-open-yest', card).onclick = function () { switchSheetDate(yestIso); };
        }
        if ($('#is-clear-draft', card)) {
          $('#is-clear-draft', card).onclick = function () {
            clearSheetDraft();
            C.dirtyForm = false;
            initSheetForDate(sDate);
            renderSheetCard();
            S.toast('Черновик сброшен');
          };
        }
        $('#is-date', card).onchange = function (e) { switchSheetDate(e.target.value); };
        $('#is-prev-day', card).onclick = function () { switchSheetDate(shiftSheetIso(intakeSheetState.date, -1)); };
        $('#is-next-day', card).onclick = function () { switchSheetDate(shiftSheetIso(intakeSheetState.date, 1)); };

        var applyKeplerItemsToSheet = function (items, batches, curSt, dateIso, snapshots, since) {
          var aggRes = T.aggregateKeplerItemsByLocal(items, batches, curSt, snapshots || {});
          var byLocal = aggRes.byLocal, stillUnmapped = aggRes.unmapped;

          if (!keplerPullMeta[dateIso]) keplerPullMeta[dateIso] = {};
          var rowMap = {};
          intakeSheetState.rows.forEach(function (rw) { rowMap[rw.group] = rw; });
          var updatedCount = 0, headsChanged = 0, fallbackCurrent = 0, estGroups = 0, manualProtected = 0, incompleteHeads = 0, partialHeads = 0;
          Object.keys(byLocal).forEach(function (grp) {
            var ag = byLocal[grp];
            if (ag.estimatedCount > 0) estGroups++;

            keplerPullMeta[dateIso][grp] = {
              unloadCount: ag.unloadCount, firstAt: ag.firstAt, lastAt: ag.lastAt,
              estimatedCount: ag.estimatedCount, estimatedKg: ag.estimatedKg, estimatedNote: ag.estimatedNote,
              mixer: ag.mixer, batchKg: ag.batchKg, batchCount: ag.batchCount,
              mixerFillPct: ag.mixerFillPct, mixerFillMinPct: ag.mixerFillMinPct, mixerFillMaxPct: ag.mixerFillMaxPct,
              bodiesSource: ag.bodiesSource, bodiesRange: ag.bodiesRange, bodiesNote: ag.bodiesNote,
              bodiesIncomplete: ag.bodiesIncomplete, bodiesIncompleteNote: ag.bodiesIncompleteNote,
              bodiesPartial: ag.bodiesPartial, bodiesPartialNote: ag.bodiesPartialNote
            };
            var existingRow = rowMap[grp];
            if (existingRow) {
              // Не затираем остатки, СВ и вручную скорректированное (в т.ч. в прошлых сессиях) поголовье.
              // Набранное после отправки запроса новее ответа — не возвращаем прежнее.
              var late = since !== undefined;
              var fedProtected = Boolean(existingRow.fedEdited && T.isNum(existingRow.fed) && existingRow.fed > 0) ||
                Boolean(late && typedSince(since, dateIso, grp, 'fed'));
              if (!fedProtected) {
                existingRow.fed = ag.fedKg;
                existingRow.estimatedCount = ag.estimatedCount;
                existingRow.estimatedKg = ag.estimatedKg;
                existingRow.estimatedNote = ag.estimatedNote;
                existingRow.keplerFedHint = null;
              } else if (existingRow.fedEdited && T.isNum(ag.fedKg) && Math.abs(ag.fedKg - (existingRow.fed || 0)) >= 0.1) {
                existingRow.keplerFedHint = ag.fedKg;
                existingRow.keplerFedEstCount = ag.estimatedCount || 0;
                existingRow.keplerFedEstKg = T.isNum(ag.estimatedKg) ? ag.estimatedKg : 0;
                existingRow.keplerFedEstNote = ag.estimatedNote || '';
                manualProtected++;
              }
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
              // Заполненное руками поголовье защищает само слияние; здесь — только что стёртое.
              var headsBusy = late && !existingRow.headsEdited && typedSince(since, dateIso, grp, 'heads');
              var mh = headsBusy ? {} : T.mergeKeplerHeads({
                heads: existingRow.heads,
                existingId: existingRow.existingId,
                headsManual: existingRow.headsEdited,
                headsSource: existingRow.headsSource,
                headsRange: existingRow.headsRange,
                headsIncomplete: existingRow.headsIncomplete,
                headsIncompleteNote: existingRow.headsIncompleteNote,
                headsPartial: existingRow.headsPartial,
                headsPartialNote: existingRow.headsPartialNote
              }, ag);
              if (!headsBusy) {
                existingRow.heads = mh.heads;
                existingRow.headsEdited = mh.headsEdited;
                existingRow.headsSource = mh.headsSource;
                existingRow.headsRange = mh.headsRange;
                existingRow.headsPrev = mh.headsPrev;
                existingRow.headsKeplerNote = mh.headsKeplerNote;
                existingRow.headsIncomplete = mh.headsIncomplete;
                existingRow.headsIncompleteNote = mh.headsIncompleteNote;
                existingRow.headsPartial = mh.headsPartial;
                existingRow.headsPartialNote = mh.headsPartialNote;
                existingRow.keplerHeadsHint = mh.keplerHeadsHint;
                existingRow.keplerHeadsSource = mh.keplerHeadsSource;
                existingRow.keplerHeadsRange = mh.keplerHeadsRange;
                existingRow.keplerHeadsNote = mh.keplerHeadsNote;
                existingRow.keplerHeadsPartial = mh.keplerHeadsPartial;
                existingRow.keplerHeadsPartialNote = mh.keplerHeadsPartialNote;
              }
              markAutoFilled(existingRow, dateIso);
              if (mh.changed) headsChanged++;
              if (mh.usedCurrent) fallbackCurrent++;
              if (mh.protectedManual) manualProtected++;
              if (mh.headsIncomplete) incompleteHeads++;
              if (mh.partialHeads) partialHeads++;
            } else {
              var dbRec = findDayRec(dateIso, grp);
              var nr = makeSheetRow(grp, dateIso, dbRec, ag);
              if (T.isNum(nr.headsPrev) && nr.headsPrev !== nr.heads) headsChanged++;
              if (nr.headsSource === 'current') fallbackCurrent++;
              if (nr.headsEdited && T.isNum(nr.keplerHeadsHint) && nr.keplerHeadsHint !== nr.heads) manualProtected++;
              if (nr.headsIncomplete) incompleteHeads++;
              if (nr.headsPartial) partialHeads++;
              intakeSheetState.rows.push(nr);
              rowMap[grp] = nr;
            }
            updatedCount++;
          });
          var missingList = [];
          var kgMap = curSt.keplerGroups || {};
          Object.keys(kgMap).forEach(function (kid) {
            var km = kgMap[kid];
            if (!km || km.enabled === false) return;
            var lg = String(km.localGroup || '').trim();
            if (!lg || byLocal[lg] || rowMap[lg] || missingList.indexOf(lg) >= 0) return;
            missingList.push(lg);
          });
          var gOrderIdx = {};
          (curSt.groups || []).forEach(function (g, i) { gOrderIdx[g] = i; });
          missingList.sort(function (a, b) {
            var ia = Object.prototype.hasOwnProperty.call(gOrderIdx, a) ? gOrderIdx[a] : 999999;
            var ib = Object.prototype.hasOwnProperty.call(gOrderIdx, b) ? gOrderIdx[b] : 999999;
            return ia !== ib ? ia - ib : String(a).localeCompare(String(b), 'ru');
          });
          intakeSheetState.missingFromKepler = missingList;
          sortSheetRows(intakeSheetState.rows, curSt);
          intakeSheetState.unmapped = stillUnmapped;
          return {
            updated: updatedCount,
            headsChanged: headsChanged,
            fallbackCurrent: fallbackCurrent,
            estGroups: estGroups,
            manualProtected: manualProtected,
            incompleteHeads: incompleteHeads,
            partialHeads: partialHeads,
            missingCount: missingList.length
          };
        };

        if ($('#is-pull', card)) $('#is-pull', card).onclick = function () {
          var btn = $('#is-pull', card);
          if (!checkOpenBase(openedBase)) return;
          var reqDate = intakeSheetState.date;
          var reqSheet = intakeSheetState;
          var reqKpId = 'kp_' + reqDate;
          var reqBaseRev = S.revOf(reqKpId) || 0;
          var reqTicket = (keplerPullTicket[reqDate] = ++keplerPullSeq);
          var since = sheetTick;
          var seq = root.App && root.App.renderSeq ? root.App.renderSeq() : 0;
          btn.disabled = true;
          btn.textContent = 'Загружаю из Kepler…';
          S.api('/api/kepler/unloads?date=' + encodeURIComponent(reqDate)).then(function (res) {
            if (keplerPullTicket[reqDate] !== reqTicket) return;
            if (root.App && root.App.renderSeq && root.App.renderSeq() !== seq) return;
            if (intakeSheetState !== reqSheet || !S.intakeBaseMatches(openedBase)) return;
            if ((S.revOf(reqKpId) || 0) !== reqBaseRev) {
              btn.disabled = false;
              btn.textContent = 'Подтянуть раздачи из Kepler';
              paintSheetKeepingInput(reqDate, since);
              S.toast('Сводка Kepler за ' + T.ruDate(reqDate) + ' обновилась во время загрузки — подтяните данные заново');
              return;
            }
            var sessions = S.sessions().filter(function (r) { return r.data.date === reqDate; }).map(function (r) { return r.data; });
            var curSettings = S.settings();
            if (res.date !== reqDate || !T.buildKeplerDayData(res, curSettings, sessions)) {
              var issue = (res.date !== reqDate) ? 'Kepler вернул сводку за другую дату'
                : ((typeof T.keplerDayIssue === 'function' && T.keplerDayIssue(res, curSettings, sessions)) || 'Сводка Kepler неполная или превышает лимиты хранения');
              throw new Error(issue + '. Раздачи в ведомости сохранены без изменений.');
            }
            intakeSheetState.refBulkUndo = null;
            if (Array.isArray(res.mixers) && res.mixers.length) S.syncKeplerMixers(res.mixers);
            st = S.settings();
            intakeSheetState.keplerGroups = res.groups || [];
            intakeSheetState.snapshots = res.snapshots || {};
            intakeSheetState.batches = res.batches || [];
            keplerDayBatches[reqDate] = intakeSheetState.batches;
            keplerLastRaw[reqDate] = res;
            keplerLastRev[reqDate] = reqBaseRev;
            intakeSheetState.totalUnloads = res.totalUnloads || 0;
            var pullStat = applyKeplerItemsToSheet(res.items || [], res.batches || [], st, reqDate, intakeSheetState.snapshots, since);
            var cnt = pullStat.updated;
            if (cnt > 0) { C.dirtyForm = true; saveSheetDraft(); }
            // Пока ждали, могли перейти на другую вкладку: рисуем ту таблицу, что сейчас на экране.
            paintSheetKeepingInput(reqDate, since);
            if (!(res.items || []).length) {
              S.toast('За ' + T.ruDate(reqDate) + ' в Kepler нет раздач');
            } else if (cnt > 0 && intakeSheetState.unmapped.length) {
              S.toast('Подтянуто групп: ' + cnt + ' · непривязанных: ' + intakeSheetState.unmapped.length);
            } else if (cnt > 0) {
              S.toast('Подтянуто раздач за ' + T.ruDate(reqDate) + ': групп ' + cnt +
                (intakeSheetState.batches.length ? ' · замесов ' + intakeSheetState.batches.length : '') +
                (pullStat.estGroups ? ' · из загр.: ' + pullStat.estGroups : '') +
                (pullStat.missingCount ? ' · нет в Kepler: ' + pullStat.missingCount : '') +
                (pullStat.headsChanged ? ' · обновл. голов: ' + pullStat.headsChanged : '') +
                (pullStat.manualProtected ? ' · защищено ручных: ' + pullStat.manualProtected : '') +
                (pullStat.incompleteHeads ? ' · неполн. голов: ' + pullStat.incompleteHeads : '') +
                (pullStat.partialHeads ? ' · ч. снимки: ' + pullStat.partialHeads : '') +
                (pullStat.fallbackCurrent ? ' · для ' + pullStat.fallbackCurrent + ' гр. тек. справочник' : ''));
            } else if (intakeSheetState.unmapped.length) {
              S.toast('В Kepler найдено новых групп: ' + intakeSheetState.unmapped.length + ' — нажмите кнопку над таблицей');
            } else {
              S.toast('Активных групп с раздачами за ' + T.ruDate(reqDate) + ' не найдено');
            }
          }).catch(function (e) {
            if (keplerPullTicket[reqDate] !== reqTicket) return;
            if (root.App && root.App.renderSeq && root.App.renderSeq() !== seq) return;
            btn.disabled = false;
            btn.textContent = 'Подтянуть раздачи из Kepler';
            S.toast(e.message || 'Не удалось получить раздачи из Kepler');
          });
        };

        if ($('#is-quick-map', card)) {
          $('#is-quick-map', card).onclick = function () {
            if (!checkOpenBase(openedBase) || cardStale()) return;
            st = S.settings();
            var dirGroups = intakeSheetState.keplerGroups || [];
            var mapObj = Object.assign({}, st.keplerGroups || {});
            dirGroups.forEach(function (g) {
              if (!g.id || String(g.id).length > 40 || mapObj[g.id]) return;
              var isWh = T.isKeplerWarehouseName(g.name) || g.archived;
              mapObj[g.id] = {
                name: g.name,
                localGroup: isWh ? '' : (T.matchKeplerGroupToLocal(g.name, st.groups) || '__self'),
                enabled: !isWh
              };
            });
            (intakeSheetState.unmapped || []).forEach(function (u) {
              if (!u.groupId || String(u.groupId).length > 40 || T.isKeplerWarehouseName(u.keplerName)) return;
              mapObj[u.groupId] = {
                name: u.keplerName,
                localGroup: T.matchKeplerGroupToLocal(u.keplerName, st.groups) || '__self',
                enabled: true
              };
            });
            var mRes = S.saveKeplerMapping(mapObj, false);
            var stAfter = S.settings();
            var qStat = applyKeplerItemsToSheet(intakeSheetState.unmapped || [], intakeSheetState.batches || [], stAfter, intakeSheetState.date, intakeSheetState.snapshots || {});
            var addedRows = qStat.updated;
            if (addedRows > 0) { C.dirtyForm = true; saveSheetDraft(); }
            S.toast('Добавлено групп: ' + mRes.addedGroups + ' · перенесено в ведомость: ' + addedRows);
            renderSheetCard();
          };
        }

        if ($('#is-add-missing', card)) {
          $('#is-add-missing', card).onclick = function () {
            st = S.settings();
            var listM = intakeSheetState.missingFromKepler || [];
            if (!listM.length) return;
            var seen = {};
            intakeSheetState.rows.forEach(function (rw) { seen[rw.group] = true; });
            var added = 0;
            listM.forEach(function (grp) {
              if (!seen[grp]) {
                intakeSheetState.rows.push(makeSheetRow(grp, intakeSheetState.date, findDayRec(intakeSheetState.date, grp), null));
                seen[grp] = true;
                added++;
              }
            });
            intakeSheetState.missingFromKepler = [];
            if (added) {
              sortSheetRows(intakeSheetState.rows, st);
              C.dirtyForm = true;
              saveSheetDraft();
              S.toast('Добавлено в ведомость: ' + added);
            }
            renderSheetCard();
          };
        }

        if ($('#is-fill-groups', card)) $('#is-fill-groups', card).onclick = function () {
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
          saveSheetDraft();
          renderSheetCard();
        };

        if ($('#is-apply-dm', card)) {
          $('#is-apply-dm', card).onclick = function () {
            var val = T.parseNumInput($('#is-bulk-dm', card).value);
            if (!T.isNum(val) || val <= 0 || val > 100) {
              S.toast('Укажите корректное СВ корма (от 0 до 100 %)');
              return;
            }
            var filled = 0;
            intakeSheetState.rows.forEach(function (rw, idx) {
              if (!T.isNum(rw.dm)) {
                rw.dm = val;
                rw.dmHint = 'общ.';
                rw.dirtyFields = rw.dirtyFields || {};
                rw.dirtyFields.dm = true;
                filled++;
                var inp = $('input[data-is-idx="' + idx + '"][data-is-field="dm"]', card);
                if (inp) { inp.value = show(val); numError(inp, ''); }
                updateRowUi(idx, true);
              }
            });
            if (filled) {
              C.dirtyForm = true;
              saveSheetDraft();
              S.toast('СВ ' + T.fmt(val, 1) + ' % проставлено в строках: ' + filled);
            } else {
              S.toast('Пустых полей СВ нет');
            }
          };
        }

        $$('[data-is-apply-kh]', card).forEach(function (btnKh) {
          btnKh.onclick = function () {
            var idxKh = +btnKh.dataset.isApplyKh;
            var rwKh = rows[idxKh];
            if (!rwKh || !T.isNum(rwKh.keplerHeadsHint)) return;
            rwKh.heads = rwKh.keplerHeadsHint;
            rwKh.headsEdited = false;
            rwKh.headsSource = rwKh.keplerHeadsSource || 'snapshot';
            rwKh.headsRange = rwKh.keplerHeadsRange || null;
            rwKh.headsKeplerNote = rwKh.keplerHeadsNote || '';
            rwKh.headsPrev = null;
            rwKh.headsIncomplete = false;
            rwKh.headsIncompleteNote = '';
            rwKh.headsPartial = Boolean(rwKh.keplerHeadsPartial);
            rwKh.headsPartialNote = rwKh.keplerHeadsPartialNote || '';
            rwKh.keplerHeadsHint = null;
            rwKh.keplerHeadsSource = '';
            rwKh.keplerHeadsRange = null;
            rwKh.keplerHeadsNote = '';
            rwKh.keplerHeadsPartial = false;
            rwKh.keplerHeadsPartialNote = '';
            rwKh.dirtyFields = rwKh.dirtyFields || {};
            rwKh.dirtyFields.heads = true;
            C.dirtyForm = true;
            saveSheetDraft();
            renderSheetCard();
          };
        });

        $$('[data-is-confirm-f]', card).forEach(function (btnCf) {
          btnCf.onclick = function () {
            var idxCf = +btnCf.dataset.isConfirmF;
            var rwCf = rows[idxCf];
            if (!rwCf || !T.isNum(rwCf.fed) || rwCf.fed <= 0) return;
            rwCf.fedEdited = true;
            rwCf.estimatedCount = 0;
            rwCf.estimatedKg = 0;
            rwCf.estimatedNote = '';
            rwCf.keplerFedHint = null;
            rwCf.dirtyFields = rwCf.dirtyFields || {};
            rwCf.dirtyFields.fed = true;
            C.dirtyForm = true;
            saveSheetDraft();
            renderSheetCard();
          };
        });

        $$('[data-is-apply-kf]', card).forEach(function (btnKf) {
          btnKf.onclick = function () {
            var idxKf = +btnKf.dataset.isApplyKf;
            var rwKf = rows[idxKf];
            if (!rwKf || !T.isNum(rwKf.keplerFedHint)) return;
            rwKf.fed = rwKf.keplerFedHint;
            rwKf.fedEdited = false;
            rwKf.estimatedCount = rwKf.keplerFedEstCount || 0;
            rwKf.estimatedKg = rwKf.keplerFedEstKg || 0;
            rwKf.estimatedNote = rwKf.keplerFedEstNote || '';
            rwKf.keplerFedHint = null;
            rwKf.dirtyFields = rwKf.dirtyFields || {};
            rwKf.dirtyFields.fed = true;
            C.dirtyForm = true;
            saveSheetDraft();
            renderSheetCard();
          };
        });

        $$('[data-is-confirm-h]', card).forEach(function (btnCh) {
          btnCh.onclick = function () {
            var idxCh = +btnCh.dataset.isConfirmH;
            var rwCh = rows[idxCh];
            if (!rwCh || !T.isNum(rwCh.heads) || rwCh.heads <= 0) return;
            rwCh.headsEdited = true;
            rwCh.headsSource = 'manual';
            rwCh.headsRange = null;
            rwCh.headsPrev = null;
            rwCh.headsKeplerNote = '';
            rwCh.headsIncomplete = false;
            rwCh.headsIncompleteNote = '';
            rwCh.headsPartial = false;
            rwCh.headsPartialNote = '';
            rwCh.keplerHeadsHint = null;
            rwCh.keplerHeadsSource = '';
            rwCh.keplerHeadsRange = null;
            rwCh.keplerHeadsNote = '';
            rwCh.keplerHeadsPartial = false;
            rwCh.keplerHeadsPartialNote = '';
            rwCh.dirtyFields = rwCh.dirtyFields || {};
            rwCh.dirtyFields.heads = true;
            C.dirtyForm = true;
            saveSheetDraft();
            renderSheetCard();
          };
        });

        if (refsMode) {
          var visibleRefInputs = function () {
            return $$('input[data-ir-idx]', card).filter(function (el) {
              var tr = el.closest('tr');
              return tr && !tr.hidden;
            });
          };
          var focusNextRef = function (curInp, dir) {
            var vis = visibleRefInputs();
            var pos = vis.indexOf(curInp);
            var target = pos >= 0 ? vis[pos + dir] : null;
            if (target) {
              target.focus();
              target.select();
              if (target.scrollIntoView) target.scrollIntoView({ block: 'nearest' });
            } else if (dir > 0 && $('#is-save', card)) {
              $('#is-save', card).focus();
            }
          };
          // Состояние формы на входе в поле: строка, черновик и признак правок.
          var takeRefSnap = function (inp) {
            var rwF = displayRows[+inp.dataset.irIdx];
            inp._refSnap = rwF ? cloneRowSnap(rwF) : null;
            inp._entry = { rows: JSON.stringify(rows), draft: sheetDraft(), dirty: C.dirtyForm, restored: intakeSheetState.restoredDraft };
            inp._hadBad = false;
          };
          var backToEntry = function (inp) {
            var was = inp._entry;
            var badLeft = $$('input[data-ir-idx]', card).some(function (el) { return readNum(el, 'ref') === undefined; });
            if (!was || JSON.stringify(rows) !== was.rows) { refreshDraftAfterRestore(badLeft); return; }
            // Строки те же, что на входе. Пересчитывать нельзя: подставленное программой СВ выглядело бы правкой.
            intakeSheetState.restoredDraft = was.restored;
            S.writeIntakeDraft('sheet', was.draft, intakeSheetState.base);
            // Признак без черновика ставит только непонятный текст, а он проверен заново.
            C.dirtyForm = badLeft || Boolean(was.dirty && was.draft);
          };
          var applyRefRaw = function (inp, commitFormat) {
            var idx = +inp.dataset.irIdx, rw = displayRows[idx];
            if (!rw) return true;
            var rawStr = inp.value.trim();
            var parsed = readNum(inp, 'ref');
            if (parsed === undefined) {
              // Непонятный текст: вся строка возвращается к состоянию до начала правки поля.
              inp._hadBad = true;
              if (inp._refSnap) restoreRowSnap(rw, inp._refSnap);
              inp.classList.remove('is-filled');
              updateRowUi(idx, true);
              backToEntry(inp);
              return false;
            }
            if (rawStr === '') {
              numError(inp, '');
              inp.classList.remove('is-filled');
              // Поле было пустым, набрали непонятное и стёрли: всё возвращается к состоянию до входа.
              if (inp._hadBad && inp._refSnap && inp._refSnap.ref === null) {
                restoreRowSnap(rw, inp._refSnap);
                updateRowUi(idx, true);
                backToEntry(inp);
                return true;
              }
              if (rw.ref === null) return true;
              rw.ref = null;
              if (!rw._virtual) {
                rw.dirtyFields = rw.dirtyFields || {};
                rw.dirtyFields.ref = true;
              }
              C.dirtyForm = true;
              saveSheetDraft();
              updateRowUi(idx);
              return true;
            }
            numError(inp, '');
            var hasExpr = rawStr.indexOf('+') >= 0;
            if (commitFormat && hasExpr) inp.value = show(parsed);
            inp.classList.add('is-filled');
            if (!rw._virtual && rw.ref === parsed) return true;
            materializeRow(rw);
            rw.ref = parsed;
            if (rw.refNone) setRefNone(rw, false);
            rw.dirtyFields = rw.dirtyFields || {};
            rw.dirtyFields.ref = true;
            C.dirtyForm = true;
            saveSheetDraft();
            updateRowUi(idx);
            return true;
          };
          var refHint = function () { return numHint('ref'); };
          $$('input[data-ir-idx]', card).forEach(function (inp) {
            inp.onfocus = function () {
              // Пока в поле непонятный текст, помним то, что было до него.
              if (inp._refSnap && readNum(inp, 'ref') === undefined) return;
              takeRefSnap(inp);
            };
            inp.oninput = function () {
              if (cardStale()) return;
              markTyped(sDate, inp.dataset.grp, 'ref');
              if (!inp._refSnap) takeRefSnap(inp);
              applyRefRaw(inp, false);
            };
            inp.onblur = function () {
              if (cardStale()) return;
              var ok = applyRefRaw(inp, true);
              if (!ok) {
                var rwB = displayRows[+inp.dataset.irIdx];
                var hintB = refHint();
                numError(inp, hintB);
                S.toast((rwB && rwB.group ? rwB.group + ': ' : '') + hintB);
              } else {
                numError(inp, '');
              }
            };
            inp.onkeydown = function (e) {
              if (e.key !== 'Enter' && e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
              e.preventDefault();
              if (cardStale()) return;
              var rawStr = inp.value.trim();
              if (rawStr !== '' && !applyRefRaw(inp, true)) {
                numError(inp, refHint());
                S.toast(refHint());
                inp.select();
                return;
              }
              focusNextRef(inp, e.key === 'ArrowUp' ? -1 : 1);
            };
          });
          $$('[data-ir-zero]', card).forEach(function (btn) {
            btn.onclick = function () {
              var zIdx = +btn.dataset.irZero, rwZ = displayRows[zIdx];
              if (!rwZ) return;
              materializeRow(rwZ);
              rwZ.ref = 0;
              if (rwZ.refNone) setRefNone(rwZ, false);
              rwZ.dirtyFields = rwZ.dirtyFields || {};
              rwZ.dirtyFields.ref = true;
              var zInp = $('input[data-ir-idx="' + zIdx + '"]', card);
              if (zInp) {
                zInp.value = '0';
                zInp.classList.add('is-filled');
              }
              C.dirtyForm = true;
              saveSheetDraft();
              updateRowUi(zIdx);
              if (zInp) {
                numError(zInp, '');
                // Если фокус остался в поле, снимок «до кнопки» уже не годится.
                takeRefSnap(zInp);
                focusNextRef(zInp, 1);
              }
            };
          });
          $$('[data-ir-none]', card).forEach(function (btn) {
            btn.onclick = function () {
              var nIdx = +btn.dataset.irNone, rwN = displayRows[nIdx];
              if (!rwN) return;
              materializeRow(rwN);
              setRefNone(rwN, !rwN.refNone);
              var nInp = $('input[data-ir-idx="' + nIdx + '"]', card);
              if (nInp) {
                nInp.value = show(rwN.ref);
                nInp.classList.toggle('is-filled', T.isNum(rwN.ref));
              }
              C.dirtyForm = true;
              saveSheetDraft();
              updateRowUi(nIdx);
              if (nInp) {
                numError(nInp, '');
                takeRefSnap(nInp);
                if (rwN.refNone) focusNextRef(nInp, 1);
              }
            };
          });
          if ($('#ir-none-rest', card)) {
            $('#ir-none-rest', card).onclick = function () {
              var noneTargets = displayRows.filter(function (rw) { return T.isNum(rw.fed) && rw.fed > 0 && !refDone(rw); });
              if (!noneTargets.length) {
                S.toast('Групп с раздачей и пустыми остатками нет');
                return;
              }
              intakeSheetState.refBulkUndo = captureBulkUndo('none', noneTargets);
              noneTargets.forEach(function (rw) {
                materializeRow(rw);
                setRefNone(rw, true);
              });
              C.dirtyForm = true;
              saveSheetDraft();
              renderSheetCard();
              S.toast('Отмечено «не взвешивали»: ' + noneTargets.length);
            };
          }
          if ($('#ir-zero-rest', card)) {
            $('#ir-zero-rest', card).onclick = function () {
              var withFedEmpty = displayRows.filter(function (rw) { return T.isNum(rw.fed) && rw.fed > 0 && !refDone(rw); });
              var targets = withFedEmpty.length ? withFedEmpty : displayRows.filter(function (rw) { return !refDone(rw); });
              if (!targets.length) {
                S.toast('Пустых полей остатков нет');
                return;
              }
              intakeSheetState.refBulkUndo = captureBulkUndo('zero', targets);
              targets.forEach(function (rw) {
                materializeRow(rw);
                rw.ref = 0;
                rw.dirtyFields = rw.dirtyFields || {};
                rw.dirtyFields.ref = true;
              });
              C.dirtyForm = true;
              saveSheetDraft();
              renderSheetCard();
              S.toast('Проставлено 0 кг в строках: ' + targets.length + (withFedEmpty.length ? ' (с раздачей)' : ''));
            };
          }
          if ($('#ir-bulk-undo', card)) {
            $('#ir-bulk-undo', card).onclick = function () {
              var u = intakeSheetState && intakeSheetState.refBulkUndo;
              if (!u || !u.entries || !u.entries.length) return;
              var byG = {};
              intakeSheetState.rows.forEach(function (rw) { if (rw.group) byG[rw.group] = rw; });
              var restored = 0;
              u.entries.forEach(function (ent) {
                var rw = byG[ent.group];
                if (!rw) return;
                rw.ref = ent.ref;
                rw.refNone = ent.refNone;
                if (ent.hasRefBefore) rw.refBefore = ent.refBefore;
                else delete rw.refBefore;
                rw.dirtyFields = rw.dirtyFields || {};
                ['ref', 'refNone'].forEach(function (k) {
                  if (Object.prototype.hasOwnProperty.call(ent.dirtyFields, k)) rw.dirtyFields[k] = ent.dirtyFields[k];
                  else delete rw.dirtyFields[k];
                });
                var otherDirty = Object.keys(rw.dirtyFields).some(function (k) { return Boolean(rw.dirtyFields[k]); });
                if (ent.wasVirtual && !otherDirty) {
                  rw._virtual = true;
                  var pos = intakeSheetState.rows.indexOf(rw);
                  if (pos >= 0) intakeSheetState.rows.splice(pos, 1);
                }
                restored++;
              });
              intakeSheetState.refBulkUndo = null;
              var hasUnsaved = syncSheetConflicts(intakeSheetState).length > 0 || intakeSheetState.rows.some(function (rw) {
                if (!rw.existingId) return true;
                if (rw.dirtyFields && Object.keys(rw.dirtyFields).some(function (k) { return Boolean(rw.dirtyFields[k]); })) return true;
                return sheetRowChanged(rw, sheetRecData(rw, sDate));
              });
              if (hasUnsaved) {
                C.dirtyForm = true;
                saveSheetDraft();
              } else {
                intakeSheetState.restoredDraft = false;
                C.dirtyForm = false;
                clearSheetDraft();
              }
              renderSheetCard();
              S.toast('Отметка снята: ' + restored);
            };
          }
          if ($('#ir-only-empty', card)) {
            $('#ir-only-empty', card).onclick = function () {
              refsOnlyEmpty = !refsOnlyEmpty;
              renderSheetCard();
            };
          }
          setTimeout(function () {
            var active = document.activeElement;
            if (active && card.contains(active) && /INPUT|SELECT|TEXTAREA/.test(active.tagName)) return;
            var vis = visibleRefInputs();
            var firstEmpty = vis.filter(function (el) { return el.value.trim() === ''; })[0] || vis[0];
            if (firstEmpty && firstEmpty.focus) firstEmpty.focus({ preventScroll: true });
          }, 0);
        }

        $$('[data-is-field]', card).forEach(function (inp) {
          var snap = null, subSnap = null;
          var ensureSnap = function () {
            if (snap) return;
            var idx = +inp.dataset.isIdx, field = inp.dataset.isField;
            var rwF = rows[idx];
            snap = rwF ? cloneRowSnap(rwF) : null;
            if (field === 'heads' || field === 'fed') {
              var trS = $('tr[data-is-row="' + idx + '"]', card);
              var subS = trS ? $(field === 'heads' ? '.is-heads-sub' : '.is-fed-est', trS) : null;
              subSnap = snapDomEl(subS);
            }
          };
          var restoreBad = function () {
            var idx = +inp.dataset.isIdx;
            var rw = rows[idx];
            if (rw && snap) {
              restoreRowSnap(rw, snap);
              if (subSnap) restoreDomEl(subSnap);
              updateRowUi(idx);
              refreshDraftAfterRestore(true);
            } else {
              C.dirtyForm = true;
            }
          };
          inp.onfocus = function () { snap = null; subSnap = null; ensureSnap(); };
          inp.onblur = function () {
            if (cardStale()) return;
            var idx = +inp.dataset.isIdx, field = inp.dataset.isField;
            var rwB = rows[idx];
            var v = readNum(inp, field);
            if (v === undefined) {
              restoreBad();
              var hintB = numHint(field);
              numError(inp, hintB);
              S.toast((rwB && rwB.group ? rwB.group + ': ' : '') + hintB);
              return;
            }
            numError(inp, field === 'heads' && v !== null && !T.validIntakeHeads(v) ? headsHint :
              (field === 'milk' && !T.validIntakeMilk(v) ? milkHint : ''));
            if (SUM_FIELDS[field] && inp.value.indexOf('+') >= 0) inp.value = show(v);
          };
          inp.oninput = function () {
            var idx = +inp.dataset.isIdx, field = inp.dataset.isField;
            var rw = rows[idx];
            if (!rw || cardStale()) return;
            markTyped(sDate, rw.group, field);
            ensureSnap();
            var val = readNum(inp, field);
            if (val === undefined) {
              // Непонятный текст: строка целиком остаётся такой, какой была до начала правки поля.
              restoreBad();
              return;
            }
            numError(inp, '');
            rw[field] = val;
            rw.dirtyFields = rw.dirtyFields || {};
            rw.dirtyFields[field] = true;
            if (field === 'heads') {
              rw.headsEdited = inp.value.trim() !== '';
              rw.headsSource = rw.headsEdited ? 'manual' : '';
              rw.headsPrev = null;
              rw.headsRange = null;
              rw.headsKeplerNote = '';
              rw.headsIncomplete = false;
              rw.headsIncompleteNote = '';
              rw.headsPartial = false;
              rw.headsPartialNote = '';
              rw.keplerHeadsHint = null;
              rw.keplerHeadsSource = '';
              rw.keplerHeadsRange = null;
              rw.keplerHeadsNote = '';
              rw.keplerHeadsPartial = false;
              rw.keplerHeadsPartialNote = '';
              var trH = $('tr[data-is-row="' + idx + '"]', card);
              var hSub = trH && $('.is-heads-sub', trH);
              if (hSub) {
                hSub.className = 'is-submeta is-heads-sub';
                hSub.removeAttribute('title');
                var invalid = rw.headsEdited && !T.validIntakeHeads(val);
                numError(inp, invalid ? headsHint : '');
                hSub.classList.toggle('t-bad', invalid);
                hSub.textContent = invalid ? headsHint : (rw.headsEdited ? 'вручную' : '');
              }
            }
            if (field === 'fed') {
              rw.fedEdited = inp.value.trim() !== '';
              rw.keplerFedHint = null;
              rw.estimatedCount = 0;
              rw.estimatedKg = 0;
              rw.estimatedNote = '';
              var trF = $('tr[data-is-row="' + idx + '"]', card);
              var fSub = trF && $('.is-fed-est', trF);
              if (fSub) {
                fSub.className = 'is-submeta is-fed-est';
                fSub.removeAttribute('title');
                fSub.textContent = rw.fedEdited ? 'подтв. вручную' : '';
                fSub.hidden = !rw.fedEdited;
              }
            }
            if (field === 'dm') rw.dmHint = '';
            if (field === 'milk' && rw.milkDp) rw.milkDp = null;
            if (field === 'ref' && rw.refNone && T.isNum(rw.ref)) setRefNone(rw, false);
            C.dirtyForm = true;
            saveSheetDraft();
            updateRowUi(idx);
          };
          inp.onkeydown = function (e) {
            if (e.key !== 'Enter' && e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
            e.preventDefault();
            if (cardStale()) return;
            var idx = +inp.dataset.isIdx, field = inp.dataset.isField;
            if (readNum(inp, field) === undefined) {
              restoreBad();
              numError(inp, numHint(field));
              S.toast(numHint(field));
              inp.select();
              return;
            }
            var nextIdx = e.key === 'ArrowUp' ? idx - 1 : idx + 1;
            var targetInp = $('input[data-is-idx="' + nextIdx + '"][data-is-field="' + field + '"]', card);
            if (targetInp) {
              targetInp.focus();
              targetInp.select();
            } else if (e.key === 'Enter' && $('#is-save', card)) {
              $('#is-save', card).focus();
            }
          };
        });

        $$('[data-is-none]', card).forEach(function (btn) {
          btn.onclick = function () {
            var nIdx = +btn.dataset.isNone, rwN = rows[nIdx];
            if (!rwN) return;
            setRefNone(rwN, !rwN.refNone);
            var nInp = $('input[data-is-idx="' + nIdx + '"][data-is-field="ref"]', card);
            if (nInp) { nInp.value = show(rwN.ref); numError(nInp, ''); }
            C.dirtyForm = true;
            saveSheetDraft();
            updateRowUi(nIdx);
          };
        });

        saveSheetNow = function () {
          if (!checkOpenBase(openedBase) || cardStale()) return;
          var pendingConflicts = syncSheetConflicts(intakeSheetState);
          if (pendingConflicts.length) {
            var firstCf = pendingConflicts[0];
            var cfRow = rows.filter(function (r) { return r && r.group === firstCf.group; })[0];
            if (cfRow) focusRow(cfRow, firstCf.field, 'center');
            S.toast('Разрешите расхождение черновика с базой (' + firstCf.group + ') перед сохранением');
            return;
          }
          st = S.settings();
          $$('.is-row-err', card).forEach(function (el) { el.classList.remove('is-row-err'); });
          if (refsMode) {
            var badRefInp = null;
            $$('input[data-ir-idx]', card).forEach(function (inp) {
              if (badRefInp) return;
              var rawS = inp.value.trim();
              if (!rawS) return;
              var pVal = readNum(inp, 'ref');
              if (pVal === undefined) {
                badRefInp = inp;
              } else if (rawS.indexOf('+') >= 0) {
                var rIdx = +inp.dataset.irIdx, rwP = displayRows[rIdx];
                if (rwP) {
                  materializeRow(rwP);
                  rwP.ref = pVal;
                  if (rwP.refNone) setRefNone(rwP, false);
                  rwP.dirtyFields = rwP.dirtyFields || {};
                  rwP.dirtyFields.ref = true;
                  inp.value = show(pVal);
                }
              }
            });
            if (badRefInp) {
              var badTr = badRefInp.closest('tr');
              if (badTr) { badTr.hidden = false; badTr.classList.add('is-row-err'); }
              numError(badRefInp, numHint('ref'));
              badRefInp.focus();
              badRefInp.select();
              var badRw = displayRows[+badRefInp.dataset.irIdx];
              S.toast((badRw ? badRw.group + ': ' : '') + 'введите число или сумму (например 120 или 80+45)');
              return;
            }
          } else {
            var badInp = $$('input[data-is-field]', card).filter(function (inp) { return readNum(inp, inp.dataset.isField) === undefined; })[0];
            if (badInp) {
              var hint = numHint(badInp.dataset.isField), badRow = rows[+badInp.dataset.isIdx];
              numError(badInp, hint);
              badInp.closest('tr').classList.add('is-row-err');
              badInp.focus();
              badInp.select();
              S.toast((badRow ? badRow.group + ': ' : '') + hint.charAt(0).toLowerCase() + hint.slice(1));
              return;
            }
            $$('input[data-is-field="milk"]', card).forEach(function (inp) {
              var row = rows[+inp.dataset.isIdx], milk = readNum(inp, 'milk');
              if (!row || row.milk === milk) return;
              row.milk = milk;
              if (row.milkDp) row.milkDp = null;
              row.dirtyFields = row.dirtyFields || {};
              row.dirtyFields.milk = true;
            });
          }
          var prepared = prepareSheetRows(rows, sDate);
          var ready = prepared.ready, skipped = prepared.skipped, sameCnt = prepared.sameCnt;
          var batch = ready.map(function (x) { return x.item; });
          if (skipped.length && !batch.length) {
            var bad = skipped[0];
            markRowErr(bad.rw, 'nearest');
            var extraHint = refsMode && !T.isNum(bad.rw.fed) ?
              (pilot ? ' — заполните раздачу в «Суточной ведомости»' :
                ' — нажмите «Подтянуть раздачи из Kepler» или заполните в «Суточной ведомости»') : '';
            S.toast(bad.rw.group + ': ' + bad.msg + extraHint);
            return;
          }
          if (!batch.length && !sameCnt) {
            S.toast('Нет заполненных строк для сохранения');
            return;
          }
          var rebindRows = ready.filter(function (x) { return x.rebind; });
          if (rebindRows.length && !confirmMilkRebind(rebindRows.map(function (x) { return milkRebindLine(x.rw, x.rebind); }))) {
            focusRow(rebindRows[0].rw, 'heads', 'center');
            return;
          }
          var lines = [], doubtAt = null;
          ready.forEach(function (x) {
            var data = x.item.data;
            // В «Остатках» о поголовье, раздаче и СВ, которые уже записаны в базе, второй раз не спрашиваем.
            if (refsMode && x.rw.was && !dataChanged(x.rw.was, data, ['heads', 'fed', 'dm'])) return;
            var found = T.intakeDoubts(T.intakeCalc(data, st), data.heads, T.intakePrev(recs, data.group, sDate));
            if (!found.length) return;
            lines = lines.concat(doubtLines(data.group, found));
            if (!doubtAt) doubtAt = { rw: x.rw, field: found[0].kind === 'heads' ? 'heads' : 'fed' };
          });
          if (lines.length && !confirmDoubts(lines)) { focusRow(doubtAt.rw, doubtAt.field, 'center'); return; }
          if (!checkOpenBase(openedBase)) return;
          C.setWorkDate('intake', sDate);
          var savedGroupCnt = batch.length;
          if (keplerLastRaw[sDate] && typeof T.buildKeplerDayData === 'function') {
            var sessionsForSave = S.sessions().map(function (r) { return r.data; }).filter(function (x) { return x && x.date === sDate; });
            var kd = T.buildKeplerDayData(keplerLastRaw[sDate], st, sessionsForSave);
            if (!kd) {
              var saveIssue = (typeof T.keplerDayIssue === 'function' && T.keplerDayIssue(keplerLastRaw[sDate], st, sessionsForSave)) ||
                'Не удалось подготовить полную сводку Kepler';
              S.toast(saveIssue + '. Проверьте данные за этот день перед сохранением.');
              return;
            }
            var kpBaseRev = Object.prototype.hasOwnProperty.call(keplerLastRev, sDate) ? keplerLastRev[sDate] : 0;
            var kpItem = { id: 'kp_' + sDate, kind: 'kepler_day', data: kd, _preserveRev: true };
            if (typeof kpBaseRev === 'number' && kpBaseRev > 0) kpItem.rev = kpBaseRev;
            batch.push(kpItem);
          }
          if (batch.length) {
            if (!saveIntakeItems(intakeSheetState.storageAttempt, batch, S.saveBatch)) {
              ready.forEach(function (x) { x.rw.pendingSaveId = x.item.id; x.rw.pendingOp = (S.state.recs[x.item.id] || {}).opId; });
              return;
            }
            delete keplerLastRaw[sDate];
            delete keplerLastRev[sDate];
          }
          if (skipped.length) {
            // Неготовые строки остаются на экране и в черновике, остальные теперь уже записи.
            ready.forEach(function (x) { markRowSaved(x.rw, x.item); dropBulkUndoGroup(x.rw.group); });
            intakeSheetState.partial = true;
            intakeSheetState.restoredDraft = false;
            saveSheetDraft();
            C.dirtyForm = true;
            viewIntake();
            for (var k = skipped.length - 1; k >= 0; k--) markRowErr(skipped[k].rw, k === 0 ? 'center' : '');
            S.toast(skippedText(savedGroupCnt, skipped));
            return;
          }
          clearSheetDraft();
          C.dirtyForm = false;
          intakeSheetState = null;
          S.toast(savedGroupCnt ? 'Сохранено групп: ' + savedGroupCnt : 'Изменений нет — всё уже сохранено');
          viewIntake();
        };
        if ($('#is-save', card)) {
          var saveBtn = $('#is-save', card);
          var busyText = function (btn) { btn.disabled = true; btn.textContent = 'Проверяю свежие данные…'; };
          if (savingSheet) busyText(saveBtn);
          saveBtn.onclick = function () {
            if (savingSheet || !checkOpenBase(openedBase) || cardStale()) return;
            var reqSheet = intakeSheetState, reqMode = intakeMode, label = saveBtn.textContent;
            // Записываем не то, что было при отрисовке, а сверенное с последними записями.
            var saveFresh = function () {
              if (rebaseSheet()) { paintSheetKeepingText(); renderList(); }
              saveSheetNow();
            };
            if (!C.dirtyForm || !syncExpected()) { saveFresh(); return; }
            savingSheet = true;
            busyText(saveBtn);
            whenSynced(function () {
              savingSheet = false;
              var btn = $('#is-save');
              if (btn) { btn.disabled = false; btn.textContent = label; }
              // Пока ждали, могли уйти с этой даты или из этого режима: тогда ничего не записываем.
              if (btn && intakeSheetState === reqSheet && intakeMode === reqMode) saveFresh();
            });
          };
        }
        followSheet = function () {
          var el = $('#is-card');
          // Под нажатой кнопкой и пока набирают таблицу не перерисовываем: сверим на следующем шаге.
          var typing = el && el.contains(document.activeElement) && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName) && Date.now() - typedAt < 2000;
          if (cardStale() || typing || V.dairyplan.holdLayout() || (el.matches && el.matches(':active'))) return;
          if (rebaseSheet()) { paintSheetKeepingText(); renderList(); }
        };
        watchSheet();
      };

      paintSheet = renderSheetCard;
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
      useIntakeDates();
      var rec = intakeEdit && S.getRec(intakeEdit);
      var fInfo = formFixedCalc(cur, rec, st, todayIso());
      var c = fInfo.calc, isPreview = fInfo.isPreview, el = $('#i-live');
      var dpNotice = dpHeadsEditNotice(cur, rec);
      var dpNoticeHtml = dpNotice
        ? '<p class="small ' + dpNotice.level + '" data-dp-heads-hint="' + dpNotice.kind + '" style="margin:8px 0 0">' + esc(dpNotice.text) + '</p>'
        : '';
      var milkNote = milkFromNote(cur);
      if (!c.valid) {
        el.innerHTML = '<p class="' + (c.check && cur.group && T.isNum(cur.heads) && T.isNum(cur.fed) ? 't-bad' : 'muted') + '" style="margin:0">' +
          esc(c.check && cur.group && T.isNum(cur.heads) && T.isNum(cur.fed) ? c.check : 'Заполните группу, поголовье, розданный корм и его СВ — здесь появится потребление на голову.') + '</p>' + milkNote + dpNoticeHtml;
        return;
      }
      var fix = c.fix || null, fixTxt = fix ? T.intakeFixText(fix) : '';
      var approx = fix && (fix.kind === 'load' || fix.kind === 'est') ? '≈\u00A0' : '';
      var modeBanner = isPreview
        ? '<p class="small muted" data-live-mode="preview" style="margin:0 0 8px">Предварительный расчёт (запись ещё не сохранена).</p>'
        : '<p class="small muted" data-live-mode="saved" style="margin:0 0 8px">Расчёт сохранённой записи' + (fix ? ' (с учётом сверки Kepler)' : '') + '.</p>';
      var weightRowsHtml = '';
      if (fix && (fix.kind === 'load' || fix.kind === 'est') && T.isNum(fix.kg)) {
        weightRowsHtml = '<div class="live-row"><span>Расчётная раздача (скорр. Kepler)</span><b>≈\u00A0' + T.fmt(fix.kg, 0) + '\u00A0кг</b></div>' +
          (T.isNum(cur.fed) ? '<div class="live-row"><span>Введено в форме (сырой вес)</span><span>' + T.fmt(cur.fed, 0) + '\u00A0кг</span></div>' : '');
      } else if (fix && fix.kind === 'manual') {
        weightRowsHtml = '<div class="live-row"><span>Раздача (подтв. вручную)</span><b>' + T.fmt(cur.fed, 0) + '\u00A0кг</b></div>';
      } else if (c.noFeed && T.isNum(cur.fed)) {
        weightRowsHtml = '<div class="live-row"><span>Введено в форме (сырой вес)</span><span>' + T.fmt(cur.fed, 0) + '\u00A0кг</span></div>';
      }
      var groupDmVal = (T.isNum(c.dmi) && c.row && T.isNum(c.row.heads) && c.row.heads > 0) ? (c.dmi * c.row.heads) : null;
      var dmiValTxt = T.isNum(c.dmi)
        ? (approx + T.fix(c.dmi, 1) + '\u00A0кг на голову' + (T.isNum(groupDmVal) ? ' <small class="muted">(' + T.fmt(groupDmVal, 1) + '\u00A0кг СВ)</small>' : ''))
        : (c.noFeed ? '— (вес не подтв.)' : '—');
      var normHint = c.refNorm ? ' <small class="muted">(цель ' + T.fmt(c.refNorm[0], 1) + '–' + T.fmt(c.refNorm[1], 1) + '\u00A0%)</small>' : '';
      var feLabel = isPreview ? 'Предв. FE' : 'FE';
      var milkFeHtml = '';
      if (T.isNum(c.milk)) {
        var feRight = T.isNum(c.fe)
          ? (feLabel + ' <b>' + T.fmt(c.fe, 2) + '</b>' + (c.feStatus ? ' <span class="tag ' + c.feStatus.level + '">' + esc(c.feStatus.label.split('(')[0].trim()) + '</span>' : ''))
          : (c.feFeedReason ? '<span class="small t-warn">FE нет — ' + esc(c.feFeedReason) + '</span>' : '');
        milkFeHtml = '<div class="live-row"><span>Надой / конверсия (FE)</span><span>' + V.dairyplan.milk(c) + feRight + '</span></div>';
      }
      var unblocks = false;
      if (!cur.fedEstimated && !cur.fedManual && c.feFeedReason && T.isNum(cur.fed) && cur.fed > 0) {
        var trial = Object.assign({}, cur, { fedManual: true });
        var after = formFixedCalc(trial, rec, st, todayIso()).calc;
        unblocks = Boolean(after && after.valid && !after.noFeed && !after.feFeedReason);
      }
      var confirmEstBtn = ((cur.fedEstimated || unblocks) && T.isNum(cur.fed) && cur.fed > 0)
        ? ' <button type="button" class="link-inline" id="i-confirm-fed">Подтвердить массу ' + T.fmt(cur.fed, 0) + '\u00A0кг</button>'
        : '';
      el.innerHTML = modeBanner +
        weightRowsHtml +
        '<div class="live-row"><span>Потребление СВ</span><b>' + dmiValTxt + '</b></div>' +
        (T.isNum(c.feddm) ? '<div class="live-row"><span>Роздано СВ</span><b>' + approx + T.fix(c.feddm, 1) + '\u00A0кг на голову</b></div>' : '') +
        (T.isNum(c.asfed) ? '<div class="live-row"><span>Съедено корма</span><b>' + approx + T.fix(c.asfed, 1) + '\u00A0кг на голову</b></div>' : '') +
        (T.isNum(c.refpct) ? '<div class="live-row"><span>Остаток' + normHint + '</span><span><b>' + approx + T.fix(c.refpct, 1) + '\u00A0%</b> ' + tag(c.verdict) + '</span></div>' : '') +
        milkFeHtml + milkNote +
        (c.mixerFill ? '<div class="live-row"><span>Загрузка миксера' + (c.mixerFill.mixer ? ' (' + esc(c.mixerFill.mixer) + ')' : '') + '</span><span><b>' + T.fmt(c.mixerFill.pct, 0) + '\u00A0%</b> <span class="tag ' + c.mixerFill.level + '">' + esc(c.mixerFill.label) + '</span></span></div>' : '') +
        (c.prevCnt >= 2 && T.isNum(c.prevDev) ? '<div class="live-row"><span>К пред. 7\u00A0дням</span><span><b>' + T.signed(cAllDev(c), 1) + '\u00A0%</b> <small class="muted">(ср. ' + T.fix(c.prevAvg7, 1) + '\u00A0кг)</small></span></div>' : '') +
        (fixTxt && !c.noFeed ? '<p class="small t-warn" style="margin:8px 0 0">' + esc(fixTxt) + '</p>' : '') +
        (c.check !== 'ОК' ? '<p class="small t-warn" style="margin:8px 0 0">' + esc(c.check) + '</p>' : '') +
        (function () {
          var srcParts = [];
          if (cur.headsManual || cur.headsSource === 'manual') srcParts.push('поголовье скорректировано вручную');
          else if (cur.headsSource === 'current') srcParts.push('поголовье из текущего справочника Kepler (оценочно)');
          if (cur.headsIncomplete) srcParts.push(cur.headsIncompleteNote || 'неполное поголовье по секциям Kepler');
          if (cur.headsPartial) srcParts.push(cur.headsPartialNote || 'снимки Kepler получены не по всем раздачам');
          if (Array.isArray(cur.headsRange) && cur.headsRange.length === 2 && cur.headsRange[0] !== cur.headsRange[1]) {
            srcParts.push('перевод за сутки: ' + cur.headsRange[0] + '–' + cur.headsRange[1] + ' гол.');
          }
          if (cur.fedEstimated) srcParts.push('раздача оценена по загрузке миксера');
          else if (cur.fedManual) srcParts.push('раздача группы подтверждена вручную');
          if (!srcParts.length && !confirmEstBtn) return '';
          return '<p class="small ' + (cur.headsSource === 'current' || cur.fedEstimated || cur.headsIncomplete || cur.headsPartial ? 't-warn' : 'muted') + '" style="margin:8px 0 0">Источник: ' + esc(srcParts.join(' · ')) + '.' + confirmEstBtn + '</p>';
        })() +
        dpNoticeHtml +
        (T.isNum(c.refpct) && !T.isNum(cur.refdm) ? '<p class="small muted" style="margin:8px 0 0">СВ остатков принято как у корма. Остатки обычно суше, поэтому потребление слегка завышено.</p>' : '');
      function cAllDev(calcObj) { return calcObj.prevDev; }
      if ($('#i-confirm-fed', el)) {
        $('#i-confirm-fed', el).onclick = function () {
          fedTouched = true;
          cur.fedManual = true;
          delete cur.fedEstimated;
          delete cur.fedEstimatedNote;
          changed();
          live();
        };
      }
    };
    refreshDairyPlan = function () { live(); renderList(); };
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
      if (inp) { inp.value = show(cur.dm); numError(inp, ''); }
      changed();
      live();
      S.toast('СВ из TMR: ' + T.fmt(info.dm, 1) + ' % (' + T.ruDate(info.date) + ')');
    };
    $('#i-date').onchange = function (e) {
      cur.date = e.target.value;
      if (!checkOpenBase(openedBase)) return;
      if (!intakeEdit && cur.date) C.setWorkDate('intake', cur.date);
      C.forgetGone();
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
      changed();
      updateTmrDmBtn();
      live();
    };
    bindSelect($('#i-group'), 'groups', function (v) {
      cur.group = v; S.state.lastGroup = v; S.LS.set('tmr.lastGroup', v);
      prefill(true);
      changed();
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
          cur.mixerFillPct = Math.min(300, Math.round(fc.fillPct * 10) / 10);
          var pInp = $('[data-i="mixerFillPct"]', vEl);
          if (pInp) { pInp.value = show(cur.mixerFillPct); numError(pInp, ''); }
        }
      }
    };
    if ($('#i-mixer')) {
      bindSelect($('#i-mixer'), 'mixers', function (v) {
        cur.mixer = v;
        syncSingleMixerPct();
        changed();
        live();
      });
    }
    var paintRefNone = function (on) {
      if (on) { cur.refNone = true; cur.ref = null; } else delete cur.refNone;
      var btnN = $('#i-ref-none');
      if (btnN) {
        btnN.classList.toggle('is-on', Boolean(on));
        btnN.setAttribute('aria-pressed', on ? 'true' : 'false');
      }
    };
    if ($('#i-ref-none')) $('#i-ref-none').onclick = function () {
      paintRefNone(!cur.refNone);
      var rInp = $('[data-i="ref"]', vEl);
      if (rInp && cur.refNone) { rInp.value = ''; numError(rInp, ''); }
      changed();
      live();
    };
    $$('[data-i]', vEl).forEach(function (inp) {
      var was = null;
      inp.onfocus = function () { was = T.isNum(cur[inp.dataset.i]) ? cur[inp.dataset.i] : null; };
      bindNumBlur(inp, inp.dataset.i);
      inp.oninput = function () {
        var key = inp.dataset.i;
        var val = readNum(inp, key);
        if (key === 'milk' && val === undefined) { C.dirtyForm = true; return; }
        // null в запросе — явное снятие привязки, даже если оператор снова ввёл то же число.
        if (key === 'milk' && cur.milkDp) cur.milkDp = null;
        if (val !== undefined) numError(inp, key === 'heads' && val !== null && !T.validIntakeHeads(val) ? headsHint : '');
        var nextVal = val === undefined ? was : val;
        var editRecNow = intakeEdit ? S.state.recs[intakeEdit] : null;
        if (nextVal === null && (key === 'milk' || key === 'batchKg' || key === 'mixerFillPct' ||
            (editRecNow && editRecNow.data && !Object.prototype.hasOwnProperty.call(editRecNow.data, key)))) {
          delete cur[key];
        } else {
          cur[key] = nextVal;
        }
        if (key === 'ref' && T.isNum(cur.ref)) paintRefNone(false);
        if (key === 'dm') dmManual = inp.value.trim() !== '';
        if (key === 'heads') {
          headsManual = inp.value.trim() !== '';
          headsTouched = true;
          cur.headsManual = headsManual;
          cur.headsSource = headsManual ? 'manual' : '';
          delete cur.headsRange;
          delete cur.headsIncomplete;
          delete cur.headsIncompleteNote;
          delete cur.headsPartial;
          delete cur.headsPartialNote;
        }
        if (key === 'fed') {
          fedTouched = true;
          if (inp.value.trim() !== '' && T.isNum(cur.fed) && cur.fed > 0) cur.fedManual = true;
          else delete cur.fedManual;
          delete cur.fedEstimated;
          delete cur.fedEstimatedNote;
        }
        if (key === 'batchKg') syncSingleMixerPct();
        changed();
        live();
      };
    });
    $('#i-comment').oninput = function (e) { cur.comment = e.target.value; changed(); live(); };
    $('#i-save').onclick = function () {
      if (!checkOpenBase(openedBase)) {
        if (intakeEdit && C.dirtyForm) S.archiveIntakeDraft('single', { editId: intakeEdit, cur: cur }, openedBase);
        return;
      }
      var badInp = $$('[data-i]', vEl).filter(function (inp) { return readNum(inp, inp.dataset.i) === undefined; })[0];
      if (badInp) {
        numError(badInp, numHint(badInp.dataset.i));
        badInp.focus();
        badInp.select();
        S.toast(numHint(badInp.dataset.i));
        return;
      }
      var editRecSave = intakeEdit ? S.state.recs[intakeEdit] : null;
      var milkInp = $('[data-i="milk"]', vEl);
      var milk = readNum(milkInp, 'milk');
      if (!T.validIntakeMilk(milk)) {
        numError(milkInp, milkHint);
        milkInp.focus();
        milkInp.select();
        S.toast(milkHint);
        return;
      }
      if (cur.milkDp && _normIntakeField(milk) !== _normIntakeField(cur.milk)) cur.milkDp = null;
      if (T.isNum(milk) && milk > 0) {
        cur.milk = milk;
      } else if (editRecSave && editRecSave.data && Object.prototype.hasOwnProperty.call(editRecSave.data, 'milk') && editRecSave.data.milk === null) {
        cur.milk = null;
      } else {
        delete cur.milk;
      }
      st = S.settings();
      var saveStage = T.groupTypeFor(cur.group, st);
      if (!editRecSave || !editRecSave.data || Object.prototype.hasOwnProperty.call(editRecSave.data, 'stage') ||
          cur.group !== editRecSave.data.group || saveStage !== 'lact') {
        cur.stage = saveStage;
      }
      if ((intakeEdit && headsTouched && cur.heads !== origHeads) || (!intakeEdit && headsTouched)) {
        cur.headsManual = true;
        cur.headsSource = 'manual';
        delete cur.headsRange;
        delete cur.headsIncomplete;
        delete cur.headsIncompleteNote;
        delete cur.headsPartial;
        delete cur.headsPartialNote;
      } else if (!intakeEdit && !cur.headsSource && T.isNum(cur.heads)) {
        cur.headsSource = 'prev';
      }
      if (cur.fedEstimated) {
        delete cur.fedManual;
      } else if (cur.fedManual || (fedTouched && T.isNum(cur.fed) && cur.fed > 0 && (!intakeEdit || cur.fed !== origFed))) {
        cur.fedManual = true;
        delete cur.fedEstimated;
        delete cur.fedEstimatedNote;
      }
      var rebind = null;
      if (cur.milkDp) {
        if (editInitRec && (cur.group !== editInitRec.data.group || cur.date !== editInitRec.data.date)) {
          S.toast('Для другой группы или даты введите надой вручную.');
          milkInp.focus();
          return;
        }
        if (!T.milkDpState(cur).ok) {
          rebind = milkRebind(cur);
          if (!rebind) {
            S.toast(milkRebindHint);
            milkInp.focus();
            return;
          }
        }
      }
      var data = Object.assign({}, cur, rebind || {});
      var c = inputCalc(data, st);
      if (!c.valid) {
        if (c.check === headsHint) {
          var headsInput = $('[data-i="heads"]', vEl);
          numError(headsInput, headsHint);
          headsInput.focus();
          headsInput.select();
        }
        S.toast(c.check);
        return;
      }
      var same = recs.filter(function (r) { return r.data.date === cur.date && r.data.group === cur.group && r.id !== intakeEdit; })[0];
      if (same && !confirm('За ' + T.ruDate(cur.date) + ' по группе «' + cur.group + '» запись уже есть. Заменить её?')) return;
      if (!intakeEdit && same && same.data.milkDp && !data.milkDp) data.milkDp = null;
      // Спрашиваем, только если это сохранение что-то меняет. Правимая запись себе не «прошлый раз», даже когда ей сменили дату.
      var stored = intakeEdit ? S.state.recs[intakeEdit] : same;
      var exactSameObj = function (a, b) {
        if (!a || !b) return false;
        var ka = Object.keys(a), kb = Object.keys(b);
        if (ka.length !== kb.length) return false;
        return ka.every(function (k) {
          return Object.prototype.hasOwnProperty.call(b, k) && JSON.stringify(a[k]) === JSON.stringify(b[k]);
        });
      };
      if (!singleStorageAttempt.signature && stored && !stored.deleted && exactSameObj(stored.data, data)) {
        if (!intakeEdit) S.writeIntakeDraft('single', null, openedBase);
        pruneSheetDraftGroup(cur.date, cur.group);
        intakeSheetState = null;
        intakeEdit = null;
        C.dirtyForm = false;
        C.forgetGone();
        S.toast('Изменений нет — всё уже сохранено');
        viewIntake();
        return;
      }
      if (!stored || dataChanged(stored.data, data, SHEET_KEYS.concat('date', 'group', 'stage'))) {
        var others = recs.filter(function (r) { return r.id !== intakeEdit; });
        var found = T.intakeDoubts(c, cur.heads, T.intakePrev(others, cur.group, cur.date));
        if (found.length && !confirmDoubts(doubtLines(cur.group, found))) {
          var dInp = $('[data-i="' + (found[0].kind === 'heads' ? 'heads' : 'fed') + '"]', vEl);
          dInp.focus();
          dInp.select();
          return;
        }
      }
      if (rebind && !confirmMilkRebind([milkRebindLine(cur, rebind)])) return;
      if (!checkOpenBase(openedBase)) return;
      if (!intakeEdit && cur.date) C.setWorkDate('intake', cur.date);
      var id = intakeEdit || (same ? same.id : (singleStorageAttempt.id || uid()));
      // Поголовье и СВ, подставленные программой, уступят внесённым за эти сутки на другом устройстве.
      var auto = null;
      if (!intakeEdit && !same) {
        auto = { date: cur.date, group: cur.group, stage: cur.stage };
        if (!headsTouched) { auto.heads = cur.heads; auto.headsSource = cur.headsSource; }
        if (!dmManual) auto.dm = cur.dm;
      }
      var item = { id: id, kind: 'intake', data: data, rev: openedRev, base: auto };
      var items = same && intakeEdit ? [Object.assign({}, same, { deleted: true }), item] : [item];
      var writeSingle = items.length > 1 ? S.saveBatch : function (batch) { return S.save(batch[0]); };
      if (!saveIntakeItems(singleStorageAttempt, items, writeSingle)) {
        singleStorageAttempt.id = id;
        return;
      }
      if (!intakeEdit) S.writeIntakeDraft('single', null, openedBase);
      pruneSheetDraftGroup(cur.date, cur.group);
      intakeSheetState = null;
      intakeEdit = null;
      C.dirtyForm = false;
      C.forgetGone();
      S.toast('Сохранено');
      viewIntake();
    };
    if ($('#i-cancel')) $('#i-cancel').onclick = function () { intakeEdit = null; C.dirtyForm = false; viewIntake(); };
    if ($('#i-del')) $('#i-del').onclick = function () {
      if (!checkOpenBase(openedBase)) return;
      if (!C.removeRec(intakeEdit, 'intake')) return;
      pruneSheetDraftGroup(cur.date, cur.group);
      intakeSheetState = null;
      intakeEdit = null; C.dirtyForm = false; viewIntake(); root.scrollTo(0, 0);
    };
    C.bindGone(viewIntake);
    if ($('#i-draft-del')) $('#i-draft-del').onclick = function () {
      if (!confirm('Удалить черновик записи?')) return;
      S.writeIntakeDraft('single', null, openedBase);
      C.dirtyForm = false;
      viewIntake();
    };
    if ($('#i-jump')) $('#i-jump').onclick = function () { var c = $('#i-list-card'); if (c) c.scrollIntoView({ behavior: 'smooth' }); };
    renderList();
    live();
  }

  V.setIntakeMode = setIntakeMode;
  V.refreshDairyPlanIntake = function () { if (refreshDairyPlan) refreshDairyPlan(); };
  V.viewIntake = viewIntake;
})(window);
