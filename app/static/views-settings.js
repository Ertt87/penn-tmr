/* Экран настроек: группы, корма, миксеры, Kepler, бэкапы, Excel, корзина. */
(function (root) {
  'use strict';
  var T = root.TMR, S = root.Store, U = root.UI, V = root.Views, C = V._;
  var $ = U.$, $$ = U.$$, esc = U.esc, num = U.num, show = U.show;
  var todayIso = U.todayIso;
  var options = U.options;

  var keplerDirCache = null, keplerDraftMap = null;
  var lastUpdateCheck = null;
  var feedEditIdx = -1, groupEditIdx = -1, mixerEditIdx = -1;
  var settingsTab = 'farm';
  var grpSearch = '', feedSearch = '', kpSearch = '', kpFilter = 'all';
  function setSettingsTab(t) { if (/^(farm|integrations|norms|data)$/.test(t)) settingsTab = t; }
  C.onReset(function () { keplerDraftMap = null; feedEditIdx = -1; groupEditIdx = -1; mixerEditIdx = -1; });

  function viewSettings() {
    var st = S.settings(), vEl = C.getView();
    if (groupEditIdx >= st.groups.length) groupEditIdx = -1;
    if (mixerEditIdx >= st.mixers.length) mixerEditIdx = -1;
    if (feedEditIdx >= st.feeds.length) feedEditIdx = -1;
    var chipList = function (key, title, hint) {
      return '<div class="card"><h2>' + title + '</h2><div class="chips">' + (st[key].length ? st[key].map(function (v, i) {
        return '<span class="chip">' + esc(v) + '<button type="button" data-rm="' + key + ':' + i + '" aria-label="Убрать ' + esc(v) + '">×</button></span>';
      }).join('') : '<span class="muted small">' + hint + '</span>') +
        '</div><div class="add-row"><input type="text" data-add="' + key + '" placeholder="Добавить…"><button class="btn" type="button" data-addbtn="' + key + '">Добавить</button></div></div>';
    };
    var groupsCardHtml = function () {
      var grpQuery = grpSearch.trim().toLowerCase();
      return '<div class="card"><h2>Группы стада <small>' + st.groups.length + '</small></h2>' +
        (st.groups.length > 8 ? '<input type="text" class="inline-search" id="grp-search" value="' + esc(grpSearch) + '" placeholder="Поиск группы…" autocomplete="off" aria-label="Поиск группы">' : '') +
        (st.groups.length ? '<div class="group-cfg-grid" id="grp-cfg-list">' + st.groups.map(function (g, i) {
          var curGt = T.groupTypeFor(g, st);
          var gTypeLbl = T.GROUP_TYPE_LABEL[curGt] || '';
          var hiddenAttr = (grpQuery && groupEditIdx !== i && g.toLowerCase().indexOf(grpQuery) < 0 && gTypeLbl.toLowerCase().indexOf(grpQuery) < 0) ? ' hidden' : '';
          if (groupEditIdx === i) {
            return '<div class="group-cfg-row is-editing" data-gsearch="' + esc((g + ' ' + gTypeLbl).toLowerCase()) + '"><div class="cfg-edit-row">' +
              '<input type="text" id="ge-name" value="' + esc(g) + '" placeholder="Название группы" aria-label="Название группы">' +
              '<select id="ge-type" aria-label="Тип группы">' +
              T.GROUP_TYPES.map(function (tp) { return '<option value="' + tp[0] + '"' + (tp[0] === curGt ? ' selected' : '') + '>' + esc(tp[1]) + '</option>'; }).join('') +
              '</select>' +
              '<div class="actions"><button class="btn btn-sm btn-primary" type="button" id="ge-save">Сохранить</button><button class="btn btn-sm" type="button" id="ge-cancel">Отмена</button></div>' +
              '</div></div>';
          }
          return '<div class="group-cfg-row" data-gsearch="' + esc((g + ' ' + gTypeLbl).toLowerCase()) + '"' + hiddenAttr + '><span class="group-cfg-name">' + esc(g) + '</span>' +
            '<div class="group-cfg-acts"><select data-gtype="' + esc(g) + '" aria-label="Тип группы ' + esc(g) + '">' +
            T.GROUP_TYPES.map(function (tp) { return '<option value="' + tp[0] + '"' + (tp[0] === curGt ? ' selected' : '') + '>' + esc(tp[1]) + '</option>'; }).join('') +
            '</select><button class="btn btn-sm" type="button" data-editgrp="' + i + '">Изм.</button>' +
            '<button class="btn btn-sm btn-danger" type="button" data-rm="groups:' + i + '" aria-label="Убрать ' + esc(g) + '">×</button></div></div>';
        }).join('') + '</div>' : '<p class="muted small" style="margin:0 0 10px">Добавьте группы коров и молодняка и выберите возраст / статус — нормы сит, остатков и навоза подставятся автоматически.</p>') +
        '<div class="add-row" style="flex-wrap:wrap"><input type="text" id="g-add-inp" placeholder="Новая группа…">' +
        '<select id="g-add-type" aria-label="Тип новой группы" style="width:auto;min-width:130px">' + T.GROUP_TYPES.map(function (tp) { return '<option value="' + tp[0] + '"' + (tp[0] === 'lact' ? ' selected' : '') + '>' + esc(tp[1]) + '</option>'; }).join('') + '</select>' +
        '<button class="btn" type="button" id="g-add-btn">Добавить</button></div></div>';
    };
    var mixersCardHtml = function () {
      var specs = st.mixerSpecs || {};
      return '<div class="card"><h2>Миксеры <small>' + st.mixers.length + ' · вертикальные</small></h2>' +
        (st.mixers.length ? '<div class="group-cfg-grid">' + st.mixers.map(function (m, i) {
          var sp = specs[m];
          var vol = sp ? (typeof sp === 'number' ? sp : sp.volumeM3) : null;
          var maxKg = (sp && typeof sp === 'object') ? sp.maxKg : null;
          if (mixerEditIdx === i) {
            return '<div class="group-cfg-row is-editing"><div class="cfg-edit-row">' +
              '<input type="text" id="me-name" value="' + esc(m) + '" placeholder="Название миксера" aria-label="Название миксера">' +
              '<input type="text" inputmode="decimal" id="me-vol" data-num="Введите объём числом, например 18" class="mixer-vol-inp" value="' + show(vol) + '" placeholder="м³" aria-label="Объём в м³">' +
              '<input type="text" inputmode="numeric" id="me-max" data-num="Введите кг числом, например 9000" class="mixer-vol-inp" value="' + show(maxKg) + '" placeholder="макс. кг" aria-label="Макс. загрузка в кг">' +
              '<div class="actions"><button class="btn btn-sm btn-primary" type="button" id="me-save">Сохранить</button><button class="btn btn-sm" type="button" id="me-cancel">Отмена</button></div>' +
              '</div></div>';
          }
          return '<div class="group-cfg-row"><span class="group-cfg-name">' + esc(m) + '</span>' +
            '<div class="group-cfg-acts"><label class="mixer-vol-wrap"><input type="text" inputmode="decimal" class="mixer-vol-inp" data-num="Введите объём числом, например 18" data-mvol="' + esc(m) + '" value="' + show(vol) + '" placeholder="объём" aria-label="Объём ' + esc(m) + ' в м³"><span class="muted small">м³</span></label>' +
            '<label class="mixer-vol-wrap"><input type="text" inputmode="numeric" class="mixer-vol-inp" data-num="Введите кг числом, например 9000" data-mmax="' + esc(m) + '" value="' + show(maxKg) + '" placeholder="макс. кг" aria-label="Макс. загрузка ' + esc(m) + ' в кг"><span class="muted small">кг</span></label>' +
            '<button class="btn btn-sm" type="button" data-editmix="' + i + '">Изм.</button>' +
            '<button class="btn btn-sm btn-danger" type="button" data-rm="mixers:' + i + '" aria-label="Убрать ' + esc(m) + '">×</button></div></div>';
        }).join('') + '</div>' : '<p class="muted small" style="margin:0 0 10px">Добавьте вертикальные смесители, их объём (м³) и макс. загрузку (кг) — приложение рассчитает % загрузки бункера (макс. масса подтягивается и из Kepler).</p>') +
        '<div class="add-row" style="flex-wrap:wrap"><input type="text" id="m-add-inp" placeholder="Новый миксер…">' +
        '<input type="text" inputmode="decimal" id="m-add-vol" data-num="Введите объём числом, например 18" class="mixer-vol-inp" placeholder="Объём, м³" aria-label="Объём нового миксера в м³">' +
        '<input type="text" inputmode="numeric" id="m-add-max" data-num="Введите кг числом, например 9000" class="mixer-vol-inp" placeholder="Макс. кг" aria-label="Макс. загрузка нового миксера в кг">' +
        '<button class="btn" type="button" id="m-add-btn">Добавить</button></div>' +
        '<p class="small muted" style="margin:8px 0 0">Норма загрузки вертикальных миксеров: <b>40–85 %</b> (оптимум 60–85 %; &lt; 30 % недогруз, 30–40 % малый замес, 85–95 % на пределе, &gt; 95 % перегруз). Источники: ' + esc(T.VERTICAL_MIXER_FILL_SOURCE) + '.</p></div>';
    };
    var pFields = function (arr) {
      return '<div class="fields">' + arr.map(function (p) {
        return '<label class="field"><span>' + p[1] + '</span><input type="text" inputmode="decimal" data-num="" data-p="' + p[0] + '" value="' + show(st.p[p[0]]) + '"></label>';
      }).join('') + '</div>';
    };
    var P_SIFT = [['cvTarget', 'Цель CV, не более, %'], ['cvLimit', 'Допустимый CV, не более, %'], ['nMin', 'Минимум проб для оценки'], ['nRec', 'Рекомендуемое число проб'],
      ['sortThr', 'Порог сортировки, п.п.'], ['pefMin', 'Крупнее 4 мм, мин, %'], ['pefMax', 'Крупнее 4 мм, макс, %'], ['peMin', 'peNDF, мин, % СВ'], ['peMax', 'peNDF, макс, % СВ'],
      ['wMin', 'Навеска пробы, мин, г'], ['wMax', 'Навеска пробы, макс, г']];
    var P_MIXER = [['mixerFillMinBad', 'Верт. миксер: недогруз <, %'], ['mixerFillMinWarn', 'Верт. миксер: малый замес <, %'],
      ['mixerFillMaxOk', 'Верт. миксер: норма до, %'], ['mixerFillMaxWarn', 'Верт. миксер: перегруз >, %']];
    var P_REF = [['refMin', 'Остатки (дойные), от, %'], ['refMax', 'Остатки (дойные), до, %'],
      ['refFreshMin', 'Остатки (новотельные), от, %'], ['refFreshMax', 'Остатки (новотельные), до, %'],
      ['refDryMin', 'Остатки (сух 1), от, %'], ['refDryMax', 'Остатки (сух 1), до, %'],
      ['refDry2Min', 'Остатки (сух 2), от, %'], ['refDry2Max', 'Остатки (сух 2), до, %'],
      ['refHeif3Min', 'Остатки (телята 3–6 мес.), от, %'], ['refHeif3Max', 'Остатки (телята 3–6 мес.), до, %'],
      ['refHeif6Min', 'Остатки (мол. 6–9 мес.), от, %'], ['refHeif6Max', 'Остатки (мол. 6–9 мес.), до, %'],
      ['refHeif9Min', 'Остатки (мол. 9–12 мес.), от, %'], ['refHeif9Max', 'Остатки (мол. 9–12 мес.), до, %'],
      ['refHeif12Min', 'Остатки (тёлки > 12 мес.), от, %'], ['refHeif12Max', 'Остатки (тёлки > 12 мес.), до, %']];
    var wFields = function (arr) {
      return '<div class="fields">' + arr.map(function (p) {
        return '<label class="field"><span>' + p[1] + '</span><input type="text" inputmode="decimal" data-num="" data-w="' + p[0] + '" value="' + show(st.w[p[0]]) + '"></label>';
      }).join('') + '</div>';
    };
    var W_RUM = [['rumTarget', 'Жвачка (дойные / сух / ≥ 9 м.), ≥, %'], ['rumMin', 'Жвачка (дойные / сух), тревога <, %'], ['rumCowsMin', 'Мин. коров для жвачки'],
      ['rumFreshTarget', 'Жвачка (новотел), цель ≥, %'], ['rumFreshMin', 'Жвачка (новотел), тревога <, %'],
      ['rumHeif3Target', 'Жвачка (3–6 мес.), цель ≥, %'], ['rumHeif3Min', 'Жвачка (3–6 мес.), тревога <, %'],
      ['rumHeif6Target', 'Жвачка (6–9 мес.), цель ≥, %'], ['rumHeif6Min', 'Жвачка (6–9 мес.), тревога <, %'],
      ['bolusMin', 'Жеваний на ком, мин'], ['bolusMax', 'Жеваний на ком, макс'], ['bolusWarn', 'Жеваний на ком, тревога <']];
    var W_SCORE = [['scoreMin', 'Балл навоза (дойные), от'], ['scoreMax', 'Балл навоза (дойные), до'],
      ['scoreFreshMin', 'Балл навоза (новотел), от'], ['scoreFreshMax', 'Балл навоза (новотел), до'],
      ['scoreDryMin', 'Балл навоза (сух 1), от'], ['scoreDryMax', 'Балл навоза (сух 1), до'],
      ['scoreDry2Min', 'Балл навоза (сух 2), от'], ['scoreDry2Max', 'Балл навоза (сух 2), до'],
      ['scoreHeif3Min', 'Навоз (3–6 мес.), от'], ['scoreHeif3Max', 'Навоз (3–6 мес.), до'],
      ['scoreHeif6Min', 'Навоз (6–9 мес.), от'], ['scoreHeif6Max', 'Навоз (6–9 мес.), до'],
      ['scoreHeif9Min', 'Навоз (9–12 мес.), от'], ['scoreHeif9Max', 'Навоз (9–12 мес.), до'],
      ['scoreHeif12Min', 'Навоз (> 12 мес.), от'], ['scoreHeif12Max', 'Навоз (> 12 мес.), до']];
    var W_EXTRA = [['looseMax', 'Макс. жидких 1–2 б. (дойные), %'], ['looseFreshMax', 'Макс. жидких 1–2 б. (новотел), %'],
      ['spreadThr', 'Порог разброса (1–2 и 4–5 б.), %'], ['scoreCowsMin', 'Мин. лепёшек для оценки'], ['lagDays', 'Обход: корм за сколько дней']];
    var own = st.normSets['TMR — свои нормы'];

    var tab = /^(farm|integrations|norms|data)$/.test(settingsTab) ? settingsTab : 'farm';
    var hasActiveInteg = Boolean(S.state.info && (S.state.info.kepler || S.state.info.telegram));
    var settingsTabs = [
      ['farm', 'Хозяйство', '<span class="tab-cnt">' + st.groups.length + '</span>'],
      ['integrations', 'Интеграции', hasActiveInteg ? '<span class="tab-dot" title="Есть активная интеграция"></span>' : ''],
      ['norms', 'Нормы и пороги', ''],
      ['data', 'Данные и профиль', '']
    ];
    var tabBarHtml = '<div class="page-tabs" id="settings-tabs">' + settingsTabs.map(function (t) {
      var on = t[0] === tab;
      return '<button type="button" data-stab="' + t[0] + '"' + (on ? ' class="is-on"' : '') + ' aria-pressed="' + (on ? 'true' : 'false') + '">' + t[1] + t[2] + '</button>';
    }).join('') + '</div>';

    var tabBodyHtml = '';
    if (tab === 'farm') {
      var feedQuery = feedSearch.trim().toLowerCase();
      var feedsHtml = '<div class="card"><h2>Корма и траншеи (СВ) <small>' + st.feeds.length + '</small></h2>' +
        (st.feeds.length > 6 ? '<input type="text" class="inline-search" id="feed-search" value="' + esc(feedSearch) + '" placeholder="Поиск корма или группы…" autocomplete="off" aria-label="Поиск корма">' : '') +
        '<div id="feed-cfg-list">' + (st.feeds.length ? st.feeds.map(function (f, i) {
          var norm = T.dmNormFor(f.crop, f.storage, f, f.group, st);
          var normStr = T.isNum(norm.lo) || T.isNum(norm.hi) ? (T.fmt(norm.lo, 0) + '–' + T.fmt(norm.hi, 0) + '\u00A0%') : '—';
          var isTmrFeed = f.crop === 'Готовый TMR';
          var noSt = isTmrFeed || f.crop === 'Дроблёная солома';
          var fSearchStr = (f.name + ' ' + f.crop + ' ' + (f.group || '')).toLowerCase();
          var fHidden = (feedQuery && feedEditIdx !== i && fSearchStr.indexOf(feedQuery) < 0) ? ' hidden' : '';
          if (feedEditIdx === i) {
            return '<div class="dm-feed-row is-editing" data-fsearch="' + esc(fSearchStr) + '"><div class="dm-feed-edit"><div class="fields">' +
              '<label class="field"><span>Вид корма</span><select id="ef-crop">' + T.DM_CROPS.map(function (c) { return '<option' + (c === f.crop ? ' selected' : '') + '>' + esc(c) + '</option>'; }).join('') + '</select></label>' +
              '<label class="field" id="ef-name-wrap"' + (isTmrFeed ? ' hidden' : '') + '><span>Название</span><input type="text" id="ef-name" value="' + esc(isTmrFeed ? '' : f.name) + '"></label>' +
              '<label class="field" id="ef-storage-wrap"' + (noSt ? ' hidden' : '') + '><span>Хранение</span><select id="ef-storage">' + T.DM_STORAGES.map(function (p) { return '<option value="' + p[0] + '"' + (p[0] === (f.storage || 'bunker') ? ' selected' : '') + '>' + esc(p[1]) + '</option>'; }).join('') + '</select></label>' +
              '<label class="field" id="ef-year-wrap"' + (isTmrFeed ? ' hidden' : '') + '><span>Год закладки</span><select id="ef-year">' + C.yearOptionsHtml(f.harvestYear, '— не указан —') + '</select></label>' +
              '<label class="field" id="ef-group-wrap"' + (!isTmrFeed ? ' hidden' : '') + '><span>Группа стада</span><select id="ef-group">' + options(st.groups, f.group || '', '— группа —') + '</select></label>' +
              '<label class="field"><span>СВ в рационе (Kepler), %</span><input type="text" inputmode="decimal" data-num="" id="ef-rat" value="' + show(f.rationDm) + '" placeholder="34,0"></label>' +
              '<label class="field"><span>Своя норма от, %</span><input type="text" inputmode="decimal" data-num="" id="ef-min" value="' + show(f.minDm) + '" placeholder="по Penn State"></label>' +
              '<label class="field"><span>Своя норма до, %</span><input type="text" inputmode="decimal" data-num="" id="ef-max" value="' + show(f.maxDm) + '" placeholder="по Penn State"></label></div>' +
              '<div class="actions" style="margin-top:10px"><button class="btn btn-sm btn-primary" type="button" id="ef-save">Сохранить</button><button class="btn btn-sm" type="button" id="ef-cancel">Отмена</button></div></div></div>';
          }
          var stLabel = isTmrFeed ? (f.group ? 'готовый TMR · ' + f.group : 'готовый TMR') : (f.crop === 'Дроблёная солома' ? 'сухой корм' : (T.DM_STORAGE_LABEL[f.storage] || f.storage));
          return '<div class="dm-feed-row" data-fsearch="' + esc(fSearchStr) + '"' + fHidden + '><div class="dm-feed-main"><div class="dm-feed-head"><strong>' + esc(f.name) + '</strong>' +
            (!isTmrFeed ? '<select class="dm-year-sel" data-feedyear="' + i + '" aria-label="Год закладки ' + esc(f.name) + '">' + C.yearOptionsHtml(f.harvestYear, '— год —') + '</select>' : '') +
            '</div><div class="muted small">' + esc(f.crop + ' · ' + stLabel) +
            (T.isNum(f.rationDm) ? ' · в рационе ' + T.fix(f.rationDm, 1) + '\u00A0%' : '') +
            ' · норма ' + esc(normStr) + '</div></div>' +
            '<div class="dm-feed-acts"><button class="btn btn-sm" type="button" data-editfeed="' + i + '">Изменить</button>' +
            '<button class="btn btn-sm btn-danger" type="button" data-rmfeed="' + i + '">Убрать</button></div></div>';
        }).join('') : '<p class="muted small" style="margin:0">Добавьте ваши траншеи силоса, сенажа или группы TMR — для каждой можно указать СВ в рационе, а норма Penn State подставится сама.</p>') + '</div>' +
        '<details class="more"><summary>Добавить корм / траншею или TMR</summary><div class="fields" style="margin-top:10px">' +
        '<label class="field"><span>Вид корма</span><select id="nf-crop">' + T.DM_CROPS.map(function (c) { return '<option>' + esc(c) + '</option>'; }).join('') + '</select></label>' +
        '<label class="field" id="nf-name-wrap"><span>Название</span><input type="text" id="nf-name" placeholder="Траншея 2 — кук. силос"></label>' +
        '<label class="field" id="nf-storage-wrap"><span>Хранение</span><select id="nf-storage">' + T.DM_STORAGES.map(function (p) { return '<option value="' + p[0] + '">' + esc(p[1]) + '</option>'; }).join('') + '</select></label>' +
        '<label class="field" id="nf-year-wrap"><span>Год закладки</span><select id="nf-year">' + C.yearOptionsHtml(new Date().getFullYear(), '— не указан —') + '</select></label>' +
        '<label class="field" id="nf-group-wrap" hidden><span>Группа стада</span><select id="nf-group">' + options(st.groups, st.groups[0] || '', '— группа —') + '</select></label>' +
        '<label class="field"><span>СВ в рационе (Kepler), %</span><input type="text" inputmode="decimal" data-num="" id="nf-rat" placeholder="34,0"></label>' +
        '<label class="field"><span>Своя норма от, %</span><input type="text" inputmode="decimal" data-num="" id="nf-min" placeholder="по Penn State"></label>' +
        '<label class="field"><span>Своя норма до, %</span><input type="text" inputmode="decimal" data-num="" id="nf-max" placeholder="по Penn State"></label></div>' +
        '<div class="actions" style="margin-top:10px"><button class="btn btn-primary" type="button" id="nf-add">Добавить корм</button></div></details></div>';
      tabBodyHtml = '<div class="grid cols-2">' + groupsCardHtml() + mixersCardHtml() + '</div>' +
        feedsHtml +
        '<div class="grid cols-2">' + chipList('opers', 'Операторы', 'Кто готовит корм.') + chipList('users', 'Кто вносит данные', 'Имена появляются при первом входе.') + '</div>';
    } else if (tab === 'integrations') {
      var phoneAccessHtml = (function () {
        var info = S.state.info || {}, addrs = info.addrs || [], port = info.port;
        var out = '';
        if (addrs.length) {
          out += '<p style="margin:0 0 8px">Откройте на телефоне в той же сети Wi-Fi:</p><ul style="margin:0 0 10px;padding-left:20px">';
          addrs.forEach(function (a) {
            var safeUrl = /^https?:\/\//i.test(String(a.url || '')) ? String(a.url) : '';
            if (!safeUrl) return;
            out += '<li style="margin:6px 0"><a href="' + esc(safeUrl) + '" target="_blank" rel="noopener">' + esc(safeUrl) + '</a>' +
              (a.name ? ' <span class="muted small">(' + esc(a.name) + ')</span>' : '') +
              ' <button class="btn btn-sm" type="button" data-copy-url="' + esc(safeUrl) + '" style="margin-left:6px">Скопировать</button></li>';
          });
          out += '</ul>';
        } else if (port) {
          out += '<p class="muted" style="margin:0 0 10px">Локальный IP не определён — используйте адрес этого компьютера и порт <b>' + esc(String(port)) + '</b> (<code>http://&lt;IP-компьютера&gt;:' + esc(String(port)) + '</code>).</p>';
        } else {
          out += '<p class="muted" style="margin:0 0 10px">Нет данных о сети (сервер не запущен или страница открыта без связи).</p>';
        }
        if (info.vpn) {
          out += '<p style="margin:0 0 10px"><span class="tag warn">Включён VPN</span> Он может не пускать телефон — если страница с телефона не открывается, отключите VPN или разрешите локальную сеть.</p>';
        }
        out += '<div class="actions"><button class="btn" type="button" id="refresh-net">Обновить адреса</button></div>';
        out += '<p class="small muted" style="margin:10px 0 0">' +
          (port ? 'Если телефон не подключается, откройте входящий порт ' + esc(String(port)) + ' в брандмауэре Windows (см. ПРОЧТИ.md). ' : '') +
          'На ПК приложение работает в фоновом режиме — иконка «Анализ кормления» возле часов (правый клик → Выход).</p>';
        return out;
      })();
      tabBodyHtml = '<div class="card" id="kepler-card"><h2>Интеграция с Kepler (раздачи корма) <span id="kp-status-tag">' +
        (S.state.info && S.state.info.kepler ? '<span class="tag good">Подключено</span>' : '<span class="tag">Не подключено</span>') + '</span></h2>' +
        '<p class="small muted" style="margin:0 0 10px">Автоматическая загрузка суточных раздач (<b>Роздано, кг</b>) и поголовья (<b>Голов</b>) в раздел «Потребление». Утренние остатки вводятся вручную.</p>' +
        '<div class="fields fields-2">' +
        '<label class="field"><span>Адрес сервера Kepler</span><input type="text" id="kp-url" value="https://farm.gstar.su" placeholder="https://farm.gstar.su"></label>' +
        '<label class="field"><span>API-ключ Kepler (Bearer token)</span><input type="password" id="kp-token" value="" autocomplete="off" placeholder="Вставьте ключ из Kepler → API-ключи"></label>' +
        '</div><div class="actions" style="margin-top:10px">' +
        '<button class="btn btn-primary" type="button" id="kp-connect">Сохранить и загрузить группы</button>' +
        '<button class="btn" type="button" id="kp-load-groups"' + (S.state.info && S.state.info.kepler ? '' : ' hidden') + '>Обновить список групп</button>' +
        '<button class="btn btn-danger" type="button" id="kp-clear"' + (S.state.info && S.state.info.kepler ? '' : ' hidden') + '>Отключить</button>' +
        '</div><div id="kp-map-box"></div></div>' +
        '<div class="grid cols-2">' +
        '<div class="card"><h2>Чат фермы в Telegram</h2><p style="margin:0">' + (S.state.info.telegram ? '<span class="tag good">Бот настроен</span> — в отчёте есть кнопка «Отправить в чат фермы».' :
          '<span class="tag warn">Бот не настроен</span></p><ol class="steps" style="margin-top:10px"><li>В Telegram напишите @BotFather, создайте бота и получите его ключ.</li><li>Добавьте бота в чат фермы.</li><li>На компьютере с базой откройте файл <b>config.json</b> (образец — config.example.json), впишите ключ и номер чата.</li><li>Перезапустите приложение.</li></ol><p class="small muted" style="margin:0">Без бота работает кнопка «Поделиться в Telegram»: вы сами выбираете чат.') + '</p></div>' +
        '<div class="card"><h2>Доступ с телефона</h2>' + phoneAccessHtml + '</div></div>';
    } else if (tab === 'norms') {
      tabBodyHtml = '<div class="card"><h2>Нормы для TMR</h2><label class="field" style="max-width:360px"><span>Действующий набор</span><select id="norm">' + Object.keys(st.normSets).map(function (k) { return '<option' + (k === st.activeNorm ? ' selected' : '') + '>' + esc(k) + '</option>'; }).join('') + '</select></label>' +
        '<div class="tbl-wrap" tabindex="0" role="region" aria-label="Нормы для TMR" style="margin-top:12px"><table><thead><tr><th>Набор</th>' + T.SIEVES.map(function (s) { return '<th>' + s + ', %</th>'; }).join('') + '</tr></thead><tbody>' +
        Object.keys(st.normSets).map(function (k) {
          var n = st.normSets[k];
          return '<tr><td class="l">' + esc(k) + (k === st.activeNorm ? ' <span class="tag good">действует</span>' : '') + '</td>' + [0, 1, 2, 3].map(function (i) {
            return '<td>' + (T.isNum(n[2 * i]) || T.isNum(n[2 * i + 1]) ? (T.isNum(n[2 * i]) ? T.fmt(n[2 * i], 1) : '…') + '–' + (T.isNum(n[2 * i + 1]) ? T.fmt(n[2 * i + 1], 1) : '…') : '—') + '</td>';
          }).join('') + '</tr>';
        }).join('') + '</tbody></table></div>' +
        '<details class="more"><summary>Изменить «свои нормы»</summary><div class="fields" style="margin-top:10px">' + T.SIEVES.map(function (s, i) {
          return '<label class="field"><span>' + s + ', от</span><input type="text" inputmode="decimal" data-num="" data-own="' + (2 * i) + '" value="' + show(own[2 * i]) + '"></label><label class="field"><span>' + s + ', до</span><input type="text" inputmode="decimal" data-num="" data-own="' + (2 * i + 1) + '" value="' + show(own[2 * i + 1]) + '"></label>';
        }).join('') + '</div></details>' +
        '<details class="more"><summary>Нормы для объёмистых кормов и дроблёной соломы</summary><div class="tbl-wrap" tabindex="0" role="region" aria-label="Нормы для объёмистых кормов" style="margin-top:10px"><table><thead><tr><th>Вид корма</th>' + T.SIEVES.map(function (s) { return '<th>' + s + ', %</th>'; }).join('') + '</tr></thead><tbody>' +
        Object.keys(st.forage).map(function (k) {
          var n = st.forage[k];
          return '<tr><td class="l">' + esc(k) + '</td>' + [0, 1, 2, 3].map(function (i) {
            return '<td>' + (T.isNum(n[2 * i]) || T.isNum(n[2 * i + 1]) ? (T.isNum(n[2 * i]) ? T.fmt(n[2 * i], 0) : '≤ ') + (T.isNum(n[2 * i]) ? '–' : '') + (T.isNum(n[2 * i + 1]) ? T.fmt(n[2 * i + 1], 0) : '…') : '—') + '</td>';
          }).join('') + '</tr>';
        }).join('') + '</tbody></table></div>' +
        '<p class="small muted" style="margin:8px 0 0">Силос и сенаж — Penn State Extension (PSPS). Дроблёная солома — ориентиры Univ. of Guelph (Coon et al., J. Dairy Sci. 2018; Havekes et al., J. Dairy Sci. 2020) и Cornell PRO-DAIRY: 5–25 / 30–50 / 20–35 / ≤ 20\u00A0%.</p></details>' +
        '<details class="more"><summary>Профильные нормы TMR для сухостоя и молодняка</summary><div class="tbl-wrap" tabindex="0" role="region" aria-label="Нормы для сухостоя и молодняка" style="margin-top:10px"><table><thead><tr><th class="l">Тип группы</th><th>19 мм, %</th><th>8 мм, %</th><th>4 мм, %</th><th>Поддон, %</th><th>&gt; 4 мм, %</th><th>peNDF, % СВ</th><th>СВ TMR, %</th></tr></thead><tbody>' +
        ['dry1', 'dry2', 'heif_3_6', 'heif_6_9', 'heif_9_12', 'heif_12'].map(function (gt) {
          var gPr = T.GROUP_TMR_NORMS[gt], dmPr = T.tmrDmNormFor(gt);
          return '<tr><td class="l">' + esc(T.GROUP_TYPE_LABEL[gt]) + '</td>' + [0, 1, 2, 3].map(function (i) {
            return '<td>' + T.fmt(gPr.sieves[2 * i], 0) + '–' + T.fmt(gPr.sieves[2 * i + 1], 0) + '</td>';
          }).join('') + '<td>' + gPr.pef[0] + '–' + gPr.pef[1] + '</td><td>' + gPr.peNdf[0] + '–' + gPr.peNdf[1] + '</td><td>' + dmPr[0] + '–' + dmPr[1] + '</td></tr>';
        }).join('') +
        '</tbody></table></div><p class="small muted" style="margin:8px 0 0">При просеве TMR и контроле СВ эти границы подставляются автоматически по типу группы (если не выбран набор «TMR — свои нормы»).</p></details>' +
        '<p class="small muted" style="margin:10px 0 0">Penn State — рекомендации университета штата Пенсильвания (2025) для дойных и новотельных. Miner Institute — более жёсткие ориентиры Р. Гранта (2022): меньше длинных частиц, больше на сите 8 мм. Для сухостоя (Сух 1/2) и 4 возрастов молодняка автоматически применяются профильные нормы сит.</p></div>' +
        '<div class="card"><h2>Контроль СВ кормов <small>Penn State Extension</small></h2>' +
        '<div class="fields fields-3">' +
        [['adjThr', 'Порог обновления СВ в Kepler, ±п.п.'], ['repDiffMax', 'Макс. разброс повторностей, п.п.'], ['remindDays', 'Напоминать о замере через, дн.']].map(function (p) {
          return '<label class="field"><span>' + p[1] + '</span><input type="text" inputmode="decimal" data-num="" data-dmcfg="' + p[0] + '" value="' + show(st.dm[p[0]]) + '"></label>';
        }).join('') + '</div>' +
        '<details class="more"><summary>Справочная таблица норм СВ (Penn State Extension)</summary><div class="tbl-wrap" tabindex="0" role="region" aria-label="Справочная таблица норм СВ" style="margin-top:10px"><table><thead><tr><th class="l">Корм / культура</th><th>Траншея / курган</th><th>Рукав</th><th>Рулоны в плёнке</th></tr></thead><tbody>' +
        '<tr><td class="l">Кукурузный силос</td><td>30–35\u00A0%</td><td>30–40\u00A0%</td><td>—</td></tr>' +
        '<tr><td class="l">Сенаж (люцерна / бобовые)</td><td>30–35\u00A0%</td><td>30–40\u00A0%</td><td>40–55\u00A0%</td></tr>' +
        '<tr><td class="l">Сенаж (злаки / травы)</td><td>30–35\u00A0%</td><td>30–40\u00A0%</td><td>40–55\u00A0%</td></tr>' +
        '<tr><td class="l">Зерносенаж (однолетние)</td><td>30–40\u00A0%</td><td>30–40\u00A0%</td><td>40–55\u00A0%</td></tr>' +
        '<tr><td class="l">Дроблёная солома</td><td colspan="3">84–92\u00A0%</td></tr>' +
        '<tr><td class="l">Готовый TMR</td><td colspan="3">45–55\u00A0% (телята 3–6\u00A0мес.: 50–85\u00A0%, мол. 6–9\u00A0мес.: 45–65\u00A0%)</td></tr></tbody></table></div>' +
        '<p class="small muted" style="margin:8px 0 0">Источник: Penn State Extension («From Harvest to Feed», табл. 4; «Making Quality Baleage»), NASEM (сухая солома 84–92\u00A0%), Penn State (TMR). Порог корректировки ±2 п.п. — рабочий, его можно менять.</p></details></div>' +
        '<details class="card"><summary class="card-sum">Пороги расчёта TMR и остатков</summary><div style="margin-top:12px">' +
        '<div class="cfg-subhead">Однородность, структура и пробы</div>' + pFields(P_SIFT) +
        '<div class="cfg-subhead">Загрузка вертикальных миксеров</div>' + pFields(P_MIXER) +
        '<div class="cfg-subhead">Целевые остатки по типам групп</div>' + pFields(P_REF) +
        '<p class="small muted" style="margin:10px 0 0">Цель CV 2,5\u00A0% — из методики TMR Audit (Oelberg, 2016). Допустимый CV 5\u00A0% — рабочий порог. Пороги загрузки вертикальных шнековых миксеров (30 / 40 / 85 / 95\u00A0%): ' + esc(T.VERTICAL_MIXER_FILL_SOURCE) + '.</p></div></details>' +
        '<details class="card"><summary class="card-sum">Пороги промывки навоза</summary><div style="margin-top:12px">' +
        '<div class="cfg-subhead">Нормы сит, крахмал и задержка</div><div class="fields">' +
        [['topMax', 'Верхнее (дойные / мол. 3–9), ≤, %'], ['topFreshMax', 'Верхнее (новотел), ≤, %'], ['topDryMax', 'Верхнее (сух / тёлки ≥ 9), ≤, %'],
          ['midMax', 'Среднее (дойные / новотел), ≤, %'], ['midDryMax', 'Среднее (сух 1 / тёлки ≥ 9), ≤, %'],
          ['botMin', 'Нижнее сито, ≥, %'], ['starchMax', 'Крахмал, ориентир до, %'], ['lagDays', 'Корм за сколько дней']].map(function (p) {
          return '<label class="field"><span>' + p[1] + '</span><input type="text" inputmode="decimal" data-num="" data-m="' + p[0] + '" value="' + show(st.m[p[0]]) + '"></label>';
        }).join('') + '</div><div class="cfg-subhead">Подписи сит</div><div class="fields fields-3">' +
        [0, 1, 2].map(function (i) { return '<label class="field"><span>' + ['Верхнее', 'Среднее', 'Нижнее'][i] + ' сито: подпись</span><input type="text" data-msieve="' + i + '" value="' + esc(st.m.sieves[i] || '') + '"></label>'; }).join('') + '</div>' +
        '<p class="small muted" style="margin:10px 0 0">Стандарт Nasco Digestion Analyzer: 4,76 мм (3/16"), 3,18 мм (1/8"), 1,59 мм (1/16"). Дойные: верх ≤ 10 %, среднее ≤ 20 %, низ ≥ 50 %; новотельные: верх ≤ 20 %; сухостой 1 и тёлки ≥ 9 мес.: верх ≤ 15 %, среднее ≤ 25 %; сухостой 2: верх ≤ 15 %, среднее ≤ 20 %.</p></div></details>' +
        '<details class="card"><summary class="card-sum">Пороги обхода группы (жвачка и балл навоза)</summary><div style="margin-top:12px">' +
        '<div class="cfg-subhead">Индекс жвачки и жевания на ком</div>' + wFields(W_RUM) +
        '<div class="cfg-subhead">Консистенция навоза (1–5) по группам</div>' + wFields(W_SCORE) +
        '<div class="cfg-subhead">Разброс, выборка и задержка</div>' + wFields(W_EXTRA) +
        '<p class="small muted" style="margin:10px 0 0">Индекс жвачки Penn State: дойные и сухостой ≥ 60\u00A0% (тревога < 50\u00A0%), новотельные ≥ 55\u00A0% (< 45\u00A0%), 6–9 мес. ≥ 55\u00A0%, 3–6 мес. ≥ 50\u00A0%; 55–70 жеваний на 1 ком (3–6 мес.: 45–65). Шкала навоза 1–5: новотел 2,2–3,0 (1–2 б. ≤ 35 %); дойные и 3–6 мес. 2,5–3,2; сух 2 и 6–9 мес. 2,8–3,5; сух 1 и ≥ 9 мес. 3,0–3,8.</p></div></details>';
    } else {
      tabBodyHtml = '<div class="grid cols-2">' +
        '<div class="card"><h2>Экспорт и перенос</h2><div class="actions"><button class="btn btn-primary" type="button" id="xlsx">Скачать книгу Excel</button><button class="btn" type="button" id="backup">Сохранить записи в файл</button><label class="btn">Загрузить записи из файла<input type="file" id="restore" accept="application/json,.json" hidden></label></div>' +
        '<p class="small muted" style="margin:10px 0 0">Книга Excel открывается как «Анализ кормления» со всеми листами и формулами; сборка занимает до полуминуты.</p>' +
        '<details class="more" id="xlsx-cfg-details"><summary>Выбрать период, разделы и группы для книги Excel</summary><div id="xlsx-cfg-box" style="margin-top:10px"></div></details></div>' +
        '<div class="card"><h2>Профиль и система</h2><p style="margin:0 0 10px">Записи подписываются именем: <b>' + esc(S.state.user) + '</b></p><button class="btn" type="button" id="who">Сменить имя</button>' +
        '<p class="small muted" style="margin:14px 0 0">Версия приложения ' + esc(S.state.info.version || '—') + ' · записей в памяти устройства: ' + Object.keys(S.state.recs).length + '</p>' +
        '<div id="update-panel" class="bk-panel"></div></div></div>' +
        '<div class="card"><h2>Резервные копии и корзина</h2>' +
        '<div id="backups-panel" class="bk-panel" style="margin-top:0"><p class="small muted" style="margin:0">Загружаю сведения о резервных копиях…</p></div>' +
        '<details class="more" id="trash-box"><summary>Корзина (удалённые записи)</summary><div id="trash-body" class="small muted" style="margin-top:8px">Раскройте, чтобы посмотреть удалённые записи.</div></details></div>';
    }

    var qObj = S.quarantine ? S.quarantine() : null;
    var qEffect = {
      merge: 'уйдёт только изменённое', 'new': 'новая запись', 'delete': 'запись будет удалена',
      replace: 'заменит запись целиком — проверьте, не меняли ли её в базе'
    };
    var quarantineHtml = qObj ? ('<div class="card" id="quarantine-banner" style="border-left:6px solid var(--bad);margin-bottom:14px">' +
      '<h2>Отложенные правки этого устройства <span class="tag bad">' + qObj.records.length + '</span></h2>' +
      '<p class="small" style="margin:6px 0 10px">База на компьютере фермы была восстановлена или заменена' + (qObj.at ? ' (' + esc(T.ruDate(String(qObj.at).slice(0, 10))) + ')' : '') + '. ' +
      'Чтобы не затереть её автоматически, записи, которые это устройство не успело отправить (' + qObj.records.length + ' шт.), отложены. Решите, что с ними сделать.</p>' +
      '<div class="hist-list" style="margin-bottom:10px">' + qObj.records.slice(-20).reverse().map(function (r) {
        var eff = S.quarantineEffect(r), at = r.updatedAt ? new Date(r.updatedAt) : null;
        return '<div class="hist-item"><div style="min-width:0;flex:1 1 200px"><strong>' + esc(S.recLabel(r)) + '</strong>' +
          '<small style="display:block;overflow-wrap:anywhere"' + (eff === 'replace' || eff === 'delete' ? ' class="t-bad"' : '') + '>' +
          esc([r.author, at && !isNaN(at) ? at.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '', qEffect[eff]]
            .filter(Boolean).join(' · ')) + '</small></div></div>';
      }).join('') + '</div>' +
      (qObj.records.length > 20 ? '<p class="small muted" style="margin:0 0 10px">И ещё более ранних: ' + (qObj.records.length - 20) + '.</p>' : '') +
      '<div class="actions">' +
        '<button type="button" class="btn btn-sm btn-primary" id="q-apply-btn">Применить поверх текущей базы</button>' +
        '<button type="button" class="btn btn-sm btn-danger" id="q-discard-btn">Отбросить устаревшие правки</button>' +
      '</div></div>') : '';

    var peList = S.pushErrors ? S.pushErrors() : [];
    var pushErrorsHtml = peList.length ? ('<div class="card" id="push-errors-banner" style="border-left:6px solid var(--bad);margin-bottom:14px">' +
      '<h2>Ошибки синхронизации <span class="tag bad">' + peList.length + '</span></h2>' +
      '<p class="small" style="margin:6px 0 10px">Остальные записи успешно сохраняются в общую базу, а эти отклонил сервер. ' +
      'Проверьте причину ниже, при необходимости сохраните копию записей в файл, затем повторите или уберите запись.</p>' +
      '<div class="hist-list" style="margin-bottom:10px">' + peList.slice(0, 20).map(function (it) {
        return '<div class="hist-item" style="align-items:flex-start;gap:8px"><div style="min-width:0;flex:1 1 200px"><strong>' + esc(it.label || it.id) + '</strong>' +
          '<small class="t-bad" style="display:block;overflow-wrap:anywhere">' + esc(it.error || 'Ошибка проверки') + '</small></div>' +
          '<div class="actions"><button type="button" class="btn btn-sm" data-pe-retry="' + esc(it.id) + '">Повторить</button>' +
          '<button type="button" class="btn btn-sm btn-danger" data-pe-discard="' + esc(it.id) + '">Убрать</button></div></div>';
      }).join('') + '</div>' +
      (peList.length > 20 ? '<p class="small muted" style="margin:0 0 10px">И ещё ' + (peList.length - 20) + ' запис. — сохраните копию в файл, чтобы посмотреть все.</p>' : '') +
      '<div class="actions">' +
        '<button type="button" class="btn btn-sm btn-primary" id="pe-retry-all">Повторить отправку всех</button>' +
        '<button type="button" class="btn btn-sm" id="pe-backup-json">Сохранить копию в файл</button>' +
        '<button type="button" class="btn btn-sm btn-danger" id="pe-discard-all">Очистить все ошибочные</button>' +
      '</div></div>') : '';

    vEl.innerHTML = '<div class="fade-in"><div class="page-head"><div><h1>Настройки</h1><p>Общие для всех устройств: правка сразу видна остальным.</p></div></div>' +
      quarantineHtml + pushErrorsHtml + tabBarHtml + tabBodyHtml + '</div>';

    if ($('#pe-retry-all')) {
      $('#pe-retry-all').onclick = function () {
        var cntR = S.retryPushErrors ? S.retryPushErrors() : 0;
        S.toast('В очередь отправки возвращено записей: ' + cntR);
        if (root.App && root.App.updateBadges) root.App.updateBadges(true);
        viewSettings();
      };
    }
    if ($('#pe-backup-json')) {
      $('#pe-backup-json').onclick = function () {
        var dump = {
          app: 'tmr-sieve',
          saved: new Date().toISOString(),
          records: Object.keys(S.state.recs).map(function (k) { return S.state.recs[k]; }),
          pushErrors: S.pushErrors ? S.pushErrors() : []
        };
        var blob = new Blob([JSON.stringify(dump, null, 1)], { type: 'application/json' });
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'Анализ кормления ' + T.ruDate(todayIso()) + '.json';
        a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
      };
    }
    if ($('#pe-discard-all')) {
      $('#pe-discard-all').onclick = function () {
        if (!confirm('Убрать все отклонённые записи из списка ошибок? Если среди них были новые записи, сначала сохраните копию в файл.')) return;
        var cntD = S.discardAllPushErrors ? S.discardAllPushErrors() : 0;
        S.toast('Очищено ошибочных записей: ' + cntD);
        if (root.App && root.App.updateBadges) root.App.updateBadges(true);
        viewSettings();
      };
    }
    $$('[data-pe-retry]', vEl).forEach(function (btn) {
      btn.onclick = function () {
        if (S.retryPushError) S.retryPushError(btn.dataset.peRetry);
        S.toast('Запись возвращена в очередь отправки');
        if (root.App && root.App.updateBadges) root.App.updateBadges(true);
        viewSettings();
      };
    });
    $$('[data-pe-discard]', vEl).forEach(function (btn) {
      btn.onclick = function () {
        if (!confirm('Убрать эту отклонённую запись?')) return;
        if (S.discardPushError) S.discardPushError(btn.dataset.peDiscard);
        S.toast('Запись убрана из ошибок синхронизации');
        if (root.App && root.App.updateBadges) root.App.updateBadges(true);
        viewSettings();
      };
    });

    if ($('#q-apply-btn')) {
      $('#q-apply-btn').onclick = function () {
        if (!confirm('Отправить отложенные локальные правки поверх восстановленной базы?')) return;
        var appliedN = S.applyQuarantine ? S.applyQuarantine() : 0;
        S.toast('В очередь отправки возвращено записей: ' + appliedN);
        if (root.App && root.App.updateBadges) root.App.updateBadges(true);
        viewSettings();
      };
    }
    if ($('#q-discard-btn')) {
      $('#q-discard-btn').onclick = function () {
        if (!confirm('Удалить отложенные правки без восстановления?')) return;
        if (S.discardQuarantine) S.discardQuarantine();
        S.toast('Отложенные правки удалены');
        if (root.App && root.App.updateBadges) root.App.updateBadges(true);
        viewSettings();
      };
    }

    $$('[data-stab]', vEl).forEach(function (b) {
      b.onclick = function () {
        settingsTab = b.dataset.stab;
        if (root.history && root.history.replaceState) root.history.replaceState(null, '', '#/settings/' + settingsTab);
        viewSettings();
      };
    });

    if ($('#grp-search')) {
      $('#grp-search').oninput = function (e) {
        grpSearch = e.target.value;
        var q = grpSearch.trim().toLowerCase();
        $$('#grp-cfg-list .group-cfg-row', vEl).forEach(function (rowEl) {
          if (rowEl.classList.contains('is-editing')) { rowEl.hidden = false; return; }
          var txt = rowEl.dataset.gsearch || '';
          rowEl.hidden = Boolean(q && txt.indexOf(q) < 0);
        });
      };
    }
    if ($('#feed-search')) {
      $('#feed-search').oninput = function (e) {
        feedSearch = e.target.value;
        var q = feedSearch.trim().toLowerCase();
        $$('#feed-cfg-list .dm-feed-row', vEl).forEach(function (rowEl) {
          if (rowEl.classList.contains('is-editing')) { rowEl.hidden = false; return; }
          var txt = rowEl.dataset.fsearch || '';
          rowEl.hidden = Boolean(q && txt.indexOf(q) < 0);
        });
      };
    }

    // Непонятный текст («12O») не сохраняем и не подменяем: поле краснеет, прежнее значение остаётся в настройках.
    var badNum = function (inp) { return U.stopOnBadNum(inp.parentNode); };
    var put = function (fn) { var s2 = S.settings(); fn(s2); S.saveSettings(s2); if (root.App && root.App.updateBadges) root.App.updateBadges(); };
    if ($('#who')) $('#who').onclick = function () { S.state.user = ''; S.LS.set('tmr.user', ''); if (root.App && root.App.render) root.App.render(); };
    if ($('#norm')) $('#norm').onchange = function (e) { put(function (s2) { s2.activeNorm = e.target.value; }); viewSettings(); S.toast('Нормы: ' + e.target.value); };
    $$('[data-own]', vEl).forEach(function (inp) {
      inp.onchange = function () {
        if (badNum(inp)) return;
        var idx = +inp.dataset.own, v = num(inp.value);
        if (v !== null && (v < 0 || v > 100)) { S.toast('Норма должна быть от 0 до 100 %'); inp.value = show(st.normSets['TMR — свои нормы'][idx]); return; }
        put(function (s2) { s2.normSets['TMR — свои нормы'][idx] = v; });
        S.toast('Сохранено');
      };
    });
    $$('[data-p]', vEl).forEach(function (inp) {
      inp.onchange = function () {
        if (badNum(inp)) return;
        var key = inp.dataset.p, v = num(inp.value), curP = S.settings().p;
        if (v === null || v < 0) { S.toast('Нужно число не меньше 0'); inp.value = show(curP[key]); return; }
        if (key === 'nMin' && v < 2) { S.toast('Минимум проб не может быть меньше 2'); inp.value = show(curP[key]); return; }
        var nextP = Object.assign({}, curP); nextP[key] = v;
        if (nextP.nRec < nextP.nMin) { S.toast('Рекомендуемое число проб должно быть не меньше минимального'); inp.value = show(curP[key]); return; }
        if (nextP.cvTarget > nextP.cvLimit) { S.toast('Цель CV не должна превышать допустимый CV'); inp.value = show(curP[key]); return; }
        if (nextP.pefMin > nextP.pefMax || nextP.peMin > nextP.peMax || nextP.wMin > nextP.wMax ||
            nextP.refMin > nextP.refMax || nextP.refFreshMin > nextP.refFreshMax || nextP.refDryMin > nextP.refDryMax || nextP.refDry2Min > nextP.refDry2Max ||
            nextP.refHeif3Min > nextP.refHeif3Max || nextP.refHeif6Min > nextP.refHeif6Max || nextP.refHeif9Min > nextP.refHeif9Max || nextP.refHeif12Min > nextP.refHeif12Max) {
          S.toast('Минимум не может быть больше максимума'); inp.value = show(curP[key]); return;
        }
        if (nextP.mixerFillMinBad > nextP.mixerFillMinWarn || nextP.mixerFillMinWarn > nextP.mixerFillMaxOk || nextP.mixerFillMaxOk > nextP.mixerFillMaxWarn || nextP.mixerFillMaxWarn > 200) {
          S.toast('Проверьте порядок порогов загрузки миксера (%)'); inp.value = show(curP[key]); return;
        }
        put(function (s2) { s2.p[key] = v; });
        S.toast('Сохранено');
      };
    });
    $$('[data-m]', vEl).forEach(function (inp) {
      inp.onchange = function () {
        if (badNum(inp)) return;
        var key = inp.dataset.m, v = num(inp.value), curM = S.settings().m;
        if (v === null || v < 0) { S.toast('Нужно число не меньше 0'); inp.value = show(curM[key]); return; }
        if (/^(topMax|topFreshMax|topDryMax|midMax|midDryMax|botMin|starchMax)$/.test(key) && v > 100) { S.toast('Доля не может быть больше 100 %'); inp.value = show(curM[key]); return; }
        if (key === 'lagDays' && v > 30) { S.toast('Укажите от 0 до 30 дней'); inp.value = show(curM[key]); return; }
        put(function (s2) { s2.m[key] = v; });
        S.toast('Сохранено');
      };
    });
    $$('[data-msieve]', vEl).forEach(function (inp) {
      inp.onchange = function () { put(function (s2) { s2.m.sieves = s2.m.sieves.slice(); s2.m.sieves[+inp.dataset.msieve] = inp.value.trim(); }); S.toast('Сохранено'); };
    });
    $$('[data-w]', vEl).forEach(function (inp) {
      inp.onchange = function () {
        if (badNum(inp)) return;
        var key = inp.dataset.w, v = num(inp.value), curW = S.settings().w;
        if (v === null || v < 0) { S.toast('Нужно число не меньше 0'); inp.value = show(curW[key]); return; }
        if (/^(rumTarget|rumMin|rumFreshTarget|rumFreshMin|rumHeif3Target|rumHeif3Min|rumHeif6Target|rumHeif6Min|looseMax|looseFreshMax|spreadThr)$/.test(key) && v > 100) { S.toast('Процент должен быть от 0 до 100'); inp.value = show(curW[key]); return; }
        if (/^(scoreMin|scoreMax|scoreFreshMin|scoreFreshMax|scoreDryMin|scoreDryMax|scoreDry2Min|scoreDry2Max|scoreHeif3Min|scoreHeif3Max|scoreHeif6Min|scoreHeif6Max|scoreHeif9Min|scoreHeif9Max|scoreHeif12Min|scoreHeif12Max)$/.test(key) && (v < 1 || v > 5)) { S.toast('Балл должен быть от 1 до 5'); inp.value = show(curW[key]); return; }
        if (/^(rumCowsMin|scoreCowsMin|bolusMin|bolusMax|bolusWarn)$/.test(key) && v < 1) { S.toast('Значение должно быть не меньше 1'); inp.value = show(curW[key]); return; }
        if (key === 'lagDays' && v > 30) { S.toast('Укажите от 0 до 30 дней'); inp.value = show(curW[key]); return; }
        var nextW = Object.assign({}, curW); nextW[key] = v;
        if (nextW.rumMin > nextW.rumTarget || nextW.rumFreshMin > nextW.rumFreshTarget || nextW.rumHeif3Min > nextW.rumHeif3Target || nextW.rumHeif6Min > nextW.rumHeif6Target) { S.toast('Порог тревоги жвачки не должен превышать цель'); inp.value = show(curW[key]); return; }
        if (nextW.bolusWarn > nextW.bolusMin || nextW.bolusMin > nextW.bolusMax) { S.toast('Проверьте границы жеваний на ком'); inp.value = show(curW[key]); return; }
        if (nextW.scoreMin > nextW.scoreMax || nextW.scoreFreshMin > nextW.scoreFreshMax || nextW.scoreDryMin > nextW.scoreDryMax || nextW.scoreDry2Min > nextW.scoreDry2Max ||
            nextW.scoreHeif3Min > nextW.scoreHeif3Max || nextW.scoreHeif6Min > nextW.scoreHeif6Max || nextW.scoreHeif9Min > nextW.scoreHeif9Max || nextW.scoreHeif12Min > nextW.scoreHeif12Max) {
          S.toast('Минимум балла не может быть больше максимума'); inp.value = show(curW[key]); return;
        }
        put(function (s2) { s2.w[key] = v; });
        S.toast('Сохранено');
      };
    });
    $$('[data-dmcfg]', vEl).forEach(function (inp) {
      inp.onchange = function () {
        if (badNum(inp)) return;
        var key = inp.dataset.dmcfg, v = num(inp.value), curD = S.settings().dm;
        if (v === null || v <= 0) { S.toast('Нужно число больше 0'); inp.value = show(curD[key]); return; }
        if ((key === 'adjThr' || key === 'repDiffMax') && v > 20) { S.toast('Укажите значение до 20 п.п.'); inp.value = show(curD[key]); return; }
        if (key === 'remindDays' && v > 30) { S.toast('Укажите от 1 до 30 дней'); inp.value = show(curD[key]); return; }
        put(function (s2) { s2.dm[key] = v; });
        S.toast('Сохранено');
      };
    });
    $$('[data-feedyear]', vEl).forEach(function (sel) {
      sel.onchange = function () {
        var idx = +sel.dataset.feedyear, yr = sel.value ? +sel.value : null;
        put(function (s2) {
          if (s2.feeds[idx]) s2.feeds[idx].harvestYear = yr;
        });
        S.toast(yr ? ('Год закладки: ' + yr) : 'Год закладки очищен');
        viewSettings();
      };
    });
    $$('[data-editfeed]', vEl).forEach(function (btn) {
      btn.onclick = function () {
        feedEditIdx = +btn.dataset.editfeed;
        viewSettings();
      };
    });
    if ($('#ef-crop')) {
      var syncEf = function () {
        var crop = $('#ef-crop').value;
        var isTmr = crop === 'Готовый TMR';
        var noStorage = isTmr || crop === 'Дроблёная солома';
        $('#ef-name-wrap').hidden = isTmr;
        $('#ef-storage-wrap').hidden = noStorage;
        if ($('#ef-year-wrap')) $('#ef-year-wrap').hidden = isTmr;
        $('#ef-group-wrap').hidden = !isTmr;
      };
      $('#ef-crop').onchange = syncEf;
      syncEf();
      $('#ef-cancel').onclick = function () { feedEditIdx = -1; viewSettings(); };
      $('#ef-save').onclick = function () {
        if (U.stopOnBadNum($('#ef-rat').closest('.dm-feed-edit'))) return;
        var crop = $('#ef-crop').value;
        var isTmr = crop === 'Готовый TMR';
        var noStorage = isTmr || crop === 'Дроблёная солома';
        var grp = isTmr ? ($('#ef-group').value || '').trim() : '';
        var name = isTmr ? (grp ? ('TMR · ' + grp) : '') : ($('#ef-name').value || '').trim();
        var rat = num($('#ef-rat').value), lo = num($('#ef-min').value), hi = num($('#ef-max').value);
        var hy = (!isTmr && $('#ef-year') && $('#ef-year').value) ? +$('#ef-year').value : null;
        if (rat !== null && (rat <= 0 || rat > 100)) { S.toast('СВ в рационе должно быть от 0 до 100 %'); return; }
        if ((lo !== null && (lo <= 0 || lo > 100)) || (hi !== null && (hi <= 0 || hi > 100)) || (lo !== null && hi !== null && lo > hi)) {
          S.toast('Проверьте границы нормы СВ'); return;
        }
        var oldFeed = st.feeds[feedEditIdx];
        var res = S.updateFeedAt(feedEditIdx, {
          name: name, crop: crop, storage: noStorage ? '' : $('#ef-storage').value,
          group: grp, rationDm: rat, targetDmKg: (oldFeed && T.isNum(oldFeed.targetDmKg)) ? oldFeed.targetDmKg : null,
          harvestYear: hy, minDm: lo, maxDm: hi
        });
        if (!res.ok) { S.toast(res.error || 'Не удалось сохранить'); return; }
        feedEditIdx = -1;
        S.toast('Сохранено' + (res.moved ? ' · обновлено записей: ' + res.moved : ''));
        viewSettings();
      };
    }
    $$('[data-rmfeed]', vEl).forEach(function (btn) {
      btn.onclick = function () {
        var idx = +btn.dataset.rmfeed, f = st.feeds[idx];
        if (!f || !confirm('Убрать «' + f.name + '» из списка кормов? История замеров сохранится.')) return;
        put(function (s2) { s2.feeds.splice(idx, 1); });
        feedEditIdx = -1;
        viewSettings();
      };
    });
    if ($('#nf-crop')) {
      var syncNf = function () {
        var crop = $('#nf-crop').value;
        var isTmr = crop === 'Готовый TMR';
        var noStorage = isTmr || crop === 'Дроблёная солома';
        $('#nf-name-wrap').hidden = isTmr;
        $('#nf-storage-wrap').hidden = noStorage;
        if ($('#nf-year-wrap')) $('#nf-year-wrap').hidden = isTmr;
        $('#nf-group-wrap').hidden = !isTmr;
      };
      $('#nf-crop').onchange = syncNf;
      syncNf();
    }
    if ($('#nf-add')) {
      $('#nf-add').onclick = function () {
        if (U.stopOnBadNum($('#nf-add').closest('details'))) return;
        var crop = $('#nf-crop').value;
        var isTmr = crop === 'Готовый TMR';
        var noStorage = isTmr || crop === 'Дроблёная солома';
        var grp = isTmr ? ($('#nf-group').value || '').trim() : '';
        var name = isTmr ? (grp ? ('TMR · ' + grp) : '') : ($('#nf-name').value || '').trim();
        if (!name) { S.toast(isTmr ? 'Выберите группу стада' : 'Введите название корма / траншеи'); return; }
        var rat = num($('#nf-rat').value), lo = num($('#nf-min').value), hi = num($('#nf-max').value);
        var hy = (!isTmr && $('#nf-year') && $('#nf-year').value) ? +$('#nf-year').value : null;
        if (rat !== null && (rat <= 0 || rat > 100)) { S.toast('СВ в рационе должно быть от 0 до 100 %'); return; }
        if ((lo !== null && (lo <= 0 || lo > 100)) || (hi !== null && (hi <= 0 || hi > 100)) || (lo !== null && hi !== null && lo > hi)) {
          S.toast('Проверьте границы нормы СВ'); return;
        }
        S.upsertFeed({ name: name, crop: crop, storage: noStorage ? '' : $('#nf-storage').value, group: grp, rationDm: rat, harvestYear: hy, minDm: lo, maxDm: hi });
        S.toast('Корм добавлен');
        viewSettings();
      };
    }
    $$('[data-gtype]', vEl).forEach(function (sel) {
      sel.onchange = function () {
        S.setGroupType(sel.dataset.gtype, sel.value);
        S.toast('Тип группы «' + sel.dataset.gtype + '»: ' + (T.GROUP_TYPE_LABEL[sel.value] || sel.value));
      };
    });
    $$('[data-editgrp]', vEl).forEach(function (btn) {
      btn.onclick = function () { groupEditIdx = +btn.dataset.editgrp; viewSettings(); };
    });
    if ($('#ge-save')) {
      var origGrp = st.groups[groupEditIdx];
      var saveGrpEdit = function () {
        var res = S.renameGroup(origGrp, $('#ge-name').value, $('#ge-type').value);
        if (!res.ok) { S.toast(res.error || 'Не удалось сохранить группу'); return; }
        groupEditIdx = -1;
        S.toast('Группа обновлена' + (res.moved ? ' · перенесено записей: ' + res.moved : ''));
        viewSettings();
      };
      $('#ge-save').onclick = saveGrpEdit;
      $('#ge-name').onkeydown = function (e) { if (e.key === 'Enter') saveGrpEdit(); };
      $('#ge-cancel').onclick = function () { groupEditIdx = -1; viewSettings(); };
    }
    if ($('#g-add-inp')) {
      var gTypeManual = false;
      $('#g-add-type').onchange = function () { gTypeManual = true; };
      $('#g-add-inp').oninput = function () {
        if (!gTypeManual) $('#g-add-type').value = T.groupTypeFor($('#g-add-inp').value, null);
      };
      var addGroup = function () {
        var v = ($('#g-add-inp').value || '').trim();
        if (!v) return;
        S.ensureInList('groups', v, $('#g-add-type').value);
        viewSettings();
      };
      $('#g-add-btn').onclick = addGroup;
      $('#g-add-inp').onkeydown = function (e) { if (e.key === 'Enter') addGroup(); };
    }
    $$('[data-mvol]', vEl).forEach(function (inp) {
      inp.onchange = function () {
        if (badNum(inp)) return;
        var m = inp.dataset.mvol, raw = inp.value.trim(), v = raw ? num(raw) : null;
        if (raw && (v === null || v <= 0 || v > 200)) {
          S.toast('Объём миксера должен быть от 0,1 до 200 м³');
          var sp = (st.mixerSpecs || {})[m];
          inp.value = show(sp ? (typeof sp === 'number' ? sp : sp.volumeM3) : null);
          return;
        }
        S.setMixerVolume(m, v);
        S.toast(v ? ('Объём «' + m + '»: ' + T.fmt(v, 1) + ' м³') : ('Объём «' + m + '» очищен'));
      };
    });
    $$('[data-mmax]', vEl).forEach(function (inp) {
      inp.onchange = function () {
        if (badNum(inp)) return;
        var m = inp.dataset.mmax, raw = inp.value.trim(), v = raw ? num(raw) : null;
        if (raw && (v === null || v <= 0 || v > 100000)) {
          S.toast('Макс. загрузка должна быть от 1 до 100 000 кг');
          var spCur = S.settings().mixerSpecs[m];
          inp.value = show(spCur && typeof spCur === 'object' ? spCur.maxKg : null);
          return;
        }
        S.setMixerSpec(m, { maxKg: v ? Math.round(v) : null });
        S.toast(v ? ('Макс. загрузка «' + m + '»: ' + T.fmt(v, 0) + ' кг') : ('Макс. загрузка «' + m + '» очищена'));
      };
    });
    $$('[data-editmix]', vEl).forEach(function (btn) {
      btn.onclick = function () { mixerEditIdx = +btn.dataset.editmix; viewSettings(); };
    });
    if ($('#me-save')) {
      var origMix = st.mixers[mixerEditIdx];
      var saveMixEdit = function () {
        if (U.stopOnBadNum($('#me-save').closest('.cfg-edit-row'))) return;
        var raw = $('#me-vol').value.trim(), vol = raw ? num(raw) : null;
        if (raw && (vol === null || vol <= 0 || vol > 200)) {
          S.toast('Объём миксера должен быть от 0,1 до 200 м³'); return;
        }
        var rawMax = $('#me-max') ? $('#me-max').value.trim() : '', maxKg = rawMax ? num(rawMax) : null;
        if (rawMax && (maxKg === null || maxKg <= 0 || maxKg > 100000)) {
          S.toast('Макс. загрузка должна быть от 1 до 100 000 кг'); return;
        }
        var res = S.updateMixer(origMix, $('#me-name').value, vol, maxKg);
        if (!res.ok) { S.toast(res.error || 'Не удалось сохранить миксер'); return; }
        mixerEditIdx = -1;
        S.toast('Миксер обновлён' + (res.moved ? ' · перенесено записей: ' + res.moved : ''));
        viewSettings();
      };
      $('#me-save').onclick = saveMixEdit;
      $('#me-name').onkeydown = function (e) { if (e.key === 'Enter') saveMixEdit(); };
      $('#me-vol').onkeydown = function (e) { if (e.key === 'Enter') saveMixEdit(); };
      if ($('#me-max')) $('#me-max').onkeydown = function (e) { if (e.key === 'Enter') saveMixEdit(); };
      $('#me-cancel').onclick = function () { mixerEditIdx = -1; viewSettings(); };
    }
    if ($('#m-add-inp')) {
      var addMixer = function () {
        if (U.stopOnBadNum($('#m-add-btn').closest('.add-row'))) return;
        var v = ($('#m-add-inp').value || '').trim();
        if (!v) return;
        var raw = $('#m-add-vol').value.trim(), vol = raw ? num(raw) : null;
        if (raw && (vol === null || vol <= 0 || vol > 200)) {
          S.toast('Объём миксера должен быть от 0,1 до 200 м³'); return;
        }
        var rawMax = $('#m-add-max') ? $('#m-add-max').value.trim() : '', maxKg = rawMax ? num(rawMax) : null;
        if (rawMax && (maxKg === null || maxKg <= 0 || maxKg > 100000)) {
          S.toast('Макс. загрузка должна быть от 1 до 100 000 кг'); return;
        }
        S.ensureInList('mixers', v, { volumeM3: vol, maxKg: maxKg });
        viewSettings();
      };
      $('#m-add-btn').onclick = addMixer;
      $('#m-add-inp').onkeydown = function (e) { if (e.key === 'Enter') addMixer(); };
      $('#m-add-vol').onkeydown = function (e) { if (e.key === 'Enter') addMixer(); };
      if ($('#m-add-max')) $('#m-add-max').onkeydown = function (e) { if (e.key === 'Enter') addMixer(); };
    }
    var add = function (key) { var inp = $('[data-add="' + key + '"]'), v = inp.value.trim(); if (!v) return; S.ensureInList(key, v); viewSettings(); };
    $$('[data-addbtn]', vEl).forEach(function (b) { b.onclick = function () { add(b.dataset.addbtn); }; });
    $$('[data-add]', vEl).forEach(function (inp) { inp.onkeydown = function (e) { if (e.key === 'Enter') add(inp.dataset.add); }; });
    $$('[data-rm]', vEl).forEach(function (b) {
      b.onclick = function () {
        var a = b.dataset.rm.split(':'), val = st[a[0]][+a[1]];
        if (!confirm('Убрать «' + val + '» из списка? Уже внесённые записи останутся.')) return;
        put(function (s2) {
          s2[a[0]].splice(+a[1], 1);
          if (a[0] === 'groups' && s2.groupTypes && val) delete s2.groupTypes[val];
          if (a[0] === 'mixers' && s2.mixerSpecs && val) delete s2.mixerSpecs[val];
        });
        if (a[0] === 'groups') groupEditIdx = -1;
        if (a[0] === 'mixers') mixerEditIdx = -1;
        viewSettings();
      };
    });

    if ($('#xlsx-cfg-box')) C.renderExcelConfigurator($('#xlsx-cfg-box'), st);
    if ($('#xlsx')) $('#xlsx').onclick = function () { C.runExcelDownload($('#xlsx'), C.xlsxOpts); };

    if ($('#backup')) {
      $('#backup').onclick = function () {
        var blob = new Blob([JSON.stringify({ app: 'tmr-sieve', saved: new Date().toISOString(), records: Object.keys(S.state.recs).map(function (k) { return S.state.recs[k]; }) }, null, 1)], { type: 'application/json' });
        var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'Анализ кормления ' + T.ruDate(todayIso()) + '.json'; a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
      };
    }
    if ($('#restore')) {
      $('#restore').onchange = function (e) {
        var f = e.target.files[0]; if (!f) return;
        var rd = new FileReader();
        rd.onload = function () {
          try {
            var j = JSON.parse(rd.result); if (j.app !== 'tmr-sieve' || !Array.isArray(j.records)) throw new Error();
            if (!confirm('Загрузить ' + j.records.length + ' записей из копии? Записи с теми же номерами будут заменены.')) return;
            // Ревизии и время правок из копии относятся к прошлому: без них загруженное заменяет записи, а не сливается с ними.
            S.saveBatch(j.records.map(function (r) { return r ? { id: r.id, kind: r.kind, data: r.data, deleted: r.deleted, author: r.author } : r; }));
            S.toast('Копия загружена');
            viewSettings();
          } catch (err) { S.toast('Это не файл копии приложения'); }
        };
        rd.readAsText(f);
      };
    }

    var trashLoaded = false;
    var settingsSeq = root.App && root.App.renderSeq ? root.App.renderSeq() : 0;

    function downloadBinary(url, fallbackName, btn) {
      var orig = btn ? btn.textContent : '';
      if (btn) { btn.disabled = true; btn.textContent = 'Скачиваю…'; }
      fetch(url).then(function (r) {
        if (!r.ok) {
          return r.json().catch(function () { return {}; }).then(function (j) {
            throw new Error(j.error || ('Ошибка загрузки (' + r.status + ')'));
          });
        }
        return r.blob();
      }).then(function (blob) {
        var objUrl = URL.createObjectURL(blob), a = document.createElement('a');
        a.href = objUrl;
        a.download = fallbackName;
        a.click();
        setTimeout(function () { URL.revokeObjectURL(objUrl); }, 5000);
      }).catch(function (e) {
        S.toast(e.message);
      }).then(function () {
        if (btn) { btn.disabled = false; btn.textContent = orig; }
      });
    }

    function renderBackupsPanel(info) {
      var panel = $('#backups-panel');
      if (!panel) return;
      var list = info.backups || [];
      var latest = list[0] || null;
      var kindLbl = { daily: 'суточная', manual: 'ручная', prerestore: 'перед откатом', preimport: 'перед импортом', premigrate: 'перед обновлением' };
      var fmtStamp = function (iso) { return iso ? (T.ruDate(iso.slice(0, 10)) + ' ' + iso.slice(11, 16)) : '—'; };
      var statusBadge = latest ? '<span class="tag good">есть копия</span>' : '<span class="tag warn">копий ещё нет</span>';
      var extStatusHtml = '';
      if (info.extraDir) {
        extStatusHtml = info.extraOk === false
          ? '<span class="tag bad">внешняя папка недоступна</span> <span class="small t-bad">' + esc(info.extraError || '') + '</span>'
          : '<span class="tag good">дубль во внешнюю папку включён</span>';
      } else {
        extStatusHtml = '<span class="tag">внешняя папка не задана</span>';
      }

      panel.innerHTML = '<div class="bk-status"><div><b>Резервные копии базы (.sqlite)</b><div class="small muted">База: ' +
        esc(C.fmtBytes(info.dbSize)) + ' · копий: ' + list.length + (latest ? ' · последняя: ' + esc(fmtStamp(latest.mtime)) : '') + '</div></div>' +
        '<div class="item-tags" style="margin:0">' + statusBadge + '</div></div>' +
        '<div class="actions" style="margin-top:8px">' +
        '<button class="btn btn-sm" type="button" id="bk-create">Создать копию сейчас</button>' +
        '<button class="btn btn-sm" type="button" id="bk-dl-cur">Скачать базу (.sqlite)</button></div>' +
        '<div class="bk-ext"><label class="field"><span>Доп. папка для автокопий (облако, флешка или сеть)</span>' +
        '<div class="add-row" style="margin-top:4px;flex-wrap:wrap"><input type="text" id="bk-ext-dir" value="' + esc(info.extraDir || '') + '" placeholder="Например: D:\\YandexDisk\\TMR-Backup">' +
        '<button class="btn btn-sm" type="button" id="bk-ext-save">Сохранить</button>' +
        (info.extraDir ? '<button class="btn btn-sm" type="button" id="bk-ext-clear">Отключить</button>' : '') +
        '</div></label><div class="bk-ext-meta">' + extStatusHtml + '</div></div>' +
        '<details class="more" id="bk-list-det"' + (list.length ? '' : '') + '><summary>Архив копий сервера (' + list.length + ')</summary>' +
        (list.length ? '<div class="hist-list" style="margin-top:8px">' + list.map(function (b) {
          var tags = [kindLbl[b.kind] || b.kind, C.fmtBytes(b.size)];
          if (b.inExtra && !b.inLocal) tags.push('только внешняя папка');
          else if (b.inExtra) tags.push('в двух папках');
          return '<div class="hist-item"><div><strong>' + esc(b.name) + '</strong>' +
            '<small>' + esc(fmtStamp(b.mtime)) + ' · ' + esc(tags.join(' · ')) + '</small></div>' +
            '<div class="actions"><button class="btn btn-sm" type="button" data-bkdl="' + esc(b.name) + '">Скачать</button>' +
            '<button class="btn btn-sm btn-danger" type="button" data-bkrest="' + esc(b.name) + '">Откатить</button></div></div>';
        }).join('') + '</div>' : '<p class="small muted" style="margin:8px 0 0">Копии появятся автоматически или по кнопке «Создать копию сейчас».</p>') +
        '</details>';

      $('#bk-create', panel).onclick = function () {
        var b = $('#bk-create', panel); b.disabled = true; b.textContent = 'Создаю…';
        S.api('/api/backup/create', {}).then(function (res) {
          if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
          S.toast('Копия создана: ' + (res.created || 'готово'));
          renderBackupsPanel(res);
          var det = $('#bk-list-det', panel);
          if (det) det.open = true;
        }).catch(function (e) {
          if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
          b.disabled = false; b.textContent = 'Создать копию сейчас';
          S.toast(e.message);
        });
      };
      $('#bk-dl-cur', panel).onclick = function () {
        downloadBinary('/api/backup/download?current=1', 'Анализ кормления база ' + T.ruDate(todayIso()) + '.sqlite', $('#bk-dl-cur', panel));
      };
      $('#bk-ext-save', panel).onclick = function () {
        var b = $('#bk-ext-save', panel); b.disabled = true; b.textContent = 'Проверяю…';
        S.api('/api/backup/config', { extraDir: ($('#bk-ext-dir', panel).value || '').trim() }).then(function (res) {
          if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
          S.toast(res.extraDir ? 'Папка для автокопий подключена' : 'Дополнительная папка отключена');
          renderBackupsPanel(res);
        }).catch(function (e) {
          if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
          b.disabled = false; b.textContent = 'Сохранить';
          S.toast(e.message);
        });
      };
      if ($('#bk-ext-clear', panel)) {
        $('#bk-ext-clear', panel).onclick = function () {
          S.api('/api/backup/config', { extraDir: '' }).then(function (res) {
            if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
            S.toast('Дополнительная папка отключена');
            renderBackupsPanel(res);
          }).catch(function (e) { S.toast(e.message); });
        };
      }
      $$('[data-bkdl]', panel).forEach(function (btn) {
        btn.onclick = function () {
          var nm = btn.dataset.bkdl;
          downloadBinary('/api/backup/download?name=' + encodeURIComponent(nm), nm, btn);
        };
      });
      $$('[data-bkrest]', panel).forEach(function (btn) {
        btn.onclick = function () {
          var nm = btn.dataset.bkrest;
          if (!confirm('Откатить общую базу сервера к копии «' + nm + '»? Перед откатом текущее состояние сохранится в отдельную копию tmr-prerestore.')) return;
          btn.disabled = true; btn.textContent = 'Откатываю…';
          S.api('/api/backup/restore', { name: nm }).then(function (r) {
            S.state.info = Object.assign({}, S.state.info, { dbId: r.dbId || S.state.info.dbId, epoch: r.epoch });
            return S.resetTo(r.dbId || S.state.dbId, r.epoch);       // неотправленные правки уходят в карантин
          }).then(function () {
            if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
            feedEditIdx = -1; groupEditIdx = -1; mixerEditIdx = -1;
            S.toast('База восстановлена из копии ' + nm);
            viewSettings();
          }).catch(function (e) {
            if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
            btn.disabled = false; btn.textContent = 'Откатить';
            S.toast(e.message);
          });
        };
      });
    }

    if ($('#backups-panel')) {
      S.api('/api/backups').then(function (info) {
        if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
        renderBackupsPanel(info);
      }).catch(function (e) {
        if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
        var panel = $('#backups-panel');
        if (panel) panel.innerHTML = '<p class="small muted" style="margin:0">Сведения о серверных копиях доступны при связи с сервером (' + esc(e.message) + ').</p>';
      });
    }

    function renderUpdatePanel() {
      var panel = $('#update-panel');
      if (!panel) return;
      var info = S.state.info || {};
      var u = lastUpdateCheck;
      var hint = (!u && info.updateHint && info.updateHint.updateAvailable && info.updateHint.latestVersion && S.compareVer && S.compareVer(info.updateHint.latestVersion, S.NEED_SERVER) > 0)
        ? info.updateHint
        : null;
      var repoRaw = String((u && u.repo) || info.repo || 'Ertt87/penn-tmr').trim();
      var repoSafe = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoRaw) ? repoRaw : 'Ertt87/penn-tmr';
      var releasesFallbackUrl = 'https://github.com/' + repoSafe + '/releases';
      var canSelf = u ? Boolean(u.canSelfUpdate) : Boolean(info.canSelfUpdate);
      var modeLabel = canSelf ? 'Установленный TMR.exe' : 'Исходный код Python';

      var badgeHtml = '<span class="tag">' + esc(modeLabel) + '</span>';
      var detailHtml = '';
      if (u && u.updateAvailable) {
        badgeHtml = '<span class="tag warn">Доступна v' + esc(u.latestVersion) + '</span>';
        var metaParts = [];
        if (u.publishedAt) metaParts.push('выпущен ' + T.ruDate(String(u.publishedAt).slice(0, 10)));
        if (u.assetSize) metaParts.push(C.fmtBytes(u.assetSize));
        if (u.hasSha256) metaParts.push('SHA-256');
        detailHtml += '<div class="small" style="margin-top:8px"><b>' + esc(u.releaseName || ('v' + u.latestVersion)) + '</b>' +
          (metaParts.length ? ' <span class="muted">(' + esc(metaParts.join(' · ')) + ')</span>' : '') + '</div>';
        if (u.releaseNotes) {
          detailHtml += '<details class="more" style="margin-top:8px"><summary>Что нового в v' + esc(u.latestVersion) + '</summary>' +
            '<div class="small muted" style="margin-top:6px;white-space:pre-line">' + esc(u.releaseNotes) + '</div></details>';
        }
        if (canSelf) {
          detailHtml += '<p class="small muted" style="margin:8px 0 0">Перед заменой TMR.exe автоматически создастся резервная копия базы <code>tmr-premigrate</code>; данные, <code>config.json</code> и API-ключи останутся без изменений.</p>';
        } else {
          detailHtml += '<p class="small muted" style="margin:8px 0 0">Автоматическая замена файла доступна только в собранной версии TMR.exe для Windows. При запуске из исходного кода выполните <code>git pull</code> или скачайте релиз вручную.</p>';
        }
      } else if (u) {
        badgeHtml = '<span class="tag good">Актуальная версия</span>';
        detailHtml += '<p class="small muted" style="margin:8px 0 0">Установлена v' + esc(u.currentVersion || info.version || '—') +
          ' · последний релиз на GitHub: v' + esc(u.latestVersion || '—') + '.</p>';
      } else if (hint) {
        badgeHtml = '<span class="tag warn">Доступна v' + esc(hint.latestVersion) + '</span>';
        detailHtml += '<p class="small muted" style="margin:8px 0 0">Обнаружен новый релиз <b>v' + esc(hint.latestVersion) + '</b> на GitHub (' + esc(repoSafe) + '). Нажмите «Проверить обновления», чтобы посмотреть описание и установить.</p>';
      } else {
        detailHtml += '<p class="small muted" style="margin:8px 0 0">Репозиторий: <code>' + esc(repoSafe) + '</code>. Проверка обращается к GitHub Releases (раз в сутки в фоне или вручную по кнопке).</p>';
      }

      var relUrlSafe = (u && u.releaseUrl && /^https?:\/\//i.test(String(u.releaseUrl))) ? String(u.releaseUrl) : releasesFallbackUrl;
      var actionsHtml = '<div class="actions" style="margin-top:8px">' +
        '<button class="btn btn-sm" type="button" id="upd-check">Проверить обновления</button>' +
        ((u && u.updateAvailable && canSelf) ? '<button class="btn btn-sm btn-primary" type="button" id="upd-apply">Скачать и установить v' + esc(u.latestVersion) + '</button>' : '') +
        '<a class="btn btn-sm" href="' + esc(relUrlSafe) + '" target="_blank" rel="noopener">Релизы на GitHub</a>' +
        '</div>';

      panel.innerHTML = '<div class="bk-status"><div><b>Обновление программы (GitHub)</b>' +
        '<div class="small muted">Режим: ' + esc(modeLabel) + '</div></div>' +
        '<div class="item-tags" style="margin:0">' + badgeHtml + '</div></div>' +
        detailHtml + actionsHtml + '<div id="upd-status" class="small muted" style="margin-top:6px" hidden></div>';

      var checkBtn = $('#upd-check', panel);
      if (checkBtn) {
        checkBtn.onclick = function () {
          checkBtn.disabled = true;
          checkBtn.textContent = 'Проверяю…';
          S.api('/api/update/check?force=1').then(function (res) {
            if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
            lastUpdateCheck = res;
            renderUpdatePanel();
            S.toast(res.updateAvailable ? ('Доступно обновление v' + res.latestVersion) : ('Обновлений нет (установлена v' + (res.currentVersion || info.version || '') + ')'));
          }).catch(function (e) {
            if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
            checkBtn.disabled = false;
            checkBtn.textContent = 'Проверить обновления';
            S.toast(e.message || 'Не удалось проверить обновления на GitHub');
          });
        };
      }

      var applyBtn = $('#upd-apply', panel);
      if (applyBtn && u && u.updateAvailable) {
        applyBtn.onclick = function () {
          if (!confirm('Скачать обновление v' + u.latestVersion + ' с GitHub, создать резервную копию базы и перезапустить программу?')) return;
          applyBtn.disabled = true;
          if (checkBtn) checkBtn.disabled = true;
          applyBtn.textContent = 'Скачиваю…';
          var stEl = $('#upd-status', panel);
          var flushOutbox = S.state.outbox.length
            ? (function () {
                if (stEl) { stEl.hidden = false; stEl.textContent = 'Отправляю несохранённые записи на сервер…'; }
                return S.sync().then(function () {
                  if (S.state.outbox.length) {
                    var reason = S.state.lastPushError ? (' Причина: ' + S.state.lastPushError) : '';
                    throw new Error('В очереди остались неотправленные записи (' + S.state.outbox.length + ').' + reason + ' Дождитесь синхронизации перед обновлением.');
                  }
                });
              })()
            : Promise.resolve();
          flushOutbox.then(function () {
            var peNow = S.pushErrors ? S.pushErrors().length : 0;
            if (root.App && root.App.updateBadges) root.App.updateBadges(true);
            if (peNow > 0) {
              var okCont = confirm('Все обычные записи сохранены в базу, но ' + peNow + ' запис. отклонил текущий сервер (см. «Ошибки синхронизации» выше). Продолжить обновление до v' + u.latestVersion + '? После перезапуска можно будет повторить их отправку.');
              if (!okCont) throw new Error('Обновление отложено. Проверьте блок «Ошибки синхронизации» выше.');
            }
            if (stEl) {
              stEl.hidden = false;
              stEl.textContent = 'Скачиваю TMR.exe, проверяю цифровую целостность и создаю копию базы…';
            }
            return S.api('/api/update/apply', { expectedVersion: u.latestVersion });
          }).then(function (res) {
            var targetVer = (res && res.targetVersion) || u.latestVersion;
            if (stEl) {
              stEl.hidden = false;
              stEl.textContent = 'Перезапускаю программу на v' + targetVer + '… Страница обновится автоматически.';
            }
            applyBtn.textContent = 'Перезапуск…';
            var tries = 0;
            var poll = function () {
              tries++;
              fetch('/api/info', { cache: 'no-store' }).then(function (r) {
                return r.ok ? r.json() : null;
              }).then(function (j) {
                if (j && j.version === targetVer) {
                  if (stEl) stEl.textContent = 'Обновлено до v' + targetVer + '! Перезагружаю страницу…';
                  setTimeout(function () { location.reload(); }, 400);
                  return;
                }
                if (tries < 35) setTimeout(poll, 1200);
                else if (stEl) stEl.textContent = 'Сервер перезапускается дольше обычного — обновите страницу вручную через несколько секунд.';
              }).catch(function () {
                if (tries < 35) setTimeout(poll, 1200);
                else if (stEl) stEl.textContent = 'Не удалось дождаться ответа нового процесса — проверьте иконку в трее и обновите страницу.';
              });
            };
            setTimeout(poll, 1600);
          }).catch(function (e) {
            if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
            applyBtn.disabled = false;
            if (checkBtn) checkBtn.disabled = false;
            applyBtn.textContent = 'Скачать и установить v' + u.latestVersion;
            if (stEl) {
              stEl.hidden = false;
              stEl.textContent = e.message || 'Ошибка обновления';
            }
            S.toast(e.message || 'Не удалось установить обновление');
          });
        };
      }
    }

    if ($('#update-panel')) renderUpdatePanel();

    function buildKeplerSourceList() {
      var savedMap = st.keplerGroups || {};
      var list = [], seen = {};
      if (Array.isArray(keplerDirCache)) {
        keplerDirCache.forEach(function (g) {
          seen[g.id] = true;
          list.push(g);
        });
      }
      Object.keys(savedMap).forEach(function (kid) {
        if (seen[kid]) return;
        var m = savedMap[kid] || {};
        list.push({ id: kid, name: m.name || ('Группа #' + kid), bodies: null, archived: false });
      });
      return list;
    }

    function renderKeplerMappingBox() {
      var box = $('#kp-map-box');
      if (!box) return;
      var savedMap = st.keplerGroups || {};
      var list = buildKeplerSourceList();
      if (!list.length) {
        box.innerHTML = '<div class="kp-map-box"><p class="small muted" style="margin:0">Сохранённых сопоставлений групп пока нет. Введите API-ключ и нажмите «Сохранить и загрузить группы».</p></div>';
        return;
      }
      var enabledCnt = 0;
      var rowsHtml = list.map(function (g) {
        var draft = keplerDraftMap && keplerDraftMap[g.id];
        var saved = Object.prototype.hasOwnProperty.call(savedMap, g.id) ? savedMap[g.id] : null;
        var isWh = T.isKeplerWarehouseName(g.name);
        var enabled, mappedVal;
        if (draft) {
          enabled = draft.enabled !== false;
          mappedVal = draft.localGroup || '';
        } else if (saved) {
          enabled = saved.enabled !== false;
          mappedVal = saved.localGroup || '';
        } else {
          enabled = !isWh && !g.archived;
          mappedVal = enabled ? (T.matchKeplerGroupToLocal(g.name, st.groups) || '__self') : '';
        }
        if (enabled) enabledCnt++;
        var autoLabel = T.GROUP_TYPE_LABEL[T.groupTypeFor(g.name, st)] || 'Дойные';
        var hasExactLocal = st.groups.indexOf(g.name) >= 0;
        var badges = '';
        if (T.isNum(g.bodies)) badges += ' <small class="muted">(' + g.bodies + '\u00A0гол.)</small>';
        if (isWh) badges += ' <span class="tag">склад к/к</span>';
        if (g.archived) badges += ' <span class="tag">архив</span>';
        return '<div class="kp-map-row' + (enabled ? '' : ' is-off') + '" data-kpid="' + esc(g.id) + '" data-kpname="' + esc(g.name) + '">' +
          '<label class="kp-map-chk"><input type="checkbox" data-kpen="' + esc(g.id) + '"' + (enabled ? ' checked' : '') + '>' +
          '<span class="kp-map-name"><b>' + esc(g.name) + '</b>' + badges + '</span></label>' +
          '<select class="kp-map-sel" data-kpmap="' + esc(g.id) + '" aria-label="Сопоставление для ' + esc(g.name) + '">' +
          '<option value=""' + (!mappedVal ? ' selected' : '') + '>— не привязана —</option>' +
          (!hasExactLocal ? '<option value="__self"' + (mappedVal === '__self' ? ' selected' : '') + '>＋ Создать «' + esc(g.name) + '» (' + esc(autoLabel) + ')</option>' : '') +
          st.groups.map(function (lg) {
            return '<option value="' + esc(lg) + '"' + (mappedVal === lg ? ' selected' : '') + '>' + esc(lg) + '</option>';
          }).join('') +
          '</select></div>';
      }).join('');

      var filterToolsHtml = list.length > 8
        ? '<div class="filter-pills" style="margin-bottom:8px">' +
          '<input type="text" class="inline-search" id="kp-search" value="' + esc(kpSearch) + '" placeholder="Поиск группы Kepler…" autocomplete="off" style="flex:1 1 180px;margin:0" aria-label="Поиск группы Kepler">' +
          [['all', 'Все'], ['active', 'Активные'], ['unmapped', 'Не привязаны']].map(function (fp) {
            return '<button type="button" class="link-pill' + (kpFilter === fp[0] ? ' is-on' : '') + '" data-kpflt="' + fp[0] + '">' + fp[1] + '</button>';
          }).join('') + '</div>'
        : '';

      box.innerHTML = '<div class="kp-map-box">' +
        '<div class="card-head" style="margin-bottom:6px"><h3>Сопоставление групп Kepler <small>' + enabledCnt + ' из ' + list.length + ' учитываются</small></h3></div>' +
        '<p class="small muted" style="margin:0 0 8px">Группы со словом «Склад» отключены по умолчанию (это замесы комбикорма). Новые отмеченные группы можно автоматически создать в справочнике с определением типа/возраста.</p>' +
        filterToolsHtml +
        '<div class="kp-map-grid">' + rowsHtml + '</div>' +
        '<div class="actions" style="margin-top:10px"><button class="btn btn-primary" type="button" id="kp-save-map">Сохранить сопоставление</button></div>' +
        '</div>';

      var applyKpFilter = function () {
        var q = kpSearch.trim().toLowerCase();
        $$('.kp-map-row[data-kpid]', box).forEach(function (rowEl) {
          var nm = (rowEl.dataset.kpname || '').toLowerCase();
          var chk = $('[data-kpen]', rowEl), sel = $('[data-kpmap]', rowEl);
          var isEnabled = Boolean(chk && chk.checked);
          var mapped = sel ? sel.value : '';
          var vis = true;
          if (q && nm.indexOf(q) < 0 && mapped.toLowerCase().indexOf(q) < 0) vis = false;
          if (vis && kpFilter === 'active' && !isEnabled) vis = false;
          if (vis && kpFilter === 'unmapped' && (!isEnabled || Boolean(mapped))) vis = false;
          rowEl.hidden = !vis;
        });
      };
      if ($('#kp-search', box)) {
        $('#kp-search', box).oninput = function (e) { kpSearch = e.target.value; applyKpFilter(); };
      }
      $$('[data-kpflt]', box).forEach(function (fb) {
        fb.onclick = function () {
          kpFilter = fb.dataset.kpflt;
          $$('[data-kpflt]', box).forEach(function (x) { x.classList.toggle('is-on', x === fb); });
          applyKpFilter();
        };
      });
      if (filterToolsHtml && (kpSearch || kpFilter !== 'all')) applyKpFilter();

      var syncDraftFromRow = function (rowEl) {
        if (!rowEl) return;
        if (!keplerDraftMap) keplerDraftMap = {};
        var id = rowEl.dataset.kpid;
        var chk = $('[data-kpen]', rowEl), sel = $('[data-kpmap]', rowEl);
        keplerDraftMap[id] = {
          name: rowEl.dataset.kpname || '',
          enabled: Boolean(chk && chk.checked),
          localGroup: sel ? sel.value : ''
        };
      };
      $$('[data-kpen]', box).forEach(function (cb) {
        cb.onchange = function () {
          var rowEl = cb.closest('.kp-map-row');
          if (!rowEl) return;
          rowEl.classList.toggle('is-off', !cb.checked);
          var sel = $('[data-kpmap]', rowEl);
          if (cb.checked && sel && !sel.value) {
            var nm = rowEl.dataset.kpname || '';
            var matched = T.matchKeplerGroupToLocal(nm, st.groups);
            sel.value = matched || (st.groups.indexOf(nm) >= 0 ? nm : '__self');
          }
          syncDraftFromRow(rowEl);
        };
      });
      $$('[data-kpmap]', box).forEach(function (sel) {
        sel.onchange = function () {
          syncDraftFromRow(sel.closest('.kp-map-row'));
        };
      });
      $('#kp-save-map', box).onclick = function () {
        var mapObj = {};
        $$('.kp-map-row[data-kpid]', box).forEach(function (rowEl) {
          var id = rowEl.dataset.kpid;
          var chk = $('[data-kpen]', rowEl), sel = $('[data-kpmap]', rowEl);
          mapObj[id] = {
            name: rowEl.dataset.kpname || '',
            enabled: Boolean(chk && chk.checked),
            localGroup: sel ? sel.value : ''
          };
        });
        var res = S.saveKeplerMapping(mapObj, false);
        keplerDraftMap = null;
        S.toast('Сохранено сопоставлений: ' + res.mappedCount + (res.addedGroups ? ' · создано групп: ' + res.addedGroups : ''));
        viewSettings();
      };
    }

    function applyKeplerStatusUi(cfg) {
      var tagEl = $('#kp-status-tag');
      if (tagEl) {
        tagEl.innerHTML = cfg.configured
          ? '<span class="tag good">Подключено (' + esc(cfg.tokenMask || 'OK') + ')</span>'
          : '<span class="tag">Не подключено</span>';
      }
      if ($('#kp-url') && cfg.url) $('#kp-url').value = cfg.url;
      if ($('#kp-token')) {
        $('#kp-token').placeholder = cfg.configured
          ? ('Сохранён ключ ' + (cfg.tokenMask || '') + ' — оставьте пустым, чтобы не менять')
          : 'Вставьте ключ из Kepler → API-ключи';
      }
      if ($('#kp-load-groups')) $('#kp-load-groups').hidden = !cfg.configured;
      if ($('#kp-clear')) $('#kp-clear').hidden = !cfg.configured;
      if (!S.state.info) S.state.info = {};
      S.state.info.kepler = Boolean(cfg.configured);
    }

    if ($('#kp-map-box')) {
      renderKeplerMappingBox();
      S.api('/api/kepler/config').then(function (cfg) {
        if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
        applyKeplerStatusUi(cfg);
      }).catch(function () { /* нет связи — обойдёмся локальными данными */ });
    }

    var loadKeplerGroups = function (btn, origLabel) {
      var restore = function () {
        if (btn && origLabel) { btn.disabled = false; btn.textContent = origLabel; }
      };
      return Promise.all([
        S.api('/api/kepler/groups'),
        S.api('/api/kepler/mixers').catch(function () { return null; })
      ]).then(function (arr) {
        var res = arr[0], mixRes = arr[1];
        restore();
        if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
        keplerDirCache = res.groups || [];
        var mxSync = (mixRes && Array.isArray(mixRes.mixers)) ? S.syncKeplerMixers(mixRes.mixers) : { added: 0, updated: 0 };
        if (mxSync.added || mxSync.updated) st = S.settings();
        renderKeplerMappingBox();
        var msg = 'Загружено групп из Kepler: ' + keplerDirCache.length;
        if (mxSync.added || mxSync.updated) msg += ' · миксеров: +' + mxSync.added + (mxSync.updated ? ' (обн. макс. кг: ' + mxSync.updated + ')' : '');
        S.toast(msg);
      }, function (err) {
        restore();
        throw err;
      });
    };

    if ($('#kp-connect')) {
      $('#kp-connect').onclick = function () {
        var btn = $('#kp-connect'), orig = btn.textContent;
        var urlVal = ($('#kp-url') && $('#kp-url').value.trim()) || '';
        var tokVal = ($('#kp-token') && $('#kp-token').value.trim()) || '';
        btn.disabled = true;
        btn.textContent = 'Проверяю…';
        S.api('/api/kepler/config', { url: urlVal, token: tokVal }).then(function (cfg) {
          if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
          if ($('#kp-token')) $('#kp-token').value = '';
          applyKeplerStatusUi(cfg);
          return loadKeplerGroups(btn, orig);
        }).catch(function (e) {
          if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
          btn.disabled = false;
          btn.textContent = orig;
          S.toast(e.message || 'Ошибка подключения к Kepler');
        });
      };
    }
    if ($('#kp-load-groups')) {
      $('#kp-load-groups').onclick = function () {
        var btn = $('#kp-load-groups'), orig = btn.textContent;
        btn.disabled = true;
        btn.textContent = 'Загружаю…';
        loadKeplerGroups(btn, orig).catch(function (e) {
          S.toast(e.message || 'Не удалось загрузить группы Kepler');
        });
      };
    }
    if ($('#kp-clear')) {
      $('#kp-clear').onclick = function () {
        if (!confirm('Отключить интеграцию с Kepler и удалить API-ключ с сервера?')) return;
        var urlVal = ($('#kp-url') && $('#kp-url').value.trim()) || '';
        S.api('/api/kepler/config', { url: urlVal, clear: true }).then(function (cfg) {
          if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
          keplerDirCache = null;
          if ($('#kp-token')) $('#kp-token').value = '';
          applyKeplerStatusUi(cfg);
          renderKeplerMappingBox();
          S.toast('Ключ Kepler удалён');
        }).catch(function (e) { S.toast(e.message); });
      };
    }
    function loadTrash() {
      var body = $('#trash-body');
      body.textContent = 'Загружаю удалённые записи…';
      S.api('/api/trash').then(function (res) {
        if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
        var list = res.records || [];
        if (!list.length) { body.textContent = 'Корзина пуста.'; return; }
        var kindName = { session: 'Просев', intake: 'Потребление', walk: 'Обход группы', manure: 'Промывка навоза', dm: 'СВ кормов', settings: 'Настройки' };
        body.innerHTML = '<div class="hist-list">' + list.map(function (r) {
          var d = r.data || {};
          var label = (kindName[r.kind] || r.kind) + (d.date ? ' · ' + T.ruDate(d.date) : '') + (d.group ? ' · ' + d.group : (d.feed ? ' · ' + d.feed : ''));
          return '<div class="hist-item"><div><strong>' + esc(label) + '</strong>' +
            '<small>' + (r.author ? 'автор: ' + esc(r.author) : 'без автора') + (r.updatedAt ? ' · ' + esc(T.ruDate(r.updatedAt.slice(0, 10))) : '') + '</small></div>' +
            '<button class="btn btn-sm" type="button" data-restore="' + esc(r.id) + '">Восстановить</button></div>';
        }).join('') + '</div>';
        $$('[data-restore]', body).forEach(function (btn) {
          btn.onclick = function () {
            var rid = btn.dataset.restore;
            btn.disabled = true;
            S.api('/api/restore', { id: rid, author: S.state.user || '' }).then(function (r) {
              S.putServerRec(r.record);
              return S.sync();
            }).then(function () {
              if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
              S.toast('Запись восстановлена');
              loadTrash();
            }).catch(function (e) {
              if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
              btn.disabled = false;
              S.toast(e.message);
            });
          };
        });
      }).catch(function (e) {
        if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
        body.textContent = 'Не удалось загрузить корзину: ' + e.message;
        trashLoaded = false;
      });
    }
    if ($('#trash-box')) {
      $('#trash-box').addEventListener('toggle', function () {
        if ($('#trash-box').open && !trashLoaded) { trashLoaded = true; loadTrash(); }
      });
    }
    $$('[data-copy-url]', vEl).forEach(function (btn) {
      btn.onclick = function () {
        var url = btn.dataset.copyUrl;
        var fallback = function () {
          var ta = document.createElement('textarea');
          ta.value = url; ta.style.position = 'fixed'; ta.style.opacity = '0';
          document.body.appendChild(ta); ta.select();
          try { document.execCommand('copy'); S.toast('Адрес скопирован'); } catch (e) { S.toast('Не удалось скопировать'); }
          document.body.removeChild(ta);
        };
        if (navigator.clipboard && root.isSecureContext) {
          navigator.clipboard.writeText(url).then(function () { S.toast('Адрес скопирован'); }, fallback);
        } else {
          fallback();
        }
      };
    });
    if ($('#refresh-net')) {
      $('#refresh-net').onclick = function () {
        var btn = $('#refresh-net');
        btn.disabled = true;
        btn.textContent = 'Обновляю…';
        S.api('/api/info?refresh=1').then(function (info) {
          S.state.info = info;
          if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
          S.toast('Адреса обновлены');
          viewSettings();
        }).catch(function (e) {
          if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
          btn.disabled = false;
          btn.textContent = 'Обновить адреса';
          S.toast(e.message);
        });
      };
    }
  }

  V.setSettingsTab = setSettingsTab;
  V.viewSettings = viewSettings;
})(window);
