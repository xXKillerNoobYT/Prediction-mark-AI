'use strict';

const Public=require('../extension/public-records.js');
const SIDES=['YES','NO'],LOOKBACK_MS=3600000,BUCKET_MS=5000,MAX_GAP_SECONDS=15;
const round=(value,digits=4)=>Number.isFinite(value)?Number(value.toFixed(digits)):null;
const usd=value=>typeof value==='string'&&/^\$?[\d,]+(?:\.\d+)?$/.test(value)?Number(value.replace(/[$,]/g,'')):null;
const finite=value=>typeof value==='number'&&Number.isFinite(value);

function costInputs(input={}){
  const defaults={openingFeeCents:2,closingFeeCents:2,settlementFeeCents:null,runningCostPerRoundCents:null,marginCents:3};
  return Object.fromEntries(Object.entries(defaults).map(([key,value])=>{
    const item=input?.[key];
    if(item===undefined)return [key,{status:value===null?'unknown':'assumed',value}];
    if(['runningCostPerRoundCents','settlementFeeCents'].includes(key)&&finite(item)&&item>=0&&item<=1000000)
      return [key,{status:'assumed',value:item}];
    return [key,['known','assumed'].includes(item?.status)&&finite(item.value)&&item.value>=0&&item.value<=1e9
      ?{status:item.status,value:item.value}:{status:'unknown',value:null}];
  }));
}
function expense(costs,keys){
  const missing=keys.filter(key=>costs[key].value===null);
  return {provided:keys.reduce((sum,key)=>sum+(costs[key].value??0),0),missing,
    complete:missing.length===0,allKnown:keys.every(key=>costs[key].status==='known')};
}
function tenRoundScenario({entries=10,priceCents,probability,costs:input}={}){
  const costs=costInputs(input),valid=Number.isInteger(entries)&&entries>=0&&entries<=10
    &&(entries===0||finite(priceCents)&&priceCents>=0&&priceCents<=100&&finite(probability)&&probability>=0&&probability<=1);
  if(!valid)return null;
  const perEntry=expense(costs,entries?['openingFeeCents','settlementFeeCents']:[]),running=expense(costs,['runningCostPerRoundCents']);
  const allCosts=perEntry.complete&&running.complete;
  const outlay=entries*((priceCents??0)+perEntry.provided)+10*running.provided;
  const expectedWins=entries*(probability??0),expected=100*expectedWins-outlay;
  const tradingOutlay=entries*((priceCents??0)+perEntry.provided);
  return {kind:'conditional_projection_not_realized_results',windows:10,entries,skippedWindows:10-entries,
    assumption:'Identical entry price and uncalibrated probability in every entered window; one contract per entry',
    expectedWins:round(expectedWins),expectedLosses:round(entries-expectedWins),
    netAfterProvidedCostsCents:round(expected),netAfterAllCostsCents:allCosts?round(expected):null,
    netAfterTradingCostsCents:perEntry.complete?round(100*expectedWins-tradingOutlay):null,
    jevExpenseCents:running.complete?round(10*running.provided):null,profitabilityBasis:'trading_fees_only',
    missingCosts:[...perEntry.missing,...running.missing],allCostsKnown:perEntry.allKnown&&running.allKnown,
    runningCostsChargedForWindows:10,minimumWinsForPositiveNet:allCosts?Math.floor(outlay/100)+1:null,
    minimumWinsForPositiveTradingNet:perEntry.complete?Math.floor(tradingOutlay/100)+1:null,
    maximumPossibleTradingNetCents:perEntry.complete?round(100*entries-tradingOutlay):null,
    maximumPossibleNetCents:allCosts?round(100*entries-outlay):null,profitabilityVerified:false};
}
function quantile(sorted,p){return sorted.length?sorted[Math.floor((sorted.length-1)*p)]:null;}
function movement(samples,now){
  const bySource=new Map();let excluded=0,duplicateSourceReads=0;
  for(const sample of samples||[]){
    const source=Date.parse(sample?.lastSourceUpdateAt),read=Date.parse(sample?.lastReadAt||sample?.observedAt);
    const observed=Date.parse(sample?.observedAt),known=Date.parse(sample?.evidenceReceivedAt),price=usd(sample?.price);
    if(sample?.sourceStatus!=='fresh'||!finite(price)||price<=0||!Number.isFinite(source)||!Number.isFinite(read)
      ||!Number.isFinite(observed)||!Number.isFinite(known)||source<now-LOOKBACK_MS||source>read||read>observed
      ||observed>now||known>now||known<observed||read-source>=5000){excluded++;continue;}
    if(bySource.has(source))duplicateSourceReads++;
    const previous=bySource.get(source);
    if(previous&&previous.price!==price)bySource.set(source,{time:source,price:null});
    else if(!previous)bySource.set(source,{time:source,price});
  }
  const conflicts=[...bySource.values()].filter(value=>value.price===null).length,buckets=new Map();
  for(const sample of [...bySource.values()].filter(value=>value.price!==null).sort((a,b)=>a.time-b.time)){
    buckets.set(Math.floor(sample.time/BUCKET_MS),sample);
  }
  const values=[...buckets.values()],increments=[],speeds=[];let gapCount=0,coveredSeconds=0,maxGapSeconds=0;
  for(let i=1;i<values.length;i++){
    const a=values[i-1],b=values[i],seconds=(b.time-a.time)/1000;
    maxGapSeconds=Math.max(maxGapSeconds,seconds);
    if(seconds<1||seconds>MAX_GAP_SECONDS){gapCount++;continue;}
    increments.push({logReturn:Math.log(b.price/a.price),seconds});coveredSeconds+=seconds;
    speeds.push(Math.abs(b.price-a.price)/seconds);
  }
  const spanSeconds=values.length>1?(values.at(-1).time-values[0].time)/1000:0;
  const ratio=spanSeconds?coveredSeconds/spanSeconds:0;
  const drift=coveredSeconds?increments.reduce((sum,item)=>sum+item.logReturn,0)/coveredSeconds:0;
  const variance=coveredSeconds?increments.reduce((sum,item)=>sum+(item.logReturn-drift*item.seconds)**2,0)/coveredSeconds:0;
  const enough=increments.length>=20&&coveredSeconds>=60&&ratio>=.8,sigma=enough&&variance>0?Math.sqrt(variance):null;
  speeds.sort((a,b)=>a-b);
  return {sigma,coverage:{lookbackSeconds:3600,bucketSeconds:5,sourceSamples:bySource.size-conflicts,buckets:values.length,
    increments:increments.length,spanSeconds:round(spanSeconds),coveredSeconds:round(coveredSeconds),coverageRatio:round(ratio),
    maxGapSeconds:round(maxGapSeconds),gapCount,conflictingSourceTimestamps:conflicts,duplicateSourceReads,excludedSamples:excluded,
    from:values.length?new Date(values[0].time).toISOString():null,to:values.length?new Date(values.at(-1).time).toISOString():null},
    status:!enough?'insufficient_coverage':sigma===null?'no_measured_variation':'estimated_uncalibrated',
    volatility:{method:'time_weighted_centered_log_increments_5s',logSigmaPerSqrtSecond:round(sigma,10),
      observedLogDriftPerSecond:coveredSeconds?round(drift,10):null,forecastDrift:'zero; observed short-term drift is not extrapolated'},
    speed:{unit:'USD per second',typicalMedian:round(quantile(speeds,.5)),p90:round(quantile(speeds,.9)),
      maximumObserved:round(speeds.at(-1)),maximumPossible:null,meaning:'Observed sampled speeds; not physical limits or guaranteed future moves'}};
}
function cdf(value){
  if(value===0)return .5;
  const x=Math.abs(value),t=1/(1+.2316419*x),density=Math.exp(-x*x/2)/Math.sqrt(2*Math.PI);
  const tail=density*t*(.319381530+t*(-.356563782+t*(1.781477937+t*(-1.821255978+t*1.330274429))));
  return Math.max(.000001,Math.min(.999999,value>=0?1-tail:tail));
}
function band(price,sigma,seconds,coverage){
  if(!finite(price)||!finite(sigma)||seconds<=0||coverage.coveredSeconds<seconds)return null;
  const scale=sigma*Math.sqrt(seconds);
  return {horizonSeconds:round(seconds),central68:{lowUsd:round(price*Math.exp(-scale),2),highUsd:round(price*Math.exp(scale),2)},
    central95:{lowUsd:round(price*Math.exp(-1.96*scale),2),highUsd:round(price*Math.exp(1.96*scale),2)},
    kind:'uncalibrated_zero_drift_lognormal_model',guaranteed:false};
}
function buildDecisionMath({observation,spot,samples=[],now,costs:input}={}){
  if(!finite(now))throw Error('decision math requires as-of time');
  let o=null;try{o=Public.sanitizeObservation(observation);}catch{}
  const s=Public.sanitizeSpot(spot),costs=costInputs(input),m=movement(samples,now);
  const valid=!!o?.terms&&Date.parse(o.observedAt)<=now&&Date.parse(o.window?.start)<=now&&now<Date.parse(o.window?.end);
  const candidatePrice=s&&Public.sourceFresh(s,now)&&Date.parse(s.observedAt)<=now?usd(s.price):null;
  const price=finite(candidatePrice)&&candidatePrice>0?candidatePrice:null;
  const candidateTarget=valid?usd(o.threshold):null,target=finite(candidateTarget)&&candidateTarget>0?candidateTarget:null;
  const remaining=valid?(Date.parse(o.window.end)-now)/1000:null;
  const gap=finite(price)&&finite(target)?price-target:null;
  const currentBand=remaining&&band(price,m.sigma,remaining,m.coverage);
  const probability=currentBand&&target>0?cdf(Math.log(price/target)/(m.sigma*Math.sqrt(remaining))):null;
  const allEntry=expense(costs,['openingFeeCents','settlementFeeCents','runningCostPerRoundCents']),hold=expense(costs,['settlementFeeCents']);
  const additionalEntry=expense(costs,['openingFeeCents','settlementFeeCents']);
  const close=expense(costs,['closingFeeCents']),switchCost=expense(costs,['closingFeeCents','openingFeeCents','settlementFeeCents']);
  const quotes=valid?Public.quoteStatuses(o,now,5000):{},sides={};
  for(const side of SIDES){
    const q=quotes[side],other=quotes[side==='YES'?'NO':'YES'];
    const bidFresh=q?.bidStatus==='fresh'&&finite(q.bid),askFresh=q?.askStatus==='fresh'&&finite(q.ask),fresh=bidFresh||askFresh,p=probability===null?null:side==='YES'?probability:1-probability;
    const gross=askFresh&&p!==null?100*p-q.ask:null;
    const knownMax=p===null?null:100*p-allEntry.provided-(costs.marginCents.value??0);
    const tradingMax=p===null?null:100*p-additionalEntry.provided-(costs.marginCents.value??0);
    const holdValue=p===null?null:100*p-hold.provided,closeValue=bidFresh?q.bid-close.provided:null;
    const switchValue=bidFresh&&other?.askStatus==='fresh'&&finite(other.ask)&&p!==null?q.bid-other.ask+100*(1-p)-switchCost.provided:null;
    sides[side]={probabilityProxy:round(p,6),quote:{status:fresh?'fresh_observed':'unavailable',bidCents:bidFresh?q.bid:null,askCents:askFresh?q.ask:null,
      observedAt:fresh?q.observedAt:null,fillProbability:'unknown',depth:'unknown',affordability:'unknown'},
      entry:{grossExpectedValueCents:round(gross),netAfterProvidedCostsCents:gross===null?null:round(gross-allEntry.provided),
        netAfterAllCostsCents:gross!==null&&allEntry.complete?round(gross-allEntry.provided):null,
        netAfterTradingCostsCents:gross!==null&&additionalEntry.complete?round(gross-additionalEntry.provided):null,
        jevExpenseCents:costs.runningCostPerRoundCents.value,profitabilityBasis:'trading_fees_only',
        maximumPriceAfterTradingCostsAndMarginCents:tradingMax!==null&&tradingMax>=0&&additionalEntry.complete&&costs.marginCents.value!==null?round(Math.min(100,tradingMax)):null,
        maximumPriceAfterProvidedCostsAndMarginCents:knownMax!==null&&knownMax>=0?round(Math.min(100,knownMax)):null,
        maximumPriceAfterAllCostsAndMarginCents:knownMax!==null&&knownMax>=0&&allEntry.complete&&costs.marginCents.value!==null?round(Math.min(100,knownMax)):null,
        missingCosts:allEntry.missing,limitFillProbability:'unknown',bestEntryTime:'unknown; needs as-of execution-aware backtesting'},
      existingContractScenario:{kind:'hypothetical_one_contract_not_a_position',holdExpectedValueAfterProvidedCostsCents:round(holdValue),
        buyMoreIncrementalNetAfterProvidedCostsCents:gross===null?null:round(gross-additionalEntry.provided),
        buyMoreIncrementalNetAfterAllTradingCostsCents:gross!==null&&additionalEntry.complete?round(gross-additionalEntry.provided):null,
        closeProceedsAfterProvidedCostsCents:round(closeValue),closeMinusHoldCents:closeValue!==null&&holdValue!==null&&close.complete&&hold.complete?round(closeValue-holdValue):null,
        switchExpectedValueAfterProvidedCostsCents:round(switchValue),switchMinusHoldCents:switchValue!==null&&holdValue!==null&&switchCost.complete&&hold.complete?round(switchValue-holdValue):null,
        missingCosts:{buyMore:additionalEntry.missing,hold:hold.missing,close:close.missing,switch:switchCost.missing},
        runningCost:'Same per-window running cost cancels in hold/close/switch comparisons; included in ten-window projection',
        realizedPnlCents:null,profitLockGuaranteed:false},
      tenRoundProjection:askFresh&&p!==null?tenRoundScenario({priceCents:q.ask,probability:p,costs}):null};
  }
  const freshSides=SIDES.filter(side=>sides[side].quote.status==='fresh_observed'&&finite(sides[side].quote.askCents)),rank=key=>freshSides.length===2
    &&sides.YES.entry[key]!==null&&sides.NO.entry[key]!==null&&sides.YES.entry[key]!==sides.NO.entry[key]
    ?sides.YES.entry[key]>sides.NO.entry[key]?'YES':'NO':null;
  const {sigma,...summary}=m;
  return {schemaVersion:'decision-math/v1',roundKey:o?.roundKey||null,asOf:new Date(now).toISOString(),units:{price:'USD per BTC',cash:'US cents per contract'},
    round:{secondsToCutoff:round(remaining),targetUsd:target,contextPriceUsd:price,gapUsd:round(gap,2),
      relation:gap===null?'unknown':gap>0?'above':gap<0?'below':'equal',
      minimumAverageSpeedToReachTargetUsdPerSecond:gap===null||!remaining?null:round(Math.abs(gap)/remaining),
      yesCondition:o?.terms?.condition||null},
    movement:{...summary,currentBand,remainingTimeBins:[[0,60],[60,180],[180,300],[300,600],[600,900]].map(([from,to])=>({
      fromSeconds:from,toSeconds:to,status:band(price,sigma,to,m.coverage)?'estimated_uncalibrated':m.status==='no_measured_variation'?m.status:'insufficient_coverage',
      bandAtUpperBoundary:band(price,sigma,to,m.coverage)}))},
    probability:{contextCrossingProbabilityYes:round(probability,6),settlementProbabilityYes:null,calibrated:false,confidence:null,
      condition:'BTC context price at cutoff at or above target under zero-drift lognormal model',
      settlementBasis:'Unknown difference between Robinhood BTC spot and final-60-second CF BRTI settlement average',
      status:probability===null?'unavailable':'conditional_proxy_not_settlement_probability'},
    costs,sides,comparison:{likelyContextSide:probability===null||probability===.5?null:probability>.5?'YES':'NO',
      cheapestObservedSide:freshSides.length===2&&quotes.YES.ask!==quotes.NO.ask?quotes.YES.ask<quotes.NO.ask?'YES':'NO':null,
      higherConditionalValueSide:rank('netAfterTradingCostsCents'),verifiedProfitableSide:null},
    skippedWindowProjection:tenRoundScenario({entries:0,costs}),
    limitations:['Sampled context prices, not settlement ticks; model is uncalibrated and tails/regime changes are unmeasured',
      'Lower price is not evidence of a likely winner; a likely winner can still have negative net value',
      'Passive limits are conditional on fills; no best timing, guaranteed opportunity, position, or realized ten-round profit is inferred']};
}
module.exports={buildDecisionMath,tenRoundScenario,costInputs};
