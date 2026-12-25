'use strict';
const {parseDecision} = require('./decision-parser.cjs');
const {activeCheckpoint,forecastStats} = require('./btc-cycles.cjs');
const {marketFingerprint,quoteStatuses,snapshot,sanitizeObservation,sanitizeSpot,sanitizeStrengthEvidence,researchEntryAllowed} = require('../extension/public-records.js');
const {validatePng,MAX_IMAGE_BODY} = require('./screenshot.cjs');
const {sideMaximumCents} = require('../extension/estimate.js');
const {fitContextBudget,MAX_CONTEXT_BYTES} = require('./context-budget.cjs');

function parseForecast(data) {
  const decision = parseDecision(data);
  const outcome = data.answers?.settlement_yes;
  const strength = data.answers?.strength;
  if (outcome?.type !== 'noul' || !Number.isFinite(outcome.noul)
    || outcome.noul < 0 || outcome.noul > 1 || strength?.type !== 'score'
    || (data.usage?.input_tokens !== undefined && (!Number.isSafeInteger(data.usage.input_tokens) || data.usage.input_tokens<0))) {
    throw Error('invalid forecast');
  }
  if (!/^(?:~)?typesafe\/jev[-\w.]+$/.test(decision.model)) throw Error('unexpected model');
  const strengthEvidence=sanitizeStrengthEvidence(strength);
  return {...decision, probabilityYes:outcome.noul,
    strength:Math.min(10, Math.max(1, Math.round(strength.score) + 1)),
    strengthEvidence,
    inputTokens:Number.isSafeInteger(data.usage?.input_tokens) ? data.usage.input_tokens : null};
}

function publicFields(value, keys) {
  return value && Object.fromEntries(keys.filter(key=>Object.hasOwn(value,key)).map(key=>[key,value[key]]));
}

function sanitizeMatchedPayouts(value, asOf) {
  const checkedAt=value?.checkedAt;
  if(!Number.isSafeInteger(checkedAt)||checkedAt<=0||!Number.isFinite(asOf)
    ||checkedAt>asOf||asOf-checkedAt>=900000)return null;
  function windowCounts(row,limit){
    const {wins,losses,coverage}=row??{};
    if(!Number.isSafeInteger(wins)||wins<0||!Number.isSafeInteger(losses)||losses<0
      ||wins+losses>limit||!['complete','partial'].includes(coverage))return null;
    return {wins,losses,coverage};
  }
  const last14Days=windowCounts(value.last14Days,14*96+1);
  const latest100=windowCounts(value.latest100,100);
  const empty=value.last14Days===undefined&&value.latest100===undefined;
  if(!empty&&(!last14Days||!latest100))return null;
  const result=empty?{checkedAt}:{checkedAt,last14Days,latest100};
  const {index,payoutProbability}=value.interval??{};
  if(Number.isInteger(index)&&index>=0&&index<30&&Number.isFinite(payoutProbability)
    &&payoutProbability>=0&&payoutProbability<=1
    &&(payoutProbability===.5||latest100&&(latest100.wins+latest100.losses)>0)){
    result.interval={index,payoutProbability};
  }
  return empty&&!result.interval?null:result;
}

function payoutSummary(row){
  if(!row)return {wins:null,losses:null,sample:null,actualRate:null,coverage:'unknown'};
  const {wins,losses,coverage}=row,sample=wins+losses;
  return {wins,losses,sample,actualRate:sample?wins/sample:null,coverage};
}

function forecastState(packet, matchedPayouts=packet?.matchedPayouts) {
  if (packet?.schemaVersion !== 'btc-context/v1' || !packet.current
    || Buffer.byteLength(JSON.stringify(packet)) > MAX_CONTEXT_BYTES) {
    throw Error('invalid context');
  }
  const current=packet.current,math=packet.decisionMath;
  const observation=current.observation?sanitizeObservation(current.observation):null;
  const spotContext=sanitizeSpot(current.spotContext);
  const asOf=Date.parse(packet.asOf);
  const market=snapshot(observation,spotContext,false,'unknown',asOf);
  const checkpoint=activeCheckpoint(Date.parse(observation?.window?.end)-asOf);
  const chart=current.liveUsable===true && market.liveUsable && checkpoint!==null
    && packet.btcCycleStats?.secondsLeft===checkpoint ? packet.btcCycleStats : null;
  const payouts=sanitizeMatchedPayouts(matchedPayouts,asOf);
  const matched={last14Days:payoutSummary(payouts?.last14Days),latest100:payoutSummary(payouts?.latest100)};
  let entryIntervalEstimate;
  if(payouts?.interval){
    const start=Date.parse(observation?.window?.start),end=Date.parse(observation?.window?.end);
    const index=Math.floor((asOf-start)/30000);
    if(end-start===900000&&asOf>=start&&asOf<end&&index===payouts.interval.index){
      entryIntervalEstimate=payouts.interval;
    }
  }
  const state={
    schemaVersion:packet.schemaVersion,asOf:packet.asOf,
    ...forecastStats(chart),
    current:{
      ...publicFields(current,['status','usable','liveUsable','liveMissing','missing','liveQuoteFreshnessMs','selectedSide','units']),
      observation,spotContext,
      quoteStatus:market.quoteStatus,
      ...(current.liveQuoteStatus?{liveQuoteStatus:quoteStatuses(observation,asOf,5000)}:{}),
      derivedQuoteEstimates:current.derivedQuoteEstimates?.map(value=>publicFields(value,['side','bidCents','askCents',
        'estimated','executable','liquidity','sourceSide','sourceObservedAt','sourceProvenance','method','meaning'])),
    },
    // Decision math contains computed statistics and hypothetical scenarios, with no source rows.
    ...(math?{decisionMath:{
      ...publicFields(math,['schemaVersion','roundKey','asOf','units','round','probability','costs','sides','comparison',
        'skippedWindowProjection','limitations']),
      movement:publicFields(math.movement,['status','coverage','volatility','speed','currentBand','remainingTimeBins']),
    }}:{}),
    candidateFacts:publicFields(packet.candidateFacts,['asOf','secondsToCutoff','contextRelation','movementStatus','coveredSeconds',
      'conditionalContextProxy','settlementProbability','fillProbability','profitabilityVerified']),
    planningCostBasis:publicFields(packet.planningCostBasis,['declaredSettlementFeeCents','effectiveSettlementFeeCents',
      'minimumExitReserveCents','basis','actualFeeStatus']),
    matchedPayouts:matched,
    ...(entryIntervalEstimate?{entryIntervalEstimate}:{}),
    screenshot:packet.screenshot?.metadata?publicFields(packet.screenshot,
      ['optedIn','available','reason','metadata','scope','researchOnly']):undefined,
  };
  return fitContextBudget({...state,packetBudget:{maxBytes:MAX_CONTEXT_BYTES,serializedBytes:0}});
}

function forecastRequest(packet, image = null, matchedPayouts) {
  const state=forecastState(packet,matchedPayouts);
  if (image) validatePng(image.dataUrl);
  const request = {
    model:'~typesafe/jev-latest', state:image
      ? [JSON.stringify(state), {type:'image_url',image_url:{url:image.dataUrl}}] : state,
    questions:{
      settlement_yes:{type:'noul',
        instructions:'Estimate whether this exact current contract will settle YES at its cutoff, using only this as-of packet. This is an uncalibrated experimental outcome forecast, not certainty.',
        criteria:{true:'The designated contract settlement condition will hold at cutoff.',
          false:'The designated contract settlement condition will not hold at cutoff.'}},
      action:{type:'choice', instructions:'Seek positive expected trading profit after trading fees, rather than maximizing win rate. Jev development and operating expense is accounted separately and must not veto an otherwise positive trading-fee edge. Also report all-in net after Jev expense. The operating comparison spans ten consecutive completed quarter-hour windows, including wins, losses and unfilled windows. Seek a realistically fillable positive-value entry in every round, including a better price within the window. Avoid unnecessary skipped rounds. Eight good and two promising opportunities per ten rounds is an unverified opportunity hypothesis, not a win probability. A better entry must improve expected net value; do not invent an edge to meet an entry quota. Choose a research recommendation using only actual observed executable asks whose per-side askStatus is fresh in quoteStatus at this packet asOf, and whose askStatus in liveQuoteStatus is fresh when that field is supplied. A partial book can contain a fresh actual ask or bid. A missing ask cannot support entry, and a missing bid does not establish a spread or midpoint. Compare both sides. Lower passive limit prices have conditional value only if filled; their fill probability and adverse selection are unknown. Do not assume a fill or zero expenses. Unknown trading fees prevent a verified trading-profit claim. Unknown Jev expense prevents an all-in result claim, while leaving the trading-only calculation separate. Each side has its own immutable observation time; cached stale quotes are historical context only. Labeled derivedQuoteEstimates are reciprocal bid/ask comparison estimates, not observed or executable quotes; they never satisfy entry eligibility or establish liquidity. Do not subtract an ask to invent an opposite ask. WAIT if evidence is stale, incomplete, or insufficient after the labeled fee and margin scenario.',
        criteria:{WAIT:'No supported current entry candidate.', YES:'The actual YES ask supports an experimental entry.',
          NO:'The actual NO ask supports an experimental entry.'}},
      strength:{type:'score', instructions:'Rate research recommendation strength. This rating is not the probability of settlement. Unknown data lowers strength.',
        criteria:['No entry', 'Very weak', 'Weak', 'Tentative', 'Below watch', 'Watch only',
          'Entry candidate', 'Strong candidate', 'Very strong candidate', 'Strongest speculative candidate; no guarantee']},
    },
  };
  request.questions.settlement_yes.instructions+=' decisionMath gives sampled BTC context movement, target gap and time to cutoff. Its crossing proxy and movement bands are uncalibrated zero-drift scenarios, not the final-sixty-second CF BRTI settlement probability. Respect coverage gaps and basis uncertainty; do not convert them into certainty.';
  if(state.btcCycleStats) request.questions.settlement_yes.instructions+=
    ' Use both btcCycleStats rates as context for the current event-price side at the latest elapsed secondsLeft checkpoint. '+
    'crossPercent estimates a later move across the target, including reversals. winPercent estimates how often that side finishes ahead on the event display. For NO it estimates a NO close. '+
    'These rates need not sum to 100. Counts are rolling window sizes. Neither rate measures official settlement probability or authorizes entry.';
  request.questions.settlement_yes.instructions+=' Treat matchedPayouts as historical context only. Respect sample size and coverage. entryIntervalEstimate.payoutProbability is a rolling estimate from 0 to 1 of a winning payout across both entry sides in this half-minute since market open, indexed from zero. Neither metric establishes the current YES probability, a fill, realized profit, expected net value or permission to enter.';
  request.questions.action.instructions+=' YES or NO identifies a supported hypothetical entry or additional-exposure scenario. WAIT means this recommendation does not support either scenario. These labels are analytical outputs, not execution permissions. Closing an existing position is assessed separately. Use decisionMath to distinguish the likely context side, cheapest contract and higher conditional net value. Buy, hold, close and switch figures are hypothetical per-contract comparisons, not positions or realized profit. Ten-window all-in projections charge Jev expense in skipped windows too, separately from trading profit. Unknown expenses remain unknown; lower passive prices and best entry timing require fill-aware evidence. These inputs do not override entry eligibility or freshness checks.';
  request.questions.strength.instructions+=' Keep action confidence separate from settlement probability and coverage. Jev development and operating expense does not lower trading strength; trading-fee and settlement uncertainty still matter. Never raise a score to meet an opportunity quota.';
  for (const question of Object.values(request.questions)) question.instructions="Use the supplied numerical facts and scenario math to return research recommendations, strategic strength and uncertainty. Your outputs are advisory: they do not decide whether a transaction occurs, authorize transactions or place orders. A separate application controls any subsequent action. "+question.instructions;
  if (Buffer.byteLength(JSON.stringify(request)) > MAX_IMAGE_BODY + MAX_CONTEXT_BYTES) throw Error('request budget exceeded');
  return request;
}

const FAILURE_CODES=new Set(['provider_authentication_required','provider_payment_required','provider_access_denied','provider_request_rejected',
  'provider_rate_limited','provider_server_unavailable','provider_network_unavailable','provider_timeout','provider_response_invalid',
  'archive_append_failed','forecast_processing_failed']);
class ForecastFailure extends Error {
  constructor(code, {retryAfterAt=null,reportedCost=null}={}) {
    const safeCode=FAILURE_CODES.has(code)?code:'forecast_processing_failed';
    super(safeCode); this.name='ForecastFailure'; this.code=safeCode;
    this.retryAfterAt=Number.isFinite(retryAfterAt)&&retryAfterAt>=0&&retryAfterAt<=8640000000000000?retryAfterAt:null;
    this.reportedCost=Number.isFinite(reportedCost)&&reportedCost>=0?reportedCost:null;
  }
}
function responseFailure(status,retryAfterAt=null,reportedCost=null) {
  const code=status===401?'provider_authentication_required':status===402?'provider_payment_required'
    :status===403?'provider_access_denied':status===429?'provider_rate_limited'
    :status===408?'provider_timeout':status>=500?'provider_server_unavailable':'provider_request_rejected';
  return new ForecastFailure(code,{retryAfterAt,reportedCost});
}
function retryAfter(response,at) {
  const value=response.headers?.get?.('retry-after');
  if(typeof value!=='string'||value.length>128)return null;
  const seconds=/^\d+(?:\.\d+)?$/.test(value.trim())?Number(value):null;
  const deadline=seconds===null?Date.parse(value):at+seconds*1000;
  return Number.isFinite(deadline)&&deadline>at&&deadline<=8640000000000000?deadline:null;
}
function releaseResponse(response) {try{Promise.resolve(response.body?.cancel?.()).catch(()=>{});}catch{}}
function forecastIo(operation,signal,discard=()=>{}) {
  return new Promise((resolve,reject)=>{
    let settled=false;
    const detach=()=>signal?.removeEventListener('abort',abort);
    const abandon=value=>{try{discard(value);}catch{}};
    const abort=()=>{if(settled)return;settled=true;detach();abandon();reject(new ForecastFailure('provider_timeout'));};
    if(signal?.aborted){abort();return;}
    signal?.addEventListener('abort',abort,{once:true});
    let pending;
    try{pending=operation();}catch(error){settled=true;detach();reject(error);return;}
    Promise.resolve(pending).then(value=>{
      if(settled||signal?.aborted){abort();abandon(value);return;}
      settled=true;detach();resolve(value);
    },error=>{if(settled)return;settled=true;detach();reject(error);});
  });
}
async function requestForecast(packet, key, signal, fetchImpl = globalThis.fetch, image = null, now=Date.now, matchedPayouts) {
  let body;
  try{body=JSON.stringify(forecastRequest(packet,image,matchedPayouts));}
  catch{throw new ForecastFailure('provider_request_rejected');}
  let response;
  try {
    response = await forecastIo(()=>fetchImpl('https://openrouter.ai/api/alpha/decisions', {
      method:'POST', headers:{'Content-Type':'application/json', Authorization:'Bearer ' + key},
      body, signal,
    }),signal,releaseResponse);
  }catch{throw new ForecastFailure(signal?.aborted?'provider_timeout':'provider_network_unavailable');}
  if(signal?.aborted){releaseResponse(response);throw new ForecastFailure('provider_timeout');}
  const retryAt=retryAfter(response,now());
  if (!response.ok) {releaseResponse(response);throw responseFailure(response.status,retryAt);}
  let reader;
  try{reader=response.body.getReader();}catch{throw new ForecastFailure('provider_response_invalid');}
  let canceled=false;
  const cancelReader=()=>{if(canceled)return;canceled=true;try{Promise.resolve(reader.cancel()).catch(()=>{});}catch{}};
  const chunks = []; let total = 0;
  try {
    while (true) {
      const part = await forecastIo(()=>reader.read(),signal,cancelReader);
      if(signal?.aborted){cancelReader();throw new ForecastFailure('provider_timeout');}
      if (part.done) break;
      total += part.value.length;
      if (total > 32768) {cancelReader();throw new ForecastFailure('provider_response_invalid');}
      chunks.push(part.value);
    }
  }catch(error){throw error instanceof ForecastFailure?error:new ForecastFailure(signal?.aborted?'provider_timeout':'provider_network_unavailable');}
  finally{try{reader.releaseLock();}catch{}}
  if(signal?.aborted)throw new ForecastFailure('provider_timeout');
  const bytes = new Uint8Array(total); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  let data;
  try{data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
  catch{throw new ForecastFailure('provider_response_invalid');}
  const reportedCost=Number.isFinite(data?.usage?.cost)&&data.usage.cost>=0?data.usage.cost:null;
  if(Number.isInteger(data?.error?.code)&&data.error.code>=400&&data.error.code<=599)throw responseFailure(data.error.code,retryAt,reportedCost);
  try{return parseForecast(data);}catch{throw new ForecastFailure('provider_response_invalid',{reportedCost});}
}

function recommendation(result, packet, eligibility, now=Date.now()) {
  eligibility = eligibility || {state:packet.current.entryState || 'unknown', hold:packet.current.entryHold !== false};
  const side = result.choice === 'YES' || result.choice === 'NO' ? result.choice : null;
  const perSide = quoteStatuses(packet.current.observation,Date.parse(packet.asOf));
  const freshPairs = (packet.current.observation?.pairs || []).filter(value=>perSide[value.side]?.askStatus==='fresh'
    &&(!packet.current.liveQuoteStatus||(packet.current.liveQuoteStatus[value.side]?.askStatus??packet.current.liveQuoteStatus[value.side]?.status)==='fresh'));
  const pair = freshPairs.find(value => value.side === side && Number.isFinite(value.ask));
  const costs=packet.decisionMath?.costs;
  const declaredExit=costs?.settlementFeeCents?.value;
  const exit=declaredExit==null?2:Number.isFinite(declaredExit)&&declaredExit>=0?Math.max(2,declaredExit):null;
  const opening=costs?.openingFeeCents?.value===undefined?2:costs.openingFeeCents.value;
  const tradeFees=Number.isFinite(opening)&&opening>=0&&exit!==null?opening+exit:null;
  const max = sideMaximumCents(result.probabilityYes,side,tradeFees);
  const base = {action:'WAIT', strength:result.strength, side:null, limitCents:null,
    method:'jev-noul-v1', uncalibrated:true, executionEnabled:false,
    reasons:['2¢ opening fee and 3¢ margin are hypothetical', 'Luna hold and execution restrictions unchanged'],reasonCodes:[]};
  if (!researchEntryAllowed(eligibility,packet.current.observation?.roundKey,{running:eligibility.researchRunning===true,now})) {
    return {...base, reasons:['Round entry eligibility is held, filled, or unknown', ...base.reasons],
      reasonCodes:[eligibility.state === 'filled' ? 'entry_already' : eligibility.state !== 'none' ? 'entry_unknown' : 'entry_hold']};
  }
  const ranked = freshPairs.filter(value=>Number.isFinite(value.ask))
    .map(value=>({side:value.side, edge:(value.side==='YES'?result.probabilityYes:1-result.probabilityYes)*100-(tradeFees??Infinity)-value.ask}))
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
module.exports = {parseForecast, forecastState, forecastRequest, requestForecast, recommendation, fingerprint,ForecastFailure,sanitizeMatchedPayouts};
