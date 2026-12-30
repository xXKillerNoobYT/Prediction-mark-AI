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
  return {forecast,observation,spot,running:true,jevRunning:true,position:{state:'none'},threshold:6,runningCostEstimate:{status:'assumed',value:2,roundStart:terms.window.start,asOf:terms.window.start}};
}
for(const side of ['YES','NO'])test('strictly positive edge and exact payout EV bands for '+side,()=>{
  for(const [probability,edge,score,max] of [[.3399,-.01,4,29],[.34,0,5,29],[.3401,.01,5,30],
    [.3499,.99,5,30],[.3699,2.99,5,32],[.4399,9.99,5,39],[.44,10,6,39],[.54,20,7,49],
    [.5899,24.99,7,54],[.59,25,8,54],[.6399,29.99,8,59],[.64,30,9,59],
    [.6899,34.99,9,64],[.69,35,10,64],[.74,40,10,69],[.84,50,10,79],[.99,65,10,94],[.04,-30,2,null]]){
    const f=fixture();
    f.forecast.probabilityYes=side==='YES'?probability:(10000-Math.round(probability*10000))/10000;
    f.observation.pairs=f.observation.pairs.map(row=>row.side===side?{...row,bid:29,ask:30}:row);
    const p=A.buildScenarios({...f,entryMode:'manual'},T).sides[side][0];
    assert.equal(p.entryTradingNetCents,edge);
    assert.equal(p.strength,score);
    assert.equal(p.limits?.maximumCents??null,max);
    assert.equal(p.eligible,edge>0);
    assert.equal(A.publicEligible(p,{minRating:6},T),edge>=10);
    assert.equal(A.publicEligible(p,{minRating:5},T),edge>0);
  }
});
test('EV35 entry floors use exact fee-adjusted percentages on either side at the 50% cap',()=>{
  for(const side of ['YES','NO'])for(const [threshold,edge] of [[6,10],[7,20],[8,25],[9,30],[10,35]]){
    assert.equal(A.entryEdgeFloor(threshold),edge);
    for(const fee of [2,2.000000000000001]){
      const f=fixture(),ask=46-edge;
      f.forecast.probabilityYes=.5;
      f.settlementFeeCents=fee;
      Object.assign(f.observation.pairs.find(p=>p.side===side),{bid:ask-1,ask});
      const p=A.buildScenarios(f,T).sides[side][0];
      assert.equal(p.strength,fee===2?threshold:threshold-1,side+' '+threshold);
      assert.equal(A.publicEligible(p,{minRating:threshold},T),fee===2);
    }
  }
  for(const invalid of [1,0,-1,11,9.5,'10',null])assert.equal(A.entryEdgeFloor(invalid),null);
});
test('EV35 whole-order fees and per-contract reserves stay exact at the reviewed threshold',()=>{
  for(const probabilityRatio of [undefined,{numerator:'1',denominator:'2'}]){
    const trade={action:'BUY',probability:.5,probabilityRatio,quantity:3,
      priceCents:5+A.entryEdgeFloor(10),reserveCents:4.11};
    for(const [feesCents,expected] of [[17.66,.01],[17.67,0],[17.68,-.01]]){
      assert.equal(A.marginalValue({...trade,feesCents}),expected);
    }
    assert.ok(A.marginalValue({...trade,quantity:1,priceCents:11+35,
      feesCents:2.0000000000000004,reserveCents:2})<0);
    assert.equal(A.marginalValue({...trade,feesCents:1,reserveCents:Number.MAX_VALUE}),null);
  }
});
test('Auto run limits accept an optional positive safe integer loss cap',()=>{
  const limits={maxSpendCents:300,maxContracts:1,maxOrders:1,minRating:7,roundLimit:3,runningCostCentsPerOrder:2};
  assert.equal(A.validLimits(limits),true);
  for(const maxLossCents of [1,249,300,301,Number.MAX_SAFE_INTEGER])assert.equal(A.validLimits({...limits,maxLossCents}),true);
  for(const maxLossCents of [0,-1,1.01,NaN,Infinity,Number.MAX_SAFE_INTEGER+1,null,'200'])
    assert.equal(A.validLimits({...limits,maxLossCents}),false);
  assert.equal(A.validLimits({...limits,maxLossAmount:300}),false);
});
test('public scenarios share live price math without manufacturing private order eligibility',()=>{
  const f=fixture(),publicModel=A.buildScenarios(f,T);
  const orders={state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,filledEntryQuantity:0,pendingCloseQuantity:0,filledCloseQuantity:0};
  const privateContext={observedAt:iso(T),binding:{roundKey:f.observation.roundKey,sourceUrl:f.observation.sourceUrl,collectorCommandId:1,contractFingerprint:P.contractFingerprint(f.observation)},position:{state:'none'},orders};
  const live=Live.build({...f,privateContext,collectorCommandId:1,tabId:1,entry:{state:'none',hold:false}},T);
  for(const side of ['YES','NO'])for(const key of ['id','limits','strength','scenarioEdgeCents','quantity','probability','publicInputsReady'])assert.deepEqual(live.sides[side][0][key],publicModel.sides[side][0][key]);
  assert.equal(A.select(publicModel.sides.YES,{minRating:6},T).action,'BUY');
  assert.equal(publicModel.sides.YES[0].eligibilityScope,'public-scenario');
  assert.equal(publicModel.sides.YES[0].limits.recommendedCents,publicModel.sides.YES[0].askCents,'ask is the limit; no fill is asserted');
  const unknown=Live.build({...f,collectorCommandId:1,tabId:1,entry:{state:'none',hold:false}},T);
  assert.equal(unknown.sides.YES[0].eligible,false);assert.ok(unknown.sides.YES[0].reasons.includes('position_state_unknown'));
  assert.equal('privateContext' in publicModel,false);assert.equal('filled' in publicModel.sides.YES[0],false);
});

test('reviewed fee break-even is exactly zero for either action and a decimal side probability',()=>{
  assert.equal(A.marginalValue({action:'BUY',probability:.07,priceCents:5,quantity:1,feesCents:2}),0);
  assert.equal(A.marginalValue({action:'CLOSE',probability:.07,priceCents:9,quantity:1,feesCents:2}),0);
  const f=fixture();f.forecast.probabilityYes=.42;const no=A.buildScenarios(f,T).sides.NO[0];assert.equal(no.probability,.58);
  assert.equal(A.marginalValue({action:'BUY',probability:no.probability,priceCents:54,quantity:1,feesCents:4}),0);
});
test('current positive exit value is selectable independently of Jev entry confidence',()=>{
  for(const strength of [4,10]){
    const f=fixture();Object.assign(f.forecast,{strength,probabilityYes:.3});
    f.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1,averageEntryCents:40};
    Object.assign(f.observation.pairs[0],{bid:60,ask:61});
    const close=A.buildScenarios(f,T).sides.YES.find(p=>p.action==='CLOSE');
    assert.equal(close.scenarioEdgeCents,28);assert.equal(close.recommendationStrength,strength);
    assert.equal(A.select([close],{minRating:6},T)?.action,'CLOSE');
    assert.equal(close.strength,10);assert.match(close.ratingLabel,/exit.*not Jev confidence/i);
    f.forecast.expiresAt=iso(T);const expired=A.buildScenarios(f,T).sides.YES.find(p=>p.action==='CLOSE');
    assert.equal(expired.publicInputsReady,false);assert.equal(expired.probability,null);assert.equal(A.select([expired],{minRating:6},T),null);
  }
});

test('entry EV and positive after-trading-fee value govern entries independently of Jev advice',()=>{
  const f=fixture();Object.assign(f.forecast,{strength:7,probabilityYes:.84});
  const entry=A.buildScenarios(f,T).sides.YES.find(p=>p.action==='BUY');
  assert.equal(entry.strength,7);assert.equal(entry.recommendationStrength,7);assert.equal(entry.entryTradingNetCents,20);
  assert.equal(entry.eligible,true);assert.equal(A.select([entry],{minRating:6},T)?.action,'BUY');
  assert.match(entry.ratingLabel,/Entry EV heuristic/);
  f.forecast.strength=1;const weak=A.buildScenarios(f,T).sides.YES[0];assert.equal(weak.eligible,true);assert.equal(A.select([weak],{minRating:6},T).side,'YES');
  f.forecast.strength=7;f.forecast.probabilityYes=.64;const unprofitable=A.buildScenarios(f,T).sides.YES[0];
  assert.equal(unprofitable.entryTradingNetCents,0);assert.equal(A.select([unprofitable],{minRating:6},T),null);
});
test('entry uses the executable ask limit across a wide spread without assuming a fill',()=>{
  const f=fixture();f.observation.pairs[0].bid=40;f.observation.pairs[0].ask=60;
  const p=A.buildScenarios(f,T).sides.YES[0];
  assert.equal(p.bidCents,40);assert.equal(p.askCents,60);assert.equal(p.limits.recommendedCents,60);
  assert.equal(p.entryPlanningNetCents,14,'eligibility remains conservative at the ask including fees and running costs');
  assert.equal('filled' in p,false);
});

test('positive trading edge survives high or unknown Jev expense while all-in reporting stays separate',()=>{
  const f=fixture();f.runningCostEstimate.value=1000;
  const p=A.buildScenarios(f,T).sides.YES[0];
  assert.equal(p.entryTradingNetCents,16);assert.equal(p.entryPlanningNetCents,-984);assert.equal(p.netAfterAllCostsCents,-984);
  assert.equal(p.jevExpenseCents,1000);assert.equal(A.publicEligible(p,{minRating:6},T),true);
  f.runningCostEstimate=null;const unknown=A.buildScenarios(f,T).sides.YES[0];
  assert.equal(unknown.entryTradingNetCents,16);assert.equal(unknown.netAfterAllCostsCents,null);assert.equal(unknown.jevExpenseCents,null);
  assert.equal(A.publicEligible(unknown,{minRating:6},T),true);
  assert.equal(A.marginalValue({action:'BUY',quantity:1,priceCents:60,probability:.8,feesCents:4,runningCostCents:1000}),16);
  assert.equal(A.allInValue({action:'BUY',quantity:1,priceCents:60,probability:.8,feesCents:4,runningCostCents:1000}),-984);
  assert.equal(A.publicEligible({...p,entryTradingNetCents:0},{minRating:6},T),false);
  assert.equal(A.marginalValue({action:'BUY',quantity:1,priceCents:76,probability:.8,feesCents:4}),0);
  assert.equal(A.marginalValue({action:'BUY',quantity:1,priceCents:60,probability:.8,feesCents:21}),-1);
  assert.equal(A.allInValue({action:'BUY_MORE',quantity:2,priceCents:60,probability:.8,feesCents:8,runningCostCents:10}),22,'one cycle expense is not multiplied by quantity');
  f.position={state:'held',side:'YES',quantity:1,availableCloseQuantity:1,averageEntryCents:30};
  const more=A.buildScenarios(f,T).sides.YES.find(value=>value.action==='BUY_MORE');
  assert.equal(more.entryTradingNetCents,16);assert.equal(A.publicEligible(more,{minRating:6},T),true);
});

test('actual reviewed trade fees can veto positive hypothetical entry and unknown fees never become zero',()=>{
  const f=fixture(),base=A.buildScenarios(f,T).sides.YES[0];
  const orders={state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,filledEntryQuantity:0,pendingCloseQuantity:0,filledCloseQuantity:0};
  const privateContext={observedAt:iso(T),binding:{side:'YES',mode:'BUY',roundKey:f.observation.roundKey,contractFingerprint:P.contractFingerprint(f.observation),sourceUrl:f.observation.sourceUrl,collectorCommandId:1},position:{state:'none'},orders,
    ticket:{verified:true,quantity:1,limitCents:base.limits.recommendedCents,feesCents:100}};
  const p=Live.build({...f,privateContext,collectorCommandId:1,entry:{state:'none',hold:false}},T).sides.YES[0];
  assert.ok(p.reviewedTradingNetCents<0);assert.equal(A.publicEligible(p,{minRating:6},T),false);
  for(const fee of [null,undefined,NaN,-1])assert.equal(A.marginalValue({action:'BUY',quantity:1,priceCents:60,probability:.8,feesCents:fee}),null);
});

test('WAIT advice permits EV-qualified entries while close remains a separately valued scenario',()=>{
  const f=fixture();f.forecast.modelAction='WAIT';
  assert.equal(A.select(A.buildScenarios(f,T).sides.YES,{minRating:6},T).action,'BUY');
  f.position={state:'held',side:'YES',quantity:2,availableCloseQuantity:1,averageEntryCents:20,entryFeesCents:4};
  const candidates=A.buildScenarios(f,T).sides.YES;
  assert.equal(candidates.find(p=>p.action==='BUY_MORE').eligible,true);
  const close=candidates.find(p=>p.action==='CLOSE');assert.equal(close.quantity,1);assert.ok(close.hypotheticalNetProfitCents>0);
  assert.equal(A.publicEligible(close,{minRating:1},T),false,'profitable close mark need not beat expected hold');
  f.forecast.probabilityYes=.1;
  assert.equal(A.select(A.buildScenarios(f,T).sides.YES,{minRating:6},T).action,'CLOSE');
});
test('selected actual ask, fresh BTC, matching forecast and strict expiry are required by shared selector',()=>{
  for(const change of [f=>{f.observation.pairs=f.observation.pairs.filter(q=>q.side==='NO');},f=>{f.spot.lastSourceUpdateAt=iso(T-5000);},
    f=>{f.forecast.roundKey='wrong';},f=>{f.forecast.inputAsOf=iso(T+1);},f=>{f.forecast.expiresAt=iso(T);},f=>{f.jevRunning=false;}]){
    const f=fixture();change(f);const m=A.buildScenarios(f,T);assert.equal(A.select(Object.values(m.sides).flat(),{minRating:1},T),null);
  }
  const oneSide=fixture();oneSide.observation.pairs=oneSide.observation.pairs.filter(q=>q.side==='YES');
  const partial=A.buildScenarios(oneSide,T);assert.equal(A.select(Object.values(partial.sides).flat(),{minRating:6},T).side,'YES');
  assert.equal(partial.sides.NO[0].publicInputsReady,false);
  const f=fixture();f.forecast.modelAction='NO';f.forecast.probabilityYes=.1;
  const chosen=A.select(Object.values(A.buildScenarios(f,T).sides).flat(),{minRating:6},T);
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
  const f=fixture();context.AutoPolicy.select(Object.values(context.AutoPolicy.buildScenarios(f,T).sides).flat(),{minRating:6},T);
  assert.equal(calls,0);
});
test('entry planning subtracts per-contract roundtrip fees and the frozen current-quarter estimate',()=>{
  const f=fixture();f.observation.pairs.find(q=>q.side==='YES').ask=75;f.observation.pairs.find(q=>q.side==='YES').bid=74;
  f.forecast.strength=10;f.threshold=1;
  const p=A.buildScenarios(f,T).sides.YES[0];
  assert.equal(p.scenarioEdgeCents,3);assert.equal(p.entryPlanningNetCents,-1);
  assert.equal(A.publicEligible(p,{minRating:1},T),true,'positive trading edge survives a separate operating expense');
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
  assert.equal(A.publicEligible(expensive,{minRating:6},T),false);
  assert.equal(A.planningExitFeeCents(0),2);assert.equal(A.planningExitFeeCents(null),2);assert.equal(A.planningExitFeeCents(-1),null);
});


test('VR2 independent entry EV gates ignore advisory strength and valid model direction',()=>{
  for(const strength of [1,2,10])for(const modelAction of ['YES','NO','WAIT']){
    const f=fixture();Object.assign(f.forecast,{strength,modelAction,probabilityYes:.5});
    Object.assign(f.observation.pairs[0],{bid:35,ask:36});Object.assign(f.observation.pairs[1],{bid:25,ask:26});
    const p=A.buildScenarios(f,T),yes=p.sides.YES[0],no=p.sides.NO[0];
    assert.equal(yes.strength,6);assert.equal(no.strength,7);assert.equal(yes.recommendationStrength,strength);
    assert.equal(yes.eligible,true);assert.equal(no.eligible,true);assert.equal(A.select([yes,no],{minRating:6},T).side,'NO');
  }
});
test('VR2 entry EV thresholds stay conservative and invalid protocol never gains authority',()=>{
  for(const [ev,score]of [[-1,4],[0,5],[2.999,5],[3,5],[9,5],[10,6],[11,6],[12,6]]){
    const f=fixture();f.forecast.probabilityYes=.8;f.observation.pairs[0].ask=76-ev;
    const p=A.buildScenarios(f,T).sides.YES[0];assert.equal(p.strength,score,String(ev));assert.equal(!!A.select([p],{minRating:6},T),ev>=10,String(ev));
  }
  for(const action of [undefined,'INVALID']){const f=fixture();f.forecast.modelAction=action;assert.equal(A.buildScenarios(f,T).sides.YES[0].eligible,false);}
  for(const fault of ['stale','missing','fee']){const f=fixture();if(fault==='stale')f.forecast.expiresAt=iso(T);if(fault==='missing')f.observation.pairs=[];if(fault==='fee')f.settlementFeeCents=NaN;
    assert.equal(A.select(Object.values(A.buildScenarios(f,T).sides).flat(),{minRating:6},T),null,fault);}
});


test('VR2 R2 exact decimal EV bands are symmetric and never round a below-boundary quote up',()=>{
  for(const side of ['YES','NO'])for(const [yesProbability,noProbability,net,score]of [[.65,.35,10,6],[.75,.25,20,7],[.80,.20,25,8],[.85,.15,30,9],[.90,.10,35,10],[.95,.05,40,10],[.7499999999999999,.2500000000000001,19.99999999999999,6]]){
    const f=fixture();f.forecast.probabilityYes=side==='YES'?yesProbability:noProbability;f.forecast.strength=1;f.forecast.modelAction='WAIT';
    Object.assign(f.observation.pairs.find(p=>p.side===side),{bid:50,ask:51});const p=A.buildScenarios(f,T).sides[side][0];
    assert.equal(p.strength,score,side+' '+yesProbability);assert.equal(p.entryTradingNetCents,net);assert.equal(A.publicEligible(p,{minRating:7},T),score>=7);
  }
  for(const [ask,fee,net,score]of [[51.5,2,9.5,5],[51,2.5,10,6],[51,2.500000000000001,9.999999999999998,5]]){
    const f=fixture();f.forecast.probabilityYes=.655;f.settlementFeeCents=fee;Object.assign(f.observation.pairs[0],{bid:50,ask});
    const p=A.buildScenarios(f,T).sides.YES[0];assert.equal(p.askCents,ask);assert.equal(p.strength,score);assert.equal(p.entryTradingNetCents,net);
  }
});

test('both entry triggers use one exact side decision and respect marketable whole-cent limits',()=>{
  for(const side of ['YES','NO']){
    const f=fixture(),q=f.observation.pairs.find(pair=>pair.side===side);
    Object.assign(q,{bid:13,ask:15.2}); f.forecast.probabilityYes=.50;
    const binding={roundKey:f.observation.roundKey,sourceUrl:f.observation.sourceUrl,collectorCommandId:1,contractFingerprint:P.contractFingerprint(f.observation)};
    const orders={state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,filledEntryQuantity:0,pendingCloseQuantity:0,filledCloseQuantity:0};
    const privateContext={observedAt:iso(T),binding,position:{state:'none'},orders};
    const args={...f,privateContext,collectorCommandId:1,tabId:1,entry:{state:'none',hold:false}};
    const make=threshold=>Live.build({...args,threshold},T).sides[side][0];
    const p=make(10),manual=Live.entryDecision(p,7,T),auto=Live.entryDecision(p,9,T);
    const below=Live.build({...args,entryMode:'manual',threshold:10},T).sides[side][0];
    assert.equal(below.eligible,true);
    assert.equal(below.threshold,1);
    assert.equal(below.syncEligible,false);
    const syntheticSix={...below,strength:6};
    assert.equal(Live.manualEntryDecision(syntheticSix,T).eligible,true);
    assert.equal(Live.entryDecision(syntheticSix,8,T).blocker,'strength_below_entry_threshold');
    assert.equal(Live.manualEntryDecision({...syntheticSix,strength:null},T).eligible,false);
    assert.equal(Live.manualEntryDecision({...syntheticSix,reasons:['ticket_contract_identity']},T).blocker,'ticket_contract_identity');
    assert.deepEqual(manual,auto);
    assert.equal(manual.side,side);assert.equal(manual.score,9);assert.equal(manual.limitCents,16);
    assert.equal(manual.baseEligible,true);assert.equal(manual.eligible,true);assert.equal(manual.blocker,null);
    assert.equal(manual.quantity,1);assert.equal(manual.roundKey,binding.roundKey);assert.equal(manual.contractFingerprint,binding.contractFingerprint);
    assert.equal(manual.expiresAt,f.forecast.expiresAt);assert.equal(p.entryTradingNetCents,30);
    assert.equal(Live.entryDecision(make(7),10,T).baseEligible,true);assert.equal(Live.entryDecision(make(7),10,T).blocker,'strength_below_entry_threshold');
    assert.equal(Live.entryDecision(p,7,T+5000).eligible,false);
    const late=Live.build({...args,privateContext:{...privateContext,observedAt:iso(T-5000)}},T).sides[side][0];
    assert.equal(Live.entryDecision(late,7,T).baseEligible,false);
    const advisory=Live.ratings(args,T).sides[side][0];assert.equal(Live.entryDecision(advisory,1,T).baseEligible,false);
    const publicOnly=A.buildScenarios(f,T).sides[side][0];assert.equal(Live.entryDecision(publicOnly,1,T).eligible,false);
  }
});
test('entry decisions retain fee and book vetoes even at the lowest configured threshold',()=>{
  const f=fixture(),binding={side:'YES',mode:'BUY',roundKey:f.observation.roundKey,sourceUrl:f.observation.sourceUrl,collectorCommandId:1,contractFingerprint:P.contractFingerprint(f.observation)};
  const orders={state:'known',submissionPendingQuantity:0,pendingEntryQuantity:0,filledEntryQuantity:0,pendingCloseQuantity:0,filledCloseQuantity:0};
  const privateContext={binding,observedAt:iso(T),position:{state:'none'},orders,ticket:{verified:true,quantity:1,limitCents:60,feesCents:18}};
  const args={...f,privateContext,collectorCommandId:1,tabId:1,entry:{state:'none',hold:false}};
  const p=Live.build(args,T).sides.YES[0];assert.equal(p.eligible,false);assert.equal(p.reviewedTradingNetCents,0);
  assert.equal(Live.entryDecision(p,1,T).blocker,'reviewed_edge_not_positive');
  const stale=Live.build({...args,privateContext:{...privateContext,observedAt:iso(T-5000)}},T).sides.YES[0];
  assert.equal(stale.feeCents,null);assert.equal(Live.entryDecision(stale,1,T).eligible,false);
});
