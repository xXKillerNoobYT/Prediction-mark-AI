'use strict';
const {randomUUID}=require('node:crypto');
const {emptyState,validState,matchesRoundWindow,DELIVERY}=require('./incident-store.cjs');
const Market=require('../extension/market.js');
const {matchesPublicFeedResume,observationTimeFresh}=require('../extension/public-records.js');
const SettlementProof=require('../extension/public-settlement-proof.js');
const clone=v=>JSON.parse(JSON.stringify(v));
const age=(value,now)=>{const n=now-Date.parse(value);return Number.isFinite(n)?n:null;};
const fresh=(value,now)=>{const n=age(value,now);return n!==null&&n>=0&&n<5000;};
const MANUAL_AUDIT='manual-current-entry-audit/v1';
const AUTO_AUDIT='auto-current-entry-audit/v1';
function priorStartProofShape(proof,at,targetMode=null){
  if(!proof||typeof proof!=='object'||Array.isArray(proof))return false;
  const keys=Object.keys(proof).sort().join(',');
  if(keys==='contractFingerprint,eventId,incidentId,instrumentId,observerGeneration,priorOrderMarkets,roundKey,symbol')return true;
  const audit=proof.currentEntryAudit;
  return keys==='contractFingerprint,currentEntryAudit,eventId,incidentId,instrumentId,observerGeneration,priorOrderMarkets,roundKey,symbol'
    &&audit&&typeof audit==='object'&&!Array.isArray(audit)&&Object.keys(audit).sort().join(',')==='contractFingerprint,coverageStartedAt,roundKey,schema,validatedAt'
    &&(audit.schema==='current-entry-audit/v1'||targetMode==='manual'&&audit.schema===MANUAL_AUDIT
      ||targetMode==='auto'&&audit.schema===AUTO_AUDIT)
    &&audit.roundKey===proof.roundKey&&audit.contractFingerprint===proof.contractFingerprint
    &&Number.isSafeInteger(audit.coverageStartedAt)&&audit.coverageStartedAt>=0&&audit.coverageStartedAt<=audit.validatedAt
    &&Number.isSafeInteger(audit.validatedAt)&&audit.validatedAt<=at&&at-audit.validatedAt<5000;
}
function priorIncidentBound(issue,snapshot,input){
  return matchesRoundWindow(issue?.executionRoundKey,issue?.window)&&matchesRoundWindow(snapshot?.roundKey,snapshot?.window)
    &&Date.parse(issue.window.end)<=Date.parse(snapshot.window.start)
    &&(input?.executionUncertain!==true||input.executionIssueRound===issue.executionRoundKey);
}
const ACQUISITION_REASONS=new Set(['event_missing','event_stale','btc_missing','btc_stale','quotes_missing','quotes_stale','capture_unpaired','source_unverified']);
const ANALYSIS_RECOVERY_REASONS=new Set([...ACQUISITION_REASONS,'round_expired','transport_disconnected']);
const RECOVERABLE_DISCONNECTS=new Set(['capture_ack_timeout','socket_closed','socket_error','superseded']);
function ownsTransport(origin,connection={}){
  if(!origin)return false;
  if((connection.hardDisconnectSequence??0)!==(origin.hardDisconnectSequence??0))return false;
  if(!origin.instanceId)return connection.connected===true&&connection.generation===origin.generation;
  if(connection.instanceId!==origin.instanceId)return false;
  return !connection.lastDisconnectReason||RECOVERABLE_DISCONNECTS.has(connection.lastDisconnectReason)
    ||Number.isSafeInteger(connection.disconnectSequence)&&connection.disconnectSequence<=origin.disconnectSequence;
}
const identity=s=>typeof s.roundKey==='string'&&typeof s.eventUrl==='string'&&s.terms&&typeof s.terms==='object'
  ?JSON.stringify([s.roundKey,s.eventUrl,s.terms,s.exchangeContractId||null]):null;
function btcSettlementSemantics(s){
  const family=Market.settlementFamily(s);
  if(!family)return null;
  for(const side of ['YES','NO']){
    const q=s.quoteStatus?.[side],e=q?.quoteEvidence;
    if(!e&&family==='closing_brti_at_least_opening_brti'&&!s.exchangeContractId)continue;
    if(!e?.eventId||!s.exchangeContractId||e.instrumentId!==s.exchangeContractId
      ||e.eventId!==s.quoteStatus.YES?.quoteEvidence?.eventId||e.symbol!==s.quoteStatus.YES?.quoteEvidence?.symbol
      ||e.sourceUrl!==s.eventUrl||e.roundKey!==s.roundKey||!Market.matchesQuoteSymbol(e.symbol,s.terms)
      ||q.condition!=='or above'||q.threshold!==s.threshold)return null;
  }
  return family;
}
function freshPair(s,now,maxAgeMs=4999,maxSkewMs=2000){
  const pair=s.acquisition;
  const timely=value=>observationTimeFresh(value,now,maxAgeMs);
  const sourceFresh=source=>source?.sourceStatus==='fresh'&&['lastReadAt','lastSourceUpdateAt'].every(key=>timely(source[key]));
  return sourceFresh(s.sourceHealth)&&sourceFresh(s.spotContext)
    &&pair?.status==='paired'&&Number.isFinite(pair.pairSkewMs)&&pair.pairSkewMs>=0&&pair.pairSkewMs<=maxSkewMs
    &&['eventReadAt','spotReadAt','capturedAt'].every(key=>timely(pair[key]))
    &&pair.eventReadAt===s.sourceHealth.lastReadAt&&pair.spotReadAt===s.spotContext.lastReadAt;
}
function recoveredPublicMarket(input,at){
  const {snapshot:s,connection}=input;
  const maxAgeMs=input.observationMaxAgeMs===undefined?4999:input.observationMaxAgeMs;
  const timely=value=>observationTimeFresh(value,at,maxAgeMs);
  if(!connection?.connected||!connection.instanceId||!connection.generation||input.identityConflict||input.executionUncertain
    ||s?.logStatus!=='recording'||s.liveUsable!==true||s.acquisition?.generation!==connection.generation
    ||!freshPair(s,at,maxAgeMs,input.observationMaxAgeMs===undefined?2000:maxAgeMs)||!timely(s.observedAt)||!timely(s.spotContext.observedAt)
    ||!(Date.parse(s.window?.start)<=at&&at<Date.parse(s.window?.end))||btcSettlementSemantics(s)===null)return null;
  const quotes=['YES','NO'].map(side=>s.quoteStatus?.[side]?.quoteEvidence);
  const first=quotes[0];
  if(!s.exchangeContractId||!first?.eventId||!first.symbol)return null;
  for(const q of quotes){
    if(!q||q.roundKey!==s.roundKey||q.sourceUrl!==s.eventUrl||q.instrumentId!==s.exchangeContractId
      ||q.eventId!==first.eventId||q.symbol!==first.symbol||![q.receivedAt,q.sourceUpdatedAt,q.validatedAt].every(timely))return null;
    if(q.kind==='companion-public-book'){
      if(!fresh(q.identityVerifiedAt,at)||!fresh(q.metadataReceivedAt,at))return null;
    }else if(q.kind!=='public-marketdata'||!fresh(q.domCorroboratedAt??q.validatedAt,at))return null;
  }
  return {roundKey:s.roundKey,sourceUrl:s.eventUrl,eventId:first.eventId,instrumentId:s.exchangeContractId,symbol:first.symbol};
}
function rolloverTransport(origin,connection){
  if(!ownsTransport(origin,connection)||!Number.isSafeInteger(connection.disconnectSequence)
    ||!Number.isSafeInteger(origin.disconnectSequence)||origin.disconnectSequence<0)return false;
  if(connection.connected===true&&connection.generation===origin.generation)
    return connection.disconnectSequence===origin.disconnectSequence;
  if(connection.disconnectSequence<=origin.disconnectSequence||!RECOVERABLE_DISCONNECTS.has(connection.lastDisconnectReason))return false;
  return connection.connected===false?connection.generation===null
    :connection.connected===true&&typeof connection.generation==='string'&&!!connection.generation;
}
function rolloverPosition(origin,s,connection,now){
  if(!origin?.instanceId||origin.pairedProofKnown!==true||origin.hardDisconnectProofKnown!==true
    ||!Number.isSafeInteger(connection?.hardDisconnectSequence)||connection.hardDisconnectSequence<0
    ||!rolloverTransport(origin,connection)||origin.start%900000!==0||origin.end!==origin.start+900000
    ||now<origin.end||now>=origin.end+900000||origin.settlementSemantics===null)return null;
  const start=Date.parse(s.window?.start),end=Date.parse(s.window?.end);
  if(start===origin.start&&end===origin.end&&identity(s)===origin.identity)return 'old';
  return start===origin.end&&end===start+900000&&start===Math.floor(now/900000)*900000
    &&!!identity(s)&&origin.settlementSemantics===btcSettlementSemantics(s)?'next':null;
}
function completeRecoveryPair(s,now){
  const start=Date.parse(s.window?.start),pair=s.acquisition;
  return freshPair(s,now)&&pair.pairSkewMs===Math.abs(Date.parse(pair.eventReadAt)-Date.parse(pair.spotReadAt))
    &&Date.parse(pair.capturedAt)>=Math.max(Date.parse(pair.eventReadAt),Date.parse(pair.spotReadAt))
    &&['YES','NO'].every(side=>{
      const q=s.quoteStatus?.[side],e=q?.quoteEvidence;
      if(e){
        const times=e.kind==='companion-public-book'?[e.identityVerifiedAt,e.metadataReceivedAt]
          :e.kind==='public-marketdata'?[e.domCorroboratedAt??e.validatedAt]:[null];
        if(e.sourceUpdatedAt!==q.observedAt||e.kind==='companion-public-book'&&Date.parse(e.sourceUpdatedAt)>Date.parse(e.receivedAt)
          ||Date.parse(e.validatedAt)>Date.parse(s.observedAt)
          ||![...times,e.receivedAt,e.validatedAt].every(time=>fresh(time,now)&&Date.parse(time)>=start&&Date.parse(time)<=Date.parse(e.validatedAt)))return false;
      }
      return q?.side===side&&q.status==='fresh'&&fresh(q.observedAt,now)&&Date.parse(q.observedAt)>=start
        &&Number.isFinite(q.bid)&&Number.isFinite(q.ask)&&q.bid>=0&&q.bid<=q.ask&&q.ask<=100;
    });
}
function verifiedLaterQuarter(origin,s,connection,now){
  const start=Date.parse(s.window?.start),end=Date.parse(s.window?.end);
  return origin.allowed===true&&!!origin.instanceId&&ownsTransport(origin,connection)
    &&origin.hardDisconnectProofKnown===true&&origin.pairedProofKnown===true
    &&Number.isSafeInteger(connection?.hardDisconnectSequence)&&connection.hardDisconnectSequence>=0
    &&start>=origin.end&&start%900000===0&&end===start+900000&&start===Math.floor(now/900000)*900000
    &&origin.settlementSemantics!==null&&origin.settlementSemantics===btcSettlementSemantics(s)
    &&completeRecoveryPair(s,now);
}
function assess({snapshot={},connection={},collectorStopped=false,executionUncertain=false,observationMaxAgeMs=4999},now){
  const s=snapshot,reasons=[];
  const observed=value=>observationTimeFresh(value,now,observationMaxAgeMs);
  if(!s.observedAt)reasons.push('event_missing');else if(!observed(s.observedAt))reasons.push('event_stale');
  if(!s.spotContext?.observedAt)reasons.push('btc_missing');else if(!observed(s.spotContext.observedAt))reasons.push('btc_stale');
  const start=Date.parse(s.window?.start),end=Date.parse(s.window?.end),validWindow=Number.isFinite(start)&&end-start===900000;
  if(!validWindow)reasons.push('round_unverified');
  if(validWindow&&now>=end)reasons.push('round_expired');else if(validWindow&&now<start)reasons.push('round_future');
  const quotes=['YES','NO'].map(side=>s.quoteStatus?.[side]);
  const observable=quotes.filter(q=>Number.isFinite(q?.bid)||Number.isFinite(q?.ask));
  if(!observable.length)reasons.push('quotes_missing');
  else if(!observable.some(q=>['fresh','partial'].includes(q.status)&&observed(q.observedAt)))reasons.push('quotes_stale');
  if(connection.connected!==true)reasons.push('transport_disconnected');
  if(s.liveUsable!==true||s.acquisition?.generation!==connection.generation)reasons.push('capture_unpaired');
  if(s.liveMissing?.some(r=>/source freshness/.test(r)))reasons.push('source_unverified');
  if(['unavailable','restore_unavailable'].includes(s.logStatus))reasons.push('archive_unavailable');
  if(executionUncertain)reasons.push('execution_uncertain');
  const bounded=v=>v===null?null:Math.max(-1,Math.min(86400000,Math.trunc(v)));
  const source=v=>['fresh','stale','missing'].includes(v)?v:'unverified';
  return {ready:!collectorStopped&&validWindow&&reasons.length===0,stopped:collectorStopped,boundaryGrace:false,acquisitionGrace:false,recoveryDeadline:null,
    reasons:[...new Set(reasons)],seen:!!(s.observedAt&&s.spotContext?.observedAt),
    window:validWindow?{start:new Date(start).toISOString(),end:new Date(end).toISOString()}:null,
    captureAgesMs:{event:bounded(age(s.observedAt,now)),btc:bounded(age(s.spotContext?.observedAt,now)),
      yes:bounded(age(quotes[0]?.observedAt,now)),no:bounded(age(quotes[1]?.observedAt,now))},
    sourceStates:{event:source(s.sourceHealth?.sourceStatus),btc:source(s.spotContext?.sourceStatus)}};
}
function createSafetySupervisor({now=Date.now,store=null,buildVersion='0.0.6',onIncident=()=>{},sustainedMs=15000}={}){
  let state=emptyState(),storeFailed=false,hasBeenReady=false,lastHealthyAt=null,lastHealthyWindow=null,lastInput=null,lastAssessment=null,badSince=null;
  let acquisitionRecovery=null,lastClock=null,publicFault=null;
  const recoveryOrigins=new Map();
  try{if(store?.supported){const saved=store.load();if(!validState(saved))throw Error();state=saved;
    let changed=false;for(const i of state.incidents)if(['running','launching'].includes(i.delivery.state)){i.delivery.state='blocked';i.delivery.reason='repair_interrupted';changed=true;}
    if(changed)store.save(state);}}
  catch{storeFailed=true;}
  const active=()=>state.incidents.find(i=>i.id===state.activeId)||null;
  const restored=active();
  if(restored?.executionPublicFaultAt)publicFault={incidentId:restored.id,at:Date.parse(restored.executionPublicFaultAt),generation:null,cycle:0};
  function persist(){if(!store?.supported)return;try{store.save(state);}catch{storeFailed=true;}}
  function trip(a){let i=active();const at=new Date(now()).toISOString();
    if(!i){i={id:randomUUID(),firstSeenAt:at,lastSeenAt:at,reasonCodes:a.reasons,window:a.window,buildVersion,
      captureAgesMs:a.captureAgesMs,sourceStates:a.sourceStates,acknowledged:false,resolvedAt:null,
      delivery:{state:'pending',attempts:0,lastAttemptAt:null,nextAttemptAt:null,jobId:null,threadId:null,reason:null}};
      state.incidents=state.incidents.slice(-19);
      state.incidents.push(i);state.activeId=i.id;
      const s=lastInput?.snapshot||{},prior=lastHealthyWindow,position=rolloverPosition(prior,s,lastInput?.connection,now());
      recoveryOrigins.set(i.id,{generation:prior?.generation,instanceId:prior?.instanceId,disconnectSequence:prior?.disconnectSequence,hardDisconnectSequence:prior?.hardDisconnectSequence,
        start:prior?.start,end:prior?.end,identity:prior?.identity,settlementSemantics:prior?.settlementSemantics,
        hardDisconnectProofKnown:prior?.hardDisconnectProofKnown===true,pairedProofKnown:prior?.pairedProofKnown===true,
        rollover:position==='next'?{deadline:prior.end+900000,successorIdentity:identity(s)}:null,
        allowed:!a.recoveryBlocked&&!!prior?.identity&&(identity(s)===prior.identity||position==='next')&&ownsTransport(prior,lastInput?.connection)
          &&a.reasons.every(reason=>ANALYSIS_RECOVERY_REASONS.has(reason))});
      if(recoveryOrigins.size>20)recoveryOrigins.delete(recoveryOrigins.keys().next().value);persist();
    }else{const codes=[...new Set([...i.reasonCodes,...a.reasons])];
      if(codes.length!==i.reasonCodes.length){i.reasonCodes=codes;i.lastSeenAt=at;persist();}}
    const origin=recoveryOrigins.get(i.id);
    if(origin&&(a.recoveryBlocked||!a.reasons.every(reason=>ANALYSIS_RECOVERY_REASONS.has(reason))
      ||a.stopped||!ownsTransport(origin,lastInput?.connection)))origin.allowed=false;
    return i;
  }
  function observe(input){
    const previousConnection=lastInput?.connection;
    const previousMarket=lastInput?.snapshot;
    const previousClock=lastClock;
    const time=now();lastInput=input;const a=assess({...input,executionUncertain:input.executionUncertain===true
      ||active()?.reasonCodes.includes('execution_uncertain')&&input.executionUncertain!==false},time);lastAssessment=a;
    if(storeFailed){a.ready=false;a.reasons=[...new Set([...a.reasons,'incident_store_unavailable'])];}
    // Navigation cannot start until five seconds after cutoff. Keep that wait distinct
    // from recovery, anchored to a verified healthy round rather than the page now shown.
    const prior=lastHealthyWindow,s=input.snapshot||{},spot=s.spotContext;
    const clockReversed=lastClock!==null&&time<lastClock;lastClock=time;
    const sameIdentity=prior?.identity!==null&&prior?.identity===identity(s);
    if(clockReversed){a.ready=false;a.recoveryBlocked=true;a.reasons=[...new Set([...a.reasons,'source_unverified'])];}
    const transportChanged=prior&&!ownsTransport(prior,input.connection);
    if((transportChanged&&!active())||['YES','NO'].some(side=>s.quoteStatus?.[side]?.status==='conflicting')){
      a.ready=false;a.recoveryBlocked=true;a.reasons=[...new Set([...a.reasons,'capture_unpaired'])];
    }
    const relatedWindow=prior&&(s.window==null||a.window&&(
      Date.parse(a.window.start)===prior.start&&Date.parse(a.window.end)===prior.end
      ||Date.parse(a.window.start)===prior.end&&Date.parse(a.window.end)===prior.end+900000));
    const expectedRollover=prior&&prior.at>=prior.end-5000&&prior.at<prior.end&&time>=prior.end&&relatedWindow;
    const recoveryDeadline=expectedRollover?prior.end+120000:null;
    const healthyBtc=spot?.sourceStatus==='fresh'&&['observedAt','lastReadAt','lastSourceUpdateAt'].every(key=>fresh(spot[key],time));
    const uninterrupted=input.connection?.connected===true&&typeof prior?.generation==='string'&&!!prior.generation
      &&input.connection.generation===prior.generation
      &&(!s.acquisition||s.acquisition.generation===prior.generation);
    const recoverySafe=!a.stopped&&!active()&&!storeFailed&&healthyBtc&&uninterrupted
      &&!a.reasons.some(r=>['execution_uncertain','archive_unavailable','transport_disconnected','round_future'].includes(r))
      &&!['YES','NO'].some(side=>s.quoteStatus?.[side]?.status==='conflicting');
    if(!a.ready&&recoveryDeadline!==null&&time<recoveryDeadline&&recoverySafe){
      a.boundaryGrace=true;a.recoveryDeadline=new Date(recoveryDeadline).toISOString();
    }
    if(a.stopped||expectedRollover&&recoverySafe)acquisitionRecovery=null;
    const acquisitionSafe=!a.stopped&&!active()&&!storeFailed&&!clockReversed&&sameIdentity&&uninterrupted
      &&a.window&&Date.parse(a.window.start)===prior.start&&Date.parse(a.window.end)===prior.end&&time<prior.end
      &&!['YES','NO'].some(side=>s.quoteStatus?.[side]?.status==='conflicting')
      &&a.reasons.every(reason=>ACQUISITION_REASONS.has(reason));
    if(acquisitionRecovery&&!a.boundaryGrace&&(time>=acquisitionRecovery.deadline||!acquisitionSafe)){
      if(!sameIdentity&&!rolloverPosition(prior,s,input.connection,time)||!ownsTransport(prior,input.connection)||clockReversed)a.recoveryBlocked=true;
      a.ready=false;a.reasons=[...new Set([...a.reasons,'source_unverified'])];acquisitionRecovery=null;
      trip(a);
    }
    if(!a.ready&&!a.boundaryGrace&&acquisitionSafe&&!active()){
      acquisitionRecovery??={deadline:Math.min(time+5000,prior.end)};
      if(time<acquisitionRecovery.deadline){a.acquisitionGrace=true;a.recoveryDeadline=new Date(acquisitionRecovery.deadline).toISOString();}
    }
    if(a.ready){hasBeenReady=true;lastHealthyAt=new Date(time).toISOString();badSince=null;
      acquisitionRecovery=null;
      if(!active())rememberHealthy();}
    else if(!a.stopped&&!a.boundaryGrace&&!a.acquisitionGrace){
      badSince??=time;
      if(hasBeenReady||state.activeId||storeFailed||a.reasons.includes('execution_uncertain')
        ||time-badSince>=120000||a.window&&time>=Date.parse(a.window.end)+120000){
        const i=trip(a),deadline=recoveryDeadline!==null&&time>=recoveryDeadline?recoveryDeadline
          :a.reasons.includes('round_expired')&&a.window?Date.parse(a.window.end)+120000:badSince+sustainedMs;
        if(i.delivery.state==='pending'&&time>=deadline){i.lastSeenAt=new Date(time).toISOString();i.captureAgesMs=a.captureAgesMs;
          i.sourceStates=a.sourceStates;i.delivery.state='queued';persist();onIncident(clone(i));}
      }
    }else badSince=null;
    if(active()&&(a.stopped||a.recoveryBlocked||input.identityConflict||!ownsTransport(recoveryOrigins.get(active().id),input.connection))){
      const origin=recoveryOrigins.get(active().id);if(origin)origin.allowed=false;
    }
    const origin=active()&&recoveryOrigins.get(active().id);
    if(origin?.rollover){
      const position=rolloverPosition(origin,s,input.connection,time),currentIdentity=identity(s);
      if(position!=='next'||currentIdentity!==origin.rollover.successorIdentity||input.identityConflict===true
        ||!a.reasons.every(reason=>ANALYSIS_RECOVERY_REASONS.has(reason)))origin.allowed=false;
    }
    if(a.stopped){acquisitionRecovery=null;lastHealthyWindow=null;}
    const issue=active();
    if(issue?.reasonCodes.includes('execution_uncertain')){
      const key=input.executionIssueRound,old=issue.executionRoundKey;
      const hard=input.connection?.hardDisconnectSequence>(previousConnection?.hardDisconnectSequence??0);
      const instrumentChanged=previousMarket?.roundKey===s.roundKey&&previousMarket?.exchangeContractId!=null
        &&s.exchangeContractId!=null&&previousMarket.exchangeContractId!==s.exchangeContractId;
      const unsafe=a.recoveryBlocked||hard||instrumentChanged||input.identityConflict===true;
      let changed=false;
      if(unsafe){
        const connection=input.connection||{},priorFault=publicFault?.incidentId===issue.id?publicFault:null;
        const currentCycle=s.acquisition?.generation===connection.generation?s.acquisition?.cycleId:0;
        publicFault={incidentId:issue.id,at:Math.max(time,previousClock??time,priorFault?.at??time,Date.parse(issue.firstSeenAt)),
          generation:connection.generation,cycle:Math.max(connection.latestCycle||0,currentCycle||0,
            priorFault?.generation===connection.generation?priorFault?.cycle||0:0)};
        const stamp=new Date(publicFault.at).toISOString();
        if(stamp!==issue.executionPublicFaultAt){issue.executionPublicFaultAt=stamp;changed=true;}
      }
      // Public faults invalidate the capture. Only execution evidence can change the order's historic scope.
      if(old!==null&&input.executionUncertain===true){
        const next=matchesRoundWindow(key,issue.window)&&(old===key||old===undefined&&!unsafe)?key:null;
        if(old!==next){issue.executionRoundKey=next;changed=true;}
      }
      if(changed)persist();
    }
    return status();
  }
  function rememberHealthy(){const a=lastAssessment,s=lastInput?.snapshot||{};
    lastHealthyWindow={start:Date.parse(a.window.start),end:Date.parse(a.window.end),at:now(),generation:lastInput?.connection?.generation,
      instanceId:lastInput?.connection?.instanceId||null,disconnectSequence:lastInput?.connection?.disconnectSequence,
      hardDisconnectSequence:lastInput?.connection?.hardDisconnectSequence||0,identity:identity(s),settlementSemantics:btcSettlementSemantics(s),
      pairedProofKnown:completeRecoveryPair(s,now()),
      hardDisconnectProofKnown:Number.isSafeInteger(lastInput?.connection?.hardDisconnectSequence)&&lastInput.connection.hardDisconnectSequence>=0};
  }
  function status(){const a=lastAssessment||{ready:false,reasons:['event_missing','btc_missing'],stopped:false,boundaryGrace:false},i=active(),origin=i&&recoveryOrigins.get(i.id);
    if(origin?.rollover&&now()>=origin.rollover.deadline)origin.allowed=false;
    const s=lastInput?.snapshot;
    const successor=origin?.identity&&Date.parse(s?.window?.start)>=origin.end;
    const resumeProof=!successor&&!origin?.rollover||(!origin?.rollover||identity(s)===origin.rollover.successorIdentity)
      &&verifiedLaterQuarter(origin,s||{},lastInput?.connection,now());
    // Historical transient source gaps stay recorded. Only the current paired market can fund another forecast.
    const ratingsHeld=!!(i && !a.stopped && !a.recoveryBlocked && !storeFailed && store?.supported===true
      && a.reasons.includes('execution_uncertain') && i.reasonCodes.includes('execution_uncertain')
      && i.reasonCodes.every(reason=>reason==='execution_uncertain'||reason==='round_unverified'||ANALYSIS_RECOVERY_REASONS.has(reason))
      && s?.logStatus==='recording' && lastInput.connection?.connected===true && lastInput.connection.generation
      && lastInput.connection.instanceId);
    const boundCapture=ratingsHeld && s.acquisition?.generation===lastInput.connection.generation;
    const ratingsOnlyReady=boundCapture && a.reasons.length===1 && s.liveUsable===true && freshPair(s,now())
      && now()>=Date.parse(s.window?.start) && now()<Date.parse(s.window?.end) && btcSettlementSemantics(s)!==null;
    const freshSpot=ratingsHeld && s.spotContext?.sourceStatus==='fresh'
      && ['observedAt','lastSourceUpdateAt','lastReadAt'].every(key=>fresh(s.spotContext[key],now()));
    // A live spot read can retain the same exchange update briefly at the quarter boundary.
    // Keep an already verified ratings session idle; this never makes prices executable.
    const updateAge=age(s?.spotContext?.lastSourceUpdateAt,now());
    const recentSpotRead=boundCapture&&s.liveUsable===false&&s.spotContext?.sourceStatus==='fresh'
      &&['observedAt','lastReadAt'].every(key=>{const elapsed=age(s.spotContext[key],now());return elapsed!==null&&elapsed>=0&&elapsed<30000;})
      &&updateAge!==null&&updateAge>=0&&updateAge<30000&&lastInput.identityConflict!==true
      &&(publicFault?.incidentId!==i.id||s.acquisition.cycleId>publicFault.cycle
        &&s.acquisition.generation===publicFault.generation&&Date.parse(s.acquisition.capturedAt)>publicFault.at)
      &&Number.isSafeInteger(lastInput.connection.hardDisconnectSequence)&&lastInput.connection.hardDisconnectSequence>=0;
    const cutoff=Date.parse(s?.window?.end),at=now();
    const expiredIdentityGap=freshSpot&&s.acquisition==null&&s.liveUsable===false&&!!s.observedAt
      &&a.reasons.includes('round_expired')&&at>=cutoff&&at<cutoff+120000
      &&Number.isSafeInteger(lastInput.connection.hardDisconnectSequence)&&lastInput.connection.hardDisconnectSequence>=0
      &&lastInput.identityConflict!==true&&hasCaptureAfterFault(i);
    const ratingsOnlyBoundary=(boundCapture||expiredIdentityGap) && !ratingsOnlyReady && a.window!==null && btcSettlementSemantics(s)!==null
      && a.reasons.every(reason=>reason==='execution_uncertain'||reason==='round_expired'||ACQUISITION_REASONS.has(reason))
      && (freshSpot||recentSpotRead);
    // snapshot(null, spot) has no event identity. Only a previously admitted session can wait for its successor.
    const ratingsOnlyWindowGap=freshSpot && s.status==='unavailable' && s.liveUsable===false && s.observedAt==null
      && s.acquisition==null && s.eventUrl==null && s.window==null && s.roundKey==null && s.terms==null && s.threshold==null && s.exchangeContractId==null
      && a.reasons.includes('quotes_missing') && a.reasons.every(reason=>
        ['execution_uncertain','event_missing','round_unverified','quotes_missing','capture_unpaired'].includes(reason));
    // Retain the missing-window warning. A later Manual Start must identify the same verified market here and in Edge.
    const recovered=i?.reasonCodes.includes('round_unverified')&&a.ready&&!a.recoveryBlocked&&resumeProof
      &&!storeFailed&&store?.supported===true&&hasCaptureAfterFault(i)&&recoveredPublicMarket(lastInput,now());
    return {state:a.stopped?'stopped':i||storeFailed?'paused':a.ready?'healthy':'syncing',ready:a.ready&&!i&&!storeFailed,ratingsOnlyReady,
      ...(recovered?{recoveredPublicMarket:recovered}:{}),
      ...(ratingsOnlyReady&&i.window&&i.executionRoundKey!==null&&Date.parse(i.window.start)%900000===0
        &&Date.parse(i.window.end)===Date.parse(i.window.start)+900000&&Date.parse(i.window.end)<=Date.parse(s.window.start)
        ?{priorExecutionWindowStart:i.window.start}:{}),
      ...(ratingsOnlyReady&&priorIncidentBound(i,s,lastInput)?{boundPriorExecution:true}:{}),
      ...(ratingsOnlyWindowGap?{ratingsOnlyWindowGap:true}:{}),
      ratingsOnlyMarket:ratingsOnlyReady||ratingsOnlyBoundary?{roundKey:s.roundKey,exchangeContractId:s.exchangeContractId??null,start:s.window.start,end:s.window.end,
        capturedAt:s.acquisition?.capturedAt??null,boundary:ratingsOnlyBoundary}:null,
      reasons:i?[...new Set([...i.reasonCodes,...a.reasons])]:a.reasons,incidentId:i?.id||null,
      firstSeenAt:i?.firstSeenAt||null,lastHealthyAt,resumeAvailable:a.ready&&!storeFailed&&resumeProof,
      acknowledged:i?.acknowledged||false,boundaryGrace:a.boundaryGrace,acquisitionGrace:a.acquisitionGrace===true,recoveryDeadline:a.recoveryDeadline||(origin?.rollover?new Date(origin.rollover.deadline).toISOString():null),
      observerGeneration:lastInput?.connection?.generation||null,observerInstanceId:lastInput?.connection?.instanceId||null,
      dataRecoveryEligible:!!(i&&recoveryOrigins.get(i.id)?.allowed),
      incidentDelivery:i?clone(i.delivery):null,persistence:storeFailed?'unavailable':store?.supported?'durable':'memory'};
  }
  function acknowledge(id){const i=active();if(!i||i.id!==id)return false;i.acknowledged=true;persist();return !storeFailed;}
  function hasCaptureAfterFault(issue){
    if(publicFault?.incidentId!==issue.id)return true;
    const s=lastInput?.snapshot,connection=lastInput?.connection,pair=s?.acquisition;
    return connection?.connected===true&&typeof pair?.generation==='string'&&pair.generation===connection.generation&&freshPair(s,now())
      &&Number.isSafeInteger(pair.cycleId)&&pair.cycleId>0
      &&(pair.generation!==publicFault.generation||pair.cycleId>publicFault.cycle)
      &&['eventReadAt','spotReadAt','capturedAt'].every(key=>Date.parse(pair[key])>publicFault.at);
  }
  function canClearExecutionIssue(roundKey){
    const i=active();
    return !i?.reasonCodes.includes('execution_uncertain')||hasCaptureAfterFault(i)&&
      (i.executionRoundKey===undefined?matchesRoundWindow(roundKey,i.window):i.executionRoundKey===roundKey);
  }
  function scopePriorOrderStart(proof,observation,captureAccepted,reportRefusal=()=>{}){
    const issue=active(),s=lastInput?.snapshot,connection=lastInput?.connection,at=now();
    const refuse=reason=>{reportRefusal(reason);return false;};
    const audit=proof?.currentEntryAudit;
    const targetMode=audit?.schema===AUTO_AUDIT?'auto':audit?.schema===MANUAL_AUDIT?'manual':null;
    if(!priorStartProofShape(proof,at,targetMode)
      ||!issue||proof.incidentId!==issue.id||!issue.window||issue.executionRoundKey===null||!issue.reasonCodes.includes('execution_uncertain')
      ||!issue.reasonCodes.every(r=>r==='execution_uncertain'||r==='round_unverified'||ANALYSIS_RECOVERY_REASONS.has(r)))
      return refuse('promotion_scope_incident');
    if(!store?.supported||storeFailed)return refuse('promotion_scope_persistence');
    if(!hasCaptureAfterFault(issue)||!s||at<lastClock||at<Date.parse(issue.lastSeenAt)||lastAssessment?.stopped||lastAssessment?.recoveryBlocked
      ||s.logStatus!=='recording'||lastAssessment.reasons.some(r=>r!=='execution_uncertain')||captureAccepted!==true
      ||!connection?.instanceId||connection.connected!==true||!connection.generation||proof.observerGeneration!==connection.generation
      ||s.acquisition?.generation!==connection.generation||s.liveUsable!==true||!fresh(s.observedAt,at)
      ||!fresh(s.spotContext?.observedAt,at)||!freshPair(s,at))return refuse('promotion_scope_capture');
    const family=targetMode?'closing_brti_at_least_target':'closing_brti_at_least_opening_brti';
    if(btcSettlementSemantics(s)!==family||proof.roundKey!==s.roundKey)return refuse('promotion_scope_market');
    // Mid-window enrollment also needs an exact historical row. The rowless fallback below requires full-window coverage.
    if(targetMode&&!(priorIncidentBound(issue,s,lastInput)&&issue.acknowledged===false
      &&Date.parse(issue.firstSeenAt)>=Date.parse(issue.window.start)&&Date.parse(issue.firstSeenAt)<Date.parse(issue.window.end)
      &&audit.coverageStartedAt<=Date.parse(issue.firstSeenAt)&&audit.validatedAt>=Date.parse(s.window.start)
      &&status().ratingsOnlyReady===true))return refuse('promotion_scope_history');
    if(!Array.isArray(proof.priorOrderMarkets)||proof.priorOrderMarkets.length>1000)
      return refuse('promotion_scope_history');
    const market=SettlementProof.captureIdentity(observation,{roundKey:s.roundKey,sourceUrl:s.eventUrl,contractFingerprint:proof.contractFingerprint},at);
    if(!market||market.instrumentId!==s.exchangeContractId||market.window.start!==s.window.start||market.window.end!==s.window.end
      ||['eventId','instrumentId','symbol'].some(key=>typeof proof[key]!=='string'||proof[key]!==market[key]))return refuse('promotion_scope_market');
    if(publicFault?.incidentId===issue.id&&!observation.pairs.every(pair=>{
      const evidence=pair?.quoteEvidence;
      if(evidence?.kind==='companion-public-book')return Date.parse(evidence.identityVerifiedAt)>publicFault.at&&Date.parse(evidence.metadataReceivedAt)>publicFault.at;
      return Date.parse(evidence?.domCorroboratedAt??evidence?.validatedAt)>publicFault.at;
    }))return refuse('promotion_scope_capture');
    const windows=new Set();let matched=null;
    for(const row of proof.priorOrderMarkets){
      if(!row||Object.keys(row).sort().join(',')!=='end,roundKey,start'||!matchesRoundWindow(row.roundKey,row)
        ||Date.parse(row.end)>Date.parse(market.window.start)||windows.has(row.start))return refuse('promotion_scope_history');
      windows.add(row.start);
      if(row.start===issue.window.start&&row.end===issue.window.end)matched=row.roundKey;
    }
    // A durable execution identity is independent of the delayed broker rows. The worker has
    // rechecked every current entry and budget gate; this resolves only the old supervisor hold.
    if(!matched&&proof.currentEntryAudit&&proof.currentEntryAudit.validatedAt>=Date.parse(s.window.start)
      &&proof.currentEntryAudit.coverageStartedAt<=Date.parse(issue.window.start)&&priorIncidentBound(issue,s,lastInput))matched=issue.executionRoundKey;
    if(!matched||(issue.executionRoundKey!==undefined&&issue.executionRoundKey!==matched)
      ||(lastInput.executionUncertain===true&&lastInput.executionIssueRound!==matched))return refuse('promotion_scope_history');
    // End the supervisor hold for this market. The original incident and the worker's order journal remain independent.
    const resolved={...issue,resolvedAt:new Date(at).toISOString(),delivery:{...issue.delivery}};
    if(!['running','launching'].includes(resolved.delivery.state))resolved.delivery.state='resolved';
    const next={...state,activeId:null,incidents:state.incidents.map(item=>item===issue?resolved:item)};
    try{store.save(next);}catch{storeFailed=true;return refuse('promotion_scope_persistence');}
    state=next;rememberHealthy();return true;
  }
  function resume(id,manualPublicFeedResume){if(lastInput)observe(lastInput);const i=active();
    if(manualPublicFeedResume!==undefined&&(id!==manualPublicFeedResume?.incidentId||!matchesPublicFeedResume(status(),manualPublicFeedResume)))return false;
    if(!lastAssessment?.ready||storeFailed||i&&!status().resumeAvailable)return false;
    if(i){if(id!==i.id&&!i.acknowledged)return false;if(id===i.id&&!acknowledge(id))return false;
      i.resolvedAt=new Date(now()).toISOString();if(!['running','launching'].includes(i.delivery.state))i.delivery.state='resolved';state.activeId=null;persist();}
    if(!storeFailed)rememberHealthy();return !storeFailed;
  }
  function recoverData({startedAt,generation,instanceId}={}){
    if(lastInput)observe(lastInput);
    const i=active(),origin=i&&recoveryOrigins.get(i.id),s=lastInput?.snapshot||{},a=lastAssessment;
    const start=Date.parse(a?.window?.start),end=Date.parse(a?.window?.end);
    if(!i||!origin?.allowed||!Number.isFinite(startedAt)||Date.parse(i.firstSeenAt)<=startedAt
      ||(origin.instanceId?instanceId!==origin.instanceId:generation!==origin.generation)
      ||!ownsTransport(origin,lastInput?.connection)||lastInput.connection.connected!==true
      ||storeFailed||!a?.ready||!identity(s)||!i.reasonCodes.every(reason=>ANALYSIS_RECOVERY_REASONS.has(reason))
      ||origin.rollover&&(now()>=origin.rollover.deadline||identity(s)!==origin.rollover.successorIdentity)
      ||!(start===origin.start&&end===origin.end&&identity(s)===origin.identity
        ||verifiedLaterQuarter(origin,s,lastInput?.connection,now())))return false;
    i.resolvedAt=new Date(now()).toISOString();if(!['running','launching'].includes(i.delivery.state))i.delivery.state='resolved';
    state.activeId=null;persist();if(!storeFailed)rememberHealthy();return !storeFailed;
  }
  function queued(){const terminal=new Set(['repair_interrupted','repair_time_limit','repair_reported_blocked','dispatcher_stopped','repair_authorization_changed','repair_output_limit']);
    return clone(state.incidents.filter(i=>i.resolvedAt===null&&['queued','maintenance','blocked','failed'].includes(i.delivery.state)
      &&i.delivery.attempts<3&&!terminal.has(i.delivery.reason)));}
  function updateDelivery(id,change){const i=state.incidents.find(v=>v.id===id);if(!i)return false;
    const next={...i.delivery,...change};if(!DELIVERY.has(next.state))return false;
    const candidate={...i,delivery:next};if(!validState({...state,incidents:state.incidents.map(v=>v.id===id?candidate:v)}))return false;
    i.delivery=next;persist();return !storeFailed;
  }
  return {observe,status,acknowledge,resume,recoverData,canClearExecutionIssue,scopePriorOrderStart,queued,updateDelivery,incidents:()=>clone(state.incidents)};
}
module.exports={assess,createSafetySupervisor,priorStartProofShape,ownsTransport};
