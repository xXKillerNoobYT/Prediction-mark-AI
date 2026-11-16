'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const R=require('../extension/research-review.js'),P=require('../extension/public-records.js'),M=require('../extension/market.js'),E=require('../extension/estimate.js');
const T=Date.parse('2026-11-14T23:34:00Z'),iso=value=>new Date(value).toISOString();
const schedule={tier:'non_gold',venue:'kalshi'};
function fixture(){
  const title='BTC 15 min · 6:30–6:45 PM EST';
  const about="Will the price of Bitcoin be at or above the $100.00 target price? If the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:45 PM EST on Nov 14, 2026 is at least the simple average of the sixty seconds of CF Benchmarks' BRTI before 6:30 PM EST on November 14, 2026, then the market resolves to Yes.";
  const terms=M.parseAbout(about,title,null),health={sourceStatus:'fresh',lastReadAt:iso(T),lastSourceUpdateAt:iso(T)};
  const spot={price:'$101.00',observedAt:iso(T),...health};
  const observation=P.sanitizeObservation({sourceUrl:'https://robinhood.com/events/research-fixture',title,terms,window:terms.window,observedAt:iso(T),sourceHealth:health,
    pairs:[{side:'YES',threshold:'100.00',condition:'or above',bid:40,ask:41},{side:'NO',threshold:'100.00',condition:'or above',bid:58,ask:59}]});
  const forecast={kind:'uncalibrated',method:'jev-noul-v1',model:'typesafe/jev-1.14',probabilityYes:.7,strength:8,
    inputObservation:{...observation,spotContext:spot},inputAsOf:iso(T),expiresAt:iso(T+30000),roundKey:observation.roundKey};
  return {observation,spot,forecast,assumptions:{jevExpenseCents:2,fees:{schedule,settlementFeeCentsPerContract:0},sides:{YES:{targetPriceCents:60,stopPriceCents:20,
    expiryProbabilityYes:.6,entryFillProbability:.5,exitProbabilities:{target:.5,stop:.25,expiry:.25}}}}};
}
const fee=(priceCents,quantity=1,extra={})=>R.estimateOrderFees({priceCents,quantity,schedule,...extra});
function history(){
  const end=Math.floor(T/900000)*900000;
  return {schemaVersion:'research-history/v1',asOf:iso(T),sourceMode:'shadow_reference',minimumCycles:10,
    feeScenario:{schedule,settlementFeeCentsPerContract:0},cycles:Array.from({length:10},(_,i)=>{
      const start=end-(10-i)*900000;
      return {roundId:'recorded-'+i,start:iso(start),end:iso(start+900000),coverageComplete:true,referenceQuantity:1,modeledFill:true,filled:true,
        entry:{side:'YES',priceCents:45,at:iso(start+1000),priceObservedAt:iso(start+500)},exit:null,
        settlement:{winner:i<4?'NO':'YES',observedAt:iso(start+901000)},jevExpenseCents:2};
    })};
}

test('official schedule rounds commission per order and adds venue fees without inferring account tier',()=>{
  assert.equal(fee(40).amountCents,4);assert.equal(fee(50).amountCents,4);
  assert.equal(fee(40,2).amountCents,7,'two contracts are one rounded commission, not two rounded orders');
  assert.equal(fee(40,1,{schedule:{tier:'gold',venue:'kalshi'}}).amountCents,3);
  assert.equal(fee(6.1).amountCents,2);assert.equal(fee(45,100).amountCents,348);
  for(const value of [{venue:'kalshi'},{tier:'non_gold'},{tier:'non_gold',venue:'unknown'}])assert.equal(fee(40,1,{schedule:value}).amountCents,null);
  assert.equal(fee(40,1,{schedule:{tier:'non_gold',venue:'other',exchangeFeeVerified:true,exchangeFeeCentsPerContract:2}}).amountCents,5);
});

test('native verified review wins only for its exact current contract price quantity action and side',()=>{
  const nativeReview={verified:true,quantity:1,limitCents:40,feesCents:9,side:'YES',action:'BUY',contractFingerprint:'same',observedAt:iso(T)};
  const args={nativeReview,asOf:iso(T),side:'YES',action:'BUY',contractFingerprint:'same',declaredFeeCentsPerContract:2};
  assert.equal(fee(40,1,args).amountCents,9);assert.equal(fee(40,1,args).actual,false,'review is not a confirmed fill fee');
  for(const changes of [{side:'NO'},{action:'CLOSE'},{contractFingerprint:'other'},{asOf:iso(T+5000)}])assert.equal(fee(40,1,{...args,...changes}).amountCents,4);
  assert.equal(fee(40,2,args).amountCents,7,'a one-contract review is not multiplied to price another quantity');
  assert.equal(fee(40,1,{nativeReview:{verified:true,quantity:1,limitCents:40,feesCents:9,observedAt:iso(T)},asOf:iso(T)}).amountCents,4,
    'missing contract/side/action does not establish native binding');
});

test('declared fee assumptions preserve explicit zero and fractional cents; unknown is never zero',()=>{
  for(const amount of [0,.02,2])assert.equal(fee(40,3,{schedule:null,declaredFeeCentsPerContract:amount}).amountCents,3*amount);
  assert.equal(fee(40,1,{schedule:null}).amountCents,null);
  for(const bad of [-1,NaN,Infinity,'40'])assert.equal(fee(bad).amountCents,null);
});

test('entry target stop expiry and unfilled paths use trading fees first with fixed Jev expense separate',()=>{
  const plan=R.buildReview(fixture(),T),side=plan.sides.YES;
  assert.equal(plan.status,'ready_for_review');assert.equal(plan.primaryEconomics,'trading_fees_only');
  assert.equal(side.holdToSettlement.netTradingPnlCents,26);assert.equal(side.holdToSettlement.netAfterJevCents,24);
  assert.equal(side.executedTarget.netTradingPnlCents,12);assert.equal(side.executedStop.netTradingPnlCents,-27);
  assert.equal(side.neitherExitExecutes.netTradingPnlCents,16);assert.equal(side.conditionalFilledPlan.netTradingPnlCents,3.25);
  assert.equal(side.wholePlan.netTradingPnlCents,1.625);assert.equal(side.wholePlan.netAfterJevCents,-.375);
  assert.equal(side.entryUnfilled.netTradingPnlCents,0);assert.equal(side.entryUnfilled.netAfterJevCents,-2);
  assert.equal(side.risk.minimumEntryCapitalCents,44);assert.equal(side.risk.maximumSettlementLossCents,44);
  assert.equal(side.risk.plannedStopLossCents,27);assert.equal(side.risk.maximumLossAfterJevCents,46);
  assert.equal(side.executedTarget.proposed,true);assert.equal(side.executedTarget.executionGuaranteed,false);
});

test('no target execution probability conditional expiry probability or cost is invented',()=>{
  const input=fixture();input.assumptions.sides.YES={};input.assumptions.fees={};
  const side=R.buildReview(input,T).sides.YES;
  assert.equal(side.executedTarget.priceCents,null);assert.equal(side.executedStop.priceCents,null);
  assert.equal(side.exitProbabilities,null);assert.equal(side.entryFillProbability,null);assert.equal(side.neitherExitExecutes.settlementProbability,null);
  assert.equal(side.conditionalFilledPlan.netTradingPnlCents,null);assert.equal(side.holdToSettlement.netTradingPnlCents,null);
  assert.equal(side.risk.maximumSettlementLossCents,null);assert.equal(side.risk.minimumEntryCapitalCents,null);
});

test('confirmed trade costs remain distinct from review estimates and maximum loss covers expensive configured exits',()=>{
  const input=fixture(),fingerprint=P.contractFingerprint(input.observation);
  input.privateFacts={observedAt:iso(T),binding:{roundKey:input.observation.roundKey,sourceUrl:input.observation.sourceUrl,
    contractFingerprint:fingerprint,side:'YES',mode:'CLOSE'},ticket:{verified:true,quantity:1,limitCents:40,feesCents:100},
    confirmedTradeCosts:{verified:true,side:'YES',quantity:1,roundKey:input.observation.roundKey,contractFingerprint:fingerprint,
      openingFeeCents:5,closingFeeCents:100,settlementFeeCents:0,orderId:'PRIVATE_CANARY'}};
  const side=R.buildReview(input,T).sides.YES;
  assert.equal(side.currentClose.fee.amountCents,100);assert.equal(side.currentClose.fee.actual,false);
  assert.equal(side.actualTradeCosts.totalFeeCents,105);assert.equal(side.actualTradeCosts.status,'confirmed_fill_evidence');
  assert.equal(side.risk.maximumSettlementLossCents,44);assert.equal(side.risk.maximumConfiguredPlanLossCents,104);
  assert.equal(side.risk.maximumLossAfterJevCents,106);assert.equal(side.risk.guaranteed,false);
  assert.doesNotMatch(JSON.stringify(side),/PRIVATE_CANARY|orderId/);
});

test('no-exit branch remains present and unknown even if the unconditional Jev forecast is confident',()=>{
  const input=fixture();delete input.assumptions.sides.YES.expiryProbabilityYes;
  assert.equal(R.buildReview(input,T).sides.YES.conditionalFilledPlan.netTradingPnlCents,null);
  input.assumptions.sides.YES.exitProbabilities={target:1,stop:0,expiry:0};
  assert.equal(R.buildReview(input,T).sides.YES.conditionalFilledPlan.netTradingPnlCents,12);
  input.assumptions.sides.YES.exitProbabilities={target:.9,stop:.9,expiry:0};
  assert.equal(R.buildReview(input,T).sides.YES.exitProbabilities,null);
});

test('the bid entry and actual bid exit already account for spread without a second subtraction',()=>{
  const input=fixture(),o=input.observation;
  input.proposals={sides:{YES:[{action:'BUY',side:'YES',roundKey:o.roundKey,sourceUrl:o.sourceUrl,contractFingerprint:P.contractFingerprint(o),quantity:1,limits:{recommendedCents:41}}]}};
  const side=R.buildReview(input,T).sides.YES;
  assert.equal(side.spreadCents,1);assert.equal(side.entryPriceCents,41);assert.equal(side.currentClose.netTradingPnlCents,-9);
  input.proposals.sides.YES[0].roundKey='foreign';assert.equal(R.buildReview(input,T).sides.YES.entryPriceCents,40);
});

test('per-order rounding can make one contract zero-edge and larger conditional quantity positive',()=>{
  const args={entryPriceCents:45,p:.49,fees:{schedule},settlementFeeCentsPerContract:0,runningCostCents:2};
  const one=R.evaluateQuantity({...args,n:1}),hundred=R.evaluateQuantity({...args,n:100});
  assert.equal(one.netTradingPnlCents,0);assert.equal(hundred.netTradingPnlCents,52);assert.equal(hundred.netAfterJevCents,50);
  assert.equal(hundred.jevExpenseCents,2,'fixed cycle allocation is not multiplied by quantity');
  assert.equal(R.evaluateQuantity({...args,n:100,p:.48}).netTradingPnlCents,-48,'negative underlying edge persists');
});

test('all one hundred budget rows stay unavailable without scalable recorded history',()=>{
  const input=fixture();input.history={schemaVersion:'research-evaluation/v1',mode:'shadow-research',coverage:{tenCycleComplete:true},performance:{trading:{netCents:1000}}};
  const plan=R.buildReview(input,T),scaling=plan.budgetComparison;
  assert.equal(scaling.status,'unavailable');assert.equal(scaling.budgets.length,100);
  assert.deepEqual(scaling.budgets.map(row=>row.budgetCents),Array.from({length:100},(_,i)=>(i+1)*100));
  assert.ok(scaling.budgets.every(row=>row.maximumAffordableContracts===null&&row.netTradingPnlCents===null));
  assert.equal(scaling.perRoundBudgets.length,100);assert.ok(scaling.perRoundBudgets.every(row=>row.quantity===null&&row.netTradingPnlCents===null));
  assert.equal(scaling.minimumPerRoundBudgetCoverJevCents,null);
  assert.equal(scaling.minimumContractsCoverJev,null);assert.equal(plan.sides.YES.quantity,1);assert.equal(plan.profitabilityVerified,false);
});

test('valid ten-cycle history drives all dollar budgets with exact fees sequential capital and fixed Jev cost',()=>{
  const result=R.budgetComparison({history:history()},T);
  assert.equal(result.status,'conditional_replay');assert.equal(result.budgets.length,100);assert.equal(result.calendarCycles,10);
  assert.equal(result.reference.netTradingPnlCents,110);assert.equal(result.reference.jevExpenseCents,20);assert.equal(result.reference.netAfterJevCents,90);
  assert.equal(result.reference.minimumStartingTradingCapitalCents,245,'four losses precede the fifth entry');
  assert.equal(result.minimumFundedBudgetCents,300);assert.equal(result.minimumContractsCoverJev,1);
  assert.equal(result.budgets[0].status,'insufficient_capital_for_recorded_path');assert.equal(result.budgets[1].status,'insufficient_capital_for_recorded_path');
  const ten=result.budgets[9];assert.equal(ten.budgetCents,1000);assert.equal(ten.quantity,4);assert.equal(ten.minimumStartingTradingCapitalCents,970);
  assert.equal(ten.netTradingPnlCents,460);assert.equal(ten.netAfterJevCents,440);assert.equal(ten.jevExpenseCents,20);
  assert.equal(result.profitabilityVerified,false);assert.equal(result.sourceMode,'shadow_reference');assert.equal(result.reference.cycles.length,10);
});

test('per-round entry budgets are separate from starting-pool budgets with literal rounded-fee funding math',()=>{
  const result=R.budgetComparison({history:history()},T);
  assert.equal(result.perRoundBudgets.length,100);assert.deepEqual(result.perRoundBudgets.map(row=>row.budgetCents),Array.from({length:100},(_,i)=>(i+1)*100));
  const one=result.perRoundBudgets[0],ten=result.perRoundBudgets[9];
  assert.equal(one.quantity,2);assert.deepEqual(one.quantityRange,{minimum:2,maximum:2});assert.equal(one.maximumEntrySpendCents,97);
  assert.equal(one.minimumStartingTradingCapitalCents,485);assert.equal(one.noCreditReuseCapitalCents,970);
  assert.equal(one.netTradingPnlCents,230);assert.equal(one.jevExpenseCents,20);assert.equal(one.netAfterJevCents,210);
  assert.equal(ten.quantity,20);assert.equal(ten.maximumEntrySpendCents,970);assert.equal(ten.minimumStartingTradingCapitalCents,4850);
  assert.equal(ten.noCreditReuseCapitalCents,9700);assert.equal(ten.netTradingPnlCents,2300);assert.equal(ten.netAfterJevCents,2280);
  assert.equal(result.budgets[9].quantity,4,'the unchanged starting-pool calculator is a different constraint');
  assert.equal(result.minimumPerRoundBudgetCoverJevCents,100);assert.equal(result.minimumPerRoundStartingPoolCoverJevCents,485);
  assert.equal(ten.cashCreditAvailability,'assumed_before_next_entry_not_verified');assert.equal(result.profitabilityVerified,false);
});

test('per-round budgets size each original price separately and retain unfilled attempts and fixed development cost',()=>{
  const h=history();h.cycles[0].entry.priceCents=90;h.cycles[0].filled=false;h.cycles[0].modeledFill=false;h.cycles[0].settlement=null;
  const result=R.budgetComparison({history:h},T),one=result.perRoundBudgets[0];
  assert.deepEqual(one.quantityRange,{minimum:1,maximum:2});assert.equal(one.quantity,null);assert.equal(one.quantitiesByRound[0],1);
  assert.ok(one.quantitiesByRound.slice(1).every(n=>n===2));assert.equal(one.unfilledRounds,1);assert.equal(one.filledRounds,9);
  assert.equal(one.netTradingPnlCents,327);assert.equal(one.netAfterJevCents,307);assert.equal(one.jevExpenseCents,20);
  assert.equal(one.noCreditReuseCapitalCents,965,'unfilled original 90-cent bid still reserves 92 cents; nine later entries reserve 97 each');
  for(const row of h.cycles){row.entry.priceCents=99;row.filled=false;row.modeledFill=false;row.settlement=null;}
  const unaffordable=R.budgetComparison({history:h},T).perRoundBudgets[0];
  assert.equal(unaffordable.quantity,0);assert.equal(unaffordable.skippedRounds,10);assert.equal(unaffordable.netTradingPnlCents,0);
  assert.equal(unaffordable.minimumStartingTradingCapitalCents,0);assert.equal(unaffordable.netAfterJevCents,-20);
});

test('per-round exit fee reserves and no-credit pool are separate from the opening stake',()=>{
  const h=history();for(const row of h.cycles){row.entry.priceCents=40;row.exit={priceCents:60,at:iso(Date.parse(row.start)+10000),priceObservedAt:iso(Date.parse(row.start)+9500)};row.settlement=null;}
  const one=R.budgetComparison({history:h},T).perRoundBudgets[0];
  assert.equal(one.quantity,2);assert.equal(one.maximumEntrySpendCents,87);assert.equal(one.exitFeeReserveCents,7);
  assert.equal(one.minimumStartingTradingCapitalCents,94);assert.equal(one.noCreditReuseCapitalCents,940);
  assert.equal(one.netTradingPnlCents,260);assert.equal(one.netAfterJevCents,240);
});

test('history replay retains negative and unfilled cycles and recomputes close-order commission',()=>{
  const h=history();h.cycles[0].filled=false;h.cycles[0].modeledFill=false;h.cycles[0].settlement=null;
  const result=R.budgetComparison({history:h},T);
  assert.equal(result.reference.cycles[0].netTradingPnlCents,0);assert.equal(result.reference.cycles[0].netAfterJevCents,-2);
  assert.equal(result.reference.cycles[1].netTradingPnlCents,-49);assert.equal(result.reference.netTradingPnlCents,159);
  h.cycles[9].exit={priceCents:60,at:iso(Date.parse(h.cycles[9].start)+10000),priceObservedAt:iso(Date.parse(h.cycles[9].start)+9500)};h.cycles[9].settlement=null;
  const closed=R.budgetComparison({history:h},T);assert.equal(closed.reference.cycles[9].netTradingPnlCents,7);
  assert.equal(closed.reference.cycles[9].terminalFeeCents,4);
});

test('missing future conflicting incomplete or nonconsecutive history never unlocks the calculator',()=>{
  for(const mutate of [h=>h.cycles.pop(),h=>h.cycles[0].coverageComplete=false,h=>h.cycles[1].start=h.cycles[0].start,
    h=>h.cycles[0].referenceQuantity=2,h=>h.cycles[0].entry.priceObservedAt=iso(T+1),h=>h.cycles[0].settlement.observedAt=iso(T+1),
    h=>h.cycles[0].jevExpenseCents=null,h=>h.feeScenario=null,h=>h.cycles[1].roundId=h.cycles[0].roundId]){
    const h=history();mutate(h);const result=R.budgetComparison({history:h},T);
    assert.equal(result.status,'unavailable');assert.ok(result.budgets.every(row=>row.netTradingPnlCents===null));
    assert.equal(result.perRoundBudgets.length,100);assert.ok(result.perRoundBudgets.every(row=>row.netTradingPnlCents===null));
  }
  const h=history();h.feeScenario=null;
  assert.equal(R.budgetComparison({history:h,feeScenario:{schedule,settlementFeeCentsPerContract:0}},T).status,'conditional_replay');
});

test('negative historical trading results are retained and cannot manufacture a Jev break-even budget',()=>{
  const h=history();for(const row of h.cycles)row.settlement.winner='NO';
  const result=R.budgetComparison({history:h},T);
  assert.equal(result.reference.netTradingPnlCents,-490);assert.equal(result.minimumContractsCoverJev,null);assert.equal(result.minimumFundedBudgetCents,null);
  assert.ok(result.budgets.filter(row=>row.status==='conditional_replay').every(row=>row.netTradingPnlCents<0));
  assert.ok(result.perRoundBudgets.every(row=>row.netTradingPnlCents<0));assert.equal(result.minimumPerRoundBudgetCoverJevCents,null);
});

test('the history calculator detects a commission-rounding sign change without claiming historical calibration',()=>{
  const h=history();for(const [i,row]of h.cycles.entries()){row.entry.priceCents=46;row.settlement.winner=i<5?'NO':'YES';}
  const value=R.budgetComparison({history:h},T);
  assert.equal(value.reference.netTradingPnlCents,0);assert.equal(value.roundingChangesTradingEdgeSign,true);
  assert.equal(value.minimumContractsCoverJev,4);assert.equal(value.minimumStartingCapitalCoverJevCents,1188);
  assert.equal(value.minimumFundedBudgetCents,1200);assert.equal(value.profitabilityVerified,false);
});

test('plans are deeply frozen detached and unchanged by later outcomes or caller mutation',()=>{
  const input=fixture(),before=JSON.stringify(input),plan=R.buildReview(input,T),original=JSON.stringify(plan);
  assert.equal(JSON.stringify(input),before);assert.ok(Object.isFrozen(plan.sides.YES.executedTarget.fee));
  input.assumptions.sides.YES.targetPriceCents=99;input.forecast.probabilityYes=.1;input.laterOutcome={winner:'YES'};
  assert.equal(JSON.stringify(plan),original);assert.throws(()=>{plan.sides.YES.quantity=2;},TypeError);
});

test('contract identity price clock source forecast and fee changes invalidate a frozen plan',()=>{
  const input=fixture(),plan=R.buildReview(input,T);assert.equal(R.validatePlan(plan,input,T).valid,true);
  assert.equal(R.validatePlan(plan,input,T-1).valid,false);assert.equal(R.validatePlan(plan,input,T+5000).valid,false);
  for(const mutate of [x=>x.observation.sourceUrl='https://robinhood.com/events/other',x=>x.spot.price='$102.00',
    x=>x.spot.sourceStatus='stale',x=>x.observation.sourceHealth.sourceStatus='stale',x=>x.forecast.inputAsOf=iso(T+1),x=>x.forecast.probabilityYes=.6,
    x=>x.assumptions.sides.YES.targetPriceCents=70,x=>x.assumptions.fees.schedule={tier:'gold',venue:'kalshi'}]){
    const changed=structuredClone(input);mutate(changed);assert.equal(R.validatePlan(plan,changed,T).valid,false);
  }
  const future=fixture();future.forecast.inputAsOf=iso(T+1);assert.equal(R.buildReview(future,T).status,'incomplete');
  assert.equal(R.validatePlan({...plan,expiresAt:'invalid'},input,T).valid,false);
});

test('opposing challenges are deterministic facts with clear provenance and no extra model opinion',()=>{
  const input=fixture();input.decisionMath={roundKey:input.observation.roundKey,asOf:iso(T),round:{secondsToCutoff:660,relation:'above',gapUsd:1},movement:{status:'insufficient_coverage',coverage:{coveredSeconds:5}}};
  const review=R.buildReview(input,T);assert.match(review.challenge.provenance,/not_independent_model_opinion/);
  assert.equal(review.challenge.items.find(row=>row.code==='time_and_swing').fact.coveredSeconds,5);
  input.decisionMath.asOf=iso(T+1);assert.equal(R.buildReview(input,T).challenge.items.find(row=>row.code==='time_and_swing').fact,null);
});

test('the browser build is pure and strips unrelated private fields from the returned review',()=>{
  const context={PublicRecords:P,Estimates:E};vm.runInNewContext(fs.readFileSync(require.resolve('../extension/research-review.js'),'utf8'),context);
  const input=fixture();input.privateFacts={credential:'PRIVATE_CANARY',position:{balance:'PRIVATE_CANARY'}};
  const result=context.ResearchReview.buildReview(input,T);assert.equal(result.executionEnabled,false);
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE_CANARY|credential|balance/);
  assert.equal(JSON.stringify(result),JSON.stringify(R.buildReview(input,T)));
});

test('public frozen plans ignore private proposals fees holdings and history before computation',()=>{
  const input=fixture(),fingerprint=P.contractFingerprint(input.observation);
  const original=R.buildPublicPlan(input,T);
  input.privateFacts={credential:'PRIVATE_CANARY',observedAt:iso(T),binding:{roundKey:input.observation.roundKey,
    contractFingerprint:fingerprint,sourceUrl:input.observation.sourceUrl,side:'YES',mode:'BUY'},
    ticket:{verified:true,quantity:1,limitCents:40,feesCents:123}};
  input.proposals={sides:{YES:[{action:'BUY_MORE',side:'YES',roundKey:input.observation.roundKey,contractFingerprint:fingerprint,
    sourceUrl:input.observation.sourceUrl,quantity:123,limits:{recommendedCents:1}}]}};
  input.history=history();
  const publicPlan=R.buildPublicPlan(input,T);
  assert.equal(JSON.stringify(publicPlan),JSON.stringify(original));assert.equal(publicPlan.schemaVersion,'research-public-plan/v1');
  assert.equal(publicPlan.sides.YES.quantity,1);assert.equal('actualTradeCosts' in publicPlan.sides.YES,false);
  assert.equal(R.validatePlan(publicPlan,input,T).valid,true);
  assert.equal('budgetComparison' in publicPlan,false);assert.doesNotMatch(JSON.stringify(publicPlan),/PRIVATE_CANARY|credential|ticket|holdings/);
});

test('public challenges never copy nested objects prototypes or unrecognized enum values',()=>{
  const input=fixture(),poison=Object.assign(Object.create({inherited:'PRIVATE_SYNTHETIC'}),{privateCanary:'PRIVATE_SYNTHETIC'});
  input.decisionMath={roundKey:input.observation.roundKey,asOf:iso(T),round:{secondsToCutoff:poison,relation:poison,gapUsd:poison},
    movement:{status:poison,coverage:{coveredSeconds:poison}}};
  const plan=R.buildPublicPlan(input,T),fact=plan.challenge.items.find(row=>row.code==='time_and_swing').fact;
  assert.doesNotMatch(JSON.stringify(plan),/PRIVATE_SYNTHETIC|privateCanary|inherited/);
  assert.equal(fact.secondsToCutoff,null);assert.equal(fact.gapUsd,null);assert.equal(fact.coveredSeconds,null);
  assert.equal(fact.relation,'unknown');assert.equal(fact.movementStatus,'unknown');
});

test('current validation requires the same available forecast even for a frozen public plan',()=>{
  const input=fixture(),review=R.buildReview(input,T),publicPlan=R.buildPublicPlan(input,T),changed=structuredClone(input);
  delete changed.forecast;
  assert.equal(R.validatePlan(review,changed,T).valid,false);assert.equal(R.validatePlan(publicPlan,changed,T).valid,false);
  for(const mutate of [x=>x.forecast.inputHash='a'.repeat(64),x=>x.forecast.modelAction='WAIT',x=>delete x.assumptions]){
    const updated=structuredClone(input);mutate(updated);assert.equal(R.validatePlan(review,updated,T).valid,false);
  }
});

test('private fee and proposal evidence can change without changing public prices and still invalidate the current review',()=>{
  const input=fixture(),o=input.observation,fp=P.contractFingerprint(o);
  input.privateFacts={observedAt:iso(T),binding:{roundKey:o.roundKey,sourceUrl:o.sourceUrl,contractFingerprint:fp,side:'YES',mode:'BUY'},
    ticket:{verified:true,quantity:1,limitCents:40,feesCents:4}};
  input.proposals={sides:{YES:[{action:'BUY',side:'YES',roundKey:o.roundKey,sourceUrl:o.sourceUrl,contractFingerprint:fp,quantity:1,limits:{recommendedCents:40}}]}};
  const plan=R.buildReview(input,T);assert.equal(R.validatePlan(plan,input,T).valid,true);
  for(const mutate of [x=>x.privateFacts.ticket.feesCents=100,x=>delete x.privateFacts,x=>x.proposals.sides.YES[0].quantity=2,
    x=>x.proposals.sides.YES[0].limits.recommendedCents=39]){
    const changed=structuredClone(input);mutate(changed);assert.equal(R.validatePlan(plan,changed,T).valid,false);
  }
  assert.doesNotMatch(JSON.stringify(plan.binding),/native|ticket|private|feesCents/);
});

test('the original event source clock caps plan expiry without renewing from a later read',()=>{
  const input=fixture();input.observation.sourceHealth.lastSourceUpdateAt=iso(T-4999);
  const plan=R.buildPublicPlan(input,T);
  assert.equal(plan.status,'ready_for_review');assert.equal(plan.expiresAt,iso(T+1));
  assert.equal(R.validatePlan(plan,input,T).valid,true);assert.equal(R.validatePlan(plan,input,T+1).valid,false);
});

test('empty or missing source inputs produce an incomplete public plan without private binding access',()=>{
  for(const input of [{},{observation:null,spot:null,forecast:null,decisionMath:null,
    assumptions:{jevExpenseCents:null,fees:{openingFeeCentsPerContract:2,closingFeeCentsPerContract:2,settlementFeeCentsPerContract:null}}}]){
    assert.equal(R.buildPublicPlan(input,T).status,'incomplete');assert.equal(R.buildReview(input,T).status,'incomplete');
  }
});
