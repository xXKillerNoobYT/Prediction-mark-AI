'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const History=require('../extension/predict-history.js'),Execution=require('../extension/own-execution.js');
const core=require('../extension/own-orders.js'),receipts=require('../extension/own-order-receipt.js');
const t=Date.parse('2026-12-17T02:00:00Z'),iso=ms=>new Date(t+ms).toISOString();
const sourceUrl='https://robinhood.com/events/synthetic-btc',url='https://robinhood.com/account/history?type=eventContracts';
const partial={'Order ID':'ref1','Order status':'Partially filled',Side:'Yes',Action:'Buy',Contracts:'3',
  'Filled quantity':'1 of 3','Limit price':'29¢','Commission and fees':'$0.02','Updated at':iso(200)};
function history(rows,ids=['ref1']){
  const visible=()=>[1];
  const nodes=rows.flatMap(fields=>{
    const scope={getClientRects:visible,querySelectorAll:()=>[{getClientRects:visible,closest:()=>scope,getAttribute:()=>sourceUrl}]};
    const dl={getClientRects:visible,closest:()=>scope,querySelectorAll:()=>pairs};
    const pairs=Object.entries(fields).map(([name,value])=>({textContent:name,getClientRects:visible,closest:s=>s==='dl'?dl:scope,
      nextElementSibling:{textContent:value,tagName:'DD',getClientRects:visible,querySelector:()=>null}}));
    return pairs;
  });
  return History.readRows({querySelectorAll:()=>nodes},url,ids,t+500);
}
test('known order history requires one consistent fractional count and one matching reference',()=>{
  const expected={brokerOrderId:'ref1',sourceUrl,side:'YES',quantity:3,limitCents:29,status:'PARTIALLY_FILLED',
    filledQuantity:1,remainingQuantity:2,feeCents:2,feeUnit:'cents',sourceUpdatedAt:t+200};
  assert.deepEqual(history([partial]),[expected]);
  assert.deepEqual(history([{...partial,'Remaining quantity':'2'}]),[expected]);
  for(const change of [{'Remaining quantity':'0'},{'Remaining quantity':'x'},{'Filled quantity':'3 of 3'},
    {'Filled quantity':'1 of 2'},{'Filled quantity':'0 of 3'},{'Filled quantity':'1.5 of 3'},
    {'Order status':'Filled'},{'Order status':'Pending'},{'Order status':'Canceled'},{Status:'Filled'},
    {'Filled contracts':'1'},{'Updated at':iso(501)},{'Order ID':'other'}]){
    assert.deepEqual(history([{...partial,...change}]),[],JSON.stringify(change));
  }
  assert.deepEqual(history([partial,partial]),[]);
  assert.deepEqual(history([partial],[]),[]);
});

async function submitted(){
  let now=t,state,writes=0;
  const store=Execution.create({core,receipts,now:()=>now,noKnownLegacyOwnUnresolved:()=>true,
    storage:{read:async()=>structuredClone(state),write:async value=>{state=structuredClone(value);writes++;}}});
  await store.enrollDeclaredPool({declared:true,ledgerId:'ledger',accountScope:'profile',declaredCapCents:200});
  await store.beginRun({mode:'manual',runId:'run',maxSpendCents:200,maxContractsPerCycle:3,maxPriceCents:99,quantitySettingsFingerprint:'size'});
  const currentBinding={documentId:'doc',collectorCommandId:1,generation:2};
  const binding={...currentBinding,tabId:1,sourceUrl,roundKey:'round',contractFingerprint:'contract'};
  const review={id:'review',fingerprint:'fingerprint',binding,verified:true,action:'BUY',side:'YES',quantity:3,limitCents:29,
    feesCents:2,timeInForce:'Good till date',expiration:'Synthetic',preparedAt:iso(0)};
  const permit=await store.reserveForCommit(review,{runId:'run',attemptId:'attempt',adapterId:'ticket',submitRequestId:'submit',
    binding,quantitySettingsFingerprint:'size',marketWindow:{start:iso(0),end:iso(900000)},expiresAt:t+1500,isCurrent:()=>true});
  assert.equal(store.claimPermit(permit),permit);
  now=t+10;
  const packet={kind:'receipt',permit,currentBinding,receipt:{attemptId:'attempt',brokerOrderId:'ref1',accountScope:'profile',
    contractFingerprint:'contract',reviewFingerprint:'fingerprint',receiptSequence:1,status:'ACKNOWLEDGED',filledQuantity:0,
    remainingQuantity:3,ownership:'native-submit-correlated',observedAt:now,receivedAt:now,sourceUpdatedAt:now,feeCents:null,feeUnit:null},
    proof:{adapterId:'ticket',requestId:'submit',kind:'submit_ack',binding:currentBinding,requestStartedAt:t,observedAt:now,receivedAt:now}};
  return {packet,record:outcome=>store.recordNativeOutcome('attempt',outcome),writes:()=>writes,read:options=>store.readBook(binding,null,options),
    at:offset=>{now=t+offset;},reconcile:rows=>store.reconcilePredictHistory({binding:{...currentBinding,documentId:'history'},
      requestId:'read',requestStartedAt:now-1,observedAt:now,receivedAt:now,isCurrent:()=>true,rows})};
}
test('duplicate native ACK before and after history reconciliation leaves one authoritative transition',async()=>{
  const f=await submitted(),ack=await f.record(f.packet),writes=f.writes();
  assert.equal(ack.budget.reservedCents,89);
  assert.equal(ack.receiptEvidence,'known_reference');
  await f.record(f.packet);
  assert.equal(f.writes(),writes);
  f.at(500);
  const rows=history([partial]);
  assert.equal(await f.reconcile(rows),1);
  await f.record(f.packet);
  assert.equal((await f.read()).currentRound.ownOrders.filledEntryQuantity,1);
  assert.equal((await f.read()).currentRound.ownOrders.pendingEntryQuantity,2);
  assert.equal(f.writes(),writes+1);
  f.at(900001);
  const filled=history([{...partial,'Order status':'Filled','Filled quantity':'3 of 3','Updated at':iso(499)}]);
  assert.equal(await f.reconcile(filled),1);
  assert.equal(await f.reconcile(rows),0);
  assert.equal(await f.reconcile(filled),0);
  assert.equal((await f.read()).currentRound.ownOrders.filledEntryQuantity,3);
  assert.equal(f.writes(),writes+2);
});
test('a missing reference, a late first receipt and an otherwise matching history row leave the full hold intact',async()=>{
  const f=await submitted();
  await f.record({kind:'unknown'});
  f.at(1500);
  await f.record(f.packet);
  const filled=history([{...partial,'Order status':'Filled','Filled quantity':'3 of 3'}]);
  assert.equal(filled.length,1);
  assert.equal(await f.reconcile(filled),0);
  const book=await f.read();
  assert.equal(book.reason,'own_submission_unresolved');
  assert.equal(book.receiptEvidence,'first_receipt_missing');
  assert.equal(book.budget.reservedCents,89);
  assert.equal(book.currentRound.ownOrders.filledEntryQuantity,0);
});
test('a duplicate submission with a different request identity is unverified',async()=>{
  const f=await submitted(),{receipt,proof,currentBinding}=f.packet;
  const initial=receipts.begin({attemptId:'attempt',accountScope:'profile',contractFingerprint:'contract',reviewFingerprint:'fingerprint',
    quantity:3,createdAt:t,expiresAt:t+1500,binding:currentBinding,adapterId:'ticket',submitRequestId:'submit'},t);
  const first=receipts.accept(initial,receipt,proof,currentBinding,t+10);
  assert.equal(first.reason,'submission_acknowledged');
  const wrong=receipts.accept(first,receipt,{...proof,requestId:'other'},currentBinding,t+11);
  assert.equal(wrong.reason,'receipt_unverified');
  assert.equal(wrong.status,'UNKNOWN');
});
test('only the private history projection includes market ends for delayed reads',async()=>{
  const f=await submitted();
  await f.record({kind:'unknown'});
  assert.equal((await f.read()).historyMarketEnds,undefined);
  assert.deepEqual((await f.read({includeHistory:true})).historyMarketEnds,[iso(900000)]);
});
test('refresh permission requires a specific request on a fully loaded untouched background page',async()=>{
  const vm=require('node:vm'),fs=require('node:fs');
  const listeners={},userActivation={hasBeenActive:false};
  const document={visibilityState:'hidden',readyState:'complete',hasFocus:()=>false,querySelectorAll:()=>[],
    addEventListener:(type,fn)=>{listeners[type]=fn;}};
  let send,receive;
  const runtime={id:'synthetic',onMessage:{addListener:fn=>receive=fn},sendMessage:async result=>send(result)};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/predict-history.js'),'utf8'),{
    document,chrome:{runtime},location:{href:url},navigator:{userActivation},URL});
  const read=checkRefresh=>new Promise(resolve=>{
    send=resolve;
    receive({type:'predictHistoryRead',requestId:'request',orderIds:[],checkRefresh},{id:runtime.id},()=>{});
  });
  assert.equal((await read()).refreshSafe,undefined);
  assert.equal((await read('true')).refreshSafe,undefined);
  assert.equal((await read(true)).refreshSafe,true);
  document.readyState='loading';
  assert.equal((await read(true)).refreshSafe,undefined);
  document.readyState='complete';document.visibilityState='visible';
  assert.equal((await read(true)).refreshSafe,undefined);
  document.visibilityState='hidden';userActivation.hasBeenActive=true;
  assert.equal((await read(true)).refreshSafe,undefined);
  userActivation.hasBeenActive=false;listeners.pointerdown({isTrusted:true});
  assert.equal((await read(true)).refreshSafe,undefined);
});

test('only an explicit net payout and an exact settled debit supply actual results',()=>{
  const row={...partial,'Order status':'Settled','Filled quantity':'3 of 3','Avg filled price':'25¢','Total cost':'$0.77',
    'Commission and fees':'$0.02','Net payout':'$2.99'};
  const [settled]=history([row]);
  assert.equal(settled.priceCents,25);assert.equal(settled.debitCents,77);assert.equal(settled.netPayoutCents,299);
  for(const change of [{'Net payout':'N/A'},{'Total cost':'$0.87'},{'Order status':'Filled'},{'Net payout':'$3.01'}])
    assert.equal(history([{...row,...change}])[0]?.netPayoutCents,undefined);
});
