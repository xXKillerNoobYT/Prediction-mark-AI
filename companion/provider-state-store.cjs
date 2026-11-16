'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const UNKNOWN_DECISION_COSTS=Object.freeze({runningCostPerRoundCents:null,settlementFeeCents:null});
function validDecisionCosts(value){
  return value&&typeof value==='object'&&!Array.isArray(value)
    &&Object.keys(value).sort().join(',')==='runningCostPerRoundCents,settlementFeeCents'
    &&Object.values(value).every(cost=>cost===null||typeof cost==='number'&&Number.isFinite(cost)&&cost>=0&&cost<=1000000);
}
function validSettings(s, version=4) {
  const keys=version===1 ? 'intervalSeconds,missingScanThreshold,screenshotEnabled' : version<4 ? 'intervalSeconds,missingScanThreshold,roundLimit,screenshotEnabled' : 'decisionCosts,intervalSeconds,missingScanThreshold,roundLimit,screenshotEnabled';
  return !!s && typeof s === 'object' && !Array.isArray(s)
    && Object.keys(s).sort().join(',') === keys
    && Number.isInteger(s.intervalSeconds) && s.intervalSeconds >= 1 && s.intervalSeconds <= 60
    && typeof s.screenshotEnabled === 'boolean' && Number.isInteger(s.missingScanThreshold)
    && s.missingScanThreshold >= 1 && s.missingScanThreshold <= 10
    && (version<4 || validDecisionCosts(s.decisionCosts))
    && (version===1 || (Number.isInteger(s.roundLimit) && s.roundLimit >= 0 && s.roundLimit <= 1000));
}
function validSession(s) {
  if (!s || typeof s !== 'object' || Object.keys(s).sort().join(',') !== 'anchorStart,firstPartial,phase') return false;
  if (!['idle','waiting','active','completed'].includes(s.phase)) return false;
  if (s.phase==='idle' || s.phase==='waiting') return s.anchorStart===null && s.firstPartial===false;
  return typeof s.anchorStart==='string' && Number.isFinite(Date.parse(s.anchorStart))
    && new Date(s.anchorStart).toISOString()===s.anchorStart && typeof s.firstPartial==='boolean';
}
function validState(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v) || ![1,2,3,4].includes(v.version)) return false;
  const keys=v.version===1 ? 'calls,coverageStartedAt,discarded,reportedCost,settings,version' : 'analysisSession,calls,coverageStartedAt,discarded,reportedCost,settings,version';
  return Object.keys(v).sort().join(',') === keys && validSettings(v.settings,v.version)
    && (v.version===1 || validSession(v.analysisSession))
    && Number.isSafeInteger(v.calls) && v.calls >= 0 && Number.isSafeInteger(v.discarded)
    && v.discarded >= 0 && v.discarded <= v.calls && Number.isFinite(v.reportedCost) && v.reportedCost >= 0
    && ((v.version>=2 && v.coverageStartedAt===null) || (typeof v.coverageStartedAt === 'string'
      && Number.isFinite(Date.parse(v.coverageStartedAt)) && new Date(v.coverageStartedAt).toISOString() === v.coverageStartedAt));
}
function createStateStore({platform=process.platform, directory=process.env.LOCALAPPDATA}={}) {
  if (platform !== 'win32' || !directory || !path.isAbsolute(directory)) return {supported:false};
  const folder=path.join(directory,'PredictionMarketAI'), target=path.join(folder,'provider-state.json');
  return {supported:true,
    load() {
      let data;
      try { data=fs.readFileSync(target,'utf8'); } catch (e) { if(e.code==='ENOENT') return null; throw Error('state load failed'); }
      if (Buffer.byteLength(data)>8192) throw Error('state invalid');
      let value; try { value=JSON.parse(data); } catch { throw Error('state invalid'); }
      if (!validState(value)) throw Error('state invalid');
      return value;
    },
    save(value) {
      if (!validState(value)) throw Error('state invalid');
      let temporary;
      try {
        fs.mkdirSync(folder,{recursive:true});
        temporary=path.join(folder,`state-${crypto.randomBytes(16).toString('hex')}.tmp`);
        fs.writeFileSync(temporary,JSON.stringify(value),{flag:'wx'});
        fs.renameSync(temporary,target);
      } catch { throw Error('state save failed'); }
      finally { if(temporary) try { fs.unlinkSync(temporary); } catch {} }
    }};
}
module.exports={createStateStore,validState,validSettings,validDecisionCosts,UNKNOWN_DECISION_COSTS};
