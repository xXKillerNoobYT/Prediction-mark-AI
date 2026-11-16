'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {buildEstimate,sideMaximumCents,quoteScenarios} = require('../extension/estimate.js');
const {createProviderSession} = require('../companion/provider-session.cjs');
const {recommendation,parseForecast,forecastRequest} = require('../companion/forecast.cjs');
const {createHistory} = require('../companion/market-context.cjs');
const PublicRecords = require('../extension/public-records.js');
const Market = require('../extension/market.js');

const BASE = Date.parse('2026-11-14T23:34:00Z');
function original(probabilityYes=.64,bid=40,ask=45) {
  const title='BTC 15 min · 6:30–6:45 PM EST';
  const about="Will the price of Bitcoin be at or above the $63,713.28 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.";
  const terms=Market.parseAbout(about,title,null);
  const observation=PublicRecords.sanitizeObservation({sourceUrl:'https://robinhood.com/events/estimate-fixture',
    observedAt:new Date(BASE).toISOString(),title,window:terms.window,terms,
    spotContext:{price:'$63,800.00',observedAt:new Date(BASE).toISOString()},
    pairs:bid===null?[]:[{side:'YES',threshold:'63,713.28',condition:'or above',bid,ask}]});
  return {kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',probabilityYes,strength:8,
    roundKey:observation.roundKey,inputObservation:observation,inputAsOf:new Date(BASE).toISOString(),
    expiresAt:new Date(BASE+30000).toISOString(),inputHash:'a'.repeat(64),
    inputFingerprint:PublicRecords.marketFingerprint(observation,observation.spotContext)};
}
function response(probabilityYes=.64,choice='YES',score=7) {
  return {model:'typesafe/jev-1.14',usage:{cost:0.001,input_tokens:100},answers:{
    action:{type:'choice',choice,confidence:.9,probabilities:choice==='WAIT'?{WAIT:.9,YES:.05,NO:.05}:{WAIT:.05,YES:.9,NO:.05}},
    settlement_yes:{type:'noul',noul:probabilityYes},strength:{type:'score',score,confidence:.9,
      probabilities:Object.fromEntries(Array.from({length:10},(_,i)=>[i,i===score?1:0]))}}};
}
function packet(forecast) {
  const history=createHistory();const o=forecast.inputObservation;
  history.ingest({type:'observation',at:o.observedAt,evidenceReceivedAt:o.observedAt,observation:o});
  return history.packet(o,o.spotContext,BASE,{});
}

test('current recommendations and model trading objective separate Jev expense from native trade fees',()=>{
  const input=packet(original(.8,40,45)),result=parseForecast(response(.8)),eligibility={state:'none',hold:false};
  const baseline=recommendation(result,input,eligibility);assert.equal(baseline.action,'BUY YES');
  input.decisionMath.costs.runningCostPerRoundCents={status:'known',value:1000};
  assert.deepEqual(recommendation(result,input,eligibility),baseline);
  input.decisionMath.costs.runningCostPerRoundCents={status:'unknown',value:null};
  assert.deepEqual(recommendation(result,input,eligibility),baseline);
  const request=forecastRequest(input);assert.equal(Object.keys(request.questions).length,3);
  assert.match(request.questions.action.instructions,/positive expected trading profit after trading fees/);
  assert.match(request.questions.action.instructions,/must not veto/);assert.match(request.questions.strength.instructions,/does not lower trading strength/);
  input.decisionMath.costs.openingFeeCents={status:'unknown',value:null};
  assert.equal(recommendation(result,input,eligibility).action,'WAIT');
});

test('approved passive whole-cent examples keep low <= preferred <= maximum without changing WAIT gates',()=>{
  for(const [p,bid,ask,expected,action] of [[.64,40,45,[40,42,59],'BUY YES'],
    [.64,89,90,[57,58,59],'WAIT'],[.64,58,59,[57,58,59],'WAIT'],[.06,1,2,[1,1,1],'WAIT']]) {
    const forecast=original(p,bid,ask),estimate=buildEstimate(forecast),target=estimate.targets.YES;
    assert.deepEqual([target.lowOfferCents,target.preferredCents,target.maximumCents],expected);
    assert.equal(estimate.policy,'passive-whole-cent-v1');assert.equal(estimate.tickCents,1);
    assert.equal(estimate.feeScenarioCents,2);assert.equal(estimate.marginCents,3);
    assert.ok(1<=target.lowOfferCents && target.lowOfferCents<=target.preferredCents
      && target.preferredCents<=target.maximumCents && target.maximumCents<100);
    assert.equal(recommendation(parseForecast(response(p)),packet(forecast),{state:'none',hold:false}).action,action);
  }
  const noPositive=buildEstimate(original(.05,1,2));
  assert.equal(noPositive.conditionalMaximumCents.YES,null);
  assert.deepEqual([noPositive.targets.YES.lowOfferCents,noPositive.targets.YES.preferredCents,noPositive.targets.YES.maximumCents],[null,null,null]);
  assert.equal(noPositive.targets.YES.observedAskCents,2);
});

test('net edge is original observed ask after hypothetical opening fee, never preferred offer profit',()=>{
  const target=buildEstimate(original(.64,89,90)).targets.YES;
  assert.equal(target.scenarioNetEdgeCents,-28);
  assert.equal(target.observedBidCents,89);assert.equal(target.observedAskCents,90);
  assert.equal(target.preferredCents,58);
});

test('missing-side original targets use a labeled reciprocal scenario while raw observed fields stay unknown',()=>{
  const f=original(),before=JSON.stringify(f.inputObservation),estimate=buildEstimate(f),no=estimate.targets.NO;
  assert.deepEqual([no.lowOfferCents,no.preferredCents,no.maximumCents],[29,30,31]);
  assert.equal(no.quoteKind,'implied');assert.equal(no.sourceSide,'YES');assert.equal(no.quoteBidCents,55);assert.equal(no.quoteAskCents,60);
  assert.equal(no.observedAskCents,null);assert.equal(no.scenarioNetEdgeCents,-26);assert.equal(no.observedAt,f.inputObservation.observedAt);
  assert.equal(JSON.stringify(f.inputObservation),before);
});

test('actual quotes take priority and stale, future, conflicting or invalid sources cannot create implied offers',()=>{
  const f=original(),o=f.inputObservation;
  const first=quoteScenarios(o,BASE);assert.equal(first.NO.ask,60);assert.equal(first.NO.implied,true);
  o.pairs.push({...o.pairs[0],side:'NO',bid:54,ask:61});
  assert.equal(quoteScenarios(o,BASE).NO.ask,61);assert.equal(quoteScenarios(o,BASE).NO.implied,false);
  o.pairs.pop();
  for(const input of [{...o,conflicts:['conflicting quote']},{...o,pairs:[{...o.pairs[0],observedAt:new Date(BASE+1).toISOString()}]},
    {...o,pairs:[{...o.pairs[0],bid:46,ask:45}]},{...o,pairs:[{...o.pairs[0],provenance:'unknown'}]}]) {
    assert.equal(quoteScenarios(input,BASE).NO,null);
  }
  assert.equal(quoteScenarios(o,BASE+30000).NO,null);
  const sub=quoteScenarios({...o,pairs:[{...o.pairs[0],bid:9,ask:9.1}]},BASE);
  assert.equal(sub.NO.bid,90.9);assert.equal(sub.NO.ask,91);
});

test('verified public-feed prices remain actual inputs and retain their source expiry',()=>{
  const f=original(.64,42,43),o=f.inputObservation,at=o.observedAt;
  const evidence={kind:'public-marketdata',eventId:'11111111-1111-4111-8111-111111111111',
    instrumentId:'22222222-2222-4222-8222-222222222222',symbol:'KXBTC15M-26NOV141845-45',
    sourceUrl:o.sourceUrl,roundKey:o.roundKey,sourceUpdatedAt:at,receivedAt:at,validatedAt:at,domCorroboratedSide:'YES'};
  o.exchangeContractId=evidence.instrumentId;
  o.pairs=[{...o.pairs[0],provenance:'page-public-feed',quoteEvidence:evidence},
    {...o.pairs[0],side:'NO',bid:55,ask:59,provenance:'page-public-feed',quoteEvidence:evidence}];
  const before=JSON.stringify(o),quotes=quoteScenarios(o,BASE+1000,{maxAgeMs:5000});
  assert.deepEqual([quotes.YES.bid,quotes.YES.ask,quotes.NO.bid,quotes.NO.ask],[42,43,55,59]);
  assert.equal(quotes.NO.implied,false);assert.equal(quotes.NO.fresh,true);
  assert.equal(buildEstimate(f).targets.NO.observedAskCents,59);
  assert.equal(quoteScenarios(o,BASE+5000,{maxAgeMs:5000}).NO.fresh,false);
  assert.equal(JSON.stringify(o),before);
  for(const bad of [undefined,{...evidence,roundKey:'other-round'},
    {...evidence,sourceUpdatedAt:new Date(BASE+1).toISOString()}]){
    const invalid={...o,pairs:o.pairs.map(pair=>({...pair,quoteEvidence:bad}))};
    const result=quoteScenarios(invalid,BASE+1000,{maxAgeMs:5000});
    assert.equal(result.YES.fresh,false);assert.equal(result.NO.fresh,false);
    assert.equal(result.NO.implied,false);
  }
});

test('current five-second estimates replace stale opposite display without changing raw history or original targets',()=>{
  const f=original(.64,23,27),o=f.inputObservation,originalEstimate=JSON.stringify(buildEstimate(f));
  o.pairs.push({...o.pairs[0],side:'NO',bid:65,ask:66,observedAt:new Date(BASE-4999).toISOString()});
  const before=JSON.stringify(o),options={maxAgeMs:5000,preferImpliedWhenStale:true};
  const fresh=quoteScenarios(o,BASE,options);assert.equal(fresh.NO.ask,66);assert.equal(fresh.NO.implied,false);
  const boundary=quoteScenarios(o,BASE+1,options);
  assert.deepEqual([boundary.NO.bid,boundary.NO.ask],[73,77]);assert.equal(boundary.NO.implied,true);
  assert.equal(boundary.NO.observedAt,o.pairs[0].observedAt);assert.equal(boundary.NO.retainedActualObservedAt,o.pairs[1].observedAt);
  assert.equal(quoteScenarios(o,BASE+1).NO.ask,66);assert.equal(JSON.stringify(o),before);
  const current={...o,pairs:[{...o.pairs[0],bid:31,ask:35,observedAt:new Date(BASE+1000).toISOString()},o.pairs[1]]};
  assert.deepEqual([quoteScenarios(current,BASE+1000,options).NO.bid,quoteScenarios(current,BASE+1000,options).NO.ask],[65,69]);
  o.pairs.pop();assert.equal(JSON.stringify(buildEstimate(f)),originalEstimate);
  assert.equal(f.expiresAt,new Date(BASE+30000).toISOString());
});

test('current reciprocal estimates reject invalid identities, future prices and implied sources',()=>{
  const o=original().inputObservation,options={maxAgeMs:5000,preferImpliedWhenStale:true};
  for(const input of [{...o,roundKey:'wrong-round'},{...o,threshold:'100.00'},
    {...o,conflicts:['conflicting quote']},{...o,pairs:[{...o.pairs[0],provenance:'implied'}]},
    {...o,pairs:[{...o.pairs[0],observedAt:new Date(BASE+1).toISOString()}]}]) {
    assert.equal(quoteScenarios(input,BASE,options).NO,null);
  }
  assert.equal(quoteScenarios(o,BASE+5000,options).NO,null);
  assert.equal(quoteScenarios(o,Date.parse(o.window.end),options).NO,null);
  const invalidOpposite={...o,pairs:[...o.pairs,{...o.pairs[0],side:'NO',observedAt:new Date(BASE+1).toISOString()}]};
  assert.equal(quoteScenarios(invalidOpposite,BASE,options).NO.implied,false);
  assert.equal(quoteScenarios(invalidOpposite,BASE,options).NO.fresh,false);
});

test('missing, conflicting or invalid side quotes remain unknown and never imply opposite executable quotes',()=>{
  const missing=buildEstimate(original(.64,null,null));
  assert.equal(missing.conditionalMaximumCents.YES,59);assert.equal(missing.conditionalMaximumCents.NO,31);
  for(const side of ['YES','NO']) {
    assert.equal(missing.targets[side].lowOfferCents,null);assert.equal(missing.targets[side].preferredCents,null);
    assert.equal(missing.targets[side].observedBidCents,null);assert.equal(missing.targets[side].observedAskCents,null);
    assert.equal(missing.targets[side].scenarioNetEdgeCents,null);
  }
  const oneSide=buildEstimate(original());assert.equal(oneSide.targets.NO.observedAskCents,null);
  for(const pairs of [[{side:'YES',bid:50,ask:40}],[{side:'YES',bid:-1,ask:40}],
    [{side:'YES',bid:40,ask:101}],[{side:'YES',bid:40,ask:45},{side:'YES',bid:41,ask:45}]]) {
    const f=original();f.inputObservation.pairs=pairs;const value=buildEstimate(f).targets.YES;
    assert.equal(value.maximumCents,59);assert.equal(value.lowOfferCents,null);assert.equal(value.observedAskCents,null);
  }
});

test('verified companion books remain actual estimates on both sides without renewing source time',()=>{
  const f=original(),o=f.inputObservation,at=o.observedAt,quoteAt=new Date(BASE-100).toISOString();
  const evidence={kind:'companion-public-book',eventId:'11111111-1111-4111-8111-111111111111',
    instrumentId:'22222222-2222-4222-8222-222222222222',symbol:'KXBTC15M-SYNTHETIC',
    sourceUrl:o.sourceUrl,roundKey:o.roundKey,sourceUpdatedAt:quoteAt,receivedAt:at,validatedAt:at,
    metadataReceivedAt:at,identityVerifiedAt:at};
  o.pairs=['YES','NO'].map((side,index)=>({...o.pairs[0],side,bid:index?54:42,ask:index?55:43,
    observedAt:quoteAt,provenance:'companion-public-book',quoteEvidence:{...evidence}}));
  const before=JSON.stringify(o),clean=PublicRecords.sanitizeObservation(o),estimate=buildEstimate(f);
  assert.equal(clean.conflicts.length,0);assert.equal(clean.pairs.length,2);
  for(const side of ['YES','NO']){
    assert.equal(PublicRecords.quoteStatuses(clean,BASE,5000)[side].status,'fresh');
    assert.equal(estimate.targets[side].freshAtInput,true);
    assert.equal(estimate.targets[side].quoteKind,'observed');
    assert.equal(estimate.targets[side].sourceProvenance,'companion-public-book');
    assert.ok(Number.isFinite(estimate.targets[side].scenarioNetEdgeCents));
    const latest=quoteScenarios(o,BASE+4899,{maxAgeMs:5000})[side];
    assert.equal(latest.fresh,true);assert.equal(latest.implied,false);assert.equal(latest.observedAt,quoteAt);
    assert.equal(quoteScenarios(o,BASE+4900,{maxAgeMs:5000})[side].fresh,false);
  }
  assert.equal(JSON.stringify(o),before);
  for(const mutate of [
    q=>{delete q.quoteEvidence;},q=>{q.quoteEvidence.kind='public-marketdata';},
    q=>{q.quoteEvidence.roundKey='previous-round';},q=>{q.quoteEvidence.sourceUrl='https://robinhood.com/events/other';},
    q=>{q.quoteEvidence.sourceUpdatedAt=at;},q=>{q.quoteEvidence.receivedAt=new Date(BASE+1).toISOString();},
    q=>{delete q.quoteEvidence.metadataReceivedAt;},
  ]){
    const invalid=structuredClone(o);mutate(invalid.pairs[1]);
    const no=quoteScenarios(invalid,BASE,{maxAgeMs:5000,preferImpliedWhenStale:true}).NO;
    assert.equal(no.fresh,false);assert.equal(no.implied,false);
    assert.equal(buildEstimate({...f,inputObservation:invalid}).targets.NO.scenarioNetEdgeCents,null);
  }
});

test('estimate is detached and deeply frozen; whole-cent decimal boundaries are deterministic',()=>{
  const f=original(),estimate=buildEstimate(f),before=JSON.stringify(estimate);
  f.probabilityYes=.9;f.inputObservation.pairs[0].bid=90;f.inputObservation.pairs[0].ask=91;
  assert.equal(JSON.stringify(estimate),before);
  assert.throws(()=>{estimate.targets.YES.maximumCents=99;},TypeError);
  assert.throws(()=>{estimate.conditionalMaximumCents.NO=99;},TypeError);
  for(const [p,max] of [[.58,53],[.29,24],[.06,1],[.05,null],[0,null],[1,95],[1e-7,null]]) {
    assert.equal(buildEstimate(original(p)).conditionalMaximumCents.YES,max);
  }
});

test('invalid or partial original forecasts return null; stale clock alone does not delete valid original evidence',()=>{
  for(const value of [null,{}, {...original(),inputObservation:null},{...original(),kind:'prediction'},
    {...original(),method:'unknown'},{...original(),model:'other-model'},{...original(),probabilityYes:NaN},
    {...original(),probabilityYes:-.1},{...original(),probabilityYes:1.1},{...original(),strength:0},
    {...original(),strength:1.5},{...original(),roundKey:'different'},
    {...original(),inputAsOf:'unknown'},{...original(),expiresAt:new Date(BASE).toISOString()}]) {
    assert.equal(buildEstimate(value),null);
  }
  assert.equal(buildEstimate(original()).inputAsOf,new Date(BASE).toISOString());
  const context={Market};vm.runInNewContext(fs.readFileSync(require.resolve('../extension/estimate.js'),'utf8'),context);
  assert.equal(typeof context.Estimates.buildEstimate,'function');
  assert.equal(context.Estimates.buildEstimate(original()).targets.YES.maximumCents,59);
});

test('provider retains original estimate after changed input, expiry, Stop, disconnect and round transition without BUY',async()=>{
  let now=BASE;const f=original();let current=f.inputObservation,spot=current.spotContext;
  const history=createHistory();history.ingest({type:'observation',at:current.observedAt,evidenceReceivedAt:current.observedAt,observation:current});
  let eligibility={state:'none',hold:false};
  const s=createProviderSession({getContext:settings=>history.packet(current,spot,now,settings),now:()=>now,
    getEligibility:()=>eligibility,fetchImpl:async()=>new Response(JSON.stringify(response())),appendForecast(){}});
  assert.equal(s.status().estimate,null);
  s.configure({key:'fake-estimate-test-key',commandId:1});s.control({action:'start',commandId:2});
  assert.equal((await s.tick()).status,'forecast_recorded');
  const originalStatus=s.status(),before=JSON.stringify(originalStatus.estimate);
  assert.equal(originalStatus.recommendation.action,'BUY YES');assert.equal(originalStatus.estimateValidity.eligible,true);
  current={...current,pairs:[{...current.pairs[0],bid:89,ask:90}]};
  assert.equal(s.status().recommendation.action,'WAIT');assert.equal(JSON.stringify(s.status().estimate),before);
  assert.equal(s.status().estimateValidity.inputsMatch,false);
  assert.ok(s.status().recommendation.reasonCodes.includes('ask_above_maximum'));
  assert.equal(s.status().estimate.targets.YES.observedAskCents,45);
  current=f.inputObservation;eligibility={state:'filled',hold:true};
  assert.equal(s.status().recommendation.action,'WAIT');assert.ok(s.status().estimateValidity.reasonCodes.includes('entry_already'));
  eligibility={state:'none',hold:true};assert.ok(s.status().estimateValidity.reasonCodes.includes('entry_hold'));
  eligibility={state:'unknown',hold:true};assert.ok(s.status().estimateValidity.reasonCodes.includes('entry_unknown'));
  now+=31000;assert.equal(s.status().recommendation,null);assert.ok(s.status().estimateValidity.reasonCodes.includes('expired'));
  assert.equal(JSON.stringify(s.status().estimate),before);
  s.control({action:'stop',commandId:3});assert.equal(s.status().recommendation,null);
  assert.ok(s.status().estimateValidity.reasonCodes.includes('provider_stopped'));assert.equal(JSON.stringify(s.status().estimate),before);
  s.control({action:'disconnect',commandId:4});assert.equal(JSON.stringify(s.status().estimate),before);
  current={...current,sourceUrl:'https://robinhood.com/events/next-estimate-round'};
  assert.equal(s.status().recommendation,null);assert.ok(s.status().estimateValidity.reasonCodes.includes('round_changed'));
  assert.equal(JSON.stringify(s.status().estimate),before);
});

test('reason codes explain current WAIT without loosening model, quote, strength or entry gates',()=>{
  const f=original(.64,89,90),input=packet(f),eligible={state:'none',hold:false};
  assert.ok(recommendation(parseForecast(response()),input,eligible).reasonCodes.includes('ask_above_maximum'));
  const normal=packet(original());
  assert.ok(recommendation(parseForecast(response(.64,'WAIT')),normal,eligible).reasonCodes.includes('model_wait'));
  assert.ok(recommendation(parseForecast(response(.64,'YES',5)),normal,eligible).reasonCodes.includes('strength_watch'));
  assert.ok(recommendation(parseForecast(response(.64,'YES',4)),normal,eligible).reasonCodes.includes('strength_below_watch'));
  normal.current.usable=false;normal.current.observation.pairs=[];
  const blocked=recommendation(parseForecast(response()),normal,eligible);
  assert.equal(blocked.action,'WAIT');assert.ok(blocked.reasonCodes.includes('incomplete'));assert.ok(blocked.reasonCodes.includes('missing_quotes'));
});

test('stopping observations cancels a late forecast, stops Jev and retains its key and historical estimate',async()=>{
  let now=BASE,stopped=false,calls=0,resolve,signal;
  const f=original(),o=f.inputObservation,records=[];
  const history=createHistory();history.ingest({type:'observation',at:o.observedAt,evidenceReceivedAt:o.observedAt,observation:o});
  const s=createProviderSession({getContext:settings=>history.packet(o,o.spotContext,now,{...settings,stopped}),now:()=>now,
    getEligibility:()=>({state:'none',hold:false}),appendForecast(record){records.push(record);},
    fetchImpl:async(_url,options)=>{calls++;if(calls===1)return new Response(JSON.stringify(response()));
      signal=options.signal;return new Promise(done=>{resolve=done;});}});
  s.updateSettings({intervalSeconds:5,screenshotEnabled:false,missingScanThreshold:2});
  s.configure({key:'fake-observer-pause-key',commandId:1});s.control({action:'start',commandId:2});
  assert.equal((await s.tick()).status,'forecast_recorded');assert.equal(s.status().recommendation.action,'BUY YES');
  const estimateBefore=JSON.stringify(s.status().estimate);
  now+=5000;const pending=s.tick();assert.equal(calls,2);
  stopped=true;s.stop();
  const paused=s.status();assert.equal(paused.configured,true);assert.equal(paused.running,false);
  assert.equal(paused.state,'configured_stopped');assert.equal(paused.recommendation,null);
  assert.equal(signal.aborted,true);assert.equal(JSON.stringify(paused.estimate),estimateBefore);
  resolve(new Response(JSON.stringify(response())));assert.equal((await pending).status,'discarded');assert.equal(records.length,1);
  now+=5000;assert.equal((await s.tick()).status,'not_started');assert.equal(calls,2);
  s.control({action:'stop',commandId:3});assert.equal(s.status().running,false);assert.equal(s.status().configured,true);
});

test('YES and NO recommendation ceilings share canonical original-probability decimal boundaries',()=>{
  for(const [p,side,ceiling] of [[.58,'YES',53],[.81,'NO',14],[.06,'YES',1],[.94,'NO',1]]) {
    const f=original(p,ceiling-1,ceiling);
    f.inputObservation.pairs[0].side=side;
    const estimate=buildEstimate(f);
    assert.equal(sideMaximumCents(p,side),ceiling);
    assert.equal(estimate.conditionalMaximumCents[side],ceiling);
    const input=packet(f);
    const result={...parseForecast(response(p)),choice:side};
    const eligible={state:'none',hold:false};
    const activeCeiling=sideMaximumCents(p,side,4);
    if(activeCeiling===null){assert.equal(recommendation(result,input,eligible).action,'WAIT');continue;}
    input.current.observation.pairs[0].bid=activeCeiling-1;input.current.observation.pairs[0].ask=activeCeiling;
    const atMaximum=recommendation(result,input,eligible);
    assert.equal(atMaximum.action,'BUY '+side);assert.equal(atMaximum.limitCents,activeCeiling);
    input.current.observation.pairs[0].ask=activeCeiling+1;
    const above=recommendation(result,input,eligible);
    assert.equal(above.action,'WAIT');assert.ok(above.reasonCodes.includes('ask_above_maximum'));
  }
  for(const [p,side] of [[.05,'YES'],[.95,'NO'],[0,'YES'],[1,'NO']]) {
    const f=original(p,0,1);f.inputObservation.pairs[0].side=side;
    assert.equal(sideMaximumCents(p,side),null);
    assert.equal(buildEstimate(f).conditionalMaximumCents[side],null);
    assert.equal(recommendation({...parseForecast(response(p)),choice:side},packet(f),{state:'none',hold:false}).action,'WAIT');
  }
  assert.equal(sideMaximumCents(NaN,'YES'),null);assert.equal(sideMaximumCents(.64,'invalid'),null);
  for(const fee of [null,NaN,-1])assert.equal(sideMaximumCents(.64,'YES',fee),null);
  assert.equal(sideMaximumCents(.64,'YES',4),57);
  assert.equal(sideMaximumCents(.649,'YES',4.5),57,'fractional probability and fees are subtracted before the whole-cent floor');
});
