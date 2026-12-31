/* Экран контроля сухого вещества (СВ) кормов. */
(function (root) {
  'use strict';
  var T = root.TMR, Ch = root.Charts, S = root.Store, U = root.UI, V = root.Views, C = V._;
  var $ = U.$, $$ = U.$$, esc = U.esc, show = U.show;
  var todayIso = U.todayIso, shortDate = U.shortDate, uid = U.uid;
  var tag = U.tag, options = U.options, bindSelect = U.bindSelect;

  var dmEdit = null, dmLimit = 10, dmBoardFilter = 'all', dmPreset = '';
  C.onReset(function () { dmEdit = null; dmPreset = ''; });
  // Корм из адреса (#/dm/<корм>): черновик другого корма в него не подставляем.
  function setDmPreset(f) { dmPreset = f || ''; }

  function viewDm() {
    if (C.pendingEdit.kind === 'dm') { dmEdit = C.pendingEdit.id; C.pendingEdit = { kind: '', id: '' }; }
    var st = S.settings(), recs = S.dms(), today = todayIso(), workDmDate = C.getWorkDate('dm'), vEl = C.getView();
    var openedBase = S.formBase ? S.formBase() : { dbId: S.state.dbId || '', epoch: String(S.state.epoch || '') };
    var checkBase = function () { return S.formBaseMatches ? S.formBaseMatches(openedBase) : true; };
    var pilot = (S.state.info || {}).pilotReceiver === true;
    if (dmEdit && (!S.state.recs[dmEdit] || S.state.recs[dmEdit].deleted)) dmEdit = null;
    var board = T.dmBoard(recs, st, today);
    var isTmrFeed = function (name) { return /^TMR\s*[·—-]/i.test(String(name || '')); };
    var isTmrEntry = function (obj) { return Boolean(obj && (obj.crop === 'Готовый TMR' || isTmrFeed(obj.feed || obj.name))); };
    var tmrGroupFromName = function (name) {
      var m = String(name || '').match(/^TMR\s*[·—-]\s*(.+)$/i);
      return m ? m[1].trim() : '';
    };
    var forageFeedsSeen = [];
    st.feeds.forEach(function (f) { if (!isTmrEntry(f) && forageFeedsSeen.indexOf(f.name) < 0) forageFeedsSeen.push(f.name); });
    recs.forEach(function (r) { if (r.data.feed && !isTmrEntry(r.data) && forageFeedsSeen.indexOf(r.data.feed) < 0) forageFeedsSeen.push(r.data.feed); });
    var allFilterFeeds = forageFeedsSeen.slice();
    st.feeds.forEach(function (f) { if (allFilterFeeds.indexOf(f.name) < 0) allFilterFeeds.push(f.name); });
    recs.forEach(function (r) { if (r.data.feed && allFilterFeeds.indexOf(r.data.feed) < 0) allFilterFeeds.push(r.data.feed); });
    if (C.filters.dm && allFilterFeeds.indexOf(C.filters.dm) < 0) C.filters.dm = '';

    var cur, openedRev;
    var defTare = T.isNum(S.state.lastTare) && S.state.lastTare > 0 ? S.state.lastTare : null;
    var preset = dmPreset;
    dmPreset = '';
    var saved = dmEdit ? null : (S.formDraft ? S.formDraft('dm') : S.LS.get('tmr.dmDraft', null));
    var draft = saved && saved.cur && Array.isArray(saved.cur.reps) && saved.cur.reps.length ? saved : null;
    if (draft && preset && draft.cur.feed !== preset &&
        !confirm('Есть черновик замера СВ: «' + (draft.cur.feed || 'корм не выбран') + '» за ' + T.ruDate(draft.cur.date) +
          '. Продолжить его? «Отмена» — новый замер, черновик заменится, когда начнёте ввод.')) draft = null;
    var rationTyped = Boolean(draft && draft.ration);
    if (dmEdit) {
      cur = JSON.parse(JSON.stringify(S.state.recs[dmEdit].data));
      openedRev = S.revOf(dmEdit);
      cur.method = cur.method === 'direct' ? 'direct' : 'dry';
      cur.crop = cur.crop || 'Кукурузный силос';
      cur.group = cur.group || '';
      if (cur.crop === 'Готовый TMR') {
        if (!cur.group && isTmrFeed(cur.feed)) cur.group = tmrGroupFromName(cur.feed);
        cur.storage = '';
        cur.feed = cur.group ? ('TMR · ' + cur.group) : (isTmrFeed(cur.feed) ? cur.feed : '');
      } else {
        cur.storage = cur.storage || 'bunker';
      }
      cur.reps = Array.isArray(cur.reps) && cur.reps.length ? cur.reps : [{ tare: null, wet: null, dry: null }];
      cur.tags = cur.tags || {};
    } else if (draft) {
      cur = draft.cur;
      cur.tags = cur.tags || {};
    } else {
      var fCfg = C.filters.dm ? S.findFeed(C.filters.dm) : null;
      var fLast = C.filters.dm ? recs.filter(function (r) { return r.data.feed === C.filters.dm; })[0] : null;
      var startTmr = Boolean(C.filters.dm && ((fCfg && fCfg.crop === 'Готовый TMR') || (fLast && fLast.data.crop === 'Готовый TMR') || isTmrFeed(C.filters.dm)));
      if (startTmr) {
        var initGrp = (fCfg && fCfg.group) || (fLast && fLast.data.group) || tmrGroupFromName(C.filters.dm) || S.state.lastGroup || st.groups[0] || '';
        var tmrName = initGrp ? ('TMR · ' + initGrp) : '';
        var tmrCfg = S.findFeed(C.filters.dm) || (tmrName ? S.findFeed(tmrName) : null);
        var tmrLast = fLast || (tmrName ? recs.filter(function (r) { return r.data.feed === tmrName; })[0] : null);
        cur = {
          date: workDmDate,
          feed: tmrName,
          crop: 'Готовый TMR',
          storage: '',
          group: initGrp,
          method: 'dry',
          reps: [{ tare: defTare, wet: null, dry: null }],
          dm: null,
          rationDm: (tmrCfg && T.isNum(tmrCfg.rationDm)) ? tmrCfg.rationDm : (tmrLast && T.isNum(tmrLast.data.rationDm) ? tmrLast.data.rationDm : null),
          applied: false,
          tags: {},
          comment: ''
        };
      } else {
        var initFeed = C.filters.dm || (S.state.lastFeed && forageFeedsSeen.indexOf(S.state.lastFeed) >= 0 ? S.state.lastFeed : (forageFeedsSeen[0] || ''));
        var initCfg = S.findFeed(initFeed);
        var initLast = initFeed ? recs.filter(function (r) { return r.data.feed === initFeed; })[0] : null;
        cur = {
          date: workDmDate,
          feed: initFeed,
          crop: (initCfg && initCfg.crop !== 'Готовый TMR' && initCfg.crop) || (initLast && initLast.data.crop !== 'Готовый TMR' && initLast.data.crop) || 'Кукурузный силос',
          storage: (initCfg && initCfg.storage) || (initLast && initLast.data.storage) || 'bunker',
          group: '',
          method: 'dry',
          reps: [{ tare: defTare, wet: null, dry: null }],
          dm: null,
          rationDm: (initCfg && T.isNum(initCfg.rationDm)) ? initCfg.rationDm : (initLast && T.isNum(initLast.data.rationDm) ? initLast.data.rationDm : null),
          applied: false,
          tags: {},
          comment: ''
        };
      }
    }
    C.dirtyForm = Boolean(draft);
    var ownDraft = Boolean(draft);
    // Черновик — только то, что ввёл человек: выбранные корм, дата и подставленная тара черновика не создают.
    var dmArchiveKey = 'dm:' + (dmEdit || 'new') + ':' + openedBase.dbId + ':' + openedBase.epoch;
    var saveDmDraft = function () {
      var has = cur.reps.some(function (r) { return T.isNum(r.wet) || T.isNum(r.dry) || (T.isNum(r.tare) && r.tare !== defTare); }) ||
        T.isNum(cur.dm) || (rationTyped && T.isNum(cur.rationDm)) || Boolean(String(cur.comment || '').trim()) ||
        Object.keys(cur.tags).some(function (k) { return cur.tags[k]; });
      if (dmEdit) {
        if (!checkBase() && has && S.archiveFormDraft) {
          S.archiveFormDraft('dm', { editId: dmEdit, openedRev: openedRev, cur: cur, ration: rationTyped, _archiveKey: dmArchiveKey }, openedBase);
        }
        return;
      }
      if (has) {
        if (S.writeFormDraft) S.writeFormDraft('dm', { cur: cur, ration: rationTyped, _archiveKey: dmArchiveKey }, openedBase);
        else S.LS.set('tmr.dmDraft', { cur: cur, ration: rationTyped });
      } else if (ownDraft) {
        if (S.writeFormDraft) S.writeFormDraft('dm', null, openedBase);
        else S.LS.set('tmr.dmDraft', null);
      }
      ownDraft = has;
    };
    var changed = function () { C.dirtyForm = true; saveDmDraft(); };

    var storageOptionsHtml = function (crop, val) {
      var list = T.dmStoragesForCrop(crop);
      if (!list.length) return '<option value="bunker">—</option>';
      return list.map(function (pair) {
        return '<option value="' + esc(pair[0]) + '"' + (pair[0] === val ? ' selected' : '') + '>' + esc(pair[1]) + '</option>';
      }).join('');
    };

    var repRowHtml = function (rep, idx, total) {
      return '<div class="dm-rep" data-rep="' + idx + '">' +
        '<div class="sample-head"><span class="pt">Повторность ' + (idx + 1) + '</span><span class="spacer"></span><span class="dm-rep-pct"></span>' +
        (total > 1 ? '<button class="x" type="button" data-rdel="' + idx + '" aria-label="Убрать повторность">×</button>' : '') + '</div>' +
        '<div class="dm-rep-grid">' +
        '<label class="field"><span>Тара, г</span><input type="text" inputmode="decimal" data-num="" data-rf="tare" value="' + show(rep.tare) + '" placeholder="0"></label>' +
        '<label class="field"><span>Сырая, г</span><input type="text" inputmode="decimal" data-num="" data-rf="wet" value="' + show(rep.wet) + '" placeholder="100"></label>' +
        '<label class="field"><span>Сухая, г</span><input type="text" inputmode="decimal" data-num="" data-rf="dry" value="' + show(rep.dry) + '" placeholder="34,5"></label>' +
        '</div></div>';
    };

    var summaryDate = recs.length ? recs[0].data.date : today;
    var dayItems = recs.filter(function (r) { return r.data.date === summaryDate; }).map(function (r) {
      return { data: r.data, calc: T.dmCalc(r.data, st, S.findFeed(r.data.feed)) };
    }).filter(function (x) { return x.calc.valid; });

    vEl.innerHTML = '<div class="fade-in"><div class="page-head"><div><h1>СВ кормов</h1><p>Кукурузный силос, сенаж и готовый TMR: расчёт по сушке или готовый %, ' +
      (pilot ? 'сравнение с СВ в рационе.' : 'контроль СВ для Kepler.') + ' Нормы — Penn State Extension.</p></div>' +
      ((dayItems.length || recs.length) ? '<div class="actions no-print">' +
        (recs.length ? '<button class="btn btn-sm only-phone" type="button" id="dm-jump">К записям ↓</button>' : '') +
        (dayItems.length ? '<button class="btn" type="button" id="dm-copy">Сводка за ' + esc(T.ruDate(summaryDate)) + '</button>' +
          (S.state.info.telegram ? '<button class="btn btn-corn" type="button" id="dm-tg">В чат фермы</button>' : '<button class="btn" type="button" id="dm-share">В Telegram</button>') : '') + '</div>' : '') +
      '</div>' +
      C.goneBanner('dm') +
      (S.formDraftArchives && S.formDraftArchives('dm').length ? '<p class="small"><a href="#/settings/data">Отложенные черновики замеров СВ (' + S.formDraftArchives('dm').length + ')</a></p>' : '') +
      (draft ? U.draftBanner('dm-draft', (cur.feed || 'замер СВ, корм не выбран') + ' за ' + T.ruDate(cur.date)) : '') +
      '<div class="grid cols"><div><div class="card"><h2>' + (dmEdit ? 'Правка замера' : 'Новый замер СВ') + '</h2><div class="fields">' +
      '<label class="field"><span>Дата</span><input type="date" id="dm-date" value="' + esc(cur.date) + '"></label>' +
      '<label class="field"><span>Вид корма</span><select id="dm-crop">' + T.DM_CROPS.map(function (c) { return '<option' + (c === cur.crop ? ' selected' : '') + '>' + esc(c) + '</option>'; }).join('') + '</select></label>' +
      '<label class="field" id="dm-feed-wrap"' + (cur.crop === 'Готовый TMR' ? ' hidden' : '') + '><span>Корм / траншея</span><select id="dm-feed">' + C.feedSelectHtml(forageFeedsSeen, isTmrFeed(cur.feed) ? '' : cur.feed, '— выберите корм —', 'новый корм / траншея', st) + '</select></label>' +
      '<label class="field" id="dm-storage-wrap"' + ((cur.crop === 'Готовый TMR' || cur.crop === 'Дроблёная солома') ? ' hidden' : '') + '><span>Хранение (Penn State)</span><select id="dm-storage">' + storageOptionsHtml(cur.crop, cur.storage) + '</select></label>' +
      '<label class="field" id="dm-group-wrap"' + (cur.crop !== 'Готовый TMR' ? ' hidden' : '') + '><span>Группа коров</span><select id="dm-group">' + options(st.groups, cur.group, '— группа —', 'новая группа') + '</select></label>' +
      '<div class="field wide"><span>Способ замера</span><div class="seg" id="dm-mode">' +
      '<button type="button" data-mode="dry"' + (cur.method === 'dry' ? ' class="is-on" aria-pressed="true"' : ' aria-pressed="false"') + '>Сушка (весы)</button>' +
      '<button type="button" data-mode="direct"' + (cur.method === 'direct' ? ' class="is-on" aria-pressed="true"' : ' aria-pressed="false"') + '>Готовый % (БИК / лаб)</button></div></div>' +
      '</div>' +
      '<div id="dm-dry-box" style="margin-top:12px"' + (cur.method !== 'dry' ? ' hidden' : '') + '>' +
      '<div id="dm-reps">' + cur.reps.map(function (rep, idx) { return repRowHtml(rep, idx, cur.reps.length); }).join('') + '</div>' +
      '<div class="actions"><button class="btn btn-sm btn-ghost" type="button" id="dm-add-rep">＋ 2-я повторность</button></div>' +
      '<p class="small muted" style="margin:6px 0 0">Если весы обнулены с тарой — оставьте «Тара» пустой (0). Если сушили с лотком — впишите массу пустого лотка и массы брутто.</p></div>' +
      '<div id="dm-direct-box" class="fields" style="margin-top:12px"' + (cur.method !== 'direct' ? ' hidden' : '') + '>' +
      '<label class="field"><span>Сухое вещество, %</span><input type="text" inputmode="decimal" data-num="" id="dm-direct" value="' + show(cur.dm) + '" placeholder="34,5"></label></div>' +
      '<div class="fields" style="margin-top:12px">' +
      '<label class="field wide"><span>СВ в рационе (Kepler), %</span><input type="text" inputmode="decimal" data-num="" id="dm-ration" value="' + show(cur.rationDm) + '" placeholder="текущий % в Kepler"></label></div>' +
      '<div class="field" style="margin-top:10px"><span>Условия / пометки</span><div class="marks">' + T.DM_TAGS.map(function (t) {
        var hideTag = (cur.crop === 'Готовый TMR' && (t[0] === 'layer' || t[0] === 'heating' || t[0] === 'newPit')) ||
          (cur.crop === 'Дроблёная солома' && (t[0] === 'layer' || t[0] === 'newPit'));
        return '<label class="mark' + (cur.tags[t[0]] ? ' is-on' : '') + '"' + (hideTag ? ' hidden' : '') + '><input type="checkbox" data-dmtag="' + t[0] + '"' + (cur.tags[t[0]] ? ' checked' : '') + '>' + esc(t[1]) + '</label>';
      }).join('') + '</div></div>' +
      '<label class="field" style="margin-top:10px"><span>Комментарий</span><input type="text" id="dm-comment" value="' + esc(cur.comment || '') + '"></label>' +
      '<div class="actions" style="margin-top:14px"><button class="btn btn-primary" type="button" id="dm-save">Сохранить</button>' +
      '<button class="btn btn-corn" type="button" id="dm-save-apply">Сохранить: в Kepler уже внёс</button>' +
      (dmEdit ? '<button class="btn" type="button" id="dm-cancel">Отмена</button><button class="btn btn-danger" type="button" id="dm-del">Удалить</button>' : '') + '</div></div></div>' +
      '<aside><div class="card live"><h2>Получается</h2><div id="dm-live"></div></div></aside></div>' +
      '<div id="dm-board"></div><div id="dm-chart-card"></div><div class="card" id="dm-list-card"></div></div>';

    var keepReps = function () {
      return U.keepBadNums($('#dm-reps'), function (el) { return [cur.reps[+el.closest('.dm-rep').dataset.rep], el.dataset.rf]; });
    };
    var paintAddRep = function () {
      var addBtn = $('#dm-add-rep');
      if (!addBtn) return;
      addBtn.hidden = cur.reps.length >= 4;
      addBtn.textContent = '＋ ' + (cur.reps.length + 1) + '-я повторность';
    };
    var redrawReps = function (keep) {
      var box = $('#dm-reps');
      if (!box) return;
      box.innerHTML = cur.reps.map(function (rep, idx) { return repRowHtml(rep, idx, cur.reps.length); }).join('');
      keep();
      paintAddRep();
      live();
    };

    var syncCropControls = function (cropChanged) {
      var isTmr = cur.crop === 'Готовый TMR';
      var isStraw = cur.crop === 'Дроблёная солома';
      var noStorage = isTmr || isStraw;
      $('#dm-feed-wrap').hidden = isTmr;
      $('#dm-storage-wrap').hidden = noStorage;
      $('#dm-group-wrap').hidden = !isTmr;
      $$('[data-dmtag]', vEl).forEach(function (inp) {
        var k = inp.dataset.dmtag;
        var hide = (isTmr && (k === 'layer' || k === 'heating' || k === 'newPit')) ||
          (isStraw && (k === 'layer' || k === 'newPit'));
        var lbl = inp.closest('.mark');
        if (lbl) lbl.hidden = hide;
        if (hide && cur.tags[k]) {
          cur.tags[k] = false;
          inp.checked = false;
          if (lbl) lbl.classList.remove('is-on');
        }
      });
      if (isTmr) {
        cur.storage = '';
        if (!cur.group) {
          cur.group = (S.state.lastGroup && st.groups.indexOf(S.state.lastGroup) >= 0) ? S.state.lastGroup : (st.groups[0] || '');
        }
        if ($('#dm-group')) $('#dm-group').value = cur.group;
        cur.feed = cur.group ? ('TMR · ' + cur.group) : '';
        if (cropChanged && cur.feed) {
          var tmrCfg = S.findFeed(cur.feed);
          if (tmrCfg && T.isNum(tmrCfg.rationDm)) {
            cur.rationDm = tmrCfg.rationDm;
            U.setNum($('#dm-ration'), cur.rationDm);
          }
        }
      } else {
        if (cropChanged) {
          cur.group = '';
          cur.feed = ($('#dm-feed') && $('#dm-feed').value) || '';
        }
        if (isStraw) {
          cur.storage = '';
        } else {
          var stList = T.dmStoragesForCrop(cur.crop);
          if (stList.length && !stList.some(function (x) { return x[0] === cur.storage; })) {
            cur.storage = stList[0][0];
          }
        }
        $('#dm-storage').innerHTML = storageOptionsHtml(cur.crop, cur.storage);
      }
    };

    var orig = dmEdit ? S.state.recs[dmEdit].data : null;   // замер до правки
    // Что запишет «Сохранить»: держится ли отметка «внесено в Kepler» и от какого процента считать корректировку.
    var keplerMark = function (c, cfg) {
      if (!orig || !orig.applied || !c.valid) return { applied: Boolean(cur.applied), rationDm: cur.rationDm };
      var was = T.dmCalc(orig, st, cfg);
      return T.dmEditMark({ dm: was.valid ? was.dm : orig.dm, rationDm: orig.rationDm }, c.dm, cfg ? cfg.rationDm : null, cur.rationDm);
    };

    var live = function () {
      var cfg = S.findFeed(cur.feed);
      var c = T.dmCalc(cur, st, cfg);
      var mark = keplerMark(c, cfg), shown = cur, unmarked = Boolean(orig && orig.applied && c.valid && !mark.applied);
      if (unmarked) {
        shown = Object.assign({}, cur, { applied: false, rationDm: mark.rationDm });
        c = T.dmCalc(shown, st, cfg);
      }
      if (cur.method === 'dry') {
        $$('.dm-rep', vEl).forEach(function (el) {
          var rc = T.dmRepCalc(cur.reps[+el.dataset.rep]);
          var pEl = $('.dm-rep-pct', el);
          if (pEl) {
            pEl.textContent = rc && rc.valid ? T.fix(rc.dm, 1) + '\u00A0%' : (rc && rc.error ? '!' : '');
            pEl.className = 'dm-rep-pct' + (rc && !rc.valid ? ' t-bad' : '');
          }
        });
      }
      var el = $('#dm-live');
      if (!c.valid) {
        var hasInput = cur.method === 'direct' ? T.isNum(cur.dm) : cur.reps.some(function (x) { return T.isNum(x.wet) || T.isNum(x.dry); });
        el.innerHTML = '<p class="' + (hasInput && c.check ? 't-bad' : 'muted') + '" style="margin:0">' +
          esc(hasInput && c.check ? c.check : ('Выберите ' + (cur.crop === 'Готовый TMR' ? 'группу коров' : 'корм') + ' и введите массы сушки (или готовый % СВ) — здесь появится расчёт СВ и проверка отклонения от рациона.')) + '</p>';
        return;
      }
      var h = '<div class="dm-big"><b>' + T.fix(c.dm, 1) + '\u00A0%</b><small>влажность ' + T.fix(c.moisture, 1) + '\u00A0%</small></div>';
      h += '<div class="live-row"><span>Статус для Kepler</span>' + C.dmOpTag(c, shown) + '</div>';
      if (T.isNum(c.rationDm)) {
        h += '<div class="live-row"><span>СВ в рационе (Kepler)</span><b>' + T.fix(c.rationDm, 1) + '\u00A0%</b></div>' +
          '<div class="live-row"><span>Отклонение</span><b class="t-' + (c.needsAdj ? 'bad' : 'good') + '">' + T.signed(c.delta, 1) + '\u00A0п.п.</b></div>';
        if (c.needsAdj && !shown.applied) {
          h += '<p class="small t-bad" style="margin:6px 0 0">Отклонение больше ±' + T.fmt(st.dm.adjThr, 1) + '\u00A0п.п. ' +
            (pilot ? 'Сохраните замер для сверки. Если вы уже внесли значение в Kepler отдельно, это можно отметить при сохранении.' :
              'Внесите ' + T.fix(c.dm, 1) + '\u00A0% в Kepler и нажмите «Сохранить: в Kepler уже внёс».') + '</p>';
        }
      }
      if (unmarked) {
        h += '<p class="small t-warn" style="margin:6px 0 0">Отметка «внесено в Kepler» снимется: новый процент туда ещё не внесён.</p>';
      }
      if (c.repWarn) {
        h += '<div class="warn-inline" style="margin-top:8px">Разброс между повторностями ' + T.fix(c.spread, 1) + '\u00A0п.п. (выше ' + T.fmt(st.dm.repDiffMax, 1) + '\u00A0п.п.) — проверьте отбор со среза.</div>';
      }
      if (cur.feed) {
        var histPts = recs.filter(function (r) {
          return r.id !== dmEdit && r.data && r.data.feed === cur.feed;
        }).map(function (r) {
          return { date: r.data.date || '', calc: T.dmCalc(r.data, st, cfg) };
        }).filter(function (x) {
          return x.calc.valid && x.date;
        }).slice(0, 5).reverse();
        if (histPts.length) {
          var lastPrev = histPts[histPts.length - 1];
          var jump = c.dm - lastPrev.calc.dm;
          if (Math.abs(jump) >= 5.0) {
            h += '<div class="warn-inline" style="margin-top:8px">Резкий скачок СВ на <b>' + T.signed(jump, 1) + '\u00A0п.п.</b> к предыдущему замеру (' +
              T.fix(lastPrev.calc.dm, 1) + '\u00A0% от ' + esc(shortDate(lastPrev.date)) + ') — проверьте массу тары и сушку на опечатку.</div>';
          }
          var allPts = histPts.map(function (x) { return { d: shortDate(x.date), v: x.calc.dm, cur: false }; });
          allPts.push({ d: 'сейчас', v: c.dm, cur: true });
          var vals = allPts.map(function (p) { return p.v; });
          var lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
          var span = Math.max(4, hi - lo);
          var yMin = lo - span * 0.15, yMax = hi + span * 0.15;
          var sw = 240, sh = 56, px = 14, py = 8;
          var coords = allPts.map(function (p, i) {
            var x = allPts.length > 1 ? (px + i / (allPts.length - 1) * (sw - 2 * px)) : sw / 2;
            var y = py + (yMax - p.v) / Math.max(0.1, yMax - yMin) * (sh - 2 * py);
            return { x: x.toFixed(1), y: y.toFixed(1), cur: p.cur, v: p.v, d: p.d };
          });
          var poly = coords.map(function (pt) { return pt.x + ',' + pt.y; }).join(' ');
          h += '<div class="dm-spark-box"><div class="small muted"><b>Последние замеры ямы (' + esc(cur.feed) + ')</b></div>' +
            '<svg class="dm-spark-svg" viewBox="0 0 ' + sw + ' ' + sh + '" aria-hidden="true">' +
            '<polyline fill="none" stroke="var(--green-2)" stroke-width="2" points="' + poly + '"/>' +
            coords.map(function (pt) {
              return '<circle cx="' + pt.x + '" cy="' + pt.y + '" r="' + (pt.cur ? '4.5' : '3') + '" fill="' + (pt.cur ? 'var(--corn)' : 'var(--green)') + '"/>';
            }).join('') + '</svg>' +
            '<div class="dm-spark-row">' + allPts.map(function (p) {
              return '<span class="' + (p.cur ? 'is-cur' : '') + '">' + esc(p.d) + ': <b>' + T.fix(p.v, 1) + '%</b></span>';
            }).join('') + '</div></div>';
        }
      }
      if (c.norm && (T.isNum(c.norm.lo) || T.isNum(c.norm.hi))) {
        var normRng = (T.isNum(c.norm.lo) ? T.fmt(c.norm.lo, 0) : '…') + '–' + (T.isNum(c.norm.hi) ? T.fmt(c.norm.hi, 0) : '…') + '\u00A0%';
        h += '<div class="live-row" style="margin-top:4px"><span>Ориентир (' + esc(normRng) + ')</span>' + tag(c.normStatus) + '</div>';
        if (c.riskHint) h += '<p class="small t-warn" style="margin:8px 0 0">' + esc(c.riskHint) + '</p>';
        if (c.norm.source) h += '<p class="small muted" style="margin:6px 0 0">Источник: ' + esc(c.norm.source) + '.</p>';
      }
      el.innerHTML = h;
    };

    var renderBoardAndChart = function () {
      var bEl = $('#dm-board'), chEl = $('#dm-chart-card');
      if (board.length) {
        var keplerCnt = board.filter(function (x) { return x.needsAdj; }).length;
        var staleCnt = board.filter(function (x) { return x.stale; }).length;
        var tmrCnt = board.filter(function (x) { return x.crop === 'Готовый TMR'; }).length;
        var visibleBoard = board.filter(function (it) {
          if (dmBoardFilter === 'kepler') return it.needsAdj;
          if (dmBoardFilter === 'stale') return it.stale;
          if (dmBoardFilter === 'tmr') return it.crop === 'Готовый TMR';
          return true;
        });
        if (dmBoardFilter !== 'all' && !visibleBoard.length) {
          dmBoardFilter = 'all';
          visibleBoard = board;
        }
        var fltPills = '';
        if (board.length > 4 && (keplerCnt || staleCnt || tmrCnt)) {
          var pillDefs = [['all', 'Все (' + board.length + ')', board.length]];
          if (keplerCnt) pillDefs.push(['kepler', 'Обновить в Kepler (' + keplerCnt + ')', keplerCnt]);
          if (staleCnt) pillDefs.push(['stale', 'Пора замерить (' + staleCnt + ')', staleCnt]);
          if (tmrCnt && tmrCnt < board.length) pillDefs.push(['tmr', 'TMR (' + tmrCnt + ')', tmrCnt]);
          if (pillDefs.length > 1) {
            fltPills = '<div class="filter-pills">' + pillDefs.map(function (pd) {
              return '<button type="button" class="link-pill' + (dmBoardFilter === pd[0] ? ' is-on' : '') + '" data-dmflt="' + pd[0] + '">' + pd[1] + '</button>';
            }).join('') + '</div>';
          }
        }
        bEl.innerHTML = '<h2 style="margin:6px 0 10px">Корма и группы <small class="muted" style="font:400 13px var(--body)">нажмите — отфильтрует график и таблицу</small></h2>' +
          fltPills + '<div class="dm-cards">' +
          visibleBoard.map(function (it) {
            var level = it.needsAdj ? 'bad' : (it.stale ? 'warn' : (it.last ? 'good' : ''));
            var on = C.filters.dm === it.name ? ' is-on' : '';
            var stTxt = it.crop === 'Готовый TMR' ? 'TMR' : (it.crop + (it.storage ? ' · ' + (T.DM_STORAGE_LABEL[it.storage] || it.storage) : '') + (it.harvestYear ? ' · закл. ' + it.harvestYear + '\u00A0г.' : ''));
            var ago = it.daysAgo === null ? 'ещё не замеряли' : (it.daysAgo === 0 ? 'сегодня' : it.daysAgo === 1 ? 'вчера' : it.daysAgo + '\u00A0дн. назад');
            var rightTag = it.last ? C.dmOpTag(it.last.calc, it.last.data) : '<span class="tag">нет замеров</span>';
            var sift = it.crop !== 'Готовый TMR' ? S.latestFeedSift(it.name, it.crop) : null;
            var siftKind = it.crop !== 'Готовый TMR' ? (sift ? sift.kind : T.kindForCrop(it.crop)) : null;
            var siftLine = '';
            if (it.crop !== 'Готовый TMR' && (sift || siftKind)) {
              siftLine = '<div class="dm-card-links">';
              if (sift) {
                siftLine += '<a class="link-pill" href="#/s/' + esc(encodeURIComponent(sift.id)) + '">Просев ' + shortDate(sift.date) + ': ' + esc(sift.calc.struct) + ' · &gt;4\u00A0мм ' + T.fix(sift.calc.pef, 0) + '\u00A0%</a>';
              }
              if (siftKind) {
                siftLine += '<a class="link-pill" href="#/new/' + encodeURIComponent(siftKind) + '/' + encodeURIComponent(it.name) + '">＋ Просеять' + (sift ? '' : ' яму') + '</a>';
              }
              siftLine += '</div>';
            }
            return '<div class="dm-card ' + level + on + '" data-dmcard="' + esc(it.name) + '">' +
              '<div class="dm-card-head"><button type="button" class="card-btn" aria-pressed="' + Boolean(on) + '">' + esc(it.name) + '</button><span class="dm-card-val">' + (it.last ? T.fix(it.last.calc.dm, 1) + '\u00A0%' : '—') + '</span></div>' +
              '<div class="dm-card-meta">' + esc(stTxt) + '</div>' +
              '<div class="dm-card-meta">' + esc(ago) + (it.stale && it.last ? ' — пора замерить' : '') + (T.isNum(it.rationDm) ? ' · в рационе ' + T.fix(it.rationDm, 1) + '\u00A0%' : '') + '</div>' +
              '<div class="item-tags" style="margin-top:4px">' + rightTag + (it.last && it.last.calc.normStatus !== '—' ? tag(it.last.calc.normStatus) : '') + '</div>' +
              siftLine + '</div>';
          }).join('') + '</div>';
        $$('[data-dmflt]', bEl).forEach(function (fb) {
          fb.onclick = function () {
            dmBoardFilter = fb.dataset.dmflt;
            renderBoardAndChart();
          };
        });
        $$('[data-dmcard]', bEl).forEach(function (card) {
          var toggle = function () {
            C.filters.dm = C.filters.dm === card.dataset.dmcard ? '' : card.dataset.dmcard;
            dmLimit = 10;
            renderBoardAndChart();
            renderList();
          };
          card.onclick = function (e) { if (e.target && e.target.closest && e.target.closest('a,button:not(.card-btn)')) return; toggle(); };
        });
      } else {
        bEl.innerHTML = '';
      }

      var chartFeed = C.filters.dm || (board.filter(function (x) { return x.last; })[0] ? board.filter(function (x) { return x.last; })[0].name : '');
      var seriesRecs = chartFeed ? recs.filter(function (r) { return r.data.feed === chartFeed; }).map(function (r) {
        return { data: r.data, calc: T.dmCalc(r.data, st, S.findFeed(chartFeed)) };
      }).filter(function (x) { return x.calc.valid; }).reverse().slice(-30) : [];
      if (seriesRecs.length >= 2) {
        var cfg = S.findFeed(chartFeed);
        var lastC = seriesRecs[seriesRecs.length - 1].calc;
        var norm = T.dmNormFor(lastC.crop, lastC.storage, cfg, lastC.group, st);
        var ratVal = cfg && T.isNum(cfg.rationDm) ? cfg.rationDm : lastC.rationDm;
        var bands = (T.isNum(norm.lo) && T.isNum(norm.hi)) ? [{ from: norm.lo, to: norm.hi }] : [];
        var lines = T.isNum(ratVal) ? [{ name: 'в рационе ' + T.fmt(ratVal, 1) + ' %', val: ratVal, color: Ch.C.corn }] : [];
        chEl.innerHTML = '<div class="card">' + Ch.line({
          title: 'Динамика СВ: ' + chartFeed + ', %',
          unit: '%',
          labels: seriesRecs.map(function (x) { return shortDate(x.data.date); }),
          bands: bands,
          lines: lines,
          series: [{ name: 'СВ факт', color: Ch.C.green, vals: seriesRecs.map(function (x) { return x.calc.dm; }) }]
        }) + '</div>';
        U.bindChartTips(chEl);
      } else {
        chEl.innerHTML = '';
      }
    };

    var renderList = function () {
      var listCard = $('#dm-list-card');
      if (!listCard) return;
      var filtered = C.filters.dm ? recs.filter(function (r) { return r.data.feed === C.filters.dm; }) : recs;
      var shown = filtered.slice(0, dmLimit);
      listCard.innerHTML = '<div class="card-head"><h2>История замеров СВ <small>показано ' + shown.length + ' из ' + filtered.length + '</small></h2>' +
        '<div class="actions"><select id="dm-ffeed" aria-label="Фильтр по корму">' + options(allFilterFeeds, C.filters.dm, 'все корма') + '</select>' +
        '<a class="link-pill" style="text-decoration:none" href="#/history/dm">Весь журнал →</a></div></div>' +
        (shown.length ? '<div class="tbl-wrap"><table><thead>' + C.dmTableHeadHtml(st, true) + '</thead><tbody>' +
          shown.map(function (r) { return C.dmTableRowHtml(r, st, 'data-edit', r.id, true); }).join('') +
          '</tbody></table></div>' +
          (filtered.length > shown.length ? '<button class="btn btn-block" type="button" id="dm-more" style="margin-top:10px">Показать ещё (+30, осталось ' + (filtered.length - shown.length) + ')</button>' : '')
          : '<div class="empty"><b>Замеров СВ пока нет</b>Добавьте траншею силоса или сенажа и внесите первый замер. Приложение посчитает СВ ' +
            (pilot ? 'и сравнит с заданным СВ в рационе.' : 'и подскажет, когда обновить его в Kepler.') + '</div>');
      $('#dm-ffeed').onchange = function (e) { C.filters.dm = e.target.value; dmLimit = 10; renderBoardAndChart(); renderList(); };
      if ($('#dm-more')) $('#dm-more').onclick = function () { dmLimit += 30; renderList(); };
      $$('[data-edit]', listCard).forEach(function (b) {
        b.onclick = function () {
          if (C.dirtyForm && !confirm('Есть несохранённые изменения. Перейти к другой записи без сохранения?')) return;
          dmEdit = b.dataset.edit;
          C.forgetGone();
          viewDm();
          root.scrollTo(0, 0);
        };
      });
    };

    var submitDm = function (applyToRation) {
      if (!checkBase()) {
        var archivedOk = S.archiveFormDraft ? S.archiveFormDraft('dm', {
          editId: dmEdit || '',
          openedRev: openedRev,
          applyToRation: Boolean(applyToRation),
          cur: JSON.parse(JSON.stringify(cur)),
          ration: rationTyped,
          _archiveKey: dmArchiveKey
        }, openedBase) : false;
        if (archivedOk) {
          C.dirtyForm = false;
          S.toast('База данных изменилась или была восстановлена. Замер СВ не отправлен в новую базу и отложен в «Настройки» → «Архив для сверки».');
        } else {
          C.dirtyForm = true;
          S.toast('База изменилась, замер СВ не отправлен. Не удалось сохранить черновик в память браузера — скопируйте данные с экрана.');
        }
        return;
      }
      if (U.stopOnBadNum(vEl)) return;
      if (cur.crop === 'Готовый TMR') {
        if (!cur.group) { S.toast('Выберите группу коров для TMR'); return; }
        cur.feed = 'TMR · ' + cur.group;
        cur.storage = '';
      }
      var cfg = S.findFeed(cur.feed);
      var c = T.dmCalc(cur, st, cfg);
      if (!c.valid) { S.toast(c.check); return; }
      // «В Kepler уже внёс» отмечает новый процент как раньше, снимать тогда нечего.
      var mark = applyToRation ? { applied: true, rationDm: cur.rationDm } : keplerMark(c, cfg);
      var unmarked = Boolean(orig && orig.applied && !mark.applied);
      var recData = {
        date: cur.date,
        feed: cur.feed,
        crop: cur.crop,
        storage: (cur.crop === 'Готовый TMR' || cur.crop === 'Дроблёная солома') ? '' : cur.storage,
        group: cur.crop === 'Готовый TMR' ? (cur.group || '') : '',
        method: cur.method,
        dm: Math.round(c.dm * 100) / 100,
        rationDm: T.isNum(mark.rationDm) ? mark.rationDm : null,
        batchKg: (dmEdit && T.isNum(cur.batchKg)) ? cur.batchKg : null,
        applied: mark.applied,
        tags: cur.tags || {},
        comment: cur.comment || ''
      };
      if (cur.method === 'dry') {
        recData.reps = cur.reps.filter(function (rep) { return T.isNum(rep.wet) && T.isNum(rep.dry); }).map(function (rep) {
          var rowRep = { tare: T.isNum(rep.tare) ? rep.tare : 0, wet: rep.wet, dry: rep.dry };
          if (rep.id) rowRep.id = rep.id;
          return rowRep;
        });
        var t0 = recData.reps[0] ? recData.reps[0].tare : null;
        S.state.lastTare = t0 && t0 > 0 ? t0 : null;
        S.LS.set('tmr.lastTare', S.state.lastTare);
      }
      var id = dmEdit || uid();
      if (!dmEdit && cur.date) C.setWorkDate('dm', cur.date);
      S.save({ id: id, kind: 'dm', data: recData, rev: openedRev });
      if (!dmEdit) {
        if (S.writeFormDraft) S.writeFormDraft('dm', null, openedBase);
        else S.LS.set('tmr.dmDraft', null);
      }
      if (cur.crop !== 'Готовый TMR') {
        S.state.lastFeed = cur.feed;
        S.LS.set('tmr.lastFeed', cur.feed);
      }
      if (applyToRation) {
        S.updateFeedRationDm(cur.feed, c.dm, cur.crop, recData.storage, recData.group, null, c.rationDm);
      } else if (!S.findFeed(cur.feed)) {
        S.upsertFeed({ name: cur.feed, crop: cur.crop, storage: recData.storage, rationDm: recData.rationDm, group: recData.group });
      }
      dmEdit = null;
      C.dirtyForm = false;
      C.forgetGone();
      S.toast(applyToRation ? 'Замер сохранён. Отмечено: в Kepler внесено ' + T.fix(c.dm, 1) + ' %'
        : (unmarked ? 'Замер сохранён. Отметка «внесено в Kepler» снята.' +
          (pilot ? '' : ' Внесите в Kepler ' + T.fix(Math.round(c.dm * 10) / 10, 1) + ' %.') : 'Замер СВ сохранён'));
      viewDm();
    };

    $('#dm-date').onchange = function (e) { cur.date = e.target.value; if (!dmEdit && cur.date) C.setWorkDate('dm', cur.date); C.forgetGone(); changed(); live(); };
    $('#dm-feed').onchange = function () {
      var sel = $('#dm-feed');
      if (sel.value === '__add') {
        if (!checkBase()) { sel.value = cur.feed || ''; S.toast('База изменилась — обновите экран перед добавлением корма.'); return; }
        var name = (prompt('Название корма / траншеи (например: Траншея 2 — кук. силос):') || '').trim();
        if (name) {
          var yrStr = cur.crop !== 'Готовый TMR' ? (prompt('Год закладки (урожая, необязательно):', String(new Date().getFullYear())) || '').trim() : '';
          var yrNum = T.parseNumInput(yrStr);
          if (yrNum === undefined) S.toast('Год закладки не распознан и не записан');
          var yrVal = (yrNum !== null && yrNum >= 2000 && yrNum <= 2100) ? Math.round(yrNum) : null;
          S.upsertFeed({ name: name, crop: cur.crop, storage: cur.storage, rationDm: cur.rationDm, harvestYear: yrVal, group: cur.group });
          st = S.settings();
          var exists = Array.prototype.some.call(sel.options, function (o) { return o.value !== '__add' && o.value === name; });
          if (!exists) {
            var o = document.createElement('option');
            o.value = name;
            o.textContent = C.feedLabel(name, st);
            sel.insertBefore(o, sel.lastElementChild);
          }
          sel.value = name;
        } else {
          sel.value = cur.feed || '';
          return;
        }
      }
      cur.feed = sel.value;
      S.state.lastFeed = cur.feed;
      S.LS.set('tmr.lastFeed', cur.feed);
      var cfg = S.findFeed(cur.feed);
      if (cfg) {
        cur.crop = cfg.crop;
        cur.storage = cfg.storage;
        cur.group = cfg.group || '';
        $('#dm-crop').value = cur.crop;
        syncCropControls(false);
        if ($('#dm-group')) $('#dm-group').value = cur.group;
        if (T.isNum(cfg.rationDm)) {
          cur.rationDm = cfg.rationDm;
          U.setNum($('#dm-ration'), cur.rationDm);
        }
      }
      changed();
      live();
    };
    $('#dm-crop').onchange = function (e) { cur.crop = e.target.value; syncCropControls(true); changed(); live(); };
    $('#dm-storage').onchange = function (e) { cur.storage = e.target.value; changed(); live(); };
    bindSelect($('#dm-group'), 'groups', function (v) {
      cur.group = v;
      S.state.lastGroup = v;
      S.LS.set('tmr.lastGroup', v);
      if (cur.crop === 'Готовый TMR') {
        cur.feed = v ? ('TMR · ' + v) : '';
        var cfg = cur.feed ? S.findFeed(cur.feed) : null;
        if (cfg && T.isNum(cfg.rationDm)) {
          cur.rationDm = cfg.rationDm;
          U.setNum($('#dm-ration'), cur.rationDm);
        }
      }
      changed();
      live();
    });
    $$('#dm-mode button').forEach(function (b) {
      b.onclick = function () {
        cur.method = b.dataset.mode;
        $$('#dm-mode button').forEach(function (x) {
          var on = x === b;
          x.classList.toggle('is-on', on);
          x.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        $('#dm-dry-box').hidden = cur.method !== 'dry';
        $('#dm-direct-box').hidden = cur.method !== 'direct';
        if (ownDraft) saveDmDraft();
        live();
      };
    });
    $('#dm-reps').oninput = function (e) {
      var inp = e.target, box = inp.closest && inp.closest('.dm-rep');
      if (!box || !inp.dataset.rf) return;
      var rep = cur.reps[+box.dataset.rep];
      rep[inp.dataset.rf] = U.fieldNum(inp, rep[inp.dataset.rf]);
      changed();
      live();
    };
    $('#dm-reps').onclick = function (e) {
      var btn = e.target.closest && e.target.closest('[data-rdel]');
      if (!btn || cur.reps.length <= 1) return;
      var keep = keepReps();
      cur.reps.splice(+btn.dataset.rdel, 1);
      changed();
      redrawReps(keep);
    };
    $('#dm-add-rep').onclick = function () {
      if (cur.reps.length >= 4) return;
      var prevTare = cur.reps[cur.reps.length - 1] ? cur.reps[cur.reps.length - 1].tare : null;
      var keep = keepReps();
      cur.reps.push({ tare: prevTare, wet: null, dry: null });
      changed();
      redrawReps(keep);
    };
    $('#dm-direct').oninput = function (e) { cur.dm = U.fieldNum(e.target, cur.dm); changed(); live(); };
    $('#dm-ration').oninput = function (e) { cur.rationDm = U.fieldNum(e.target, cur.rationDm); rationTyped = true; changed(); live(); };
    $('#dm-comment').oninput = function (e) { cur.comment = e.target.value; changed(); };
    $$('[data-dmtag]', vEl).forEach(function (cb) {
      cb.onchange = function () { cur.tags[cb.dataset.dmtag] = cb.checked; cb.parentNode.classList.toggle('is-on', cb.checked); changed(); live(); };
    });
    $('#dm-save').onclick = function () { submitDm(false); };
    $('#dm-save-apply').onclick = function () { submitDm(true); };
    if ($('#dm-cancel')) $('#dm-cancel').onclick = function () { dmEdit = null; C.dirtyForm = false; viewDm(); };
    if ($('#dm-del')) $('#dm-del').onclick = function () {
      if (!checkBase()) { S.toast('База изменилась — удаление из старой формы отменено.'); return; }
      if (!C.removeRec(dmEdit, 'dm')) return;
      dmEdit = null; C.dirtyForm = false; viewDm(); root.scrollTo(0, 0);
    };
    C.bindGone(viewDm);

    if (dayItems.length) {
      var sumTxt = T.dmSummaryText(summaryDate, dayItems, st);
      var copySum = function () {
        U.copyText(sumTxt).then(function (ok) { S.toast(ok ? 'Сводка скопирована' : 'Не удалось скопировать'); });
      };
      if ($('#dm-copy')) $('#dm-copy').onclick = copySum;
      if ($('#dm-share')) $('#dm-share').onclick = function () {
        if (navigator.share) { navigator.share({ text: sumTxt }).catch(function () {}); return; }
        copySum();
        location.href = 'tg://msg?text=' + encodeURIComponent(sumTxt);
      };
      if ($('#dm-tg')) $('#dm-tg').onclick = function () {
        var b = $('#dm-tg'); b.disabled = true; b.textContent = 'Отправляю…';
        S.api('/api/telegram', { text: sumTxt })
          .then(function () { S.toast('Сводка СВ отправлена в чат фермы'); })
          .catch(function (e) { S.toast('Не отправилось: ' + e.message); })
          .then(function () { b.disabled = false; b.textContent = 'В чат фермы'; });
      };
    }

    if ($('#dm-jump')) $('#dm-jump').onclick = function () { var c = $('#dm-board'); if (c && c.innerHTML) c.scrollIntoView({ behavior: 'smooth' }); else if ($('#dm-list-card')) $('#dm-list-card').scrollIntoView({ behavior: 'smooth' }); };
    if ($('#dm-draft-del')) $('#dm-draft-del').onclick = function () {
      if (!confirm('Удалить черновик замера СВ?')) return;
      if (S.writeFormDraft) S.writeFormDraft('dm', null, openedBase);
      else S.LS.set('tmr.dmDraft', null);
      C.dirtyForm = false;
      viewDm();
    };
    paintAddRep();
    renderBoardAndChart();
    renderList();
    live();
  }

  V.setDmPreset = setDmPreset;
  V.viewDm = viewDm;
})(window);
