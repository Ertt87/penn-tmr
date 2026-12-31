'use strict';

/*
 * Молоко из DairyPlan: скрытый браузер, настоящие обработчики интерфейса, HTTP и SQLite. Только синтетика.
 * node app/tests/dp-milk-transfer-2315.cjs
 * Нужен playwright-core (NODE_PATH) и установленный Chrome, либо DP_CHROME=путь к браузеру.
 * Временные файлы — в BB_THREAD_STORAGE, соединения только с 127.0.0.1.
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');

const base = process.env.BB_THREAD_STORAGE || os.tmpdir();
const scratch = fs.mkdtempSync(path.join(base, 'dp-milk-'));
process.env.TEMP = process.env.TMP = process.env.TMPDIR = scratch;
const { chromium } = require('playwright-core');
const shots = process.env.DP_MILK_SHOTS || '';
const DAY = '2030-01-17', NEXT = '2030-01-18';

const python = String.raw`
import json, os, socket, sys, threading
sys.path.insert(0, os.getcwd())

import test_dp_milk_transfer_2315 as milk
from srv import db, state
from srv.http_api import Handler, Server

def deny_connect(*args, **kwargs):
    raise OSError('Исходящие соединения в проверке запрещены')

class World(milk.Base):
    def runTest(self):
        pass

def intake(rid, group, **extra):
    data = dict(date=milk.DAY, group=group, heads=5, fed=250, dm=45, ref=0, headsSource='manual', headsManual=True)
    data.update(extra)
    return dict(id=rid, kind='intake', data=data)

def read_records():
    result = {}
    with db.db_tx(write=False) as con:
        for name, rid in (('feed', 'feed'), ('second', 'second')):
            found = con.execute('SELECT data FROM rec WHERE id=?', (rid,)).fetchone()
            result[name] = json.loads(found[0]) if found else None
    return result

# Данные из настоящего файла: быстрый профиль TMR, его локальный агент и синтетический Combined.tsv.
class FileWorld(milk.RealAgent):
    def runTest(self):
        pass

mode = sys.argv[1]
if mode != 'events':
    world = FileWorld()
    world.setUp()
    db.push([intake('feed', 'Дойные'), intake('second', 'Вторая', heads=4, fed=200)])
    # Настройка подтверждается для текущей ревизии базы, а записи ведомости её подняли.
    world.body['expectedRev'] = milk.dp.status()['rev']
    if mode == 'file-archive':
        world.deliver(2, combinedPath=world.report([(1, '150,00', '06:10', '06:30')], '150,00'), archiveDate=milk.DAY)
    else:
        world.deliver(3, combinedPath=world.report(world.ROWS, '150,00'))
else:
    world = World()
    world.setUp()
    world.setup_plan()
    db.push([dict(id='settings', kind='settings', data=dict(groups=['Дойные', 'Вторая'])),
             intake('feed', 'Дойные'), intake('second', 'Вторая', heads=4, fed=200),
             # Старая запись: Kepler оценил раздачу, а пометки об оценке в ведомости ещё нет.
             dict(id='kp_' + milk.DAY, kind='kepler_day', data=dict(date=milk.DAY, groups=[dict(g='Дойные', kn='Дойные')],
                  batches=[dict(t1='06:00', loadKg=250, unlKg=250, grps=[
                      dict(g='Дойные', kn='Дойные', effKg=250, planKg=250, est=True, t='06:30')])]))])
    world.add(milk.mses())
    world.add(milk.group(1, '150'))
    # Следующие сутки: есть только общий итог, строк групп нет.
    world.add(milk.mses(total='120', date=milk.NEXT, start=milk.at('06:05', milk.NEXT), end=milk.at('06:40', milk.NEXT),
                        checked=milk.at('06:55', milk.NEXT), session=3))

class Fixture(Handler):
    def do_POST(self):
        if self.path != '/fixture':
            return super().do_POST()
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if body['op'] == 'change':
            db.push([intake('feed', 'Дойные', **body['data'])])
        elif body['op'] == 'second-total':
            # Та же дойка следующих суток с другим итогом и другим Check: сложить такие итоги нельзя.
            world.add(milk.mses(total='121', date=milk.NEXT, start=milk.at('06:05', milk.NEXT),
                                end=milk.at('06:40', milk.NEXT), checked=milk.at('06:58', milk.NEXT), session=3))
        elif body['op'] == 'replace-db':
            with db.db_tx() as con:
                con.execute("UPDATE meta SET v='fixture-replacement' WHERE k='db_id'")
        return self.send_json(read_records())

socket.socket.connect = deny_connect
socket.socket.connect_ex = deny_connect

def serve(port):
    state.NET_INFO['port'] = port
    print(json.dumps({'port': port}), flush=True)
    sys.stdin.buffer.read(1)

if mode != 'events':
    # Сервер быстрого профиля уже работает; добавляется только служебный адрес проверки.
    world.server.RequestHandlerClass = Fixture
    try:
        serve(world.port)
    finally:
        world.doCleanups()
else:
    with Server(('127.0.0.1', 0), Fixture) as server:
        listener = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.05})
        listener.start()
        try:
            serve(server.server_address[1])
        finally:
            server.shutdown()
            listener.join()
            world.doCleanups()
`;

async function startServer(mode) {
  const child = spawn(process.env.DP_PYTHON || 'python', ['-B', '-X', 'utf8', '-c', python, mode], {
    cwd: __dirname,
    env: { ...process.env, TMR_LOCAL_ONLY: '1', TMR_NO_UPDATE_CHECK: '1', TMR_QUIET: '1',
      TMR_DATA_DIR: scratch, TMR_CONFIG_PATH: path.join(scratch, 'config.json') },
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
  });
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  const lines = createInterface({ input: child.stdout });
  const line = await Promise.race([
    once(lines, 'line').then(([text]) => text),
    once(child, 'exit').then(([code]) => { throw new Error('Сервер не запустился (' + code + '): ' + errors); })
  ]);
  return {
    url: 'http://127.0.0.1:' + JSON.parse(line).port,
    errors: () => errors,
    async stop() { child.stdin.end('x'); await once(child, 'exit'); }
  };
}

async function run(name, browser, body, mode = 'events') {
  const server = await startServer(mode);
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block', locale: 'ru-RU' });
  await context.route('**/*', route => route.request().url().startsWith(server.url) ? route.continue() : route.abort());
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', error => problems.push(error.message));
  page.on('dialog', dialog => { problems.push('неожиданный вопрос: ' + dialog.message()); dialog.dismiss(); });
  const fixture = (op, data) => page.evaluate(body => fetch('/fixture', { method: 'POST', body: JSON.stringify(body) }).then(r => r.json()), { op, data });
  try {
    await page.goto(server.url + '/#/');
    await page.fill('#who-new', 'Оператор Проверки');
    await page.click('#who-add');
    await body({ page, fixture });
    assert.deepEqual(problems, []);
    console.log('ok —', name);
  } catch (error) {
    if (shots) await page.screenshot({ path: path.join(shots, 'fail.png'), fullPage: true });
    console.error('not ok —', name, problems, server.errors().slice(-2000));
    throw error;
  } finally {
    await context.close();
    await server.stop();
  }
}

const text = locator => locator.innerText().then(value => value.replace(/\s+/g, ' ').trim());
const snap = async (page, name) => { if (shots) await page.screenshot({ path: path.join(shots, name + '.png'), fullPage: false }); };

async function journal(page, date) {
  await page.goto(page.url().replace(/#.*$/, '#/settings/integrations'));
  const input = page.locator('.dp-journal input[name="dp-date"]');
  await input.fill(date);
  await input.press('Tab');
  await page.locator('[data-dp-read="' + date + '"] [data-dp-read-total]').waitFor();
  return page.locator('[data-dp-read="' + date + '"]');
}

async function sheet(page, date = DAY) {
  const block = await journal(page, date);
  await block.locator('a[data-intake-date="' + date + '"]').click();
  await page.locator('#is-dp-milk').waitFor();
  assert.equal(await page.inputValue('#is-date'), date);
}

const milkInput = (page, group = 'Дойные') => page.locator('input[data-is-field="milk"][data-grp="' + group + '"]');
const sheetRow = (page, group = 'Дойные') => page.locator('tr[data-is-row]').filter({ has: milkInput(page, group) });

async function openMilk(page) {
  await page.click('#is-dp-milk');
  const dialog = page.locator('dialog.dp-milk-load');
  await dialog.locator('form, [role="alert"], .muted').first().waitFor();
  return dialog;
}

async function main() {
  const browser = await chromium.launch({ ...(process.env.DP_CHROME ? { executablePath: process.env.DP_CHROME } : { channel: 'chrome' }), headless: true });
  try {
    await run('150 кг видны, переносятся после подтверждения, сохраняются и дают FE', browser, async ({ page, fixture }) => {
      const block = await journal(page, DAY);
      assert.match(await text(block), /Прочитано из Combined за 17\.01\.2030: 150 кг/);
      assert.match(await text(block), /По группам готово к переносу: 150 кг · групп: 1/);
      assert.match(await text(block), /Зачтено автоматически: ничего/);
      const day = page.locator('details.dp-day').filter({ hasText: 'Дойные' });
      assert.match(await text(day.locator('summary')), /— кг · Принято доек 0 из 1 прочитано 150 кг/);
      assert.equal((await day.locator('.dp-table .tag').first().textContent()).trim(), 'Только архив');
      await block.scrollIntoViewIfNeeded();
      await snap(page, '1-journal');
      await block.locator('a[data-intake-date]').click();
      await page.locator('#is-dp-milk').waitFor();

      // Незаписанный ввод в другой строке переживает перенос.
      await page.fill('input[data-is-field="dm"][data-grp="Вторая"]', '47');
      assert.equal(await milkInput(page).inputValue(), '');
      const dialog = await openMilk(page);
      const row = dialog.locator('tr[data-dp-milk-row="Дойные"]');
      assert.deepEqual((await row.locator('td').allInnerTexts()).slice(1, 5).map(x => x.trim()), ['Дойные', '150', '5', '30']);
      assert.equal(await row.locator('input').isChecked(), true);
      assert.match(await text(dialog), /нет подтверждённой истории Check/);
      await snap(page, '2-dialog');
      assert.equal(await milkInput(page).inputValue(), '', 'До подтверждения ведомость не меняется');
      await dialog.getByRole('button', { name: 'Перенести в ведомость' }).click();
      await dialog.waitFor({ state: 'detached' });
      assert.equal(await milkInput(page).inputValue(), '30');
      assert.equal(await page.inputValue('input[data-is-field="dm"][data-grp="Вторая"]'), '47');
      assert.match(await text(sheetRow(page)), /DairyPlan: 150 кг ÷ 5/);
      let saved = await fixture('read');
      assert.equal(saved.feed.milk, undefined, 'Перенос идёт только в черновик');

      // Поголовье после переноса изменили — это видно до сохранения.
      await page.fill('input[data-is-field="heads"][data-grp="Дойные"]', '6');
      assert.match(await text(sheetRow(page)), /Голов изменено: молоко загружено на 5/);
      await page.fill('input[data-is-field="heads"][data-grp="Дойные"]', '5');

      // Вес оценочный без пометки в записи: точная причина и кнопка подтверждения.
      assert.match(await text(sheetRow(page)), /FE нет · вес оценочный/);
      const confirm = sheetRow(page).locator('[data-is-confirm-f]');
      assert.match(await text(confirm), /подтв\. 250 кг/);
      await snap(page, '3-sheet-estimated');
      await confirm.click();
      assert.match(await text(sheetRow(page)), /FE 1,33/);
      await page.click('#is-save');
      await page.waitForFunction(() => window.Store.state.outbox.length === 0);
      saved = await fixture('read');
      assert.deepEqual([saved.feed.milk, saved.feed.fedManual, saved.feed.fed, saved.second.dm], [30, true, 250, 47]);
      await page.reload();
      await sheet(page);
      assert.equal(await milkInput(page).inputValue(), '30');
      assert.match(await text(sheetRow(page)), /FE 1,33/);
      assert.equal(await sheetRow(page).locator('[data-is-confirm-f]').count(), 0);
      await snap(page, '4-saved');

      // Повторная загрузка того же значения ничего не предлагает.
      const again = await openMilk(page);
      assert.match(await text(again.locator('tr[data-dp-milk-row="Дойные"]')), /уже внесено/);
      assert.equal(await again.getByRole('button', { name: 'Перенести в ведомость' }).isDisabled(), true);
    });

    // Весь путь: Combined.tsv → локальный агент → GET → окно → ведомость → GET. События вручную не подаются.
    const files = [
      ['file-archive', 'Файл Combined, архив, одна группа: 150 кг ÷ 5', { 'Дойные': ['150', '5', '30'] }, 'archive_only'],
      ['file-current', 'Файл Combined, обычный профиль, две группы: 100 и 50 кг',
        { 'Дойные': ['100', '5', '20'], 'Вторая': ['50', '4', '12,5'] }, null]
    ];
    for (const [mode, name, expected, archiveReason] of files) {
      await run(name, browser, async ({ page, fixture }) => {
        const get = url => page.evaluate(address => fetch(address).then(r => r.json()), '/api/dairyplan/' + url);
        const days = async () => Object.fromEntries((await get('days?from=' + DAY + '&to=' + DAY)).days.map(d => [d.group, d]));
        const before = await get('history?date=' + DAY);
        assert.equal(before.milkTransfer.status, 'ready');
        assert.equal(before.milkTransfer.totalKg, 150);
        for (const [group, row] of Object.entries(await days())) {
          assert.deepEqual([row.kg, row.autoMilk, row.milk], [null, null, null], group);
          if (archiveReason && expected[group]) assert.equal(row.sessions[0].reason, archiveReason);
        }
        const block = await journal(page, DAY);
        assert.match(await text(block), /Прочитано из Combined за 17\.01\.2030: 150 кг/);
        assert.match(await text(block), /Зачтено автоматически: ничего/);
        await block.locator('a[data-intake-date]').click();
        const dialog = await openMilk(page);
        for (const [group, values] of Object.entries(expected)) {
          const cells = await dialog.locator('tr[data-dp-milk-row="' + group + '"] td').allInnerTexts();
          assert.deepEqual(cells.slice(2, 5).map(x => x.trim()), values, group);
        }
        assert.equal(await dialog.locator('tr[data-dp-milk-row]').count(), Object.keys(expected).length);
        await dialog.getByRole('button', { name: 'Перенести в ведомость' }).click();
        await dialog.waitFor({ state: 'detached' });
        await page.click('#is-save');
        await page.waitForFunction(() => window.Store.state.outbox.length === 0);
        const saved = await fixture('read');
        const perHead = group => expected[group] ? Number(expected[group][2].replace(',', '.')) : undefined;
        assert.deepEqual([saved.feed.milk, saved.second.milk], [perHead('Дойные'), perHead('Вторая')]);
        // После сохранения: ручной надой виден в /days, зачёт DairyPlan по-прежнему пуст.
        for (const [group, row] of Object.entries(await days())) {
          if (!expected[group]) continue;
          assert.deepEqual([row.manualMilk, row.milk, row.source, row.kg, row.autoMilk],
            [perHead(group), perHead(group), 'manual', null, null], group);
        }
        const state = await get('state');
        assert.deepEqual([state.mode, state.allowLive], ['shadow', false]);
      }, mode);
    }

    await run('Ранее внесённый надой заменяется только с отдельной отметкой', browser, async ({ page, fixture }) => {
      await fixture('change', { milk: 28 });
      await page.reload();
      await sheet(page);
      assert.equal(await milkInput(page).inputValue(), '28');
      const dialog = await openMilk(page);
      const box = dialog.locator('tr[data-dp-milk-row="Дойные"] input');
      assert.equal(await box.isChecked(), false);
      assert.match(await text(dialog), /Уже внесено 28 кг\/гол\. Отметьте, чтобы заменить/);
      await dialog.getByRole('button', { name: 'Перенести в ведомость' }).click();
      assert.match(await text(dialog), /Отметьте хотя бы одну группу/);
      assert.equal(await milkInput(page).inputValue(), '28');
      await box.check();
      await dialog.getByRole('button', { name: 'Перенести в ведомость' }).click();
      await dialog.waitFor({ state: 'detached' });
      assert.equal(await milkInput(page).inputValue(), '30');
      assert.equal((await fixture('read')).feed.milk, 28);
    });

    await run('Изменение записи между окном и подтверждением останавливает перенос', browser, async ({ page, fixture }) => {
      await sheet(page);
      const dialog = await openMilk(page);
      await fixture('change', { milk: 26 });
      await dialog.getByRole('button', { name: 'Перенести в ведомость' }).click();
      await dialog.locator('[data-dp-milk-changed]').waitFor();
      assert.match(await text(dialog), /Данные изменились\. Ничего не перенесено/);
      assert.notEqual(await milkInput(page).inputValue(), '30');
      assert.equal(await dialog.locator('tr[data-dp-milk-row="Дойные"] input').isChecked(), false, 'Чужой надой требует отдельной отметки');
      assert.equal((await fixture('read')).feed.milk, 26);
    });

    await run('Смена базы при открытом окне не трогает набранное', browser, async ({ page, fixture }) => {
      await sheet(page);
      await milkInput(page, 'Вторая').fill('25');
      const dialog = await openMilk(page);
      await fixture('replace-db');
      await dialog.getByRole('button', { name: 'Перенести в ведомость' }).click();
      await dialog.locator('[role="alert"], [role="status"]').first().waitFor().catch(() => {});
      await page.waitForFunction(() => /База|Ведомость/.test(document.querySelector('dialog.dp-milk-load .dp-history').textContent));
      assert.notEqual(await milkInput(page).inputValue(), '30');
      assert.equal(await milkInput(page, 'Вторая').inputValue(), '25');
      assert.equal((await fixture('read')).feed.milk, undefined);
    });

    await run('Только общий итог: объяснение вместо деления по группам', browser, async ({ page }) => {
      const block = await journal(page, NEXT);
      assert.match(await text(block), /Прочитано из Combined за 18\.01\.2030: 120 кг/);
      assert.match(await text(block), /По группам готово к переносу: ничего/);
      assert.match(await text(block), /Общий итог между группами не делится/);
      assert.equal(await block.locator('a[data-intake-date]').count(), 0);
      await page.goto(page.url().replace(/#.*$/, '#/intake/sheet'));
      await page.locator('#is-date').fill(NEXT);
      await page.locator('#is-fill-groups').click();
      const dialog = await openMilk(page);
      assert.match(await text(dialog), /Общий итог между группами не делится/);
      assert.match(await text(dialog), /Переносить в ведомость нечего/);
      assert.equal(await dialog.locator('input[type="checkbox"]').count(), 0);
    });

    await run('Спорящие общие итоги видны по отдельности, а не прочерком', browser, async ({ page, fixture }) => {
      await fixture('second-total');
      const block = await journal(page, NEXT);
      assert.match(await text(block), /общий итог не определён/);
      assert.match(await text(block.locator('[data-dp-read-totals]')), /06:05.*120 кг.*06:05.*121 кг/);
      assert.equal(await block.locator('a[data-intake-date]').count(), 0);
    });

    await run('Окно помещается на телефоне', browser, async ({ page }) => {
      await sheet(page);
      await page.setViewportSize({ width: 360, height: 740 });
      const dialog = await openMilk(page);
      const width = await dialog.evaluate(node => [node.scrollWidth, node.clientWidth]);
      await snap(page, '5-phone');
      assert.ok(width[0] <= width[1] + 1, 'Горизонтальная прокрутка окна: ' + width);
    });
  } finally {
    await browser.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
