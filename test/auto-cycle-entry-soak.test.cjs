'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {create}=require('../extension/auto-session.js'),Live=require('../extension/proposals.js'),P=require('../extension/public-records.js'),
  M=require('../extension/market.js'),Sizing=require('../extension/order-sizing.js');
const START=Date.parse('2026-11-14T23:30:00Z'),Q=900000,iso=t=>new Date(t).toISOString();
const orders=()=>({state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,filledEntryQuantity:0,pendingCloseQuantity:0,filledCloseQuantity:0});
function market(index){
  const times=['6:30','6:45','7:00','7:15','7:30','7:45','8:00','8:15','8:30','8:45','9:00','9:15'];
  const begin=times[index],end=times[index+1],title='BTC 15 min · '+begin+'–'+end+' PM EST';
  const target=(100+index)+'.00',url='https://robinhood.com/events/synthetic-auto-'+index;
  const terms=M.parseAbout("Will the price of Bitcoin be at or above the $"+target+" target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before "+end+" PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before "+begin+" PM EST on November 14, 2026, then the market resolves to Yes.",title,null);
  assert.equal(Date.parse(terms.window.start),START+index*Q);return {url,terms,title,target};
}
// Only the clock, observations, private state and native replies are synthetic.
// The first-cycle and successor decisions use the same projection and Auto order path as the extension.
function fixture(threshold,entries,rounds){
  const markets=Array.from({length:rounds+1},(_,i)=>market(i)),dispatches=[],pauses=[],prepares=[],ledger=new Map(),baseFunds=500;
  // At the 50% cap, asks of 16c and 11c leave 30c (EV 9) and 35c (EV 10) after fees.
  // A 26c ask leaves 20c (EV 7). One cent less value lowers either score.
  const ask=threshold===7?26:threshold===9?16:11,debit=ask+2;
  const deadline=iso(START+rounds*Q);
  let t=START,done=0,order={kind:'IDLE'},forecastChecks=0,lastContext=null;
  const cycle=()=>Math.floor((t-START)/Q),offset=()=>(t-START)%Q;
  const qualified=()=>entries&&offset()>=60000;
  const read=()=>{
    const i=cycle(),{url,terms,title,target}=markets[i],side=i%2?'NO':'YES',now=iso(t),health={sourceStatus:'fresh',lastReadAt:now,lastSourceUpdateAt:now};
    const asks=side==='YES'?[ask,102-ask]:[102-ask,ask],spot={price:'$101.00',observedAt:now,...health};
    const observation=P.sanitizeObservation({sourceUrl:url,title,terms,window:terms.window,observedAt:now,sourceHealth:health,
      acquisition:{generation:'fixture',cycleId:1,capturedAt:now,eventReadAt:now,spotReadAt:now,pairSkewMs:0,status:'paired'},
      pairs:['YES','NO'].map((side,n)=>({side,threshold:target,condition:'or above',bid:asks[n]-2,ask:asks[n]}))});
    const roundKey=observation.roundKey,fingerprint=P.contractFingerprint(observation);
    const breakEven=threshold===7&&offset()===0;
    const q=breakEven?ask+4:(qualified()?50:49);
    const forecast={kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',modelAction:'WAIT',probabilityYes:(side==='YES'?q:100-q)/100,strength:5,
      inputAsOf:now,expiresAt:iso(Math.min(t+30000,Date.parse(terms.window.end))),inputObservation:{...observation,spotContext:spot},
      roundKey,inputFingerprint:P.marketFingerprint(observation,spot)};
    const own=ledger.get(roundKey),position=own?{state:'held',side:own.side,quantity:1,availableCloseQuantity:1,averageEntryCents:ask}:{state:'none'};
    const binding={tabId:1,collectorCommandId:1,documentId:'synthetic-'+i,roundKey,sourceUrl:url,contractFingerprint:fingerprint};
    const privateContext={observedAt:now,binding,position,orders:orders()};
    const history=[...ledger.values()].filter(item=>item.roundKey!==roundKey);
    const book={schema:'app-owned-entry/v1',scope:'app-owned-entry',authority:'projection-only',state:'ready',reason:null,validatedAt:t,
      activeRun:{mode:'auto',closedAt:null,quantitySettingsFingerprint:Sizing.fingerprint(),maxContractsPerCycle:1,maxPriceCents:70},
      budget:{availableDeclaredCents:baseFunds-debit*ledger.size},currentRound:{roundKey,contractFingerprint:fingerprint,ownPosition:position,ownOrders:privateContext.orders,initialBuyBlockedReason:own?'current_entry_already_attempted':null},
      priorOwnedRounds:history};
    const model=Live.build({forecast,observation,spot,running:true,jevRunning:true,threshold:7,sessionDeadline:deadline,
      privateContext,collectorCommandId:1,tabId:1,executionBook:book,entry:{state:'none',hold:false}},t);
    const proposals=Object.values(model.sides).flat(),outage=i===1&&offset()===30000;
    if(!own&&i<rounds) {
      const p=model.sides[side][0],manual=Live.manualEntryDecision(p,t),auto=Live.entryDecision(p,threshold,t);
      const withinPriceCap=!breakEven;
      const expectedScore=breakEven?5:qualified()?threshold:threshold-1;
      assert.equal(p.entryTradingNetCents,q-ask-4);
      if(threshold===10)assert.equal(p.probability,qualified() ? .5 : .49);
      assert.equal(manual.baseEligible,withinPriceCap,manual.reasons.join(','));assert.equal(manual.eligible,withinPriceCap);
      assert.equal(manual.score,expectedScore);assert.equal(auto.eligible,qualified());assert.equal(manual.limitCents,withinPriceCap?ask:null);
      assert.equal(auto.baseEligible,manual.baseEligible);
      if(!withinPriceCap)assert.ok(auto.reasons.includes('ask_above_maximum'));
      else if(!qualified())assert.deepEqual(auto.reasons,['strength_below_entry_threshold']);
      assert.equal(manual.availableDeclaredCents,baseFunds-debit*ledger.size);forecastChecks++;
    }
    lastContext={sessionId:'original-countdown',sessionDeadline:deadline,sizingFingerprint:Sizing.fingerprint(),ready:!outage,reason:outage?'event_stale':null,
      dataRecoveryPending:outage,roundKey,roundEnd:terms.window.end,roundLimit:rounds,elapsedRounds:i+1,proposals,privateReply:{snapshot:privateContext,executionBook:book,order,status:{kind:'OFF'}}};
    return structuredClone(lastContext);
  };
  const engine=create({now:()=>t,read,executionPolicy:'buy_hold',onComplete:()=>done++,request:async(event,p,extra)=>{
    if(event==='PAUSE'){pauses.push(extra?.reason);return {order:{kind:'PAUSED'}};}
    assert.equal(p.action,'BUY');assert.equal(p.quantity,1);assert.equal(p.limits.recommendedCents,ask);
    if(event==='PREPARE'){
      prepares.push({side:p.side,round:p.roundKey});order={kind:'REVIEW_READY',review:{id:'review-'+cycle(),verified:true,binding:lastContext.privateReply.snapshot.binding,
        action:'BUY',side:p.side,quantity:1,limitCents:ask,feesCents:2,timeInForce:'Good till date',preparedAt:iso(t)}};
    }else {
      assert.equal(event,'COMMIT');assert.equal(extra.reviewId,order.review.id);
      assert.ok(!ledger.has(p.roundKey),'a duplicate native dispatch reached the mock broker');const row={roundKey:p.roundKey,brokerOrderId:'synthetic-'+cycle(),state:'FILLED',side:p.side};
      ledger.set(p.roundKey,row);dispatches.push({i:cycle(),side:p.side,limit:ask,t});order={kind:'FILLED',result:{id:row.brokerOrderId,side:p.side,action:'BUY',quantity:1,limitCents:ask,filledQuantity:1,status:'FILLED'}};
    }
    return {...lastContext.privateReply,order:structuredClone(order)};
  }});
  return {engine,dispatches,pauses,prepares,ledger,done:()=>done,forecastChecks:()=>forecastChecks,
    set(now){if(Math.floor((now-START)/Q)!==cycle())order={kind:'IDLE'};t=now;}};
}
for(const [threshold,entries,rounds] of [[9,true,3],[9,false,3],[10,false,3],[7,true,5],[7,false,5],[9,true,10],[10,true,10],[10,false,10]])
test(rounds+' complete Auto quarters at EV '+threshold+' '+(entries?'enter once per contract':'roll over with no entries'),async()=>{
  const f=fixture(threshold,entries,rounds),limits={maxSpendCents:rounds===10?500:300,maxContracts:Math.max(5,rounds),maxOrders:Math.max(5,rounds),maxContractsPerCycle:1,maxPriceCents:70,minRating:threshold,roundLimit:rounds,runningCostCentsPerOrder:0};
  assert.equal((await f.engine.arm(limits)).state,'armed');
  for(let i=0;i<rounds;i++){
    for(let offset=0;offset<Q;offset+=30000){
      f.set(START+i*Q+offset);
      const before=f.dispatches.length,[s,duplicate]=await Promise.all([f.engine.tick(),f.engine.tick()]);
      assert.deepEqual(s,duplicate);
      if(i===1&&offset===30000) {assert.equal(s.recoveryPending,true);assert.equal(s.reason,'source_recovery_wait');}
      else{assert.equal(s.state,'armed',JSON.stringify(s));assert.equal(s.progress.elapsedRounds,i+1);assert.equal(s.limits.roundLimit,rounds);}
      assert.equal(f.dispatches.length-before,Number(entries&&offset===60000));
      if(offset===0)assert.equal(f.dispatches.length,entries?i:0);
      if(entries&&offset===90000)assert.equal(s.reason,'holding_to_settlement');
      const repeat=await f.engine.tick();assert.equal(repeat.progress.submittedOrders,s.progress.submittedOrders);
    }
  }
  const expected=['YES','NO','YES','NO','YES','NO','YES','NO','YES','NO'];
  assert.deepEqual(f.dispatches.map(d=>[d.i,d.side]),entries?expected.slice(0,rounds).map((side,i)=>[i,side]):[]);
  assert.equal(f.prepares.length,f.dispatches.length);assert.ok(f.forecastChecks()>=9);
  const deadline=START+rounds*Q;
  f.set(deadline);const end=await f.engine.tick();await Promise.resolve();
  assert.equal(end.state,'completed',JSON.stringify(end));assert.equal(f.done(),1);
  f.set(deadline+1000);await f.engine.tick();assert.equal(f.done(),1);assert.equal(f.dispatches.length,entries?rounds:0);
});
