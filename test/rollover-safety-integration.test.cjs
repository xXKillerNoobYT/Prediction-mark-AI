'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {nextStep}=require('../extension/collector-policy.js');
const {createSafetySupervisor}=require('../companion/safety-supervisor.cjs');
const {create}=require('../extension/auto-session.js');
const {createProviderSession}=require('../companion/provider-session.cjs');
const START=Date.parse('2026-11-15T21:00:00.000Z'),END=START+900000;
const iso=n=>new Date(n).toISOString();
function fixture(){
  let now=END-1000,policy=null,input,queued=0,calls=0;const events=[];
  const safety=createSafetySupervisor({now:()=>now,onIncident:()=>queued++});
  function observe(offset,{next=false,missing=false,partial=false}={}){
    now=END+offset;const at=iso(now),start=next?END:START;
    input={connection:{connected:true,generation:'generation'},snapshot:{observedAt:at,
      window:missing?null:{start:iso(start),end:iso(start+900000)},
      spotContext:{observedAt:at,lastReadAt:at,lastSourceUpdateAt:at,sourceStatus:'fresh'},sourceHealth:{sourceStatus:'fresh'},
      quoteStatus:{YES:{status:'fresh',bid:40,ask:42,observedAt:at},NO:partial?null:{status:'fresh',bid:57,ask:59,observedAt:at}},
      acquisition:{generation:'generation',cycleId:now},liveUsable:now<start+900000&&!missing&&!partial,liveMissing:[],logStatus:'recording'}};
    policy=nextStep(policy?.state,{now,enabled:true,window:input.snapshot.window,usableQuote:input.snapshot.liveUsable,
      intervalSeconds:1,currentControlObserved:!next&&!missing});
    safety.observe(input);return policy;
  }
  observe(-1000);
  function context(){
    const s=safety.status(),window=input.snapshot.window||{start:iso(START),end:iso(END)},roundKey=window.start;
    return {ready:s.ready,reason:s.reasons[0]||null,boundaryGrace:s.boundaryGrace,recoveryDeadline:s.recoveryDeadline,
      sessionId:'session',roundKey,roundEnd:window.end,sessionDeadline:iso(END+9*900000),elapsedRounds:now<END?1:2,
      roundLimit:10,sizingFingerprint:'size',proposals:[],privateReply:{snapshot:{observedAt:iso(now),
        binding:{roundKey,documentId:'document',contractFingerprint:'terms'},position:{state:'none'},
        orders:{state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,pendingCloseQuantity:0,filledEntryQuantity:0,filledCloseQuantity:0}},
        order:{kind:'IDLE'},status:{kind:'OFF'}}};
  }
  const engine=create({now:()=>now,read:async()=>context(),request:async event=>{events.push(event);return {order:{kind:'PAUSED'}};}});
  const provider=createProviderSession({now:()=>now,requireLive:true,getSafety:()=>safety.status(),resumeSafety:id=>safety.resume(id),
    requestReady:packet=>packet.current.liveUsable,getContext:()=>({asOf:iso(now),current:{usable:input.snapshot.liveUsable,
      liveUsable:input.snapshot.liveUsable,missing:[],observation:{...input.snapshot,roundKey:input.snapshot.window?.start}},
      evidenceAvailability:{archiveStatus:'recording'}}),appendForecast:()=>{},fetchImpl:async()=>{calls++;throw Error('unexpected provider call');},
    schedule:()=>({unref(){}}),cancelSchedule:()=>{}});
  provider.configure({key:'synthetic-test-only',commandId:1});provider.control({action:'start',commandId:2});
  return {engine,safety,provider,observe,events,calls:()=>calls,queued:()=>queued,
    arm:()=>engine.arm({maxSpendCents:1000,maxContracts:10,maxOrders:10,minRating:7,roundLimit:10,runningCostCentsPerOrder:1})};
}
test('actual five-second collector navigation keeps safety syncing and auto armed until the fresh pair arrives',async()=>{
  const f=fixture();await f.arm();assert.equal(f.engine.status().state,'armed');
  assert.equal(f.observe(0).status,'boundary_wait');
  assert.equal(f.observe(5000).action,'CLICK_CURRENT');
  assert.equal(f.safety.status().state,'syncing');assert.equal(f.safety.status().boundaryGrace,true);
  assert.equal(f.safety.status().recoveryDeadline,iso(END+120000));
  await f.engine.tick();await f.provider.tick();
  assert.equal(f.engine.status().state,'armed');assert.equal(f.engine.status().reason,'rollover_wait');
  assert.equal(f.provider.status().running,true);assert.equal(f.calls(),0);assert.deepEqual(f.events,[]);
  assert.equal(f.observe(6000,{next:true}).action,'OBSERVE');await f.engine.tick();
  assert.equal(f.safety.status().state,'healthy');assert.equal(f.safety.status().recoveryDeadline,null);
  assert.equal(f.engine.status().state,'armed');assert.equal(f.queued(),0);
});
test('navigation and partial next-round quotes share the old deadline and time out exactly once without orders or provider calls',async()=>{
  const f=fixture();await f.arm();f.observe(5000);f.observe(6000,{missing:true});
  await f.engine.tick();await f.provider.tick();assert.equal(f.engine.status().state,'armed');
  f.observe(119999,{next:true,partial:true});await f.engine.tick();await f.provider.tick();
  assert.equal(f.safety.status().state,'syncing');assert.equal(f.engine.status().state,'armed');assert.equal(f.queued(),0);
  f.observe(120000,{next:true,partial:true});await f.engine.tick();await f.provider.tick();
  assert.equal(f.safety.status().state,'paused');assert.equal(f.safety.status().boundaryGrace,false);assert.equal(f.queued(),1);
  assert.equal(f.engine.status().state,'paused');assert.equal(f.provider.status().running,false);assert.equal(f.calls(),0);
  assert.ok(f.events.every(event=>event==='PAUSE'));
  f.observe(120001,{next:true});assert.equal(f.safety.status().state,'paused');assert.equal(f.queued(),1);
});
