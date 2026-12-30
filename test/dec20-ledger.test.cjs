'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const Execution=require('../extension/own-execution.js'),core=require('../extension/own-orders.js');
const receipts=require('../extension/own-order-receipt.js'),History=require('../extension/predict-history.js');
const Market=require('../extension/market.js'),Public=require('../extension/public-records.js');
const base=Date.parse('2026-12-17T15:00:00Z'),iso=offset=>new Date(base+offset).toISOString();
const marketWindow={start:iso(0),end:iso(900000)},sourceUrl='https://robinhood.com/events/synthetic-99999';
const threshold='12,345.67',roundKey=Market.roundKey(marketWindow,threshold,sourceUrl);
const condition="If the simple average of the sixty seconds of CF Benchmarks' BRTI before 10:15 AM EST on December 17, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 10:00 AM EST on December 17, 2026, then the market resolves to Yes.";
const terms=Market.parseAbout('Will the price of Bitcoin be at or above the $'+threshold+' target price? '+condition,
  'BTC 15 min · 10:00 AM–10:15 AM EST',marketWindow);
const contractFingerprint=Public.contractFingerprint({roundKey,sourceUrl,threshold,terms});
const currentBinding={documentId:'synthetic',collectorCommandId:1,generation:2};
const binding={...currentBinding,tabId:1,sourceUrl,roundKey,contractFingerprint};

async function fixture(){
  let now=base,journal,fills,writes=0;
  const options={core,receipts,now:()=>now,noKnownLegacyOwnUnresolved:()=>true,settlements:()=>[],
    storage:{read:async()=>structuredClone(journal),write:async value=>{journal=structuredClone(value);},
      history:()=>structuredClone(fills),writeHistory:async value=>{writes++;return fills=structuredClone(value);}}};
  let store=Execution.create(options);
  await store.enrollDeclaredPool({declared:true,ledgerId:'ledger',accountScope:'profile',declaredCapCents:200});
  await store.beginRun({mode:'manual',runId:'run',maxSpendCents:200,maxContractsPerCycle:3,maxPriceCents:99,quantitySettingsFingerprint:'size'});
  const review={id:'review',fingerprint:'fingerprint',binding,verified:true,action:'BUY',side:'YES',quantity:3,limitCents:29,
    feesCents:3,timeInForce:'Good till date',expiration:'Synthetic',preparedAt:iso(0)};
  const permit=await store.reserveForCommit(review,{runId:'run',attemptId:'attempt',adapterId:'ticket',submitRequestId:'submit',
    binding,quantitySettingsFingerprint:'size',marketWindow,expiresAt:base+1500,isCurrent:()=>true});
  assert.equal(store.claimPermit(permit),permit);
  now+=10;
  return {
    read:(includeHistory=true,target=binding)=>store.readBook(target,null,{includeHistory}),
    restart:()=>{store=Execution.create(options);},at:offset=>{now=base+offset;},
    record:outcome=>store.recordNativeOutcome('attempt',outcome),
    complete:()=>store.recordNativeOutcome('attempt',{kind:'completion',permit,currentBinding,requestStartedAt:base,receivedAt:now,
      completion:{attemptId:'attempt',submitRequestId:'submit',reviewId:'review',generation:2,observedAt:now,priceCents:29}}),
    pending:()=>store.recordNativeOutcome('attempt',{kind:'receipt',permit,currentBinding,
      receipt:{attemptId:'attempt',brokerOrderId:'ref',accountScope:'profile',contractFingerprint,reviewFingerprint:'fingerprint',
        receiptSequence:1,status:'PENDING',filledQuantity:0,remainingQuantity:3,ownership:'native-submit-correlated',
        observedAt:now,receivedAt:now,sourceUpdatedAt:now,feeCents:0,feeUnit:'cents'},
      proof:{adapterId:'ticket',requestId:'submit',kind:'submit_ack',binding:currentBinding,requestStartedAt:base,observedAt:now,receivedAt:now}}),
    reconcile:(rows,isCurrent=()=>true)=>store.reconcilePredictHistory({rows,isCurrent,binding:{...currentBinding,documentId:'history'},
      requestId:'read',requestStartedAt:now-1,observedAt:now,receivedAt:now}),
    match:(feeCents=3)=>store.recordHistoryFills({ledgerId:'ledger',revision:journal.ledger.revision,observedAt:now,
      matches:[{attemptId:'attempt',priceCents:28,feeCents}],isCurrent:()=>true}),
    writes:()=>writes,state:()=>structuredClone(journal)
  };
}
for(const lostWorker of [false,true])test('unreferenced attempt survives restart, worker lost before reply '+lostWorker,async()=>{
  const f=await fixture();
  assert.deepEqual((await f.read()).historyComparisons,[]);
  if(!lostWorker)await f.record({kind:'unknown'});
  f.restart();
  const before=f.state(),book=await f.read();
  assert.equal(book.historyComparisons.length,1);
  assert.equal(book.historyComparisons[0].createdAt,base);
  assert.equal(History.confirmationHints(book.historyComparisons)[0].target,'12345.67');
  assert.equal(book.historyPendingAt,base);
  assert.equal((await f.read(false)).historyPendingAt,undefined);
  assert.equal(book.budget.reservedCents,90);
  assert.equal(await f.match(),1);
  f.restart();
  assert.equal(await f.match(),0);
  assert.equal(await f.match(4),null);
  assert.equal(f.writes(),1);
  const after=await f.read();
  assert.equal(after.historyPendingAt,null);
  assert.equal(after.historyComparisons[0].matched,true);
  assert.equal(after.historyComparisons[0].limitCents,29);
  assert.deepEqual(after.historyFills,[{side:'YES',quantity:3,priceCents:28,feeCents:3,observedAt:base+10,completionSeen:false,marketWindow}]);
  assert.deepEqual(after.budget,book.budget);
  assert.equal(after.currentRound.ownOrders.filledEntryQuantity,0);
  assert.equal(after.currentRound.ownPosition.state,'unknown');
  assert.deepEqual(f.state(),before);
});
test('only a persisted History match marks the corresponding completion, keeping its original price',async()=>{
  const f=await fixture();
  const original=await f.complete();
  assert.equal(original.observedCompletions[0].priceCents,29);
  assert.equal(original.observedCompletions[0].matched,undefined);
  const journal=f.state();
  assert.equal(await f.match(),1);
  f.restart();
  const book=await f.read(false);
  assert.deepEqual(book.observedCompletions,[{...original.observedCompletions[0],matched:true}]);
  assert.equal(book.historyFills[0].priceCents,28);
  assert.equal(book.historyFills[0].completionSeen,true);
  assert.equal(book.budget.reservedCents,90);
  assert.deepEqual(f.state(),journal);
});
const row={brokerOrderId:'ref',sourceUrl,side:'YES',quantity:3,limitCents:29,status:'PARTIALLY_FILLED',
  filledQuantity:1,remainingQuantity:2,feeCents:1,feeUnit:'cents',sourceUpdatedAt:base+20};
test('known pending, partial and late final receipts retain their own market through restart',async()=>{
  const f=await fixture();
  await f.pending();
  let book=await f.read();
  assert.equal(book.currentRound.ownPosition.state,'none');
  assert.equal(book.currentRound.ownOrders.pendingEntryQuantity,3);
  assert.equal(book.appHistory.pending,1);
  assert.equal(book.appHistory.losses,0);
  assert.equal(book.historyPendingAt,base);
  f.at(100);
  for(const rows of [[],[row,row],[{...row,side:'NO'}],[{...row,sourceUpdatedAt:base+10}],[{...row,limitCents:30}]])
    assert.equal(await f.reconcile(rows),0);
  assert.equal(await f.reconcile([row],()=>false),null);
  assert.equal((await f.read()).budget.reservedCents,90);
  assert.equal(await f.reconcile([row]),1);
  f.restart();
  assert.equal(await f.reconcile([row]),0);
  book=await f.read();
  assert.equal(book.currentRound.ownPosition.quantity,1);
  assert.equal(book.currentRound.ownOrders.pendingEntryQuantity,2);
  assert.equal(book.historyPendingAt,base);
  assert.equal(book.budget.reservedCents,60);
  assert.equal(book.appHistory.settled,0);
  f.at(910000);
  const final={...row,status:'FILLED',filledQuantity:3,remainingQuantity:0,feeCents:3,sourceUpdatedAt:base+200};
  assert.equal(await f.reconcile([final]),1);
  f.restart();
  assert.equal(await f.reconcile([final]),0);
  assert.equal(await f.reconcile([row]),0);
  book=await f.read();
  assert.equal(book.historyPendingAt,base);
  assert.equal(book.currentRound.ownPosition.quantity,3);
  assert.equal(book.currentRound.ownOrders.pendingEntryQuantity,0);
  assert.equal(book.appHistory.pending,1);
  const next=await f.read(true,{...binding,roundKey:'next'});
  assert.equal(next.currentRound.ownPosition.state,'none');
  assert.equal(next.priorOwnedRounds[0].filledQuantity,3);
  assert.equal(next.priorOwnedRounds[0].sourceUpdatedAt,base+200);
});
for(const status of ['CANCELED','EXPIRED'])test('confirmed zero-fill '+status+' counts as no trade',async()=>{
  const f=await fixture();
  await f.pending();
  f.at(100);
  assert.equal(await f.reconcile([{...row,status,filledQuantity:0,remainingQuantity:0,feeCents:0}]),1);
  const book=await f.read();
  assert.equal(book.historyPendingAt,null);
  assert.equal(book.currentRound.ownPosition.state,'none');
  assert.deepEqual(book.appHistory,{wins:0,losses:0,settled:0,pending:0,actualRate:null,evRate:null});
});

test('pending prior market reserves costs without a current position or new-market order',async()=>{
  const f=await fixture();await f.pending();f.at(910000);
  const next=await f.read(true,{...binding,roundKey:'next'});
  assert.equal(next.currentRound.ownPosition.state,'none');
  assert.equal(next.currentRound.ownOrders.pendingEntryQuantity,0);
  assert.equal(next.priorOwnedRounds[0].remainingQuantity,3);
  assert.equal(next.budget.reservedCents,90);
  assert.equal(next.appHistory.pending,1);
  assert.equal(next.appHistory.losses,0);
  assert.equal(await f.reconcile([]),0);
  assert.equal((await f.read()).budget.reservedCents,90);
});
