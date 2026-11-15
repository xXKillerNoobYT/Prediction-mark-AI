'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const {sanitize, snapshot} = require('../extension/public-records.js');
const ExportData = require('../extension/export-data.js');

const PORT = 8765;
const MAX_BODY = 8192;
const MAX_LOG_BYTES = 10 * 1024 * 1024;
const WRITE_ROUTES = ['/records', '/decisions', '/collector'];

function resolveLogFile(repositoryRoot = path.join(os.homedir(), 'GitHub', 'Prediction-mark-AI')) {
  if (typeof repositoryRoot !== 'string' || !path.isAbsolute(repositoryRoot)
    || repositoryRoot.startsWith('\\\\')) throw Error('invalid repository root');
  const root = fs.realpathSync(repositoryRoot);
  if (path.basename(root).toLowerCase() !== 'prediction-mark-ai'
    || !fs.existsSync(path.join(root, '.git'))
    || !fs.statSync(path.join(root, '.git')).isDirectory()
    || !fs.existsSync(path.join(root, 'README.md'))) {
    throw Error('log destination must be the original project repository');
  }
  return path.join(root, 'runtime', 'records.jsonl');
}

function recordedExport(logFile, now) {
  const records = [];
  let skippedRecordCount = 0;
  if (fs.existsSync(logFile)) {
    if (fs.statSync(logFile).size > MAX_LOG_BYTES) throw Error('log too large');
    for (const line of fs.readFileSync(logFile, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { records.push(JSON.parse(line)); }
      catch { skippedRecordCount++; }
    }
  }
  return ExportData.bundle(records, 'companion_recorded_log', new Date(now).toISOString(), {
    skippedRecordCount, logDestination:logFile,
  });
}

function parseDecision(data) {
  const answer = data?.answers?.action;
  const choices = ['WAIT', 'YES', 'NO'];
  if (!data || typeof data.model !== 'string' || !data.model || data.model.length > 120
    || !Number.isFinite(data.usage?.cost) || data.usage.cost < 0
    || answer?.type !== 'choice' || !choices.includes(answer.choice)
    || !Number.isFinite(answer.confidence) || answer.confidence < 0 || answer.confidence > 1
    || !answer.probabilities
    || Object.keys(answer.probabilities).length !== 3
    || !choices.every(key => Number.isFinite(answer.probabilities[key])
      && answer.probabilities[key] >= 0 && answer.probabilities[key] <= 1)
    || Math.abs(choices.reduce((sum, key) => sum + answer.probabilities[key], 0) - 1) > 0.001) {
    throw Error('invalid decision');
  }
  return {
    choice:answer.choice, confidence:answer.confidence,
    probabilities:answer.probabilities, model:data.model, cost:data.usage.cost,
  };
}

function remember(set, value) {
  set.add(value);
  if (set.size > 1000) set.delete(set.values().next().value);
}

function createServer({extensionId, logFile = resolveLogFile(), providerEnabled = false, providerKey = '',
  fetchImpl, now = Date.now}) {
  if (!/^[a-p]{32}$/.test(extensionId || '')) throw Error('invalid extension ID');
  const origin = `chrome-extension://${extensionId}`;
  const seen = new Set();
  const signals = new Set();
  let latest = null;
  let latestSpot = null;
  let collectorStopped = false;
  let collectorPhase = 'waiting';
  let collectorPhaseAt = null;
  let lastCommandId = 0;
  let logStatus = 'unknown';
  const decide = require('./jev.cjs').createAdapter({
    enabled:providerEnabled, key:providerKey, fetchImpl,
  });
  return http.createServer((req, res) => {
    const reply = (code, body) => {
      res.writeHead(code, {
        'Content-Type':'application/json', 'Cache-Control':'no-store',
        ...(req.headers.origin === origin
          ? {'Access-Control-Allow-Origin':origin, 'Vary':'Origin'} : {}),
      });
      res.end(JSON.stringify(body));
    };
    if (req.headers.host !== `127.0.0.1:${PORT}`) return reply(403, {error:'forbidden'});
    if (req.method === 'GET' && req.url === '/snapshot'
      && (!req.headers.origin || req.headers.origin === origin)) {
      return reply(200, {...snapshot(latest, latestSpot, collectorStopped, logStatus, now()),
        collectorPhase:collectorStopped ? 'stopped' : collectorPhase, collectorPhaseAt,
        logDestination:logFile, providerState:'not_connected'});
    }
    if (req.method === 'GET' && req.url === '/export'
      && (!req.headers.origin || req.headers.origin === origin)) {
      try { return reply(200, recordedExport(logFile, now())); }
      catch { return reply(503, {error:'recorded export unavailable'}); }
    }
    if (req.headers.origin !== origin) return reply(403, {error:'forbidden'});
    const requestedHeaders = req.headers['access-control-request-headers'];
    if (req.method === 'OPTIONS' && WRITE_ROUTES.includes(req.url)
      && requestedHeaders?.toLowerCase().split(/\s*,\s*/)
        .every(header => ['content-type', 'x-market-observer'].includes(header))) {
      res.writeHead(204, {
        'Access-Control-Allow-Origin':origin, 'Access-Control-Allow-Methods':'POST',
        'Access-Control-Allow-Headers':'Content-Type, X-Market-Observer', 'Vary':'Origin',
      });
      return res.end();
    }
    if (req.method !== 'POST' || !WRITE_ROUTES.includes(req.url)
      || req.headers['x-market-observer'] !== '1'
      || req.headers['content-type'] !== 'application/json') {
      return reply(404, {error:'not found'});
    }
    let body = '';
    let size = 0;
    req.setTimeout(3000, () => req.destroy());
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) req.destroy();
      else body += chunk;
    });
    req.on('end', async () => {
      try {
        const incoming = JSON.parse(body);
        if (req.url === '/collector') {
          if (typeof incoming?.active === 'boolean') {
            if (incoming.commandId !== undefined) {
              if (!Number.isSafeInteger(incoming.commandId) || incoming.commandId < 1) throw Error('invalid command');
              if (incoming.commandId <= lastCommandId) return reply(200, {status:'superseded'});
              lastCommandId = incoming.commandId;
            } else if (lastCommandId) {
              return reply(409, {error:'command ID required'});
            }
            collectorStopped = !incoming.active;
            collectorPhase = collectorStopped ? 'stopped' : 'waiting';
          } else if (['burst', 'observing', 'waiting', 'recovering', 'recovery_failed'].includes(incoming?.status)) {
            if (!collectorStopped) collectorPhase = incoming.status;
          } else {
            throw Error('invalid collector state');
          }
          collectorPhaseAt = new Date(now()).toISOString();
          return reply(200, {status:collectorStopped ? 'stopped' : collectorPhase});
        }
        const record = sanitize(incoming);
        if (req.url === '/decisions') {
          if (record.type !== 'observation') throw Error('invalid decision input');
          try { return reply(200, await decide(record.observation)); }
          catch { return reply(503, {error:'provider unavailable'}); }
        }
        const observedAt = record.observation?.observedAt || record.spot?.observedAt;
        if (observedAt && Date.parse(observedAt) > now() + 2000) {
          throw Error('future observation');
        }
        const spot = record.spot || record.observation?.spotContext;
        if (spot && Date.parse(spot.observedAt) > now() + 2000) throw Error('future spot');
        if (record.type === 'user_reported_outcome' && !signals.has(record.reference)) {
          throw Error('signal required');
        }
        if (record.type === 'observation'
          && (!latest || Date.parse(record.observation.observedAt) > Date.parse(latest.observedAt))) {
          latest = record.observation;
        }
        if (spot && (!latestSpot || Date.parse(spot.observedAt) > Date.parse(latestSpot.observedAt))) {
          latestSpot = spot;
        }
        const line = JSON.stringify(record);
        const hash = crypto.createHash('sha256').update(line).digest('hex');
        if (seen.has(hash)) return reply(200, {status:'duplicate'});
        try {
          fs.mkdirSync(path.dirname(logFile), {recursive:true});
          const bytes = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0;
          if (bytes + Buffer.byteLength(line) + 1 > MAX_LOG_BYTES) throw Error('log full');
          fs.appendFileSync(logFile, line + '\n', {mode:0o600});
          logStatus = 'recording';
        } catch {
          logStatus = 'unavailable';
          return reply(507, {error:'log unavailable'});
        }
        if (record.type === 'signal' && record.reference) remember(signals, record.reference);
        remember(seen, hash);
        return reply(201, {status:'recorded'});
      } catch {
        return reply(400, {error:'invalid record'});
      }
    });
  });
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 2 || args[0] !== '--repo-root')) throw Error('invalid option');
    createServer({
      extensionId:process.env.EXTENSION_ID,
      logFile:resolveLogFile(args[1]),
    }).listen(PORT, '127.0.0.1', () => console.log('Collector companion on 127.0.0.1:8765; provider disabled'));
  } catch {
    console.error('Invalid companion configuration');
    process.exitCode = 1;
  }
}

module.exports = {sanitize, parseDecision, createServer, snapshot, resolveLogFile, recordedExport};
