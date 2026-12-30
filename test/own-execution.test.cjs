const test=require('node:test'),assert=require('node:assert/strict');
const OwnExecution=require('../extension/own-execution.js'),Core=require('../extension/own-orders.js'),Receipts=require('../extension/own-order-receipt.js');
const T=Date.parse('2026-11-28T06:16:00Z'),iso=n=>new Date(n).toISOString(),clone=value=>value==null?value:JSON.parse(JSON.stringify(value));
const gate=()=>{let resolve;return {promise:new Promise(r=>resolve=r),resolve};};
const flush=async()=>{for(let i=0;i<8;i++)await new Promise(setImmediate);};
async function until(check){for(let i=0;i<30&&!check();i++)await flush();assert.ok(check(),'storage reached the controlled boundary');}
function fixture({data=null,core=Core,legacy=true,at=T}={}){
  let now=at,value=clone(data),clear=legacy,current=true;const writes=[],controls={};
  const storage={async read(){await controls.beforeRead?.();return clone(controls.read?controls.read(value):value);},async write(next){writes.push(clone(next));await controls.beforeWrite?.(next,writes.length);value=clone(next);await controls.afterWrite?.(next,writes.length);}};
  const options={storage,core,receipts:Receipts,now:()=>now,noKnownLegacyOwnUnresolved:()=>clear};
  const store=OwnExecution.create(options),offer=(id='1',round='round1',side='YES',quantity=1)=>{
    const start=Math.floor(now/900000)*900000,binding={tabId:1,documentId:'doc1',collectorCommandId:1,roundKey:round,sourceUrl:'https://robinhood.com/events/synthetic',contractFingerprint:'terms-'+round};
    return {review:{verified:true,id:'review'+id,fingerprint:'fingerprint'+id,action:'BUY',side,quantity,limitCents:40,feesCents:2,timeInForce:'Good till date',expiration:'Synthetic expiry',preparedAt:iso(now),binding},
      context:{runId:'run1',attemptId:'attempt'+id,adapterId:'native-dom-v1',submitRequestId:'submit'+id,quantitySettingsFingerprint:'size1',binding:{...binding,generation:1},
        marketWindow:{start:iso(start),end:iso(start+900000)},expiresAt:now+2000,isCurrent:()=>current}};
  };
  const init=async({cap=200,contracts=1,runCap=cap,mode='manual'}={})=>{await store.enrollDeclaredPool({declared:true,ledgerId:'ledger1',accountScope:'profile1',declaredCapCents:cap});await store.beginRun({runId:'run1',mode,maxSpendCents:runCap,maxContractsPerCycle:contracts,maxPriceCents:99,quantitySettingsFingerprint:'size1'});};
  const packet=(permit,status='FILLED',filled=1,remaining=0,sequence=1,{fee=2,binding=null,kind='submit_ack',sourceAt=null}={})=>{
    const a=value.contexts.find(c=>c.attempt.attemptId===permit.attemptId).attempt,b=binding||a.binding;
    const receipt={attemptId:a.attemptId,brokerOrderId:'order'+a.attemptId,accountScope:a.accountScope,contractFingerprint:a.contractFingerprint,reviewFingerprint:a.reviewFingerprint,
      receiptSequence:sequence,status,filledQuantity:filled,remainingQuantity:remaining,ownership:'native-submit-correlated',observedAt:now,receivedAt:now,sourceUpdatedAt:sourceAt??now,feeCents:fee,feeUnit:fee===null?null:'cents'};
    const proof={adapterId:a.adapterId,requestId:kind==='submit_ack'?a.submitRequestId:'read'+sequence,kind,binding:b,requestStartedAt:a.createdAt,observedAt:now,receivedAt:now};
    return {kind:kind==='submit_ack'?'receipt':'read',permit,receipt,proof,currentBinding:b};
  };
  return {store,storage,options,writes,controls,offer,init,packet,data:()=>clone(value),setData:next=>value=clone(next),advance:ms=>now+=ms,legacy:v=>clear=v,current:v=>current=v,now:()=>now};
}

function b3Contract(offer){
  const observation={roundKey:offer.context.binding.roundKey,sourceUrl:offer.context.binding.sourceUrl,threshold:'100.00',
    terms:{window:offer.context.marketWindow,threshold:'100.00',source:'BRTI',condition:'at or above',averaging:'sixty seconds',cutoff:'quarter end',provenance:'About'}};
  const sorted=value=>value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,sorted(value[key])])):value;
  const legacy=JSON.stringify({...observation,terms:sorted(observation.terms)});
  for(const binding of [offer.review.binding,offer.context.binding])binding.contractFingerprint=legacy;
  return {observation,legacy,current:{...offer.context.binding,contractFingerprint:require('../extension/public-records.js').contractFingerprint(observation)}};
}

test('a paused Manual handoff requires an exact held order in the still-open run',async()=>{
  const f=fixture();
  await f.init();
  const {review,context}=f.offer();
  const market={roundKey:context.binding.roundKey,windowStart:context.marketWindow.start,windowEnd:context.marketWindow.end};
  const permit=await f.store.reserveForCommit(review,context);
  assert.equal(await f.store.heldManualRunForMarket(market),null);
  await f.store.recordNativeOutcome(permit.attemptId,{kind:'unknown'});
  const stored=f.data();
  assert.equal(await f.store.heldManualRunForMarket(market),'run1');
  assert.equal(await f.store.heldManualRunForMarket({...market,roundKey:'unrelated-market'}),null);
  assert.equal(await f.store.heldManualRunForMarket({...market,windowEnd:iso(Date.parse(market.windowEnd)+900000)}),null);
  assert.deepEqual(f.data(),stored);
  await f.store.stopRun({runId:'run1'});
  assert.equal(await f.store.heldManualRunForMarket(market),null);
});

test('receipt evidence describes only unresolved submissions across all app rounds',async()=>{
  const f=fixture();await f.init();
  const first=f.offer(),one=await f.store.reserveForCommit(first.review,first.context);
  assert.equal((await f.store.readBook()).receiptEvidence,'first_receipt_missing');
  f.store.claimPermit(one);f.advance(1);
  await f.store.recordNativeOutcome(one.attemptId,f.packet(one,'PENDING',0,1));
  assert.equal((await f.store.readBook()).receiptEvidence,undefined);

  f.advance(900000);
  const next=f.offer('2','round2','NO'),two=await f.store.reserveForCommit(next.review,next.context);
  assert.equal((await f.store.readBook()).receiptEvidence,'first_receipt_missing','an unrelated pending order has its own reference');
  const wrong=f.packet(one,'FILLED',1,0,2,{kind:'own_order_read'});wrong.receipt.brokerOrderId='wrong-order';
  await f.store.recordNativeOutcome(one.attemptId,wrong);
  const restored=OwnExecution.create(f.options),writes=f.writes.length;
  for(const binding of [first.context.binding,next.context.binding,null]){
    const book=await restored.readBook(binding);
    assert.equal(book.state,'blocked');assert.equal(book.receiptEvidence,'mixed');
  }
  assert.equal(f.writes.length,writes);
  f.store.claimPermit(two);f.advance(1);
  await f.store.recordNativeOutcome(two.attemptId,f.packet(two,'ACKNOWLEDGED',0,1,1,{fee:null}));
  assert.equal((await restored.readBook()).receiptEvidence,'known_reference');
  const corrupt=f.data();corrupt.contexts[0].receipt.brokerOrderId='unmatched-reference';f.setData(corrupt);
  const unverified=await restored.readBook();
  assert.equal(unverified.reason,'own_ledger_unavailable');assert.equal(unverified.receiptEvidence,undefined);
});

test('B3 legacy sorted pending and ACK receipts survive Stop and restart with factual known-ID recovery',async()=>{
  for(const status of ['PENDING','ACKNOWLEDGED']){
    const f=fixture();await f.init();const offer=f.offer(),identity=b3Contract(offer),permit=await f.store.reserveForCommit(offer.review,offer.context);
    f.store.claimPermit(permit);f.advance(1);await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,status,0,1,1,{fee:status==='ACKNOWLEDGED'?null:2}));
    await f.store.stopRun({runId:'run1'});const old=clone(f.data().contexts[0]),writes=f.writes.length,restored=OwnExecution.create(f.options);
    const book=await restored.readBook(identity.current);
    assert.equal(book.reason,status==='ACKNOWLEDGED'?'own_submission_unresolved':null);
    assert.equal(book.budget.reservedCents+book.budget.debitedCents,42);assert.deepEqual(f.data().contexts[0],old);assert.equal(f.writes.length,writes);
    assert.equal(restored.claimPermit(permit),null);f.advance(3000);
    await restored.recordNativeOutcome(permit.attemptId,f.packet(permit,'FILLED',1,0,2,{fee:10,kind:'own_order_read',binding:{documentId:'doc2',collectorCommandId:2,generation:2}}));
    assert.equal(f.data().ledger.attempts[0].state,'FILLED');assert.equal(f.data().ledger.attempts[0].confirmedFeeCents,10);
    assert.deepEqual(f.data().contexts[0].attempt,old.attempt);assert.equal(f.data().contexts[0].attempt.contractFingerprint,identity.legacy);
    const filled=await restored.readBook(identity.current);assert.equal(filled.currentRound.ownPosition.quantity,1);assert.equal(filled.budget.debitedCents,50);
    assert.equal(restored.claimPermit(permit),null);
  }
});

test('B3 sorted partial fee overruns and uncertain attempts never reset on Stop or a new run',async()=>{
  for(const state of ['RESERVED','DISPATCHED','UNKNOWN']){
    const f=fixture();await f.init({contracts:2});const offer=f.offer('1','round1','YES',2),identity=b3Contract(offer);let permit;
    if(state==='RESERVED'){
      f.controls.beforeWrite=(_,n)=>{if(n===3)f.store.revoke();};
      await assert.rejects(f.store.reserveForCommit(offer.review,offer.context),/execution_revoked/);delete f.controls.beforeWrite;
    }else{
      permit=await f.store.reserveForCommit(offer.review,offer.context);
      if(state==='UNKNOWN'){
        f.store.claimPermit(permit);f.advance(1);await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'PARTIALLY_FILLED',1,1,1,{fee:10}));
        f.advance(1);const bad=f.packet(permit,'FILLED',2,0,2,{fee:10,kind:'own_order_read'});bad.receipt.contractFingerprint='not-owned';
        await f.store.recordNativeOutcome(permit.attemptId,bad);
      }
    }
    assert.equal(f.data().ledger.attempts[0].state,state);await f.store.stopRun({runId:'run1'});
    const old=clone(f.data().contexts),restored=OwnExecution.create(f.options);
    await assert.rejects(restored.beginRun({runId:'run2',mode:'auto',maxSpendCents:200,maxContractsPerCycle:2,maxPriceCents:99,quantitySettingsFingerprint:'size1'}),/own_submission_unresolved/);
    const book=await restored.readBook(identity.current);assert.equal(book.reason,'own_submission_unresolved');
    assert.equal(book.budget.reservedCents+book.budget.debitedCents,state==='UNKNOWN'?90:82);assert.deepEqual(f.data().contexts,old);
    if(state==='UNKNOWN')assert.equal(f.data().ledger.attempts[0].confirmedFeeCents,10);
    assert.equal(f.data().ledger.runs.length,1);assert.equal(f.data().ledger.runs[0].closedAt,f.now());
  }
});

test('B3 actual next quarter preserves old partial fees and enforces remaining declared budget',async()=>{
  for(const cap of [200,100]){
    const f=fixture();await f.init({cap,contracts:2});const offer=f.offer('1','round1','YES',2);b3Contract(offer);
    const permit=await f.store.reserveForCommit(offer.review,offer.context);f.store.claimPermit(permit);f.advance(1);
    await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'PARTIALLY_FILLED',1,1,1,{fee:10}));
    const old=clone(f.data().contexts[0]);f.advance(900000);const next=f.offer('2','round2'),identity=b3Contract(next);
    next.review.binding.contractFingerprint=identity.current.contractFingerprint;next.context.binding.contractFingerprint=identity.current.contractFingerprint;
    if(cap===200){await f.store.reserveForCommit(next.review,next.context);assert.equal(Core.summarize(f.data().ledger).liabilityCents,132);}
    else await assert.rejects(f.store.reserveForCommit(next.review,next.context),/declared_cap_exceeded/);
    assert.deepEqual(f.data().contexts[0],old);assert.equal(f.data().ledger.attempts[0].confirmedFeeCents,10);
  }
});

test('B3 unsupported legacy order identity remains closed without migration or refund',async()=>{
  const f=fixture();await f.init();const offer=f.offer(),identity=b3Contract(offer);
  const unsupported=JSON.stringify(identity.observation);
  for(const binding of [offer.review.binding,offer.context.binding])binding.contractFingerprint=unsupported;
  const permit=await f.store.reserveForCommit(offer.review,offer.context);f.store.claimPermit(permit);f.advance(1);
  await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'PENDING',0,1));const old=f.data(),writes=f.writes.length;
  const book=await OwnExecution.create(f.options).readBook(identity.current);assert.equal(book.reason,'own_contract_conflict');
  assert.equal(book.budget.reservedCents+book.budget.debitedCents,42);assert.deepEqual(f.data(),old);assert.equal(f.writes.length,writes);
});

test('own execution never enrolls on reads and requires explicit declared pool plus legacy guard',async()=>{
  const f=fixture();assert.equal((await f.store.readBook()).reason,'declared_pool_required');assert.equal(f.writes.length,0);
  await assert.rejects(f.store.enrollDeclaredPool({declared:false}),/declared_pool_required/);assert.equal(f.writes.length,0);await f.init();
  const book=await f.store.readBook(f.offer().context.binding);assert.equal(book.scope,'app-owned-entry');assert.equal(book.authority,'projection-only');assert.equal(book.budget.kind,'user-declared');assert.equal(book.budget.availableDeclaredCents,200);
  assert.equal(Object.hasOwn(book,'brokerContext'),false);assert.equal(Object.hasOwn(book,'snapshot'),false);
  const blocked=fixture({legacy:false});await assert.rejects(blocked.init(),/declared_pool_required/);assert.equal(blocked.writes.length,0);assert.equal((await blocked.store.readBook()).reason,'legacy_own_submission_unresolved');
});

test('own execution rejects replacement enrollment and corrupt or later missing journals',async()=>{
  const f=fixture();await f.init();const original=f.data();await assert.rejects(f.init(),/own_ledger_exists/);assert.deepEqual(f.data(),original);
  f.setData(null);assert.equal((await f.store.readBook()).reason,'own_ledger_unavailable');await assert.rejects(f.init(),/own_ledger_unavailable/);assert.equal(f.data(),null);
  const corrupt=fixture({data:{schema:'bogus'}});assert.equal((await corrupt.store.readBook()).state,'blocked');await assert.rejects(corrupt.init(),/own_ledger_unavailable/);assert.equal(corrupt.writes.length,0);
});

test('own execution persists RESERVED and DISPATCHED before issuing an exactly once permit',async()=>{
  const f=fixture();await f.init();const first=gate(),second=gate();f.controls.beforeWrite=(_,n)=>n===3?first.promise:n===4?second.promise:undefined;
  const o=f.offer();let issued=false;const pending=f.store.reserveForCommit(o.review,o.context).then(p=>{issued=true;return p;});await until(()=>f.writes.length===3);
  assert.equal(issued,false);assert.equal(f.writes[2].ledger.attempts[0].state,'RESERVED');first.resolve();await until(()=>f.writes.length===4);
  assert.equal(issued,false);assert.equal(f.writes[3].ledger.attempts[0].state,'DISPATCHED');second.resolve();const permit=await pending;
  assert.equal(f.data().ledger.attempts[0].state,'DISPATCHED');assert.equal(f.store.claimPermit(clone(permit)),null);assert.equal(f.store.claimPermit(permit),permit);assert.equal(f.store.claimPermit(permit),null);
  const book=await f.store.readBook(o.context.binding);assert.equal(book.reason,'own_submission_unresolved');assert.equal(book.budget.reservedCents,42);assert.equal(book.currentRound.ownOrders.state,'unknown');
});

test('own execution revocation during either durable write never issues a permit or refunds liability',async()=>{
  for(const write of [3,4]){
    const f=fixture();await f.init();const wait=gate();f.controls.beforeWrite=(_,n)=>n===write?wait.promise:undefined;const o=f.offer();
    const reserved=f.store.reserveForCommit(o.review,o.context);await until(()=>f.writes.length===write);f.store.revoke();wait.resolve();await assert.rejects(reserved,/execution_revoked/);
    assert.equal(f.data().ledger.attempts[0].state,write===3?'RESERVED':'DISPATCHED');const restarted=OwnExecution.create(f.options);
    assert.equal((await restarted.readBook(o.context.binding)).reason,'own_submission_unresolved');assert.equal((await restarted.readBook(o.context.binding)).budget.reservedCents,42);
    const retry=f.offer('2');await assert.rejects(restarted.reserveForCommit(retry.review,retry.context),/own_submission_unresolved/);
  }
});

test('own execution checks external authority after persistence and snapshots mutable input',async()=>{
  const f=fixture();await f.init();const wait=gate();f.controls.beforeWrite=(_,n)=>n===3?wait.promise:undefined;const o=f.offer();const reserved=f.store.reserveForCommit(o.review,o.context);
  await until(()=>f.writes.length===3);o.review.quantity=999;o.context.expiresAt=f.now()+999999;o.context.isCurrent=()=>true;f.current(false);wait.resolve();await assert.rejects(reserved,/execution_revoked/);
  assert.equal(f.data().ledger.attempts[0].quantity,1);assert.equal(f.data().ledger.attempts[0].reservedCents,42);
});

test('own execution storage failures and ambiguous readback hold instead of granting dispatch',async()=>{
  for(const mode of ['write','after-dispatched','readback']){
    const f=fixture();await f.init();const o=f.offer();
    if(mode==='write')f.controls.beforeWrite=(_,n)=>{if(n===3)throw Error('synthetic storage failure');};
    if(mode==='after-dispatched')f.controls.afterWrite=(_,n)=>{if(n===4)throw Error('synthetic lost write acknowledgement');};
    if(mode==='readback')f.controls.afterWrite=(_,n)=>{if(n===4){const changed=f.data();changed.ledger.revision++;f.setData(changed);}};
    await assert.rejects(f.store.reserveForCommit(o.review,o.context),/own_ledger_unavailable/);assert.equal((await f.store.readBook()).reason,'own_ledger_unavailable');
    if(mode!=='write'){const restarted=OwnExecution.create({...f.options,storage:{read:async()=>f.data(),write:async()=>{throw Error('not needed');}}});assert.equal((await restarted.readBook(o.context.binding)).reason,'own_submission_unresolved');}
  }
});

test('own execution serializes concurrent reviews and cannot reuse a dispatched review after restart',async()=>{
  const f=fixture();await f.init();const a=f.offer('1'),b=f.offer('2');const results=await Promise.allSettled([f.store.reserveForCommit(a.review,a.context),f.store.reserveForCommit(b.review,b.context)]);
  assert.deepEqual(results.map(r=>r.status),['fulfilled','rejected']);assert.equal(f.data().ledger.attempts.length,1);assert.equal(f.store.claimPermit(results[0].value),results[0].value);
  const restored=OwnExecution.create(f.options);assert.equal(restored.claimPermit(results[0].value),null);await assert.rejects(restored.reserveForCommit(a.review,a.context),/review_already_used/);
});

test('own execution requires current quarter identity and cannot extend a permit deadline',async()=>{
  const f=fixture();await f.init();for(const change of ['window','action','binding']){
    const o=f.offer();if(change==='window')o.context.marketWindow.end=iso(Date.parse(o.context.marketWindow.end)+900000);if(change==='action')o.review.action='BUY_MORE';if(change==='binding')o.context.binding.roundKey='invented-round';
    await assert.rejects(f.store.reserveForCommit(o.review,o.context),/owned_review_unverified/);
  }
  const o=f.offer(),permit=await f.store.reserveForCommit(o.review,o.context);o.context.expiresAt=f.now()+999999;f.advance(2000);assert.equal(f.store.claimPermit(permit),null);f.advance(-1900);assert.equal(f.store.claimPermit(permit),null);assert.equal(f.data().ledger.attempts[0].state,'DISPATCHED');
  const g=fixture();await g.init();const next=g.offer(),fresh=await g.store.reserveForCommit(next.review,next.context);g.advance(-1);assert.equal(g.store.claimPermit(fresh),null);g.advance(2);
  assert.equal((await g.store.recordNativeOutcome(fresh.attemptId,g.packet(fresh))).reason,'own_submission_unresolved');
  const h=fixture();await h.init();const valid=h.offer(),positive=await h.store.reserveForCommit(valid.review,valid.context);assert.equal(h.store.claimPermit(positive),positive);
});

test('own execution accepts actual direct first results and retains fee conservation',async()=>{
  for(const [status,q,filled,remaining]of [['PENDING',1,0,1],['PARTIALLY_FILLED',2,1,1],['FILLED',1,1,0],['REJECTED',1,0,0],['CANCELED',1,0,0]]){
    const f=fixture();await f.init({contracts:2});const o=f.offer('1','round1','YES',q),permit=await f.store.reserveForCommit(o.review,o.context);assert.equal(f.store.claimPermit(permit),permit);f.advance(1);
    const book=await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,status,filled,remaining));assert.equal(f.data().ledger.attempts[0].state,status);
    assert.equal(book.currentRound.ownOrders.items[0].status,status);assert.equal(book.budget.reservedCents+book.budget.debitedCents,status==='PENDING'?42:status==='PARTIALLY_FILLED'?82:filled*40+2);
  }
});

test('own execution UNKNOWN or rejected projection persists a hold and never continues old known state',async()=>{
  for(const mode of ['decoder','projection']){
    const core=mode==='projection'?{...Core,applyOwnedReceipt(){throw Error('synthetic rejected projection');}}:Core,f=fixture({core});await f.init();const o=f.offer(),permit=await f.store.reserveForCommit(o.review,o.context);f.store.claimPermit(permit);f.advance(1);
    const packet=f.packet(permit);if(mode==='decoder')packet.receipt.contractFingerprint='different';const book=await f.store.recordNativeOutcome(permit.attemptId,packet);
    assert.equal(book.reason,'own_submission_unresolved');assert.equal(f.data().ledger.attempts[0].state,'UNKNOWN');assert.equal(book.budget.reservedCents,42);
    await f.store.stopRun({runId:'run1'});assert.equal((await f.store.readBook(o.context.binding)).reason,'own_submission_unresolved');
    const restored=OwnExecution.create(f.options);await assert.rejects(restored.enrollDeclaredPool({declared:true,ledgerId:'other',accountScope:'profile1',declaredCapCents:999}),/own_ledger_exists/);assert.equal((await restored.readBook(o.context.binding)).reason,'own_submission_unresolved');
  }
});

test('own execution revoked first responses cannot create ownership or rearm',async()=>{
  const f=fixture();await f.init();const o=f.offer(),permit=await f.store.reserveForCommit(o.review,o.context);f.store.claimPermit(permit);f.store.revoke();f.advance(1);
  const book=await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit));assert.equal(book.reason,'own_submission_unresolved');assert.equal(f.data().ledger.attempts[0].brokerOrderId,null);assert.equal(f.store.claimPermit(permit),null);
});

test('own execution known-ID resume after Stop is read-only and keeps original attempt provenance',async()=>{
  const f=fixture();await f.init();const o=f.offer(),permit=await f.store.reserveForCommit(o.review,o.context);f.store.claimPermit(permit);f.advance(1);
  await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'PENDING',0,1));const original=clone(f.data().contexts[0].attempt);await f.store.stopRun({runId:'run1'});f.advance(3000);
  const restored=OwnExecution.create(f.options),binding={documentId:'doc2',collectorCommandId:2,generation:2};
  const book=await restored.recordNativeOutcome(permit.attemptId,f.packet(permit,'FILLED',1,0,2,{binding,kind:'own_order_read'}));
  assert.equal(f.data().ledger.attempts[0].state,'FILLED');assert.equal(book.currentRound.ownPosition.quantity,1);assert.deepEqual(f.data().contexts[0].attempt,original);assert.equal(restored.claimPermit(permit),null);
});

test('own execution known earlier pending liability permits only a funded distinct current quarter',async()=>{
  const f=fixture();await f.init();const a=f.offer(),first=await f.store.reserveForCommit(a.review,a.context);f.store.claimPermit(first);f.advance(1);
  await f.store.recordNativeOutcome(first.attemptId,f.packet(first,'PENDING',0,1));const same=f.offer('2');await assert.rejects(f.store.reserveForCommit(same.review,same.context),/own_order_pending|cycle_quantity_exceeded/);
  const oldObserved=f.data().contexts[0].receipt.observedAt;f.advance(900000);const next=f.offer('2','round2');const before=await f.store.readBook(next.context.binding);
  assert.equal(before.currentRound.ownPosition.state,'none');assert.equal(before.priorOwnedRounds[0].observedAt,oldObserved);assert.equal(before.budget.reservedCents+before.budget.debitedCents,42);
  const second=await f.store.reserveForCommit(next.review,next.context),after=await f.store.readBook(next.context.binding);assert.equal(second.attemptId,'attempt2');assert.equal(after.budget.reservedCents+after.budget.debitedCents,84);
});

test('own execution only a correlated affirmative no-click can release a reservation',async()=>{
  const f=fixture();await f.init();const o=f.offer(),permit=await f.store.reserveForCommit(o.review,o.context);f.store.claimPermit(permit);f.advance(1);
  const proof={kind:'affirmed-no-click',clicked:false,dispatched:true,accountScope:'profile1',contractFingerprint:'terms-round1',reviewFingerprint:o.review.fingerprint,observedAt:f.now(),receivedAt:f.now()};
  const book=await f.store.recordNativeOutcome(permit.attemptId,{kind:'no-click',permit,proof});assert.equal(f.data().ledger.attempts[0].state,'NO_CLICK');assert.equal(book.budget.availableDeclaredCents,200);assert.equal(book.budget.reservedCents,0);
  const g=fixture();await g.init();const x=g.offer(),other=await g.store.reserveForCommit(x.review,x.context);g.store.claimPermit(other);g.advance(1);
  const held=await g.store.recordNativeOutcome(other.attemptId,{kind:'no-click',permit:other,proof:{...proof,kind:'user_pause'}});assert.equal(held.reason,'own_submission_unresolved');assert.equal(held.budget.reservedCents,42);
});

test('own execution preserves terminal fee uncertainty, prior pending fee uncertainty and run-cap holds',async()=>{
  for(const mode of ['terminal-fee','pending-fee','run-cap']){
    const f=fixture();await f.init({runCap:mode==='run-cap'?50:200});const o=f.offer(),permit=await f.store.reserveForCommit(o.review,o.context);f.store.claimPermit(permit);f.advance(1);
    const book=await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,mode==='pending-fee'?'PENDING':'FILLED',mode==='pending-fee'?0:1,mode==='pending-fee'?1:0,1,{fee:mode==='run-cap'?20:null}));
    assert.equal(book.state,'blocked');assert.equal(book.reason,mode==='run-cap'?'run_cap_exceeded':'own_fees_unknown');assert.equal(book.activeRun.runId,'run1');assert.equal(book.activeRun.quantitySettingsFingerprint,'size1');
    assert.equal(book.budget.reservedCents+book.budget.debitedCents,mode==='run-cap'?60:42);
    if(mode!=='pending-fee')assert.equal(book.currentRound.ownPosition.quantity,1);f.advance(900000);const next=f.offer('2','round2');
    assert.equal((await f.store.readBook(next.context.binding)).reason,mode==='run-cap'?'run_cap_exceeded':'own_fees_unknown');await assert.rejects(f.store.reserveForCommit(next.review,next.context),/run_cap_exceeded|own_fees_unknown/);
  }
});

test('own execution read targets retain known provenance without exposing a resumable authority anchor',async()=>{
  const f=fixture();await f.init();const o=f.offer(),permit=await f.store.reserveForCommit(o.review,o.context);f.store.claimPermit(permit);f.advance(1);
  await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'PENDING',0,1));const book=await f.store.readBook(o.context.binding),target=book.readTargets[0];
  assert.equal(target.attemptId,permit.attemptId);assert.equal(target.brokerOrderId,'orderattempt1');assert.equal(target.adapterId,'native-dom-v1');assert.equal(target.reviewFingerprint,o.review.fingerprint);
  assert.equal(Object.hasOwn(target,'attempt'),false);assert.equal(Object.hasOwn(target,'journalProof'),false);assert.equal(target.lastReceipt.observedAt,T+1);assert.equal(Object.isFrozen(target),true);
  const before=f.data(),count=f.writes.length;f.advance(900000);const unchanged=await f.store.recordNativeOutcome(permit.attemptId,{kind:'unobserved'});
  assert.deepEqual(f.data(),before);assert.equal(f.writes.length,count);assert.equal(unchanged.readTargets[0].lastReceipt.observedAt,T+1);assert.equal(unchanged.budget.reservedCents+unchanged.budget.debitedCents,42);
  const g=fixture();await g.init();const x=g.offer(),pending=await g.store.reserveForCommit(x.review,x.context);const unknown=await g.store.recordNativeOutcome(pending.attemptId,{kind:'unobserved'});
  assert.equal(unknown.reason,'own_submission_unresolved');assert.equal(g.data().ledger.attempts[0].state,'DISPATCHED');assert.equal(unknown.budget.reservedCents,42);
});

test('own execution applies the same declared budget and quantity policy to Manual and Auto runs',async()=>{
  for(const mode of ['manual','auto']){
    const f=fixture();await f.init({cap:80,mode});const wrong=f.offer();wrong.context.quantitySettingsFingerprint='changed';await assert.rejects(f.store.reserveForCommit(wrong.review,wrong.context),/quantity_settings_changed/);
    const o=f.offer(),permit=await f.store.reserveForCommit(o.review,o.context);f.store.claimPermit(permit);f.advance(1);await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'PENDING',0,1));
    f.advance(900000);const next=f.offer('2','round2');await assert.rejects(f.store.reserveForCommit(next.review,next.context),/declared_cap_exceeded/);assert.equal((await f.store.readBook(next.context.binding)).activeRun.mode,mode);
    assert.equal(f.data().ledger.attempts.length,1);
  }
});

test('own execution R1 verified ACK preserves unresolved ownership for same-worker and restart fills',async()=>{
  for(const restart of [false,true]){
    const f=fixture();await f.init();const o=f.offer(),permit=await f.store.reserveForCommit(o.review,o.context);f.store.claimPermit(permit);f.advance(1);
    const book=await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'ACKNOWLEDGED',0,1,1,{fee:null})),saved=f.data();
    assert.equal(book.reason,'own_submission_unresolved');assert.equal(saved.ledger.attempts[0].state,'UNKNOWN');assert.equal(saved.ledger.attempts[0].brokerOrderId,'orderattempt1');
    assert.equal(saved.contexts[0].receipt.status,'ACKNOWLEDGED');assert.equal(book.readTargets.length,1);assert.equal(book.budget.reservedCents+book.budget.debitedCents,42);
    assert.equal(saved.ledger.attempts[0].filledQuantity,0);assert.equal(saved.ledger.attempts[0].remainingQuantity,1);f.advance(1);
    const store=restart?OwnExecution.create(f.options):f.store,currentBinding=restart?{documentId:'doc2',collectorCommandId:2,generation:2}:null;
    const filled=await store.recordNativeOutcome(permit.attemptId,f.packet(permit,'FILLED',1,0,2,{kind:'own_order_read',binding:currentBinding}));
    assert.equal(f.data().ledger.attempts[0].state,'FILLED');assert.equal(filled.currentRound.ownPosition.quantity,1);assert.equal(store.claimPermit(permit),null);
  }
});

test('an identical private read of a confirmed fill does not rewrite its journal or consume another receipt sequence',async()=>{
  const f=fixture();await f.init({mode:'auto'});
  const o=f.offer(),permit=await f.store.reserveForCommit(o.review,o.context);
  f.store.claimPermit(permit);f.advance(1);
  await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit));
  const original=f.data(),writes=f.writes.length,sourceAt=f.now();
  f.advance(100);
  await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'FILLED',1,0,2,{kind:'own_order_read',sourceAt}));
  assert.equal(f.writes.length,writes);
  assert.deepEqual(f.data(),original);
  assert.equal(f.store.receiptStage(o.review.id,o.review.fingerprint,o.context.binding.roundKey),'filled_receipt');
  assert.equal(f.store.receiptStage('other',o.review.fingerprint,o.context.binding.roundKey),null);
  assert.equal(f.store.receiptStage(o.review.id,'other',o.context.binding.roundKey),null);
  assert.equal(f.store.receiptStage(o.review.id,o.review.fingerprint,'other'),null);
});

test('own execution R1 invalid or unverified ACK never creates owned identity',async()=>{
  for(const invalid of ['identity','request','binding','unknown','late']){
    const f=fixture();await f.init();const o=f.offer(),permit=await f.store.reserveForCommit(o.review,o.context);f.store.claimPermit(permit);f.advance(invalid==='late'?2000:1);
    const packet=f.packet(permit,'ACKNOWLEDGED',0,1,1,{fee:null});if(invalid==='identity')packet.receipt.contractFingerprint='other';if(invalid==='request')packet.proof.requestId='other';
    if(invalid==='binding')packet.currentBinding={...packet.currentBinding,generation:2};if(invalid==='unknown')packet.receipt.status='UNKNOWN';
    const book=await f.store.recordNativeOutcome(permit.attemptId,packet);assert.equal(book.reason,'own_submission_unresolved');assert.equal(f.data().ledger.attempts[0].brokerOrderId,null);
    assert.equal(f.data().contexts[0].receipt,null);assert.equal(book.readTargets.length,0);assert.equal(book.budget.reservedCents+book.budget.debitedCents,42);
  }
});

test('own execution R1 same-quarter relabeling cannot evade a durable one-contract cap',async()=>{
  for(const side of ['YES','NO']){
    const f=fixture();await f.init();const first=f.offer(),permit=await f.store.reserveForCommit(first.review,first.context);f.store.claimPermit(permit);f.advance(1);
    await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'PENDING',0,1));const before=f.data(),other=f.offer('2','different-label',side);
    assert.deepEqual(other.context.marketWindow,first.context.marketWindow);await assert.rejects(f.store.reserveForCommit(other.review,other.context),/own_quarter_identity_changed|cycle_quantity_exceeded/);
    assert.deepEqual(f.data(),before);assert.equal(f.data().ledger.attempts.length,1);
  }
});

test('own execution R1 actual next quarter preserves old liabilities and original window evidence',async()=>{
  const f=fixture();await f.init();const first=f.offer(),permit=await f.store.reserveForCommit(first.review,first.context);f.store.claimPermit(permit);f.advance(1);
  await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'PENDING',0,1));const original=f.data().contexts[0];assert.deepEqual(original.marketWindow,first.context.marketWindow);
  f.advance(900000);const next=f.offer('2','round2'),second=await f.store.reserveForCommit(next.review,next.context);assert.equal(second.attemptId,'attempt2');
  assert.deepEqual(f.data().contexts[0],original);assert.equal(Core.summarize(f.data().ledger).liabilityCents,84);const corrupt=f.data();corrupt.contexts[0].marketWindow=next.context.marketWindow;
  const broken=fixture({data:corrupt});assert.equal((await broken.store.readBook(next.context.binding)).reason,'own_ledger_unavailable');
});

test('own execution R1 permit cannot outlive its actual quarter even before request expiry',async()=>{
  const f=fixture();await f.init();f.advance(839500);const o=f.offer(),permit=await f.store.reserveForCommit(o.review,o.context);f.advance(600);
  assert.ok(f.now()<permit.expiresAt);assert.equal(f.store.claimPermit(permit),null);assert.equal(f.data().ledger.attempts[0].state,'DISPATCHED');
});

test('own execution R1 ACK learns matching PENDING with fresh read time and unchanged source time',async()=>{
  const f=fixture();await f.init();const o=f.offer(),permit=await f.store.reserveForCommit(o.review,o.context);f.store.claimPermit(permit);f.advance(1);
  await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'ACKNOWLEDGED',0,1,1,{fee:null}));f.advance(1);
  const pending=await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'PENDING',0,1,2,{fee:null,kind:'own_order_read',sourceAt:T+1}));
  assert.equal(f.data().ledger.attempts[0].state,'PENDING');assert.equal(pending.readTargets[0].lastReceipt.sourceUpdatedAt,T+1);assert.equal(pending.readTargets[0].lastReceipt.observedAt,T+2);
  assert.equal(pending.budget.reservedCents+pending.budget.debitedCents,42);
});

// Real canonical About text, official public-book identities and GTD binding for each synthetic quarter.
function datedTicket(f,id,side='YES'){
  const Market=require('../extension/market.js'),Public=require('../extension/public-records.js');
  const o=f.offer(id,'unused',side),w=o.context.marketWindow,now=iso(f.now());
  const format=(t,opts)=>new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',...opts}).format(Date.parse(t)).replace(/\s+/gu,' ');
  const date=t=>format(t,{month:'long',day:'numeric',year:'numeric'});
  const clock=t=>format(t,{hour:'numeric',minute:'2-digit',hour12:true,timeZoneName:'short'});
  const start=clock(w.start),end=clock(w.end),title='BTC 15 min · '+start.replace(/ (EST|EDT)$/,'')+'–'+end;
  const condition="If the simple average of the sixty seconds of CF Benchmarks' BRTI before "+end+' on '+date(w.end)
    +" is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before "+start+' on '+date(w.start)+', then the market resolves to Yes.';
  const threshold='100.00',terms=Market.parseAbout('Will the price of Bitcoin be at or above the $100.00 target price? '+condition,title,w);
  assert.ok(terms,'test clock has valid official About terms');
  const sourceUrl='https://robinhood.com/events/btc-'+Date.parse(w.start),roundKey=Market.roundKey(w,threshold,sourceUrl);
  const hex=Date.parse(w.start).toString(16).padStart(12,'0');
  const evidence={kind:'companion-public-book',sourceUrl,roundKey,eventId:'11111111-1111-4111-8111-'+hex,
    instrumentId:'22222222-2222-4222-8222-'+hex,symbol:'KXBTC15M-'+Date.parse(w.end),quoteState:'active',
    sourceUpdatedAt:now,receivedAt:now,validatedAt:now,identityVerifiedAt:now,metadataReceivedAt:now};
  const observation=Public.sanitizeObservation({sourceUrl,title,terms,window:w,observedAt:now,sourceHealth:{sourceStatus:'fresh',lastReadAt:now,lastSourceUpdateAt:now},
    acquisition:{generation:'fixture',cycleId:1,capturedAt:now,eventReadAt:now,spotReadAt:now,pairSkewMs:0,status:'paired'},
    pairs:['YES','NO'].map(side=>({side,threshold,condition:'or above',bid:40,ask:42,thresholdProvenance:'About',
      observedAt:now,provenance:'companion-public-book',quoteEvidence:evidence}))});
  const binding={sourceUrl,roundKey,contractFingerprint:Public.contractFingerprint(observation)};
  Object.assign(o.review.binding,binding);Object.assign(o.context.binding,binding);
  o.context.entryMarket={observation,binding};return o;
}

async function oldUnknown(f,acknowledged=false){
  const old=datedTicket(f,'old','NO'),permit=await f.store.reserveForCommit(old.review,old.context);
  assert.ok(f.store.claimPermit(permit));f.advance(1);
  await f.store.recordNativeOutcome(permit.attemptId,acknowledged?f.packet(permit,'ACKNOWLEDGED',0,1,1,{fee:null}):{kind:'missing'});
  assert.equal(f.data().ledger.attempts[0].state,'UNKNOWN');return {old,permit};
}

function autoMarker({context,review},permit){
  return {attemptId:permit.attemptId,ledgerId:permit.ledgerId,runId:context.runId,reviewFingerprint:review.fingerprint,
    roundKey:context.binding.roundKey,windowStart:context.marketWindow.start,windowEnd:context.marketWindow.end};
}

for(const state of ['RESERVED','DISPATCHED'])test('Auto hold keeps an expired earlier '+state+' charged at creation and rollover',async()=>{
  const f=fixture();await f.init({mode:'auto',cap:84});
  const older=datedTicket(f,'older');
  if(state==='RESERVED'){
    f.controls.beforeWrite=(_,n)=>{if(n===3)f.store.revoke();};
    await assert.rejects(f.store.reserveForCommit(older.review,older.context),/execution_revoked/);
    delete f.controls.beforeWrite;
  }else await f.store.reserveForCommit(older.review,older.context);
  assert.equal(f.data().ledger.attempts[0].state,state);
  f.advance(900000);
  const held=datedTicket(f,'held'),market=held.context.entryMarket;
  market.mode='auto';
  const permit=await f.store.reserveForCommit(held.review,held.context);
  assert.ok(f.store.claimPermit(permit));
  await f.store.recordNativeOutcome(permit.attemptId,{kind:'missing'});
  const marker=autoMarker(held,permit),before=f.data(),writes=f.writes.length;
  assert.equal(await f.store.heldAutoRunForMarket(marker,market),'run1');
  assert.equal((await f.store.readBook(market.binding,market)).reason,'own_submission_unresolved');
  f.advance(900000);
  const next=datedTicket(f,'next'),successor=next.context.entryMarket;
  successor.mode='auto';
  assert.equal(await f.store.heldAutoRunForMarket(marker,successor),'run1');
  const book=await f.store.readBook(successor.binding,successor);
  assert.equal(book.budget.reservedCents,84);assert.equal(book.budget.availableDeclaredCents,0);
  await assert.rejects(f.store.reserveForCommit(next.review,next.context),/declared_cap_exceeded/);
  assert.deepEqual(f.data(),before);assert.equal(f.writes.length,writes);

  const unexpired=clone(before);unexpired.contexts[0].attempt.expiresAt=f.now()+1;f.setData(unexpired);
  assert.equal(await f.store.heldAutoRunForMarket(marker,successor),null);
  const concurrent=clone(before),row=concurrent.ledger.attempts[0],context=concurrent.contexts[0];
  row.createdAt=row.updatedAt=context.attempt.createdAt=before.ledger.attempts[1].createdAt;
  context.marketWindow=held.context.marketWindow;context.attempt.expiresAt=held.context.expiresAt;
  f.setData(concurrent);
  assert.equal(await f.store.heldAutoRunForMarket(marker,successor),null,'the held quarter is never an older exception');
});

test('Auto hold accepts a later correlated fill only at the immediate verified successor',async()=>{
  const f=fixture();await f.init({mode:'auto'});
  const {old,permit}=await oldUnknown(f,true),marker=autoMarker(old,permit),market=old.context.entryMarket;
  assert.equal(await f.store.heldAutoRunForMarket(marker,market),'run1');
  f.advance(1);
  const late=f.packet(permit,'FILLED',1,0,2,{kind:'own_order_read'});
  await f.store.recordNativeOutcome(permit.attemptId,late);
  assert.equal(f.data().ledger.attempts[0].state,'FILLED');
  assert.equal(await f.store.heldAutoRunForMarket(marker,market),null,'a known outcome cannot create a hold');
  f.advance(900000);
  const successor=datedTicket(f,'next').context.entryMarket,before=f.data();
  assert.equal(await f.store.heldAutoRunForMarket(marker,successor),'run1');
  const book=await f.store.readBook(successor.binding,{...successor,mode:'auto'});
  assert.equal(book.budget.debitedCents,42);assert.equal(book.budget.availableDeclaredCents,158);
  assert.equal(book.priorMarketSubmissionHeld,undefined);
  assert.deepEqual(f.data(),before);assert.equal(f.store.claimPermit(permit),null);
  f.advance(900000);
  assert.equal(await f.store.heldAutoRunForMarket(marker,datedTicket(f,'skipped').context.entryMarket),null);
});

test('Auto hold rejects missing, stale, unrelated and stopped evidence for the exact unresolved attempt',async()=>{
  const f=fixture();await f.init({mode:'auto'});
  const {old,permit}=await oldUnknown(f),marker=autoMarker(old,permit),market=old.context.entryMarket;
  assert.equal(await f.store.heldAutoRunForMarket(marker),null);
  for(const key of Object.keys(marker))assert.equal(await f.store.heldAutoRunForMarket({...marker,[key]:'other'},market),null,key);
  const mismatch=clone(market);mismatch.binding.contractFingerprint+='changed';
  assert.equal(await f.store.heldAutoRunForMarket(marker,mismatch),null);
  f.advance(5000);
  assert.equal(await f.store.heldAutoRunForMarket(marker,market),null);
  f.advance(900000);
  const successor=datedTicket(f,'next').context.entryMarket;
  assert.equal(await f.store.heldAutoRunForMarket(marker,successor),'run1');
  for(const key of Object.keys(marker))assert.equal(await f.store.heldAutoRunForMarket({...marker,[key]:'other'},successor),null,key);
  await f.store.stopRun({runId:'run1'});
  assert.equal(await f.store.heldAutoRunForMarket(marker,successor),null);
  assert.equal(Core.summarize(f.data().ledger).reservedCents,42);
});

test('PR52 dated About fingerprint survives upgrade exactly and only admits the verified later market',async()=>{
  const f=fixture({at:Date.parse('2026-11-29T00:59:00Z')});await f.init({cap:84});
  const old=datedTicket(f,'old','NO'),observation=old.context.entryMarket.observation;
  // PR52 serialized sanitized terms in parser insertion order, omitting displayThreshold.
  const {displayThreshold,...terms}=observation.terms;
  const original={roundKey:observation.roundKey,sourceUrl:observation.sourceUrl,threshold:observation.threshold,terms};
  const raw=JSON.stringify(original);
  assert.notEqual(raw,old.context.binding.contractFingerprint);
  assert.deepEqual(JSON.parse(raw),JSON.parse(old.context.binding.contractFingerprint));
  old.context.binding.contractFingerprint=old.review.binding.contractFingerprint=raw;delete old.context.entryMarket;
  const permit=await f.store.reserveForCommit(old.review,old.context);assert.ok(f.store.claimPermit(permit));f.advance(1);
  await f.store.recordNativeOutcome(permit.attemptId,{kind:'missing'});await f.store.stopRun({runId:'run1'});
  const saved=f.data(),same=datedTicket(f,'same'),store=OwnExecution.create(f.options);
  assert.equal((await store.readBook(same.context.binding,same.context.entryMarket)).state,'blocked');
  f.advance(900000);const next=datedTicket(f,'next'),market=next.context.entryMarket;
  assert.equal((await store.readBook(next.context.binding)).reason,'own_submission_unresolved');
  for(const alter of [
    o=>{o.terms.displayThreshold=o.threshold;},o=>{o.terms.window.unknown=true;},o=>{o.unknown=true;},
    o=>{delete o.terms.averaging;},o=>{o.terms.condition=o.terms.condition.replace('at least','greater than');},
    o=>{o.terms.window.end=market.observation.window.end;},o=>{o.terms.source='BTC spot';},o=>{o.threshold='100.01';}
  ]){
    const invalid=clone(original);alter(invalid);const data=clone(saved);
    data.contexts[0].attempt.contractFingerprint=data.ledger.attempts[0].contractFingerprint=JSON.stringify(invalid);
    f.setData(data);const held=await store.readBook(next.context.binding,market);
    assert.equal(held.state,'blocked');assert.equal(held.priorMarketSubmissionHeld,undefined);assert.equal(held.budget.reservedCents,42);
  }
  f.setData(saved);const ready=await store.readBook(next.context.binding,market);
  assert.equal(ready.state,'ready');assert.equal(ready.priorMarketSubmissionHeld,true);
  assert.equal(ready.priorOwnedRounds[0].contractFingerprint,raw);assert.equal(ready.budget.reservedCents,42);
  assert.deepEqual(f.data(),saved);
  await store.beginRun({runId:'run2',mode:'manual',maxSpendCents:42,maxContractsPerCycle:1,maxPriceCents:99,quantitySettingsFingerprint:'size1'},market);
  next.context.runId='run2';await store.reserveForCommit(next.review,next.context);
  assert.deepEqual(f.data().contexts[0],saved.contexts[0]);assert.deepEqual(f.data().ledger.attempts[0],saved.ledger.attempts[0]);
  assert.equal(Core.summarize(f.data().ledger).liabilityCents,84);
});

test('explicit funded entry in the next verified market retains unknowns across New Year and restart in Manual and Auto',async()=>{
  for(const mode of ['manual','auto'])for(const firstReceipt of [false,true]){
    const f=fixture({at:Date.parse('2027-01-01T04:46:00Z')});await f.init({mode,cap:84});
    const {old}=await oldUnknown(f,firstReceipt);await f.store.stopRun({runId:'run1'});
    const saved=f.data();f.advance(900000);const next=datedTicket(f,'new'),market=next.context.entryMarket;
    next.context.runId='next';const store=OwnExecution.create(f.options);
    const run={runId:'next',mode,maxSpendCents:42,maxContractsPerCycle:1,maxPriceCents:99,quantitySettingsFingerprint:'size1'};
    assert.equal((await store.readBook(next.context.binding)).reason,'own_submission_unresolved');
    await assert.rejects(store.beginRun(run),/own_submission_unresolved/);
    const book=await store.beginRun(run,market);
    assert.equal(book.state,'ready');assert.equal(book.priorMarketSubmissionHeld,true);assert.equal(book.budget.availableDeclaredCents,42);
    assert.deepEqual(book.priorOrderMarkets,[{roundKey:old.context.binding.roundKey,...old.context.marketWindow}]);
    assert.equal(book.priorOwnedRounds[0].contractFingerprint,old.context.binding.contractFingerprint);
    assert.equal(book.priorOwnedRounds[0].sourceUrl,old.context.binding.sourceUrl);
    assert.equal(book.receiptEvidence,firstReceipt?'known_reference':'first_receipt_missing');
    const p=await store.reserveForCommit(next.review,next.context);assert.ok(store.claimPermit(p));
    assert.deepEqual(f.data().contexts[0],saved.contexts[0]);assert.deepEqual(f.data().ledger.attempts[0],saved.ledger.attempts[0]);
    assert.equal(Core.summarize(f.data().ledger).liabilityCents,84);
    const held=await store.readBook(next.context.binding,market);
    assert.equal(held.reason,'own_submission_unresolved');assert.equal(held.currentRound.ownOrders.state,'unknown');
    assert.equal(held.priorMarketSubmissionHeld,true);assert.deepEqual(held.priorOrderMarkets,book.priorOrderMarkets);
    assert.equal(held.priorOwnedRounds[0].reviewFingerprint,old.review.fingerprint);
  }
});

test('same display quarter in a later year uses the precise dated identities; either side still needs current evidence',async()=>{
  const f=fixture({at:Date.parse('2026-12-31T17:01:00Z')});await f.init();const {old}=await oldUnknown(f);
  const same=datedTicket(f,'now'),genuine=same.context.entryMarket;
  assert.equal((await f.store.readBook(same.context.binding,genuine)).reason,'own_submission_unresolved');
  f.advance(365*86400000);
  const next=datedTicket(f,'later','NO'),market=next.context.entryMarket;
  assert.equal(market.observation.title,genuine.observation.title);
  assert.notEqual(market.observation.exchangeContractId,genuine.observation.exchangeContractId);
  assert.notEqual(market.binding.roundKey,old.context.binding.roundKey);
  assert.equal((await f.store.readBook(next.context.binding,market)).state,'ready');
  for(const change of [
    m=>{m.binding.sourceUrl+='-wrong';},m=>{m.observation.terms.condition=m.observation.terms.condition.replace('at least','greater than');},
    m=>{m.observation.terms.condition=genuine.observation.terms.condition;},m=>{m.observation.pairs.pop();},
    m=>{m.observation.pairs[0].quoteEvidence.instrumentId=genuine.observation.exchangeContractId;},
    m=>{m.observation.sourceHealth.sourceStatus='stale';},m=>{m.observation.observedAt=iso(f.now()+1);},
    m=>{delete m.observation.acquisition;},m=>{m.observation.acquisition.spotReadAt=iso(f.now()-3000);},
  ]){
    const bad=clone(market);change(bad);const view=await f.store.readBook(next.context.binding,bad);
    assert.equal(view.reason,'own_submission_unresolved');assert.equal(view.priorOrderMarkets,undefined);
  }
  assert.equal((await f.store.readBook(null,market)).reason,'own_submission_unresolved');
  assert.equal((await f.store.readBook(next.context.binding,genuine)).reason,'own_submission_unresolved');
  const sameNative={...next.context,entryMarket:genuine};
  await assert.rejects(f.store.reserveForCommit(next.review,sameNative),/execution_revoked/);
  const unknownNoPermit=await f.store.readBook(next.context.binding,market);assert.equal(unknownNoPermit.budget.reservedCents,42);
  f.advance(5000);assert.equal((await f.store.readBook(next.context.binding,market)).reason,'own_submission_unresolved');
});

test('prior unknown does not hide fees, run or declared caps, including newly confirmed overrun',async()=>{
  for(const [cap,runCap,reason] of [[83,200,'declared_cap_exceeded'],[200,83,'run_cap_exceeded']]){
    const f=fixture();await f.init({cap,runCap});await oldUnknown(f);f.advance(900000);const next=datedTicket(f,'two');
    await assert.rejects(f.store.reserveForCommit(next.review,next.context),new RegExp(reason));
    assert.equal(f.data().ledger.attempts.length,1);assert.equal(Core.summarize(f.data().ledger).liabilityCents,42);
  }
  const f=fixture();await f.init({cap:200,runCap:42});const {permit}=await oldUnknown(f,true);await f.store.stopRun({runId:'run1'});
  f.advance(900000);const next=datedTicket(f,'two'),market=next.context.entryMarket;
  const later=f.packet(permit,'FILLED',1,0,2,{kind:'own_order_read',fee:5});await f.store.recordNativeOutcome(permit.attemptId,later);
  assert.equal((await f.store.readBook(next.context.binding,market)).reason,'run_cap_exceeded');
  assert.equal(Core.summarize(f.data().ledger).liabilityCents,45);
});

test('restart retains interrupted reserves and dispatches and requires both original expiry and verified market end',async()=>{
  for(const state of ['RESERVED','DISPATCHED','UNKNOWN']){
    const f=fixture();await f.init();const old=datedTicket(f,'one');
    if(state==='RESERVED'){
      f.controls.beforeWrite=(_,n)=>{if(n===3)f.store.revoke();};
      await assert.rejects(f.store.reserveForCommit(old.review,old.context),/execution_revoked/);
      delete f.controls.beforeWrite;
    }else{
      const p=await f.store.reserveForCommit(old.review,old.context);
      if(state==='UNKNOWN'){assert.ok(f.store.claimPermit(p));await f.store.recordNativeOutcome(p.attemptId,{kind:'missing'});}
    }
    const saved=f.data();assert.equal(saved.ledger.attempts[0].state,state);
    f.advance(3000);let next=datedTicket(f,'two');const store=OwnExecution.create(f.options);
    assert.equal((await store.readBook(next.context.binding,next.context.entryMarket)).reason,'own_submission_unresolved');
    f.advance(900000);next=datedTicket(f,'two');const market=next.context.entryMarket;
    for(const alter of [
      d=>{d.contexts[0].attempt.expiresAt=f.now()+1;},
      d=>{d.ledger.attempts[0].roundKey+='wrong-market';},
      d=>{const row=d.ledger.attempts[0];row.contractFingerprint=d.contexts[0].attempt.contractFingerprint=row.contractFingerprint.replace('CF Benchmarks','other');}
    ]){
      const broken=clone(saved);alter(broken);f.setData(broken);
      assert.equal((await store.readBook(next.context.binding,market)).reason,'own_submission_unresolved');
    }
    f.setData(saved);
    assert.equal((await store.readBook(next.context.binding,market)).state,'ready');
    await store.reserveForCommit(next.review,next.context);assert.deepEqual(f.data().contexts[0],saved.contexts[0]);
    assert.deepEqual(f.data().ledger.attempts[0],saved.ledger.attempts[0]);assert.equal(Core.summarize(f.data().ledger).liabilityCents,84);
  }
});

test('prior unknown cannot mask a terminal fee hold, a different run overrun or total cap overrun',async()=>{
  for(const [cap,runCap,fee,reason] of [[200,200,null,'own_fees_unknown'],[200,84,10,'run_cap_exceeded'],[84,200,10,'declared_cap_exceeded']]){
    const f=fixture();await f.init({cap,runCap});await oldUnknown(f);f.advance(900000);
    const second=datedTicket(f,'second'),p=await f.store.reserveForCommit(second.review,second.context);
    assert.ok(f.store.claimPermit(p));f.advance(1);
    await f.store.recordNativeOutcome(p.attemptId,f.packet(p,'FILLED',1,0,1,{fee}));
    await f.store.stopRun({runId:'run1'});f.advance(900000);const third=datedTicket(f,'third'),m=third.context.entryMarket;
    assert.equal(Core.summarize(f.data().ledger).blockedReason,'own_submission_unresolved');
    const projected=await f.store.readBook(third.context.binding,m);assert.equal(projected.reason,reason);
    assert.equal(projected.state,'blocked');assert.equal(projected.priorMarketSubmissionHeld,true);
    assert.deepEqual(projected.priorOrderMarkets,f.data().contexts.map((context,index)=>({
      roundKey:f.data().ledger.attempts[index].roundKey,...context.marketWindow})));
    assert.equal(projected.currentRound.initialBuyBlockedReason,reason);
    await assert.rejects(f.store.beginRun({runId:'third',mode:'auto',maxSpendCents:200,maxContractsPerCycle:1,maxPriceCents:99,quantitySettingsFingerprint:'size1'},m),new RegExp(reason));
  }
});

test('a late original receipt or expired public proof fences the current unused permit',async()=>{
  for(const cause of ['late outcome','expired proof']){
    const f=fixture();await f.init({cap:84});const {permit}=await oldUnknown(f,true);
    f.advance(900000);const next=datedTicket(f,'two');next.context.expiresAt=f.now()+15000;
    const p=await f.store.reserveForCommit(next.review,next.context);
    if(cause==='late outcome'){
      const later=f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'FILLED',1,0,2,{kind:'own_order_read',fee:5}));
      assert.equal(f.store.claimPermit(p),null);await later;assert.equal(Core.summarize(f.data().ledger).liabilityCents,87);
    }else{
      f.advance(5000);assert.ok(f.now()<p.expiresAt);assert.equal(f.store.claimPermit(p),null);
    }
    assert.equal(f.data().ledger.attempts[1].state,'DISPATCHED');assert.equal(f.store.claimPermit(p),null);
  }
});


async function duplicateHistoricalAttempts(mode){
  const f=fixture({at:Date.parse('2026-11-29T00:58:00Z')});await f.init({mode});
  const first=datedTicket(f,'first','NO'),one=await f.store.reserveForCommit(first.review,first.context);
  assert.ok(f.store.claimPermit(one));f.advance(1);
  await f.store.recordNativeOutcome(one.attemptId,f.packet(one,'CANCELED',0,0));
  const retry=datedTicket(f,'retry','NO'),two=await f.store.reserveForCommit(retry.review,retry.context);
  assert.ok(f.store.claimPermit(two));f.advance(1);await f.store.recordNativeOutcome(two.attemptId,{kind:'missing'});
  f.advance(1);const conflicting=f.packet(one,'FILLED',1,0,2,{kind:'own_order_read'});
  conflicting.receipt.brokerOrderId='unrelated-synthetic-order';await f.store.recordNativeOutcome(one.attemptId,conflicting);
  assert.deepEqual(f.data().ledger.attempts.map(a=>a.state),['UNKNOWN','UNKNOWN']);
  assert.equal(Core.summarize(f.data().ledger).liabilityCents,84);
  return {f,first};
}

for(const mode of ['manual','auto'])test('ROLLOVER proof coalesces identical historical markets without coalescing '+mode+' attempts or liabilities',async()=>{
  const {f,first}=await duplicateHistoricalAttempts(mode),Public=require('../extension/public-records.js');
  const {createSafetySupervisor}=require('../companion/safety-supervisor.cjs');
  const {emptyState,validState}=require('../companion/incident-store.cjs');
  let saved=emptyState();const supervisor=createSafetySupervisor({now:f.now,store:{supported:true,load:()=>saved,save:value=>{assert.equal(validState(value),true);saved=clone(value);}}});
  const input=ticket=>{const at=iso(f.now()),spot={price:'$101.00',observedAt:at,lastReadAt:at,lastSourceUpdateAt:at,sourceStatus:'fresh'};
    return {connection:{connected:true,generation:'fixture',instanceId:'11111111-1111-4111-8111-111111111111',disconnectSequence:0,hardDisconnectSequence:0},
      collectorStopped:false,executionUncertain:true,executionIssueRound:first.context.binding.roundKey,
      snapshot:Public.snapshot(ticket.context.entryMarket.observation,spot,false,'recording',f.now())};};
  const incident=supervisor.observe(input(first));
  await f.store.stopRun({runId:'run1'});const stopped=f.data();f.advance(900000);
  const next=datedTicket(f,'next'),store=OwnExecution.create(f.options),m=next.context.entryMarket;
  assert.equal(supervisor.observe(input(next)).ratingsOnlyReady,true);
  const writes=f.writes.length,book=await store.readBook(next.context.binding,m);
  const prior={roundKey:first.context.binding.roundKey,...first.context.marketWindow};
  assert.equal(book.state,'ready');assert.deepEqual(book.priorOrderMarkets,[prior]);
  assert.equal(book.priorOwnedRounds.length,2);assert.equal(book.budget.reservedCents,82);assert.equal(book.budget.debitedCents,2);
  const {eventId,instrumentId,symbol}=m.observation.pairs[0].quoteEvidence;
  const proof={eventId,instrumentId,symbol,incidentId:incident.incidentId,observerGeneration:'fixture',
    roundKey:m.binding.roundKey,contractFingerprint:m.binding.contractFingerprint,priorOrderMarkets:book.priorOrderMarkets};
  assert.equal(supervisor.scopePriorOrderStart({...proof,priorOrderMarkets:[prior,prior]},m.observation,true),false);
  assert.equal(supervisor.scopePriorOrderStart(proof,m.observation,true),true);
  assert.deepEqual(f.data(),stopped);assert.equal(f.writes.length,writes);
  await store.beginRun({runId:'next',mode,maxSpendCents:200,maxContractsPerCycle:1,maxPriceCents:99,quantitySettingsFingerprint:'size1'},m);
  next.context.runId='next';const permit=await store.reserveForCommit(next.review,next.context);assert.ok(store.claimPermit(permit));
  await store.recordNativeOutcome(permit.attemptId,{kind:'missing'});
  assert.equal((await store.readBook(next.context.binding,m)).reason,'own_submission_unresolved');
  await assert.rejects(store.reserveForCommit(next.review,next.context),/review_already_used/);
  const blocked=datedTicket(f,'same');blocked.context.runId='next';await assert.rejects(store.reserveForCommit(blocked.review,blocked.context),/own_submission_unresolved/);
  assert.deepEqual(f.data().ledger.attempts.slice(0,2),stopped.ledger.attempts);assert.deepEqual(f.data().contexts.slice(0,2),stopped.contexts);
  await store.stopRun({runId:'next'});const later=f.data();f.advance(900000);
  const third=datedTicket(f,'third'),restarted=OwnExecution.create(f.options);
  const latest=await restarted.readBook(third.context.binding,third.context.entryMarket);
  assert.equal(latest.state,'ready');assert.deepEqual(latest.priorOrderMarkets,[prior,{roundKey:next.context.binding.roundKey,...next.context.marketWindow}]);
  assert.equal(latest.priorOwnedRounds.length,3);assert.equal(latest.budget.reservedCents+latest.budget.debitedCents,126);
  assert.deepEqual(f.data(),later);
});

test('ROLLOVER proof uses a matched historical receipt to name the incident market while other exposure stays reserved',async()=>{
  const Public=require('../extension/public-records.js'),{createSafetySupervisor}=require('../companion/safety-supervisor.cjs');
  const {emptyState}=require('../companion/incident-store.cjs');
  for(const mode of ['manual','auto'])for(const unresolved of [false,true]){
    const f=fixture({at:Date.parse('2026-11-29T00:58:00Z')});await f.init({mode});
    const first=datedTicket(f,'first','NO'),one=await f.store.reserveForCommit(first.review,first.context);
    assert.ok(f.store.claimPermit(one));f.advance(1);
    await f.store.recordNativeOutcome(one.attemptId,f.packet(one,'ACKNOWLEDGED',0,1,1,{fee:null}));
    const row=ticket=>({roundKey:ticket.context.binding.roundKey,...ticket.context.marketWindow});
    const origin=row(first),connection={connected:true,generation:'fixture',instanceId:'fixture-worker',hardDisconnectSequence:0};
    const snapshot=ticket=>{const at=iso(f.now()),spot={price:'$101.00',observedAt:at,lastReadAt:at,lastSourceUpdateAt:at,sourceStatus:'fresh'};
      return Public.snapshot(ticket.context.entryMarket.observation,spot,false,'recording',f.now());};
    const supervisor=createSafetySupervisor({now:f.now,store:{supported:true,load:emptyState,save(){}}});
    const observed=ticket=>supervisor.observe({connection,snapshot:snapshot(ticket),executionUncertain:true,executionIssueRound:origin.roundKey});
    const incident=observed(datedTicket(f,'fresh-origin'));assert.ok(incident.incidentId);
    await f.store.stopRun({runId:'run1'});f.advance(900000);
    let another;
    if(unresolved){
      another=datedTicket(f,'another');another.context.runId='second';
      await f.store.beginRun({runId:'second',mode,maxSpendCents:100,maxContractsPerCycle:1,maxPriceCents:99,quantitySettingsFingerprint:'size1'},another.context.entryMarket);
      const two=await f.store.reserveForCommit(another.review,another.context);assert.ok(f.store.claimPermit(two));f.advance(1);
      await f.store.recordNativeOutcome(two.attemptId,{kind:'missing'});await f.store.stopRun({runId:'second'});f.advance(900000);
    }
    const late=f.packet(one,'FILLED',1,0,2,{kind:'own_order_read',binding:{documentId:'fresh-doc',collectorCommandId:2,generation:2}});
    late.proof.requestStartedAt=f.now();
    const reconciled=await f.store.recordNativeOutcome(one.attemptId,late);
    assert.equal(f.data().ledger.attempts[0].state,'FILLED');assert.equal(reconciled.currentRound.ownOrders.filledEntryQuantity,1);
    const current=datedTicket(f,'current'),market=current.context.entryMarket,before=f.data(),writes=f.writes.length;
    assert.equal(observed(current).ratingsOnlyReady,true);
    const book=await OwnExecution.create(f.options).readBook(market.binding,market);
    assert.equal(book.state,'ready');assert.equal(book.currentRound.initialBuyBlockedReason,null);
    assert.equal(book.priorMarketSubmissionHeld,unresolved?true:undefined);
    assert.equal(book.budget.debitedCents,42);assert.equal(book.budget.reservedCents,unresolved?42:0);
    const {eventId,instrumentId,symbol}=market.observation.pairs[0].quoteEvidence;
    const proof={eventId,instrumentId,symbol,incidentId:incident.incidentId,observerGeneration:'fixture',roundKey:market.binding.roundKey,
      contractFingerprint:market.binding.contractFingerprint,priorOrderMarkets:book.priorOrderMarkets};
    if(unresolved)assert.equal(supervisor.scopePriorOrderStart({...proof,priorOrderMarkets:[row(another)]},market.observation,true),false);
    assert.deepEqual(book.priorOrderMarkets,unresolved?[origin,row(another)]:[origin]);
    assert.equal(supervisor.scopePriorOrderStart(proof,market.observation,true),true);
    assert.deepEqual(f.data(),before);assert.equal(f.writes.length,writes);
    assert.equal((await f.store.readBook(market.binding)).priorOrderMarkets,undefined,'unscoped UI book carries no market proof');
  }
});

test('historical market identity requires a canonical correlated receipt and never consumes a current-market hold',async()=>{
  for(const kind of ['PENDING','NO_CLICK']){
    const f=fixture({at:Date.parse('2026-11-29T00:58:00Z')});await f.init();
    const old=datedTicket(f,'old'),permit=await f.store.reserveForCommit(old.review,old.context);
    assert.ok(f.store.claimPermit(permit));f.advance(1);
    if(kind==='PENDING')await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'PENDING',0,1));
    else{
      const proof={kind:'affirmed-no-click',clicked:false,dispatched:true,accountScope:'profile1',contractFingerprint:old.context.binding.contractFingerprint,
        reviewFingerprint:old.review.fingerprint,observedAt:f.now(),receivedAt:f.now()};
      await f.store.recordNativeOutcome(permit.attemptId,{kind:'no-click',permit,proof});
    }
    assert.equal(f.data().ledger.attempts[0].state,kind);
    const same=datedTicket(f,'same'),current=await f.store.readBook(same.context.binding,same.context.entryMarket);
    assert.equal(current.priorOrderMarkets,undefined);
    assert.equal(current.currentRound.initialBuyBlockedReason,kind==='PENDING'?'own_order_pending':null);
    f.advance(900000);const next=datedTicket(f,'next'),market=next.context.entryMarket;
    const later=await f.store.readBook(market.binding,market);
    assert.equal(later.priorMarketSubmissionHeld,undefined);
    if(kind==='NO_CLICK'){assert.equal(later.priorOrderMarkets,undefined);continue;}
    assert.deepEqual(later.priorOrderMarkets,[{roundKey:old.context.binding.roundKey,...old.context.marketWindow}]);
    assert.equal(later.budget.reservedCents,40);assert.equal(later.budget.debitedCents,2);
    const invalidTerms=f.data();
    invalidTerms.ledger.attempts[0].contractFingerprint=invalidTerms.contexts[0].attempt.contractFingerprint=
      invalidTerms.contexts[0].receipt.contractFingerprint='malformed-contract';
    f.setData(invalidTerms);
    const malformed=await OwnExecution.create(f.options).readBook(market.binding,market);
    assert.equal(malformed.priorOrderMarkets,undefined);assert.deepEqual(malformed.budget,later.budget);
    const wrongReceipt=f.data();wrongReceipt.contexts[0].receipt.brokerOrderId='different-foreign-order';f.setData(wrongReceipt);
    const foreign=await OwnExecution.create(f.options).readBook(market.binding,market);
    assert.equal(foreign.reason,'own_ledger_unavailable');assert.equal(foreign.priorOrderMarkets,undefined);
  }
});

test('ambiguous known receipts cannot displace the uniquely scoped unresolved market or block an unrelated current one',async()=>{
  const Market=require('../extension/market.js'),Public=require('../extension/public-records.js');
  for(const unresolved of [false,true]){
    const f=fixture({at:Date.parse('2026-11-29T00:58:00Z')});await f.init();
    const first=datedTicket(f,'first'),one=await f.store.reserveForCommit(first.review,first.context);
    assert.ok(f.store.claimPermit(one));f.advance(1);
    await f.store.recordNativeOutcome(one.attemptId,f.packet(one,'CANCELED',0,0));
    const retry=datedTicket(f,'retry'),two=await f.store.reserveForCommit(retry.review,retry.context);
    assert.ok(f.store.claimPermit(two));f.advance(1);
    await f.store.recordNativeOutcome(two.attemptId,unresolved?{kind:'missing'}:f.packet(two));
    const old=f.data(),attempt=old.ledger.attempts[0],context=old.contexts[0],original=JSON.parse(attempt.contractFingerprint);
    const sourceUrl=attempt.sourceUrl+'-alternate',roundKey=Market.roundKey(context.marketWindow,original.threshold,sourceUrl);
    const contractFingerprint=Public.contractFingerprint({...original,roundKey,sourceUrl});
    Object.assign(attempt,{roundKey,sourceUrl,contractFingerprint});
    context.attempt.contractFingerprint=context.receipt.contractFingerprint=contractFingerprint;
    f.setData(old);f.advance(900000);const next=datedTicket(f,'next'),market=next.context.entryMarket;
    const book=await OwnExecution.create(f.options).readBook(market.binding,market);
    assert.equal(book.state,'ready');assert.equal(book.currentRound.initialBuyBlockedReason,null);
    assert.deepEqual(book.priorOrderMarkets,unresolved?[{roundKey:retry.context.binding.roundKey,...retry.context.marketWindow}]:undefined);
    assert.equal(book.priorMarketSubmissionHeld,unresolved?true:undefined);
    assert.equal(book.priorIdentityConflict,true);
    assert.equal(book.budget.reservedCents,unresolved?42:0);assert.equal(book.budget.debitedCents,unresolved?2:44);
    assert.deepEqual(f.data(),old);
  }
});

for(const mode of ['manual','auto'])test('ROLLOVER omits conflicting '+mode+' prior identity proof but reserves both historical exposures',async()=>{
  const {f}=await duplicateHistoricalAttempts(mode),Market=require('../extension/market.js'),Public=require('../extension/public-records.js');
  const before=f.data(),attempt=before.ledger.attempts[1],context=before.contexts[1],original=JSON.parse(attempt.contractFingerprint);
  const sourceUrl=attempt.sourceUrl+'-different',roundKey=Market.roundKey(context.marketWindow,original.threshold,sourceUrl);
  const fingerprint=Public.contractFingerprint({...original,roundKey,sourceUrl});
  Object.assign(attempt,{roundKey,sourceUrl,contractFingerprint:fingerprint});context.attempt.contractFingerprint=fingerprint;
  f.setData(before);f.advance(900000);const next=datedTicket(f,'next'),writes=f.writes.length,store=OwnExecution.create(f.options);
  const book=await store.readBook(next.context.binding,next.context.entryMarket);
  assert.equal(book.state,'ready');assert.equal(book.reason,null);assert.equal(book.priorOrderMarkets,undefined);
  assert.equal(book.priorIdentityConflict,true);assert.equal(book.currentRound.initialBuyBlockedReason,null);assert.equal(book.priorOwnedRounds.length,2);
  assert.equal(book.budget.reservedCents+book.budget.debitedCents,84);assert.deepEqual(f.data(),before);assert.equal(f.writes.length,writes);
});
test('Predict history waits through three windows and journals only verified late updates once',async()=>{
  for(const mode of ['manual','auto'])for(const path of [
    [['FILLED',1,0,2],['SETTLED',1,0,2]],
    [['CANCELED',0,0,0]],
    [['REJECTED',0,0,0]]
  ]){
    const f=fixture();await f.init({cap:100,mode});
    const {review,context}=f.offer();
    const permit=await f.store.reserveForCommit(review,context);
    assert.equal(f.store.claimPermit(permit),permit);
    f.advance(1);await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'ACKNOWLEDGED',0,1,1,{fee:null}));
    const stage=()=>f.store.receiptStage(review.id,review.fingerprint,context.binding.roundKey);
    assert.equal(stage(),mode==='auto'?'reference_pending':null);
    const initial=f.data(),sourceAt=f.now();
    const read=(rows,opts={})=>f.store.reconcilePredictHistory({
      rows,binding:{documentId:'history-doc',collectorCommandId:0,generation:1},requestId:'history-request',
      requestStartedAt:f.now()-1,observedAt:f.now(),receivedAt:f.now(),isCurrent:()=>true,...opts});
    for(let quarter=1;quarter<=3;quarter++){
      f.advance(900000);
      const before=f.writes.length;
      assert.equal(await read([]),0);
      assert.equal(f.writes.length,before);
      assert.equal((await f.store.readBook()).budget.availableDeclaredCents,58);
      assert.deepEqual(f.data(),initial);
      assert.equal(stage(),mode==='auto'?'reference_pending':null);
    }
    for(const [status,filledQuantity,remainingQuantity,feeCents] of path){
      const row={brokerOrderId:'order'+permit.attemptId,sourceUrl:context.binding.sourceUrl,side:review.side,
        quantity:review.quantity,limitCents:review.limitCents,status,filledQuantity,remainingQuantity,feeCents,feeUnit:'cents',sourceUpdatedAt:f.now()-1};
      const before=f.data(),writes=f.writes.length;
      for(const rows of [[{...row,sourceUrl:'https://robinhood.com/events/unrelated'}],[row,row],
        [{...row,sourceUpdatedAt:sourceAt-1}],[{...row,brokerOrderId:'unrelated-order'}]]){
        assert.equal(await read(rows),0);
        assert.deepEqual(f.data(),before);
      }
      assert.equal(await read([row],{isCurrent:()=>false}),null);
      assert.equal(await read([row]),1);
      assert.equal(f.data().ledger.attempts[0].state,status);
      assert.equal(stage(),mode==='manual'?null:status==='FILLED'?'filled_receipt':'terminal_receipt');
      assert.equal(f.data().ledger.revision,before.ledger.revision+1);
      assert.equal(f.writes.length,writes+1);
      assert.deepEqual(f.data().contexts[0].attempt,initial.contexts[0].attempt);
      f.advance(1);
      assert.equal(await read([row]),0);
      assert.equal(f.writes.length,writes+1);
    }
    const status=path.at(-1)[0],budget=(await f.store.readBook()).budget;
    assert.equal(budget.availableDeclaredCents,status==='SETTLED'?58:100);
  }
});

test('receipt readback loses authority on storage failure and never reuses a different attempt',async()=>{
  const f=fixture();await f.init({mode:'auto'});
  const first=f.offer(),permit=await f.store.reserveForCommit(first.review,first.context);
  f.store.claimPermit(permit);f.advance(1);
  await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit));
  const stage=o=>f.store.receiptStage(o.review.id,o.review.fingerprint,o.context.binding.roundKey);
  assert.equal(stage(first),'filled_receipt');
  f.advance(900000);
  const second=f.offer('2','next','NO'),next=await f.store.reserveForCommit(second.review,second.context);
  assert.equal(f.store.claimPermit(next),next);
  assert.equal(stage(first),null);assert.equal(stage(second),null);
  f.advance(1);
  await f.store.recordNativeOutcome(next.attemptId,f.packet(next,'PENDING',0,1));
  assert.equal(stage(second),'pending_receipt');
  f.controls.read=()=>null;
  assert.equal((await f.store.readBook()).reason,'own_ledger_unavailable');
  assert.equal(stage(second),null);
});

for(const completionSeen of [true,false])test('delayed fill evidence survives reopening without inventing ownership, completion '+completionSeen,async()=>{
  const f=fixture();await f.init();
  const {review,context}=f.offer(),permit=await f.store.reserveForCommit(review,context);
  f.store.claimPermit(permit);f.advance(1);
  const completion={attemptId:permit.attemptId,submitRequestId:permit.submitRequestId,reviewId:review.id,generation:1,observedAt:f.now(),priceCents:40};
  await f.store.recordNativeOutcome(permit.attemptId,completionSeen?{kind:'completion',permit,
    currentBinding:{documentId:'doc1',collectorCommandId:1,generation:1},completion,requestStartedAt:T,receivedAt:f.now()}:{kind:'unknown'});
  const initial=f.data(),before=await f.store.readBook();
  let evidence,writes=0;
  f.options.storage.history=()=>clone(evidence);
  f.options.storage.writeHistory=async value=>{writes++;return evidence=clone(value);};
  f.advance(3*900000);
  const match={attemptId:permit.attemptId,priceCents:39,feeCents:2};
  const record=(matches,extra={})=>f.store.recordHistoryFills({ledgerId:before.ledgerId,revision:before.revision,
    observedAt:f.now(),isCurrent:()=>true,matches,...extra});
  for(const bad of [{priceCents:41},{feeCents:-1},{attemptId:'other'},{priceCents:0}])
    assert.equal(await record([{...match,...bad}]),null);
  for(const bad of [{ledgerId:'other'},{revision:999},{isCurrent:()=>false},{observedAt:f.now()-5000}])
    assert.equal(await record([match],bad),null);
  assert.equal(await record([match,match]),null);assert.equal(writes,0);
  assert.equal(await record([match]),1);assert.equal(await record([match]),0);
  assert.equal(await record([{...match,feeCents:3}]),null);assert.equal(writes,1);
  const check=async()=>OwnExecution.create(f.options).readBook();
  const reopened=await check();
  assert.equal(reopened.historyFills.length,1);
  assert.deepEqual(reopened.historyFills[0],{side:'YES',quantity:1,priceCents:39,feeCents:2,completionSeen,
    marketWindow:context.marketWindow,observedAt:f.now()});
  assert.deepEqual(reopened.budget,before.budget);assert.equal(reopened.reason,before.reason);
  assert.deepEqual(f.data(),initial);assert.deepEqual(reopened.readTargets,[]);
  evidence.profileScope='other';assert.equal((await check()).historyFills,undefined);
  evidence.profileScope=before.profileScope;evidence.rows[0].priceCents=41;
  assert.equal((await check()).historyFills,undefined);
  assert.deepEqual((await check()).budget,before.budget);
});

test('a failed auxiliary history write leaves the journal and duplicate protection usable',async()=>{
  const f=fixture();await f.init();
  const {review,context}=f.offer(),permit=await f.store.reserveForCommit(review,context);
  f.store.claimPermit(permit);f.advance(1);
  await f.store.recordNativeOutcome(permit.attemptId,{kind:'unknown'});
  const prior=await f.store.readBook(),saved=f.data();
  const job={ledgerId:prior.ledgerId,revision:prior.revision,observedAt:f.now(),isCurrent:()=>true,
    matches:[{attemptId:permit.attemptId,priceCents:38,feeCents:1}]};
  f.options.storage.writeHistory=async()=>{throw Error('disk full');};
  await assert.rejects(f.store.recordHistoryFills(job),/disk full/);
  f.options.storage.writeHistory=async()=>null;
  assert.equal(await f.store.recordHistoryFills(job),null);
  assert.deepEqual(await f.store.readBook(),prior);assert.deepEqual(f.data(),saved);
});

test('a direct completion without an ID survives restart without changing receipt or spending authority',async()=>{
  const f=fixture();await f.init();
  const {review,context}=f.offer(),permit=await f.store.reserveForCommit(review,context);
  f.store.claimPermit(permit);f.advance(1);
  const completion={attemptId:permit.attemptId,submitRequestId:permit.submitRequestId,reviewId:review.id,generation:1,observedAt:f.now(),priceCents:39.5};
  const packet={kind:'completion',permit,currentBinding:{documentId:'doc1',collectorCommandId:1,generation:1},completion,requestStartedAt:T,receivedAt:f.now()};
  const result=await f.store.recordNativeOutcome(permit.attemptId,packet);
  assert.equal(result.reason,'own_submission_unresolved');assert.equal(result.receiptEvidence,'first_receipt_missing');
  assert.equal(result.currentRound.initialBuyBlockedReason,'own_submission_unresolved');
  assert.equal(result.budget.reservedCents,42);assert.equal(result.budget.debitedCents,0);assert.deepEqual(result.readTargets,[]);
  assert.equal(result.currentRound.ownOrders.submissionPendingQuantity,1);assert.equal(result.currentRound.ownOrders.filledEntryQuantity,0);
  assert.deepEqual(result.observedCompletions,[{attemptId:'attempt1',roundKey:'round1',contractFingerprint:'terms-round1',sourceUrl:'https://robinhood.com/events/synthetic',
    side:'YES',quantity:1,limitCents:40,priceCents:39.5,observedAt:T+1,marketWindow:context.marketWindow}]);
  const saved=f.data(),writes=f.writes.length;
  assert.equal(saved.contexts[0].receipt,null);assert.equal(saved.ledger.attempts[0].brokerOrderId,null);assert.equal(saved.ledger.attempts[0].state,'UNKNOWN');
  await f.store.recordNativeOutcome(permit.attemptId,packet);
  await f.store.recordNativeOutcome(permit.attemptId,{kind:'no-click',permit,proof:{kind:'affirmed-no-click',clicked:false,dispatched:true,
    accountScope:'profile1',contractFingerprint:'terms-round1',reviewFingerprint:review.fingerprint,observedAt:f.now(),receivedAt:f.now()}});
  assert.deepEqual(f.data(),saved);assert.equal(f.writes.length,writes);
  const {journal,observations}=OwnExecution.separateObservations(saved);
  assert.deepEqual(observations,[{attemptId:'attempt1',priceCents:39.5,observedAt:T+1}]);
  assert.deepEqual(Object.keys(journal.contexts[0]).sort(),['attempt','marketWindow','receipt']);
  const marker={schema:'app-owned-enrollment/v1',ledgerId:'ledger1',profileScope:'profile1',observations};
  assert.deepEqual(OwnExecution.restoreObservations(journal,marker),saved);
  for(const invalid of [{ledgerId:'other'},{profileScope:'other'},{observations:[...observations,...observations]},
    {observations:[{...observations[0],priceCents:41}]},{observations:[{...observations[0],observedAt:T-1}]}]){
    const restored=fixture({data:OwnExecution.restoreObservations(journal,{...marker,...invalid}),at:T+2});
    const book=await restored.store.readBook(review.binding);
    assert.equal(book.reason,'own_submission_unresolved');assert.equal(book.budget.reservedCents,42);assert.equal(book.observedCompletions,undefined);
  }
  const restored=fixture({data:OwnExecution.restoreObservations(journal,marker),at:T+2});
  assert.deepEqual((await restored.store.readBook()).observedCompletions,result.observedCompletions);
  const retry=restored.offer('2');await assert.rejects(restored.store.reserveForCommit(retry.review,retry.context),/own_submission_unresolved/);
});

test('a completion diagnostic needs the live original permit, binding and dispatch interval',async()=>{
  for(const mode of ['wrong-request','wrong-attempt','wrong-review','wrong-generation','wrong-document','future','price','expired','revoked','unused']){
    const f=fixture();await f.init();const {review,context}=f.offer(),permit=await f.store.reserveForCommit(review,context);
    if(mode!=='unused')f.store.claimPermit(permit);f.advance(mode==='expired'?2000:1);
    const completion={attemptId:'attempt1',submitRequestId:'submit1',reviewId:'review1',generation:1,observedAt:f.now(),priceCents:40};
    const currentBinding={documentId:'doc1',collectorCommandId:1,generation:1};
    if(mode==='wrong-request')completion.submitRequestId='other';
    if(mode==='wrong-attempt')completion.attemptId='other';
    if(mode==='wrong-review')completion.reviewId='other';
    if(mode==='wrong-generation')completion.generation++;
    if(mode==='wrong-document')currentBinding.documentId='other';
    if(mode==='future')completion.observedAt++;
    if(mode==='price')completion.priceCents++;
    if(mode==='revoked')f.store.revoke();
    const book=await f.store.recordNativeOutcome(permit.attemptId,{kind:'completion',permit,currentBinding,completion,requestStartedAt:T,receivedAt:f.now()});
    assert.equal(book.observedCompletions,undefined,mode);assert.equal(book.reason,'own_submission_unresolved',mode);assert.equal(book.budget.reservedCents,42,mode);
  }
});

test('delayed fees for a confirmed fill change the reserved cost exactly once with a newer source update',async()=>{
  const f=fixture();await f.init();const {review,context}=f.offer(),permit=await f.store.reserveForCommit(review,context);
  f.store.claimPermit(permit);f.advance(1);
  await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'FILLED',1,0,1,{fee:null}));
  const saved=f.data(),receipt=saved.contexts[0].receipt,restored=OwnExecution.create(f.options);
  assert.equal((await restored.readBook()).budget.reservedCents,2);
  f.advance(1800000);
  const read=rows=>restored.reconcilePredictHistory({rows,binding:{documentId:'history',collectorCommandId:0,generation:1},requestId:'check',
    requestStartedAt:f.now()-1,observedAt:f.now(),receivedAt:f.now(),isCurrent:()=>true});
  const row={brokerOrderId:receipt.brokerOrderId,sourceUrl:context.binding.sourceUrl,side:'YES',quantity:1,limitCents:40,status:'FILLED',
    filledQuantity:1,remainingQuantity:0,feeCents:3,feeUnit:'cents',sourceUpdatedAt:f.now()-1};
  assert.equal(await read([{...row,sourceUpdatedAt:receipt.sourceUpdatedAt}]),0);
  assert.equal(await read([row,row]),0);assert.deepEqual(f.data(),saved);
  assert.equal(await read([row]),1);
  const settledFee=f.data(),book=await restored.readBook(review.binding);
  assert.equal(book.currentRound.ownOrders.filledEntryQuantity,1);assert.equal(book.budget.debitedCents,43);
  assert.equal(book.budget.reservedCents,0);assert.equal(settledFee.ledger.attempts.length,1);
  f.advance(1);
  assert.equal(await read([row]),0);
  assert.equal(await read([{...row,sourceUpdatedAt:f.now(),feeCents:1}]),0);
  assert.deepEqual(f.data(),settledFee);
});

test('Predict history cannot invent a first receipt for an unattributed attempt',async()=>{
  const f=fixture();await f.init();const {review,context}=f.offer();
  const permit=await f.store.reserveForCommit(review,context);
  await f.store.recordNativeOutcome(permit.attemptId,{kind:'unknown'});
  f.advance(2700000);
  const row={brokerOrderId:'same-visible-order',sourceUrl:context.binding.sourceUrl,side:review.side,quantity:1,
    limitCents:40,status:'FILLED',filledQuantity:1,remainingQuantity:0,feeCents:2,feeUnit:'cents',sourceUpdatedAt:f.now()-1};
  const before=f.data();
  assert.equal(await f.store.reconcilePredictHistory({rows:[row],binding:{documentId:'history-doc',collectorCommandId:0,generation:0},
    requestId:'history-request',requestStartedAt:f.now()-1,observedAt:f.now(),receivedAt:f.now(),isCurrent:()=>true}),0);
  assert.deepEqual(f.data(),before);
  assert.equal((await f.store.readBook()).budget.reservedCents,42);
});

for(const [mode,side,terminal] of [['manual','YES','SETTLED'],['auto','NO','EXPIRED'],['manual','NO','CANCELED']]){
  test(`SUBMISSION HISTORY uses actual dispatch across cutoff and late ${terminal} / ${mode}`,async()=>{
    const start=Date.parse('2026-11-28T06:15:00Z'),end=start+900000,submittedAt=end-241000;
    const f=fixture({at:submittedAt-1});
    let costs;
    f.storage.costs=()=>clone(costs);
    f.storage.writeCosts=async value=>clone(costs=value);
    await f.init({mode});
    const {review,context}=datedTicket(f,'submission',side);
    const permit=await f.store.reserveForCommit(review,context);
    assert.ok(f.store.claimPermit(permit));
    f.advance(1);
    const proof={at:submittedAt,observedAt:f.now(),receivedAt:f.now()};
    const options={includeEntrySubmissions:true};
    let store=f.store;
    const entries=async()=> (await store.readBook(null,null,options)).entrySubmissions;
    await store.recordNativeOutcome(permit.attemptId,{kind:'unobserved',permit,submission:proof});
    assert.deepEqual((await entries()).map(r=>[r.submittedAt,r.confirmed,r.state]),[[submittedAt,false,'UNKNOWN']]);
    await store.recordNativeOutcome(permit.attemptId,{...f.packet(permit,'PENDING',0,1),submission:proof});
    const accepted=f.data().ledger.attempts[0];
    const row={brokerOrderId:accepted.brokerOrderId,sourceUrl:accepted.sourceUrl,side,quantity:1,limitCents:40,
      status:'PENDING',filledQuantity:0,remainingQuantity:1,feeCents:2,feeUnit:'cents',sourceUpdatedAt:f.now()};
    const read=rows=>store.reconcilePredictHistory({rows,binding:{documentId:'history-doc',collectorCommandId:0,generation:0},
      requestId:'history-request',requestStartedAt:f.now()-1,observedAt:f.now(),receivedAt:f.now(),isCurrent:()=>true});
    const check=async(state,actual=null)=>assert.deepEqual(await entries(),[{submittedAt,marketWindow:context.marketWindow,
      state,confirmed:true,side,quantity:1,filledQuantity:['FILLED','SETTLED'].includes(state)?1:0,limitCents:40,actual}]);
    await check('PENDING');
    assert.equal((await store.readBook()).entrySubmissions,undefined);
    if(terminal==='SETTLED'){
      const filledAt=end-230000;
      f.advance(filledAt-f.now());
      assert.equal(Math.ceil((end-submittedAt)/30000),9);
      assert.equal(Math.ceil((end-filledAt)/30000),8);
      assert.equal(await read([{...row,status:'FILLED',filledQuantity:1,remainingQuantity:0,sourceUpdatedAt:filledAt}]),1);
      await check('FILLED');
    }
    for(const at of [end-1,end,end+1]){
      f.advance(at-f.now());
      assert.equal(await read([row]),0);
      await check(terminal==='SETTLED'?'FILLED':'PENDING');
    }
    const {journal,observations,submissions}=OwnExecution.separateObservations(f.data());
    f.setData(OwnExecution.restoreObservations(journal,{schema:'app-owned-enrollment/v1',ledgerId:'ledger1',profileScope:'profile1',observations,submissions}));
    store=OwnExecution.create(f.options);
    const successor=terminal==='SETTLED'?8:1;
    f.advance(start+successor*900000+3000-f.now());
    const late={...row,status:terminal,remainingQuantity:0,sourceUpdatedAt:f.now()};
    if(terminal==='SETTLED')Object.assign(late,{filledQuantity:1,feeCents:3,priceCents:37,debitCents:40,netPayoutCents:100});
    assert.equal(await read([late]),1);
    const actual=terminal==='SETTLED'?{priceCents:37,feeCents:3,netCents:60,payoutCents:100}:null;
    await check(terminal,actual);
    assert.equal(await read([late]),0);
    await check(terminal,actual);
  });
}

test('SUBMISSION HISTORY keeps provable no-send out and uses an exact matched History timestamp only',async()=>{
  const f=fixture();await f.init();
  const {review,context}=datedTicket(f,'not-sent'),noSend=await f.store.reserveForCommit(review,context);
  assert.ok(f.store.claimPermit(noSend));
  await f.store.recordNativeOutcome(noSend.attemptId,{kind:'no-click',permit:noSend,proof:{kind:'affirmed-no-click',clicked:false,
    dispatched:true,accountScope:'profile1',contractFingerprint:context.binding.contractFingerprint,reviewFingerprint:review.fingerprint,
    observedAt:f.now(),receivedAt:f.now()}});
  const entries=async()=> (await f.store.readBook(null,null,{includeEntrySubmissions:true})).entrySubmissions;
  assert.deepEqual(await entries(),[]);
  const next=datedTicket(f,'matched'),permit=await f.store.reserveForCommit(next.review,next.context);
  assert.ok(f.store.claimPermit(permit));f.advance(1);
  const submittedAt=f.now();
  await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'PENDING',0,1));
  const a=f.data().ledger.attempts[1];
  const row={brokerOrderId:a.brokerOrderId,sourceUrl:a.sourceUrl,side:a.side,quantity:1,limitCents:40,
    status:'PENDING',filledQuantity:0,remainingQuantity:1,feeCents:2,feeUnit:'cents',sourceUpdatedAt:f.now(),submittedAt};
  const read=rows=>f.store.reconcilePredictHistory({rows,binding:{documentId:'history-doc',collectorCommandId:0,generation:0},
    requestId:'history-request',requestStartedAt:f.now()-1,observedAt:f.now(),receivedAt:f.now(),isCurrent:()=>true});
  assert.equal((await entries())[0].submittedAt,null);
  for(const invalid of [[{...row,side:'NO'}],[{...row,submittedAt:submittedAt+1}],[row,row]]){
    assert.equal(await read(invalid),0);
    assert.equal((await entries())[0].submittedAt,null);
  }
  assert.equal(await read([row]),0);
  assert.equal((await entries())[0].submittedAt,submittedAt);
  assert.equal(await read([row]),0);
  assert.equal((await entries()).length,1);
  assert.equal(await read([{...row,submittedAt:submittedAt-1}]),0);
  assert.equal((await entries())[0].submittedAt,null);
  assert.equal(await read([row]),0);
  assert.equal((await entries())[0].submittedAt,null);
});

for(const [mode,side,quantity,actualFee] of [['manual','YES',1,1],['manual','NO',8,7],['auto','NO',1,4],['auto','YES',8,1]]){
  test(`FEE HISTORY retains realized net after a verified late fee increase / ${mode} ${side} ${quantity}`,async()=>{
    const f=fixture();
    let costs,costWrites=0,interruptCostWrite=false;
    f.storage.costs=()=>clone(costs);
    f.storage.writeCosts=async next=>{
      if(interruptCostWrite)return null;
      costWrites++;costs=clone(next);return clone(costs);
    };
    await f.init({cap:500,contracts:quantity,mode});
    const {review,context}=datedTicket(f,'late-fee',side);
    review.quantity=quantity;
    const permit=await f.store.reserveForCommit(review,context);
    assert.ok(f.store.claimPermit(permit));
    f.advance(1);
    await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'FILLED',quantity,0,1,{fee:actualFee}));
    const original=f.data().ledger.attempts[0];
    assert.equal(original.feesCents,2);
    assert.equal(original.confirmedFeeCents,actualFee);
    f.advance(Date.parse(context.marketWindow.end)-f.now()+1000);
    const gross=37*quantity,payout=side==='YES'?100*quantity:0;
    const settled={brokerOrderId:original.brokerOrderId,sourceUrl:original.sourceUrl,side,quantity,limitCents:40,
      status:'SETTLED',filledQuantity:quantity,remainingQuantity:0,feeCents:actualFee,feeUnit:'cents',
      sourceUpdatedAt:f.now(),priceCents:37,debitCents:gross+actualFee,netPayoutCents:payout};
    let store=OwnExecution.create(f.options);
    const read=rows=>store.reconcilePredictHistory({rows,binding:{documentId:'history-doc',collectorCommandId:0,generation:0},
      requestId:'history-request',requestStartedAt:f.now()-1,observedAt:f.now(),receivedAt:f.now(),isCurrent:()=>true});
    const assertNet=async fee=>{
      const {appHistory,realizedCycles}=await store.readBook();
      assert.deepEqual(realizedCycles,[{start:context.marketWindow.start,netCents:payout-gross-fee}]);
      assert.deepEqual([appHistory.wins,appHistory.losses,appHistory.settled,appHistory.pending],side==='YES'?[1,0,1,0]:[0,1,1,0]);
    };
    assert.equal(await read([settled]),1);
    await assertNet(actualFee);
    assert.equal(costWrites,1);

    f.advance(2000);
    const late={...settled,sourceUpdatedAt:f.now(),feeCents:actualFee+3,debitCents:gross+actualFee+3};
    interruptCostWrite=quantity===8;
    if(interruptCostWrite){
      assert.equal(await read([late]),null);
      assert.equal(f.data().ledger.attempts[0].confirmedFeeCents,late.feeCents);
      assert.deepEqual((await store.readBook()).realizedCycles,[]);
      interruptCostWrite=false;
      store=OwnExecution.create(f.options);
      assert.equal(await read([late]),0);
    }else assert.equal(await read([late]),1);
    store=OwnExecution.create(f.options);
    await assertNet(late.feeCents);
    assert.equal(costWrites,2);
    assert.equal(await read([settled]),0);
    assert.equal(await read([late]),0);
    assert.equal(costWrites,2);

    const conflicting=mode==='manual'
      ?{...late,priceCents:36,debitCents:36*quantity+late.feeCents}
      :{...late,netPayoutCents:payout===0?100:0};
    assert.equal(await read([conflicting]),0);
    const {appHistory,realizedCycles}=await store.readBook();
    assert.equal(appHistory.pending,1);
    assert.equal(appHistory.settled,0);
    assert.deepEqual(realizedCycles,[]);
  });
}

test('working budget save rechecks Stop at the write and preserves edit access after a refusal',async()=>{
  const f=fixture();await f.init();
  const previous=f.data();
  let reads=0,state='confirmed_stopped';
  f.controls.beforeRead=()=>{if(++reads===2)state=null;};
  await assert.rejects(f.store.updateDeclaredPoolCap(100,()=>state),/working_budget_not_stopped/);
  assert.deepEqual(f.data(),previous);
  const saved=await f.store.updateDeclaredPoolCap(100,()=> 'confirmed_stopped');
  assert.equal(saved.budget.declaredCapCents,100);
  assert.equal(saved.activeRun,null);
  assert.deepEqual(f.data().contexts,previous.contexts);
});

test('working budget cap retains pending reservations, receipts and later reconciliation',async()=>{
  const f=fixture();await f.init();
  const {review,context}=f.offer();
  const permit=await f.store.reserveForCommit(review,context);
  f.store.claimPermit(permit);f.advance(1);
  await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'PENDING',0,1));
  const update=(amount)=>f.store.updateDeclaredPoolCap(amount,()=> 'stopped');
  await assert.rejects(update(10),/working_budget_not_stopped/);
  await f.store.stopRun({runId:'run1'});
  const savedBefore=f.data();
  const reserved=await update(10);
  assert.equal(reserved.budget.reservedCents+reserved.budget.debitedCents,42);
  assert.equal(reserved.budget.availableDeclaredCents,0);
  assert.deepEqual(f.data().contexts,savedBefore.contexts);
  assert.deepEqual(f.data().ledger.attempts,savedBefore.ledger.attempts);
  f.advance(1);
  const later=f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'FILLED',1,0,2,{kind:'own_order_read'}));
  const edited=update(11);
  await later;
  const view=await edited;
  assert.equal(view.budget.declaredCapCents,11);
  assert.equal(view.budget.debitedCents,42);
  assert.equal(view.budget.availableDeclaredCents,0);
  assert.equal(f.data().contexts[0].receipt.brokerOrderId,savedBefore.contexts[0].receipt.brokerOrderId);
  assert.equal(f.data().contexts[0].receipt.status,'FILLED');
  assert.deepEqual(f.data().ledger.runs,savedBefore.ledger.runs);
  assert.equal(f.data().ledger.attempts[0].reservedCents,savedBefore.ledger.attempts[0].reservedCents);
  assert.equal((await OwnExecution.create(f.options).readBook()).budget.availableDeclaredCents,0);
  const increased=await update(50);
  assert.equal(increased.budget.debitedCents,42);
  assert.equal(increased.budget.availableDeclaredCents,8);
});

test('the same last confirmed fill repairs UNKNOWN after a conflicting read exactly once',async()=>{
  const f=fixture();await f.init();
  const {review,context}=f.offer(),permit=await f.store.reserveForCommit(review,context);
  f.store.claimPermit(permit);f.advance(1);
  const ack=f.packet(permit,'FILLED',1,0);await f.store.recordNativeOutcome(permit.attemptId,ack);
  const last=f.data().contexts[0].receipt,good=await f.store.readBook();
  f.advance(1);
  const wrong=f.packet(permit,'CANCELED',0,0,2,{kind:'own_order_read'});
  await f.store.recordNativeOutcome(permit.attemptId,wrong);
  assert.equal(f.data().ledger.attempts[0].state,'UNKNOWN');assert.deepEqual(f.data().contexts[0].receipt,last);
  const row={brokerOrderId:last.brokerOrderId,sourceUrl:context.binding.sourceUrl,side:review.side,quantity:review.quantity,
    limitCents:review.limitCents,status:last.status,filledQuantity:1,remainingQuantity:0,feeCents:last.feeCents,feeUnit:last.feeUnit,sourceUpdatedAt:last.sourceUpdatedAt};
  f.advance(2700000);const restored=OwnExecution.create(f.options);
  const read=rows=>restored.reconcilePredictHistory({rows,binding:{documentId:'history',collectorCommandId:0,generation:1},requestId:'r-history',
    requestStartedAt:f.now()-1,observedAt:f.now(),receivedAt:f.now(),isCurrent:()=>true});
  assert.equal(await read([]),0);assert.equal(await read([row,row]),0);assert.equal(await read([row]),1);
  assert.equal(f.data().ledger.attempts[0].state,'FILLED');assert.deepEqual((await restored.readBook()).budget,good.budget);
  const saved=f.data();assert.equal(await read([row]),0);assert.deepEqual(f.data(),saved);
});

test('both modes keep an expired unattributed receipt reserved without blocking a distinct funded contract',async()=>{
  for(const mode of ['manual','auto'])for(const elapsed of [2,3]){
    const f=fixture();await f.init({mode});const old=datedTicket(f,'old'),permit=await f.store.reserveForCommit(old.review,old.context);
    await f.store.recordNativeOutcome(permit.attemptId,{kind:'unknown'});
    const retained=f.data();retained.ledger.attempts[0].contractFingerprint=retained.contexts[0].attempt.contractFingerprint='incomplete-legacy-identity';f.setData(retained);
    f.advance(elapsed*900000);const m=datedTicket(f,'next').context.entryMarket;
    const book=await OwnExecution.create(f.options).readBook(m.binding,{...m,mode});
    assert.equal(book.reason,null,mode);assert.equal(book.currentRound.initialBuyBlockedReason,null);assert.equal(book.historicalAwaitingVerification,1);
    assert.equal(book.priorOrderMarkets,undefined);assert.equal(book.budget.reservedCents,42);assert.equal(book.budget.availableDeclaredCents,158);
    assert.deepEqual(f.data(),retained);
  }
});

test('current-quarter relabeling blocks both the card projection and reservation before dispatch',async()=>{
  for(const mode of ['manual','auto']){
    const f=fixture({at:Date.parse('2026-11-29T00:58:00Z')});await f.init({mode});
    const old=f.offer('old','alternate-round'),one=await f.store.reserveForCommit(old.review,old.context);
    assert.ok(f.store.claimPermit(one));f.advance(1);await f.store.recordNativeOutcome(one.attemptId,f.packet(one,'PENDING',0,1));
    const next=datedTicket(f,'new'),market={...next.context.entryMarket,mode};next.context.entryMarket=market;
    const book=await f.store.readBook(market.binding,market);
    assert.equal(book.currentRound.initialBuyBlockedReason,'own_quarter_identity_changed',mode);
    await assert.rejects(f.store.reserveForCommit(next.review,next.context),/own_quarter_identity_changed/);
    assert.equal(f.data().ledger.attempts.length,1);assert.equal(book.budget.reservedCents+book.budget.debitedCents,42);
  }
});

test('LOSS a reviewed Auto reservation enforces the exact limit and fresh claim',async()=>{
  for(const limit of [41,42]){
    const f=fixture();await f.init({mode:'auto'});
    const {review,context}=f.offer();context.maxLossCents=limit;
    const original=f.data();
    assert.equal((await f.store.readAutoLoss('run1')).exposureCents,0);
    if(limit===41){
      await assert.rejects(f.store.reserveForCommit(review,context),/loss_limit_reached/);
      assert.deepEqual(f.data(),original);
      continue;
    }
    const permit=await f.store.reserveForCommit(review,context);
    assert.equal((await f.store.readAutoLoss('run1')).exposureCents,42);
    assert.equal(await f.store.confirmAutoLossPermit(permit),true);
    assert.equal(f.store.claimPermit(permit),permit);
    assert.equal(f.store.claimPermit(permit),null);
    f.advance(1);
    await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'PENDING',0,1));
    assert.equal((await f.store.readAutoLoss('run1')).exposureCents,42);
  }
});
test('LOSS unknown or unpriced fills keep liability, and closed runs supply no loss evidence',async()=>{
  for(const status of ['unknown','FILLED','PENDING']){
    const f=fixture();await f.init({mode:'auto',contracts:2});
    const {review,context}=f.offer('1','round1','YES',2);context.maxLossCents=90;
    const permit=await f.store.reserveForCommit(review,context);
    assert.equal(await f.store.confirmAutoLossPermit(permit),true);assert.ok(f.store.claimPermit(permit));
    f.advance(1);
    const outcome=status==='unknown'?{kind:'unknown'}:f.packet(permit,status,status==='FILLED'?2:0,status==='PENDING'?2:0);
    await f.store.recordNativeOutcome(permit.attemptId,outcome);
    assert.equal((await f.store.readAutoLoss('run1')).exposureCents,82);
    await f.store.stopRun({runId:'run1'});
    assert.equal(await f.store.readAutoLoss('run1'),null);
  }
});

test('LOSS credits only same-run matching settled payout and debit evidence',async()=>{
  const Market=require('../extension/market.js'),Public=require('../extension/public-records.js');
  const f=fixture({at:Date.parse('2026-11-14T23:34:00Z')});await f.init({mode:'auto'});
  const {window,terms}=(()=>{
    const title='BTC 15 min · 6:30 PM–6:45 PM EST';
    const window={start:'2026-11-14T23:30:00.000Z',end:'2026-11-14T23:45:00.000Z'};
    const terms=Market.parseAbout("Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on November 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.",title,window);
    return {window,terms};
  })();
  assert.ok(terms);
  const sourceUrl=f.offer().context.binding.sourceUrl,roundKey=Market.roundKey(window,terms.threshold,sourceUrl);
  const {review,context}=f.offer('1',roundKey,'YES');
  const fingerprint=Public.contractFingerprint({roundKey,sourceUrl,terms,threshold:terms.threshold});
  for(const binding of [review.binding,context.binding])binding.contractFingerprint=fingerprint;
  const permit=await f.store.reserveForCommit(review,context);assert.ok(f.store.claimPermit(permit));
  f.advance(1);await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'FILLED'));
  f.advance(Date.parse(window.end)-f.now()+1000);
  await f.store.recordNativeOutcome(permit.attemptId,f.packet(permit,'SETTLED',1,0,2,{kind:'own_order_read'}));
  const ledger=f.data().ledger,attempt=ledger.attempts[0];
  assert.equal(attempt.state,'SETTLED');
  const cost={attemptId:attempt.attemptId,brokerOrderId:attempt.brokerOrderId,priceCents:37,debitCents:39,netPayoutCents:98,
    sourceUpdatedAt:attempt.sourceUpdatedAt};
  const row={roundKey,sourceUrl,window,threshold:terms.threshold,condition:terms.condition,winner:'YES',observedAt:iso(f.now())};
  const rows=[row];const costs={ledgerId:ledger.ledgerId,profileScope:ledger.accountScope,rows:[cost]};
  const store=OwnExecution.create({...f.options,storage:{...f.storage,costs:()=>costs},settlements:()=>rows});
  const exposure=async()=> (await store.readAutoLoss('run1')).exposureCents;
  assert.equal(await exposure(),-59);
  cost.netPayoutCents=0;row.winner='NO';
  assert.equal(await exposure(),39);
  row.winner='YES';
  assert.equal(await exposure(),42);
  cost.netPayoutCents=98;rows.push({...row,winner:'NO'});
  assert.equal(await exposure(),42);
  await store.stopRun({runId:'run1'});
  await store.beginRun({runId:'run2',mode:'auto',maxSpendCents:200,maxContractsPerCycle:1,maxPriceCents:99,quantitySettingsFingerprint:'size1'});
  assert.equal((await store.readAutoLoss('run2')).exposureCents,0);
});

test('LOSS a guarded permit cannot dispatch after Stop or a changed journal revision',async()=>{
  for(const scenario of ['unconfirmed','Stop','revision']){
    const f=fixture();await f.init({mode:'auto'});
    const {review,context}=f.offer();context.maxLossCents=42;
    const permit=await f.store.reserveForCommit(review,context);
    if(scenario==='Stop')await f.store.stopRun({runId:'run1'});
    if(scenario==='revision'){
      const next=f.data();next.ledger.revision++;f.setData(next);
    }
    if(scenario!=='unconfirmed')assert.equal(await f.store.confirmAutoLossPermit(permit),false);
    assert.equal(f.store.claimPermit(permit),null);
    assert.equal(f.data().ledger.attempts[0].state,'DISPATCHED');
  }
});

test('LOSS only an exact unclaimed Auto loss permit can release an unsent debit',async()=>{
  for(const scenario of ['release','stop before claim','claimed','uncertain','forged permit']){
    const f=fixture();await f.init({mode:'auto'});
    const {review,context}=f.offer();context.maxLossCents=42;
    const permit=await f.store.reserveForCommit(review,context);
    if(['claimed','uncertain'].includes(scenario)){
      assert.equal(await f.store.confirmAutoLossPermit(permit),true);
      assert.ok(f.store.claimPermit(permit));
    }
    if(scenario==='uncertain'){
      f.advance(1);
      await f.store.recordNativeOutcome(permit.attemptId,{kind:'unknown'});
    }
    if(scenario==='stop before claim')await f.store.stopRun({runId:'run1'});
    const before=f.data();
    const released=await f.store.releaseUnclaimedAutoLossPermit(scenario==='forged permit'?{...permit}:permit);
    assert.equal(released,['release','stop before claim'].includes(scenario));
    if(released){
      assert.equal(f.data().ledger.attempts[0].state,'NO_CLICK');
      assert.equal((await f.store.readBook()).budget.reservedCents,0);
      assert.equal(f.store.claimPermit(permit),null);
      assert.equal(await f.store.releaseUnclaimedAutoLossPermit(permit),false);
    }else{
      assert.deepEqual(f.data(),before);
      assert.equal((await f.store.readBook()).budget.reservedCents,42);
    }
  }
});
