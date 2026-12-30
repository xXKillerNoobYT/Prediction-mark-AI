'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{createHash}=require('node:crypto');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {evaluateResearch,evaluateResearchAsync,freezeHoldout}=require('../companion/research-evaluation.cjs');
const {createShadowLedger}=require('../companion/shadow-ledger.cjs');
const P=require('../extension/public-records.js'),M=require('../extension/market.js');
const {identityFromObservation}=require('../companion/public-settlement.cjs');
const ResearchReview=require('../extension/research-review.js');
const T=Date.parse('2026-11-14T23:30:00Z'),Q=900000,iso=n=>new Date(n).toISOString();
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex'),COHORT=hash('synthetic-cohort');
function observation(n,at,bid=40){
  const start=T+n*Q,end=start+Q,time=x=>new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',hour:'numeric',minute:'2-digit',hour12:true}).format(x);
  const date=x=>new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'numeric',month:'long',day:'numeric'}).format(x);
  const title=`BTC 15 min · ${time(start)}–${time(end)} EST`;
  const terms=M.parseAbout(`Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before ${time(end)} EST on ${date(end)} is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before ${time(start)} EST on ${date(start)}, then the market resolves to Yes.`,title,null);
  const sourceUrl='https://robinhood.com/events/btc-evaluation-test',roundKey=M.roundKey(terms.window,terms.threshold,sourceUrl),when=iso(at);
  const evidence={kind:'companion-public-book',eventId:'11111111-1111-4111-8111-111111111111',instrumentId:'22222222-2222-4222-8222-222222222222',
    symbol:'KXBTC15M-EVALUATION-TEST',sourceUrl,roundKey,sourceUpdatedAt:when,receivedAt:when,validatedAt:when,identityVerifiedAt:when,metadataReceivedAt:when,quoteState:'active'};
  return P.sanitizeObservation({sourceUrl,title,terms,window:terms.window,observedAt:when,
    sourceHealth:{sourceStatus:'fresh',lastReadAt:when,lastSourceUpdateAt:when},
    acquisition:{generation:'synthetic',cycleId:at-T+1,capturedAt:when,eventReadAt:when,spotReadAt:when,pairSkewMs:0,status:'paired'},
    pairs:[{side:'YES',bid,ask:bid+1},{side:'NO',bid:20,ask:21}].map(v=>({...v,observedAt:when,threshold:'100.00',condition:'or above',
      provenance:'companion-public-book',thresholdProvenance:'About',quoteEvidence:evidence}))});
}
function row(n,{entry=40,exit=60,winner='YES',running=2,unfilled=false,partial=false}={}){
  const start=T+n*Q,end=start+Q,identity=identityFromObservation(observation(n,start+1000));
  const order=(action,price,at)=>({action,wouldPrepare:true,exactLiveSubmission:false,decisionId:hash([n,action]),side:'YES',quantity:1,limitCents:price,strength:8,probability:.8,
    preparedAt:iso(at),forecastInputAt:iso(at),forecastExpiresAt:iso(at+5000),quoteSourceAt:iso(at),
    fill:{at:iso(at),sourceAt:iso(at),quoteCents:price,priceCents:price,quantity:1}});
  const buy=entry===null?null:order('BUY',entry,start+1000);if(unfilled)buy.fill=null;
  return {id:hash([COHORT,iso(start)]),cohortId:COHORT,revision:1,start:iso(start),end:iso(end),at:iso(end+2000),identity,
    policy:{id:'price-aware-action-v1',version:1,minRating:7,quantity:1,entryFeeCents:2,exitFeeCents:2,runningCostPerRoundCents:running,settlementFeeCents:2,
      runningCostEstimate:running===2?{status:'assumed',value:2,source:'user-baseline-per-round',roundStart:iso(start),asOf:iso(start)}:null},
    partialStart:partial,hasGap:partial,observedData:true,
    coverage:{firstFreshAt:iso(start),lastFreshAt:iso(end-1000),coveredUntil:iso(end),maxGapMs:0},entry:buy,
    exit:entry!==null&&!unfilled&&exit!==null?order('CLOSE',exit,start+5000):null,
    settlement:winner===null?null:{status:'settled',identityFingerprint:identity.fingerprint,observedAt:iso(end+2000),resolutionTime:iso(end),settlementTime:iso(end+1000),
      value:winner==='YES'?'100.00':'99.00',winner,source:'robinhood-reported-settlement-value',derivation:'exact-about-at-or-above'}};
}
const shadow=(rounds,asOf=T+20*Q)=>({mode:'shadow',status:'completed',asOf:iso(asOf),rounds});
const evaluate=(rounds,extra={})=>evaluateResearch({shadow:shadow(rounds),...extra});

test('live research yields between bounded batches without changing evidence or economics',async()=>{
  const publicRecords=Array.from({length:24},(_,i)=>({type:'observation',at:iso(T+2000+i),evidenceReceivedAt:iso(T+2000+i),observation:observation(0,T+2000+i,30+i)}));
  publicRecords.push({type:'observation',at:'invalid',observation:null});
  const input={shadow:shadow([row(0)]),publicRecords},expected=evaluateResearch(input);
  let turns=0,active=true;const pulse=()=>{if(active){turns++;setImmediate(pulse);}};setImmediate(pulse);
  const pending=evaluateResearchAsync(input);
  input.publicRecords[0].observation.pairs[0].bid=99;
  const actual=await pending;active=false;
  assert.ok(turns>=3,'public collection gets event-loop turns during research');
  assert.deepEqual(actual,expected,'frozen original evidence and rejection counts are preserved');
  await assert.rejects(evaluateResearchAsync({shadow:{mode:'shadow',rounds:[],asOf:'invalid'}}),/invalid_research_input/);
});

test('trading fees and Jev expense remain separate, with skipped and unfilled costs charged once',()=>{
  const rows=[row(0),row(1,{entry:50,exit:null,winner:'NO'}),row(2,{entry:null}),row(3,{unfilled:true})];
  rows[0].netAfterAllCostsCents=999;rows[0].reportedProviderSpendCents=999;rows[0].privateCanary='PRIVATE_ACCOUNT';
  const report=evaluate(rows),{trading,jev,allIn,counts}=report.performance;
  assert.equal(trading.netCents,-38);assert.equal(jev.planningExpenseCents,8);assert.equal(allIn.netCents,-46);
  assert.equal(trading.calendarExpectancyCents,-9.5);assert.equal(trading.tradeExpectancyCents,-19);
  assert.equal(allIn.calendarExpectancyCents,-11.5);assert.equal(allIn.calendarNetPerCompletedTradeCents,-23);
  assert.deepEqual(counts,{filledEntries:2,completedTrades:2,settlementWins:1,settlementLosses:1,skippedCycles:1,unfilledCycles:1,unknownTradingCycles:0,missingCycles:0});
  assert.equal(report.comparators.noTradeSameJevCost.netCents,-8);assert.equal(report.comparators.holdSameOriginalEntry.netCents,-6);
  assert.equal(report.basis.billingAddedAgain,false);assert.equal(report.basis.actualAccountPnl,'unknown');assert.equal(report.profitabilityVerified,false);
  assert.doesNotMatch(JSON.stringify(report),/PRIVATE_ACCOUNT|privateCanary|reportedProviderSpend|999/);
});

test('calendar equity, drawdown and cash-profit volatility use all cycles with explicit units',()=>{
  const report=evaluate([row(0),row(1,{entry:50,exit:null,winner:'NO'}),row(2,{entry:null}),row(3,{unfilled:true})]);
  assert.deepEqual(report.performance.trading.cumulativeEquity.map(v=>v.valueCents),[16,-38,-38,-38]);
  assert.deepEqual(report.performance.allIn.cumulativeEquity.map(v=>v.valueCents),[14,-42,-44,-46]);
  assert.equal(report.performance.trading.maxDrawdownCents,54);assert.equal(report.performance.allIn.maxDrawdownCents,60);
  assert.equal(report.performance.trading.profitStdDevCentsPerCycle,30.61045573);
  assert.equal(report.performance.trading.returnVolatility,null);assert.equal(report.units.cash,'US cents');
});

test('partial and unresolved rows retain known trading results without inventing an official payout',()=>{
  const closed=row(0,{partial:true}),unresolved=row(1,{exit:null,winner:null}),unknownCost=row(2,{entry:null,running:null});
  unresolved.settlement={...row(1).settlement,source:'spot-price-guess'};
  const report=evaluate([closed,unresolved,unknownCost]);
  assert.equal(report.performance.trading.knownNetCents,16);assert.equal(report.performance.trading.netCents,null);
  assert.equal(report.performance.allIn.knownNetCents,14);assert.equal(report.performance.allIn.netCents,null);
  assert.equal(report.performance.counts.settlementWins,1);assert.equal(report.coverage.tenCycleComplete,false);
  assert.equal(report.performance.cycles[1].settlementEvidence,'unavailable_or_unverified');
  assert.equal(report.performance.trading.maxDrawdownCents,null);assert.equal(report.comparators.holdSameOriginalEntry.netCents,null);
});

test('future and late original orders are rejected, and conflicting bindings create unknown calendar slots',()=>{
  const future=row(0);future.entry.forecastInputAt=iso(T+2000);
  const late=row(1);late.entry.evidenceReceivedAt=iso(T+Q+2000);
  const after=row(2);after.at=iso(T+21*Q);
  const report=evaluate([future,late,after]);assert.equal(report.rejected.rounds,3);
  assert.equal(report.coverage.calendarCycles,3);assert.equal(report.performance.trading.netCents,null);
  const duplicate=structuredClone(row(0));duplicate.entry.limitCents=41;duplicate.entry.fill.priceCents=41;duplicate.entry.fill.quoteCents=41;
  const ambiguous=evaluate([row(0),duplicate]);assert.equal(ambiguous.rejected.ambiguousCycles,1);assert.equal(ambiguous.performance.counts.missingCycles,1);
  assert.throws(()=>evaluate([row(0),{...row(1),cohortId:hash('other'),id:hash([hash('other'),iso(T+Q)])}]),/ambiguous_cohort/);
});

test('MAE and MFE use only timestamped matching public bid marks during the original holding interval',()=>{
  const original=row(0),record=(at,bid,received=at)=>({type:'observation',at:iso(received),evidenceReceivedAt:iso(received),observation:observation(0,at,bid)});
  const records=[record(T+2000,30),record(T+3000,65),record(T+6000,90),record(T+4000,80,T+12000),record(T+Q+1,90)];
  const report=evaluate([original],{publicRecords:records}),excursion=report.excursions[0];
  assert.equal(excursion.maximumAdverseCents,10);assert.equal(excursion.maximumFavorableCents,25);assert.equal(excursion.sampleCount,2);
  assert.equal(excursion.continuousCoverageVerified,false);assert.equal(excursion.executionVerified,false);
  assert.equal(evaluate([original]).excursions[0].maximumAdverseCents,null);
  assert.equal(original.entry.fill.priceCents,40,'the entry is never moved to a later better price');
});

test('eight-cycle smoke evidence stays distinct from ten complete calendar quarters',()=>{
  const eight=evaluate(Array.from({length:8},(_,n)=>row(n))),ten=evaluate(Array.from({length:10},(_,n)=>row(n)));
  assert.equal(eight.coverage.eightCycleSmokeOnly,true);assert.equal(eight.coverage.tenCycleComplete,false);
  assert.equal(ten.coverage.tenCycleComplete,true);assert.equal(ten.performance.trading.netCents,160);
  assert.equal(ten.budgetHistory.sourceMode,'shadow_reference');assert.equal(ten.budgetHistory.feeScenario,null);assert.equal(ten.budgetHistory.actualExecutionVerified,false);
  assert.equal(ten.budgetHistory.cycles[0].referenceQuantity,1);assert.equal(ten.budgetHistory.cycles[0].entry.priceCents,40);
  assert.equal(eight.budgetHistory,null);
  assert.equal(ten.profitabilityVerified,false);assert.equal(ten.capitalScenarios.executionLimitsChanged,false);
  const missing=evaluate([row(0),row(2)]);assert.equal(missing.coverage.calendarCycles,3);assert.equal(missing.performance.counts.missingCycles,1);
});

test('blocked archives, later evaluation clocks and actual execution records never pass completeness gates',()=>{
  const rounds=Array.from({length:10},(_,n)=>row(n)),blocked=evaluateResearch({shadow:{...shadow(rounds),status:'blocked'}});
  assert.equal(blocked.coverage.tenCycleComplete,false);assert.equal(blocked.performance.trading.knownNetCents,160);
  assert.throws(()=>evaluateResearch({shadow:shadow(rounds),asOf:iso(T+21*Q)}),/invalid_research_input/);
  const actual=row(0);actual.entry.exactLiveSubmission=true;
  const rejected=evaluate([actual]);assert.equal(rejected.rejected.rounds,1);assert.equal(rejected.performance.trading.netCents,null);
});

test('the primary trading-fee gate remains independent of unknown Jev development expense',()=>{
  const rows=Array.from({length:10},(_,n)=>row(n,{running:null})),report=evaluate(rows);
  assert.equal(report.coverage.tenTradingCycleComplete,true);assert.equal(report.coverage.tenAllInCycleComplete,false);
  assert.equal(report.performance.trading.netCents,160);assert.equal(report.performance.jev.planningExpenseCents,null);
  assert.equal(report.performance.allIn.netCents,null);assert.equal(report.budgetHistory,null);
});

test('unbound skipped rows retain costs but cannot establish complete ten-cycle market coverage',()=>{
  const rows=Array.from({length:10},(_,n)=>({...row(n,{entry:null,winner:null}),identity:null})),report=evaluate(rows);
  assert.equal(report.performance.trading.netCents,0);assert.equal(report.performance.allIn.netCents,-20);
  assert.equal(report.coverage.coverageComplete,false);assert.equal(report.coverage.tenTradingCycleComplete,false);
  assert.equal(report.coverage.tenCycleComplete,false);assert.equal(report.budgetHistory,null);
});

test('funding history retains an unfilled original 90-cent bid before later cheaper profitable entries',()=>{
  const rows=Array.from({length:10},(_,n)=>row(n,n===0?{entry:90,unfilled:true}:{entry:10,exit:20}));
  const report=evaluate(rows),history=report.budgetHistory;
  assert.equal(history.cycles[0].filled,false);assert.equal(history.cycles[0].entry.priceCents,90);
  assert.equal(history.cycles[0].entry.at,rows[0].entry.preparedAt);assert.equal(history.cycles[0].entry.priceObservedAt,rows[0].entry.quoteSourceAt);
  const schedule={tier:'non_gold',venue:'kalshi'},feeScenario={schedule,settlementFeeCentsPerContract:0};
  const comparison=ResearchReview.budgetComparison({history,feeScenario},T+20*Q);
  assert.equal(comparison.status,'conditional_replay');assert.equal(comparison.budgets[0].maximumAffordableContracts,1);
  assert.equal(90*6+ResearchReview.estimateOrderFees({priceCents:90,quantity:6,schedule}).amountCents,552);
  assert.equal(report.capitalScenarios.stakeDollars.length,100);assert.equal(report.capitalScenarios.stakeDollars.at(-1),100);
});

function manifest(overrides={}){return freezeHoldout({frozenAt:iso(T+2*Q-1000),trainingEnd:iso(T+Q+10000),evaluationStart:iso(T+2*Q),evaluationEnd:iso(T+4*Q),
  trainingRoundIds:[row(0).id],ruleFingerprint:hash('rules'),inputFingerprint:hash('input-contract'),costFingerprint:hash('costs'),regimeDefinitionFingerprint:hash('regimes'),...overrides});}
const fingerprints={rule:hash('rules'),input:hash('input-contract'),cost:hash('costs')};
test('a hash-bound manifest separates training and evaluation and rejects altered or leaking freezes',()=>{
  const frozen=manifest(),rounds=Array.from({length:4},(_,n)=>row(n)),report=evaluate(rounds,{holdoutManifest:frozen,fingerprints});
  assert.equal(Object.isFrozen(frozen),true);assert.equal(report.holdout.status,'completed_declared_holdout');assert.equal(report.coverage.calendarCycles,2);
  assert.deepEqual(report.performance.cycles.map(r=>r.roundId),[row(2).id,row(3).id]);
  assert.equal(report.holdout.trainedOrFitted,false);assert.equal(report.holdout.timestampIndependentlyVerified,false);
  for(const invalid of [{...frozen,costFingerprint:hash('changed')},manifest({trainingRoundIds:[row(2).id]}),manifest({trainingEnd:iso(T+Q-1)})]){
    const bad=evaluate(rounds,{holdoutManifest:invalid,fingerprints});assert.equal(bad.holdout.status,'invalid_or_leaking_manifest');
    assert.equal(bad.coverage.calendarCycles,0);assert.equal(bad.performance.trading.netCents,null);
  }
  assert.throws(()=>manifest({frozenAt:iso(T+2*Q)}),/invalid_holdout_manifest/);
});

test('regimes require the frozen definition and labels known before the original decision',()=>{
  const frozen=manifest(),rounds=Array.from({length:4},(_,n)=>row(n));
  const label=(n,name,at=T+n*Q)=>({roundId:row(n).id,label:name,observedAt:iso(at),receivedAt:iso(at),definitionFingerprint:hash('regimes')});
  const good=evaluate(rounds,{holdoutManifest:frozen,fingerprints,regimeLabels:[label(2,'low_volatility'),label(3,'high_volatility')]});
  assert.equal(good.holdout.multipleRegimesObserved,true);assert.equal(good.holdout.incrementalJevSkillVerified,false);
  const bad=evaluate(rounds,{holdoutManifest:frozen,fingerprints,regimeLabels:[label(2,'trend_up',T+2*Q+2000),{...label(3,'range'),definitionFingerprint:hash('new')}]});
  assert.equal(bad.holdout.multipleRegimesObserved,false);assert.equal(bad.rejected.regimeLabels,2);assert.equal(bad.holdout.regimes[0].label,'unknown');
});

test('the real public shadow export flows through the adapter without private state or another Jev charge',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pmai-research-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));let now=T+1000;
  const ledger=createShadowLedger({filePath:path.join(dir,'public.shadow.jsonl'),now:()=>now});
  function input(at,bid,p=.84){const o=observation(0,at,bid),spot={price:'$101.00',observedAt:iso(at),sourceStatus:'fresh',lastReadAt:iso(at),lastSourceUpdateAt:iso(at)};
    return {observation:o,spot,observerRunning:true,jevRunning:true,sessionId:'synthetic',sessionDeadline:iso(T+Q),
      decisionCosts:{runningCostPerRoundCents:2,settlementFeeCents:2},runningCostEstimate:{status:'assumed',value:2,source:'user-baseline-per-round',roundStart:iso(T),asOf:iso(T)},
      forecast:{kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',modelAction:p<.5?'WAIT':'YES',probabilityYes:p,strength:8,
        inputObservation:{...o,spotContext:spot},inputAsOf:iso(at),expiresAt:iso(at+5000),roundKey:o.roundKey,inputFingerprint:P.marketFingerprint(o,spot)},privateReply:{holdings:'PRIVATE_CANARY'}};}
  ledger.observe(input(now,59));now+=1000;ledger.observe(input(now,58));now+=1000;ledger.observe(input(now,75,.1));
  now=T+Q+2000;const archived=ledger.export(now),result=evaluateResearch({shadow:archived});
  assert.equal(result.performance.trading.netCents,11);assert.equal(result.performance.jev.planningExpenseCents,2);assert.equal(result.performance.allIn.netCents,9);
  assert.equal(result.coverage.partialCycles,1);assert.equal(result.profitabilityVerified,false);assert.doesNotMatch(JSON.stringify(result),/PRIVATE_CANARY|holdings|privateReply/);ledger.close();
});


test('VR2 compatibility evaluates known policy cohorts separately and rejects unknown policy identities',()=>{
  for(const id of ['price-aware-action-v1','ev-entry-action-v2','ev-entry-action-v3']){
    const original=row(0);original.policy.id=id;const saved=JSON.stringify(original),result=evaluate([original]);
    assert.equal(result.rejected.rounds,0);assert.equal(result.basis.policyId,id);assert.equal(result.basis.policyVersion,1);
    assert.equal(JSON.stringify(original),saved);assert.equal(result.performance.trading.netCents,16);
  }
  for(const [id,version]of [['unknown-future-policy',1],['ev-entry-action-v2',2]]){
    const r=row(0);Object.assign(r.policy,{id,version});assert.equal(evaluate([r]).rejected.rounds,1);
  }
  const a=row(0),b=row(1);a.policy.id='ev-entry-action-v2';b.policy.id='ev-entry-action-v3';assert.throws(()=>evaluate([a,b]),/ambiguous_policy/);
});
