'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { chromium } = require('playwright-core');

// DP_STATIC can point to static files extracted from the packaged executable.
const staticDir = process.env.DP_STATIC || path.join(__dirname, '..', 'static');
const chrome = process.env.DP_CHROME || (process.platform === 'win32' ?
  path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe') : 'google-chrome');

function fixture() {
  const date = new Date().toISOString().slice(0, 10);
  const base = { ok: true, dbId: 'fixture', epoch: '1', rev: 1 };
  const info = { ...base, status: 'new', groups: ['Группа 1'], suggested: { date, offset: '+00:00' } };
  const configured = { ...base, mode: 'shadow', quickProfile: true, canManage: true,
    config: { offset: '+00:00', dayStart: '00:00' } };
  let snapshot = configured;
  const empty = () => {};
  window.Views = { _: { onReset: empty } };
  window.Store = {
    state: { user: 'Стенд', info: { pilotReceiver: false, dairyplanQuick: true } },
    list: () => [], sync: empty,
    api: async url => {
      if (url.endsWith('/info')) return info;
      if (url.endsWith('/preview')) return { schedules: [1], dates: [date] };
      if (url.endsWith('/setup')) return { ...info, status: 'ready', local: true, running: true };
      throw new Error(`Unexpected fixture request: ${url}`);
    },
  };
  window.DairyPlan = {
    current: () => snapshot, error: empty, use: empty, refresh: empty,
    sameDatabase: value => value.dbId === base.dbId && value.epoch === base.epoch,
    rangeDays: () => [{ date, group: 'Группа 1', groupId: '1', sessions: [{ slot: '1', status: 'disputed' }] }],
    contactState: () => 'recent', manualRun: empty, awaitingRun: () => false, runError: () => '', canRun: () => false, runPending: () => false,
    history: async () => ({ ...base, sessions: [] }),
  };
  window.renderFixture = wizard => {
    snapshot = wizard ? { ...base, mode: 'off' } : configured;
    window.Views.dairyplan.settings(document.querySelector('#dp-settings'));
  };
}

test('DairyPlan: Chromium exposes each dialog name from its own visible heading', async () => {
  const root = process.env.BB_THREAD_STORAGE;
  assert.ok(root, 'Set BB_THREAD_STORAGE to a disposable test directory');
  const profile = await fs.mkdtemp(path.join(root, 'dp-dialog-names-'));
  try {
    const browser = await chromium.launchPersistentContext(profile, {
      executablePath: chrome, headless: true, chromiumSandbox: process.env.DP_CHROME_NO_SANDBOX !== '1',
      args: ['--disable-background-networking', '--disable-component-update', '--disable-sync',
        '--proxy-server=http://127.0.0.1:1', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    });
    try {
      const page = browser.pages()[0];
      page.setDefaultTimeout(5000);
      const origin = 'http://127.0.0.1';
      // Serve only the fixture document through the browser route; no real server or user data is needed.
      await browser.route('**/*', route => route.request().url() === origin + '/' ? route.fulfill({
        contentType: 'text/html; charset=utf-8', body: '<!doctype html><html lang="ru"><meta charset="utf-8">' +
          '<span id="dp-dialog-title-1"></span><main id="dp-settings"></main></html>',
      }) : route.abort());
      await page.goto(origin + '/#/settings/integrations');
      await page.evaluate(fixture);
      for (const file of ['core.js', 'ui.js', 'views-dairyplan.js']) {
        await page.addScriptTag({ path: path.join(staticDir, file) });
      }
      const cdp = await browser.newCDPSession(page);
      await cdp.send('Accessibility.enable');
      const dialogs = page.locator('dialog.dp-dialog[open]');
      const top = dialogs.last();
      const action = kind => page.locator(`[data-dp-action="${kind}"]`).first();
      async function checkName(prefix, count = 1) {
        await top.waitFor();
        assert.equal(await dialogs.count(), count);
        const labels = await dialogs.evaluateAll(nodes => nodes.map(dialog => {
          const heading = dialog.querySelector('.dp-dialog-head h2');
          const id = dialog.getAttribute('aria-labelledby');
          return { id, title: heading.textContent.trim(), visible: heading.getClientRects().length > 0,
            linked: !!id && document.getElementById(id) === heading };
        }));
        assert.ok(labels.every(({ title, visible, linked }) => title && visible && linked), 'Each dialog must reference its own visible h2');
        const ids = await page.locator('[id]').evaluateAll(nodes => nodes.map(node => node.id));
        assert.equal(new Set(ids).size, ids.length, 'IDs must be unique throughout the document');
        const { id, title } = labels.at(-1);
        assert.ok(title.startsWith(prefix), title);
        const { root: dom } = await cdp.send('DOM.getDocument');
        const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: dom.nodeId, selector: `dialog[aria-labelledby="${id}"]` });
        const { nodes } = await cdp.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
        assert.equal(nodes[0].ignored, false);
        assert.equal(nodes[0].role.value, 'dialog');
        assert.equal(nodes[0].name.value, title);
        return id;
      }
      const close = () => top.getByRole('button', { name: 'Закрыть', exact: true }).click();
      await page.evaluate(() => window.renderFixture(false));
      await action('off').click();
      const first = await checkName('Выключить приём DairyPlan');
      await close();
      await action('off').click();
      assert.notEqual(await checkName('Выключить приём DairyPlan'), first);
      await close();
      await action('history').click();
      const history = await checkName('История · ');
      // Trigger a second window while the first is modal and the underlying controls are inert.
      await action('resolve').evaluate(button => button.click());
      await checkName('Разбор · ', 2);
      await close();
      assert.equal(await checkName('История · '), history);
      await close();
      await action('archive').click();
      await checkName('Сверка архива · ');
      await close();

      await page.evaluate(() => window.renderFixture(true));
      await page.locator('[data-dp-quick]').click();
      const wizardName = 'Подключение DairyPlan';
      const wizardId = await checkName(wizardName);
      const submit = () => top.locator('button[type=submit]').click();
      async function step(title) {
        await top.getByRole('heading', { name: title, exact: true }).waitFor();
        assert.equal(await checkName(wizardName), wizardId);
      }
      await step('Компьютер DairyPlan');
      await submit();
      await step('Отчёт DairyPlan');
      await top.locator('[name=file]').fill('C:/Стенд/Combined.tsv');
      await submit();
      await step('Сутки, дойки и группы');
      await submit();
      await step('Проверьте подключение');
      await top.getByRole('button', { name: 'Назад' }).click();
      await step('Сутки, дойки и группы');
      await submit();
      await step('Проверьте подключение');
      await top.locator('[name=confirmed]').check();
      await submit();
      await step('Настройки сохранены');
      await close();
      await dialogs.waitFor({ state: 'detached' });
    } finally {
      await browser.close();
    }
  } finally {
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
