'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const A=require('../extension/auto-policy.js'),Live=require('../extension/proposals.js');
const S=require('../extension/order-sizing.js'),Controller=require('../extension/order-controller.js');
const M=require('../extension/market.js'),P=require('../extension/public-records.js');
const T=Date.parse('2026-11-14T23:34:00Z'),at=new Date(T).toISOString();
function history(wins,settled=100,pending=0){
  const actualRate=settled?wins/settled:null;
  return {wins,losses:settled-wins,settled,pending,actualRate,evRate:settled?Math.min(.5,actualRate):null};
}
function fixture(evHistory,side='YES',orderSizing=S.normalize()){
  const title='BTC 15 min · 6:30–6:45 PM EST';
  const terms=M.parseAbout("Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.",title,null);
  const sourceHealth={sourceStatus:'fresh',lastReadAt:at,lastSourceUpdateAt:at};
  const spot={price:'$101.00',observedAt:at,...sourceHealth};
  const observation=P.sanitizeObservation({sourceUrl:'https://robinhood.com/events/history-test',title,terms,window:terms.window,observedAt:at,sourceHealth,
    acquisition:{generation:'fixture',cycleId:1,capturedAt:at,eventReadAt:at,spotReadAt:at,pairSkewMs:0,status:'paired'},
    pairs:['YES','NO'].map(s=>({side:s,threshold:'100.00',condition:'or above',bid:s===side?29:70,ask:s===side?30:71}))});
  const {roundKey,sourceUrl}=observation,contractFingerprint=P.contractFingerprint(observation);
  const forecast={kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',modelAction:side,probabilityYes:side==='YES'?.8:.2,strength:10,
    inputObservation:{...observation,spotContext:spot},inputAsOf:at,expiresAt:new Date(T+5000).toISOString(),roundKey,inputFingerprint:P.marketFingerprint(observation,spot)};
  const orders={state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,filledEntryQuantity:0,pendingCloseQuantity:0,filledCloseQuantity:0};
  const binding={roundKey,sourceUrl,contractFingerprint,tabId:1,documentId:'fixture',collectorCommandId:1,side,mode:'BUY'};
  const privateContext={observedAt:at,binding,position:{state:'none'},orders,orderSizing,contractFingerprint,liveUsable:true,
    quotes:{[side]:{ask:30,askStatus:'fresh'}}};
  const executionBook={evHistory,schema:'app-owned-entry/v1',scope:'app-owned-entry',authority:'projection-only',
    state:'ready',reason:null,revision:1,ledgerId:'fixture',validatedAt:T,budget:{availableDeclaredCents:300},
    activeRun:{closedAt:null,maxPriceCents:70,maxContractsPerCycle:3,quantitySettingsFingerprint:S.fingerprint(orderSizing)},
    currentRound:{roundKey,contractFingerprint,ownOrders:{...orders},ownPosition:{state:'none'},initialBuyBlockedReason:null}};
  return {forecast,observation,spot,orderSizing,privateContext,executionBook,entry:{state:'none',hold:false},
    running:true,jevRunning:true,threshold:7,collectorCommandId:1,tabId:1};
}
const proposal=f=>Live.build(f,T).sides[f.privateContext.binding.side][0];

for(const side of ['YES','NO']){
  test(side+' entry uses the lesser of forecast, verified win rate and 50% without boosting the opposite side',()=>{
    const other=side==='YES'?'NO':'YES';
    for(const [wins,probability,maximum,net,score] of [[60,.5,43,16,10],[50,.5,43,16,10],[42,.42,35,8,8],[34,.34,27,0,5],[0,0,null,-34,1]]){
      const f=fixture(history(wins),side),raw=structuredClone(f.forecast);
      const model=Live.build(f,T),p=model.sides[side][0],advisory=Live.ratings(f,T).sides[side][0];
      assert.equal(p.probability,probability);
      assert.equal(model.sides[other][0].probability,Math.min(probability,.2));
      assert.equal(p.scenarioEdgeCents,net+2);
      assert.equal(p.entryTradingNetCents,net);
      assert.equal(p.strength,score);
      assert.equal(p.limits?.maximumCents??null,maximum);
      assert.equal(p.limits?.recommendedCents??null,net>0?30:null);
      assert.equal(p.eligible,net>0);
      assert.equal(advisory.strength,score);
      assert.deepEqual(advisory.limits,p.limits);
      assert.deepEqual(f.forecast,raw);
      assert.equal(Live.entryDecision(p,7,T).eligible,score>=7);
      assert.equal(Live.entryDecision(p,9,T).eligible,score>=9);
      assert.equal(A.select([p],{minRating:9},T),score>=9?p:null);
    }
  });
  test(side+' uses the same fixed 100 ceiling for advisory, Manual, Auto and review',()=>{
    const f=fixture(history(0,1,3),side),p=proposal(f);
    const advisory=Live.ratings(f,T).sides[side][0];
    assert.equal(p.probability,.49);
    assert.equal(p.entryTradingNetCents,15);
    assert.equal(p.limits.maximumCents,42);
    assert.equal(p.strength,10);
    assert.equal(advisory.advisoryPrices.maximumCents,42);
    assert.equal(advisory.eligible,false);
    assert.equal(Live.entryDecision(p,10,T).eligible,true);
    assert.equal(A.select([p],{minRating:10},T),p);
    assert.equal(A.matchesEntryHistory(p,f.executionBook),true);
    assert.equal(A.matchesEntryHistory({...p,probability:.5},f.executionBook),false);
    f.executionBook.evHistory=history(0,2);
    assert.equal(proposal(f).probability,.49);
    assert.equal(A.matchesEntryHistory(p,f.executionBook),false);
    f.executionBook.evHistory=history(0,30);
    assert.equal(proposal(f).strength,6);
    assert.equal(Live.entryDecision(proposal(f),7,T).eligible,false);
  });
  test(side+' preparation and approval bind the settled sample without counting a new reservation',async()=>{
    for(const change of ['pending','rate','count','missing']){
      const f=fixture(history(6,10),side),book=f.executionBook,p=proposal(f);
      const review={verified:true,binding:f.privateContext.binding,action:'BUY',side,quantity:1,limitCents:30,feesCents:2,timeInForce:'Good till date'};
      let clicks=0;
      const c=Controller.create({adapter:{readAccount:()=>f.privateContext,prepare:async()=>review,readReview:()=>review,
        submitOwned:async()=>{clicks++;return {clicked:true};}},now:()=>T,readExecutionBook:()=>book});
      const prepared=await c.prepare(p,1);
      assert.equal(prepared.kind,'REVIEW_READY',prepared.reason);
      book.evHistory={pending:history(6,10,1),rate:history(3,10),count:history(60),missing:undefined}[change];
      assert.equal(proposal(f).id===p.id,change==='pending');
      assert.equal(A.matchesEntryHistory(p,book),change==='pending');
      Object.assign(book,{revision:2,state:'blocked',reason:'own_submission_unresolved'});
      book.currentRound.ownOrders.submissionPendingQuantity=1;
      const permit={scope:'app-owned-entry',ledgerId:book.ledgerId,revision:2,attemptId:'attempt',submitRequestId:'submit',
        binding:{...review.binding,generation:8},issuedAt:T,expiresAt:T+100,reviewId:prepared.review.id,reviewFingerprint:prepared.review.fingerprint,
        action:'BUY',side,quantity:1,limitCents:30,feesCents:2};
      const result=await c.submit(permit.reviewId,1,permit,8);
      await c.submit(permit.reviewId,1,permit,8);
      assert.equal(clicks,change==='pending'?1:0);
      if(change!=='pending'){
        assert.equal(result.reason,'review_changed');
        assert.equal(result.preClickRefusal?.attemptId,permit.attemptId);
      }
    }
  });
}
test('absent and pending-only account samples use the 50% ceiling, distinct from zero wins',()=>{
  const baseline=proposal(fixture()),empty=proposal(fixture(history(0,0,5)));
  assert.deepEqual(empty,baseline);
  assert.equal(empty.probability,.5);
  assert.equal(A.matchesEntryHistory({...empty,probability:.8},{scope:'app-owned-entry'}),false);
  assert.equal(A.matchesEntryHistory(empty,{scope:'app-owned-entry'}),true);
  assert.equal(A.matchesEntryHistory({...empty,probability:.8},{evHistory:history(0,0)}),false);
  assert.equal(A.matchesEntryHistory(empty,{evHistory:history(0,1)}),false);
  assert.equal(proposal(fixture(history(0,1))).probability,.49);
  assert.equal(proposal(fixture(history(0,100))).eligible,false);
});
test('inconsistent counts or rates cannot authorize an entry or supply a score',()=>{
  for(const invalid of [{status:'unavailable'},history(55,101),history(1.5,5),history(-1),history(1,5,-1),{...history(75),actualRate:.5},
    {...history(75),evRate:.75},{...history(2),settled:12},{...history(0,0),evRate:0}]){
    assert.equal(A.validateEvHistory(invalid),null);
    assert.equal(A.matchesEntryHistory(proposal(fixture()),{evHistory:invalid}),false);
    const p=proposal(fixture(invalid));
    assert.equal(p.eligible,false);
    assert.ok(p.reasons.includes('entry_history_unverified'));
    assert.equal(p.strength,null);
    assert.equal(p.entryTradingNetCents,null);
  }
});
test('history only narrows entry economics and leaves hold and close decisions unchanged',()=>{
  const f=fixture(history(80));
  f.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1,averageEntryCents:20};
  const [entry,...exit]=A.buildScenarios(f,T).sides.YES;
  const [base,...prior]=A.buildScenarios({...f,executionBook:null},T).sides.YES;
  assert.deepEqual(exit,prior);
  assert.equal(entry.action,'BUY_MORE');
  assert.equal(entry.probability,.5);
  assert.equal(base.probability,.8);
});
test('native fee checks use capped entry value, and new settlements invalidate cached preparation',async()=>{
  const f=fixture(history(7,10)),p=proposal(f);
  f.privateContext.ticket={verified:true,quantity:1,limitCents:30,feesCents:18};
  assert.equal(proposal(f).reviewedTradingNetCents,0);
  assert.equal(proposal(f).eligible,false);
  const c=Controller.create({adapter:{readAccount:()=>f.privateContext,
    prepare:async()=>({...f.privateContext.ticket,action:'BUY',side:'YES',binding:f.privateContext.binding,timeInForce:'Good till date'})},
    now:()=>T,readExecutionBook:()=>f.executionBook});
  assert.equal((await c.prepare(p,1)).reason,'reviewed_edge_not_positive');
  f.executionBook.evHistory=history(8,10);
  assert.equal((await c.prepare(p,1)).reason,'entry_history_changed');
});
test('auto sizing and declared budget remain independent of the capped per-contract EV',()=>{
  const sizing={...S.normalize(),mode:'auto',autoBudgetCents:70,autoMaxContracts:3};
  const f=fixture(history(42),'NO',sizing),p=proposal(f);
  assert.equal(p.quantity,2);
  assert.equal(p.entryTradingNetCents,16);
  assert.equal(p.strength,8);
  assert.equal(p.eligible,true);
  f.executionBook.budget.availableDeclaredCents=63;
  assert.ok(proposal(f).reasons.includes('declared_cap_exceeded'));
  for(const threshold of [7,9]){
    const gate=Live.entryDecision(proposal(f),threshold,T);
    assert.equal(gate.requiredCents,64);assert.equal(gate.shortfallCents,1);
    assert.equal(gate.baseEligible,false);assert.equal(gate.eligible,false);
    assert.ok(gate.reasons.includes('declared_cap_exceeded'));
  }
  f.executionBook.budget.availableDeclaredCents=64;
  for(const threshold of [7,9]){
    const gate=Live.entryDecision(proposal(f),threshold,T);
    assert.equal(gate.shortfallCents,0);assert.equal(gate.baseEligible,true);assert.equal(gate.eligible,threshold===7);
    assert.equal(Live.entryDecision(proposal(f),threshold,T+900000).eligible,false);
  }
  const zero=proposal(fixture(history(90),'NO',{...sizing,autoBudgetCents:29}));
  assert.equal(zero.eligible,false);
  assert.equal(zero.strength,null);
  assert.ok(zero.reasons.includes('quantity_outside_budget'));
});
