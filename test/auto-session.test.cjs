'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {create}=require('../extension/auto-session.js');
const BASE=Date.parse('2026-11-16T01:01:00.000Z');
const LIMITS={maxSpendCents:1000,maxContracts:10,maxOrders:10,minRating:7,roundLimit:10,runningCostCentsPerOrder:1};
function engineFixture(executionOptions={},replyTransform=reply=>reply){
  let now=BASE,prepareHook=null,commitHook=null,readHook=null,cancelHook=null,pauseHook=null,completed=0,reviewFees=2;const events=[],issues=[];
  const binding={tabId:1,documentId:'document',collectorCommandId:1,roundKey:'round-1',sourceUrl:'https://robinhood.com/events/synthetic',contractFingerprint:'terms'};
  const proposal={...binding,id:'decision-1',action:'BUY',side:'YES',eligibilityScope:'verified-private-context',validFrom:BASE,get validUntil(){return Date.parse(this.expiresAt);},eligible:true,publicInputsReady:true,entryTradingNetCents:72,entryPlanningNetCents:70,quantity:2,limits:{recommendedCents:40},probability:.8,
    strength:9,scenarioEdgeCents:38,expiresAt:new Date(BASE+30000).toISOString(),inputFingerprint:'input',inputAsOf:new Date(BASE).toISOString(),sizing:{settingsFingerprint:'size'}};
  const context={ready:true,reason:null,sessionId:'session',roundKey:'round-1',roundEnd:'2026-11-16T01:15:00.000Z',sessionDeadline:'2026-11-16T03:30:00.000Z',
    elapsedRounds:1,roundLimit:10,sizingFingerprint:'size',proposals:[proposal],
    runningCostEstimate:{status:'assumed',value:2,roundStart:'2026-11-16T01:00:00.000Z',asOf:'2026-11-16T01:00:00.000Z'},
    privateReply:{snapshot:{observedAt:new Date(now).toISOString(),binding,position:{state:'none'},orders:{state:'known',submissionPendingQuantity:0,
      pendingEntryQuantity:0,pendingCloseQuantity:0,filledEntryQuantity:0,filledCloseQuantity:0}},order:{kind:'IDLE'},status:{kind:'OFF'}}};
  const review=()=>({id:'review-1',verified:true,binding:structuredClone(binding),action:proposal.action,side:proposal.side,quantity:proposal.quantity,
    limitCents:proposal.limits.recommendedCents,feesCents:reviewFees,timeInForce:'Good till date',expiration:'End of event',preparedAt:new Date(now).toISOString()});
  const engine=create({...executionOptions,now:()=>now,onComplete:()=>completed++,read:async()=>{if(readHook)await readHook();return structuredClone(context);},reportIssue:value=>issues.push(value),
    request:async(event,p,extra,registerAbort)=>{events.push({event,p,extra});
      if(event==='PREPARE'){if(prepareHook)await prepareHook();context.privateReply.order={kind:'REVIEW_READY',review:review()};return replyTransform(structuredClone(context.privateReply),event,extra);}
      if(event==='PREPARE_CANCEL'&&cancelHook)return replyTransform(await cancelHook(extra),event,extra);
      if(event==='PAUSE'&&pauseHook)pauseHook(extra);
      if(event==='COMMIT'){if(commitHook)return replyTransform(await commitHook(extra,registerAbort),event,extra);context.privateReply.order={kind:'FILLED'};return replyTransform(structuredClone(context.privateReply),event,extra);}
      return replyTransform({order:{kind:'PAUSED'}},event,extra);
    }});
  return {engine,events,issues,context,proposal,completed:()=>completed,advance:ms=>now+=ms,
    prepare:fn=>prepareHook=fn,commit:fn=>commitHook=fn,read:fn=>readHook=fn,cancel:fn=>cancelHook=fn,pause:fn=>pauseHook=fn,fees:value=>reviewFees=value,
    commits:()=>events.filter(e=>e.event==='COMMIT'),prepares:()=>events.filter(e=>e.event==='PREPARE')};
}
function managedFixture(replyTransform){return engineFixture({executionPolicy:'managed'},replyTransform);}

test('Auto publishes the evaluated entry score and frozen threshold for the same market',async()=>{
  const f=engineFixture();f.context.instrumentId='market-instrument';
  await f.engine.arm({...LIMITS,minRating:10});
  const blocked=await f.engine.tick();
  assert.deepEqual(blocked.entryEvaluation,{
    roundKey:'round-1',contractFingerprint:'terms',instrumentId:'market-instrument',
    evaluatedAt:BASE,expiresAt:BASE+3000,minRating:10,state:'evaluated',selectedSide:null,
    sides:{YES:{score:9,blocker:'strength_below_entry_threshold'},NO:{score:null,blocker:'proposal_unavailable'}}
  });
  assert.equal(f.prepares().length,0);
  f.advance(3000);
  assert.equal(f.engine.status().entryEvaluation,undefined);
  Object.assign(f.proposal,{strength:10,probability:.78,entryTradingNetCents:70});
  const accepted=await f.engine.tick();
  assert.equal(accepted.entryEvaluation.selectedSide,'YES');
  assert.deepEqual(accepted.entryEvaluation.sides.YES,{score:10,blocker:null});
  assert.equal(f.commits().length,1);
  const again=await f.engine.tick();
  assert.equal(again.entryEvaluation.selectedSide,null);
  assert.equal(again.entryEvaluation.sides.YES.blocker,'entry_already_attempted');
  assert.equal(f.commits().length,1);
  assert.equal(f.engine.disarm().entryEvaluation,undefined);
});

test('only the original prior ticket may wait for the adjacent verified market; no order leaves during the wait',async()=>{
  for(const fault of ['none','different document','outside grace','unverified successor','changed countdown','in flight']){
    const f=engineFixture();await f.engine.arm(LIMITS);const before=f.context.roundEnd;
    const elapsed=840000+(fault==='outside grace'?120000:1000);f.advance(elapsed);
    Object.assign(f.context,{verifiedSuccessorTicketWait:fault!=='unverified successor',ready:false,reason:'private_state_unverified',
      roundKey:'round-2',roundEnd:new Date(Date.parse(before)+900000).toISOString(),elapsedRounds:2});
    if(fault==='changed countdown')f.context.sessionDeadline=new Date(Date.parse(f.context.sessionDeadline)+900000).toISOString();
    if(fault==='different document')f.context.privateReply.snapshot.binding.documentId='other-owned-document';
    if(fault==='in flight')f.context.privateReply.order={kind:'SUBMITTING'};
    const waited=await f.engine.tick();assert.equal(f.prepares().length,0,fault);assert.equal(f.commits().length,0,fault);
    if(fault!=='none'){assert.notEqual(waited.reason,'successor_ticket_pending',fault);continue;}
    assert.equal(waited.state,'armed');assert.equal(waited.reason,'successor_ticket_pending');
    const stamp=new Date(BASE+elapsed).toISOString();Object.assign(f.context,{ready:true,reason:null,verifiedSuccessorTicketWait:false});
    Object.assign(f.context.privateReply.snapshot.binding,{roundKey:'round-2'});f.context.privateReply.snapshot.observedAt=stamp;
    Object.assign(f.proposal,{id:'new-second',roundKey:'round-2',side:'NO',inputAsOf:stamp,expiresAt:new Date(BASE+elapsed+30000).toISOString()});
    await f.engine.tick();assert.equal(f.commits().length,1);assert.equal(f.commits()[0].p.side,'NO');
    await f.engine.tick();assert.equal(f.commits().length,1);
  }
});

for(const side of ['YES','NO'])test('LIVE EV armed Auto uses a saved trigger after verified rollover / '+side,async()=>{
  const f=engineFixture();
  await f.engine.arm({...LIMITS,minRating:10});
  assert.equal((await f.engine.tick()).entryEvaluation.sides.YES.blocker,'strength_below_entry_threshold');
  const elapsed=841000,stamp=new Date(BASE+elapsed).toISOString();
  f.advance(elapsed);
  Object.assign(f.context,{verifiedSuccessorTicketWait:true,ready:false,reason:'private_state_unverified',
    roundKey:'round-2',roundEnd:'2026-11-16T01:30:00.000Z',elapsedRounds:2});
  assert.equal((await f.engine.tick()).reason,'successor_ticket_pending');
  f.engine.setEntryRating(9);
  assert.equal(f.engine.status().state,'armed');
  assert.equal(f.engine.status().limits.minRating,9);
  assert.equal((await f.engine.tick()).reason,'successor_ticket_pending');
  assert.equal(f.prepares().length,0);
  Object.assign(f.context,{ready:true,reason:null,verifiedSuccessorTicketWait:false});
  Object.assign(f.context.privateReply.snapshot.binding,{roundKey:'round-2'});
  f.context.privateReply.snapshot.observedAt=stamp;
  Object.assign(f.proposal,{id:'new-second',roundKey:'round-2',side,inputAsOf:stamp,expiresAt:new Date(BASE+elapsed+30000).toISOString()});
  const status=await f.engine.tick();
  assert.equal(status.entryEvaluation.minRating,9);
  assert.equal(status.entryEvaluation.selectedSide,side);
  assert.deepEqual(f.commits().map(({p})=>[p.roundKey,p.side]),[['round-2',side]]);
  await f.engine.tick();
  assert.equal(f.commits().length,1);
});

test('M4 raw default enters one BUY and holds the confirmed position through its original countdown',async()=>{
  const f=engineFixture();f.proposal.quantity=1;f.context.roundLimit=3;
  const deadline=f.context.sessionDeadline;
  await f.engine.arm({...LIMITS,roundLimit:3,maxContractsPerCycle:1});await f.engine.tick();
  assert.equal(f.prepares().length,1);assert.equal(f.commits().length,1);assert.equal(f.commits()[0].p.action,'BUY');assert.equal(f.commits()[0].p.quantity,1);
  f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
  Object.assign(f.proposal,{id:'profitable-close',action:'CLOSE',probability:.1,strength:10});
  await f.engine.tick();await f.engine.tick();
  assert.equal(f.engine.status().state,'armed');assert.equal(f.engine.status().reason,'holding_to_settlement');
  assert.equal(f.prepares().length,1);assert.equal(f.commits().length,1);
  assert.equal(f.context.sessionDeadline,deadline);assert.equal(f.engine.status().limits.roundLimit,3);assert.equal(f.engine.status().progress.contracts,1);
});

test('M4 buy-hold never sells or adds to either side of a user-held position',async()=>{
  for(const executionOptions of [{},{executionPolicy:'buy_hold'}])for(const side of ['YES','NO'])for(const action of ['CLOSE','BUY_MORE']){
    const f=engineFixture(executionOptions);Object.assign(f.proposal,{action,side,strength:10,probability:action==='CLOSE'?.1:.9});
    f.context.privateReply.snapshot.position={state:'held',side,quantity:2,availableCloseQuantity:2};
    await f.engine.arm(LIMITS);await f.engine.tick();
    assert.equal(f.engine.status().state,'armed');assert.equal(f.engine.status().reason,'holding_to_settlement');
    assert.equal(f.prepares().length,0);assert.equal(f.commits().length,0);assert.equal(f.engine.status().progress.spentCents,0);
  }
  const managed=managedFixture();Object.assign(managed.proposal,{action:'CLOSE',probability:.1});
  managed.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:2};
  await managed.engine.arm(LIMITS);await managed.engine.tick();assert.equal(managed.commits().length,1);
});

test('M4 invalid constructor policy cannot arm and a later options mutation cannot enable management',async()=>{
  for(const executionPolicy of [null,'',true,'other',{},[]]){
    const f=engineFixture({executionPolicy});await f.engine.arm(LIMITS);await f.engine.tick();
    assert.equal(f.engine.status().state,'paused');assert.equal(f.engine.status().reason,'automatic_policy_invalid');assert.equal(f.engine.status(f.context).canArm,false);assert.equal(f.events.length,0);
  }
  const options={executionPolicy:'buy_hold'},f=engineFixture(options);options.executionPolicy='managed';
  Object.assign(f.proposal,{action:'CLOSE',probability:.1});f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:2};
  f.context.executionPolicy='managed';await f.engine.arm(LIMITS);await f.engine.tick();assert.equal(f.engine.status().reason,'holding_to_settlement');assert.equal(f.events.length,0);
});

test('M4 a cached CLOSE review cannot arm and a delayed changed review cannot commit',async()=>{
  const cached=engineFixture();cached.context.privateReply.order={kind:'REVIEW_READY',review:{id:'old-close',action:'CLOSE'}};
  await cached.engine.arm(LIMITS);await cached.engine.tick();assert.equal(cached.engine.status().reason,'order_not_idle');assert.equal(cached.events.length,0);
  const f=engineFixture();let afterPrepare=false;f.prepare(()=>{afterPrepare=true;});
  f.read(()=>{if(afterPrepare)f.context.proposals=[{...f.proposal,action:'CLOSE',probability:.1}];});
  await f.engine.arm(LIMITS);await f.engine.tick();assert.equal(f.prepares().length,1);assert.equal(f.commits().length,0);assert.equal(f.engine.status().reason,'proposal_changed');
  const held=engineFixture();let readAfterPrepare=false;held.prepare(()=>{readAfterPrepare=true;});held.read(()=>{
    if(readAfterPrepare)held.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:2};});
  await held.engine.arm(LIMITS);await held.engine.tick();assert.equal(held.prepares().length,1);assert.equal(held.commits().length,0);
  assert.equal(held.engine.status().reason,'holding_to_settlement');
});

test('M4 holding status never masks private uncertainty stale data Stop or an expired session',async()=>{
  for(const [change,expected]of [[f=>{f.context.privateReply.order={kind:'UNKNOWN'};},'execution_uncertain'],
    [f=>{f.context.privateReply.snapshot.observedAt=new Date(BASE-5000).toISOString();},'private_data_stale'],
    [f=>{f.context.privateReply.snapshot.binding.documentId='';},'private_identity_unverified'],
    [f=>{f.context.sessionId='other-session';},'session_changed'],
    [f=>{f.context.ready=false;f.context.reason='fresh_observed_quotes_required';},'fresh_observed_quotes_required'],
    [f=>{f.context.sessionDeadline=new Date(BASE).toISOString();},'session_expired']]){
    const f=engineFixture();await f.engine.arm(LIMITS);f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:2};change(f);
    await f.engine.tick();assert.equal(f.engine.status().reason,expected);assert.equal(f.prepares().length,0);assert.equal(f.commits().length,0);
  }
  const stopped=engineFixture();let release;stopped.prepare(()=>new Promise(resolve=>release=resolve));
  await stopped.engine.arm(LIMITS);const pending=stopped.engine.tick();await new Promise(setImmediate);stopped.engine.disarm('user_stopped');release();await pending;
  assert.equal(stopped.engine.status().state,'disarmed');assert.equal(stopped.commits().length,0);
});

test('M4 default buy-hold preserves recovery identity countdown and the one-entry cycle cap',async()=>{
  const f=engineFixture();f.proposal.quantity=1;f.context.roundLimit=3;
  const deadline=f.context.sessionDeadline;await f.engine.arm({...LIMITS,roundLimit:3,maxContractsPerCycle:1});
  f.context.ready=false;f.context.reason='fresh_observed_quotes_required';f.context.dataRecoveryPending=true;
  await f.engine.tick();assert.equal(f.engine.status().recoveryPending,true);assert.equal(f.prepares().length,0);
  f.context.ready=true;f.context.reason=null;f.context.dataRecoveryPending=false;await f.engine.tick();
  assert.equal(f.engine.status().state,'armed');assert.equal(f.engine.status().recoveryPending,false);assert.equal(f.commits().length,1);
  f.proposal.id='second-buy-same-cycle';await f.engine.tick();assert.equal(f.commits().length,1);assert.equal(f.engine.status().cycle.entryAttempted,true);
  assert.equal(f.engine.status().progress.contracts,1);assert.equal(f.engine.status().limits.roundLimit,3);assert.equal(f.context.sessionDeadline,deadline);
});

test('M4 buy-hold still cancels only its own resting unfilled BUY',async()=>{
  const f=withClock(restingFixture(undefined,{}));await f.engine.arm({...LIMITS,roundLimit:0});await f.engine.tick();
  assert.equal(f.engine.status().reason,'order_pending');f.advance(120000);await f.engine.tick();
  assert.equal(f.events.find(e=>e.event==='PREPARE_CANCEL').extra.orderId,'native');assert.equal(f.commits().at(-1).extra.reviewId,'cancel-review');
  f.settle('CANCELED',0);f.advance(1000);await f.engine.tick();assert.equal(f.engine.status().reason,'order_canceled');assert.equal(f.engine.status().cycle.entryAttempted,false);
});

test('restart is disarmed, explicit limits and fresh known private state are required',async()=>{
  const f=managedFixture();assert.equal(f.engine.status().state,'disarmed');assert.equal(f.engine.status(f.context).canArm,true);
  await f.engine.tick();assert.equal(f.events.length,0);
  await f.engine.arm({...LIMITS,runningCostCentsPerOrder:undefined});assert.equal(f.engine.status().reason,'limits_required');
  f.context.privateReply.snapshot.position={state:'unknown'};await f.engine.arm(LIMITS);assert.equal(f.engine.status().state,'paused');
  assert.equal(f.events.length,0);
});

test('a current positive close below the entry rating threshold still reaches verified commit',async()=>{
  const f=managedFixture();Object.assign(f.proposal,{action:'CLOSE',strength:2,probability:.3,scenarioEdgeCents:4,limits:{recommendedCents:36}});
  f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:2};
  await f.engine.arm(LIMITS);await f.engine.tick();assert.equal(f.commits().length,1);assert.equal(f.commits()[0].p.action,'CLOSE');
  assert.equal(f.commits()[0].p.limits.recommendedCents,36);assert.deepEqual(f.issues,[]);
  const blocked=managedFixture();Object.assign(blocked.proposal,{action:'CLOSE',strength:2,probability:null,scenarioEdgeCents:4,limits:{recommendedCents:36}});
  blocked.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:2};
  await blocked.engine.arm(LIMITS);await blocked.engine.tick();assert.equal(blocked.commits().length,0);
  const expensive=managedFixture();Object.assign(expensive.proposal,{action:'CLOSE',strength:2,probability:.3,scenarioEdgeCents:4,limits:{recommendedCents:36}});
  expensive.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:2};expensive.fees(12);
  await expensive.engine.arm(LIMITS);await expensive.engine.tick();assert.equal(expensive.commits().length,0);
  assert.equal(expensive.engine.status().reason,'reviewed_edge_not_positive');
});
test('an entry cap leaves analysis active for management instead of stopping before a close',async()=>{
  const f=managedFixture();await f.engine.arm({...LIMITS,maxOrders:1});await f.engine.tick();
  await Promise.resolve();assert.equal(f.engine.status().state,'armed');assert.equal(f.completed(),0);
  await f.engine.tick();assert.equal(f.commits().length,1);f.engine.disarm();await Promise.resolve();assert.equal(f.completed(),0);
});

test('an exhausted Unlimited budget completes once only after a fresh known-flat read',async()=>{
  const f=managedFixture();f.proposal.quantity=1;f.context.roundLimit=0;f.context.sessionDeadline=null;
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
    const f=managedFixture();f.proposal.quantity=1;f.context.roundLimit=0;f.context.sessionDeadline=null;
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
    const f=managedFixture();f.proposal.quantity=1;await f.engine.arm({...LIMITS,maxSpendCents:47,runningCostCentsPerOrder:2});await f.engine.tick();
    f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
    Object.assign(f.proposal,{id:'close',action:'CLOSE',probability:.1,limits:{recommendedCents:60}});await f.engine.tick();
    f.context.privateReply.snapshot.position={state:'none'};
    if(fault==='running')f.context.runningCostEstimate=null;else f.context.settlementFeeCents='unknown';
    await f.engine.tick();await Promise.resolve();assert.equal(f.engine.status().state,fault==='running'?'completed':'armed',fault);assert.equal(f.completed(),fault==='running'?1:0,fault);
  }
});

test('same-session acquisition recovery preserves arming but cannot prepare or commit until fresh proposals return',async()=>{
  const f=managedFixture();await f.engine.arm(LIMITS);
  Object.assign(f.context,{ready:false,reason:'fresh_observed_quotes_required',acquisitionGrace:true,recoveryDeadline:new Date(BASE+5000).toISOString()});
  await f.engine.tick();assert.equal(f.engine.status().state,'paused');assert.equal(f.engine.status().recoveryPending,true);assert.equal(f.engine.status().reason,'source_recovery_wait');assert.equal(f.prepares().length,0);
  f.advance(226);Object.assign(f.context,{ready:true,reason:null,acquisitionGrace:false,proposals:[]});
  await f.engine.tick();assert.equal(f.prepares().length,0);
  f.proposal.id='fresh-after-recovery';f.context.proposals=[f.proposal];await f.engine.tick();assert.equal(f.commits().length,1);
});

test('Auto recovery waits on an expired passive READ and needs a fresh ticket on the original binding',async()=>{
  for(const fault of ['none','changed ticket','changed instrument','stop','deadline']){
    const f=engineFixture();f.context.instrumentId='market-1';
    await f.engine.arm({...LIMITS,minRating:10});
    f.engine.pauseRecovery();
    const original=f.context.privateReply,deadline=f.context.sessionDeadline;
    f.advance(3000);
    Object.assign(f.context,{ready:false,reason:'private_state_unverified',
      privateReply:{status:{kind:'UNKNOWN',reason:'private_read_unavailable'}}});
    const waiting=await f.engine.tick();
    assert.deepEqual([waiting.state,waiting.reason,waiting.recoveryPending],['paused','source_recovery_wait',true]);
    assert.equal(f.prepares().length,0);
    if(fault==='stop')f.engine.disarm();
    if(fault==='deadline')f.advance(Date.parse(deadline)-BASE-3000);
    if(fault==='changed ticket')original.snapshot.binding.documentId='another-document';
    if(fault==='changed instrument')f.context.instrumentId='market-2';
    Object.assign(f.context,{ready:true,reason:null,privateReply:original});
    const after=await f.engine.tick();
    assert.equal(after.state,{none:'armed','changed ticket':'paused','changed instrument':'paused',stop:'disarmed',deadline:'completed'}[fault],fault);
    if(fault.startsWith('changed'))assert.equal(after.reason,'current_market_unverified');
    if(fault==='none')assert.equal(after.entryEvaluation.sides.YES.blocker,'strength_below_entry_threshold');
    assert.equal(after.recoveryPending,false);assert.equal(after.limits.roundLimit,10);
    assert.equal(f.prepares().length,0);assert.equal(f.commits().length,0);
  }
});

test('Auto recovery refuses a passive READ wait on conflicting identity, safety or execution evidence',async()=>{
  for(const fault of ['not recovering','other status','safety','session','instrument','sizing','round','clock','UNKNOWN','SUBMITTING','ledger','snapshot']){
    const f=engineFixture();f.context.instrumentId='market-1';
    await f.engine.arm(LIMITS);
    if(fault!=='not recovering')f.engine.pauseRecovery();
    const original=f.context.privateReply;
    Object.assign(f.context,{ready:false,reason:'private_state_unverified',
      privateReply:{status:{kind:'UNKNOWN',reason:'private_read_unavailable'}}});
    if(fault==='other status')f.context.privateReply.status.reason='unverified';
    if(fault==='safety')f.context.reason='jev_or_safety_paused';
    if(fault==='session')f.context.sessionId='another-session';
    if(fault==='instrument')f.context.instrumentId='market-2';
    if(fault==='sizing')f.context.sizingFingerprint='changed';
    if(fault==='round')f.context.roundKey='changed';
    if(fault==='clock')f.advance(-1);
    if(fault==='UNKNOWN'||fault==='SUBMITTING')f.context.privateReply.order={kind:fault};
    if(fault==='ledger')f.context.privateReply.executionBook={reason:'own_submission_unresolved'};
    if(fault==='snapshot')f.context.privateReply.snapshot=original.snapshot;
    const blocked=await f.engine.tick();
    assert.equal(blocked.recoveryPending,false,fault);
    if(['UNKNOWN','SUBMITTING','ledger'].includes(fault))assert.equal(blocked.reason,'execution_uncertain',fault);
    Object.assign(f.context,{ready:true,reason:null,privateReply:original});
    assert.equal((await f.engine.tick()).state,'paused',fault);
    assert.equal(f.prepares().length,0);assert.equal(f.commits().length,0);
  }
});

test('confirmed old holdings wait for terminal proof and a new forecast without resetting Auto intent or expenses',async()=>{
  const f=managedFixture();f.proposal.quantity=1;await f.engine.arm(LIMITS);await f.engine.tick();const before=f.engine.status();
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
    const f=managedFixture();await f.engine.arm(LIMITS);Object.assign(f.context,{ready:false,reason:'settlement_pending',settlementWait:true,settlementContextReady:true});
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
    const f=managedFixture();await f.engine.arm({...LIMITS,roundLimit:1});
    Object.assign(f.context,{ready:false,acquisitionGrace:true,recoveryDeadline:new Date(BASE+5000).toISOString()});
    if(failure==='stopped')f.engine.disarm();
    if(failure==='document')f.context.privateReply.snapshot.binding.documentId='other';
    if(failure==='expired')f.advance(840000);
    await f.engine.tick();assert.notEqual(f.engine.status().state,'armed');assert.equal(f.commits().length,0);
  }
});

test('source recovery invalidates an in-flight review even when freshness returns before PREPARE resolves',async()=>{
  const f=managedFixture();let finish;f.prepare(()=>new Promise(resolve=>{finish=resolve;}));await f.engine.arm(LIMITS);
  const pending=f.engine.tick();for(let i=0;i<8&&!finish;i++)await Promise.resolve();assert.ok(finish);
  f.engine.pauseRecovery();assert.equal(f.engine.status().recoveryPending,true);finish();await pending;
  assert.equal(f.commits().length,0);assert.equal(f.engine.status().recoveryPending,true);
});
test('entry budget includes the close reserve and entry caps never obstruct that one close',async()=>{
  const f=managedFixture();await f.engine.arm({...LIMITS,maxSpendCents:90,maxContracts:2,maxOrders:1,maxPriceCents:40,maxContractsPerCycle:2});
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
  const f=managedFixture();await f.engine.arm(LIMITS);await f.engine.tick();
  f.engine.disarm();await f.engine.arm(LIMITS);f.proposal.id='second-entry';await f.engine.tick();assert.equal(f.commits().length,1);
  f.advance(840000);const at=new Date(BASE+840000).toISOString();
  Object.assign(f.context,{roundKey:'round-2',roundEnd:'2026-11-16T01:30:00.000Z',elapsedRounds:2,
    runningCostEstimate:{status:'assumed',value:2,roundStart:at,asOf:at}});
  Object.assign(f.context.privateReply.snapshot,{observedAt:at});f.context.privateReply.snapshot.binding.roundKey='round-2';
  Object.assign(f.proposal,{roundKey:'round-2',id:'next-quarter-entry',inputAsOf:at,expiresAt:new Date(BASE+850000).toISOString()});
  await f.engine.tick();assert.equal(f.commits().length,2);assert.equal(f.engine.status().progress.elapsedRounds,2);
});
test('Buy more increases an existing episode only within the per-cycle contract cap',async()=>{
  const f=managedFixture();f.proposal.quantity=1;await f.engine.arm({...LIMITS,maxContractsPerCycle:2});await f.engine.tick();
  f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
  Object.assign(f.proposal,{id:'add-one',action:'BUY_MORE'});await f.engine.tick();assert.equal(f.commits().length,2);
  assert.equal(f.engine.status().progress.spentCents,90);f.proposal.id='add-excess';await f.engine.tick();assert.equal(f.commits().length,2);
});
test('an unaffordable addition preserves held management and a later close',async()=>{
  const f=managedFixture();f.proposal.quantity=1;await f.engine.arm({...LIMITS,maxSpendCents:100,maxContractsPerCycle:2});await f.engine.tick();
  f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
  Object.assign(f.proposal,{id:'expensive-addition',action:'BUY_MORE',probability:.95,limits:{recommendedCents:60}});
  await f.engine.tick();assert.equal(f.engine.status().state,'armed');assert.equal(f.engine.status().reason,'spending_limit_reached');
  assert.equal(f.commits().length,1);assert.equal(f.prepares().length,1);assert.equal(f.completed(),0);
  Object.assign(f.proposal,{id:'affordable-close',action:'CLOSE',probability:.1,limits:{recommendedCents:60}});
  await f.engine.tick();assert.equal(f.commits().length,2);assert.equal(f.engine.status().progress.spentCents,46);assert.equal(f.completed(),0);
});
test('duplicate ticks and a consumed proposal produce exactly one commit with conservative spending',async()=>{
  const f=managedFixture();await f.engine.arm(LIMITS);await Promise.all([f.engine.tick(),f.engine.tick()]);
  assert.equal(f.commits().length,1);assert.equal(f.engine.status().state,'armed');
  assert.equal(f.engine.status().lastSubmissionStage,'filled_receipt');
  assert.deepEqual(f.engine.status().progress,{spentCents:90,reservedCents:0,contracts:2,submittedOrders:1,elapsedRounds:1});
  await f.engine.tick();assert.equal(f.commits().length,1);assert.equal(f.engine.status().reason,'pending_next_cycle');
});
test('bounded normal rollover waits without revoking an armed session and resumes only on fresh next-round context',async()=>{
  const f=managedFixture();f.context.proposals=[];await f.engine.arm(LIMITS);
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
  const f=managedFixture();let release;f.prepare(()=>new Promise(resolve=>release=resolve));await f.engine.arm(LIMITS);
  const tick=f.engine.tick();while(!release)await Promise.resolve();f.engine.disarm('user_disarmed');release();await tick;
  assert.equal(f.commits().length,0);assert.equal(f.engine.status().state,'disarmed');assert.ok(f.events.some(e=>e.event==='PAUSE'));
});
test('disarm during submission retains its cost and never rearms on a late fill',async()=>{
  const f=managedFixture();let release;f.commit(()=>new Promise(resolve=>release=resolve));await f.engine.arm(LIMITS);
  const tick=f.engine.tick();while(!release)await Promise.resolve();assert.equal(f.engine.status().progress.reservedCents,90);
  f.engine.disarm('user_disarmed');release({order:{kind:'FILLED'}});await tick;
  assert.equal(f.engine.status().state,'disarmed');assert.equal(f.engine.status().progress.spentCents,90);assert.equal(f.commits().length,1);
});
test('unknown or lost commit outcome pauses, reports only round identity, and cannot retry',async()=>{
  for(const outcome of [()=>({order:{kind:'UNKNOWN'}}),()=>{throw Error('PRIVATE_CANARY');}]){
    const f=managedFixture();f.commit(outcome);await f.engine.arm(LIMITS);await f.engine.tick();await f.engine.tick();
    assert.equal(f.engine.status().state,'paused');assert.equal(f.engine.status().reason,'execution_uncertain');assert.equal(f.commits().length,1);
    assert.deepEqual(f.issues,[{roundKey:'round-1'}]);assert.equal(f.engine.status().progress.spentCents,90);
    assert.doesNotMatch(JSON.stringify(f.engine.status())+JSON.stringify(f.issues),/PRIVATE_CANARY/);
  }
});

function ownedRolloverFixture(){
  const f=withClock(engineFixture()),limits={...LIMITS,minRating:9,roundLimit:2};
  const marker={attemptId:'attempt-owned-1',runId:'run-owned-1',roundKey:'round-1',
    windowStart:'2026-11-16T01:00:00.000Z',windowEnd:'2026-11-16T01:15:00.000Z'};
  const successor={roundKey:'round-2',start:marker.windowEnd,end:'2026-11-16T01:30:00.000Z',
    exchangeContractId:'contract-2'};
  Object.assign(f.context,{roundLimit:2,sessionDeadline:successor.end});
  f.proposal.probability=.84;
  const unknown={order:{kind:'UNKNOWN',reason:'own_submission_unresolved'},ownedRolloverHold:marker,
    executionBook:{state:'blocked',scope:'app-owned-entry',reason:'own_submission_unresolved',currentRound:{roundKey:marker.roundKey}}};
  f.commit(()=>unknown);
  const next=(strength=9,delay=2000)=>{
    f.advance(Date.parse(successor.start)+delay-f.now());
    const at=new Date(f.now()).toISOString();
    Object.assign(f.context,{roundKey:successor.roundKey,roundEnd:successor.end,elapsedRounds:2,
      runningCostEstimate:{status:'assumed',value:2,roundStart:successor.start,asOf:at}});
    f.context.privateReply.order={kind:'IDLE'};
    f.context.privateReply.snapshot.binding.roundKey=successor.roundKey;
    Object.assign(f.proposal,{id:'next-market-entry',roundKey:successor.roundKey,side:'NO',strength,inputAsOf:at,
      expiresAt:new Date(f.now()+30000).toISOString()});
  };
  return {...f,limits,marker,successor,unknown,next};
}

test('Auto owned rollover preserves the charged run, then applies the same EV trigger in the next market',async()=>{
  const f=ownedRolloverFixture();
  await f.engine.arm(f.limits);await f.engine.tick();
  const hold=f.engine.ownedRolloverHold?.();
  assert.deepEqual(hold,f.marker);
  assert.equal(Object.isFrozen(hold),true);
  assert.equal(f.engine.status().state,'paused');
  assert.deepEqual(f.issues,[{roundKey:'round-1'}]);
  const charged={spentCents:90,reservedCents:0,contracts:2,submittedOrders:1,elapsedRounds:1};
  assert.deepEqual(f.engine.status().progress,charged);
  f.next(8);
  await f.engine.tick();
  assert.equal(f.commits().length,1,'new quotes alone cannot authorize continuation');
  const before=f.events.length;
  assert.equal(f.engine.resumeOwnedRollover(hold,f.successor),true);
  assert.equal(f.engine.status().state,'armed');
  assert.deepEqual(f.engine.status().limits,f.limits);
  assert.deepEqual(f.engine.status().progress,charged);
  assert.equal(f.events.length,before,'resuming does not prepare or submit an order');
  assert.equal(f.engine.ownedRolloverHold(),null);
  assert.equal(f.engine.resumeOwnedRollover(hold,f.successor),false,'the held attempt cannot authorize a second resume');
  f.commit(null);
  await f.engine.tick();
  assert.equal(f.prepares().length,1,'the next market still requires Auto EV 9');
  f.proposal.strength=9;
  await f.engine.tick();
  assert.deepEqual(f.commits().map(({p})=>[p.roundKey,p.side]),[['round-1','YES'],['round-2','NO']]);
  assert.deepEqual(f.engine.status().progress,{spentCents:180,reservedCents:0,contracts:4,submittedOrders:2,elapsedRounds:2});
});

test('Auto at a late verified successor reevaluates EV and never repeats the previous purchase',async()=>{
  const f=ownedRolloverFixture();
  await f.engine.arm(f.limits);await f.engine.tick();
  const hold=f.engine.ownedRolloverHold();
  f.next(8,275000);
  await f.engine.tick();
  assert.equal(f.engine.ownedRolloverHold(),hold);
  assert.equal(f.engine.resumeOwnedRollover(hold,f.successor),true);
  assert.equal(f.engine.resumeOwnedRollover(hold,f.successor),false);
  f.commit(null);
  await f.engine.tick();
  assert.equal(f.commits().length,1);
  f.proposal.strength=9;
  await Promise.all([f.engine.tick(),f.engine.tick()]);
  await f.engine.tick();
  assert.deepEqual(f.commits().map(({p})=>[p.roundKey,p.side]),[['round-1','YES'],['round-2','NO']]);
  assert.equal(f.engine.status().progress.spentCents,180);
});

test('Auto waits for the original ticket to catch up to a late owned successor without dispatching',async()=>{
  for(const fault of ['none','wrong instrument','changed document','wrong round','manual edit','in flight','Stop','deadline']){
    const f=ownedRolloverFixture();
    await f.engine.arm(f.limits);await f.engine.tick();
    const hold=f.engine.ownedRolloverHold();
    f.next(9,268000);
    assert.equal(f.engine.resumeOwnedRollover(hold,f.successor),true);
    f.commit(null);
    Object.assign(f.context,{instrumentId:f.successor.exchangeContractId,verifiedSuccessorTicketWait:true,ready:false,reason:'private_state_unverified'});
    const reply=f.context.privateReply;
    reply.snapshot.binding.roundKey=f.marker.roundKey;
    if(fault==='wrong instrument')f.context.instrumentId='other';
    if(fault==='changed document')reply.snapshot.binding.documentId='foreign';
    if(fault==='wrong round')f.context.roundKey='other';
    if(fault==='manual edit')reply.status.reason='manual_edit';
    if(fault==='in flight')reply.order.kind='SUBMITTING';
    const waiting=await f.engine.tick();
    assert.equal(f.commits().length,1,fault);assert.equal(f.prepares().length,1,fault);
    if(!['none','Stop','deadline'].includes(fault)){
      assert.notEqual(waiting.reason,'successor_ticket_pending',fault);
      assert.notEqual(waiting.state,'armed',fault);
      continue;
    }
    assert.equal(waiting.reason,'successor_ticket_pending');
    if(fault==='Stop')f.engine.disarm();
    f.next(9,fault==='deadline'?900000:275000);
    Object.assign(f.context,{ready:true,reason:null,verifiedSuccessorTicketWait:false});
    await Promise.all([f.engine.tick(),f.engine.tick()]);
    await f.engine.tick();
    const attempts=f.commits().map(({p})=>[p.roundKey,p.side]);
    assert.deepEqual(attempts,fault==='none'?[['round-1','YES'],['round-2','NO']]:[['round-1','YES']],fault);
  }
});

test('Auto owned rollover rejects foreign, same, skipped, premature, and expired successor evidence',async()=>{
  const f=ownedRolloverFixture();
  await f.engine.arm(f.limits);await f.engine.tick();
  const hold=f.engine.ownedRolloverHold?.();
  assert.deepEqual(hold,f.marker);
  assert.equal(f.engine.resumeOwnedRollover(hold,f.successor),false,'the successor is not yet open');
  f.next();
  assert.equal(f.engine.resumeOwnedRollover({...hold,attemptId:'other-attempt'},f.successor),false);
  for(const successor of [{...f.successor,roundKey:f.marker.roundKey},
    {...f.successor,start:f.successor.end,end:'2026-11-16T01:45:00.000Z'},
    {...f.successor,end:'2026-11-16T01:45:00.000Z'},
    {...f.successor,exchangeContractId:''}]){
    assert.equal(f.engine.resumeOwnedRollover(hold,successor),false,JSON.stringify(successor));
  }
  assert.deepEqual(f.engine.ownedRolloverHold(),f.marker,'invalid evidence did not consume the live hold');
  f.advance(Date.parse(f.context.sessionDeadline)-f.now());
  assert.equal(f.engine.resumeOwnedRollover(hold,f.successor),false);
  await f.engine.tick();
  assert.equal(f.commits().length,1);
  assert.equal(f.engine.status().progress.spentCents,90);
});

test('Auto owned rollover leaves generic UNKNOWN, SUBMITTING, and mismatched ledger evidence terminal',async()=>{
  for(const fault of ['missing marker','submitting','wrong ledger round']){
    const f=ownedRolloverFixture();
    if(fault==='missing marker')delete f.unknown.ownedRolloverHold;
    if(fault==='submitting')f.unknown.order.kind='SUBMITTING';
    if(fault==='wrong ledger round')f.unknown.executionBook.currentRound.roundKey='different-round';
    await f.engine.arm(f.limits);await f.engine.tick();
    assert.equal(f.engine.ownedRolloverHold?.(),null,fault);
    f.next();
    assert.equal(f.engine.resumeOwnedRollover(f.marker,f.successor),false,fault);
    await f.engine.tick();
    assert.equal(f.engine.status().state,'paused',fault);
    assert.equal(f.engine.status().reason,'execution_uncertain',fault);
    assert.equal(f.commits().length,1,fault);
    assert.equal(f.engine.status().progress.spentCents,90,fault);
  }
});

test('Auto owned rollover cannot restore authority after Disarm or a late COMMIT callback',async()=>{
  const held=ownedRolloverFixture();
  await held.engine.arm(held.limits);await held.engine.tick();
  const hold=held.engine.ownedRolloverHold?.();
  assert.deepEqual(hold,held.marker);
  held.engine.disarm('user_disarmed');
  held.next();
  assert.equal(held.engine.ownedRolloverHold(),null);
  assert.equal(held.engine.resumeOwnedRollover(hold,held.successor),false);
  await held.engine.tick();
  assert.equal(held.engine.status().state,'disarmed');
  assert.equal(held.engine.status().progress.spentCents,90);

  const late=ownedRolloverFixture();
  let resolve;
  late.commit(()=>new Promise(done=>{resolve=done;}));
  await late.engine.arm(late.limits);
  const tick=late.engine.tick();
  await new Promise(setImmediate);
  assert.equal(late.engine.status().progress.reservedCents,90);
  late.engine.disarm('user_disarmed');
  resolve(late.unknown);
  await tick;
  late.next();
  assert.equal(late.engine.ownedRolloverHold(),null);
  assert.equal(late.engine.resumeOwnedRollover(late.marker,late.successor),false);
  await late.engine.tick();
  assert.equal(late.engine.status().state,'disarmed');
  assert.equal(late.engine.status().progress.spentCents,90);
  assert.equal(late.commits().length,1);
});
test('verified pending receipt waits without another commit and exact filled receipt continues the same session',async()=>{
  const f=managedFixture();const result={id:'native-order',status:'PENDING',side:'YES',action:'BUY',quantity:2,limitCents:40};
  f.commit(()=>{f.context.privateReply.order={kind:'PENDING',result};return structuredClone(f.context.privateReply);});
  await f.engine.arm(LIMITS);await f.engine.tick();
  assert.equal(f.engine.status().reason,'order_pending');assert.equal(f.engine.status().state,'armed');assert.equal(f.issues.length,0);
  f.context.privateReply.snapshot.orders.pendingEntryQuantity=2;await f.engine.tick();assert.equal(f.commits().length,1);
  f.context.privateReply.order={kind:'FILLED',result:{...result,status:'FILLED'}};f.context.privateReply.snapshot.orders.pendingEntryQuantity=0;
  await f.engine.tick();assert.equal(f.engine.status().state,'armed');assert.equal(f.engine.status().reason,null);assert.equal(f.commits().length,1);
  await f.engine.tick();assert.equal(f.commits().length,1);assert.equal(f.engine.status().progress.spentCents,90);
});
test('unverified or changed pending receipts never retry and report uncertainty',async()=>{
  for(const mutate of [f=>f.context.privateReply.order.result.id='other',f=>f.context.privateReply.order={kind:'UNKNOWN'}]){
    const f=managedFixture();f.commit(()=>{f.context.privateReply.order={kind:'PENDING',result:{id:'native',status:'PENDING',side:'YES',action:'BUY',quantity:2,limitCents:40}};return structuredClone(f.context.privateReply);});
    await f.engine.arm(LIMITS);await f.engine.tick();mutate(f);await f.engine.tick();
    assert.equal(f.engine.status().state,'paused');assert.equal(f.commits().length,1);assert.deepEqual(f.issues,[{roundKey:'round-1'}]);
  }
  const missing=managedFixture();missing.commit(()=>({order:{kind:'PENDING'}}));await missing.engine.arm(LIMITS);await missing.engine.tick();
  assert.equal(missing.engine.status().reason,'execution_uncertain');assert.equal(missing.issues.length,1);
});
test('inactive disarm never pauses a manual native ticket',async()=>{
  const f=managedFixture();f.engine.disarm('jev_paused');f.engine.disarm('observer_disconnected');await Promise.resolve();assert.equal(f.events.length,0);
  await f.engine.arm(LIMITS);f.engine.disarm('user_disarmed');f.engine.disarm('jev_paused');await Promise.resolve();
  assert.equal(f.events.filter(e=>e.event==='PAUSE').length,1);
});
test('zero unlimited rounds keeps finite spend, order and contract caps',async()=>{
  const f=managedFixture();f.context.elapsedRounds=50;f.context.roundLimit=0;f.context.sessionDeadline=null;
  await f.engine.arm({...LIMITS,roundLimit:0,maxOrders:1});assert.equal(f.engine.status().state,'armed');
  await f.engine.tick();assert.equal(f.engine.status().state,'armed');await f.engine.tick();assert.equal(f.commits().length,1);
});
test('Auto YES 23 cent Review rejects a new 29/30 proposal and keeps the unchanged limit otherwise',async()=>{
  for(const changed of [true,false]){
    const f=engineFixture();
    Object.assign(f.proposal,{quantity:1,askCents:23,bidCents:22,limits:{recommendedCents:23}});
    f.commit(()=>({order:{kind:'FILLED'}}));
    f.read(()=>{
      if(changed&&f.context.privateReply.order.kind==='REVIEW_READY')
        Object.assign(f.proposal,{bidCents:29,askCents:30,limits:{recommendedCents:30}});
    });
    await f.engine.arm(LIMITS);
    const status=await f.engine.tick();
    assert.equal(f.prepares()[0].p.limits.recommendedCents,23);
    assert.equal(f.context.privateReply.order.review.limitCents,23);
    if(changed){
      assert.equal(status.reason,'proposal_changed');
      assert.equal(f.commits().length,0);
    }else{
      assert.equal(status.lastSubmissionStage,'filled_receipt');
      assert.equal(f.commits().length,1);
    }
  }
});

test('post-review manual edit, identity, proposal and native fee changes block commit',async()=>{
  // Routine changes discard the review and keep the run armed; authority or identity changes still stop it.
  for(const [change,expected,why] of [
    [c=>c.privateReply.status.reason='manual_edit','paused','manual_edit'],[c=>c.privateReply.snapshot.binding.documentId='new-document','armed','contract_changed'],
    [c=>c.proposals[0].quantity++,'armed','proposal_changed'],[c=>c.privateReply.order.review.feesCents++,'armed','review_changed'],
    [c=>c.privateReply.order.review.limitCents++,'armed','review_changed'],[c=>c.sizingFingerprint='changed','paused','sizing_changed'],
    [c=>c.sessionId='changed','paused','session_changed'],[c=>c.ready=false,'paused','live_inputs_unavailable'],
  ]){
    const f=managedFixture();let reads=0;f.read(()=>{if(++reads===3)change(f.context);});await f.engine.arm(LIMITS);await f.engine.tick();
    assert.equal(f.commits().length,0,why);assert.equal(f.engine.status().state,expected,why);assert.equal(f.engine.status().reason,why);
    if(expected==='armed')assert.ok(f.events.some(e=>e.event==='PAUSE'&&e.extra?.reason===why),'the stale review is discarded: '+why);
  }
});
test('a large declared Jev allowance is reserved without becoming a trading profitability veto',async()=>{
  const f=managedFixture();await f.engine.arm({...LIMITS,runningCostCentsPerOrder:80});await f.engine.tick();
  assert.equal(f.commits().length,1);assert.equal(f.engine.status().progress.spentCents,168);
});
test('gross spend, contract and order ceilings count every attempted submission without recycling credits',async()=>{
  for(const [changes,reason]of [[{maxSpendCents:82},'spending_limit_reached'],[{maxContracts:1},'entry_limit_reached']]){
    const f=managedFixture();await f.engine.arm({...LIMITS,...changes});await f.engine.tick();assert.equal(f.commits().length,0);assert.equal(f.engine.status().reason,reason);
  }
  const f=managedFixture();await f.engine.arm({...LIMITS,maxOrders:1});await f.engine.tick();assert.equal(f.engine.status().state,'armed');await f.engine.tick();assert.equal(f.commits().length,1);
});
test('close uses incremental hold-versus-exit value and charges expenses without credit recycling',async()=>{
  const f=managedFixture();Object.assign(f.proposal,{action:'CLOSE',probability:.1,scenarioEdgeCents:28});
  f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:2};
  await f.engine.arm(LIMITS);await f.engine.tick();assert.equal(f.commits().length,1);assert.equal(f.engine.status().progress.spentCents,4);
});
test('round count is one based and expiry during preparation prevents submission',async()=>{
  const f=managedFixture();await f.engine.arm({...LIMITS,roundLimit:1});await f.engine.tick();assert.equal(f.commits().length,1);
  const expired=managedFixture();expired.prepare(()=>expired.advance(840000));await expired.engine.arm(LIMITS);await expired.engine.tick();
  assert.equal(expired.commits().length,0);assert.equal(expired.engine.status().state,'paused');
  const exceeded=managedFixture();exceeded.context.elapsedRounds=2;await exceeded.engine.arm({...LIMITS,roundLimit:1});assert.equal(exceeded.engine.status().state,'completed');
});
test('stale private data and unavailable probabilities cannot submit',async()=>{
  const f=managedFixture();await f.engine.arm(LIMITS);f.advance(5000);await f.engine.tick();assert.equal(f.engine.status().reason,'private_data_stale');assert.equal(f.prepares().length,0);
  const p=managedFixture();p.proposal.probability=null;await p.engine.arm(LIMITS);await p.engine.tick();assert.equal(p.prepares().length,0);
});
test('unknown, mismatched or changed Jev expense does not veto a profitable trading edge inside the reserved budget',async()=>{
  for(const cost of [null,{status:'unknown',value:2,roundStart:'2026-11-16T01:00:00Z',asOf:'2026-11-16T01:00:00Z'},
    {status:'assumed',value:2,roundStart:'2026-11-16T00:45:00Z',asOf:'2026-11-16T00:45:00Z'}]){
    const f=managedFixture();f.context.runningCostEstimate=cost;await f.engine.arm(LIMITS);await f.engine.tick();assert.equal(f.prepares().length,1);assert.equal(f.commits().length,1);
  }
  for(const change of [c=>c.runningCostEstimate=null,c=>c.runningCostEstimate.value=100]){
    const f=managedFixture();let reads=0;f.read(()=>{if(++reads===3)change(f.context);});
    await f.engine.arm(LIMITS);await f.engine.tick();assert.equal(f.prepares().length,1);assert.equal(f.commits().length,1);
  }
});
for(const action of ['BUY','BUY_MORE'])for(const quantity of [1,3])
test('EDGE '+action+' compares actual fees per contract with the armed Auto threshold x'+quantity,async()=>{
  for(const change of [-1,0,1]){
    const f=managedFixture();
    if(action==='BUY_MORE')f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
    Object.assign(f.proposal,{action,quantity,probability:.5,strength:6,limits:{recommendedCents:36},entryTradingNetCents:10*quantity});
    f.fees(2*quantity+change);
    await f.engine.arm({...LIMITS,minRating:6});
    const status=await f.engine.tick();
    assert.equal(f.prepares().length,1,status.reason);
    assert.equal(f.commits().length,change>0?0:1,'fee change '+change);
    if(change>0){
      assert.equal(status.reason,'strength_below_entry_threshold');
      assert.equal(status.progress.submittedOrders,0);
      assert.equal(status.progress.spentCents,0);
      assert.equal(status.progress.reservedCents,0);
    }
  }
});
for(const [minRating,edge] of [[8,25],[9,30],[10,35]])
for(const side of ['YES','NO'])
for(const quantity of [1,3]){
  test('EV35 Auto uses the exact reviewed EV'+minRating+' floor for '+side+' x'+quantity,async()=>{
    for(const feeIncrease of [-1,0,1]){
      const f=managedFixture();
      Object.assign(f.proposal,{side,quantity,probability:.5,strength:minRating,
        limits:{recommendedCents:46-edge},entryTradingNetCents:edge*quantity});
      f.fees(quantity*2+feeIncrease);
      await f.engine.arm({...LIMITS,minRating});
      const status=await f.engine.tick();
      assert.deepEqual(f.prepares().map(({p})=>[p.side,p.quantity]),[[side,quantity]]);
      assert.equal(f.commits().length,feeIncrease>0?0:1,'actual Review fee increase '+feeIncrease);
      if(feeIncrease>0){
        assert.equal(status.reason,'strength_below_entry_threshold');
        assert.equal(status.progress.submittedOrders,0);
        assert.equal(status.progress.spentCents,0);
        assert.equal(status.progress.reservedCents,0);
      }
    }
  });
}
test('a positive after-trading-fees edge may enter when Jev makes its all-in projection negative',async()=>{
  const f=managedFixture();Object.assign(f.proposal,{quantity:1,probability:.8,limits:{recommendedCents:75},entryTradingNetCents:1,entryPlanningNetCents:-1});
  await f.engine.arm({...LIMITS,minRating:5,runningCostCentsPerOrder:0});await f.engine.tick();
  assert.equal(f.commits().length,1);assert.equal(f.engine.status().progress.spentCents,81);
});

test('native fee changes veto negative trading net and verified zero fees remain zero for profitability',async()=>{
  for(const fees of [0,2,3,4]){
    const f=managedFixture();Object.assign(f.proposal,{quantity:1,probability:.9,limits:{recommendedCents:85},entryTradingNetCents:1});f.fees(fees);
    await f.engine.arm({...LIMITS,minRating:5});await f.engine.tick();assert.equal(f.commits().length,fees>=3?0:1);
    if(fees>=3)assert.equal(f.engine.status().reason,'reviewed_edge_not_positive');
  }
});
test('loss-reducing close uses incremental exit cost without charging sunk round cost again',async()=>{
  const f=managedFixture();Object.assign(f.proposal,{action:'CLOSE',probability:.1,scenarioEdgeCents:28});
  f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:2,averageEntryCents:80};
  f.context.runningCostEstimate=null;
  await f.engine.arm({...LIMITS,runningCostCentsPerOrder:1000});await f.engine.tick();
  assert.equal(f.commits().length,1);assert.equal(f.engine.status().progress.spentCents,4);
});
test('inactive public quote state is explicit and never prepares an automatic order',async()=>{
  const f=managedFixture();f.proposal.quoteStateVerified=false;await f.engine.arm(LIMITS);await f.engine.tick();
  assert.equal(f.engine.status().reason,'quote_state_unverified');assert.equal(f.prepares().length,0);assert.equal(f.commits().length,0);
});
test('post-review settlement fee reserve uses the newest declared per-contract amount',async()=>{
  const f=managedFixture();let reads=0;
  f.read(()=>{if(++reads===3)f.context.settlementFeeCents=40;});
  await f.engine.arm(LIMITS);await f.engine.tick();
  assert.equal(f.prepares().length,1);assert.equal(f.commits().length,0);assert.equal(f.engine.status().reason,'reviewed_edge_not_positive');
});

// #16: routine outcomes keep an Unlimited run armed; #15: resting bids are cancelled; #17: unfilled slots are released.
const nativeOrder=(f,kind,filledQuantity=0)=>({id:'native',status:kind,side:'YES',action:'BUY',quantity:2,limitCents:40,filledQuantity,remainingQuantity:2-filledQuantity});
function restingFixture(replyTransform,executionOptions={executionPolicy:'managed'}){
  const f=engineFixture(executionOptions,replyTransform);f.context.roundLimit=0;f.context.sessionDeadline=null;
  f.commit(extra=>{
    if(extra?.reviewId==='cancel-review'){f.context.privateReply.order={kind:'PENDING',review:{id:'cancel-review',action:'CANCEL'},result:nativeOrder(f,'PENDING')};return structuredClone(f.context.privateReply);}
    f.context.privateReply.order={kind:'PENDING',result:nativeOrder(f,'PENDING')};f.context.privateReply.snapshot.orders.pendingEntryQuantity=2;return structuredClone(f.context.privateReply);
  });
  f.cancel(extra=>{f.context.privateReply.order={kind:'REVIEW_READY',review:{id:'cancel-review',verified:true,action:'CANCEL',orderId:extra.orderId}};return structuredClone(f.context.privateReply);});
  const settle=(kind,filled)=>{f.context.privateReply.order={kind,result:nativeOrder(f,kind,filled)};f.context.privateReply.snapshot.orders.pendingEntryQuantity=0;
    f.context.privateReply.snapshot.observedAt=new Date(BASE+999999).toISOString();};
  return Object.assign(f,{settle});
}
function withClock(f){let at=BASE;const advance=f.advance;f.advance=ms=>{at+=ms;advance(ms);f.context.privateReply.snapshot.observedAt=new Date(at).toISOString();return at;};f.now=()=>at;return f;}

function entryEvidence(f,id,side=f.proposal.side){
  const at=new Date(f.now()).toISOString();
  Object.assign(f.proposal,{id,side,inputAsOf:at,currentQuoteObservedAt:at,expiresAt:new Date(f.now()+30000).toISOString()});
}

for(const side of ['YES','NO']){
  const opposite=side==='YES'?'NO':'YES';
  for(const boundary of ['PREPARE','COMMIT']){
    function misses(remaining=3){
      const f=withClock(engineFixture({},(reply,event)=>{
        if(event!==boundary||remaining===0)return reply;
        remaining--;
        return {order:{kind:'PAUSED',...(boundary==='COMMIT'?{noClickConfirmed:true}:{})}};
      }));
      f.commit(()=>({order:{kind:'FILLED'}}));
      f.pause(()=>{f.context.privateReply.order={kind:'IDLE'};});
      entryEvidence(f,'first',side);
      return f;
    }

    test(`no-submit ${boundary} ${side} can enter on the fourth fresh check`,async()=>{
      const f=misses();
      await f.engine.arm({...LIMITS,maxOrders:1});
      for(let n=1;n<=3;n++){
        const value=await f.engine.tick();
        assert.equal(value.reason,boundary==='PREPARE'?'review_unverified':'submission_not_confirmed');
        assert.equal(value.cycle.entryAttempted,false);
        assert.equal(value.progress.submittedOrders,0);
        assert.equal(value.progress.contracts,0);
        assert.equal(value.progress.reservedCents,0);
        f.advance(10001);
        entryEvidence(f,`fresh-${n}`);
      }
      const filled=await f.engine.tick();
      assert.equal(filled.cycle.entryAttempted,true,filled.reason);
      assert.equal(filled.progress.submittedOrders,1);
      assert.equal(f.commits().at(-1).p.side,side);

      entryEvidence(f,'same-market-other-side',opposite);
      await f.engine.tick();
      assert.equal(f.prepares().length,4,'a fill still consumes both sides of this cycle');
    });

    test(`no-submit ${boundary} ${side} immediately leaves ${opposite} usable`,async()=>{
      const f=misses(1);
      await f.engine.arm(LIMITS);
      await f.engine.tick();
      Object.assign(f.proposal,{id:'opposite',side:opposite});
      const value=await f.engine.tick();
      assert.equal(value.entryEvaluation.selectedSide,opposite,value.reason);
      assert.deepEqual(f.prepares().map(event=>event.p.side),[side,opposite]);
      assert.equal(value.cycle.entryAttempted,true);
      assert.equal(value.progress.submittedOrders,1);
      assert.equal(f.commits().at(-1).p.side,opposite);
    });
  }

  test(`no-submit ${side} waits for advancing evidence and does not replay`,async()=>{
    let miss=true;
    const f=withClock(engineFixture({},(reply,event)=>event==='PREPARE'&&miss
      ?{order:{kind:'PAUSED'}}:reply));
    f.pause(()=>{f.context.privateReply.order={kind:'IDLE'};});
    entryEvidence(f,'first',side);
    await f.engine.arm(LIMITS);
    await f.engine.tick();
    f.advance(10001);
    f.proposal.id='new-id-only';
    miss=false;
    await f.engine.tick();
    assert.equal(f.prepares().length,1);
    f.context.proposals=[];
    await f.engine.tick();
    assert.equal(f.prepares().length,1);
    f.context.proposals=[f.proposal];
    entryEvidence(f,'new-evidence');
    await Promise.all([f.engine.tick(),f.engine.tick()]);
    assert.equal(f.prepares().length,2);
    assert.deepEqual(f.commits().map(event=>event.p.side),[side]);
  });

  test(`no-submit ${side} recovers at rollover only while the same run is armed`,async()=>{
    for(const stopped of [false,true]){
      let miss=true;
      const f=withClock(engineFixture({},(reply,event)=>event==='PREPARE'&&miss
        ?{order:{kind:'PAUSED'}}:reply));
      f.pause(()=>{f.context.privateReply.order={kind:'IDLE'};});
      const end=Date.parse(f.context.roundEnd);
      f.advance(end-f.now()-4000);
      entryEvidence(f,'old-market',side);
      await f.engine.arm(LIMITS);
      await f.engine.tick();
      if(stopped)f.engine.disarm('user_stopped');
      f.advance(5000);
      Object.assign(f.context,{roundKey:'round-2',roundEnd:new Date(end+900000).toISOString(),elapsedRounds:2,
        runningCostEstimate:{status:'assumed',value:2,roundStart:new Date(end).toISOString(),asOf:new Date(end).toISOString()}});
      f.context.privateReply.snapshot.binding.roundKey='round-2';
      f.proposal.roundKey='round-2';
      entryEvidence(f,'new-market');
      miss=false;
      await f.engine.tick();
      assert.deepEqual(f.commits().map(event=>[event.p.side,event.p.roundKey]),stopped?[]:[[side,'round-2']]);
    }
  });
}

test('routine order waits never absorb an uncertain submission or unknown receipt',async()=>{
  for(const [kind,field] of [['IDLE','submissionPendingQuantity'],['UNKNOWN','pendingEntryQuantity'],['SUBMITTING','pendingCloseQuantity']]){
    const f=managedFixture();await f.engine.arm(LIMITS);
    f.context.privateReply.order={kind};f.context.privateReply.snapshot.orders[field]=1;
    await f.engine.tick();assert.equal(f.engine.status().state,'paused');assert.equal(f.engine.status().reason,'execution_uncertain');
    f.context.privateReply.order={kind:'IDLE'};f.context.privateReply.snapshot.orders[field]=0;
    await f.engine.tick();assert.equal(f.engine.status().state,'paused');assert.equal(f.commits().length,0);
  }
  const known=managedFixture();await known.engine.arm(LIMITS);known.context.privateReply.snapshot.orders.pendingEntryQuantity=1;
  await known.engine.tick();assert.equal(known.engine.status().state,'armed');assert.equal(known.engine.status().reason,'order_pending');
  known.context.privateReply.snapshot.orders.pendingEntryQuantity=0;await known.engine.tick();assert.equal(known.commits().length,1);
});

test('explicit execution uncertainty dominates public readiness private freshness and recovery intent',async()=>{
  for(const reason of [null,'fresh_observed_quotes_required','forecast_unavailable_or_changed','automatic_context_unavailable'])
    for(const kind of ['UNKNOWN','SUBMITTING','IDLE'])for(const stale of [false,true]){
      const f=managedFixture();await f.engine.arm(LIMITS);f.context.ready=reason===null;f.context.reason=reason;
      f.context.privateReply.order={kind};if(kind==='IDLE')f.context.privateReply.snapshot.orders.submissionPendingQuantity=1;
      if(stale)f.context.privateReply.snapshot.observedAt=new Date(BASE-6000).toISOString();
      await f.engine.tick();assert.equal(f.engine.status().state,'paused');assert.equal(f.engine.status().reason,'execution_uncertain');
      assert.equal(f.issues.length,1);assert.equal(f.commits().length,0);
      Object.assign(f.context,{ready:true,reason:null});f.context.privateReply.order={kind:'IDLE'};
      Object.assign(f.context.privateReply.snapshot,{observedAt:new Date(BASE).toISOString()});f.context.privateReply.snapshot.orders.submissionPendingQuantity=0;
      await f.engine.tick();assert.equal(f.engine.status().state,'paused');assert.equal(f.commits().length,0);
      await f.engine.arm(LIMITS);await f.engine.tick();assert.equal(f.commits().length,1,'only an explicit fresh arm restores authority');
    }
  const recovering=managedFixture();await recovering.engine.arm(LIMITS);recovering.context.dataRecoveryPending=true;
  recovering.context.privateReply.order={kind:'UNKNOWN'};await recovering.engine.tick();
  assert.equal(recovering.engine.status().reason,'execution_uncertain');assert.equal(recovering.engine.status().recoveryPending,false);
});

test('pending native receipts cannot retain authority when uncertainty accompanies stale public or private data',async()=>{
  for(const stale of ['public','private','both']){
    const f=withClock(restingFixture());await f.engine.arm({...LIMITS,roundLimit:0});await f.engine.tick();
    if(stale!=='private'){f.context.ready=false;f.context.reason='forecast_unavailable_or_changed';}
    if(stale!=='public')f.context.privateReply.snapshot.observedAt=new Date(BASE-6000).toISOString();
    f.context.privateReply.snapshot.orders.submissionPendingQuantity=1;
    await f.engine.tick();assert.equal(f.engine.status().state,'paused');assert.equal(f.engine.status().reason,'execution_uncertain');assert.equal(f.issues.length,1);
    Object.assign(f.context,{ready:true,reason:null});f.context.privateReply.snapshot.observedAt=new Date(BASE).toISOString();
    f.context.privateReply.snapshot.orders.submissionPendingQuantity=0;await f.engine.tick();
    assert.equal(f.engine.status().state,'paused');assert.equal(f.commits().length,1,'the original pending submission is never replayed');
  }
});

function uncertainReply(reply,evidence){return evidence==='submission quantity'
  ?{...reply,snapshot:{...reply?.snapshot,orders:{...reply?.snapshot?.orders,submissionPendingQuantity:1}}}
  :{...reply,order:{kind:evidence,reason:'request_outcome_unconfirmed'}};}

test('uncertain PREPARE replies latch an incident while an ordinary preparation miss can recover',async()=>{
  for(const evidence of ['UNKNOWN','SUBMITTING','submission quantity']){
    let injected=false;
    const f=withClock(managedFixture((reply,event)=>event==='PREPARE'&&!injected?(injected=true,uncertainReply(reply,evidence)):reply));
    f.pause(()=>{f.context.privateReply.order={kind:'PAUSED'};});await f.engine.arm(LIMITS);await f.engine.tick();
    assert.equal(f.engine.status().state,'paused');assert.equal(f.engine.status().reason,'execution_uncertain');assert.equal(f.issues.length,1);
    f.advance(10000);await f.engine.tick();assert.equal(f.commits().length,0,'a clean later read cannot restore authority');
    f.context.privateReply.order={kind:'IDLE'};await f.engine.arm(LIMITS);await f.engine.tick();assert.equal(f.commits().length,1);
  }
  let missed=false;
  const ordinary=withClock(managedFixture((reply,event)=>event==='PREPARE'&&!missed?(missed=true,{order:{kind:'PAUSED'}}):reply));
  ordinary.pause(()=>{ordinary.context.privateReply.order={kind:'PAUSED'};});await ordinary.engine.arm(LIMITS);await ordinary.engine.tick();
  assert.equal(ordinary.engine.status().state,'armed');assert.equal(ordinary.engine.status().reason,'review_unverified');assert.equal(ordinary.issues.length,0);
  ordinary.advance(1000);entryEvidence(ordinary,'fresh-review');await ordinary.engine.tick();assert.equal(ordinary.commits().length,1);
});

test('uncertain cancellation preparation and commit replies latch without refunding the resting entry',async()=>{
  for(const boundary of ['PREPARE_CANCEL','cancel COMMIT','entry COMMIT'])for(const evidence of ['UNKNOWN','SUBMITTING','submission quantity']){
    let injected=false,cancelPrepared=false;
    const transform=(reply,event)=>{
      if(event==='PREPARE_CANCEL')cancelPrepared=true;
      const selected=event===boundary||event==='COMMIT'&&(boundary==='entry COMMIT'&&!cancelPrepared||boundary==='cancel COMMIT'&&cancelPrepared);
      return selected&&!injected?(injected=true,uncertainReply(reply,evidence)):reply;
    };
    const f=withClock(boundary==='entry COMMIT'?managedFixture(transform):restingFixture(transform));
    await f.engine.arm({...LIMITS,roundLimit:boundary==='entry COMMIT'?LIMITS.roundLimit:0});await f.engine.tick();
    if(boundary!=='entry COMMIT'){f.advance(120000);await f.engine.tick();}
    assert.equal(f.engine.status().state,'paused');assert.equal(f.engine.status().reason,'execution_uncertain');assert.equal(f.issues.length,1);
    assert.equal(f.engine.status().progress.spentCents,90);
    const commits=f.commits().length;assert.equal(commits,boundary==='cancel COMMIT'?2:1);
    f.advance(10000);await f.engine.tick();assert.equal(f.commits().length,commits);assert.equal(f.engine.status().state,'paused');
  }
});

test('post-PREPARE reads and cleanup replies report uncertainty before recovery or retry',async()=>{
  for(const recoveryRead of [false,true]){
    const f=managedFixture((reply,event)=>recoveryRead&&event==='PREPARE'?{order:{kind:'PAUSED',reason:'source_recovery_wait'}}:reply);
    await f.engine.arm(LIMITS);let reads=0;f.read(()=>{if(++reads===2){f.context.privateReply.order={kind:'UNKNOWN'};
      Object.assign(f.context,{ready:false,reason:'forecast_unavailable_or_changed',dataRecoveryPending:true});}});
    await f.engine.tick();assert.equal(f.engine.status().state,'paused');assert.equal(f.engine.status().reason,'execution_uncertain');
    assert.equal(f.engine.status().recoveryPending,false);assert.equal(f.issues.length,1);assert.equal(f.commits().length,0);
  }
  for(const boundary of ['skip','recovery','budget','source pause']){
    const f=managedFixture((reply,event)=>event==='PAUSE'?uncertainReply(reply,'UNKNOWN'):boundary==='skip'&&event==='PREPARE'?{order:{kind:'PAUSED'}}:reply);
    if(boundary==='budget')f.fees(20);
    await f.engine.arm({...LIMITS,maxSpendCents:boundary==='budget'?100:LIMITS.maxSpendCents});
    if(boundary==='recovery'){let reads=0;f.read(()=>{if(++reads===2)f.context.dataRecoveryPending=true;});}
    if(boundary==='source pause'){f.engine.pauseRecovery();await new Promise(setImmediate);}else await f.engine.tick();
    assert.equal(f.engine.status().state,'paused');assert.equal(f.engine.status().reason,'execution_uncertain');
    assert.equal(f.engine.status().recoveryPending,false);assert.equal(f.issues.length,1);assert.equal(f.commits().length,0);
  }
});

test('a late uncertain preparation reply cannot overwrite Stop or restore authority',async()=>{
  const f=managedFixture((reply,event)=>event==='PREPARE'?uncertainReply(reply,'UNKNOWN'):reply);let release;
  f.prepare(()=>new Promise(done=>{release=done;}));await f.engine.arm(LIMITS);const tick=f.engine.tick();
  while(!release)await Promise.resolve();f.engine.disarm('user_disarmed');release();await tick;
  assert.equal(f.engine.status().state,'disarmed');assert.equal(f.engine.status().reason,'user_disarmed');
  assert.equal(f.issues.length,0);await f.engine.tick();assert.equal(f.commits().length,0);
});

test('an expired zero-fill entry keeps Unlimited Auto armed, refunds unspent money and frees the slot for a new entry',async()=>{
  const f=withClock(managedFixture());f.context.roundLimit=0;f.context.sessionDeadline=null;
  f.commit(()=>{f.context.privateReply.order={kind:'EXPIRED',result:{id:'native',status:'EXPIRED',side:'YES',action:'BUY',quantity:2,limitCents:40,filledQuantity:0}};return structuredClone(f.context.privateReply);});
  await f.engine.arm({...LIMITS,roundLimit:0});await f.engine.tick();
  assert.equal(f.engine.status().state,'armed');assert.equal(f.engine.status().reason,'order_expired');assert.deepEqual(f.issues,[]);
  assert.equal(f.engine.status().progress.spentCents,2,'only the cycle running cost stays charged');
  assert.equal(f.engine.status().cycle.entryAttempted,false);
  f.commit(null);f.context.privateReply.order={kind:'IDLE'};f.proposal.id='second-chance';f.advance(10000);await f.engine.tick();
  assert.equal(f.commits().length,2);assert.equal(f.engine.status().state,'armed');assert.equal(f.engine.status().progress.spentCents,90);
});
test('a stale private read waits without ending the run and trades once fresh evidence returns',async()=>{
  const f=withClock(managedFixture());await f.engine.arm(LIMITS);
  f.context.privateReply.snapshot.observedAt=new Date(BASE-6000).toISOString();await f.engine.tick();
  assert.equal(f.engine.status().state,'armed');assert.equal(f.engine.status().reason,'private_data_stale');assert.equal(f.prepares().length,0);
  f.advance(1000);await f.engine.tick();assert.equal(f.commits().length,1);assert.equal(f.engine.status().state,'armed');
});
test('a changed proposal after review discards only that review and checks a fourth fresh proposal in the same quarter',async()=>{
  const f=withClock(managedFixture());let changeNext=false;f.prepare(()=>{changeNext=true;});
  f.read(()=>{if(changeNext){changeNext=false;f.context.proposals[0].quantity++;}});
  f.pause(()=>{f.context.privateReply.order={kind:'PAUSED',reason:'proposal_changed'};});await f.engine.arm(LIMITS);
  await f.engine.tick();assert.equal(f.engine.status().reason,'proposal_changed');assert.equal(f.prepares().length,1);
  await f.engine.tick();assert.equal(f.prepares().length,1,'unchanged source evidence cannot prepare again');
  for(const n of [2,3]){
    f.advance(1000);entryEvidence(f,`updated-${n}`);await f.engine.tick();assert.equal(f.prepares().length,n);
  }
  f.prepare(null);f.advance(1000);entryEvidence(f,'fourth');await f.engine.tick();assert.equal(f.prepares().length,4);
  assert.equal(f.engine.status().state,'armed');assert.equal(f.commits().length,1);
  assert.equal(f.events.filter(e=>e.event==='PAUSE').length,3);
});
test('a resting bid unfilled at its deadline is cancelled through the native cancel review without an incident',async()=>{
  const f=withClock(restingFixture());await f.engine.arm({...LIMITS,roundLimit:0});await f.engine.tick();
  assert.equal(f.engine.status().reason,'order_pending');
  f.advance(119000);await f.engine.tick();assert.equal(f.events.some(e=>e.event==='PREPARE_CANCEL'),false,'not before the deadline');
  f.advance(1000);await f.engine.tick();
  const cancel=f.events.find(e=>e.event==='PREPARE_CANCEL');assert.equal(cancel.extra.orderId,'native');
  assert.equal(f.commits().at(-1).extra.reviewId,'cancel-review');assert.equal(f.engine.status().reason,'order_cancel_pending');
  f.settle('CANCELED',0);f.advance(1000);await f.engine.tick();
  assert.equal(f.engine.status().state,'armed');assert.equal(f.engine.status().reason,'order_canceled');assert.deepEqual(f.issues,[]);
  assert.equal(f.engine.status().progress.spentCents,2);assert.equal(f.engine.status().cycle.entryAttempted,false);
});
test('a resting bid is cancelled before the cycle cutoff even when its normal wait is longer',async()=>{
  const f=withClock(restingFixture());f.advance(13*60000);
  f.proposal.expiresAt=new Date(f.now()+30000).toISOString();f.proposal.inputAsOf=new Date(f.now()).toISOString();
  await f.engine.arm({...LIMITS,roundLimit:0});await f.engine.tick();assert.equal(f.engine.status().reason,'order_pending');
  f.advance(31000);await f.engine.tick();assert.equal(f.events.some(e=>e.event==='PREPARE_CANCEL'),true,'cancel by end minus 30 seconds');
});
test('a partly filled resting bid keeps the filled contracts and refunds only the unfilled part',async()=>{
  const f=withClock(restingFixture());await f.engine.arm({...LIMITS,roundLimit:0});await f.engine.tick();
  f.advance(120000);await f.engine.tick();f.settle('CANCELED',1);f.advance(1000);await f.engine.tick();
  const status=f.engine.status();assert.equal(status.state,'armed');assert.equal(status.cycle.entryAttempted,true);
  assert.equal(status.cycle.entryContracts,1);assert.equal(status.progress.contracts,1);assert.equal(status.progress.spentCents,90-42);
});
test('a cancel that cannot be prepared retries a bounded number of times, then reports uncertainty',async()=>{
  const f=withClock(restingFixture());f.cancel(()=>({order:{kind:'PAUSED',reason:'cancel_control_unavailable'}}));
  await f.engine.arm({...LIMITS,roundLimit:0});await f.engine.tick();f.advance(120000);
  for(let i=0;i<3;i++){await f.engine.tick();f.advance(10000);}
  assert.equal(f.events.filter(e=>e.event==='PREPARE_CANCEL').length,3);
  await f.engine.tick();assert.equal(f.engine.status().state,'paused');assert.equal(f.engine.status().reason,'execution_uncertain');
  assert.deepEqual(f.issues,[{roundKey:'round-1'}]);
});
test('a cancel that is still unconfirmed after its window reports uncertainty instead of guessing',async()=>{
  const f=withClock(restingFixture());await f.engine.arm({...LIMITS,roundLimit:0});await f.engine.tick();
  f.advance(120000);await f.engine.tick();assert.equal(f.engine.status().reason,'order_cancel_pending');
  f.advance(30000);await f.engine.tick();assert.equal(f.engine.status().reason,'execution_uncertain');assert.equal(f.issues.length,1);
});
test('a close that is not submitted or expires unfilled can be retried in the same quarter',async()=>{
  const f=withClock(managedFixture());f.proposal.quantity=1;await f.engine.arm(LIMITS);await f.engine.tick();
  f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
  Object.assign(f.proposal,{id:'close-1',action:'CLOSE',probability:.1,scenarioEdgeCents:48,limits:{recommendedCents:60}});
  f.pause(()=>{f.context.privateReply.order={kind:'PAUSED'};});
  f.commit(()=>{f.context.privateReply.order={kind:'PAUSED',reason:'submit_control_unavailable'};return structuredClone(f.context.privateReply);});
  await f.engine.tick();assert.equal(f.engine.status().state,'armed');assert.equal(f.engine.status().reason,'submission_not_confirmed');
  assert.equal(f.engine.status().cycle.closeAttempted,false);
  f.commit(()=>{f.context.privateReply.order={kind:'EXPIRED',result:{id:'c2',status:'EXPIRED',side:'YES',action:'CLOSE',quantity:1,limitCents:60,filledQuantity:0}};return structuredClone(f.context.privateReply);});
  f.advance(10000);f.proposal.id='close-2';await f.engine.tick();assert.equal(f.engine.status().reason,'order_expired');
  assert.equal(f.engine.status().cycle.closeAttempted,false);
  f.context.privateReply.order={kind:'IDLE'};f.proposal.id='close-3';f.advance(10000);await f.engine.tick();
  assert.equal(f.commits().length,4,'entry plus three close attempts');assert.equal(f.engine.status().cycle.closeRetries,3);
  f.context.privateReply.order={kind:'IDLE'};f.proposal.id='close-4';f.advance(10000);await f.engine.tick();
  assert.equal(f.commits().length,4,'failed attempts per quarter stay bounded');
});
test('unknown close fills retain charges and retries require fresh scoped capacity without a second entry episode',async()=>{
  for(const fault of ['unknown orders','unknown submission','stale read','excess quantity','changed binding','none']){
    const f=withClock(managedFixture());f.proposal.quantity=1;await f.engine.arm({...LIMITS,maxContractsPerCycle:1});await f.engine.tick();
    f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
    Object.assign(f.proposal,{id:'close-1',action:'CLOSE',probability:.1,scenarioEdgeCents:48,limits:{recommendedCents:60}});f.fees(5);
    f.commit(()=>{f.context.privateReply.order={kind:'CANCELED',result:{id:'close-order',status:'CANCELED',side:'YES',action:'CLOSE',quantity:1,limitCents:60}};return structuredClone(f.context.privateReply);});
    await f.engine.tick();assert.equal(f.engine.status().progress.spentCents,49,'an unknown fill does not refund the reserved close expense');
    f.commit(null);f.proposal.id='close-2';f.advance(10000);
    if(fault==='unknown orders')f.context.privateReply.snapshot.orders.state='unknown';
    if(fault==='unknown submission')f.context.privateReply.snapshot.orders.submissionPendingQuantity=1;
    if(fault==='stale read')f.context.privateReply.snapshot.observedAt=new Date(BASE).toISOString();
    if(fault==='excess quantity')f.proposal.quantity=2;
    if(fault==='changed binding')f.context.privateReply.snapshot.binding.collectorCommandId=2;
    await f.engine.tick();assert.equal(f.commits().length,fault==='none'?3:2,fault);
    if(fault==='none'){
      assert.equal(f.commits().at(-1).extra.reviewId,'review-1');
      assert.equal(f.prepares().at(-1).p.quantity,1);
      f.context.privateReply.snapshot.position={state:'none'};
      Object.assign(f.proposal,{id:'second-entry',action:'BUY',probability:.8,limits:{recommendedCents:40}});
      await f.engine.tick();assert.equal(f.commits().length,3,'a completed close cannot reopen the default single entry episode');
    }
  }
});

test('successful Buy more entries are not limited by the failed-attempt cap',async()=>{
  const f=managedFixture();f.proposal.quantity=1;await f.engine.arm({...LIMITS,maxContractsPerCycle:5});await f.engine.tick();
  f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
  for(let i=2;i<=5;i++){f.proposal.id='add-'+i;f.proposal.action='BUY_MORE';await f.engine.tick();}
  assert.equal(f.commits().length,5);assert.equal(f.engine.status().cycle.entryContracts,5);
});

test('entry review misses never delay an exit: a close still commits after three Buy more misses',async()=>{
  const f=withClock(managedFixture());f.proposal.quantity=1;await f.engine.arm({...LIMITS,maxContractsPerCycle:5});await f.engine.tick();
  f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};
  f.pause(()=>{f.context.privateReply.order={kind:'PAUSED'};});
  let changeNext=false;f.prepare(()=>{changeNext=true;});f.read(()=>{if(changeNext){changeNext=false;f.context.proposals[0].strength=8;}});
  for(let i=0;i<3;i++){
    entryEvidence(f,`more-${i}`);Object.assign(f.proposal,{action:'BUY_MORE',strength:9});await f.engine.tick();f.advance(1000);
  }
  assert.equal(f.commits().length,1);assert.equal(f.engine.status().reason,'proposal_changed');
  f.prepare(null);f.read(null);
  Object.assign(f.proposal,{id:'exit',action:'CLOSE',probability:.1,scenarioEdgeCents:48,strength:9,limits:{recommendedCents:60},expiresAt:new Date(f.now()+15000).toISOString()});
  await f.engine.tick();assert.equal(f.commits().length,2,'the close is not blocked by the entry lockout');
});
test('APPROVED a rejected order cooldown ends at the verified successor',async()=>{
  const f=withClock(managedFixture()),end=Date.parse(f.context.roundEnd);
  f.advance(end-f.now()-4000);
  Object.assign(f.proposal,{inputAsOf:new Date(f.now()).toISOString(),expiresAt:new Date(end).toISOString()});
  f.commit(()=>{f.context.privateReply.order={kind:'REJECTED',result:{id:'r',status:'REJECTED',side:'YES',action:'BUY',quantity:2,limitCents:40,filledQuantity:0}};return structuredClone(f.context.privateReply);});
  await f.engine.arm(LIMITS);await f.engine.tick();assert.equal(f.engine.status().reason,'order_rejected');
  f.context.privateReply.order={kind:'IDLE'};f.proposal.id='retry';await f.engine.tick();
  assert.equal(f.engine.status().reason,'retry_cooldown');
  f.advance(5000);
  Object.assign(f.context,{roundKey:'round-2',roundEnd:new Date(end+900000).toISOString(),elapsedRounds:2,
    runningCostEstimate:{status:'assumed',value:2,roundStart:new Date(end).toISOString(),asOf:new Date(end).toISOString()}});
  f.context.privateReply.snapshot.binding.roundKey='round-2';
  Object.assign(f.proposal,{id:'new-market',roundKey:'round-2',inputAsOf:new Date(f.now()).toISOString(),expiresAt:new Date(f.now()+30000).toISOString()});
  await f.engine.tick();
  assert.equal(f.commits().length,2,f.engine.status().reason);
});
test('a rejected order waits for the cooldown before its retry',async()=>{
  const f=withClock(managedFixture());
  f.commit(()=>{f.context.privateReply.order={kind:'REJECTED',result:{id:'r',status:'REJECTED',side:'YES',action:'BUY',quantity:2,limitCents:40,filledQuantity:0}};return structuredClone(f.context.privateReply);});
  await f.engine.arm(LIMITS);await f.engine.tick();assert.equal(f.engine.status().reason,'order_rejected');
  f.context.privateReply.order={kind:'IDLE'};f.proposal.id='retry';await f.engine.tick();
  assert.equal(f.commits().length,1);assert.equal(f.engine.status().reason,'retry_cooldown');
  f.advance(10000);await f.engine.tick();assert.equal(f.commits().length,2);
});
test('#16 acceptance: an Unlimited run survives an expired order in Q1 and a stale read in Q2, then trades in Q3 and Q4',async()=>{
  const f=withClock(managedFixture());f.proposal.quantity=1;f.context.roundLimit=0;f.context.sessionDeadline=null;
  const quarter=n=>{const start=BASE-60000+n*900000,at=start+60000;f.advance(at-f.now());
    Object.assign(f.context,{roundKey:'q'+n,roundEnd:new Date(start+900000).toISOString(),elapsedRounds:n+1,
      runningCostEstimate:{status:'assumed',value:2,roundStart:new Date(start).toISOString(),asOf:new Date(start).toISOString()}});
    f.context.privateReply.snapshot.binding.roundKey='q'+n;f.context.privateReply.snapshot.position={state:'none'};f.context.privateReply.order={kind:'IDLE'};
    Object.assign(f.proposal,{id:'entry-q'+n,roundKey:'q'+n,inputAsOf:new Date(at).toISOString(),expiresAt:new Date(at+30000).toISOString()});};
  quarter(0);f.commit(()=>{f.context.privateReply.order={kind:'EXPIRED',result:{id:'x',status:'EXPIRED',side:'YES',action:'BUY',quantity:1,limitCents:40,filledQuantity:0}};return structuredClone(f.context.privateReply);});
  await f.engine.arm({...LIMITS,roundLimit:0});await f.engine.tick();
  assert.equal(f.engine.status().state,'armed');assert.equal(f.engine.status().reason,'order_expired');f.commit(null);
  quarter(1);f.context.privateReply.snapshot.observedAt=new Date(f.now()-6000).toISOString();await f.engine.tick();
  assert.equal(f.engine.status().state,'armed');assert.equal(f.engine.status().reason,'private_data_stale');
  for(const n of [2,3]){quarter(n);await f.engine.tick();f.context.privateReply.snapshot.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};}
  assert.equal(f.engine.status().state,'armed');assert.equal(f.commits().length,3,'Q1 attempt plus Q3 and Q4 entries');
  assert.deepEqual(f.issues,[]);
});
test('the real order controller cancels a resting order, including a retry after an unclicked cancel',async()=>{
  const OrderController=require('../extension/order-controller.js');
  const f=withClock(restingFixture());const binding=f.context.privateReply.snapshot.binding;let clicks=0;
  const item={id:'native',action:'BUY',status:'PENDING',quantity:2,filledQuantity:0,remainingQuantity:2,side:'YES',limitCents:40,roundKey:'round-1'};
  const account=()=>({binding:structuredClone(binding),contractFingerprint:binding.contractFingerprint,observedAt:new Date(f.now()).toISOString(),position:{state:'none'},
    orders:{state:'known',submissionPendingQuantity:0,pendingEntryQuantity:item.status==='PENDING'?2:0,pendingCloseQuantity:0,filledEntryQuantity:0,filledCloseQuantity:0,items:[structuredClone(item)]}});
  const review={verified:true,binding:structuredClone(binding),action:'CANCEL',orderId:'native',side:'YES',quantity:2};
  const controller=OrderController.create({now:()=>f.now(),adapter:{readAccount:account,readReview:()=>structuredClone(review),
    prepareCancel:async()=>structuredClone(review),submit:async()=>{if(++clicks===1)return {clicked:false,reason:'submit_control_unavailable'};item.status='CANCELED';return {clicked:true};}}});
  let cancelling=false;
  const sync=()=>{if(!cancelling)return;f.context.privateReply.order=controller.status();Object.assign(f.context.privateReply.snapshot,{orders:account().orders,observedAt:new Date(f.now()).toISOString()});};
  f.read(sync);
  f.cancel(async extra=>{cancelling=true;const order=await controller.prepareCancel(extra.orderId,1);f.context.privateReply.order=order;return structuredClone(f.context.privateReply);});
  f.commit(async extra=>{
    if(cancelling){const {snapshot,...order}=await controller.submit(extra.reviewId,1);f.context.privateReply.order=order;return structuredClone(f.context.privateReply);}
    f.context.privateReply.order={kind:'PENDING',result:structuredClone(item)};f.context.privateReply.snapshot.orders={...account().orders};return structuredClone(f.context.privateReply);
  });
  await f.engine.arm({...LIMITS,roundLimit:0});await f.engine.tick();assert.equal(f.engine.status().reason,'order_pending');
  f.advance(120000);await f.engine.tick();
  assert.equal(clicks,1);assert.equal(controller.status().kind,'PAUSED','an unclicked cancel leaves the controller paused without a receipt');
  f.advance(1000);await f.engine.tick();assert.equal(f.engine.status().state,'armed','the native order list keeps the receipt verifiable');
  f.advance(10000);await f.engine.tick();assert.equal(clicks,2);
  f.advance(1000);await f.engine.tick();
  assert.equal(f.engine.status().state,'armed');assert.equal(f.engine.status().reason,'order_canceled');assert.deepEqual(f.issues,[]);
  assert.equal(f.engine.status().cycle.entryAttempted,false);
});

test('a native submitting row stops the run while an ordinary resting order only waits',async()=>{
  const waiting=withClock(managedFixture());await waiting.engine.arm(LIMITS);
  waiting.context.privateReply.snapshot.orders.pendingEntryQuantity=1;await waiting.engine.tick();
  assert.equal(waiting.engine.status().state,'armed');assert.equal(waiting.engine.status().reason,'order_pending');assert.equal(waiting.prepares().length,0);
  const submitting=withClock(managedFixture());await submitting.engine.arm(LIMITS);
  submitting.context.privateReply.snapshot.orders.submissionPendingQuantity=1;await submitting.engine.tick();
  assert.equal(submitting.engine.status().state,'paused');assert.equal(submitting.engine.status().reason,'execution_uncertain');
  assert.equal(submitting.prepares().length,0);
});


test('VR2 an EV-qualified opposite-side entry ignores weak advisory metadata but retains native unknown-state gates',async()=>{
  const f=managedFixture();Object.assign(f.proposal,{side:'NO',strength:7,recommendationStrength:1,modelAction:'WAIT'});
  await f.engine.arm(LIMITS);await f.engine.tick();assert.equal(f.commits().length,1);assert.equal(f.commits()[0].p.side,'NO');
  const blocked=managedFixture();Object.assign(blocked.proposal,{strength:10,recommendationStrength:2});blocked.context.privateReply.snapshot.position={state:'unknown'};
  assert.equal((await blocked.engine.arm(LIMITS)).reason,'private_state_unknown');await blocked.engine.tick();assert.equal(blocked.commits().length,0);
});

test('buy-and-hold requires positive no-click evidence before releasing a paused submission',async()=>{
  for(const [kind,noClickConfirmed,book] of [['PAUSED',undefined,false],['PAUSED',false,true],['PAUSED',true,false]]){
    const f=withClock(engineFixture());
    f.commit(()=>({order:{kind,noClickConfirmed},...(book?{executionBook:{}}:{})}));f.pause(()=>{f.context.privateReply.order={kind:'IDLE'};});
    await f.engine.arm(LIMITS);await f.engine.tick();const first=f.engine.status();
    if(noClickConfirmed===true){
      assert.equal(first.progress.submittedOrders,0);
      assert.equal(first.state,'armed');assert.equal(first.lastSubmissionStage,'not_clicked');assert.equal(first.progress.spentCents,2);
      assert.equal(first.cycle.entryAttempted,false);assert.equal(f.issues.length,0);
      f.proposal.id='fresh-next-opportunity';await f.engine.tick();assert.equal(f.commits().length,1);
      f.advance(1000);entryEvidence(f,'advanced-quote');f.commit(()=>({order:{kind:'FILLED'}}));await f.engine.tick();assert.equal(f.commits().length,2);
    }else{
      assert.equal(first.progress.submittedOrders,1);
      assert.equal(first.state,'paused');assert.equal(first.reason,'execution_uncertain');assert.equal(first.lastSubmissionStage,'execution_uncertain');
      assert.equal(first.progress.spentCents,90);assert.equal(first.cycle.entryAttempted,true);assert.equal(f.issues.length,1);
      f.advance(10000);await f.engine.tick();assert.equal(f.commits().length,1);
      f.advance(Date.parse(f.context.sessionDeadline)-f.now());await f.engine.tick();assert.equal(f.engine.status().state,'completed');
      assert.equal(f.engine.status().reason,'execution_uncertain');assert.equal(f.completed(),1);
    }
  }
});
for(const interrupted of [false,true])test('review pending at zero cannot commit or resume, regardless of reply latency '+interrupted,async()=>{
  const f=withClock(engineFixture({},(reply,event)=>event==='PREPARE'?{order:{kind:'PAUSED',reason:'review_unverified'}}:reply));
  let started,returned;const waiting=new Promise(resolve=>started=resolve),reply=new Promise(resolve=>returned=resolve);
  f.context.sessionDeadline=new Date(BASE+1000).toISOString();f.prepare(()=>{started();return reply;});
  await f.engine.arm(LIMITS);const tick=f.engine.tick();await waiting;f.advance(1000);
  if(interrupted){const atZero=f.engine.tick();assert.equal(f.engine.status().state,'completed');await atZero;}
  returned();await tick;await Promise.resolve();
  assert.equal(f.engine.status().state,'completed');assert.equal(f.completed(),1);assert.equal(f.prepares().length,1);assert.equal(f.commits().length,0);
});
test('late submission replies can only account for the original dispatch and preserve uncertainty at zero',async()=>{
  for(const [kind,noClickConfirmed,stage,spent] of [['FILLED',false,'filled_receipt',90],['PAUSED',true,'not_clicked',2],['PAUSED',false,'execution_uncertain',90],['UNKNOWN',false,'execution_uncertain',90],['TIMEOUT',false,'execution_uncertain',90]]){
    for(const interrupted of [false,true]){
      const f=withClock(engineFixture());let started,returned;const waiting=new Promise(resolve=>started=resolve),reply=new Promise(resolve=>returned=resolve);
      f.context.sessionDeadline=new Date(BASE+1000).toISOString();f.commit(async()=>{started();await reply;if(kind==='TIMEOUT')throw Error('fixture timeout');return {order:{kind,noClickConfirmed}};});
      await f.engine.arm(LIMITS);const tick=f.engine.tick();await waiting;f.advance(1000);
      if(interrupted){const atZero=f.engine.tick();assert.equal(f.engine.status().state,'completed');await atZero;assert.equal(f.engine.status().progress.reservedCents,90);}
      returned();await tick;await Promise.resolve();const end=f.engine.status(),uncertain=stage==='execution_uncertain';
      assert.equal(end.state,'completed',kind);assert.equal(end.reason,uncertain?'execution_uncertain':'round_limit_reached',kind);
      assert.equal(end.lastSubmissionStage,stage,kind);assert.equal(end.progress.spentCents,spent);assert.equal(end.progress.reservedCents,0);
      assert.equal(f.issues.length,Number(uncertain));assert.equal(f.completed(),1);assert.equal(f.commits().length,1);
      await f.engine.tick();assert.equal(f.commits().length,1);assert.equal(f.completed(),1);
    }
  }
});
test('zero completes a recovering Auto session even when the next context read is pending',async()=>{
  const f=withClock(engineFixture());f.context.sessionDeadline=new Date(BASE+1000).toISOString();
  await f.engine.arm(LIMITS);f.engine.pauseRecovery();assert.equal(f.engine.status().recoveryPending,true);
  let started,returned;const waiting=new Promise(resolve=>started=resolve),reply=new Promise(resolve=>returned=resolve);
  f.read(()=>{started();return reply;});const tick=f.engine.tick();await waiting;f.advance(1000);
  const atZero=f.engine.tick();assert.equal(f.engine.status().state,'completed');await atZero;
  returned();await tick;assert.equal(f.completed(),1);assert.equal(f.engine.status().recoveryPending,false);assert.equal(f.commits().length,0);
});

test('countdown zero cancels only a positively unreserved native request and never counts a fill',async()=>{
  const f=withClock(engineFixture());let started,finish,canceled=false,dispatched=0;
  const pending=new Promise(resolve=>started=resolve),reply=new Promise(resolve=>finish=resolve);
  f.context.sessionDeadline=new Date(BASE+1000).toISOString();
  f.commit(async(_extra,registerAbort)=>{
    registerAbort(()=>{canceled=true;return true;});started();await reply;
    if(!canceled)dispatched++;
    return {order:{kind:'PAUSED'}};
  });
  await f.engine.arm(LIMITS);const tick=f.engine.tick();await pending;f.advance(1000);
  await f.engine.tick();await f.engine.tick();assert.equal(f.engine.status().state,'completed');assert.equal(canceled,true);
  finish();await tick;
  assert.equal(f.engine.status().progress.submittedOrders,0);assert.equal(f.engine.status().progress.reservedCents,0);
  assert.equal(f.engine.status().progress.spentCents,0);assert.equal(f.engine.status().lastSubmissionStage,'not_clicked');
  assert.equal(dispatched,0);assert.equal(f.issues.length,0);assert.equal(f.completed(),1);
});

function verifiedLossFixture(exposureCents=0){
  const f=engineFixture({executionPolicy:'managed',requireLossEvidence:true});
  f.context.privateReply.executionBook={ledgerId:'ledger-run',revision:3,activeRun:{mode:'auto',runId:'auto-run',closedAt:null}};
  f.context.lossBudget={runId:'auto-run',ledgerId:'ledger-run',revision:3,exposureCents,checkedAt:BASE};
  return f;
}
test('LOSS verified run exposure completes at the cap, including the default spend amount',async()=>{
  for(const configured of [undefined,75]){
    const f=verifiedLossFixture(configured??LIMITS.maxSpendCents);
    const settings=configured===undefined?LIMITS:{...LIMITS,maxLossCents:configured};
    const started=await f.engine.arm(settings);
    assert.equal(started.state,'armed');
    assert.equal(started.limits.maxLossCents,configured??LIMITS.maxSpendCents);
    const complete=await f.engine.tick();
    assert.equal(complete.state,'completed');
    assert.equal(complete.reason,'loss_limit_reached');
    await f.engine.tick();
    assert.equal(f.prepares().length,0);
    assert.equal(f.commits().length,0);
    assert.equal(f.completed(),1);
  }
});
test('LOSS projected and actual Review liability both stay within the same run limit',async()=>{
  for(const [limit,fee,prepares,commits] of [[83,4,0,0],[84,4,1,1],[84,5,1,0],[85,5,1,1]]){
    const f=verifiedLossFixture();
    f.fees(fee);
    assert.equal((await f.engine.arm({...LIMITS,maxLossCents:limit})).state,'armed');
    const result=await f.engine.tick();
    assert.equal(f.prepares().length,prepares);
    assert.equal(f.commits().length,commits);
    if(!commits)assert.equal(result.reason,'loss_limit_reached');
  }
});
test('LOSS rejects stale or foreign accounting and never retries a blocked COMMIT',async()=>{
  for(const scenario of ['foreign','stale','commit refusal','Stop']){
    const f=verifiedLossFixture();
    assert.equal((await f.engine.arm({...LIMITS,maxLossCents:90})).state,'armed');
    if(scenario==='foreign')f.context.lossBudget.runId='other-run';
    if(scenario==='stale'){
      f.advance(5000);f.context.privateReply.snapshot.observedAt=new Date(BASE+5000).toISOString();
    }
    if(scenario==='commit refusal')f.commit(()=>({order:{kind:'PAUSED',reason:'loss_limit_reached',noClickConfirmed:true}}));
    if(scenario==='Stop')f.prepare(()=>f.engine.disarm('user_stopped'));
    const result=await f.engine.tick();
    assert.equal(f.commits().length,scenario==='commit refusal'?1:0);
    if(scenario==='commit refusal'){
      assert.equal(result.reason,'loss_limit_reached');
      assert.equal(result.progress.reservedCents,0);
      assert.equal(result.progress.spentCents,2);
      await f.engine.tick();
      assert.equal(f.commits().length,1);
    }
    if(scenario==='Stop')assert.equal(result.state,'disarmed');
  }
});

for(const side of ['YES','NO']){
  test('EV35 Auto checks fractional Review costs exactly for '+side,async()=>{
    const cases=[
      {quantity:3,ask:5,fees:17.66,reserve:4.11,proposedNet:116.67,commits:1},
      {quantity:3,ask:5,fees:17.67,reserve:4.11,proposedNet:116.67,commits:1},
      {quantity:3,ask:5,fees:17.68,reserve:4.11,proposedNet:116.67,commits:0},
      {quantity:275,ask:8,fees:693,reserve:4.48,proposedNet:9768,commits:1},
      {quantity:1,ask:10,fees:3,reserve:2.0000000000000004,proposedNet:36,commits:0}
    ];
    for(const spec of cases){
      const f=managedFixture();
      Object.assign(f.proposal,{side,quantity:spec.quantity,probability:.5,strength:10,
        limits:{recommendedCents:spec.ask},entryTradingNetCents:spec.proposedNet});
      f.context.settlementFeeCents=spec.reserve;
      f.fees(spec.fees);
      await f.engine.arm({...LIMITS,minRating:10,maxContracts:300,maxSpendCents:10000});
      const status=await f.engine.tick();
      assert.equal(f.prepares().length,1,status.reason);
      assert.equal(f.commits().length,spec.commits,JSON.stringify(spec));
      if(!spec.commits)assert.equal(status.reason,'strength_below_entry_threshold');
    }
  });
}
