'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const load=()=>require('../extension/own-orders.js');
const T=1800000000000;
const run=(over={})=>({runId:'manual-1',mode:'manual',maxSpendCents:500,maxContractsPerCycle:10,maxPriceCents:80,
  quantitySettingsFingerprint:'quantity-1',at:T+1,...over});
const attempt=(over={})=>({attemptId:'attempt-1',reviewId:'review-1',runId:'manual-1',roundKey:'round-1',accountScope:'declared-pool-1',
  contractFingerprint:'contract-1',reviewFingerprint:'review-terms-1',quantitySettingsFingerprint:'quantity-1',tabId:1,documentId:'doc-1',collectorCommandId:1,
  sourceUrl:'https://robinhood.com/events/synthetic',action:'BUY',side:'YES',quantity:5,limitCents:40,feesCents:2,reservedCents:204,at:T+2,...over});
function setup(over={}){const L=load();let s=L.initialize({ledgerId:'ledger-1',accountScope:'declared-pool-1',declaredCapCents:500,at:T,...over});return L.beginRun(s,{...run(),expectedRevision:s.revision});}
const apply=(L,name,s,value)=>L[name](s,{...value,expectedRevision:s.revision});
function reserved(over={}){const L=load(),s=setup();return apply(L,'reserveAttempt',s,attempt(over));}
const proof=(over={})=>({attemptId:'attempt-1',accountScope:'declared-pool-1',contractFingerprint:'contract-1',reviewFingerprint:'review-terms-1',
  brokerOrderId:'broker-1',ownership:'native-submit-correlated',receiptSequence:1,status:'PENDING',filledQuantity:0,remainingQuantity:5,
  observedAt:T+3,receivedAt:T+3,sourceUpdatedAt:T+2,feeCents:0,feeUnit:'cents',at:T+3,...over});
const noClick=(over={})=>({attemptId:'attempt-1',accountScope:'declared-pool-1',contractFingerprint:'contract-1',reviewFingerprint:'review-terms-1',
  kind:'affirmed-no-click',dispatched:false,clicked:false,observedAt:T+3,receivedAt:T+3,at:T+3,...over});

test('declared cap is not broker balance and an immutable reservation survives restore',()=>{
  const L=load(),before=setup(),s=apply(L,'reserveAttempt',before,attempt());
  assert.equal(before.attempts.length,0);assert.equal(s.attempts.length,1);assert.equal(Object.isFrozen(s.attempts[0]),true);
  const view=L.summarize(L.restore(JSON.parse(JSON.stringify(s))));
  assert.equal(view.scope,'app-owned-entry');assert.equal(view.declaredCapCents,500);assert.equal(view.reservedCents,204);
  assert.equal(view.debitedCents,0);assert.equal(view.availableDeclaredCents,296);assert.equal(view.blockedReason,'own_submission_unresolved');
  assert.equal('brokerBalance' in view,false);assert.equal('position' in view,false);
});

test('exact cap succeeds and one cent over rejects without mutating the ledger',()=>{
  const L=load(),s=setup({declaredCapCents:500});
  const exact=apply(L,'reserveAttempt',s,attempt({quantity:10,limitCents:49,feesCents:2,reservedCents:500}));
  assert.equal(L.summarize(exact).availableDeclaredCents,0);
  assert.throws(()=>apply(L,'reserveAttempt',s,attempt({quantity:10,limitCents:49,reservedCents:501})),/declared_cap_exceeded/);
  assert.equal(s.attempts.length,0);
});

test('Manual and Auto entries consume one declared pool and one round quantity cap',()=>{
  const L=load();let s=reserved();
  s=apply(L,'applyOwnedReceipt',s,proof({status:'FILLED',filledQuantity:5,remainingQuantity:0}));
  s=apply(L,'stopRun',s,{runId:'manual-1',at:T+4});
  s=apply(L,'beginRun',s,run({runId:'auto-1',mode:'auto',at:T+5}));
  s=apply(L,'reserveAttempt',s,attempt({runId:'auto-1',attemptId:'attempt-2',reviewId:'review-2',reviewFingerprint:'review-terms-2',at:T+6}));
  assert.equal(L.summarize(s).liabilityCents,408);assert.equal(L.summarize(s).availableDeclaredCents,92);
  assert.equal(s.attempts.map(a=>a.runId).join(','),'manual-1,auto-1');
  const filled=apply(L,'applyOwnedReceipt',s,proof({attemptId:'attempt-2',reviewFingerprint:'review-terms-2',brokerOrderId:'broker-2',
    status:'FILLED',filledQuantity:5,remainingQuantity:0,observedAt:T+7,receivedAt:T+7,sourceUpdatedAt:T+6,at:T+7}));
  assert.throws(()=>apply(L,'reserveAttempt',filled,attempt({runId:'auto-1',attemptId:'attempt-3',reviewId:'review-3',quantity:1,reservedCents:44,at:T+8})),/cycle_quantity_exceeded/);
});

test('run spend, price and configured per-cycle quantity caps apply independently',()=>{
  const L=load(),base=L.initialize({ledgerId:'ledger-1',accountScope:'declared-pool-1',declaredCapCents:500,at:T});
  for(const [limits,entry,reason] of [[{maxSpendCents:203},{},'run_cap_exceeded'],[{maxPriceCents:39},{},'price_cap_exceeded'],
    [{maxContractsPerCycle:4},{},'cycle_quantity_exceeded']]){
    const s=apply(L,'beginRun',base,run(limits));assert.throws(()=>apply(L,'reserveAttempt',s,attempt(entry)),new RegExp(reason));assert.equal(s.attempts.length,0);
  }
});

for(const stage of ['RESERVED','DISPATCHED','UNKNOWN'])test(`Stop new run and time expiry cannot erase ${stage}`,()=>{
  const L=load();let s=reserved();
  if(stage==='DISPATCHED')s=apply(L,'markDispatched',s,{attemptId:'attempt-1',at:T+3});
  if(stage==='UNKNOWN')s=apply(L,'markUnknown',s,{attemptId:'attempt-1',at:T+3});
  s=apply(L,'stopRun',s,{runId:'manual-1',at:T+900000});const saved=JSON.stringify(s),restored=L.restore(JSON.parse(saved));
  assert.equal(L.summarize(restored).liabilityCents,204);assert.equal(L.summarize(restored).blockedReason,'own_submission_unresolved');
  assert.throws(()=>apply(L,'beginRun',restored,run({runId:'new-run',at:T+900001})),/own_submission_unresolved/);
  assert.equal(JSON.stringify(restored),saved);
});

test('only exact fresh affirmative no-click proof releases an unbound attempt once',()=>{
  const L=load(),s=reserved();const released=apply(L,'applyNoClick',s,noClick());
  assert.equal(released.attempts[0].state,'NO_CLICK');assert.equal(L.summarize(released).liabilityCents,0);
  assert.equal(apply(L,'applyNoClick',released,noClick({at:T+4,observedAt:T+4,receivedAt:T+4})),released);
  for(const bad of [{kind:'PAUSED'},{kind:'timeout'},{clicked:undefined},{clicked:true},{dispatched:undefined},{attemptId:'foreign'},
    {reviewFingerprint:'foreign'},{accountScope:'foreign'},{contractFingerprint:'foreign'},{observedAt:T+4},{receivedAt:T+4},{at:T+5003}]){
    assert.throws(()=>apply(L,'applyNoClick',s,noClick(bad)));assert.equal(L.summarize(s).liabilityCents,204);
  }
});

test('a broker acknowledgement without fill counts remains UNKNOWN and cannot accept no-click',()=>{
  const L=load(),s=apply(L,'applyOwnedReceipt',reserved(),proof({status:'UNKNOWN',feeCents:null,feeUnit:null}));
  assert.equal(s.attempts[0].brokerOrderId,'broker-1');assert.equal(L.summarize(s).blockedReason,'own_submission_unresolved');
  assert.throws(()=>apply(L,'applyNoClick',s,noClick({at:T+4,observedAt:T+4,receivedAt:T+4})),/no_click_conflicts_with_receipt/);
});

test('pending and partial fills keep maximum exposure and terminal cancellation refunds only unfilled notional',()=>{
  const L=load();let s=apply(L,'applyOwnedReceipt',reserved(),proof());
  assert.equal(L.summarize(s).reservedCents,204);assert.equal(L.summarize(s).blockedReason,'own_order_pending');
  s=apply(L,'applyOwnedReceipt',s,proof({receiptSequence:2,status:'PARTIALLY_FILLED',filledQuantity:2,remainingQuantity:3,at:T+4,observedAt:T+4,receivedAt:T+4}));
  assert.equal(L.summarize(s).liabilityCents,204);assert.equal(L.summarize(s).debitedCents,80);assert.equal(L.summarize(s).reservedCents,124);
  s=apply(L,'applyOwnedReceipt',s,proof({receiptSequence:3,status:'CANCELED',filledQuantity:2,remainingQuantity:0,at:T+5,observedAt:T+5,receivedAt:T+5}));
  assert.equal(L.summarize(s).debitedCents,84);assert.equal(L.summarize(s).reservedCents,0);assert.equal(L.summarize(s).availableDeclaredCents,416);
  assert.equal(L.summarize(s).ownedOpenQuantity,2);assert.equal(L.summarize(s).blockedReason,null);
});

for(const status of ['CANCELED','REJECTED','EXPIRED'])test(`owned zero-fill ${status} releases budget without deleting identity`,()=>{
  const L=load(),s=apply(L,'applyOwnedReceipt',reserved(),proof({status,remainingQuantity:0}));
  assert.equal(L.summarize(s).liabilityCents,0);assert.equal(s.attempts[0].brokerOrderId,'broker-1');assert.equal(s.attempts.length,1);
});

test('filled and settled entries stay debited and settlement creates no spendable credit',()=>{
  const L=load();let s=apply(L,'applyOwnedReceipt',reserved(),proof({status:'FILLED',filledQuantity:5,remainingQuantity:0}));
  assert.equal(L.summarize(s).debitedCents,204);assert.equal(L.summarize(s).ownedOpenQuantity,5);
  s=apply(L,'applyOwnedReceipt',s,proof({receiptSequence:2,status:'SETTLED',filledQuantity:5,remainingQuantity:0,at:T+4,observedAt:T+4,receivedAt:T+4}));
  assert.equal(L.summarize(s).liabilityCents,204);assert.equal(L.summarize(s).ownedOpenQuantity,0);assert.equal(L.summarize(s).availableDeclaredCents,296);
});

test('exact reserve and receipt duplicates do not grant another attempt or debit',()=>{
  const L=load(),s=reserved(),same=apply(L,'reserveAttempt',s,attempt({at:T+3}));assert.equal(same,s);
  const next=apply(L,'applyOwnedReceipt',s,proof()),again=apply(L,'applyOwnedReceipt',next,proof({at:T+4,observedAt:T+4,receivedAt:T+4}));
  assert.equal(again,next);assert.equal(L.summarize(again).liabilityCents,204);
  assert.throws(()=>apply(L,'reserveAttempt',s,attempt({quantity:4,at:T+3})),/attempt_conflict/);
  assert.throws(()=>apply(L,'reserveAttempt',s,attempt({attemptId:'new-id',at:T+3})),/review_already_used/);
});

test('invalid normalized receipt identity provenance times counts and sequence are rejected',()=>{
  const L=load(),s=reserved();
  for(const bad of [{ownership:'page-message'},{ownership:undefined},{attemptId:'foreign'},{accountScope:'foreign'},
    {contractFingerprint:'foreign'},{reviewFingerprint:'foreign'},{brokerOrderId:null},{status:'UNKNOWN_ENUM'},
    {filledQuantity:1},{remainingQuantity:4},{filledQuantity:'0'},{receiptSequence:-1},{observedAt:T+4},{receivedAt:T+4},
    {sourceUpdatedAt:T+4},{at:T+5003}])assert.throws(()=>apply(L,'applyOwnedReceipt',s,proof(bad)));
  const p=apply(L,'applyOwnedReceipt',s,proof({receiptSequence:2,status:'PARTIALLY_FILLED',filledQuantity:2,remainingQuantity:3}));
  for(const bad of [{receiptSequence:1},{status:'PENDING',filledQuantity:0,remainingQuantity:5},{brokerOrderId:'other'},
    {receiptSequence:2,status:'FILLED',filledQuantity:5,remainingQuantity:0},{sourceUpdatedAt:T+1}])assert.throws(()=>apply(L,'applyOwnedReceipt',p,proof({receiptSequence:3,at:T+4,observedAt:T+4,receivedAt:T+4,...bad})));
  assert.equal(L.summarize(p).liabilityCents,204);
});

test('fresh read of unchanged old source timestamp is valid and restored terminal history never expires',()=>{
  const L=load();let s=apply(L,'applyOwnedReceipt',reserved(),proof());
  s=apply(L,'applyOwnedReceipt',s,proof({receiptSequence:2,at:T+60000,observedAt:T+60000,receivedAt:T+60000}));
  assert.equal(s.attempts[0].sourceUpdatedAt,T+2);assert.equal(s.attempts[0].observedAt,T+60000);
  s=apply(L,'applyOwnedReceipt',s,proof({receiptSequence:3,status:'FILLED',filledQuantity:5,remainingQuantity:0,at:T+60001,observedAt:T+60001,receivedAt:T+60001}));
  const restored=L.restore(JSON.parse(JSON.stringify(s)));assert.equal(L.summarize(restored).debitedCents,204);
});

test('cap can only decrease when existing liabilities fit, never increase or reset them',()=>{
  const L=load(),s=reserved(),lower=apply(L,'decreaseCap',s,{declaredCapCents:204,at:T+3});
  assert.equal(L.summarize(lower).availableDeclaredCents,0);assert.equal(L.summarize(lower).blockedReason,'own_submission_unresolved');
  assert.throws(()=>apply(L,'decreaseCap',s,{declaredCapCents:203,at:T+3}),/cap_below_liability/);
  assert.throws(()=>apply(L,'decreaseCap',s,{declaredCapCents:501,at:T+3}),/cap_increase_forbidden/);
});

test('malformed missing restored state stale revisions and extra persisted private fields fail closed',()=>{
  const L=load(),s=reserved();for(const value of [null,{},undefined,{...s,revision:-1},{...s,schema:'other'},
    {...s,credentials:'synthetic-canary'},{...s,attempts:[{...s.attempts[0],quantity:0}]},{...s,attempts:[s.attempts[0],s.attempts[0]]}])assert.throws(()=>L.restore(value));
  assert.throws(()=>L.markUnknown(s,{attemptId:'attempt-1',expectedRevision:s.revision-1,at:T+3}),/revision_changed/);
  assert.throws(()=>apply(L,'markUnknown',s,{attemptId:'attempt-1',at:T+1}),/clock_invalid/);
  assert.equal(L.validate(s),true);assert.equal(L.validate(null),false);
});

test('passing 256 attempts never drops a used review, receipt or commitment',()=>{
  const L=load();let s=setup();
  for(let i=0;i<256;i++){
    s=apply(L,'reserveAttempt',s,attempt({attemptId:'a-'+i,reviewId:'r-'+i,quantity:1,reservedCents:44,at:T+2+i*2}));
    s=apply(L,'applyNoClick',s,noClick({attemptId:'a-'+i,observedAt:T+3+i*2,receivedAt:T+3+i*2,at:T+3+i*2}));
  }
  const history=structuredClone(s.attempts);
  s=apply(L,'reserveAttempt',s,attempt({attemptId:'overflow',reviewId:'overflow',at:T+1000}));
  assert.equal(s.attempts.length,257);assert.deepEqual(s.attempts.slice(0,256),history);
  assert.equal(L.summarize(s).liabilityCents,204);
  assert.throws(()=>apply(L,'reserveAttempt',s,attempt({attemptId:'again',reviewId:'r-0',at:T+1001})),/review_already_used/);
});

test('quantity settings are frozen with the run and cannot change beneath its reviewed reservation',()=>{
  const L=load(),s=setup();assert.throws(()=>apply(L,'reserveAttempt',s,attempt({quantitySettingsFingerprint:'changed'})),/quantity_settings_changed/);
  assert.equal(s.attempts.length,0);const valid=apply(L,'reserveAttempt',s,attempt());
  assert.equal(valid.attempts[0].quantitySettingsFingerprint,'quantity-1');
});

test('renewed own uncertainty restores maximum liability even when the old released capacity was consumed',()=>{
  const L=load();let s=setup({declaredCapCents:300});s=apply(L,'reserveAttempt',s,attempt());
  s=apply(L,'applyOwnedReceipt',s,proof({status:'CANCELED',filledQuantity:2,remainingQuantity:0}));
  s=apply(L,'reserveAttempt',s,attempt({attemptId:'attempt-2',reviewId:'review-2',reviewFingerprint:'review-terms-2',at:T+4}));
  assert.equal(L.summarize(s).liabilityCents,288);
  s=apply(L,'markUnknown',s,{attemptId:'attempt-1',at:T+5});const restored=L.restore(JSON.parse(JSON.stringify(s)));
  assert.equal(L.summarize(restored).liabilityCents,408);assert.equal(L.summarize(restored).availableDeclaredCents,0);
  assert.equal(L.summarize(restored).blockedReason,'own_submission_unresolved');
  assert.throws(()=>apply(L,'reserveAttempt',restored,attempt({attemptId:'attempt-3',reviewId:'review-3',at:T+6})),/own_submission_unresolved/);
});

test('new transition proof is accepted at 4999ms and rejected at 5000ms without expiring history',()=>{
  const L=load(),s=reserved();const accepted=apply(L,'applyOwnedReceipt',s,proof({at:T+5002}));
  assert.equal(accepted.attempts[0].state,'PENDING');assert.throws(()=>apply(L,'applyOwnedReceipt',s,proof({at:T+5003})),/receipt_stale/);
  assert.equal(L.restore(JSON.parse(JSON.stringify(accepted))).attempts[0].state,'PENDING');
});

test('restored bound receipts retain original proof times and fills require a broker binding',()=>{
  const L=load(),initial=reserved(),bound=apply(L,'applyOwnedReceipt',initial,proof());
  for(const field of ['observedAt','receivedAt','sourceUpdatedAt']){
    const saved=JSON.parse(JSON.stringify(bound));saved.attempts[0][field]=null;
    assert.throws(()=>L.restore(saved),/ledger_receipt_invalid/);
  }
  const unbound=JSON.parse(JSON.stringify(initial));unbound.attempts[0].filledQuantity=1;
  assert.throws(()=>L.restore(unbound),/ledger_receipt_invalid/);
  assert.equal(L.restore(JSON.parse(JSON.stringify(bound))).attempts[0].observedAt,T+3);
});

test('confirmed fees above the original reservation are retained and included in a full fill debit',()=>{
  const L=load(),s=apply(L,'applyOwnedReceipt',reserved(),proof({status:'FILLED',filledQuantity:5,remainingQuantity:0,feeCents:10}));
  assert.equal(L.summarize(s).debitedCents,210);assert.equal(s.attempts[0].confirmedFeeCents,10);
  assert.equal(s.attempts[0].feesCents,2);assert.equal(s.attempts[0].reservedCents,204);
  const held=apply(L,'markUnknown',s,{attemptId:'attempt-1',at:T+4});
  assert.equal(L.summarize(held).liabilityCents,210);assert.equal(held.attempts[0].confirmedFeeCents,10);
  for(const feeCents of [0,2]){
    const positive=apply(L,'applyOwnedReceipt',reserved(),proof({status:'FILLED',filledQuantity:5,remainingQuantity:0,feeCents}));
    assert.equal(L.summarize(positive).debitedCents,204);assert.equal(positive.attempts[0].confirmedFeeCents,feeCents);
  }
});

test('confirmed fees on zero-fill cancellation remain debited while explicit fee zero can release',()=>{
  const L=load(),s=reserved();
  const charged=apply(L,'applyOwnedReceipt',s,proof({status:'CANCELED',remainingQuantity:0,feeCents:2}));
  assert.equal(L.summarize(charged).debitedCents,2);assert.equal(L.summarize(charged).availableDeclaredCents,498);
  const free=apply(L,'applyOwnedReceipt',s,proof({status:'REJECTED',remainingQuantity:0,feeCents:0}));
  assert.equal(free.attempts[0].confirmedFeeCents,0);assert.equal(L.summarize(free).liabilityCents,0);
});

test('missing terminal fees retain the maximum reservation and an explicit hold until confirmed',()=>{
  const L=load();
  for(const status of ['FILLED','SETTLED','CANCELED','REJECTED','EXPIRED']){
    for(const omit of [false,true]){
      const p=proof({status,filledQuantity:['FILLED','SETTLED'].includes(status)?5:0,remainingQuantity:0,feeCents:null,feeUnit:null});
      if(omit){delete p.feeCents;delete p.feeUnit;}
      let s=apply(L,'applyOwnedReceipt',reserved(),p);
      assert.equal(s.attempts[0].confirmedFeeCents,null);assert.equal(L.summarize(s).liabilityCents,204);
      assert.equal(L.summarize(s).blockedReason,'own_fees_unknown');
      s=L.restore(JSON.parse(JSON.stringify(s)));
      assert.throws(()=>apply(L,'reserveAttempt',s,attempt({attemptId:'later',reviewId:'later',at:T+4})),/own_fees_unknown/);
      s=apply(L,'stopRun',s,{runId:'manual-1',at:T+4});
      assert.throws(()=>apply(L,'beginRun',s,run({runId:'later',at:T+5})),/own_fees_unknown/);
      const resolved=apply(L,'applyOwnedReceipt',s,{...p,feeCents:0,feeUnit:'cents',receiptSequence:2,at:T+5,observedAt:T+5,receivedAt:T+5,sourceUpdatedAt:T+5});
      assert.equal(L.summarize(resolved).blockedReason,null);
      assert.equal(L.summarize(resolved).liabilityCents,['FILLED','SETTLED'].includes(status)?204:0);
    }
  }
});

test('partial cancellation includes confirmed cumulative fees without rewriting reviewed costs',()=>{
  const L=load();let s=apply(L,'applyOwnedReceipt',reserved(),proof({status:'PARTIALLY_FILLED',filledQuantity:2,remainingQuantity:3,feeCents:3}));
  assert.equal(L.summarize(s).liabilityCents,204);assert.equal(L.summarize(s).debitedCents,83);
  s=apply(L,'applyOwnedReceipt',s,proof({status:'CANCELED',filledQuantity:2,remainingQuantity:0,feeCents:10,receiptSequence:2,at:T+4,observedAt:T+4,receivedAt:T+4,sourceUpdatedAt:T+4}));
  assert.equal(L.summarize(s).debitedCents,90);assert.equal(s.attempts[0].confirmedFeeCents,10);
  assert.equal(s.attempts[0].feesCents,2);assert.equal(s.attempts[0].reservedCents,204);
});

test('confirmed fee overrun beyond the cap survives restore and new runs without clipping',()=>{
  const L=load();let s=setup({declaredCapCents:205});s=apply(L,'reserveAttempt',s,attempt());
  s=apply(L,'applyOwnedReceipt',s,proof({status:'FILLED',filledQuantity:5,remainingQuantity:0,feeCents:10}));
  assert.equal(L.summarize(s).liabilityCents,210);assert.equal(L.summarize(s).blockedReason,'declared_cap_exceeded');
  s=L.restore(JSON.parse(JSON.stringify(s)));s=apply(L,'stopRun',s,{runId:'manual-1',at:T+4});
  assert.throws(()=>apply(L,'beginRun',s,run({runId:'new-run',at:T+5})),/declared_cap_exceeded/);
  s=apply(L,'markUnknown',s,{attemptId:'attempt-1',at:T+5});
  assert.equal(L.summarize(s).liabilityCents,210);assert.equal(L.summarize(s).availableDeclaredCents,0);
  assert.equal(L.restore(JSON.parse(JSON.stringify(s))).attempts[0].confirmedFeeCents,10);
  assert.throws(()=>apply(L,'beginRun',s,run({runId:'new-run',at:T+6})),/own_submission_unresolved/);
});

test('fee units pairing and cumulative facts cannot disappear regress or conflict on replay',()=>{
  const L=load(),s=reserved();
  for(const bad of [{feeCents:-1},{feeCents:'2'},{feeCents:2,feeUnit:'dollars'},{feeCents:null,feeUnit:'cents'},
    {feeCents:2,feeUnit:null},{feeCents:undefined},{feeUnit:undefined}])assert.throws(()=>apply(L,'applyOwnedReceipt',s,proof(bad)),/receipt_invalid/);
  const bound=apply(L,'applyOwnedReceipt',s,proof({feeCents:10}));
  for(const bad of [{feeCents:9},{feeCents:null,feeUnit:null}])assert.throws(()=>apply(L,'applyOwnedReceipt',bound,proof({receiptSequence:2,at:T+4,observedAt:T+4,receivedAt:T+4,...bad})),/receipt_regression/);
  const missing=proof({receiptSequence:2,at:T+4,observedAt:T+4,receivedAt:T+4});delete missing.feeCents;delete missing.feeUnit;
  assert.throws(()=>apply(L,'applyOwnedReceipt',bound,missing),/receipt_regression/);
  assert.throws(()=>apply(L,'applyOwnedReceipt',bound,proof({feeCents:11})),/receipt_conflict/);
  assert.equal(apply(L,'applyOwnedReceipt',bound,proof({feeCents:10})),bound);
  for(const fee of [-1,'10']){
    const malformed=JSON.parse(JSON.stringify(bound));malformed.attempts[0].confirmedFeeCents=fee;
    assert.throws(()=>L.restore(malformed));
  }
  const unbound=JSON.parse(JSON.stringify(s));unbound.attempts[0].confirmedFeeCents=2;assert.throws(()=>L.restore(unbound));
});

test('confirmed fee overrun of a run cap cannot be reset by switching runs',()=>{
  const L=load(),base=L.initialize({ledgerId:'ledger-1',accountScope:'declared-pool-1',declaredCapCents:500,at:T});
  let s=apply(L,'beginRun',base,run({maxSpendCents:205}));s=apply(L,'reserveAttempt',s,attempt());
  s=apply(L,'applyOwnedReceipt',s,proof({status:'FILLED',filledQuantity:5,remainingQuantity:0,feeCents:10}));
  assert.equal(L.summarize(s).liabilityCents,210);assert.equal(L.summarize(s).blockedReason,'run_cap_exceeded');
  s=apply(L,'stopRun',s,{runId:'manual-1',at:T+4});
  assert.throws(()=>apply(L,'beginRun',s,run({runId:'new-run',at:T+5})),/run_cap_exceeded/);
});

const nextEntry=(over={})=>attempt({attemptId:'attempt-2',reviewId:'review-2',reviewFingerprint:'review-terms-2',roundKey:'round-2',quantity:1,reservedCents:44,at:T+900002,...over});

test('a confirmed earlier-round pending entry permits a distinct-round entry without releasing its reserve',()=>{
  const L=load(),s=apply(L,'applyOwnedReceipt',reserved(),proof()),prior=JSON.stringify(s.attempts[0]);
  const next=apply(L,'reserveAttempt',s,nextEntry());
  assert.equal(L.summarize(next).liabilityCents,248);assert.equal(next.attempts.length,2);
  assert.equal(JSON.stringify(next.attempts[0]),prior);assert.equal(next.attempts[1].state,'RESERVED');
});

test('entry admission and reservation agree across both sides and prior pending or partial states',()=>{
  const L=load();
  for(const previousSide of ['YES','NO'])for(const side of ['YES','NO'])for(const status of ['PENDING','PARTIALLY_FILLED']){
    const partial=status==='PARTIALLY_FILLED';
    const s=apply(L,'applyOwnedReceipt',reserved({side:previousSide}),proof({status,filledQuantity:partial?2:0,remainingQuantity:partial?3:5,feeCents:10}));
    const old=JSON.stringify(s),entry=nextEntry({side}),admission=L.entryAdmission(s,entry);
    assert.equal(admission.allowed,true);assert.equal(admission.reason,null);assert.equal(admission.revision,s.revision);
    assert.equal(admission.reservationCents,44);assert.equal(admission.currentRoundConsumedQuantity,0);assert.equal(Object.isFrozen(admission),true);
    assert.equal(L.summarize(s).blockedReason,'own_order_pending');assert.equal(JSON.stringify(s),old);
    const next=apply(L,'reserveAttempt',s,entry);assert.equal(L.summarize(next).liabilityCents,254);
    assert.equal(next.attempts[0].confirmedFeeCents,10);assert.equal(next.attempts[0].observedAt,T+3);
  }
});

test('current-round pending entries block both same-side and opposite-side additions',()=>{
  const L=load();
  for(const state of ['PENDING','PARTIALLY_FILLED'])for(const side of ['YES','NO']){
    const partial=state==='PARTIALLY_FILLED',s=apply(L,'applyOwnedReceipt',reserved(),proof({status:state,filledQuantity:partial?2:0,remainingQuantity:partial?3:5}));
    const entry=nextEntry({roundKey:'round-1',side}),a=L.entryAdmission(s,entry);
    assert.equal(a.allowed,false);assert.equal(a.reason,'own_order_pending');assert.equal(a.currentRoundConsumedQuantity,5);
    assert.throws(()=>apply(L,'reserveAttempt',s,entry),/own_order_pending/);
  }
});

test('unconfirmed own submission remains a global entry hold independent of round and side',()=>{
  const L=load();
  for(const state of ['RESERVED','DISPATCHED','UNKNOWN'])for(const side of ['YES','NO']){
    let s=reserved();if(state==='DISPATCHED')s=apply(L,'markDispatched',s,{attemptId:'attempt-1',at:T+3});
    if(state==='UNKNOWN')s=apply(L,'markUnknown',s,{attemptId:'attempt-1',at:T+3});
    const a=L.entryAdmission(s,nextEntry({side}));assert.equal(a.allowed,false);assert.equal(a.reason,'own_submission_unresolved');
    assert.throws(()=>apply(L,'reserveAttempt',s,nextEntry({side})),/own_submission_unresolved/);
    assert.equal(L.summarize(s).liabilityCents,204);
  }
});

test('caller flags, mode or a different opaque round key cannot confer prior-market eligibility',()=>{
  const L=load(),s=apply(L,'markUnknown',reserved(),{attemptId:'attempt-1',at:T+3});
  const e={...nextEntry(),priorMarketSubmissionHeld:true,mode:'manual',at:T+900000,expectedRevision:s.revision};
  const missing={market:{binding:e,observation:{roundKey:e.roundKey}},contexts:[{attempt:{attemptId:'attempt-1'},marketWindow:{end:new Date(T).toISOString()}}]};
  for(const evidence of [undefined,true,{mode:'auto'},missing]){
    assert.equal(L.entryAdmission(s,e,evidence).reason,'own_submission_unresolved');
    assert.throws(()=>L.reserveAttempt(s,e,evidence),/own_submission_unresolved/);
    assert.equal(L.summarize(s).liabilityCents,204);
  }
});

test('prior pending entry cannot bypass declared pool run price quantity or settings caps',()=>{
  const L=load();
  for(const [limits,cap,entry,reason] of [
    [{},247,{},'declared_cap_exceeded'],[{maxSpendCents:247},500,{},'run_cap_exceeded'],
    [{},500,{limitCents:81,reservedCents:84},'price_cap_exceeded'],[{},500,{quantity:11,reservedCents:444},'cycle_quantity_exceeded'],
    [{},500,{quantitySettingsFingerprint:'changed'},'quantity_settings_changed']]){
    const base=L.initialize({ledgerId:'ledger-1',accountScope:'declared-pool-1',declaredCapCents:cap,at:T});
    let s=apply(L,'beginRun',base,run(limits));s=apply(L,'reserveAttempt',s,attempt());s=apply(L,'applyOwnedReceipt',s,proof());
    const candidate=nextEntry(entry);assert.equal(L.entryAdmission(s,candidate).reason,reason);
    assert.throws(()=>apply(L,'reserveAttempt',s,candidate),new RegExp(reason));
  }
  let exact=setup({declaredCapCents:248});exact=apply(L,'reserveAttempt',exact,attempt());exact=apply(L,'applyOwnedReceipt',exact,proof());
  assert.equal(L.entryAdmission(exact,nextEntry()).allowed,true);assert.equal(L.summarize(apply(L,'reserveAttempt',exact,nextEntry())).availableDeclaredCents,0);
});

test('current-round filled quantities remain charged across sides while earlier pending stays reserved',()=>{
  const L=load();let s=apply(L,'applyOwnedReceipt',reserved(),proof({status:'FILLED',filledQuantity:5,remainingQuantity:0}));
  const tooMany=nextEntry({roundKey:'round-1',side:'NO',quantity:6,reservedCents:244});
  assert.equal(L.entryAdmission(s,tooMany).currentRoundConsumedQuantity,5);assert.equal(L.entryAdmission(s,tooMany).reason,'cycle_quantity_exceeded');
  s=apply(L,'reserveAttempt',s,nextEntry({roundKey:'older-round',quantity:1,reservedCents:44,at:T+4}));
  s=apply(L,'applyOwnedReceipt',s,proof({attemptId:'attempt-2',reviewFingerprint:'review-terms-2',brokerOrderId:'broker-2',remainingQuantity:1,at:T+5,observedAt:T+5,receivedAt:T+5,sourceUpdatedAt:T+4}));
  const next=nextEntry({attemptId:'attempt-3',reviewId:'review-3',roundKey:'round-1',side:'NO',quantity:5,reservedCents:204});
  assert.equal(L.entryAdmission(s,next).allowed,true);const result=apply(L,'reserveAttempt',s,next);
  assert.equal(L.summarize(result).liabilityCents,452);assert.equal(result.attempts[0].filledQuantity,5);
});

test('restored prior pending survives Stop and new run without a clock refund or timestamp renewal',()=>{
  const L=load();let s=apply(L,'applyOwnedReceipt',reserved(),proof({status:'PARTIALLY_FILLED',filledQuantity:2,remainingQuantity:3}));
  const original=JSON.stringify(s.attempts[0]);s=apply(L,'stopRun',s,{runId:'manual-1',at:T+900000});s=L.restore(JSON.parse(JSON.stringify(s)));
  assert.equal(L.entryAdmission(s,nextEntry()).reason,'run_not_open');
  s=apply(L,'beginRun',s,run({runId:'auto-2',mode:'auto',at:T+900001}));
  const candidate=nextEntry({runId:'auto-2'});assert.equal(L.entryAdmission(s,candidate).allowed,true);
  const result=apply(L,'reserveAttempt',s,candidate);assert.equal(L.summarize(result).liabilityCents,248);
  assert.equal(JSON.stringify(result.attempts[0]),original);assert.equal(result.attempts[0].remainingQuantity,3);
});

test('contextual admission preserves terminal unknown-fee and confirmed-overrun global holds',()=>{
  const L=load();
  const unknown=apply(L,'applyOwnedReceipt',reserved(),proof({status:'CANCELED',remainingQuantity:0,feeCents:null,feeUnit:null}));
  assert.equal(L.entryAdmission(unknown,nextEntry()).reason,'own_fees_unknown');assert.throws(()=>apply(L,'reserveAttempt',unknown,nextEntry()),/own_fees_unknown/);
  let over=setup({declaredCapCents:205});over=apply(L,'reserveAttempt',over,attempt());
  over=apply(L,'applyOwnedReceipt',over,proof({status:'PENDING',feeCents:10}));
  assert.equal(L.entryAdmission(over,nextEntry()).reason,'declared_cap_exceeded');assert.equal(L.summarize(over).liabilityCents,210);
  assert.throws(()=>apply(L,'reserveAttempt',over,nextEntry()),/declared_cap_exceeded/);
});

test('minimal entry admission is immutable advisory policy and rejects malformed or reused inputs',()=>{
  const L=load(),s=setup(),candidate={runId:'manual-1',roundKey:'round-2',side:'YES',quantity:1,limitCents:40,feesCents:2,quantitySettingsFingerprint:'quantity-1'};
  const admission=L.entryAdmission(s,candidate);assert.equal(admission.allowed,true);assert.equal(admission.reservationCents,42);
  assert.equal(admission.ledgerId,s.ledgerId);assert.equal(admission.availableDeclaredCents,500);assert.equal(admission.runId,'manual-1');assert.equal(admission.roundKey,'round-2');
  for(const bad of [{side:'other'},{quantity:0},{limitCents:'40'},{feesCents:null},{roundKey:null},{action:'CLOSE'},{reservedCents:41},{reservedCents:undefined}])
    assert.equal(L.entryAdmission(s,{...candidate,...bad}).allowed,false);
  assert.equal(L.entryAdmission(s,null).allowed,false);assert.throws(()=>L.entryAdmission(null,candidate));
  const reservedState=apply(L,'reserveAttempt',s,attempt());const terminal=apply(L,'applyNoClick',reservedState,noClick());
  assert.equal(L.entryAdmission(terminal,attempt()).reason,'attempt_already_reserved');
  assert.equal(L.entryAdmission(terminal,nextEntry({reviewId:'review-1'})).reason,'review_already_used');
  assert.equal(apply(L,'reserveAttempt',terminal,attempt({at:T+4})),terminal);
});

test('prior pending with unknown cumulative fees cannot inherit the known-pending round exception',()=>{
  const L=load();
  for(const status of ['PENDING','PARTIALLY_FILLED']){
    const partial=status==='PARTIALLY_FILLED',s=apply(L,'applyOwnedReceipt',reserved(),proof({status,filledQuantity:partial?2:0,remainingQuantity:partial?3:5,feeCents:null,feeUnit:null}));
    assert.equal(L.summarize(s).blockedReason,'own_order_pending');assert.equal(L.summarize(s).liabilityCents,204);
    assert.equal(L.entryAdmission(s,nextEntry()).reason,'own_fees_unknown');
    assert.throws(()=>apply(L,'reserveAttempt',s,nextEntry()),/own_fees_unknown/);
    const known=apply(L,'applyOwnedReceipt',s,proof({status,filledQuantity:partial?2:0,remainingQuantity:partial?3:5,receiptSequence:2,at:T+4,observedAt:T+4,receivedAt:T+4,sourceUpdatedAt:T+4}));
    assert.equal(L.entryAdmission(known,nextEntry()).allowed,true);assert.equal(known.attempts[0].confirmedFeeCents,0);
  }
});

test('a stopped unused run never consumes a lifetime start while referenced runs survive',()=>{
  const L=load();let s=reserved();
  s=apply(L,'applyOwnedReceipt',s,proof({status:'FILLED',filledQuantity:5,remainingQuantity:0}));
  const a=s.attempts[0];
  s=apply(L,'stopRun',s,{runId:'manual-1',at:T+3});
  for(let i=0;i<70;i++){const runId='empty-'+i,at=T+4+i;
    s=apply(L,'beginRun',s,run({runId,at}));s=apply(L,'stopRun',s,{runId,at});
  }
  assert.ok(s.runs.length<=32);assert.ok(s.runs.some(r=>r.runId==='manual-1'));
  assert.deepEqual(s.attempts,[a]);assert.equal(L.summarize(s).liabilityCents,204);
});
