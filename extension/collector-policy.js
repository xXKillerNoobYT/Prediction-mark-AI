(function (root) {
  'use strict';

  function nextStep(state, input) {
    const now = input.now;
    const normalMs = (Number.isInteger(input.intervalSeconds) && input.intervalSeconds >= 1
      && input.intervalSeconds <= 60 ? input.intervalSeconds : 1) * 1000;
    if (!input.enabled) return {action:'STOP', status:'stopped', delayMs:null, state};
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
      hubAttempted:false,windowEnd:verified?end:null,lastNow:now};
    if(Number.isFinite(state?.lastNow)&&now<state.lastNow)return {action:'WAIT',status:'clock_uncertain',delayMs:1000,state:{...state,lastNow:now}};
    if (destinationVerified && input.usableQuote) {
      const observed={...(transitioned?initial:state||initial),lastProgressAt:now,windowEnd:end,lastNow:now};
      return {
        action:'OBSERVE', status:end - now <= 60000 ? 'burst' : 'observing',
        delayMs:end - now <= 60000 ? 1000 : normalMs,
        state:observed,
      };
    }
    const next = {...(transitioned?initial:state||initial)};
    next.lastNow=now;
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
    if(boundary!==null&&now<boundary+5000)return {action:'WAIT',status:'boundary_wait',delayMs:Math.min(1000,boundary+5000-now),state:next};
    const navigationAge=now-input.navigationStartedAt;
    if(navigationAge>=0&&navigationAge<5000&&(!verified||input.navigationPending)){
      return {action:'WAIT',status:'verifying',delayMs:Math.min(1000,5000-navigationAge),state:next};
    }
    if (expired && input.currentControlObserved && !next.controlAttempted) {
      next.controlAttempted = true;
      next.controlCommandId = input.collectorCommandId;
      next.lastProgressAt = now;
      return {action:'CLICK_CURRENT', status:'recovering', delayMs, state:next};
    }
    const expectedCurrent=!verified&&Number.isFinite(next.windowEnd)&&now<next.windowEnd;
    const cutoff=expired?end:Number.isFinite(next.cutoff)?next.cutoff
      :Number.isFinite(next.windowEnd)&&now>=next.windowEnd?next.windowEnd:null;
    const late=!current&&!expectedCurrent&&(cutoff!==null?now-cutoff>=30000
      :!verified&&now-Math.max(next.startedAt,next.lastProgressAt)>=120000);
    if(late&&!next.hubAttempted&&!input.atHub){
      next.hubAttempted=true;next.lastProgressAt=now;
      return {action:'FIND_CURRENT',status:'catching_up',delayMs:1000,state:next};
    }
    if (next.reloads >= 3) {
      return {action:'WAIT', status:'recovery_failed', delayMs:Math.max(normalMs, 60000), state:next};
    }
    if (input.progress) next.lastProgressAt = now;
    const cooldownFrom = Math.max(next.lastProgressAt,
      Number.isFinite(next.lastReloadAt) ? next.lastReloadAt : -Infinity);
    const reloadCooldown=60000*Math.pow(2,Math.min(next.reloads,2));
    if (now - cooldownFrom >= reloadCooldown) {
      next.reloads += 1;
      next.lastReloadAt = now;
      return {action:'RELOAD', status:'recovering', delayMs, state:next};
    }
    return {action:'WAIT', status:late?'catching_up':burst ? 'burst' : 'waiting', delayMs, state:next};
  }

  const api = {nextStep};
  if (typeof module !== 'undefined') module.exports = api;
  root.CollectorPolicy = api;
})(globalThis);
