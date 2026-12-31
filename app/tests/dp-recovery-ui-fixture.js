/* Сценарии браузерной проверки. Все ответы синтетические, без сервера приложения. */
(() => {
  const day = '2030-01-17';
  const identity = { ok: true, dbId: 'demo-db', epoch: '2', rev: 7 };
  const config = {
    sourceId: 'demo', sourceEpoch: '1', streamId: 'demo', scope: 'hall', version: 2,
    from: day, offset: '+07:00', dayStart: '04:00', schedule: 42, staleSeconds: 300,
    slots: [{ id: '1', start: '05:00', end: '07:00' }], mappings: [{ group: 1, name: '1 Дойные', groupId: 'demo-group' }],
  };
  const groups = ['1 Дойные'];
  const ready = { ...identity, status: 'ready', local: true, groups, canPick: true, archiveDate: null };
  const snapshot = {
    ...identity, quickProfile: true, mode: 'shadow', canManage: true, paused: false, lastSeen: '2030-01-17T00:00:00Z',
    observedThrough: null, needsReview: true, historyUnavailable: true, reason: 'stale',
    reviewReason: 'stale', highSeq: 3, contiguousSeq: 3, config, configs: [config], days: [],
    ttlSeconds: 60, manualRun: null,
  };
  const previous = {
    runId: 'previous', status: 'done', result: 'no_data', requestedAt: '2030-01-17T07:00:00+07:00',
    finishedAt: '2030-01-17T07:00:02+07:00', retryAt: '2030-01-17T07:00:17+07:00', newEvents: 0, delivered: 0,
  };
  const fixture = window.fixture = {
    day, ready, snapshot, previous, calls: [], info: { ...ready, running: true, agentState: 'running', loadedVersion: 1 },
    state: { ...snapshot, manualRun: previous }, seconds: 10,
    newSetup(archiveDate = null, setupInterrupted = true) {
      this.info = { ...ready, status: 'new', setupInterrupted, archiveDate,
        suggested: { date: day, offset: '+07:00' }, agentState: 'stopped', running: false };
      this.state = { ...identity, mode: 'off', canManage: false, days: [], ttlSeconds: 60, manualRun: null };
      return DairyPlan.refresh();
    },
  };
  const api = async (url, body, timeout, headers, onResponse) => {
    fixture.calls.push({ url, body });
    const endpoint = url.split('?')[0];
    if (endpoint === '/api/dairyplan/days') {
      if (onResponse) onResponse(new Headers({ Date: fixture.dateHeader || 'Thu, 17 Jan 2030 00:00:03 GMT' }));
      return structuredClone(fixture.state);
    }
    if (endpoint === '/api/dairyplan/quick/info') return structuredClone(fixture.info);
    if (endpoint === '/api/dairyplan/quick/start') {
      return fixture.info = { ...ready, running: true, agentState: 'starting', loadedVersion: null };
    }
    if (endpoint === '/api/dairyplan/quick/preview') {
      if (body.archive && fixture.archiveInvalid) throw new Error('Для архивной сверки выберите Combined.tsv с одним завершённым отчётом размером до 1 МиБ.');
      return body.archive ? { ok: true, dates: [day], schedules: [42], fileBytes: 216, previewBytes: 216, schedulesComplete: true } :
        { ok: true, dates: [], schedules: [1], fileBytes: 2050012, previewBytes: 1048576, schedulesComplete: false };
    }
    if (endpoint === '/api/dairyplan/quick/setup') {
      fixture.state = { ...snapshot, needsReview: false, reason: null, reviewReason: null };
      return fixture.info = { ...ready, archiveDate: body.archiveDate || null, running: true, agentState: 'running', loadedVersion: 2 };
    }
    if (endpoint === '/api/dairyplan/run') {
      if (onResponse) onResponse(new Headers({ Date: 'Thu, 17 Jan 2030 00:00:' + (fixture.seconds + 2) + ' GMT' }));
      if (fixture.seconds === 15) {
        const manualRun = { runId: 'new-run', status: 'queued' };
        fixture.state.manualRun = manualRun;
        return { ...identity, manualRun, runId: manualRun.runId, status: manualRun.status };
      }
      return { ...identity, manualRun: previous, runId: previous.runId, status: previous.status };
    }
    throw new Error('Непредусмотренный запрос проверочного стенда');
  };
  window.Store = {
    state: { ...identity, user: 'Оператор', info: { ...identity, pilotReceiver: false, dairyplanQuick: true } },
    api, list: () => [], settings: () => ({ groups }), sync: () => Promise.resolve(), toast: () => {},
    invalidateDairyPlan: () => {},
  };
  window.fetch = async (url, options) => {
    if (url !== '/api/dairyplan/quick/key') throw new Error('Внешние запросы отключены');
    const body = JSON.parse(options.body);
    fixture.calls.push({ url, body });
    fixture.state = { ...snapshot, manualRun: previous, needsReview: false, reason: null, reviewReason: null };
    fixture.info = { ...ready, running: true, agentState: 'running', loadedVersion: 2 };
    return new Response(JSON.stringify(identity), { status: 200 });
  };
  window.Views = { _: { onReset: () => {} } };
  window.App = {
    refreshDairyPlan() {
      if (Views.dairyplan.holdLayout()) { fixture.deferred = true; return; }
      fixture.deferred = false;
      const settings = document.getElementById('dp-settings');
      if (settings) Views.dairyplan.settings(settings);
      else Views.dairyplan.sheet(document.getElementById('dp-sheet'), day);
    },
    flushDeferredRender() { if (fixture.deferred) this.refreshDairyPlan(); },
  };
  // Часы браузера показывают другой день, таймер заявки отсчитывает интервал с сервера.
  Date.now = () => Date.parse('2030-01-17T13:00:00Z');
  window.addEventListener('DOMContentLoaded', () => {
    fixture.show = screen => {
      location.hash = screen === 'settings' ? '/settings/integrations' : '/intake';
      document.querySelector('main').innerHTML = '<section class="card dp-card" id="dp-' + screen + '"></section>';
      App.refreshDairyPlan();
    };
    fixture.show('settings');
    DairyPlan.start(() => App.refreshDairyPlan(), () => Boolean(document.querySelector('[data-dp-run]')));
  });
})();
