/* DairyPlan в настройках и ведомости. */
(function (root) {
  'use strict';
  var T = root.TMR, S = root.Store, D = root.DairyPlan, V = root.Views, U = root.UI;
  var $ = U.$, $$ = U.$$, esc = U.esc;
  var modes = { off: 'Выключен', shadow: 'Сверка', live: 'Рабочий' };
  var statuses = {
    accepted: 'Принят', waiting_mses: 'Ждём сводку', waiting_groups: 'Ждём группы', overdue: 'Просрочен',
    missing: 'Пропуск', disputed: 'Спор', cancelled: 'Отменён', stale: 'Вклад снят'
  };
  var reasons = {
    group_unbound: 'Привязка группы недоступна', retimed: 'Время относится к другому интервалу',
    closure_in_use: 'Закрытие уже учтено в другом интервале',
    off: 'Импорт выключен', shadow: 'Режим сверки', paused: 'Требуется сверка', stale: 'Актуальность рабочего журнала не подтверждена',
    rollback: 'Обнаружен откат базы', restore: 'База восстановлена', local_conflict: 'Локальный журнал и база требуют проверки',
    live_disabled: 'Рабочий режим отключён на сервере',
    incomplete: 'Неполные сутки', heads_unconfirmed: 'Поголовье и охват ведомости не подтверждены',
    sequence_gap: 'Есть неподтверждённые события журнала', awaiting_heartbeat: 'Ждём подтверждения очереди от агента',
    unobserved: 'Закрытие позже проверенной границы журнала', coverage: 'Охват молока и корма не подтверждён',
    dry_matter: 'Нет положительного потребления СВ', waiting_mses: 'Сводка закрытия ещё не получена',
    waiting_groups: 'Групповая выгрузка ещё не получена', multiple_mses: 'Несколько закрытий на один интервал',
    multiple_versions: 'Несколько версий групповых данных', new_evidence: 'После решения поступили новые данные',
    unverified: 'Свежесть групповой выгрузки не подтверждена', group_set: 'Неверный состав групп',
    negative_count: 'Дойка группы не завершена', outside_session: 'Время группы вне сеанса',
    zero_unconfirmed: 'Нулевая масса не подтверждена', balance: 'Массы групп расходятся с контрольной массой',
    wrong_period: 'Настройки другого периода', invalid_version: 'Выбранная версия непригодна',
    sequence_conflict: 'Архивы расходятся. Под одним номером получены разные события', outside_window: 'Сеанс вне планового интервала',
    overlap: 'Пересечение сеансов', source_mismatch: 'Источник изменился',
    checkpoint_regressed: 'Архивы расходятся. Контрольная точка агента отстаёт от границы приёмника', outside_calendar: 'Дойка вне настроенного календаря',
    invalid_mses: 'Сводка закрытия не соответствует расписанию', unknown_slot: 'Плановая дойка не определена',
    invalid_reference: 'Не удалось связать события журнала', unverified_history: 'История не подтверждена',
    archive_only: 'Пришёл архивный отчёт. В автоматический учёт он не входит',
    incomplete_time: 'В источнике отсутствует время начала или конца',
    invalid_time_order: 'Конец в источнике не позже начала', check_before_end: 'Check в источнике раньше конца дойки',
    late_check: 'Позднее закрытие по времени источника', conflicting_closure: 'Разные сводки с одним Check и расписанием',
    conflicting_interval: 'Повторная или пересекающаяся сводка того же интервала, расписания и сеанса с другим Check',
    delivery_in_progress: 'Идёт обмен с агентом — доставка архива ещё не завершена',
    delivery_incomplete: 'Последняя доставка очереди агента не завершилась полностью',
    intake_revised: 'Значимые поля ведомости изменены после подтверждения поголовья (поголовье, раздача, остатки, состав или промежуточная правка). Подтвердите поголовье заново после проверки; ручной надой сохраняется',
    intake_replaced: 'Подтверждение относилось к другой строке ведомости и не переносится автоматически. Подтвердите поголовье для текущей строки после проверки',
    group_time_unknown: 'Нет однозначного начала и конца группы',
    group_time_ambiguous: 'Время группы подходит нескольким сеансам MSes',
    group_time_unmatched: 'Время группы не совпадает ни с одним доступным окном MSes',
    conflicting_groups: 'В окне есть разные строки с одним номером группы. Итог окна недоступен',
    mass_matches: 'Масса в окне совпадает с MSes. Связь с Check не доказана',
    mass_differs: 'Масса в окне отличается от MSes. Связь с Check не доказана',
    anomaly: 'Зарегистрирована аномалия', gap: 'Нарушена непрерывность источника DairyPlan', missing: 'Зарегистрирован пропуск',
    repeat: 'Зарегистрировано повторное закрытие', cancel: 'Запрошена отмена'
  };
  var eventNames = { mses: 'Сводка закрытия', groups: 'Групповой выпуск', anomaly: 'Аномалия', gap: 'Разрыв журнала',
    missing: 'Пропуск', repeat: 'Повторное закрытие', cancel: 'Запрос отмены' };
  var operations = { accept: 'Принять время и массы выбранной версии', missing: 'Зафиксировать пропуск', cancel: 'Подтвердить отмену дойки' };
  var journalDate = '', groupFilter = '';
  var press = null;
  var contactLabels = { recent: 'На связи', stale: 'Связь устарела', waiting: 'Ожидаем сигнал', unknown: 'Свежесть сигнала не определена' };
  var snapshotLabels = { unsupported: 'Сервер не поддерживает DairyPlan.', unavailable: 'Сервер DairyPlan недоступен.',
    database_changed: 'Изменилась база или её эпоха. Дождитесь синхронизации и проверьте привязку агента.',
    expired: 'Снимок устарел. Ждём обновления.', refreshing: 'Сверяем данные с сервером.' };
  var runElements = ['[data-dp-run]', '[data-dp-run-hint]', '[data-dp-run-state]', '[data-dp-run-error]'];

  function reason(code) { return code ? reasons[code] || String(code) : ''; }
  function mass(n) { return T.fmt(n, 3); }
  function receivedTime(iso) {
    var t = iso && new Date(iso);
    return t && isFinite(+t) ? t.toLocaleString('ru-RU') : '—';
  }
  function sourceTime(iso, day) {
    if (!iso) return '—';
    return (iso.slice(0, 10) !== day ? T.ruDate(iso.slice(0, 10)) + ' ' : '') + iso.slice(11, 19);
  }
  function farmTimestamp(iso) {
    if (!iso) return '—';
    return '<time datetime="' + esc(iso) + '" title="' + esc(iso) + '">' +
      esc(T.ruDate(iso.slice(0, 10)) + ', ' + sourceTime(iso, iso.slice(0, 10))) + '</time>';
  }
  function farmDate(cfg) {
    if (!cfg) return U.todayIso();
    var offset = cfg.offset, mins = (+offset.slice(1, 3) * 60 + +offset.slice(4, 6)) * (offset.charAt(0) === '-' ? -1 : 1);
    return new Date(Date.now() + (mins - (+cfg.dayStart.slice(0, 2) * 60 + +cfg.dayStart.slice(3))) * 60000).toISOString().slice(0, 10);
  }
  function shift(date, n) { return new Date((T.dayNum(date) + n) * 86400000).toISOString().slice(0, 10); }
  function button(label, attributes) { return '<button type="button" class="btn btn-sm" ' + attributes + '>' + esc(label) + '</button>'; }
  function field(name, label, type, value, attrs) {
    return '<label class="field"><span>' + esc(label) + '</span><input name="' + name + '" type="' + type + '" value="' + esc(value) + '" ' + (attrs || '') + ' required></label>';
  }
  function check(name, label, required, checked) {
    return '<label class="dp-check"><input type="checkbox" name="' + name + '"' + (required ? ' required' : '') +
      (checked ? ' checked' : '') + '> ' + esc(label) + '</label>';
  }
  function actions(data) {
    return 'data-dp-action="' + esc(data.action) + '" data-dp-date="' + esc(data.date) + '" data-dp-key="' + esc(data.key) + '"';
  }
  function sourceLabel(source) { return source === 'dairyplan' ? 'DairyPlan' : (source === 'manual' ? 'Вручную' : ''); }
  function milkHtml(c) {
    if (!c || !T.isNum(c.milk)) return '';
    return '<span class="is-submeta">' + T.fmt(c.milk, 1) + ' кг/гол · ' + sourceLabel(c.milkSource) + '</span>' +
      (c.feReason && c.milkSource === 'dairyplan' ? '<span class="is-submeta">FE — ' + esc(reason(c.feReason)) + '</span>' : '');
  }

  // Обновляем соседние ветви, оставляя указанные элементы и их предков подключёнными к DOM.
  function paintAround(box, html, selectors) {
    var template = document.createElement('template'), retained = new Map(), leaves = new Set();
    template.innerHTML = html;
    selectors.forEach(function (selector) {
      var old = $(selector, box), next = $(selector, template.content);
      if (!old || !next) return;
      var oldPath = [], nextPath = [];
      for (; old !== box; old = old.parentNode) oldPath.push(old);
      for (; next !== template.content; next = next.parentNode) nextPath.push(next);
      if (oldPath.length !== nextPath.length || oldPath.some(function (node, i) { return node.tagName !== nextPath[i].tagName; })) return;
      leaves.add(nextPath[0]);
      nextPath.forEach(function (node, i) { retained.set(node, oldPath[i]); });
    });

    function update(parent, incoming) {
      var cursor = parent.firstChild;
      Array.from(incoming.childNodes).forEach(function (node) {
        var keep = retained.get(node);
        if (!keep) { parent.insertBefore(node, cursor); return; }
        while (cursor !== keep) {
          var previous = cursor;
          cursor = cursor.nextSibling;
          previous.remove();
        }
        if (!leaves.has(node)) update(keep, node);
        cursor = keep.nextSibling;
      });
      while (cursor) {
        var next = cursor.nextSibling;
        cursor.remove();
        cursor = next;
      }
    }

    if (retained.size) update(box, template.content);
    else box.replaceChildren(template.content);
  }

  var sourceGapHelp = 'Нарушена непрерывность источника DairyPlan. Требуется сверка. ' +
    'Проверьте исходные отчёты DPList и журнал агента (inspect --archive), а на приёмнике откройте «Настройки → Интеграции → DairyPlan». ' +
    'Сохраните исходные отчёты, свидетельства Check и журнал агента. Не удаляйте их и очередь. ' +
    'Закрывайте спор только после независимой проверки.';

  var unverifiedMses = 'Кандидат MSes без подтверждённой границы истории.';
  var historyUnavailableNote = 'В готовом Combined.tsv нет независимого подтверждения полноты истории Check. ' +
    'Килограммы в журнале берутся из выгрузки DairyPlan и доступны для сверки. В ведомость и расчёт FE поступают ручные надои.';
  var unverifiedMsesHelp = 'В Combined.tsv найдена сводка дойки MSes. Она осталась в журнале как спор и не вошла в итог по молоку, ' +
    'потому что не подтверждены непрерывность выгрузки и момент закрытия дойки. Килограммы кандидата взяты из группового выпуска DairyPlan. ' +
    'Для проверки нужны независимая история выгрузки и фактическое время Check. Пока их нет, молоко учитывается вручную.';

  var runReasons = {
    source_first_file_missing: 'Первый файл DPList ещё не найден. Сформируйте первый отчёт DPList и проверьте, что он сохранён в папке экспорта, указанной в настройках агента.',
    source_files_missing: 'Ранее доступный файл DPList отсутствует. Проверьте папку экспорта и восстановите файл.',
    source_files_busy: 'Файл DPList временно занят. Дождитесь освобождения файла.',
    source_report_pending: 'Запись отчёта DPList ещё не завершена. Дождитесь окончания записи.',
    source_data_rejected: 'Агент отклонил часть данных отчёта DPList или весь отчёт. Проверьте формат и журнал агента.',
    receiver_data_rejected: 'Приёмник отклонил данные обмена. Проверьте журнал агента перед повторным запуском.',
    delivery_incomplete: 'Доставка очереди не завершена. Проверьте связь с приёмником и журнал агента.',
    source_history_gap: sourceGapHelp,
    calendar_outdated: 'Календарь приёмника отличается от календаря агента. Обновите профиль агента свежим файлом подключения. Исходные отчёты и очередь сохраните.'
  };

  // Показываем только то, что сообщил сам агент. Молчащий или старый агент причину не даёт.
  function calendarNotice(s) {
    var c = s && s.agentCalendar;
    if (!c) return '';
    var update = ' Получите свежий файл подключения и обновите профиль мастером на компьютере агента.';
    var text = c.state === 'mismatch' ? 'Календарь в профиле агента не совпадает с календарём приёмника.' + update :
      (c.state === 'required' ? 'Обновите профиль агента: с ' + T.ruDate(c.from) + ' действует новый период настроек. ' +
        'Приёмник на версии ' + c.version + ', агент — на версии ' + c.agentVersion + '. Отчёты нового периода не учитываются, пока профиль не обновлён.' :
        'До ' + T.ruDate(c.from) + ' обновите профиль агента: зарегистрирован новый период настроек (версия ' + c.version +
        '), агент пока на версии ' + c.agentVersion + '.') + update;
    return '<p class="small t-warn" role="status" data-dp-agent-calendar>' + esc(text) + '</p>';
  }

  var cancelReasons = {
    checkpoint_regressed: 'из-за отставания контрольной точки агента',
    sequence_conflict: 'из-за разных событий под одним номером',
    restore: 'при восстановлении базы из копии',
    rollback: 'при обнаружении отката базы',
    off: 'при выключении приёма'
  };

  function sourceGapReview(s) {
    return s && !s.paused && s.mode !== 'off' && (s.reviewReason === 'gap' || s.reason === 'gap');
  }

  function onlyUnverifiedHistory(s) {
    // Новый сигнал подтверждает связь, но не снимает требование приёмника.
    var cause = s.reviewReason || s.reason;
    return s.historyUnavailable && !s.paused && !s.needsReview &&
      (!cause || cause === 'unverified_history' || (cause === 'stale' && s.needsReview === false));
  }

  function needsArchiveReview(s) {
    return s.paused || s.needsReview || (!onlyUnverifiedHistory(s) &&
      ['gap', 'stale', 'rollback', 'live_disabled', 'restore', 'sequence_conflict', 'checkpoint_regressed', 'local_conflict'].indexOf(s.reason) >= 0);
  }

  function localRecovery(s) {
    if (!s.quickProfile) return false;
    if (s.localAgent !== undefined) return Boolean(s.localAgent);
    if (quickInfoMatches(s)) return Boolean(quickInfo.local);
    return Boolean(s.historyUnavailable || s.reason === 'local_conflict');
  }

  function runHint(s, showGap) {
    if (!s) {
      if (D.error() === 'unsupported') return 'Для ручного обмена нужна версия сервера с DairyPlan.';
      return D.error() === 'unavailable' ? 'Дождитесь связи с сервером приложения.' : '';
    }
    if (s.paused) {
      var archive = s.reason === 'checkpoint_regressed' || s.reason === 'sequence_conflict';
      var cause = reason(s.reason) || 'Требуется сверка';
      if (s.reason === 'checkpoint_regressed' && T.isNum(s.reportedHighSeq) && T.isNum(s.highSeq)) {
        cause = 'Архивы расходятся. ' + (s.reportedHighSeq < s.highSeq
          ? 'Последний номер у агента — ' + s.reportedHighSeq + ', у приёмника — ' + s.highSeq
          : 'Агент сообщил более раннюю границу времени проверки журнала');
      }
      if (localRecovery(s)) {
        return 'Приём на паузе. ' + cause + '. Откройте «Настройки → Интеграции → DairyPlan → Сверить с архивом» на ПК приёмника. ' +
          'Сохраните исходные файлы и журнал. После сверки со вторым сотрудником и подтверждения в Windows сервер проверит журнал, ' +
          'квитанции и привязку. При расхождении потребуется согласованная копия базы и журнала.';
      }
      return 'Приём на паузе. ' + cause + '. ' +
        (archive ? 'Ранее принятые события и ручные записи сохранены. ' : '') +
        'Остановите агент и сохраните копии обеих баз. Сверьте привязку, номера и хеши событий с архивом агента (inspect --archive). ' +
        'На ПК приёмника откройте «Настройки → Интеграции → DairyPlan → Сверить с архивом». ' +
        'Подтвердите сверку со вторым сотрудником только после выяснения расхождений.';
    }
    if (!Object.prototype.hasOwnProperty.call(s, 'manualRun')) return 'Для ручного обмена нужна актуальная версия сервера DairyPlan.';
    if (!s.config) return 'Зарегистрируйте источник и настройте агент в разделе «Интеграции».';
    if (s.mode === 'off') return 'Приём DairyPlan выключен. ' + (needsArchiveReview(s) && !s.quickProfile ?
      'В настройках DairyPlan сначала выполните «Сверить с архивом».' : 'Включите режим сверки в настройках DairyPlan.');
    if (sourceGapReview(s)) return showGap ? 'Состояние источника. ' + sourceGapHelp : '';
    if (D.contactState() !== 'recent') return 'Агент пока не подтвердил свежую связь. Если агент недоступен, запрос останется в ожидании.';
    if (s.historyUnavailable && s.needsReview && (s.reviewReason || s.reason) === 'stale') {
      return 'Связь с агентом восстановлена. После перерыва выполните «Сверить с архивом» в настройках DairyPlan на ПК приёмника.';
    }
    return '';
  }

  function runMessages(s) {
    var run = D.manualRun(), pending = s && !s.paused && s.mode !== 'off' && D.awaitingRun();
    var msg = pending ? 'Отправляем запрос…' : '';
    var runHasGap = !pending && run && run.status === 'error' && run.reasonCode === 'source_history_gap';
    if (!pending && run) {
      var state = { queued: 'Ожидаем агента', running: 'Агент выполняет обмен', done: run.result === 'no_data' ? 'Новых записей нет' : 'Обмен завершён',
        error: 'Ошибка обмена. Проверьте журнал агента', timeout: 'Агент не ответил вовремя', cancelled: 'Запрос отменён' }[run.status];
      if (run.status === 'cancelled' && Object.prototype.hasOwnProperty.call(cancelReasons, run.cancelReason)) {
        state += ' ' + cancelReasons[run.cancelReason];
      }
      var detail = typeof run.reasonCode === 'string' && Object.prototype.hasOwnProperty.call(runReasons, run.reasonCode) && runReasons[run.reasonCode];
      if (detail && run.status === 'error') {
        state = 'Ошибка обмена. ' + detail;
        if (run.reasonCode === 'source_files_busy' || run.reasonCode === 'source_report_pending') state += ' Затем повторите обмен.';
      }
      if (detail && run.status === 'running' && /^(source_first_file_missing|source_files_missing|source_files_busy|source_report_pending)$/.test(run.reasonCode)) {
        state = 'Обмен выполняется. ' + detail;
      }
      if (run.status === 'done' && run.newEvents > run.delivered) state = 'Доставка отложена';
      msg = state || '';
      if (msg && (s.paused || s.mode === 'off') && run.status !== 'cancelled') msg = 'Предыдущая заявка. ' + msg;
      if (T.isNum(run.newEvents) && T.isNum(run.delivered)) msg += ' · События обмена — новых ' + run.newEvents + ', доставлено ' + run.delivered;
      var timestamp = run.finishedAt || run.startedAt || run.requestedAt;
      if (timestamp) msg += ' · ' + receivedTime(timestamp);
      var reuse = D.runReuse();
      if (reuse) {
        var submitted = run.requestedAt ? ' от ' + receivedTime(run.requestedAt) : '';
        msg += '. Сервер вернул предыдущую заявку' + submitted + '. ' + (reuse.seconds > 0 ?
          'Новый запрос можно отправить через ' + reuse.seconds + ' с.' :
          /^(queued|running)$/.test(run.status) ? 'Дождитесь её завершения.' :
          reuse.seconds === null ? 'Сервер принимает новый запрос через 15 с после её завершения.' : 'Можно отправить новую заявку.');
      }
    }
    return { hint: runHint(s, !runHasGap), state: msg, error: D.runError() };
  }

  function runPanel() {
    var s = D.current();
    return '<div class="dp-run"><div class="actions">' + button('Запустить обмен', 'data-dp-run disabled') + '</div>' +
      '<p class="small muted">Получает готовые отчёты DairyPlan без запуска новой проверки стада.</p>' +
      (s && s.shadowOnly ? '<p class="small">Эта сборка предназначена только для сверки. Рабочий режим недоступен. Надои в ведомость вносите вручную.</p>' : '') +
      '<p class="small muted" data-dp-run-hint hidden></p><p class="small" role="status" data-dp-run-state></p>' +
      '<p class="small t-bad" role="alert" data-dp-run-error hidden></p></div>';
  }

  function updateRun(run) {
    if (!run) return;
    var panel = run.closest('.dp-run'), s = D.current(), text = runMessages(s);
    var enabled = D.canRun(), latest = D.manualRun();
    var waiting = D.runPending() || (latest && /^(queued|running)$/.test(latest.status));
    // Во время отправки и выполнения кнопка сохраняет фокус, а обработчик проверяет canRun().
    run.disabled = !enabled && !(s && s.config && !s.paused && s.mode !== 'off' && waiting);
    run.setAttribute('aria-disabled', String(!enabled));
    ['hint', 'state', 'error'].forEach(function (key) {
      var el = $('[data-dp-run-' + key + ']', panel);
      if (key === 'hint') el.className = (s && s.paused) || sourceGapReview(s) ? 'small t-warn' : 'small muted';
      if (el.textContent !== text[key]) el.textContent = text[key];
      if (key !== 'state') el.hidden = !text[key];
    });
  }

  function canInteract(button) {
    return button.isConnected && button.dpRunRoute === root.location.hash && !document.hidden && S.state.user && D.canRun();
  }

  function validPress(p) {
    return canInteract(p.button) && p.hash === root.location.hash && p.binding === D.runBinding();
  }

  function releasePress(p, cancelled) {
    p.released = true;
    if (cancelled) p.cancelled = true;
    // На сенсорном экране нативный click может прийти отдельной задачей после pointerup.
    // Сохраняем запись об отпускании, пока браузер не выполнит click или не начнётся другое нажатие.
    setTimeout(function () {
      if (p.key && press === p) press = null;
      root.App.flushDeferredRender();
    }, 0);
  }

  function cancelPress() {
    if (!press || press.cancelled) return;
    press.cancelled = true;
    setTimeout(function () { root.App.flushDeferredRender(); }, 0);
  }

  function holdLayout() {
    if (!press || press.cancelled) return false;
    if (!validPress(press)) {
      cancelPress();
      updateRun(press.button);
      return false;
    }
    return !press.released;
  }

  function beginPress(button, data) {
    if (button.disabled || !canInteract(button)) return;
    press = Object.assign({ button: button, hash: root.location.hash, binding: D.runBinding() }, data);
  }

  function hitsRun(e, p) {
    return p.button.contains(document.elementFromPoint(e.clientX, e.clientY));
  }

  function pointerEnd(e) {
    if (!press || e.pointerId !== press.pointerId) return;
    releasePress(press, e.type === 'pointercancel' || !hitsRun(e, press) || !validPress(press) ||
      (e.pointerType === 'mouse' && (e.clientX !== press.x || e.clientY !== press.y)));
  }

  root.addEventListener('pointermove', function (e) {
    if (press && !press.released && e.pointerId === press.pointerId && (e.clientX !== press.x || e.clientY !== press.y)) {
      // Сохраняем отмену до отпускания, даже если указатель вернётся на кнопку.
      cancelPress();
    }
  }, true);
  root.addEventListener('pointerup', pointerEnd, true);
  root.addEventListener('pointercancel', pointerEnd, true);
  root.addEventListener('keyup', function (e) {
    if (press && e.key === press.key) releasePress(press, document.activeElement !== press.button || !validPress(press));
  }, true);
  root.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') cancelPress();
  }, true);
  root.addEventListener('blur', cancelPress);
  root.addEventListener('pagehide', cancelPress);
  document.addEventListener('visibilitychange', function () { if (document.hidden) cancelPress(); });

  function bindRun(box) {
    var run = $('[data-dp-run]', box);
    if (!run) return;
    run.dpRunRoute = root.location.hash;
    if (!run.onclick) {
      run.onpointerdown = function (e) {
        if (e.button === 0 && e.isPrimary) beginPress(run, { pointerId: e.pointerId, x: e.clientX, y: e.clientY });
      };
      run.onkeydown = function (e) {
        if (e.key !== ' ' && e.key !== 'Enter') return;
        if (e.repeat) e.preventDefault();
        else beginPress(run, { key: e.key });
      };
      run.onblur = function () {
        if (press && press.button === run) cancelPress();
      };
      run.onclick = function (e) {
        if (e.detail > 1) { cancelPress(); return; }
        var pointer = e.detail > 0;
        var p = press && press.button === run && (pointer ? press.pointerId !== undefined : press.key) ? press : null;
        if (pointer && (!p || !p.released || (e.pointerId !== undefined && e.pointerId !== p.pointerId))) return;
        if (p && (p.cancelled || !validPress(p))) return;
        if (!canInteract(run)) return;
        if (p) press = null;
        D.run();
        root.App.flushDeferredRender();
      };
    }
    updateRun(run);
  }

  function sessionTable(d, s) {
    var cfg = (s.configs || []).filter(function (c) { return c.version === d.configVersion; })[0];
    return '<div class="tbl-wrap dp-table" tabindex="0" role="region" aria-label="Дойки группы ' + esc(d.group) + '">' +
      '<table role="table"><thead><tr><th class="l">Дойка</th><th>План</th><th>Факт</th><th>Закрытие</th><th>Молоко, кг</th><th class="l">Состояние</th><th></th></tr></thead><tbody>' +
      (d.sessions || []).map(function (x) {
        var slot = cfg && cfg.slots.filter(function (a) { return a.id === x.slot; })[0];
        var fact = x.start || x.end ? sourceTime(x.start, d.date) + ' – ' + sourceTime(x.end, d.date) : '—';
        var canResolve = s.canManage && !s.paused && x.status !== 'stale' && (x.status === 'disputed' || x.status === 'missing' || x.overdue || x.status === 'accepted' || x.status === 'cancelled');
        var stat = x.reason === 'archive_only' ? 'Только архив' : statuses[x.status] || x.status;
        var candidates = x.status === 'accepted' ? '' : (x.candidates || []).map(function (v) {
          if (T.isNum(v.kg)) return 'Версия ' + esc(v.version) + ' · ' + mass(v.kg) + ' кг';
          return 'Версия ' + esc(v.version) + ' · не принята (' + esc(reason(v.reason) || 'непригодна') + ')';
        }).join('<br>');
        return '<tr role="row"><td role="cell" class="l" data-label="Дойка">' + esc(x.slot) + '</td><td role="cell" data-label="План">' + (slot ? esc(slot.start + ' – ' + slot.end) : '—') +
          '</td><td role="cell" data-label="Факт">' + esc(fact) + '</td><td role="cell" data-label="Закрытие">' + esc(sourceTime(x.checked, d.date)) + '</td>' +
          '<td role="cell" data-label="Молоко, кг">' + mass(x.status === 'accepted' ? x.kg : null) + '</td><td role="cell" class="l" data-label="Состояние"><span class="tag ' + (x.status === 'accepted' ? 'good' : (x.status === 'disputed' ? 'bad' : 'warn')) + '">' + esc(stat) + '</span>' +
          (x.reason && x.reason !== unverifiedMses ? '<small class="is-submeta">' + esc(x.reason === 'gap' ? sourceGapHelp : reason(x.reason)) + '</small>' : '') +
          (candidates ? '<small class="is-submeta">Вне итога<br>' + candidates + '</small>' : '') + '</td><td role="cell">' +
          (x.reason === unverifiedMses ? '<p class="small dp-dispute-help">' + esc(unverifiedMsesHelp) + '</p>' : '') + '<div class="actions">' +
          button('История', actions({ action: 'history', date: d.date, key: x.slot })) +
          (canResolve ? button('Разобрать', actions({ action: 'resolve', date: d.date, key: x.slot }) + ' data-dp-gid="' + esc(d.groupId) + '"') : '') + '</div></td></tr>';
      }).join('') + '</tbody></table></div>';
  }

  function noKgExplanation(d) {
    if (T.isNum(d.kg)) return '';
    var sessions = d.sessions || [];
    if (!sessions.length || sessions.every(function (x) { return x.status === 'cancelled'; })) {
      return 'Килограммы группе не начислены: нет активных плановых доек.';
    }
    if (d.reason && ['incomplete', 'shadow', 'heads_unconfirmed'].indexOf(d.reason) < 0) {
      return 'Килограммы группе не начислены: ' + reason(d.reason) + '.';
    }
    var details = [];
    sessions.forEach(function (x) {
      if (x.status === 'accepted' || x.status === 'cancelled') return;
      var text = x.reason === unverifiedMses ? unverifiedMses :
        (x.reason ? reason(x.reason) : (statuses[x.status] || x.status));
      if (text && details.indexOf(text) < 0) details.push(text);
    });
    return 'Килограммы группе не начислены: нет принятой дойки' +
      (details.length ? ' (' + details.join('; ') + ')' : '') +
      '. В расчёт попадает только допустимая принятая версия.';
  }

  // Молоко, прочитанное из Combined за день. Живёт только в памяти вкладки и перечитывается при новой версии данных.
  var reads = Object.create(null);

  function readKey(date, s) { return [date, s.dbId, s.epoch, s.rev].join('|'); }

  function readFor(date, s) {
    if (!s || !s.config || !date) return null;
    var key = readKey(date, s), old = reads[date];
    if (old && old.key === key) return old;
    // Пока идёт новое чтение, показываем прежние цифры только той же базы.
    var entry = { key: key, dbId: s.dbId, epoch: s.epoch, pending: true };
    if (old && old.dbId === s.dbId && old.epoch === s.epoch) { entry.transfer = old.transfer; entry.latest = old.latest; }
    reads[date] = entry;
    D.history(date).then(function (h) {
      if (reads[date] !== entry) return;
      entry.pending = false;
      entry.transfer = h.milkTransfer || null;
      entry.latest = h.latestGroups && h.latestGroups.date;
      if (root.App) root.App.refreshDairyPlan();
    }, function (e) {
      if (reads[date] !== entry) return;
      entry.pending = false;
      entry.transfer = null;
      entry.error = e.message;
      if (root.App) root.App.refreshDairyPlan();
    });
    return entry;
  }

  function transferRows(t) { return t && Array.isArray(t.rows) ? t.rows : []; }
  function reviewRows(t) { return t && Array.isArray(t.review) ? t.review : []; }

  function sumKg(rows) {
    var known = rows.filter(function (r) { return T.isNum(r.kg); });
    return known.length ? Math.round(known.reduce(function (sum, r) { return sum + r.kg * 1000; }, 0)) / 1000 : null;
  }

  // Что прочитано: измеренный общий итог доек, а без него — сумма строк, готовых к переносу.
  function readTotal(t) { return t && T.isNum(t.totalKg) ? t.totalKg : sumKg(transferRows(t)); }

  function groupRead(entry, group) {
    var t = entry && entry.transfer;
    var ready = transferRows(t).filter(function (r) { return r.group === group; });
    if (ready.length === 1) return 'прочитано ' + mass(ready[0].kg) + ' кг';
    var doubt = reviewRows(t).filter(function (r) { return r.group === group && T.isNum(r.kg); });
    if (doubt.length === 1) return 'прочитано ' + mass(doubt[0].kg) + ' кг, к сверке';
    return doubt.length ? 'прочитано строк к сверке: ' + doubt.length : '';
  }

  function reviewHtml(t) {
    var rows = reviewRows(t);
    if (!rows.length) return '';
    return '<details class="dp-period" data-dp-read-review><summary>К сверке, перенести нельзя: ' + rows.length + '</summary><ul class="small">' +
      rows.map(function (r) {
        return '<li>' + esc(r.group || 'Группа № ' + r.groupNum) + (T.isNum(r.kg) ? ' · ' + mass(r.kg) + ' кг' : '') +
          (r.message ? ' — ' + esc(r.message) : '') + '</li>';
      }).join('') + '</ul></details>';
  }

  // Итоги доек по отдельности: когда их несколько или они спорят и сложить нельзя.
  function totalsHtml(t) {
    var rows = Array.isArray(t.totals) ? t.totals : [];
    var unknown = !T.isNum(t.totalKg);
    if (!rows.length || !unknown && rows.length < 2) return '';
    return '<details class="dp-period" data-dp-read-totals' + (unknown ? ' open' : '') + '><summary>Общие итоги доек: ' + rows.length + '</summary><ul class="small">' +
      rows.map(function (x) {
        return '<li>' + esc(sourceTime(x.start, t.date) + ' – ' + sourceTime(x.end, t.date)) + ' · ' + mass(x.kg) + ' кг' +
          (x.message ? ' — ' + esc(x.message) : '') + '</li>';
      }).join('') + '</ul></details>';
  }

  function summaryHtml(date, t) {
    var ready = transferRows(t), total = readTotal(t);
    var none = t.status === 'none';
    return '<p><b data-dp-read-total>Прочитано из Combined за ' + esc(T.ruDate(date)) + ': ' +
      (total !== null ? mass(total) + ' кг' : (none ? 'ничего' : 'общий итог не определён')) + '</b></p>' +
      (none ? '' : '<p class="small" data-dp-read-groups>По группам готово к переносу: ' +
        (ready.length ? mass(sumKg(ready)) + ' кг · групп: ' + ready.length : 'ничего') + '</p>') +
      (t.message ? '<p class="small t-warn" data-dp-read-message>' + esc(t.message) + '</p>' : '') + totalsHtml(t) + reviewHtml(t);
  }

  // Группы, надой которых рабочий режим уже учитывает сам.
  function autoDays(date) {
    var s = D.current();
    if (!s || s.mode !== 'live') return [];
    return D.rangeDays().filter(function (d) { return d.date === date && d.source === 'dairyplan'; });
  }

  function readHtml(date, s, inSheet) {
    var entry = readFor(date, s);
    if (!entry) return '';
    var t = entry.transfer, body = '';
    if (!t) {
      if (entry.pending) body = '<p class="small muted" role="status">Читаем молоко из отчёта за ' + esc(T.ruDate(date)) + '…</p>';
      else if (entry.error) body = '<p class="small t-warn">Не удалось получить прочитанное молоко: ' + esc(entry.error) + '</p>';
      else return '';
    } else {
      var rows = transferRows(t), auto = autoDays(date);
      body = summaryHtml(date, t) +
        '<p class="small muted" data-dp-read-auto>Зачтено автоматически: ' + (auto.length ? mass(sumKg(auto)) + ' кг' : 'ничего') + '.' +
        (rows.length ? ' Внести в ведомость можно в «Потреблении» кнопкой «Загрузить молоко из DairyPlan».' : '') + '</p>';
      if (t.status === 'none' && entry.latest && entry.latest !== date && !inSheet) {
        body += '<p class="small">Группы есть в отчёте за ' + esc(T.ruDate(entry.latest)) + '. ' +
          button('Показать ' + T.ruDate(entry.latest), 'data-dp-read-date="' + esc(entry.latest) + '"') + '</p>';
      }
      if (rows.length && !inSheet) {
        body += '<div class="actions"><a class="btn btn-sm btn-primary" href="#/intake/sheet" data-intake-date="' + esc(date) + '">Открыть «Потребление» за ' +
          esc(T.ruDate(date)) + '</a></div>';
      }
    }
    return '<div class="dp-note" data-dp-read="' + esc(date) + '">' + body + '</div>';
  }

  // Окно переноса. opts: date; read() — строки открытой ведомости { rows, signature, blocked } или null,
  // apply(items) — записать кг/гол в черновик и вернуть число строк.
  function loadMilk(opts) {
    var base = D.current();
    if (!base || !base.config || $('dialog.dp-milk-load[open]')) return;
    var date = opts.date, shown = null, busy = false, route = root.location.hash, author = S.state.user;
    var el = dialog('Молоко из DairyPlan · ' + T.ruDate(date), '<div class="dp-history"><p role="status">Читаем отчёт…</p></div>');
    el.classList.add('dp-milk-load');
    el.dpHistoryBase = base;
    var body = $('.dp-history', el);
    function alive() { return el.open && el.dpHistoryBase === base && author === S.state.user; }
    function leave() { el.close(); }
    root.addEventListener('hashchange', leave);
    el.addEventListener('close', function () { root.removeEventListener('hashchange', leave); });

    // Уже идущую синхронизацию дожидаемся: новая в это время возвращается сразу.
    function synced(tries) {
      if (!S.state.busy) return Promise.resolve();
      if (!tries) return Promise.reject(new Error('Синхронизация не закончилась. Ничего не перенесено — откройте окно ещё раз.'));
      return new Promise(function (done) { setTimeout(done, 200); }).then(function () { return synced(tries - 1); });
    }

    // Сначала ответ DairyPlan, затем синхронизация: строки ведомости берём не старее этого ответа.
    function fetchPlan() {
      return D.history(date).then(function (h) {
        return Promise.resolve(S.sync({ silent: true })).then(function () { return synced(50); }).then(function () { return h; });
      }).then(function (h) {
        var t = h.milkTransfer;
        if (!t) throw new Error('Сервер не передаёт молоко по группам. Обновите приложение на компьютере с базой.');
        if (t.date !== date || t.dbId !== base.dbId || String(t.epoch) !== String(base.epoch)) {
          throw new Error('База или дата изменилась. Ничего не перенесено. Откройте окно снова.');
        }
        var sheet = root.location.hash === route && opts.read();
        if (!sheet) throw new Error('Ведомость или база изменилась. Ничего не перенесено. Откройте окно снова.');
        var auto = Object.create(null);
        autoDays(date).forEach(function (d) { auto[d.group] = true; });
        var items = D.milkPlan(t, sheet.rows, auto);
        // Общий номер ревизии растёт и от служебных событий приёмника, поэтому сверяются сами данные и версии строк.
        return { transfer: t, sheet: sheet, items: items,
          key: JSON.stringify([t.date, t.dbId, String(t.epoch), t.source, t.status, t.reason, t.rows, sheet.signature, Object.keys(auto)]) };
      });
    }

    function rowHtml(item, i) {
      var can = item.state === 'ok' || item.state === 'replace';
      var verdict = item.state === 'ok' ? 'Будет внесено' :
        item.state === 'replace' ? 'Уже внесено ' + T.fmt(item.current, 2) + ' кг/гол. Отметьте, чтобы заменить' :
        item.state === 'same' ? 'Это значение уже внесено' : 'Нельзя перенести';
      var label = (item.group || (item.groupNum !== null ? 'Группа № ' + item.groupNum : 'Группа не определена'));
      return '<tr role="row" data-dp-milk-row="' + esc(item.group) + '"><td role="cell" data-label="Перенести"><input type="checkbox" name="row" value="' + i + '"' +
        (can ? '' : ' disabled') + (item.state === 'ok' ? ' checked' : '') + ' aria-label="' +
        esc((item.state === 'replace' ? 'Заменить надой: ' : 'Перенести: ') + label) + '"></td>' +
        '<td role="cell" class="l" data-label="Группа">' + esc(label) + '</td>' +
        '<td role="cell" data-label="Прочитано, кг">' + mass(item.kg) + '</td>' +
        '<td role="cell" data-label="Голов">' + (item.heads === null ? '—' : esc(item.heads)) + '</td>' +
        '<td role="cell" data-label="кг/гол">' + (item.perHead === null ? '—' : T.fmt(item.perHead, 2)) + '</td>' +
        '<td role="cell" class="l" data-label="Что будет"><span class="' + (can ? '' : 't-warn') + '">' + esc(verdict) + '</span>' +
        (item.note ? '<small class="is-submeta">' + esc(item.note) + '</small>' : '') + '</td></tr>';
    }

    function paint(view, message) {
      shown = view;
      var t = view.transfer;
      var usable = view.items.some(function (x) { return x.state === 'ok' || x.state === 'replace'; });
      var s = D.current();
      body.innerHTML = (message ? '<p class="t-warn" role="alert" data-dp-milk-changed>' + esc(message) + '</p>' : '') +
        summaryHtml(date, t) +
        (view.items.some(function (x) { return x.unverified; }) ? '<p class="small t-warn" data-dp-unverified>В отчёте нет подтверждённой истории Check. ' +
          'Перед переносом сверьте килограммы и дойки с DairyPlan.</p>' : '') +
        (s && s.mode === 'live' ? '<p class="small t-warn">Рабочий режим: внесённое вручную значение имеет приоритет над автоматическим.</p>' : '') +
        (view.sheet.blocked ? '<p class="t-warn">' + esc(view.sheet.blocked) + '</p>' : '') +
        (view.items.length ? '<form><div class="tbl-wrap dp-table" tabindex="0" role="region" aria-label="Молоко по группам"><table role="table"><thead><tr>' +
          '<th></th><th class="l">Группа</th><th>Прочитано, кг</th><th>Голов</th><th>кг/гол</th><th class="l">Что будет</th></tr></thead><tbody>' +
          view.items.map(rowHtml).join('') + '</tbody></table></div>' +
          '<p class="small muted">Значения попадут в черновик ведомости. В базу их запишет кнопка «Сохранить ведомость за сутки».</p>' +
          '<p class="t-bad small" data-dp-error role="alert" hidden></p>' +
          '<button type="submit" class="btn btn-primary"' + (usable && !view.sheet.blocked ? '' : ' disabled') + '>Перенести в ведомость</button></form>' :
          '<p class="muted">Переносить в ведомость нечего.</p>');
      var form = $('form', body);
      if (form) form.onsubmit = submit;
    }

    function submit(e) {
      e.preventDefault();
      if (busy || !alive()) return;
      var form = e.target, error = $('[data-dp-error]', form), button = $('[type="submit"]', form);
      var picked = $$('input[name="row"]', form).filter(function (x) { return x.checked && !x.disabled; })
        .map(function (x) { return shown.items[+x.value]; });
      if (!picked.length) { error.textContent = 'Отметьте хотя бы одну группу.'; error.hidden = false; return; }
      busy = true;
      button.disabled = true;
      button.textContent = 'Проверяем данные…';
      // Заново читаем отчёт и ведомость и сверяем всё с тем, что видел человек.
      fetchPlan().then(function (next) {
        busy = false;
        if (!alive()) return;
        if (next.key !== shown.key) { paint(next, 'Данные изменились. Ничего не перенесено — проверьте значения и подтвердите заново.'); return; }
        var done = opts.apply(picked.map(function (x) { return { group: x.group, perHead: x.perHead, kg: x.kg, heads: x.heads }; }));
        el.close();
        S.toast(done ? 'В черновик перенесено групп: ' + done + '. Нажмите «Сохранить ведомость за сутки».' :
          'Ведомость изменилась. Ничего не перенесено.');
      }).catch(function (err) {
        busy = false;
        if (alive()) body.innerHTML = '<p class="t-warn" role="alert">' + esc(err.message) + '</p>';
      });
    }

    fetchPlan().then(function (view) { if (alive()) paint(view); }, function (err) {
      if (alive()) body.innerHTML = '<p class="t-warn" role="alert">' + esc(err.message) + '</p>';
    });
  }

  function dayHtml(d, s, shelf) {
    var note = d.reason ? reason(d.reason) : '';
    var noKg = noKgExplanation(d);
    var recs = S.list('intake');
    var rec = d.groupBound !== false && recs.filter(function (r) { return r.data.date === d.date && r.data.group === d.group; })[0];
    var canHeads = s.canManage && !s.paused && rec && rec.data.heads > 0 && matchesIntake(d, rec) && s.rev === S.state.rev;
    var read = groupRead(reads[d.date], d.group);
    var summary = '<b>' + esc(d.group) + '</b> <span class="muted small">№ ' + esc(d.groupNum) + '</span>' +
      '<span class="dp-day-kg"><b>' + mass(d.kg) + '</b> кг · Принято доек ' + esc(d.accepted) + ' из ' + esc(d.expected) +
      '</span>' + (read ? ' <span class="dp-day-read small" data-dp-group-read>' + esc(read) + '</span>' : '');
    var info = '<div class="dp-note small' + (!d.complete ? ' t-warn' : ' muted') + '">' +
      (!d.complete ? 'Неполные сутки. ' : '') + (note && (d.complete || d.reason !== 'incomplete') ? esc(note) + '. ' : '') +
      (noKg ? '<span data-dp-no-kg>' + esc(noKg) + ' </span>' : '') +
      (T.isNum(d.heads) ? 'Подтверждено ' + esc(d.heads) + ' гол. (для этой строки; правка поголовья, раздачи, остатков или замена строки потребует повторного подтверждения).' :
        (d.headsInvalidated ? '<span class="t-warn" data-dp-heads-invalidated>' + esc(reason(d.headsInvalidated)) + '.</span>' : '')) +
      (!rec ? ' Кормовой ведомости по группе нет.' : '') + '</div>';
    var heads = canHeads ? '<div class="actions">' + button(d.heads ? 'Перепроверить поголовье' : 'Подтвердить поголовье', actions({ action: 'heads', date: d.date, key: d.groupId })) +
      (d.heads ? button('Снять подтверждение', actions({ action: 'unheads', date: d.date, key: d.groupId })) : '') + '</div>' : '';
    return '<details class="dp-day"' + (shelf ? '' : ' open') + '><summary>' + summary + '</summary>' + info + sessionTable(d, s) + heads + '</details>';
  }

  function renderSheet(box, date) {
    var s = D.current(), err = D.error(), all = D.rangeDays().filter(function (d) { return d.date === date; });
    var open = $$('details.dp-day', box).map(function (el) { return el.open; });
    box.hidden = !s && (err === 'unsupported' || !err);
    if (box.hidden) { bindRun(box); return; }
    var readBlock = readHtml(date, s, true);
    paintAround(box, '<h3>Дойки DairyPlan' + (s ? ' <span class="tag">' + esc(modes[s.mode]) + '</span>' : '') + '</h3>' +
      (!s ? '<p class="small muted" role="status">' + esc(snapshotLabels[err]) + '</p>' : '') + readBlock +
      (s && s.historyUnavailable ? '<p class="small muted">' + esc(historyUnavailableNote) + '</p>' : '') +
      calendarNotice(s) + runPanel() + (s && s.config ? '<div class="actions">' + archiveButton(date) + '</div>' : '') +
      (s && s.mode !== 'off' && !all.length ? '<p class="small muted">' +
        (D.loadingDays() ? 'Загружаем журнал за выбранные сутки.' : 'За выбранные сутки данных нет.') + '</p>' : '') +
      all.map(function (d) { return dayHtml(d, s, true); }).join(''), runElements);
    $$('details.dp-day', box).forEach(function (el, i) { el.open = Boolean(open[i]); });
    bindActions(box);
    bindRun(box);
  }

  function periods(s) {
    return (s.configs || []).map(function (c, i, all) {
      return '<details class="dp-period"><summary>С ' + esc(T.ruDate(c.from)) + (all[i + 1] ? ' до ' + esc(T.ruDate(all[i + 1].from)) + ' (не включительно)' : '') +
        ' · версия ' + esc(c.version) + '</summary><p class="small">Расписание № ' + esc(c.schedule) + ' · начало суток ' + esc(c.dayStart) +
        ' (UTC' + esc(c.offset) + ')</p><ul class="small">' + c.slots.map(function (slot) { return '<li>' + esc(slot.id + ' · ' + slot.start + ' – ' + slot.end) + '</li>'; }).join('') +
        '</ul><ul class="small">' + c.mappings.map(function (m) { return '<li>№ ' + esc(m.group) + ' → ' + esc(m.name) + ' <small class="muted">' + esc(m.groupId) + '</small></li>'; }).join('') + '</ul></details>';
    }).reverse().join('');
  }

  function offlineHistory(s, date) {
    var cfg = (s.configs || []).slice().reverse().filter(function (c) { return c.from <= date; })[0];
    return '<p class="small muted">Импорт выключен.</p>' + (cfg ? '<div class="actions">' + cfg.slots.map(function (slot) {
      return button('История · ' + slot.id, actions({ action: 'history', date: date, key: slot.id }));
    }).join('') + '</div>' : '');
  }

  function latestInRange(all) {
    var found = null;
    all.forEach(function (d) { (d.sessions || []).forEach(function (x) {
      if (x.status === 'accepted' && x.checked && (!found || found.checked < x.checked)) found = x;
    }); });
    return found;
  }

  function renderSettings(box) {
    var s = D.current(), err = D.error();
    var open = $$('details', box).map(function (el) { return el.open; });
    var html, keep = runElements.concat('[data-dp-quick]', '[data-dp-quick-resume]', ['start', 'connection', 'archive', 'journal'].map(function (action) {
      return '[data-dp-quick-ready="' + action + '"]';
    })), journalControls = $('.dp-journal .actions', box);
    if (journalControls && journalControls.contains(document.activeElement) && /^(INPUT|SELECT)$/.test(document.activeElement.tagName)) {
      keep.push('.dp-journal .actions');
      journalControls.onfocusout = function () {
        setTimeout(function () {
          if (journalControls.isConnected && !journalControls.contains(document.activeElement)) root.App.refreshDairyPlan();
        }, 0);
      };
    }
    if (!s) {
      html = '<h2>DairyPlan</h2><p class="muted" role="status">' + (snapshotLabels[err] || 'Загружаем состояние…') +
        '</p>' + runPanel() + button('Обновить', 'data-dp-refresh');
    } else {
      var today = farmDate(s.config), selected = journalDate || today;
      D.use(shift(selected, -13), selected);
      var all = D.rangeDays(), groups = all.filter(function (d) { return d.date === selected; });
      var hasLatest = s.needsReview !== undefined || Object.prototype.hasOwnProperty.call(s, 'lastAccepted');
      var last = hasLatest ? s.lastAccepted : latestInRange(all);
      var needsReview = needsArchiveReview(s);
      var readBlock = readHtml(selected, s, false);
      var manage = '', quick = quickSettings(s);
      var firstQuick = quickInfoMatches(s) && quickInfo.status === 'new' && !s.config;
      if (s.canManage) {
        manage = '<div class="actions">' + (!s.paused ? button(s.config ? 'Новый период настроек' : 'Настроить источник', 'data-dp-action="config"') : '') +
          (s.config && s.mode !== 'off' && !s.paused ? button('Выключить', 'data-dp-action="off"') : '') +
          (s.config && s.mode !== 'shadow' && (!needsReview || (s.quickProfile && s.mode === 'off' && !s.paused)) ?
            button('Перейти к сверке', 'data-dp-action="shadow"') : '') +
          (s.config && s.mode === 'shadow' && !s.shadowOnly && s.allowLive && !needsReview ? button('Включить рабочий режим', 'data-dp-action="live"') : '') +
          (needsReview ? button('Сверить с архивом', 'data-dp-action="reconcile"') : '') + '</div>';
        if (s.config && !s.shadowOnly && !s.allowLive) manage += '<p class="small muted">Рабочий режим отключён на приёмнике.</p>';
      } else if (!firstQuick) manage = '<p class="small muted">' + (s.quickProfile ?
        'Для управления откройте приложение через localhost на компьютере с базой в учётной записи Windows, в которой настроили подключение.' :
        'Изменения доступны на ПК приёмника через локальный адрес приложения.') + '</p>';
      html = '<h2>DairyPlan <span class="tag ' + (s.mode === 'live' && !s.reason ? 'good' : '') + '">' + esc(modes[s.mode]) + '</span></h2>' +
        quick +
        (firstQuick ? '' : '<dl class="dp-state"><div><dt>Связь с агентом</dt><dd>' +
        (s.paused ? 'Приём на паузе' : s.mode === 'off' ? 'Приём выключен' : contactLabels[D.contactState()]) + '</dd></div>' +
        '<div><dt>Последний сигнал</dt><dd data-dp-last-seen>' + esc(receivedTime(s.lastSeen)) + '</dd></div>' +
        '<div><dt>История Check</dt><dd>' + (s.observedThrough && !s.historyUnavailable ?
          'Проверена до ' + farmTimestamp(s.observedThrough) : 'Полнота не подтверждена') + '</dd></div>' +
        '<div><dt>' + (hasLatest ? 'Последний принятый сеанс' : 'Последний принятый сеанс за 14 дней до выбранной даты включительно') + '</dt><dd>' +
        (last && last.checked ? farmTimestamp(last.checked) + ' · ' + esc(last.slot) : '—') + '</dd></div></dl>' +
        (s.highSeq > s.contiguousSeq ? '<p class="t-warn" role="status">Выгрузка не подтверждена полностью. Подтверждено подряд по № ' + esc(s.contiguousSeq) + ' из ' + esc(s.highSeq) + '.</p>' : '') +
        (s.historyUnavailable ? '<p class="small muted">' + esc(historyUnavailableNote) + '</p>' : '') +
        (s.reason && !s.paused && s.mode !== 'off' && !sourceGapReview(s) && !onlyUnverifiedHistory(s) ?
          '<p class="small t-warn">' + esc(reason(s.reviewReason || s.reason)) + '</p>' : '') + calendarNotice(s) + runPanel()) + manage +
        '<details class="dp-period"><summary>Подключение агента и периоды настроек</summary>' +
        (s.shadowOnly ? '<p class="small">Для настройки приёмника и агента следуйте инструкции START-RU.md из комплекта пилота. Ключи создаёт администратор при инициализации профиля.</p>' :
          s.quickProfile || firstQuick ? '<p class="small">Подключением, созданным в мастере, управляют на компьютере с базой. Подтверждайте изменения в окне Windows.</p>' :
          '<p class="small">Задайте секрет агента и отдельный секрет оператора на ПК приёмника в разделе dairyplan файла config.json. Секрет агента используется в локальной конфигурации агента. Подключение с другого ПК выполняется через доверенный HTTPS-прокси к приёмнику. Для настройки с ключом только в локальном файле доступна консоль srv.dairyplan_admin.</p>') +
        '<p class="small">База <b>' + esc(s.dbId) + '</b> · эпоха <b>' + esc(s.epoch) + '</b>' +
        (s.config ? ' · источник <b>' + esc(s.config.sourceId) + '</b> · поколение <b>' + esc(s.config.sourceEpoch) + '</b> · поток <b>' + esc(s.config.streamId) + '</b> · охват <b>' + esc(s.config.scope) + '</b>' : '') + '</p>' + periods(s) + '</details>' +
        (s.config ? '<div class="dp-journal"><h3>Журнал доек</h3><div class="actions">' + field('dp-date', 'Хозяйственные сутки', 'date', selected) +
          '<label class="field"><span>Группа</span><select name="dp-group"><option value="">Все группы</option>' + groups.map(function (d) {
            return '<option value="' + esc(d.groupId) + '"' + (d.groupId === groupFilter ? ' selected' : '') + '>' + esc(d.group) + '</option>';
          }).join('') + '</select></label>' + button('Обновить', 'data-dp-refresh') + archiveButton(selected) + '</div>' + readBlock +
          (groups.length ? groups.filter(function (d) { return !groupFilter || d.groupId === groupFilter || !groups.some(function (x) { return x.groupId === groupFilter; }); }).map(function (d) {
            return dayHtml(d, s, false);
          }).join('') : (s.mode === 'off' ? offlineHistory(s, selected) : '<p class="small muted">' +
            (D.loadingDays() ? 'Загружаем журнал за выбранные сутки.' : 'За выбранные сутки данных нет.') + '</p>')) + '</div>' : '');
    }
    paintAround(box, html, keep);
    $$('details', box).forEach(function (el, i) { if (open[i] !== undefined) el.open = open[i]; });
    var refresh = $('[data-dp-refresh]', box);
    if (refresh) refresh.onclick = function () { D.refresh(); };
    var input = $('[name="dp-date"]', box), group = $('[name="dp-group"]', box);
    if (input) input.onchange = function () { journalDate = input.value; renderSettings(box); };
    $$('[data-dp-read-date]', box).forEach(function (b) {
      b.onclick = function () { journalDate = b.dataset.dpReadDate; renderSettings(box); };
    });
    if (group) group.onchange = function () { groupFilter = group.value; renderSettings(box); };
    bindActions(box);
    bindRun(box);
    bindQuick(box, s);
  }

  var dialogTitleSeq = 0;

  function dialog(title, html) {
    var el = document.createElement('dialog');
    el.className = 'dp-dialog card';
    el.innerHTML = '<div class="dp-dialog-head"><h2>' + esc(title) + '</h2>' + button('Закрыть', 'data-dp-close') + '</div>' + html;
    if (title && title.trim()) {
      var titleId;
      do { titleId = 'dp-dialog-title-' + (++dialogTitleSeq); } while (document.getElementById(titleId));
      $('h2', el).id = titleId;
      el.setAttribute('aria-labelledby', titleId);
    } else {
      el.setAttribute('aria-label', 'Действие DairyPlan');
    }
    document.body.appendChild(el);
    $('[data-dp-close]', el).onclick = function () { el.close(); };
    el.addEventListener('close', function () { el.remove(); });
    el.showModal();
    return el;
  }

  function quickEntry(info) {
    return '<div class="dp-quick-entry"><p>' + (info.setupInterrupted ?
      'Предыдущее подключение DairyPlan прервалось. Продолжите настройку и подтвердите её в Windows.' :
      'Получайте готовые отчёты о дойках в журнале DairyPlan.') + '</p>' +
      '<button type="button" class="btn btn-primary" data-dp-quick' + (info.setupInterrupted ? '-resume' : '') + '>' +
      (info.setupInterrupted ? 'Продолжить подключение' : 'Подключить DairyPlan') + '</button></div>';
  }

  function quickChoice(name, value, selected, label, hint) {
    return '<label class="dp-quick-choice"><input type="radio" name="' + name + '" value="' + value + '"' +
      (selected === value ? ' checked' : '') + ' required><span><b>' + label + '</b><small class="muted">' + hint + '</small></span></label>';
  }

  function quickPlace(draft, options) {
    var interrupted = options.setupInterrupted;
    var choices = '';
    if (!interrupted || options.local) choices += quickChoice('place', 'local', draft.place, 'На этом компьютере', 'Встроенный агент прочитает файл с этого ПК.');
    if (!interrupted || !options.local) choices += quickChoice('place', 'remote', draft.place, 'На другом компьютере', 'Скачайте файл подключения для отдельного агента на ПК с DairyPlan.');
    return '<fieldset class="dp-quick-set"><legend>Где DairyPlan сохраняет отчёт?</legend>' +
      choices + '</fieldset>' +
      (interrupted ? '<p class="dp-quick-note">Продолжите подключение с прежним способом обмена. Windows попросит владельца подтвердить настройку.</p>' : '') +
      (options.groups.length ? '' : '<p class="dp-quick-note">В справочнике пока нет групп стада. Для подключения добавьте реальные группы ' +
        'в разделе «Хозяйство» и вернитесь в «Интеграции».</p><p><a href="#/settings/farm" data-quick-farm>Открыть группы стада</a></p>');
  }

  function quickReportHelp(local) {
    return '<details class="dp-period"><summary>Где взять Combined.tsv?</summary>' +
      '<p class="small">Возьмите готовую выгрузку отчёта Combined из DairyPlan. Если выгрузка ещё не настроена, попросите специалиста DairyPlan сохранить отчёт ' +
      'в режиме «Только данные», с разделителем табуляцией, в файл Combined.tsv.</p>' +
      (local ? '<p class="small">Для встроенного агента нужен файл UTF-8 с компактными датами (ГГГГММДД), временем до минут и десятичной запятой.</p>' : '') +
      '<p class="small">Мастер читает готовый файл. Проверку стада (Check) выполняют в DairyPlan вручную по правилам хозяйства.</p></details>';
  }

  function quickReport(draft, options) {
    if (draft.place === 'remote') {
      return '<p>На этом ПК будет создан файл подключения. Перенесите его на компьютер DairyPlan и откройте в мастере отдельного агента.</p>' +
        '<p class="dp-quick-note">Для обмена агенту понадобится настроенный администратором HTTPS-адрес приёмника. ' +
        'Укажите этот адрес в мастере агента на другом компьютере.</p>' + quickReportHelp();
    }
    var interrupted = options.setupInterrupted, archive = isQuickArchive(draft);
    return '<p>Укажите готовый файл на диске этого ПК. Встроенный агент прочитает его здесь.</p>' +
      (interrupted ? '<p class="dp-quick-note">Укажите прежний Combined.tsv. Привязанный путь увидит владелец при подтверждении в Windows.' +
        (archive ? ' Сохраните архивную дату ' + esc(T.ruDate(options.archiveDate)) + '.' : ' Сохраните режим обычной сверки.') +
        '</p>' : '') +
      (options.canPick ? '<button type="button" class="btn" data-quick-pick>Выбрать файл на компьютере</button>' : '') +
      field('file', 'Путь к Combined.tsv', 'text', draft.file, 'maxlength="240" placeholder="C:\\DairyPlan\\Combined.tsv" spellcheck="false" autocapitalize="off"') +
      (interrupted ? check('replaceInterrupted', 'Прежний файл недоступен. Подтвердить смену пути в Windows', false, draft.replaceInterrupted) +
        '<p class="small muted">Сервер разрешит смену пути, если журнал ещё пуст. Режим и дата архивной сверки сохранятся.</p>' : '') +
      quickReportHelp(true) +
      (interrupted ? (archive ? '<p class="small muted">Для архива нужен один завершённый отчёт размером до 1 МиБ.</p>' : '') :
      '<fieldset class="dp-quick-set"><legend>Что нужно сделать?</legend>' +
      quickChoice('purpose', 'shadow', draft.purpose, 'Обычная сверка',
        'Следит за файлом и читает новые поступления после подключения. Дойки видны в «Журнале доек» без подтверждённого итога.') +
      quickChoice('purpose', 'archive', draft.purpose, 'Сверить архивный день',
        'Для уже готового файла: один завершённый отчёт до 1 МиБ, итог в «Сверке архива».') + '</fieldset>');
  }

  function quickGroupRow(row, i, options) {
    return '<div class="dp-quick-line">' + field('groupNumber', 'Номер в DairyPlan', 'number', row.group, 'min="0" max="999999"') +
      '<label class="field"><span>Группа стада</span><select name="groupName" required>' + U.options(options.groups, row.name, 'Выберите группу') + '</select></label>' +
      '<button type="button" class="btn btn-sm" data-quick-remove-map="' + i + '" aria-label="Убрать совпадение ' + (i + 1) + '">Убрать</button></div>';
  }

  function quickTimeRow(row, i) {
    return '<div class="dp-quick-note"><div class="fields">' +
      field('start', 'Дойка ' + (i + 1) + ' · с', 'time', row.start) + field('end', 'До', 'time', row.end) + '</div>' +
      (i > 0 ? '<button type="button" class="btn btn-sm" data-quick-remove-time="' + i + '" aria-label="Убрать дойку ' + (i + 1) + '">Убрать</button>' : '') + '</div>';
  }

  function isQuickArchive(draft) { return draft.place === 'local' && draft.purpose === 'archive'; }

  function quickDate(draft) { return isQuickArchive(draft) ? draft.archiveDate : draft.date; }

  function quickCalendar(draft, options) {
    var archive = isQuickArchive(draft);
    var date = archive && draft.dates && draft.dates.length ?
      '<label class="field"><span>Дата начала доения в отчёте</span><select name="date" required>' + draft.dates.map(function (day) {
        return '<option value="' + esc(day) + '"' + (day === draft.archiveDate ? ' selected' : '') + '>' + esc(T.ruDate(day)) + '</option>';
      }).join('') + '</select></label>' : field('date', 'Сверять с даты', 'date', draft.date);
    var schedules = draft.place === 'local' ? draft.schedules || [] : [];
    var limited = draft.place === 'local' && draft.schedulesComplete === false;
    var previewNote = '';
    if (limited) {
      var format = new Intl.NumberFormat('ru-RU');
      previewNote = '<p class="dp-quick-note">' + (draft.previewBytes < draft.fileBytes ?
        'Просмотрено ' + format.format(draft.previewBytes) + ' из ' + format.format(draft.fileBytes) + ' байт (до 1 МиБ). ' :
        'В части прочитанных строк не удалось определить расписание. ') + 'Список номеров может быть неполным. ' +
        (schedules.length ? 'В прочитанных сводках найдены номера ' + esc(schedules.slice(0, 12).join(', ')) +
          (schedules.length > 12 ? ' и другие.' : '.') + ' ' : '') +
        'Введите номер из завершённой сводки. Сервер проверит его при подключении.</p>';
    }
    if (draft.place === 'local' && draft.skippedSessions) {
      previewNote += '<p class="dp-quick-note">Пропущено доек без времени начала или конца: ' + esc(draft.skippedSessions) + '.</p>';
    }
    var schedule = draft.place === 'remote' ? '<details class="dp-period"><summary>Расписание DairyPlan · предложено № ' + esc(draft.remoteSchedule) + '</summary>' +
      '<p class="small muted">Сверьте номер по сводке доек DairyPlan. Измените его, если в отчёте на другом компьютере указан другой номер.</p>' +
      '<label class="field"><span>Номер расписания в сводке доек</span><input type="text" name="remoteSchedule" inputmode="numeric" maxlength="5" value="' +
      esc(draft.remoteSchedule) + '"></label></details>' :
      limited ? field('schedule', 'Номер расписания в сводке доек', 'number', draft.schedule === null ? '' : draft.schedule, 'min="0" max="65535" step="1"') :
      schedules.length > 1 ? '<label class="field"><span>Расписание из отчёта DairyPlan</span><select name="schedule" required>' +
        U.options(schedules.map(String), draft.schedule === null ? '' : String(draft.schedule), 'Выберите расписание') + '</select></label>' : '';
    return previewNote + (limited ? schedule : '') +
      '<p class="muted">Проверьте предложенные дату и время по местному времени хозяйства.</p><div class="fields">' +
      date +
      field('offset', 'Смещение от UTC', 'text', draft.offset, 'maxlength="6" placeholder="+07:00"') + '</div>' +
      (archive ? '<p class="small muted">Для архива выберите календарную дату начала доения из сводки DairyPlan. Архив останется вне рабочих расчётов.</p>' : '') +
      field('dayStart', 'Граница хозяйственных суток', 'time', draft.dayStart) +
        '<p class="small muted">Дойки до этого часа относятся к предыдущим хозяйственным суткам. Укажите принятую в хозяйстве границу.</p>' +
        (limited ? '' : schedule) +
        '<fieldset class="dp-quick-set"><legend>Часы доек</legend><p class="small muted">В журнале окна будут подписаны номерами по порядку. ' +
        'Проверьте предложенные часы начала и конца по расписанию хозяйства.</p>' +
        draft.slots.map(quickTimeRow).join('') + (draft.slots.length < 24 ? '<div>' + button('Добавить дойку', 'data-quick-add-time') + '</div>' : '') + '</fieldset>' +
        '<fieldset class="dp-quick-set"><legend>Совпадения групп</legend>' + (options.groups.length ?
          '<p class="small muted">Сопоставьте номера из отчёта DairyPlan с названиями из справочника «Группы стада». Проверьте каждую пару по отчёту.</p>' +
          draft.mappings.map(function (row, i) { return quickGroupRow(row, i, options); }).join('') +
          (draft.mappings.length < Math.min(options.groups.length, 500) ? '<div>' + button('Добавить совпадение', 'data-quick-add-map') + '</div>' : '') :
          '<p class="dp-quick-note">Сначала добавьте реальные группы стада в разделе «Настройки → Хозяйство», затем вернитесь к подключению.</p>' +
          '<div><a class="btn" href="#/settings/farm" data-quick-farm>Открыть группы стада</a></div>') + '</fieldset>';
  }

  function quickReview(draft, stale) {
    var local = draft.place === 'local', archive = isQuickArchive(draft);
    return '<dl class="dp-quick-summary"><dt>Где находится DairyPlan</dt><dd>' +
      (local ? 'На этом компьютере' : 'На другом компьютере') + '</dd>' +
      (local ? '<dt>Локальный файл</dt><dd>' + esc(draft.file) + '</dd>' : '') +
      '<dt>' + (archive ? 'Архивный день' : 'Начало сверки') + '</dt><dd>' + esc(T.ruDate(quickDate(draft)) + ' · UTC' + draft.offset) + '</dd>' +
      '<dt>Расписание DairyPlan</dt><dd>№ ' + esc(local ? draft.schedule : draft.remoteSchedule) + '</dd>' +
      '<dt>Граница хозяйственных суток</dt><dd>' + esc(draft.dayStart) + '</dd><dt>Часы доек</dt><dd>' +
        draft.slots.map(function (row) { return esc(row.start + ' – ' + row.end); }).join(', ') + '</dd><dt>Совпадения групп</dt>' +
        draft.mappings.map(function (row) { return '<dd>№ ' + esc(row.group) + ' → ' + esc(row.name) + '</dd>'; }).join('') + '</dl>' +
      '<p class="dp-quick-note">' + (archive ? 'Это подключение для сверки одного архивного дня. Для обычной сверки потребуется новая настройка. ' +
        'Архив останется в «Сверке архива» вне расчётов молока и FE.' :
        'Подключение начнётся в режиме сверки. Рабочие начисления молока и FE останутся прежними.') + '</p>' +
      '<p class="small muted">' + (draft.replaceInterrupted ? 'В Windows откроется запрос на подтверждение смены пути и подключения.' :
        'В Windows откроется запрос на подтверждение подключения.') + '</p>' +
      (stale ? '' : check('confirmed', 'Проверены номера групп, дата, граница суток и расписание доек', true));
  }

  function quickMinutes(time) {
    return +time.slice(0, 2) * 60 + +time.slice(3);
  }

  function quickValidate(draft, options, step) {
    var local = draft.place === 'local';
    if (step === 1 && local && !/^(?:[a-z]:[\\/]|\/[^/])/i.test(draft.file)) {
      throw new Error('Укажите полный путь к файлу на этом компьютере или нажмите «Выбрать файл на компьютере».');
    }
    if (step === 1 && local && !/[\\/]Combined\.tsv$/i.test(draft.file)) {
      throw new Error('Выберите файл с именем Combined.tsv.');
    }
    if (step !== 2) return;
    if (local && (!Number.isInteger(draft.schedule) || draft.schedule < 0 || draft.schedule > 65535)) {
      throw new Error('Укажите номер расписания из завершённой сводки доек DairyPlan.');
    }
    if (!local && (!/^\d{1,5}$/.test(String(draft.remoteSchedule)) || +draft.remoteSchedule > 65535)) {
      throw new Error('Проверьте номер в разделе «Расписание DairyPlan». Укажите число из сводки доек.');
    }
    if (!/^[+-](?:0[0-9]|1[0-4]):[0-5][0-9]$/.test(draft.offset) || draft.offset === '-00:00' || draft.offset.slice(1) > '14:00') {
      throw new Error('Укажите смещение местного времени в виде +07:00, −03:00 или +00:00.');
    }
    var boundary = quickMinutes(draft.dayStart), windows = [];
    draft.slots.forEach(function (row) {
      var start = (quickMinutes(row.start) - boundary + 1440) % 1440;
      var end = (quickMinutes(row.end) - boundary + 1440) % 1440 || 1440;
      if (row.start === row.end || start >= end || windows.some(function (w) { return start < w[1] && end > w[0]; })) {
        throw new Error('Часы доек должны укладываться в хозяйственные сутки и не пересекаться.');
      }
      windows.push([start, end]);
    });
    if (!draft.mappings.length) throw new Error('Добавьте хотя бы одно совпадение для реальной группы стада.');
    var numbers = new Set(), names = new Set();
    draft.mappings.forEach(function (row) {
      if (options.groups.indexOf(row.name) < 0) throw new Error('Выберите группу из действующего справочника.');
      if (numbers.has(+row.group) || names.has(row.name.toLowerCase())) {
        throw new Error('У каждого номера DairyPlan должна быть своя группа стада. Проверьте повторы.');
      }
      numbers.add(+row.group);
      names.add(row.name.toLowerCase());
    });
  }

  function quickDraft(options) {
    var suggested = options.suggested || {};
    var mappings = options.groups.reduce(function (rows, name) {
      var match = /^(?:группа\s*|№\s*)?(\d{1,6})(?=\s|[.\-–]|$)/i.exec(name);
      if (match) rows.push({ group: match[1], name: name });
      return rows;
    }, []);
    var offset = -new Date().getTimezoneOffset();
    var zone = (offset < 0 ? '-' : '+') + String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0') + ':' + String(Math.abs(offset) % 60).padStart(2, '0');
    return { place: options.setupInterrupted && !options.local ? 'remote' : 'local', purpose: options.archiveDate ? 'archive' : 'shadow',
      file: '', date: suggested.date || U.todayIso(), archiveDate: options.archiveDate || '', schedule: null,
      remoteSchedule: suggested.schedule === undefined ? 1 : suggested.schedule,
      offset: suggested.offset || zone, dayStart: suggested.dayStart || '04:00',
      slots: suggested.slots || [{ start: '05:00', end: '07:00' }, { start: '17:00', end: '19:00' }],
      mappings: mappings.length ? mappings : (options.groups.length ? [{ group: '', name: options.groups.length === 1 ? options.groups[0] : '' }] : []) };
  }

  function quickSave(draft, form, step) {
    var data = new FormData(form);
    if (step === 0) draft.place = data.get('place');
    if (step === 1 && draft.place === 'local') {
      draft.file = data.get('file').trim();
      draft.purpose = data.get('purpose') || draft.purpose;
      draft.replaceInterrupted = data.has('replaceInterrupted');
    }
    if (step !== 2) return;
    if (isQuickArchive(draft)) draft.archiveDate = data.get('date');
    else draft.date = data.get('date');
    if (data.has('schedule')) draft.schedule = data.get('schedule') === '' ? null : Number(data.get('schedule'));
    if (data.has('remoteSchedule')) draft.remoteSchedule = data.get('remoteSchedule');
    draft.offset = data.get('offset').trim().replace(/^−/, '-');
    if (!data.has('dayStart')) return;
    draft.dayStart = data.get('dayStart');
    var ends = data.getAll('end'), names = data.getAll('groupName');
    draft.slots = data.getAll('start').map(function (start, i) { return { start: start, end: ends[i] }; });
    draft.mappings = data.getAll('groupNumber').map(function (group, i) { return { group: group, name: names[i] }; });
  }

  var quickPath = '/api/dairyplan/quick/';
  var quickHeaders = { 'X-DairyPlan-Quick': '1' };

  function quickRequest(action, body, timeout) {
    return S.api(quickPath + action, body || {}, timeout || 15000, quickHeaders);
  }

  function quickDownload(body) {
    var cancel = new AbortController();
    var timer = setTimeout(function () { cancel.abort(); }, 180000);
    return fetch(quickPath + 'connection', { method: 'POST', cache: 'no-store', redirect: 'error', signal: cancel.signal,
      headers: Object.assign({ 'Content-Type': 'application/json' }, quickHeaders), body: JSON.stringify(body) }).then(function (res) {
      if (!res.ok) return res.json().then(function (problem) { throw new Error(problem.error || 'Файл подключения недоступен.'); });
      if (!/^attachment\b/i.test(res.headers.get('Content-Disposition') || '')) throw new Error('Сервер не подготовил файл подключения.');
      return res.blob();
    }).then(function (blob) {
      var href = URL.createObjectURL(blob), link = document.createElement('a');
      link.href = href;
      link.download = 'DairyPlan.connection.json';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(function () { URL.revokeObjectURL(href); }, 15000);
    }).finally(function () { clearTimeout(timer); });
  }

  var quickInfo = null, quickInfoRequest = null, quickPoll = null, quickBox = null, quickResultRefresh = null;

  function hasQuickSetup(s) {
    var info = S.state.info || {};
    return s && !s.shadowOnly && info.pilotReceiver === false && info.dairyplanQuick === true &&
      root.location.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(root.location.hostname);
  }

  function quickInfoMatches(s) {
    return s && quickInfo && D.sameDatabase(quickInfo) && s.dbId === quickInfo.dbId && s.epoch === quickInfo.epoch;
  }

  function agentState(info) { return info.agentState || (info.running ? 'running' : 'stopped'); }

  function quickCanStart(info, s) {
    return info.local && info.status === 'ready' && agentState(info) === 'stopped' &&
      s && s.canManage && s.mode === 'shadow' && !s.paused && s.dbId === info.dbId && s.epoch === info.epoch;
  }

  function agentStatus(info, s) {
    var state = agentState(info), paused = s && s.paused, off = s && s.mode === 'off';
    var labels = {
      running: 'Встроенный агент работает. Доставку отчётов проверяйте в журнале доек.',
      starting: 'Встроенный агент запускается.',
      retrying: 'Встроенный агент ждёт возможности продолжить обмен.',
      stopped: 'Настройки сохранены. Встроенный агент остановлен.',
      blocked: 'Работа встроенного агента заблокирована.'
    };
    var text = paused ? 'Приём на паузе. Продолжите после сверки с архивом.' :
      off ? 'Приём выключен.' : labels[state] || 'Встроенный агент. Состояние уточняется.';
    var latest = s && s.config && s.config.version;
    return '<p>' + esc(text) + '</p>' +
      (info.agentMessage ? '<p class="small t-warn">' + esc(info.agentMessage) + '</p>' : '') +
      (info.loadedVersion != null && !paused && !off ? '<p class="small">Загружена версия календаря ' + esc(info.loadedVersion) +
        (latest && latest !== info.loadedVersion ? ' · сохранена версия ' + esc(latest) : '') + '.</p>' : '');
  }

  function quickSettings(s) {
    if (!hasQuickSetup(s)) return '';
    if (!quickInfoMatches(s)) return s.quickProfile ?
      '<p class="small muted">Состояние встроенного агента уточняется.</p>' : '';
    if (quickInfo.status === 'new' && !s.config) return quickEntry(quickInfo);
    if (quickInfo.status === 'blocked') {
      return '<div class="dp-quick-entry">' + agentStatus(quickInfo, s) + '</div>';
    }
    if (quickInfo.status !== 'ready') return '';
    if (!quickInfo.local) {
      return '<div class="dp-quick-entry"><p>Приёмник настроен. Подключите отдельный агент на компьютере DairyPlan через HTTPS.</p>' +
        button('Скачать файл подключения', 'data-dp-quick-ready="connection"') + '</div>';
    }
    var start = quickCanStart(quickInfo, s);
    var archive = quickInfo.archiveDate;
    return '<div class="dp-quick-entry">' + (archive ? '<p>Архивный день · ' + esc(T.ruDate(archive)) + '</p>' : '') +
      agentStatus(quickInfo, s) + '<div class="actions">' +
      (archive ? button('Открыть сверку архива', 'data-dp-quick-ready="archive"') : '') +
      (start ? button(quickInfo.agentMessage ? 'Перезапустить встроенный агент' : 'Запустить встроенный агент', 'data-dp-quick-ready="start"') : '') +
      (!archive && !s.paused && s.mode === 'shadow' && !start && agentState(quickInfo) !== 'blocked' ?
        button('Открыть журнал доек', 'data-dp-quick-ready="journal"') : '') + '</div></div>';
  }

  function quickBinding(info) { return { expectedDbId: info.dbId, expectedEpoch: info.epoch, confirm: true }; }

  function quickSync(info) {
    if (D.sameDatabase(info)) quickInfo = info;
    D.refresh();
    S.sync({ silent: true });
  }

  function quickFingerprint(info) {
    return info && JSON.stringify([info.dbId, info.epoch, info.status, info.local, info.archiveDate, info.setupInterrupted,
      info.running, info.agentState, info.agentMessage, info.loadedVersion]);
  }

  function pollQuick() {
    if (quickPoll !== null || quickInfoRequest || !quickBox || !quickBox.isConnected || !hasQuickSetup(D.current())) return;
    var previous = quickInfo;
    quickInfoRequest = quickRequest('info').then(function (info) {
      if (quickInfo === previous && info.ok && D.sameDatabase(info)) quickInfo = info;
    }).catch(function () {
      if (quickInfo === previous) quickInfo = null;
    }).finally(function () {
      quickInfoRequest = null;
      quickPoll = setTimeout(function () { quickPoll = null; pollQuick(); }, 5000);
      if (quickBox.isConnected && quickFingerprint(previous) !== quickFingerprint(quickInfo)) root.App.refreshDairyPlan();
    });
  }

  function bindQuick(box, s) {
    if (!hasQuickSetup(s)) return;
    quickBox = box;
    var entry = $('[data-dp-quick], [data-dp-quick-resume]', box);
    if (entry) entry.onclick = function () {
      if (entry.disabled) return;
      entry.disabled = true;
      quickRequest('info').then(function (reply) {
        if (!entry.isConnected || !D.sameDatabase(reply)) return;
        quickInfo = reply;
        if (reply.status === 'new') openQuick(reply);
        else renderSettings(box);
      }).catch(function (error) { S.toast(error.message); }).finally(function () { entry.disabled = false; });
    };
    $$('[data-dp-quick-ready]', box).forEach(function (b) {
      b.onclick = function () {
        var current = D.current(), snapshot = quickInfo;
        if (!quickInfoMatches(current)) return;
        if (b.dataset.dpQuickReady === 'archive') { showArchive(snapshot.archiveDate, snapshot); return; }
        if (b.dataset.dpQuickReady === 'journal') {
          var heading = $('.dp-journal h3', box);
          if (heading) heading.scrollIntoView({ block: 'start' });
          return;
        }
        if (b.dataset.dpQuickReady !== 'start' || quickCanStart(snapshot, current)) openQuick(snapshot);
      };
      if (b.dataset.dpQuickReady === 'start' && quickInfo) {
        var label = quickInfo.agentMessage ? 'Перезапустить встроенный агент' : 'Запустить встроенный агент';
        if (b.textContent !== label) b.textContent = label;
      }
    });
    if (quickResultRefresh) quickResultRefresh();
    pollQuick();
  }

  function quickSetupBody(draft, info) {
    var archive = isQuickArchive(draft);
    var data = Object.assign(quickBinding(info), { expectedRev: info.rev, author: S.state.user, config: {
      from: quickDate(draft), offset: draft.offset, dayStart: draft.dayStart, schedule: draft.place === 'local' ? draft.schedule : Number(draft.remoteSchedule),
      slots: draft.slots.map(function (row, i) { return { id: String(i + 1), start: row.start, end: row.end }; }),
      mappings: draft.mappings.map(function (row) { return { group: +row.group, name: row.name }; }),
    } });
    if (draft.place === 'local') data.combinedPath = draft.file;
    if (archive) data.archiveDate = draft.archiveDate;
    if (info.setupInterrupted && draft.place === 'local' && draft.replaceInterrupted) data.replaceInterrupted = true;
    return data;
  }

  // Пустая строка: кроме номера изменения базы ничего важного для мастера не сменилось.
  function quickChanged(base, fresh) {
    function groups(info) { return JSON.stringify([info.hasDirectory, info.groups.slice().sort()]); }
    if (fresh.dbId !== base.dbId || fresh.rev < base.rev) return 'Изменилась база.';
    if (fresh.epoch !== base.epoch) return 'Изменилась эпоха базы.';
    if (fresh.status !== base.status) return 'Состояние подключения DairyPlan изменилось.';
    if (fresh.setupInterrupted !== base.setupInterrupted || fresh.local !== base.local || fresh.archiveDate !== base.archiveDate) {
      return 'Изменилось незавершённое подключение DairyPlan.';
    }
    if (groups(fresh) !== groups(base)) return 'Изменился справочник групп стада.';
    return '';
  }

  function openQuick(base) {
    if (!base || !D.sameDatabase(base) || !/^(new|ready)$/.test(base.status) || $('dialog.dp-quick[open]')) return;
    var draft = quickDraft(base), step = 0, result = base.status === 'ready' ? base : null, busy = false, downloaded = false;
    // stale: сервер отклонил подключение, нужна сверка. stopped: введённое к новому контексту не применяется.
    var stale = false, stopped = false;
    var author = S.state.user, section = root.location.hash;
    var el = dialog('Подключение DairyPlan', '<div data-quick-body></div>');
    el.classList.add('dp-quick');
    var body = $('[data-quick-body]', el);
    var headings = ['Компьютер DairyPlan', 'Отчёт DairyPlan', 'Сутки, дойки и группы', 'Проверьте подключение'];

    function stillHere() { return el.open && author === S.state.user && section === root.location.hash && D.sameDatabase(base); }
    function setBusy(message) {
      busy = Boolean(message);
      $$('button, input, select', el).forEach(function (node) { node.disabled = busy; });
      var status = $('[data-quick-status]', body);
      status.textContent = message || '';
      status.hidden = !message;
    }
    function fail(message) {
      var error = $('[data-quick-error]', body);
      error.textContent = message;
      error.hidden = false;
      error.focus();
    }

    function stop(reason) {
      stopped = true;
      setBusy('');
      $$('button[type="submit"], [data-quick-recheck], [data-quick-back], [data-quick-pick], [data-quick-add-map], ' +
        '[data-quick-add-time], [data-quick-remove-map], [data-quick-remove-time]', body).forEach(function (node) { node.remove(); });
      fail(reason + ' Подключение прекращено, введённое повторно не отправится. Оно остаётся на экране только для справки: ' +
        'закройте окно и откройте подключение заново.');
    }

    // База или оператор могли смениться, пока мастер открыт: объясняем это вместо молчащих кнопок.
    function lost() {
      if (stillHere()) return false;
      if (el.open) {
        setBusy('');
        if (!result && !stopped) stop('Изменились база, эпоха или оператор.');
      }
      return true;
    }

    function request(work, message, accept, refused) {
      if (busy || lost()) return;
      $('[data-quick-error]', body).hidden = true;
      setBusy(message);
      Promise.resolve().then(work).then(function (reply) {
        if (lost()) return;
        setBusy('');
        accept(reply);
      }).catch(function (error) {
        if (lost()) return;
        setBusy('');
        var explained = refused && refused(error);
        fail(explained || error.message || 'Действие не выполнено. Повторите попытку.');
      });
    }

    function showJournal(date, archive) {
      el.close();
      if (date) journalDate = date;
      groupFilter = '';
      var settings = $('#dp-settings');
      if (settings && D.current()) renderSettings(settings);
      if (archive) { showArchive(date, result); return; }
      var journal = settings && $('.dp-journal h3', settings);
      if (journal) journal.scrollIntoView({ block: 'start' });
      else S.toast('Отчёт появится в журнале доек после поступления данных.');
    }

    function resultBody() {
      var archive = Boolean(result.archiveDate);
      if (!result.local) {
        return '<p>Приёмник готов. Скачайте файл и перенесите его на компьютер DairyPlan. В мастере <b>DairyPlanSetup.exe</b> выберите ' +
          '«Подключение → Открыть файл подключения…», укажите выданный администратором HTTPS-адрес и папку готовых отчётов.</p>' +
          '<p class="dp-quick-note">Передавайте файл только ответственному за компьютер DairyPlan. Windows попросит подтвердить скачивание.</p>' +
          (downloaded ? '<p role="status">Файл передан браузеру. Проверьте папку загрузок.</p>' : '') +
          '<p class="small muted">Когда агент начнёт обмен, данные появятся в «Журнале доек» на этой странице.</p>';
      }
      return '<div data-quick-agent></div>' +
        (archive ? '<p>Отчёт за ' + esc(T.ruDate(result.archiveDate)) + ' появится в «Сверке архива» после чтения файла. Архив вне рабочих начислений.</p>' :
          '<p>Приём и доставку отчётов проверяйте в «Журнале доек».</p>') +
        '<p class="small muted">Проверку стада (Check) по-прежнему выполняют в DairyPlan.</p>';
    }

    function refreshResult() {
      if (!result || !result.local || busy || !stillHere()) return;
      var current = D.current();
      var status = quickInfoMatches(result) ? quickInfo : null;
      var summary = $('[data-quick-agent]', body);
      var html = status ? agentStatus(status, current && current.config ? current : null) :
        '<p>Состояние встроенного агента уточняется.</p>';
      if (summary.innerHTML !== html) summary.innerHTML = html;
      var primary = $('button[type="submit"]', body);
      var canStart = status && quickCanStart(status, current);
      primary.hidden = !canStart && (!status || (agentState(status) === 'blocked' && !result.archiveDate));
      var label = canStart ? (status.agentMessage ? 'Перезапустить встроенный агент' : 'Запустить встроенный агент') :
        result.archiveDate ? 'Открыть сверку архива' : 'Открыть журнал доек';
      if (primary.textContent !== label) primary.textContent = label;
    }

    function paint() {
      var title = result ? 'Настройки сохранены' : headings[step];
      var recheck = !result && stale && step === 3;
      var content = result ? resultBody() : step === 3 ? quickReview(draft, stale) : [quickPlace, quickReport, quickCalendar][step](draft, base);
      var primary = result ? (result.local ? 'Открыть журнал доек' : 'Скачать файл подключения') : step === 3 ? 'Подключить DairyPlan' : 'Далее';
      body.innerHTML = (result ? '' : '<p class="small muted dp-quick-step">Шаг ' + (step + 1) + ' из 4</p>') +
        '<h3 tabindex="-1">' + title + '</h3><form autocomplete="off">' + content +
        '<p data-quick-status role="status" class="small muted" hidden></p>' +
        '<p data-quick-error role="alert" tabindex="-1" class="t-bad small" hidden></p>' +
        '<div class="dp-quick-nav">' + (!result && step > 0 ? button('Назад', 'data-quick-back') : '') +
        (!result && !base.groups.length ? '' : recheck ? '<button type="button" class="btn btn-primary" data-quick-recheck>Сверить настройки заново</button>' :
          '<button class="btn btn-primary" type="submit">' + primary + '</button>') + '</div></form>';
      $('h3', body).focus({ preventScroll: true });
      el.scrollTop = 0;
      var form = $('form', body);
      form.onsubmit = submit;
      form.onclick = click;
      refreshResult();
    }

    function click(event) {
      var button = event.target.closest('button, [data-quick-farm]');
      if (!button) return;
      if (busy) { event.preventDefault(); return; }
      if (button.hasAttribute('data-quick-farm')) { el.close(); return; }
      if (button.type !== 'button') return;
      quickSave(draft, this, step);
      if (button.hasAttribute('data-quick-back')) { step--; paint(); return; }
      if (button.hasAttribute('data-quick-recheck')) {
        // Только чтение. Подключение оператор подтверждает и отправляет сам.
        request(function () { return quickRequest('info'); }, 'Сверяем настройки…', function (fresh) {
          var changed = quickChanged(base, fresh);
          if (changed) { stop(changed); return; }
          base = fresh;
          stale = false;
          paint();
          var status = $('[data-quick-status]', body);
          status.textContent = 'Сверено: база, эпоха, подключение и группы стада прежние. Проверьте введённое, ' +
            'отметьте подтверждение и нажмите «Подключить DairyPlan».';
          status.hidden = false;
        });
        return;
      }
      if (button.hasAttribute('data-quick-pick')) {
        request(function () { return quickRequest('pick', {}, 180000); }, 'Выберите файл в окне Windows…', function (reply) {
          if (reply.combinedPath) this.elements.file.value = reply.combinedPath;
          this.elements.file.focus();
        }.bind(this));
        return;
      }
      if (button.hasAttribute('data-quick-add-map') && draft.mappings.length < Math.min(base.groups.length, 500)) draft.mappings.push({ group: '', name: '' });
      if (button.hasAttribute('data-quick-add-time') && draft.slots.length < 24) draft.slots.push({ start: '', end: '' });
      if (button.hasAttribute('data-quick-remove-map')) draft.mappings.splice(+button.dataset.quickRemoveMap, 1);
      if (button.hasAttribute('data-quick-remove-time')) draft.slots.splice(+button.dataset.quickRemoveTime, 1);
      paint();
    }

    function submit(event) {
      event.preventDefault();
      if (busy || stopped || lost()) return;
      if (result) {
        if (!result.local) {
          request(function () { return quickDownload(quickBinding(result)); }, 'Подтвердите скачивание в окне Windows…', function () { downloaded = true; paint(); });
        } else if (quickInfoMatches(result)) {
          if (quickCanStart(quickInfo, D.current())) {
            request(function () { return quickRequest('start', quickBinding(result), 120000); }, 'Подтвердите запуск встроенного агента в окне Windows…', function (reply) {
              if (reply.status !== 'ready' || !D.sameDatabase(reply)) throw new Error('Сервер не подтвердил запуск. Обновите страницу.');
              result = reply; quickSync(reply); paint();
            });
          } else if (agentState(quickInfo) !== 'blocked' || result.archiveDate) {
            showJournal(result.archiveDate || draft.date, Boolean(result.archiveDate));
          }
        }
        return;
      }
      quickSave(draft, this, step);
      try { quickValidate(draft, base, step); }
      catch (error) { fail(error.message); return; }
      if (step === 1 && draft.place === 'local') {
        var archive = isQuickArchive(draft);
        var preview = { combinedPath: draft.file, archive: archive };
        if (archive && base.setupInterrupted) preview.archiveDate = base.archiveDate;
        request(function () { return quickRequest('preview', preview, 180000); },
          'Проверяем отчёт. Если Windows попросит подтвердить просмотр, ответьте в её окне…', function (reply) {
          if (archive && !reply.dates.length) { fail('В отчёте нет дат начала доения для архивной сверки. Проверьте выгрузку.'); return; }
          if (!Array.isArray(reply.schedules) || (!reply.schedules.length && reply.schedulesComplete !== false)) {
            fail('В файле не найден номер расписания из завершённой сводки доек. Проверьте, что Combined.tsv содержит готовые сводки DairyPlan.');
            return;
          }
          draft.dates = archive && base.setupInterrupted ? [base.archiveDate] : reply.dates;
          if (archive && draft.dates.indexOf(draft.archiveDate) < 0) draft.archiveDate = draft.dates[0];
          draft.schedules = reply.schedules;
          draft.schedulesComplete = reply.schedulesComplete;
          draft.skippedSessions = reply.skippedSessions;
          draft.previewBytes = reply.previewBytes;
          draft.fileBytes = reply.fileBytes;
          if (reply.schedules.indexOf(draft.schedule) < 0) draft.schedule = reply.schedules.length === 1 ? reply.schedules[0] : null;
          step++; paint();
        });
      } else if (step < 3) { step++; paint(); }
      else {
        if (stale || !this.elements.confirmed.checked) return;
        request(function () { return quickRequest('setup', quickSetupBody(draft, base), 180000); }, 'Подтвердите подключение в окне Windows…', function (reply) {
          if (reply.status !== 'ready' || !D.sameDatabase(reply)) throw new Error('Сервер не подтвердил подключение. Обновите страницу.');
          result = reply; quickSync(reply); paint();
        }, function (error) {
          // Прочие отказы (отмена в Windows, отчёт, путь) не меняют порядок повтора.
          if (error.status !== 409 || !(error.code === 'database_changed' || error.code === 'already_configured' ||
              (error.code === 'conflict' && /^Настройки изменились/.test(error.message)))) return '';
          stale = true;
          paint();
          return 'Пока был открыт мастер, изменились настройки или данные базы: подключение не выполнено. ' +
            'Введённое осталось здесь. Нажмите «Сверить настройки заново».';
        });
      }
    }

    el.addEventListener('cancel', function (event) { if (busy) event.preventDefault(); });
    function routeChanged() { if (!stillHere()) el.close(); }
    quickResultRefresh = refreshResult;
    root.addEventListener('hashchange', routeChanged);
    el.addEventListener('close', function () {
      root.removeEventListener('hashchange', routeChanged);
      if (quickResultRefresh === refreshResult) quickResultRefresh = null;
    });
    paint();
  }

  function archiveButton(date) {
    return button('Сверка архива', actions({ action: 'archive', date: date, key: '' }));
  }

  function archiveMass(raw, unit, kg) {
    return esc(String(raw).replace('.', ',')) + (unit === 'g' ? ' г (' + esc(mass(kg)) + ' кг)' : ' кг');
  }

  function archiveInterval(start, end, endClock) {
    // Время хозяйства уже содержит смещение. Не переводим его в часовой пояс браузера.
    var interval = sourceTime(start) + ' – ' + sourceTime(end, start && start.slice(0, 10));
    return esc(interval + (endClock ? ' (в отчёте ' + endClock + ')' : ''));
  }

  // Ждать есть смысл только пока обмен идёт; после незавершённого обмена его нужно запустить снова.
  // Паузу снимает только сверка с архивом (операция reconcile), само ничего не возобновится.
  // Порядок причин тот же, что в окне переноса надоя (srv/dairyplan_milk.py).
  function archiveDeliveryAdvice(issues) {
    var has = function (code) { return issues.indexOf(code) >= 0; };
    if (has('paused')) {
      return 'Приём DairyPlan на паузе. Ждать не нужно: сам он не возобновится. ' +
        'Закройте это окно и на ПК приёмника откройте «Настройки → Интеграции → DairyPlan». ' +
        'Выполните подготовку из подсказки под кнопкой «Запустить обмен», затем нажмите «Сверить с архивом» ' +
        'и подтвердите сверку со вторым сотрудником. После сверки приём включится в режиме «Сверка». ' +
        'Затем откройте сверку архива снова и сверьте итог с исходным отчётом.';
    }
    if (has('delivery_in_progress')) {
      return 'Дождитесь окончания обмена с DairyPlan, откройте сверку архива снова и сверьте итог с исходным отчётом.';
    }
    if (has('delivery_incomplete')) {
      return 'Запустите обмен ещё раз. Если все данные уже дошли, повторный обмен снимет это предупреждение. ' +
        'Затем откройте сверку архива снова и сверьте итог с исходным отчётом.';
    }
    if (has('sequence_gap')) {
      return 'В номерах событий есть пропуск: часть событий ещё не подтверждена. Сверьте итог с исходным отчётом.';
    }
    return 'Дождитесь завершения доставки и сверьте с исходным отчётом.';
  }

  function archiveDeliveryNotice(h, s) {
    var issues = Array.isArray(h.deliveryIssues) ? h.deliveryIssues.slice() : [];
    var high = T.isNum(h.highSeq) ? h.highSeq : (s && T.isNum(s.highSeq) ? s.highSeq : 0);
    var contig = T.isNum(h.contiguousSeq) ? h.contiguousSeq : (s && T.isNum(s.contiguousSeq) ? s.contiguousSeq : 0);
    if (high > contig && issues.indexOf('sequence_gap') < 0) issues.unshift('sequence_gap');
    if (!h.deliveryIncomplete && !issues.length) return '';
    var parts = issues.map(function (code) {
      if (code === 'sequence_gap' && high > contig) return 'подтверждено подряд по № ' + contig + ' из ' + high;
      return reason(code);
    }).filter(Boolean);
    // На паузе дело не в доставке: заголовок называет паузу и не обещает, что всё дойдёт само.
    var title = issues.indexOf('paused') >= 0 ? 'Пауза приёма DairyPlan продлится до сверки с архивом.' :
      'Доставка архива не завершена.';
    return '<p class="t-warn" data-dp-archive-delivery><b>' + title + '</b> Итог предварительный — построен по уже поступившим строкам' +
      (parts.length ? ' (' + esc(parts.join('; ')) + ')' : '') + '. ' + archiveDeliveryAdvice(issues) + '</p>';
  }

  function archiveSessions(h) {
    if (!h.sessions.length) return '<p class="muted">Сводки MSes за выбранную дату не поступили.</p>';
    var hasIntervalConflict = h.sessions.some(function (row) { return (row.issues || []).indexOf('conflicting_interval') >= 0; });
    var paused = Array.isArray(h.deliveryIssues) && h.deliveryIssues.indexOf('paused') >= 0;
    var deliverySuffix = paused ? ' (предварительно — приём на паузе)' :
      (h.deliveryIncomplete ? ' (предварительно — доставка не завершена)' : '');
    var total = h.totalKg == null ? (hasIntervalConflict ?
      'Итог MSes недоступен: обнаружены повторные или пересекающиеся сводки за один интервал с разным Check. Сверьте обе строки с исходным отчётом.' :
      'Итог MSes недоступен из-за конфликтующих версий закрытия.') :
      'Итог MSes по дате начала сеанса · ' + T.ruDate(h.date) + ' · ' + mass(h.totalKg) + ' кг' +
      deliverySuffix;
    return '<p><b>' + esc(total) + '</b></p>' + h.sessions.map(function (row) {
      var disputed = row.status === 'disputed';
      return '<article class="dp-period"><h4>Расписание № ' + esc(row.schedule) + ' · сеанс № ' + esc(row.session) +
        ' <span class="tag ' + (disputed ? 'warn">Спорный сеанс' : '">Архивная сводка') + '</span></h4>' +
        '<dl class="dp-state"><div><dt>Время доения</dt><dd>' + archiveInterval(row.start, row.end, row.endClock) +
        '</dd></div><div><dt>Закрытие Check</dt><dd>' + farmTimestamp(row.checked) +
        '</dd></div><div><dt>Масса зала</dt><dd>' + archiveMass(row.total, row.unit, row.kg) +
        '</dd></div><div><dt>Измерения</dt><dd>' + esc(row.numMkTotal == null ? '—' : row.numMkTotal) +
        '</dd></div>' + (row.numReattach == null ? '' : '<div><dt>Повторные подключения</dt><dd>' + esc(row.numReattach) + '</dd></div>') + '</dl>' +
        (disputed ? '<p class="small t-warn">' + esc(row.issues.map(reason).join(' · ')) + '</p>' : '') +
        (row.conflictsWith || []).map(function (other) {
          return '<p class="small t-warn" data-dp-archive-other>Вторая сторона спора — сводка за ' + esc(T.ruDate(other.date)) +
            ': доение ' + archiveInterval(other.start, other.end, other.endClock) + ' · Check ' + farmTimestamp(other.checked) +
            ' · ' + esc(mass(other.kg)) + ' кг. В итог выбранной даты она не входит.</p>';
        }).join('') + '</article>';
    }).join('');
  }

  function archiveGroupRows(rows) {
    return '<ul>' + rows.map(function (row) {
      return '<li>Группа № ' + esc(row.group) + ' · ' + archiveMass(row.mass, row.unit, row.kg) + ' · ' +
        'GroupLastDate · ' + esc(T.ruDate(row.date)) + ' · ' + archiveInterval(row.first, row.last) + ' · измерений ' + esc(row.count) +
        (row.reason ? ' · ' + esc(reason(row.reason)) : '') + '</li>';
    }).join('') + '</ul>';
  }

  function archiveGroups(groups, latest) {
    if (!groups) return '<h3>Группы</h3><p class="muted">Для сеансов MSes с началом в выбранную дату нет однозначных совпадений по времени. Ночные группы могут отображаться у сеанса за предыдущую дату.</p>';
    return '<h3>' + (latest ? 'Последние доступные группы' : 'Сопоставление групп') + ' · ' + esc(T.ruDate(groups.date)) + '</h3>' +
      '<p class="small muted">Окна показаны по дате начала сеанса MSes. У каждой группы указана исходная дата GroupLastDate. Совпадение времени не подтверждает связь с закрытием Check.</p>' +
      groups.windows.map(function (w) {
        var total = w.totalKg == null ? '' : ' · ' + esc(mass(w.totalKg)) + ' кг по группам';
        var official = esc(mass(w.sessionKg)) + ' кг' + (w.sessionCount == null ? '' : ' · измерений ' + esc(w.sessionCount));
        return '<div class="dp-period"><h4>Окно ' + archiveInterval(w.start, w.end, w.endClock) + total + '</h4>' +
          '<p class="small">MSes ' + official + ' · Check ' + farmTimestamp(w.checked) + '</p>' +
          '<p class="small t-warn">' + esc(reason(w.observation)) + '</p>' + archiveGroupRows(w.rows) + '</div>';
      }).join('') + (groups.unmatched.length ? '<h4>Группы без однозначного временного окна</h4>' +
        archiveGroupRows(groups.unmatched) : '');
  }

  function showArchive(date, s) {
    var el = dialog('Сверка архива · ' + T.ruDate(date), '<div class="dp-history"><p role="status">Загружаем архив…</p></div>');
    el.dpHistoryBase = s;
    var body = $('.dp-history', el);
    D.history(date).then(function (h) {
      if (el.dpHistoryBase !== s) return;
      if (h.dbId !== s.dbId || h.epoch !== s.epoch) throw new Error('База изменилась. Откройте сверку снова.');
      var delivery = archiveDeliveryNotice(h, s);
      body.innerHTML = '<p class="t-warn"><b>Вне рабочего учёта.</b> Архивные данные не участвуют в расчётах молока и FE.</p>' +
        (delivery || '<p class="small muted">Сводка построена по уже доставленным строкам архива.</p>') +
        '<h3>Исходные сводки зала MSes</h3>' + archiveSessions(h) + archiveGroups(h.groups, false) +
        (h.latestGroups ? archiveGroups(h.latestGroups, true) : '');
    }).catch(function (e) { if (el.dpHistoryBase === s) body.textContent = e.message; });
  }

  function showHistory(date, slot, s) {
    var el = dialog('История · ' + T.ruDate(date) + ' · ' + slot, '<div class="dp-history" role="status">Загрузка…</div>');
    el.dpHistoryBase = s;
    var body = $('.dp-history', el);
    D.history(date, slot).then(function (h) {
      if (el.dpHistoryBase !== s) return;
      if (!h.ok || h.dbId !== s.dbId || h.epoch !== s.epoch || h.rev < s.rev) throw new Error('Журнал изменился. Откройте историю снова.');
      var events = h.events || [];
      body.innerHTML = '<h3>Выгрузки и сигналы</h3>' +
        (events.some(function (e) { return e.payload && e.payload.reason === unverifiedMses; }) ?
          '<p class="small">' + esc(unverifiedMsesHelp) + '</p>' : '') + events.map(function (e) {
        var p = e.payload || {};
        var gap = e.type === 'gap';
        var info = gap ? reasons.gap : (p.checked ? p.checked.replace('T', ' ') : (p.reason || p.evidence || ''));
        var shown = gap ? Object.assign({}, e, { payload: Object.assign({}, p, { reason: reasons.gap }) }) : e;
        return '<details class="dp-period"><summary>№ ' + esc(e.seq) + ' · ' + esc(eventNames[e.type] || e.type) + (info ? ' · ' + esc(info) : '') + '</summary>' +
          (p.rows ? '<ul>' + p.rows.map(function (r) { return '<li>Группа № ' + esc(r.group) + ' · ' + esc(r.mass) + (r.unit === 'g' ? ' г' : ' кг') + ' · ' + esc(r.count) + ' измерений</li>'; }).join('') + '</ul>' : '') +
          '<pre>' + esc(JSON.stringify(shown, null, 2)) + '</pre></details>';
      }).join('') + (!(h.events || []).length ? '<p class="muted">Событий нет.</p>' : '') + '<h3>Решения</h3>' +
        ((h.decisions || []).length ? (h.decisions || []).map(function (r) {
          return '<div class="dp-note"><b>' + esc(operations[r.action] || r.action || 'Решение') + '</b> ' + esc(receivedTime(r.at)) +
            '<p>' + esc([r.author, r.confirmedBy, r.reason].filter(Boolean).join(' · ')) + '</p><details><summary>Запись журнала</summary><pre>' + esc(JSON.stringify(r, null, 2)) + '</pre></details></div>';
        }).join('') : '<p class="muted">Решений нет.</p>') +
        ((h.history || []).some(function (r) { return r.kind !== 'resolve'; }) ? '<details class="dp-period"><summary>Состояния журнала и сверки</summary><pre>' +
          esc(JSON.stringify(h.history.filter(function (r) { return r.kind !== 'resolve'; }), null, 2)) + '</pre></details>' : '');
    }).catch(function (e) { if (el.dpHistoryBase === s) body.textContent = e.message; });
  }

  function checkHistory() {
    $$('dialog.dp-dialog[open]').forEach(function (el) {
      if (el.dpOwnerBase && !D.sameDatabase(el.dpOwnerBase)) {
        el.dpCancelOwner();
        el.close();
        S.toast('База изменилась. Откройте действие DairyPlan снова.');
        return;
      }
      if (!el.dpHistoryBase || D.sameDatabase(el.dpHistoryBase)) return;
      el.dpHistoryBase = null;
      var body = $('.dp-history', el);
      if (body.contains(document.activeElement)) $('[data-dp-close]', el).focus({ preventScroll: true });
      body.textContent = 'База изменилась. Откройте историю снова.';
    });
  }

  function formDialog(title, op, s, html, read, wire, defaultReason) {
    var owner = s.quickProfile;
    var el = dialog(title, '<form autocomplete="off">' + html + '<div class="fields fields-2 dp-audit">' +
      field('author', 'Автор', 'text', S.state.user || '', 'maxlength="200"') +
      (owner ? '' : field('secret', 'Секрет оператора для этого действия', 'password', '', 'autocomplete="off"')) +
      '</div><label class="field"><span>Обоснование</span><textarea name="reason" required maxlength="500">' +
      esc(owner && defaultReason || '') + '</textarea></label>' +
      (owner ? '<p class="small muted">Продолжите в окне Windows на компьютере с базой.</p>' : check('confirm', 'Подтверждаю действие', true)) +
      '<p class="small muted" data-dp-confirming role="status" hidden>Ожидаем подтверждения в Windows…</p>' +
      '<p class="t-bad small" data-dp-error role="alert" hidden></p><button type="submit" class="btn btn-primary">' +
      (owner ? 'Подтвердить в Windows' : 'Подтвердить') + '</button></form>');
    var form = $('form', el), feedback = $('[data-dp-error]', form), submit = $('[type="submit"]', form);
    var confirming = $('[data-dp-confirming]', form), controller, timer;
    if (wire) wire(form);
    function fail(msg) { feedback.textContent = msg; feedback.hidden = false; }
    function cancel() { if (controller) controller.abort(); }
    function leave() { cancel(); el.close(); }
    if (owner) {
      el.dpOwnerBase = s;
      el.dpCancelOwner = cancel;
      $('[data-dp-close]', el).onclick = leave;
      el.addEventListener('cancel', cancel);
      root.addEventListener('pagehide', cancel);
      root.addEventListener('hashchange', leave);
      el.addEventListener('close', function () {
        cancel();
        root.removeEventListener('pagehide', cancel);
        root.removeEventListener('hashchange', leave);
      });
    }
    form.onsubmit = function (e) {
      e.preventDefault();
      if (submit.disabled || !el.open) return;
      var data = new FormData(form), fields, audit = { author: data.get('author').trim(), reason: data.get('reason').trim() };
      var secret = form.elements.secret;
      try {
        if (!audit.author || !audit.reason || (!owner && !data.has('confirm'))) throw new Error('Укажите автора и обоснование и подтвердите действие.');
        fields = read(data, form);
      } catch (err) { if (secret) secret.value = ''; fail(err.message); return; }
      feedback.hidden = true;
      submit.disabled = true;
      if (owner) {
        controller = new AbortController();
        timer = setTimeout(cancel, 120000);
        confirming.hidden = false;
      }
      var request = D.admin(op, s, fields, audit, secret && secret.value, controller && controller.signal);
      if (secret) secret.value = '';
      request.then(function () {
        el.close();
        S.toast('Действие DairyPlan выполнено');
        D.refresh();
        S.sync({ silent: true });
      }, function (err) {
        submit.disabled = false;
        if (el.open) fail(err.name === 'AbortError' ? 'Ожидание прервано. Проверьте состояние DairyPlan и повторите действие.' : err.message);
        if (err.status === 409 || owner && !err.status) D.refresh();
      }).finally(function () {
        clearTimeout(timer);
        controller = null;
        confirming.hidden = true;
      });
    };
  }

  function confirmedBy() { return field('confirmedBy', 'Подтвердил другой сотрудник', 'text', '', 'maxlength="200"'); }
  function who(data) {
    var name = (data.get('confirmedBy') || '').trim();
    if (!name) throw new Error('Укажите, кто подтвердил действие.');
    return name;
  }

  function mode(op, s) {
    var extra = op === 'live' ? '<p>Рабочий режим включает учёт проверенных надоев в ведомости и сравнении групп.</p>' +
      check('sourceVerified', 'Источник, расписание и охват проверены', true) + confirmedBy() : '';
    if (op === 'reconcile') {
      var local = localRecovery(s);
      extra = (local ? '<p>Сохраните исходный журнал и копию базы. Сверьте привязку и события со вторым сотрудником. ' +
        'После подтверждения в Windows сервер проверит исходный журнал, календарь и квитанции. При смене эпохи согласованный журнал будет перепривязан. ' +
        'Если проверка выявит расхождение, требуется согласованная копия базы с исходным календарём и журналом.</p>' :
        '<p>Сверьте привязку, номера и события с архивом агента. После сверки включится режим сверки.</p>') +
        field('highSeq', 'Проверенный номер журнала на приёмнике', 'number', s.highSeq, 'min="0" step="1"' + (local ? ' readonly' : '')) +
        (local ? '' : '<label class="field"><span>SHA-256 из архива агента при полном совпадении (необязательно)</span><input name="archiveHash" pattern="[0-9a-f]{64}" maxlength="64"></label>') +
        confirmedBy();
    }
    var title = op === 'reconcile' ? 'Сверка с архивом' : 'Режим «' + modes[op] + '»';
    if (s.quickProfile && op === 'off') title = 'Выключить приём DairyPlan';
    if (s.quickProfile && op === 'shadow') title = 'Перейти к сверке DairyPlan';
    formDialog(title, op === 'reconcile' ? op : 'mode', s, extra, function (data) {
      if (op === 'reconcile') {
        var fields = { highSeq: Number(data.get('highSeq')), confirmedBy: who(data) };
        if (data.get('archiveHash')) fields.archiveHash = data.get('archiveHash');
        return fields;
      }
      if (op === 'live') return { mode: op, sourceVerified: data.has('sourceVerified'), confirmedBy: who(data) };
      return { mode: op };
    }, null, op === 'off' ? 'Выключение приёма по решению оператора' : op === 'shadow' ? 'Возврат к сверке по решению оператора' : '');
  }

  function resolve(d, slot, s) {
    var valid = (slot.candidates || []).filter(function (c) { return c.valid; });
    var options = (slot.candidates || []).map(function (c) {
      return '<li>Версия ' + esc(c.version) + ' · сводка № ' + esc(c.msesSeq) + ' · ' +
        (c.valid ? mass(c.kg) + ' кг по группе «' + esc(d.group) + '»' : esc(reason(c.reason) || 'Версия непригодна')) + '</li>';
    }).join('');
    var html = '<p>Решение применяется ко всей дойке и всем её группам.</p>' +
      (slot.reason === unverifiedMses ? '<p class="small">' + esc(unverifiedMsesHelp) + '</p>' : '') +
      (options ? '<ul class="small">' + options + '</ul>' : '') +
      '<label class="field"><span>Решение</span><select name="decision" required><option value="">Выберите решение</option>' + valid.map(function (c) {
        return '<option value="' + esc(c.version) + '">Принять версию ' + esc(c.version) + '</option>';
      }).join('') + '<option value="missing">Зафиксировать пропуск</option><option value="cancel">Подтвердить отмену дойки</option></select></label>' + confirmedBy();
    formDialog('Разбор · ' + T.ruDate(d.date) + ' · ' + slot.slot, 'resolve', s, html, function (data) {
      var action = data.get('decision'), out = { date: d.date, slot: slot.slot, action: action, confirmedBy: who(data) };
      if (action !== 'missing' && action !== 'cancel') { out.action = 'accept'; out.version = Number(action); }
      return out;
    });
  }

  function matchesIntake(d, rec) {
    return d.groupBound !== false && S.state.outbox.indexOf('settings') < 0 && S.state.outbox.indexOf(rec.id) < 0 &&
      (d.intakeId === undefined || (d.intakeId === rec.id && d.intakeRev === rec.rev));
  }

  function heads(d, s, remove) {
    var recs = S.list('intake').filter(function (r) { return r.data.date === d.date && r.data.group === d.group; });
    var rec = recs.length === 1 ? recs[0] : null;
    if (!rec || !matchesIntake(d, rec) || s.rev !== S.state.rev) return;
    var label = remove ? 'Снять подтверждение поголовья' : 'Подтвердить поголовье';
    var html = '<p>' + esc(d.group + ' · ' + T.ruDate(d.date)) + ' · <b>' + esc(rec.data.heads) + ' гол.</b> по кормовой ведомости.</p>' +
      (remove ? '' : '<p class="small muted" data-dp-heads-policy>Подтверждение привязано к этой активной строке ведомости и не переносится на другие записи. При изменении поголовья, раздачи, остатков, рациона или других значимых полей (либо при промежуточной правке) подтверждение снимается и потребует повторной проверки; ручной надой не меняется. Подтверждение допускается сохранять только при чистом переименовании группы или доказанно чистой правке поля «Комментарий» той же строки; само подтверждение не включает автоматическое начисление без полной проверки.</p>' +
        check('sameCoverage', 'Проверены раздача, остатки и поголовье. Молоко и корм относятся к одним животным и одним хозяйственным суткам', true));
    formDialog(label, 'heads', s, html, function (data) {
      if (S.getRec(rec.id) !== rec || S.state.rev !== s.rev || !matchesIntake(d, rec)) throw new Error('Ведомость изменилась. Проверьте поголовье заново.');
      return { date: d.date, groupId: d.groupId, heads: remove ? null : rec.data.heads, sameCoverage: remove ? false : data.has('sameCoverage') };
    });
  }

  function bindActions(box) {
    $$('[data-dp-action]', box).forEach(function (b) {
      b.onclick = function () {
        var s = D.current(), op = b.dataset.dpAction, date = b.dataset.dpDate, key = b.dataset.dpKey;
        if (!s) return;
        if (op === 'archive') { showArchive(date, s); return; }
        if (op === 'history') { showHistory(date, key, s); return; }
        if (!s.canManage) return;
        if (op === 'config') { editConfig(s); return; }
        if (['off', 'shadow', 'live', 'reconcile'].indexOf(op) >= 0) {
          if (op !== 'reconcile' || needsArchiveReview(s)) mode(op, s);
          return;
        }
        var d = D.rangeDays().filter(function (x) { return x.date === date && x.groupId === (b.dataset.dpGid || key); })[0];
        if (!d) return;
        if (op !== 'resolve') { heads(d, s, op === 'unheads'); return; }
        var slot = d.sessions.filter(function (x) { return x.slot === key; })[0];
        if (slot) resolve(d, slot, s);
      };
    });
  }

  function editConfig(s) {
    var c = s.config || {}, configHistory = s.configs || [], names = S.settings().groups;
    var ids = Object.create(null), named = Object.create(null);
    configHistory.forEach(function (cfg) { cfg.mappings.forEach(function (m) {
      var name = s.groupNames ? s.groupNames[m.groupId] : m.name;
      if (name) { ids[m.groupId] = name; named[name] = m.groupId; }
    }); });
    var fixed = c.version ? 'readonly' : '', ident = 'pattern="[A-Za-z0-9_.\\-]{1,80}" maxlength="80" ';
    var next = c.from ? [shift(c.from, 1), shift(farmDate(c), 1)].sort()[1] : farmDate(null);
    var modeNote = !c.version ?
      '<p class="small muted" data-dp-config-mode-note>После первичной регистрации источника включится режим «Сверка».</p>' :
      s.mode === 'off' ?
        '<p class="small muted" data-dp-config-mode-note>Приём сейчас выключен. Сохранение нового периода оставит режим «Выключен» до явного включения сверки.</p>' :
        s.mode === 'live' ?
          '<p class="small t-warn" data-dp-config-mode-note>После сохранения нового периода приём перейдёт из рабочего режима в режим «Сверка» до проверки нового периода.</p>' :
          '<p class="small muted" data-dp-config-mode-note>После сохранения нового периода сохранится режим «Сверка».</p>';
    if (c.version && !localRecovery(s)) {
      modeNote += '<p class="small muted" data-dp-config-agent-note>Агент на другом компьютере не получает новый период сам. ' +
        'После сохранения выдайте свежий файл подключения и обновите профиль агента до начала периода.</p>';
    }
    var html = modeNote + '<div class="fields fields-2">' +
      field('sourceId', 'Источник', 'text', c.sourceId, ident + fixed) + field('sourceEpoch', 'Поколение источника', 'text', c.sourceEpoch, ident + fixed) +
      field('streamId', 'Поток', 'text', c.streamId, ident + fixed) + field('scope', 'Область учёта', 'text', c.scope, ident + fixed) +
      field('from', 'Действует с', 'date', next, c.from ? 'min="' + next + '"' : '') +
      field('offset', 'Смещение от UTC', 'text', c.offset || '+07:00', 'maxlength="6" ' + fixed) +
      field('dayStart', 'Начало хозяйственных суток', 'time', c.dayStart || '04:00', fixed) +
      field('schedule', 'Номер расписания DairyPlan', 'number', c.schedule, 'min="0" max="65535"') +
      field('staleSeconds', 'Сигнал устаревает через, с', 'number', c.staleSeconds || 300, 'min="10" max="86400"') +
      field('graceMinutes', 'Ожидание после конца плана, мин', 'number', c.graceMinutes === undefined ? 30 : c.graceMinutes, 'min="0" max="1440"') +
      field('toleranceG', 'Допуск по массе, г', 'number', c.toleranceG || 0, 'min="0" max="1000000"') + '</div>' +
      check('allowZero', 'Разрешить подтверждённую нулевую массу', false) +
      '<h3>Плановые дойки</h3><div data-dp-slots></div>' + button('Добавить дойку', 'data-dp-add-slot') +
      '<h3>Привязки к кормовым группам</h3><p class="small muted">У каждой группы постоянный код. При переименовании в справочнике он сохраняется автоматически.</p>' +
      '<div data-dp-maps></div>' + button('Добавить привязку', 'data-dp-add-map');
    formDialog('Период настроек DairyPlan', 'config', s, html, function (data, form) {
      var out = { version: (c.version || 0) + 1, slots: [], mappings: [] };
      ['sourceId', 'sourceEpoch', 'streamId', 'scope', 'from', 'offset', 'dayStart'].forEach(function (k) { out[k] = data.get(k).trim(); });
      ['schedule', 'staleSeconds', 'graceMinutes', 'toleranceG'].forEach(function (k) { out[k] = Number(data.get(k)); });
      out.allowZero = data.has('allowZero');
      if (!/^[+-](?:0[0-9]|1[0-4]):[0-5][0-9]$/.test(out.offset)) throw new Error('Укажите смещение от UTC, например +07:00.');
      var minutes = function (time) { var p = time.split(':'); return +p[0] * 60 + +p[1]; };
      var boundary = minutes(out.dayStart), windows = [], slots = Object.create(null);
      $$('[data-dp-slot]', form).forEach(function (row) {
        var id = $('[name="slot"]', row).value.trim(), start = $('[name="start"]', row).value, end = $('[name="end"]', row).value;
        var a = (minutes(start) - boundary + 1440) % 1440, b = (minutes(end) - boundary + 1440) % 1440;
        if (!b) b = 1440;
        if (slots[id] || start === end || a >= b || windows.some(function (w) { return a < w[1] && b > w[0]; })) throw new Error('Коды доек должны быть уникальны, а интервалы — в пределах суток и без пересечений.');
        slots[id] = true;
        windows.push([a, b]);
        out.slots.push({ id: id, start: start, end: end });
      });
      var nums = Object.create(null), groups = Object.create(null), keys = Object.create(null);
      var local = S.settings().groups;
      $$('[data-dp-map]', form).forEach(function (row) {
        var group = Number($('[name="group"]', row).value), name = $('[name="localGroup"]', row).value;
        var gid = named[name] || $('[name="oldGroup"]', row).value || 'g-' + U.uid();
        if (local.indexOf(name) < 0 || nums[group] || groups[name.toLowerCase()] || keys[gid.toLowerCase()]) throw new Error('Номера, локальные группы и их коды должны сопоставляться один к одному.');
        nums[group] = groups[name.toLowerCase()] = keys[gid.toLowerCase()] = true;
        out.mappings.push({ group: group, name: name, groupId: gid });
      });
      if (!out.slots.length || !out.mappings.length) throw new Error('Нужна хотя бы одна дойка и одна привязка.');
      if (S.state.outbox.indexOf('settings') >= 0) throw new Error('Дождитесь синхронизации справочника кормовых групп.');
      return { config: out };
    }, function (form) {
      form.elements.allowZero.checked = c.allowZero === true;
      function line(box, marker, fields) {
        var row = document.createElement('div');
        row.className = 'dp-edit-row';
        row.setAttribute(marker, '');
        row.innerHTML = fields + button('Удалить', 'data-dp-remove');
        box.appendChild(row);
        $('[data-dp-remove]', row).onclick = function () { row.remove(); };
        return row;
      }
      function slot(o) {
        if ($$('[data-dp-slot]', form).length >= 24) return;
        line($('[data-dp-slots]', form), 'data-dp-slot', field('slot', 'Код дойки', 'text', o.id, ident) +
          field('start', 'Начало', 'time', o.start) + field('end', 'Конец', 'time', o.end));
      }
      function mapping(o) {
        var row = line($('[data-dp-maps]', form), 'data-dp-map', field('group', 'Номер DairyPlan', 'number', o.group, 'min="0" max="999999"') +
          '<label class="field"><span>Кормовая группа</span><select name="localGroup" required><option value="">Выберите группу</option>' + names.map(function (n) {
            return '<option' + (n === (s.groupNames ? ids[o.groupId] : o.name) ? ' selected' : '') + '>' + esc(n) + '</option>';
          }).join('') + '</select></label><label class="field"><span>Постоянный код</span><select name="oldGroup"></select></label>');
        var select = $('[name="localGroup"]', row), old = $('[name="oldGroup"]', row);
        function choices() {
          var n = select.value;
          old.disabled = Boolean(named[n]);
          old.innerHTML = named[n] ? '<option>' + esc(named[n]) + '</option>' : '<option value="">Создать новый</option>' +
            Object.keys(ids).filter(function (k) { return names.indexOf(ids[k]) < 0; }).map(function (k) {
              return '<option value="' + esc(k) + '"' + (k === o.groupId ? ' selected' : '') + '>' + esc(ids[k] + ' · ' + k) + '</option>';
            }).join('');
        }
        select.onchange = choices;
        choices();
      }
      (c.slots || [{}]).forEach(slot);
      (c.mappings || [{}]).forEach(mapping);
      $('[data-dp-add-slot]', form).onclick = function () { slot({}); };
      $('[data-dp-add-map]', form).onclick = function () { mapping({}); };
    });
  }

  V.dairyplan = { settings: renderSettings, sheet: renderSheet, source: sourceLabel, milk: milkHtml, reason: reason,
    paintAround: paintAround, holdLayout: holdLayout, cancelPress: cancelPress, checkHistory: checkHistory, loadMilk: loadMilk };
  // Ответ с одним новым lastSeen экран не перерисовывает (см. seenless в dairyplan.js): меняем одно это поле.
  if (D && D.onSignal) D.onSignal(function (s) {
    var el = $('[data-dp-last-seen]');
    if (el && el.textContent !== receivedTime(s.lastSeen)) el.textContent = receivedTime(s.lastSeen);
  });
  V._.onReset(function () { if (!/^#\/(settings|intake)\b/.test(root.location.hash)) { journalDate = ''; groupFilter = ''; } });
})(window);
