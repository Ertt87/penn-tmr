/* Экраны полевого обхода групп и промывки навоза. */
(function (root) {
  'use strict';
  var T = root.TMR, S = root.Store, U = root.UI, V = root.Views, C = V._;
  var $ = U.$, $$ = U.$$, esc = U.esc, show = U.show;
  var uid = U.uid;
  var tag = U.tag, options = U.options, bindSelect = U.bindSelect;
  var manureTrays = U.manureTrays;

  var walkEdit = null, walkLimit = 10, walkLastSavedGroup = '', walkPresetGroup = '';
  var manureEdit = null, manureLimit = 10, manureLastSavedGroup = '', manurePresetGroup = '', manureFormGroup = '';
  function setWalkGroup(g) { walkPresetGroup = g || ''; }
  function setManureGroup(g) { manurePresetGroup = g || ''; }
  C.onReset(function () { walkEdit = null; walkPresetGroup = ''; manureEdit = null; manurePresetGroup = ''; manureFormGroup = ''; });

  function viewWalk() {
    if (C.pendingEdit.kind === 'walk') { walkEdit = C.pendingEdit.id; C.pendingEdit = { kind: '', id: '' }; }
    var st = S.settings(), recs = S.walks(), W = st.w, vEl = C.getView();
    var openedBase = S.formBase ? S.formBase() : { dbId: S.state.dbId || '', epoch: String(S.state.epoch || '') };
    var checkBase = function () { return S.formBaseMatches ? S.formBaseMatches(openedBase) : true; };
    if (walkEdit && (!S.state.recs[walkEdit] || S.state.recs[walkEdit].deleted)) walkEdit = null;
    var groupsSeen = st.groups.slice();
    recs.forEach(function (r) { if (r.data.group && groupsSeen.indexOf(r.data.group) < 0) groupsSeen.push(r.data.group); });
    if (C.filters.walk && groupsSeen.indexOf(C.filters.walk) < 0) C.filters.walk = '';

    var initGroup = walkPresetGroup || S.state.lastGroup || '';
    walkPresetGroup = '';
    var draftHasData = function (d) {
      if (!d || typeof d !== 'object') return false;
      if ((T.isNum(d.chewing) && d.chewing > 0) || (T.isNum(d.resting) && d.resting > 0)) return true;
      if (Array.isArray(d.scores) && d.scores.some(function (x) { return T.isNum(x) && x > 0; })) return true;
      return Boolean(T.isNum(d.afterFeedHours) || T.isNum(d.chewsPerBolus) || String(d.comment || '').trim());
    };
    var savedDraft = !walkEdit ? (S.formDraft ? S.formDraft('walk') : S.LS.get('tmr.walkDraft', null)) : null;
    var restoredDraft = false;
    var cur, openedRev = walkEdit ? S.revOf(walkEdit) : undefined, rumHist = [], scoreHist = [];
    if (!walkEdit && draftHasData(savedDraft) &&
        (!initGroup || !savedDraft.group || savedDraft.group === initGroup ||
         confirm('Есть незавершённый обход группы «' + savedDraft.group + '». Продолжить его?'))) {
      cur = {
        date: savedDraft.date || C.getWorkDate('walk'),
        group: savedDraft.group || initGroup || '',
        stage: T.groupTypeFor(savedDraft.group || initGroup || '', st),
        afterFeedHours: T.isNum(savedDraft.afterFeedHours) ? savedDraft.afterFeedHours : null,
        chewing: T.isNum(savedDraft.chewing) ? savedDraft.chewing : null,
        resting: T.isNum(savedDraft.resting) ? savedDraft.resting : null,
        chewsPerBolus: T.isNum(savedDraft.chewsPerBolus) ? savedDraft.chewsPerBolus : null,
        scores: Array.isArray(savedDraft.scores) ? savedDraft.scores.slice(0, 5) : [0, 0, 0, 0, 0],
        comment: savedDraft.comment || '',
        createdAt: savedDraft.createdAt || new Date().toISOString()
      };
      rumHist = Array.isArray(savedDraft.rumHist) ? savedDraft.rumHist.slice() : [];
      scoreHist = Array.isArray(savedDraft.scoreHist) ? savedDraft.scoreHist.slice() : [];
      restoredDraft = true;
    } else {
      cur = walkEdit
        ? JSON.parse(JSON.stringify(S.state.recs[walkEdit].data))
        : {
            date: C.getWorkDate('walk'),
            group: initGroup,
            stage: T.groupTypeFor(initGroup, st),
            afterFeedHours: null,
            chewing: null,
            resting: null,
            chewsPerBolus: null,
            scores: [0, 0, 0, 0, 0],
            comment: '',
            createdAt: new Date().toISOString()
          };
    }
    if (!cur.scores || cur.scores.length !== 5) {
      cur.scores = [0, 1, 2, 3, 4].map(function (i) { return (cur.scores && T.isNum(cur.scores[i])) ? cur.scores[i] : 0; });
    }
    cur.stage = T.groupTypeFor(cur.group, st);
    C.dirtyForm = restoredDraft;
    var walkReady = false;
    var walkArchiveKey = 'walk:' + (walkEdit || 'new') + ':' + openedBase.dbId + ':' + openedBase.epoch;
    var saveWalkDraft = function () {
      var payload = {
        date: cur.date,
        group: cur.group,
        afterFeedHours: cur.afterFeedHours,
        chewing: cur.chewing,
        resting: cur.resting,
        chewsPerBolus: cur.chewsPerBolus,
        scores: Array.isArray(cur.scores) ? cur.scores.slice() : [0, 0, 0, 0, 0],
        comment: cur.comment || '',
        createdAt: cur.createdAt,
        rumHist: rumHist.slice(),
        scoreHist: scoreHist.slice(),
        _archiveKey: walkArchiveKey
      };
      if (walkEdit) {
        if (!checkBase() && draftHasData(payload) && S.archiveFormDraft) {
          S.archiveFormDraft('walk', Object.assign({ editId: walkEdit, openedRev: openedRev }, payload), openedBase);
        }
        return;
      }
      if (S.writeFormDraft) S.writeFormDraft('walk', draftHasData(payload) ? payload : null, openedBase);
      else S.LS.set('tmr.walkDraft', draftHasData(payload) ? payload : null);
    };

    var savedBanner = walkLastSavedGroup
      ? '<div class="insight good" style="margin-bottom:14px;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">' +
        '<span>Обход группы <b>' + esc(walkLastSavedGroup) + '</b> сохранён.</span>' +
        '<a class="btn btn-sm" href="#/group/' + encodeURIComponent(walkLastSavedGroup) + '">Открыть картину по группе →</a></div>'
      : '';
    if (restoredDraft) {
      savedBanner += '<div class="warn-inline" id="w-draft-banner" style="margin-top:0;margin-bottom:14px">' +
        '<span>Восстановлен черновик незавершённого обхода (данные сохраняются в памяти телефона на каждом нажатии).</span>' +
        '<button class="btn btn-sm" type="button" id="w-clear-draft">Сбросить черновик</button></div>';
    }
    walkLastSavedGroup = '';
    var walkArchCnt = S.formDraftArchives ? S.formDraftArchives('walk').length : 0;
    savedBanner = C.goneBanner('walk') +
      (walkArchCnt ? '<p class="small"><a href="#/settings/data">Отложенные черновики обходов (' + walkArchCnt + ')</a></p>' : '') +
      savedBanner;

    var scoreShort = ['водян.', 'жидк.', 'норма', 'плотн.', 'твёрд.'];
    var scoreFull = ['водянистый', 'жидкий', 'оптимум', 'плотный', 'твёрдый'];
    var activeGroupLink = cur.group || S.state.lastGroup || '';

    var initWNorm = T.walkNormsFor(cur.stage, st);
    vEl.innerHTML = '<div class="fade-in"><div class="page-head"><div><h1>Обход группы</h1><p>Подсчёт жвачки у лежащих коров и балльная оценка консистенции навоза (1–5) за один проход по секции.</p></div>' +
      ((activeGroupLink || recs.length) ? '<div class="actions">' +
        (recs.length ? '<button class="btn btn-sm only-phone" type="button" id="w-jump">К записям ↓</button>' : '') +
        (activeGroupLink ? '<a class="btn" href="#/group/' + encodeURIComponent(activeGroupLink) + '">Общая картина по группе</a>' : '') + '</div>' : '') + '</div>' +
      savedBanner +
      '<div class="grid cols"><div><div class="card"><h2>' + (walkEdit ? 'Правка обхода' : 'Новый обход') + '</h2>' +
      '<div class="fields fields-3">' +
      '<label class="field"><span>Дата</span><input type="date" id="w-date" value="' + esc(cur.date) + '"></label>' +
      '<div class="field"><div class="field-top"><span>Группа</span><span class="muted small" id="w-gtype-info">' + esc(C.groupTypeBadge(cur.group, st, 'walk')) + '</span></div><select id="w-group" aria-label="Группа">' + options(st.groups, cur.group, '— группа —', 'новая группа') + '</select></div>' +
      '<label class="field"><span>Часов после раздачи</span><input type="text" inputmode="decimal" data-num="" id="w-hours" value="' + show(cur.afterFeedHours) + '" placeholder="1,5–2"></label>' +
      '</div>' +

      '<div class="sample" style="margin-top:14px">' +
      '<div class="sample-head"><span class="pt">1. Жвачка в стойлах (лежащие коровы)</span><span class="spacer"></span><span class="total" id="w-rum-stat"></span></div>' +
      '<div class="walk-rum-grid">' +
      '<button type="button" class="tap-btn good-tap" id="w-tap-chew"><strong id="w-rum-chew-cnt">0</strong><span>＋ Жуёт</span></button>' +
      '<button type="button" class="tap-btn rest-tap" id="w-tap-rest"><strong id="w-rum-rest-cnt">0</strong><span>＋ Не жуёт</span></button>' +
      '</div>' +
      '<div class="walk-progress"><div class="walk-progress-bar"><i id="w-rum-prog" style="width:0%"></i></div><span class="small muted" id="w-rum-goal"></span></div>' +
      '<div class="walk-ctrl"><span class="small muted">Нажимайте по ходу осмотра; для ориентира достаточно от ' + W.rumCowsMin + '\u00A0коров.</span>' +
      '<div class="actions"><button class="btn btn-sm" type="button" id="w-rum-undo">↶ Отменить</button><button class="btn btn-sm" type="button" id="w-rum-reset">Сброс</button></div></div>' +
      '<details class="more"><summary>Ручной ввод чисел и жеваний на ком</summary>' +
      '<div class="fields fields-3" style="margin-top:10px">' +
      '<label class="field"><span>Жуют, гол.</span><input type="text" inputmode="numeric" data-num="Введите число, например 12" data-rum="chewing" value="' + show(cur.chewing) + '" placeholder="0"></label>' +
      '<label class="field"><span>Не жуют, гол.</span><input type="text" inputmode="numeric" data-num="Введите число, например 8" data-rum="resting" value="' + show(cur.resting) + '" placeholder="0"></label>' +
      '<label class="field"><span>Жеваний на 1 ком</span><input type="text" inputmode="numeric" data-num="Введите число, например 55" id="w-bolus" value="' + show(cur.chewsPerBolus) + '" placeholder="' + T.fmt(initWNorm.bolus[0], 0) + '–' + T.fmt(initWNorm.bolus[1], 0) + '"></label>' +
      '</div></details></div>' +

      '<div class="sample" style="margin-top:12px">' +
      '<div class="sample-head"><span class="pt">2. Консистенция навоза (1–5 баллов)</span><span class="spacer"></span><span class="total" id="w-sc-stat"></span></div>' +
      '<div class="walk-score-grid">' +
      [0, 1, 2, 3, 4].map(function (k) {
        return '<button type="button" class="score-btn sc-' + (k + 1) + '" data-tapsc="' + k + '" title="' + esc(T.MANURE_SCORES[k][1] + ' — ' + T.MANURE_SCORES[k][2]) + '">' +
          '<b>' + (k + 1) + '</b><small>' + scoreShort[k] + '</small><span class="sc-cnt">0</span></button>';
      }).join('') +
      '</div>' +
      '<div class="walk-ctrl"><span class="small muted">Оцените 15–30 свежих куч вдоль прохода.</span>' +
      '<div class="actions"><button class="btn btn-sm" type="button" id="w-sc-undo">↶ Отменить</button><button class="btn btn-sm" type="button" id="w-sc-reset">Сброс</button></div></div>' +
      '<details class="more"><summary>Ручной ввод по баллам и расшифровка 1–5</summary>' +
      '<div class="fields" style="margin-top:10px">' +
      [0, 1, 2, 3, 4].map(function (k) {
        return '<label class="field"><span>Балл ' + (k + 1) + ' (' + scoreFull[k] + ')</span><input type="text" inputmode="numeric" data-num="Введите число, например 5" data-sc="' + k + '" value="' + (cur.scores[k] || '') + '" placeholder="0"></label>';
      }).join('') +
      '</div>' +
      '<ul class="steps small muted" style="margin-top:10px">' +
      T.MANURE_SCORES.map(function (ms) { return '<li><b>' + ms[0] + ' — ' + esc(ms[1]) + ':</b> ' + esc(ms[2]) + '.</li>'; }).join('') +
      '</ul></details></div>' +

      '<label class="field" style="margin-top:12px"><span>Комментарий</span><input type="text" id="w-comment" value="' + esc(cur.comment || '') + '" placeholder="Погода, смена рациона, состояние подстилки…"></label>' +
      '<div class="actions" style="margin-top:14px"><button class="btn btn-primary" type="button" id="w-save">Сохранить</button>' +
      '<button class="btn" type="button" id="w-save-go">Сохранить и к группе</button>' +
      (walkEdit ? '<button class="btn" type="button" id="w-cancel">Отмена</button><button class="btn btn-danger" type="button" id="w-del">Удалить</button>' : '') +
      '</div></div></div>' +
      '<aside><div class="card live"><h2>Получается</h2><div id="w-live"></div></div></aside></div>' +
      '<div class="card" id="w-list-card"></div></div>';

    // После «Сброса» кнопка отмены возвращает прежний счёт, пока не начали считать заново.
    var rumBack = null, scoreBack = null;
    var syncRumControls = function (skipInputs) {
      var cw = T.isNum(cur.chewing) ? Math.max(0, Math.round(cur.chewing)) : 0;
      var rs = T.isNum(cur.resting) ? Math.max(0, Math.round(cur.resting)) : 0;
      var tot = cw + rs;
      $('#w-rum-chew-cnt').textContent = cw;
      $('#w-rum-rest-cnt').textContent = rs;
      $('#w-rum-stat').textContent = tot ? ('всего ' + tot + '\u00A0гол.') : '';
      var pctGoal = Math.min(100, Math.round(tot / Math.max(W.rumCowsMin, 1) * 100));
      $('#w-rum-prog').style.width = pctGoal + '%';
      $('#w-rum-goal').textContent = tot + ' / ' + W.rumCowsMin + '\u00A0гол.';
      if (tot) rumBack = null;
      $('#w-rum-undo').textContent = rumBack ? '↶ Вернуть ' + (rumBack.chewing || 0) + ' / ' + (rumBack.resting || 0) : '↶ Отменить';
      $('#w-rum-undo').disabled = tot <= 0 && !rumBack;
      $('#w-rum-reset').disabled = tot <= 0;
      if (!skipInputs) {
        var inpC = $('[data-rum="chewing"]', vEl), inpR = $('[data-rum="resting"]', vEl);
        U.setNum(inpC, T.isNum(cur.chewing) ? cw : null);
        U.setNum(inpR, T.isNum(cur.resting) ? rs : null);
      }
      if (walkReady) saveWalkDraft();
      live();
    };

    var syncScoreControls = function (skipInputs) {
      var tot = 0, sumPts = 0;
      $$('[data-tapsc]', vEl).forEach(function (btn) {
        var k = +btn.dataset.tapsc;
        var val = T.isNum(cur.scores[k]) ? Math.max(0, Math.round(cur.scores[k])) : 0;
        cur.scores[k] = val;
        tot += val;
        sumPts += val * (k + 1);
        btn.querySelector('.sc-cnt').textContent = val;
        btn.classList.toggle('has-cnt', val > 0);
        if (!skipInputs) {
          U.setNum($('[data-sc="' + k + '"]', vEl), val || null);
        }
      });
      $('#w-sc-stat').textContent = tot ? (tot + '\u00A0леп. · ср. ' + T.fix(sumPts / tot, 2)) : '';
      if (tot) scoreBack = null;
      $('#w-sc-undo').textContent = scoreBack ? '↶ Вернуть ' + scoreBack.scores.reduce(function (a, b) { return a + b; }, 0) : '↶ Отменить';
      $('#w-sc-undo').disabled = tot <= 0 && !scoreBack;
      $('#w-sc-reset').disabled = tot <= 0;
      if (walkReady) saveWalkDraft();
      live();
    };

    // Возврат после «Сброса» относится к прежней группе и дате.
    var dropBacks = function () {
      rumBack = null;
      scoreBack = null;
      syncRumControls(true);
      syncScoreControls(true);
    };

    var renderList = function () {
      var listCard = $('#w-list-card');
      if (!listCard) return;
      var curFiltered = C.filters.walk ? recs.filter(function (r) { return r.data.group === C.filters.walk; }) : recs;
      var curShown = curFiltered.slice(0, walkLimit);
      listCard.innerHTML = '<div class="card-head"><h2>Обходы групп <small>показано ' + curShown.length + ' из ' + curFiltered.length + '</small></h2>' +
        '<div class="actions"><select id="w-fgroup" aria-label="Фильтр по группе">' + options(groupsSeen, C.filters.walk, 'все группы') + '</select>' +
        '<a class="link-pill" style="text-decoration:none" href="#/history/walk">Весь журнал →</a></div></div>' +
        (curShown.length ? '<div class="tbl-wrap"><table><thead>' + C.walkTableHeadHtml(st) + '</thead><tbody>' +
          curShown.map(function (r) { return C.walkTableRowHtml(r, st, 'data-edit', r.id); }).join('') +
          '</tbody></table></div>' +
          (curFiltered.length > curShown.length ? '<button class="btn btn-block" type="button" id="w-more" style="margin-top:10px">Показать ещё (+30, осталось ' + (curFiltered.length - curShown.length) + ')</button>' : '')
          : '<div class="empty"><b>Обходов пока нет</b>Через 1,5–2 часа после раздачи пройдите вдоль секции: посчитайте жвачку у лежащих коров и оцените свежие лепёшки от 1 до 5.</div>');
      $('#w-fgroup').onchange = function (e) { C.filters.walk = e.target.value; walkLimit = 10; renderList(); };
      if ($('#w-more')) $('#w-more').onclick = function () { walkLimit += 30; renderList(); };
      $$('[data-edit]', listCard).forEach(function (b) {
        b.onclick = function () {
          if (C.dirtyForm && !confirm('Есть несохранённые изменения. Перейти к другой записи без сохранения?')) return;
          walkEdit = b.dataset.edit;
          C.forgetGone();
          viewWalk();
          root.scrollTo(0, 0);
        };
      });
    };

    var live = function () {
      var c = T.walkCalc(cur, st), el = $('#w-live');
      if (!c.valid) {
        var hasSome = (T.isNum(cur.chewing) && cur.chewing > 0) || (T.isNum(cur.resting) && cur.resting > 0) || cur.scores.some(function (x) { return x > 0; });
        el.innerHTML = '<p class="' + (hasSome && c.check ? 't-bad' : 'muted') + '" style="margin:0">' +
          esc(hasSome && c.check ? c.check : 'Выберите группу и нажимайте кнопки жвачки или баллов навоза — здесь сразу появится расчёт.') + '</p>';
        return;
      }
      var h = '';
      if (c.hasRum) {
        h += '<div class="dm-big"><b>' + T.fix(c.rumPct, 1) + '\u00A0%</b><small>жуют ' + c.chewing + ' из ' + c.rumTotal + '\u00A0леж. коров</small></div>';
        h += '<div class="live-row"><span>Жвачка (цель ≥ ' + T.fmt(c.rumTarget || W.rumTarget, 0) + '\u00A0%)</span>' + tag(c.rumVerdict) + '</div>';
        if (c.rumLowSample) h += '<p class="small t-warn" style="margin:4px 0 8px">Осмотрено меньше ' + W.rumCowsMin + '\u00A0коров — оценка жвачки ориентировочная.</p>';
      }
      if (c.chewsPerBolus !== null) {
        var bTxt = c.bolusFl === 0 ? 'В норме' : (c.bolusFl === 1 ? 'Выше нормы' : (c.bolusFl === -1 ? 'Ниже нормы' : 'Дефицит жеваний'));
        h += '<div class="live-row"><span>Жеваний на 1 ком</span><span><b>' + T.fmt(c.chewsPerBolus, 0) + '</b> ' + tag(bTxt) + '</span></div>';
      }
      if (c.hasScore) {
        h += '<div class="dm-big" style="margin-top:' + (c.hasRum ? '12px' : '0') + '"><b>' + T.fix(c.scoreAvg, 2) + '</b><small>ср. балл (' + c.scoreTotal + '\u00A0леп., норма ' + T.fmt(c.scoreNorm[0], 1) + '–' + T.fmt(c.scoreNorm[1], 1) + ')</small></div>';
        h += '<div class="live-row"><span>Консистенция</span>' + tag(c.scoreVerdict) + '</div>';
        h += '<div class="live-row"><span>Жидкие (1–2) / Норма (3) / Плотные (4–5)</span><b>' + T.fix(c.loosePct, 0) + ' / ' + T.fix(c.optPct, 0) + ' / ' + T.fix(c.firmPct, 0) + '\u00A0%</b></div>';
        h += '<div style="margin-top:8px">' + U.trayRows([0, 1, 2, 3, 4].map(function (i) {
          return {
            name: (i + 1) + ' балл',
            val: c.scorePct[i],
            lo: null,
            hi: i === 0 ? 10 : (i === 4 ? 15 : null),
            bad: (i === 0 && c.scorePct[0] >= 10) || (i === 4 && c.scorePct[4] >= 15),
            arrow: ''
          };
        })) + '</div>';
        if (c.scoreLowSample) h += '<p class="small t-warn" style="margin:8px 0 0">Оценено меньше ' + W.scoreCowsMin + '\u00A0куч — для надёжности нужно 15–30 лепёшек.</p>';
      }
      h += '<div class="actions" style="margin-top:12px">' +
        '<button class="btn btn-sm" type="button" data-wact="copy">Скопировать</button>' +
        '<button class="btn btn-sm" type="button" data-wact="share">В Telegram</button>' +
        (S.state.info.telegram ? '<button class="btn btn-sm btn-primary" type="button" data-wact="tg">В чат фермы</button>' : '') +
        '</div>';
      el.innerHTML = h;
    };

    $('#w-live').onclick = function (e) {
      var btn = e.target.closest && e.target.closest('[data-wact]');
      if (!btn) return;
      var c = T.walkCalc(cur, st);
      if (!c.valid) return;
      var txt = T.walkSummaryText(cur, c, st);
      var copyTxt = function () {
        U.copyText(txt).then(function (ok) { S.toast(ok ? 'Сводка скопирована' : 'Не удалось скопировать'); });
      };
      var act = btn.dataset.wact;
      if (act === 'copy') copyTxt();
      else if (act === 'share') {
        if (navigator.share) { navigator.share({ text: txt }).catch(function () {}); return; }
        copyTxt();
        location.href = 'tg://msg?text=' + encodeURIComponent(txt);
      } else if (act === 'tg') {
        btn.disabled = true; btn.textContent = 'Отправляю…';
        S.api('/api/telegram', { text: txt })
          .then(function () { S.toast('Обход группы отправлен в чат фермы'); })
          .catch(function (err) { S.toast('Не отправилось: ' + err.message); })
          .then(function () { btn.disabled = false; btn.textContent = 'В чат фермы'; });
      }
    };

    var submitWalk = function (goToGroup) {
      if (!checkBase()) {
        var archivedOk = S.archiveFormDraft ? S.archiveFormDraft('walk', {
          editId: walkEdit || '',
          openedRev: openedRev,
          date: cur.date,
          group: cur.group,
          afterFeedHours: cur.afterFeedHours,
          chewing: cur.chewing,
          resting: cur.resting,
          chewsPerBolus: cur.chewsPerBolus,
          scores: Array.isArray(cur.scores) ? cur.scores.slice() : [0, 0, 0, 0, 0],
          comment: cur.comment || '',
          createdAt: cur.createdAt,
          rumHist: rumHist.slice(),
          scoreHist: scoreHist.slice(),
          _archiveKey: walkArchiveKey
        }, openedBase) : false;
        if (archivedOk) {
          C.dirtyForm = false;
          S.toast('База данных изменилась или была восстановлена. Обход не отправлен в новую базу и отложен в «Настройки» → «Архив для сверки».');
        } else {
          C.dirtyForm = true;
          S.toast('База изменилась, обход не отправлен. Не удалось сохранить черновик в память браузера — скопируйте данные с экрана.');
        }
        return;
      }
      if (U.stopOnBadNum(vEl)) return;
      st = S.settings();
      cur.stage = T.groupTypeFor(cur.group, st);
      var c = T.walkCalc(cur, st);
      if (!c.valid) { S.toast(c.check); return; }
      var same = recs.filter(function (r) { return r.data.date === cur.date && r.data.group === cur.group && r.id !== walkEdit; })[0];
      if (same && !confirm('За ' + T.ruDate(cur.date) + ' по группе «' + cur.group + '» обход уже внесён. Заменить его?')) return;
      var recData = {
        date: cur.date,
        group: cur.group,
        stage: cur.stage,
        afterFeedHours: T.isNum(cur.afterFeedHours) ? cur.afterFeedHours : null,
        chewing: c.hasRum ? c.chewing : null,
        resting: c.hasRum ? c.resting : null,
        chewsPerBolus: T.isNum(cur.chewsPerBolus) ? cur.chewsPerBolus : null,
        scores: c.scores.slice(),
        comment: cur.comment || '',
        createdAt: cur.createdAt || new Date().toISOString()
      };
      if (!walkEdit && cur.date) C.setWorkDate('walk', cur.date);
      var id = walkEdit || (same ? same.id : uid());
      if (same && walkEdit) { same.deleted = true; S.save(same); }
      S.save({ id: id, kind: 'walk', data: recData, rev: openedRev });
      if (!walkEdit) {
        if (S.writeFormDraft) S.writeFormDraft('walk', null, openedBase);
        else S.LS.set('tmr.walkDraft', null);
      }
      walkEdit = null;
      C.forgetGone();
      C.dirtyForm = false;
      S.toast('Обход сохранён');
      if (goToGroup) {
        location.hash = '#/group/' + encodeURIComponent(recData.group);
      } else {
        walkLastSavedGroup = recData.group;
        viewWalk();
        root.scrollTo(0, 0);
      }
    };

    if ($('#w-clear-draft')) $('#w-clear-draft').onclick = function () {
      if (!confirm('Очистить черновик текущего обхода?')) return;
      if (S.writeFormDraft) S.writeFormDraft('walk', null, openedBase);
      else S.LS.set('tmr.walkDraft', null);
      C.dirtyForm = false;
      viewWalk();
    };
    $('#w-date').onchange = function (e) { cur.date = e.target.value; if (!walkEdit && cur.date) C.setWorkDate('walk', cur.date); C.dirtyForm = true; C.forgetGone(); dropBacks(); };
    bindSelect($('#w-group'), 'groups', function (v) {
      cur.group = v; S.state.lastGroup = v; S.LS.set('tmr.lastGroup', v);
      var sCur = S.settings();
      cur.stage = T.groupTypeFor(v, sCur);
      var infoEl = $('#w-gtype-info');
      if (infoEl) infoEl.textContent = C.groupTypeBadge(v, sCur, 'walk');
      var wNormNow = T.walkNormsFor(cur.stage, sCur);
      if ($('#w-bolus')) $('#w-bolus').placeholder = T.fmt(wNormNow.bolus[0], 0) + '–' + T.fmt(wNormNow.bolus[1], 0);
      C.dirtyForm = true;
      dropBacks();
    });
    $('#w-hours').oninput = function (e) { cur.afterFeedHours = U.fieldNum(e.target, cur.afterFeedHours); C.dirtyForm = true; saveWalkDraft(); live(); };

    $('#w-tap-chew').onclick = function () {
      cur.chewing = (T.isNum(cur.chewing) ? Math.max(0, Math.round(cur.chewing)) : 0) + 1;
      if (!T.isNum(cur.resting)) cur.resting = 0;
      rumHist.push('c');
      C.dirtyForm = true;
      syncRumControls(false);
    };
    $('#w-tap-rest').onclick = function () {
      cur.resting = (T.isNum(cur.resting) ? Math.max(0, Math.round(cur.resting)) : 0) + 1;
      if (!T.isNum(cur.chewing)) cur.chewing = 0;
      rumHist.push('r');
      C.dirtyForm = true;
      syncRumControls(false);
    };
    $('#w-rum-undo').onclick = function () {
      if (rumBack) {
        cur.chewing = rumBack.chewing; cur.resting = rumBack.resting; rumHist = rumBack.hist;
        C.dirtyForm = true;
        syncRumControls(false);
        return;
      }
      var last = rumHist.pop();
      if (last === 'c' && cur.chewing > 0) cur.chewing -= 1;
      else if (last === 'r' && cur.resting > 0) cur.resting -= 1;
      else if (cur.resting > 0) cur.resting -= 1;
      else if (cur.chewing > 0) cur.chewing -= 1;
      C.dirtyForm = true;
      syncRumControls(false);
    };
    $('#w-rum-reset').onclick = function () {
      rumBack = { chewing: cur.chewing, resting: cur.resting, hist: rumHist };
      cur.chewing = null; cur.resting = null; rumHist = [];
      C.dirtyForm = true;
      syncRumControls(false);
    };
    $$('[data-rum]', vEl).forEach(function (inp) {
      inp.oninput = function () {
        cur[inp.dataset.rum] = U.fieldNum(inp, cur[inp.dataset.rum]);
        rumHist = [];
        C.dirtyForm = true;
        syncRumControls(true);
      };
    });
    $('#w-bolus').oninput = function (e) { cur.chewsPerBolus = U.fieldNum(e.target, cur.chewsPerBolus); C.dirtyForm = true; saveWalkDraft(); live(); };

    $$('[data-tapsc]', vEl).forEach(function (btn) {
      btn.onclick = function () {
        var k = +btn.dataset.tapsc;
        cur.scores[k] = (cur.scores[k] || 0) + 1;
        scoreHist.push(k);
        C.dirtyForm = true;
        syncScoreControls(false);
      };
    });
    $('#w-sc-undo').onclick = function () {
      if (scoreBack) {
        cur.scores = scoreBack.scores; scoreHist = scoreBack.hist;
        C.dirtyForm = true;
        syncScoreControls(false);
        return;
      }
      var k = scoreHist.pop();
      if (k !== undefined && cur.scores[k] > 0) cur.scores[k] -= 1;
      else {
        for (var i = 4; i >= 0; i--) { if (cur.scores[i] > 0) { cur.scores[i] -= 1; break; } }
      }
      C.dirtyForm = true;
      syncScoreControls(false);
    };
    $('#w-sc-reset').onclick = function () {
      scoreBack = { scores: cur.scores, hist: scoreHist };
      cur.scores = [0, 0, 0, 0, 0]; scoreHist = [];
      C.dirtyForm = true;
      syncScoreControls(false);
    };
    $$('[data-sc]', vEl).forEach(function (inp) {
      inp.oninput = function () {
        var v = U.fieldNum(inp, cur.scores[+inp.dataset.sc]);
        cur.scores[+inp.dataset.sc] = T.isNum(v) ? v : 0;
        scoreHist = [];
        C.dirtyForm = true;
        syncScoreControls(true);
      };
    });

    $('#w-comment').oninput = function (e) { cur.comment = e.target.value; C.dirtyForm = true; saveWalkDraft(); };
    $('#w-save').onclick = function () { submitWalk(false); };
    $('#w-save-go').onclick = function () { submitWalk(true); };
    if ($('#w-cancel')) $('#w-cancel').onclick = function () { walkEdit = null; C.dirtyForm = false; viewWalk(); };
    if ($('#w-del')) $('#w-del').onclick = function () {
      if (!checkBase()) { S.toast('База изменилась — удаление из старой формы отменено.'); return; }
      if (!C.removeRec(walkEdit, 'walk')) return;
      walkEdit = null; C.dirtyForm = false; viewWalk(); root.scrollTo(0, 0);
    };
    C.bindGone(viewWalk);
    if ($('#w-jump')) $('#w-jump').onclick = function () { var c2 = $('#w-list-card'); if (c2) c2.scrollIntoView({ behavior: 'smooth' }); };

    renderList();
    syncRumControls(false);
    syncScoreControls(false);
    walkReady = true;
  }

  // ------------------------------------------------------------ промывка навоза
  function viewManure() {
    if (C.pendingEdit.kind === 'manure') { manureEdit = C.pendingEdit.id; C.pendingEdit = { kind: '', id: '' }; }
    var st = S.settings(), recs = S.manures(), M = st.m, vEl = C.getView();
    var openedBase = S.formBase ? S.formBase() : { dbId: S.state.dbId || '', epoch: String(S.state.epoch || '') };
    var checkBase = function () { return S.formBaseMatches ? S.formBaseMatches(openedBase) : true; };
    if (manureEdit && (!S.state.recs[manureEdit] || S.state.recs[manureEdit].deleted)) manureEdit = null;
    var groupsSeen = st.groups.slice();
    recs.forEach(function (r) { if (r.data.group && groupsSeen.indexOf(r.data.group) < 0) groupsSeen.push(r.data.group); });
    if (C.filters.manure && groupsSeen.indexOf(C.filters.manure) < 0) C.filters.manure = '';

    // manureFormGroup держит группу формы до ухода с экрана: после сохранения и при перерисовке она не меняется на прежнюю.
    var preset = manurePresetGroup;
    var initGroup = manurePresetGroup || manureFormGroup || S.state.lastGroup || '';
    manurePresetGroup = '';
    var draft = manureEdit ? null : (S.formDraft ? S.formDraft('manure') : S.LS.get('tmr.manureDraft', null));
    if (draft && !Array.isArray(draft.w)) draft = null;
    // Черновик другой группы в выбранную не подставляем.
    if (draft && preset && draft.group !== preset &&
        !confirm('Есть черновик промывки: группа «' + (draft.group || 'не выбрана') + '» за ' + T.ruDate(draft.date) +
          '. Продолжить его? «Отмена» — новая запись, черновик заменится, когда начнёте ввод.')) draft = null;
    if (!manureEdit) manureFormGroup = draft ? draft.group : initGroup;
    var cur = manureEdit ? JSON.parse(JSON.stringify(S.state.recs[manureEdit].data)) : (draft ? {
      date: draft.date || C.getWorkDate('manure'), group: draft.group || '', w: draft.w.slice(0, 3),
      cows: draft.cows, starch: draft.starch, comment: draft.comment || '', marks: Object.assign({}, draft.marks || {})
    } : { date: C.getWorkDate('manure'), group: initGroup, w: [null, null, null], marks: {} });
    var openedRev = manureEdit ? S.revOf(manureEdit) : undefined;
    cur.w = cur.w || [null, null, null]; cur.marks = cur.marks || {};
    C.dirtyForm = Boolean(draft);
    var ownDraft = Boolean(draft);
    var manureArchiveKey = 'manure:' + (manureEdit || 'new') + ':' + openedBase.dbId + ':' + openedBase.epoch;
    var changed = function () {
      C.dirtyForm = true;
      var has = cur.w.some(T.isNum) || T.isNum(cur.cows) || T.isNum(cur.starch) || Boolean(String(cur.comment || '').trim()) ||
        Object.keys(cur.marks).some(function (k) { return cur.marks[k]; });
      if (manureEdit) {
        if (!checkBase() && has && S.archiveFormDraft) {
          S.archiveFormDraft('manure', { editId: manureEdit, openedRev: openedRev, cur: cur, _archiveKey: manureArchiveKey }, openedBase);
        }
        return;
      }
      if (has) {
        var payload = Object.assign({}, cur, { _archiveKey: manureArchiveKey });
        if (S.writeFormDraft) S.writeFormDraft('manure', payload, openedBase);
        else S.LS.set('tmr.manureDraft', cur);
      } else if (ownDraft) {
        if (S.writeFormDraft) S.writeFormDraft('manure', null, openedBase);
        else S.LS.set('tmr.manureDraft', null);
      }
      ownDraft = has;
    };

    var savedBanner = manureLastSavedGroup
      ? '<div class="insight good" style="margin-bottom:14px;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">' +
        '<span>Промывка по группе <b>' + esc(manureLastSavedGroup) + '</b> сохранена.</span>' +
        '<a class="btn btn-sm" href="#/group/' + encodeURIComponent(manureLastSavedGroup) + '">Открыть картину по группе →</a></div>'
      : '';
    manureLastSavedGroup = '';
    var activeGroupLink = cur.group || S.state.lastGroup || '';

    vEl.innerHTML = '<div class="fade-in"><div class="page-head"><div><h1>Промывка навоза</h1><p>Одна сборная проба на группу. Остаток с каждого сита отжать и взвесить.</p></div>' +
      ((activeGroupLink || recs.length) ? '<div class="actions">' +
        (recs.length ? '<button class="btn btn-sm only-phone" type="button" id="m-jump">К записям ↓</button>' : '') +
        (activeGroupLink ? '<a class="btn" href="#/group/' + encodeURIComponent(activeGroupLink) + '">Общая картина по группе</a>' : '') + '</div>' : '') + '</div>' +
      C.goneBanner('manure') + savedBanner +
      (S.formDraftArchives && S.formDraftArchives('manure').length ? '<p class="small"><a href="#/settings/data">Отложенные черновики промывки (' + S.formDraftArchives('manure').length + ')</a></p>' : '') +
      (draft ? U.draftBanner('m-draft', 'промывка, ' + (cur.group || 'группа не выбрана') + ' за ' + T.ruDate(cur.date)) : '') +
      '<div class="grid cols"><div><div class="card"><h2>' + (manureEdit ? 'Правка записи' : 'Новая промывка') + '</h2><div class="fields">' +
      '<label class="field"><span>Дата</span><input type="date" id="m-date" value="' + esc(cur.date) + '"></label>' +
      '<div class="field"><div class="field-top"><span>Группа</span><span class="muted small" id="m-gtype-info">' + esc(C.groupTypeBadge(cur.group, st, 'manure')) + '</span></div><select id="m-group" aria-label="Группа">' + options(st.groups, cur.group, '— группа —', 'новая группа') + '</select></div>' +
      '<label class="field"><span>Коров в пробе</span><input type="text" inputmode="numeric" data-num="Введите число, например 10" id="m-cows" value="' + show(cur.cows) + '" placeholder="10–12"></label>' +
      '<label class="field"><span>Крахмал в навозе, %</span><input type="text" inputmode="decimal" data-num="" id="m-starch" value="' + show(cur.starch) + '" placeholder="лаборатория"></label></div>' +
      '<div class="sample" style="margin-top:14px"><div class="sample-head"><span class="pt">Остаток на ситах, г</span><span class="spacer"></span><span class="total" id="m-total"></span></div>' +
      '<div class="sieves s3">' + [0, 1, 2].map(function (k) {
        return '<label class="sv"><span>' + ['верхнее', 'среднее', 'нижнее'][k] + '<br>' + esc(M.sieves[k] || '') + '</span><input type="text" inputmode="decimal" enterkeyhint="' + (k < 2 ? 'next' : 'done') + '" data-num="" data-w="' + k + '" value="' + show(cur.w[k]) + '" autocomplete="off"><span class="pct"></span></label>';
      }).join('') + '</div></div>' +
      '<div class="field" style="margin-top:6px"><span>Что видно на ситах</span><div class="marks">' + T.MARKS.map(function (m) {
        return '<label class="mark' + (cur.marks[m[0]] ? ' is-on' : '') + '"><input type="checkbox" data-mark="' + m[0] + '"' + (cur.marks[m[0]] ? ' checked' : '') + '>' + m[1] + '</label>';
      }).join('') + '</div></div>' +
      '<label class="field" style="margin-top:12px"><span>Комментарий</span><input type="text" id="m-comment" value="' + esc(cur.comment || '') + '"></label>' +
      '<div class="actions" style="margin-top:14px"><button class="btn btn-primary" type="button" id="m-save">Сохранить</button>' +
      '<button class="btn" type="button" id="m-save-go">Сохранить и к группе</button>' +
      (manureEdit ? '<button class="btn" type="button" id="m-cancel">Отмена</button><button class="btn btn-danger" type="button" id="m-del">Удалить</button>' : '') + '</div></div></div>' +
      '<aside><div class="card live"><h2>Получается</h2><div id="m-live"></div></div></aside></div>' +
      '<div class="card" id="m-list-card"></div></div>';

    var renderList = function () {
      var listCard = $('#m-list-card');
      if (!listCard) return;
      var curFiltered = C.filters.manure ? recs.filter(function (r) { return r.data.group === C.filters.manure; }) : recs;
      var curShown = curFiltered.slice(0, manureLimit);
      listCard.innerHTML = '<div class="card-head"><h2>Промывки <small>показано ' + curShown.length + ' из ' + curFiltered.length + '</small></h2>' +
        '<div class="actions"><select id="m-fgroup" aria-label="Фильтр по группе">' + options(groupsSeen, C.filters.manure, 'все группы') + '</select>' +
        '<a class="link-pill" style="text-decoration:none" href="#/history/manure">Весь журнал →</a></div></div>' +
        (curShown.length ? '<div class="tbl-wrap"><table><thead>' + C.manureTableHeadHtml(st) + '</thead><tbody>' +
          curShown.map(function (r) { return C.manureTableRowHtml(r, st, 'data-edit', r.id); }).join('') +
          '</tbody></table></div>' +
          (curFiltered.length > curShown.length ? '<button class="btn btn-block" type="button" id="m-more" style="margin-top:10px">Показать ещё (+30, осталось ' + (curFiltered.length - curShown.length) + ')</button>' : '')
          : '<div class="empty"><b>Промывок пока нет</b>Возьмите навоз от 10–12 коров группы, промойте до чистой воды, отожмите и взвесьте остаток с каждого сита.</div>');
      $('#m-fgroup').onchange = function (e) { C.filters.manure = e.target.value; manureLimit = 10; renderList(); };
      if ($('#m-more')) $('#m-more').onclick = function () { manureLimit += 30; renderList(); };
      $$('[data-edit]', listCard).forEach(function (b) {
        b.onclick = function () {
          if (C.dirtyForm && !confirm('Есть несохранённые изменения. Перейти к другой записи без сохранения?')) return;
          manureEdit = b.dataset.edit;
          C.forgetGone();
          viewManure();
          root.scrollTo(0, 0);
        };
      });
    };

    var live = function () {
      var c = T.manureCalc(cur, st), el = $('#m-live'), pcts = $$('.s3 .pct', vEl);
      pcts.forEach(function (p, k) {
        p.textContent = c.valid ? T.fix(c.p[k], 1) + '\u00A0%' + (c.fl[k] ? (c.fl[k] > 0 ? ' ↑' : ' ↓') : '') : '';
        p.className = 'pct' + (c.valid ? (c.fl[k] ? ' bad' : ' good') : '');
      });
      $('#m-total').textContent = c.valid ? 'всего ' + T.fmt(c.total, 1) + '\u00A0г' : '';
      if (!c.valid) {
        var hasW = cur.w.every(T.isNum);
        el.innerHTML = '<p class="' + (hasW && c.check ? 't-bad' : 'muted') + '" style="margin:0">' +
          esc(hasW && c.check ? c.check : 'Введите массы остатка на трёх ситах — здесь появятся доли и оценка.') + '</p>';
        return;
      }
      el.innerHTML = manureTrays(c, st) + '<div style="margin-top:12px"><div class="live-row"><span>Оценка</span>' + tag(c.verdict) + '</div>' +
        (T.isNum(cur.starch) ? '<div class="live-row"><span>Крахмал</span><b class="t-' + (c.starchHigh ? 'bad' : 'good') + '">' + T.fmt(cur.starch, 1) + '\u00A0%</b></div>' : '') +
        (c.marks.length ? '<div class="live-row"><span>На ситах</span><span>' + esc(c.marks.join(', ')) + '</span></div>' : '') + '</div>' +
        '<p class="small muted" style="margin:10px 0 0">Хорошо, когда больше половины остатка на нижнем сите: значит, корм в рубце перетёрт и переварен.</p>';
    };

    var submitManure = function (goToGroup) {
      if (!checkBase()) {
        var archivedOk = S.archiveFormDraft ? S.archiveFormDraft('manure', {
          editId: manureEdit || '',
          openedRev: openedRev,
          cur: JSON.parse(JSON.stringify(cur)),
          _archiveKey: manureArchiveKey
        }, openedBase) : false;
        if (archivedOk) {
          C.dirtyForm = false;
          S.toast('База данных изменилась или была восстановлена. Промывка не отправлена в новую базу и отложена в «Настройки» → «Архив для сверки».');
        } else {
          C.dirtyForm = true;
          S.toast('База изменилась, промывка не отправлена. Не удалось сохранить черновик в память браузера — скопируйте данные с экрана.');
        }
        return;
      }
      if (U.stopOnBadNum(vEl)) return;
      var c = T.manureCalc(cur, st);
      if (!c.valid) { S.toast(c.check); return; }
      var same = recs.filter(function (r) { return r.data.date === cur.date && r.data.group === cur.group && r.id !== manureEdit; })[0];
      if (same && !confirm('За ' + T.ruDate(cur.date) + ' по группе «' + cur.group + '» промывка уже внесена. Заменить её?')) return;
      var id = manureEdit || (same ? same.id : uid());
      if (!manureEdit && cur.date) C.setWorkDate('manure', cur.date);
      if (same && manureEdit) { same.deleted = true; S.save(same); }
      S.save({ id: id, kind: 'manure', data: cur, rev: openedRev });
      if (!manureEdit) {
        if (S.writeFormDraft) S.writeFormDraft('manure', null, openedBase);
        else S.LS.set('tmr.manureDraft', null);
      }
      manureEdit = null;
      C.forgetGone();
      C.dirtyForm = false;
      S.toast('Сохранено');
      if (goToGroup) {
        location.hash = '#/group/' + encodeURIComponent(cur.group);
      } else {
        manureLastSavedGroup = cur.group;
        viewManure();
        root.scrollTo(0, 0);
      }
    };

    $('#m-date').onchange = function (e) { cur.date = e.target.value; if (!manureEdit && cur.date) C.setWorkDate('manure', cur.date); C.forgetGone(); changed(); live(); };
    bindSelect($('#m-group'), 'groups', function (v) {
      cur.group = v; S.state.lastGroup = v; S.LS.set('tmr.lastGroup', v);
      if (!manureEdit) manureFormGroup = v;
      var mInfo = $('#m-gtype-info');
      if (mInfo) mInfo.textContent = C.groupTypeBadge(v, S.settings(), 'manure');
      changed(); live();
    });
    $('#m-cows').oninput = function (e) { cur.cows = U.fieldNum(e.target, cur.cows); changed(); live(); };
    $('#m-starch').oninput = function (e) { cur.starch = U.fieldNum(e.target, cur.starch); changed(); live(); };
    $('#m-comment').oninput = function (e) { cur.comment = e.target.value; changed(); };
    $$('[data-w]', vEl).forEach(function (inp, k, arr) {
      inp.oninput = function () { cur.w[+inp.dataset.w] = U.fieldNum(inp, cur.w[+inp.dataset.w]); changed(); live(); };
      inp.onkeydown = function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          if (U.isBadNum(inp)) { U.stopOnBadNum(inp.parentNode); return; }
          if (arr[k + 1]) { arr[k + 1].focus(); arr[k + 1].select(); } else $('#m-save').focus();
        }
      };
    });
    $$('[data-mark]', vEl).forEach(function (cb) {
      cb.onchange = function () { cur.marks[cb.dataset.mark] = cb.checked; cb.parentNode.classList.toggle('is-on', cb.checked); changed(); live(); };
    });
    $('#m-save').onclick = function () { submitManure(false); };
    $('#m-save-go').onclick = function () { submitManure(true); };
    if ($('#m-cancel')) $('#m-cancel').onclick = function () { manureEdit = null; C.dirtyForm = false; viewManure(); };
    if ($('#m-del')) $('#m-del').onclick = function () {
      if (!checkBase()) { S.toast('База изменилась — удаление из старой формы отменено.'); return; }
      if (!C.removeRec(manureEdit, 'manure')) return;
      manureEdit = null; C.dirtyForm = false; viewManure(); root.scrollTo(0, 0);
    };
    C.bindGone(viewManure);
    if ($('#m-draft-del')) $('#m-draft-del').onclick = function () {
      if (!confirm('Удалить черновик промывки?')) return;
      if (S.writeFormDraft) S.writeFormDraft('manure', null, openedBase);
      else S.LS.set('tmr.manureDraft', null);
      C.dirtyForm = false;
      viewManure();
    };
    if ($('#m-jump')) $('#m-jump').onclick = function () { var c = $('#m-list-card'); if (c) c.scrollIntoView({ behavior: 'smooth' }); };
    renderList();
    live();
  }

  V.setWalkGroup = setWalkGroup;
  V.setManureGroup = setManureGroup;
  V.viewWalk = viewWalk;
  V.viewManure = viewManure;
})(window);
