const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const ExportData = require('../extension/export-data.js');
const {recordedExport, resolveLogFile} = require('../companion/server.cjs');
const {safeComputerName} = require('../companion/log-store.cjs');

function observation(second = 0) {
  return {
    sourceUrl:'https://robinhood.com/events/export-fixture',
    observedAt:new Date(Date.parse('2026-11-14T23:30:00Z') + second * 1000).toISOString(),
    window:{start:'2026-11-14T23:30:00Z', end:'2026-11-14T23:45:00Z'},
    title:'BTC 15 min · 6:30–6:45 PM EST',
    pairs:[{side:'YES', threshold:'63,713.28', condition:'or above', bid:32, ask:33}],
    spotContext:{price:'$63,644.31', observedAt:'2026-11-14T23:30:00Z'},
  };
}

function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let index=0; index<text.length; index++) {
    const char = text[index];
    if (char === '"') {
      if (quoted && text[index+1] === '"') { field += '"'; index++; }
      else quoted = !quoted;
    } else if (char === ',' && !quoted) { row.push(field); field = ''; }
    else if (char === '\r' && text[index+1] === '\n' && !quoted) {
      row.push(field); rows.push(row); row = []; field = ''; index++;
    } else field += char;
  }
  return rows;
}

test('both formats re-sanitize records and expose stable counts and timestamps', () => {
  const o = {...observation(), balance:'secret-balance', rawDOM:'private-DOM', title:'private-title'};
  const at = o.observedAt;
  const value = ExportData.bundle([
    {type:'observation', at, observation:o, credentials:'secret-key'},
    {type:'signal', at, action:'WAIT', holdings:'secret-holdings'},
    {type:'unsupported', at, body:'secret-transcript'},
  ], 'companion_recorded_log', at);
  assert.equal(value.metadata.recordCount, 2);
  assert.equal(value.metadata.observationCount, 1);
  assert.equal(value.metadata.skippedRecordCount, 1);
  assert.equal(value.metadata.partialRecordSet, true);
  const lines = ExportData.jsonl(value).trim().split('\n').map(JSON.parse);
  assert.equal(lines[0].schemaVersion, 'btc-public-records/v1');
  assert.equal(lines[0].fullExperimentCoverage, false);
  assert.equal(lines[1].observation.observedAt, at);
  assert.equal(lines[1].observation.title, null);
  assert.doesNotMatch(ExportData.jsonl(value) + ExportData.csv(value), /secret|private|credentials|holdings|rawDOM/);
  const rows = parseCsv(ExportData.csv(value));
  const columns = rows[0];
  assert.equal(rows.length, 3);
  assert.equal(rows[1][columns.indexOf('spot_price')], '$63,644.31');
  assert.equal(rows[1][columns.indexOf('threshold')], '63,713.28');
  assert.equal(rows[1][columns.indexOf('record_at')], at);
  assert.equal(rows[1][columns.indexOf('predictions_included')], 'false');
  assert.deepEqual(parseCsv(ExportData.csvCell('a,"b"\r\nc') + '\r\n'), [['a,"b"\r\nc']]);
  assert.equal(ExportData.csvCell('=1+1'), '"\'=1+1"');
});

test('fallback exports only twenty retained snapshots and never claims session coverage', async () => {
  const history = Array.from({length:30}, (_, i) => observation(i));
  const value = await ExportData.loadExport(async () => { throw Error('unavailable'); },
    {async get() { return {history}; }}, () => Date.parse('2026-11-14T23:31:00Z'));
  assert.equal(value.metadata.coverage, 'last_20_snapshots');
  assert.match(value.metadata.coverageLabel, /not a full session/);
  assert.equal(value.metadata.recordCount, 20);
  assert.equal(value.metadata.droppedRecordCount, 10);
  assert.equal(value.metadata.snapshotLimit, 20);
  assert.equal(value.metadata.firstObservationAt, observation(10).observedAt);
  assert.equal(value.metadata.logDestination, null);
  assert.equal(value.metadata.logDestinationStatus, 'expected_unverified');
});

test('repository log export covers available records across restarts and counts invalid rows', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const logFile = path.join(dir, 'runtime', 'records.jsonl');
  fs.mkdirSync(path.dirname(logFile));
  const first = observation();
  const second = observation(15);
  fs.writeFileSync(logFile, [
    JSON.stringify({type:'observation', at:first.observedAt, observation:first}),
    '{invalid JSON',
    JSON.stringify({type:'unsupported', at:first.observedAt, secret:'discard'}),
    JSON.stringify({type:'observation', at:second.observedAt, observation:second}),
  ].join('\n') + '\n');
  const value = recordedExport(logFile, Date.parse('2026-11-14T23:31:00Z'));
  assert.equal(value.metadata.recordCount, 2);
  assert.equal(value.metadata.skippedRecordCount, 2);
  assert.equal(value.metadata.logDestination, logFile);
  assert.match(value.metadata.coverageLabel, /may span restarts/);
  const loaded = await ExportData.loadExport(async () => new Response(JSON.stringify(value)),
    {get() { throw Error('fallback must not run'); }}, Date.now);
  assert.equal(loaded.metadata.skippedRecordCount, 2);
  assert.equal(loaded.metadata.coverage, 'companion_recorded_log');
});

test('canonical repository log is independent of cwd and installed extension directory', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-config-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const root = path.join(dir, 'Prediction-mark-AI');
  const installed = path.join(dir, 'browser-profile', 'extension-copy');
  fs.mkdirSync(path.join(root, '.git'), {recursive:true});
  fs.mkdirSync(installed, {recursive:true});
  fs.writeFileSync(path.join(root, 'README.md'), 'fixture');
  const expected = path.join(fs.realpathSync(root), 'runtime', `records.${safeComputerName(os.hostname())}.jsonl`);
  const server = require.resolve('../companion/server.cjs');
  const program = 'process.stdout.write(require(process.argv[1]).resolveLogFile(process.argv[2]))';
  const result = childProcess.execFileSync(process.execPath, ['-e', program, server, root],
    {cwd:installed, encoding:'utf8'});
  assert.equal(result, expected);
  assert.throws(() => resolveLogFile(installed));
  assert.throws(() => resolveLogFile('relative-path'));
  const linked = path.join(dir, 'review-worktree', 'Prediction-mark-AI');
  fs.mkdirSync(linked, {recursive:true});
  fs.writeFileSync(path.join(linked, '.git'), 'gitdir: unrelated');
  fs.writeFileSync(path.join(linked, 'README.md'), 'fixture');
  assert.throws(() => resolveLogFile(linked));
  const fixtureHome = path.join(dir, 'test-home');
  const defaultRoot = path.join(fixtureHome, 'GitHub', 'Prediction-mark-AI');
  fs.mkdirSync(path.join(defaultRoot, '.git'), {recursive:true});
  fs.writeFileSync(path.join(defaultRoot, 'README.md'), 'fixture');
  const defaultExpected = path.join(fs.realpathSync(defaultRoot), 'runtime', `records.${safeComputerName(os.hostname())}.jsonl`);
  const defaultProgram = [
    "require('node:os').homedir = () => process.argv[2];",
    'process.stdout.write(require(process.argv[1]).resolveLogFile());',
  ].join('\n');
  const defaultFromCopy = childProcess.execFileSync(process.execPath,
    ['-e', defaultProgram, server, fixtureHome], {cwd:installed, encoding:'utf8'});
  assert.equal(defaultFromCopy, defaultExpected);
  assert.throws(() => childProcess.execFileSync(process.execPath,
    ['-e', defaultProgram, server, path.join(dir, 'missing-home')],
    {cwd:installed, stdio:'pipe'}));
});

test('future provider request ignores repository paths and non-public export metadata', () => {
  const {decisionRequest} = require('../companion/jev.cjs');
  const o = observation();
  const request = decisionRequest({...o, logDestination:'private-path',
    metadata:{logDestination:'private-path'}, spotContext:{...o.spotContext, rawDOM:'secret'}});
  assert.doesNotMatch(JSON.stringify(request), /private-path|secret|logDestination|rawDOM/);
  assert.equal(request.state.spotContext.price, '$63,644.31');
});
