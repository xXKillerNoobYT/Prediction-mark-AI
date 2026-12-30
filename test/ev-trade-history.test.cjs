'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const Own=require('../extension/own-execution.js'),Core=require('../extension/own-orders.js');
const Public=require('../extension/public-records.js'),Market=require('../extension/market.js');
const start=Date.parse('2026-11-17T23:45:00Z'),quarter=900000,iso=t=>new Date(t).toISOString();
const eastern=opts=>new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',...opts});
const time=eastern({hour:'numeric',minute:'2-digit',hour12:true,timeZoneName:'short'});
const date=eastern({year:'numeric',month:'long',day:'numeric'});
const clock=t=>time.format(t).replace(/\s+/gu,' ');

function market(index){
  const t=start+index*quarter,end=t+quarter,window={start:iso(t),end:iso(end)};
  const sourceUrl='https://robinhood.com/events/synthetic-btc-'+index,threshold='12,345.67';
  const title='BTC 15 min · '+clock(t).replace(/ EST$/,'')+'–'+clock(end);
  const condition="If the simple average of the sixty seconds of CF Benchmarks' BRTI before "+clock(end)+' on '+date.format(end)
    +" is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before "+clock(t)+' on '+date.format(t)+', then the market resolves to Yes.';
  const terms=Market.parseAbout('Will the price of Bitcoin be at or above the $'+threshold+' target price? '+condition,title,window);
  assert.ok(terms);
  const roundKey=Market.roundKey(window,threshold,sourceUrl),contract={roundKey,sourceUrl,threshold,terms};
  return {result:{roundKey,sourceUrl,threshold,condition,window,winner:'YES',observedAt:iso(end+2000)},
    contractFingerprint:Public.contractFingerprint(contract)};
}

// Exercise real receipt and journal transitions, then reopen the journal in a read-only projection.
function history(count,states=[]){
  let ledger=Core.initialize({ledgerId:'sample',accountScope:'local',declaredCapCents:50000,at:start});
  const contexts=[],results=[];
  const runId='run',quantitySettingsFingerprint='fixed',accountScope='local';
  const apply=(operation,at,event)=>{ledger=operation(ledger,{expectedRevision:ledger.revision,at,...event});};
  apply(Core.beginRun,start,{runId,mode:'manual',maxSpendCents:50000,maxContractsPerCycle:2,maxPriceCents:90,quantitySettingsFingerprint});
  for(let i=0;i<count;i++){
    const {result,contractFingerprint}=market(i),at=start+i*quarter+1000,side=i%2?'NO':'YES';
    const status=states[i]||'FILLED',quantity=2;
    const shared={attemptId:'attempt'+i,accountScope,contractFingerprint,reviewFingerprint:'review-'+i};
    const binding={collectorCommandId:1,documentId:'doc',generation:1};
    apply(Core.reserveAttempt,at,{...shared,runId,reviewId:'review'+i,quantitySettingsFingerprint,tabId:1,documentId:'doc',collectorCommandId:1,
      quantity,limitCents:40,feesCents:4,reservedCents:84,side,action:'BUY',sourceUrl:result.sourceUrl,roundKey:result.roundKey});
    apply(Core.markDispatched,at,{attemptId:shared.attemptId});
    const attempt={...shared,quantity,createdAt:at,expiresAt:at+2000,binding,adapterId:'test',submitRequestId:'submit'+i};
    const timing={...shared,observedAt:at+1,receivedAt:at+1};
    let receipt=null;
    if(status==='NO_CLICK')apply(Core.applyNoClick,at+1,{...timing,kind:'affirmed-no-click',clicked:false,dispatched:false});
    else if(status==='UNKNOWN')apply(Core.markUnknown,at+1,shared);
    else{
      const filledQuantity=['SETTLED','FILLED'].includes(status)?2:['PARTIALLY_FILLED','CANCELED'].includes(status)?1:0;
      const remainingQuantity=['PARTIALLY_FILLED','PENDING'].includes(status)?quantity-filledQuantity:0;
      receipt={...timing,sourceUpdatedAt:at+1,brokerOrderId:'broker'+i,receiptSequence:1,status,filledQuantity,remainingQuantity,
        ownership:'native-submit-correlated',feeCents:2*filledQuantity,feeUnit:'cents'};
      apply(Core.applyOwnedReceipt,at+1,receipt);
    }
    contexts.push({attempt,receipt,marketWindow:result.window});
    results.push({...result,winner:side});
  }
  return {results,stored:{schema:'app-owned-execution-store/v1',ledger,contexts},now:start+count*quarter+60000};
}
function reopen(f,settlements=()=>f.results){
  return Own.create({storage:{read:async()=>f.stored,write:async()=>assert.fail('unexpected journal write')},
    core:Core,receipts:require('../extension/own-order-receipt.js'),now:()=>f.now,noKnownLegacyOwnUnresolved:()=>true,settlements});
}
const expected=(wins,losses,pending=0)=>{
  const settled=wins+losses,actualRate=settled?wins/settled:null;
  return {wins,losses,settled,pending,actualRate,evRate:settled?Math.min(actualRate,.5):null};
};

test('canonical midnight UTC rollover ties each outcome to the filled side of its own quarter',async()=>{
  const f=history(2);
  assert.equal(f.results[0].window.end,'2026-11-18T00:00:00.000Z');
  assert.equal(f.results[1].window.start,f.results[0].window.end);
  for(const {contractFingerprint} of f.stored.ledger.attempts){
    const contract=JSON.parse(contractFingerprint);
    assert.equal(contract.terms.provenance,'About');
    assert.equal(Public.contractFingerprint(contract),contractFingerprint);
  }
  const store=reopen(f);
  assert.deepEqual((await store.readBook()).appHistory,expected(2,0));
  f.results[1].winner='YES';
  assert.deepEqual((await store.readBook()).appHistory,expected(1,1));
});

test('latest 100 settled trades use entry order and preserve actual results separately from the EV cap',async()=>{
  const f=history(102),original=structuredClone(f.results),store=reopen(f);
  const before=structuredClone(f.stored);
  for(const wins of [60,50,42,0]){
    f.results=original.map((r,i)=>({...r,observedAt:i===0?iso(f.now):r.observedAt,
      winner:i<2+wins?r.winner:r.winner==='YES'?'NO':'YES'})).reverse();
    f.results.push({...f.results[0]});
    const projection=(await store.readBook()).appHistory;
    assert.deepEqual(projection,expected(wins,100-wins));
    assert.ok(Object.isFrozen(projection));
  }
  // One pending result pulls the next-most-recent settled entry back into the sample.
  f.results=f.results.filter(r=>r.roundKey!==original[101].roundKey);
  assert.deepEqual((await store.readBook()).appHistory,expected(1,99,1));
  assert.deepEqual(f.stored,before);
});

test('delayed results and repeated reads count once without touching commitments or receipts',async()=>{
  const f=history(3),rows=f.results,store=reopen(f);
  f.results=[];const before=await store.readBook();
  assert.deepEqual(before.appHistory,expected(0,0,3));
  f.results=[rows[1],rows[1],{...rows[0],winner:'NO'}];
  assert.deepEqual((await store.readBook()).appHistory,expected(1,1,1));
  f.results.push({...rows[2],observedAt:iso(f.now+1)});
  assert.deepEqual((await store.readBook()).appHistory,expected(1,1,1));
  f.now++;
  const after=await reopen(f).readBook();
  assert.deepEqual(after.appHistory,expected(2,1));
  assert.deepEqual(after.budget,before.budget);
  assert.deepEqual(after.readTargets,before.readTargets);
  assert.equal(after.revision,before.revision);
});

test('pending and unlinked attempts are separate, zero fills excluded and partial cancellation is one trade',async()=>{
  const f=history(9,['CANCELED','NO_CLICK','REJECTED','EXPIRED','SETTLED','PENDING','PARTIALLY_FILLED','FILLED','UNKNOWN']);
  assert.deepEqual((await reopen(f).readBook()).appHistory,expected(3,0,3));
  const id=f.stored.ledger.attempts[7].attemptId;
  f.stored.ledger=Core.markUnknown(f.stored.ledger,{expectedRevision:f.stored.ledger.revision,attemptId:id,at:f.now});
  const after=await reopen(f).readBook();
  assert.deepEqual(after.appHistory,expected(2,0,4));
  assert.equal(after.reason,'own_submission_unresolved');
});

test('conflicts, malformed proof and unavailable history never count as losses or change order readiness',async()=>{
  const f=history(1),[r]=f.results,store=reopen(f);
  assert.deepEqual((await store.readBook()).appHistory,expected(1,0));
  for(const rows of [[r,{...r,winner:'NO'}],[{...r,winner:'TBD'}],[{...r,roundKey:'other'}],[{...r,sourceUrl:r.sourceUrl+'-other'}],
    [{...r,threshold:'1.00'}],[{...r,condition:r.condition+' changed'}],[{...r,window:{...r.window,end:r.window.start}}],
    [{...r,observedAt:r.window.start}],[{...r,simulated:true}]]){
    f.results=rows;
    const book=await store.readBook();
    assert.equal(book.state,'ready');assert.deepEqual(book.appHistory,expected(0,0,1));
  }
  for(const lookup of [()=>null,()=>{throw Error('missing');}]){
    const book=await reopen(f,lookup).readBook();
    assert.equal(book.state,'ready');
    assert.deepEqual(book.appHistory,{status:'unavailable'});
  }
  f.results=[r];
  const corrupt=structuredClone(f.stored),attempt=corrupt.ledger.attempts[0],context=corrupt.contexts[0];
  attempt.contractFingerprint=context.attempt.contractFingerprint=context.receipt.contractFingerprint=attempt.contractFingerprint.replace('CF Benchmarks','other');
  f.stored=corrupt;
  assert.deepEqual((await store.readBook()).appHistory,expected(0,0,1));
});

test('verified settled History records actual cycle net once and never uses the budget limit as cost',async()=>{
  const f=history(2,['SETTLED','PENDING']);
  f.stored=structuredClone(f.stored);
  const a=f.stored.ledger.attempts[0],settledAt=start+quarter+1;
  const times={sourceUpdatedAt:settledAt,observedAt:settledAt,receivedAt:settledAt};
  Object.assign(a,times,{updatedAt:settledAt});
  Object.assign(f.stored.contexts[0].receipt,times);
  let costs,writes=0;
  const wake=()=>Own.create({storage:{read:async()=>structuredClone(f.stored),write:async()=>assert.fail('no journal mutation'),
    costs:()=>structuredClone(costs),writeCosts:async value=>{writes++;return costs=structuredClone(value);}},
    core:Core,receipts:require('../extension/own-order-receipt.js'),now:()=>f.now,noKnownLegacyOwnUnresolved:()=>true,settlements:()=>f.results});
  const row={brokerOrderId:a.brokerOrderId,sourceUrl:a.sourceUrl,side:a.side,status:'SETTLED',quantity:2,limitCents:40,
    filledQuantity:2,remainingQuantity:0,feeCents:4,feeUnit:'cents',sourceUpdatedAt:a.sourceUpdatedAt,
    priceCents:35,debitCents:74,netPayoutCents:198};
  const read=(rows,current=true)=>wake().reconcilePredictHistory({binding:{documentId:'history',collectorCommandId:0,generation:1},
    requestId:'test',requestStartedAt:f.now-1,observedAt:f.now,receivedAt:f.now,isCurrent:()=>current,rows});
  const before=await wake().readBook();
  assert.equal(before.realizedCycles.length,0);
  await read([row],false);await read([{...row,debitCents:80}]);await read([row,row]);
  assert.equal(writes,0);
  await read([row]);await read([row]);await read([]);
  assert.equal(writes,1);
  const realized=[{start:f.results[0].window.start,netCents:124}];
  const after=await wake().readBook();
  assert.deepEqual(after.realizedCycles,realized);
  assert.deepEqual(after.budget,before.budget);
  assert.deepEqual(after.appHistory,expected(1,0,1));
  const old=f.results;
  for(const results of [[],null]){
    f.results=results;
    const restored=await wake().readBook();
    assert.deepEqual(restored.realizedCycles,realized);
    assert.deepEqual(restored.appHistory,expected(1,0,1));
    assert.deepEqual(restored.budget,before.budget);
    assert.equal(writes,1);
  }
  f.results=old;
  const paid=structuredClone(costs);
  f.results[0].winner='NO';
  const disputed=await wake().readBook();
  assert.deepEqual(disputed.appHistory,expected(0,0,2));
  assert.deepEqual(disputed.realizedCycles,[]);
  costs=undefined;
  await read([{...row,netPayoutCents:0}]);
  const lost=await wake().readBook();
  assert.deepEqual(lost.appHistory,expected(0,1,1));
  assert.deepEqual(lost.realizedCycles,[{start:f.results[0].window.start,netCents:-74}]);
  f.results[0].winner='YES';
  assert.deepEqual((await wake().readBook()).appHistory,expected(0,0,2));
  costs=paid;
  await read([{...row,netPayoutCents:197}]);
  assert.deepEqual((await wake().readBook()).appHistory,expected(0,0,2));
  assert.deepEqual((await wake().readBook()).realizedCycles,[]);
  await read([row]);assert.deepEqual((await wake().readBook()).realizedCycles,[]);
});

for(const scheduled of [true,false])test('worker revalidates a settled payout via '+(scheduled?'scheduled':'manual')+' History without a second ledger change',async()=>{
  const f=history(2,['SETTLED','PENDING']);f.stored=structuredClone(f.stored);
  const a=f.stored.ledger.attempts[0],at=start+quarter+1;
  const times={sourceUpdatedAt:at,observedAt:at,receivedAt:at};
  Object.assign(a,times,{updatedAt:at});Object.assign(f.stored.contexts[0].receipt,times);
  const row={brokerOrderId:a.brokerOrderId,sourceUrl:a.sourceUrl,side:a.side,status:'SETTLED',quantity:2,limitCents:40,
    filledQuantity:2,remainingQuantity:0,feeCents:4,feeUnit:'cents',sourceUpdatedAt:at,
    priceCents:35,debitCents:74,netPayoutCents:198};
  let costs,writes=0,documentId='initial',replies=[row];
  const ownExecution=Own.create({storage:{read:async()=>structuredClone(f.stored),write:async()=>assert.fail('unexpected journal mutation'),
    costs:()=>structuredClone(costs),writeCosts:async value=>{writes++;return costs=structuredClone(value);}},
    core:Core,receipts:require('../extension/own-order-receipt.js'),now:()=>f.now,noKnownLegacyOwnUnresolved:()=>true,settlements:()=>f.results});
  const source=require('node:fs').readFileSync(require.resolve('../extension/background.js'),'utf8');
  const begin=source.indexOf('async function readPredictHistory()'),end=source.indexOf('chrome.runtime.onMessage.addListener',begin);
  const memory={enabled:true,eventTabId:1,collectorCommandId:1,offeredHistory:1,dedicatedHistoryId:5},requests=new Map(),calls=[];
  const tab={id:5,windowId:7,incognito:false,url:'https://robinhood.com/account/history?type=eventContracts',active:false,status:'complete'};
  const store={get:async()=>structuredClone(memory),set:async v=>Object.assign(memory,structuredClone(v))};
  const chrome={storage:{local:store,session:store},tabs:{query:async()=>[tab],get:async id=>id===1?{id,windowId:7,incognito:false}:tab,
    reload:async()=>{documentId+='x';},sendMessage:async(id,message)=>{
      assert.equal(message.type,'predictHistoryRead');
      const {orderIds,requestId}=message;calls.push([...orderIds]);
      requests.get(requestId).resolve({documentId,receivedAt:f.now,result:{requestId,observedAt:f.now,
        refreshSafe:true,rows:replies.filter(r=>orderIds.includes(r.brokerOrderId))}});
    }}};
  const wake=()=>require('node:vm').runInNewContext(source.slice(begin,end)+'\ncheckPredictHistory',{
    observerStartEpoch:0,collectorBindingVersion:1,observerBoot:null,crypto:require('node:crypto').webcrypto,
    Date:class extends Date{static now(){return f.now;}},chrome,privateRequests:new Set(),autoSession:null,
    tabNavigationVersions:new Map(),predictHistoryRequests:requests,PredictHistory:require('../extension/predict-history.js'),
    messageDeadline:p=>p,ownExecution});
  for(const [rows,count] of [[[row],1],[[row],1],[[],1],[[{...row,netPayoutCents:197}],2],[[row],2]]){
    replies=rows;f.now+=quarter;
    if(scheduled)assert.equal((await wake()(true)).status,'history_refresh_pending');
    assert.equal((await wake()(scheduled)).status,'history_checked');
    assert.deepEqual(calls.slice(-2),[['broker1'],['broker0']]);
    const view=await ownExecution.readBook();
    assert.equal(writes,count);
    assert.deepEqual(view.appHistory,count===1?expected(1,0,1):expected(0,0,2));
    assert.deepEqual(view.realizedCycles,count===1?[{start:f.results[0].window.start,netCents:124}]:[]);
  }
});
