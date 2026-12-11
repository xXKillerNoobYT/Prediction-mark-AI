'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {create}=require('../extension/auto-session.js'),Live=require('../extension/proposals.js'),P=require('../extension/public-records.js'),
  M=require('../extension/market.js'),Sizing=require('../extension/order-sizing.js');
const START=Date.parse('2026-11-14T23:30:00Z'),Q=900000,DEADLINE=START+3*Q,iso=t=>new Date(t).toISOString();
const orders=()=>({state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,filledEntryQuantity:0,pendingCloseQuantity:0,filledCloseQuantity:0});
function market(index){
  const times=['6:30','6:45','7:00','7:15','7:30'],begin=times[index],end=times[index+1],title='BTC 15 min · '+begin+'–'+end+' PM EST';
  const target=(100+index)+'.00',url='https://robinhood.com/events/synthetic-auto-'+index;
  const terms=M.parseAbout("Will the price of Bitcoin be at or above the $"+target+" target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before "+end+" PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before "+begin+" PM EST on November 14, 2026, then the market resolves to Yes.",title,null);
  assert.equal(Date.parse(terms.window.start),START+index*Q);return {url,terms,title,target};
}
// Only the clock, observations, private state and native replies are synthetic.
// The first-cycle and successor decisions use the same projection and Auto order path as the extension.
function fixture(threshold,entries=true){
  const markets=[0,1,2,3].map(market),dispatches=[],pauses=[],prepares=[],ledger=new Map(),baseFunds=500;
  let t=START,done=0,order={kind:'IDLE'},forecastChecks=0,lastContext=null;
  const cycle=()=>Math.floor((t-START)/Q),offset=()=>(t-START)%Q;
  const qualified=()=>entries&&offset()>=60000;
  const read=()=>{
    const i=cycle(),{url,terms,title,target}=markets[i],side=i%2?'NO':'YES',now=iso(t),health={sourceStatus:'fresh',lastReadAt:now,lastSourceUpdateAt:now};
    const asks=side==='YES'?[40,80]:[80,40],spot={price:'$101.00',observedAt:now,...health};
    const observation=P.sanitizeObservation({sourceUrl:url,title,terms,window:terms.window,observedAt:now,sourceHealth:health,
      acquisition:{generation:'fixture',cycleId:1,capturedAt:now,eventReadAt:now,spotReadAt:now,pairSkewMs:0,status:'paired'},
      pairs:['YES','NO'].map((side,n)=>({side,threshold:target,condition:'or above',bid:asks[n]-8,ask:asks[n]}))});
    const roundKey=observation.roundKey,fingerprint=P.contractFingerprint(observation),q=qualified()?(threshold===9?53:56):(threshold===9?50:53);
    const forecast={kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',modelAction:'WAIT',probabilityYes:(side==='YES'?q:100-q)/100,strength:5,
      inputAsOf:now,expiresAt:iso(Math.min(t+30000,Date.parse(terms.window.end))),inputObservation:{...observation,spotContext:spot},
      roundKey,inputFingerprint:P.marketFingerprint(observation,spot)};
    const own=ledger.get(roundKey),position=own?{state:'held',side:own.side,quantity:1,availableCloseQuantity:1,averageEntryCents:40}:{state:'none'};
    const binding={tabId:1,collectorCommandId:1,documentId:'synthetic-'+i,roundKey,sourceUrl:url,contractFingerprint:fingerprint};
    const privateContext={observedAt:now,binding,position,orders:orders()};
    const history=[...ledger.values()].filter(item=>item.roundKey!==roundKey);
    const book={schema:'app-owned-entry/v1',scope:'app-owned-entry',authority:'projection-only',state:'ready',reason:null,validatedAt:t,
      activeRun:{mode:'auto',closedAt:null,quantitySettingsFingerprint:Sizing.fingerprint(),maxContractsPerCycle:1,maxPriceCents:70},
      budget:{availableDeclaredCents:baseFunds-42*ledger.size},currentRound:{roundKey,contractFingerprint:fingerprint,ownPosition:position,ownOrders:privateContext.orders,initialBuyBlockedReason:own?'current_entry_already_attempted':null},
      priorOwnedRounds:history};
    const model=Live.build({forecast,observation,spot,running:true,jevRunning:true,threshold:7,sessionDeadline:iso(DEADLINE),
      privateContext,collectorCommandId:1,tabId:1,executionBook:book,entry:{state:'none',hold:false}},t);
    const proposals=Object.values(model.sides).flat(),outage=i===1&&offset()===30000;
    if(!own&&i<3) {
      const p=model.sides[side][0],manual=Live.entryDecision(p,7,t),auto=Live.entryDecision(p,threshold,t);
      assert.equal(manual.baseEligible,true,JSON.stringify(manual));assert.equal(manual.eligible,true);
      assert.equal(manual.score,qualified()?threshold:threshold-1);assert.equal(auto.eligible,qualified());assert.equal(manual.limitCents,40);
      assert.equal(manual.availableDeclaredCents,baseFunds-42*ledger.size);forecastChecks++;
    }
    lastContext={sessionId:'three-windows',sessionDeadline:iso(DEADLINE),sizingFingerprint:Sizing.fingerprint(),ready:!outage,reason:outage?'event_stale':null,
      dataRecoveryPending:outage,roundKey,roundEnd:terms.window.end,roundLimit:3,elapsedRounds:i+1,proposals,privateReply:{snapshot:privateContext,executionBook:book,order,status:{kind:'OFF'}}};
    return structuredClone(lastContext);
  };
  const engine=create({now:()=>t,read,onComplete:()=>done++,request:async(event,p,extra)=>{
    if(event==='PAUSE'){pauses.push(extra?.reason);return {order:{kind:'PAUSED'}};}
    assert.equal(p.action,'BUY');assert.equal(p.quantity,1);assert.equal(p.limits.recommendedCents,40);
    if(event==='PREPARE'){
      prepares.push({side:p.side,round:p.roundKey});order={kind:'REVIEW_READY',review:{id:'review-'+cycle(),verified:true,binding:lastContext.privateReply.snapshot.binding,
        action:'BUY',side:p.side,quantity:1,limitCents:40,feesCents:2,timeInForce:'Good till date',preparedAt:iso(t)}};
    }else {
      assert.equal(event,'COMMIT');assert.equal(extra.reviewId,order.review.id);
      assert.ok(!ledger.has(p.roundKey),'a duplicate native dispatch reached the mock broker');const row={roundKey:p.roundKey,brokerOrderId:'synthetic-'+cycle(),state:'FILLED',side:p.side};
      ledger.set(p.roundKey,row);dispatches.push({i:cycle(),side:p.side,limit:40,t});order={kind:'FILLED',result:{id:row.brokerOrderId,side:p.side,action:'BUY',quantity:1,limitCents:40,filledQuantity:1,status:'FILLED'}};
    }
    return {...lastContext.privateReply,order:structuredClone(order)};
  }});
  return {engine,dispatches,pauses,prepares,ledger,done:()=>done,forecastChecks:()=>forecastChecks,
    set(now){if(Math.floor((now-START)/Q)!==cycle())order={kind:'IDLE'};t=now;}};
}
for(const [threshold,entries] of [[9,true],[10,true],[10,false]])test('three complete Auto quarters at EV '+threshold+' '+(entries?'enter once per contract':'roll over with no entries'),async()=>{
  const f=fixture(threshold,entries),limits={maxSpendCents:300,maxContracts:5,maxOrders:5,maxContractsPerCycle:1,maxPriceCents:70,minRating:threshold,roundLimit:3,runningCostCentsPerOrder:0};
  assert.equal((await f.engine.arm(limits)).state,'armed');
  for(let i=0;i<3;i++){
    for(let offset=0;offset<Q;offset+=30000){
      f.set(START+i*Q+offset);
      const before=f.dispatches.length,[s,duplicate]=await Promise.all([f.engine.tick(),f.engine.tick()]);
      assert.deepEqual(s,duplicate);
      if(i===1&&offset===30000) {assert.equal(s.recoveryPending,true);assert.equal(s.reason,'source_recovery_wait');}
      else{assert.equal(s.state,'armed',JSON.stringify(s));assert.equal(s.progress.elapsedRounds,i+1);assert.equal(s.limits.roundLimit,3);}
      assert.equal(f.dispatches.length-before,Number(entries&&offset===60000));
      if(offset===0)assert.equal(f.dispatches.length,entries?i:0);
      if(entries&&offset===90000)assert.equal(s.reason,'holding_to_settlement');
      const repeat=await f.engine.tick();assert.equal(repeat.progress.submittedOrders,s.progress.submittedOrders);
    }
  }
  assert.deepEqual(f.dispatches.map(d=>[d.i,d.side]),entries?[[0,'YES'],[1,'NO'],[2,'YES']]:[]);
  assert.equal(f.prepares.length,f.dispatches.length);assert.ok(f.forecastChecks()>=9);
  f.set(DEADLINE);const end=await f.engine.tick();await Promise.resolve();
  assert.equal(end.state,'completed',JSON.stringify(end));assert.equal(f.done(),1);
  f.set(DEADLINE+1000);await f.engine.tick();assert.equal(f.done(),1);assert.equal(f.dispatches.length,entries?3:0);
});
