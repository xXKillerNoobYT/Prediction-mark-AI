'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {create}=require('../extension/auto-session.js');
const BASE=Date.parse('2026-11-16T01:01:00.000Z');
const LIMITS={maxSpendCents:1000,maxContracts:10,maxOrders:10,minRating:7,roundLimit:10,runningCostCentsPerOrder:1};
function fixture(){
  let now=BASE,prepareHook=null,commitHook=null,readHook=null,completed=0;const events=[],issues=[];
  const binding={tabId:1,documentId:'document',collectorCommandId:1,roundKey:'round-1',sourceUrl:'https://robinhood.com/events/synthetic',contractFingerprint:'terms'};
  const proposal={...binding,id:'decision-1',action:'BUY',side:'YES',eligible:true,quantity:2,limits:{recommendedCents:40},probability:.8,
    strength:9,scenarioEdgeCents:38,expiresAt:new Date(BASE+30000).toISOString(),inputFingerprint:'input',inputAsOf:new Date(BASE).toISOString(),sizing:{settingsFingerprint:'size'}};
  const context={ready:true,reason:null,sessionId:'session',roundKey:'round-1',roundEnd:'2026-11-16T01:15:00.000Z',sessionDeadline:'2026-11-16T03:30:00.000Z',
    elapsedRounds:1,roundLimit:10,sizingFingerprint:'size',proposals:[proposal],
    privateReply:{snapshot:{observedAt:new Date(now).toISOString(),binding,position:{state:'none'},orders:{state:'known',submissionPendingQuantity:0,
      pendingEntryQuantity:0,pendingCloseQuantity:0,filledEntryQuantity:0,filledCloseQuantity:0}},order:{kind:'IDLE'},status:{kind:'OFF'}}};
  const review=()=>({id:'review-1',verified:true,binding:structuredClone(binding),action:proposal.action,side:proposal.side,quantity:proposal.quantity,
    limitCents:proposal.limits.recommendedCents,feesCents:2,timeInForce:'Good till date',expiration:'End of event',preparedAt:new Date(now).toISOString()});
  const engine=create({now:()=>now,onComplete:()=>completed++,read:async()=>{if(readHook)await readHook();return structuredClone(context);},reportIssue:value=>issues.push(value),
    request:async(event,p,extra)=>{events.push({event,p,extra});
      if(event==='PREPARE'){if(prepareHook)await prepareHook();context.privateReply.order={kind:'REVIEW_READY',review:review()};return structuredClone(context.privateReply);}
      if(event==='COMMIT'){if(commitHook)return commitHook();context.privateReply.order={kind:'FILLED'};return structuredClone(context.privateReply);}
      return {order:{kind:'PAUSED'}};
    }});
  return {engine,events,issues,context,proposal,completed:()=>completed,advance:ms=>now+=ms,
    prepare:fn=>prepareHook=fn,commit:fn=>commitHook=fn,read:fn=>readHook=fn,
    commits:()=>events.filter(e=>e.event==='COMMIT'),prepares:()=>events.filter(e=>e.event==='PREPARE')};
}
test('restart is disarmed, explicit limits and fresh known private state are required',async()=>{
  const f=fixture();assert.equal(f.engine.status().state,'disarmed');assert.equal(f.engine.status(f.context).canArm,true);
  await f.engine.tick();assert.equal(f.events.length,0);
  await f.engine.arm({...LIMITS,runningCostCentsPerOrder:undefined});assert.equal(f.engine.status().reason,'limits_required');
  f.context.privateReply.snapshot.position={state:'unknown'};await f.engine.arm(LIMITS);assert.equal(f.engine.status().state,'paused');
  assert.equal(f.events.length,0);
});
test('reaching a finite cap stops analysis once without disabling observation or rearming',async()=>{
  const f=fixture();await f.engine.arm({...LIMITS,maxOrders:1});await f.engine.tick();
  await Promise.resolve();assert.equal(f.engine.status().state,'completed');assert.equal(f.completed(),1);
  await f.engine.tick();f.engine.disarm();await Promise.resolve();assert.equal(f.completed(),1);
});
test('duplicate ticks and a consumed proposal produce exactly one commit with conservative spending',async()=>{
  const f=fixture();await f.engine.arm(LIMITS);await Promise.all([f.engine.tick(),f.engine.tick()]);
  assert.equal(f.commits().length,1);assert.equal(f.engine.status().state,'armed');
  assert.deepEqual(f.engine.status().progress,{spentCents:83,reservedCents:0,contracts:2,submittedOrders:1,elapsedRounds:1});
  await f.engine.tick();assert.equal(f.commits().length,1);assert.equal(f.engine.status().reason,'no_eligible_opportunity');
});
test('bounded normal rollover waits without revoking an armed session and resumes only on fresh next-round context',async()=>{
  const f=fixture();f.context.proposals=[];await f.engine.arm(LIMITS);
  f.advance(14*60000);f.context.ready=false;f.context.boundaryGrace=true;
  f.context.recoveryDeadline='2026-11-16T01:17:00.000Z';
  await f.engine.tick();assert.equal(f.engine.status().state,'armed');assert.equal(f.engine.status().reason,'rollover_wait');
  assert.equal(f.prepares().length,0);
  f.advance(2000);f.context.ready=true;f.context.boundaryGrace=false;f.context.roundKey='round-2';
  f.context.roundEnd='2026-11-16T01:30:00.000Z';f.context.elapsedRounds=2;
  f.context.privateReply.snapshot.binding.roundKey='round-2';f.context.privateReply.snapshot.observedAt='2026-11-16T01:15:02.000Z';
  await f.engine.tick();assert.equal(f.engine.status().state,'armed');assert.equal(f.engine.status().progress.elapsedRounds,2);
});
test('disarm during preparation cancels authority before any commit and late completion stays disarmed',async()=>{
  const f=fixture();let release;f.prepare(()=>new Promise(resolve=>release=resolve));await f.engine.arm(LIMITS);
  const tick=f.engine.tick();while(!release)await Promise.resolve();f.engine.disarm('user_disarmed');release();await tick;
  assert.equal(f.commits().length,0);assert.equal(f.engine.status().state,'disarmed');assert.ok(f.events.some(e=>e.event==='PAUSE'));
});
test('disarm during submission retains its cost and never rearms on a late fill',async()=>{
  const f=fixture();let release;f.commit(()=>new Promise(resolve=>release=resolve));await f.engine.arm(LIMITS);
  const tick=f.engine.tick();while(!release)await Promise.resolve();assert.equal(f.engine.status().progress.reservedCents,83);
  f.engine.disarm('user_disarmed');release({order:{kind:'FILLED'}});await tick;
  assert.equal(f.engine.status().state,'disarmed');assert.equal(f.engine.status().progress.spentCents,83);assert.equal(f.commits().length,1);
});
test('unknown or lost commit outcome pauses, reports only round identity, and cannot retry',async()=>{
  for(const outcome of [()=>({order:{kind:'UNKNOWN'}}),()=>{throw Error('PRIVATE_CANARY');}]){
    const f=fixture();f.commit(outcome);await f.engine.arm(LIMITS);await f.engine.tick();await f.engine.tick();
    assert.equal(f.engine.status().state,'paused');assert.equal(f.engine.status().reason,'execution_uncertain');assert.equal(f.commits().length,1);
    assert.deepEqual(f.issues,[{roundKey:'round-1'}]);assert.equal(f.engine.status().progress.spentCents,83);
    assert.doesNotMatch(JSON.stringify(f.engine.status())+JSON.stringify(f.issues),/PRIVATE_CANARY/);
  }
});
test('verified pending receipt waits without another commit and exact filled receipt continues the same session',async()=>{
  const f=fixture();const result={id:'native-order',status:'PENDING',side:'YES',action:'BUY',quantity:2,limitCents:40};
  f.commit(()=>{f.context.privateReply.order={kind:'PENDING',result};return structuredClone(f.context.privateReply);});
  await f.engine.arm(LIMITS);await f.engine.tick();
  assert.equal(f.engine.status().reason,'order_pending');assert.equal(f.engine.status().state,'armed');assert.equal(f.issues.length,0);
  f.context.privateReply.snapshot.orders.pendingEntryQuantity=2;await f.engine.tick();assert.equal(f.commits().length,1);
  f.context.privateReply.order={kind:'FILLED',result:{...result,status:'FILLED'}};f.context.privateReply.snapshot.orders.pendingEntryQuantity=0;
  await f.engine.tick();assert.equal(f.engine.status().state,'armed');assert.equal(f.engine.status().reason,null);assert.equal(f.commits().length,1);
  await f.engine.tick();assert.equal(f.commits().length,1);assert.equal(f.engine.status().progress.spentCents,83);
});
test('unverified, changed or timed-out pending receipts never retry and report uncertainty',async()=>{
  for(const mutate of [f=>f.context.privateReply.order.result.id='other',f=>f.advance(120000),f=>f.context.privateReply.order={kind:'UNKNOWN'}]){
    const f=fixture();f.commit(()=>{f.context.privateReply.order={kind:'PENDING',result:{id:'native',status:'PENDING',side:'YES',action:'BUY',quantity:2,limitCents:40}};return structuredClone(f.context.privateReply);});
    await f.engine.arm(LIMITS);await f.engine.tick();mutate(f);await f.engine.tick();
    assert.equal(f.engine.status().state,'paused');assert.equal(f.commits().length,1);assert.deepEqual(f.issues,[{roundKey:'round-1'}]);
  }
  const missing=fixture();missing.commit(()=>({order:{kind:'PENDING'}}));await missing.engine.arm(LIMITS);await missing.engine.tick();
  assert.equal(missing.engine.status().reason,'execution_uncertain');assert.equal(missing.issues.length,1);
});
test('inactive disarm never pauses a manual native ticket',async()=>{
  const f=fixture();f.engine.disarm('jev_paused');f.engine.disarm('observer_disconnected');await Promise.resolve();assert.equal(f.events.length,0);
  await f.engine.arm(LIMITS);f.engine.disarm('user_disarmed');f.engine.disarm('jev_paused');await Promise.resolve();
  assert.equal(f.events.filter(e=>e.event==='PAUSE').length,1);
});
test('zero unlimited rounds keeps finite spend, order and contract caps',async()=>{
  const f=fixture();f.context.elapsedRounds=50;f.context.roundLimit=0;f.context.sessionDeadline=null;
  await f.engine.arm({...LIMITS,roundLimit:0,maxOrders:1});assert.equal(f.engine.status().state,'armed');
  await f.engine.tick();assert.equal(f.engine.status().state,'completed');assert.equal(f.commits().length,1);
});
test('post-review manual edit, identity, proposal and native fee changes block commit',async()=>{
  for(const change of [
    c=>c.privateReply.status.reason='manual_edit',c=>c.privateReply.snapshot.binding.documentId='new-document',
    c=>c.proposals[0].quantity++,c=>c.privateReply.order.review.feesCents++,
    c=>c.privateReply.order.review.limitCents++,c=>c.sizingFingerprint='changed',c=>c.sessionId='changed',
    c=>c.ready=false,
  ]){
    const f=fixture();let reads=0;f.read(()=>{if(++reads===3)change(f.context);});await f.engine.arm(LIMITS);await f.engine.tick();
    assert.equal(f.commits().length,0);assert.equal(f.engine.status().state,'paused');
  }
});
test('reviewed actual fees and running cost must leave strictly positive marginal value',async()=>{
  const f=fixture();await f.engine.arm({...LIMITS,runningCostCentsPerOrder:80});await f.engine.tick();
  assert.equal(f.engine.status().reason,'reviewed_edge_not_positive');assert.equal(f.commits().length,0);
});
test('gross spend, contract and order ceilings count every attempted submission without recycling credits',async()=>{
  for(const [changes,reason]of [[{maxSpendCents:82},'spending_limit_reached'],[{maxContracts:1},'contract_limit_reached']]){
    const f=fixture();await f.engine.arm({...LIMITS,...changes});await f.engine.tick();assert.equal(f.commits().length,0);assert.equal(f.engine.status().reason,reason);
  }
  const f=fixture();await f.engine.arm({...LIMITS,maxOrders:1});await f.engine.tick();assert.equal(f.engine.status().state,'completed');assert.equal(f.commits().length,1);
});
test('close uses incremental hold-versus-exit value and charges expenses without credit recycling',async()=>{
  const f=fixture();Object.assign(f.proposal,{action:'CLOSE',probability:.1,scenarioEdgeCents:28});
  f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:2};
  await f.engine.arm(LIMITS);await f.engine.tick();assert.equal(f.commits().length,1);assert.equal(f.engine.status().progress.spentCents,3);
});
test('round count is one based and expiry during preparation prevents submission',async()=>{
  const f=fixture();await f.engine.arm({...LIMITS,roundLimit:1});await f.engine.tick();assert.equal(f.commits().length,1);
  const expired=fixture();expired.prepare(()=>expired.advance(840000));await expired.engine.arm(LIMITS);await expired.engine.tick();
  assert.equal(expired.commits().length,0);assert.equal(expired.engine.status().state,'paused');
  const exceeded=fixture();exceeded.context.elapsedRounds=2;await exceeded.engine.arm({...LIMITS,roundLimit:1});assert.equal(exceeded.engine.status().state,'completed');
});
test('stale private data and unavailable probabilities cannot submit',async()=>{
  const f=fixture();await f.engine.arm(LIMITS);f.advance(5000);await f.engine.tick();assert.equal(f.engine.status().reason,'private_data_stale');assert.equal(f.prepares().length,0);
  const p=fixture();p.proposal.probability=null;await p.engine.arm(LIMITS);await p.engine.tick();assert.equal(p.prepares().length,0);
});
