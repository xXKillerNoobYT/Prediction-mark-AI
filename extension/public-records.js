(function (root) {
  'use strict';
  const Market = typeof module !== 'undefined' ? require('./market.js') : root.Market;
  const RECORD_TYPES = new Set(['observation','spot','signal','acknowledgment','user_reported_outcome','review']);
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
  const title = typeof o.title === 'string'
    && /^BTC 15 min · \d{1,2}:\d{2}\s*(AM|PM)?[–-]\d{1,2}:\d{2}\s*(AM|PM) (EST|EDT)$/.test(o.title)
    ? o.title : null;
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


  const api = {sanitize, sanitizeObservation, sanitizeSpot, snapshot, timestamp};
  if (typeof module !== 'undefined') module.exports = api;
  root.PublicRecords = api;
})(globalThis);
