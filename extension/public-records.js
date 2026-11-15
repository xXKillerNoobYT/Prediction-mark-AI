(function (root) {
  'use strict';
  const Market = typeof module !== 'undefined' ? require('./market.js') : root.Market;
  const RECORD_TYPES = new Set(['observation','spot','signal','forecast','acknowledgment','user_reported_outcome','review']);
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
  if (record.evidenceReceivedAt) out.evidenceReceivedAt = timestamp(record.evidenceReceivedAt);
  if (record.type === 'observation') {
    out.observation = sanitizeObservation(record.observation);
  } else if (record.type === 'spot') {
    out.spot = sanitizeSpot(record.spot);
    if (!out.spot) throw Error('invalid spot');
  } else if (record.type === 'forecast') {
    const f = record.forecast;
    if (!f || !/^[a-f0-9]{64}$/.test(record.reference || '')
      || !Number.isFinite(f.probabilityYes) || f.probabilityYes < 0 || f.probabilityYes > 1
      || !Number.isFinite(f.actionConfidence) || f.actionConfidence < 0 || f.actionConfidence > 1
      || !Number.isInteger(f.strength) || f.strength < 1 || f.strength > 10
      || !/^(?:~)?typesafe\/jev[-\w.]+$/.test(f.model || '')
      || !/^[a-f0-9]{64}$/.test(f.inputHash || '')
      || !Number.isFinite(f.reportedCost) || f.reportedCost < 0) throw Error('invalid forecast');
    const input = sanitizeObservation(f.inputObservation);
    const inputAsOf = timestamp(f.inputAsOf);
    if (!input.roundKey || input.roundKey !== f.roundKey || Date.parse(inputAsOf) > Date.parse(out.at)
      || Date.parse(input.observedAt) > Date.parse(inputAsOf)) throw Error('invalid forecast binding');
    const r = f.recommendation;
    if (!r || !['WAIT','BUY YES','BUY NO'].includes(r.action)) throw Error('invalid recommendation');
    const limit = value => Number.isInteger(value) && value >= 1 && value <= 99 ? value : null;
    const recommendation = {action:r.action, strength:f.strength,
      side:r.action === 'WAIT' ? null : r.action.slice(4),
      limitCents:r.action === 'WAIT' ? null : limit(r.limitCents),
      method:'jev-noul-v1', uncalibrated:true, executionEnabled:false,
      reasons:['2¢ opening fee and 3¢ margin are hypothetical', 'No financial execution']};
    if (r.action !== 'WAIT' && (recommendation.limitCents === null || f.strength < 7)) throw Error('invalid entry candidate');
    if (f.strength === 6 && ['YES','NO'].includes(r.watchSide)) {
      recommendation.watchSide = r.watchSide; recommendation.watchLimitCents = limit(r.watchLimitCents);
    }
    let image = null;
    if (f.image) {
      const value = f.image;
      const capturedAt = timestamp(value.capturedAt);
      if (value.kind !== 'about-settlement-terms' || !/^[a-f0-9]{64}$/.test(value.imageHash || '')
        || value.roundKey !== input.roundKey || value.sourceUrl !== input.sourceUrl
        || !Number.isInteger(value.width) || value.width < 256 || value.width > 1024
        || !Number.isInteger(value.height) || value.height < 256 || value.height > 1024
        || value.width * value.height < 78400 || !Number.isInteger(value.bytes)
        || value.bytes < 1 || value.bytes > 512 * 1024
        || Date.parse(capturedAt) > Date.parse(inputAsOf) || Date.parse(capturedAt) < Date.parse(input.window?.start)
        || typeof f.researchOnly !== 'boolean') throw Error('invalid forecast image binding');
      image = {kind:value.kind,imageHash:value.imageHash,capturedAt,roundKey:input.roundKey,
        sourceUrl:input.sourceUrl,width:value.width,height:value.height,bytes:value.bytes};
      if (f.researchOnly && recommendation.action !== 'WAIT') throw Error('image research cannot authorize entry');
    } else if (f.researchOnly) throw Error('image required for research');
    const expiresAt = new Date(Math.min(Date.parse(input.observedAt)+30000,
      Date.parse(input.spotContext?.observedAt)+30000, Date.parse(input.window?.end),
      f.expiresAt === undefined ? Infinity : Date.parse(timestamp(f.expiresAt)),
      image ? Date.parse(image.capturedAt)+15000 : Infinity)).toISOString();
    out.reference = record.reference;
    out.forecast = {kind:'uncalibrated', method:'jev-noul-v1', probabilityYes:f.probabilityYes,
      actionConfidence:f.actionConfidence, strength:f.strength, model:f.model,
      inputTokens:Number.isSafeInteger(f.inputTokens) && f.inputTokens >= 0 ? f.inputTokens : null,
      reportedCost:f.reportedCost, inputAsOf, inputHash:f.inputHash, inputObservation:input,
      inputFingerprint:JSON.stringify({roundKey:input.roundKey,threshold:input.threshold,
        terms:input.terms,pairs:input.pairs,spotPrice:input.spotContext?.price}),
      roundKey:input.roundKey, expiresAt, recommendation,
      ...(image ? {image,researchOnly:f.researchOnly} : {})};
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

function marketFingerprint(observation, spot) {
  return JSON.stringify({roundKey:observation?.roundKey,threshold:observation?.threshold,
    terms:observation?.terms,pairs:observation?.pairs,spotPrice:spot?.price});
}


  const api = {sanitize, sanitizeObservation, sanitizeSpot, snapshot, timestamp, marketFingerprint};
  if (typeof module !== 'undefined') module.exports = api;
  root.PublicRecords = api;
})(globalThis);
