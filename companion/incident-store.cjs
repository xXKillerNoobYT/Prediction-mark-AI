'use strict';
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const Market=require('../extension/market.js');
const REASONS=new Set(['event_missing','btc_missing','event_stale','btc_stale','quotes_missing','quotes_stale','round_expired','round_future','round_unverified','transport_disconnected','capture_unpaired','source_unverified','execution_uncertain','archive_unavailable','incident_store_unavailable']);
const DELIVERY=new Set(['pending','queued','maintenance','blocked','launching','running','awaiting_review','failed','resolved']);
const time=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const keys=(v,names)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).sort().join(',')===names.split(',').sort().join(',');
function matchesRoundWindow(key,window){
  if(typeof key!=='string'||key.length>1024||!window)return false;
  const [url,start,end,threshold]=key.split('|');
  return start===window.start&&end===window.end&&Market.roundKey(window,threshold,url)===key;
}
function validIncident(v){
  const scoped=v!=null&&Object.hasOwn(v,'executionRoundKey');
  const fault=v!=null&&Object.hasOwn(v,'executionPublicFaultAt');
  return keys(v,'id,firstSeenAt,lastSeenAt,reasonCodes,window,buildVersion,captureAgesMs,sourceStates,acknowledged,resolvedAt,delivery'+(scoped?',executionRoundKey':'')+(fault?',executionPublicFaultAt':''))
    &&(!scoped||Array.isArray(v.reasonCodes)&&v.reasonCodes.includes('execution_uncertain')
      &&(v.executionRoundKey===null||matchesRoundWindow(v.executionRoundKey,v.window)))
    &&(!fault||Array.isArray(v.reasonCodes)&&v.reasonCodes.includes('execution_uncertain')&&time(v.executionPublicFaultAt)
      &&v.executionPublicFaultAt.length===24&&Date.parse(v.executionPublicFaultAt)>=Date.parse(v.firstSeenAt))
    &&/^[a-f0-9-]{36}$/.test(v.id)&&time(v.firstSeenAt)&&time(v.lastSeenAt)
    &&Array.isArray(v.reasonCodes)&&v.reasonCodes.length>0&&v.reasonCodes.length<=REASONS.size
    &&v.reasonCodes.every(r=>REASONS.has(r))&&new Set(v.reasonCodes).size===v.reasonCodes.length
    &&(v.window===null||keys(v.window,'start,end')&&time(v.window.start)&&time(v.window.end))
    &&typeof v.buildVersion==='string'&&/^\d+\.\d+\.\d+(?:[-a-zA-Z0-9.]*)$/.test(v.buildVersion)
    &&keys(v.captureAgesMs,'event,btc,yes,no')&&Object.values(v.captureAgesMs).every(n=>n===null||Number.isInteger(n)&&n>=-1&&n<=86400000)
    &&keys(v.sourceStates,'event,btc')&&Object.values(v.sourceStates).every(s=>['fresh','stale','missing','unverified'].includes(s))
    &&typeof v.acknowledged==='boolean'&&(v.resolvedAt===null||time(v.resolvedAt))
    &&keys(v.delivery,'state,attempts,lastAttemptAt,nextAttemptAt,jobId,threadId,reason')&&DELIVERY.has(v.delivery.state)
    &&Number.isInteger(v.delivery.attempts)&&v.delivery.attempts>=0&&v.delivery.attempts<=3
    &&[v.delivery.lastAttemptAt,v.delivery.nextAttemptAt].every(t=>t===null||time(t))
    &&(v.delivery.jobId===null||/^[a-zA-Z0-9-]{1,100}$/.test(v.delivery.jobId))
    &&(v.delivery.threadId===null||/^[a-f0-9-]{36}$/.test(v.delivery.threadId))
    &&(v.delivery.reason===null||/^[a-z_]{1,80}$/.test(v.delivery.reason));
}
function validState(v){return keys(v,'version,activeId,incidents')&&v.version===1&&Array.isArray(v.incidents)&&v.incidents.length<=20
  &&v.incidents.every(validIncident)&&new Set(v.incidents.map(i=>i.id)).size===v.incidents.length
  &&(v.activeId===null||v.incidents.some(i=>i.id===v.activeId&&i.resolvedAt===null));}
function emptyState(){return {version:1,activeId:null,incidents:[]};}
function createIncidentStore({directory=process.env.LOCALAPPDATA,fsImpl=fs}={}){
  if(!directory||!path.isAbsolute(directory))return {supported:false};
  const folder=path.join(directory,'PredictionMarketAI'),file=path.join(folder,'incidents.json');
  return {supported:true,folder,
    load(){let text;try{text=fsImpl.readFileSync(file,'utf8');}catch(e){if(e.code==='ENOENT')return emptyState();throw Error('incident_load_failed');}
      if(Buffer.byteLength(text)>65536)throw Error('incident_state_invalid');let value;try{value=JSON.parse(text);}catch{throw Error('incident_state_invalid');}
      if(!validState(value))throw Error('incident_state_invalid');return value;},
    save(value){if(!validState(value))throw Error('incident_state_invalid');let temporary;
      try{fsImpl.mkdirSync(folder,{recursive:true});temporary=path.join(folder,'incident-'+crypto.randomUUID()+'.tmp');
        fsImpl.writeFileSync(temporary,JSON.stringify(value),{flag:'wx'});fsImpl.renameSync(temporary,file);}
      catch{throw Error('incident_save_failed');}finally{if(temporary)try{fsImpl.unlinkSync(temporary);}catch{}}},
  };
}
module.exports={createIncidentStore,emptyState,validState,validIncident,matchesRoundWindow,REASONS,DELIVERY};
