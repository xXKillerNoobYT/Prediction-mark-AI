const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const Market = require('../extension/market.js');
const PublicRecords = require('../extension/public-records.js');
const ExportData = require('../extension/export-data.js');

function deferred() {
  let resolve;
  return {promise:new Promise(done => { resolve = done; }), resolve:() => resolve()};
}
function observation() {
  return {sourceUrl:'https://robinhood.com/events/popup-fixture', observedAt:'2026-11-14T23:34:00Z',
    title:'BTC 15 min · 6:30–6:45 PM EST', window:{start:'2026-11-14T23:30:00Z', end:'2026-11-14T23:45:00Z'},
    pairs:[{side:'NO', threshold:'63,713.28', condition:'or above', bid:65, ask:66}]};
}
async function harness(options = {}) {
  const html = fs.readFileSync(require.resolve('../extension/popup.html'), 'utf8');
  const elements = new Map();
  for (const [, id] of html.matchAll(/id="([^"]+)"/g)) {
    elements.set(id, {value:id === 'interval' ? '5' : '', disabled:false, textContent:'', handlers:{},
      addEventListener(event, handler) { this.handlers[event] = handler; },
      click() { return this.handlers.click?.(); }});
  }
  const state = {...options.state};
  const changes = [];
  const listeners = [];
  const tabs = new Map();
  const created = [];
  const commands = [];
  const downloads = [];
  const blobs = new Map();
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const chrome = {
    storage:{local:{
      async get(keys) { return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(k => [k, state[k]])); },
      async set(values) {
        changes.push(values);
        const change = {};
        for (const [key, value] of Object.entries(values)) { change[key] = {newValue:value}; state[key] = value; }
        for (const listener of listeners) listener(change, 'local');
      },
      async remove(keys) { for (const key of keys) delete state[key]; },
    }, onChanged:{addListener(listener) { listeners.push(listener); }}},
    tabs:{
      async get(id) { if (!tabs.has(id)) throw Error('missing'); return tabs.get(id); },
      async create(value) {
        created.push(value);
        if (options.createGate) await options.createGate.promise;
        const tab = {id:created.length, ...value, status:'complete'};
        tabs.set(tab.id, tab);
        return tab;
      },
    },
  };
  const fetch = async (url, config = {}) => {
    if (url.endsWith('/snapshot')) {
      if (options.offlineSnapshot) throw Error('offline');
      return new Response(JSON.stringify({
      logDestination:'/original/Prediction-mark-AI/runtime/records.jsonl', logStatus:'recording',
      }));
    }
    if (url.endsWith('/collector')) {
      const command = JSON.parse(config.body);
      commands.push(command);
      if (command.active && options.startGate) await options.startGate.promise;
      return new Response(JSON.stringify({status:'received'}));
    }
    if (url.endsWith('/export')) {
      if (options.offlineExport) throw Error('offline');
      const o = observation();
      const value = ExportData.bundle([{type:'observation', at:o.observedAt, observation:o}],
        'companion_recorded_log', '2026-11-14T23:35:00Z', {
          logDestination:'/original/Prediction-mark-AI/runtime/records.jsonl',
        });
      return new Response(JSON.stringify(value));
    }
    throw Error('unexpected URL');
  };
  const context = {
    Market, PublicRecords, ExportData, chrome, fetch, Blob, AbortSignal, Date,
    document:{
      getElementById(id) { if (!elements.has(id)) throw Error('missing element ' + id); return elements.get(id); },
      createElement(tag) {
        assert.equal(tag, 'a');
        return {click() { downloads.push({name:this.download, blob:blobs.get(this.href)}); }, remove() {}};
      },
      body:{appendChild() {}},
    },
    URL:{createObjectURL(blob) { const key = 'blob:offline-' + blobs.size; blobs.set(key, blob); return key; },
      revokeObjectURL(key) { blobs.delete(key); }},
    setInterval() { return 1; }, setTimeout() { return 1; },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/popup.js'), 'utf8'), context);
  await flush();
  return {html, elements, state, changes, created, commands, downloads, flush,
    click(id) { return elements.get(id).click(); }};
}

test('actual popup activation handler coalesces overlapping clicks and reuses owned tabs', async () => {
  const f = await harness();
  await Promise.all([f.click('activate'), f.click('activate')]);
  assert.equal(f.created.length, 2);
  assert.deepEqual(f.created.map(value => value.url), [
    'https://robinhood.com/prediction-markets', 'https://robinhood.com/crypto/BTC',
  ]);
  await f.click('activate');
  assert.equal(f.created.length, 2);
  assert.equal(f.state.enabled, true);
});

test('Stop wins while actual activation handler waits for tab creation', async () => {
  const createGate = deferred();
  const f = await harness({createGate});
  const activation = f.click('activate');
  await f.flush();
  assert.equal(f.created.length, 1);
  await f.click('stop');
  createGate.resolve();
  await activation;
  assert.equal(f.state.enabled, false);
  assert.equal(f.created.length, 1);
  assert.equal(f.commands.some(command => command.active), false);
});

test('Stop wins while actual activation handler waits for companion response', async () => {
  const startGate = deferred();
  const f = await harness({startGate});
  const activation = f.click('activate');
  await f.flush();
  assert.equal(f.commands[0].active, true);
  await f.click('stop');
  assert.equal(f.commands[1].active, false);
  assert.ok(f.commands[1].commandId > f.commands[0].commandId);
  startGate.resolve();
  await activation;
  assert.equal(f.state.enabled, false);
});

test('actual popup export buttons request local files with source metadata', async () => {
  const f = await harness({state:{observation:observation(), enabled:true}});
  await f.click('exportJsonl');
  await f.click('exportCsv');
  assert.equal(f.downloads.length, 2);
  assert.match(f.downloads[0].name, /companion_recorded_log.*\.jsonl$/);
  const metadata = JSON.parse((await f.downloads[0].blob.text()).split('\n')[0]);
  assert.equal(metadata.observationCount, 1);
  assert.equal(metadata.coverage, 'companion_recorded_log');
  assert.match(await f.downloads[1].blob.text(), /"selected_side"/);
  assert.match(f.elements.get('exportStatus').textContent, /1 observations/);
  assert.equal(f.elements.get('signal').textContent, 'No prediction');
  assert.match(f.elements.get('provider').textContent, /not connected/);
  assert.match(f.elements.get('quote').textContent, /NO · Bid 65¢ · Ask 66¢/);
  for (const id of ['window', 'quote', 'spot', 'observed', 'collector', 'log', 'provider', 'missing']) {
    assert.ok(f.html.indexOf(`id="${id}"`) < f.html.indexOf('<details>'));
  }
});

test('actual popup fallback download labels last twenty snapshots only', async () => {
  const f = await harness({offlineExport:true, state:{history:[observation()]}});
  await f.click('exportJsonl');
  const metadata = JSON.parse((await f.downloads[0].blob.text()).split('\n')[0]);
  assert.equal(metadata.coverage, 'last_20_snapshots');
  assert.equal(metadata.snapshotLimit, 20);
  assert.match(f.elements.get('exportStatus').textContent, /not a full session/);
  const manifest = JSON.parse(fs.readFileSync(require.resolve('../extension/manifest.json'), 'utf8'));
  assert.deepEqual(manifest.permissions, ['storage']);
});

test('saved Recording is a last-write report when current companion fetch fails', async () => {
  const f = await harness({offlineSnapshot:true, state:{logStatus:'Recording', enabled:false}});
  assert.equal(f.elements.get('log').textContent, 'Last write report: Recording');
  assert.match(f.elements.get('companionState').textContent, /Companion unavailable at last check/);
  assert.equal(f.elements.get('collector').textContent, 'Collector stopped');
  assert.match(f.elements.get('logDestination').textContent, /resolved destination unverified/);
});
