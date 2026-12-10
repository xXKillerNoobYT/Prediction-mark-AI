'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {buildDecisionMath,tenRoundScenario}=require('../companion/decision-math.cjs');
const {createHistory}=require('../companion/market-context.cjs');
const {forecastRequest}=require('../companion/forecast.cjs');
const Market=require('../extension/market.js'),Public=require('../extension/public-records.js');
const NOW=Date.parse('2026-11-14T23:34:00Z'),iso=value=>new Date(value).toISOString();
const TITLE='BTC 15 min · 6:30–6:45 PM EST';
const ABOUT="Will the price of Bitcoin be at or above the $63,799.99 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.";
function observation(){const terms=Market.parseAbout(ABOUT,TITLE,null);return Public.sanitizeObservation({
  sourceUrl:'https://robinhood.com/events/math',title:TITLE,terms,window:terms.window,observedAt:iso(NOW),
  sourceHealth:{lastReadAt:iso(NOW),lastSourceUpdateAt:iso(NOW),sourceStatus:'fresh'},
  pairs:[['YES',94,95],['NO',4,5]].map(([side,bid,ask])=>({side,bid,ask,threshold:'63,799.99',condition:'or above',observedAt:iso(NOW),provenance:'visible-dom'}))});}
function sample(time,price){return {price:'$'+price.toFixed(2),observedAt:iso(time+100),lastReadAt:iso(time+100),
  lastSourceUpdateAt:iso(time),sourceStatus:'fresh',evidenceReceivedAt:iso(time+100)};}
const spot=()=>sample(NOW-100,63800);
const samples=()=>Array.from({length:181},(_,i)=>sample(NOW-900100+i*5000,63800+20*Math.sin(i*.7)));
const known=value=>({status:'known',value});
const costs={openingFeeCents:known(2),closingFeeCents:known(2),settlementFeeCents:known(0),runningCostPerRoundCents:known(1),marginCents:known(3)};
const build=extra=>buildDecisionMath({observation:observation(),spot:spot(),samples:samples(),now:NOW,...extra});

test('trading net and trading price ceiling do not charge development expense or disguise all-in losses',()=>{
  const low=build({costs}),high=build({costs:{...costs,runningCostPerRoundCents:known(1000)}});
  for(const side of ['YES','NO']){
    assert.equal(high.sides[side].entry.netAfterTradingCostsCents,low.sides[side].entry.netAfterTradingCostsCents);
    assert.equal(high.sides[side].entry.maximumPriceAfterTradingCostsAndMarginCents,low.sides[side].entry.maximumPriceAfterTradingCostsAndMarginCents);
    assert.equal(high.sides[side].entry.jevExpenseCents,1000);
    assert.ok(Math.abs(high.sides[side].entry.netAfterAllCostsCents-(high.sides[side].entry.netAfterTradingCostsCents-1000))<.001);
  }
  const projection=tenRoundScenario({entries:8,priceCents:40,probability:.6,costs:{...costs,runningCostPerRoundCents:known(1000)}});
  assert.equal(projection.netAfterTradingCostsCents,144);assert.equal(projection.jevExpenseCents,10000);assert.equal(projection.netAfterAllCostsCents,-9856);
  assert.equal(tenRoundScenario({entries:0,costs}).netAfterTradingCostsCents,0);
});

test('current gap, remaining time and sampled movement are distinct from settlement certainty',()=>{
  const value=build();assert.equal(value.round.secondsToCutoff,660);assert.equal(value.round.relation,'above');
  assert.equal(value.round.gapUsd,.01);assert.equal(value.movement.status,'estimated_uncalibrated');
  assert.equal(value.movement.coverage.buckets,181);assert.equal(value.movement.coverage.increments,180);
  assert.equal(value.movement.coverage.spanSeconds,900);assert.equal(value.movement.coverage.coverageRatio,1);
  assert.ok(value.movement.currentBand.central95.lowUsd<63800);assert.ok(value.movement.currentBand.central95.highUsd>63800);
  assert.equal(value.movement.remainingTimeBins.length,5);assert.ok(value.movement.remainingTimeBins.every(bin=>bin.status==='estimated_uncalibrated'));
  assert.ok(value.probability.contextCrossingProbabilityYes>.5);assert.equal(value.probability.settlementProbabilityYes,null);
  assert.equal(value.probability.calibrated,false);assert.equal(value.probability.confidence,null);
  assert.equal(value.movement.speed.maximumPossible,null);assert.equal(value.sides.YES.quote.affordability,'unknown');
  assert.equal(value.comparison.likelyContextSide,'YES');assert.equal(value.comparison.cheapestObservedSide,'NO');
  assert.equal(value.comparison.higherConditionalValueSide,null,'unknown trading expenses do not establish a net ranking');assert.equal(value.comparison.verifiedProfitableSide,null);
  const equal=build({spot:{...spot(),price:'$63,799.99'}});
  assert.equal(equal.round.relation,'equal');assert.equal(equal.probability.contextCrossingProbabilityYes,.5);
  assert.equal(equal.comparison.likelyContextSide,null);
});

test('source repeats and subsecond reads do not manufacture independent volatility coverage',()=>{
  const original=samples(),repeated=original.flatMap(item=>[item,{...item,observedAt:iso(Date.parse(item.observedAt)+100),lastReadAt:iso(Date.parse(item.lastReadAt)+100),
    evidenceReceivedAt:iso(Date.parse(item.evidenceReceivedAt)+100)}]);
  const base=build(),value=build({samples:repeated});
  assert.equal(value.movement.coverage.buckets,base.movement.coverage.buckets);assert.equal(value.movement.coverage.increments,180);
  assert.equal(value.movement.volatility.logSigmaPerSqrtSecond,base.movement.volatility.logSigmaPerSqrtSecond);
  assert.ok(value.movement.coverage.duplicateSourceReads>0);
  const dense=Array.from({length:400},(_,i)=>sample(NOW-501+i,63800+i%2));
  assert.equal(build({samples:dense}).probability.contextCrossingProbabilityYes,null);
});

test('future or late evidence, conflicting source timestamps and gaps cannot create model support',()=>{
  const base=build(),future=sample(NOW+1000,100000),late={...sample(NOW-500,100000),evidenceReceivedAt:iso(NOW+1)};
  const value=build({samples:[...samples(),future,late]});
  assert.equal(value.probability.contextCrossingProbabilityYes,base.probability.contextCrossingProbabilityYes);
  assert.equal(value.movement.coverage.excludedSamples,2);
  const conflicting=samples();conflicting.push({...conflicting[5],price:'$1.00'});
  assert.equal(build({samples:conflicting}).movement.coverage.conflictingSourceTimestamps,1);
  const sparse=Array.from({length:30},(_,i)=>sample(NOW-1800000+i*60000,63800+i));
  const gaps=build({samples:sparse});assert.equal(gaps.probability.contextCrossingProbabilityYes,null);assert.ok(gaps.movement.coverage.gapCount>0);
  assert.equal(build({samples:Array.from({length:181},(_,i)=>sample(NOW-900100+i*5000,63800))}).movement.status,'no_measured_variation');
});

test('stale current inputs, stale quotes and unsupported horizons stay unavailable',()=>{
  const stale=spot();stale.lastSourceUpdateAt=iso(NOW-5000);
  assert.equal(build({spot:stale}).round.contextPriceUsd,null);assert.equal(build({spot:stale}).probability.contextCrossingProbabilityYes,null);
  const o=observation();o.pairs[1].observedAt=iso(NOW-5000);
  const value=build({observation:o});assert.equal(value.sides.NO.quote.askCents,null);assert.equal(value.sides.NO.tenRoundProjection,null);
  assert.equal(value.comparison.higherConditionalValueSide,null);
  const short=build({samples:samples().slice(-25)});assert.equal(short.movement.status,'estimated_uncalibrated');
  assert.equal(short.movement.currentBand,null);assert.equal(short.probability.contextCrossingProbabilityYes,null);
  assert.equal(short.movement.remainingTimeBins[0].status,'estimated_uncalibrated');assert.equal(short.movement.remainingTimeBins[1].status,'insufficient_coverage');
  assert.equal(build({now:Date.parse(o.window.end)}).round.secondsToCutoff,null);
});

test('ten-window net charges running costs on skipped windows and does not invent unknown expenses',()=>{
  const full=tenRoundScenario({entries:8,priceCents:40,probability:.6,costs});
  assert.equal(full.windows,10);assert.equal(full.entries,8);assert.equal(full.skippedWindows,2);
  assert.equal(full.expectedWins,4.8);assert.equal(full.expectedLosses,3.2);
  assert.equal(full.netAfterAllCostsCents,134);assert.equal(full.minimumWinsForPositiveNet,4);
  assert.equal(full.runningCostsChargedForWindows,10);assert.equal(full.allCostsKnown,true);assert.equal(full.profitabilityVerified,false);
  assert.equal(tenRoundScenario({entries:0,costs}).netAfterAllCostsCents,-10);
  const unknown=tenRoundScenario({priceCents:40,probability:.6});assert.equal(unknown.netAfterAllCostsCents,null);
  assert.ok(unknown.missingCosts.includes('runningCostPerRoundCents'));assert.ok(unknown.missingCosts.includes('settlementFeeCents'));
  assert.equal(tenRoundScenario({entries:11,priceCents:40,probability:.6,costs}),null);
  const expensive={...costs,runningCostPerRoundCents:known(90)};
  assert.ok(tenRoundScenario({priceCents:40,probability:.99,costs:expensive}).netAfterAllCostsCents<0);
});

test('hold close and switching compare future cash flows without pretending to know holdings or profit',()=>{
  const value=build({costs}),yes=value.sides.YES,probability=yes.probabilityProxy;
  assert.ok(Math.abs(yes.existingContractScenario.holdExpectedValueAfterProvidedCostsCents-100*probability)<.001);
  assert.equal(yes.existingContractScenario.closeProceedsAfterProvidedCostsCents,92);
  assert.equal(yes.existingContractScenario.buyMoreIncrementalNetAfterAllTradingCostsCents,yes.entry.netAfterAllCostsCents+1);
  assert.ok(yes.existingContractScenario.closeMinusHoldCents>0);
  assert.ok(yes.existingContractScenario.switchMinusHoldCents>0);
  assert.equal(yes.existingContractScenario.realizedPnlCents,null);assert.equal(yes.existingContractScenario.profitLockGuaranteed,false);
  assert.equal(build().sides.YES.entry.netAfterAllCostsCents,null);
  assert.equal(build().sides.YES.entry.maximumPriceAfterAllCostsAndMarginCents,null);
  assert.equal(build().sides.YES.existingContractScenario.closeMinusHoldCents,null);
  assert.equal(build().sides.YES.existingContractScenario.buyMoreIncrementalNetAfterAllTradingCostsCents,null);
  assert.ok(yes.entry.maximumPriceAfterAllCostsAndMarginCents<100*probability-5);
});

test('compact math reaches the provider packet without future records or unsupported confidence',()=>{
  const h=createHistory(),o=observation();
  for(const item of samples())h.ingest({type:'spot',at:item.observedAt,evidenceReceivedAt:item.evidenceReceivedAt,spot:item});
  const packet=h.packet(o,spot(),NOW,{decisionCosts:costs}),text=JSON.stringify(packet);
  assert.equal(packet.decisionMath.schemaVersion,'decision-math/v1');assert.ok(Buffer.byteLength(text)<=49152);
  assert.ok(Buffer.byteLength(JSON.stringify(packet.decisionMath))<10000);
  const request=forecastRequest(packet);assert.deepEqual(request.state.decisionMath,packet.decisionMath);
  assert.match(request.questions.settlement_yes.instructions,/not the final-sixty-second/);
  assert.match(request.questions.strength.instructions,/confidence separate from settlement probability/);
  h.ingest({type:'spot',at:iso(NOW+1000),evidenceReceivedAt:iso(NOW+1000),spot:sample(NOW+900,1)});
  assert.deepEqual(h.packet(o,spot(),NOW,{decisionCosts:costs}).decisionMath,packet.decisionMath);
  assert.equal(JSON.stringify(packet),text);
});
test('raw persisted cost settings and provider descriptors produce identical context math',()=>{
  const raw={runningCostPerRoundCents:1.25,settlementFeeCents:0};
  const wrapped=Object.fromEntries(Object.entries(raw).map(([name,value])=>[name,{status:'assumed',value}]));
  assert.deepEqual(build({costs:raw}),build({costs:wrapped}));
  assert.equal(build({costs:raw}).skippedWindowProjection.netAfterAllCostsCents,-12.5);
  assert.deepEqual(build({costs:raw}).costs.settlementFeeCents,{status:'assumed',value:0});
  assert.equal(build({costs:{runningCostPerRoundCents:null,settlementFeeCents:null}}).skippedWindowProjection.netAfterAllCostsCents,null);
  for(const value of [-1,Infinity,1000001,'0'])
    assert.deepEqual(build({costs:{runningCostPerRoundCents:value}}).costs.runningCostPerRoundCents,{status:'unknown',value:null});
});
