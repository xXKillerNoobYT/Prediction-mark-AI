(function (root) {
  'use strict';

  function nextStep(state, input) {
    const now = input.now;
    const normalMs = (Number.isInteger(input.intervalSeconds) && input.intervalSeconds >= 1
      && input.intervalSeconds <= 60 ? input.intervalSeconds : 5) * 1000;
    if (!input.enabled) return {action:'STOP', status:'stopped', delayMs:null, state};
    const start = Date.parse(input.window?.start);
    const end = Date.parse(input.window?.end);
    const verified = Number.isFinite(start) && end - start === 900000;
    const current = verified && now >= start && now < end;
    const expired = verified && now >= end;
    const oldCutoff = state?.cutoff;
    const destinationVerified = current && (!oldCutoff || start >= oldCutoff);
    if (destinationVerified && input.usableQuote) {
      return {
        action:'OBSERVE', status:end - now <= 60000 ? 'burst' : 'observing',
        delayMs:end - now <= 60000 ? 1000 : normalMs,
        state:{startedAt:now, lastProgressAt:now, lastReloadAt:null, reloads:0,
          cutoff:null, controlAttempted:false},
      };
    }
    const next = {...((destinationVerified && oldCutoff ? null : state) || {
      startedAt:now, lastProgressAt:now, lastReloadAt:null, reloads:0,
      cutoff:null, controlAttempted:false,
    })};
    if (expired && !next.cutoff) {
      next.cutoff = end;
      next.startedAt = end;
      next.lastProgressAt = Math.max(end, next.lastProgressAt);
    }
    const burst = (current && end - now <= 60000)
      || (next.cutoff && now <= next.cutoff + 60000)
      || (!verified && now - next.startedAt < 60000);
    const delayMs = burst ? 1000 : normalMs;
    if (expired && input.currentControlObserved && !next.controlAttempted) {
      next.controlAttempted = true;
      next.lastProgressAt = now;
      return {action:'CLICK_CURRENT', status:'recovering', delayMs, state:next};
    }
    if (next.reloads >= 3) {
      return {action:'WAIT', status:'recovery_failed', delayMs:Math.max(normalMs, 60000), state:next};
    }
    if (input.progress) next.lastProgressAt = now;
    const cooldownFrom = Math.max(next.lastProgressAt,
      Number.isFinite(next.lastReloadAt) ? next.lastReloadAt : -Infinity);
    if (now - cooldownFrom >= 15000) {
      next.reloads += 1;
      next.lastReloadAt = now;
      return {action:'RELOAD', status:'recovering', delayMs, state:next};
    }
    return {action:'WAIT', status:burst ? 'burst' : 'waiting', delayMs, state:next};
  }

  const api = {nextStep};
  if (typeof module !== 'undefined') module.exports = api;
  root.CollectorPolicy = api;
})(globalThis);
