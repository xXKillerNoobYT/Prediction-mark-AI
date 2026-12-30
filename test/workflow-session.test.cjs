'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {create,defaults}=require('../extension/workflow-session.js');
const BASE=Date.parse('2026-11-16T01:01:00Z'),iso=value=>new Date(value).toISOString();

async function diagnosticClockReplay(kind,reverse){
  let guards=0,pauses=0,controls=0;const samples=[];
  const now=()=>{if(new RegExp('\\bat '+(kind==='confirm'?'confirmStop':'current')+'\\b').test(new Error().stack)){
    const call=++guards,at=reverse==='always'||call===reverse?BASE-1:BASE;samples.push(at);return at;}return BASE;};
  const off={running:false,requestInFlight:false,analysisResumePending:false,forecastRefreshPending:false};
  const flow=create({now,readProvider:async()=>({...off}),configureProvider:async()=>{},controlProvider:async()=>{controls++;return {...off};},
    ensureObservations:async()=>{},pauseActions:async()=>++pauses>=(kind==='confirm'?1:3),
    automatic:{status:()=>({state:'disarmed'}),disarm(){}}});
  let value=await flow.stop();
  if(kind==='reconcile'){await flow.refresh();await flow.refresh();for(let n=0;n<8;n++)await new Promise(setImmediate);value=flow.status();}
  return {state:value.state,reason:value.reason,stopPending:value.stopPending,pauses,controls,samples,diagnostic:value.diagnostic};
}

test('diagnostic clock parity preserves the original three native reconciliation guard samples',async()=>{
  const actualRows=[],expectedRows=[];
  for(const [reverse,expected] of [[0,{state:'stopped',reason:'user_stopped',stopPending:false,samples:[BASE,BASE,BASE]}],
    [3,{state:'paused',reason:'stop_unconfirmed',stopPending:true,samples:[BASE,BASE,BASE-1]}],
    [4,{state:'stopped',reason:'user_stopped',stopPending:false,samples:[BASE,BASE,BASE]}]]){
    const {diagnostic,...actual}=await diagnosticClockReplay('reconcile',reverse);
    if(reverse===0)assert.equal(diagnostic.pauseElapsedMs,0,'original requested/acknowledged samples remain available');
    actualRows.push(actual);expectedRows.push({...expected,pauses:3,controls:2});
  }
  assert.deepEqual(actualRows,expectedRows);
});

test('diagnostic clock parity cannot consume a reversed Stop confirmation sample before its control guard',async()=>{
  const actualRows=[],expectedRows=[];
  for(const [reverse,expected] of [[0,{state:'stopped',reason:'user_stopped',stopPending:false,samples:[BASE]}],
    ['always',{state:'paused',reason:'stop_unconfirmed',stopPending:true,samples:[BASE-1]}],
    [1,{state:'paused',reason:'stop_unconfirmed',stopPending:true,samples:[BASE-1]}]]){
    const {diagnostic,...actual}=await diagnosticClockReplay('confirm',reverse);
    if(reverse!==0)assert.equal(diagnostic.clock,'reversed');
    actualRows.push(actual);expectedRows.push({...expected,pauses:1,controls:1});
  }
  assert.deepEqual(actualRows,expectedRows);
});

test('workflow diagnostics preserve the first startup failure through compensating Stop',async()=>{
  const f=fixture();f.pauseHook(()=>{f.advance(7);throw Object.assign(Error('PRIVATE_CANARY'),{workflowCode:'owned_event_tab_unavailable'});});
  const failed=await f.start('manual',5);
  assert.equal(failed.reason,'stop_unconfirmed');assert.equal(failed.stopPending,true);
  assert.deepEqual(failed.diagnostic,{operation:'start',sequence:1,stage:'native_pause',code:'owned_event_tab_unavailable',elapsedMs:null,
    providerStop:'off',nativePause:'owned_event_tab_unavailable',pauseElapsedMs:null,clock:'valid'});
  assert.equal(f.controls.filter(v=>v.action==='start').length,0);
  assert.doesNotMatch(JSON.stringify(f.flow.publicStatus()),/PRIVATE_CANARY/);
  assert.deepEqual(f.flow.publicStatus().diagnostic,failed.diagnostic);
});

test('workflow diagnostics retain prior failure while a new Start is pending and clear it only on accepted success',async()=>{
  const f=fixture();f.readHook(()=>{throw Error('PRIVATE_CANARY');});const first=await f.start();
  assert.equal(first.reason,'workflow_start_failed');assert.equal(first.diagnostic.stage,'provider_read');assert.equal(first.diagnostic.code,'unavailable');
  let release;f.readHook(()=>new Promise(resolve=>{release=resolve;}));const pending=f.start();
  while(!release)await new Promise(setImmediate);
  assert.deepEqual(f.flow.status().diagnostic,first.diagnostic);
  f.readHook(null);release();assert.equal((await pending).state,'running');assert.equal(f.flow.status().diagnostic,undefined);
});

test('workflow diagnostics never let a superseded Start replace a newer explicit Stop',async()=>{
  const f=fixture();let reject;f.pauseHook(()=>new Promise((resolve,fail)=>{reject=fail;}));const starting=f.start();
  while(!reject)await new Promise(setImmediate);
  f.pauseHook(()=>true);const stopped=await f.flow.stop();assert.equal(stopped.reason,'user_stopped');
  const diagnostic=stopped.diagnostic;assert.equal(diagnostic.operation,'stop');assert.equal(diagnostic.sequence,2);
  reject(Object.assign(Error('PRIVATE_CANARY'),{workflowCode:'owned_event_tab_changed'}));await starting;
  assert.deepEqual(f.flow.status().diagnostic,diagnostic);assert.equal(f.controls.filter(v=>v.action==='start').length,0);
});

test('workflow diagnostics distinguish failed provider Stop from acknowledged native pause without exposing errors',async()=>{
  const f=fixture();f.readHook(()=>{throw Object.assign(Error('PRIVATE_CANARY'),{workflowCode:'PRIVATE_CANARY'});});
  f.stopHook(()=>{throw Object.assign(Error('PRIVATE_CANARY'),{workflowCode:'http_error'});});
  const failed=await f.start();assert.equal(failed.stopPending,true);assert.equal(failed.diagnostic.stage,'provider_read');
  assert.equal(failed.diagnostic.code,'unavailable');assert.equal(failed.diagnostic.providerStop,'http_error');assert.equal(failed.diagnostic.nativePause,'acknowledged');
  assert.doesNotMatch(JSON.stringify(f.flow.publicStatus()),/PRIVATE_CANARY/);
  f.readHook(null);f.provider.running=false;const fixed=await f.flow.refresh();
  assert.equal(fixed.stopPending,false);assert.equal(fixed.reason,'workflow_start_failed');assert.equal(fixed.diagnostic.code,'unavailable');assert.equal(fixed.diagnostic.providerStop,'off');
});

test('workflow diagnostics leave unsampled pause duration unknown rather than measuring the other Stop actor',async()=>{
  const f=fixture();let release;f.stopHook(()=>new Promise(resolve=>{release=resolve;}));f.pauseHook(()=>{f.advance(5);return true;});
  const stop=f.flow.stop();while(!release)await new Promise(setImmediate);await new Promise(setImmediate);
  f.advance(500);release({...f.provider,running:false});const value=await stop;
  assert.equal(value.state,'stopped');assert.equal(value.diagnostic.pauseElapsedMs,null);assert.equal(value.diagnostic.nativePause,'acknowledged');
});

test('workflow diagnostics transfer only their compensating Stop and reject late old Stop receipts',async()=>{
  const f=fixture();let reject,pauses=0;f.pauseHook(()=>++pauses===1?false:new Promise((resolve,fail)=>{reject=fail;}));
  const start=f.start();while(!reject)await new Promise(setImmediate);
  const first=f.flow.status().diagnostic;assert.equal(first.operation,'start');assert.equal(first.code,'native_pause_unconfirmed');
  f.pauseHook(()=>true);const stopped=f.flow.stop();assert.equal(f.flow.status().diagnostic.operation,'stop');assert.equal(f.flow.status().diagnostic.sequence,2);
  reject(Object.assign(Error('PRIVATE_CANARY'),{workflowCode:'owned_event_tab_changed'}));await start;
  const result=await stopped;assert.equal(result.state,'stopped');assert.equal(result.diagnostic.sequence,2);assert.equal(result.diagnostic.code,null);
  assert.equal(result.diagnostic.nativePause,'acknowledged');assert.equal(f.controls.filter(x=>x.action==='start').length,0);
});

test('workflow diagnostics attribute an Auto arm rejection to its own stage and retain the policy blocker',async()=>{
  const f=fixture();f.armHook(()=>({state:'paused',reason:'private_state_unknown'}));const value=await f.start('auto');
  assert.equal(value.reason,'automatic_not_ready');assert.equal(value.startBlocker,'private_state_unknown');
  assert.equal(value.diagnostic.stage,'automatic_arm');assert.equal(value.diagnostic.code,'unavailable');assert.equal(value.stopPending,false);
  assert.equal(f.controls.filter(v=>v.action==='start').length,1);assert.equal(f.controls.filter(v=>v.action==='stop').length,1);
});
function fixture({prepareManualContinuation,ownedRolloverHold,resumeOwnedRollover,prepareRatingsEntry,beforeConfigure}={}){
  let now=BASE,auto={state:'disarmed'},startHook=null,readHook=null,waitHook=null,delayHook=null,stopHook=null,pauseHook=null,armHook=null,continuationHook=null,promoteHook=null;const controls=[],events=[];
  const provider={configured:true,running:true,requestInFlight:false,analysisResumePending:false,forecastRefreshPending:false,state:'running',safety:{ready:true,resumeAvailable:true,observerInstanceId:'worker-1'},estimateValidity:{forecastCurrent:true},settings:{intervalSeconds:5,screenshotEnabled:false,missingScanThreshold:2,roundLimit:5},
    analysisSession:{phase:'active',anchorStart:iso(BASE-60000),deadline:iso(BASE-60000+5*900000),limit:5,elapsedWindows:1}};
  const flow=create({now:()=>now,delay:async ms=>{if(delayHook)await delayHook(ms);now+=ms;},ensureObservations:async()=>events.push('observations'),
    prepareManualContinuation,prepareRatingsEntry,
    pauseActions:async()=>pauseHook?pauseHook():true,
    readProvider:async()=>{if(readHook)await readHook();return structuredClone(provider);},
    configureProvider:async settings=>{beforeConfigure?.(provider,settings);Object.assign(provider.settings,settings);provider.analysisSession.limit=settings.roundLimit;
      provider.analysisSession.deadline=settings.roundLimit?iso(BASE-60000+settings.roundLimit*900000):null;},
    controlProvider:async body=>{controls.push(body);if(body.action==='start'&&startHook)await startHook();if(body.action==='wait_next_cycle'&&waitHook)await waitHook();
      if(body.action==='continue_manual_ratings'&&continuationHook)await continuationHook();
      if(body.action==='promote_ratings_entry'&&promoteHook)return promoteHook(body);
      if(body.action==='stop'&&stopHook)return stopHook();provider.running=body.action!=='stop';if(body.action==='stop'){provider.analysisResumePending=false;provider.forecastRefreshPending=false;}return structuredClone(provider);},
    automatic:{status:()=>({...auto}),ownedRolloverHold,resumeOwnedRollover,
      arm:async limits=>{events.push('arm');auto=armHook?await armHook(limits):{state:'armed'};return auto;},
      pauseRecovery:()=>{if(auto.state==='submitting'){auto={state:'paused',reason:'execution_uncertain',recoveryPending:false};}
        else if(auto.state==='armed'||auto.recoveryPending)auto={...auto,state:'paused',reason:'source_recovery_wait',recoveryPending:true};},
      disarm:reason=>{auto={state:'disarmed',reason};events.push('disarm');}}});
  const start=(mode='manual',cycleLimit=5,limits={...defaults})=>flow.start({mode,cycleLimit,limits:{...limits,roundLimit:cycleLimit}});
  const review=(action='BUY',quantity=1,price=40)=>({verified:true,binding:{roundKey:'quarter'},action,quantity,limitCents:price,feesCents:2*quantity});
  return {flow,start,provider,controls,events,review,advance:ms=>now+=ms,startHook:fn=>startHook=fn,readHook:fn=>readHook=fn,
    armHook:fn=>armHook=fn,stopHook:fn=>stopHook=fn,pauseHook:fn=>pauseHook=fn,auto:value=>auto=value,waitHook:fn=>waitHook=fn,delayHook:fn=>delayHook=fn,
    continuationHook:fn=>continuationHook=fn,promoteHook:fn=>promoteHook=fn};
}

test('Start cannot replay an older cadence over Jev settings saved between read and configure',async()=>{
  for(const mode of ['manual','auto']){
    const f=fixture({beforeConfigure:provider=>{provider.settings.intervalSeconds=24;}});
    f.provider.settings.intervalSeconds=30;
    f.provider.supportsRoundLimitOnly=true;
    assert.equal((await f.start(mode,3)).state,'running');
    assert.equal(f.provider.settings.intervalSeconds,24);
    assert.equal(f.provider.settings.roundLimit,3);
  }
});
test('Start retains the full Jev settings payload for legacy companions',async()=>{
  let sent;
  const f=fixture({beforeConfigure:(_,settings)=>{sent=settings;}});
  const expected={...f.provider.settings,roundLimit:3};
  assert.equal((await f.start('manual',3)).state,'running');
  assert.deepEqual(sent,expected);
});

async function continuationFixture(prepareManualContinuation,options={}){
  const f=fixture({prepareManualContinuation}),windowStart=iso(BASE-60000),windowEnd=iso(BASE+840000);
  const transport={observerGeneration:'original-pair',observerInstanceId:'worker-1'};
  Object.assign(f.provider.safety,transport);
  const started=await f.flow.start({mode:'manual',cycleLimit:5,limits:defaults,requireStopped:true,...options});
  const pause={ratingsIncidentId:'own-submit-hold',...transport,roundKey:'quarter',windowStart,windowEnd,
    anchorStart:windowStart,deadline:started.deadline,limit:5};
  Object.assign(f.provider,{running:false,state:'safety_paused',manualRatingsPause:pause,
    safety:{...transport,state:'paused',ready:false,ratingsOnlyReady:false,incidentId:pause.ratingsIncidentId,reasons:['execution_uncertain']}});
  const successor={roundKey:'next-quarter',start:windowEnd,end:iso(BASE+1740000),exchangeContractId:'next-instrument',
    capturedAt:windowEnd,boundary:false};
  const {capturedAt,boundary,...successorIdentity}=successor;
  f.continuationHook(()=>{f.provider.purpose='ratings_only';f.provider.state='running';delete f.provider.manualRatingsPause;});
  return {...f,pause,started,successor,successorIdentity,makeReady(){f.advance(840000);
    Object.assign(f.provider.safety,{ratingsOnlyReady:true,ratingsOnlyMarket:successor});}};
}

test('a deliberate finite Manual countdown waits through an owned hold and continues ratings with four cycles left',async()=>{
  let admissions=0;const f=await continuationFixture((pause,successor,valid)=>{
    admissions++;assert.deepEqual(pause,f.pause);assert.deepEqual(successor,f.successorIdentity);return valid();
  });
  assert.deepEqual(f.controls,[{action:'start',newSession:true,manualContinuation:true}]);
  assert.equal(f.flow.reserve(f.review(),f.pause.windowEnd),null);
  const spent=f.flow.status().spentCents;
  f.provider.requestInFlight=true;
  const waiting=await f.flow.refresh();
  assert.equal(waiting.state,'paused');assert.equal(waiting.reason,'pending_next_cycle');assert.equal(waiting.remainingCycles,5);
  assert.equal(waiting.recoveryPending,true);assert.equal(waiting.purpose,undefined);assert.equal(admissions,0);
  f.makeReady();
  assert.equal((await f.flow.refresh()).remainingCycles,4);assert.equal(admissions,0,'the original provider request is still draining');
  f.provider.requestInFlight=false;
  const [running,duplicate]=await Promise.all([f.flow.refresh(),f.flow.refresh()]);
  assert.deepEqual(running,duplicate);
  assert.equal(running.state,'running');assert.equal(running.purpose,'ratings_only');assert.equal(running.automatic.state,'disarmed');
  assert.equal(running.remainingCycles,4);assert.equal(running.deadline,f.started.deadline);assert.equal(running.spentCents,spent);
  assert.deepEqual(running.limits,f.started.limits);assert.equal(f.flow.check(f.review()),'own_submission_unresolved');
  assert.deepEqual(f.controls.at(-1),{action:'continue_manual_ratings',...f.pause,successor:f.successorIdentity});assert.equal(admissions,1);
  f.advance(900000);
  Object.assign(f.provider,{state:'waiting_for_current_data',lastForecast:null,ratingsRolloverWaiting:true});
  Object.assign(f.provider.safety,{ratingsOnlyReady:false,ratingsOnlyMarket:null});
  const laterWait=await f.flow.refresh();
  assert.equal(laterWait.reason,'source_recovery_wait');assert.equal(laterWait.remainingCycles,3);assert.equal(laterWait.deadline,running.deadline);
  delete f.provider.ratingsRolloverWaiting;
  f.provider.state='running';f.provider.safety.ratingsOnlyReady=true;
  assert.equal((await f.flow.refresh()).state,'running');assert.equal(f.controls.length,2);
  f.advance(Date.parse(running.deadline)-Date.parse(f.successor.end));
  assert.equal((await f.flow.refresh()).reason,'countdown_complete');assert.equal(f.controls.at(-1).action,'stop');
});

test('Stop during Manual continuation containment cannot dispatch a late provider continuation',async()=>{
  let release,check;const f=await continuationFixture((pause,successor,valid)=>{check=valid;return new Promise(resolve=>{release=resolve;});});
  f.makeReady();const pending=f.flow.refresh();await new Promise(setImmediate);
  assert.equal(typeof release,'function');assert.equal(check(),true);
  assert.equal((await f.flow.stop()).reason,'user_stopped');assert.equal(check(),false);
  release(true);assert.equal((await pending).reason,'user_stopped');
  assert.deepEqual(f.controls.map(body=>body.action),['start','stop']);
});

test('verified Manual entry continuation rechecks Buy at rollover without replacing the countdown or arming Auto',async()=>{
  for(const outcome of ['matched','wrong successor','worker refusal']){
    let accepts=0;
    const proof={scope:'synthetic-prior-order-proof'};
    const f=await continuationFixture(()=>({priorOrderStart:proof,accept:async()=>{accepts++;return outcome!=='worker refusal';}}));
    const oldReview={...f.review(),id:'old-review'};
    assert.equal(f.flow.reserve(oldReview,f.pause.windowEnd),null);
    const original=f.flow.status();
    f.makeReady();
    f.continuationHook(()=>{
      const {observerGeneration,observerInstanceId}=f.pause;
      Object.assign(f.provider,{purpose:null,state:'running',manualEntryContinuation:outcome==='wrong successor'
        ? {...f.successorIdentity,exchangeContractId:'foreign-instrument'} : f.successorIdentity,
        safety:{state:'healthy',ready:true,incidentId:null,observerGeneration,observerInstanceId}});
      delete f.provider.manualRatingsPause;
    });
    const result=await f.flow.refresh();
    assert.deepEqual(f.controls[1],{action:'continue_manual_ratings',...f.pause,successor:f.successorIdentity,priorOrderStart:proof},outcome);
    assert.equal(accepts,outcome==='wrong successor'?0:1,outcome);
    assert.equal(f.events.includes('arm'),false,outcome);
    const entry={action:'BUY',roundKey:f.successor.roundKey,quantity:1,limits:{recommendedCents:40}};
    if(outcome==='matched'){
      assert.equal(result.state,'running');assert.equal(result.purpose,undefined);
      assert.equal(f.flow.check(entry),null);assert.equal(f.flow.check({...entry,roundKey:f.pause.roundKey}),'cycle_action_limit_reached');
      assert.equal(result.remainingCycles,4);assert.equal(result.deadline,original.deadline);assert.equal(result.spentCents,original.spentCents);
      assert.deepEqual(result.limits,original.limits);assert.equal(f.controls.some(v=>v.action==='start'&&v!==f.controls[0]),false);
      const nextPause={...f.pause,ratingsIncidentId:'second-hold',roundKey:f.successor.roundKey,
        windowStart:f.successor.start,windowEnd:f.successor.end};
      f.advance(900000);
      Object.assign(f.provider,{running:false,state:'safety_paused',manualRatingsPause:nextPause,
        safety:{...f.provider.safety,state:'paused',ready:false,incidentId:nextPause.ratingsIncidentId,ratingsOnlyReady:true,
          ratingsOnlyMarket:{roundKey:'third-quarter',start:nextPause.windowEnd,end:iso(BASE+2640000),
            exchangeContractId:'third-instrument',capturedAt:nextPause.windowEnd,boundary:false}}});
      f.continuationHook(()=>{
        const {roundKey,start,end,exchangeContractId}=f.provider.safety.ratingsOnlyMarket;
        f.provider.manualEntryContinuation={roundKey,start,end,exchangeContractId};
        Object.assign(f.provider.safety,{state:'healthy',ready:true,incidentId:null});
        f.provider.state='running';delete f.provider.manualRatingsPause;
      });
      const second=await f.flow.refresh();
      assert.equal(second.state,'running');assert.equal(second.remainingCycles,3);assert.equal(second.deadline,original.deadline);
      assert.equal(second.spentCents,original.spentCents);assert.equal(accepts,2);
    }else{
      assert.notEqual(result.state,'running',outcome);assert.notEqual(f.flow.check(entry),null,outcome);
      assert.equal(f.controls.at(-1).action,'stop',outcome);
    }
  }
});

test('an explicit Manual Stop supersedes a late eligible continuation acknowledgement',async()=>{
  let releases,acks=0;
  const f=await continuationFixture(()=>({priorOrderStart:{scope:'synthetic'},accept:()=>{acks++;return true;}}));
  f.makeReady();
  f.continuationHook(()=>new Promise(resolve=>{releases=resolve;}));
  const pending=f.flow.refresh();await new Promise(setImmediate);
  assert.equal(typeof releases,'function');
  assert.equal((await f.flow.stop()).reason,'user_stopped');
  releases();assert.equal((await pending).reason,'user_stopped');
  assert.equal(acks,0);assert.equal(f.events.includes('arm'),false);
  assert.notEqual(f.flow.check({action:'BUY',roundKey:f.successor.roundKey,quantity:1}),null);
});

test('Auto resumes the original armed run only after exact next-cycle proof and keeps its independent EV limit',async()=>{
  for(const scenario of ['eligible','disarmed before reply','Manual acknowledgement']){
    const start=iso(BASE-60000),end=iso(BASE+840000),third=iso(BASE+1740000);
    const window={roundKey:'quarter',windowStart:start,windowEnd:end};
    const originalHold={...window,attemptId:'attempt-auto-old',runId:'run-auto'};
    let liveHold=null,finishes=0,resumes=0;
    const proof={scope:'synthetic'};
    const f=fixture({ownedRolloverHold:()=>liveHold,resumeOwnedRollover(held,next){
      assert.equal(held,originalHold);assert.equal(next.start,end);assert.equal(next.roundKey,'next-quarter');
      resumes++;liveHold=null;f.auto({state:'armed'});return true;
    },prepareManualContinuation(pause,successor,valid,mode,hold){
      assert.equal(pause.roundKey,window.roundKey);assert.equal(successor.start,end);
      assert.equal(mode,'auto');assert.equal(hold,originalHold);assert.equal(valid(),true);
      return {priorOrderStart:proof,accept:async()=>{finishes++;return true;}};
    }});
    const transport={observerGeneration:'original-pair',observerInstanceId:'worker-1'};
    Object.assign(f.provider.safety,transport);
    const original=await f.flow.start({mode:'auto',cycleLimit:5,limits:{...defaults,minRating:9},requireStopped:true});
    assert.equal(original.state,'running');assert.equal(original.limits.minRating,9);
    assert.deepEqual(f.controls[0],{action:'start',newSession:true,autoContinuation:true});
    liveHold=originalHold;
    f.auto({state:'paused',reason:'execution_uncertain'});
    const awaitingProvider=await f.flow.refresh();
    assert.equal(awaitingProvider.state,'paused',scenario);
    assert.equal(awaitingProvider.recoveryPending,true,scenario);
    assert.deepEqual(f.controls.map(v=>v.action),['start'],scenario);
    f.advance(840000);
    const pause={ratingsIncidentId:'own-submit-hold',...transport,...window,anchorStart:start,deadline:original.deadline,limit:5};
    const next={roundKey:'next-quarter',start:end,end:third,exchangeContractId:'next-instrument'};
    Object.assign(f.provider,{running:false,state:'safety_paused',manualRatingsPause:pause,
      safety:{...transport,state:'paused',ready:false,ratingsOnlyReady:true,incidentId:pause.ratingsIncidentId,
        ratingsOnlyMarket:{...next,capturedAt:end,boundary:false},reasons:['execution_uncertain']}});
    f.continuationHook(()=>{
      if(scenario==='disarmed before reply'){liveHold=null;f.auto({state:'disarmed'});}
      const acknowledgement=scenario==='Manual acknowledgement'?'manualEntryContinuation':'autoEntryContinuation';
      Object.assign(f.provider,{purpose:null,state:'running',[acknowledgement]:next,safety:{...transport,state:'healthy',ready:true,incidentId:null}});
      delete f.provider.manualRatingsPause;
    });
    const result=await f.flow.refresh();
    assert.equal(f.events.filter(v=>v==='arm').length,1,scenario);
    if(scenario==='eligible'){
      assert.equal(result.state,'running');assert.equal(result.automatic.state,'armed');
      assert.deepEqual(result.limits,original.limits);assert.equal(result.deadline,original.deadline);
      assert.equal(result.remainingCycles,4);assert.equal(finishes,1);assert.equal(resumes,1);
      assert.deepEqual(f.controls[1],{action:'continue_manual_ratings',...pause,successor:next,priorOrderStart:proof,autoContinuation:true});
    }else{
      assert.notEqual(result.state,'running',scenario);assert.equal(finishes,0,scenario);assert.equal(resumes,0,scenario);
    }
  }
});

test('Manual continuation requires a deliberate start, an exact marker and fresh adjacent market proof',async()=>{
  for(const [name,options,change,shouldWait] of [
    ['not deliberately started',{requireStopped:false},()=>{},false],
    ['Auto',{mode:'auto'},()=>{},false],
    ['unlimited',{cycleLimit:0,limits:{...defaults,roundLimit:0}},()=>{},false],
    ['wrong anchor',{},f=>{f.pause.anchorStart=iso(BASE+840000);},false],
    ['other observer generation',{},f=>{f.pause.observerGeneration='other';},false],
    ['other incident',{},f=>{f.provider.safety.incidentId='other';},false],
    ['skipped quarter',{},f=>{f.successor.start=iso(BASE+1740000);f.successor.end=iso(BASE+2640000);},true],
    ['old round key',{},f=>{f.successor.roundKey=f.pause.roundKey;},true],
    ['missing exchange identity',{},f=>{delete f.successor.exchangeContractId;},true],
    ['stale public capture',{},f=>{f.successor.capturedAt=iso(BASE+835000);},true],
    ['expired successor',{},f=>{f.advance(900000);f.successor.capturedAt=iso(BASE+1740000);},false]
  ]){
    let admissions=0;const f=await continuationFixture(()=>{admissions++;return true;},options);
    f.makeReady();change(f);
    const result=await f.flow.refresh();
    assert.equal(admissions,0,name);assert.equal(f.controls.some(body=>body.action==='continue_manual_ratings'),false,name);
    assert.equal(f.controls[0].manualContinuation,options.requireStopped===false||options.mode==='auto'||options.cycleLimit===0?undefined:true,name);
    assert.equal(result.reason==='pending_next_cycle',shouldWait,name);
  }
});

test('Manual can verify a delayed immediate successor without extending its original countdown',async()=>{
  for(const lag of [120000,268000,899999]){
    const f=await continuationFixture(()=>true);
    f.makeReady();f.advance(lag);f.successor.capturedAt=iso(BASE+840000+lag);
    const result=await f.flow.refresh();
    assert.equal(result.state,'running');assert.equal(result.purpose,'ratings_only');
    assert.equal(result.remainingCycles,4);assert.equal(result.deadline,f.started.deadline);
    assert.equal(result.automatic.state,'disarmed');
  }
});

test('Manual requires both the original transport and a fresh successor before rebind',async()=>{
  for(const fault of ['none','worker','incident','anchor','unknown','no origin','other origin','late Stop','late response']){
    const f=await continuationFixture(()=>true);
    assert.equal((await f.flow.refresh()).reason,'pending_next_cycle');
    f.provider.manualPauseAwaitingPair=fault!=='unknown';
    f.provider.safety.observerGeneration=null;
    if(fault==='worker')f.provider.safety.observerInstanceId='other';
    if(fault==='incident')f.provider.safety.incidentId='other';
    if(fault==='anchor')f.provider.analysisSession.anchorStart=f.pause.windowEnd;
    const awaiting=await f.flow.refresh();
    const rejected=['worker','incident','anchor','unknown'].includes(fault);
    assert.equal(awaiting.recoveryPending,!rejected,fault);
    assert.equal(f.flow.check(f.review()),'workflow_not_running',fault);
    if(fault==='late Stop')await f.flow.stop();
    f.advance(268000);
    f.provider.safety.observerGeneration='fresh';
    f.makeReady();f.successor.capturedAt=iso(BASE+1108000);
    delete f.provider.manualPauseAwaitingPair;
    f.pause.observerGeneration='fresh';
    if(fault!=='no origin')f.provider.manualPauseOriginGeneration=fault==='other origin'?'other':'original-pair';
    if(fault==='late response')f.continuationHook(()=>{f.advance(5*900000);f.provider.purpose='ratings_only';});
    const result=await f.flow.refresh();
    assert.equal(result.state==='running',fault==='none',fault);
    assert.equal(result.automatic.state,'disarmed',fault);
    assert.equal(result.deadline,f.started.deadline,fault);
    if(fault==='none'){
      assert.equal(result.purpose,'ratings_only');
      assert.equal(result.ratingsBinding.observerGeneration,'fresh');
      assert.equal(result.remainingCycles,4);
    }else if(fault==='late response'){
      assert.equal(result.remainingCycles,0);assert.equal(result.recoveryPending,false);
    }else assert.equal(f.controls.some(x=>x.action==='continue_manual_ratings'),false,fault);
  }
});

test('Manual clock expires during a disconnect without treating an unconfirmed Stop as complete',async()=>{
  const f=await continuationFixture(()=>true);
  f.provider.manualPauseAwaitingPair=true;f.provider.safety.observerGeneration=null;
  assert.equal((await f.flow.refresh()).recoveryPending,true);
  f.pauseHook(()=>false);
  f.advance(4440000);
  const result=await f.flow.refresh();
  assert.equal(result.remainingCycles,0);assert.equal(result.stopPending,true);
  assert.equal(result.reason,'stop_unconfirmed');assert.equal(result.recoveryPending,false);
  assert.equal(result.deadline,f.started.deadline);
  assert.equal(f.controls.some(x=>x.action==='continue_manual_ratings'),false);
});

test('a fresh reply cannot replace an expired Manual continuation proof',async()=>{
  const f=await continuationFixture(()=>true);
  f.makeReady();
  f.continuationHook(()=>{
    f.advance(5000);
    f.successor.capturedAt=iso(BASE+845000);
    f.provider.purpose='ratings_only';
  });
  const result=await f.flow.refresh();
  assert.equal(result.state,'paused');assert.equal(result.recoveryPending,false);
  assert.equal(result.purpose,undefined);
  assert.deepEqual(f.controls.map(x=>x.action),['start','continue_manual_ratings','stop']);
  f.advance(3600000);assert.equal(f.flow.publicStatus().remainingCycles,0);
});

test('a refused Manual containment is bounded across rapid refreshes and cannot start Jev',async()=>{
  let attempts=0;const f=await continuationFixture(()=>{attempts++;return false;});
  f.makeReady();
  assert.equal((await f.flow.refresh()).reason,'pending_next_cycle');
  f.advance(999);await f.flow.refresh();assert.equal(attempts,1);
  f.advance(1);await f.flow.refresh();assert.equal(attempts,2);
  f.advance(1000);await f.flow.refresh();assert.equal(attempts,3);
  f.advance(1000);await f.flow.refresh();assert.equal(attempts,3);
  assert.deepEqual(f.controls.map(body=>body.action),['start']);
  assert.equal(f.flow.check(f.review()),'workflow_not_running');
});

test('a late or mismatched provider continuation never adopts ratings from another session',async()=>{
  for(const failure of ['expired containment','wrong reply market','wrong reply instrument','wrong reply deadline']){
    const f=await continuationFixture(()=>{if(failure==='expired containment')f.advance(5000);return true;});
    f.makeReady();
    f.continuationHook(()=>{
      f.provider.purpose='ratings_only';f.provider.state='running';
      if(failure==='wrong reply market')f.provider.safety.ratingsOnlyMarket={...f.successor,roundKey:'unadmitted-quarter'};
      if(failure==='wrong reply instrument')f.provider.safety.ratingsOnlyMarket={...f.successor,exchangeContractId:'unadmitted-instrument'};
      if(failure==='wrong reply deadline')f.provider.analysisSession.deadline=iso(Date.parse(f.pause.deadline)+900000);
    });
    const result=await f.flow.refresh();
    assert.equal(result.purpose,undefined,failure);
    if(failure==='expired containment'){
      assert.equal(result.reason,'pending_next_cycle');
      assert.deepEqual(f.controls.map(body=>body.action),['start']);
    }else{
      assert.equal(result.reason,'session_changed');
      assert.deepEqual(f.controls.map(body=>body.action),['start','continue_manual_ratings','stop']);
      assert.equal(f.provider.running,false);
    }
    assert.equal(result.deadline,f.started.deadline,failure);
  }
});

test('one Start waits for paired data, coalesces clicks and preserves a custom 30-second cadence',async()=>{
  const f=fixture();f.provider.running=false;f.provider.state='configured_stopped';f.provider.settings.intervalSeconds=30;
  f.provider.safety={state:'syncing',ready:false,resumeAvailable:false};let reads=0;
  f.readHook(()=>{if(++reads===4)f.provider.safety={state:'paused',ready:false,resumeAvailable:true,incidentId:'synthetic-source-incident'};});
  f.startHook(()=>{assert.equal(f.provider.safety.resumeAvailable,true,'never Start while the pair is incomplete');f.provider.safety={state:'healthy',ready:true,resumeAvailable:true};});
  const [first,duplicate]=await Promise.all([f.start('manual',2),f.start('manual',2)]);
  assert.equal(first.state,'running');assert.equal(duplicate.state,'running');assert.ok(reads>=4);
  assert.equal(f.controls.filter(item=>item.action==='start').length,1);assert.equal(f.controls[0].newSession,true);
  assert.equal(f.controls[0].acknowledgedIncidentId,'synthetic-source-incident');assert.equal(f.provider.settings.intervalSeconds,30);
});

test('Manual and Auto ratings-only starts bind the incident without acknowledging the order or allowing entry',async()=>{
  for(const mode of ['manual','auto'])for(const failure of ['incident_changed','observer_changed','unhealthy_public','foreign_inherited_gap','missing_purpose','read_error','deadline','explicit_stop']){
    const f=fixture(),unlimited=failure==='explicit_stop',limit=unlimited?0:5;
    const options={mode,cycleLimit:limit,limits:{...defaults,roundLimit:limit},requireStopped:true};
    f.provider.safety={state:'paused',ready:false,ratingsOnlyReady:true,incidentId:'old-submit',observerGeneration:'public-pair',reasons:['execution_uncertain']};
    f.provider.running=false;
    f.provider.estimateValidity.forecastCurrent=false;
    f.startHook(()=>{f.provider.purpose='ratings_only';});
    const running=await f.flow.start(options,'ratings_only');
    assert.equal(running.state,'running',mode);assert.equal(running.mode,mode);assert.equal(running.purpose,'ratings_only');
    assert.equal(running.automatic.state,'disarmed');
    assert.deepEqual(f.controls,[{action:'start',newSession:true,purpose:'ratings_only',ratingsIncidentId:'old-submit',observerGeneration:'public-pair'}]);
    assert.equal(f.flow.check({action:'CLOSE'}),'own_submission_unresolved');
    assert.equal(f.flow.reserve(f.review(),iso(BASE+10000)),'own_submission_unresolved');
    if(failure==='incident_changed')f.provider.safety.incidentId='other';
    if(failure==='observer_changed')f.provider.safety.observerGeneration='replacement';
    if(failure==='unhealthy_public')f.provider.safety.ratingsOnlyReady=false;
    if(failure==='foreign_inherited_gap'){
      Object.assign(f.provider,{state:'waiting_for_current_data',lastForecast:null,ratingsRolloverWaiting:true});
      f.provider.safety.ratingsOnlyReady=false;
    }
    if(failure==='missing_purpose')delete f.provider.purpose;
    if(failure==='read_error')f.readHook(()=>{throw Error('read failed');});
    if(failure==='deadline'){
      f.provider.running=false;f.provider.purpose=null;f.provider.analysisSession.phase='completed';
      f.advance(Date.parse(running.deadline)-BASE);
    }
    if(unlimited){f.advance(900000);assert.equal((await f.flow.refresh()).state,'running');await f.flow.stop();}
    await f.flow.refresh();await new Promise(setImmediate);
    assert.equal(f.provider.running,false);assert.equal(f.events.includes('arm'),false);
    if(failure==='deadline')assert.equal(f.flow.status().reason,'countdown_complete');
    assert.equal(f.controls.filter(c=>c.action==='start').length,1);
  }
});

for(const mode of ['manual','auto'])test(mode+' ratings-only carries the original countdown through a verified public rollover',async()=>{
  const f=fixture(),scope={state:'paused',ready:false,ratingsOnlyReady:true,incidentId:'old-submit',observerGeneration:'public-pair'};
  f.provider.safety={...scope};f.provider.running=false;f.startHook(()=>{f.provider.purpose='ratings_only';});
  const started=await f.flow.start({mode,cycleLimit:5,limits:defaults,requireStopped:true},'ratings_only');
  f.advance(840000);
  f.provider.safety={...scope,ratingsOnlyReady:false,ratingsOnlyMarket:{boundary:true}};
  f.provider.state='waiting_for_current_data';f.provider.lastForecast=null;
  const waiting=await f.flow.refresh();
  assert.equal(waiting.state,'paused');assert.equal(waiting.reason,'source_recovery_wait');
  assert.equal(waiting.recoveryPending,true);assert.equal(waiting.deadline,started.deadline);assert.equal(waiting.remainingCycles,4);
  f.advance(1200);f.provider.state='running';f.provider.safety={...scope};
  const resumed=await f.flow.refresh();assert.equal(resumed.state,'running');assert.equal(resumed.recoveryPending,false);
  assert.equal(resumed.deadline,started.deadline);assert.equal(resumed.remainingCycles,4);assert.equal(f.controls.length,1);
  assert.equal(resumed.automatic.state,'disarmed');assert.equal(f.events.includes('arm'),false);
  assert.equal(f.flow.check(f.review()),'own_submission_unresolved');
});

for(const mode of ['manual','auto'])test(mode+' resumes entry on verified later-market proof in the original explicit countdown',async()=>{
  let proofReady=false,admitted=0,discarded=0;
  const proof={roundKey:'next-market',incidentId:'old-submit'},checks=[];
  const f=fixture({prepareRatingsEntry:async(intent,current)=>{
    assert.equal(current(),true);
    checks.push(intent);
    if(!proofReady)return {blocker:'current_market_unverified'};
    return {priorOrderStart:proof,accept:async()=>{assert.equal(current(),true);admitted++;return true;},discard:()=>discarded++};
  }});
  const incident={state:'paused',ready:false,ratingsOnlyReady:true,incidentId:'old-submit',observerGeneration:'public-pair',
    observerInstanceId:'worker-1',ratingsOnlyMarket:{boundary:false}};
  f.provider.safety=incident;f.provider.running=false;f.provider.estimateValidity.forecastCurrent=false;
  f.startHook(()=>{f.provider.purpose='ratings_only';});
  const options={mode,cycleLimit:5,limits:{...defaults,minRating:10},requireStopped:true};
  const started=await f.flow.start(options,'ratings_only');
  assert.equal(started.entryRecoveryPending,true);
  assert.equal((await f.flow.refresh()).entryHoldReason,'current_market_unverified');
  assert.deepEqual(f.flow.publicStatus().entry,{phase:'held',reason:'current_market_unverified'});
  assert.deepEqual(f.flow.publicStatus().rollover,{windowGap:false,marketBoundary:false,providerWait:false});
  assert.equal(f.controls.some(body=>body.action==='promote_ratings_entry'),false);
  assert.equal(f.flow.check(f.review()),'own_submission_unresolved');
  assert.equal(f.events.includes('arm'),false);
  f.advance(840100);proofReady=true;
  f.promoteHook(async body=>{
    assert.deepEqual(body,{action:'promote_ratings_entry',mode,anchorStart:f.provider.analysisSession.anchorStart,
      deadline:started.deadline,limit:5,incidentId:'old-submit',observerGeneration:'public-pair',observerInstanceId:'worker-1',priorOrderStart:proof});
    Object.assign(f.provider,{purpose:null,forecastRefreshPending:true,safety:{...incident,state:'healthy',ready:true,incidentId:null}});
    return structuredClone(f.provider);
  });
  const checking=await f.flow.refresh();
  assert.equal(checking.state,'paused');assert.equal(checking.automatic.state,'disarmed');
  assert.equal(checking.remainingCycles,4);assert.equal(checking.deadline,started.deadline);
  assert.equal(checking.entryHoldReason,'forecast_unavailable_or_changed');
  assert.equal(admitted,1);assert.equal(discarded,0);
  assert.equal(f.flow.check(f.review()),'workflow_not_running');
  f.armHook(async limits=>{assert.equal(limits.minRating,10);return {state:'armed'};});
  f.provider.forecastRefreshPending=false;f.provider.estimateValidity.forecastCurrent=true;
  const ready=await f.flow.refresh();
  assert.equal(ready.state,'running');assert.equal(ready.entryRecoveryPending,undefined);
  assert.equal(ready.deadline,started.deadline);assert.equal(ready.remainingCycles,4);
  assert.equal(f.events.filter(value=>value==='arm').length,mode==='auto'?1:0);
  assert.equal(f.controls.filter(value=>value.action==='start').length,1);
  assert.equal(f.flow.check({action:'BUY',roundKey:'next-market',quantity:1,limits:{recommendedCents:40}}),null);
  assert.equal(checks.length,2);assert.deepEqual(checks[0],checks[1]);
});

test('promotion diagnostics distinguish a continuing hold from a terminal refusal for both modes',async()=>{
  for(const mode of ['manual','auto']){
    let accepted=0,discarded=0;
    const f=fixture({prepareRatingsEntry:async()=>({priorOrderStart:{},accept:()=>{accepted++;return true;},discard:()=>discarded++})});
    f.provider.safety={state:'paused',ready:false,ratingsOnlyReady:true,incidentId:'old-submit',observerGeneration:'public-pair',
      observerInstanceId:'worker-1',ratingsOnlyMarket:{boundary:false}};
    f.provider.running=false;
    f.startHook(()=>{f.provider.purpose='ratings_only';});
    const started=await f.flow.start({mode,cycleLimit:5,limits:defaults,requireStopped:true},'ratings_only');
    f.promoteHook(async()=>({...f.provider,promotionRefusal:'promotion_scope_history'}));
    assert.equal((await f.flow.refresh()).entryDiagnosticReason,'promotion_scope_history');
    assert.deepEqual(f.flow.publicStatus().entry,{phase:'held',reason:'promotion_scope_history'});
    f.advance(2000);
    f.promoteHook(async()=>({...f.provider,promotionRefusal:'PRIVATE_CANARY'}));
    assert.equal((await f.flow.refresh()).entryDiagnosticReason,'prior_order_proof_refused');
    f.advance(2000);
    f.promoteHook(async()=>({...f.provider,purpose:null,running:false,promotionRefusal:'promotion_scope_persistence'}));
    const stopped=await f.flow.refresh();
    assert.equal(stopped.reason,'session_changed');
    assert.equal(stopped.diagnostic.entryRefusal,'promotion_scope_persistence');
    assert.equal(f.flow.publicStatus().diagnostic.entryRefusal,'promotion_scope_persistence');
    assert.equal(stopped.deadline,started.deadline);
    assert.equal(f.events.includes('arm'),false);
    assert.equal(accepted,0);
    assert.equal(discarded,3);
    assert.equal((await f.flow.stop()).diagnostic.entryRefusal,undefined);
  }
});

test('Stop revokes a late ratings promotion and discards only its provisional authority',async()=>{
  let promoted,admitted=0,discarded=0;
  const f=fixture({prepareRatingsEntry:async()=>({
    priorOrderStart:{roundKey:'later'},accept:()=>{admitted++;return true;},discard:()=>discarded++
  })});
  f.provider.safety={state:'paused',ready:false,ratingsOnlyReady:true,incidentId:'old-submit',observerGeneration:'public-pair',
    observerInstanceId:'worker-1',ratingsOnlyMarket:{boundary:false}};
  f.provider.running=false;
  f.startHook(()=>{f.provider.purpose='ratings_only';});
  await f.flow.start({mode:'auto',cycleLimit:5,limits:defaults,requireStopped:true},'ratings_only');
  f.promoteHook(()=>new Promise(resolve=>{promoted=resolve;}));
  const refresh=f.flow.refresh();
  while(!promoted)await new Promise(setImmediate);
  const stopped=await f.flow.stop();
  promoted({...f.provider,running:true,purpose:null,safety:{...f.provider.safety,ready:true,incidentId:null}});
  await refresh;
  assert.equal(stopped.state,'stopped');assert.equal(f.flow.status().entryRecoveryPending,undefined);
  assert.equal(f.events.includes('arm'),false);assert.equal(admitted,0);assert.equal(discarded,1);
});

test('Stop while startup waits for sources cancels the pending Start and arm',async()=>{
  const f=fixture();f.provider.running=false;f.provider.safety={ready:false,resumeAvailable:false};let release;
  f.delayHook(()=>new Promise(resolve=>{release=resolve;}));const starting=f.start('auto',2);
  while(!release)await new Promise(setImmediate);assert.equal(f.flow.status().state,'starting');
  await f.flow.stop();f.provider.safety={ready:true,resumeAvailable:true};release();
  assert.equal((await starting).state,'stopped');assert.equal(f.controls.filter(item=>item.action==='start').length,0);
  assert.equal(f.events.includes('arm'),false);
});

test('Auto waits for its first current forecast before its single arm attempt',async()=>{
  const f=fixture();f.provider.running=false;f.provider.estimateValidity.forecastCurrent=false;let forecastReads=0;
  f.readHook(()=>{if(f.provider.running&&++forecastReads===3)f.provider.estimateValidity.forecastCurrent=true;});
  assert.equal((await f.start('auto',2)).state,'running');assert.equal(forecastReads,3);
  assert.equal(f.controls.filter(item=>item.action==='start').length,1);assert.equal(f.events.filter(item=>item==='arm').length,1);
});

test('startup never starts unconfigured, uncertain or unready sources and fails within its wait budget',async()=>{
  for(const fault of ['unconfigured','unknown_configuration','execution','sources']){
    const f=fixture();f.provider.running=false;
    if(fault==='unconfigured')f.provider.configured=false;
    if(fault==='unknown_configuration')delete f.provider.configured;
    if(fault==='execution')f.provider.safety={ready:false,resumeAvailable:true,reasons:['execution_uncertain']};
    if(fault==='sources')f.provider.safety={ready:false,resumeAvailable:false};
    const status=await f.start('auto',2);
    assert.equal(status.state,'paused',fault);assert.equal(status.reason,fault==='unconfigured'?'jev_not_connected':'startup_data_unavailable',fault);
    assert.equal(f.controls.filter(item=>item.action==='start').length,0,fault);assert.equal(f.events.includes('arm'),false,fault);
    assert.equal(f.controls.filter(item=>item.action==='stop').length,1,fault);
  }
});

test('a missing first forecast times out without restarting or repeatedly arming Auto',async()=>{
  const f=fixture();f.provider.running=false;f.provider.estimateValidity.forecastCurrent=false;
  const status=await f.start('auto',2);
  assert.equal(status.state,'paused');assert.equal(status.reason,'startup_forecast_unavailable');
  assert.equal(f.controls.filter(item=>item.action==='start').length,1);assert.equal(f.controls.filter(item=>item.action==='stop').length,1);
  assert.equal(f.events.includes('arm'),false);
});

function slowFirstForecast(){
  const f=fixture(),p=f.provider;
  Object.assign(p,{running:false,purpose:null,contextStatus:{status:'ready'},estimateValidity:{forecastCurrent:false}});
  Object.assign(p.safety,{state:'healthy',incidentId:null,observerGeneration:'original'});
  const start=()=>f.flow.start({mode:'auto',cycleLimit:2,limits:{...defaults,roundLimit:2},requireStopped:true});
  const fresh=()=>{p.estimateValidity.forecastCurrent=true;p.lastForecast={expiresAt:iso(BASE+1740000)};};
  return {...f,start,fresh};
}

test('first forecast recovery keeps the original Auto deadline through rollover and arms once on fresh proof',async()=>{
  const f=slowFirstForecast(),p=f.provider;
  const wait=await f.start();
  assert.equal(wait.reason,'startup_waiting_for_forecast');assert.equal(wait.state,'paused');
  assert.equal(wait.recoveryPending,true);assert.equal(wait.automatic.state,'disarmed');
  assert.equal(f.flow.firstForecastPending(),true);assert.equal(f.flow.check({action:'BUY'}),'workflow_not_running');
  assert.equal(f.flow.publicStatus().reason,'startup_waiting_for_forecast');
  f.advance(840000);p.analysisSession.elapsedWindows=2;
  Object.assign(p.safety,{ready:false,state:'syncing',boundaryGrace:true});
  assert.equal((await f.flow.refresh()).remainingCycles,1);
  Object.assign(p.safety,{ready:true,state:'healthy',boundaryGrace:false});
  assert.equal((await f.flow.refresh()).recoveryPending,true);
  f.fresh();p.lastForecast.expiresAt=iso(BASE);
  assert.equal((await f.flow.refresh()).recoveryPending,true);assert.equal(f.events.includes('arm'),false);
  f.fresh();assert.equal(f.flow.autoRecoverySource(p),'current');
  assert.equal(f.flow.autoRecoverySource({...p,purpose:'ratings_only'}),'unverified');
  const [run]=await Promise.all([f.flow.refresh(),f.flow.refresh()]);
  assert.equal(run.state,'running');assert.equal(run.recoveryPending,false);assert.equal(run.automatic.state,'armed');
  assert.equal(run.deadline,'2026-11-16T01:30:00.000Z');assert.equal(run.remainingCycles,1);
  assert.equal(f.events.filter(x=>x==='arm').length,1);assert.deepEqual(f.controls.map(c=>c.action),['start']);
});

test('first forecast recovery rejects changed identity, intent, stale reads and unsafe private checks',async()=>{
  for(const fault of ['worker','generation','deadline','phase','purpose','incident','stopped','disabled','private','pending','clock','stale read','stop']){
    const f=slowFirstForecast(),p=f.provider;await f.start();f.fresh();
    if(fault==='worker')p.safety.observerInstanceId='replacement';
    if(fault==='generation')p.safety.observerGeneration='other';
    if(fault==='deadline')p.analysisSession.deadline=iso(BASE+1800000);
    if(fault==='phase')p.analysisSession.phase='waiting';
    if(fault==='purpose')p.purpose='ratings_only';
    if(fault==='incident')p.safety.incidentId='incident';
    if(fault==='stopped')p.running=false;
    if(fault==='disabled')f.auto({state:'disarmed',reason:'manual_intervention'});
    if(fault==='clock')f.advance(-1000);
    if(fault==='stale read')f.readHook(()=>f.advance(3000));
    if(fault==='stop')await f.flow.stop();
    const refused=['private','pending'].includes(fault);
    if(refused)f.armHook(()=>({state:'paused',reason:fault==='private'?'private_state_unverified':'order_pending'}));
    await f.flow.refresh();await new Promise(setImmediate);await f.flow.refresh();
    const end=f.flow.status();assert.equal(end.recoveryPending,false,fault);assert.equal(end.automatic.state,'disarmed',fault);
    assert.equal(end.state,fault==='stop'?'stopped':'paused',fault);
    assert.equal(f.events.filter(x=>x==='arm').length,refused?1:0,fault);
    assert.equal(f.controls.filter(x=>x.action==='start').length,1,fault);
  }
});

test('first forecast recovery cannot arm after Stop, zero or expiry while the private check is pending',async()=>{
  for(const fault of ['stop','zero','expiry']){
    const f=slowFirstForecast();await f.start();f.fresh();let release;
    f.armHook(()=>new Promise(resolve=>{release=()=>resolve({state:'armed'});}));
    const task=f.flow.refresh();await new Promise(setImmediate);assert.equal(typeof release,'function');
    if(fault==='stop')await f.flow.stop();
    else f.advance(fault==='zero'?1740000:3000);
    release();await task;await new Promise(setImmediate);
    const end=f.flow.status();assert.equal(end.automatic.state,'disarmed',fault);
    assert.equal(end.state,fault==='stop'?'stopped':fault==='zero'?'completed':'paused',fault);
    if(fault==='zero')assert.equal(end.remainingCycles,0);
  }
});

test('first forecast recovery requires a bounded original session, live input proof and a stable observer',async()=>{
  for(const fault of ['worker','generation','context','incident','purpose','conflict','unbounded','expired','revoked']){
    const f=slowFirstForecast(),p=f.provider;
    if(fault==='worker')delete p.safety.observerInstanceId;
    if(fault==='generation')delete p.safety.observerGeneration;
    if(fault==='context')delete p.contextStatus;
    if(fault==='incident')p.safety.incidentId='new';
    if(fault==='purpose')p.purpose='other';
    if(fault==='conflict')p.safety.reasons=['execution_uncertain'];
    if(fault==='revoked')f.startHook(()=>f.auto({state:'disarmed',reason:'manual_intervention'}));
    const result=fault==='unbounded'?await f.flow.start({mode:'auto',cycleLimit:0,limits:{...defaults,roundLimit:0},requireStopped:true}):await f.start();
    if(fault==='expired'){assert.equal(result.recoveryPending,true);f.advance(1740000);}
    f.fresh();await f.flow.refresh();await new Promise(setImmediate);
    const end=f.flow.status();
    assert.equal(end.state,fault==='expired'?'completed':'paused',fault);assert.equal(end.recoveryPending,false,fault);
    assert.equal(end.automatic.state,'disarmed',fault);assert.equal(f.events.includes('arm'),false,fault);
    assert.equal(f.controls.filter(x=>x.action==='stop').length,1,fault);
  }
});

test('first forecast recovery rechecks a late read before arming and drops a superseded wait',async()=>{
  const f=slowFirstForecast();let reads=0;
  f.readHook(()=>{if(f.provider.running&&++reads===39){f.advance(500);f.fresh();}});
  const wait=await f.start();assert.equal(wait.recoveryPending,true);assert.equal(f.events.includes('arm'),false);
  let release;f.readHook(()=>new Promise(resolve=>{release=resolve;}));
  const prior=f.flow.refresh();await new Promise(setImmediate);await f.flow.stop();
  f.readHook(null);const next=await f.flow.start({mode:'manual',cycleLimit:2,limits:{...defaults,roundLimit:2},requireStopped:true});
  assert.equal(next.state,'running');release();await prior;
  const end=f.flow.status();assert.equal(end.mode,'manual');assert.equal(end.state,'running');
  assert.equal(end.automatic.state,'disarmed');assert.equal(f.events.includes('arm'),false);
});

test('Stop during the first-forecast wait prevents a late arm',async()=>{
  const f=fixture();f.provider.running=false;f.provider.estimateValidity.forecastCurrent=false;let release;
  f.delayHook(()=>new Promise(resolve=>{release=resolve;}));const starting=f.start('auto',2);
  while(!release)await new Promise(setImmediate);await f.flow.stop();f.provider.estimateValidity.forecastCurrent=true;release();
  assert.equal((await starting).state,'stopped');assert.equal(f.controls.filter(item=>item.action==='start').length,1);
  assert.equal(f.events.includes('arm'),false);
});

test('mode-change startup waiting preserves spent budget and the original countdown',async()=>{
  const f=fixture();await f.start('manual',5);f.flow.reserve(f.review(),'2026-11-16T01:15:00.000Z');
  f.advance(900000);await f.flow.refresh();const before=f.flow.status(),deadline=f.provider.analysisSession.deadline;let release;
  f.provider.safety={ready:false,resumeAvailable:false};f.delayHook(()=>new Promise(resolve=>{release=resolve;}));
  const changing=f.start('auto',5);while(!release)await new Promise(setImmediate);
  assert.equal(f.flow.status().remainingCycles,before.remainingCycles);assert.equal(f.flow.status().spentCents,before.spentCents);
  f.provider.safety={ready:true,resumeAvailable:true,observerInstanceId:'worker-1'};release();assert.equal((await changing).state,'running');
  assert.equal(f.provider.analysisSession.deadline,deadline);assert.equal(f.controls.at(-1).newSession,false);
  assert.equal(f.flow.status().remainingCycles,before.remainingCycles);assert.equal(f.flow.status().spentCents,46);
});
test('manual and auto share countdown while restart restores no activation',async()=>{
  for(const mode of ['manual','auto']){
    const f=fixture();assert.equal(f.flow.status().state,'stopped');assert.equal(f.events.length,0);
    const value=await f.start(mode,1);assert.equal(value.state,'running');assert.equal(value.remainingCycles,1);
    assert.equal(value.mode,mode);assert.equal(f.events.includes('arm'),mode==='auto');assert.equal(f.controls[0].newSession,true);
    f.advance(840000);assert.equal(f.flow.status().stopPending,true);await f.flow.refresh();assert.equal(f.flow.status().state,'completed');assert.equal(f.flow.status().remainingCycles,0);
    assert.equal(f.flow.reserve(f.review(),'2026-11-16T01:30:00Z'),'countdown_complete');
    await Promise.resolve();assert.equal(f.controls.at(-1).action,'stop');
  }
});

test('Manual and Auto preserve the countdown during acquisition recovery and refuse all action writes',async()=>{
  for(const mode of ['manual','auto']){
    const f=fixture();await f.start(mode,2);
    f.provider.safety={state:'syncing',ready:false,observerInstanceId:'worker-1',acquisitionGrace:true,recoveryDeadline:'2026-11-16T01:01:05.000Z'};
    f.provider.state='waiting_for_current_data';const waiting=await f.flow.refresh();
    assert.equal(waiting.state,'paused');assert.equal(waiting.recoveryPending,true);assert.equal(waiting.reason,'source_recovery_wait');assert.equal(waiting.remainingCycles,2);
    assert.equal(f.flow.check({...f.review(),roundKey:'quarter',limits:{recommendedCents:40}}),'workflow_not_running');
    assert.equal(f.flow.reserve(f.review(),'2026-11-16T01:15:00Z'),'workflow_not_running');
    f.provider.safety={state:'healthy',ready:true,observerInstanceId:'worker-1'};f.provider.state='running';
    if(mode==='auto')f.auto({state:'armed'});assert.equal((await f.flow.refresh()).state,'running');
    assert.equal(f.flow.reserve(f.review(),'2026-11-16T01:15:00Z'),null);
    await f.flow.stop();f.provider.running=true;assert.equal((await f.flow.refresh()).state,'stopped');
  }
});
test('unlimited removes the cycle cutoff but retains spend and per-cycle limits',async()=>{
  const f=fixture();const limits={...defaults,maxSpendCents:46,maxContractsPerCycle:1,maxPriceCents:40};
  assert.equal((await f.start('manual',0,limits)).remainingCycles,null);
  assert.equal(f.flow.reserve(f.review(),'2026-11-16T01:15:00Z'),null);
  assert.equal(f.flow.status().spentCents,46);
  assert.equal(f.flow.reserve(f.review(),'2026-11-16T01:15:00Z'),'cycle_action_limit_reached');
  assert.equal(f.flow.reserve(f.review('CLOSE',1,60),'2026-11-16T01:15:00Z'),null);
  assert.equal(f.flow.status().spentCents,46,'exit fees already reserved; proceeds do not replenish spending');
  assert.equal(f.flow.reserve(f.review('CLOSE',1,60),'2026-11-16T01:15:00Z'),'cycle_action_limit_reached');
});

test('known-flat budget completion stops Jev once without pretending the Unlimited countdown reached zero',async()=>{
  for(const mode of ['manual','auto']){
    const f=fixture();await f.start(mode,0,{...defaults,maxSpendCents:46});
    f.flow.reserve(f.review(),'2026-11-16T01:15:00.000Z');f.flow.reserve(f.review('CLOSE',1,60),'2026-11-16T01:15:00.000Z');
    const snapshot={observedAt:'2026-11-16T01:01:00.000Z',binding:{tabId:1,documentId:'doc',collectorCommandId:1,roundKey:'quarter',sourceUrl:'https://robinhood.com/events/synthetic',contractFingerprint:'terms'},
      position:{state:'none'},previousRounds:[],orders:{state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,pendingCloseQuantity:0}};
    const observation={roundKey:'quarter',sourceUrl:snapshot.binding.sourceUrl,window:{end:'2026-11-16T01:15:00.000Z'}};
    const order={kind:'FILLED',result:{id:'close-receipt',status:'FILLED',action:'CLOSE'}};
    await f.flow.observePrivate(snapshot,observation.window.end,order,observation);
    assert.equal(f.flow.status().state,'completed');assert.equal(f.flow.status().reason,'spending_limit_reached');
    assert.equal(f.flow.status().remainingCycles,null);assert.equal(f.flow.status().spentCents,46);
    assert.equal(f.flow.check({action:'BUY'}),'spending_limit_reached');
    await f.flow.observePrivate(snapshot,observation.window.end,order,observation);
    assert.equal(f.controls.filter(item=>item.action==='stop').length,1);
    assert.equal(f.controls.filter(item=>item.action==='wait_next_cycle').length,0);assert.equal(f.provider.running,false);
  }
});

test('residual completion uses the minimum future entry floor and requires current cost evidence',async()=>{
  for(const [cap,cost,expected] of [[47,2,'completed'],[52,2,'completed'],[53,2,'running'],[53,80,'running'],[47,null,'running']]){
    const f=fixture();f.provider.runningCostEstimate=cost===null?null:{status:'assumed',value:cost,roundStart:iso(BASE-60000),asOf:iso(BASE-60000)};
    await f.start('manual',0,{...defaults,maxSpendCents:cap});
    f.flow.reserve(f.review(),'2026-11-16T01:15:00.000Z');f.flow.reserve(f.review('CLOSE',1,60),'2026-11-16T01:15:00.000Z');
    const snapshot={observedAt:iso(BASE),binding:{tabId:1,documentId:'doc',collectorCommandId:1,roundKey:'quarter',sourceUrl:'https://robinhood.com/events/synthetic',contractFingerprint:'terms'},
      position:{state:'none'},previousRounds:[],orders:{state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,pendingCloseQuantity:0}};
    const observation={roundKey:'quarter',sourceUrl:snapshot.binding.sourceUrl,window:{end:'2026-11-16T01:15:00.000Z'}};
    const order={kind:'FILLED',result:{id:'close-receipt',status:'FILLED',action:'CLOSE'}};
    await f.flow.observePrivate(snapshot,observation.window.end,order,observation);
    assert.equal(f.flow.status().state,expected,`${cap}/${cost}`);assert.equal(f.flow.status().remainingCycles,null);
    assert.equal(f.flow.status().spentCents,46);assert.equal(f.controls.filter(item=>item.action==='stop').length,expected==='completed'?1:0);
  }
});
test('mode switching preserves cycle quota and countdown anchor',async()=>{
  const f=fixture();await f.start();assert.equal(f.flow.reserve(f.review(),'2026-11-16T01:15:00Z'),null);
  await f.start('auto');assert.equal(f.controls.at(-1).newSession,false);
  assert.equal(f.flow.reserve(f.review(),'2026-11-16T01:15:00Z'),'cycle_action_limit_reached');
  assert.equal(f.flow.status().spentCents,46);
});

test('budget completion requires current flat proof and never interrupts a commit or unresolved order',async()=>{
  for(const cap of [46,47])for(const fault of ['held','pending','partial','unknown','stale','previous','commit']){
    const f=fixture();f.provider.runningCostEstimate={status:'assumed',value:2,roundStart:iso(BASE-60000),asOf:iso(BASE-60000)};
    await f.start('manual',0,{...defaults,maxSpendCents:cap});
    f.flow.reserve(f.review(),'2026-11-16T01:15:00.000Z');f.flow.reserve(f.review('CLOSE',1,60),'2026-11-16T01:15:00.000Z');
    const snapshot={observedAt:'2026-11-16T01:01:00.000Z',binding:{tabId:1,documentId:'doc',collectorCommandId:1,roundKey:'quarter',sourceUrl:'https://robinhood.com/events/synthetic',contractFingerprint:'terms'},
      position:{state:'none'},previousRounds:[],orders:{state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,pendingCloseQuantity:0}};
    const observation={roundKey:'quarter',sourceUrl:snapshot.binding.sourceUrl,window:{end:'2026-11-16T01:15:00.000Z'}};
    const order={kind:'FILLED',result:{id:'close-receipt',status:'FILLED',action:'CLOSE'}};
    if(fault==='held')snapshot.position={state:'held',side:'YES',quantity:1};
    if(fault==='pending')snapshot.orders.pendingCloseQuantity=1;
    if(fault==='partial')order.kind='PARTIALLY_FILLED';
    if(fault==='unknown')order.kind='UNKNOWN';
    if(fault==='stale')snapshot.observedAt='2026-11-16T01:00:54.000Z';
    if(fault==='previous')snapshot.previousRounds=[{state:'UNKNOWN'}];
    await f.flow.observePrivate(snapshot,observation.window.end,order,observation,{allowBudgetComplete:fault!=='commit'});
    assert.equal(f.flow.status().state,'running',fault);assert.equal(f.controls.filter(item=>item.action==='stop').length,0,fault);
  }
});
test('stop during a pending start never late arms or reports running',async()=>{
  const f=fixture();let release;const gate=new Promise(resolve=>release=resolve);f.startHook(()=>gate);
  const starting=f.start('auto');while(!f.controls.some(body=>body.action==='start'))await new Promise(setImmediate);
  await f.flow.stop();release();const result=await starting;assert.equal(result.state,'stopped');
  assert.equal(f.events.includes('arm'),false);assert.equal(f.controls.at(-1).action,'stop');
});
test('duplicate starts coalesce and invalid readiness pauses instead of silently arming',async()=>{
  const f=fixture();await Promise.all([f.start('auto'),f.start('auto')]);assert.equal(f.events.filter(event=>event==='arm').length,1);
  const g=fixture();g.provider.safety.ready=false;const state=await g.start('auto');assert.equal(state.state,'paused');
  assert.equal(g.events.includes('arm'),false);assert.equal(g.controls.at(-1).action,'stop');
});
test('failed status or changed session revokes automation rather than trusting a cached countdown',async()=>{
  const f=fixture();await f.start('auto');f.provider.analysisSession.anchorStart=iso(BASE);
  assert.equal((await f.flow.refresh()).state,'paused');assert.equal(f.flow.status().automatic.state,'disarmed');
  const g=fixture();await g.start();g.readHook(()=>{throw Error('private details must not escape');});
  assert.equal((await g.flow.refresh()).reason,'workflow_status_unavailable');
});
for(const mode of ['manual','auto'])test(`${mode} waits for the next cycle after a confirmed flat close, not a pending or filled Buy`,async()=>{
  const f=fixture();await f.start(mode);
  const snapshot={observedAt:iso(BASE),binding:{roundKey:'quarter',tabId:1,documentId:'doc',contractFingerprint:'terms',collectorCommandId:1,sourceUrl:'https://robinhood.com/events/synthetic'},position:{state:'none'},orders:{state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,pendingCloseQuantity:0}};
  const observation={roundKey:'quarter',sourceUrl:snapshot.binding.sourceUrl,window:{end:'2026-11-16T01:15:00Z'}};
  const observe=(value,order)=>f.flow.observePrivate(value,observation.window.end,order,observation);
  const waitCount=()=>f.controls.filter(body=>body.action==='wait_next_cycle').length;
  assert.equal(f.flow.reserve(f.review(),observation.window.end),null);
  const originalSpend=f.flow.status().spentCents;
  await observe({...snapshot,orders:{...snapshot.orders,pendingEntryQuantity:1}},{kind:'PENDING'});
  assert.equal(waitCount(),0);
  assert.equal(f.flow.status().spentCents,originalSpend);
  const buy={kind:'FILLED',result:{status:'FILLED',action:'BUY',id:'buy-receipt'}};
  await observe({...snapshot,position:{state:'held',side:'YES',quantity:1}},buy);
  assert.equal(waitCount(),0);
  assert.equal(f.flow.status().state,'running');
  assert.equal(f.flow.reserve(f.review(),observation.window.end),'cycle_action_limit_reached');
  assert.equal(f.flow.reserve(f.review('CLOSE'),observation.window.end),null);
  const close={kind:'FILLED',result:{status:'FILLED',action:'CLOSE',id:'close-receipt'}};
  await observe(snapshot,close);await observe(snapshot,close);
  assert.equal(waitCount(),1);
  assert.equal(f.flow.status().reason,'pending_next_cycle');
  await f.flow.stop();await observe(snapshot,close);
  assert.equal(waitCount(),1);
  assert.equal(f.flow.status().state,'stopped');
});
test('Buy more stays within the same held entry episode and shares its cost and contract caps',async()=>{
  const f=fixture();await f.start('manual',5,{...defaults,maxContractsPerCycle:2,maxSpendCents:90});
  assert.equal(f.flow.reserve(f.review(),'2026-11-16T01:15:00Z'),null);
  assert.equal(f.flow.reserve(f.review('BUY_MORE'),'2026-11-16T01:15:00Z'),null);
  assert.equal(f.flow.status().spentCents,90,'one running-cost reservation for the cycle');
  assert.equal(f.flow.reserve(f.review('BUY_MORE'),'2026-11-16T01:15:00Z'),'entry_limit_reached');
  assert.equal(f.flow.reserve(f.review('CLOSE',2,55),'2026-11-16T01:15:00Z'),null);
  assert.equal(f.flow.status().spentCents,90);assert.equal(f.flow.reserve(f.review(),'2026-11-16T01:15:00Z'),'cycle_action_limit_reached');
});
test('an independently confirmed holding consumes the cycle contract allowance before buy more',async()=>{
  const f=fixture();await f.start();
  await f.flow.observePrivate({binding:{roundKey:'quarter'},position:{state:'held',quantity:1},orders:{state:'known'}},'2026-11-16T01:15:00Z');
  assert.equal(f.flow.reserve(f.review('BUY_MORE'),'2026-11-16T01:15:00Z'),'entry_limit_reached');
  assert.equal(f.flow.reserve(f.review('CLOSE',1,55),'2026-11-16T01:15:00Z'),null);
  assert.equal(f.flow.status().spentCents,2,'external holding has no fee reserve in this run');
});
test('clock reversal blocks both modes rather than extending the authorization window',async()=>{
  for(const mode of ['manual','auto']){const f=fixture();await f.start(mode);f.advance(-1000);
    await f.flow.refresh();assert.equal(f.flow.status().state,'paused');assert.equal(f.flow.status().reason,'clock_changed');}
});
test('a late failed wait request cannot stop a newer explicit run',async()=>{
  const f=fixture();await f.start();f.flow.reserve(f.review(),'2026-11-16T01:15:00Z');f.flow.reserve(f.review('CLOSE'),'2026-11-16T01:15:00Z');
  let reject;f.waitHook(()=>new Promise((resolve,no)=>{reject=no;}));
  const snapshot={observedAt:iso(BASE),binding:{roundKey:'quarter',tabId:1,documentId:'doc',contractFingerprint:'terms',collectorCommandId:1,sourceUrl:'https://robinhood.com/events/synthetic'},position:{state:'none'},orders:{state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,pendingCloseQuantity:0}};
  const order={kind:'FILLED',result:{status:'FILLED',action:'CLOSE',id:'close-receipt'}};
  const observation={roundKey:'quarter',sourceUrl:snapshot.binding.sourceUrl,window:{end:'2026-11-16T01:15:00Z'}};
  const waiting=f.flow.observePrivate(snapshot,observation.window.end,order,observation);
  await f.flow.stop();await f.start();assert.equal(f.flow.status().state,'running');
  reject(Error('late transport failure'));await waiting;assert.equal(f.flow.status().state,'running');
  assert.notEqual(f.flow.status().reason,'cycle_wait_unconfirmed');
});

// #17: a reservation that verifiably did not trade returns its slot and unspent money.
test('a close or entry that was never submitted or ended unfilled releases its cycle slot and refund',async()=>{
  const f=fixture();await f.start('manual',5);const end='2026-11-16T01:15:00.000Z';
  const entry={...f.review(),id:'entry-review'};assert.equal(f.flow.reserve(entry,end),null);
  const spent=f.flow.status().spentCents;assert.ok(spent>0);
  assert.equal(f.flow.releaseReview('entry-review'),true);assert.equal(f.flow.releaseReview('entry-review'),false,'idempotent');
  assert.equal(f.flow.status().spentCents,spent-(spent-defaults.runningCostCentsPerOrder));
  assert.equal(f.flow.cycleStatus('quarter').entryAttempted,false);
  assert.equal(f.flow.reserve({...f.review(),id:'entry-2'},end),null);
  const close={...f.review('CLOSE'),id:'close-review'};assert.equal(f.flow.reserve(close,end),null);
  assert.equal(f.flow.check({action:'CLOSE',roundKey:'quarter',quantity:1}),'cycle_action_limit_reached');
  const snapshot={orders:{state:'unknown'}};
  await f.flow.observePrivate(snapshot,end,{kind:'PENDING',review:{id:'close-review'},result:{id:'close-order',status:'PENDING'}});
  await f.flow.observePrivate(snapshot,end,{kind:'CANCELED',review:{id:'cancel-review',action:'CANCEL'},result:{id:'close-order',status:'CANCELED',filledQuantity:0}});
  assert.equal(f.flow.check({action:'CLOSE',roundKey:'quarter',quantity:1}),null,'the exit can be retried');
  assert.equal(f.flow.cycleStatus('quarter').entryAttempted,true,'the filled entry keeps its slot');
});
test('an unknown or filled outcome keeps the slot charged and retries stay bounded per quarter',async()=>{
  const f=fixture();await f.start('manual',5);const end='2026-11-16T01:15:00.000Z',snapshot={orders:{state:'unknown'}};
  assert.equal(f.flow.reserve({...f.review('CLOSE'),id:'c1'},end),null);
  await f.flow.observePrivate(snapshot,end,{kind:'CANCELED',review:{id:'c1'},result:{id:'o1',status:'CANCELED'}});
  assert.equal(f.flow.check({action:'CLOSE',roundKey:'quarter',quantity:1}),null,'a close with unknown fill may be retried; quantity comes from the position');
  const spent=f.flow.status().spentCents;
  assert.equal(f.flow.reserve({...f.review('CLOSE'),id:'c2'},end),null);
  await f.flow.observePrivate(snapshot,end,{kind:'FILLED',review:{id:'c2'},result:{id:'o2',status:'FILLED',filledQuantity:1}});
  assert.equal(f.flow.check({action:'CLOSE',roundKey:'quarter',quantity:1}),'cycle_action_limit_reached');
  assert.ok(f.flow.status().spentCents>=spent);
  const g=fixture();await g.start('manual',5);
  for(const id of ['a','b','c']){
    assert.equal(g.flow.reserve({...g.review(),id},end),null);
    const receipt={id:`order-${id}`,status:'CANCELED',filledQuantity:0};
    await g.flow.observePrivate(snapshot,end,{kind:'CANCELED',review:{id},result:receipt});
  }
  assert.equal(g.flow.check({action:'BUY',roundKey:'quarter',quantity:1}),'cycle_attempt_limit_reached');
});

for(const mode of ['manual','auto'])for(const side of ['YES','NO']){
  test(`no-submit ${mode} ${side} releases four reservations for either side`,async()=>{
    const f=fixture();
    await f.start(mode,5);
    const end='2026-11-16T01:15:00.000Z',opposite=side==='YES'?'NO':'YES';
    const proposal={action:'BUY',roundKey:'quarter',quantity:1,side:opposite};
    for(let n=0;n<4;n++){
      const id=`no-click-${n}`;
      assert.equal(f.flow.reserve({...f.review(),id,side},end),null);
      assert.equal(f.flow.check(proposal),'cycle_action_limit_reached','the open reservation blocks concurrent entry');
      assert.equal(f.flow.releaseReview(id),true);
      assert.equal(f.flow.releaseReview(id),false);
      assert.equal(f.flow.check(proposal),null,'either side can use a fresh opportunity');
      assert.equal(f.flow.status().spentCents,defaults.runningCostCentsPerOrder);
    }
    assert.equal(f.flow.reserve({...f.review(),id:'filled',side:opposite},end),null);
    const snapshot={orders:{state:'unknown'}},review={id:'filled'};
    await f.flow.observePrivate(snapshot,end,{kind:'PENDING',review,result:{id:'order',status:'PENDING'}});
    assert.equal(f.flow.check(proposal),'cycle_action_limit_reached');
    await f.flow.observePrivate(snapshot,end,{kind:'FILLED',review,result:{id:'order',status:'FILLED',filledQuantity:1}});
    assert.equal(f.flow.check({...proposal,side}),'cycle_action_limit_reached');
    assert.equal(f.flow.check({...proposal,roundKey:'successor'}),null);
    await f.flow.stop();
    assert.equal(f.flow.check({...proposal,roundKey:'successor'}),'workflow_not_running');
  });
}

test('the panel Start button cannot switch or restart an active run',async()=>{
  const f=fixture();await f.start('manual',5);const spent=f.flow.status().spentCents;
  const value=await f.flow.start({mode:'auto',cycleLimit:5,limits:{...defaults,roundLimit:5},requireStopped:true});
  assert.equal(value.reason,'run_already_active');assert.equal(f.flow.status().mode,'manual');assert.equal(f.flow.status().state,'running');
  assert.equal(f.flow.status().spentCents,spent);assert.equal(f.events.includes('arm'),false);
});

test('a failed status read pauses locally and the same verified Manual run resumes with its original budget and deadline',async()=>{
  const f=fixture();await f.start('manual',5);f.flow.reserve(f.review(),'2026-11-16T01:15:00Z');
  const before=f.flow.status(),starts=f.controls.length;
  f.readHook(()=>{throw Error('PRIVATE_CANARY');});const paused=await f.flow.refresh();
  assert.equal(paused.state,'paused');assert.equal(paused.reason,'workflow_status_unavailable');assert.equal(paused.recoveryPending,true);
  assert.equal(f.controls.length,starts,'read failures issue no provider Stop or Start');
  assert.equal(f.flow.check({...f.review(),roundKey:'quarter'}),'workflow_not_running');
  f.advance(900000);f.readHook(null);const resumed=await f.flow.refresh();
  assert.equal(resumed.state,'running');assert.equal(resumed.mode,'manual');assert.equal(resumed.remainingCycles,4);
  assert.equal(resumed.deadline,before.deadline);assert.deepEqual(resumed.limits,before.limits);assert.equal(resumed.spentCents,before.spentCents);
  assert.equal(f.flow.cycleStatus('quarter').entryAttempted,true);assert.equal(f.controls.length,starts);
  assert.equal(JSON.stringify(f.flow.publicStatus()).includes('PRIVATE'),false);
});

test('read recovery rejects changed or missing observer provenance, changed deadline and hard incidents',async()=>{
  for(const fault of ['worker','missing','deadline','incident','stopped']){
    const f=fixture();await f.start();f.readHook(()=>{throw Error('read failed');});await f.flow.refresh();f.readHook(null);
    if(fault==='worker')f.provider.safety.observerInstanceId='replacement';
    if(fault==='missing')delete f.provider.safety.observerInstanceId;
    if(fault==='deadline')f.provider.analysisSession.deadline=iso(BASE+10*900000);
    if(fault==='incident')Object.assign(f.provider.safety,{incidentId:'hard',dataRecoveryEligible:false});
    if(fault==='stopped')f.provider.running=false;
    const result=await f.flow.refresh();await f.flow.refresh();
    assert.equal(result.recoveryPending,false,fault);assert.equal(f.flow.status().state,'paused',fault);
    assert.equal(f.controls.filter(v=>v.action==='start').length,1,fault);
    assert.equal(f.flow.status().automatic.state,'disarmed',fault);
  }
});

test('Auto read recovery preserves its original arm and waits for Auto private/order validation',async()=>{
  const f=fixture();await f.start('auto');const before=f.flow.status();f.readHook(()=>{throw Error('read failed');});
  assert.equal((await f.flow.refresh()).recoveryPending,true);assert.equal(f.flow.status().automatic.recoveryPending,true);
  f.readHook(null);assert.equal((await f.flow.refresh()).state,'paused','public status alone cannot complete Auto recovery');
  f.auto({state:'armed',recoveryPending:false});const resumed=await f.flow.refresh();
  assert.equal(resumed.state,'running');assert.equal(resumed.mode,'auto');assert.equal(resumed.deadline,before.deadline);
  assert.deepEqual(resumed.limits,before.limits);assert.equal(f.events.filter(v=>v==='arm').length,1);
  assert.equal(f.controls.filter(v=>v.action==='start').length,1);
});

test('terminal Auto pauses retain a bounded public reason as the original countdown reaches zero without restarting',async()=>{
  for(const reason of ['jev_or_safety_paused','current_market_unverified','observation_session_changed','observer_tab_changed',
    'observer_disconnected','settings_or_session_changed','PRIVATE_CANARY']){
    const f=fixture();const started=await f.start('auto',3);
    f.advance(840000);f.auto({state:'paused',reason,recoveryPending:false});
    const paused=await f.flow.refresh();
    assert.equal(paused.state,'paused');assert.equal(paused.remainingCycles,2);assert.equal(paused.automatic.state,'disarmed');
    const controls=f.controls.length;
    f.advance(900000);assert.equal(f.flow.status().remainingCycles,1);
    f.advance(900000);await f.flow.refresh();
    const final=f.flow.publicStatus();
    assert.equal(final.remainingCycles,0);assert.equal(final.deadline,started.deadline);
    assert.equal(final.reason,reason==='PRIVATE_CANARY'?'blocked':reason);
    assert.equal(final.state,'paused');assert.equal(final.recoveryPending,false);assert.equal(final.stopPending,false);
    assert.equal(f.controls.length,controls);assert.equal(f.events.filter(v=>v==='arm').length,1);
  }
});

test('a submitting or uncertain Auto run never gains recovery authority from a failed read',async()=>{
  for(const auto of [{state:'submitting'},{state:'paused',reason:'execution_uncertain',recoveryPending:false}]){
    const f=fixture();await f.start('auto');f.auto(auto);f.readHook(()=>{throw Error('read failed');});
    const result=await f.flow.refresh();assert.equal(result.recoveryPending,false);assert.equal(result.automatic.state,'disarmed');
    f.readHook(null);assert.equal((await f.flow.refresh()).state,'paused');assert.equal(f.events.filter(v=>v==='arm').length,1);
  }
});

test('Stop confirmation requires OFF without inflight or resume intent and retries at most once',async()=>{
  for(const flag of ['running','requestInFlight','analysisResumePending','forecastRefreshPending']){
    const f=fixture();await f.start();f.stopHook(()=>({...f.provider,running:false,[flag]:true}));
    assert.equal((await f.flow.stop()).reason,'stop_unconfirmed',flag);
    assert.equal((await f.flow.refresh()).stopPending,true,flag);
    for(let n=0;n<3;n++)await f.flow.refresh();
    assert.equal(f.controls.filter(v=>v.action==='stop').length,2,flag);
    assert.equal(f.flow.status().automatic.state,'disarmed');
    assert.equal((await f.start()).reason,'stop_unconfirmed','Start cannot overwrite uncertain Stop');
    Object.assign(f.provider,{running:false,requestInFlight:false,analysisResumePending:false,forecastRefreshPending:false});
    const done=await f.flow.refresh();assert.equal(done.state,'stopped');assert.equal(done.stopPending,false);assert.equal(done.recoveryPending,false);
    f.provider.running=true;assert.equal((await f.flow.refresh()).state,'stopped','late backend health cannot resume a user Stop');
  }
});

test('a lost Stop acknowledgment can reconcile OFF by read without another write or reset',async()=>{
  const f=fixture();await f.start();const original=f.flow.status();
  f.stopHook(()=>{Object.assign(f.provider,{running:false,analysisResumePending:false});throw Error('lost acknowledgment');});
  assert.equal((await f.flow.stop()).reason,'stop_unconfirmed');
  const result=await f.flow.refresh();assert.equal(result.state,'stopped');assert.equal(result.deadline,original.deadline);
  assert.equal(f.controls.filter(v=>v.action==='stop').length,1);assert.equal(result.recoveryPending,false);
});

test('explicit Stop and countdown expiry win against late read recovery and never reset the timer',async()=>{
  for(const end of ['stop','zero']){
    const f=fixture();await f.start('manual',1);let release;f.readHook(()=>new Promise(resolve=>release=resolve));
    const read=f.flow.refresh();while(!release)await new Promise(setImmediate);
    if(end==='stop')await f.flow.stop();else{f.advance(840000);f.flow.status();}
    release();await read;f.readHook(null);await f.flow.refresh();const result=f.flow.status();
    assert.equal(result.state,end==='stop'?'stopped':'completed');assert.equal(result.recoveryPending,false);assert.equal(result.stopPending,false);
    assert.equal(f.controls.filter(v=>v.action==='start').length,1);if(end==='zero')assert.equal(result.remainingCycles,0);
  }
});

test('pending Stop remains closed across deadline and public health contains no limits or financial counters',async()=>{
  const f=fixture();await f.start('manual',1);f.stopHook(()=>{throw Error('PRIVATE_CANARY');});
  await f.flow.stop();f.advance(840000);assert.equal(f.flow.status().remainingCycles,0);
  await f.flow.refresh();const health=f.flow.publicStatus();
  assert.deepEqual(Object.keys(health).sort(),['cycleLimit','deadline','diagnostic','mode','reason','recoveryPending','remainingCycles','state','stopPending']);
  assert.equal(health.state,'paused');assert.equal(health.reason,'stop_unconfirmed');assert.equal(health.recoveryPending,false);
  assert.equal(health.stopPending,true);assert.equal(JSON.stringify(health).includes('PRIVATE'),false);
  for(let n=0;n<10;n++){f.flow.status();await f.flow.refresh();}
  assert.equal(f.controls.filter(v=>v.action==='stop').length,2,'zero never replenishes the pending Stop retry budget');
});

test('Unlimited read recovery preserves both modes without resetting budgets or arming again',async()=>{
  for(const mode of ['manual','auto']){
    const f=fixture();await f.start(mode,0);f.flow.reserve(f.review(),'2026-11-16T01:15:00Z');const before=f.flow.status();
    f.readHook(()=>{throw Error('read failure');});await f.flow.refresh();f.advance(2*900000);f.readHook(null);
    if(mode==='auto')f.auto({state:'armed',recoveryPending:false});const result=await f.flow.refresh();
    assert.equal(result.state,'running');assert.equal(result.mode,mode);assert.equal(result.deadline,null);assert.equal(result.remainingCycles,null);
    assert.equal(result.spentCents,before.spentCents);assert.deepEqual(result.limits,before.limits);
    assert.equal(f.controls.filter(v=>v.action==='start').length,1);assert.equal(f.controls.filter(v=>v.action==='stop').length,0);
    assert.equal(f.events.filter(v=>v==='arm').length,mode==='auto'?1:0);
  }
});

test('Unlimited rejects a non-null provider deadline instead of silently discarding it',async()=>{
  const f=fixture();await f.start('manual',0);assert.equal(f.flow.status().deadline,null);
  f.provider.analysisSession.deadline=iso(BASE+900000);await f.flow.refresh();await f.flow.refresh();
  assert.equal(f.flow.status().state,'paused');assert.equal(f.flow.status().reason,'countdown_unverified');
  assert.equal(f.flow.status().recoveryPending,false);assert.equal(f.flow.check({action:'BUY'}),'workflow_not_running');
});

test('a fulfilled but unattested preparation pause cannot confirm Stop or permit another Start',async()=>{
  for(const reply of [undefined,false,{status:{kind:'UNKNOWN'}},{status:{kind:'OFF'}}]){
    const f=fixture();await f.start();f.pauseHook(()=>reply);
    const stopped=await f.flow.stop();assert.equal(stopped.stopPending,true);assert.equal(stopped.reason,'stop_unconfirmed');
    const starts=f.controls.filter(v=>v.action==='start').length;await f.start();
    assert.equal(f.controls.filter(v=>v.action==='start').length,starts);assert.equal(f.provider.running,false);
    f.pauseHook(()=>true);assert.equal((await f.flow.stop()).state,'stopped');
  }
});


test('VR2 startup preserves only a safe arm blocker across internal Stop and clears it for fresh intent',async()=>{
  for(const code of ['private_state_unverified','execution_uncertain','forecast_unavailable_or_changed','automatic_context_unavailable','limits_required',
    'declared_pool_required','own_ledger_unavailable','own_fees_unknown','own_contract_conflict','own_opposite_positions','declared_cap_exceeded','run_cap_exceeded','PRIVATE_CANARY']){
    const f=fixture();f.armHook(()=>({state:'paused',reason:code,private:'PRIVATE_CANARY'}));const blocked=await f.start('auto',2);
    assert.equal(blocked.reason,'automatic_not_ready');assert.equal(blocked.startBlocker,code==='PRIVATE_CANARY'?'unknown_startup_blocker':code);
    assert.equal(blocked.automatic.reason,'automatic_not_ready');assert.equal(blocked.recoveryPending,false);
    const receipt=f.flow.publicStatus();assert.deepEqual(Object.keys(receipt).sort(),['cycleLimit','deadline','diagnostic','mode','reason','recoveryPending','remainingCycles','state','stopPending']);
    assert.doesNotMatch(JSON.stringify(receipt),/PRIVATE|startBlocker/);assert.doesNotMatch(JSON.stringify(blocked),/PRIVATE/);
    f.armHook(null);assert.equal((await f.start('auto',2)).startBlocker,null);assert.equal(f.flow.status().state,'running');
    await f.flow.stop();assert.equal(f.flow.status().startBlocker,null);
  }
});

const settlePauseProbe=()=>new Promise(setImmediate);
async function exhaustedNativePause(mode='manual',cycleLimit=3){
  const f=fixture();f.provider.settings.intervalSeconds=30;f.pauseHook(()=>false);
  assert.equal((await f.start(mode,cycleLimit)).stopPending,true);
  await f.flow.refresh();assert.equal(f.controls.filter(v=>v.action==='stop').length,2);
  assert.equal(f.flow.status().deadline,null);return f;
}

test('a deliberate pending Stop recheck after passive expiry keeps the original cause and never buys more passive probes',async()=>{
  const f=await exhaustedNativePause();let probes=0;
  f.pauseHook(()=>{probes++;return false;});
  for(let i=0;i<3;i++){await f.flow.refresh();await settlePauseProbe();f.advance(1000);}
  assert.equal(probes,3);f.advance(30000);
  const original=f.flow.status(),retry=f.flow.pendingStopForStart();
  assert.equal(await retry(()=>true,()=>true),false);
  assert.equal(await retry(()=>true,()=>true),false,'the same user attempt cannot replay its native sample');
  for(let i=0;i<4;i++){await f.flow.refresh();await settlePauseProbe();f.advance(1000);}
  assert.equal(probes,4);assert.deepEqual(f.flow.status().diagnostic,original.diagnostic);
  f.pauseHook(()=>true);
  assert.equal(await f.flow.pendingStopForStart()(()=>true,()=>true),true);
  assert.equal(f.flow.status().reason,'workflow_start_failed');assert.equal(f.flow.status().stopPending,false);
  assert.equal(f.controls.filter(v=>v.action==='stop').length,2);assert.equal(f.controls.filter(v=>v.action==='start').length,0);
});

test('native pause reconciliation repairs failed startup without restarting either mode',async()=>{
  for(const mode of ['manual','auto']){
    const f=await exhaustedNativePause(mode),before=f.flow.status();let acknowledgements=0;
    f.pauseHook(()=>{acknowledgements++;return true;});
    await f.flow.refresh();await settlePauseProbe();const repaired=f.flow.status();
    assert.equal(repaired.stopPending,false,mode);assert.equal(repaired.state,'paused');assert.equal(repaired.reason,'workflow_start_failed');
    assert.equal(acknowledgements,1);assert.equal(repaired.mode,mode);assert.equal(repaired.remainingCycles,3);assert.equal(repaired.deadline,null);
    assert.equal(repaired.spentCents,before.spentCents);assert.deepEqual(repaired.limits,before.limits);assert.equal(f.provider.settings.intervalSeconds,30);
    assert.equal(f.controls.filter(v=>v.action==='stop').length,2);assert.equal(f.controls.filter(v=>v.action==='start').length,0);assert.equal(f.events.includes('arm'),false);
    const fresh=await f.start(mode,3);assert.equal(fresh.state,'running');assert.equal(fresh.mode,mode);assert.equal(fresh.cycleLimit,3);
    assert.equal(f.controls.filter(v=>v.action==='start').length,1);assert.equal(f.events.filter(v=>v==='arm').length,mode==='auto'?1:0);
  }
});

test('native acknowledgement retries are rate limited, capped and start after the outage',async()=>{
  const f=await exhaustedNativePause();let probes=0;f.pauseHook(()=>{probes++;return false;});
  f.provider.running=true;f.advance(45000);await f.flow.refresh();assert.equal(probes,0);
  f.provider.running=false;await f.flow.refresh();await settlePauseProbe();assert.equal(probes,1);
  for(let n=0;n<5;n++)await f.flow.refresh();assert.equal(probes,1);
  f.advance(999);await f.flow.refresh();assert.equal(probes,1);
  f.advance(1);await f.flow.refresh();await settlePauseProbe();assert.equal(probes,2);
  f.advance(1000);await f.flow.refresh();await settlePauseProbe();assert.equal(probes,3);
  f.pauseHook(()=>{probes++;return true;});f.advance(1000);await f.flow.refresh();await settlePauseProbe();
  assert.equal(probes,3);assert.equal(f.flow.status().stopPending,true);assert.equal(f.controls.filter(v=>v.action==='stop').length,2);
  assert.equal(f.controls.filter(v=>v.action==='start').length,0);
});

test('the native reconciliation incident expires at thirty seconds',async()=>{
  for(const elapsed of [29999,30000]){
    const f=await exhaustedNativePause();let probes=0;
    f.pauseHook(()=>{probes++;return probes===2;});await f.flow.refresh();await settlePauseProbe();f.advance(elapsed);
    await f.flow.refresh();await settlePauseProbe();const value=f.flow.status();
    assert.equal(probes,elapsed===29999?2:1);assert.equal(value.stopPending,elapsed===30000);
    assert.equal(f.controls.filter(v=>v.action==='stop').length,2);
  }
});

test('native reconciliation requires typed four-OFF proof before requesting any acknowledgement',async()=>{
  for(const field of ['running','requestInFlight','analysisResumePending','forecastRefreshPending']){
    for(const value of [true,undefined,0,'false']){
      const f=await exhaustedNativePause();let probes=0;f.pauseHook(()=>{probes++;return true;});f.provider[field]=value;
      await f.flow.refresh();await settlePauseProbe();assert.equal(probes,0,field+' '+String(value));assert.equal(f.flow.status().stopPending,true);
      f.advance(45000);f.provider[field]=false;await f.flow.refresh();await settlePauseProbe();
      assert.equal(probes,1);assert.equal(f.flow.status().stopPending,false,'invalid proof must not consume the later incident window');
    }
  }
});

test('native reconciliation rejects stale pre-read and permanently closes a reversed-clock intent',async()=>{
  for(const fault of ['stale','reversed']){
    const f=await exhaustedNativePause();let probes=0;f.pauseHook(()=>{probes++;return true;});
    f.readHook(()=>f.advance(fault==='stale'?3000:-1));await f.flow.refresh();await settlePauseProbe();
    assert.equal(probes,0);assert.equal(f.flow.status().stopPending,true);f.readHook(null);
    f.advance(fault==='reversed'?1:1000);await f.flow.refresh();await settlePauseProbe();
    assert.equal(probes,fault==='stale'?1:0);assert.equal(f.flow.status().stopPending,fault==='reversed');
  }
});

test('positive native acknowledgement needs a fresh four-OFF recheck and is not latched early',async()=>{
  for(const fault of ['running','requestInFlight','analysisResumePending','forecastRefreshPending','malformed','stale','reversed']){
    const f=await exhaustedNativePause();let probes=0,reads=0;f.pauseHook(()=>{probes++;return true;});
    f.readHook(()=>{if(++reads===2){
      if(fault==='stale')f.advance(3000);else if(fault==='reversed')f.advance(-1);
      else f.provider[fault==='malformed'?'running':fault]=fault==='malformed'?'false':true;
    }});
    await f.flow.refresh();await settlePauseProbe();assert.equal(probes,1);assert.equal(f.flow.status().stopPending,true,fault);
    f.readHook(null);Object.assign(f.provider,{running:false,requestInFlight:false,analysisResumePending:false,forecastRefreshPending:false});
    if(fault!=='stale'&&fault!=='reversed'){await f.flow.refresh();assert.equal(f.flow.status().stopPending,true,'old acknowledgement cannot confirm later provider proof');}
    f.advance(1000);await f.flow.refresh();await settlePauseProbe();
    assert.equal(probes,fault==='reversed'?1:2);assert.equal(f.flow.status().stopPending,fault==='reversed');
    assert.equal(f.controls.filter(v=>v.action==='stop').length,2);
  }
});

test('native acknowledgement replies respect the existing two-second budget',async()=>{
  for(const elapsed of [1999,2000]){
    const f=await exhaustedNativePause();let probes=0,reads=0;f.readHook(()=>{reads++;});
    f.pauseHook(()=>{probes++;f.advance(elapsed);return true;});await f.flow.refresh();await settlePauseProbe();
    assert.equal(probes,1);assert.equal(f.flow.status().stopPending,elapsed===2000);assert.equal(reads,elapsed===1999?2:1);
  }
});

test('a deferred native acknowledgement is single flight and does not block status refresh', {timeout:1000},async()=>{
  const f=await exhaustedNativePause();let release,probes=0;
  f.pauseHook(()=>{probes++;return new Promise(resolve=>{release=resolve;});});
  await f.flow.refresh();await settlePauseProbe();assert.equal(typeof release,'function');
  f.advance(1000);for(let n=0;n<5;n++)assert.equal((await f.flow.refresh()).stopPending,true);
  assert.equal(probes,1);assert.equal(f.flow.status().automatic.state,'disarmed');release(true);await settlePauseProbe();
  assert.equal(f.flow.status().stopPending,false);assert.equal(f.controls.filter(v=>v.action==='stop').length,2);
});

test('late acknowledgement after expiry cannot clear Stop or start a new run',async()=>{
  const f=await exhaustedNativePause('auto');let release;
  f.pauseHook(()=>new Promise(resolve=>{release=resolve;}));await f.flow.refresh();await settlePauseProbe();
  f.advance(30000);assert.equal((await f.flow.refresh()).stopPending,true);release(true);await settlePauseProbe();
  assert.equal(f.flow.status().stopPending,true);assert.equal(f.controls.filter(v=>v.action==='start').length,0);assert.equal(f.events.includes('arm'),false);
});

test('a clock reversal observed by status invalidates a pending native acknowledgement',async()=>{
  const f=await exhaustedNativePause();let release;
  f.pauseHook(()=>new Promise(resolve=>{release=resolve;}));await f.flow.refresh();await settlePauseProbe();
  f.advance(-1);assert.equal(f.flow.status().stopPending,true);f.advance(1);release(true);await settlePauseProbe();
  assert.equal(f.flow.status().stopPending,true);assert.equal(f.controls.filter(v=>v.action==='stop').length,2);
});

test('a newer Stop owns confirmation across deferred acknowledgement and provider reads',async()=>{
  for(const deferred of ['acknowledgement','provider']){
    const f=await exhaustedNativePause('auto');let release,reads=0;
    if(deferred==='acknowledgement')f.pauseHook(()=>new Promise(resolve=>{release=resolve;}));
    else {f.pauseHook(()=>true);f.readHook(()=>{if(++reads===2)return new Promise(resolve=>{release=resolve;});});}
    await f.flow.refresh();await settlePauseProbe();assert.equal(typeof release,'function');
    f.pauseHook(()=>false);const next=await f.flow.stop();assert.equal(next.stopPending,true);f.readHook(null);release(true);await settlePauseProbe();
    assert.equal(f.flow.status().stopPending,true);assert.equal(f.flow.status().reason,'stop_unconfirmed');
    f.pauseHook(()=>true);const result=await f.flow.refresh();assert.equal(result.state,'stopped');assert.equal(result.reason,'user_stopped');
    assert.equal(f.controls.filter(v=>v.action==='start').length,0);assert.equal(f.events.includes('arm'),false);
  }
});

test('a newer native incident starts at fresh OFF even while an older probe is pending',async()=>{
  const f=await exhaustedNativePause();let release,probes=0;
  f.pauseHook(()=>new Promise(resolve=>{release=resolve;}));await f.flow.refresh();await settlePauseProbe();
  f.pauseHook(()=>false);await f.flow.stop();await f.flow.refresh();await f.flow.refresh();
  f.advance(30000);release(true);await settlePauseProbe();f.pauseHook(()=>{probes++;return true;});
  await f.flow.refresh();await settlePauseProbe();assert.equal(probes,0);assert.equal(f.flow.status().stopPending,true);
});

test('uncertain or unattested native replies never gain Stop confirmation',async()=>{
  for(const reply of [undefined,false,1,'true',{}, {status:{kind:'UNKNOWN'}}, {order:{kind:'SUBMITTING'}},'reject']){
    const f=await exhaustedNativePause();let probes=0;
    f.pauseHook(()=>{probes++;if(reply==='reject')throw Error('synthetic_pause_failed');return reply;});
    for(let n=0;n<4;n++){await f.flow.refresh();await settlePauseProbe();f.advance(1000);}
    assert.equal(probes,3);assert.equal(f.flow.status().stopPending,true);assert.equal(f.flow.status().automatic.state,'disarmed');
    assert.equal(f.controls.filter(v=>v.action==='stop').length,2);assert.equal(f.controls.filter(v=>v.action==='start').length,0);
  }
});

test('native Stop reconciliation preserves user Stop, cycle reservations and completed zero',async()=>{
  for(const mode of ['manual','auto'])for(const completed of [false,true]){
    const f=fixture();await f.start(mode,3);const review={...f.review(),id:'retained-entry'};
    f.flow.reserve(review,'2026-11-16T01:15:00Z');const before=f.flow.status(),slot=f.flow.cycleStatus('quarter');f.pauseHook(()=>false);
    if(completed){f.advance(3*900000);f.flow.status();}else await f.flow.stop();
    await f.flow.refresh();assert.equal(f.controls.filter(v=>v.action==='stop').length,2);
    f.pauseHook(()=>true);await f.flow.refresh();await settlePauseProbe();const result=f.flow.status();
    assert.equal(result.state,completed?'completed':'stopped');assert.equal(result.reason,completed?'countdown_complete':'user_stopped');
    assert.equal(result.remainingCycles,completed?0:3);assert.equal(result.deadline,before.deadline);assert.equal(result.mode,mode);
    assert.equal(result.spentCents,before.spentCents);assert.deepEqual(result.limits,before.limits);assert.deepEqual(f.flow.cycleStatus('quarter'),slot);
    assert.equal(f.controls.filter(v=>v.action==='start').length,1);assert.equal(f.events.filter(v=>v==='arm').length,mode==='auto'?1:0);
    f.provider.running=true;assert.equal((await f.flow.refresh()).state,result.state);
  }
});

test('session changes keep the first bounded diagnosis after the native Stop acknowledgment',async()=>{
  for(const [field,value,cause] of [
    ['observerInstanceId','other','observer_replaced'],['anchorStart',iso(BASE-960000),'countdown_anchor_changed'],
    ['phase','idle','countdown_phase_changed'],['limit',4,'countdown_limit_changed'],['deadline',iso(BASE+100000),'countdown_deadline_changed'],
    ['purpose','ratings_only','provider_purpose_changed']]){
    const f=fixture();await f.start('manual',3);
    if(field==='observerInstanceId')f.provider.safety[field]=value;
    else if(field==='purpose')f.provider.purpose=value;
    else f.provider.analysisSession[field]=value;
    await f.flow.refresh();await new Promise(setImmediate);await f.flow.refresh();
    const s=f.flow.publicStatus();assert.equal(s.state,'paused');assert.equal(s.stopPending,false);
    assert.equal(s.diagnostic.nativePause,'acknowledged');assert.equal(s.diagnostic.transitionReason,cause,field);
  }
});
test('owned ratings countdown survives a short status read outage but cannot cross replacement, Stop or outage deadline',async()=>{
  for(const fault of ['none','worker','incident','generation','timeout','late reply','stop']){
    const f=fixture();Object.assign(f.provider,{running:false,estimateValidity:{forecastCurrent:false},
      safety:{state:'paused',ready:false,ratingsOnlyReady:true,incidentId:'held',observerGeneration:'same',observerInstanceId:'worker'}});
    f.startHook(()=>{f.provider.purpose='ratings_only';});
    const started=await f.flow.start({mode:'manual',cycleLimit:3,limits:{...defaults,roundLimit:3},requireStopped:true},'ratings_only');
    let down=true;f.readHook(()=>{if(down)throw Error('offline');});const wait=await f.flow.refresh();
    assert.equal(wait.recoveryPending,true,fault);assert.equal(wait.reason,'workflow_status_unavailable');assert.equal(wait.deadline,started.deadline);
    assert.equal(f.flow.check({action:'BUY'}),'own_submission_unresolved');assert.equal(f.controls.length,1);
    if(fault==='worker')f.provider.safety.observerInstanceId='changed';
    if(fault==='generation')f.provider.safety.observerGeneration='replaced';
    if(fault==='incident')f.provider.safety.incidentId='changed';
    if(fault==='stop')await f.flow.stop();
    f.advance(['timeout','late reply'].includes(fault)?5000:4999);down=fault==='timeout';
    await f.flow.refresh();await new Promise(setImmediate);const end=f.flow.status();
    assert.equal(end.state,fault==='none'?'running':fault==='stop'?'stopped':'paused',fault);
    assert.equal(end.recoveryPending,false,fault);assert.equal(end.deadline,started.deadline);assert.equal(f.events.includes('arm'),false);
    if(fault!=='none'&&fault!=='stop')assert.equal(end.diagnostic.transitionReason,({timeout:'provider_status_timeout','late reply':'provider_status_timeout',
      incident:'incident_changed',generation:'observer_generation_changed',worker:'observer_replaced'})[fault]);
    assert.equal(f.controls.filter(c=>c.action==='start').length,1);
  }
});
