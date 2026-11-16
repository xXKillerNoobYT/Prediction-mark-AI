'use strict';
const {parseDecision} = require('./decision-parser.cjs');
const {marketFingerprint,quoteStatuses} = require('../extension/public-records.js');
const {validatePng,MAX_IMAGE_BODY} = require('./screenshot.cjs');
const {sideMaximumCents} = require('../extension/estimate.js');

function parseForecast(data) {
  const decision = parseDecision(data);
  const outcome = data.answers?.settlement_yes;
  const strength = data.answers?.strength;
  if (outcome?.type !== 'noul' || !Number.isFinite(outcome.noul)
    || outcome.noul < 0 || outcome.noul > 1 || strength?.type !== 'score'
    || !Number.isFinite(strength.score) || strength.score < 0 || strength.score > 9
    || !Number.isFinite(strength.confidence) || strength.confidence < 0 || strength.confidence > 1
    || !strength.probabilities || Object.keys(strength.probabilities).length !== 10
    || !Array.from({length:10},(_,i)=>String(i)).every(k=>Number.isFinite(strength.probabilities[k])
      && strength.probabilities[k]>=0 && strength.probabilities[k]<=1)
    || Math.abs(Object.values(strength.probabilities).reduce((sum,p)=>sum+p,0)-1)>0.001
    || (data.usage?.input_tokens !== undefined && (!Number.isSafeInteger(data.usage.input_tokens) || data.usage.input_tokens<0))) {
    throw Error('invalid forecast');
  }
  if (!/^(?:~)?typesafe\/jev[-\w.]+$/.test(decision.model)) throw Error('unexpected model');
  return {...decision, probabilityYes:outcome.noul,
    strength:Math.min(10, Math.max(1, Math.round(strength.score) + 1)),
    inputTokens:Number.isSafeInteger(data.usage?.input_tokens) ? data.usage.input_tokens : null};
}

function forecastRequest(packet, image = null) {
  if (packet.schemaVersion !== 'btc-context/v1' || Buffer.byteLength(JSON.stringify(packet)) > 49152) {
    throw Error('invalid context');
  }
  if (image) validatePng(image.dataUrl);
  const request = {
    model:'~typesafe/jev-latest', state:image
      ? [JSON.stringify(packet), {type:'image_url',image_url:{url:image.dataUrl}}] : packet,
    questions:{
      settlement_yes:{type:'noul',
        instructions:'Estimate whether this exact current contract will settle YES at its cutoff, using only this as-of packet. This is an uncalibrated experimental outcome forecast, not certainty.',
        criteria:{true:'The designated contract settlement condition will hold at cutoff.',
          false:'The designated contract settlement condition will not hold at cutoff.'}},
      action:{type:'choice', instructions:'Seek positive expected net profit after trading fees and attributable running costs, rather than maximizing win rate. The operating goal is positive realized net profit across ten consecutive completed quarter-hour windows, including wins, losses, and analysis costs in skipped or unfilled windows. Seek a realistically fillable positive-value entry in every round, including a better price within the window. Avoid unnecessary skipped rounds. Eight good and two promising opportunities per ten rounds is an unverified opportunity hypothesis, not a win probability. A better entry must improve expected net value; do not invent an edge to meet an entry quota. Choose a research recommendation using only actual observed executable asks whose per-side quoteStatus is fresh at this packet asOf, and whose liveQuoteStatus is fresh when that field is supplied. Compare both sides. Lower passive limit prices have conditional value only if filled; their fill probability and adverse selection are unknown. Do not assume a fill or zero expenses. Unknown fees or running costs prevent a verified all-expense profitability claim. Each side has its own immutable observation time; cached stale quotes are historical context only. Labeled derivedQuoteEstimates are reciprocal bid/ask comparison estimates, not observed or executable quotes; they never satisfy entry eligibility or establish liquidity. Do not subtract an ask to invent an opposite ask. WAIT if evidence is stale, incomplete, or insufficient after the labeled fee and margin scenario.',
        criteria:{WAIT:'No supported current entry candidate.', YES:'The actual YES ask supports an experimental entry.',
          NO:'The actual NO ask supports an experimental entry.'}},
      strength:{type:'score', instructions:'Rate research recommendation strength. This rating is not the probability of settlement. Unknown data lowers strength.',
        criteria:['No entry', 'Very weak', 'Weak', 'Tentative', 'Below watch', 'Watch only',
          'Entry candidate', 'Strong candidate', 'Very strong candidate', 'Strongest speculative candidate; no guarantee']},
    },
  };
  request.questions.settlement_yes.instructions+=' decisionMath gives sampled BTC context movement, target gap and time to cutoff. Its crossing proxy and movement bands are uncalibrated zero-drift scenarios, not the final-sixty-second CF BRTI settlement probability. Respect coverage gaps and basis uncertainty; do not convert them into certainty.';
  request.questions.action.instructions+=' YES or NO supports new exposure on that side, including buying more of an existing position; WAIT blocks both new buys and buying more. Closing an existing position is assessed separately. Use decisionMath to distinguish the likely context side, cheapest contract and higher conditional net value. Buy, hold, close and switch figures are hypothetical per-contract comparisons, not positions or realized profit. Ten-window projections charge running costs in skipped windows too. Unknown expenses remain unknown; lower passive prices and best entry timing require fill-aware evidence. These inputs do not override entry eligibility or freshness checks.';
  request.questions.strength.instructions+=' Keep action confidence separate from settlement probability and coverage. Never raise a score to meet an opportunity quota.';
  if (Buffer.byteLength(JSON.stringify(request)) > MAX_IMAGE_BODY + 49152) throw Error('request budget exceeded');
  return request;
}

async function requestForecast(packet, key, signal, fetchImpl = globalThis.fetch, image = null) {
  try {
    const response = await fetchImpl('https://openrouter.ai/api/alpha/decisions', {
      method:'POST', headers:{'Content-Type':'application/json', Authorization:'Bearer ' + key},
      body:JSON.stringify(forecastRequest(packet, image)), signal,
    });
    if (!response.ok) throw Error('unavailable');
    const reader = response.body.getReader();
    const chunks = []; let total = 0;
    while (true) {
      const part = await reader.read(); if (part.done) break;
      total += part.value.length;
      if (total > 32768) { await reader.cancel(); throw Error('too large'); }
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(total); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return parseForecast(JSON.parse(new TextDecoder().decode(bytes)));
  } catch { throw Error('provider unavailable or invalid response'); }
}

function recommendation(result, packet, eligibility) {
  eligibility = eligibility || {state:packet.current.entryState || 'unknown', hold:packet.current.entryHold !== false};
  const side = result.choice === 'YES' || result.choice === 'NO' ? result.choice : null;
  const perSide = quoteStatuses(packet.current.observation,Date.parse(packet.asOf));
  const freshPairs = (packet.current.observation?.pairs || []).filter(value=>perSide[value.side]?.status==='fresh'
    &&(!packet.current.liveQuoteStatus||packet.current.liveQuoteStatus[value.side]?.status==='fresh'));
  const pair = freshPairs.find(value => value.side === side);
  const max = sideMaximumCents(result.probabilityYes,side);
  const base = {action:'WAIT', strength:result.strength, side:null, limitCents:null,
    method:'jev-noul-v1', uncalibrated:true, executionEnabled:false,
    reasons:['2¢ opening fee and 3¢ margin are hypothetical', 'Luna hold and execution restrictions unchanged'],reasonCodes:[]};
  if (eligibility.state !== 'none' || eligibility.hold !== false) {
    return {...base, reasons:['Round entry eligibility is held, filled, or unknown', ...base.reasons],
      reasonCodes:[eligibility.state === 'filled' ? 'entry_already' : eligibility.state !== 'none' ? 'entry_unknown' : 'entry_hold']};
  }
  const ranked = freshPairs.filter(value=>Number.isFinite(value.ask))
    .map(value=>({side:value.side, edge:(value.side==='YES'?result.probabilityYes:1-result.probabilityYes)*100-2-value.ask}))
    .sort((a,b)=>b.edge-a.edge);
  base.comparison = ranked.length > 1 ? 'both fresh observed asks' : 'partial; opposite ask unknown or stale';
  if (ranked.length > 1 && ranked[0].side !== side) {
    return {...base, reasons:['Action conflicts with the higher observed scenario net value', ...base.reasons],reasonCodes:['better_scenario_other_side']};
  }
  if (!packet.current.usable || !pair || result.choice === 'WAIT' || max === null || max < pair.ask) {
    return {...base, reasons:['Missing executable quote or insufficient scenario value', ...base.reasons],reasonCodes:[
      ...(!packet.current.usable ? ['incomplete'] : []),...(!pair ? ['missing_quotes'] : []),
      ...(result.choice === 'WAIT' ? ['model_wait'] : []),...(max === null ? ['no_positive_maximum'] : []),
      ...(pair && max !== null && max < pair.ask ? ['ask_above_maximum'] : [])]};
  }
  if (result.strength < 6) return {...base, reasons:['Strength below watch threshold', ...base.reasons],reasonCodes:['strength_below_watch']};
  if (result.strength === 6) return {...base, watchSide:side, watchLimitCents:max,reasonCodes:['strength_watch']};
  return {...base, action:'BUY ' + side, side, limitCents:max};
}
function fingerprint(packet) {
  const o = packet.current.observation;
  return marketFingerprint(o, packet.current.spotContext);
}
module.exports = {parseForecast, forecastRequest, requestForecast, recommendation, fingerprint};
