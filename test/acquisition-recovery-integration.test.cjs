'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createSafetySupervisor}=require('../companion/safety-supervisor.cjs');
const {createProviderSession}=require('../companion/provider-session.cjs');
const {createHistory}=require('../companion/market-context.cjs');
const Workflow=require('../extension/workflow-session.js'),Auto=require('../extension/auto-session.js');
const P=require('../extension/public-records.js'),M=require('../extension/market.js'),Proposals=require('../extension/proposals.js');
const http=require('node:http'),{WebSocket}=require('ws'),{attachObserver}=require('../companion/observer-transport.cjs');
const START=Date.parse('2026-11-14T23:30:00.000Z'),iso=value=>new Date(value).toISOString();
function fixture({getConnection=null}={}){
  let now=START+13*60000,cycleId=0,sourceBad=false,executionUncertain=false,connected=true;
  let instanceId='11111111-1111-4111-8111-111111111111',transportGeneration='owned-generation',disconnectSequence=0,lastDisconnectReason=null;
  let observation,spot,privateReply,paidCalls=0,commits=0,arms=0,commandId=0;
  const history=createHistory(),supervisor=createSafetySupervisor({now:()=>now});
  function publish(next=false){
    const title=next?'BTC 15 min · 6:45–7:00 PM EST':'BTC 15 min · 6:30–6:45 PM EST';
    const from=next?'6:45':'6:30',to=next?'7:00':'6:45';
    const terms=M.parseAbout(`Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before ${to} PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before ${from} PM EST on November 14, 2026, then the market resolves to Yes.`,title,null);
    const at=iso(now),health={sourceStatus:sourceBad?'missing':'fresh',lastReadAt:at,lastSourceUpdateAt:sourceBad?null:at};
    spot={price:'$101.00',observedAt:at,sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:at};
    observation=P.sanitizeObservation({sourceUrl:'https://robinhood.com/events/synthetic'+(next?'-next':''),title,terms,window:terms.window,
      observedAt:at,sourceHealth:health,acquisition:{generation:getConnection?.()?.generation||transportGeneration,cycleId:++cycleId,capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0,status:'paired'},
      pairs:[{side:'YES',threshold:'100.00',condition:'or above',bid:40,ask:42},{side:'NO',threshold:'100.00',condition:'or above',bid:57,ask:59}]});
    history.ingest({type:'observation',at,evidenceReceivedAt:at,observation});
    privateReply={snapshot:{observedAt:at,binding:{tabId:1,documentId:'document'+(next?'-next':''),collectorCommandId:1,roundKey:observation.roundKey,
      sourceUrl:observation.sourceUrl,contractFingerprint:P.contractFingerprint(observation)},position:{state:'none'},
      orders:{state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,pendingCloseQuantity:0,filledEntryQuantity:0,filledCloseQuantity:0}},order:{kind:'IDLE'},status:{kind:'OFF'}};
  }
  publish();
  const safety=()=>supervisor.observe({snapshot:P.snapshot(observation,spot,false,'recording',now),
    connection:getConnection?getConnection():{connected,generation:connected?transportGeneration:null,instanceId,disconnectSequence,lastDisconnectReason},executionUncertain});
  const provider=createProviderSession({now:()=>now,getContext:settings=>history.packet(observation,spot,now,settings),getSafety:safety,
    resumeSafety:id=>supervisor.resume(id),recoverSafetyData:proof=>supervisor.recoverData(proof),getEligibility:()=>({state:'none',hold:false}),
    appendForecast:()=>{},schedule:()=>({unref(){}}),cancelSchedule:()=>{},fetchImpl:async()=>{
      paidCalls++;return new Response(JSON.stringify({model:'typesafe/jev-1.14',usage:{cost:.001,input_tokens:100},answers:{
        action:{type:'choice',choice:'YES',confidence:.9,probabilities:{WAIT:.05,YES:.9,NO:.05}},settlement_yes:{type:'noul',noul:.8},
        strength:{type:'score',score:8,confidence:.9,probabilities:Object.fromEntries(Array.from({length:10},(_,i)=>[i,i===8?1:0]))}}}));}});
  provider.configure({key:'synthetic-test-key-only',commandId:++commandId});
  function context(){
    const p=provider.status(),s=p.analysisSession;privateReply.snapshot.observedAt=iso(now);
    const proposals=Proposals.build({forecast:p.lastForecast,observation,spot,running:true,jevRunning:p.running,privateContext:privateReply.snapshot,
      tabId:1,collectorCommandId:1,entry:{state:'none',hold:false},runningCostEstimate:{status:'assumed',value:2,roundStart:observation.window.start,asOf:observation.window.start}},now);
    return {ready:p.safety.ready&&p.running&&!!p.lastForecast,reason:p.safety.ready?'forecast_unavailable_or_changed':'jev_or_safety_paused',
      acquisitionGrace:p.safety.acquisitionGrace,dataRecoveryPending:p.analysisResumePending&&p.safety.dataRecoveryEligible,
      forecastRefreshPending:p.forecastRefreshPending,recoveryDeadline:p.safety.recoveryDeadline,
      sessionId:s.anchorStart,roundKey:observation.roundKey,roundEnd:observation.window.end,sessionDeadline:s.deadline,elapsedRounds:s.elapsedWindows,roundLimit:s.limit,
      sizingFingerprint:'sizing',runningCostEstimate:{status:'assumed',value:2,roundStart:observation.window.start,asOf:observation.window.start},
      proposals:Object.values(proposals.sides).flat(),privateReply:structuredClone(privateReply)};
  }
  let flow;
  const auto=Auto.create({now:()=>now,read:async()=>context(),request:async(event,p,extra)=>{
    if(event==='PREPARE'||event==='COMMIT')await flow.refresh();
    if(event==='PREPARE'){privateReply.order={kind:'REVIEW_READY',review:{id:'review-'+commits,verified:true,binding:privateReply.snapshot.binding,
      action:p.action,side:p.side,quantity:p.quantity,limitCents:p.limits.recommendedCents,feesCents:2*p.quantity,timeInForce:'Good till date',expiration:'End of event',preparedAt:iso(now)}};}
    if(event==='COMMIT'){const failure=flow.reserve(privateReply.order.review,observation.window.end);assert.equal(failure,null);commits++;privateReply.order={kind:'FILLED'};}
    return structuredClone(privateReply);
  }});
  flow=Workflow.create({now:()=>now,ensureObservations:async()=>{},readProvider:async()=>provider.status(),configureProvider:async settings=>provider.updateSettings(settings),
    controlProvider:async body=>{provider.control({...body,commandId:++commandId});if(body.action==='start')await provider.tick();return provider.status();},
    automatic:{status:()=>auto.status(),arm:async limits=>{arms++;return auto.arm(limits);},disarm:r=>auto.disarm(r),pauseRecovery:()=>auto.pauseRecovery()}});
  return {provider,flow,auto,supervisor,publish,context,now:()=>now,advance:ms=>{now+=ms;},bad:()=>{sourceBad=true;publish();},
    freshNext:()=>{sourceBad=false;publish(true);},hard:()=>{executionUncertain=true;},
    disconnect:()=>{connected=false;disconnectSequence++;lastDisconnectReason='capture_ack_timeout';},
    reconnect:(replacement=false)=>{connected=true;transportGeneration+='-new';if(replacement)instanceId='22222222-2222-4222-8222-222222222222';},
    counts:()=>({paidCalls,commits,arms}),start:async(mode='auto',cycleLimit=2)=>flow.start({mode,cycleLimit,limits:{...Workflow.defaults,roundLimit:cycleLimit}})};
}

test('real tagged WebSocket reconnect resumes the same Manual run only after its fresh current pair',async t=>{
  let transport;const f=fixture({getConnection:()=>transport?.status()}),server=http.createServer(),clients=[];
  const origin='chrome-extension://'+'d'.repeat(32),worker='11111111-1111-4111-8111-111111111111';
  transport=attachObserver(server,{origin,providerRunning:()=>f.provider.isRunning(),getSafety:()=>f.provider.status().safety,now:f.now,intervalMs:20});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{for(const socket of clients)socket.terminate();await new Promise(resolve=>server.close(resolve));});
  async function connect(){
    const socket=new WebSocket(`ws://127.0.0.1:${server.address().port}/observer`,['pmai-observer-v1','instance-'+worker],{origin});clients.push(socket);
    const cycle=await new Promise((resolve,reject)=>{socket.once('message',bytes=>resolve(JSON.parse(bytes)));socket.once('error',reject);});
    return {socket,cycle};
  }
  const first=await connect();f.publish();assert.equal((await f.start('manual')).state,'running');
  const initial=f.provider.status().analysisSession,calls=f.counts().paidCalls;
  const oldGeneration=first.cycle.generation;f.advance(1000);
  const closed=new Promise(resolve=>first.socket.once('close',resolve));first.socket.terminate();await closed;
  while(transport.status().connected)await new Promise(resolve=>setImmediate(resolve));
  f.provider.reconcileContext();await f.flow.refresh();assert.equal(f.provider.status().analysisResumePending,true);
  f.advance(126000);const second=await connect();assert.notEqual(second.cycle.generation,oldGeneration);
  assert.equal(transport.status().instanceId,worker);assert.equal(f.provider.status().running,false);assert.equal(f.counts().paidCalls,calls);
  assert.equal(transport.acceptsRecord({generation:oldGeneration,cycleId:1}),false);
  f.freshNext();assert.equal(f.provider.status().running,true);assert.equal(f.provider.status().lastForecast,null);
  await f.provider.tick();await f.flow.refresh();assert.equal(f.flow.status().state,'running');
  assert.equal(f.provider.status().analysisSession.anchorStart,initial.anchorStart);assert.equal(f.provider.status().analysisSession.deadline,initial.deadline);
  assert.equal(f.counts().arms,0);assert.equal(f.counts().commits,0);
});

test('same-worker transport recovery crosses a quarter without another arm or reset of countdown and spending',async()=>{
  for(const mode of ['manual','auto']){
    const f=fixture();await f.start(mode);if(mode==='auto')await f.auto.tick();
    const before=f.flow.status(),providerBefore=f.provider.status().analysisSession,autoBefore=f.auto.status();
    f.advance(60000);f.disconnect();f.provider.reconcileContext();await f.flow.refresh();
    assert.equal(f.provider.status().analysisResumePending,true);assert.equal(f.flow.status().recoveryPending,true);
    const calls=f.counts().paidCalls;f.advance(126000);await f.provider.tick();assert.equal(f.counts().paidCalls,calls);
    f.reconnect();assert.equal(f.provider.status().running,false,'a socket alone is not a fresh pair');
    f.freshNext();assert.equal(f.provider.status().running,true);assert.equal(f.provider.status().lastForecast,null);
    assert.equal(f.provider.status().analysisSession.anchorStart,providerBefore.anchorStart);
    assert.equal(f.provider.status().analysisSession.deadline,providerBefore.deadline);
    assert.equal(f.flow.status().spentCents,before.spentCents);
    assert.equal(f.auto.status().progress.spentCents,autoBefore.progress.spentCents);
    await f.provider.tick();if(mode==='auto')await f.auto.tick();await f.flow.refresh();
    assert.equal(f.flow.status().state,'running',JSON.stringify({mode,flow:f.flow.status(),auto:f.auto.status(),provider:f.provider.status().state}));
    assert.equal(f.flow.status().remainingCycles,1);assert.equal(f.counts().arms,mode==='auto'?1:0);
  }
});

test('a replacement extension worker and uncertain execution cannot revive a transport-paused intent',async()=>{
  for(const fault of ['worker','execution','stop','zero']){
    const f=fixture();await f.start();f.advance(60000);f.disconnect();f.provider.reconcileContext();await f.flow.refresh();
    const calls=f.counts().paidCalls;
    if(fault==='execution')f.hard();if(fault==='stop')await f.flow.stop();if(fault==='zero')f.advance(16*60000);
    f.reconnect(fault==='worker');f.freshNext();await f.provider.tick();await f.flow.refresh();await f.auto.tick();
    assert.equal(f.provider.status().running,false,fault);assert.equal(f.counts().paidCalls,calls,fault);assert.equal(f.counts().commits,0,fault);
  }
});

test('126-second source outage crossing a quarter resumes the same Auto intent and preserves costs and absolute countdown',async()=>{
  const f=fixture();assert.equal((await f.start()).state,'running');await f.auto.tick();assert.equal(f.counts().commits,1);
  const original=f.flow.status(),autoBefore=f.auto.status();f.advance(60000);f.bad();f.provider.reconcileContext();await f.flow.refresh();
  assert.equal(f.flow.status().recoveryPending,true);f.advance(6000);f.provider.reconcileContext();await f.flow.refresh();await f.auto.tick();
  assert.equal(f.provider.status().analysisResumePending,true);assert.equal(f.auto.status().recoveryPending,true);
  const calls=f.counts().paidCalls;for(let i=0;i<12;i++){f.advance(10000);await f.provider.tick();await f.flow.refresh();await f.auto.tick();}
  assert.equal(f.counts().paidCalls,calls);assert.equal(f.counts().commits,1);
  f.freshNext();assert.equal(f.provider.status().running,true);assert.equal(f.provider.status().lastForecast,null);
  await f.auto.tick();assert.equal(f.counts().commits,1);await f.provider.tick();await f.auto.tick();await f.flow.refresh();
  assert.equal(f.flow.status().state,'running',JSON.stringify({flow:f.flow.status(),auto:f.auto.status(),provider:f.provider.status().state}));assert.equal(f.flow.status().mode,'auto');assert.equal(f.flow.status().remainingCycles,1);
  assert.equal(f.flow.status().cycleLimit,original.cycleLimit);assert.equal(f.counts().arms,1);assert.equal(f.counts().commits,2);
  assert.equal(f.provider.status().analysisSession.deadline,'2026-11-15T00:00:00.000Z');assert.ok(f.flow.status().spentCents>original.spentCents);
  assert.ok(f.auto.status().progress.spentCents>autoBefore.progress.spentCents);
});

test('Stop, zero and unknown execution cancel recovery rather than revive Auto',async()=>{
  for(const stop of ['user','zero','execution']){
    const f=fixture();await f.start();f.advance(60000);f.bad();f.provider.reconcileContext();f.advance(6000);f.provider.reconcileContext();await f.flow.refresh();
    if(stop==='user')await f.flow.stop();if(stop==='zero')f.advance(16*60000);if(stop==='execution'){f.hard();f.provider.reconcileContext();}
    const calls=f.counts().paidCalls;f.freshNext();await f.provider.tick();await f.flow.refresh();await f.auto.tick();
    assert.equal(f.provider.status().running,false,stop);assert.equal(f.provider.status().forecastRefreshPending,false,stop);assert.equal(f.counts().paidCalls,calls,stop);assert.equal(f.counts().commits,0,stop);
  }
});

test('Unlimited preserves Manual and Auto modes and the existing budget through source recovery',async()=>{
  for(const mode of ['manual','auto']){const f=fixture();await f.start(mode,0);if(mode==='auto')await f.auto.tick();const initial=f.flow.status();f.advance(60000);f.bad();f.provider.reconcileContext();
    f.advance(126000);f.provider.reconcileContext();await f.flow.refresh();f.freshNext();f.provider.status();await f.provider.tick();await f.auto.tick();await f.flow.refresh();
    assert.equal(f.flow.status().state,'running');assert.equal(f.flow.status().mode,mode);assert.equal(f.flow.status().remainingCycles,null);
    assert.deepEqual(f.flow.status().limits,initial.limits);assert.equal(f.provider.status().analysisSession.deadline,null);
    if(mode==='auto'){assert.ok(initial.spentCents>0);assert.ok(f.flow.status().spentCents>initial.spentCents);assert.equal(f.counts().arms,1);}}
});
