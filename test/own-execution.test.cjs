const test=require('node:test'),assert=require('node:assert/strict');
const OwnExecution=require('../extension/own-execution.js'),Core=require('../extension/own-orders.js'),Receipts=require('../extension/own-order-receipt.js');
const T=Date.parse('2026-11-28T06:16:00Z'),iso=n=>new Date(n).toISOString(),clone=value=>value==null?value:JSON.parse(JSON.stringify(value));
const gate=()=>{let resolve;return {promise:new Promise(r=>resolve=r),resolve};};
const flush=async()=>{for(let i=0;i<8;i++)await new Promise(setImmediate);};
async function until(check){for(let i=0;i<30&&!check();i++)await flush();assert.ok(check(),'storage reached the controlled boundary');}
function fixture({data=null,core=Core,legacy=true}={}){
  let now=T,value=clone(data),clear=legacy,current=true;const writes=[],controls={};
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
