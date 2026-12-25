'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const M=require('../extension/market.js'),P=require('../extension/public-records.js'),E=require('../extension/estimate.js');
const A=require('../extension/auto-policy.js'),Live=require('../extension/proposals.js');
const {createPublicBookReader}=require('../companion/public-book.cjs');
const {assess}=require('../companion/safety-supervisor.cjs');
const T=Date.parse('2026-11-14T23:34:00Z'),iso=x=>new Date(x).toISOString();
const EVENT='11111111-1111-4111-8111-111111111111',ID='22222222-2222-4222-8222-222222222222',SLUG='btc-partial-'+EVENT;
const URL='https://robinhood.com/events/'+SLUG,TITLE='BTC 15 min · 6:30–6:45 PM EST',SYMBOL='KXBTC15M-26NOV141845-45';
const ABOUT="Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.";
function fixture(){
 const terms=M.parseAbout(ABOUT,TITLE,null),health={sourceStatus:'fresh',lastReadAt:iso(T),lastSourceUpdateAt:iso(T)};
 const spot={price:'$101.00',observedAt:iso(T),...health};
 const observation=P.sanitizeObservation({sourceUrl:URL,title:TITLE,terms,window:terms.window,observedAt:iso(T),sourceHealth:health,
 acquisition:{generation:'partial',cycleId:1,capturedAt:iso(T),eventReadAt:iso(T),spotReadAt:iso(T),status:'paired'},
 pairs:['YES','NO'].map(side=>({side,threshold:'100.00',condition:'or above',bid:59,ask:60}))});
 const forecast={kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',modelAction:'YES',probabilityYes:.84,strength:8,
 inputObservation:observation,inputAsOf:iso(T),expiresAt:iso(T+5000),roundKey:observation.roundKey,inputFingerprint:P.marketFingerprint(observation,spot)};
 return {observation,spot,forecast,running:true,jevRunning:true,position:{state:'none'},threshold:7};
}

for(const side of ['YES','NO'])test(side+' fresh close bid survives a stale opposite quote throughout public safety and proposals',()=>{
 const f=fixture(),other=side==='YES'?'NO':'YES';f.forecast.probabilityYes=side==='YES'?.2:.8;
 const selected=f.observation.pairs.find(q=>q.side===side),opposite=f.observation.pairs.find(q=>q.side===other);
 selected.bid=99;selected.ask=null;opposite.observedAt=iso(T-6000);
 f.position={state:'held',side,quantity:1,availableCloseQuantity:1,averageEntryCents:20};
 const before=structuredClone(f.observation),snapshot=P.snapshot(f.observation,f.spot,false,'recording',T);
 assert.equal(snapshot.liveUsable,true);assert.equal(P.quoteStatuses(f.observation,T,5000)[other].status,'stale');
 assert.equal(assess({snapshot,connection:{connected:true,generation:'partial'}},T).ready,true);
 const close=A.buildScenarios(f,T).sides[side].find(p=>p.action==='CLOSE');
 assert.equal(close.eligible,true);assert.equal(close.limits.recommendedCents,99);assert.equal(A.publicEligible(close,{minRating:7},T),true);
 assert.deepEqual(f.observation,before);assert.equal(snapshot.quoteStatus[other].observedAt,iso(T-6000));
 for(const change of [()=>selected.observedAt=iso(T-5000),()=>{selected.observedAt=iso(T);selected.bid=null;}]){
  change();const blocked=A.buildScenarios(f,T).sides[side].find(p=>p.action==='CLOSE');
  assert.equal(blocked.eligible,false);assert.equal(blocked.publicInputsReady,false);
 }
});

for(const side of ['YES','NO'])for(const held of [false,true])test(side+' fresh entry ask permits '+(held?'buy more':'buy')+' with a stale opposite quote',()=>{
 const f=fixture(),other=side==='YES'?'NO':'YES';f.forecast.modelAction=side;f.forecast.probabilityYes=side==='YES'?.84:.16;
 f.observation.pairs.find(q=>q.side===other).observedAt=iso(T-6000);
 if(held)f.position={state:'held',side,quantity:1,availableCloseQuantity:1,averageEntryCents:20};
 const action=held?'BUY_MORE':'BUY',before=structuredClone(f.observation);
 const buy=A.buildScenarios(f,T).sides[side].find(p=>p.action===action);
 assert.equal(buy.strength,7);assert.equal(buy.entryTradingNetCents,20);assert.equal(buy.eligible,true);assert.equal(buy.publicInputsReady,true);assert.equal(A.publicEligible(buy,{minRating:7},T),true);
 assert.deepEqual(f.observation,before);
 for(const change of [f=>f.observation.pairs.find(q=>q.side===side).observedAt=iso(T-5000),
  f=>f.observation.pairs.find(q=>q.side===side).observedAt=iso(T+1),
  f=>f.observation.pairs.find(q=>q.side===side).ask=null,
  f=>f.observation.pairs.find(q=>q.side===side).threshold='101.00',
  f=>f.observation.conflicts=['Conflicting quotes for one side']]){
  const g={...f,observation:structuredClone(before)};change(g);
  const blocked=A.buildScenarios(g,T).sides[side].find(p=>p.action===action);
  assert.equal(blocked.eligible,false);assert.equal(blocked.publicInputsReady,false);assert.equal(A.publicEligible(blocked,{minRating:7},T),false);
 }
});
for(const side of ['YES','NO'])test(side+' bid-only quote survives sanitizing and permits a close without fabricating an ask',()=>{
 const f=fixture(),pair=f.observation.pairs.find(q=>q.side===side);pair.ask=null;pair.bid=99.9;
 f.observation=P.sanitizeObservation(f.observation);f.position={state:'held',side,quantity:1,availableCloseQuantity:1,averageEntryCents:20};
 assert.equal(f.observation.pairs.find(q=>q.side===side).ask,null);
 const q=P.quoteStatuses(f.observation,T,5000)[side];assert.equal(q.bidStatus,'fresh');assert.equal(q.askStatus,'unavailable');
 assert.equal(P.snapshot(f.observation,f.spot,false,'recording',T).liveUsable,true);
 const close=A.buildScenarios(f,T).sides[side].find(p=>p.action==='CLOSE');
 assert.equal(close.eligible,true);assert.equal(close.limits.recommendedCents,99);assert.equal(close.askCents,null);
 assert.equal(close.estimatedProceedsCents,99);assert.equal(close.quantity,1);
 pair.bid=null;f.observation.pairs.find(q=>q.side===side).bid=null;
 assert.equal(A.buildScenarios(f,T).sides[side].find(p=>p.action==='CLOSE').eligible,false);
});
test('ask-only entry retains finite limits and requires its actual ask and normal entry gates',()=>{
 const f=fixture();f.observation.pairs[0].bid=null;f.observation=P.sanitizeObservation(f.observation);
 let p=A.buildScenarios(f,T).sides.YES[0];assert.equal(p.eligible,true);assert.equal(p.bidCents,null);assert.ok(Number.isInteger(p.limits.recommendedCents));
 assert.ok(p.entryTradingNetCents>0);f.forecast.modelAction='WAIT';assert.equal(A.buildScenarios(f,T).sides.YES[0].eligible,true);
 for(const action of [undefined,'INVALID']){f.forecast.modelAction=action;const blocked=A.buildScenarios(f,T).sides.YES[0];
  assert.equal(blocked.eligible,false);assert.ok(blocked.reasons.includes('model_action_unverified'));}
 f.forecast.modelAction='YES';f.observation.pairs[0].ask=null;p=A.buildScenarios(f,T).sides.YES[0];
 assert.equal(p.eligible,false);assert.equal(p.entryTradingNetCents,null);assert.equal(p.limits,null);
});
test('new missing fields withdraw prior values rather than resurrecting them',()=>{
 const f=fixture(),before=f.observation,next=structuredClone(before);next.pairs[0].ask=null;next.pairs[1].bid=null;
 next.observedAt=iso(T+1);next.pairs.forEach(q=>q.observedAt=iso(T+1));
 const merged=P.mergeObservations(before,next);assert.equal(merged.pairs[0].ask,null);assert.equal(merged.pairs[1].bid,null);
 const scenarios=E.quoteScenarios(merged,T+1);assert.equal(scenarios.YES.ask,null);assert.equal(scenarios.NO.bid,null);
 assert.equal(scenarios.YES.implied,false);assert.equal(scenarios.NO.implied,false);
});
test('reader preserves fresh partial book fields and original proof times',async()=>{
 const meta={event:{id:EVENT,name:TITLE,urlSlugs:[SLUG],longDescription:ABOUT,eventContracts:{'0':{id:ID,eventId:EVENT,symbol:SYMBOL,displayShortName:'$100.00 or above',floorStrikeValue:'100.00',openDate:'2026-11-14T23:30:00Z'}}}};
 const raw={status:'SUCCESS',data:[{status:'SUCCESS',data:{instrument_id:ID,symbol:SYMBOL,state:'active',yes_bid_price:'0.999',yes_ask_price:null,no_bid_price:null,no_ask_price:'0.001',updated_at:iso(T-100)}}]};
 let at=T;const reader=createPublicBookReader({now:()=>at,fetchImpl:async url=>new Response(JSON.stringify(url.includes('/prediction-markets/')?meta:raw),{headers:{'content-type':'application/json'}})});
 const result=await reader.read(URL);assert.equal(result.status,'fresh');assert.deepEqual(result.records[1].value.book,{YES:{bid:99.9,ask:null},NO:{bid:null,ask:.1}});
 assert.equal(result.records[1].value.updatedAt,iso(T-100));assert.equal(result.records[1].receivedAt,iso(T));
 at=T+1000;raw.data[0].data.yes_bid_price=null;raw.data[0].data.updated_at=iso(at-100);
 const next=await reader.read(URL);assert.equal(next.status,'fresh');assert.equal(next.records[1].value.book.YES.bid,null);
 const Feed=require('../extension/public-quote-feed.js'),f=fixture();f.observation.observedAt=iso(at);
 const verified=Feed.readNetwork(f.observation,next,at,M);assert.equal(verified.status,'verified');
 const current=P.sanitizeObservation({...f.observation,pairs:verified.pairs.map(q=>({...q,quoteEvidence:verified.evidence}))});
 const merged=P.mergeObservations(f.observation,current);assert.equal(merged.pairs.find(q=>q.side==='YES').bid,null);
 assert.equal(merged.pairs.find(q=>q.side==='YES').ask,null);assert.equal(merged.pairs.find(q=>q.side==='NO').ask,.1);
});

test('partial observations do not imply a zero price or a spread and retain conservative pair status',()=>{
 const f=fixture();f.observation.pairs[0].ask=null;f.observation.pairs[1].bid=null;
 const q=P.quoteStatuses(f.observation,T,5000);assert.equal(q.YES.status,'partial');assert.equal(q.NO.status,'partial');
 const e=E.buildEstimate(f.forecast);assert.equal(e.targets.YES.scenarioNetEdgeCents,null);assert.equal(e.targets.YES.preferredCents,null);
 const stale=A.buildScenarios(f,T+5000);assert.equal(stale.sides.YES[0].eligible,false);
 f.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};f.observation.pairs[0].bid=0;
 const close=A.buildScenarios(f,T).sides.YES.find(p=>p.action==='CLOSE');assert.equal(close.eligible,false);assert.equal(close.limits,null);
});
test('private order and position guards remain required for a bid-only close',()=>{
 const f=fixture();f.observation.pairs[0].ask=null;
 const binding={roundKey:f.observation.roundKey,sourceUrl:URL,collectorCommandId:1,contractFingerprint:P.contractFingerprint(f.observation),side:'YES',mode:'CLOSE'};
 const privateContext={observedAt:iso(T),binding,position:{state:'held',side:'YES',quantity:1,availableCloseQuantity:1,averageEntryCents:20,entryFeesCents:2},
 orders:{state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,filledEntryQuantity:1,pendingCloseQuantity:0,filledCloseQuantity:0},ticket:{verified:true,quantity:1,limitCents:59,feesCents:2}};
 const args={...f,privateContext,collectorCommandId:1,tabId:1};
 let close=Live.build(args,T).sides.YES.find(p=>p.action==='CLOSE');assert.equal(close.eligible,true);assert.equal(close.netProfitCents,35);
 privateContext.ticket.feesCents=null;close=Live.build(args,T).sides.YES.find(p=>p.action==='CLOSE');assert.equal(close.netProfitCents,null);
 privateContext.orders.state='unknown';assert.equal(Live.build(args,T).sides.YES.find(p=>p.action==='CLOSE').eligible,false);
 privateContext.orders.state='known';privateContext.position.state='unknown';assert.equal(Live.build(args,T).sides.YES[0].eligible,false);
});

test('partial close still rejects mismatched quote identity, stale BTC, stale bid and stopped observations',()=>{
 for(const change of [f=>f.observation.roundKey+='wrong',f=>f.observation.pairs[0].threshold='101.00',
  f=>f.spot.lastSourceUpdateAt=iso(T-5000),f=>f.observation.pairs[0].observedAt=iso(T-5000),f=>f.running=false]){
  const f=fixture();f.observation.pairs[0].ask=null;f.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1};change(f);
  assert.equal(A.buildScenarios(f,T).sides.YES.find(p=>p.action==='CLOSE').eligible,false);
 }
});
test('bid-only forecast cannot recommend a purchase and null prices stay absent from decision math',()=>{
 const {recommendation}=require('../companion/forecast.cjs'),{createHistory}=require('../companion/market-context.cjs');
 const {buildDecisionMath}=require('../companion/decision-math.cjs');
 const f=fixture();f.observation.pairs[0].ask=null;f.observation.pairs[1].ask=null;
 const packet=createHistory().packet(f.observation,f.spot,T);assert.equal(packet.current.usable,true);
 const result=recommendation({choice:'YES',probabilityYes:.8,strength:8},packet,{state:'none',hold:false});
 assert.equal(result.action,'WAIT');assert.ok(result.reasonCodes.includes('missing_quotes'));
 const math=buildDecisionMath({observation:f.observation,spot:f.spot,now:T});
 assert.equal(math.sides.YES.quote.askCents,null);assert.equal(math.sides.YES.entry.grossExpectedValueCents,null);
 assert.equal(math.sides.YES.tenRoundProjection,null);assert.equal(math.sides.YES.existingContractScenario.switchExpectedValueAfterProvidedCostsCents,null);
 assert.equal(math.sides.YES.existingContractScenario.closeProceedsAfterProvidedCostsCents,57);
 const candidate=A.buildScenarios(f,T).sides.YES[0];assert.equal(candidate.incrementalCostCents,null);
});

for(const side of ['YES','NO'])test(side+' sole fresh bid supports management while both opposing prices are withdrawn',()=>{
 const f=fixture();for(const q of f.observation.pairs){q.ask=null;q.bid=q.side===side?99.9:null;}
 f.position={state:'held',side,quantity:1,availableCloseQuantity:1,averageEntryCents:20};
 const model=A.buildScenarios(f,T),close=model.sides[side].find(p=>p.action==='CLOSE');
 assert.equal(close.eligible,true);assert.equal(close.limits.recommendedCents,99);
 assert.equal(A.publicEligible(close,{minRating:7},T),true);
 assert.equal(A.publicEligible(model.sides[side].find(p=>p.action==='BUY_MORE'),{minRating:1},T),false);
 assert.equal(model.sides[side].find(p=>p.action==='BUY_MORE').incrementalCostCents,null);
});
