// Only stdin/stdout talk to the test Handler. No browser profile or network.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const input = require('node:readline').createInterface({ input: process.stdin })[Symbol.asyncIterator]();
async function request(url, options = {}) {
  console.log(JSON.stringify([url, options.body && JSON.parse(options.body)]));
  const [status, body] = JSON.parse((await input.next()).value);
  return { status, ok: status === 200, text: async () => JSON.stringify(body) };
}
async function open(profile) {
  const notices = [];
  const w = {
    localStorage: {
      get length() { return profile.size; },
      key: i => [...profile.keys()][i],
      getItem: k => profile.get(k) ?? null,
      setItem: (k, v) => {
        if (profile.full && k === 'tmr.rollbackArchive') throw Error('quota');
        profile.set(k, v);
      },
      removeItem: k => { profile.delete(k); }
    },
    document: { getElementById: id => id === 'toast' ? {
      set textContent(text) { notices.push(text); }, classList: { add() {} }
    } : null },
    fetch: request, setTimeout() {}, clearTimeout() {}, navigator: {}, notices
  };
  w.window = w;
  vm.createContext(w);
  for (const file of ['core.js', 'storage.js', 'store.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../static', file), 'utf8'), w, { filename: file });
  }
  await w.Store.ready;
  return w;
}
async function run() {
  const clients = [];
  for (const name of ['clean', 'cached', 'reopened', 'legacy', 'quota']) {
    const profile = new Map();
    const w = await open(profile), s = w.Store;
    await s.sync();
    if (!s.getRec('gone')) throw Error('Missing original record');
    s.writeIntakeDraft('sheet', { rows: [{ fed: 111 }] }, s.intakeBase());
    if (name !== 'clean') {
      s.save({ id: name, kind: 'walk', data: { date: '2030-01-17', group: name, chewing: 55 } });
    }
    clients.push({ name, profile, w });
  }
  await request('replace');
  const results = [];
  for (let { name, profile, w } of clients) {
    if (name === 'legacy') {
      profile.delete('tmr.epoch');
      profile.delete('tmr.p.legacy');
    }
    if (name === 'quota') profile.full = true;
    if (!['clean', 'cached'].includes(name)) w = await open(profile);
    if (name === 'quota') {
      await w.Store.sync();
      if (!w.Store.getRec('gone') || !w.Store.state.outbox.includes(name) ||
          !w.Store.state.lastPushError.includes('архива сверки')) throw Error('Lost local state on quota error');
      profile.full = false;
    }
    await w.Store.sync();
    const ids = Object.keys(w.Store.state.recs).sort();
    const { Store: s } = await open(profile);
    results.push({ name, ids, afterRestart: Object.keys(s.state.recs).sort(), shared: s.getRec('shared').data.chewing,
      queue: s.state.outbox.length, quarantined: s.quarantine()?.records.map(r => r.id) || [],
      archived: s.rollbackArchive().flatMap(b => b.records.map(r => r.id)).sort(),
      prior: s.rollbackArchive()[0]?.records.find(r => r.id === 'shared')?.data.chewing,
      drafts: s.intakeDraftArchives().map(a => a.draft.rows[0].fed),
      notice: w.notices.some(t => /сверк/i.test(t)) });
  }
  console.log(JSON.stringify(['done', results]));
  process.exit(0);
}
run().catch(e => { console.error(e); process.exit(1); });
