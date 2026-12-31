'use strict';

// Требуются установленный Chrome, доступный playwright-core и BB_THREAD_STORAGE.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { chromium } = require('playwright-core');

const python = String.raw`
import json
import subprocess
import sys
from datetime import timedelta
from dairyplan_agent.tests.test_agent import ROOT, frame
from dairyplan_agent.tests.test_windows_input import WindowsCommandFixture

test = WindowsCommandFixture()

def stop(agent):
    if agent.poll() is None:
        agent.terminate()
    agent.wait(timeout=10)

try:
    test.setUp()
    test.cfg["pollSeconds"] = 60
    test.persist()
    test.append(frame())
    initial = test.cli("sync")
    if initial.returncode != 0:
        raise AssertionError(initial.stderr.decode("utf-8"))
    test.file.rename(test.file.with_suffix(".original"))
    test.file.write_bytes(frame())
    print(json.dumps({"port": test.server.server_port, "now": test.clock.return_value.isoformat()}), flush=True)
    for line in sys.stdin:
        command = line.strip()
        if command == "start":
            console = test.root / "agent-console.log"
            stream = test.stack.enter_context(console.open("wb"))
            agent = subprocess.Popen([*test.command, "run"], cwd=ROOT, stdin=subprocess.DEVNULL,
                                     stdout=stream, stderr=stream)
            test.stack.callback(stop, agent)
        elif command == "advance":
            test.clock.return_value += timedelta(seconds=16)
        elif command == "agent-status":
            print(json.dumps({"exit": agent.poll(), "console": console.read_text(encoding="utf-8")}), flush=True)
            continue
        else:
            raise ValueError(command)
        print(json.dumps({"command": command}), flush=True)
finally:
    test.doCleanups()
`;

async function deadline(promise, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Таймаут: ' + label)), 12000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function verify(browser, output, name, route, viewport) {
  const proc = spawn(process.env.DP_PYTHON || 'python', ['-B', '-X', 'utf8', '-c', python], {
    cwd: path.join(__dirname, '..', '..'),
    env: { ...process.env, TEMP: output, TMP: output, TMPDIR: output, TMR_QUIET: '1' },
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  });
  const closed = once(proc, 'close');
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  async function reply() {
    const line = await deadline(lines.next(), 'ответ проверочного приёмника');
    assert.equal(line.done, false, 'Приёмник завершился до ответа');
    return JSON.parse(line.value);
  }
  async function command(value) {
    proc.stdin.write(value + '\n');
    assert.equal((await reply()).command, value);
  }

  let context;
  try {
    const { port, now } = await reply();
    assert.ok(Number.isInteger(port) && port > 0);
    const base = 'http://127.0.0.1:' + port;
    const state = async () => {
      const res = await fetch(base + '/api/dairyplan/state', { signal: AbortSignal.timeout(5000) });
      assert.equal(res.status, 200);
      return res.json();
    };
    context = await browser.newContext({
      viewport, locale: 'ru-RU', timezoneId: 'Asia/Krasnoyarsk', serviceWorkers: 'block',
    });
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== base || (url.pathname.startsWith('/api/') &&
          !/^\/api\/(?:info$|sync$|push$|dairyplan\/|kepler\/config$)/.test(url.pathname))) return route.abort();
      return route.continue();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.clock.setFixedTime(new Date(now));
    await page.goto(base + '/' + route);
    await page.locator('#who-new').fill('Синтетический оператор');
    await page.getByRole('button', { name: 'Войти', exact: true }).click();
    await page.waitForFunction(hash => location.hash === hash, route);
    const button = page.getByRole('button', { name: 'Запустить обмен', exact: true });
    const runState = page.locator('[data-dp-run-state]');
    const reviewHint = page.locator('[data-dp-run-hint]');
    const runPath = base + '/api/dairyplan/run';
    async function request() {
      const response = page.waitForResponse(res => res.url() === runPath && res.request().method() === 'POST');
      await button.click();
      const result = await response;
      assert.equal(result.status(), 200);
      const queued = await result.json();
      assert.equal(queued.status, 'queued');
      assert.equal(queued.manualRun.reasonCode, null);
      return queued.runId;
    }

    const broken = await request();
    await command('start');
    try {
      await runState.filter({ hasText: /Нарушена непрерывность источника DairyPlan/ }).waitFor();
    } catch (error) {
      const { manualRun, reviewReason } = await state();
      proc.stdin.write('agent-status\n');
      console.error(name, { manualRun, reviewReason, screen: await runState.allTextContents(), errors, agent: await reply() });
      await page.screenshot({ path: path.join(output, name + '-failure.png') });
      throw error;
    }
    const warning = await runState.innerText();
    for (const phrase of ['Требуется сверка', 'inspect --archive', 'Настройки → Интеграции → DairyPlan',
      'Не удаляйте', 'после независимой проверки', 'новых 1, доставлено 1']) assert.ok(warning.includes(phrase));
    assert.doesNotMatch(warning, /Combined\.tsv|https?:\/\/|synthetic-agent|Синтетический оператор/);
    let snapshot = await state();
    assert.deepEqual([snapshot.manualRun.runId, snapshot.manualRun.status, snapshot.manualRun.reasonCode, snapshot.reviewReason],
      [broken, 'error', 'source_history_gap', 'gap']);
    await page.screenshot({ path: path.join(output, name + '-gap.png') });

    await command('advance');
    const successful = await request();
    assert.notEqual(successful, broken);
    await runState.filter({ hasText: 'Новых записей нет' }).waitFor();
    assert.doesNotMatch(await runState.innerText(), /разрыв|сверка|Ошибка/iu);
    assert.match(await reviewHint.innerText(), /Состояние источника.*Требуется сверка/su);
    snapshot = await state();
    assert.deepEqual([snapshot.manualRun.runId, snapshot.manualRun.result, snapshot.manualRun.reasonCode, snapshot.reviewReason],
      [successful, 'no_data', null, 'gap']);
    assert.deepEqual(errors, []);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: path.join(output, name + '-next-run.png') });
    console.log(name, viewport, { broken, successful });
  } finally {
    try {
      if (context) await context.close();
    } finally {
      proc.stdin.end();
      assert.deepEqual(await deadline(closed, 'остановка приёмника'), [0, null]);
    }
  }
}

async function main() {
  assert.ok(process.env.BB_THREAD_STORAGE, 'Укажите BB_THREAD_STORAGE');
  const output = await fs.mkdtemp(path.join(process.env.BB_THREAD_STORAGE, 'dairyplan-gap-browser-'));
  const browser = await chromium.launch({
    ...(process.env.DP_CHROME ? { executablePath: process.env.DP_CHROME } : { channel: 'chrome' }),
    env: { ...process.env, TEMP: output, TMP: output, TMPDIR: output },
    headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
  try {
    console.log('Chromium', browser.version(), output);
    await verify(browser, output, 'integrations', '#/settings/integrations', { width: 1366, height: 768 });
    await verify(browser, output, 'sheet', '#/intake/sheet', { width: 360, height: 800 });
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
