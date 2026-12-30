'use strict';

const {sanitizeObservation, sanitizeSpot, snapshot,quoteStatuses} = require('../extension/public-records.js');
const {quoteScenarios}=require('../extension/estimate.js');
const {buildDecisionMath}=require('./decision-math.cjs');
const {fitContextBudget}=require('./context-budget.cjs');

function coverage(values, field = 'observedAt') {
  const times = values.map(value => value[field]).filter(Boolean).sort();
  return {sampleCount:times.length, from:times[0] || null, to:times.at(-1) || null,
    complete:false, backfill:'unknown'};
}

function createHistory() {
  const spotVersions = new Map();
  const minuteIndex = new Map();
  const rounds = new Map();
  const forecasts = [];
  const outcomes = [];
  let legacyAvailabilityCount = 0;
  function ingest(record, receivedAt = new Date().toISOString()) {
    const knownAt = record.evidenceReceivedAt || receivedAt;
    if (!record.evidenceReceivedAt) legacyAvailabilityCount++;
    if (record.type === 'observation') {
      const o = sanitizeObservation(record.observation);
      {
        const key = o.roundKey || 'unknown|' + o.sourceUrl;
        if (o.roundKey) rounds.delete('unknown|' + o.sourceUrl);
        let round = rounds.get(key);
        if (!round) {
          round = {roundKey:key, window:o.window, threshold:o.threshold, scans:new Map()};
          rounds.set(key, round);
        }
        const id = o.sourceUrl + '|' + o.observedAt;
        if (!round.scans.has(id)) {
          round.scans.set(id, {observedAt:o.observedAt, evidenceReceivedAt:knownAt,
            complete:snapshot(o, o.spotContext, false, 'unknown', Date.parse(knownAt)).usable});
          if (round.scans.size > 2000) round.scans.delete(round.scans.keys().next().value);
        }
        if (rounds.size > 11) {
          const oldest = [...rounds.values()].sort((a,b)=>(Date.parse(a.window?.end)||Infinity)-(Date.parse(b.window?.end)||Infinity))[0];
          rounds.delete(oldest.roundKey);
        }
      }
      if (o.spotContext) addSpot(o.spotContext, knownAt);
    }
    if (record.type === 'spot') addSpot(record.spot, knownAt);
    if (record.type === 'forecast') {
      forecasts.push({...record, evidenceReceivedAt:knownAt});
      if (forecasts.length > 100) forecasts.shift();
    }
    if (record.type === 'user_reported_outcome') {
      outcomes.push({...record, evidenceReceivedAt:knownAt});
      if (outcomes.length > 200) outcomes.shift();
    }
  }
  function addSpot(value, knownAt) {
    const spot = sanitizeSpot(value);
    if (!spot) return;
    const versions = spotVersions.get(spot.observedAt) || [];
    if (!versions.some(item => item.price === spot.price)) versions.push({...spot, evidenceReceivedAt:knownAt});
    spotVersions.set(spot.observedAt, versions.slice(0, 3));
    const minute = Math.floor(Date.parse(spot.observedAt) / 60000) * 60000;
    if (!minuteIndex.has(minute)) minuteIndex.set(minute, new Set());
    minuteIndex.get(minute).add(spot.observedAt);
    if (spotVersions.size > 3600) {
      const oldest = [...spotVersions.keys()].sort()[0];
      spotVersions.delete(oldest);
      const bucket = Math.floor(Date.parse(oldest) / 60000) * 60000;
      minuteIndex.get(bucket)?.delete(oldest);
      if (!minuteIndex.get(bucket)?.size) minuteIndex.delete(bucket);
    }
  }
  function availableSamples(asOf) {
    const values = [], conflicts = [];
    const from = asOf - 3600000;
    for (const [observedAt, versions] of spotVersions) {
      const time = Date.parse(observedAt);
      if (time > asOf || time < from) continue;
      const available = versions.filter(item => Date.parse(item.evidenceReceivedAt) <= asOf);
      if (!available.length) continue;
      if (new Set(available.map(item=>item.price)).size > 1) { conflicts.push(observedAt); continue; }
      const selected = available.slice().sort((a,b)=>Date.parse(a.evidenceReceivedAt)-Date.parse(b.evidenceReceivedAt))[0];
      values.push({...selected, priceUsd:Number(selected.price.replace(/[$,]/g,''))});
    }
    values.sort((a,b)=>Date.parse(a.observedAt)-Date.parse(b.observedAt));
    return {values, conflicts};
  }
  function bars(samples, resolutionSeconds, from) {
    const buckets = new Map();
    for (const sample of samples) {
      const time = Date.parse(sample.observedAt);
      if (time < from) continue;
      const key = Math.floor(time / (resolutionSeconds * 1000)) * resolutionSeconds * 1000;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(sample);
    }
    return [...buckets].map(([time, values])=>({at:new Date(time).toISOString(),
      open:values[0].priceUsd, high:Math.max(...values.map(item=>item.priceUsd)),
      low:Math.min(...values.map(item=>item.priceUsd)), close:values.at(-1).priceUsd,
      n:values.length, firstObservedAt:values[0].observedAt, lastObservedAt:values.at(-1).observedAt,
      evidenceReceivedAt:values.map(item=>item.evidenceReceivedAt).sort().at(-1)}));
  }
  function packet(current, spot, now, options = {}) {
    const asOf = new Date(now).toISOString();
    const observationAge=options.observationMaxAgeMs;
    const evidenceAge=observationAge??4999;
    const safe = current ? sanitizeObservation(current,evidenceAge) : null;
    const safeSpot=sanitizeSpot(spot,evidenceAge);
    const status = snapshot(safe, safeSpot, !!options.stopped, 'unknown', now,observationAge);
    const round = rounds.get(safe?.roundKey || 'unknown|' + safe?.sourceUrl);
    const recentScans = round ? [...round.scans.values()]
      .filter(item=>Date.parse(item.observedAt)<=now && Date.parse(item.evidenceReceivedAt)<=now)
      .sort((a,b)=>Date.parse(a.evidenceReceivedAt)-Date.parse(b.evidenceReceivedAt)).slice(-10) : [];
    const incomplete = recentScans.filter(item=>!item.complete).length;
    const threshold = Number.isInteger(options.missingScanThreshold) && options.missingScanThreshold >= 1
      && options.missingScanThreshold <= 10 ? options.missingScanThreshold : 2;
    const {values:samples, conflicts} = availableSamples(now);
    const prior = [...rounds.values()].filter(item=>item.roundKey!==safe?.roundKey && Date.parse(item.window?.end)<=now)
      .sort((a,b)=>Date.parse(a.window.end)-Date.parse(b.window.end)).slice(-10).map(item=>{
        const scans = [...item.scans.values()].filter(scan=>Date.parse(scan.observedAt)<=now && Date.parse(scan.evidenceReceivedAt)<=now);
        return {roundKey:item.roundKey, window:item.window, threshold:item.threshold,
          coverage:coverage(scans), incompleteScans:scans.filter(scan=>!scan.complete).length};
      }).filter(item=>item.coverage.sampleCount);
    const originalForecasts = forecasts.filter(item=>Date.parse(item.at)<=now && Date.parse(item.evidenceReceivedAt)<=now)
      .slice(-10).map(item=>({reference:item.reference, issuedAt:item.at, evidenceReceivedAt:item.evidenceReceivedAt,
        roundKey:item.forecast.roundKey, probabilityYes:item.forecast.probabilityYes,
        kind:item.forecast.kind, method:item.forecast.method, recommendation:item.forecast.recommendation,
        inputAsOf:item.forecast.inputAsOf, inputHash:item.forecast.inputHash}));
    const laterOutcomes = outcomes.filter(item=>Date.parse(item.at)<=now && Date.parse(item.evidenceReceivedAt)<=now)
      .slice(-20).map(item=>({reference:item.reference, reportedAt:item.at, evidenceReceivedAt:item.evidenceReceivedAt,
        outcome:item.outcome, evidence:item.evidence}));
    const lastMinute = samples.filter(item=>Date.parse(item.observedAt)>=now-60000);
    const result = {
      schemaVersion:'btc-context/v1', asOf,
        current:{observation:safe, spotContext:safeSpot, status:status.status,
          liveQuoteStatus:observationAge===undefined?quoteStatuses(safe,now,5000):quoteStatuses(safe,now,observationAge,true),
          liveQuoteFreshnessMs:observationAge===undefined?5000:observationAge,
          derivedQuoteEstimates:Object.entries(quoteScenarios(safe,now,{maxAgeMs:5000,preferImpliedWhenStale:true})).filter(([,q])=>q?.implied).map(([side,q])=>({
            side,bidCents:q.bid,askCents:q.ask,estimated:true,executable:false,liquidity:'unknown',
            sourceSide:q.sourceSide,sourceObservedAt:q.observedAt,sourceProvenance:q.provenance,
            method:'binary-dollar-reciprocal-v1',meaning:'Comparison estimate only; actual fees and executable availability unknown'})),
        usable:status.usable,liveUsable:status.liveUsable,liveMissing:status.liveMissing||status.missing,
        missing:status.missing,quoteStatus:status.quoteStatus,selectedSide:safe?.selectedSide ?? null,
        legend:{status:'unavailable; safe public DOM provenance unverified',current:null,
          todayRange:null,range52Week:null,rolling24hRange:null,quote:null,volume24h:null},
        units:{quote:'US cents per contract', spot:'USD per BTC'}},
      decisionMath:buildDecisionMath({observation:safe,spot,samples,now,costs:options.decisionCosts}),
      priceHistory:{feed:'Robinhood crypto/BTC context; not settlement proof',
        resolution:'observed scrapes, not exchange ticks', coverage:coverage(samples),
        lastMinuteSamples:lastMinute,
        fiveMinuteShortBars:{resolutionSeconds:15, kind:'scrape-derived OHLC, partial', values:bars(samples,15,now-300000)},
        hourMinuteBars:{resolutionSeconds:60, kind:'scrape-derived OHLC, partial', values:bars(samples,60,now-3600000)},
        todaySummary:{status:'Only retained-hour evidence available; no full-day regime claim'},
        ambiguousSpotTimestamps:conflicts},
      roundHistory:{priorObservedRounds:prior, consecutiveCoverage:'not established; gaps may exist',
        forecastsAtIssuance:originalForecasts, laterOutcomes,
        similarCases:{requested:6, values:[], status:'No similarity method or verified balanced sample available'}},
      strategyLessons:{version:'experimental-jev-noul-v1', rules:['Only actual executable quotes',
        'Outcome Noul is uncalibrated; action confidence is separate', 'One-contract preview; no execution'],
        objective:{metric:'realized trading profit after trading fees',operatingExpense:'Jev development and running expense reported separately',allInMetric:'trading profit minus attributable Jev expense',windowRounds:10,
          denominator:'consecutive completed 15-minute windows, including skipped and unfilled rounds',
          entryCoverageTarget:'seek a realistically executable positive-value opportunity in every round',
          opportunityHypothesis:'eight good and two promising opportunities per ten rounds; unverified',profitabilityVerified:false,
          missing:['verified execution cash flows','actual trading fees','complete ten-round trading accounting'],allInMissing:['complete running-cost allocation']},
        lessons:[], changes:[], status:'No verified lesson updates available',
        assumptions:{openingFeeCents:2, marginCents:3, kind:'hypothetical; actual fees unknown'}},
      archiveTargets:{hourExchangeTicks:'not collected; scrape samples are not exchange ticks',
        dayMinuteBars:'Only available retained samples; full-day backfill unknown',
        monthDailyBars:'not collected; backfill unknown', yearWeeklyBars:'not collected; backfill unknown',
        top100WinnersAndLosers:'Net results/ranking unavailable; not resent as representative evidence',
        logCapacity:'Append-only 10 MiB machine segments; at most 32 additional segments, bounded archive read, explicit capacity failure; no overwrite'},
      evidenceAvailability:{legacyRecordsKnownOnlyAtRestore:legacyAvailabilityCount},
      incompleteScans:{roundKey:safe?.roundKey || null, numerator:incomplete,
        denominator:recentScans.length, windowLimit:10, threshold, thresholdReached:incomplete>=threshold},
      screenshot:{optedIn:options.screenshotEnabled===true, available:false,
        requested:options.screenshotEnabled===true && incomplete>=threshold,
        reason:'Safe public-region capture not verified; no image captured or sent'},
    };
    result.priceHistory.lastMinuteCoverage = coverage(result.priceHistory.lastMinuteSamples);
    result.packetBudget = {maxBytes:49152, serializedBytes:Buffer.byteLength(JSON.stringify(result)),
      targetTokenRange:[5000,10000], measuredTokens:null,
      note:'Useful-context target only; no padding or unmeasured token-count claim'};
    return fitContextBudget(result);
  }
  return {ingest, packet};
}
module.exports = {createHistory};
