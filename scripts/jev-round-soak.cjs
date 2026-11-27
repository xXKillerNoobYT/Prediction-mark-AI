'use strict';
// Public, read-only verification. Importing this module never starts a run.
const fs=require('node:fs'),path=require('node:path');
const Observer=require('./rollover-soak.cjs');
const {workflowHealth}=require('../companion/observer-transport.cjs');
const RUN_ID='PMAI-006-FIVE-ROUND-20261115',Q=Observer.QUARTER,GRACE=Observer.RECOVERY_MS;
const TARGET_CYCLES=4; // User's revised acceptance; historical run identity is retained.
const SAMPLE_MS=1000,MAX_GAP_MS=2500,READ_TIMEOUT_MS=3500,COMPLETION_MS=5000;
const PROVIDER_URL='http://127.0.0.1:8765/provider/status';
const iso=value=>new Date(value).toISOString(),time=value=>typeof value==='string'?Date.parse(value):NaN;
const date=value=>typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)&&Number.isFinite(time(value))?value:null;
const integer=value=>Number.isSafeInteger(value)&&value>=0?value:null;
const choice=(value,values)=>values.includes(value)?value:null;
const bool=value=>typeof value==='boolean'?value:null;
const FAILURE_CODES=['provider_authentication_required','provider_payment_required','provider_access_denied','provider_request_rejected',
  'provider_rate_limited','provider_server_unavailable','provider_network_unavailable','provider_timeout','provider_response_invalid',
  'archive_append_failed','forecast_processing_failed'];
const roundKey=value=>typeof value==='string'&&value.length<400&&/^https:\/\/robinhood\.com\/events\/[A-Za-z0-9-]+\|[\d:T.Z-]+\|[\d:T.Z-]+\|[\d,.]+$/.test(value)?value:null;
const fresh=(value,now)=>Number.isFinite(time(value))&&now>=time(value)&&now-time(value)<Observer.FRESH_MS;

function plan(startAt,intervalSeconds=5,anchorStart=Math.floor(startAt/Q)*Q){
  if(!Number.isSafeInteger(startAt)||startAt<0||!Number.isInteger(intervalSeconds)||intervalSeconds<1||intervalSeconds>60)throw Error('invalid_plan');
  const openingQuarterStart=Math.floor(startAt/Q)*Q,first=openingQuarterStart+Q,deadline=first+TARGET_CYCLES*Q;
  const expectedRoundLimit=(deadline-anchorStart)/Q;
  if(!Number.isSafeInteger(anchorStart)||anchorStart<0||anchorStart%Q!==0||anchorStart>openingQuarterStart
    ||!Number.isSafeInteger(expectedRoundLimit)||expectedRoundLimit<TARGET_CYCLES+1||expectedRoundLimit>20)throw Error('invalid_session_anchor');
  return {runId:RUN_ID,startAt,anchorStart,openingQuarterStart,first,deadline,finishAt:deadline+COMPLETION_MS,intervalSeconds,
    expectedRoundLimit,forecastStallMs:Math.max(30000,2*intervalSeconds*1000+10000),
    rounds:Array.from({length:TARGET_CYCLES},(_,index)=>({start:first+index*Q,end:first+(index+1)*Q}))};
}
function providerFrame(value,before,after,error=null){
  const p=value||{},s=p.analysisSession,f=p.lastForecast,e=p.lastError;
  return {receivedAtBefore:iso(before),receivedAtAfter:iso(after),error:choice(error,
    ['http_error','request_failed','invalid_json','response_too_large','clock_reversed','sample_timeout']),
    configured:bool(p.configured),running:bool(p.running),requestInFlight:bool(p.requestInFlight),
    state:choice(p.state,['running','requesting','waiting_for_current_data','configured_stopped','not_connected','safety_paused','provider_unavailable','provider_blocked','provider_backoff']),
    lastError:e&&typeof e==='object'&&!Array.isArray(e)?{code:choice(e.code,FAILURE_CODES),firstAt:date(e.firstAt),at:date(e.at),
      consecutiveFailures:integer(e.consecutiveFailures)>0?e.consecutiveFailures:null,
      recovery:choice(e.recovery,['manual','retry','cooldown']),retryAt:date(e.retryAt)}:null,retryAt:date(p.retryAt),
    intervalSeconds:integer(p.settings?.intervalSeconds),roundLimit:integer(p.settings?.roundLimit),
    safety:{state:choice(p.safety?.state,['healthy','syncing','paused','stopped']),ready:bool(p.safety?.ready),boundaryGrace:bool(p.safety?.boundaryGrace)},
    analysisSession:s?{phase:choice(s.phase,['idle','waiting','active','completed']),anchorStart:date(s.anchorStart),
      deadline:date(s.deadline),limit:integer(s.limit),elapsedWindows:integer(s.elapsedWindows),firstPartial:bool(s.firstPartial),
      coverage:choice(s.coverage,['elapsed_windows_not_observed_count'])}:null,
    calls:integer(p.calls),discarded:integer(p.discarded),reportedCost:Number.isFinite(p.reportedCost)&&p.reportedCost>=0?p.reportedCost:null,
    lastForecast:f?{inputAsOf:date(f.inputAsOf),roundKey:roundKey(f.roundKey),expiresAt:date(f.expiresAt)}:null};
}
async function readProvider(fetchImpl=fetch,now=Date.now){
  const before=now();let error='request_failed';
  try{
    const response=await fetchImpl(PROVIDER_URL,{method:'GET',credentials:'omit',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(3000)});
    if(!response.ok)return providerFrame(null,before,now(),'http_error');
    const body=await response.text();if(body.length>2*1024*1024)return providerFrame(null,before,now(),'response_too_large');
    error='invalid_json';const value=JSON.parse(body),after=now();
    return after<before?providerFrame(null,before,after,'clock_reversed'):providerFrame(value,before,after);
  }catch{return providerFrame(null,before,now(),error);}
}
async function readSample(fetchImpl=fetch,now=Date.now){
  const before=now();let timer;
  try{
    const values=await Promise.race([Promise.all([Observer.readSnapshot(fetchImpl,now),readProvider(fetchImpl,now)]),
      new Promise(resolve=>{timer=setTimeout(()=>resolve(null),READ_TIMEOUT_MS);})]);
    const after=now();
    return {receivedAtBefore:iso(before),receivedAtAfter:iso(after),
      error:after<before?'clock_reversed':values?null:'sample_timeout',
      snapshot:values?.[0]||Observer.errorFrame(before,after,'request_failed'),
      provider:values?.[1]||providerFrame(null,before,after,'sample_timeout')};
  }finally{clearTimeout(timer);}
}
function sessionMatches(p,target){
  const s=p?.analysisSession;
  return p?.intervalSeconds===target.intervalSeconds&&p?.roundLimit===target.expectedRoundLimit&&s?.limit===target.expectedRoundLimit
    &&time(s.anchorStart)===target.anchorStart&&time(s.deadline)===target.deadline
    &&['active','completed'].includes(s.phase);
}
function planFromProvider(startAt,intervalSeconds,p){
  if(p?.error||p?.analysisSession?.phase!=='active'||!date(p.analysisSession.anchorStart))throw Error('active_session_required');
  const target=plan(startAt,intervalSeconds,time(p.analysisSession.anchorStart));
  if(!sessionMatches(p,target))throw Error('session_target_mismatch');
  return target;
}
function forecastCurrent(row,now){
  const f=row.provider?.lastForecast,s=row.snapshot,start=time(s?.window?.start),end=time(s?.window?.end);
  return !!f?.roundKey&&f.roundKey===s?.roundKey&&start<=now&&now<end
    &&time(f.inputAsOf)>=start&&time(f.inputAsOf)<=now&&time(f.expiresAt)>time(f.inputAsOf)&&now<time(f.expiresAt)&&time(f.expiresAt)<=end;
}
function sameSource(initial,final){
  return initial?.dirty===false&&final?.dirty===false&&!!initial?.head&&initial.head===final.head
    &&!!initial.sourceSha256&&initial.sourceSha256===final.sourceSha256;
}
function createTracker(target){
  const rounds=target.rounds.map(r=>({...r,dataReadyAt:null,forecastAt:null,forecastInputs:new Set(),failures:new Set()}));
  const failures={},firstFailures=[],gaps={btc:0,dataOutsideRecovery:0,forecastStall:0,sampling:0},gapActive={};
  let priorAt=target.startAt,priorCalls=null,deadlineCalls=null,completionAt=null,validSamples=0,samples=0,last=null;
  let workflowUnknown=false,workflowRecoveryAt=null;
  const fail=(code,at,index)=>{
    failures[code]=(failures[code]||0)+1;
    if(firstFailures.length<40&&!firstFailures.some(v=>v.code===code))firstFailures.push({code,at:iso(at)});
    if(index>=0)rounds[index].failures.add(code);
  };
  const gap=(key,bad)=>{if(bad&&!gapActive[key])gaps[key]++;gapActive[key]=bad;};
  function add(row){
    samples++;last=row;
    const at=time(row.receivedAtAfter),before=time(row.receivedAtBefore),p=row.provider,s=row.snapshot;
    const index=rounds.findIndex(r=>at>=r.start&&at<r.end),r=rounds[index];
    const samplingBad=!Number.isFinite(at)||at<priorAt||at-priorAt>MAX_GAP_MS;
    if(!Number.isFinite(at)){fail('invalid_sample_time',target.startAt,index);return;}
    gap('sampling',samplingBad);if(samplingBad)fail('sampling_gap',at,index);priorAt=at;
    if(!Number.isFinite(before)||before>at||at-before>READ_TIMEOUT_MS)fail('sample_timeout',at,index);
    const error=row.error||s?.error||p?.error;
    if(error)fail('sample_error',at,index);else validSamples++;
    if(!sessionMatches(p,target))fail(p?.intervalSeconds!==target.intervalSeconds?'cadence_changed':'session_target_mismatch',at,index);
    if(!Number.isSafeInteger(p?.calls)||!Number.isSafeInteger(p?.discarded)||!Number.isFinite(p?.reportedCost))fail('provider_counters_unverified',at,index);
    if(!fresh(p?.receivedAtAfter,at)||time(p.receivedAtBefore)>time(p.receivedAtAfter)||p?.configured!==true
      ||typeof p.requestInFlight!=='boolean')fail('provider_readback_unverified',at,index);
    if(priorCalls!==null&&p?.calls<priorCalls)fail('provider_counter_reset',at,index);
    if(at<target.deadline)deadlineCalls=p?.calls;
    else if(deadlineCalls===null||p?.calls!==deadlineCalls)fail('calls_changed_at_or_after_deadline',at,index);
    priorCalls=p?.calls;
    const receipt=s?.lastReceipt,automatic=receipt?.diagnostics?.automaticState;
    if(!fresh(receipt?.at,at)||!['disarmed','paused','completed'].includes(automatic))fail('automatic_not_verified_off',at,index);
    const workflow=workflowHealth(receipt?.diagnostics?.workflow),workflowAt=time(receipt?.at);
    const remaining=Math.max(0,target.expectedRoundLimit-Math.floor((workflowAt-target.anchorStart)/Q));
    // Publishing the heartbeat just before a quarter can precede its ACK by a few milliseconds.
    const countMatches=workflow?.remainingCycles===remaining||workflowAt%Q<Observer.FRESH_MS&&remaining<target.expectedRoundLimit
      &&workflow?.remainingCycles===remaining+1;
    const workflowKnown=fresh(receipt?.at,at)&&workflow?.mode==='manual'&&workflow.cycleLimit===target.expectedRoundLimit
      &&time(workflow.deadline)===target.deadline&&countMatches
      &&workflow.reason!=='blocked'
      &&typeof workflow.recoveryPending==='boolean'&&typeof workflow.stopPending==='boolean'
      &&['starting','running','paused','stopped','completed'].includes(workflow.state);
    if(!workflowKnown){workflowUnknown=true;fail('workflow_unverified',at,index);}
    else if(at<target.deadline){
      const recovery=workflow.state==='paused'&&workflow.recoveryPending===true&&workflow.stopPending===false
        &&['source_recovery_wait','workflow_status_unavailable'].includes(workflow.reason);
      if(recovery){workflowRecoveryAt??=at;if(at-workflowRecoveryAt>=GRACE)fail('workflow_recovery_stall',at,index);}
      else{workflowRecoveryAt=null;if(workflow.state!=='running'||![null,'pending_next_cycle'].includes(workflow.reason)
        ||workflow.stopPending||workflow.recoveryPending)fail('unexpected_workflow_pause',at,index);}
    }else if(at>=target.finishAt-SAMPLE_MS&&(workflow.state!=='completed'||workflow.reason!=='countdown_complete'
      ||workflow.stopPending||workflow.recoveryPending))fail('workflow_completion_unconfirmed',at,index);
    const check=Observer.evaluate({...s,receivedAtAfter:iso(at)});
    if(!check.btcFresh)fail('btc_not_fresh',at,index);gap('btc',!check.btcFresh);
    if(!s?.connected)fail('observer_disconnected',at,index);
    if(r&&check.ready&&time(s.window.start)===r.start&&!r.dataReadyAt)r.dataReadyAt=at;
    const forecast=forecastCurrent(row,at),inputAt=time(p?.lastForecast?.inputAsOf);
    if(r&&forecast){if(!r.forecastAt)r.forecastAt=at;r.forecastInputs.add(p.lastForecast.inputAsOf);}
    const dataGrace=!!r&&!r.dataReadyAt&&at<=r.start+GRACE;
    const forecastGrace=!!r&&!r.forecastAt&&at<=r.start+GRACE;
    const active=at<target.deadline;
    const badData=active&&!dataGrace&&!check.ready;
    if(badData)fail('paired_data_gap',at,index);gap('dataOutsideRecovery',badData);
    const badForecast=active&&!forecastGrace&&(forecast?at-inputAt>target.forecastStallMs:at>=target.startAt+target.forecastStallMs);
    if(badForecast)fail('forecast_stall',at,index);gap('forecastStall',badForecast);
    if(active){
      if(p?.running!==true||!['running','requesting','waiting_for_current_data'].includes(p.state)||p.analysisSession?.phase!=='active')fail('unexpected_provider_stop',at,index);
      if(s?.providerRunning!==true)fail('snapshot_provider_not_running',at,index);
      const recovering=dataGrace&&p?.safety?.state==='syncing'&&p.safety.boundaryGrace===true;
      if(!recovering&&(p?.safety?.state!=='healthy'||p.safety.ready!==true)||s?.safetyState==='paused')fail('unexpected_safety_pause',at,index);
    }else{
      if(p?.running!==false||p?.analysisSession?.phase!=='completed'||p?.state!=='configured_stopped')fail('completion_not_confirmed',at,index);
      else if(!p.requestInFlight&&s?.providerRunning===false)completionAt=at;
      if(p?.safety?.state==='paused'||s?.safetyState==='paused')fail('unexpected_safety_pause',at,index);
    }
  }
  function summary(endedAt,{stopReason='in_progress',sourceUnchanged=true}={}){
  const reportRounds=rounds.map(r=>({...r,failures:new Set(r.failures)})),counts={...failures},first=[...firstFailures],gapCounts={...gaps};
  const finalFail=(code,at,index)=>{
    counts[code]=(counts[code]||0)+1;
    if(first.length<40&&!first.some(v=>v.code===code))first.push({code,at:iso(at)});
    if(index>=0)reportRounds[index].failures.add(code);
  };
  if(endedAt-priorAt>MAX_GAP_MS||endedAt<priorAt){gapCounts.sampling++;finalFail('sampling_gap',endedAt,-1);}
  for(const [index,r]of reportRounds.entries()){
    if(endedAt>=r.start+GRACE){
      if(r.dataReadyAt===null||r.dataReadyAt>r.start+GRACE)finalFail('round_data_deadline',r.start+GRACE,index);
      if(r.forecastAt===null||r.forecastAt>r.start+GRACE)finalFail('round_forecast_deadline',r.start+GRACE,index);
    }
  }
  if(!sourceUnchanged)finalFail('source_changed',endedAt,-1);
  const publicRounds=reportRounds.map(r=>({start:iso(r.start),end:iso(r.end),completed:endedAt>=r.end,
    dataReadyAt:r.dataReadyAt===null?null:iso(r.dataReadyAt),forecastAt:r.forecastAt===null?null:iso(r.forecastAt),
    withinTwoMinutes:r.dataReadyAt!==null&&r.dataReadyAt<=r.start+GRACE&&r.forecastAt!==null&&r.forecastAt<=r.start+GRACE,
    distinctForecastInputs:r.forecastInputs.size,failures:[...r.failures],pass:endedAt>=r.end&&r.failures.size===0
      &&r.dataReadyAt!==null&&r.dataReadyAt<=r.start+GRACE&&r.forecastAt!==null&&r.forecastAt<=r.start+GRACE}));
  const lastWorkflow=last?.snapshot?.lastReceipt?.diagnostics?.workflow;
  const complete=stopReason==='finished'&&endedAt>=target.finishAt&&completionAt!==null&&completionAt>=target.deadline
    &&last?.provider?.requestInFlight===false&&time(last.receivedAtAfter)>=target.deadline
    &&lastWorkflow?.state==='completed'&&lastWorkflow.reason==='countdown_complete'&&lastWorkflow.remainingCycles===0
    &&lastWorkflow.recoveryPending===false&&lastWorkflow.stopPending===false;
  return {runId:RUN_ID,startAt:iso(target.startAt),firstFullRoundAt:iso(target.first),deadline:iso(target.deadline),finishAt:iso(target.finishAt),
    endedAt:iso(endedAt),stopReason,samples,validSamples,openingPartialExcluded:true,
    completedFullRounds:publicRounds.filter(r=>r.completed).length,verifiedFullRounds:publicRounds.filter(r=>r.pass).length,
    rounds:publicRounds,gapCounts,failureCounts:counts,firstFailures:first,sourceUnchanged,
    completionAt:completionAt===null?null:iso(completionAt),complete,workflowVerification:workflowUnknown||samples===0?'UNKNOWN':'VERIFIED',
    pass:complete&&sourceUnchanged&&samples>0&&publicRounds.every(r=>r.pass)&&Object.keys(counts).length===0};
  }
  return {add,summary};
}
function summarize(rows,target,endedAt,options={}){
  const tracker=createTracker(target);for(const row of rows)tracker.add(row);
  return tracker.summary(endedAt,options);
}
async function run(intervalSeconds=5){
  const root=path.resolve(__dirname,'..'),startAt=Date.now(),initialSource=Observer.sourceBinding(root);
  const artifactRoot=path.join(root,'.test-artifacts');fs.mkdirSync(artifactRoot,{recursive:true});
  const dir=fs.mkdtempSync(path.join(artifactRoot,RUN_ID+'-'+startAt+'-')),stopFile=path.join(dir,'stop-requested.json');
  let target=null,tracker=null,samples=0,stopReason='in_progress',lastNotice=startAt-60000,finalSource=initialSource,sourceUnchanged=!initialSource.dirty,interrupted=false;
  const write=(name,value)=>fs.writeFileSync(path.join(dir,name),JSON.stringify(value,null,2));
  const stop=()=>{interrupted=true;};process.once('SIGINT',stop);process.once('SIGTERM',stop);
  const config={runId:RUN_ID,startAt,expectedIntervalSeconds:intervalSeconds,target:null,source:initialSource,intervalMs:SAMPLE_MS,sourceFreshnessMs:Observer.FRESH_MS,maxPairSkewMs:2000,
    recoveryDeadlineMs:GRACE,maxSamplingGapMs:MAX_GAP_MS,wholeSampleTimeoutMs:READ_TIMEOUT_MS,
    endpoints:['http://127.0.0.1:8765/snapshot',PROVIDER_URL],stopFile:'stop-requested.json',
    authority:'GET only; this harness never starts, stops, acknowledges, arms, resumes, or submits',
    deadlineCounterPolicy:'Any call-count increase across or after the deadline fails; a crossing request is not assumed safe.'};
  write('config.json',config);
  console.log(JSON.stringify({runId:RUN_ID,directory:dir,source:initialSource,setup:'verifying_existing_active_session'}));
  try{
    if(initialSource.dirty)stopReason='dirty_source_refused';
    if(stopReason==='in_progress'){
      const setup=await readSample();samples++;fs.appendFileSync(path.join(dir,'samples.jsonl'),JSON.stringify(setup)+'\n');
      if(setup.error||setup.snapshot.error||setup.provider.error)stopReason='setup_unverified';
      else try{target=planFromProvider(startAt,intervalSeconds,setup.provider);}catch{stopReason='session_setup_refused';}
      if(target){
        tracker=createTracker(target);tracker.add(setup);write('config.json',{...config,target});
        console.log(JSON.stringify({firstFullRoundAt:iso(target.first),finishAt:iso(target.finishAt),
          retainedAnchor:iso(target.anchorStart),expectedRoundLimit:target.expectedRoundLimit}));
        if(Object.keys(tracker.summary(Date.now()).failureCounts).length)stopReason='verification_failed';
      }
    }
    while(stopReason==='in_progress'&&target&&Date.now()<target.finishAt){
      if(interrupted||fs.existsSync(stopFile)){stopReason='stop_requested';break;}
      const before=Date.now(),row=await readSample();tracker.add(row);samples++;fs.appendFileSync(path.join(dir,'samples.jsonl'),JSON.stringify(row)+'\n');
      const summary=tracker.summary(Date.now(),{sourceUnchanged});
      if(Object.keys(summary.failureCounts).length){stopReason='verification_failed';write('summary.json',summary);break;}
      if(Date.now()-lastNotice>=60000){
        lastNotice=Date.now();finalSource=Observer.sourceBinding(root);sourceUnchanged=sameSource(initialSource,finalSource);
        if(!sourceUnchanged){stopReason='source_changed';break;}
        write('summary.json',summary);write('checkpoint.json',{runId:RUN_ID,source:initialSource,at:iso(lastNotice),samples,stopReason});
        console.log(JSON.stringify({at:iso(lastNotice),samples,completedFullRounds:summary.completedFullRounds,
          verifiedFullRounds:summary.verifiedFullRounds,failures:Object.keys(summary.failureCounts),providerState:row.provider.state,calls:row.provider.calls}));
      }
      await new Promise(resolve=>setTimeout(resolve,Math.max(0,Math.min(SAMPLE_MS-(Date.now()-before),target.finishAt-Date.now()))));
    }
    if(stopReason==='in_progress')stopReason='finished';
  }catch{stopReason='runner_error';}
  finally{process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);}
  try{finalSource=Observer.sourceBinding(root);}catch{finalSource=null;}
  sourceUnchanged=sameSource(initialSource,finalSource);
  const endedAt=Date.now(),summary=tracker?tracker.summary(endedAt,{stopReason,sourceUnchanged}):{
    runId:RUN_ID,startAt:iso(startAt),endedAt:iso(endedAt),stopReason,samples,sourceUnchanged,pass:false,complete:false,
    completedFullRounds:0,verifiedFullRounds:0,rounds:[],failureCounts:{[stopReason]:1}};
  write('summary.json',summary);write('checkpoint.json',{runId:RUN_ID,initialSource,finalSource,stopReason,endedAt:summary.endedAt,
    pass:summary.pass,samples:summary.samples,completedFullRounds:summary.completedFullRounds,failures:Object.keys(summary.failureCounts)});
  console.log(JSON.stringify({finished:stopReason,pass:summary.pass,completedFullRounds:summary.completedFullRounds,
    verifiedFullRounds:summary.verifiedFullRounds,failures:Object.keys(summary.failureCounts),directory:dir}));
  return summary.pass?0:1;
}
if(require.main===module){
  if(process.argv.length===5&&process.argv[2]==='--run'&&process.argv[3]==='--interval-seconds'&&/^\d+$/.test(process.argv[4]))
    run(Number(process.argv[4])).then(code=>{process.exitCode=code;}).catch(()=>{console.error('Four-cycle soak refused or stopped; inspect its public checkpoint.');process.exitCode=1;});
  else{console.log('Usage: node scripts/jev-round-soak.cjs --run --interval-seconds 5 (GET only; four full quarters after the opening partial).');process.exitCode=2;}
}
module.exports={RUN_ID,plan,planFromProvider,providerFrame,readProvider,readSample,sessionMatches,forecastCurrent,sameSource,createTracker,summarize};
