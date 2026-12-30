'use strict';
const crypto = require('node:crypto');
const {validState,validSettings,UNKNOWN_DECISION_COSTS} = require('./provider-state-store.cjs');
const {requestForecast, forecastState, recommendation, fingerprint,ForecastFailure} = require('./forecast.cjs');
const {validateImage,freshResearchContext,IMAGE_TTL_MS} = require('./screenshot.cjs');
const {buildEstimate} = require('../extension/estimate.js');
const {inputExpiryMs,contractFingerprint,matchesPublicFeedResume,sanitizePromotionRefusal} = require('../extension/public-records.js');
const {captureIdentity}=require('../extension/public-settlement-proof.js');
const {createKeyCostStudy}=require('./key-cost-study.cjs');
const {fitContextBudget}=require('./context-budget.cjs');
const contextReason=error=>error?.message==='context budget exceeded'?'context_budget_exceeded':'context_unavailable';
const {priorStartProofShape,ownsTransport}=require('./safety-supervisor.cjs');
const RATINGS_REFRESH_MS=5000;
// A held run can wait only for the quarter immediately following its verified market.
const successorWindowMs=900000;
const manualRatingsRecoveryMs=120000;

function planningCosts(settings, estimate) {
  const decisionCosts={...settings.decisionCosts};
  const declared=decisionCosts.settlementFeeCents;
  // Prospective reserve only: the raw user assumption remains in saved settings.
  if(Number.isFinite(declared))decisionCosts.settlementFeeCents=Math.max(2,declared);
  if(estimate)decisionCosts.runningCostPerRoundCents=estimate.value;
  return {decisionCosts,planningCostBasis:{declaredSettlementFeeCents:declared,
    effectiveSettlementFeeCents:decisionCosts.settlementFeeCents,minimumExitReserveCents:2,
    basis:'prospective_conservative_assumption',actualFeeStatus:'unknown'}};
}

function candidateFacts(packet) {
  const math=packet.decisionMath;
  if(math?.schemaVersion!=='decision-math/v1'||math.asOf!==packet.asOf)return null;
  return {asOf:packet.asOf,secondsToCutoff:math.round.secondsToCutoff,contextRelation:math.round.relation,
    movementStatus:math.movement.status,coveredSeconds:math.movement.coverage.coveredSeconds,
    conditionalContextProxy:Object.fromEntries(['YES','NO'].map(side=>{
      const value=math.sides[side];
      return [side,{quoteStatus:value.quote.status,askCents:value.quote.askCents,
        probabilityProxy:value.probabilityProxy,netAfterTradingCostsCents:value.entry.netAfterTradingCostsCents,
        jevExpenseCents:math.costs.runningCostPerRoundCents.value,netAfterAllCostsCents:value.entry.netAfterAllCostsCents}];
    })),settlementProbability:'unverified',fillProbability:'unknown',profitabilityVerified:false};
}

function createProviderSession({getContext, getMatchedPayouts, appendForecast, onAcceptedForecast=()=>{},onUsage=()=>{},getRunningCost=()=>null, getEligibility = () => ({state:'unknown', hold:true}), fetchImpl, usageFetchImpl=null, now = Date.now, credentialStore = null, stateStore = null, schedule = setTimeout, cancelSchedule = clearTimeout,requireLive=false,requestReady=()=>true,ratingsPublishReady=requestReady,getSafety=()=>null,getObserverConnection=()=>null,resumeSafety=()=>true,recoverSafetyData=()=>false,scopePriorOrderStart=()=>false}) {
  function runningCostEstimate(){
    try{const value=getRunningCost(now());return ['assumed','calculated'].includes(value?.status)&&Number.isFinite(value.value)&&value.value>=0&&value.value<=1000000?structuredClone(value):null;}catch{return null;}
  }
  function usage(kind,id,reportedCostDollars){if(kind==='unknown')unknownBillingEvents++;
    try{onUsage(kind,{id,at:now(),...(kind==='complete'?{reportedCostDollars}:{})});}catch{}}
  const readContext=settings=>{
    const planning=planningCosts(settings,runningCostEstimate());
    const decisionCosts=Object.fromEntries(Object.entries(planning.decisionCosts).map(([name,value])=>[name,{status:value===null?'unknown':'assumed',value}]));
    let packet={...getContext({...settings,decisionCosts}),planningCostBasis:planning.planningCostBasis};
    const facts=candidateFacts(packet);if(facts)packet.candidateFacts=facts;
    if(requireLive)packet={...packet,current:{...packet.current,usable:packet.current?.liveUsable===true,
      missing:packet.current?.liveMissing||packet.current?.missing||[]}};
    return fitContextBudget(packet);
  };
  let key = '';
  let keyEpoch=0;
  let running = false;
  let stopObserved = false;
  let startRefusedNotConnected = false;
  let analysisIntent=null;
  let manualRatingsPause=null;
  let forecastRefreshPending=false;
  let generation = 0;
  let busy = false;
  let controller = null;
  let lastCommand = 0;
  let state = 'not_connected';
  let lastError=null,episodeFailures=0,providerNotBefore=null;
  let lastStartedAt = -Infinity;
  let lastGapMs=null,lastDueWait=null;
  // Preserve the latest blocked due tick across recovery. Only a request moves the cadence clock.
  function noteWait(reason){
    if(!Number.isFinite(lastStartedAt))return;
    const at=now(),overdueMs=at-(lastStartedAt+settings.intervalSeconds*1000);
    if(overdueMs>=0)lastDueWait={at:new Date(at).toISOString(),reason,overdueMs};
  }
  let lastStartedRound = null;
  let savedKey = {supported:!!credentialStore?.supported, saved:false, reason:credentialStore?.supported ? 'not_saved' : 'unsupported'};
  if (credentialStore?.supported) {
    try {
      const restored = credentialStore.load();
      if (restored !== null) {
        if (!validKey(restored)) throw Error('invalid saved credential');
        key = restored; state = 'configured_stopped'; savedKey = {supported:true,saved:true,reason:'saved'};
      }
    } catch { savedKey = {supported:true,saved:false,reason:'restore_failed'}; }
  }
  let lastForecast = null;
  let graceForecast = null;
  // Display history is never a fallback for the current action forecast.
  let lastSuccessfulForecast = null;
  let contextFailure=null;
  let lastSafetyBlock=null,ratingsStopReason=null;
  let calls = 0, discarded = 0, cost = 0,lastRequestedCapture=null,unknownBillingEvents=0;
  const keyCosts=createKeyCostStudy({now,readUsage:typeof usageFetchImpl==='function'?async()=>{
    if(!key)return {status:'unknown'};
    const epoch=keyEpoch;
    try{
      const response=await usageFetchImpl('https://openrouter.ai/api/v1/key',{method:'GET',
        headers:{Authorization:'Bearer '+key},credentials:'omit',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(1000)});
      if(!response.ok)return {status:'unknown'};
      const data=(await response.json())?.data;
      if(epoch!==keyEpoch||!Number.isFinite(data?.usage)||data.usage<0||data.usage>1e9)return {status:'unknown'};
      return {status:'known',usageDollars:data.usage,observedAt:new Date(now()).toISOString()};
    }catch{return {status:'unknown'};}
  }:null});
  function captureCostBoundary(phase,id){
    const totals={calls,reportedCost:cost,requestInFlight:busy,unknownBillingEvents};
    if(phase==='start')return keyCosts.begin(String(id),totals);
    if(phase==='end')return keyCosts.end(keyCosts.status().id,totals);
    throw Error('invalid cost boundary');
  }
  function canCaptureCostStart(body){return !!key&&body?.action==='start'&&body.newSession===true
    &&Number.isSafeInteger(body.commandId)&&body.commandId>lastCommand&&body.commandId>0&&!ratingsOnly()
    &&continuationAllowed(body)&&validAutoStartWindow(body,now())&&validFeedStart(body,getSafety())
    &&(body.purpose===undefined||body.purpose==='ratings_only'&&!busy&&!running&&matchesRatingsStart(getSafety(),body));}
  let settings = {intervalSeconds:15, screenshotEnabled:false, missingScanThreshold:2,roundLimit:0,decisionCosts:{...UNKNOWN_DECISION_COSTS}};
  let analysisSession = {phase:'idle',anchorStart:null,firstPartial:false};
  let deadlineTimer = null;
  let waitUntil = null;
  let entryAnalysisPause = null;
  let coverageStartedAt = new Date(now()).toISOString();
  let persistence = {available:!!stateStore?.supported,reason:stateStore?.supported ? 'ready' : 'unsupported'};
  let persistenceBlocked = false;
  if (stateStore?.supported) {
    try {
      const saved = stateStore.load();
      if (saved !== null) {
        if (!validState(saved) || (saved.coverageStartedAt !== null && Date.parse(saved.coverageStartedAt) > now())) throw Error('invalid state');
        if (saved.version >= 2 && ['active','completed'].includes(saved.analysisSession.phase)) {
          const anchor = Date.parse(saved.analysisSession.anchorStart);
          if (anchor > now() || (saved.analysisSession.phase === 'completed' && anchor + 900000 > now())) throw Error('invalid state');
        }
        settings = {...saved.settings,roundLimit:saved.version<3?0:saved.settings.roundLimit,
          decisionCosts:saved.version<4?{...UNKNOWN_DECISION_COSTS}:{...saved.settings.decisionCosts}};
        if (saved.version>=2) analysisSession = {...saved.analysisSession};
        if (saved.version<3 && analysisSession.phase==='completed') analysisSession={phase:'idle',anchorStart:null,firstPartial:false};
        calls = saved.calls; discarded = saved.discarded;
        cost = saved.reportedCost; coverageStartedAt = saved.coverageStartedAt;
      }
    } catch { persistenceBlocked = true; persistence = {available:false,reason:'load_failed'}; }
  }
  function persist() {
    if (!stateStore?.supported || persistenceBlocked) return;
    try {
      stateStore.save({version:4,settings:structuredClone(settings),calls,discarded,reportedCost:cost,coverageStartedAt,analysisSession:{...analysisSession}});
      persistence = {available:true,reason:'saved'};
    } catch { persistence = {available:false,reason:'save_failed'}; }
  }
  let image = null;
  let lastImageAt = -Infinity;
  let imageReason = 'Screenshot fallback is off';
  let captureGrant = null;

  function cancel() { generation++; graceForecast=null; controller?.abort(); image = null; captureGrant = null; }
  function clearFailure(){lastError=null;episodeFailures=0;}
  function failureState(){
    if(providerNotBefore&&now()>=providerNotBefore.until)providerNotBefore=null;
    if(running&&!lastError&&providerNotBefore)lastError={...providerNotBefore.failure};
    if(running&&lastError&&!busy)state=lastError.recovery==='manual'?'provider_blocked':'provider_backoff';
  }
  function recordFailure(error){
    const code=error instanceof ForecastFailure?error.code:'forecast_processing_failed';
    const transient=['provider_rate_limited','provider_server_unavailable','provider_network_unavailable','provider_timeout','provider_response_invalid'].includes(code);
    const at=now(),consecutiveFailures=(lastError?.consecutiveFailures||0)+1;
    episodeFailures++;
    const cooldown=transient&&episodeFailures>=5;
    const delay=cooldown?300000:Math.min(300000,30000*2**Math.min(episodeFailures-1,4));
    const retry=transient?Math.max(at+delay,error.retryAfterAt||0):null;
    lastError={code,firstAt:lastError?.firstAt||new Date(at).toISOString(),at:new Date(at).toISOString(),consecutiveFailures,
      recovery:transient?cooldown?'cooldown':'retry':'manual',retryAt:retry===null?null:new Date(retry).toISOString()};
    // A server not-before is provider-wide in this process, not a resettable run or key allowance.
    if(transient&&error.retryAfterAt>at&&(!providerNotBefore||error.retryAfterAt>providerNotBefore.until)){
      providerNotBefore={until:error.retryAfterAt,failure:{...lastError,recovery:'retry',retryAt:new Date(error.retryAfterAt).toISOString()}};
    }
    lastForecast=null;forecastRefreshPending=false;state=lastError.recovery==='manual'?'provider_blocked':'provider_backoff';
  }
  const ownsAnalysisTransport=(safety,intent=analysisIntent)=>intent&&(intent.instanceId
    ?safety?.observerInstanceId===intent.instanceId:safety?.observerGeneration===intent.generation);
  const ratingsOnly=()=>analysisIntent?.purpose==='ratings_only';
  function matchesRatingsHold(safety,incidentId,observerGeneration){
    return safety?.state==='paused' && safety.ready===false
      && typeof incidentId==='string' && !!incidentId && safety.incidentId===incidentId
      && typeof observerGeneration==='string' && !!observerGeneration && safety.observerGeneration===observerGeneration
      && typeof safety.observerInstanceId==='string' && !!safety.observerInstanceId;
  }
  function matchesRatingsStart(safety,body){
    return body.newSession===true && safety?.ratingsOnlyReady===true && !!safety.ratingsOnlyMarket
      && (!stateStore?.supported || persistence.available)
      && matchesRatingsHold(safety,body.ratingsIncidentId,body.observerGeneration);
  }
  function hasFeedProof(body){return Object.hasOwn(body,'manualPublicFeedResume')||Object.hasOwn(body,'currentMarketResume');}
  function validFeedStart(body,safety){
    // A cold Start can read the cost baseline before a pair exists. Only a
    // recoverable missing-window incident could be acknowledged by this Start.
    if(!hasFeedProof(body))return body.purpose==='ratings_only'||body.newSession!==true
      ||safety?.resumeAvailable!==true||!safety.reasons?.includes('round_unverified');
    const manual=Object.hasOwn(body,'manualPublicFeedResume');
    if(manual&&(Object.hasOwn(body,'autoContinuation')||Object.hasOwn(body,'currentMarketResume')))return false;
    const proof=manual?body.manualPublicFeedResume:body.currentMarketResume;
    return body.action==='start'&&body.newSession===true&&body.purpose===undefined&&!!key&&manualFeedIdle()
      &&(manual||!!proof?.market)&&body.acknowledgedIncidentId===proof?.incidentId&&matchesPublicFeedResume(safety,proof);
  }
  function manualFeedIdle(){return !analysisIntent&&!busy&&!running&&!forecastRefreshPending;}
  function conflictingInstrument(left,right){
    return left.exchangeContractId!=null && right.exchangeContractId!=null && left.exchangeContractId!==right.exchangeContractId;
  }
  function sameRatingsMarket(left,right){
    return left.roundKey===right.roundKey && left.start===right.start && left.end===right.end;
  }
  function bindRatingsObservation(observation){
    if(!ratingsOnly())return;
    const market=analysisIntent.market;
    if(!observation || observation.roundKey!==market.roundKey || conflictingInstrument(market,observation)){
      endRatings('successor_contract_unverified');
    }else if(market.exchangeContractId==null && observation.exchangeContractId!=null){
      analysisIntent.market={...market,exchangeContractId:observation.exchangeContractId};
    }
  }
  function endRatings(cause){
    ratingsStopReason=cause;
    cancel();analysisIntent=null;running=false;forecastRefreshPending=false;lastForecast=null;state='safety_paused';
  }
  function ratingsDataState(safety,intent=analysisIntent){
    const market=safety?.ratingsOnlyMarket,prior=intent.market;
    if(stateStore?.supported&&!persistence.available)return null;
    if(intent.manualRatingsTransport){
      const connection=getObserverConnection(),origin=intent.manualRatingsTransport;
      if(intent.manualRatingsReconnect||connection?.generation!==origin.generation
        ||connection?.disconnectSequence!==origin.disconnectSequence||connection?.hardDisconnectSequence!==origin.hardDisconnectSequence
        ||connection?.instanceId!==origin.instanceId||connection?.connected!==true)
        return reconcileManualRatingsReconnect(safety,intent,connection);
    }
    if(!matchesRatingsHold(safety,intent.incidentId,intent.generation) || !ownsAnalysisTransport(safety,intent))return null;
    if(intent.inherited||intent.manualRatingsCountdown)return heldMarketState(safety,intent);
    const start=Date.parse(prior.start),end=Date.parse(prior.end),time=now(),captured=Date.parse(prior.capturedAt);
    const refreshing=intent.sameMarketRefreshStartedAt;
    const inMarket=time>=start&&time<end;
    const refreshBoundary=refreshing!=null&&refreshing>=end-RATINGS_REFRESH_MS&&refreshing<end
      &&captured<=refreshing&&refreshing-captured<RATINGS_REFRESH_MS;
    const inBoundary=(captured>=end-5000&&captured<end||refreshBoundary)&&time>=end&&time<end+120000;
    if(refreshing!=null&&(time<refreshing||!inBoundary&&time-refreshing>=RATINGS_REFRESH_MS))return null;
    const same=!!market&&sameRatingsMarket(prior,market);
    const adjacent=market?.start===prior.end && Date.parse(market.end)===end+900000;
    if(market?.boundary===true&&market.capturedAt===null){
      // A matching expired label may arrive before the gap heartbeat. It can keep an already
      // bound run idle until the original deadline; it never verifies the next market.
      return safety.ratingsOnlyReady===false&&inBoundary&&same&&!intent.successor
        &&typeof prior.exchangeContractId==='string'&&!!prior.exchangeContractId&&!conflictingInstrument(prior,market)?'rollover':null;
    }
    const bound=market&&(intent.successor || (same?prior:null));
    if(bound && (!sameRatingsMarket(bound,market)||conflictingInstrument(bound,market)))return null;
    const publicGap=market?same&&market.boundary===true:safety.ratingsOnlyWindowGap===true;
    if(inMarket&&publicGap&&safety.ratingsOnlyReady===false&&!intent.successor){
      intent.sameMarketRefreshStartedAt??=time;
      return 'refresh';
    }
    if(!market)return publicGap&&inBoundary?'rollover':null;
    const observed=bound?.exchangeContractId!=null && market.exchangeContractId==null ? {...market,exchangeContractId:bound.exchangeContractId} : market;
    if(safety.ratingsOnlyReady && (same||adjacent && inBoundary)){
      intent.sameMarketRefreshStartedAt=null;
      intent.market=observed;
      intent.successor=null;
      return 'ready';
    }
    if(market.boundary && inBoundary && (same||adjacent)){
      // Keep the successor's identity separate from the admitted market that sets the original wait deadline.
      if(adjacent)intent.successor=observed;
      return 'rollover';
    }
    return null;
  }
  function continuationAllowed(body){
    const manual=Object.hasOwn(body,'manualContinuation'),auto=Object.hasOwn(body,'autoContinuation');
    if(!manual&&!auto)return true;
    if(manual&&auto||manual&&body.manualContinuation!==true||auto&&body.autoContinuation!==true)return false;
    return body.action==='start'&&body.newSession===true&&body.purpose===undefined&&settings.roundLimit>0
      ||auto&&body.action==='continue_manual_ratings';
  }
  function freshRatingsMarket(market,time){
    const start=Date.parse(market?.start),end=Date.parse(market?.end),capture=Date.parse(market?.capturedAt);
    return market?.boundary===false&&typeof market.roundKey==='string'&&market.roundKey.length>0&&start%900000===0
      &&end-start===900000&&time>=start&&time<end&&capture>=start&&capture<=time&&time-capture<5000;
  }
  const inertReasons=new Set(['execution_uncertain','round_unverified','round_expired','event_missing','event_stale','btc_missing',
    'btc_stale','quotes_missing','quotes_stale','capture_unpaired','source_unverified','transport_disconnected']);
  function inheritedHoldAllowed(safety){
    return safety?.persistence==='durable'&&Array.isArray(safety.reasons)&&safety.reasons.includes('execution_uncertain')
      &&safety.reasons.every(reason=>inertReasons.has(reason))&&(!stateStore?.supported||persistence.available);
  }
  function heldMarketState(safety,intent){
    const time=now(),prior=intent.market,end=Date.parse(prior.end),ready=safety.ratingsOnlyReady===true;
    // Direct Manual analysis can wait through a missing book, never past
    // the first two minutes of the adjacent market without a new verified pair.
    const grace=intent.manualRatingsCountdown?manualRatingsRecoveryMs:successorWindowMs;
    if(time<intent.checkedAt||time<Date.parse(prior.start)||time>=end+grace||!inheritedHoldAllowed(safety))return null;
    intent.checkedAt=time;
    let market=safety.ratingsOnlyMarket;
    if(market?.boundary===true&&market.capturedAt===null){
      if(intent.manualRatingsCountdown&&(!sameRatingsMarket(prior,market)||conflictingInstrument(prior,market)))return null;
      market=null;
    }
    if(ready&&!freshRatingsMarket(market,time))return null;
    if(!market){
      // A missing capture may keep an existing countdown idle. A conflicting visible contract revokes it.
      let o;try{o=readContext(settings)?.current?.observation;}catch{return 'rollover';}
      if(o?.conflicts?.length)return null;
      if(!o?.window)return o?.exchangeContractId||o?.roundKey?null:'rollover';
      market={roundKey:o.roundKey,start:o.window.start,end:o.window.end,exchangeContractId:o.exchangeContractId};
    }
    const same=market.start===prior.start&&market.end===prior.end;
    const next=market.start===prior.end&&Date.parse(market.end)===end+900000&&time>=end;
    if(!same&&!next||same&&intent.successor)return null;
    const bound=same?prior:intent.successor;
    if(bound&&(bound.roundKey&&market.roundKey&&market.roundKey!==bound.roundKey||conflictingInstrument(bound,market)))return null;
    const observed={...market,roundKey:market.roundKey??bound?.roundKey,exchangeContractId:market.exchangeContractId??bound?.exchangeContractId};
    if(ready){intent.market=observed;intent.successor=null;return 'ready';}
    if(next)intent.successor=observed;
    else if(prior.exchangeContractId==null&&observed.exchangeContractId!=null)prior.exchangeContractId=observed.exchangeContractId;
    return 'rollover';
  }
  function transportRecord(intent,connection=getObserverConnection()){
    return connection?.connected===true&&connection.instanceId===intent.instanceId&&connection.generation===intent.generation
      &&Number.isSafeInteger(connection.disconnectSequence)&&connection.disconnectSequence>=0
      &&Number.isSafeInteger(connection.hardDisconnectSequence)&&connection.hardDisconnectSequence>=0
      ?{instanceId:intent.instanceId,generation:intent.generation,disconnectSequence:connection.disconnectSequence,
        hardDisconnectSequence:connection.hardDisconnectSequence}:null;
  }
  function reconcileManualRatingsReconnect(safety,intent,connection){
    const origin=intent.manualRatingsTransport,at=now(),disconnectedAt=Date.parse(connection?.lastDisconnectedAt);
    if(!connection||!ownsTransport(origin,connection)||connection.hardDisconnectSequence!==origin.hardDisconnectSequence
      ||!Number.isSafeInteger(connection.disconnectSequence)||connection.disconnectSequence!==origin.disconnectSequence+1
      ||!connection.lastDisconnectReason||!Number.isFinite(disconnectedAt)||disconnectedAt<intent.startedAt
      ||at<disconnectedAt||at<intent.checkedAt||analysisSession.phase!=='active'||!settings.roundLimit
      ||at>=disconnectedAt+manualRatingsRecoveryMs||at>=Date.parse(intent.market.end)+manualRatingsRecoveryMs
      ||safety?.observerInstanceId!==origin.instanceId||safety.observerGeneration!==connection.generation
      ||safety.state!=='paused'||safety.ready!==false||safety.incidentId!==intent.incidentId||!inheritedHoldAllowed(safety)
      ||!(connection.connected===false&&connection.generation===null||connection.connected===true&&typeof connection.generation==='string'
        &&connection.generation&&connection.generation!==origin.generation&&connection.generation!==intent.manualRatingsReconnectFromGeneration))
      return null;
    if(intent.manualRatingsReconnect&&intent.manualRatingsReconnect.disconnectedAt!==disconnectedAt)return null;
    if(!intent.manualRatingsReconnect){
      intent.manualRatingsReconnect={disconnectedAt};
      cancel();
      lastForecast=null;
    }
    intent.checkedAt=at;
    if(!connection.connected||safety.ratingsOnlyReady!==true)return 'reconnect';
    const market=safety.ratingsOnlyMarket;
    if(!freshRatingsMarket(market,at)||!market.exchangeContractId||Date.parse(market.capturedAt)<disconnectedAt)return 'reconnect';
    let packet;
    try{packet=readContext(settings);}catch{return 'reconnect';}
    const o=packet?.current?.observation;
    if(!packet?.current?.liveUsable||o?.acquisition?.status!=='paired'||o.acquisition.generation!==connection.generation
      ||o.acquisition.capturedAt!==market.capturedAt||!ratingsPublishReady(packet))return 'reconnect';
    if(o.roundKey!==market.roundKey||o.window?.start!==market.start||o.window.end!==market.end
      ||o.exchangeContractId!==market.exchangeContractId)return null;
    const candidate={...intent};
    if(heldMarketState(safety,candidate)!=='ready')return null;
    const rebound=transportRecord({...intent,generation:connection.generation});
    if(!rebound||rebound.disconnectSequence!==connection.disconnectSequence||rebound.hardDisconnectSequence!==origin.hardDisconnectSequence
      ||now()>=at+5000||now()>=sessionDeadline()||now()>=disconnectedAt+manualRatingsRecoveryMs)return null;
    intent.market=candidate.market;
    intent.successor=null;
    intent.checkedAt=candidate.checkedAt;
    intent.manualRatingsReconnectFromGeneration=origin.generation;
    intent.generation=connection.generation;
    intent.manualRatingsTransport=rebound;
    intent.manualRatingsReconnect=null;
    return 'ready';
  }
  function bindContinuation(intent){
    if(intent.continuationMode==='manual')intent.transport=transportRecord(intent);
    if(intent.manualRatingsCountdown)intent.manualRatingsTransport=transportRecord(intent);
    return intent;
  }
  function observeManualRecovery(safety){
    const intent=analysisIntent,origin=intent.transport;
    if(intent.continuationMode!=='manual'||safety.observerGeneration===intent.generation)return;
    const connection=getObserverConnection(),recovery=transportRecord({instanceId:intent.instanceId,generation:safety.observerGeneration},connection);
    if(!origin||!recovery||!ownsTransport(origin,connection)||!ownsAnalysisTransport(safety)
      ||analysisSession.phase!=='active'||!settings.roundLimit||safety.state!=='healthy'||safety.incidentId!==null
      ||!connection.lastDisconnectReason||recovery.disconnectSequence<=origin.disconnectSequence
      ||typeof recovery.generation!=='string'||!recovery.generation||recovery.generation===origin.generation){
      intent.continuationMode=null;return;
    }
    // The workflow still owns the original generation. Bind the new one only after seeing its live pair.
    intent.recovery={...recovery,at:now()};
  }
  function reconcileManualMarket(packet,safety){
    if(graceForecast&&safety?.ready&&!matchesGraceMarket(packet))graceForecast=null;
    if(!analysisIntent?.continuationMode||!running||safety?.ready!==true||!packet?.current?.liveUsable)return;
    const o=packet.current.observation,prior=analysisIntent.market,recovery=analysisIntent.recovery;
    if(!ownsAnalysisTransport(safety)||!o?.roundKey||o.acquisition?.status!=='paired'
      ||safety.observerGeneration!==(recovery||analysisIntent).generation||o.acquisition.generation!==safety.observerGeneration)return;
    const market={roundKey:o.roundKey,start:o.window.start,end:o.window.end,exchangeContractId:o.exchangeContractId??null};
    if(prior?.start===market.start){
      if(!sameRatingsMarket(prior,market)||conflictingInstrument(prior,market)){analysisIntent.continuationMode=null;return;}
      market.exchangeContractId??=prior.exchangeContractId;
    }
    if(recovery){
      const time=now(),current=transportRecord(recovery);
      if(!current||current.disconnectSequence!==recovery.disconnectSequence||current.hardDisconnectSequence!==recovery.hardDisconnectSequence
        ||time<recovery.at||time<analysisIntent.startedAt){analysisIntent.continuationMode=null;return;}
      if(analysisSession.phase!=='active'||Date.parse(market.start)<Date.parse(analysisSession.anchorStart)
        ||!freshRatingsMarket({...market,boundary:false,capturedAt:o.acquisition.capturedAt},time)||!ratingsPublishReady(packet))return;
      analysisIntent.transport.disconnectSequence=recovery.disconnectSequence;
      analysisIntent.generation=recovery.generation;
      analysisIntent.recovery=null;
    }
    analysisIntent.market=market;
  }
  function retainManualPause(safety){
    const original=analysisIntent,anchorStart=analysisSession.anchorStart,limit=settings.roundLimit;
    if(!running||!original?.continuationMode||!original.market||analysisSession.phase!=='active'||!limit||!inheritedHoldAllowed(safety)
      ||!matchesRatingsHold(safety,safety?.incidentId,original.generation)||!ownsAnalysisTransport(safety,original))return;
    // A simultaneous feed gap can retain the last paired Manual quarter for ratings only.
    const feedGap=safety.ratingsOnlyReady===false,market=feedGap?original.market:safety.ratingsOnlyMarket;
    if(feedGap){
      const at=now(),first=Date.parse(safety.firstSeenAt),healthy=Date.parse(safety.lastHealthyAt);
      if(original.continuationMode!=='manual'||!original.transport||original.recovery||!market.exchangeContractId
        ||!safety.reasons.includes('capture_unpaired')||safety.reasons.includes('transport_disconnected')
        ||!(healthy>=original.startedAt&&healthy>=Date.parse(market.start)&&healthy<=first&&first<=at&&at<Date.parse(market.end)))return;
    }else if(safety.ratingsOnlyReady!==true||!freshRatingsMarket(market,now())||!sameRatingsMarket(original.market,market)
      ||conflictingInstrument(original.market,market))return;
    const proof={ratingsIncidentId:safety.incidentId,observerGeneration:original.generation,observerInstanceId:original.instanceId,
      roundKey:market.roundKey,windowStart:market.start,windowEnd:market.end,anchorStart,deadline:new Date(Date.parse(anchorStart)+limit*900000).toISOString(),limit};
    const transport=transportRecord(original);
    if(original.transport){
      if(!transport||transport.disconnectSequence!==original.transport.disconnectSequence
        ||transport.hardDisconnectSequence!==original.transport.hardDisconnectSequence)return;
      transport.generation=original.transport.generation;
    }
    const pause={proof,transport,feedGap,intent:{inherited:true,checkedAt:now(),purpose:'ratings_only',startedAt:original.startedAt,generation:original.generation,
      instanceId:original.instanceId,incidentId:safety.incidentId,continuationMode:original.continuationMode,
      market:{...market,exchangeContractId:market.exchangeContractId??original.market.exchangeContractId}}};
    if(!feedGap||pausedMarketValid(safety,pause))manualRatingsPause=pause;
  }
  function pausedMarketValid(safety,{proof,intent,transport}){
    if(!transport)return ratingsDataState(safety,intent);
    const connection=getObserverConnection();
    if(!connection||!ownsTransport(transport,connection)||!ownsAnalysisTransport(safety,intent)
      ||!Number.isSafeInteger(connection.disconnectSequence)||connection.disconnectSequence<transport.disconnectSequence
      ||connection.hardDisconnectSequence!==transport.hardDisconnectSequence||connection.generation!==safety.observerGeneration)return false;
    if(connection.generation===intent.generation)return connection.connected===true
      &&connection.disconnectSequence===transport.disconnectSequence&&ratingsDataState(safety,intent);
    if(connection.disconnectSequence<=transport.disconnectSequence||!connection.lastDisconnectReason
      ||intent.continuationMode==='manual'&&connection.generation===transport.generation
      ||!(connection.connected===false&&connection.generation===null
        ||connection.connected===true&&typeof connection.generation==='string'&&connection.generation)
      ||safety.state!=='paused'||safety.ready!==false||safety.incidentId!==intent.incidentId)return false;
    const data=heldMarketState(safety,intent);
    // Keep the clock inert through a reconnect. Only a fresh pair can replace the capture generation.
    if(data!=='ready')return data;
    if(connection.connected!==true)return false;
    proof.observerGeneration=intent.generation=connection.generation;
    transport.disconnectSequence=connection.disconnectSequence;
    return true;
  }
  function checkManualPause(safety){
    if(!manualRatingsPause)return;
    const {proof,intent,transport}=manualRatingsPause,time=now();
    const windowMs=transport||intent.continuationMode==='auto'?successorWindowMs:120000;
    if(time>=Date.parse(proof.windowEnd)+windowMs||time>=Date.parse(proof.deadline)
      ||analysisSession.phase!=='active'||analysisSession.anchorStart!==proof.anchorStart||settings.roundLimit!==proof.limit
      ||!pausedMarketValid(safety,manualRatingsPause)){manualRatingsPause=null;return;}
  }
  function continueManualRatings(body){
    const safety=enforceSafety(),pause=manualRatingsPause;
    if(!pause||!key||running||busy||analysisIntent||forecastRefreshPending)return status();
    const {proof,intent}=pause,market=safety?.ratingsOnlyMarket,successor=body.successor;
    const hasPriorOrderStart=Object.hasOwn(body,'priorOrderStart'),auto=intent.continuationMode==='auto';
    if(safety.observerGeneration!==proof.observerGeneration||auto!==(body.autoContinuation===true)||auto&&!hasPriorOrderStart
      ||Object.keys(body).length!==Object.keys(proof).length+3+Number(hasPriorOrderStart)+Number(auto)||!Object.keys(proof).every(k=>body[k]===proof[k])
      ||safety?.ratingsOnlyReady!==true||!freshRatingsMarket(market,now())||market.start!==proof.windowEnd||market.roundKey===proof.roundKey
      ||typeof market.exchangeContractId!=='string'||!market.exchangeContractId
      ||!successor||typeof successor!=='object'||Array.isArray(successor)||Object.keys(successor).length!==4
      ||!['roundKey','start','end','exchangeContractId'].every(k=>Object.hasOwn(successor,k)&&successor[k]===market[k]))return status();
    let packet;
    try{packet=readContext(settings);}catch{return status();}
    const o=packet?.current?.observation;
    if(!packet?.current?.liveUsable||!ratingsPublishReady(packet))return status();
    if(o?.roundKey!==market.roundKey||o.window?.start!==market.start||o.window.end!==market.end||o.exchangeContractId!==market.exchangeContractId
      ||conflictingInstrument(intent.market,o)
      ||o.acquisition?.generation!==proof.observerGeneration||o.acquisition.status!=='paired'||o.acquisition.capturedAt!==market.capturedAt){
      manualRatingsPause=null;return status();
    }
    if(hasPriorOrderStart){
      const entry=body.priorOrderStart;
      const checkedAt=now(),token=generation,session=analysisSession;
      if(!priorStartProofShape(entry,checkedAt,intent.continuationMode)
        ||entry.incidentId!==proof.ratingsIncidentId||entry.observerGeneration!==proof.observerGeneration
        ||entry.roundKey!==successor.roundKey||entry.instrumentId!==successor.exchangeContractId
        ||!Array.isArray(entry.priorOrderMarkets)||!entry.priorOrderMarkets.some(row=>row?.roundKey===proof.roundKey
          &&row.start===proof.windowStart&&row.end===proof.windowEnd))return status();
      if(!pause.feedGap&&scopePriorOrderStart(entry)===true){
        const scopedSafety=getSafety(),acceptedAt=now();
        if(manualRatingsPause!==pause||generation!==token||lastCommand!==body.commandId)return status();
        manualRatingsPause=null;
        if(acceptedAt<checkedAt||analysisSession!==session||settings.roundLimit!==proof.limit
          ||!priorStartProofShape(entry,acceptedAt,intent.continuationMode)
          ||scopedSafety?.state!=='healthy'||scopedSafety.ready!==true||scopedSafety.incidentId!==null
          ||scopedSafety.observerGeneration!==proof.observerGeneration||scopedSafety.observerInstanceId!==proof.observerInstanceId
          ||!freshRatingsMarket(market,acceptedAt)||acceptedAt>=Date.parse(proof.deadline))return status();
        analysisIntent=bindContinuation({startedAt:intent.startedAt,generation:intent.generation,instanceId:intent.instanceId,continuationMode:intent.continuationMode,market:{...market}});
        running=true;state='running';waitUntil=null;
        return {...status(),[auto?'autoEntryContinuation':'manualEntryContinuation']:{...successor}};
      }
      if(auto)return status();
      const fallback=enforceSafety();
      const fallbackMarket=fallback?.ratingsOnlyMarket;
      if(manualRatingsPause!==pause||fallback?.ratingsOnlyReady!==true||!freshRatingsMarket(fallbackMarket,now())
        ||!sameRatingsMarket(market,fallbackMarket)||conflictingInstrument(market,fallbackMarket))return status();
    }
    manualRatingsPause=null;analysisIntent=intent;running=true;state='running';waitUntil=null;
    bindRatingsObservation(o);
    return status();
  }
  function refused(code){
    const promotionRefusal=sanitizePromotionRefusal(code);
    return {...status(),...(promotionRefusal?{promotionRefusal}:{})};
  }
  function promoteRatingsEntry(body){
    const safety=enforceSafety(),intent=analysisIntent,time=now(),market=safety?.ratingsOnlyMarket,session=analysisSession;
    const recheck=body.action==='recheck_manual_entry';
    if(!ratingsOnly()||intent.inherited||(intent.manualRatingsCountdown===true)!==recheck||!key||!running)return refused('promotion_inactive');
    if(recheck&&(body.mode!=='manual'||body.priorOrderStart?.currentEntryAudit?.schema!=='manual-current-entry-audit/v1'))
      return refused('promotion_proof_mismatch');
    if(busy||forecastRefreshPending)return refused('promotion_busy');
    if(Object.keys(body).sort().join(',')!=='action,anchorStart,commandId,deadline,incidentId,limit,mode,observerGeneration,observerInstanceId,priorOrderStart'
      ||!['manual','auto'].includes(body.mode)||body.anchorStart!==session.anchorStart||body.limit!==settings.roundLimit
      ||session.phase!=='active'||!Number.isInteger(body.limit)||body.limit<0
      ||body.deadline!==(body.limit===0?null:new Date(Date.parse(session.anchorStart)+body.limit*900000).toISOString())
      ||time<intent.startedAt||body.deadline!==null&&time>=Date.parse(body.deadline)||body.incidentId!==intent.incidentId
      ||body.observerGeneration!==intent.generation||body.observerInstanceId!==intent.instanceId)return refused('promotion_session_mismatch');
    if(safety?.ratingsOnlyReady!==true||!matchesRatingsHold(safety,intent.incidentId,intent.generation)
      ||!ownsAnalysisTransport(safety,intent)||!freshRatingsMarket(market,time))return refused('promotion_market_unverified');
    let packet;
    try{packet=readContext(settings);}catch{return refused('promotion_context_unavailable');}
    const o=packet?.current?.observation,entry=body.priorOrderStart;
    if(!packet?.current?.liveUsable||!ratingsPublishReady(packet)||o?.roundKey!==market.roundKey
      ||o.window?.start!==market.start||o.window.end!==market.end||o.exchangeContractId!==market.exchangeContractId
      ||o.acquisition?.generation!==intent.generation||o.acquisition.status!=='paired'||o.acquisition.capturedAt!==market.capturedAt)return refused('promotion_market_unverified');
    if(!priorStartProofShape(entry,now(),recheck?'manual':null)
      ||entry.incidentId!==intent.incidentId||entry.observerGeneration!==intent.generation||entry.roundKey!==market.roundKey
      ||entry.instrumentId!==market.exchangeContractId||entry.contractFingerprint!==contractFingerprint(o))return refused('promotion_proof_mismatch');
    const token=generation;
    let scopeRefusal='promotion_scope_refused';
    if(scopePriorOrderStart(entry,reason=>{scopeRefusal=sanitizePromotionRefusal(reason)||'promotion_scope_refused';})!==true)return refused(scopeRefusal);
    const scoped=getSafety(),acceptedAt=now();
    if(analysisIntent!==intent||generation!==token||lastCommand!==body.commandId||!running||busy||acceptedAt<time||body.deadline!==null&&acceptedAt>=Date.parse(body.deadline)
      ||session!==analysisSession||settings.roundLimit!==body.limit||!priorStartProofShape(entry,acceptedAt,recheck?'manual':null)
      ||scoped?.state!=='healthy'||scoped.ready!==true||scoped.incidentId!==null
      ||scoped.observerGeneration!==intent.generation||!ownsAnalysisTransport(scoped,intent)
      ||!freshRatingsMarket(market,acceptedAt))return refused('promotion_confirmation_failed');
    cancel();
    analysisIntent=bindContinuation({startedAt:intent.startedAt,generation:intent.generation,instanceId:intent.instanceId,continuationMode:body.mode,market:{...market}});
    lastForecast=null;lastRequestedCapture=null;forecastRefreshPending=true;manualRatingsPause=null;state='running';waitUntil=null;
    return status();
  }
  // Only the accepted live Manual result can cross a supervisor-owned acquisition gap.
  // The display history cannot supply a result, and neither deadline is renewable.
  function sameManualObserver(safety){
    return requireLive&&running&&!busy&&!lastError&&!forecastRefreshPending&&!ratingsOnly()
      &&analysisIntent?.continuationMode==='manual'&&analysisSession.phase==='active'
      &&safety?.incidentId===null&&ownsAnalysisTransport(safety)&&safety.observerGeneration===analysisIntent.generation;
  }
  function matchesGraceMarket(packet){
    const {forecast}=graceForecast.record,prior=forecast.inputObservation,o=packet?.current?.observation;
    const capture=o?.acquisition;
    if(!packet?.current?.liveUsable||capture?.status!=='paired'||capture.generation!==analysisIntent.generation
      ||!(capture.cycleId>prior.acquisition.cycleId&&Date.parse(capture.capturedAt)>=graceForecast.since)
      ||o.exchangeContractId!==prior.exchangeContractId||packet.evidenceAvailability?.archiveStatus==='unavailable')return false;
    const binding={roundKey:forecast.roundKey,sourceUrl:prior.sourceUrl,contractFingerprint:forecast.contractFingerprint};
    const original=captureIdentity(prior,binding,Date.parse(forecast.inputAsOf));
    const current=captureIdentity(o,binding,now());
    return !!original&&!!current&&original.eventId===current.eventId&&original.instrumentId===current.instrumentId
      &&original.symbol===current.symbol;
  }
  function enforceSafety() {
    reconcileSession(null);
    let safety;try{safety=getSafety();}catch{safety={state:'paused',ready:false,resumeAvailable:false,reasons:['safety_unavailable']};}
    checkManualPause(safety);
    const gap=safety?.state==='syncing'&&safety.ready===false&&safety.acquisitionGrace===true&&safety.boundaryGrace===false;
    const at=now();
    if(graceForecast){
      const sameGap=gap&&Date.parse(safety.recoveryDeadline)===graceForecast.deadline;
      const recovered=safety?.ready===true&&safety.state==='healthy'&&!safety.acquisitionGrace&&!safety.boundaryGrace;
      if(!sameManualObserver(safety)||(!sameGap&&!recovered)||at<graceForecast.since||at>=graceForecast.until)graceForecast=null;
    }
    if(ratingsOnly()){
      const current=ratingsDataState(safety);
      if(current==='ready'){
        if(state==='waiting_for_current_data')state='running';
        failureState();
      }else if(current==='reconnect'||current==='rollover'||current==='refresh'){
        if(current!=='reconnect'&&state!=='waiting_for_current_data')cancel();
        lastForecast=null;state='waiting_for_current_data';
      }else{
        const cause=!ownsAnalysisTransport(safety)?'observer_replaced'
          :safety.observerGeneration!==analysisIntent.generation?'observer_generation_changed'
          :safety.incidentId!==analysisIntent.incidentId?'incident_changed':'ratings_inputs_unavailable';
        endRatings(cause);
      }
      return safety;
    }
    if(analysisIntent&&!running&&state==='waiting_for_data_recovery'){
      if(safety?.dataRecoveryEligible===true&&ownsAnalysisTransport(safety)){
        if(safety.resumeAvailable===true){
          if(recoverSafetyData(analysisIntent)){
            safety=getSafety();if(safety?.ready){
              observeManualRecovery(safety);
              running=true;state='running';forecastRefreshPending=true;lastForecast=null;lastRequestedCapture=null;
            }
          }else {analysisIntent=null;state='safety_paused';}
        }
      }else {analysisIntent=null;state='safety_paused';}
    }
    if(!safety||safety.ready){lastSafetyBlock=null;failureState();return safety;}
    retainManualPause(safety);
    let pending=graceForecast;
    if(gap&&lastForecast&&sameManualObserver(safety)&&lastForecast.generation===generation&&lastForecast.commandId===lastCommand
      &&!lastForecast.forecast.researchOnly&&lastForecast.forecast.inputObservation.acquisition?.generation===analysisIntent.generation){
      const deadline=Date.parse(safety.recoveryDeadline),until=Math.min(deadline,Date.parse(lastForecast.forecast.expiresAt));
      if(at<until&&deadline<=at+5000)pending={record:lastForecast,since:at,deadline,until};
    }
    const block=JSON.stringify([safety.state,safety.incidentId,safety.reasons]);
    if(block!==lastSafetyBlock&&(running||lastForecast||controller)){cancel();lastSafetyBlock=block;}
    graceForecast=pending;
    lastForecast=null;
    if(running){
      if(safety.state==='syncing'&&(safety.boundaryGrace||safety.acquisitionGrace))state='waiting_for_current_data';
      else {running=false;
        if(safety.dataRecoveryEligible===true&&ownsAnalysisTransport(safety))state='waiting_for_data_recovery';
        else {analysisIntent=null;state='safety_paused';}}
    }
    return safety;
  }
  function sessionDeadline(){
    return ['active','completed'].includes(analysisSession.phase) && settings.roundLimit>0
      ? Date.parse(analysisSession.anchorStart)+settings.roundLimit*900000 : null;
  }
  function isRunning(){
    const deadline=sessionDeadline();
    if(analysisSession.phase==='active'&&deadline!==null&&now()>=deadline)reconcileSession(null);
    return running;
  }
  function reconcileSession(packet) {
    const currentTime=now();
    if (analysisSession.phase==='waiting' && running && (packet?.current?.usable || freshResearchContext(packet,currentTime))) {
      const o=packet.current.observation, start=Date.parse(o?.window?.start), end=Date.parse(o?.window?.end);
      if (o?.roundKey && Number.isFinite(start) && end-start===900000 && currentTime>=start && currentTime<end) {
        analysisSession={phase:'active',anchorStart:new Date(start).toISOString(),firstPartial:currentTime>start}; persist();
      }
    }
    const start=Date.parse(analysisSession.anchorStart);
    const deadline=sessionDeadline();
    if (analysisSession.phase==='active' && deadline!==null && currentTime>=deadline) {
      manualRatingsPause=null;
      analysisSession={...analysisSession,phase:'completed'}; cancel(); running=false;
      if(ratingsOnly())lastForecast=null;
      analysisIntent=null;
      forecastRefreshPending=false;
      waitUntil=null;
      entryAnalysisPause=null;
      state=key ? 'configured_stopped' : 'not_connected'; persist();
      clearFailure();
      void captureCostBoundary('end');
    }
    if(waitUntil!==null&&currentTime>=waitUntil){
      waitUntil=null;
      if(running&&state==='waiting_for_next_cycle')state='running';
    }
    if (deadlineTimer) { cancelSchedule(deadlineTimer); deadlineTimer=null; }
    if (analysisSession.phase==='active' && deadline!==null) {
      deadlineTimer=schedule(()=>{deadlineTimer=null;reconcileSession(null);},Math.min(2147483647,Math.max(1,deadline-currentTime)));
      deadlineTimer.unref?.();
    }
    const elapsed=Number.isFinite(start) ? Math.max(0,Math.floor((currentTime-start)/900000)+1) : 0;
    return {...analysisSession,limit:settings.roundLimit,elapsedWindows:settings.roundLimit ? Math.min(settings.roundLimit,elapsed) : elapsed,
      deadline:deadline===null ? null : new Date(deadline).toISOString(),coverage:'elapsed_windows_not_observed_count'};
  }

  function eligibleImageContext(packet) {
    return running && !ratingsOnly() && !!key && settings.screenshotEnabled && packet?.incompleteScans?.thresholdReached === true
      && freshResearchContext(packet, now()) && packet.evidenceAvailability?.archiveStatus !== 'unavailable';
  }
  function currentImage(packet) {
    const o = packet?.current?.observation;
    const staleImage = image && (image.metadata.roundKey !== o?.roundKey || image.metadata.sourceUrl !== o?.sourceUrl
      || now() < Date.parse(image.metadata.capturedAt) || now() - Date.parse(image.metadata.capturedAt) >= IMAGE_TTL_MS);
    const staleGrant = captureGrant && (captureGrant.generation !== generation
      || captureGrant.roundKey !== o?.roundKey || captureGrant.sourceUrl !== o?.sourceUrl
      || now() < captureGrant.issuedAt || now() - captureGrant.issuedAt >= IMAGE_TTL_MS);
    if ((image || captureGrant) && (!eligibleImageContext(packet) || staleImage || staleGrant)) {
      cancel(); imageReason = 'Image expired or current event changed; capture required';
    }
    return image;
  }
  function screenshotStatus(packet) {
    const availableImage = currentImage(packet);
    const requested = eligibleImageContext(packet);
    if (requested && !availableImage && !busy && now() - lastImageAt >= IMAGE_TTL_MS && !captureGrant) {
      captureGrant = {token:crypto.randomBytes(32).toString('hex'),issuedAt:now(),generation,
        roundKey:packet.current.observation.roundKey,sourceUrl:packet.current.observation.sourceUrl};
    }
    return {optedIn:settings.screenshotEnabled,requested,available:!!availableImage,
      kind:'about-settlement-terms',
      reason:!settings.screenshotEnabled ? 'Screenshot fallback is off' : !running || !key
        ? 'Start Jev before requesting a public About image' : !requested
          ? 'Waiting for repeated missing data and a fresh verified event' : availableImage
            ? 'About / settlement terms image ready; it does not verify prices or quotes' : imageReason,
      ...(availableImage ? {metadata:{...availableImage.metadata}} : {}),
      captureToken:captureGrant?.token || null,
      cooldownRemainingMs:Math.max(0, IMAGE_TTL_MS - (now() - lastImageAt))};
  }
  function acceptImage(body) {
    const packet = readContext(settings);
    currentImage(packet);
    if (!eligibleImageContext(packet)) throw Error('image capture not requested');
    if (busy || now() - lastImageAt < IMAGE_TTL_MS) throw Error('image capture cooldown');
    if (!captureGrant || body?.captureToken !== captureGrant.token
      || captureGrant.generation !== generation || Date.parse(body?.capturedAt) < captureGrant.issuedAt) {
      throw Error('capture token no longer current');
    }
    const candidate = validateImage(body,packet,now());
    image = candidate; captureGrant = null; lastImageAt = now(); imageReason = 'About / settlement terms image ready';
    return status();
  }
  function reconcileContext() {
    enforceSafety();
    if (!image && !captureGrant) return;
    try { currentImage(readContext(settings)); }
    catch { if (image || captureGrant) { cancel(); imageReason = 'Current context unavailable; capture discarded'; } }
  }
  function command(body) {
    if (!Number.isSafeInteger(body.commandId) || body.commandId < 1) throw Error('invalid command');
    if (body.commandId <= lastCommand) return false;
    graceForecast=null;lastCommand = body.commandId; return true;
  }
  function validKey(value) {
    return typeof value === 'string' && value.length >= 8 && value.length <= 512 && !/\s/.test(value);
  }
  function configure(body) {
    if (!validKey(body?.key) || (body.remember !== undefined && typeof body.remember !== 'boolean')) throw Error('invalid provider configuration');
    if (!command(body)) return status();
    manualRatingsPause=null;
    if (body.remember) {
      if (!credentialStore?.supported) { savedKey = {supported:false,saved:false,reason:'unsupported'}; throw Error('credential storage unavailable'); }
      try { credentialStore.save(body.key); savedKey = {supported:true,saved:true,reason:'saved'}; }
      catch { savedKey = {...savedKey,reason:'save_failed'}; throw Error('credential storage unavailable'); }
    }
    if(ratingsOnly())lastForecast=null;
    entryAnalysisPause=null;
    cancel();clearFailure();analysisIntent=null;forecastRefreshPending=false;keyEpoch++;keyCosts.invalidate(); key = body.key; running = false; state = 'configured_stopped';
    return status();
  }
  function forget(body) {
    if (!command(body)) return status();
    manualRatingsPause=null;
    if (!credentialStore?.supported) throw Error('credential storage unavailable');
    try { credentialStore.forget(); savedKey = {supported:true,saved:false,reason:'not_saved'}; }
    catch { savedKey = {...savedKey,reason:'forget_failed'}; throw Error('credential storage unavailable'); }
    return status();
  }
  function validAutoStartWindow(body,at){
    if(!Object.hasOwn(body,'autoStartWindow'))return true;
    const w=body.autoStartWindow,advisory=body.purpose==='ratings_only';
    if(body.action!=='start'||body.newSession!==true||!advisory&&body.purpose!==undefined||body.manualContinuation!==undefined
      ||running||busy||!w||Object.keys(w).sort().join(',')!=='anchorStart,deadline,limit,requestedAt'
      ||!Number.isSafeInteger(w.requestedAt)||w.requestedAt<0||w.requestedAt>at
      ||!Number.isInteger(w.limit)||w.limit<0||w.limit>20||w.limit!==settings.roundLimit
      ||(!advisory&&w.limit>0?body.autoContinuation!==true:body.autoContinuation!==undefined))return false;
    const anchor=Math.floor(w.requestedAt/900000)*900000;
    return w.anchorStart===new Date(anchor).toISOString()
      &&(w.limit===0?w.deadline===null:w.deadline===new Date(anchor+w.limit*900000).toISOString()&&at<anchor+w.limit*900000);
  }
  function autoStartPairCurrent(body,safety){
    if(!safety?.observerInstanceId||!safety.observerGeneration)return false;
    let packet;
    try{packet=readContext(settings);}catch{return false;}
    const o=packet?.current?.observation,pair=o?.acquisition,at=now();
    return validAutoStartWindow(body,at)&&packet.current?.liveUsable===true&&pair?.status==='paired'
      &&pair.generation===safety.observerGeneration&&ratingsPublishReady(packet)
      &&freshRatingsMarket({roundKey:o.roundKey,start:o.window?.start,end:o.window?.end,capturedAt:pair.capturedAt,boundary:false},at);
  }
  function control(body) {
    const promotion=body.action==='promote_ratings_entry'||body.action==='recheck_manual_entry';
    const entryAnalysisControl=body.action==='pause_entry_analysis'||body.action==='resume_entry_analysis';
    if(!validAutoStartWindow(body,now()))throw Error('invalid Auto start window');
    if (!promotion&&!entryAnalysisControl&&!['start', 'stop', 'disconnect', 'wait_next_cycle','continue_manual_ratings'].includes(body.action)) throw Error('invalid control');
    if(Object.hasOwn(body,'manualRatingsCountdown')&&(body.manualRatingsCountdown!==true||body.purpose!=='ratings_only'
      ||body.newSession!==true||body.action!=='start'||!(settings.roundLimit>0)))throw Error('invalid Manual ratings countdown');
    if(!continuationAllowed(body))throw Error('invalid Manual continuation');
    if(body.newSession!==undefined&&(body.action!=='start'||typeof body.newSession!=='boolean'))throw Error('invalid session control');
    if(body.purpose!==undefined&&(body.action!=='start'||body.purpose!=='ratings_only'))throw Error('invalid analysis purpose');
    if(Object.hasOwn(body,'priorOrderStart')&&!promotion&&body.action!=='continue_manual_ratings')throw Error('invalid prior order continuation');
    const scoped=hasFeedProof(body);
    if(scoped&&(body.action!=='start'||body.newSession!==true||body.purpose!==undefined
      ||Object.hasOwn(body,'manualPublicFeedResume')&&Object.hasOwn(body,'autoContinuation')))throw Error('invalid public feed start');
    if (!command(body)){
      if(scoped)throw Error('superseded public feed start');
      return promotion?refused('promotion_superseded'):status();
    }
    if(body.action==='continue_manual_ratings')return continueManualRatings(body);
    if(promotion)return promoteRatingsEntry(body);
    if(entryAnalysisControl){
      const {market}=body,at=now(),end=Date.parse(market?.roundEnd);
      reconcileSession(null);
      if(!running||ratingsOnly()||analysisSession.phase!=='active'||body.anchorStart!==analysisSession.anchorStart
        ||!Number.isFinite(end)||at<end-900000||at>=end)throw Error('invalid entry analysis pause');
      const observation=readContext(settings)?.current?.observation;
      if(!observation||observation.roundKey!==market.roundKey||observation.window?.end!==market.roundEnd
        ||contractFingerprint(observation)!==market.contractFingerprint)throw Error('invalid entry analysis pause');
      const pausing=body.action==='pause_entry_analysis';
      entryAnalysisPause=pausing?{roundKey:market.roundKey,contractFingerprint:market.contractFingerprint,roundEnd:market.roundEnd}:null;
      cancel();lastForecast=null;forecastRefreshPending=false;
      state=pausing?'entry_analysis_paused':'waiting_for_current_data';
      return status();
    }
    manualRatingsPause=null;
    if(body.action==='stop'||body.action==='disconnect'){if(ratingsOnly())lastForecast=null;clearFailure();analysisIntent=null;forecastRefreshPending=false;}
    if(body.action==='start'){
      if(scoped&&!manualFeedIdle())throw Error('public feed start unavailable');
      if(ratingsOnly())return status();
      const safety=enforceSafety();
      const research=body.purpose==='ratings_only';
      if(research && (busy||running))return status();
      if(!validFeedStart(body,safety))throw Error('public feed start unavailable');
      if(body.autoStartWindow&&!autoStartPairCurrent(body,safety))return status();
      if(research
        ? !matchesRatingsStart(safety,body)
        : safety&&(!safety.resumeAvailable||!resumeSafety(body.acknowledgedIncidentId,body.manualPublicFeedResume??body.currentMarketResume))){
        cancel();running=false;lastForecast=null;state='safety_paused';return status();
      }
      if(body.autoStartWindow){
        const scoped=getSafety();
        const ready=research?matchesRatingsStart(scoped,body)
          :scoped?.ready===true&&scoped.state==='healthy'&&scoped.incidentId===null;
        if(!ready||scoped.observerInstanceId!==safety.observerInstanceId||scoped.observerGeneration!==safety.observerGeneration
          ||!autoStartPairCurrent(body,scoped))return status();
      }
      if(key)analysisIntent=bindContinuation({startedAt:now(),generation:safety?.observerGeneration||null,instanceId:safety?.observerInstanceId||null,
        ...((body.manualContinuation===true||body.autoContinuation===true)&&safety?.observerInstanceId&&safety?.observerGeneration
          ?{continuationMode:body.autoContinuation===true?'auto':'manual'}:{}),
        ...(body.manualRatingsCountdown===true?{manualRatingsCountdown:true,checkedAt:now()}:{}),
        ...(research?{purpose:'ratings_only',incidentId:safety.incidentId,market:safety.ratingsOnlyMarket}:{})});
      if(lastError){clearFailure();lastStartedAt=-Infinity;lastForecast=null;state=running?'running':state;}
    }
    reconcileSession(null);
    if(body.action==='wait_next_cycle'){
      const end=Date.parse(body.roundEnd),current=now();
      if(!running||analysisSession.phase!=='active'||!Number.isFinite(end)
        ||end!==Math.floor(current/900000)*900000+900000)throw Error('invalid cycle wait');
      cancel();lastForecast=null;waitUntil=end;state='waiting_for_next_cycle';return status();
    }
    if (body.action === 'start' && running && body.newSession!==true) return status();
    if(body.action==='start'&&key&&running)ratingsStopReason=null;
    if (body.action === 'start' && key && (body.newSession===true||['idle','completed'].includes(analysisSession.phase))) {
      forecastRefreshPending=false;
      const window=body.autoStartWindow;
      analysisSession=window?{phase:'active',anchorStart:window.anchorStart,firstPartial:window.requestedAt>Date.parse(window.anchorStart)}
        :{phase:'waiting',anchorStart:null,firstPartial:false};
      persist();
      lastForecast=null;lastRequestedCapture=null;lastStartedAt=-Infinity;lastStartedRound=null;lastGapMs=null;lastDueWait=null;
    }
    cancel();waitUntil=null;entryAnalysisPause=null;
    if (body.action === 'disconnect') {key='';keyEpoch++;keyCosts.invalidate();}
    running = body.action === 'start' && !!key;
    startRefusedNotConnected = body.action === 'start' && !running;
    if(running)stopObserved=false;
    else if(body.action==='stop'||body.action==='disconnect')stopObserved=true;
    state = !key ? 'not_connected' : running ? 'running' : 'configured_stopped';
    if(body.action==='stop')void captureCostBoundary('end');
    return status();
  }
  function stop() {
    startRefusedNotConnected=false;
    manualRatingsPause=null;
    if(ratingsOnly())lastForecast=null;
    cancel();
    clearFailure();
    analysisIntent=null;
    forecastRefreshPending=false;
    waitUntil=null;
    entryAnalysisPause=null;
    running=false;
    stopObserved=true;
    state=key?'configured_stopped':'not_connected';
    void captureCostBoundary('end');
  }
  function updateSettings(body) {
    // The countdown and cadence have independent controls. Update one field
    // against the latest snapshot without replaying the other form's drafts.
    const single=body&&Object.keys(body).length===1&&(Object.hasOwn(body,'roundLimit')||Object.hasOwn(body,'intervalSeconds'));
    const next=single?{...settings,...body}:{intervalSeconds:body.intervalSeconds,screenshotEnabled:body.screenshotEnabled,
      missingScanThreshold:body.missingScanThreshold,roundLimit:body.roundLimit ?? settings.roundLimit,
      decisionCosts:body.decisionCosts===undefined?{...settings.decisionCosts}:body.decisionCosts};
    if (!validSettings(next)) throw Error('invalid settings');
    if(ratingsOnly()&&next.roundLimit!==settings.roundLimit)throw Error('active ratings countdown is fixed');
    if(analysisIntent?.continuationMode&&next.roundLimit!==settings.roundLimit)analysisIntent.continuationMode=null;
    const costsChanged=Object.keys(UNKNOWN_DECISION_COSTS).some(name=>next.decisionCosts[name]!==settings.decisionCosts[name]);
    settings = structuredClone(next);
    if(costsChanged){cancel();lastForecast=null;lastRequestedCapture=null;}
    persist();
    if (!settings.screenshotEnabled && (image || captureGrant)) cancel();
    imageReason = settings.screenshotEnabled ? 'Put the public About section in view to permit a verified crop' : 'Screenshot fallback is off';
    return status();
  }
  function runtimeState() {
    enforceSafety();
    return {state,running};
  }
  function status() {
    const safety=enforceSafety();
    let current = null;
    try { current = readContext(settings);contextFailure=null; } catch(error) { contextFailure=contextReason(error); }
    if(ratingsOnly()&&!analysisIntent.manualRatingsReconnect&&safety?.ratingsOnlyReady===true&&current?.current?.usable)bindRatingsObservation(current.current.observation);
    const sessionStatus = reconcileSession(current);
    reconcileManualMarket(current,safety);
    const screenshot = screenshotStatus(current);
    const active = state==='running'||state==='requesting';
    // The next capture can be pending while the previous recorded pair is still fresh enough for display.
    const valid = running && (active||requireLive&&state==='waiting_for_current_data') && lastForecast && !lastForecast.forecast.researchOnly && current?.current.usable
      && (!requireLive||ratingsPublishReady(current))
      && current.current.observation.roundKey === lastForecast.forecast.roundKey
      && contractFingerprint(current.current.observation) === lastForecast.forecast.contractFingerprint
      && now() < Date.parse(lastForecast.forecast.expiresAt);
    const eligibleRecommendation = valid && active && !ratingsOnly() && (!requireLive||requestReady(current)) ? recommendation(lastForecast.result,current,
      getEligibility(current.current.observation.roundKey),now()) : null;
    const estimate = buildEstimate(lastForecast?.forecast);
    const sameRound = !!(estimate && current?.current?.observation?.roundKey === estimate.roundKey);
    const inputsMatch = !!(sameRound && fingerprint(current) === lastForecast.forecast.inputFingerprint);
    const termsMatch = !!(sameRound && contractFingerprint(current.current.observation)===lastForecast.forecast.contractFingerprint);
    const expired = !!(estimate && now() >= Date.parse(estimate.expiresAt));
    const reasonCodes = [
      ...(!estimate ? ['no_estimate'] : []),...(!running || !key ? ['provider_stopped'] : []),
      ...(!current || lastError ? ['provider_unavailable'] : []),...(lastError?[lastError.code]:[]),
      ...(estimate && !sameRound ? ['round_changed'] : []),...(sameRound && !termsMatch ? ['terms_changed'] : []),
      ...(expired ? ['expired'] : []),...(current && !current.current?.usable ? ['incomplete'] : []),
      ...(lastForecast?.forecast.researchOnly ? ['image_research'] : []),...(ratingsOnly()?['ratings_only']:[]),...(eligibleRecommendation?.reasonCodes || []),
    ];
    let workflowStep = state;
    if(state==='running'&&sessionStatus.phase==='waiting')workflowStep='waiting_for_current_data';
    else if(state==='configured_stopped'||state==='not_connected'){
      if(state==='not_connected'&&startRefusedNotConnected)workflowStep='start_refused_not_connected';
      else if(sessionStatus.phase==='completed')workflowStep='countdown_completed';
      else if(stopObserved)workflowStep='stopped';
      else workflowStep=sessionStatus.phase==='idle'&&!persistenceBlocked?'before_start':'inactive';
    }
    return {configured:!!key, running, purpose:ratingsOnly()?'ratings_only':null,
      workflowStep,
      workflowNote:'Observer collects independently. With neither Manual nor Auto active, Jev is expected to be idle. Start Manual starts Jev after its checks pass. Check safety and current inputs for Start readiness. Check Buy eligibility separately from ratings.',
      ...(analysisIntent?.manualRatingsReconnect?{manualRatingsReconnectPending:true}:{}),
      ...(analysisIntent?.manualRatingsReconnectFromGeneration?{manualRatingsReconnectFromGeneration:analysisIntent.manualRatingsReconnectFromGeneration}:{}),
      ...(ratingsStopReason&&state==='safety_paused'?{ratingsStopReason}:{}),
      ...(manualRatingsPause?{manualRatingsPause:{...manualRatingsPause.proof}}:{}),
      ...(manualRatingsPause?.transport&&manualRatingsPause.intent.continuationMode==='manual'
        &&manualRatingsPause.proof.observerGeneration!==safety.observerGeneration?{manualPauseAwaitingPair:true}:{}),
      ...(manualRatingsPause?.transport&&manualRatingsPause.transport.generation!==manualRatingsPause.proof.observerGeneration
        ?{[manualRatingsPause.intent.continuationMode+'PauseOriginGeneration']:manualRatingsPause.transport.generation}:{}),
      ...(ratingsOnly()&&(analysisIntent.inherited||analysisIntent.manualRatingsCountdown)&&running&&state==='waiting_for_current_data'&&!lastForecast&&!safety?.ratingsOnlyReady?{ratingsRolloverWaiting:true}:{}),
      ratingsOnlyInstrumentId:ratingsOnly()?analysisIntent.market.exchangeContractId??null:null,
      ...(running&&entryAnalysisPause?{entryAnalysisPause:{...entryAnalysisPause}}:{}),
      requestInFlight:busy, state, safety,analysisResumePending:!!analysisIntent&&!running&&state==='waiting_for_data_recovery',forecastRefreshPending, savedKey:{...savedKey}, settings:structuredClone(settings),
      lastError:lastError?{...lastError}:null,retryAt:lastError?.retryAt??null,
      decisionMath:current?.decisionMath || null,
      cadence:{lastStartedAt:Number.isFinite(lastStartedAt)?new Date(lastStartedAt).toISOString():null,
        lastGapMs,lastDueWait:lastDueWait&&{...lastDueWait}},
      calls, discarded, reportedCost:cost,runningCostEstimate:runningCostEstimate(),costStudy:keyCosts.status(),
      supportsRoundLimitOnly:true,persistence:{...persistence,coverageStartedAt,priorCoverage:'unknown'},analysisSession:sessionStatus,
      recommendation:eligibleRecommendation,
      lastForecast:lastForecast?.forecast || null,
      lastSuccessfulForecast:lastSuccessfulForecast ? structuredClone(lastSuccessfulForecast) : null,
      estimate,estimateValidity:{forecastCurrent:!!valid,eligible:!!eligibleRecommendation?.action?.startsWith('BUY '),
        sameRound,inputsMatch,termsMatch,expired,asOfEstimate:true,reasonCodes:[...new Set(reasonCodes)]},
      screenshot,
      incompleteScans:current?.incompleteScans || null,
      contextBytes:current ? Buffer.byteLength(JSON.stringify(current)) : null,
      contextStatus:{status:current?'ready':'unavailable',reason:contextFailure}};
  }
  async function tick() {
    const safety=enforceSafety();reconcileSession(null);
    if (!running || !key) return {status:'not_started'};
    if(analysisIntent?.manualRatingsReconnect||safety&&safety.ready!==true&&!(ratingsOnly()&&safety.ratingsOnlyReady===true)){
      noteWait('safety_wait');return {status:'waiting_for_current_data'};
    }
    if(entryAnalysisPause&&waitUntil===null&&now()<Date.parse(entryAnalysisPause.roundEnd)){
      forecastRefreshPending=false;noteWait('next_cycle');state='entry_analysis_paused';return {status:state};
    }
    if (busy) {noteWait('busy');return {status:'busy'};}
    if(lastError&&(lastError.recovery==='manual'||now()<Date.parse(lastError.retryAt))){noteWait('provider_delay');failureState();return {status:state,code:lastError.code,retryAt:lastError.retryAt};}
    let packet;
    try{packet=readContext(settings);contextFailure=null;}
    catch(error){
      contextFailure=contextReason(error);lastForecast=null;graceForecast=null;forecastRefreshPending=true;state='waiting_for_current_data';
      noteWait('context_unavailable');return {status:'context_unavailable',reason:contextFailure};
    }
    reconcileSession(packet);
    reconcileManualMarket(packet,safety);
    if (!running) return {status:'not_started'};
    if (analysisSession.phase !== 'active') {noteWait('session_wait');return {status:'waiting_for_current_data'};}
    if(waitUntil!==null){noteWait('next_cycle');state='waiting_for_next_cycle';return {status:state};}
    const ready=requestReady(packet);
    if(entryAnalysisPause){
      const next=packet.current?.observation, start=Date.parse(next?.window?.start),end=Date.parse(next?.window?.end),at=now();
      if(!packet.current?.usable||!next?.roundKey||next.roundKey===entryAnalysisPause.roundKey
        ||!(start>=Date.parse(entryAnalysisPause.roundEnd)&&at>=start&&at<end&&end-start===900000)||!ready){
        noteWait('next_cycle');state='entry_analysis_paused';return {status:state};
      }
      entryAnalysisPause=null;
    }
    if(!ready){noteWait('request_not_ready');state='waiting_for_current_data';return {status:state};}
    bindRatingsObservation(packet.current?.observation);
    if(!running)return {status:'not_started'};
    const capture=packet.current?.observation?.acquisition;
    const captureId=capture?JSON.stringify([capture.generation,capture.cycleId]):null;
    if(requireLive&&(!captureId||captureId===lastRequestedCapture)){
      noteWait(captureId?'duplicate_capture':'capture_missing');state='waiting_for_current_data';return {status:state};
    }
    const roundChanged = packet.current?.usable && packet.current.observation?.roundKey
      && lastStartedRound && packet.current.observation.roundKey !== lastStartedRound;
    const nextDue=lastStartedAt+settings.intervalSeconds*1000;
    if (now()<nextDue){
      if(roundChanged){
        state='waiting_for_current_data';
        return {status:'not_due',reason:'round_changed',retryAt:new Date(nextDue).toISOString()};
      }
      if(graceForecast&&sameManualObserver(safety)&&ratingsPublishReady(packet)&&now()<graceForecast.until){
        lastForecast={...graceForecast.record,generation};
        graceForecast=null;
      }
      if(!graceForecast&&state==='waiting_for_current_data' && packet.current?.usable)state='running';
      return {status:'not_due'};
    }
    graceForecast=null;
    const observation = packet.current.observation;
    const attachedImage = currentImage(packet);
    const researchOnly = !packet.current.usable && !!attachedImage && eligibleImageContext(packet);
    if ((!packet.current.usable && !researchOnly) || !observation?.roundKey || packet.evidenceAvailability?.archiveStatus === 'unavailable') {
      noteWait('inputs_unavailable');state = 'waiting_for_current_data'; return {status:state};
    }
    if (attachedImage) {
      const {captureToken:unusedCaptureToken,...imageStatus} = screenshotStatus(packet);
      packet.screenshot = {...imageStatus,metadata:{...attachedImage.metadata},
        scope:'About / settlement terms only; not chart, current price, or executable quotes',researchOnly};
    }
    const token = generation,commandId=lastCommand;
    const signature = fingerprint(packet);
    const contractSignature=contractFingerprint(observation);
    const expiry = inputExpiryMs(observation,packet.current.spotContext,Date.parse(packet.asOf),attachedImage?.metadata||null);
    if(lastError?.recovery==='cooldown')episodeFailures=0;
    const previousStart=lastStartedAt;
    busy = true; state = 'requesting'; lastStartedAt = now();
    lastGapMs=Number.isFinite(previousStart)?lastStartedAt-previousStart:null;
    lastStartedRound = observation.roundKey;lastRequestedCapture=captureId; calls++; persist();
    if(ratingsOnly() && stateStore?.supported && !persistence.available){
      calls--;busy=false;enforceSafety();return {status:'not_started'};
    }
    const active = new AbortController(); controller = active;
    const timeout = setTimeout(() => active.abort(), 5000);
    const usageId=crypto.randomUUID();let costReceived=false;usage('request',usageId);
    try {
      const matchedPayouts=getMatchedPayouts?.(capture);
      const result = await requestForecast(packet, key, active.signal, fetchImpl, attachedImage,now,matchedPayouts);
      costReceived=true;usage('complete',usageId,result.cost);
      cost += result.cost;
      enforceSafety();
      const current = readContext(settings);
      currentImage(current);
      if(token===generation)bindRatingsObservation(current.current.observation);
      if (token !== generation || !running || now() >= expiry || (!current.current.usable && !researchOnly)
        || (ratingsOnly()&&!ratingsPublishReady(current))
        || (researchOnly && !eligibleImageContext(current))
        || current.current.observation?.roundKey !== observation.roundKey
        || contractFingerprint(current.current.observation) !== contractSignature) {
        discarded++; return {status:'discarded'};
      }
      const at = new Date(now()).toISOString();
      const inputState = forecastState(packet,matchedPayouts);
      const inputHash = crypto.createHash('sha256').update(JSON.stringify(inputState)).digest('hex');
      const forecast = {kind:'uncalibrated', method:'jev-noul-v1', probabilityYes:result.probabilityYes,
        modelAction:result.choice,actionConfidence:result.confidence, strength:result.strength, model:result.model,
        strengthEvidence:result.strengthEvidence,
        inputTokens:result.inputTokens, reportedCost:result.cost, inputAsOf:packet.asOf,
        inputHash, inputFingerprint:signature,contractFingerprint:contractSignature,inputObservation:{...observation, spotContext:packet.current.spotContext}, roundKey:observation.roundKey,
        expiresAt:new Date(expiry).toISOString(), recommendation:recommendation(result, packet,
          ratingsOnly()?{state:'unknown',hold:true}:getEligibility(observation.roundKey),now()),
        ...(attachedImage ? {image:{...attachedImage.metadata},researchOnly} : {})};
      const reference = crypto.createHash('sha256').update(observation.roundKey + '|' + at).digest('hex');
      const record = {type:'forecast', at, reference, forecast};
      try{await appendForecast(record);}catch{throw new ForecastFailure('archive_append_failed');}
      const latestSafety=enforceSafety();
      if (token !== generation || !running || now()>=expiry) { discarded++; return {status:'discarded'}; }
      const latest=readContext(settings);
      if(ratingsOnly())bindRatingsObservation(latest.current.observation);
      if(token!==generation || !running || now()>=expiry
        || (!latest.current.usable&&!researchOnly)
        || (ratingsOnly()&&(!latestSafety?.ratingsOnlyReady||!ratingsPublishReady(latest)))
        || (researchOnly&&!eligibleImageContext(latest))
        || latest.current.observation?.roundKey!==observation.roundKey
        || contractFingerprint(latest.current.observation)!==contractSignature){
        discarded++;return {status:'discarded'};
      }
      const entryForecast = !researchOnly && inputState.btcCycleStats
        ? {...forecast,btcCycleStats:inputState.btcCycleStats} : forecast;
      clearFailure();lastForecast = {...record, forecast:entryForecast,result,generation:token,commandId}; state = 'running';forecastRefreshPending=false;
      lastSuccessfulForecast = structuredClone(forecast);
      try{onAcceptedForecast(simulationState());}catch{}
      if (attachedImage && image === attachedImage) { image = null; imageReason = 'Image sent; a fresh public crop is required for another request'; }
      return {status:'forecast_recorded'};
    } catch(error) {
      if(!costReceived&&error instanceof ForecastFailure&&error.reportedCost!==null){costReceived=true;cost+=error.reportedCost;usage('complete',usageId,error.reportedCost);}
      if(!costReceived)usage('unknown',usageId);
      if (token === generation) recordFailure(error);
      else discarded++;
      return {status:token === generation ? state : 'discarded',...(token===generation?{code:lastError.code,retryAt:lastError.retryAt}:{})};
    } finally {
      clearTimeout(timeout); if (controller === active) controller = null; busy = false;
      if (token === generation && state === 'requesting') state = 'running';
      persist();
    }
  }
  reconcileSession(null);
  function simulationState(){
    const deadline=sessionDeadline();
    const estimate=runningCostEstimate(),planning=planningCosts(settings,estimate);
    return {running:isRunning(),forecast:lastForecast?.forecast?structuredClone(lastForecast.forecast):null,
      decisionCosts:planning.decisionCosts,planningCostBasis:planning.planningCostBasis,
      runningCostEstimate:estimate,sessionId:analysisSession.anchorStart,
      sessionDeadline:deadline===null?null:new Date(deadline).toISOString()};
  }
  return {configure, forget, control, stop, updateSettings, status, runtimeState, tick, acceptImage, reconcileContext,simulationState,captureCostBoundary,canCaptureCostStart,
    isRunning,entryResearchRunning:()=>isRunning()&&!ratingsOnly()};
}
module.exports = {createProviderSession};
