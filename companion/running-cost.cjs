'use strict';
const Q=900000,MAX_GAP=5000,MAX_ROUNDS=16,MAX_REQUESTS=10000;
const time=value=>typeof value==='number'?value:typeof value==='string'?Date.parse(value):NaN;
const iso=value=>new Date(value).toISOString();
const round=value=>Number(value.toFixed(8));
const validId=value=>typeof value==='string'&&/^(?:[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value);
function createRunningCostEstimator({now=Date.now}={}){
  const rounds=new Map(),requests=new Map(),frozen=new Map();let lastAt=null,clockInvalid=false;
  function bucket(start){
    if(!rounds.has(start))rounds.set(start,{start,end:start+Q,firstSeenAt:null,lastSeenAt:null,gap:false,overflow:false,requests:new Set()});
    while(rounds.size>MAX_ROUNDS){const first=rounds.keys().next().value;for(const id of rounds.get(first).requests)requests.delete(id);rounds.delete(first);frozen.delete(first);}
    return rounds.get(start);
  }
  function heartbeat(value=now()){
    const at=time(value);if(!Number.isFinite(at)||!Number.isFinite(new Date(at).getTime()))return false;
    if(lastAt!==null&&at<lastAt){clockInvalid=true;return false;}
    const start=Math.floor(at/Q)*Q,first=lastAt===null?start:Math.max(Math.floor(lastAt/Q)*Q,start-(MAX_ROUNDS-1)*Q);
    const gap=lastAt!==null&&at-lastAt>MAX_GAP;
    for(let n=first;n<=start;n+=Q){
      const b=bucket(n);b.gap||=gap;
      if(b.firstSeenAt===null)b.firstSeenAt=lastAt!==null&&!gap?Math.max(n,lastAt):at;
      b.lastSeenAt=Math.min(at,b.end);
    }
    lastAt=at;return true;
  }
  function request({id,at=now()}={}){
    at=time(at);if(!validId(id)||!Number.isFinite(at))return false;
    const previous=requests.get(id);if(previous){if(previous.startedAt!==at)bucket(previous.round).gap=true;return previous.startedAt===at;}
    if(!heartbeat(at))return false;
    const b=bucket(Math.floor(at/Q)*Q);if(b.requests.size>=MAX_REQUESTS){b.overflow=true;return false;}
    b.requests.add(id);requests.set(id,{round:b.start,startedAt:at,status:'pending',reportedCostDollars:null,knownAt:null});return true;
  }
  function complete({id,at=now(),reportedCostDollars}={}){
    at=time(at);const item=requests.get(id);
    if(!item||!Number.isFinite(at)||at<item.startedAt||!Number.isFinite(reportedCostDollars)||reportedCostDollars<0||reportedCostDollars>1000000)return false;
    if(item.status==='conflict')return false;
    if(item.status==='known'){
      if(item.reportedCostDollars!==reportedCostDollars){item.status='conflict';item.reportedCostDollars=null;return false;}return true;
    }
    if(!heartbeat(at))return false;
    item.status='known';item.reportedCostDollars=reportedCostDollars;item.knownAt=at;return true;
  }
  function unknown({id,at=now()}={}){
    at=time(at);const item=requests.get(id);if(!item||!Number.isFinite(at)||at<item.startedAt||!heartbeat(at))return false;
    if(item.status==='pending')item.status='unknown';return true;
  }
  function inspect(start,at){
    const b=rounds.get(start),items=b?[...b.requests].map(id=>requests.get(id)):[];
    const coverage=!!b&&!b.gap&&!b.overflow&&b.firstSeenAt===start&&b.lastSeenAt>=start+Q;
    const known=items.every(item=>item.status==='known'&&item.knownAt<=at);
    const complete=coverage&&known&&start+Q<=at;
    return {start:iso(start),end:iso(start+Q),complete,reportedCostCents:complete?round(items.reduce((sum,item)=>sum+item.reportedCostDollars*100,0)):null,
      requests:items.length,pendingRequests:items.filter(item=>item.status==='pending').length,
      unknownRequests:items.filter(item=>['unknown','conflict'].includes(item.status)).length,
      coverageComplete:coverage};
  }
  function estimate(value=now()){
    const at=time(value);if(!heartbeat(at))return {status:'assumed',value:2,source:'user-baseline-per-round',roundStart:null,asOf:null,
      priorRounds:[],reason:'three-complete-rounds-unavailable',fallbackReason:'clock_invalid'};
    const start=Math.floor(at/Q)*Q;
    if(frozen.has(start))return structuredClone(frozen.get(start));
    const priorRounds=[3,2,1].map(offset=>inspect(start-offset*Q,at)),complete=!clockInvalid&&priorRounds.every(r=>r.complete);
    const fallbackReason=clockInvalid?'clock_invalid':priorRounds.some(r=>!r.coverageComplete)?'coverage_incomplete'
      :priorRounds.some(r=>r.pendingRequests)?'pending_receipts':priorRounds.some(r=>r.unknownRequests)?'unknown_receipts':null;
    const result={status:complete?'calculated':'assumed',value:complete?round(priorRounds.reduce((sum,r)=>sum+r.reportedCostCents,0)/3):2,
      source:complete?'previous-three-completed-rounds':'user-baseline-per-round',roundStart:iso(start),asOf:iso(at),priorRounds,
      reason:complete?null:'three-complete-rounds-unavailable',fallbackReason};
    frozen.set(start,result);while(frozen.size>MAX_ROUNDS)frozen.delete(frozen.keys().next().value);return structuredClone(result);
  }
  return {heartbeat,request,complete,unknown,estimate,status(value=now()){
    const at=time(value);return {version:1,method:'previous-three-completed-rounds',baselineCents:2,asOf:Number.isFinite(at)?iso(at):null,
      clockInvalid,rounds:[...rounds.keys()].map(start=>inspect(start,at)),estimate:estimate(at)};
  }};
}
module.exports={createRunningCostEstimator};
