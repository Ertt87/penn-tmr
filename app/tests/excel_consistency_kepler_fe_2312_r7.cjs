// Runs the unmodified browser modules against the same input used by the Python XLSX test.
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

async function main() {
  const { records, projection, today } = JSON.parse(readFileSync(0, 'utf8'));
  const browser = {
    console, AbortController, navigator: {},
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    document: { getElementById() { return null; } },
    setTimeout() { return 1; }, clearTimeout() {},
  };
  browser.window = browser;
  vm.createContext(browser);
  for (const name of ['core', 'storage', 'store', 'dairyplan']) {
    const file = path.join(__dirname, '..', 'static', `${name}.js`);
    vm.runInContext(readFileSync(file, 'utf8'), browser, { filename: file });
  }
  const { Store, DairyPlan } = browser;
  await Store.ready;
  Object.assign(Store.state, { dbId: projection.dbId, epoch: projection.epoch, rev: projection.rev });
  for (const record of records) Store.state.recs[record.id] = record;
  Store.api = async (url) => {
    if (url !== '/api/dairyplan/days') throw new Error(`Unexpected local stub request ${url}`);
    return projection;
  };
  await DairyPlan.refresh();
  if (!DairyPlan.current() || DairyPlan.current().rev !== projection.rev) {
    throw new Error(`Projection rejected (${DairyPlan.error()})`);
  }
  const results = Store.intakeFixed(today).map((calc) => ({
    date: calc.row.date, group: calc.row.group, milk: calc.milk ?? null,
    source: calc.milkSource ?? null, fix: calc.fix?.kind ?? null,
    fe: calc.fe ?? null, pair: calc.fePair ?? null,
    fed: calc.fePair ? calc.row.fed : null,
  }));
  process.stdout.write(JSON.stringify(results));
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
