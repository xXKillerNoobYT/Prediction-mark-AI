'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {create}=require('../extension/auto-session.js');
const BASE=Date.parse('2026-11-16T01:01:00.000Z');
const LIMITS={maxSpendCents:1000,maxContracts:10,maxOrders:10,minRating:7,roundLimit:10,runningCostCentsPerOrder:1};
function fixture(){
  let now=BASE,prepareHook=null,commitHook=null,readHook=null,completed=0,reviewFees=2;const events=[],issues=[];
  const binding={tabId:1,documentId:'document',collectorCommandId:1,roundKey:'round-1',sourceUrl:'https://robinhood.com/events/synthetic',contractFingerprint:'terms'};
  const proposal={...binding,id:'decision-1',action:'BUY',side:'YES',eligible:true,publicInputsReady:true,entryTradingNetCents:72,entryPlanningNetCents:70,quantity:2,limits:{recommendedCents:40},probability:.8,
    strength:9,scenarioEdgeCents:38,expiresAt:new Date(BASE+30000).toISOString(),inputFingerprint:'input',inputAsOf:new Date(BASE).toISOString(),sizing:{settingsFingerprint:'size'}};
  const context={ready:true,reason:null,sessionId:'session',roundKey:'round-1',roundEnd:'2026-11-16T01:15:00.000Z',sessionDeadline:'2026-11-16T03:30:00.000Z',
    elapsedRounds:1,roundLimit:10,sizingFingerprint:'size',proposals:[proposal],
    runningCostEstimate:{status:'assumed',value:2,roundStart:'2026-11-16T01:00:00.000Z',asOf:'2026-11-16T01:00:00.000Z'},
    privateReply:{snapshot:{observedAt:new Date(now).toISOString(),binding,position:{state:'none'},orders:{state:'known',submissionPendingQuantity:0,
      pendingEntryQuantity:0,pendingCloseQuantity:0,filledEntryQuantity:0,filledCloseQuantity:0}},order:{kind:'IDLE'},status:{kind:'OFF'}}};
  const review=()=>({id:'review-1',verified:true,binding:structuredClone(binding),action:proposal.action,side:proposal.side,quantity:proposal.quantity,
    limitCents:proposal.limits.recommendedCents,feesCents:reviewFees,timeInForce:'Good till date',expiration:'End of event',preparedAt:new Date(now).toISOString()});
  const engine=create({now:()=>now,onComplete:()=>completed++,read:async()=>{if(readHook)await readHook();return structuredClone(context);},reportIssue:value=>issues.push(value),
    request:async(event,p,extra)=>{events.push({event,p,extra});
      if(event==='PREPARE'){if(prepareHook)await prepareHook();context.privateReply.order={kind:'REVIEW_READY',review:review()};return structuredClone(context.privateReply);}
      if(event==='COMMIT'){if(commitHook)return commitHook();context.privateReply.order={kind:'FILLED'};return structuredClone(context.privateReply);}
      return {order:{kind:'PAUSED'}};
    }});
  return {engine,events,issues,context,proposal,completed:()=>completed,advance:ms=>now+=ms,
    prepare:fn=>prepareHook=fn,commit:fn=>commitHook=fn,read:fn=>readHook=fn,fees:value=>reviewFees=value,
    commits:()=>events.filter(e=>e.event==='COMMIT'),prepares:()=>events.filter(e=>e.event==='PREPARE')};
}
test('restart is disarmed, explicit limits and fresh known private state are required',async()=>{
  const f=fixture();assert.equal(f.engine.status().state,'disarmed');assert.equal(f.engine.status(f.context).canArm,true);
  await f.engine.tick();assert.equal(f.events.length,0);
  await f.engine.arm({...LIMITS,runningCostCentsPerOrder:undefined});assert.equal(f.engine.status().reason,'limits_required');
  f.context.privateReply.snapshot.position={state:'unknown'};await f.engine.arm(LIMITS);assert.equal(f.engine.status().state,'paused');
  assert.equal(f.events.length,0);
});
test('an entry cap leaves analysis active for management instead of stopping before a close',async()=>{
  const f=fixture();await f.engine.arm({...LIMITS,maxOrders:1});await f.engine.tick();
  await Promise.resolve();assert.equal(f.engine.status().state,'armed');assert.equal(f.completed(),0);
  await f.engine.tick();assert.equal(f.commits().length,1);f.engine.disarm();await Promise.resolve();assert.equal(f.completed(),0);
});

test('an exhausted Unlimited budget completes once only after a fresh known-flat read',async()=>{
  const f=fixture();f.proposal.quantity=1;f.context.roundLimit=0;f.context.sessionDeadline=null;
  await f.engine.arm({...LIMITS,roundLimit:0,maxSpendCents:46});await f.engine.tick();
  assert.equal(f.engine.status().progress.spentCents,46);
  f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
  await f.engine.tick();assert.equal(f.engine.status().state,'armed');assert.equal(f.completed(),0);
  Object.assign(f.proposal,{id:'profitable-close',action:'CLOSE',probability:.1,scenarioEdgeCents:48,limits:{recommendedCents:60}});
  await f.engine.tick();assert.equal(f.commits().length,2);assert.equal(f.completed(),0);
  f.context.privateReply.snapshot.position={state:'none'};
  await f.engine.tick();await Promise.resolve();
  assert.equal(f.engine.status().state,'completed');assert.equal(f.engine.status().reason,'spending_limit_reached');assert.equal(f.completed(),1);
  await f.engine.tick();assert.equal(f.completed(),1);assert.equal(f.commits().length,2);
  assert.equal(f.engine.status().progress.spentCents,46,'close proceeds never replenish the spent budget');
});

test('residual budgets stop only below the minimum future entry and still allow its exact floor',async()=>{
  for(const cap of [47,52,53]){
    const f=fixture();f.proposal.quantity=1;f.context.roundLimit=0;f.context.sessionDeadline=null;
    await f.engine.arm({...LIMITS,roundLimit:0,maxSpendCents:cap,runningCostCentsPerOrder:2});await f.engine.tick();
    f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
    Object.assign(f.proposal,{id:'close',action:'CLOSE',probability:.1,limits:{recommendedCents:60}});
    await f.engine.tick();assert.equal(f.commits().length,2);
    f.advance(840000);const at=new Date(BASE+840000).toISOString();
    Object.assign(f.context,{roundKey:'round-2',roundEnd:'2026-11-16T01:30:00.000Z',elapsedRounds:2,
      runningCostEstimate:{status:'assumed',value:cap===53?80:2,roundStart:at,asOf:at}});
    Object.assign(f.context.privateReply.snapshot,{observedAt:at,position:{state:'none'}});f.context.privateReply.snapshot.binding.roundKey='round-2';
    Object.assign(f.proposal,{id:'expensive-new-entry',roundKey:'round-2',action:'BUY',probability:.8,limits:{recommendedCents:40},inputAsOf:at,expiresAt:new Date(BASE+850000).toISOString()});
    await f.engine.tick();await Promise.resolve();
    assert.equal(f.engine.status().state,cap<53?'completed':'armed');assert.equal(f.commits().length,2);
    assert.equal(f.completed(),cap<53?1:0);assert.equal(f.engine.status().progress.spentCents,46);
    if(cap===53){
      f.context.runningCostEstimate.value=2;
      Object.assign(f.proposal,{id:'minimum-price-entry',limits:{recommendedCents:1}});await f.engine.tick();
      assert.equal(f.commits().length,3);assert.equal(f.engine.status().progress.spentCents,53);
    }
  }
});

test('unknown exit costs stay unresolved while missing Jev billing cannot keep an exhausted declared budget running',async()=>{
  for(const fault of ['running','exit']){
    const f=fixture();f.proposal.quantity=1;await f.engine.arm({...LIMITS,maxSpendCents:47,runningCostCentsPerOrder:2});await f.engine.tick();
    f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
    Object.assign(f.proposal,{id:'close',action:'CLOSE',probability:.1,limits:{recommendedCents:60}});await f.engine.tick();
    f.context.privateReply.snapshot.position={state:'none'};
    if(fault==='running')f.context.runningCostEstimate=null;else f.context.settlementFeeCents='unknown';
    await f.engine.tick();await Promise.resolve();assert.equal(f.engine.status().state,fault==='running'?'completed':'armed',fault);assert.equal(f.completed(),fault==='running'?1:0,fault);
  }
});

test('same-session acquisition recovery preserves arming but cannot prepare or commit until fresh proposals return',async()=>{
  const f=fixture();await f.engine.arm(LIMITS);
  Object.assign(f.context,{ready:false,reason:'fresh_observed_quotes_required',acquisitionGrace:true,recoveryDeadline:new Date(BASE+5000).toISOString()});
  await f.engine.tick();assert.equal(f.engine.status().state,'paused');assert.equal(f.engine.status().recoveryPending,true);assert.equal(f.engine.status().reason,'source_recovery_wait');assert.equal(f.prepares().length,0);
  f.advance(226);Object.assign(f.context,{ready:true,reason:null,acquisitionGrace:false,proposals:[]});
  await f.engine.tick();assert.equal(f.prepares().length,0);
  f.proposal.id='fresh-after-recovery';f.context.proposals=[f.proposal];await f.engine.tick();assert.equal(f.commits().length,1);
});

test('confirmed old holdings wait for terminal proof and a new forecast without resetting Auto intent or expenses',async()=>{
  const f=fixture();f.proposal.quantity=1;await f.engine.arm(LIMITS);await f.engine.tick();const before=f.engine.status();
  f.advance(840000);const at=new Date(BASE+840000).toISOString();
  Object.assign(f.context,{roundKey:'round-2',roundEnd:'2026-11-16T01:30:00.000Z',elapsedRounds:2,ready:false,reason:'settlement_pending',
    settlementWait:true,settlementContextReady:true,proposals:[],runningCostEstimate:{status:'assumed',value:2,roundStart:at,asOf:at}});
  Object.assign(f.context.privateReply.snapshot,{observedAt:at,position:{state:'none'},previousRounds:[{roundKey:'round-1',status:'settlement_pending',orderKind:'FILLED',identityVerified:true}]});
  f.context.privateReply.snapshot.binding.roundKey='round-2';f.context.privateReply.order={kind:'IDLE'};
  await f.engine.tick();assert.equal(f.engine.status().state,'armed');assert.equal(f.engine.status().reason,'settlement_pending');
  assert.equal(f.engine.status().settlementWaiting,true);assert.equal(f.engine.status().progress.spentCents,before.progress.spentCents);assert.equal(f.commits().length,1);
  f.context.privateReply.snapshot.previousRounds=[];Object.assign(f.context,{settlementWait:false,reason:'forecast_unavailable_or_changed'});
  await f.engine.tick();assert.equal(f.engine.status().state,'armed');assert.equal(f.engine.status().reason,'settlement_forecast_wait');assert.equal(f.commits().length,1);
  Object.assign(f.proposal,{id:'next-round-fresh',roundKey:'round-2',inputAsOf:at,expiresAt:new Date(BASE+850000).toISOString()});
  Object.assign(f.context,{ready:true,reason:null,proposals:[f.proposal]});await f.engine.tick();
  assert.equal(f.engine.status().state,'armed');assert.equal(f.engine.status().settlementWaiting,false);assert.equal(f.commits().length,2);
  assert.equal(f.engine.status().progress.spentCents,92);assert.equal(f.engine.status().limits.roundLimit,before.limits.roundLimit);
});

test('settlement waiting never absorbs uncertain orders, changed sessions, Stop or an expired deadline',async()=>{
  for(const fault of ['unknown','pending','partial','submitting','native_unknown','session','stop','deadline']){
    const f=fixture();await f.engine.arm(LIMITS);Object.assign(f.context,{ready:false,reason:'settlement_pending',settlementWait:true,settlementContextReady:true});
    f.context.privateReply.snapshot.previousRounds=[{roundKey:'previous',status:'settlement_pending',orderKind:'FILLED',identityVerified:true}];
    if(['unknown','pending','partial','submitting'].includes(fault))f.context.privateReply.snapshot.previousRounds[0].orderKind={unknown:'UNKNOWN',pending:'PENDING',partial:'PARTIALLY_FILLED',submitting:'SUBMITTING'}[fault];
    if(fault==='native_unknown')f.context.privateReply.snapshot.orders.state='unknown';
    if(fault==='session')f.context.sessionId='new-session';if(fault==='stop')f.engine.disarm();
    if(fault==='deadline')f.advance(3*60*60000);
    await f.engine.tick();assert.notEqual(f.engine.status().state,'armed',fault);assert.equal(f.prepares().length,0,fault);
  }
});

test('acquisition recovery cannot revive Stop or a new document and it expires at the session deadline',async()=>{
  for(const failure of ['stopped','document','expired']){
    const f=fixture();await f.engine.arm({...LIMITS,roundLimit:1});
    Object.assign(f.context,{ready:false,acquisitionGrace:true,recoveryDeadline:new Date(BASE+5000).toISOString()});
    if(failure==='stopped')f.engine.disarm();
    if(failure==='document')f.context.privateReply.snapshot.binding.documentId='other';
    if(failure==='expired')f.advance(840000);
    await f.engine.tick();assert.notEqual(f.engine.status().state,'armed');assert.equal(f.commits().length,0);
  }
});

test('source recovery invalidates an in-flight review even when freshness returns before PREPARE resolves',async()=>{
  const f=fixture();let finish;f.prepare(()=>new Promise(resolve=>{finish=resolve;}));await f.engine.arm(LIMITS);
  const pending=f.engine.tick();for(let i=0;i<8&&!finish;i++)await Promise.resolve();assert.ok(finish);
  f.engine.pauseRecovery();assert.equal(f.engine.status().recoveryPending,true);finish();await pending;
  assert.equal(f.commits().length,0);assert.equal(f.engine.status().recoveryPending,true);
});
test('entry budget includes the close reserve and entry caps never obstruct that one close',async()=>{
  const f=fixture();await f.engine.arm({...LIMITS,maxSpendCents:90,maxContracts:2,maxOrders:1,maxPriceCents:40,maxContractsPerCycle:2});
  await f.engine.tick();assert.equal(f.engine.status().progress.spentCents,90);
  f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:2};
  Object.assign(f.proposal,{id:'close-decision',action:'CLOSE',probability:.1,scenarioEdgeCents:38,limits:{recommendedCents:50}});
  await f.engine.tick();assert.equal(f.commits().length,2);assert.equal(f.engine.status().state,'armed');
  assert.equal(f.engine.status().progress.spentCents,90);assert.equal(f.engine.status().progress.contracts,2);
  f.proposal.id='another-close';await f.engine.tick();assert.equal(f.commits().length,2);
  f.context.privateReply.snapshot.position={state:'none'};
  Object.assign(f.proposal,{id:'another-entry',action:'BUY',probability:.8,limits:{recommendedCents:40}});
  await f.engine.tick();assert.equal(f.commits().length,2);assert.equal(f.engine.status().state,'completed');assert.equal(f.engine.status().reason,'spending_limit_reached');
});
test('only the next matching quarter permits another entry and rearming does not reset the cycle cap',async()=>{
  const f=fixture();await f.engine.arm(LIMITS);await f.engine.tick();
  f.engine.disarm();await f.engine.arm(LIMITS);f.proposal.id='second-entry';await f.engine.tick();assert.equal(f.commits().length,1);
  f.advance(840000);const at=new Date(BASE+840000).toISOString();
  Object.assign(f.context,{roundKey:'round-2',roundEnd:'2026-11-16T01:30:00.000Z',elapsedRounds:2,
    runningCostEstimate:{status:'assumed',value:2,roundStart:at,asOf:at}});
  Object.assign(f.context.privateReply.snapshot,{observedAt:at});f.context.privateReply.snapshot.binding.roundKey='round-2';
  Object.assign(f.proposal,{roundKey:'round-2',id:'next-quarter-entry',inputAsOf:at,expiresAt:new Date(BASE+850000).toISOString()});
  await f.engine.tick();assert.equal(f.commits().length,2);assert.equal(f.engine.status().progress.elapsedRounds,2);
});
test('Buy more increases an existing episode only within the per-cycle contract cap',async()=>{
  const f=fixture();f.proposal.quantity=1;await f.engine.arm({...LIMITS,maxContractsPerCycle:2});await f.engine.tick();
  f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
  Object.assign(f.proposal,{id:'add-one',action:'BUY_MORE'});await f.engine.tick();assert.equal(f.commits().length,2);
  assert.equal(f.engine.status().progress.spentCents,90);f.proposal.id='add-excess';await f.engine.tick();assert.equal(f.commits().length,2);
});
test('an unaffordable addition preserves held management and a later close',async()=>{
  const f=fixture();f.proposal.quantity=1;await f.engine.arm({...LIMITS,maxSpendCents:100,maxContractsPerCycle:2});await f.engine.tick();
  f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
  Object.assign(f.proposal,{id:'expensive-addition',action:'BUY_MORE',probability:.95,limits:{recommendedCents:60}});
  await f.engine.tick();assert.equal(f.engine.status().state,'armed');assert.equal(f.engine.status().reason,'spending_limit_reached');
  assert.equal(f.commits().length,1);assert.equal(f.prepares().length,1);assert.equal(f.completed(),0);
  Object.assign(f.proposal,{id:'affordable-close',action:'CLOSE',probability:.1,limits:{recommendedCents:60}});
  await f.engine.tick();assert.equal(f.commits().length,2);assert.equal(f.engine.status().progress.spentCents,46);assert.equal(f.completed(),0);
});
test('duplicate ticks and a consumed proposal produce exactly one commit with conservative spending',async()=>{
  const f=fixture();await f.engine.arm(LIMITS);await Promise.all([f.engine.tick(),f.engine.tick()]);
  assert.equal(f.commits().length,1);assert.equal(f.engine.status().state,'armed');
  assert.deepEqual(f.engine.status().progress,{spentCents:90,reservedCents:0,contracts:2,submittedOrders:1,elapsedRounds:1});
  await f.engine.tick();assert.equal(f.commits().length,1);assert.equal(f.engine.status().reason,'pending_next_cycle');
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
  const tick=f.engine.tick();while(!release)await Promise.resolve();assert.equal(f.engine.status().progress.reservedCents,90);
  f.engine.disarm('user_disarmed');release({order:{kind:'FILLED'}});await tick;
  assert.equal(f.engine.status().state,'disarmed');assert.equal(f.engine.status().progress.spentCents,90);assert.equal(f.commits().length,1);
});
test('unknown or lost commit outcome pauses, reports only round identity, and cannot retry',async()=>{
  for(const outcome of [()=>({order:{kind:'UNKNOWN'}}),()=>{throw Error('PRIVATE_CANARY');}]){
    const f=fixture();f.commit(outcome);await f.engine.arm(LIMITS);await f.engine.tick();await f.engine.tick();
    assert.equal(f.engine.status().state,'paused');assert.equal(f.engine.status().reason,'execution_uncertain');assert.equal(f.commits().length,1);
    assert.deepEqual(f.issues,[{roundKey:'round-1'}]);assert.equal(f.engine.status().progress.spentCents,90);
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
  await f.engine.tick();assert.equal(f.commits().length,1);assert.equal(f.engine.status().progress.spentCents,90);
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
  await f.engine.tick();assert.equal(f.engine.status().state,'armed');await f.engine.tick();assert.equal(f.commits().length,1);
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
test('a large declared Jev allowance is reserved without becoming a trading profitability veto',async()=>{
  const f=fixture();await f.engine.arm({...LIMITS,runningCostCentsPerOrder:80});await f.engine.tick();
  assert.equal(f.commits().length,1);assert.equal(f.engine.status().progress.spentCents,168);
});
test('gross spend, contract and order ceilings count every attempted submission without recycling credits',async()=>{
  for(const [changes,reason]of [[{maxSpendCents:82},'spending_limit_reached'],[{maxContracts:1},'entry_limit_reached']]){
    const f=fixture();await f.engine.arm({...LIMITS,...changes});await f.engine.tick();assert.equal(f.commits().length,0);assert.equal(f.engine.status().reason,reason);
  }
  const f=fixture();await f.engine.arm({...LIMITS,maxOrders:1});await f.engine.tick();assert.equal(f.engine.status().state,'armed');await f.engine.tick();assert.equal(f.commits().length,1);
});
test('close uses incremental hold-versus-exit value and charges expenses without credit recycling',async()=>{
  const f=fixture();Object.assign(f.proposal,{action:'CLOSE',probability:.1,scenarioEdgeCents:28});
  f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:2};
  await f.engine.arm(LIMITS);await f.engine.tick();assert.equal(f.commits().length,1);assert.equal(f.engine.status().progress.spentCents,4);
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
test('unknown, mismatched or changed Jev expense does not veto a profitable trading edge inside the reserved budget',async()=>{
  for(const cost of [null,{status:'unknown',value:2,roundStart:'2026-11-16T01:00:00Z',asOf:'2026-11-16T01:00:00Z'},
    {status:'assumed',value:2,roundStart:'2026-11-16T00:45:00Z',asOf:'2026-11-16T00:45:00Z'}]){
    const f=fixture();f.context.runningCostEstimate=cost;await f.engine.arm(LIMITS);await f.engine.tick();assert.equal(f.prepares().length,1);assert.equal(f.commits().length,1);
  }
  for(const change of [c=>c.runningCostEstimate=null,c=>c.runningCostEstimate.value=100]){
    const f=fixture();let reads=0;f.read(()=>{if(++reads===3)change(f.context);});
    await f.engine.arm(LIMITS);await f.engine.tick();assert.equal(f.prepares().length,1);assert.equal(f.commits().length,1);
  }
});
test('a positive after-trading-fees edge may enter when Jev makes its all-in projection negative',async()=>{
  const f=fixture();Object.assign(f.proposal,{quantity:1,probability:.8,limits:{recommendedCents:75},entryTradingNetCents:1,entryPlanningNetCents:-1});
  await f.engine.arm({...LIMITS,runningCostCentsPerOrder:0});await f.engine.tick();
  assert.equal(f.commits().length,1);assert.equal(f.engine.status().progress.spentCents,81);
});

test('native fee changes veto negative trading net and verified zero fees remain zero for profitability',async()=>{
  for(const fees of [0,2,3,4]){
    const f=fixture();Object.assign(f.proposal,{quantity:1,probability:.9,limits:{recommendedCents:85},entryTradingNetCents:1});f.fees(fees);
    await f.engine.arm(LIMITS);await f.engine.tick();assert.equal(f.commits().length,fees>=3?0:1);
    if(fees>=3)assert.equal(f.engine.status().reason,'reviewed_edge_not_positive');
  }
});
test('loss-reducing close uses incremental exit cost without charging sunk round cost again',async()=>{
  const f=fixture();Object.assign(f.proposal,{action:'CLOSE',probability:.1,scenarioEdgeCents:28});
  f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:2,averageEntryCents:80};
  f.context.runningCostEstimate=null;
  await f.engine.arm({...LIMITS,runningCostCentsPerOrder:1000});await f.engine.tick();
  assert.equal(f.commits().length,1);assert.equal(f.engine.status().progress.spentCents,4);
});
test('inactive public quote state is explicit and never prepares an automatic order',async()=>{
  const f=fixture();f.proposal.quoteStateVerified=false;await f.engine.arm(LIMITS);await f.engine.tick();
  assert.equal(f.engine.status().reason,'quote_state_unverified');assert.equal(f.prepares().length,0);assert.equal(f.commits().length,0);
});
test('post-review settlement fee reserve uses the newest declared per-contract amount',async()=>{
  const f=fixture();let reads=0;
  f.read(()=>{if(++reads===3)f.context.settlementFeeCents=40;});
  await f.engine.arm(LIMITS);await f.engine.tick();
  assert.equal(f.prepares().length,1);assert.equal(f.commits().length,0);assert.equal(f.engine.status().reason,'reviewed_edge_not_positive');
});
