(function (root) {
  'use strict';

  const Records=typeof module!=='undefined'?require('./public-records.js'):root.PublicRecords;
  const pageWaitMs=5000;
  const commandId=value=>Number.isSafeInteger(value)&&value>=0?value:null;
  function retryDiscovery(next,input,normalMs){
    const now=input.now,stored=next.discoveryRecovery||{};
    const attempts=Number.isSafeInteger(stored.attempts)&&stored.attempts>=0?Math.min(32,stored.attempts):0;
    const recovery={attempts,remaining:Number.isInteger(stored.remaining)&&stored.remaining>=0&&stored.remaining<=3?stored.remaining:0,
      retryAt:Number.isFinite(stored.retryAt)?stored.retryAt:Math.max(next.lastProgressAt,
        Number.isFinite(next.lastReloadAt)?next.lastReloadAt:-Infinity)+60000,
      lastActionAt:Number.isFinite(stored.lastActionAt)?stored.lastActionAt:null,
      expiresAt:Number.isFinite(stored.expiresAt)?stored.expiresAt:null};
    next.discoveryRecovery=recovery;
    const cooldown=()=>Math.min(300000,60000*Math.pow(2,Math.max(0,recovery.attempts-1)));
    const wait=(status,delayMs)=>({action:'WAIT',status,delayMs,state:next,navigationAllowed:false});
    if(recovery.remaining>0&&(recovery.expiresAt===null||now>=recovery.expiresAt)){
      recovery.remaining=0;recovery.retryAt=Math.max(recovery.retryAt,(recovery.expiresAt??now)+cooldown());
    }
    if(recovery.remaining===0){
      if(now<recovery.retryAt)return wait('recovery_failed',Math.max(normalMs,Math.min(60000,recovery.retryAt-now)));
      recovery.attempts=Math.min(32,recovery.attempts+1);recovery.remaining=3;recovery.lastActionAt=null;
      recovery.retryAt=now+cooldown();recovery.expiresAt=now+30000;next.hubCategoryAttempted=false;
      return {...wait('catching_up',1000),resetDiscovery:true};
    }
    if(recovery.lastActionAt!==null&&now-recovery.lastActionAt<5000)
      return wait('verifying',Math.min(1000,5000-(now-recovery.lastActionAt)));
    if(input.discoveryObserved===true||input.atHub!==true){
      recovery.remaining--;recovery.lastActionAt=now;
      if(recovery.remaining===0)recovery.retryAt=Math.max(recovery.retryAt,now+cooldown());
      return {action:input.discoveryObserved===true?'WAIT':'FIND_CURRENT',status:'catching_up',delayMs:1000,
        state:next,navigationAllowed:true};
    }
    return wait('catching_up',normalMs);
  }

  function nextStep(state, input) {
    const now = input.now;
    if (!input.enabled) return {action:'STOP', status:'stopped', delayMs:null, state};
    const interval=input.intervalSeconds===undefined?1:input.intervalSeconds;
    if(Records.observationFreshnessMs(interval)===null)return {action:'WAIT',status:'interval_unverified',delayMs:null,state};
    const normalMs=interval*1000;
    if(Number.isFinite(state?.lastNow)&&now<state.lastNow)return {action:'WAIT',status:'clock_uncertain',delayMs:1000,state:{...state,lastNow:now}};
    const currentCommand=commandId(input.collectorCommandId),priorCommand=commandId(state?.collectorCommandId)??commandId(state?.controlCommandId);
    if(priorCommand!==null&&(currentCommand===null||currentCommand<priorCommand))
      return {action:'WAIT',status:'command_uncertain',delayMs:1000,state:{...state,lastNow:now}};
    const newCommand=currentCommand!==null&&priorCommand!==null&&currentCommand>priorCommand;
    if(newCommand)state=null;
    const start = Date.parse(input.window?.start);
    const end = Date.parse(input.window?.end);
    const verified = Number.isFinite(start) && end - start === 900000 && start % 900000 === 0;
    const current = verified && now >= start && now < end;
    const expired = verified && now >= end;
    const oldCutoff = state?.cutoff;
    const transitioned = current && ((Number.isFinite(state?.windowEnd) && start>=state.windowEnd)
      || (Number.isFinite(oldCutoff) && start>=oldCutoff));
    const destinationVerified = current && (!oldCutoff || start >= oldCutoff);
    const initial={startedAt:now,lastProgressAt:now,lastReloadAt:null,reloads:0,cutoff:null,controlAttempted:false,
      hubAttempted:false,windowEnd:verified?end:null,lastNow:now,collectorCommandId:currentCommand};
    if (destinationVerified && input.usableQuote) {
      const recovered=state?.reloads>=3;
      const observed={...(transitioned||recovered?initial:state||initial),lastProgressAt:now,windowEnd:end,lastNow:now,
        collectorCommandId:currentCommand};
      if(recovered&&!transitioned)observed.lastReloadAt=state.lastReloadAt;
      return {
        action:'OBSERVE', status:end - now <= 60000 ? 'burst' : 'observing',
        delayMs:end - now <= 60000 ? 1000 : normalMs,
        state:observed,
      };
    }
    const next = {...(transitioned?initial:state||initial)};
    next.lastNow=now;next.collectorCommandId=currentCommand;
    if(verified&&!Number.isFinite(next.windowEnd))next.windowEnd=end;
    const boundary=expired?end:!verified&&Number.isFinite(next.windowEnd)&&now>=next.windowEnd?next.windowEnd:null;
    if (boundary!==null && !next.cutoff) {
      next.cutoff = boundary;
      next.startedAt = boundary;
      next.lastProgressAt = Math.max(boundary, next.lastProgressAt);
    }
    const burst = (current && end - now <= 60000)
      || (next.cutoff && now <= next.cutoff + 60000)
      || (!verified && now - next.startedAt < 60000);
    const delayMs = burst ? 1000 : normalMs;
    if(boundary!==null&&now<boundary+pageWaitMs)return {action:'WAIT',status:'boundary_wait',delayMs:Math.min(1000,boundary+pageWaitMs-now),state:next};
    const navigationAge=now-input.navigationStartedAt;
    if(navigationAge>=0&&navigationAge<pageWaitMs&&(!verified||input.navigationPending)){
      return {action:'WAIT',status:'verifying',delayMs:Math.min(1000,pageWaitMs-navigationAge),state:next};
    }
    const attempt=next.currentAttempt;
    if(attempt&&next.hubAttempted&&input.atHub&&!attempt.visitedHub)
      next.currentAttempt={...attempt,visitedHub:true};
    const sameControl=expired&&input.currentControlObserved&&next.controlAttempted&&currentCommand!==null
      &&next.controlCommandId===currentCommand&&end===next.cutoff&&end===next.windowEnd
      &&attempt?.roundKey&&attempt.roundKey===input.roundKey&&Number.isFinite(attempt.at)&&attempt.at>=end+pageWaitMs;
    // Only a confirmed hub visit or replacement after a reload earns one retry.
    const retry=sameControl&&now-attempt.at>=pageWaitMs&&next.hubAttempted&&next.reloads<3
      &&(attempt.visitedHub===true||(attempt.reloadDocumentId&&input.documentId&&attempt.reloadDocumentId!==input.documentId));
    if (expired && input.currentControlObserved && (!next.controlAttempted||retry)) {
      next.controlAttempted = true;
      next.controlCommandId = input.collectorCommandId;
      if(retry)delete next.currentAttempt;
      else if(input.roundKey)next.currentAttempt={roundKey:input.roundKey,at:now};
      next.lastProgressAt = now;
      return {action:'CLICK_CURRENT', status:'recovering', delayMs:Math.min(delayMs,pageWaitMs), state:next};
    }
    const expectedCurrent=!verified&&Number.isFinite(next.windowEnd)&&now<next.windowEnd;
    const cutoff=expired?end:Number.isFinite(next.cutoff)?next.cutoff
      :Number.isFinite(next.windowEnd)&&now>=next.windowEnd?next.windowEnd:null;
    // A changed or unverified page still gets the longer transition grace.
    const fallbackAt=sameControl?attempt.at+pageWaitMs:cutoff+(next.controlAttempted?30000:pageWaitMs);
    const late=!current&&!expectedCurrent&&(cutoff!==null?now>=fallbackAt
      :!verified&&now-Math.max(next.startedAt,next.lastProgressAt)>=120000);
    if(late&&!next.hubAttempted&&!input.atHub){
      next.hubAttempted=true;next.lastProgressAt=now;
      return {action:'FIND_CURRENT',status:'catching_up',delayMs:1000,state:next};
    }
    if (next.reloads >= 3) {
      return retryDiscovery(next,input,normalMs);
    }
    if (input.progress) next.lastProgressAt = now;
    const cooldownFrom = Math.max(next.lastProgressAt,
      Number.isFinite(next.lastReloadAt) ? next.lastReloadAt : -Infinity);
    const reloadCooldown=60000*Math.pow(2,Math.min(next.reloads,2));
    if (now - cooldownFrom >= reloadCooldown) {
      next.reloads += 1;
      next.lastReloadAt = now;
      if(next.currentAttempt&&input.documentId)
        next.currentAttempt={...next.currentAttempt,reloadDocumentId:input.documentId};
      return {action:'RELOAD', status:'recovering', delayMs, state:next};
    }
    return {action:'WAIT', status:late?'catching_up':burst ? 'burst' : 'waiting', delayMs, state:next};
  }

  const api = {nextStep,pageWaitMs};
  if (typeof module !== 'undefined') module.exports = api;
  root.CollectorPolicy = api;
})(globalThis);
