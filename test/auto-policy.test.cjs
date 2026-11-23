'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const A=require('../extension/auto-policy.js'),Live=require('../extension/proposals.js');
const M=require('../extension/market.js'),P=require('../extension/public-records.js');
const T=Date.parse('2026-11-14T23:34:00Z'),iso=n=>new Date(n).toISOString();
function fixture(){
  const title='BTC 15 min · 6:30–6:45 PM EST';
  const terms=M.parseAbout("Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.",title,null);
  const health={sourceStatus:'fresh',lastReadAt:iso(T),lastSourceUpdateAt:iso(T)};
  const spot={price:'$101.00',observedAt:iso(T),...health};
  const observation=P.sanitizeObservation({sourceUrl:'https://robinhood.com/events/shadow-synthetic',title,terms,window:terms.window,observedAt:iso(T),sourceHealth:health,
    acquisition:{generation:'fixture',cycleId:1,capturedAt:iso(T),eventReadAt:iso(T),spotReadAt:iso(T),pairSkewMs:0,status:'paired'},
    pairs:[{side:'YES',threshold:'100.00',condition:'or above',bid:59,ask:60},{side:'NO',threshold:'100.00',condition:'or above',bid:29,ask:30}]});
  const forecast={kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',modelAction:'YES',probabilityYes:.8,strength:8,
    inputObservation:{...observation,spotContext:spot},inputAsOf:iso(T),expiresAt:iso(T+5000),roundKey:observation.roundKey,inputFingerprint:P.marketFingerprint(observation,spot)};
  return {forecast,observation,spot,running:true,jevRunning:true,position:{state:'none'},threshold:7,runningCostEstimate:{status:'assumed',value:2,roundStart:terms.window.start,asOf:terms.window.start}};
}
test('public scenarios share live price math without manufacturing private order eligibility',()=>{
  const f=fixture(),publicModel=A.buildScenarios(f,T);
  const orders={state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,filledEntryQuantity:0,pendingCloseQuantity:0,filledCloseQuantity:0};
  const privateContext={observedAt:iso(T),binding:{roundKey:f.observation.roundKey,sourceUrl:f.observation.sourceUrl,collectorCommandId:1,contractFingerprint:P.contractFingerprint(f.observation)},position:{state:'none'},orders};
  const live=Live.build({...f,privateContext,collectorCommandId:1,tabId:1,entry:{state:'none',hold:false}},T);
  for(const side of ['YES','NO'])for(const key of ['id','limits','strength','scenarioEdgeCents','quantity','probability','publicInputsReady'])assert.deepEqual(live.sides[side][0][key],publicModel.sides[side][0][key]);
  assert.equal(A.select(publicModel.sides.YES,{minRating:7},T).action,'BUY');
  assert.equal(publicModel.sides.YES[0].eligibilityScope,'public-scenario');
  assert.equal(publicModel.sides.YES[0].limits.recommendedCents<publicModel.sides.YES[0].askCents,true,'candidate limit may rest; no fill is asserted');
  const unknown=Live.build({...f,collectorCommandId:1,tabId:1,entry:{state:'none',hold:false}},T);
  assert.equal(unknown.sides.YES[0].eligible,false);assert.ok(unknown.sides.YES[0].reasons.includes('position_state_unknown'));
  assert.equal('privateContext' in publicModel,false);assert.equal('filled' in publicModel.sides.YES[0],false);
});

test('current positive exit value is selectable independently of Jev entry confidence',()=>{
  for(const strength of [4,10]){
    const f=fixture();Object.assign(f.forecast,{strength,probabilityYes:.3});
    f.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1,averageEntryCents:40};
    Object.assign(f.observation.pairs[0],{bid:60,ask:61});
    const close=A.buildScenarios(f,T).sides.YES.find(p=>p.action==='CLOSE');
    assert.equal(close.scenarioEdgeCents,28);assert.equal(close.recommendationStrength,strength);
    assert.equal(A.select([close],{minRating:7},T)?.action,'CLOSE');
    assert.equal(close.strength,10);assert.match(close.ratingLabel,/exit.*not Jev confidence/i);
    f.forecast.expiresAt=iso(T);const expired=A.buildScenarios(f,T).sides.YES.find(p=>p.action==='CLOSE');
    assert.equal(expired.publicInputsReady,false);assert.equal(expired.probability,null);assert.equal(A.select([expired],{minRating:7},T),null);
  }
});

test('entry confidence and positive after-trading-fee value are separate requirements',()=>{
  const f=fixture();Object.assign(f.forecast,{strength:7,probabilityYes:.67});
  const entry=A.buildScenarios(f,T).sides.YES.find(p=>p.action==='BUY');
  assert.equal(entry.strength,7);assert.equal(entry.recommendationStrength,7);assert.equal(entry.entryTradingNetCents,3);
  assert.equal(entry.eligible,true);assert.equal(A.select([entry],{minRating:7},T)?.action,'BUY');
  assert.match(entry.ratingLabel,/Jev recommendation strength/);
  f.forecast.strength=6;const weak=A.buildScenarios(f,T).sides.YES[0];assert.equal(weak.eligible,false);assert.equal(A.select([weak],{minRating:7},T),null);
  f.forecast.strength=7;f.forecast.probabilityYes=.64;const unprofitable=A.buildScenarios(f,T).sides.YES[0];
  assert.equal(unprofitable.entryTradingNetCents,0);assert.equal(A.select([unprofitable],{minRating:7},T),null);
});
test('entry defaults to a bid limit across a wide spread without assuming a fill',()=>{
  const f=fixture();f.observation.pairs[0].bid=40;f.observation.pairs[0].ask=60;
  const p=A.buildScenarios(f,T).sides.YES[0];
  assert.equal(p.bidCents,40);assert.equal(p.askCents,60);assert.equal(p.limits.recommendedCents,40);
  assert.equal(p.entryPlanningNetCents,14,'eligibility remains conservative at the ask including fees and running costs');
  assert.equal('filled' in p,false);
});

test('positive trading edge survives high or unknown Jev expense while all-in reporting stays separate',()=>{
  const f=fixture();f.runningCostEstimate.value=1000;
  const p=A.buildScenarios(f,T).sides.YES[0];
  assert.equal(p.entryTradingNetCents,16);assert.equal(p.entryPlanningNetCents,-984);assert.equal(p.netAfterAllCostsCents,-984);
  assert.equal(p.jevExpenseCents,1000);assert.equal(A.publicEligible(p,{minRating:7},T),true);
  f.runningCostEstimate=null;const unknown=A.buildScenarios(f,T).sides.YES[0];
  assert.equal(unknown.entryTradingNetCents,16);assert.equal(unknown.netAfterAllCostsCents,null);assert.equal(unknown.jevExpenseCents,null);
  assert.equal(A.publicEligible(unknown,{minRating:7},T),true);
  assert.equal(A.marginalValue({action:'BUY',quantity:1,priceCents:60,probability:.8,feesCents:4,runningCostCents:1000}),16);
  assert.equal(A.allInValue({action:'BUY',quantity:1,priceCents:60,probability:.8,feesCents:4,runningCostCents:1000}),-984);
  assert.equal(A.publicEligible({...p,entryTradingNetCents:0},{minRating:7},T),false);
  assert.equal(A.marginalValue({action:'BUY',quantity:1,priceCents:76,probability:.8,feesCents:4}),0);
  assert.equal(A.marginalValue({action:'BUY',quantity:1,priceCents:60,probability:.8,feesCents:21}),-1);
  assert.equal(A.allInValue({action:'BUY_MORE',quantity:2,priceCents:60,probability:.8,feesCents:8,runningCostCents:10}),22,'one cycle expense is not multiplied by quantity');
  f.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1,averageEntryCents:30};
  const more=A.buildScenarios(f,T).sides.YES.find(value=>value.action==='BUY_MORE');
  assert.equal(more.entryTradingNetCents,16);assert.equal(A.publicEligible(more,{minRating:7},T),true);
});

test('actual reviewed trade fees can veto positive hypothetical entry and unknown fees never become zero',()=>{
  const f=fixture(),base=A.buildScenarios(f,T).sides.YES[0];
  const orders={state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,filledEntryQuantity:0,pendingCloseQuantity:0,filledCloseQuantity:0};
  const privateContext={observedAt:iso(T),binding:{side:'YES',mode:'BUY'},position:{state:'none'},orders,
    ticket:{verified:true,quantity:1,limitCents:base.limits.recommendedCents,feesCents:100}};
  const p=Live.build({...f,privateContext,entry:{state:'none',hold:false}},T).sides.YES[0];
  assert.ok(p.reviewedTradingNetCents<0);assert.equal(A.publicEligible(p,{minRating:7},T),false);
  for(const fee of [null,undefined,NaN,-1])assert.equal(A.marginalValue({action:'BUY',quantity:1,priceCents:60,probability:.8,feesCents:fee}),null);
});

test('WAIT blocks buy and buy-more while close remains a separately valued scenario',()=>{
  const f=fixture();f.forecast.modelAction='WAIT';
  assert.equal(A.select(A.buildScenarios(f,T).sides.YES,{minRating:1},T),null);
  f.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:1,averageEntryCents:20,entryFeesCents:4};
  const candidates=A.buildScenarios(f,T).sides.YES;
  assert.equal(candidates.find(p=>p.action==='BUY_MORE').eligible,false);
  const close=candidates.find(p=>p.action==='CLOSE');assert.equal(close.quantity,1);assert.ok(close.hypotheticalNetProfitCents>0);
  assert.equal(A.publicEligible(close,{minRating:1},T),false,'profitable close mark need not beat expected hold');
  f.forecast.probabilityYes=.1;
  assert.equal(A.select(A.buildScenarios(f,T).sides.YES,{minRating:7},T).action,'CLOSE');
});
test('selected actual ask, fresh BTC, matching forecast and strict expiry are required by shared selector',()=>{
  for(const change of [f=>{f.observation.pairs=f.observation.pairs.filter(q=>q.side==='NO');},f=>{f.spot.lastSourceUpdateAt=iso(T-5000);},
    f=>{f.forecast.roundKey='wrong';},f=>{f.forecast.inputAsOf=iso(T+1);},f=>{f.forecast.expiresAt=iso(T);},f=>{f.jevRunning=false;}]){
    const f=fixture();change(f);const m=A.buildScenarios(f,T);assert.equal(A.select(Object.values(m.sides).flat(),{minRating:1},T),null);
  }
  const oneSide=fixture();oneSide.observation.pairs=oneSide.observation.pairs.filter(q=>q.side==='YES');
  const partial=A.buildScenarios(oneSide,T);assert.equal(A.select(Object.values(partial.sides).flat(),{minRating:7},T).side,'YES');
  assert.equal(partial.sides.NO[0].publicInputsReady,false);
  const f=fixture();f.forecast.modelAction='NO';f.forecast.probabilityYes=.1;
  const chosen=A.select(Object.values(A.buildScenarios(f,T).sides).flat(),{minRating:7},T);
  assert.equal(chosen.side,'NO');assert.equal(chosen.probability,.9);
});
test('shared trading marginal requires explicit trade fees while all-in value separately requires Jev expense',()=>{
  const v={action:'BUY',quantity:1,priceCents:60,probability:.8,feesCents:2,runningCostCents:1};
  assert.equal(A.marginalValue(v),18);assert.equal(A.allInValue(v),17);assert.equal(A.marginalValue({...v,feesCents:0,runningCostCents:0}),20);
  for(const missing of [null,undefined,NaN,-1]){assert.equal(A.allInValue({...v,runningCostCents:missing}),null);assert.equal(A.marginalValue({...v,runningCostCents:missing}),18);}
  assert.equal(A.marginalValue({...v,action:'CLOSE'}),-22);assert.equal(A.allInValue({...v,action:'CLOSE'}),-23);
});
test('hypothetical close profit charges two cents per contract on each side of a multi-contract round trip',()=>{
  const f=fixture();f.position={state:'held',side:'YES',quantity:3,availableCloseQuantity:3,averageEntryCents:20};
  const close=A.buildScenarios(f,T).sides.YES.find(p=>p.action==='CLOSE');
  assert.equal(close.quantity,3);assert.equal(close.estimatedProceedsCents,177);assert.equal(close.entryCostCents,60);
  assert.equal(close.hypotheticalNetProfitCents,105,'177 proceeds minus60 entry cost minus6 entry fees minus6 exit fees');
  assert.equal(close.netProfitCents,null,'hypothetical per-contract fees never become actual fees');
  f.position.availableCloseQuantity=1;
  assert.equal(A.buildScenarios(f,T).sides.YES.find(p=>p.action==='CLOSE').hypotheticalNetProfitCents,35,'partial close allocates only its own round-trip fees');
});
test('public policy evaluation has no browser, provider or private ticket capability',()=>{
  let calls=0;const deny=()=>{calls++;throw Error('forbidden side effect');};
  const context=vm.createContext({Estimates:require('../extension/estimate.js'),PublicRecords:P,OrderSizing:require('../extension/order-sizing.js'),fetch:deny,chrome:{runtime:{sendMessage:deny}}});
  vm.runInContext(fs.readFileSync(require.resolve('../extension/auto-policy.js'),'utf8'),context);
  const f=fixture();context.AutoPolicy.select(Object.values(context.AutoPolicy.buildScenarios(f,T).sides).flat(),{minRating:7},T);
  assert.equal(calls,0);
});
test('entry planning subtracts per-contract roundtrip fees and the frozen current-quarter estimate',()=>{
  const f=fixture();f.observation.pairs.find(q=>q.side==='YES').ask=75;f.observation.pairs.find(q=>q.side==='YES').bid=74;
  f.forecast.strength=10;f.threshold=1;
  const p=A.buildScenarios(f,T).sides.YES[0];
  assert.equal(p.scenarioEdgeCents,3);assert.equal(p.entryPlanningNetCents,-1);
  assert.equal(A.publicEligible(p,{minRating:1},T),false,'positive opening-fee-only edge does not cover all planning costs');
  assert.equal(A.roundRunningCost(f.runningCostEstimate,f.observation.window.start,T),2,'quarter-frozen estimate remains valid after five seconds');
  for(const value of [null,{...f.runningCostEstimate,status:'unknown'},{...f.runningCostEstimate,value:null},
    {...f.runningCostEstimate,asOf:iso(T+1)},{...f.runningCostEstimate,roundStart:iso(Date.parse(f.observation.window.start)-900000)}]){
    f.runningCostEstimate=value;assert.equal(A.buildScenarios(f,T).sides.YES[0].entryPlanningNetCents,null);
  }
});
test('inactive public quote evidence cannot authorize automatic entry or close',()=>{
  const f=fixture();f.observation.pairs[0].quoteEvidence={quoteState:'inactive'};
  const model=A.buildScenarios(f,T),p=model.sides.YES[0];
  assert.equal(p.quoteStateVerified,false);assert.ok(p.automaticReasons.includes('quote_state_unverified'));
  assert.equal(A.publicEligible({...p,eligible:true,publicInputsReady:true,entryPlanningNetCents:20},{minRating:1},T),false);
  assert.equal(A.publicEligible({...p,action:'CLOSE',eligible:true,publicInputsReady:true,scenarioEdgeCents:20},{minRating:1},T),false);
});
test('declared settlement fees above the two-cent exit assumption can veto an otherwise positive entry',()=>{
  const f=fixture(),initial=A.buildScenarios(f,T).sides.YES[0];
  assert.equal(initial.exitFeeReserveCents,2);assert.equal(initial.exitFeeReserveStatus,'assumed');assert.equal(initial.entryPlanningNetCents,14);
  f.settlementFeeCents=20;const expensive=A.buildScenarios(f,T).sides.YES[0];
  assert.equal(expensive.exitFeeReserveCents,20);assert.equal(expensive.exitFeeReserveStatus,'declared');assert.equal(expensive.entryPlanningNetCents,-4);
  assert.equal(A.publicEligible(expensive,{minRating:7},T),false);
  assert.equal(A.planningExitFeeCents(0),2);assert.equal(A.planningExitFeeCents(null),2);assert.equal(A.planningExitFeeCents(-1),null);
});
