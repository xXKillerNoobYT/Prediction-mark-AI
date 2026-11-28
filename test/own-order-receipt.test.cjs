'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {begin,accept,observePage,revoke,resumeKnown}=require('../extension/own-order-receipt.js');
const BASE=Date.UTC(2026,10,28,5,30,0);
const BINDING={documentId:'document-one',collectorCommandId:8,generation:3};
function attempt(patch={}){
  return {attemptId:'attempt-one',accountScope:'declared-pool-one',contractFingerprint:'contract-one',reviewFingerprint:'review-one',quantity:3,
    createdAt:BASE,expiresAt:BASE+30000,binding:{...BINDING},adapterId:'adapter-one',submitRequestId:'submit-one',...patch};
}
function receipt(patch={},at=BASE+1000){
  return {attemptId:'attempt-one',brokerOrderId:'order-one',accountScope:'declared-pool-one',contractFingerprint:'contract-one',reviewFingerprint:'review-one',
    receiptSequence:2,status:'PENDING',filledQuantity:0,remainingQuantity:3,ownership:'native-submit-correlated',observedAt:at-20,receivedAt:at-10,sourceUpdatedAt:at-30,...patch};
}
function provenance(row,patch={}){
  return {adapterId:'adapter-one',requestId:'read-one',kind:'own_order_read',binding:{...BINDING},requestStartedAt:row.observedAt-10,
    observedAt:row.observedAt,receivedAt:row.receivedAt,...patch};
}
function acknowledged(patch={}){
  const initial=begin(attempt(patch),BASE+10);
  const row=receipt({receiptSequence:1,status:'ACKNOWLEDGED',remainingQuantity:initial.attempt.quantity},BASE+120);
  const state=accept(initial,row,provenance(row,{kind:'submit_ack',requestId:'submit-one'}),BINDING,BASE+120);
  assert.equal(state.status,'UNKNOWN');assert.equal(state.reason,'submission_acknowledged');
  assert.equal(state.brokerOrderId,'order-one');assert.equal(state.receiptSequence,1);
  return state;
}
function read(state,patch={},at=BASE+1000,proofPatch={}){
  const row=receipt(patch,at);
  return accept(state,row,provenance(row,proofPatch),BINDING,at);
}
function retained(before,after){
  assert.equal(after.status,'UNKNOWN');assert.equal(after.brokerOrderId,before.brokerOrderId);
  assert.equal(after.receiptSequence,before.receiptSequence);assert.equal(after.filledQuantity,before.filledQuantity);
  assert.equal(after.remainingQuantity,before.remainingQuantity);assert.equal(after.attempt.expiresAt,before.attempt.expiresAt);
  for(const field of ['observedAt','receivedAt','sourceUpdatedAt','feeCents','feeUnit'])assert.equal(after[field],before[field]);
}

test('begin copies and freezes the exact attempt with all quantity still reserved',()=>{
  const input=attempt(),state=begin(input,BASE+10);
  assert.equal(state.status,'UNKNOWN');assert.equal(state.reason,'awaiting_ack');assert.equal(state.brokerOrderId,null);
  assert.equal(state.receiptSequence,0);assert.equal(state.filledQuantity,0);assert.equal(state.remainingQuantity,3);
  assert.equal(state.observedAt,null);assert.equal(state.receivedAt,null);assert.equal(state.sourceUpdatedAt,null);
  assert.equal(Object.isFrozen(state),true);assert.equal(Object.isFrozen(state.attempt),true);assert.equal(Object.isFrozen(state.attempt.binding),true);
  input.binding.generation=100;input.quantity=99;
  assert.equal(state.attempt.binding.generation,3);assert.equal(state.attempt.quantity,3);
  assert.throws(()=>{state.attempt.quantity=7;},TypeError);
});

test('invalid attempt identities, quantities, bindings and expiry cannot create a capability',()=>{
  assert.equal(begin(attempt(),BASE+10).remainingQuantity,3);
  const changes=[{attemptId:''},{accountScope:''},{contractFingerprint:''},{reviewFingerprint:''},{adapterId:''},{submitRequestId:''},
    {quantity:0},{quantity:-1},{quantity:1.5},{quantity:Number.MAX_SAFE_INTEGER+1},{createdAt:'2026-11-28T05:30:00.000Z'},
    {createdAt:-1},{expiresAt:BASE},{expiresAt:BASE+10},{binding:{...BINDING,generation:-1}},
    {binding:{...BINDING,collectorCommandId:1.5}},{binding:{...BINDING,documentId:''}},{brokerAccountId:'synthetic-extra'}];
  for(const change of changes)assert.equal(begin(attempt(change),BASE+10),null,JSON.stringify(change));
  const missing=attempt();delete missing.adapterId;assert.equal(begin(missing,BASE+10),null);
});

test('correlated submit acknowledgement owns its ID but does not report a fill',()=>{
  const state=acknowledged();
  assert.equal(state.filledQuantity,0);assert.equal(state.remainingQuantity,3);
  assert.equal(Object.isFrozen(state),true);assert.equal(state.attempt.expiresAt,BASE+30000);
  const pending=read(state);assert.equal(pending.status,'PENDING');assert.equal(pending.filledQuantity,0);assert.equal(pending.remainingQuantity,3);
});

test('initial acknowledgement requires the exact submit request and cannot invent an execution',()=>{
  const initial=begin(attempt(),BASE+10),row=receipt({receiptSequence:1,status:'ACKNOWLEDGED'},BASE+120);
  const good=accept(initial,row,provenance(row,{kind:'submit_ack',requestId:'submit-one'}),BINDING,BASE+120);
  assert.equal(good.brokerOrderId,'order-one');assert.equal(good.filledQuantity,0);
  for(const patch of [{kind:'own_order_read'},{requestId:'different-submit'}])retained(initial,accept(initial,row,provenance(row,{kind:'submit_ack',requestId:'submit-one',...patch}),BINDING,BASE+120));
  const bad=receipt({receiptSequence:1,status:'ACKNOWLEDGED',filledQuantity:1,remainingQuantity:2},BASE+120);
  retained(initial,accept(initial,bad,provenance(bad,{kind:'submit_ack',requestId:'submit-one'}),BINDING,BASE+120));
});

test('ownership strings and packet-supplied authentication cannot replace separate provenance',()=>{
  const state=acknowledged(),row=receipt();
  assert.equal(read(state).status,'PENDING');
  for(const proof of [undefined,null,{reported:true},{ownership:'native-submit-correlated'}, {...provenance(row),authenticated:true}])
    retained(state,accept(state,row,proof,BINDING,BASE+1000));
  for(const extra of [{trusted:true},{authenticated:true},{provenance:provenance(row)},{reported:true},{baselineClean:true},{accountId:'synthetic-private'}]){
    const spoofed={...row,...extra};retained(state,accept(state,spoofed,provenance(spoofed),BINDING,BASE+1000));
  }
});

test('only exact attempt, pool, review and already-owned order identities can reconcile',()=>{
  const state=acknowledged();assert.equal(read(state).status,'PENDING');
  for(const patch of [{attemptId:'attempt-old'},{accountScope:'declared-pool-two'},{contractFingerprint:'contract-old'},
    {reviewFingerprint:'review-old'},{brokerOrderId:'order-old'},{ownership:'reported'},{brokerOrderId:''}])retained(state,read(state,patch));
  const before=begin(attempt(),BASE+10);retained(before,read(before,{status:'FILLED',filledQuantity:3,remainingQuantity:0}));
});

test('adapter, document, collector command and generation must match the original and current binding',()=>{
  const state=acknowledged(),row=receipt();assert.equal(read(state).status,'PENDING');
  for(const patch of [{adapterId:'adapter-two'},{binding:{...BINDING,documentId:'document-two'}},
    {binding:{...BINDING,collectorCommandId:9}},{binding:{...BINDING,generation:4}},{binding:{...BINDING,proof:true}}])
    retained(state,accept(state,row,provenance(row,patch),BINDING,BASE+1000));
  for(const binding of [{...BINDING,documentId:'document-two'},{...BINDING,collectorCommandId:9},{...BINDING,generation:4},null])
    retained(state,accept(state,row,provenance(row),binding,BASE+1000));
});

test('a receipt 4999ms old is usable while exact 5000ms and future times are not',()=>{
  const state=acknowledged(),now=BASE+10000;
  const fresh=receipt({observedAt:now-4999,receivedAt:now-4998,sourceUpdatedAt:now-5000},now);
  assert.equal(accept(state,fresh,provenance(fresh),BINDING,now).status,'PENDING');
  const stale={...fresh,observedAt:now-5000};retained(state,accept(state,stale,provenance(stale),BINDING,now));
  const future={...fresh,observedAt:now,receivedAt:now+1};retained(state,accept(state,future,provenance(future),BINDING,now));
  const futureSource={...fresh,sourceUpdatedAt:fresh.observedAt+1};retained(state,accept(state,futureSource,provenance(futureSource),BINDING,now));
});

test('read evidence retains original ordering and cannot refresh forged timestamps',()=>{
  const state=acknowledged(),row=receipt();assert.equal(read(state).status,'PENDING');
  for(const patch of [{requestStartedAt:BASE-1},{requestStartedAt:row.observedAt+1},{observedAt:row.observedAt+1},
    {receivedAt:row.receivedAt+1},{requestStartedAt:'2026-11-28T05:30:00.000Z'},{requestStartedAt:NaN}])
    retained(state,accept(state,row,provenance(row,patch),BINDING,BASE+1000));
  for(const patch of [{observedAt:BASE+1001},{receivedAt:BASE+1001},{receivedAt:row.observedAt-1},
    {sourceUpdatedAt:BASE-1},{sourceUpdatedAt:NaN},{observedAt:1.5}]){
    const bad={...row,...patch};retained(state,accept(state,bad,provenance(bad),BINDING,BASE+1000));
  }
});

test('late initial acknowledgement fails while fresh exact owned reads reconcile after intent expiry',()=>{
  const state=acknowledged(),expiresAt=state.attempt.expiresAt,at=BASE+31000;
  const filled=read(state,{status:'FILLED',filledQuantity:3,remainingQuantity:0},at);
  assert.equal(filled.status,'FILLED');assert.equal(filled.filledQuantity,3);assert.equal(filled.attempt.expiresAt,expiresAt);
  const initial=begin(attempt(),BASE+10),row=receipt({receiptSequence:1,status:'ACKNOWLEDGED'},at);
  retained(initial,accept(initial,row,provenance(row,{kind:'submit_ack',requestId:'submit-one'}),BINDING,at));
  const exact=receipt({receiptSequence:1,status:'ACKNOWLEDGED'},expiresAt);
  retained(initial,accept(initial,exact,provenance(exact,{kind:'submit_ack',requestId:'submit-one'}),BINDING,expiresAt));
});

test('partial and full execution facts conserve quantity and never infer a fill from pending',()=>{
  const state=acknowledged(),pending=read(state);
  assert.equal(pending.status,'PENDING');assert.equal(pending.filledQuantity,0);
  const partial=read(pending,{receiptSequence:3,status:'PARTIALLY_FILLED',filledQuantity:1,remainingQuantity:2},BASE+2000);
  assert.equal(partial.status,'PARTIALLY_FILLED');assert.equal(partial.filledQuantity,1);assert.equal(partial.remainingQuantity,2);
  const full=read(partial,{receiptSequence:4,status:'FILLED',filledQuantity:3,remainingQuantity:0},BASE+3000);
  assert.equal(full.status,'FILLED');assert.equal(full.filledQuantity,3);assert.equal(full.remainingQuantity,0);
});

test('malformed quantities cannot erase the reserved or already-confirmed fill',()=>{
  const state=read(acknowledged(),{status:'PARTIALLY_FILLED',filledQuantity:1,remainingQuantity:2});
  assert.equal(state.status,'PARTIALLY_FILLED');assert.equal(state.filledQuantity,1);
  const patches=[{status:'PARTIALLY_FILLED',filledQuantity:1,remainingQuantity:1},{status:'PARTIALLY_FILLED',filledQuantity:0,remainingQuantity:3},
    {status:'PARTIALLY_FILLED',filledQuantity:3,remainingQuantity:0},{status:'FILLED',filledQuantity:2,remainingQuantity:0},
    {status:'PENDING',filledQuantity:0,remainingQuantity:3},{status:'FILLED',filledQuantity:3,remainingQuantity:1},
    {status:'PARTIALLY_FILLED',filledQuantity:1.5,remainingQuantity:1.5},{filledQuantity:-1,remainingQuantity:4},
    {filledQuantity:Number.MAX_SAFE_INTEGER+1,remainingQuantity:0},{filledQuantity:'1',remainingQuantity:2}];
  for(const patch of patches)retained(state,read(state,{receiptSequence:3,...patch},BASE+2000));
});

test('cancellation and expiry preserve partial fills without treating canceled remainder as a refund',()=>{
  const partial=read(acknowledged(),{status:'PARTIALLY_FILLED',filledQuantity:1,remainingQuantity:2});
  for(const status of ['CANCELED','EXPIRED']){
    const terminal=read(partial,{receiptSequence:3,status,filledQuantity:1,remainingQuantity:0},BASE+2000);
    assert.equal(terminal.status,status);assert.equal(terminal.filledQuantity,1);assert.equal(terminal.remainingQuantity,0);
    retained(terminal,read(terminal,{receiptSequence:4,status:'PENDING'},BASE+3000));
  }
  const rejected=read(acknowledged(),{status:'REJECTED',filledQuantity:0,remainingQuantity:0});
  assert.equal(rejected.status,'REJECTED');assert.equal(rejected.filledQuantity,0);
  retained(partial,read(partial,{receiptSequence:3,status:'REJECTED',filledQuantity:0,remainingQuantity:0},BASE+2000));
});

test('filled may settle once but terminal receipts cannot change outcome or reopen',()=>{
  const filled=read(acknowledged(),{status:'FILLED',filledQuantity:3,remainingQuantity:0});assert.equal(filled.status,'FILLED');
  const settled=read(filled,{receiptSequence:3,status:'SETTLED',filledQuantity:3,remainingQuantity:0},BASE+2000);
  assert.equal(settled.status,'SETTLED');assert.equal(settled.filledQuantity,3);assert.equal(settled.remainingQuantity,0);
  for(const status of ['PENDING','FILLED','CANCELED','EXPIRED','REJECTED'])
    retained(settled,read(settled,{receiptSequence:4,status,filledQuantity:status==='FILLED'?3:0,remainingQuantity:status==='PENDING'?3:0},BASE+3000));
  retained(filled,read(filled,{receiptSequence:3,status:'CANCELED',filledQuantity:2,remainingQuantity:0},BASE+2000));
});

test('exact duplicate is idempotent without renewing its receipt timestamps or sequence',()=>{
  const state=acknowledged(),row=receipt(),proof=provenance(row);
  const accepted=accept(state,row,proof,BINDING,BASE+1000);assert.equal(accepted.status,'PENDING');
  const duplicate=accept(accepted,structuredClone(row),structuredClone(proof),BINDING,BASE+2000);
  assert.deepEqual(duplicate,accepted);assert.equal(duplicate.receiptSequence,2);
});

test('older sequences and conflicting replay retain the last fill facts and stay unknown',()=>{
  const state=read(acknowledged(),{status:'PARTIALLY_FILLED',filledQuantity:1,remainingQuantity:2});
  assert.equal(state.status,'PARTIALLY_FILLED');
  retained(state,read(state,{receiptSequence:1,status:'PENDING'},BASE+2000));
  retained(state,read(state,{receiptSequence:2,status:'FILLED',filledQuantity:3,remainingQuantity:0},BASE+2000));
  retained(state,read(state,{receiptSequence:2,status:'PARTIALLY_FILLED',filledQuantity:1,remainingQuantity:2},BASE+2000));
  for(const receiptSequence of [0,-1,1.5,Number.MAX_SAFE_INTEGER+1,'3'])retained(state,read(state,{receiptSequence},BASE+2000));
});

test('higher sequences cannot regress native observation or receive timestamps',()=>{
  const state=read(acknowledged());assert.equal(state.status,'PENDING');assert.equal(state.observedAt,BASE+980);
  for(const patch of [{observedAt:BASE+979,receivedAt:BASE+1990,sourceUpdatedAt:BASE+970},
    {observedAt:BASE+980,receivedAt:BASE+989,sourceUpdatedAt:BASE+970}]){
    const row=receipt({receiptSequence:3,...patch},BASE+2000);
    retained(state,accept(state,row,provenance(row),BINDING,BASE+2000));
  }
  const valid=read(state,{receiptSequence:3},BASE+2000);assert.equal(valid.status,'PENDING');assert.equal(valid.receivedAt,BASE+1990);
});

test('an exact replay after conflicting evidence cannot restore current authority',()=>{
  const state=acknowledged(),row=receipt(),proof=provenance(row),pending=accept(state,row,proof,BINDING,BASE+1000);
  assert.equal(pending.status,'PENDING');
  const unknown=read(pending,{receiptSequence:2,status:'FILLED',filledQuantity:3,remainingQuantity:0},BASE+2000);
  retained(pending,unknown);
  const replayed=accept(unknown,row,proof,BINDING,BASE+2000);retained(unknown,replayed);
  const recovered=read(replayed,{receiptSequence:3},BASE+3000);assert.equal(recovered.status,'PENDING');assert.equal(recovered.receiptSequence,3);
});

test('fresh unchanged own reads may retain source time but changed facts need a newer source update',()=>{
  const state=read(acknowledged()),sourceUpdatedAt=BASE+970;assert.equal(state.status,'PENDING');
  const same=read(state,{receiptSequence:3,sourceUpdatedAt},BASE+2000);assert.equal(same.status,'PENDING');assert.equal(same.receiptSequence,3);
  retained(same,read(same,{receiptSequence:4,sourceUpdatedAt:sourceUpdatedAt-1},BASE+3000));
  retained(same,read(same,{receiptSequence:4,sourceUpdatedAt,status:'PARTIALLY_FILLED',filledQuantity:1,remainingQuantity:2},BASE+3000));
  retained(same,read(same,{receiptSequence:4,sourceUpdatedAt,feeCents:2,feeUnit:'cents'},BASE+3000));
  const advanced=read(same,{receiptSequence:4,sourceUpdatedAt:BASE+2970,status:'PARTIALLY_FILLED',filledQuantity:1,remainingQuantity:2},BASE+3000);
  assert.equal(advanced.status,'PARTIALLY_FILLED');assert.equal(advanced.filledQuantity,1);
});

test('a later exact own read resolves unknown without generic report or baseline authority',()=>{
  const partial=read(acknowledged(),{status:'PARTIALLY_FILLED',filledQuantity:1,remainingQuantity:2});
  const unknown=read(partial,{receiptSequence:3,brokerOrderId:'unowned-order'},BASE+2000);retained(partial,unknown);
  for(const proof of [{reported:true},{baselineClean:true},{ownership:'native-submit-correlated'}]){
    const row=receipt({receiptSequence:3,status:'FILLED',filledQuantity:3,remainingQuantity:0},BASE+3000);
    retained(unknown,accept(unknown,row,proof,BINDING,BASE+3000));
  }
  const recovered=read(unknown,{receiptSequence:3,status:'FILLED',filledQuantity:3,remainingQuantity:0},BASE+3000);
  assert.equal(recovered.status,'FILLED');assert.equal(recovered.filledQuantity,3);assert.equal(recovered.brokerOrderId,'order-one');
});

test('unknown or unrecognized status never turns retained ownership into known flatness',()=>{
  const state=read(acknowledged(),{status:'PARTIALLY_FILLED',filledQuantity:1,remainingQuantity:2});assert.equal(state.status,'PARTIALLY_FILLED');
  for(const status of ['UNKNOWN','OPEN','filled','EXECUTED',null])retained(state,read(state,{receiptSequence:3,status,filledQuantity:0,remainingQuantity:0},BASE+2000));
});

test('fee facts accept only explicit integer cents or an explicit unknown pair',()=>{
  const state=acknowledged();
  for(const patch of [{},{feeCents:null,feeUnit:null},{feeCents:0,feeUnit:'cents'},{feeCents:2,feeUnit:'cents'}])
    assert.equal(read(state,patch).status,'PENDING');
  for(const patch of [{feeCents:2},{feeUnit:'cents'},{feeCents:null,feeUnit:'cents'},{feeCents:2,feeUnit:null},
    {feeCents:0.02,feeUnit:'dollars'},{feeCents:2,feeUnit:'USD'},{feeCents:-1,feeUnit:'cents'},
    {feeCents:1.5,feeUnit:'cents'},{feeCents:'2',feeUnit:'cents'},{feeCents:NaN,feeUnit:'cents'},
    {feeCents:Number.MAX_SAFE_INTEGER+1,feeUnit:'cents'}])retained(state,read(state,patch));
});

test('page observation selects only the already-correlated own ID without copying unrelated rows',()=>{
  const state=acknowledged(),own=receipt(),other=receipt({attemptId:'other-attempt',brokerOrderId:'other-order',accountScope:'other-pool'});
  const result=observePage(state,[other,own],provenance(own),BINDING,BASE+1000);
  assert.equal(result.status,'PENDING');assert.equal(result.brokerOrderId,'order-one');assert.equal(result.remainingQuantity,3);
  const encoded=JSON.stringify(result);assert.equal(encoded.includes('other-order'),false);assert.equal(encoded.includes('other-pool'),false);
  own.remainingQuantity=99;assert.equal(result.remainingQuantity,3);assert.equal(Object.isFrozen(result),true);
});

test('missing, duplicate and paginated own-order evidence never proves absence or refunds',()=>{
  const state=read(acknowledged(),{status:'PARTIALLY_FILLED',filledQuantity:1,remainingQuantity:2});
  const own=receipt({receiptSequence:3,status:'PARTIALLY_FILLED',filledQuantity:1,remainingQuantity:2},BASE+2000);
  assert.equal(observePage(state,[own],provenance(own),BINDING,BASE+2000).status,'PARTIALLY_FILLED');
  for(const rows of [[],[receipt({brokerOrderId:'old-order'},BASE+2000)],[own,{...own}],
    {next:'synthetic-next-page',results:[]},{next:null,results:[own]}, {pageComplete:true,results:[]}])
    retained(state,observePage(state,rows,provenance(own),BINDING,BASE+2000));
});

test('a pre-ack page cannot establish ownership by matching time, contract or price',()=>{
  const initial=begin(attempt(),BASE+10),own=receipt({status:'FILLED',filledQuantity:3,remainingQuantity:0});
  retained(initial,observePage(initial,[own],provenance(own),BINDING,BASE+1000));
  const owned=acknowledged();assert.equal(observePage(owned,[receipt()],provenance(receipt()),BINDING,BASE+1000).status,'PENDING');
});

test('page size is bounded and a match cannot hide inside an oversized page',()=>{
  const state=acknowledged(),own=receipt(),other=receipt({attemptId:'unrelated-attempt',brokerOrderId:'unrelated-order'});
  const rows=[own,...Array.from({length:255},(_,i)=>({...other,brokerOrderId:`unrelated-${i}`}))];
  const exact=observePage(state,rows,provenance(own),BINDING,BASE+1000);assert.equal(exact.status,'PENDING');
  retained(state,observePage(state,[...rows,{...other}],provenance(own),BINDING,BASE+1000));
});

test('revocation is permanent for receipts, pages and delayed acknowledgements',()=>{
  const state=acknowledged(),stopped=revoke(state);
  assert.equal(stopped.status,'UNKNOWN');assert.equal(stopped.reason,'revoked');assert.equal(stopped.revoked,true);
  assert.equal(stopped.brokerOrderId,'order-one');assert.equal(Object.isFrozen(stopped),true);
  const row=receipt({status:'FILLED',filledQuantity:3,remainingQuantity:0});
  assert.deepEqual(accept(stopped,row,provenance(row),BINDING,BASE+1000),stopped);
  assert.deepEqual(observePage(stopped,[row],provenance(row),BINDING,BASE+1000),stopped);
  const initial=revoke(begin(attempt(),BASE+10)),ack=receipt({receiptSequence:1,status:'ACKNOWLEDGED'},BASE+120);
  assert.deepEqual(accept(initial,ack,provenance(ack,{kind:'submit_ack',requestId:'submit-one'}),BINDING,BASE+120),initial);
});

test('caller mutations cannot rewrite accepted ownership, provenance or frozen receipts',()=>{
  const initial=acknowledged(),row=receipt({status:'PARTIALLY_FILLED',filledQuantity:1,remainingQuantity:2}),proof=provenance(row),binding={...BINDING};
  const state=accept(initial,row,proof,binding,BASE+1000);assert.equal(state.status,'PARTIALLY_FILLED');
  const before=JSON.stringify(state);row.filledQuantity=3;proof.binding.documentId='rewritten';binding.generation=99;
  assert.equal(JSON.stringify(state),before);assert.equal(state.filledQuantity,1);assert.equal(state.brokerOrderId,'order-one');
  assert.throws(()=>{state.filledQuantity=0;},TypeError);
  const next=read(state,{receiptSequence:3,status:'FILLED',filledQuantity:3,remainingQuantity:0},BASE+2000);
  assert.equal(next.status,'FILLED');assert.equal(state.status,'PARTIALLY_FILLED');assert.equal(state.filledQuantity,1);
});

test('module import exposes a pure reducer without starting timers or transport callbacks',()=>{
  const fs=require('node:fs'),vm=require('node:vm'),module={exports:{}},calls=[];
  const blocked=name=>(...args)=>{calls.push(name);throw new Error(`Unexpected ${name}`);};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/own-order-receipt.js'),'utf8'),{
    module,exports:module.exports,require:blocked('require'),fetch:blocked('fetch'),setTimeout:blocked('timer'),setInterval:blocked('interval'),
    chrome:{runtime:{connect:blocked('connect'),connectNative:blocked('native')}}
  });
  assert.deepEqual(Object.keys(module.exports).sort(),['accept','begin','observePage','resumeKnown','revoke']);
  const state=module.exports.begin(attempt(),BASE+10);assert.equal(state.status,'UNKNOWN');assert.equal(state.remainingQuantity,3);
  assert.deepEqual(calls,[]);
});

test('unsupported provenance kinds reject fresh observations and exact duplicate receipts',()=>{
  const owned=acknowledged(),row=receipt(),proof=provenance(row),pending=accept(owned,row,proof,BINDING,BASE+1000);
  assert.equal(pending.status,'PENDING');assert.deepEqual(accept(pending,row,proof,BINDING,BASE+2000),pending);
  for(const kind of ['unverified_read','browser_report','',null,0]){
    retained(owned,accept(owned,row,{...proof,kind},BINDING,BASE+1000));
    retained(pending,accept(pending,row,{...proof,kind},BINDING,BASE+2000));
  }
});

test('accessors, symbol fields and forged state copies cannot create normalized authority',()=>{
  let accesses=0;
  const getterAttempt=attempt();Object.defineProperty(getterAttempt,'quantity',{enumerable:true,get(){accesses++;return 3;}});
  assert.equal(begin(getterAttempt,BASE+10),null);assert.equal(accesses,0);
  const symbolAttempt=attempt();symbolAttempt[Symbol('proof')]=true;assert.equal(begin(symbolAttempt,BASE+10),null);
  const owned=acknowledged(),row=receipt(),pending=accept(owned,row,provenance(row),BINDING,BASE+1000);
  assert.equal(pending.status,'PENDING');assert.equal(pending.brokerOrderId,'order-one');
  const getterReceipt=receipt();Object.defineProperty(getterReceipt,'status',{enumerable:true,get(){accesses++;return 'PENDING';}});
  retained(owned,accept(owned,getterReceipt,provenance(row),BINDING,BASE+1000));assert.equal(accesses,0);
  const symbolReceipt={...row,[Symbol('authenticated')]:true};
  retained(owned,accept(owned,symbolReceipt,provenance(row),BINDING,BASE+1000));
  for(const forged of [{},Object.freeze({...pending}),JSON.parse(JSON.stringify(pending))]){
    assert.equal(accept(forged,row,provenance(row),BINDING,BASE+1000),null);
    assert.equal(observePage(forged,[row],provenance(row),BINDING,BASE+1000),null);
    assert.equal(revoke(forged),null);
  }
});

const NEW_BINDING={documentId:'document-restarted',collectorCommandId:9,generation:4};
function anchor(patch={}){
  return {ledgerId:'own-ledger-one',revision:7,attempt:attempt(),receipt:receipt({receiptSequence:2,status:'PENDING'},BASE+1000),...patch};
}
function journalProof(value,now=BASE+60000,patch={}){
  return {kind:'validated-own-journal',ledgerId:value.ledgerId,revision:value.revision,attemptId:value.attempt.attemptId,
    brokerOrderId:value.receipt.brokerOrderId,accountScope:value.attempt.accountScope,contractFingerprint:value.attempt.contractFingerprint,
    reviewFingerprint:value.attempt.reviewFingerprint,receiptSequence:value.receipt.receiptSequence,validatedAt:now-5,...patch};
}
function resumed(value=anchor(),row=receipt({receiptSequence:3,status:'FILLED',filledQuantity:3,remainingQuantity:0},BASE+60000),now=BASE+60000,proofPatch={},readPatch={},current=NEW_BINDING){
  return resumeKnown(value,row,journalProof(value,now,proofPatch),provenance(row,{binding:{...NEW_BINDING},...readPatch}),current,now);
}

test('a first causally owned submit result may report its actual pending, partial, filled or terminal state',()=>{
  for(const [status,filledQuantity,remainingQuantity] of [['PENDING',0,3],['PARTIALLY_FILLED',1,2],['FILLED',3,0],
    ['CANCELED',1,0],['EXPIRED',0,0],['REJECTED',0,0],['SETTLED',3,0]]){
    const initial=begin(attempt(),BASE+10),row=receipt({receiptSequence:1,status,filledQuantity,remainingQuantity,feeCents:2,feeUnit:'cents'},BASE+120);
    const actual=accept(initial,row,provenance(row,{kind:'submit_ack',requestId:'submit-one'}),BINDING,BASE+120);
    assert.equal(actual.status,status,status);assert.equal(actual.brokerOrderId,'order-one');assert.equal(actual.filledQuantity,filledQuantity);
    assert.equal(actual.remainingQuantity,remainingQuantity);assert.equal(actual.receiptSequence,1);assert.equal(actual.feeCents,2);
    assert.equal(actual.observedAt,row.observedAt);assert.equal(actual.sourceUpdatedAt,row.sourceUpdatedAt);
  }
});

test('a direct initial fill still requires the exact submit request, original binding, freshness and expiry',()=>{
  const initial=begin(attempt(),BASE+10),row=receipt({receiptSequence:1,status:'FILLED',filledQuantity:3,remainingQuantity:0},BASE+120);
  assert.equal(accept(initial,row,provenance(row,{kind:'submit_ack',requestId:'submit-one'}),BINDING,BASE+120).status,'FILLED');
  for(const change of [{kind:'own_order_read'},{requestId:'another-submit'},{binding:{...BINDING,documentId:'another-document'}},
    {binding:{...BINDING,generation:4}},{adapterId:'another-adapter'}])
    retained(initial,accept(initial,row,provenance(row,{kind:'submit_ack',requestId:'submit-one',...change}),BINDING,BASE+120));
  retained(initial,accept(initial,row,provenance(row,{kind:'submit_ack',requestId:'submit-one'}),BINDING,row.observedAt+5000));
  const expired=receipt({receiptSequence:1,status:'FILLED',filledQuantity:3,remainingQuantity:0},BASE+30000);
  retained(initial,accept(initial,expired,provenance(expired,{kind:'submit_ack',requestId:'submit-one'}),BINDING,BASE+30000));
});

test('known durable ownership resumes factual reads in a new document without renewing the original attempt',()=>{
  const retainedValue=anchor(),original=structuredClone(retainedValue),state=resumed(retainedValue);
  assert.equal(state.status,'FILLED');assert.equal(state.reconcileOnly,true);assert.equal(state.brokerOrderId,'order-one');
  assert.equal(state.attempt.createdAt,BASE);assert.equal(state.attempt.expiresAt,BASE+30000);assert.deepEqual(state.attempt.binding,BINDING);
  assert.equal(state.observedAt,BASE+59980);assert.deepEqual(retainedValue,original);assert.equal(Object.isFrozen(state),true);
  assert.equal(begin(state.attempt,BASE+60000),null);
  const row=receipt({receiptSequence:4,status:'SETTLED',filledQuantity:3,remainingQuantity:0},BASE+61000);
  const settled=accept(state,row,provenance(row,{binding:{...NEW_BINDING}}),NEW_BINDING,BASE+61000);
  assert.equal(settled.status,'SETTLED');assert.equal(settled.reconcileOnly,true);
  retained(state,accept(state,row,provenance(row,{kind:'submit_ack',requestId:'submit-one',binding:{...NEW_BINDING}}),NEW_BINDING,BASE+61000));
});

test('serialized decoder state or a raw matching row cannot bootstrap restart ownership',()=>{
  const decoder=read(acknowledged()),row=receipt({receiptSequence:3,status:'FILLED',filledQuantity:3,remainingQuantity:0},BASE+60000);
  assert.equal(resumed().status,'FILLED');
  for(const value of [decoder,JSON.parse(JSON.stringify(decoder)),{reported:true},row])
    assert.equal(resumeKnown(value,row,null,provenance(row,{binding:{...NEW_BINDING}}),NEW_BINDING,BASE+60000),null);
  for(const change of [{receipt:{...anchor().receipt,brokerOrderId:null}},{receipt:{...anchor().receipt,receiptSequence:0}},
    {receipt:{...anchor().receipt,observedAt:null}},{attempt:{...attempt(),quantity:0}}])assert.equal(resumed(anchor(change)),null);
});

test('journal proof must separately bind the exact retained identity, revision and recent validation',()=>{
  assert.equal(resumed().status,'FILLED');
  for(const proofPatch of [{kind:'reported'},{ledgerId:'another-ledger'},{revision:8},{attemptId:'another-attempt'},
    {brokerOrderId:'another-order'},{accountScope:'another-pool'},{contractFingerprint:'another-contract'},
    {reviewFingerprint:'another-review'},{receiptSequence:1},{validatedAt:BASE+55000},{validatedAt:BASE+60001},{authenticated:true}])
    assert.equal(resumed(anchor(),undefined,BASE+60000,proofPatch),null,JSON.stringify(proofPatch));
  const value=anchor(),row=receipt({receiptSequence:3,status:'FILLED',filledQuantity:3,remainingQuantity:0},BASE+60000);
  for(const proof of [undefined,null,{ownership:'native-submit-correlated'},{reported:true}])
    assert.equal(resumeKnown(value,row,proof,provenance(row,{binding:{...NEW_BINDING}}),NEW_BINDING,BASE+60000),null);
});

test('fresh known-ID resume rejects stale, conflicting or wrong-source reads without changing retained facts',()=>{
  const value=anchor(),baseline=value.receipt;
  for(const patch of [{brokerOrderId:'other-order'},{contractFingerprint:'other-contract'},{receiptSequence:1},
    {status:'UNKNOWN',filledQuantity:0,remainingQuantity:0},{sourceUpdatedAt:BASE+969},
    {observedAt:BASE+55000,receivedAt:BASE+55001,sourceUpdatedAt:BASE+54999}]){
    const state=resumed(value,receipt({receiptSequence:3,status:'FILLED',filledQuantity:3,remainingQuantity:0,...patch},BASE+60000));
    assert.equal(state.status,'UNKNOWN');assert.equal(state.reconcileOnly,true);assert.equal(state.brokerOrderId,'order-one');
    assert.equal(state.filledQuantity,baseline.filledQuantity);assert.equal(state.receiptSequence,baseline.receiptSequence);assert.equal(state.observedAt,baseline.observedAt);
  }
  for(const readPatch of [{kind:'submit_ack',requestId:'submit-one'},{binding:{...NEW_BINDING,documentId:'wrong'}},{adapterId:'wrong'}])
    assert.equal(resumed(value,undefined,BASE+60000,{},readPatch).status,'UNKNOWN');
});

test('uniquely owned UNKNOWN may reconcile late facts, but uncertain ownership and inconsistent retained quantities cannot',()=>{
  const value=anchor({receipt:receipt({receiptSequence:2,status:'UNKNOWN',filledQuantity:1,remainingQuantity:2,feeCents:2,feeUnit:'cents'})});
  const row=receipt({receiptSequence:3,status:'FILLED',filledQuantity:3,remainingQuantity:0,feeCents:2,feeUnit:'cents'},BASE+60000);
  const state=resumed(value,row);assert.equal(state.status,'FILLED');assert.equal(state.reconcileOnly,true);assert.equal(state.filledQuantity,3);
  const stale=resumed(value,{...row,filledQuantity:0,remainingQuantity:3,status:'PENDING'});assert.equal(stale.status,'UNKNOWN');assert.equal(stale.filledQuantity,1);
  for(const change of [{brokerOrderId:null},{filledQuantity:4,remainingQuantity:0},{filledQuantity:2,remainingQuantity:2},
    {sourceUpdatedAt:BASE-1},{receivedAt:BASE+60001}])assert.equal(resumed(anchor({receipt:{...value.receipt,...change}}),row),null);
});

test('a fresh known-ID read may resolve retained UNKNOWN without renewing unchanged source facts',()=>{
  const old=receipt({receiptSequence:2,status:'UNKNOWN'}),value=anchor({receipt:old});
  const row=receipt({receiptSequence:3,status:'PENDING',sourceUpdatedAt:old.sourceUpdatedAt},BASE+60000);
  const state=resumed(value,row);assert.equal(state.status,'PENDING');assert.equal(state.reconcileOnly,true);
  assert.equal(state.sourceUpdatedAt,old.sourceUpdatedAt);assert.equal(state.observedAt,BASE+59980);assert.equal(state.filledQuantity,0);
  for(const patch of [{status:'PARTIALLY_FILLED',filledQuantity:1,remainingQuantity:2},{feeCents:2,feeUnit:'cents'}]){
    const conflict=resumed(value,{...row,...patch});assert.equal(conflict.status,'UNKNOWN');assert.equal(conflict.filledQuantity,0);
    assert.equal(conflict.sourceUpdatedAt,old.sourceUpdatedAt);assert.equal(conflict.receiptSequence,old.receiptSequence);
  }
});

test('a stopped or revoked decoder cannot submit again, while a separate known journal can reconcile factual completion',()=>{
  const stopped=revoke(read(acknowledged())),row=receipt({receiptSequence:3,status:'FILLED',filledQuantity:3,remainingQuantity:0},BASE+60000);
  assert.deepEqual(accept(stopped,row,provenance(row),BINDING,BASE+60000),stopped);
  const fact=resumed(anchor(),row);assert.equal(fact.status,'FILLED');assert.equal(fact.reconcileOnly,true);
  const revokedFact=revoke(fact);assert.equal(revokedFact.reconcileOnly,true);
  assert.deepEqual(accept(revokedFact,row,provenance(row,{binding:{...NEW_BINDING}}),NEW_BINDING,BASE+60000),revokedFact);
});

test('static browser export exposes the same pure API without CommonJS or any transport',()=>{
  const fs=require('node:fs'),vm=require('node:vm'),calls=[],blocked=name=>()=>{calls.push(name);throw Error(name);};
  const context={fetch:blocked('fetch'),setTimeout:blocked('timer'),setInterval:blocked('interval'),chrome:{runtime:{connectNative:blocked('native')}}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/own-order-receipt.js'),'utf8'),context);
  assert.deepEqual(Object.keys(context.OwnOrderReceipt).sort(),['accept','begin','observePage','resumeKnown','revoke']);
  assert.equal(context.OwnOrderReceipt.begin(attempt(),BASE+10).status,'UNKNOWN');assert.deepEqual(calls,[]);
});

function acknowledgedAtOne(){
  const initial=begin(attempt(),BASE),row=receipt({receiptSequence:1,status:'ACKNOWLEDGED',observedAt:BASE+1,receivedAt:BASE+1,sourceUpdatedAt:BASE+1});
  const state=accept(initial,row,provenance(row,{kind:'submit_ack',requestId:'submit-one',requestStartedAt:BASE}),BINDING,BASE+1);
  assert.equal(state.status,'UNKNOWN');assert.equal(state.reason,'submission_acknowledged');assert.equal(state.brokerOrderId,'order-one');
  return {state,row};
}
function pendingAtTwo(){return receipt({receiptSequence:2,status:'PENDING',observedAt:BASE+2,receivedAt:BASE+2,sourceUpdatedAt:BASE+1});}
function readAtTwo(row){return provenance(row,{requestId:'fresh-owned-read',requestStartedAt:BASE+2});}

test('a fresh owned read resolves acknowledgement to pending without renewing identical source facts',()=>{
  const {state}=acknowledgedAtOne(),row=pendingAtTwo(),pending=accept(state,row,readAtTwo(row),BINDING,BASE+2);
  assert.equal(pending.status,'PENDING');assert.equal(pending.receiptSequence,2);assert.equal(pending.filledQuantity,0);assert.equal(pending.remainingQuantity,3);
  assert.equal(pending.sourceUpdatedAt,BASE+1);assert.equal(pending.observedAt,BASE+2);assert.equal(pending.receivedAt,BASE+2);assert.equal(pending.feeCents,null);
  assert.equal(state.sourceUpdatedAt,BASE+1);assert.equal(state.receiptSequence,1);assert.equal(state.status,'UNKNOWN');
});

test('same-source acknowledgement resolution keeps ownership request freshness and economic guards',()=>{
  const {state}=acknowledgedAtOne(),row=pendingAtTwo();assert.equal(accept(state,row,readAtTwo(row),BINDING,BASE+2).status,'PENDING');
  for(const change of [{brokerOrderId:'different-order'},{sourceUpdatedAt:BASE},{feeCents:2,feeUnit:'cents'},
    {status:'PARTIALLY_FILLED',filledQuantity:1,remainingQuantity:2},{status:'FILLED',filledQuantity:3,remainingQuantity:0},
    {status:'CANCELED',filledQuantity:0,remainingQuantity:0},{status:'REJECTED',filledQuantity:0,remainingQuantity:0},
    {status:'EXPIRED',filledQuantity:0,remainingQuantity:0},{status:'SETTLED',filledQuantity:3,remainingQuantity:0}]){
    const changed={...row,...change};retained(state,accept(state,changed,readAtTwo(changed),BINDING,BASE+2));
  }
  for(const change of [{binding:{...BINDING,documentId:'wrong-document'}},{binding:{...BINDING,generation:4}},
    {kind:'submit_ack',requestId:'wrong-submit'},{requestStartedAt:BASE+3}])
    retained(state,accept(state,row,{...readAtTwo(row),...change},BINDING,BASE+2));
  retained(state,accept(state,row,readAtTwo(row),BINDING,BASE+5002));
  const advanced={...row,receiptSequence:2,status:'PARTIALLY_FILLED',filledQuantity:1,remainingQuantity:2,sourceUpdatedAt:BASE+3,observedAt:BASE+3,receivedAt:BASE+3};
  const partial=accept(state,advanced,provenance(advanced,{requestStartedAt:BASE+2}),BINDING,BASE+3);assert.equal(partial.status,'PARTIALLY_FILLED');assert.equal(partial.filledQuantity,1);
});

test('known journal acknowledgement resumes pending in a new document while retaining original source time',()=>{
  const {row:ack}=acknowledgedAtOne(),value=anchor({receipt:ack}),row=receipt({receiptSequence:2,status:'PENDING',sourceUpdatedAt:BASE+1},BASE+60000);
  const pending=resumed(value,row);assert.equal(pending.status,'PENDING');assert.equal(pending.reconcileOnly,true);assert.equal(pending.sourceUpdatedAt,BASE+1);
  assert.equal(pending.observedAt,BASE+59980);assert.equal(pending.receivedAt,BASE+59990);assert.equal(pending.attempt.expiresAt,BASE+30000);
  assert.equal(resumed(value,{...row,brokerOrderId:'wrong-owned-id'}).status,'UNKNOWN');
  assert.equal(resumed(value,row,BASE+60000,{}, {binding:{...NEW_BINDING,documentId:'wrong'}}).status,'UNKNOWN');
  assert.equal(resumed(value,row,BASE+64980).status,'UNKNOWN');
});

test('known broker pending and filled states still reject same-source changes after ACK correction',()=>{
  const {state}=acknowledgedAtOne(),row=pendingAtTwo(),pending=accept(state,row,readAtTwo(row),BINDING,BASE+2);assert.equal(pending.status,'PENDING');
  for(const patch of [{status:'PARTIALLY_FILLED',filledQuantity:1,remainingQuantity:2},{feeCents:2,feeUnit:'cents'},
    {status:'CANCELED',filledQuantity:0,remainingQuantity:0}]){
    const changed={...row,...patch,receiptSequence:3,observedAt:BASE+3,receivedAt:BASE+3};retained(pending,accept(pending,changed,provenance(changed,{requestStartedAt:BASE+2}),BINDING,BASE+3));
  }
  const filled=read(acknowledged(),{status:'FILLED',filledQuantity:3,remainingQuantity:0}),settled=receipt({receiptSequence:3,status:'SETTLED',filledQuantity:3,remainingQuantity:0,sourceUpdatedAt:filled.sourceUpdatedAt},BASE+2000);
  assert.equal(filled.status,'FILLED');retained(filled,accept(filled,settled,provenance(settled),BINDING,BASE+2000));
});
