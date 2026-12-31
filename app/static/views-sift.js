/* Экраны ввода просева (newSession / viewEdit) и отчёта по замесу (viewReport). */
(function (root) {
  'use strict';
  var T = root.TMR, Ch = root.Charts, S = root.Store, U = root.UI, V = root.Views, C = V._;
  var $ = U.$, $$ = U.$$, esc = U.esc, show = U.show, uid = U.uid;
  var nbsp = U.nbsp, shortDate = U.shortDate, cls = U.cls, tag = U.tag, cvClass = U.cvClass;
  var options = U.options, bindSelect = U.bindSelect, trays = U.trays, manureTrays = U.manureTrays;

  var editTimer = null;
  function newSampleId() { return 'smp_' + uid().slice(0, 16); }

  function newSession(initKind, initTarget) {
    var st = S.settings(), today = C.getWorkDate('session');
    var openedBase = S.formBase ? S.formBase() : { dbId: S.state.dbId || '', epoch: String(S.state.epoch || '') };
    var kind = initKind && T.KINDS.indexOf(initKind) >= 0 ? initKind : 'TMR';
    var grp = '', dm = null;
    if (kind === 'TMR') {
      grp = initTarget || (S.state.lastGroup && st.groups.indexOf(S.state.lastGroup) >= 0 ? S.state.lastGroup : '');
      if (grp) dm = S.dmForTmr(today, grp);
    } else {
      var feeds = S.feedsForKind(kind);
      grp = initTarget || (feeds[0] || '');
      if (grp) {
        var fInfo = S.latestFeedDm(grp, today);
        if (fInfo && T.isNum(fInfo.dm)) dm = fInfo.dm;
      }
    }
    var loadNo = S.nextLoadNo(today, grp, kind, null);
    var data = {
      date: today,
      group: grp,
      loadNo: loadNo,
      kind: kind,
      samples: [{ id: newSampleId(), type: 'fresh', point: 1, w: [null, null, null, null] }],
      createdAt: new Date().toISOString()
    };
    if (T.isNum(dm)) data.dm = dm;
    S.state.draft = { id: uid(), kind: 'session', data: data, _base: openedBase };
    location.replace('#/edit/' + S.state.draft.id);
  }

  function viewEdit(id) {
    var rec = S.getRec(id), vEl = C.getView();
    if (!rec) {
      vEl.innerHTML = '<div class="empty"><b>Замес не найден</b>Возможно, его удалили на другом устройстве.<br><br><a class="btn" href="#/history">К истории</a></div>';
      return;
    }
    var openedBase = (S.state.draft && S.state.draft.id === id && S.state.draft._base)
      ? S.state.draft._base
      : (S.formBase ? S.formBase() : { dbId: S.state.dbId || '', epoch: String(S.state.epoch || '') });
    var checkBase = function () { return S.formBaseMatches ? S.formBaseMatches(openedBase) : true; };
    var openedRev = S.revOf ? S.revOf(id) : rec.rev;
    var siftArchiveKey = 'sift:' + id + ':' + openedBase.dbId + ':' + openedBase.epoch;
    var archivedStale = false;
    S.startEdit(rec);
    var s = rec.data, st = S.settings();
    var dmTouched = Boolean(!S.state.draft || S.state.draft.id !== id) && T.isNum(s.dm);
    var archiveStaleSift = function () {
      var hasAny = s.samples.some(function (x) { return x.w.some(T.isNum); }) || Boolean(String(s.comment || '').trim());
      if (S.state.draft && S.state.draft.id === id) S.state.draft = null;
      if (!hasAny) return true;
      var ok = S.archiveFormDraft ? S.archiveFormDraft('sift', {
        editId: id,
        openedRev: openedRev,
        data: JSON.parse(JSON.stringify(s)),
        _archiveKey: siftArchiveKey
      }, openedBase) : false;
      if (ok) {
        if (!archivedStale) {
          archivedStale = true;
          S.toast('База данных изменилась. Автосохранение просева остановлено, данные отложены в «Настройки» → «Архив для сверки».');
        }
      } else {
        C.dirtyForm = true;
        S.toast('База изменилась, просев не отправлен. Не удалось сохранить копию в память браузера — скопируйте данные с экрана.');
      }
      return ok;
    };
    var commit = function () {
      clearTimeout(editTimer);
      editTimer = null;
      if (!checkBase()) {
        archiveStaleSift();
        return;
      }
      var hasWeights = s.samples.some(function (x) { return x.w.some(T.isNum); });
      if (!hasWeights) return;
      if (S.state.draft && S.state.draft.id === id) S.state.draft = null;
      S.save(rec);
    };
    var touch = function () {
      if (!checkBase()) {
        clearTimeout(editTimer);
        editTimer = null;
        var ok = archiveStaleSift();
        C.dirtyForm = !ok || U.hasBadNum(vEl);
        updateLive();
        return;
      }
      // Просев сохраняется сам; несохранённым здесь остаётся только непонятный текст.
      C.dirtyForm = U.hasBadNum(vEl);
      clearTimeout(editTimer);
      editTimer = setTimeout(commit, 2500);
      updateLive();
    };
    C.editFlush = function () { if (editTimer || !checkBase()) commit(); };

    var sampleHtml = function (x, i) {
      var isRef = x.type === 'ref';
      var refIntake = isRef && s.date && s.group ? S.intakeFor(s.date, s.group) : null;
      var hasIntRef = Boolean(refIntake && T.isNum(refIntake.refpct));
      var refPctLabel = 'f-refpct-lbl-' + i;
      return '<div class="sample" data-i="' + i + '"><div class="sample-head">' +
        (isRef ? '<span class="pt">Остатки</span>' : '<label class="pt">Точка <input type="text" inputmode="numeric" data-num="" data-f="point" value="' + show(x.point) + '" aria-label="Номер точки"></label>') +
        '<span class="spacer"></span><span class="total"></span><button class="x" type="button" data-del="' + i + '" title="Убрать пробу" aria-label="Убрать пробу">×</button></div>' +
        (isRef ? '<div class="ref-extra ref-3"><label class="field"><span>Часов после раздачи</span><input type="text" inputmode="decimal" data-num="" data-f="hours" value="' + show(x.hours) + '" placeholder="24"></label>' +
          '<div class="field"><div class="field-top"><span id="' + refPctLabel + '">Остаток, %</span>' +
          (hasIntRef ? '<button type="button" class="link-pill" data-fillref="' + i + '" title="Подтянуть из потребления">Из потреб.: ' + T.fmt(refIntake.refpct, 1) + '\u00A0%</button>' : '') +
          '</div><input type="text" inputmode="decimal" data-num="" data-f="refpct" aria-labelledby="' + refPctLabel + '" value="' + show(x.refpct) + '" placeholder="3"></div>' +
          '<label class="field"><span>СВ остатков, %</span><input type="text" inputmode="decimal" data-num="" data-f="refdm" value="' + show(x.refdm) + '" placeholder="как у корма"></label></div>' : '') +
        '<div class="sieves">' + T.SIEVES.map(function (name, k) {
          return '<label class="sv"><span>' + name + ', г</span><input type="text" inputmode="decimal" enterkeyhint="' + (k < 3 ? 'next' : 'done') + '" data-num="" data-f="w' + k + '" value="' + show(x.w[k]) + '" autocomplete="off"><span class="pct"></span></label>';
        }).join('') + '</div></div>';
    };
    var listHtml = function (type) { return s.samples.map(function (x, i) { return x.type === type ? sampleHtml(x, i) : ''; }).join(''); };

    var encId = esc(encodeURIComponent(id));
    var isTmrInit = (s.kind || 'TMR') === 'TMR';
    var targetListInit = isTmrInit ? st.groups : S.feedsForKind(s.kind);
    var targetPhInit = isTmrInit ? '— группа —' : (s.kind === 'Дроблёная солома' ? '— выберите партию —' : '— выберите яму —');
    var targetAddInit = isTmrInit ? 'новая группа' : (s.kind === 'Дроблёная солома' ? 'новая партия' : 'новая яма / траншея');
    vEl.innerHTML = '<div class="has-livebar"><div class="page-head"><div><a class="back-link" href="#/history">← К журналу замесов</a><h1>Просев</h1><p>Данные сохраняются сами после ввода массы пробы.</p></div>' +
      '<div class="actions"><a class="btn" href="#/s/' + encId + '" id="to-report">Открыть отчёт</a></div></div>' +
      (S.formDraftArchives && S.formDraftArchives('sift').length ? '<p class="small"><a href="#/settings/data">Отложенные черновики просевов (' + S.formDraftArchives('sift').length + ')</a></p>' : '') +
      '<div class="grid cols"><div>' +
      '<div class="card"><h2 id="f-card-title">' + (isTmrInit ? 'Замес TMR' : (s.kind === 'Дроблёная солома' ? 'Партия соломы' : 'Корм / траншея')) + '</h2>' +
      '<div class="field" style="margin-bottom:12px"><span>Что сеем</span><div class="seg" id="f-kind">' + T.KINDS.map(function (k) {
        var on = (s.kind || 'TMR') === k;
        return '<button type="button" data-kind="' + k + '"' + (on ? ' class="is-on"' : '') + ' aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(k) + '</button>';
      }).join('') + '</div></div>' +
      '<div class="fields fields-3">' +
      '<label class="field"><span id="f-date-lbl">' + (isTmrInit ? 'Дата раздачи' : 'Дата отбора') + '</span><input type="date" id="f-date" value="' + esc(s.date) + '"></label>' +
      '<div class="field"><div class="field-top"><span id="f-target-lbl">' + (isTmrInit ? 'Группа' : (s.kind === 'Дроблёная солома' ? 'Партия / склад' : 'Корм / траншея (яма)')) + '</span><span class="muted small" id="f-gtype-info">' + (isTmrInit ? esc(C.groupTypeBadge(s.group, st, 'sift')) : '') + '</span></div><select id="f-group" aria-labelledby="f-target-lbl">' + (isTmrInit ? options(targetListInit, s.group, targetPhInit, targetAddInit) : C.feedSelectHtml(targetListInit, s.group, targetPhInit, targetAddInit, st)) + '</select></div>' +
      '<label class="field"><span id="f-load-lbl">' + (isTmrInit ? '№ замеса за день' : '№ пробы за день') + '</span><input type="text" inputmode="numeric" data-num="" id="f-load" value="' + show(s.loadNo || 1) + '"></label>' +
      '</div><div id="f-feed-info" class="feed-info" hidden></div><div id="load-warn"></div>' +
      '<details class="more"' + (s.mixer || s.oper || T.isNum(s.dm) || T.isNum(s.ndf) ? ' open' : '') + '><summary id="f-more-sum">' + (isTmrInit ? 'Параметры замеса: миксер, оператор, СВ, NDF' : 'Параметры корма: СВ, NDF, комментарий') + '</summary><div class="fields" style="margin-top:10px">' +
      '<label class="field f-tmr-only"' + (!isTmrInit ? ' hidden' : '') + '><span>Миксер</span><select id="f-mixer">' + C.mixerOptionsHtml(st, s.mixer) + '</select></label>' +
      '<label class="field f-tmr-only"' + (!isTmrInit ? ' hidden' : '') + '><span>Оператор</span><select id="f-oper">' + options(st.opers, s.oper, '—', 'новый оператор') + '</select></label>' +
      '<label class="field"><span>СВ корма, %</span><input type="text" inputmode="decimal" data-num="" data-s="dm" value="' + show(s.dm) + '" placeholder="46,5"></label>' +
      '<label class="field"><span>NDF, % СВ</span><input type="text" inputmode="decimal" data-num="" data-s="ndf" value="' + show(s.ndf) + '" placeholder="30"></label>' +
      '<label class="field f-tmr-only"' + (!isTmrInit ? ' hidden' : '') + '><span>Смешивание, мин</span><input type="text" inputmode="decimal" data-num="" data-s="mixmin" value="' + show(s.mixmin) + '" placeholder="после загрузки"></label>' +
      '<label class="field f-tmr-only"' + (!isTmrInit ? ' hidden' : '') + '><span>Загрузка, кг</span><input type="text" inputmode="decimal" data-num="" data-s="loadkg" value="' + show(s.loadkg) + '"></label>' +
      '<label class="field wide"><span>Комментарий</span><input type="text" id="f-comment" value="' + esc(s.comment || '') + '"></label></div></details></div>' +

      '<div class="card"><h2>Пробы свежего корма <small id="cnt"></small></h2><div class="progress" id="progress"></div>' +
      '<p class="small muted" id="w-hint" style="margin:4px 0 8px"></p>' +
      '<div id="fresh" class="samples-grid">' + listHtml('fresh') + '</div>' +
      '<button class="btn btn-block" type="button" id="add-fresh" style="margin-top:10px">＋ Следующая проба</button>' +
      '<p class="small muted" style="margin:10px 0 0">Enter переводит на следующее сито, а после четвёртого — открывает следующую пробу. Пустое сито — впишите 0.</p></div>' +

      '<div class="card" id="refs-card"' + (!isTmrInit && !s.samples.some(function (x) { return x.type === 'ref'; }) ? ' hidden' : '') + '><h2>Остатки <small>для оценки сортировки</small></h2><div id="refs">' + listHtml('ref') + '</div>' +
      '<button class="btn btn-block btn-ghost" type="button" id="add-ref">＋ Проба остатков</button></div>' +

      '<div class="actions no-print"><button class="btn btn-danger" type="button" id="del">Удалить замес</button></div></div>' +
      '<aside class="live-desktop"><div class="card live"><h2>Сейчас получается</h2><div id="live"></div></div></aside></div>' +
      '<div class="livebar" id="livebar"><span class="lb-main" id="lb-main"></span><a href="#/s/' + encId + '" id="lb-report">Отчёт →</a></div></div>';

    function paintSiftGroupBadge() {
      var el = $('#f-gtype-info');
      if (!el) return;
      el.textContent = (s.kind || 'TMR') === 'TMR' ? C.groupTypeBadge(s.group, st, 'sift') : '';
    }

    function paintFeedInfo() {
      var box = $('#f-feed-info');
      if (!box) return;
      if ((s.kind || 'TMR') === 'TMR' || !s.group) {
        box.hidden = true;
        box.innerHTML = '';
        return;
      }
      var info = S.latestFeedDm(s.group, s.date);
      var meta = '';
      if (info) {
        var stTxt = info.storage ? (T.DM_STORAGE_LABEL[info.storage] || info.storage) : '';
        meta = (info.crop ? esc(info.crop) : '') + (stTxt ? ' · ' + esc(stTxt) : '');
        if (T.isNum(info.harvestYear)) meta += ' · закладка ' + info.harvestYear + '\u00A0г.';
        if (info.hasMeas && T.isNum(info.dm)) {
          meta += ' · СВ: <b>' + T.fix(info.dm, 1) + '\u00A0%</b> (' + esc(shortDate(info.date)) + ')';
        } else {
          meta += ' · замеров СВ ещё нет';
        }
        if (T.isNum(info.rationDm)) meta += ' · в рационе ' + T.fix(info.rationDm, 1) + '\u00A0%';
      } else {
        meta = 'Новая яма — сохраните просев или внесите СВ';
      }
      box.hidden = false;
      box.innerHTML = '<span><b>' + esc(C.feedLabel(s.group, st)) + '</b>' + (meta ? ' · ' + meta : '') + '</span>' +
        '<a class="link-pill" href="#/dm/' + encodeURIComponent(s.group) + '">Открыть в СВ кормов →</a>';
    }

    function pullDmFromTarget(clearIfMissing) {
      if (dmTouched) return;
      var dmVal = null;
      if (s.group) {
        if ((s.kind || 'TMR') === 'TMR') dmVal = S.dmForTmr(s.date, s.group);
        else {
          var fInfo = S.latestFeedDm(s.group, s.date);
          if (fInfo && T.isNum(fInfo.dm)) dmVal = fInfo.dm;
        }
      }
      if (T.isNum(dmVal) || clearIfMissing) {
        s.dm = T.isNum(dmVal) ? dmVal : null;
        var dmInp = $('[data-s="dm"]', vEl);
        U.setNum(dmInp, s.dm);
      }
    }

    function syncKindUI(kindChanged) {
      st = S.settings();
      var isTmr = (s.kind || 'TMR') === 'TMR';
      $('#f-card-title').textContent = isTmr ? 'Замес TMR' : (s.kind === 'Дроблёная солома' ? 'Партия соломы' : 'Корм / траншея');
      $('#f-date-lbl').textContent = isTmr ? 'Дата раздачи' : 'Дата отбора';
      $('#f-target-lbl').textContent = isTmr ? 'Группа' : (s.kind === 'Дроблёная солома' ? 'Партия / склад' : 'Корм / траншея (яма)');
      $('#f-load-lbl').textContent = isTmr ? '№ замеса за день' : '№ пробы за день';
      $('#f-more-sum').textContent = isTmr ? 'Параметры замеса: миксер, оператор, СВ, NDF' : 'Параметры корма: СВ, NDF, комментарий';
      $$('.f-tmr-only', vEl).forEach(function (el) { el.hidden = !isTmr; });
      $('#refs-card').hidden = !isTmr && !s.samples.some(function (x) { return x.type === 'ref'; });
      if (kindChanged) {
        if (isTmr) {
          if (s.group && st.groups.indexOf(s.group) < 0) {
            s.group = (S.state.lastGroup && st.groups.indexOf(S.state.lastGroup) >= 0) ? S.state.lastGroup : '';
          }
        } else {
          var feeds = S.feedsForKind(s.kind);
          if (!s.group || feeds.indexOf(s.group) < 0) {
            s.group = feeds[0] || '';
          }
        }
      }
      var list = isTmr ? st.groups : S.feedsForKind(s.kind);
      var ph = isTmr ? '— группа —' : (s.kind === 'Дроблёная солома' ? '— выберите партию —' : '— выберите яму —');
      var addLbl = isTmr ? 'новая группа' : (s.kind === 'Дроблёная солома' ? 'новая партия' : 'новая яма / траншея');
      $('#f-group').innerHTML = isTmr ? options(list, s.group, ph, addLbl) : C.feedSelectHtml(list, s.group, ph, addLbl, st);
      if (kindChanged) pullDmFromTarget(true);
      paintSiftGroupBadge();
      paintFeedInfo();
    }

    function paintLoadWarning() {
      var box = $('#load-warn');
      if (!box) return;
      if (S.hasLoadConflict(s.date, s.group, s.kind, s.loadNo, id)) {
        var next = S.nextLoadNo(s.date, s.group, s.kind, id);
        box.innerHTML = '<div class="warn-inline"><span>За ' + esc(T.ruDate(s.date)) + ' по этой группе уже есть замес №\u00A0' + esc(String(s.loadNo || 1)) +
          ' — при выгрузке в Excel их пробы объединятся.</span><button class="btn btn-sm" type="button" id="fix-load">Поставить №\u00A0' + next + '</button></div>';
        $('#fix-load').onclick = function () {
          s.loadNo = next;
          U.setNum($('#f-load'), next);
          paintLoadWarning();
          touch();
        };
      } else {
        box.innerHTML = '';
      }
    }

    function updateLive() {
      var c = T.sessionCalc(s, st), byIdx = {}, wr = c.wRange || T.sampleWeightRange(c.kind, st);
      c.rows.concat(c.refRows).forEach(function (r) { byIdx[r.idx] = r; });
      if ($('#w-hint')) {
        $('#w-hint').textContent = 'Рекомендуемая масса пробы: от\u00A0' + T.fmt(wr.min, 0) + ' до\u00A0' + T.fmt(wr.max, 0) + '\u00A0г (' + wr.note + ').';
      }
      $$('.sample', vEl).forEach(function (el) {
        var r = byIdx[+el.dataset.i], pcts = $$('.pct', el);
        el.classList.toggle('is-ok', !!r && (!r.fl || r.fl.every(function (f) { return !f; })));
        el.classList.toggle('is-bad', !!r && !!r.fl && r.fl.some(function (f) { return f; }));
        $('.total', el).textContent = r ? 'всего ' + T.fmt(r.total, 1) + '\u00A0г' + (r.weightWarn ? ' · вне ' + T.fmt(wr.min, 0) + '–' + T.fmt(wr.max, 0) + '\u00A0г' : '') : '';
        pcts.forEach(function (p, k) {
          p.textContent = r ? T.fix(r.p[k], 1) + '\u00A0%' + (r.fl && r.fl[k] ? (r.fl[k] > 0 ? ' ↑' : ' ↓') : '') : '';
          p.className = 'pct' + (r && r.fl ? (r.fl[k] ? ' bad' : ' good') : '');
        });
      });
      var need = c.kind === 'TMR' ? st.p.nRec : 0, bars = '';
      for (var i = 0; i < Math.max(need, c.n); i++) bars += '<i class="' + (i < c.n ? 'on' : '') + (i === st.p.nMin - 1 ? ' min' : '') + '"></i>';
      $('#progress').innerHTML = bars;
      $('#cnt').textContent = c.kind === 'TMR' ? c.n + ' из ' + st.p.nRec : c.n + '\u00A0шт.';
      var live = '', bar = '';
      if (!c.n) {
        live = '<p class="muted" style="margin:0">Введите четыре массы первой пробы — здесь появятся проценты и оценка.</p>';
        bar = 'Введите массы первой пробы';
      } else {
        live = trays(c.mean, c.norms, c.fl) + '<div style="margin-top:12px">' +
          '<div class="live-row"><span>Структура</span>' + C.structTag(c.struct) + '</div>';
        if (c.kind === 'TMR') {
          live += '<div class="live-row"><span>CV 8\u00A0мм</span><b class="t-' + cvClass(c.cv8, st) + '">' + (T.isNum(c.cv8) ? T.fix(c.cv8, 2) + '\u00A0%' : '—') + '</b></div>' +
            '<div class="live-row"><span>CV 4\u00A0мм + поддон</span><b class="t-' + cvClass(c.cvBot, st) + '">' + (T.isNum(c.cvBot) ? T.fix(c.cvBot, 2) + '\u00A0%' : '—') + '</b></div>' +
            '<div class="live-row"><span>Однородность</span>' + tag(c.unif) + '</div>';
          if (c.n < st.p.nMin) live += '<p class="small muted" style="margin:8px 0 0">Оценка однородности появится с ' + st.p.nMin + '-й пробы; по протоколу нужно ' + st.p.nRec + '.</p>';
        }
        if (c.sort) live += '<div class="live-row"><span>Сортировка</span>' + tag(c.sort.split(':')[0]) + '</div>';
        if (c.mixerFill) {
          var mfMeta = c.mixerFill.volumeM3 ? (T.fmt(c.mixerFill.volumeM3, 1) + '\u00A0м³') : ('макс. ' + T.fmt(c.mixerFill.maxKg, 0) + '\u00A0кг');
          var mfVal = T.fmt(c.mixerFill.fillPct, 0) + '\u00A0%' + (T.isNum(c.mixerFill.density) ? ' · ' + T.fmt(c.mixerFill.density, 0) + '\u00A0кг/м³' : '');
          live += '<div class="live-row"><span>Загрузка миксера (' + mfMeta + ')</span><span><b>' +
            mfVal + '</b> <span class="tag ' + c.mixerFill.level + '">' + esc(c.mixerFill.label) + '</span></span></div>';
        }
        live += '<div class="live-row"><span>Крупнее 4\u00A0мм</span><b>' + T.fix(c.pef, 1) + '\u00A0%</b></div>' +
          (c.pendf !== null ? '<div class="live-row"><span>peNDF</span><b>' + T.fix(c.pendf, 1) + '\u00A0% СВ</b></div>' : '') + '</div>';
        bar = 'Проб ' + c.n + ' · ' + (c.struct === 'В норме' ? 'Структура в норме' : c.struct) + (c.kind === 'TMR' && T.isNum(c.worst) ? ' · CV ' + T.fix(c.worst, 1) + '\u00A0%' : '');
      }
      if (!s.group) {
        live = '<p class="t-bad" style="margin:0 0 10px;font-weight:600">' +
          ((s.kind || 'TMR') === 'TMR' ? 'Выберите группу — без неё замес не попадёт в графики.' : 'Выберите яму / партию корма — просев привяжется к ней в «СВ кормов».') +
          '</p>' + live;
        bar = ((s.kind || 'TMR') === 'TMR' ? 'Выберите группу' : 'Выберите яму') + ' · ' + bar;
      }
      $('#live').innerHTML = live;
      $('#lb-main').textContent = bar;
      paintLoadWarning();
    }

    var syncDraftLoadNo = function () {
      if (S.state.draft && S.state.draft.id === id) {
        s.loadNo = S.nextLoadNo(s.date, s.group, s.kind, id);
        U.setNum($('#f-load'), s.loadNo);
      }
    };

    $('#f-date').onchange = function (e) { if (e.target.value) { s.date = e.target.value; if (S.state.draft && S.state.draft.id === id) C.setWorkDate('session', s.date); syncDraftLoadNo(); pullDmFromTarget(false); paintFeedInfo(); touch(); } };
    $('#f-group').onchange = function () {
      var sel = $('#f-group');
      if (sel.value === '__add') {
        if (!checkBase()) { sel.value = s.group || ''; S.toast('База изменилась — обновите экран перед добавлением в справочник.'); return; }
        var isTmrNow = (s.kind || 'TMR') === 'TMR';
        var ask = isTmrNow
          ? 'Название группы коров:'
          : (s.kind === 'Дроблёная солома' ? 'Название партии соломы (например: Солома пшеничная — склад 1):' : 'Название корма / траншеи (например: Яма 2 — кук. силос):');
        var v = (prompt(ask) || '').trim();
        if (v) {
          if (isTmrNow) S.ensureInList('groups', v);
          else {
            var yrStr = (prompt('Год закладки (урожая, необязательно):', String(new Date().getFullYear())) || '').trim();
            var yrNum = T.parseNumInput(yrStr);
            if (yrNum === undefined) S.toast('Год закладки не распознан и не записан');
            var yrVal = (yrNum !== null && yrNum >= 2000 && yrNum <= 2100) ? Math.round(yrNum) : null;
            S.upsertFeed({ name: v, crop: T.defaultCropForKind(s.kind), storage: s.kind === 'Дроблёная солома' ? '' : 'bunker', harvestYear: yrVal });
            st = S.settings();
          }
          var optLbl = isTmrNow ? v : C.feedLabel(v, st);
          var exists = Array.prototype.some.call(sel.options, function (o) { return o.value !== '__add' && o.value === v; });
          if (!exists) {
            var o = document.createElement('option');
            o.value = v;
            o.textContent = optLbl;
            sel.insertBefore(o, sel.lastElementChild);
          }
          sel.value = v;
        } else {
          sel.value = s.group || '';
          return;
        }
      }
      s.group = sel.value;
      if ((s.kind || 'TMR') === 'TMR') {
        S.state.lastGroup = s.group;
        S.LS.set('tmr.lastGroup', s.group);
      }
      syncDraftLoadNo();
      pullDmFromTarget(true);
      paintSiftGroupBadge();
      paintFeedInfo();
      touch();
    };
    bindSelect($('#f-mixer'), 'mixers', function (v) { s.mixer = v; touch(); });
    bindSelect($('#f-oper'), 'opers', function (v) { s.oper = v; touch(); });
    $('#f-load').oninput = function (e) { var v = U.fieldNum(e.target, s.loadNo); s.loadNo = v && v > 0 ? Math.round(v) : 1; touch(); };
    $('#f-comment').oninput = function (e) { s.comment = e.target.value; touch(); };
    $$('[data-s]', vEl).forEach(function (inp) {
      inp.oninput = function () {
        var k = inp.dataset.s, v = U.fieldNum(inp, s[k]);
        if (v !== null && (v < 0 || ((k === 'dm' || k === 'ndf') && v > 100))) {
          S.toast((k === 'dm' || k === 'ndf') ? 'Значение должно быть от 0 до 100 %' : 'Значение не может быть отрицательным');
          return;
        }
        if (k === 'dm') dmTouched = inp.value.trim() !== '';
        s[k] = v;
        touch();
      };
    });
    $$('#f-kind button').forEach(function (b) {
      b.onclick = function () {
        s.kind = b.dataset.kind;
        $$('#f-kind button').forEach(function (x) {
          var on = x === b;
          x.classList.toggle('is-on', on);
          x.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        syncKindUI(true);
        syncDraftLoadNo();
        touch();
      };
    });

    var guardReport = function (e) {
      if (!checkBase()) {
        e.preventDefault();
        archiveStaleSift();
        return;
      }
      if (U.stopOnBadNum(vEl)) {
        e.preventDefault();
      } else if (!T.sessionCalc(s, st).n) {
        e.preventDefault();
        S.toast('Сначала введите массы хотя бы одной пробы');
      } else {
        V.flushEdit();
      }
    };
    $('#to-report').onclick = guardReport;
    $('#lb-report').onclick = guardReport;

    var keepSamples = function () {
      var keyOf = function (el) { return [s.samples[+el.closest('.sample').dataset.i], el.dataset.f]; };
      var fresh = U.keepBadNums($('#fresh'), keyOf), refs = U.keepBadNums($('#refs'), keyOf);
      return function () { fresh(); refs(); };
    };
    var redraw = function (keep, focusIdx) {
      $('#fresh').innerHTML = listHtml('fresh');
      $('#refs').innerHTML = listHtml('ref');
      keep();
      updateLive();
      if (focusIdx !== undefined) {
        var el = $('.sample[data-i="' + focusIdx + '"] [data-f="w0"]', vEl);
        if (el) { el.focus(); el.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
      }
    };
    var addSample = function (type) {
      var pts = s.samples.filter(function (x) { return x.type === 'fresh' && T.isNum(x.point); }).map(function (x) { return x.point; });
      var x;
      if (type === 'ref') {
        var itRef = s.date && s.group ? S.intakeFor(s.date, s.group) : null;
        x = {
          id: newSampleId(),
          type: 'ref', w: [null, null, null, null], hours: 24,
          refpct: itRef && T.isNum(itRef.refpct) ? Math.round(itRef.refpct * 10) / 10 : null,
          refdm: itRef && itRef.row && T.isNum(itRef.row.refdm) ? itRef.row.refdm : null
        };
      } else {
        x = { id: newSampleId(), type: 'fresh', point: (pts.length ? Math.max.apply(null, pts) : 0) + 1, w: [null, null, null, null] };
      }
      var keep = keepSamples();
      s.samples.push(x);
      redraw(keep, s.samples.length - 1);
      touch();
    };
    $('#add-fresh').onclick = function () { addSample('fresh'); };
    $('#add-ref').onclick = function () { addSample('ref'); };
    vEl.oninput = function (e) {
      var inp = e.target, box = inp.closest && inp.closest('.sample');
      if (!box || !inp.dataset.f) return;
      var x = s.samples[+box.dataset.i], f = inp.dataset.f;
      var v = U.fieldNum(inp, f.charAt(0) === 'w' ? x.w[+f.charAt(1)] : x[f]);
      if (v !== null && (v < 0 || ((f === 'refpct' || f === 'refdm') && v > 100))) {
        S.toast(f === 'refdm' ? 'СВ остатков должно быть от 0 до 100 %' : (f === 'refpct' ? 'Остаток должен быть от 0 до 100 %' : 'Значение не может быть отрицательным'));
        return;
      }
      if (f.charAt(0) === 'w') x.w[+f.charAt(1)] = v; else x[f] = v;
      touch();
    };
    vEl.onclick = function (e) {
      var fillBtn = e.target.closest && e.target.closest('[data-fillref]');
      if (fillBtn) {
        var idxRef = +fillBtn.dataset.fillref, xRef = s.samples[idxRef];
        var itF = s.date && s.group ? S.intakeFor(s.date, s.group) : null;
        if (xRef && itF && T.isNum(itF.refpct)) {
          xRef.refpct = Math.round(itF.refpct * 10) / 10;
          if (itF.row && T.isNum(itF.row.refdm)) xRef.refdm = itF.row.refdm;
          var box = fillBtn.closest('.sample');
          U.setNum($('[data-f="refpct"]', box), xRef.refpct);
          U.setNum($('[data-f="refdm"]', box), xRef.refdm);
          redraw(keepSamples());
          touch();
          S.toast('Подтянуто из потребления: ' + T.fmt(xRef.refpct, 1) + ' %');
        }
        return;
      }
      var b = e.target.closest && e.target.closest('[data-del]');
      if (!b) return;
      var i = +b.dataset.del, x = s.samples[i];
      if (x.w.some(T.isNum) && !confirm('Убрать эту пробу?')) return;
      var keep = keepSamples();
      s.samples.splice(i, 1);
      redraw(keep);
      touch();
    };
    vEl.onkeydown = function (e) {
      if (e.key !== 'Enter' || !e.target.dataset || !e.target.dataset.f) return;
      e.preventDefault();
      if (U.isBadNum(e.target)) { U.stopOnBadNum(e.target.parentNode); return; }
      var box = e.target.closest('.sample'), inputs = $$('input', box), k = inputs.indexOf(e.target);
      if (k < inputs.length - 1) { inputs[k + 1].focus(); inputs[k + 1].select(); return; }
      var x = s.samples[+box.dataset.i];
      if (x.type === 'fresh' && x.w.every(T.isNum)) {
        var next = box.nextElementSibling;
        if (next && next.classList.contains('sample')) $('[data-f="w0"]', next).focus(); else addSample('fresh');
      }
    };
    $('#del').onclick = function () {
      if (!checkBase()) { S.toast('База изменилась — удаление замеса из старой формы отменено.'); return; }
      if (!confirm('Удалить этот замес со всеми пробами?')) return;
      clearTimeout(editTimer); editTimer = null; C.editFlush = null;
      if (S.state.recs[id]) { rec.deleted = true; S.save(rec); }
      S.state.draft = null;
      C.dirtyForm = false;
      S.toast('Замес удалён');
      location.hash = '#/history';
    };
    updateLive();
    paintFeedInfo();
  }

  function viewReport(id) {
    var pilot = (S.state.info || {}).pilotReceiver === true;
    var rec = S.getRec(id), vEl = C.getView();
    if (!rec) {
      vEl.innerHTML = '<div class="empty"><b>Замес не найден</b><a class="btn" href="#/history">К истории</a></div>';
      return;
    }
    var s = rec.data, st = S.settings(), c = T.sessionCalc(s, st), it = S.intakeFor(s.date, s.group), h = T.sessionHints(c, st);
    var text = T.summaryText(s, c, st, it);
    var meta = [T.ruDate(s.date), c.kind === 'TMR' ? 'TMR' : c.kind];
    if (s.mixer) meta.push('миксер ' + s.mixer + (c.mixerVol ? ' (' + T.fmt(c.mixerVol, 1) + '\u00A0м³)' : ''));
    if (s.oper) meta.push('оператор ' + s.oper);
    if (T.isNum(s.mixmin)) meta.push('смешивание ' + T.fmt(s.mixmin, 1) + '\u00A0мин');
    if (T.isNum(s.loadkg)) {
      var repFillTxt = '';
      if (c.mixerFill) {
        repFillTxt = ' (' + T.fmt(c.mixerFill.fillPct, 0) + '\u00A0%' + (T.isNum(c.mixerFill.density) ? ', ' + T.fmt(c.mixerFill.density, 0) + '\u00A0кг/м³' : '') + ')';
      }
      meta.push('загрузка ' + T.fmt(s.loadkg, 0) + '\u00A0кг' + repFillTxt);
    }

    var encId = esc(encodeURIComponent(id));
    var prev = root.App && root.App.prevHash ? root.App.prevHash() : '';
    var fromGroup = /^#\/group(\/|$)/.test(prev) && s.group;
    var fromDm = /^#\/dm(\/|$)/.test(prev) && s.group;
    var backHref = fromGroup ? '#/group/' + esc(encodeURIComponent(s.group)) : (fromDm ? '#/dm/' + esc(encodeURIComponent(s.group)) : '#/history');
    var backLabel = fromGroup ? '← К группе «' + esc(s.group) + '»' : (fromDm ? '← К корму «' + esc(C.feedLabel(s.group, st)) + '»' : '← К журналу');
    var titleName = s.group ? (c.kind === 'TMR' ? s.group : C.feedLabel(s.group, st)) : 'Без группы';
    var html = '<div class="fade-in"><div class="page-head"><div><a class="back-link no-print" href="' + backHref + '">' + backLabel + '</a><h1>' + esc(titleName) + (s.loadNo && s.loadNo !== 1 ? (c.kind === 'TMR' ? ' · замес ' : ' · проба ') + esc(String(s.loadNo)) : '') + '</h1><p>' + esc(meta.join(' · ')) +
      (rec.author ? ' · внёс(ла) ' + esc(rec.author) : '') + '</p></div><div class="actions no-print"><a class="btn" href="#/edit/' + encId + '">Изменить</a></div></div>';
    if (!c.n) {
      vEl.innerHTML = html + '<div class="empty card"><b>Проб пока нет</b>Введите массы на ситах — отчёт построится сам.<br><br><a class="btn btn-primary" href="#/edit/' + encId + '">Ввести пробы</a></div></div>';
      return;
    }

    var v = '<div class="verdicts">';
    v += '<div class="verdict ' + cls(c.struct) + '"><h3>Структура</h3><div class="v-main">' + esc(nbsp(c.struct)) + '</div><p>Среднее по ' + c.n + ' пробам' +
      (c.kind === 'TMR' ? ' против норм «' + esc(c.normLabel || st.activeNorm) + '»' : '') + '.</p>' + (h.struct ? '<p class="hint">' + esc(h.struct) + '</p>' : '') + '</div>';
    if (c.kind === 'TMR') {
      v += '<div class="verdict ' + cls(c.unif) + '"><h3>Однородность смешивания</h3><div class="v-main">' + esc(c.unif) + '</div>';
      v += c.n >= 2 && T.isNum(c.cv8)
        ? '<p>CV между пробами: 8\u00A0мм — <b>' + T.fix(c.cv8, 2) + '\u00A0%</b>, 4\u00A0мм + поддон — <b>' + T.fix(c.cvBot, 2) + '\u00A0%</b>. Цель — не более ' + T.fmt(st.p.cvTarget, 1) + '\u00A0%, допустимо до ' + T.fmt(st.p.cvLimit, 1) + '\u00A0%.</p>'
        : '<p>Для оценки нужно не меньше ' + st.p.nMin + ' проб вдоль кормового стола, по протоколу — ' + st.p.nRec + '.</p>';
      if (h.unif) v += '<p class="hint">' + esc(h.unif) + '</p>';
      if (h.drift) v += '<p class="hint">' + esc(h.drift) + '</p>';
      v += '</div>';
    }
    if (c.sort) v += '<div class="verdict ' + cls(c.sort) + '"><h3>Сортировка корма</h3><div class="v-main">' + esc(nbsp(c.sort)) + '</div><p>Сравнение остатков со свежим кормом, порог ' + T.fmt(st.p.sortThr, 1) + '\u00A0п.п.</p>' + (h.sort ? '<p class="hint">' + esc(h.sort) + '</p>' : '') + '</div>';
    else if (c.kind === 'TMR') v += '<div class="verdict"><h3>Сортировка корма</h3><div class="v-main" style="font-size:16px">Остатки не просеивались</div><p>Добавьте пробу остатков через 12–24 часа после раздачи — будет видно, выбирают ли коровы корм.</p></div>';
    v += '</div>';

    var repPefRange = c.pefRange || [st.p.pefMin, st.p.pefMax];
    var repPeNdfRange = c.peNdfRange || [st.p.peMin, st.p.peMax];
    var pefCls = c.kind === 'TMR' ? (c.pef >= repPefRange[0] && c.pef <= repPefRange[1] ? 'good' : 'warn') : '';
    var peNdfCls = (c.kind === 'TMR' && c.pendf !== null) ? (c.pendf >= repPeNdfRange[0] && c.pendf <= repPeNdfRange[1] ? 'good' : 'warn') : '';
    var fDm = (c.kind !== 'TMR' && s.group) ? S.latestFeedDm(s.group, s.date) : null;
    var k4 = c.kind === 'TMR'
      ? '<div class="kpi"><span>Потребление СВ</span><b>' + (it && T.isNum(it.dmi) ? T.fix(it.dmi, 1) + '\u00A0кг' : '—') + '</b><small>' + (it && T.isNum(it.dmi) ? 'на голову; остаток ' + T.fix(it.refpct, 1) + '\u00A0%' + (c.pendf !== null ? '; peNDF ' + T.fix(it.dmi * c.pendf / 100, 2) + '\u00A0кг' : '') : 'нет записи за эти сутки') + '</small></div>'
      : '<div class="kpi"><span>СВ корма</span><b>' + (T.isNum(s.dm) ? T.fix(s.dm, 1) + '\u00A0%' : (fDm && T.isNum(fDm.dm) ? T.fix(fDm.dm, 1) + '\u00A0%' : '—')) + '</b><small>' + (T.isNum(s.dm) ? 'из параметров пробы' : (fDm && T.isNum(fDm.dm) ? 'из «СВ кормов» (' + esc(shortDate(fDm.date)) + ')' : 'нет замера СВ')) + '</small></div>';
    var k = '<div class="kpis"><div class="kpi"><span>Крупнее 4\u00A0мм</span><b class="t-' + pefCls + '">' + T.fix(c.pef, 1) + '\u00A0%</b><small>' +
      (c.kind === 'TMR' ? 'цель ' + repPefRange[0] + '–' + repPefRange[1] + '; &gt; 8\u00A0мм: ' + T.fix(c.pef8, 1) + '\u00A0%' : '&gt; 8\u00A0мм: ' + T.fix(c.pef8, 1) + '\u00A0%') + '</small></div>' +
      '<div class="kpi"><span>peNDF</span><b class="t-' + peNdfCls + '">' + (c.pendf !== null ? T.fix(c.pendf, 1) + '\u00A0%' : '—') + '</b><small>' +
      (c.pendf !== null ? ((c.kind === 'TMR' ? ('цель ' + repPeNdfRange[0] + '–' + repPeNdfRange[1] + '\u00A0% СВ') : 'расчёт по корму, % СВ') + (c.pendf8 !== null ? '; &gt; 8\u00A0мм: ' + T.fix(c.pendf8, 1) + '\u00A0%' : '')) : 'укажите NDF ' + (c.kind === 'TMR' ? 'рациона' : 'корма')) + '</small></div>' +
      '<div class="kpi"><span>Средний размер</span><b>' + T.fix(c.dgm, 1) + '\u00A0мм</b><small>геом. ст. откл. ' + T.fix(c.sgm, 2) + '</small></div>' +
      k4 + '</div>';

    var sortedRows = c.rows.slice().sort(function (a, b) {
      var pa = T.isNum(a.point) ? a.point : (a.idx + 1);
      var pb = T.isNum(b.point) ? b.point : (b.idx + 1);
      return pa - pb || a.idx - b.idx;
    });
    var chart = c.n > 1 ? Ch.line({
      title: c.kind === 'TMR' ? 'Вдоль кормового стола, % массы пробы' : 'По точкам отбора, % массы пробы',
      xTitle: c.kind === 'TMR' ? 'точка отбора (1 — начало раздачи)' : 'проба (точка отбора)',
      unit: '%',
      zero: true,
      labels: sortedRows.map(function (r, i) { return String(T.isNum(r.point) ? r.point : i + 1); }),
      series: [
        { name: '8 мм', color: Ch.C.blue, vals: sortedRows.map(function (r) { return r.p[1]; }) },
        { name: '4 мм + поддон', color: Ch.C.corn, vals: sortedRows.map(function (r) { return r.bot; }) },
        { name: '19 мм', color: Ch.C.muted, vals: sortedRows.map(function (r) { return r.p[0]; }) }
      ]
    }) : '';

    var cell = function (val, f) { return '<td class="' + (f ? 'bad' : '') + '">' + T.fix(val, 1) + '</td>'; };
    var tb = '<div class="tbl-wrap"><table><thead><tr><th>Точка</th><th>Навеска, г</th><th>19 мм</th><th>8 мм</th><th>4 мм</th><th>Поддон</th><th>4 мм + поддон</th><th>&gt; 4 мм</th></tr></thead><tbody>' +
      c.rows.map(function (r, i) {
        return '<tr><td>' + (T.isNum(r.point) ? r.point : i + 1) + '</td><td class="' + (r.weightWarn ? 'warn' : '') + '">' + T.fmt(r.total, 1) + '</td>' +
          r.p.map(function (p, j) { return cell(p, r.fl[j]); }).join('') + '<td>' + T.fix(r.bot, 1) + '</td><td>' + T.fix(r.pef, 1) + '</td></tr>';
      }).join('') +
      '<tr class="sum"><td>Среднее</td><td>' + T.fix(T.mean(c.rows.map(function (r) { return r.total; })), 0) + '</td>' +
      c.mean.map(function (m, j) { return cell(m, c.fl[j]); }).join('') + '<td>' + T.fix(c.meanBot, 1) + '</td><td>' + T.fix(c.pef, 1) + '</td></tr>';
    if (c.n > 1) {
      tb += '<tr><td>CV, %</td><td></td>' + c.cvAll.map(function (x, j) {
        return '<td class="' + (j === 1 && c.kind === 'TMR' ? cvClass(x, st) : '') + '">' + T.fix(x, 2) + '</td>';
      }).join('') + '<td class="' + (c.kind === 'TMR' ? cvClass(c.cvBot, st) : '') + '">' + T.fix(c.cvBot, 2) + '</td><td></td></tr>';
    }
    tb += '<tr><td>Норма</td><td></td>' + [0, 1, 2, 3].map(function (j) {
      var lo = c.norms[2 * j], hi = c.norms[2 * j + 1];
      return '<td class="muted">' + (T.isNum(lo) || T.isNum(hi) ? (T.isNum(lo) ? T.fmt(lo, 1) : '…') + '–' + (T.isNum(hi) ? T.fmt(hi, 1) : '…') : '—') + '</td>';
    }).join('') + '<td></td><td class="muted">' + (c.kind === 'TMR' ? repPefRange[0] + '–' + repPefRange[1] : '') + '</td></tr></tbody></table></div>';

    var refs = '';
    if (c.nref) {
      var anyDmAdj = c.refRows.some(function (r) { return r.dmAdjusted; });
      var anyClamp = c.refRows.some(function (r) { return r.indexClamped; });
      refs = '<div class="card"><h2>Остатки <small>разница со свежим кормом, п.п.</small></h2><div class="tbl-wrap"><table><thead><tr><th>Проба</th><th>Часов</th><th>Остаток, %</th><th>19 мм</th><th>8 мм</th><th>4 мм</th><th>Поддон</th></tr></thead><tbody>' +
        c.refRows.map(function (r, i) {
          var row = '<tr><td>Состав ' + (i + 1) + '</td><td>' + (T.isNum(r.hours) ? T.fmt(r.hours, 1) : '') + '</td><td>' + (T.isNum(r.refpct) ? T.fmt(r.refpct, 1) + (T.isNum(r.refdm) ? ' <small class="muted">(СВ ' + T.fmt(r.refdm, 0) + '%)</small>' : '') : '') + '</td>' + r.p.map(function (p) { return '<td>' + T.fix(p, 1) + '</td>'; }).join('') + '</tr>';
          if (r.delta) row += '<tr><td class="muted">разница</td><td></td><td></td>' + r.delta.map(function (d) { return '<td class="' + (Math.abs(d) > st.p.sortThr ? 'bad' : '') + '">' + T.signed(d, 1) + '</td>'; }).join('') + '</tr>';
          if (r.index) row += '<tr><td class="muted">индекс сортировки</td><td></td><td></td>' + r.index.map(function (x) { return '<td>' + T.fix(x, 0) + '</td>'; }).join('') + '</tr>';
          return row;
        }).join('') + '</tbody></table></div><p class="small muted" style="margin:10px 0 0">Плюс в разнице — фракции в остатках больше, чем в свежем корме: её оставляют. Индекс 100 — сортировки нет, меньше 100 — фракцию оставляют, больше — выбирают.' +
        (anyDmAdj ? ' Расчёт индекса скорректирован по СВ остатков и корма.' : '') +
        (anyClamp ? ' Отрицательные значения (из-за подсыхания остатков или погрешности отбора) ограничены нулём.' : '') + '</p></div>';
    }

    var afterWalk = (c.kind === 'TMR' && S.walkAfter) ? S.walkAfter(s.date, s.group, 2) : null;
    var walkCard = '';
    if (afterWalk) {
      var aw = afterWalk.calc, wRow = afterWalk.rec.data;
      walkCard = '<a class="card" style="display:block;margin-top:14px;text-decoration:none;color:inherit" href="#/group/' + encodeURIComponent(s.group) + '"><h2>Обход группы после замеса <small>' + esc(T.ruDate(wRow.date)) + '</small></h2>' +
        '<div class="item-tags">' +
        (aw.hasRum ? '<span class="tag ' + cls(aw.rumVerdict) + '">Жвачка ' + T.fix(aw.rumPct, 0) + '\u00A0% (' + aw.chewing + '/' + aw.rumTotal + ')</span>' : '') +
        (aw.hasScore ? '<span class="tag ' + cls(aw.scoreVerdict) + '">Навоз ' + T.fix(aw.scoreAvg, 2) + '\u00A0б. (' + esc(aw.scoreVerdict) + ')</span>' : '') +
        '<span class="tag">общая картина по группе →</span></div></a>';
    }
    var after = S.manures().filter(function (r) { var d = T.dayNum(r.data.date) - T.dayNum(s.date); return r.data.group === s.group && d >= 0 && d <= st.m.lagDays; }).pop();
    var afterC = after ? T.manureCalc(after.data, st) : null, manureCard = '';
    if (afterC && afterC.valid) {
      manureCard = '<a class="card" style="display:block;margin-top:14px;text-decoration:none;color:inherit" href="#/group/' + encodeURIComponent(s.group) + '"><h2>Навоз после этого замеса <small>' + esc(T.ruDate(after.data.date)) + '</small></h2>' +
        manureTrays(afterC, st) + '<div class="item-tags" style="margin-top:12px">' + tag(afterC.verdict) + (afterC.starchHigh ? '<span class="tag bad">крахмал ' + T.fmt(after.data.starch, 1) + '\u00A0%</span>' : '') + '<span class="tag">общая картина по группе →</span></div></a>';
    }

    html += '<div class="grid cols"><div><div class="card"><h2>Распределение по ситам <small>зелёная рамка — норма</small></h2>' + trays(c.mean, c.norms, c.fl) + '</div>' + k + walkCard + manureCard +
      (chart ? '<div class="card" style="margin-top:14px">' + chart + '</div>' : '') + '</div><div>' + v +
      (c.notes.length ? '<div class="card" style="margin-top:14px"><h2>Замечания</h2>' + c.notes.map(function (n) { return '<p style="margin:0 0 6px">⚠ ' + esc(nbsp(n)) + '</p>'; }).join('') + '</div>' : '') +
      (s.comment ? '<div class="card" style="margin-top:14px"><h2>Комментарий</h2><p style="margin:0">' + esc(s.comment) + '</p></div>' : '') + '</div></div>' +
      '<div class="card"><h2>Пробы</h2>' + tb + '</div>' + refs +
      '<div class="card no-print"><h2>Отправить результат</h2><div class="actions">' +
      '<button class="btn" type="button" id="share">Поделиться в Telegram</button>' +
      (S.state.info.telegram ? '<button class="btn btn-corn" type="button" id="bot">Отправить в чат фермы</button>' : '') +
      '<button class="btn" type="button" id="copy">Скопировать текст</button><button class="btn" type="button" id="png">Скачать картинку</button><button class="btn" type="button" id="print">Печать / PDF</button></div>' +
      (pilot || S.state.info.telegram ? '' : '<p class="small muted" style="margin:10px 0 0">Чтобы итог уходил в общий чат одной кнопкой, <a href="#/settings/integrations">настройте бота</a> в «Настройках».</p>') + '</div>' +
      '<details class="card no-print" id="rep-hist"><summary>История правок</summary><div id="rep-hist-body" class="small muted" style="margin-top:8px">Раскройте, чтобы загрузить прежние версии этой записи.</div></details></div>';

    vEl.innerHTML = html;
    U.bindChartTips(vEl);

    var picture = function () { return Ch.svgToPng(Ch.reportSvg(s, c, st, text)); };
    var copy = function () {
      return U.copyText(text).then(function (ok) { S.toast(ok ? 'Текст скопирован' : 'Не удалось скопировать'); return ok; });
    };
    $('#copy').onclick = copy;
    $('#print').onclick = function () { root.print(); };
    $('#png').onclick = function () {
      picture().then(function (url) {
        var a = document.createElement('a');
        a.href = url;
        a.download = 'Просев ' + T.ruDate(s.date) + ' ' + (s.group || '') + '.png';
        a.click();
      }).catch(function (e) { S.toast(e.message); });
    };
    $('#share').onclick = function () {
      if (navigator.share) { navigator.share({ text: text }).catch(function () {}); return; }
      var copied = copy();
      location.href = 'tg://msg?text=' + encodeURIComponent(text);
      setTimeout(function () {
        copied.then(function (ok) {
          S.toast(ok ? 'Если Telegram не открылся — текст уже скопирован, вставьте его в чат' : 'Если Telegram не открылся: скопировать текст тоже не удалось');
        });
      }, 900);
    };
    if ($('#bot')) {
      $('#bot').onclick = function () {
        var b = $('#bot'); b.disabled = true; b.textContent = 'Отправляю…';
        picture().catch(function () { return null; }).then(function (png) { return S.api('/api/telegram', { text: text, png: png }); })
          .then(function () { S.toast('Отправлено в чат фермы'); })
          .catch(function (e) { S.toast('Не отправилось: ' + e.message); })
          .then(function () { b.disabled = false; b.textContent = 'Отправить в чат фермы'; });
      };
    }

    var histLoaded = false;
    var reportSeq = root.App && root.App.renderSeq ? root.App.renderSeq() : 0;
    var reportDbId = S.state.dbId, reportEpoch = S.state.epoch;
    $('#rep-hist').addEventListener('toggle', function () {
      var box = $('#rep-hist');
      if (!box.open || histLoaded) return;
      histLoaded = true;
      var body = $('#rep-hist-body');
      body.textContent = 'Загружаю историю…';
      S.api('/api/history?id=' + encodeURIComponent(id)).then(function (res) {
        if (root.App && root.App.renderSeq && root.App.renderSeq() !== reportSeq) return;
        if (reportDbId !== res.dbId || String(reportEpoch) !== String(res.epoch)) {
          body.textContent = 'База изменилась. Откройте замес заново.';
          S.sync();
          return;
        }
        var vers = res.versions || [];
        if (!vers.length) { body.textContent = 'Прежних версий нет — запись ещё не правилась.'; return; }
        body.innerHTML = '<div class="hist-list">' + vers.map(function (ver) {
          var d = ver.data || {}, cnt = (d.samples || []).filter(function (x) { return x.type !== 'ref' && (x.w || []).some(T.isNum); }).length;
          var when = ver.replacedAt ? T.ruDate(ver.replacedAt.slice(0, 10)) + ' ' + ver.replacedAt.slice(11, 16) : '';
          var rStr = esc(String(ver.rev));
          return '<div class="hist-item"><div><strong>Ревизия №\u00A0' + rStr + ' · проб: ' + cnt + (ver.deleted ? ' (была удалена)' : '') + (ver.conflict ? ' · конфликтный вариант' : '') + '</strong>' +
            '<small>Заменена: ' + esc(when || '—') + (ver.author ? ' · автор: ' + esc(ver.author) : '') + (d.comment ? ' · «' + esc(d.comment) + '»' : '') + '</small></div>' +
            '<button class="btn btn-sm" type="button" data-rev="' + rStr + '">Вернуть эту версию</button></div>';
        }).join('') + '</div>';
        var restoring = false;
        $$('[data-rev]', body).forEach(function (btn) {
          btn.onclick = function () {
            if (restoring || !body.contains(btn)) return;
            var targetRev = +btn.dataset.rev;
            if (!confirm('Вернуть замес к ревизии № ' + targetRev + '? Текущее состояние сохранится в истории.')) return;
            restoring = btn.disabled = true;
            var runRestore = function (replaceList) {
              var payload = { id: id, rev: targetRev, replace: replaceList };
              if (S.newOpId) payload.opId = S.newOpId();
              return S.restoreFromSnapshot(res, payload).catch(function (e) {
                if (e && e.status === 422 && e.code === 'restore_conflict' && Array.isArray(e.conflicts) && e.conflicts.length) {
                  var desc = e.conflicts.map(function (c) {
                    var cr = c.record || {};
                    var whenC = cr.updatedAt ? (T.ruDate(String(cr.updatedAt).slice(0, 10)) + ' ' + String(cr.updatedAt).slice(11, 16)) : '—';
                    return 'рев. ' + c.rev + ' (' + whenC + (cr.author ? ', автор: ' + cr.author : '') + ')';
                  }).join('; ');
                  if (confirm('Запись уже изменили после открытия истории (' + desc + '). Всё равно вернуть ревизию № ' + targetRev + '?')) {
                    return runRestore(e.conflicts.map(function (c) { return { id: c.id, rev: c.rev }; }));
                  }
                  var cancel = new Error('Восстановление отменено');
                  cancel.cancelled = true;
                  throw cancel;
                }
                throw e;
              });
            };
            runRestore([]).then(function () {
              return S.sync();
            }).then(function () {
              if (root.App && root.App.renderSeq && root.App.renderSeq() !== reportSeq) return;
              S.toast('Версия восстановлена');
              viewReport(id);
            }).catch(function (e) {
              if (e && e.cancelled) {
                if (root.App && root.App.renderSeq && root.App.renderSeq() === reportSeq) { restoring = btn.disabled = false; }
                return;
              }
              if (e.status === 409) {
                histLoaded = false;
                body.textContent = e.message + ' Сверните и снова откройте историю.';
                S.toast(e.message);
                S.sync();
                return;
              }
              if (root.App && root.App.renderSeq && root.App.renderSeq() !== reportSeq) return;
              restoring = btn.disabled = false;
              S.toast(e.message);
            });
          };
        });
      }).catch(function (e) {
        if (root.App && root.App.renderSeq && root.App.renderSeq() !== reportSeq) return;
        body.textContent = 'Не удалось загрузить историю: ' + e.message;
        histLoaded = false;
      });
    });
  }

  V.newSession = newSession;
  V.viewEdit = viewEdit;
  V.viewReport = viewReport;
})(window);
