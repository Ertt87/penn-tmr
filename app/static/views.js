/* Экраны приложения «Просевы TMR». */
(function (root) {
  'use strict';
  var T = root.TMR, Ch = root.Charts, S = root.Store, U = root.UI;
  var $ = U.$, $$ = U.$$, esc = U.esc, num = U.num, show = U.show, pad2 = U.pad2;
  var todayIso = U.todayIso, shortDate = U.shortDate, uid = U.uid, nbsp = U.nbsp;
  var cls = U.cls, tag = U.tag, cvClass = U.cvClass, options = U.options, bindSelect = U.bindSelect;
  var trays = U.trays, manureTrays = U.manureTrays, sessionItem = U.sessionItem;

  var view = null;
  function getView() { return view || (view = document.getElementById('view')); }

  var editTimer = null, editFlush = null;
  var intakeEdit = null, intakeLimit = 60, intakeFilterGroup = '';
  var manureEdit = null, manureLimit = 60, manureFilterGroup = '', manureLastSavedGroup = '';
  var dirtyForm = false;
  var hist = { group: '', kind: '', verdict: '' }, histLimit = 50;
  var trendGroup = '';
  var period = { from: '', to: '', preset: 'all' };

  function resetEditState() {
    intakeEdit = null;
    manureEdit = null;
    dirtyForm = false;
  }
  function isDirty() { return dirtyForm; }
  function flushEdit() { if (editFlush) { editFlush(); editFlush = null; } }

  // ------------------------------------------------------------ первый вход: кто вы
  function viewWho() {
    var st = S.settings(), vEl = getView(), hasUsers = st.users.length > 0;
    vEl.innerHTML = '<div class="fade-in"><div class="hero"><h1>Здравствуйте!</h1><p>' +
      (hasUsers ? 'Выберите своё имя или введите новое — оно будет подписывать ваши записи. Пароль не нужен.'
        : 'Введите своё имя — оно будет подписывать ваши записи. Пароль не нужен.') + '</p></div>' +
      '<div class="card"><h2>Кто вносит данные</h2>' +
      (hasUsers ? '<div class="actions" id="who-list" style="margin-bottom:10px">' + st.users.map(function (u) {
        return '<button class="btn" type="button" data-user="' + esc(u) + '">' + esc(u) + '</button>';
      }).join('') + '</div>' : '') +
      '<div class="add-row"><input type="text" id="who-new" placeholder="Имя и фамилия, например: Иванова А."><button class="btn btn-primary" type="button" id="who-add">Войти</button></div></div></div>';
    var pick = function (name) {
      name = (name || '').trim();
      if (!name) { S.toast('Введите имя'); return; }
      S.state.user = name;
      S.LS.set('tmr.user', name);
      S.ensureInList('users', name);
      S.updateUserBadge();
      if (root.App && root.App.render) root.App.render();
    };
    $$('[data-user]', vEl).forEach(function (b) { b.onclick = function () { pick(b.dataset.user); }; });
    $('#who-add').onclick = function () { pick($('#who-new').value); };
    $('#who-new').onkeydown = function (e) { if (e.key === 'Enter') pick(e.target.value); };
    if (!hasUsers) setTimeout(function () { var inp = $('#who-new'); if (inp) inp.focus(); }, 0);
  }

  // ------------------------------------------------------------ главная
  function viewHome() {
    var st = S.settings(), all = S.sessions(), today = todayIso(), vEl = getView();
    var byGroup = {};
    all.forEach(function (r) {
      var g = r.data.group;
      if (!g || (r.data.kind || 'TMR') !== 'TMR' || byGroup[g]) return;
      if (T.sessionCalc(r.data, st).n > 0) byGroup[g] = r;
    });
    var groups = Object.keys(byGroup);
    var hasIntakeToday = S.intakes().some(function (r) { return r.data.date === today; });
    var filledCount = all.filter(function (r) { return T.sessionCalc(r.data, st).n > 0; }).length;
    var html = '<div class="fade-in"><div class="hero"><h1>' + (filledCount ? 'Что с кормом сегодня' : 'Начнём с первого просева') + '</h1>' +
      '<p>' + (filledCount ? 'Последний результат по каждой группе и быстрый ввод.' : 'Взвесьте корм на четырёх ситах — приложение сразу покажет структуру и однородность.') + '</p>' +
      '<div class="actions"><a class="btn btn-corn" href="#/new">＋ Новый просев</a><a class="btn btn-ghost hero-btn" href="#/intake">Потребление за сутки</a><a class="btn btn-ghost hero-btn" href="#/manure">Промывка навоза</a></div></div>';
    if (groups.length) {
      html += '<h2 style="margin:4px 0 10px">Группы <small class="muted" style="font:400 13px var(--body)">нажмите — откроется общая картина по группе</small></h2><div class="grid cols-2">';
      groups.forEach(function (g) {
        var rec = byGroup[g], c = T.sessionCalc(rec.data, st), days = T.dayNum(today) - T.dayNum(rec.data.date);
        var ago = days === 0 ? 'сегодня' : days === 1 ? 'вчера' : days <= 60 ? days + '\u00A0дн. назад' : T.ruDate(rec.data.date);
        var lm = S.manures().filter(function (r) { return r.data.group === g; })[0], lmc = lm ? T.manureCalc(lm.data, st) : null;
        var mtag = lmc && lmc.valid ? '<span class="tag ' + cls(lmc.verdict) + '">навоз: ' + esc(lmc.verdict.toLowerCase()) + '</span>' : '';
        html += '<a class="card" style="text-decoration:none;color:inherit;margin:0" href="#/group/' + encodeURIComponent(g) + '"><h2>' + esc(g) + '<small>' + esc(ago) + (days > 14 ? ' — пора просеять' : '') + '</small></h2>' +
          trays(c.mean, c.norms, c.fl) + '<div class="item-tags" style="margin-top:12px">' + tag(c.struct) + tag(c.unif) + tag(c.sort) + mtag + '</div></a>';
      });
      html += '</div>';
    }
    if (all.length && !hasIntakeToday) {
      html += '<div class="card" style="margin-top:14px"><h2>Потребление за сегодня не внесено</h2><p class="muted" style="margin:0 0 10px">Роздано, остатки и поголовье — и вы увидите сухое вещество на голову.</p><a class="btn" href="#/intake">Внести</a></div>';
    }
    if (all.length) {
      html += '<h2 style="margin:18px 0 10px">Недавние замесы</h2>' + all.slice(0, 5).map(function (r) { return sessionItem(r, st); }).join('') +
        (all.length > 5 ? '<a class="btn btn-block btn-ghost" href="#/history">Вся история (' + all.length + ')</a>' : '');
    } else {
      html += '<div class="card"><h2>С чего начать</h2><ol class="steps"><li>Откройте «Настройки» и внесите свои группы, миксеры и операторов.</li><li>Возьмите 10 проб вдоль кормового стола сразу после раздачи.</li><li>Нажмите «Новый просев» и вводите массы по мере взвешивания.</li></ol><a class="btn" href="#/help">Как отбирать пробы и сеять</a></div>';
    }
    html += '<div class="actions" style="margin-top:16px"><a class="btn btn-ghost" href="#/summary">Сводка за период</a><a class="btn btn-ghost" href="#/help">Как отбирать пробы и сеять</a></div>';
    vEl.innerHTML = html + '</div>';
  }

  // ------------------------------------------------------------ ввод просева
  function newSession() {
    var st = S.settings(), today = todayIso();
    var grp = S.state.lastGroup && st.groups.indexOf(S.state.lastGroup) >= 0 ? S.state.lastGroup : '';
    var loadNo = S.nextLoadNo(today, grp, 'TMR', null);
    S.state.draft = {
      id: uid(),
      kind: 'session',
      data: {
        date: today,
        group: grp,
        loadNo: loadNo,
        kind: 'TMR',
        samples: [{ type: 'fresh', point: 1, w: [null, null, null, null] }],
        createdAt: new Date().toISOString()
      }
    };
    location.replace('#/edit/' + S.state.draft.id);
  }

  function viewEdit(id) {
    var rec = S.getRec(id), vEl = getView();
    if (!rec) {
      vEl.innerHTML = '<div class="empty"><b>Замес не найден</b>Возможно, его удалили на другом устройстве.<br><br><a class="btn" href="#/history">К истории</a></div>';
      return;
    }
    var s = rec.data, st = S.settings();
    var commit = function () {
      clearTimeout(editTimer);
      editTimer = null;
      var hasWeights = s.samples.some(function (x) { return x.w.some(T.isNum); });
      if (!hasWeights) return;
      if (S.state.draft && S.state.draft.id === id) S.state.draft = null;
      S.save(rec);
    };
    var touch = function () {
      clearTimeout(editTimer);
      editTimer = setTimeout(commit, 2500);
      updateLive();
    };
    editFlush = function () { if (editTimer) commit(); };

    var sampleHtml = function (x, i) {
      var isRef = x.type === 'ref';
      return '<div class="sample" data-i="' + i + '"><div class="sample-head">' +
        (isRef ? '<span class="pt">Остатки</span>' : '<label class="pt">Точка <input type="text" inputmode="numeric" data-f="point" value="' + show(x.point) + '" aria-label="Номер точки"></label>') +
        '<span class="spacer"></span><span class="total"></span><button class="x" type="button" data-del="' + i + '" title="Убрать пробу" aria-label="Убрать пробу">×</button></div>' +
        (isRef ? '<div class="ref-extra"><label class="field"><span>Часов после раздачи</span><input type="text" inputmode="decimal" data-f="hours" value="' + show(x.hours) + '" placeholder="24"></label>' +
          '<label class="field"><span>Остаток, % от раздачи</span><input type="text" inputmode="decimal" data-f="refpct" value="' + show(x.refpct) + '" placeholder="3"></label></div>' : '') +
        '<div class="sieves">' + T.SIEVES.map(function (name, k) {
          return '<label class="sv"><span>' + name + ', г</span><input type="text" inputmode="decimal" enterkeyhint="' + (k < 3 ? 'next' : 'done') + '" data-f="w' + k + '" value="' + show(x.w[k]) + '" autocomplete="off"><span class="pct"></span></label>';
        }).join('') + '</div></div>';
    };
    var listHtml = function (type) { return s.samples.map(function (x, i) { return x.type === type ? sampleHtml(x, i) : ''; }).join(''); };

    var encId = esc(encodeURIComponent(id));
    vEl.innerHTML = '<div class="has-livebar"><div class="page-head"><div><h1>Просев</h1><p>Данные сохраняются сами после ввода массы пробы.</p></div>' +
      '<div class="actions"><a class="btn btn-primary" href="#/s/' + encId + '" id="to-report">Открыть отчёт</a></div></div>' +
      '<div class="grid cols"><div>' +
      '<div class="card"><h2>Замес</h2><div class="fields">' +
      '<label class="field"><span>Дата раздачи</span><input type="date" id="f-date" value="' + esc(s.date) + '"></label>' +
      '<label class="field"><span>Группа</span><select id="f-group">' + options(st.groups, s.group, '— группа —', 'новая группа') + '</select></label>' +
      '<label class="field"><span>№ замеса за день</span><input type="text" inputmode="numeric" id="f-load" value="' + show(s.loadNo || 1) + '"></label>' +
      '<div class="field wide"><span>Что сеем</span><div class="seg" id="f-kind">' + T.KINDS.map(function (k) {
        return '<button type="button" data-kind="' + k + '"' + (s.kind === k ? ' class="is-on"' : '') + '>' + esc(k) + '</button>';
      }).join('') + '</div></div>' +
      '</div><div id="load-warn"></div><details class="more"' + (s.mixer || s.oper || T.isNum(s.dm) || T.isNum(s.ndf) ? ' open' : '') + '><summary>Параметры замеса: миксер, оператор, СВ, NDF</summary><div class="fields" style="margin-top:10px">' +
      '<label class="field"><span>Миксер</span><select id="f-mixer">' + options(st.mixers, s.mixer, '—', 'новый миксер') + '</select></label>' +
      '<label class="field"><span>Оператор</span><select id="f-oper">' + options(st.opers, s.oper, '—', 'новый оператор') + '</select></label>' +
      '<label class="field"><span>СВ корма, %</span><input type="text" inputmode="decimal" data-s="dm" value="' + show(s.dm) + '" placeholder="46,5"></label>' +
      '<label class="field"><span>NDF, % СВ</span><input type="text" inputmode="decimal" data-s="ndf" value="' + show(s.ndf) + '" placeholder="30"></label>' +
      '<label class="field"><span>Смешивание, мин</span><input type="text" inputmode="decimal" data-s="mixmin" value="' + show(s.mixmin) + '" placeholder="после загрузки"></label>' +
      '<label class="field"><span>Загрузка, кг</span><input type="text" inputmode="decimal" data-s="loadkg" value="' + show(s.loadkg) + '"></label>' +
      '<label class="field wide"><span>Комментарий</span><input type="text" id="f-comment" value="' + esc(s.comment || '') + '"></label></div></details></div>' +

      '<div class="card"><h2>Пробы свежего корма <small id="cnt"></small></h2><div class="progress" id="progress"></div>' +
      '<div id="fresh" class="samples-grid">' + listHtml('fresh') + '</div>' +
      '<button class="btn btn-block" type="button" id="add-fresh" style="margin-top:10px">＋ Следующая проба</button>' +
      '<p class="small muted" style="margin:10px 0 0">Enter переводит на следующее сито, а после четвёртого — открывает следующую пробу. Пустое сито — впишите 0.</p></div>' +

      '<div class="card"><h2>Остатки <small>для оценки сортировки</small></h2><div id="refs">' + listHtml('ref') + '</div>' +
      '<button class="btn btn-block btn-ghost" type="button" id="add-ref">＋ Проба остатков</button></div>' +

      '<div class="actions no-print"><button class="btn btn-danger" type="button" id="del">Удалить замес</button></div></div>' +
      '<aside class="live-desktop"><div class="card live"><h2>Сейчас получается</h2><div id="live"></div></div></aside></div>' +
      '<div class="livebar" id="livebar"><span class="lb-main" id="lb-main"></span><a href="#/s/' + encId + '" id="lb-report">Отчёт →</a></div></div>';

    function paintLoadWarning() {
      var box = $('#load-warn');
      if (!box) return;
      if (S.hasLoadConflict(s.date, s.group, s.kind, s.loadNo, id)) {
        var next = S.nextLoadNo(s.date, s.group, s.kind, id);
        box.innerHTML = '<div class="warn-inline"><span>За ' + esc(T.ruDate(s.date)) + ' по этой группе уже есть замес №\u00A0' + esc(String(s.loadNo || 1)) +
          ' — при выгрузке в Excel их пробы объединятся.</span><button class="btn btn-sm" type="button" id="fix-load">Поставить №\u00A0' + next + '</button></div>';
        $('#fix-load').onclick = function () {
          s.loadNo = next;
          $('#f-load').value = show(next);
          paintLoadWarning();
          touch();
        };
      } else {
        box.innerHTML = '';
      }
    }

    function updateLive() {
      var c = T.sessionCalc(s, st), byIdx = {};
      c.rows.concat(c.refRows).forEach(function (r) { byIdx[r.idx] = r; });
      $$('.sample', vEl).forEach(function (el) {
        var r = byIdx[+el.dataset.i], pcts = $$('.pct', el);
        el.classList.toggle('is-ok', !!r && (!r.fl || r.fl.every(function (f) { return !f; })));
        el.classList.toggle('is-bad', !!r && !!r.fl && r.fl.some(function (f) { return f; }));
        $('.total', el).textContent = r ? 'всего ' + T.fmt(r.total, 1) + '\u00A0г' + (r.weightWarn ? ' · навеска вне нормы' : '') : '';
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
          '<div class="live-row"><span>Структура</span>' + tag(c.struct) + '</div>';
        if (c.kind === 'TMR') {
          live += '<div class="live-row"><span>CV 8\u00A0мм</span><b class="t-' + cvClass(c.cv8, st) + '">' + (T.isNum(c.cv8) ? T.fix(c.cv8, 2) + '\u00A0%' : '—') + '</b></div>' +
            '<div class="live-row"><span>CV 4\u00A0мм + поддон</span><b class="t-' + cvClass(c.cvBot, st) + '">' + (T.isNum(c.cvBot) ? T.fix(c.cvBot, 2) + '\u00A0%' : '—') + '</b></div>' +
            '<div class="live-row"><span>Однородность</span>' + tag(c.unif) + '</div>';
          if (c.n < st.p.nMin) live += '<p class="small muted" style="margin:8px 0 0">Оценка однородности появится с ' + st.p.nMin + '-й пробы; по протоколу нужно ' + st.p.nRec + '.</p>';
        }
        if (c.sort) live += '<div class="live-row"><span>Сортировка</span>' + tag(c.sort.split(':')[0]) + '</div>';
        live += '<div class="live-row"><span>Крупнее 4\u00A0мм</span><b>' + T.fix(c.pef, 1) + '\u00A0%</b></div>' +
          (c.pendf !== null ? '<div class="live-row"><span>peNDF</span><b>' + T.fix(c.pendf, 1) + '\u00A0% СВ</b></div>' : '') + '</div>';
        bar = 'Проб ' + c.n + ' · ' + c.struct + (c.kind === 'TMR' && T.isNum(c.worst) ? ' · CV ' + T.fix(c.worst, 1) + '\u00A0%' : '');
      }
      if (!s.group) {
        live = '<p class="t-bad" style="margin:0 0 10px;font-weight:600">Выберите группу — без неё замес не попадёт в графики.</p>' + live;
        bar = 'Выберите группу · ' + bar;
      }
      $('#live').innerHTML = live;
      $('#lb-main').textContent = bar;
      paintLoadWarning();
    }

    var syncDraftLoadNo = function () {
      if (S.state.draft && S.state.draft.id === id) {
        s.loadNo = S.nextLoadNo(s.date, s.group, s.kind, id);
        $('#f-load').value = show(s.loadNo);
      }
    };

    $('#f-date').onchange = function (e) { if (e.target.value) { s.date = e.target.value; syncDraftLoadNo(); touch(); } };
    bindSelect($('#f-group'), 'groups', function (v) { s.group = v; S.state.lastGroup = v; S.LS.set('tmr.lastGroup', v); syncDraftLoadNo(); touch(); });
    bindSelect($('#f-mixer'), 'mixers', function (v) { s.mixer = v; touch(); });
    bindSelect($('#f-oper'), 'opers', function (v) { s.oper = v; touch(); });
    $('#f-load').oninput = function (e) { var v = num(e.target.value); s.loadNo = v && v > 0 ? Math.round(v) : 1; touch(); };
    $('#f-comment').oninput = function (e) { s.comment = e.target.value; touch(); };
    $$('[data-s]', vEl).forEach(function (inp) {
      inp.oninput = function () {
        var k = inp.dataset.s, v = num(inp.value);
        if (v !== null && (v < 0 || ((k === 'dm' || k === 'ndf') && v > 100))) {
          S.toast((k === 'dm' || k === 'ndf') ? 'Значение должно быть от 0 до 100 %' : 'Значение не может быть отрицательным');
          return;
        }
        s[k] = v;
        touch();
      };
    });
    $$('#f-kind button').forEach(function (b) {
      b.onclick = function () {
        s.kind = b.dataset.kind;
        $$('#f-kind button').forEach(function (x) { x.classList.toggle('is-on', x === b); });
        st = S.settings();
        syncDraftLoadNo();
        touch();
      };
    });

    var guardReport = function (e) {
      if (!T.sessionCalc(s, st).n) {
        e.preventDefault();
        S.toast('Сначала введите массы хотя бы одной пробы');
      } else {
        flushEdit();
      }
    };
    $('#to-report').onclick = guardReport;
    $('#lb-report').onclick = guardReport;

    var redraw = function (focusIdx) {
      $('#fresh').innerHTML = listHtml('fresh');
      $('#refs').innerHTML = listHtml('ref');
      updateLive();
      if (focusIdx !== undefined) {
        var el = $('.sample[data-i="' + focusIdx + '"] [data-f="w0"]', vEl);
        if (el) { el.focus(); el.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
      }
    };
    var addSample = function (type) {
      var pts = s.samples.filter(function (x) { return x.type === 'fresh' && T.isNum(x.point); }).map(function (x) { return x.point; });
      var x = type === 'ref'
        ? { type: 'ref', w: [null, null, null, null], hours: 24, refpct: null }
        : { type: 'fresh', point: (pts.length ? Math.max.apply(null, pts) : 0) + 1, w: [null, null, null, null] };
      s.samples.push(x);
      redraw(s.samples.length - 1);
      touch();
    };
    $('#add-fresh').onclick = function () { addSample('fresh'); };
    $('#add-ref').onclick = function () { addSample('ref'); };
    vEl.oninput = function (e) {
      var inp = e.target, box = inp.closest && inp.closest('.sample');
      if (!box || !inp.dataset.f) return;
      var x = s.samples[+box.dataset.i], f = inp.dataset.f, v = num(inp.value);
      if (v !== null && (v < 0 || (f === 'refpct' && v > 100))) {
        S.toast(f === 'refpct' ? 'Остаток должен быть от 0 до 100 %' : 'Значение не может быть отрицательным');
        return;
      }
      if (f.charAt(0) === 'w') x.w[+f.charAt(1)] = v; else x[f] = v;
      touch();
    };
    vEl.onclick = function (e) {
      var b = e.target.closest && e.target.closest('[data-del]');
      if (!b) return;
      var i = +b.dataset.del, x = s.samples[i];
      if (x.w.some(T.isNum) && !confirm('Убрать эту пробу?')) return;
      s.samples.splice(i, 1);
      redraw();
      touch();
    };
    vEl.onkeydown = function (e) {
      if (e.key !== 'Enter' || !e.target.dataset || !e.target.dataset.f) return;
      e.preventDefault();
      var box = e.target.closest('.sample'), inputs = $$('input', box), k = inputs.indexOf(e.target);
      if (k < inputs.length - 1) { inputs[k + 1].focus(); inputs[k + 1].select(); return; }
      var x = s.samples[+box.dataset.i];
      if (x.type === 'fresh' && x.w.every(T.isNum)) {
        var next = box.nextElementSibling;
        if (next && next.classList.contains('sample')) $('[data-f="w0"]', next).focus(); else addSample('fresh');
      }
    };
    $('#del').onclick = function () {
      if (!confirm('Удалить этот замес со всеми пробами?')) return;
      clearTimeout(editTimer); editTimer = null; editFlush = null;
      if (S.state.recs[id]) { rec.deleted = true; S.save(rec); }
      S.state.draft = null;
      S.toast('Замес удалён');
      location.hash = '#/history';
    };
    updateLive();
  }

  // ------------------------------------------------------------ отчёт по замесу
  function hints(c, st) {
    var h = {};
    if (c.kind === 'TMR' && /Неоднородно|Допустимо/.test(c.unif)) {
      h.unif = 'Что проверить: время смешивания после последнего компонента (обычно 3–5 мин), не перегружен ли миксер, износ ножей и шнеков, ровно ли стоит миксер, порядок загрузки.';
    }
    if (T.isNum(c.drift) && Math.abs(c.drift) >= 3 && c.n >= st.p.nMin) {
      h.drift = 'Доля мелкой фракции ' + (c.drift > 0 ? 'растёт' : 'падает') + ' от начала раздачи к концу на ' + T.fmt(Math.abs(c.drift), 1) + '\u00A0п.п. — так бывает при перекосе миксера или загрузке не по центру.';
    }
    var f = c.fl || [], structParts = [];
    if (f[0] > 0) structParts.push('Длинных частиц больше нормы — их легче отсортировать. Проверьте измельчение сена и соломы.');
    if (f[1] < 0 || f[3] > 0) structParts.push('Корм мельче нормы — меньше структурной клетчатки. Проверьте длину резки и не слишком ли долго идёт смешивание.');
    else if (f[0] < 0) structParts.push('Длинных частиц меньше нормы — возможен недостаток структурной клетчатки.');
    if (f[2] > 0) structParts.push('На сите 4 мм больше нормы — проверьте, нет ли избытка дроблёного зерна, гранул или коротко нарезанного силоса (зерно на сите 4 мм завышает оценку > 4 мм).');
    else if (f[2] < 0) structParts.push('На сите 4 мм меньше нормы — проверьте распределение средних фракций корма.');
    if (structParts.length) h.struct = structParts.join(' ');
    if (c.sort && c.delta) {
      h.sort = c.delta[0] > st.p.sortThr
        ? 'В остатках больше длинных частиц, чем в свежем корме: коровы их оставляют. Помогают более мелкая резка грубых кормов, добавление воды или патоки, более частое подталкивание.'
        : /^Сортировка/.test(c.sort) ? 'Состав остатков заметно отличается от розданного корма — коровы выбирают часть рациона.' : '';
    }
    return h;
  }

  function viewReport(id) {
    var rec = S.getRec(id), vEl = getView();
    if (!rec) {
      vEl.innerHTML = '<div class="empty"><b>Замес не найден</b><a class="btn" href="#/history">К истории</a></div>';
      return;
    }
    var s = rec.data, st = S.settings(), c = T.sessionCalc(s, st), it = S.intakeFor(s.date, s.group), h = hints(c, st);
    var text = T.summaryText(s, c, st, it);
    var meta = [T.ruDate(s.date), c.kind === 'TMR' ? 'TMR' : c.kind];
    if (s.mixer) meta.push('миксер ' + s.mixer);
    if (s.oper) meta.push('оператор ' + s.oper);
    if (T.isNum(s.mixmin)) meta.push('смешивание ' + T.fmt(s.mixmin, 1) + '\u00A0мин');
    if (T.isNum(s.loadkg)) meta.push('загрузка ' + T.fmt(s.loadkg, 0) + '\u00A0кг');

    var encId = esc(encodeURIComponent(id));
    var html = '<div class="fade-in"><div class="page-head"><div><h1>' + esc(s.group || 'Без группы') + (s.loadNo && s.loadNo !== 1 ? ' · замес ' + esc(String(s.loadNo)) : '') + '</h1><p>' + esc(meta.join(' · ')) +
      (rec.author ? ' · внёс(ла) ' + esc(rec.author) : '') + '</p></div><div class="actions no-print"><a class="btn" href="#/edit/' + encId + '">Изменить</a></div></div>';
    if (!c.n) {
      vEl.innerHTML = html + '<div class="empty card"><b>Проб пока нет</b>Введите массы на ситах — отчёт построится сам.<br><br><a class="btn btn-primary" href="#/edit/' + encId + '">Ввести пробы</a></div></div>';
      return;
    }

    var v = '<div class="verdicts">';
    v += '<div class="verdict ' + cls(c.struct) + '"><h3>Структура</h3><div class="v-main">' + esc(nbsp(c.struct)) + '</div><p>Среднее по ' + c.n + ' пробам' +
      (c.kind === 'TMR' ? ' против норм «' + esc(st.activeNorm) + '»' : '') + '.</p>' + (h.struct ? '<p class="hint">' + esc(h.struct) + '</p>' : '') + '</div>';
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

    var pefCls = c.kind === 'TMR' ? (c.pef >= st.p.pefMin && c.pef <= st.p.pefMax ? 'good' : 'warn') : '';
    var k = '<div class="kpis"><div class="kpi"><span>Крупнее 4\u00A0мм</span><b class="t-' + pefCls + '">' + T.fix(c.pef, 1) + '\u00A0%</b><small>' + (c.kind === 'TMR' ? 'цель ' + st.p.pefMin + '–' + st.p.pefMax : 'физически эффективная доля') + '</small></div>' +
      '<div class="kpi"><span>peNDF</span><b>' + (c.pendf !== null ? T.fix(c.pendf, 1) + '\u00A0%' : '—') + '</b><small>' + (c.pendf !== null ? 'цель ' + st.p.peMin + '–' + st.p.peMax + '\u00A0% СВ' : 'укажите NDF рациона') + '</small></div>' +
      '<div class="kpi"><span>Средний размер</span><b>' + T.fix(c.dgm, 1) + '\u00A0мм</b><small>геом. ст. откл. ' + T.fix(c.sgm, 2) + '</small></div>' +
      '<div class="kpi"><span>Потребление СВ</span><b>' + (it && T.isNum(it.dmi) ? T.fix(it.dmi, 1) + '\u00A0кг' : '—') + '</b><small>' + (it && T.isNum(it.dmi) ? 'на голову; остаток ' + T.fix(it.refpct, 1) + '\u00A0%' + (c.pendf !== null ? '; peNDF ' + T.fix(it.dmi * c.pendf / 100, 2) + '\u00A0кг' : '') : 'нет записи за эти сутки') + '</small></div></div>';

    var sortedRows = c.rows.slice().sort(function (a, b) {
      var pa = T.isNum(a.point) ? a.point : (a.idx + 1);
      var pb = T.isNum(b.point) ? b.point : (b.idx + 1);
      return pa - pb || a.idx - b.idx;
    });
    var chart = c.n > 1 ? Ch.line({
      title: 'Вдоль кормового стола, % массы пробы',
      xTitle: 'точка отбора (1 — начало раздачи)',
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
    }).join('') + '<td></td><td class="muted">' + (c.kind === 'TMR' ? st.p.pefMin + '–' + st.p.pefMax : '') + '</td></tr></tbody></table></div>';

    var refs = '';
    if (c.nref) {
      refs = '<div class="card"><h2>Остатки <small>разница со свежим кормом, п.п.</small></h2><div class="tbl-wrap"><table><thead><tr><th>Проба</th><th>Часов</th><th>Остаток, %</th><th>19 мм</th><th>8 мм</th><th>4 мм</th><th>Поддон</th></tr></thead><tbody>' +
        c.refRows.map(function (r, i) {
          var row = '<tr><td>Состав ' + (i + 1) + '</td><td>' + (T.isNum(r.hours) ? T.fmt(r.hours, 1) : '') + '</td><td>' + (T.isNum(r.refpct) ? T.fmt(r.refpct, 1) : '') + '</td>' + r.p.map(function (p) { return '<td>' + T.fix(p, 1) + '</td>'; }).join('') + '</tr>';
          if (r.delta) row += '<tr><td class="muted">разница</td><td></td><td></td>' + r.delta.map(function (d) { return '<td class="' + (Math.abs(d) > st.p.sortThr ? 'bad' : '') + '">' + T.signed(d, 1) + '</td>'; }).join('') + '</tr>';
          if (r.index) row += '<tr><td class="muted">индекс сортировки</td><td></td><td></td>' + r.index.map(function (x) { return '<td>' + T.fix(x, 0) + '</td>'; }).join('') + '</tr>';
          return row;
        }).join('') + '</tbody></table></div><p class="small muted" style="margin:10px 0 0">Плюс в разнице — фракции в остатках больше, чем в свежем корме: её оставляют. Индекс 100 — сортировки нет, меньше 100 — фракцию оставляют, больше — выбирают.</p></div>';
    }

    var after = S.manures().filter(function (r) { var d = T.dayNum(r.data.date) - T.dayNum(s.date); return r.data.group === s.group && d >= 0 && d <= st.m.lagDays; }).pop();
    var afterC = after ? T.manureCalc(after.data, st) : null, manureCard = '';
    if (afterC && afterC.valid) {
      manureCard = '<a class="card" style="display:block;margin-top:14px;text-decoration:none;color:inherit" href="#/group/' + encodeURIComponent(s.group) + '"><h2>Навоз после этого замеса <small>' + esc(T.ruDate(after.data.date)) + '</small></h2>' +
        manureTrays(afterC, st) + '<div class="item-tags" style="margin-top:12px">' + tag(afterC.verdict) + (afterC.starchHigh ? '<span class="tag bad">крахмал ' + T.fmt(after.data.starch, 1) + '\u00A0%</span>' : '') + '<span class="tag">общая картина по группе →</span></div></a>';
    }

    html += '<div class="grid cols"><div><div class="card"><h2>Распределение по ситам <small>зелёная рамка — норма</small></h2>' + trays(c.mean, c.norms, c.fl) + '</div>' + k + manureCard +
      (chart ? '<div class="card" style="margin-top:14px">' + chart + '</div>' : '') + '</div><div>' + v +
      (c.notes.length ? '<div class="card" style="margin-top:14px"><h2>Замечания</h2>' + c.notes.map(function (n) { return '<p style="margin:0 0 6px">⚠ ' + esc(nbsp(n)) + '</p>'; }).join('') + '</div>' : '') +
      (s.comment ? '<div class="card" style="margin-top:14px"><h2>Комментарий</h2><p style="margin:0">' + esc(s.comment) + '</p></div>' : '') + '</div></div>' +
      '<div class="card"><h2>Пробы</h2>' + tb + '</div>' + refs +
      '<div class="card no-print"><h2>Отправить результат</h2><div class="actions">' +
      '<button class="btn btn-primary" type="button" id="share">Поделиться в Telegram</button>' +
      (S.state.info.telegram ? '<button class="btn btn-corn" type="button" id="bot">Отправить в чат фермы</button>' : '') +
      '<button class="btn" type="button" id="copy">Скопировать текст</button><button class="btn" type="button" id="png">Скачать картинку</button><button class="btn" type="button" id="print">Печать / PDF</button></div>' +
      (S.state.info.telegram ? '' : '<p class="small muted" style="margin:10px 0 0">Чтобы итог уходил в общий чат одной кнопкой, настройте бота — см. «Настройки».</p>') + '</div>' +
      '<details class="card no-print" id="rep-hist"><summary>История правок</summary><div id="rep-hist-body" class="small muted" style="margin-top:8px">Раскройте, чтобы загрузить прежние версии этой записи.</div></details></div>';

    vEl.innerHTML = html;
    U.bindChartTips(vEl);

    var picture = function () { return Ch.svgToPng(Ch.reportSvg(s, c, st, text)); };
    var fallbackCopy = function () {
      var ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); S.toast('Текст скопирован'); } catch (e) { S.toast('Не удалось скопировать'); }
      document.body.removeChild(ta);
    };
    var copy = function () {
      if (navigator.clipboard && root.isSecureContext) {
        return navigator.clipboard.writeText(text).then(function () { S.toast('Текст скопирован'); }, fallbackCopy);
      }
      fallbackCopy();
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
      copy();
      location.href = 'tg://msg?text=' + encodeURIComponent(text);
      setTimeout(function () { S.toast('Если Telegram не открылся — текст уже скопирован, вставьте его в чат'); }, 900);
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
    $('#rep-hist').addEventListener('toggle', function () {
      var box = $('#rep-hist');
      if (!box.open || histLoaded) return;
      histLoaded = true;
      var body = $('#rep-hist-body');
      body.textContent = 'Загружаю историю…';
      S.api('/api/history?id=' + encodeURIComponent(id)).then(function (res) {
        if (root.App && root.App.renderSeq && root.App.renderSeq() !== reportSeq) return;
        var vers = res.versions || [];
        if (!vers.length) { body.textContent = 'Прежних версий нет — запись ещё не правилась.'; return; }
        body.innerHTML = '<div class="hist-list">' + vers.map(function (ver) {
          var d = ver.data || {}, cnt = (d.samples || []).filter(function (x) { return x.type !== 'ref' && (x.w || []).some(T.isNum); }).length;
          var when = ver.replacedAt ? T.ruDate(ver.replacedAt.slice(0, 10)) + ' ' + ver.replacedAt.slice(11, 16) : '';
          var rStr = esc(String(ver.rev));
          return '<div class="hist-item"><div><strong>Ревизия №\u00A0' + rStr + ' · проб: ' + cnt + (ver.deleted ? ' (была удалена)' : '') + '</strong>' +
            '<small>Заменена: ' + esc(when || '—') + (ver.author ? ' · автор: ' + esc(ver.author) : '') + (d.comment ? ' · «' + esc(d.comment) + '»' : '') + '</small></div>' +
            '<button class="btn btn-sm" type="button" data-rev="' + rStr + '">Вернуть эту версию</button></div>';
        }).join('') + '</div>';
        $$('[data-rev]', body).forEach(function (btn) {
          btn.onclick = function () {
            var targetRev = +btn.dataset.rev;
            if (!confirm('Вернуть замес к ревизии № ' + targetRev + '? Текущее состояние сохранится в истории.')) return;
            btn.disabled = true;
            S.api('/api/restore', { id: id, rev: targetRev, author: S.state.user || '' }).then(function (r) {
              if (r.record) { S.state.recs[r.record.id] = r.record; S.persist(); }
              return S.sync();
            }).then(function () {
              if (root.App && root.App.renderSeq && root.App.renderSeq() !== reportSeq) return;
              S.toast('Версия восстановлена');
              viewReport(id);
            }).catch(function (e) {
              if (root.App && root.App.renderSeq && root.App.renderSeq() !== reportSeq) return;
              btn.disabled = false;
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

  // ------------------------------------------------------------ история
  function viewHistory() {
    var st = S.settings(), all = S.sessions(), vEl = getView();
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
    vEl.innerHTML = '<div class="page-head"><div><h1>История</h1><p>Показано ' + shown.length + ' из ' + rows.length + ' (всего ' + all.length + ' замесов)</p></div>' +
      '<div class="actions"><a class="btn only-phone" href="#/summary">Сводка</a><a class="btn btn-primary" href="#/new">＋ Новый просев</a></div></div>' +
      '<div class="card"><div class="fields"><label class="field"><span>Группа</span><select id="h-group">' + options(groups, hist.group, 'все группы') + '</select></label>' +
      '<label class="field"><span>Что сеяли</span><select id="h-kind">' + options(T.KINDS, hist.kind, 'всё') + '</select></label>' +
      '<label class="field"><span>Показать</span><select id="h-verdict"><option value="">все</option><option value="bad"' + (hist.verdict === 'bad' ? ' selected' : '') + '>только с замечаниями</option><option value="good"' + (hist.verdict === 'good' ? ' selected' : '') + '>только без замечаний</option></select></label></div></div>' +
      (shown.length ? shown.map(function (r) { return sessionItem(r, st); }).join('') +
        (rows.length > shown.length ? '<button class="btn btn-block" type="button" id="h-more">Показать ещё (+50, осталось ' + (rows.length - shown.length) + ')</button>' : '')
        : '<div class="empty card"><b>' + (all.length ? 'Ничего не найдено' : 'Истории пока нет') + '</b>' + (all.length ? 'Измените отбор.' : 'Первый просев появится здесь.') + '</div>');
    $('#h-group').onchange = function (e) { hist.group = e.target.value; histLimit = 50; viewHistory(); };
    $('#h-kind').onchange = function (e) { hist.kind = e.target.value; histLimit = 50; viewHistory(); };
    $('#h-verdict').onchange = function (e) { hist.verdict = e.target.value; histLimit = 50; viewHistory(); };
    if ($('#h-more')) $('#h-more').onclick = function () { histLimit += 50; viewHistory(); };
  }

  // ------------------------------------------------------------ динамика и группы
  function groupPicture(group, st) {
    var g = T.groupInsights(group, S.allData(), st), ch = g.chain;
    var tile = function (title, href, main, sub, level, date) {
      return '<a class="tile ' + (level || '') + '" href="' + href + '"><span class="tile-t">' + title + '</span><b>' + main + '</b><span class="tile-s">' + sub + '</span>' +
        '<span class="tile-d">' + (date ? esc(T.ruDate(date)) : 'нет данных') + '</span></a>';
    };
    var lvl = function (text) { var c2 = cls(text); return c2 === 'good' ? 'good' : c2 === 'warn' ? 'warn' : c2 === 'bad' ? 'bad' : ''; };
    var recOf = function (data) { var r = S.list('session').filter(function (x) { return x.data === data; })[0]; return r ? '#/s/' + esc(encodeURIComponent(r.id)) : '#/history'; };
    var h = '<div class="chain">';
    h += ch.feed ? tile('Корм на столе', recOf(ch.feed.s), esc(nbsp(ch.feed.c.struct)), 'однородность: ' + esc(ch.feed.c.unif.toLowerCase()) + (T.isNum(ch.feed.c.worst) ? ', CV\u00A0' + T.fix(ch.feed.c.worst, 1) + '\u00A0%' : ''),
      lvl(ch.feed.c.unif) === 'bad' ? 'bad' : lvl(ch.feed.c.struct) || lvl(ch.feed.c.unif), ch.feed.s.date)
      : tile('Корм на столе', '#/new', 'Не просеивали', 'нажмите, чтобы внести просев', '', '');
    h += ch.refs ? tile('Остатки', recOf(ch.refs.s), esc(ch.refs.c.sort.split(':')[0]), ch.refs.c.delta ? '19\u00A0мм ' + T.signed(ch.refs.c.delta[0], 1) + '\u00A0п.п., поддон ' + T.signed(ch.refs.c.delta[3], 1) + '\u00A0п.п.' : '', lvl(ch.refs.c.sort), ch.refs.s.date)
      : tile('Остатки', '#/new', 'Не просеивали', 'проба остатков покажет сортировку', '', '');
    h += ch.intake ? tile('Потребление', '#/intake', T.fix(ch.intake.dmi, 1) + '\u00A0кг СВ', 'на голову; остаток ' + T.fix(ch.intake.refpct, 1) + '\u00A0%' + (T.isNum(ch.intake.dev) ? ', ' + T.signed(ch.intake.dev, 1) + '\u00A0% к среднему' : ''),
      T.isNum(ch.intake.dev) && ch.intake.dev < -5 ? 'warn' : lvl(ch.intake.verdict), ch.intake.row.date)
      : tile('Потребление', '#/intake', 'Не вносили', 'роздано, остатки и поголовье', '', '');
    h += ch.manure ? tile('Навоз', '#/manure', esc(ch.manure.c.verdict), 'верхнее ' + T.fix(ch.manure.c.p[0], 1) + '\u00A0%, нижнее ' + T.fix(ch.manure.c.p[2], 1) + '\u00A0%' + (T.isNum(ch.manure.row.starch) ? ', крахмал ' + T.fmt(ch.manure.row.starch, 1) + '\u00A0%' : ''),
      ch.manure.c.starchHigh ? 'bad' : lvl(ch.manure.c.verdict), ch.manure.row.date)
      : tile('Навоз', '#/manure', 'Не промывали', 'нажмите, чтобы внести промывку', '', '');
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
    var st = S.settings(), all = S.sessions().filter(function (r) { return (r.data.kind || 'TMR') === 'TMR' && T.sessionCalc(r.data, st).n > 0; }), vEl = getView();
    var groups = [];
    all.forEach(function (r) { if (r.data.group && groups.indexOf(r.data.group) < 0) groups.push(r.data.group); });
    S.list('intake').concat(S.list('manure')).forEach(function (r) { if (r.data.group && groups.indexOf(r.data.group) < 0) groups.push(r.data.group); });
    if (!trendGroup || groups.indexOf(trendGroup) < 0) trendGroup = (S.state.lastGroup && groups.indexOf(S.state.lastGroup) >= 0 ? S.state.lastGroup : groups[0]) || '';
    var head = '<div class="page-head"><div><h1>' + esc(trendGroup || 'Группы') + '</h1><p>Общая картина: корм на столе, остатки, потребление и навоз.</p></div>' +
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
      html += '<div class="kpis"><div class="kpi"><span>Замесов</span><b>' + cs.length + '</b><small>на графиках</small></div>' +
        '<div class="kpi"><span>Однородных</span><b>' + (rated ? Math.round(good / rated * 100) + '\u00A0%' : '—') + '</b><small>' + (rated ? good + ' из ' + rated + ' оценённых' : 'мало проб в замесах') + '</small></div>' +
        '<div class="kpi"><span>Последний CV</span><b class="t-' + cvClass(last.worst, st) + '">' + (T.isNum(last.worst) ? T.fix(last.worst, 1) + '\u00A0%' : '—') + '</b><small>худший из двух сит</small></div>' +
        '<div class="kpi"><span>Крупнее 4\u00A0мм</span><b>' + T.fix(last.pef, 1) + '\u00A0%</b><small>последний замес</small></div></div><div class="grid cols-2" style="margin-top:14px">';
      var cvCol = function (v) { return v <= st.p.cvTarget ? Ch.C.good : v <= st.p.cvLimit ? Ch.C.corn : Ch.C.rust; };
      html += '<div class="card">' + Ch.bars({
        title: 'Однородность: худший CV замеса, %', unit: '%', labels: labels,
        series: [{ name: 'CV (8 мм или 4 мм + поддон)', color: Ch.C.green, colorFn: cvCol, vals: cs.map(function (c) { return c.worst; }) }],
        lines: [{ name: 'цель ' + T.fmt(st.p.cvTarget, 1), val: st.p.cvTarget, color: Ch.C.good }, { name: 'допустимо ' + T.fmt(st.p.cvLimit, 1), val: st.p.cvLimit, color: Ch.C.rust }]
      }) + '</div>';
      html += '<div class="card">' + Ch.stack({
        title: 'Структура: распределение по ситам, %', unit: '%', labels: labels,
        parts: T.SIEVES.map(function (n, i) { return { name: n, color: Ch.C.sieve[i], vals: cs.map(function (c) { return c.mean[i]; }) }; })
      }) + '</div>';
      html += '<div class="card">' + Ch.line({
        title: 'Доля частиц крупнее 4 мм, %', unit: '%', labels: labels, bands: [{ from: st.p.pefMin, to: st.p.pefMax }],
        series: [{ name: 'крупнее 4 мм', color: Ch.C.green, vals: cs.map(function (c) { return c.pef; }) }]
      }) + '</div>';
      if (cs.some(function (c) { return c.pendf !== null; })) {
        html += '<div class="card">' + Ch.line({
          title: 'peNDF, % СВ', unit: '% СВ', labels: labels, bands: [{ from: st.p.peMin, to: st.p.peMax }],
          series: [{ name: 'peNDF', color: Ch.C.blue, vals: cs.map(function (c) { return c.pendf; }) }]
        }) + '</div>';
      }
      html += '</div>';
    }
    var ia = T.intakeAll(S.list('intake').map(function (r) { return r.data; }), st).filter(function (c) { return c.row.group === trendGroup && T.isNum(c.dmi); })
      .sort(function (a, b) { return a.row.date.localeCompare(b.row.date); }).slice(-30);
    if (ia.length) {
      var il = ia.map(function (c) { return shortDate(c.row.date); });
      html += '<h2 style="margin:18px 0 10px">Потребление</h2><div class="grid cols-2"><div class="card">' + Ch.line({
        title: 'Сухое вещество на голову, кг в сутки', unit: 'кг', labels: il,
        series: [{ name: 'за сутки', color: Ch.C.green, vals: ia.map(function (c) { return c.dmi; }) }, { name: 'среднее за 7 дней', color: Ch.C.corn, dash: true, vals: ia.map(function (c) { return c.avg7; }) }]
      }) + '</div>' +
        '<div class="card">' + Ch.bars({
          title: 'Остатки корма, % от раздачи', unit: '%', labels: il, bands: [{ from: st.p.refMin, to: st.p.refMax }],
          series: [{ name: 'остаток', color: Ch.C.green, colorFn: function (v) { return v < st.p.refMin || v > st.p.refMax ? Ch.C.corn : Ch.C.good; }, vals: ia.map(function (c) { return c.refpct; }) }]
        }) + '</div></div>';
    }
    var ml = S.manures().filter(function (r) { return r.data.group === trendGroup; }).reverse().map(function (r) { return { row: r.data, c: T.manureCalc(r.data, st) }; }).filter(function (x) { return x.c.valid; }).slice(-30);
    if (ml.length) {
      var mlab = ml.map(function (x) { return shortDate(x.row.date); }), mcol = [Ch.C.rust, Ch.C.corn, Ch.C.good];
      html += '<h2 style="margin:18px 0 10px">Навоз: динамика</h2><div class="grid cols-2"><div class="card">' + Ch.stack({
        title: 'Остаток на ситах при промывке, %', unit: '%', labels: mlab,
        parts: [0, 1, 2].map(function (i) { return { name: (['верхнее ', 'среднее ', 'нижнее '][i]) + (st.m.sieves[i] || ''), color: mcol[i], vals: ml.map(function (x) { return x.c.p[i]; }) }; })
      }) + '</div>';
      if (ml.some(function (x) { return T.isNum(x.row.starch); })) {
        html += '<div class="card">' + Ch.bars({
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

  // ------------------------------------------------------------ потребление
  function viewIntake() {
    var st = S.settings(), recs = S.intakes(), vEl = getView();
    if (intakeEdit && (!S.state.recs[intakeEdit] || S.state.recs[intakeEdit].deleted)) intakeEdit = null;
    var allCalc = T.intakeAll(recs.map(function (r) { return r.data; }), st).map(function (c, idx) {
      return { id: recs[idx].id, calc: c };
    });
    var groupsSeen = st.groups.slice();
    recs.forEach(function (r) { if (r.data.group && groupsSeen.indexOf(r.data.group) < 0) groupsSeen.push(r.data.group); });
    if (intakeFilterGroup && groupsSeen.indexOf(intakeFilterGroup) < 0) intakeFilterGroup = '';

    var cur = intakeEdit ? Object.assign({}, S.state.recs[intakeEdit].data) : { date: todayIso(), group: S.state.lastGroup || '' };
    var prefill = function () {
      if (intakeEdit || !cur.group) return;
      var prev = recs.filter(function (r) { return r.data.group === cur.group; })[0];
      if (prev) { if (!T.isNum(cur.heads)) cur.heads = prev.data.heads; if (!T.isNum(cur.dm)) cur.dm = prev.data.dm; }
    };
    prefill();
    dirtyForm = false;

    vEl.innerHTML = '<div class="page-head"><div><h1>Потребление</h1><p>Одна запись — одна группа за сутки. Считается сухое вещество на голову.</p></div></div>' +
      '<div class="grid cols"><div><div class="card"><h2>' + (intakeEdit ? 'Правка записи' : 'Новая запись') + '</h2><div class="fields">' +
      '<label class="field"><span>Дата</span><input type="date" id="i-date" value="' + esc(cur.date) + '"></label>' +
      '<label class="field"><span>Группа</span><select id="i-group">' + options(st.groups, cur.group, '— группа —', 'новая группа') + '</select></label>' +
      '<label class="field"><span>Голов</span><input type="text" inputmode="numeric" data-i="heads" value="' + show(cur.heads) + '"></label>' +
      '<label class="field"><span>Роздано за сутки, кг</span><input type="text" inputmode="decimal" data-i="fed" value="' + show(cur.fed) + '"></label>' +
      '<label class="field"><span>СВ корма, %</span><input type="text" inputmode="decimal" data-i="dm" value="' + show(cur.dm) + '"></label>' +
      '<label class="field"><span>Остатки, кг</span><input type="text" inputmode="decimal" data-i="ref" value="' + show(cur.ref) + '" placeholder="нет — 0"></label>' +
      '<label class="field"><span>СВ остатков, %</span><input type="text" inputmode="decimal" data-i="refdm" value="' + show(cur.refdm) + '" placeholder="как у корма"></label>' +
      '<label class="field"><span>Комментарий</span><input type="text" id="i-comment" value="' + esc(cur.comment || '') + '"></label></div>' +
      '<div class="actions" style="margin-top:14px"><button class="btn btn-primary" type="button" id="i-save">Сохранить</button>' +
      (intakeEdit ? '<button class="btn" type="button" id="i-cancel">Отмена</button><button class="btn btn-danger" type="button" id="i-del">Удалить</button>' : '') + '</div></div></div>' +
      '<aside><div class="card live"><h2>Получается</h2><div id="i-live"></div></div></aside></div>' +
      '<div class="card" id="i-list-card"></div>';

    var renderList = function () {
      var listCard = $('#i-list-card');
      if (!listCard) return;
      var curFiltered = intakeFilterGroup ? allCalc.filter(function (x) { return x.calc.row.group === intakeFilterGroup; }) : allCalc;
      var curShown = curFiltered.slice(0, intakeLimit);
      listCard.innerHTML = '<h2>Записи <small>показано ' + curShown.length + ' из ' + curFiltered.length + '</small>' +
        '<select id="i-fgroup" aria-label="Фильтр по группе" style="max-width:220px;min-height:38px">' + options(groupsSeen, intakeFilterGroup, 'все группы') + '</select></h2>' +
        (curShown.length ? '<div class="tbl-wrap"><table><thead><tr><th>Дата</th><th class="l">Группа</th><th>Голов</th><th>Роздано, кг</th><th>Остаток, %</th><th>СВ/гол, кг</th><th>Среднее 7 дн.</th><th>Откл., %</th><th class="l">Остатки</th><th></th></tr></thead><tbody>' +
          curShown.map(function (it) {
            var c = it.calc;
            return '<tr><td>' + esc(T.ruDate(c.row.date)) + '</td><td class="l">' + esc(c.row.group) + '</td><td>' + show(c.row.heads) + '</td><td>' + show(c.row.fed) + '</td><td>' + T.fix(c.refpct, 1) + '</td><td><b>' +
              (T.isNum(c.dmi) ? T.fix(c.dmi, 1) : '<span class="muted">роздано ' + T.fix(c.feddm, 1) + '</span>') + '</b></td><td>' + T.fix(c.avg7, 1) + '</td><td>' + T.signed(c.dev, 1) + '</td><td class="l">' +
              (c.verdict ? tag(c.verdict) : '<span class="muted small">' + esc(c.check) + '</span>') + '</td><td><button class="btn btn-sm" type="button" data-edit="' + esc(it.id) + '">Изменить</button></td></tr>';
          }).join('') + '</tbody></table></div>' +
          (curFiltered.length > curShown.length ? '<button class="btn btn-block" type="button" id="i-more" style="margin-top:10px">Показать ещё (+60, осталось ' + (curFiltered.length - curShown.length) + ')</button>' : '')
          : '<div class="empty"><b>Записей пока нет</b>Внесите раздачу и остатки за сутки.</div>');
      $('#i-fgroup').onchange = function (e) { intakeFilterGroup = e.target.value; intakeLimit = 60; renderList(); };
      if ($('#i-more')) $('#i-more').onclick = function () { intakeLimit += 60; renderList(); };
      $$('[data-edit]', listCard).forEach(function (b) {
        b.onclick = function () {
          if (dirtyForm && !confirm('Есть несохранённые изменения. Перейти к другой записи без сохранения?')) return;
          intakeEdit = b.dataset.edit;
          viewIntake();
          root.scrollTo(0, 0);
        };
      });
    };

    var live = function () {
      var c = T.intakeCalc(cur, st), el = $('#i-live');
      if (!c.valid) {
        el.innerHTML = '<p class="' + (c.check && cur.group && T.isNum(cur.heads) && T.isNum(cur.fed) ? 't-bad' : 'muted') + '" style="margin:0">' +
          esc(c.check && cur.group && T.isNum(cur.heads) && T.isNum(cur.fed) ? c.check : 'Заполните группу, поголовье, розданный корм и его СВ — здесь появится потребление на голову.') + '</p>';
        return;
      }
      el.innerHTML = '<div class="live-row"><span>Потребление СВ</span><b>' + (T.isNum(c.dmi) ? T.fix(c.dmi, 1) + '\u00A0кг на голову' : '—') + '</b></div>' +
        '<div class="live-row"><span>Роздано СВ</span><b>' + T.fix(c.feddm, 1) + '\u00A0кг на голову</b></div>' +
        (T.isNum(c.asfed) ? '<div class="live-row"><span>Съедено корма</span><b>' + T.fix(c.asfed, 1) + '\u00A0кг на голову</b></div>' : '') +
        (T.isNum(c.refpct) ? '<div class="live-row"><span>Остаток</span><span><b>' + T.fix(c.refpct, 1) + '\u00A0%</b> ' + tag(c.verdict) + '</span></div>' : '') +
        (c.check !== 'ОК' ? '<p class="small t-warn" style="margin:8px 0 0">' + esc(c.check) + '</p>' : '') +
        (T.isNum(c.refpct) && !T.isNum(cur.refdm) ? '<p class="small muted" style="margin:8px 0 0">СВ остатков принято как у корма. Остатки обычно суше, поэтому потребление слегка завышено.</p>' : '');
    };
    $('#i-date').onchange = function (e) { cur.date = e.target.value; dirtyForm = true; live(); };
    bindSelect($('#i-group'), 'groups', function (v) {
      cur.group = v; S.state.lastGroup = v; S.LS.set('tmr.lastGroup', v);
      dirtyForm = true;
      prefill();
      $$('[data-i]', vEl).forEach(function (inp) { if (!inp.value && T.isNum(cur[inp.dataset.i])) inp.value = show(cur[inp.dataset.i]); });
      live();
    });
    $$('[data-i]', vEl).forEach(function (inp) { inp.oninput = function () { cur[inp.dataset.i] = num(inp.value); dirtyForm = true; live(); }; });
    $('#i-comment').oninput = function (e) { cur.comment = e.target.value; dirtyForm = true; };
    $('#i-save').onclick = function () {
      var c = T.intakeCalc(cur, st);
      if (!c.valid) { S.toast(c.check); return; }
      var same = recs.filter(function (r) { return r.data.date === cur.date && r.data.group === cur.group && r.id !== intakeEdit; })[0];
      if (same && !confirm('За ' + T.ruDate(cur.date) + ' по группе «' + cur.group + '» запись уже есть. Заменить её?')) return;
      var id = intakeEdit || (same ? same.id : uid());
      if (same && intakeEdit) { same.deleted = true; S.save(same); }
      S.save({ id: id, kind: 'intake', data: cur });
      intakeEdit = null;
      dirtyForm = false;
      S.toast('Сохранено');
      viewIntake();
    };
    if ($('#i-cancel')) $('#i-cancel').onclick = function () { intakeEdit = null; dirtyForm = false; viewIntake(); };
    if ($('#i-del')) $('#i-del').onclick = function () {
      if (!confirm('Удалить запись?')) return;
      var r = S.state.recs[intakeEdit]; r.deleted = true; S.save(r);
      intakeEdit = null; dirtyForm = false; viewIntake();
    };
    renderList();
    live();
  }

  // ------------------------------------------------------------ выбор «что внести» (телефон)
  function viewAdd() {
    var card = function (href, title, text, mark) {
      return '<a class="pick" href="' + href + '"><span class="pick-mark">' + mark + '</span><span><b>' + title + '</b><span>' + text + '</span></span></a>';
    };
    getView().innerHTML = '<div class="fade-in"><div class="page-head"><div><h1>Что внести</h1><p>Три вида записей — на одну группу.</p></div></div>' +
      card('#/new', 'Просев корма', 'Массы на четырёх ситах: структура, однородность смешивания, сортировка.', '19·8·4') +
      card('#/intake', 'Потребление за сутки', 'Роздано, остатки и поголовье: сухое вещество на голову.', 'кг') +
      card('#/manure', 'Промывка навоза', 'Остаток на трёх ситах, зерно, слизь, крахмал: как корм переварился.', '3 сита') + '</div>';
  }

  // ------------------------------------------------------------ промывка навоза
  function viewManure() {
    var st = S.settings(), recs = S.manures(), M = st.m, vEl = getView();
    if (manureEdit && (!S.state.recs[manureEdit] || S.state.recs[manureEdit].deleted)) manureEdit = null;
    var groupsSeen = st.groups.slice();
    recs.forEach(function (r) { if (r.data.group && groupsSeen.indexOf(r.data.group) < 0) groupsSeen.push(r.data.group); });
    if (manureFilterGroup && groupsSeen.indexOf(manureFilterGroup) < 0) manureFilterGroup = '';

    var cur = manureEdit ? JSON.parse(JSON.stringify(S.state.recs[manureEdit].data)) : { date: todayIso(), group: S.state.lastGroup || '', w: [null, null, null], marks: {} };
    cur.w = cur.w || [null, null, null]; cur.marks = cur.marks || {};
    dirtyForm = false;

    var savedBanner = manureLastSavedGroup
      ? '<div class="insight good" style="margin-bottom:14px;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">' +
        '<span>Промывка по группе <b>' + esc(manureLastSavedGroup) + '</b> сохранена.</span>' +
        '<a class="btn btn-sm" href="#/group/' + encodeURIComponent(manureLastSavedGroup) + '">Открыть картину по группе →</a></div>'
      : '';
    manureLastSavedGroup = '';

    vEl.innerHTML = '<div class="page-head"><div><h1>Промывка навоза</h1><p>Одна сборная проба на группу. Остаток с каждого сита отжать и взвесить.</p></div>' +
      (S.state.lastGroup ? '<div class="actions"><a class="btn" href="#/group/' + encodeURIComponent(S.state.lastGroup) + '">Общая картина по группе</a></div>' : '') + '</div>' +
      savedBanner +
      '<div class="grid cols"><div><div class="card"><h2>' + (manureEdit ? 'Правка записи' : 'Новая промывка') + '</h2><div class="fields">' +
      '<label class="field"><span>Дата</span><input type="date" id="m-date" value="' + esc(cur.date) + '"></label>' +
      '<label class="field"><span>Группа</span><select id="m-group">' + options(st.groups, cur.group, '— группа —', 'новая группа') + '</select></label>' +
      '<label class="field"><span>Коров в пробе</span><input type="text" inputmode="numeric" id="m-cows" value="' + show(cur.cows) + '" placeholder="10–12"></label>' +
      '<label class="field"><span>Крахмал в навозе, %</span><input type="text" inputmode="decimal" id="m-starch" value="' + show(cur.starch) + '" placeholder="лаборатория"></label></div>' +
      '<div class="sample" style="margin-top:14px"><div class="sample-head"><span class="pt">Остаток на ситах, г</span><span class="spacer"></span><span class="total" id="m-total"></span></div>' +
      '<div class="sieves s3">' + [0, 1, 2].map(function (k) {
        return '<label class="sv"><span>' + ['верхнее', 'среднее', 'нижнее'][k] + '<br>' + esc(M.sieves[k] || '') + '</span><input type="text" inputmode="decimal" enterkeyhint="' + (k < 2 ? 'next' : 'done') + '" data-w="' + k + '" value="' + show(cur.w[k]) + '" autocomplete="off"><span class="pct"></span></label>';
      }).join('') + '</div></div>' +
      '<div class="field" style="margin-top:6px"><span>Что видно на ситах</span><div class="marks">' + T.MARKS.map(function (m) {
        return '<label class="mark' + (cur.marks[m[0]] ? ' is-on' : '') + '"><input type="checkbox" data-mark="' + m[0] + '"' + (cur.marks[m[0]] ? ' checked' : '') + '>' + m[1] + '</label>';
      }).join('') + '</div></div>' +
      '<label class="field" style="margin-top:12px"><span>Комментарий</span><input type="text" id="m-comment" value="' + esc(cur.comment || '') + '"></label>' +
      '<div class="actions" style="margin-top:14px"><button class="btn btn-primary" type="button" id="m-save">Сохранить</button>' +
      '<button class="btn" type="button" id="m-save-go">Сохранить и к группе</button>' +
      (manureEdit ? '<button class="btn" type="button" id="m-cancel">Отмена</button><button class="btn btn-danger" type="button" id="m-del">Удалить</button>' : '') + '</div></div></div>' +
      '<aside><div class="card live"><h2>Получается</h2><div id="m-live"></div></div></aside></div>' +
      '<div class="card" id="m-list-card"></div>';

    var renderList = function () {
      var listCard = $('#m-list-card');
      if (!listCard) return;
      var curFiltered = manureFilterGroup ? recs.filter(function (r) { return r.data.group === manureFilterGroup; }) : recs;
      var curShown = curFiltered.slice(0, manureLimit);
      listCard.innerHTML = '<h2>Промывки <small>показано ' + curShown.length + ' из ' + curFiltered.length + '</small>' +
        '<select id="m-fgroup" aria-label="Фильтр по группе" style="max-width:220px;min-height:38px">' + options(groupsSeen, manureFilterGroup, 'все группы') + '</select></h2>' +
        (curShown.length ? '<div class="tbl-wrap"><table><thead><tr><th>Дата</th><th class="l">Группа</th><th>Верх, %</th><th>Сред, %</th><th>Низ, %</th><th>Крахмал, %</th><th class="l">Оценка</th><th class="l">На ситах</th><th></th></tr></thead><tbody>' +
          curShown.map(function (r) {
            var c = T.manureCalc(r.data, st);
            return '<tr><td>' + esc(T.ruDate(r.data.date)) + '</td><td class="l">' + esc(r.data.group) + '</td>' + (c.valid ? c.p.map(function (p, i) { return '<td class="' + (c.fl[i] ? 'bad' : '') + '">' + T.fix(p, 1) + '</td>'; }).join('') : '<td></td><td></td><td></td>') +
              '<td class="' + (c.starchHigh ? 'bad' : '') + '">' + (T.isNum(r.data.starch) ? T.fmt(r.data.starch, 1) : '') + '</td><td class="l">' + (c.valid ? tag(c.verdict) : '<span class="muted small">' + esc(c.check) + '</span>') + '</td><td class="l small">' + esc((c.marks || []).join(', ')) + '</td><td><button class="btn btn-sm" type="button" data-edit="' + esc(r.id) + '">Изменить</button></td></tr>';
          }).join('') + '</tbody></table></div>' +
          (curFiltered.length > curShown.length ? '<button class="btn btn-block" type="button" id="m-more" style="margin-top:10px">Показать ещё (+60, осталось ' + (curFiltered.length - curShown.length) + ')</button>' : '')
          : '<div class="empty"><b>Промывок пока нет</b>Возьмите навоз от 10–12 коров группы, промойте до чистой воды, отожмите и взвесьте остаток с каждого сита.</div>');
      $('#m-fgroup').onchange = function (e) { manureFilterGroup = e.target.value; manureLimit = 60; renderList(); };
      if ($('#m-more')) $('#m-more').onclick = function () { manureLimit += 60; renderList(); };
      $$('[data-edit]', listCard).forEach(function (b) {
        b.onclick = function () {
          if (dirtyForm && !confirm('Есть несохранённые изменения. Перейти к другой записи без сохранения?')) return;
          manureEdit = b.dataset.edit;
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
      var c = T.manureCalc(cur, st);
      if (!c.valid) { S.toast(c.check); return; }
      var same = recs.filter(function (r) { return r.data.date === cur.date && r.data.group === cur.group && r.id !== manureEdit; })[0];
      if (same && !confirm('За ' + T.ruDate(cur.date) + ' по группе «' + cur.group + '» промывка уже внесена. Заменить её?')) return;
      var id = manureEdit || (same ? same.id : uid());
      if (same && manureEdit) { same.deleted = true; S.save(same); }
      S.save({ id: id, kind: 'manure', data: cur });
      manureEdit = null;
      dirtyForm = false;
      S.toast('Сохранено');
      if (goToGroup) {
        location.hash = '#/group/' + encodeURIComponent(cur.group);
      } else {
        manureLastSavedGroup = cur.group;
        viewManure();
        root.scrollTo(0, 0);
      }
    };

    $('#m-date').onchange = function (e) { cur.date = e.target.value; dirtyForm = true; live(); };
    bindSelect($('#m-group'), 'groups', function (v) { cur.group = v; S.state.lastGroup = v; S.LS.set('tmr.lastGroup', v); dirtyForm = true; live(); });
    $('#m-cows').oninput = function (e) { cur.cows = num(e.target.value); dirtyForm = true; live(); };
    $('#m-starch').oninput = function (e) { cur.starch = num(e.target.value); dirtyForm = true; live(); };
    $('#m-comment').oninput = function (e) { cur.comment = e.target.value; dirtyForm = true; };
    $$('[data-w]', vEl).forEach(function (inp, k, arr) {
      inp.oninput = function () { cur.w[+inp.dataset.w] = num(inp.value); dirtyForm = true; live(); };
      inp.onkeydown = function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          if (arr[k + 1]) { arr[k + 1].focus(); arr[k + 1].select(); } else $('#m-save').focus();
        }
      };
    });
    $$('[data-mark]', vEl).forEach(function (cb) {
      cb.onchange = function () { cur.marks[cb.dataset.mark] = cb.checked; cb.parentNode.classList.toggle('is-on', cb.checked); dirtyForm = true; live(); };
    });
    $('#m-save').onclick = function () { submitManure(false); };
    $('#m-save-go').onclick = function () { submitManure(true); };
    if ($('#m-cancel')) $('#m-cancel').onclick = function () { manureEdit = null; dirtyForm = false; viewManure(); };
    if ($('#m-del')) $('#m-del').onclick = function () {
      if (!confirm('Удалить промывку?')) return;
      var r = S.state.recs[manureEdit]; r.deleted = true; S.save(r);
      manureEdit = null; dirtyForm = false; viewManure();
    };
    renderList();
    live();
  }

  // ------------------------------------------------------------ сводка
  function viewSummary() {
    var st = S.settings(), vEl = getView();
    var inPeriod = function (d) { return (!period.from || d >= period.from) && (!period.to || d <= period.to); };
    var allSessions = S.sessions().filter(function (r) { return (r.data.kind || 'TMR') === 'TMR'; });
    var ss = allSessions.filter(function (r) { return inPeriod(r.data.date || ''); })
      .map(function (r) { return { s: r.data, c: T.sessionCalc(r.data, st) }; }).filter(function (x) { return x.c.n; });
    var ia = T.intakeAll(S.list('intake').map(function (r) { return r.data; }), st).filter(function (c) { return inPeriod(c.row.date); });
    var ma = S.manures().filter(function (r) { return inPeriod(r.data.date || ''); })
      .map(function (r) { return { row: r.data, c: T.manureCalc(r.data, st) }; }).filter(function (x) { return x.c.valid; });
    var avg = function (a) { var v = a.filter(T.isNum); return v.length ? T.mean(v) : null; };
    var pct = function (n, d) { return d ? Math.round(n / d * 100) + '\u00A0%' : ''; };

    var table = function (key, title, first) {
      var keys = [];
      ss.forEach(function (x) { var k = x.s[key]; if (k && keys.indexOf(k) < 0) keys.push(k); });
      if (key === 'group') ia.forEach(function (c) { if (keys.indexOf(c.row.group) < 0) keys.push(c.row.group); });
      if (!keys.length) return '';
      var body = keys.map(function (k) {
        var rows = ss.filter(function (x) { return x.s[key] === k; }), rated = rows.filter(function (x) { return x.c.n >= st.p.nMin; });
        var label = key === 'group' ? '<a href="#/group/' + encodeURIComponent(k) + '"><b>' + esc(k) + '</b></a>' : '<b>' + esc(k) + '</b>';
        var t = '<tr><td class="l">' + label + '</td><td>' + rows.length + '</td><td class="' + cvClass(avg(rated.map(function (x) { return x.c.cv8; })), st) + '">' + T.fix(avg(rated.map(function (x) { return x.c.cv8; })), 2) + '</td>' +
          '<td class="' + cvClass(avg(rated.map(function (x) { return x.c.cvBot; })), st) + '">' + T.fix(avg(rated.map(function (x) { return x.c.cvBot; })), 2) + '</td><td>' + pct(rated.filter(function (x) { return x.c.unif === 'Однородно'; }).length, rated.length) + '</td>';
        if (key === 'group') {
          var mine = ia.filter(function (c) { return c.row.group === k; });
          t += '<td>' + pct(rows.filter(function (x) { return x.c.struct === 'В норме'; }).length, rows.length) + '</td><td>' + T.fix(avg(rows.map(function (x) { return x.c.pef; })), 1) + '</td><td>' + T.fix(avg(rows.map(function (x) { return x.c.pendf; })), 1) + '</td>' +
            '<td>' + T.fix(avg(mine.map(function (c) { return c.dmi; })), 1) + '</td><td>' + T.fix(avg(mine.map(function (c) { return c.refpct; })), 1) + '</td>';
        } else t += '<td>' + T.fix(avg(rows.map(function (x) { return x.s.mixmin; })), 1) + '</td><td>' + T.fix(avg(rows.map(function (x) { return x.s.loadkg; })), 0) + '</td>';
        return t + '</tr>';
      }).join('');
      return '<div class="card"><h2>' + title + '</h2><div class="tbl-wrap"><table><thead><tr><th>' + first + '</th><th>Замесов</th><th>CV 8 мм</th><th>CV 4 мм + поддон</th><th>Однородных</th>' +
        (key === 'group' ? '<th>В норме по структуре</th><th>&gt; 4 мм, %</th><th>peNDF, % СВ</th><th>СВ/гол, кг</th><th>Остаток, %</th>' : '<th>Смешивание, мин</th><th>Загрузка, кг</th>') + '</tr></thead><tbody>' + body + '</tbody></table></div></div>';
    };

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

    var body = table('group', 'По группам', 'Группа') + table('mixer', 'По миксерам', 'Миксер') + table('oper', 'По операторам', 'Оператор') + manureTable;
    var hasAnyData = allSessions.length > 0 || S.list('intake').length > 0 || S.list('manure').length > 0;
    var pBtn = function (days, label) {
      var key = days ? String(days) : 'all';
      var on = period.preset === key;
      return '<button type="button" data-days="' + days + '" class="' + (on ? 'is-on' : '') + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + label + '</button>';
    };

    vEl.innerHTML = '<div class="page-head"><div><h1>Сводка</h1><p>Средние за период. CV и доля однородных — по замесам с ' + st.p.nMin + ' и более пробами.</p></div></div>' +
      '<div class="card"><div class="fields"><label class="field"><span>Период с</span><input type="date" id="p-from" value="' + esc(period.from) + '"></label>' +
      '<label class="field"><span>по</span><input type="date" id="p-to" value="' + esc(period.to) + '"></label>' +
      '<div class="field seg-field"><span>Быстро</span><div class="seg">' + pBtn(30, '30 дней') + pBtn(90, '90 дней') + pBtn(0, 'всё') + '</div></div></div></div>' +
      (body || '<div class="empty card"><b>За этот период данных нет</b>' + (hasAnyData && period.preset !== 'all' ? 'Попробуйте выбрать другой интервал.<br><br><button class="btn" type="button" id="p-all">Показать за всё время</button>' : '') + '</div>');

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

  // ------------------------------------------------------------ настройки
  function viewSettings() {
    var st = S.settings(), vEl = getView();
    var chipList = function (key, title, hint) {
      return '<div class="card"><h2>' + title + '</h2><div class="chips">' + (st[key].length ? st[key].map(function (v, i) {
        return '<span class="chip">' + esc(v) + '<button type="button" data-rm="' + key + ':' + i + '" aria-label="Убрать ' + esc(v) + '">×</button></span>';
      }).join('') : '<span class="muted small">' + hint + '</span>') +
        '</div><div class="add-row"><input type="text" data-add="' + key + '" placeholder="Добавить…"><button class="btn" type="button" data-addbtn="' + key + '">Добавить</button></div></div>';
    };
    var P = [['cvTarget', 'Цель CV, не более, %'], ['cvLimit', 'Допустимый CV, не более, %'], ['nMin', 'Минимум проб для оценки'], ['nRec', 'Рекомендуемое число проб'],
      ['sortThr', 'Порог сортировки, п.п.'], ['pefMin', 'Крупнее 4 мм, мин, %'], ['pefMax', 'Крупнее 4 мм, макс, %'], ['peMin', 'peNDF, мин, % СВ'], ['peMax', 'peNDF, макс, % СВ'],
      ['wMin', 'Навеска пробы, мин, г'], ['wMax', 'Навеска пробы, макс, г'], ['refMin', 'Остатки, цель от, %'], ['refMax', 'Остатки, цель до, %']];
    var own = st.normSets['TMR — свои нормы'];

    vEl.innerHTML = '<div class="page-head"><div><h1>Настройки</h1><p>Общие для всех устройств: правка сразу видна остальным.</p></div></div>' +
      '<div class="card"><h2>Вы</h2><p style="margin:0 0 10px">Записи подписываются именем: <b>' + esc(S.state.user) + '</b></p><button class="btn" type="button" id="who">Сменить имя</button></div>' +
      '<div class="grid cols-2">' + chipList('groups', 'Группы', 'Добавьте группы и траншеи, которые просеиваете.') + chipList('mixers', 'Миксеры', 'Например: Миксер 1.') + chipList('opers', 'Операторы', 'Кто готовит корм.') + chipList('users', 'Кто вносит данные', 'Имена появляются при первом входе.') + '</div>' +
      '<div class="card"><h2>Нормы для TMR</h2><label class="field" style="max-width:360px"><span>Действующий набор</span><select id="norm">' + Object.keys(st.normSets).map(function (k) { return '<option' + (k === st.activeNorm ? ' selected' : '') + '>' + esc(k) + '</option>'; }).join('') + '</select></label>' +
      '<div class="tbl-wrap" style="margin-top:12px"><table><thead><tr><th>Набор</th>' + T.SIEVES.map(function (s) { return '<th>' + s + ', %</th>'; }).join('') + '</tr></thead><tbody>' +
      Object.keys(st.normSets).map(function (k) {
        var n = st.normSets[k];
        return '<tr><td class="l">' + esc(k) + (k === st.activeNorm ? ' <span class="tag good">действует</span>' : '') + '</td>' + [0, 1, 2, 3].map(function (i) {
          return '<td>' + (T.isNum(n[2 * i]) || T.isNum(n[2 * i + 1]) ? (T.isNum(n[2 * i]) ? T.fmt(n[2 * i], 1) : '…') + '–' + (T.isNum(n[2 * i + 1]) ? T.fmt(n[2 * i + 1], 1) : '…') : '—') + '</td>';
        }).join('') + '</tr>';
      }).join('') + '</tbody></table></div>' +
      '<details class="more"><summary>Изменить «свои нормы»</summary><div class="fields" style="margin-top:10px">' + T.SIEVES.map(function (s, i) {
        return '<label class="field"><span>' + s + ', от</span><input type="text" inputmode="decimal" data-own="' + (2 * i) + '" value="' + show(own[2 * i]) + '"></label><label class="field"><span>' + s + ', до</span><input type="text" inputmode="decimal" data-own="' + (2 * i + 1) + '" value="' + show(own[2 * i + 1]) + '"></label>';
      }).join('') + '</div></details>' +
      '<p class="small muted" style="margin:10px 0 0">Penn State — рекомендации университета штата Пенсильвания (2025). Miner Institute — более жёсткие ориентиры Р. Гранта (2022): меньше длинных частиц, больше на сите 8 мм.</p></div>' +
      '<div class="card"><h2>Пороги</h2><div class="fields">' + P.map(function (p) { return '<label class="field"><span>' + p[1] + '</span><input type="text" inputmode="decimal" data-p="' + p[0] + '" value="' + show(st.p[p[0]]) + '"></label>'; }).join('') + '</div>' +
      '<p class="small muted" style="margin:10px 0 0">Цель CV 2,5\u00A0% — из методики TMR Audit (Oelberg, 2016). Допустимый CV 5\u00A0% — рабочий порог, в источниках не задан.</p></div>' +
      '<div class="card"><h2>Промывка навоза</h2><div class="fields">' + [['topMax', 'Верхнее сито, не более, %'], ['midMax', 'Среднее сито, не более, %'], ['botMin', 'Нижнее сито, не менее, %'], ['starchMax', 'Крахмал, ориентир до, %'], ['lagDays', 'Корм за сколько дней']].map(function (p) {
        return '<label class="field"><span>' + p[1] + '</span><input type="text" inputmode="decimal" data-m="' + p[0] + '" value="' + show(st.m[p[0]]) + '"></label>';
      }).join('') +
      [0, 1, 2].map(function (i) { return '<label class="field"><span>' + ['Верхнее', 'Среднее', 'Нижнее'][i] + ' сито: подпись</span><input type="text" data-msieve="' + i + '" value="' + esc(st.m.sieves[i] || '') + '"></label>'; }).join('') + '</div>' +
      '<p class="small muted" style="margin:10px 0 0">Нормы 10 / 20 / 50\u00A0% — распространённые ориентиры для дойных коров; в начале лактации на верхнем сите допускают до 20\u00A0%. Впишите размеры своих сит, если они другие.</p></div>' +
      '<div class="card"><h2>Данные</h2><div class="actions"><button class="btn btn-primary" type="button" id="xlsx">Скачать книгу Excel</button><button class="btn" type="button" id="backup">Резервная копия (файл)</button><label class="btn">Восстановить из копии<input type="file" id="restore" accept="application/json,.json" hidden></label></div>' +
      '<p class="small muted" style="margin:10px 0 0">Книга Excel собирается из всей истории и открывается как «Журнал просевов TMR» со всеми листами; сборка занимает до полуминуты. Копия базы на компьютере фермы делается сама раз в сутки.</p>' +
      '<details class="more" id="trash-box"><summary>Корзина (удалённые записи)</summary><div id="trash-body" class="small muted" style="margin-top:8px">Раскройте, чтобы посмотреть удалённые записи.</div></details></div>' +
      '<div class="card"><h2>Доступ с телефона</h2>' +
      (function () {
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
          'На ПК приложение работает в фоновом режиме — иконка «Просевы TMR» возле часов (правый клик → Выход).</p>';
        return out;
      })() + '</div>' +
      '<div class="card"><h2>Чат фермы в Telegram</h2><p style="margin:0">' + (S.state.info.telegram ? '<span class="tag good">Бот настроен</span> — в отчёте есть кнопка «Отправить в чат фермы».' :
        '<span class="tag warn">Бот не настроен</span></p><ol class="steps" style="margin-top:10px"><li>В Telegram напишите @BotFather, создайте бота и получите его ключ.</li><li>Добавьте бота в чат фермы.</li><li>На компьютере с базой откройте файл <b>config.json</b> (образец — config.example.json), впишите ключ и номер чата.</li><li>Перезапустите приложение.</li></ol><p class="small muted" style="margin:0">Без бота работает кнопка «Поделиться в Telegram»: вы сами выбираете чат.') + '</p></div>' +
      '<p class="small muted">Версия приложения ' + esc(S.state.info.version || '—') + ' · записей в памяти устройства: ' + Object.keys(S.state.recs).length + '</p>';

    var put = function (fn) { var s2 = S.settings(); fn(s2); S.saveSettings(s2); };
    $('#who').onclick = function () { S.state.user = ''; S.LS.set('tmr.user', ''); if (root.App && root.App.render) root.App.render(); };
    $('#norm').onchange = function (e) { put(function (s2) { s2.activeNorm = e.target.value; }); viewSettings(); S.toast('Нормы: ' + e.target.value); };
    $$('[data-own]', vEl).forEach(function (inp) {
      inp.onchange = function () {
        var idx = +inp.dataset.own, v = num(inp.value);
        if (v !== null && (v < 0 || v > 100)) { S.toast('Норма должна быть от 0 до 100 %'); inp.value = show(st.normSets['TMR — свои нормы'][idx]); return; }
        put(function (s2) { s2.normSets['TMR — свои нормы'][idx] = v; });
        S.toast('Сохранено');
      };
    });
    $$('[data-p]', vEl).forEach(function (inp) {
      inp.onchange = function () {
        var key = inp.dataset.p, v = num(inp.value), curP = S.settings().p;
        if (v === null || v < 0) { S.toast('Нужно число не меньше 0'); inp.value = show(curP[key]); return; }
        if (key === 'nMin' && v < 2) { S.toast('Минимум проб не может быть меньше 2'); inp.value = show(curP[key]); return; }
        var nextP = Object.assign({}, curP); nextP[key] = v;
        if (nextP.nRec < nextP.nMin) { S.toast('Рекомендуемое число проб должно быть не меньше минимального'); inp.value = show(curP[key]); return; }
        if (nextP.cvTarget > nextP.cvLimit) { S.toast('Цель CV не должна превышать допустимый CV'); inp.value = show(curP[key]); return; }
        if (nextP.pefMin > nextP.pefMax || nextP.peMin > nextP.peMax || nextP.wMin > nextP.wMax || nextP.refMin > nextP.refMax) {
          S.toast('Минимум не может быть больше максимума'); inp.value = show(curP[key]); return;
        }
        put(function (s2) { s2.p[key] = v; });
        S.toast('Сохранено');
      };
    });
    $$('[data-m]', vEl).forEach(function (inp) {
      inp.onchange = function () {
        var key = inp.dataset.m, v = num(inp.value), curM = S.settings().m;
        if (v === null || v < 0) { S.toast('Нужно число не меньше 0'); inp.value = show(curM[key]); return; }
        if (/^(topMax|midMax|botMin|starchMax)$/.test(key) && v > 100) { S.toast('Доля не может быть больше 100 %'); inp.value = show(curM[key]); return; }
        if (key === 'lagDays' && v > 30) { S.toast('Укажите от 0 до 30 дней'); inp.value = show(curM[key]); return; }
        put(function (s2) { s2.m[key] = v; });
        S.toast('Сохранено');
      };
    });
    $$('[data-msieve]', vEl).forEach(function (inp) {
      inp.onchange = function () { put(function (s2) { s2.m.sieves = s2.m.sieves.slice(); s2.m.sieves[+inp.dataset.msieve] = inp.value.trim(); }); S.toast('Сохранено'); };
    });
    var add = function (key) { var inp = $('[data-add="' + key + '"]'), v = inp.value.trim(); if (!v) return; S.ensureInList(key, v); viewSettings(); };
    $$('[data-addbtn]', vEl).forEach(function (b) { b.onclick = function () { add(b.dataset.addbtn); }; });
    $$('[data-add]', vEl).forEach(function (inp) { inp.onkeydown = function (e) { if (e.key === 'Enter') add(inp.dataset.add); }; });
    $$('[data-rm]', vEl).forEach(function (b) {
      b.onclick = function () {
        var a = b.dataset.rm.split(':'), val = st[a[0]][+a[1]];
        if (!confirm('Убрать «' + val + '» из списка? Уже внесённые записи останутся.')) return;
        put(function (s2) { s2[a[0]].splice(+a[1], 1); });
        viewSettings();
      };
    });

    $('#xlsx').onclick = function () {
      var btn = $('#xlsx');
      btn.disabled = true;
      btn.textContent = 'Собираю книгу…';
      S.toast('Собираю книгу Excel — это займёт до полуминуты');
      fetch('/api/export.xlsx').then(function (r) {
        if (!r.ok) {
          return r.json().catch(function () { return {}; }).then(function (j) {
            throw new Error(j.error || ('Ошибка сборки (' + r.status + ')'));
          });
        }
        return r.blob();
      }).then(function (blob) {
        var url = URL.createObjectURL(blob), a = document.createElement('a');
        a.href = url;
        a.download = 'Журнал просевов TMR ' + T.ruDate(todayIso()) + '.xlsx';
        a.click();
        setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
      }).catch(function (e) {
        S.toast(e.message);
      }).then(function () {
        btn.disabled = false;
        btn.textContent = 'Скачать книгу Excel';
      });
    };

    $('#backup').onclick = function () {
      var blob = new Blob([JSON.stringify({ app: 'tmr-sieve', saved: new Date().toISOString(), records: Object.keys(S.state.recs).map(function (k) { return S.state.recs[k]; }) }, null, 1)], { type: 'application/json' });
      var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'Просевы TMR ' + T.ruDate(todayIso()) + '.json'; a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
    };
    $('#restore').onchange = function (e) {
      var f = e.target.files[0]; if (!f) return;
      var rd = new FileReader();
      rd.onload = function () {
        try {
          var j = JSON.parse(rd.result); if (j.app !== 'tmr-sieve' || !Array.isArray(j.records)) throw new Error();
          if (!confirm('Загрузить ' + j.records.length + ' записей из копии? Записи с теми же номерами будут заменены.')) return;
          S.saveBatch(j.records);
          S.toast('Копия загружена');
          viewSettings();
        } catch (err) { S.toast('Это не файл копии приложения'); }
      };
      rd.readAsText(f);
    };

    var trashLoaded = false;
    var settingsSeq = root.App && root.App.renderSeq ? root.App.renderSeq() : 0;
    function loadTrash() {
      var body = $('#trash-body');
      body.textContent = 'Загружаю удалённые записи…';
      S.api('/api/trash').then(function (res) {
        if (root.App && root.App.renderSeq && root.App.renderSeq() !== settingsSeq) return;
        var list = res.records || [];
        if (!list.length) { body.textContent = 'Корзина пуста.'; return; }
        var kindName = { session: 'Просев', intake: 'Потребление', manure: 'Промывка навоза', settings: 'Настройки' };
        body.innerHTML = '<div class="hist-list">' + list.map(function (r) {
          var d = r.data || {};
          var label = (kindName[r.kind] || r.kind) + (d.date ? ' · ' + T.ruDate(d.date) : '') + (d.group ? ' · ' + d.group : '');
          return '<div class="hist-item"><div><strong>' + esc(label) + '</strong>' +
            '<small>' + (r.author ? 'автор: ' + esc(r.author) : 'без автора') + (r.updatedAt ? ' · ' + esc(r.updatedAt.slice(0, 10)) : '') + '</small></div>' +
            '<button class="btn btn-sm" type="button" data-restore="' + esc(r.id) + '">Восстановить</button></div>';
        }).join('') + '</div>';
        $$('[data-restore]', body).forEach(function (btn) {
          btn.onclick = function () {
            var rid = btn.dataset.restore;
            btn.disabled = true;
            S.api('/api/restore', { id: rid, author: S.state.user || '' }).then(function (r) {
              if (r.record) { S.state.recs[r.record.id] = r.record; S.persist(); }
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
    $('#trash-box').addEventListener('toggle', function () {
      if ($('#trash-box').open && !trashLoaded) { trashLoaded = true; loadTrash(); }
    });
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

  // ------------------------------------------------------------ справка
  function viewHelp() {
    getView().innerHTML = '<div class="fade-in"><div class="page-head"><div><h1>Как отбирать пробы и сеять</h1><p>Коротко о методике: TMR Audit и Penn State.</p></div></div>' +
      '<div class="grid cols-2"><div class="card"><h2>Отбор проб</h2><ol class="steps"><li><b>10 проб одного замеса</b> на равных расстояниях вдоль кормового стола.</li><li>Сразу после раздачи, пока коровы не начали есть.</li><li>Точка 1 — начало выгрузки, точка 10 — конец.</li><li>Объём каждой пробы одинаковый, около 1,4\u00A0л (350–550\u00A0г). Пробы не сушить.</li></ol></div>' +
      '<div class="card"><h2>Просев</h2><ol class="steps"><li>Сита сверху вниз: 19\u00A0мм, 8\u00A0мм, 4\u00A0мм, поддон. Ровная гладкая поверхность.</li><li>5 движений в одну сторону, поворот на четверть оборота.</li><li>Всего 8 серий — 40 движений, ход около 17\u00A0см, без встряхивания вверх.</li><li>Взвесьте корм на каждом сите и в поддоне.</li></ol></div>' +
      '<div class="card"><h2>Что означает результат</h2><p><b>Структура</b> — доля корма на каждом сите против норм. Стрелка ↑ — больше нормы, ↓ — меньше.</p><p><b>Однородность</b> — насколько одинаковы пробы одного замеса. Считается коэффициент вариации (CV) по ситу 8\u00A0мм и по сумме «4\u00A0мм + поддон». Цель — не более 2,5\u00A0%. Сито 19\u00A0мм в оценку не входит: на нём мало корма и разброс всегда большой.</p><p style="margin-bottom:0"><b>Сортировка</b> — сравнение остатков со свежим кормом. Разница больше 5\u00A0п.п. на сите означает, что коровы выбирают часть рациона.</p></div>' +
      '<div class="card"><h2>Остатки и потребление</h2><p>Пробы остатков берут через 4, 8, 12 и 24 часа после раздачи и сеют так же.</p><p><b>Потребление СВ на голову</b> = (роздано × СВ корма − остатки × СВ остатков) : голов. Если СВ остатков не измеряли, берётся СВ корма.</p><p style="margin-bottom:0"><b>peNDF</b> — доля частиц крупнее 4\u00A0мм, умноженная на NDF рациона. Зерно и гранулы на сите 4\u00A0мм завышают оценку.</p></div></div>' +
      '<div class="grid cols-2"><div class="card"><h2>Промывка навоза</h2><ol class="steps"><li>Возьмите свежий навоз от <b>10–12 коров</b> группы (не меньше десятой части), смешайте, отберите около 500\u00A0г.</li><li>Положите на верхнее сито и промывайте слабой струёй, пока снизу не пойдёт чистая вода.</li><li>Остаток с каждого сита отожмите и взвесьте.</li><li>Отметьте, что видно: зерно, длинное волокно, слизь, пузырьки газа.</li></ol></div>' +
      '<div class="card"><h2>Как читать промывку</h2><p>Хорошо, когда <b>больше половины остатка на нижнем сите</b>, на верхнем — не более 10\u00A0%, на среднем — не более 20\u00A0%.</p><p>Много на верхнем — корм плохо перетёрт жвачкой или быстро проходит. Зерно и крахмал выше 3\u00A0% — потери энергии. Слизь и пузырьки — брожение в кишечнике.</p><p style="margin-bottom:0">Навоз отражает корм, съеденный накануне, поэтому на экране «Группы» промывка сопоставляется с просевом корма за предыдущие дни.</p></div></div>' +
      '<div class="card"><h2>Если нет связи</h2><p style="margin:0">Приложение продолжает работать: записи хранятся в устройстве и уходят в общую базу, когда связь вернётся. Состояние видно вверху справа. Страницу при этом не закрывайте и не обновляйте — открыть её заново без сети не получится.</p></div></div>';
  }

  root.Views = {
    viewWho: viewWho,
    viewHome: viewHome,
    newSession: newSession,
    viewEdit: viewEdit,
    viewReport: viewReport,
    viewHistory: viewHistory,
    viewTrends: viewTrends,
    setTrendGroup: setTrendGroup,
    viewIntake: viewIntake,
    viewAdd: viewAdd,
    viewManure: viewManure,
    viewSummary: viewSummary,
    viewSettings: viewSettings,
    viewHelp: viewHelp,
    isDirty: isDirty,
    resetEditState: resetEditState,
    flushEdit: flushEdit
  };
})(window);
