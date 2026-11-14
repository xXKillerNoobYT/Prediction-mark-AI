'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Market = require('../extension/market.js');

const PORT = 8765;
const MAX_BODY = 8192;
const MAX_LOG_BYTES = 10 * 1024 * 1024;
const WRITE_ROUTES = ['/records', '/decisions', '/collector'];
const RECORD_TYPES = new Set([
  'observation', 'spot', 'signal', 'acknowledgment', 'user_reported_outcome', 'review',
]);

function timestamp(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw Error('invalid timestamp');
  }
  return new Date(value).toISOString();
}

function validWindow(window) {
  if (!window || Date.parse(window.end) - Date.parse(window.start) !== 900000) return null;
  return {start:timestamp(window.start), end:timestamp(window.end)};
}

function sanitizeSpot(spot) {
  if (!spot || !/^\$[\d,]+(?:\.\d{2})?$/.test(spot.price || '')) return null;
  try {
    return {price:spot.price, observedAt:timestamp(spot.observedAt)};
  } catch {
    return null;
  }
}

function publicStrings(values, pattern) {
  return Array.isArray(values)
    ? [...new Set(values.filter(value => typeof value === 'string'
      && value.length <= 120 && pattern.test(value)))].slice(0, 2)
    : [];
}

function sanitizeObservation(observation) {
  const o = observation;
  if (!o || !/^https:\/\/robinhood\.com\/events\/[A-Za-z0-9-]+$/.test(o.sourceUrl)) {
    throw Error('invalid event URL');
  }
  const window = validWindow(o.window);
  const title = typeof o.title === 'string' && o.title.length < 100 ? o.title : null;
  let terms = null;
  if (o.terms && /^[\d,]+\.\d{2}$/.test(o.terms.threshold || '')
    && typeof o.terms.condition === 'string' && o.terms.condition.length < 1500) {
    const question = `Will the price of Bitcoin be at or above the $${o.terms.threshold} target price? `;
    terms = Market.parseAbout(question + o.terms.condition, title, window);
  }
  const pairs = [];
  const conflicts = [];
  for (const pair of Array.isArray(o.pairs) ? o.pairs.slice(0, 8) : []) {
    if (!pair || !['YES', 'NO'].includes(pair.side)) continue;
    const label = `${pair.side === 'YES' ? 'Yes' : 'No'} · $${pair.threshold} ${pair.condition}`;
    const parsed = Market.quotePair(label, `Bid ${pair.bid}¢ · Ask ${pair.ask}¢`);
    if (!parsed) continue;
    if (terms && parsed.threshold !== terms.threshold) {
      conflicts.push('Quote threshold conflicts with About');
      continue;
    }
    const existing = pairs.find(value => value.side === parsed.side);
    if (existing && (existing.bid !== parsed.bid || existing.ask !== parsed.ask
      || existing.threshold !== parsed.threshold)) conflicts.push('Conflicting quotes for one side');
    if (!existing) pairs.push({...parsed,
      thresholdProvenance: pair.thresholdProvenance === 'About' && terms ? 'About' : 'quote'});
  }
  const thresholds = [...new Set(pairs.map(pair => pair.threshold))];
  const threshold = terms?.threshold || (thresholds.length === 1 ? thresholds[0] : null);
  return {
    sourceUrl:o.sourceUrl,
    eventId:o.sourceUrl.split('/').pop(),
    observedAt:timestamp(o.observedAt),
    title,
    window,
    terms,
    threshold,
    thresholdProvenance:terms ? 'About' : threshold ? 'quote' : null,
    roundKey:Market.roundKey(window, threshold, o.sourceUrl),
    exchangeContractId:null,
    labels:publicStrings(o.labels, /^(Yes|No) · \$(?:[\d,.]+|TBD) (?:or above|or below)$/),
    quotes:publicStrings(o.quotes, /^Bid \d+(?:\.\d+)?¢ · Ask \d+(?:\.\d+)?¢$/),
    pairs:conflicts.length ? [] : pairs,
    spotContext:sanitizeSpot(o.spotContext),
    conflicts:[...new Set(conflicts)],
    unknownGaps:[
      ...(!terms ? ['Settlement rules not verified'] : []),
      'Exchange contract identifier unknown',
      'Actual fees and outcome forecast unknown',
    ],
  };
}

function sanitize(record) {
  if (!record || !RECORD_TYPES.has(record.type)) throw Error('invalid record');
  const out = {type:record.type, at:timestamp(record.at)};
  if (record.type === 'observation') {
    out.observation = sanitizeObservation(record.observation);
  } else if (record.type === 'spot') {
    out.spot = sanitizeSpot(record.spot);
    if (!out.spot) throw Error('invalid spot');
  } else if (record.type === 'signal') {
    if (record.action !== 'WAIT') throw Error('only WAIT is enabled');
    out.action = 'WAIT';
    out.method = 'deterministic hold';
    if (/^[a-f0-9]{64}$/.test(record.reference || '')) out.reference = record.reference;
  } else {
    if (!/^[a-f0-9]{64}$/.test(record.reference || '')) throw Error('invalid reference');
    out.reference = record.reference;
    if (record.type === 'user_reported_outcome') {
      if (!['win', 'loss', 'unknown'].includes(record.outcome)) throw Error('invalid outcome');
      out.outcome = record.outcome;
      out.evidence = 'user_reported';
    }
  }
  return out;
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

function snapshot(latest, latestSpot, stopped, logStatus, now) {
  const spot = latestSpot || latest?.spotContext || null;
  const spotAgeMs = spot ? now - Date.parse(spot.observedAt) : null;
  const spotFresh = spotAgeMs !== null && spotAgeMs >= 0 && spotAgeMs < 30000;
  if (!latest) return {
    status:'unavailable', usable:false, collector:stopped ? 'stopped' : 'unknown',
    spotContext:spot, spotStatus:spotFresh ? 'fresh' : spot ? 'stale' : 'unavailable',
    spotAgeMs, logStatus, missing:['event', 'window', 'threshold', 'selected quote'],
  };
  const ageMs = now - Date.parse(latest.observedAt);
  const end = Date.parse(latest.window?.end);
  const start = Date.parse(latest.window?.start);
  const expiry = Math.min(Date.parse(latest.observedAt) + 30000,
    Number.isFinite(end) ? end : Infinity);
  const timely = ageMs >= 0 && ageMs < 30000 && now >= start && now < end
    && Date.parse(latest.observedAt) >= start;
  const selected = latest.pairs.length === 1 ? latest.pairs[0] : null;
  const missing = [
    ...(!latest.window ? ['window'] : []),
    ...(!latest.threshold ? ['threshold'] : []),
    ...(!selected ? ['selected quote'] : []),
    ...(!latest.terms ? ['settlement terms'] : []),
    ...(!spotFresh ? ['fresh spot'] : []),
    ...latest.conflicts,
  ];
  const usable = timely && !stopped && missing.length === 0;
  return {
    status:stopped ? 'unavailable' : !timely ? 'stale' : missing.length ? 'incomplete' : 'fresh',
    usable,
    collector:stopped ? 'stopped' : timely ? 'recent' : 'unconfirmed',
    observedAt:latest.observedAt, ageMs, expiresAt:new Date(expiry).toISOString(),
    eventUrl:latest.sourceUrl, window:latest.window,
    threshold:latest.threshold, thresholdProvenance:latest.thresholdProvenance,
    selectedQuote:selected, terms:latest.terms,
    roundKey:latest.roundKey, exchangeContractId:null,
    spotContext:spot, spotAgeMs,
    spotStatus:spotFresh ? 'fresh' : spot ? 'stale' : 'unavailable',
    logStatus, missing,
  };
}

function remember(set, value) {
  set.add(value);
  if (set.size > 1000) set.delete(set.values().next().value);
}

function createServer({extensionId, logFile, providerEnabled = false, providerKey = '',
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
        collectorPhase:collectorStopped ? 'stopped' : collectorPhase, collectorPhaseAt});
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
    createServer({
      extensionId:process.env.EXTENSION_ID,
      logFile:path.join(__dirname, '..', 'runtime', 'records.jsonl'),
    }).listen(PORT, '127.0.0.1', () => console.log('Collector companion on 127.0.0.1:8765; provider disabled'));
  } catch {
    console.error('Invalid companion configuration');
    process.exitCode = 1;
  }
}

module.exports = {sanitize, parseDecision, createServer, snapshot};
