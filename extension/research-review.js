(function(root){
  'use strict';
  const P=typeof module!=='undefined'?require('./public-records.js'):root.PublicRecords;
  const E=typeof module!=='undefined'?require('./estimate.js'):root.Estimates;
  const FEE_SOURCE='https://cdn.robinhood.com/assets/robinhood/legal/RHD_Fee_Schedule.pdf';
  // Exact ephemeral evidence lives only in this module's RAM, never in a plan.
  const currentEvidence=new WeakMap();
  const finite=value=>Number.isFinite(value),money=value=>finite(value)&&value>=0&&value<=1e9;
  const price=value=>finite(value)&&value>=0&&value<=100;
  const entryPrice=value=>Number.isInteger(value)&&value>=1&&value<=99;
  const probability=value=>finite(value)&&value>=0&&value<=1;
  const quantity=value=>Number.isSafeInteger(value)&&value>0&&value<=1000000;
  const rounded=value=>finite(value)?Number(value.toFixed(8)):null;
  const freeze=value=>{if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;};
  const net=(value,running)=>({netTradingPnlCents:rounded(value),jevExpenseCents:money(running)?running:null,
    netAfterJevCents:finite(value)&&money(running)?rounded(value-running):null});
  const forecastSignature=(forecast,estimate)=>JSON.stringify([estimate.inputAsOf,estimate.expiresAt,forecast.model,estimate.probabilityYes,estimate.strength,
    /^[a-f0-9]{64}$/.test(forecast.inputHash||'')?forecast.inputHash:null,['YES','NO','WAIT'].includes(forecast.modelAction)?forecast.modelAction:null,
    probability(forecast.actionConfidence)?forecast.actionConfidence:null]);
  const feeBasis=fees=>JSON.stringify({tier:['gold','non_gold'].includes(fees?.schedule?.tier)?fees.schedule.tier:null,
    venue:['kalshi','other'].includes(fees?.schedule?.venue)?fees.schedule.venue:null,
    exchangeFeeVerified:fees?.schedule?.exchangeFeeVerified===true,exchangeFeeCentsPerContract:money(fees?.schedule?.exchangeFeeCentsPerContract)?fees.schedule.exchangeFeeCentsPerContract:null,
    opening:money(fees?.openingFeeCentsPerContract)?fees.openingFeeCentsPerContract:null,
    closing:money(fees?.closingFeeCentsPerContract)?fees.closingFeeCentsPerContract:null,
    settlement:money(fees?.settlementFeeCentsPerContract)?fees.settlementFeeCentsPerContract:null});
  function scenarioBasis(assumptions={}){
    return JSON.stringify({jevExpenseCents:money(assumptions.jevExpenseCents)?assumptions.jevExpenseCents:null,
      sides:Object.fromEntries(['YES','NO'].map(side=>{
        const value=assumptions.sides?.[side]||{};
        return [side,{target:price(value.targetPriceCents)?value.targetPriceCents:null,stop:price(value.stopPriceCents)?value.stopPriceCents:null,
          expiryProbabilityYes:probability(value.expiryProbabilityYes)?value.expiryProbabilityYes:null,
          entryFillProbability:probability(value.entryFillProbability)?value.entryFillProbability:null,
          weights:['target','stop','expiry'].map(key=>probability(value.exitProbabilities?.[key])?value.exitProbabilities[key]:null)}];
      }))});
  }
  function proposalFor(input,side,o,fingerprint){
    const values=input.proposals?.sides?.[side];
    return Array.isArray(values)?values.find(value=>['BUY','BUY_MORE'].includes(value?.action)
      &&value.side===side&&value.roundKey===o?.roundKey&&value.sourceUrl===o?.sourceUrl&&value.contractFingerprint===fingerprint):null;
  }
  function transientEvidence(input,now){
    let o=null;try{o=P.sanitizeObservation(input.observation);}catch{}
    const fingerprint=o?P.contractFingerprint(o):null,binding=input.privateFacts?.binding;
    const at=Date.parse(input.privateFacts?.observedAt),privateFresh=!!o&&binding?.roundKey===o.roundKey
      &&binding.sourceUrl===o.sourceUrl&&binding.contractFingerprint===fingerprint&&finite(at)&&at<=now&&now-at<5000;
    const ticket=privateFresh?input.privateFacts?.ticket:null,actual=privateFresh?input.privateFacts?.confirmedTradeCosts:null;
    return JSON.stringify({proposals:['YES','NO'].map(side=>{
      const p=proposalFor(input,side,o,fingerprint);
      return [side,!!p,p?.action??null,entryPrice(p?.limits?.recommendedCents)?p.limits.recommendedCents:null,quantity(p?.quantity)?p.quantity:null];
    }),privateFresh,native:ticket?[ticket.verified===true,['YES','NO'].includes(binding.side)?binding.side:null,
      ['BUY','CLOSE'].includes(binding.mode)?binding.mode:null,quantity(ticket.quantity)?ticket.quantity:null,
      price(ticket.limitCents)?ticket.limitCents:null,money(ticket.feesCents)?ticket.feesCents:null]:null,
    actual:actual?[actual.verified===true,['YES','NO'].includes(actual.side)?actual.side:null,quantity(actual.quantity)?actual.quantity:null,
      actual.roundKey===o?.roundKey,actual.contractFingerprint===fingerprint,
      ...['openingFeeCents','closingFeeCents','settlementFeeCents'].map(key=>money(actual[key])?actual[key]:null)]:null});
  }

  function scheduleBasis(schedule){
    if(!['gold','non_gold'].includes(schedule?.tier))return null;
    const exchange=schedule.venue==='kalshi'?1:schedule.venue==='other'&&schedule.exchangeFeeVerified===true
      &&money(schedule.exchangeFeeCentsPerContract)?schedule.exchangeFeeCentsPerContract:null;
    return exchange===null?null:{divisor:schedule.tier==='gold'?200000000000n:100000000000n,
      coefficient:schedule.tier==='gold'?.05:.1,exchange};
  }
  function estimateOrderFees({priceCents,quantity:n,schedule,declaredFeeCentsPerContract,nativeReview,side,action,contractFingerprint,asOf}={}){
    if(!price(priceCents)||!quantity(n))return freeze({amountCents:null,source:'unknown',actual:false});
    const nativeAt=Date.parse(nativeReview?.observedAt),now=Date.parse(asOf);
    if(['YES','NO'].includes(side)&&['BUY','CLOSE'].includes(action)&&typeof contractFingerprint==='string'&&contractFingerprint
      &&nativeReview?.verified===true&&nativeReview.quantity===n&&nativeReview.limitCents===priceCents
      &&nativeReview.side===side&&nativeReview.action===action&&nativeReview.contractFingerprint===contractFingerprint
      &&finite(now)&&finite(nativeAt)&&now>=nativeAt&&now-nativeAt<5000&&money(nativeReview.feesCents)){
      return freeze({amountCents:nativeReview.feesCents,source:'verified_native_review',actual:false});
    }
    const basis=scheduleBasis(schedule),units=Math.round(priceCents*10000);
    if(basis&&Math.abs(units/10000-priceCents)<1e-9){
      const numerator=BigInt(units)*BigInt(1000000-units)*BigInt(n);
      const commission=Number((numerator+basis.divisor-1n)/basis.divisor),exchange=basis.exchange*n;
      return freeze({amountCents:rounded(commission+exchange),commissionCents:commission,exchangeFeeCents:rounded(exchange),
        source:'official_schedule_explicit_tier_and_venue',actual:false,sourceUrl:FEE_SOURCE,
        assumption:'Account tier and venue are explicit inputs, not inferred; native review can differ'});
    }
    return freeze(money(declaredFeeCentsPerContract)
      ?{amountCents:rounded(declaredFeeCentsPerContract*n),source:'declared_per_contract_assumption',actual:false}
      :{amountCents:null,source:'unknown',actual:false});
  }

  function evaluateQuantity({entryPriceCents,p,n,fees,runningCostCents,settlementFeeCentsPerContract,nativeReview,side,contractFingerprint,asOf}={}){
    fees=fees||{};
    if(!entryPrice(entryPriceCents)||!quantity(n))return {quantity:null,...net(null,runningCostCents),entryCapitalCents:null,maximumSettlementLossCents:null,entryFee:{amountCents:null,source:'unknown',actual:false}};
    const entry=estimateOrderFees({priceCents:entryPriceCents,quantity:n,schedule:fees.schedule,
      declaredFeeCentsPerContract:fees.openingFeeCentsPerContract,nativeReview,side,action:'BUY',contractFingerprint,asOf});
    const settlement=money(settlementFeeCentsPerContract)?n*settlementFeeCentsPerContract:null;
    const trading=probability(p)&&entry.amountCents!==null&&settlement!==null
      ?n*(100*p-entryPriceCents)-entry.amountCents-settlement:null;
    return {quantity:n,entryFee:entry,entryCapitalCents:entry.amountCents===null?null:rounded(n*entryPriceCents+entry.amountCents),
      maximumSettlementLossCents:entry.amountCents===null||settlement===null?null:rounded(n*entryPriceCents+entry.amountCents+settlement),
      ...net(trading,runningCostCents)};
  }
  function budgetComparison({history,feeScenario}={},now=Date.now()){
    const result={kind:'history_gated_budget_comparison',status:'unavailable',historyStatus:'insufficient_execution_and_fee_history',
      minimumContractsCoverJev:null,minimumFundedBudgetCents:null,profitabilityVerified:false,
      budgets:Array.from({length:100},(_,i)=>({budgetCents:(i+1)*100,status:'unavailable',maximumAffordableContracts:null,netTradingPnlCents:null})),
      perRoundBudgets:Array.from({length:100},(_,i)=>({budgetCents:(i+1)*100,status:'unavailable',quantity:null,quantityRange:null,netTradingPnlCents:null})),
      minimumPerRoundBudgetCoverJevCents:null,minimumPerRoundStartingPoolCoverJevCents:null,minimumPerRoundNoCreditReusePoolCoverJevCents:null,
      limitations:['Requires complete recorded entry/exit/settlement prices and explicit quantity-aware fee scenarios',
        'One-contract native fees and shadow results do not establish scalable fees, prices, depth or fill likelihood',
        'Calculator budgets do not change the live contract or spend limits',
        'Replay assumes the recorded fills/prices remain possible at larger quantity and settled cash is available before the next entry',
        'Per-round entry stake covers purchase gross plus opening fees; exit-fee reserves and the starting pool are separate',
        'The sample-path pool assumes each previous result is cash available before the next entry; payout timing is unverified',
        'The no-credit-reuse pool reserves every recorded entry and terminal fee without relying on earlier payouts or refunds']};
    const h=history,at=Date.parse(h?.asOf),minimum=h?.minimumCycles??10,rows=h?.cycles;
    const fail=reason=>freeze({...result,status:'unavailable',historyStatus:'insufficient_execution_and_fee_history',reason,
      minimumContractsCoverJev:null,minimumFundedBudgetCents:null,
      minimumPerRoundBudgetCoverJevCents:null,minimumPerRoundStartingPoolCoverJevCents:null,minimumPerRoundNoCreditReusePoolCoverJevCents:null,
      budgets:Array.from({length:100},(_,i)=>({budgetCents:(i+1)*100,status:'unavailable',maximumAffordableContracts:null,netTradingPnlCents:null})),
      perRoundBudgets:Array.from({length:100},(_,i)=>({budgetCents:(i+1)*100,status:'unavailable',quantity:null,quantityRange:null,netTradingPnlCents:null}))});
    if(h?.schemaVersion!=='research-history/v1'||!['shadow_reference','verified_execution'].includes(h.sourceMode)
      ||h.sourceMode==='verified_execution'&&h.actualExecutionVerified!==true
      ||!finite(now)||!finite(at)||at>now||!Number.isInteger(minimum)||minimum<10||minimum>100
      ||!Array.isArray(rows)||rows.length<minimum||rows.length>100)return fail('complete_history_required');
    const costs=feeScenario||h.feeScenario;
    if(!costs||typeof costs!=='object')return fail('explicit_scalable_fee_scenario_required');
    const clean=[],ids=new Set();let previousEnd=null;
    for(const row of rows){
      const start=Date.parse(row?.start),end=Date.parse(row?.end),e=row?.entry,x=row?.exit,s=row?.settlement;
      if(typeof row?.roundId!=='string'||!row.roundId||row.roundId.length>500||ids.has(row.roundId)||row.coverageComplete!==true
        ||row.referenceQuantity!==1||typeof row.filled!=='boolean'||typeof row.modeledFill!=='boolean'
        ||h.sourceMode==='shadow_reference'&&row.filled&&!row.modeledFill||h.sourceMode==='verified_execution'&&row.modeledFill
        ||!finite(start)||start%900000!==0||end-start!==900000||end>at||previousEnd!==null&&start!==previousEnd
        ||!money(row.jevExpenseCents))return fail('incomplete_conflicting_or_nonconsecutive_history');
      ids.add(row.roundId);previousEnd=end;
      const checkedQuote=(quote,lower)=>quote&&price(quote.priceCents)&&quote.priceCents>0
        &&finite(Date.parse(quote.at))&&Date.parse(quote.at)>=lower&&Date.parse(quote.at)<end
        &&finite(Date.parse(quote.priceObservedAt))&&Date.parse(quote.priceObservedAt)>=start
        &&Date.parse(quote.priceObservedAt)<=Date.parse(quote.at)&&Date.parse(quote.at)-Date.parse(quote.priceObservedAt)<5000;
      if(e&&(!checkedQuote(e,start)||!['YES','NO'].includes(e.side)))return fail('original_entry_price_evidence_required');
      if(row.filled&&!e||x&&(!row.filled||!checkedQuote(x,Date.parse(e.at))))return fail('original_exit_price_evidence_required');
      if(row.filled&&!x&&(!['YES','NO'].includes(s?.winner)||!finite(Date.parse(s.observedAt))||Date.parse(s.observedAt)<end||Date.parse(s.observedAt)>at))return fail('verified_settlement_required');
      clean.push({roundId:row.roundId,entry:e?{priceCents:e.priceCents,side:e.side}:null,exit:x?{priceCents:x.priceCents}:null,
        winner:row.filled&&!x?s.winner:null,filled:row.filled,jevExpenseCents:row.jevExpenseCents});
    }
    const entries=clean.filter(row=>row.entry);
    if(!entries.length)return fail('no_recorded_entry_prices');
    const totalJev=rounded(clean.reduce((sum,row)=>sum+row.jevExpenseCents,0));
    const maxQuantity=Math.min(10000,Math.floor(10000/Math.min(...entries.map(row=>row.entry.priceCents))));
    const replay=(n,detail=false)=>{
      let trading=0,capital=0,noCreditReuseCapital=0,maxEntry=0,maxExitReserve=0,maximumSingleCycleLoss=0;
      const cycles=[];
      for(const [index,row]of clean.entries()){
        const count=Array.isArray(n)?n[index]:n;
        if(!row.entry||count===0){if(detail)cycles.push({roundId:row.roundId,filled:false,...net(0,row.jevExpenseCents)});continue;}
        const opening=estimateOrderFees({priceCents:row.entry.priceCents,quantity:count,schedule:costs.schedule,declaredFeeCentsPerContract:costs.openingFeeCentsPerContract});
        const closing=row.exit?estimateOrderFees({priceCents:row.exit.priceCents,quantity:count,schedule:costs.schedule,declaredFeeCentsPerContract:costs.closingFeeCentsPerContract}):null;
        const terminalFee=row.exit?closing.amountCents:money(costs.settlementFeeCentsPerContract)?count*costs.settlementFeeCentsPerContract:null;
        if(opening.amountCents===null||terminalFee===null)return null;
        const entryCash=rounded(count*row.entry.priceCents+opening.amountCents);
        capital=Math.max(capital,entryCash+terminalFee-trading);maxEntry=Math.max(maxEntry,entryCash);maxExitReserve=Math.max(maxExitReserve,terminalFee);
        noCreditReuseCapital=rounded(noCreditReuseCapital+entryCash+terminalFee);
        maximumSingleCycleLoss=Math.max(maximumSingleCycleLoss,entryCash+terminalFee);
        const cycleTrading=row.filled?rounded(count*(row.exit?row.exit.priceCents:row.winner===row.entry.side?100:0)-entryCash-terminalFee):0;
        trading=rounded(trading+cycleTrading);
        if(detail)cycles.push({roundId:row.roundId,filled:row.filled,openingFeeCents:row.filled?opening.amountCents:0,
          terminalFeeCents:row.filled?terminalFee:0,...net(cycleTrading,row.jevExpenseCents)});
      }
      return {quantity:Array.isArray(n)?null:n,minimumStartingTradingCapitalCents:rounded(Math.max(0,capital)),minimumEntryCapitalCents:rounded(maxEntry),
        maximumEntrySpendCents:rounded(maxEntry),noCreditReuseCapitalCents:rounded(noCreditReuseCapital),
        exitFeeReserveCents:rounded(maxExitReserve),maximumSingleCycleLossCents:rounded(maximumSingleCycleLoss),
        ...net(trading,totalJev),...(detail?{cycles}:{})};
    };
    const one=replay(1,true);if(!one)return fail('explicit_scalable_fee_scenario_required');
    Object.assign(result,{status:'conditional_replay',historyStatus:'complete_selected_history',sourceMode:h.sourceMode,asOf:new Date(now).toISOString(),
      historyAsOf:new Date(at).toISOString(),calendarCycles:rows.length,filledCycles:clean.filter(row=>row.filled).length,
      unfilledCycles:clean.filter(row=>!row.filled).length,maximumSearchedContracts:maxQuantity,reference:one,feeBasis:feeBasis(costs),
      binding:{from:rows[0].start,to:rows.at(-1).end,roundIds:rows.map(row=>row.roundId)},
      minimumStartingCapitalCoverJevCents:null,roundingChangesTradingEdgeSign:false});
    for(let n=1;n<=maxQuantity;n++){
      const value=n===1?one:replay(n);if(!value)return fail('scaled_fee_scenario_unknown');
      if(value.netTradingPnlCents>0&&value.netTradingPnlCents>=totalJev&&result.minimumContractsCoverJev===null){
        result.minimumContractsCoverJev=n;result.minimumStartingCapitalCoverJevCents=value.minimumStartingTradingCapitalCents;
      }
      if(one.netTradingPnlCents<=0&&value.netTradingPnlCents>0)result.roundingChangesTradingEdgeSign=true;
      for(const row of result.budgets)if(value.minimumStartingTradingCapitalCents<=row.budgetCents){
        Object.assign(row,{status:'conditional_replay',maximumAffordableContracts:n,...value});
        if(value.netTradingPnlCents>0&&value.netTradingPnlCents>=totalJev)result.minimumFundedBudgetCents=result.minimumFundedBudgetCents===null?row.budgetCents:Math.min(result.minimumFundedBudgetCents,row.budgetCents);
      }
    }
    for(const row of result.budgets)if(row.status==='unavailable')row.status='insufficient_capital_for_recorded_path';
    const affordableCache=new Map();
    function affordableAtPrice(entry,budget){
      if(!entry)return 0;
      const key=entry.priceCents+'|'+budget;if(affordableCache.has(key))return affordableCache.get(key);
      let lower=0,upper=Math.min(1000000,Math.floor(budget/entry.priceCents));
      // Purchase gross and these nonnegative per-order fee schedules are monotone in quantity.
      while(lower<upper){const n=Math.ceil((lower+upper)/2),fee=estimateOrderFees({priceCents:entry.priceCents,quantity:n,
        schedule:costs.schedule,declaredFeeCentsPerContract:costs.openingFeeCentsPerContract});
        if(fee.amountCents!==null&&rounded(n*entry.priceCents+fee.amountCents)<=budget)lower=n;else upper=n-1;}
      affordableCache.set(key,lower);return lower;
    }
    for(const row of result.perRoundBudgets){
      const quantities=clean.map(value=>affordableAtPrice(value.entry,row.budgetCents)),value=replay(quantities);
      if(!value)return fail('scaled_fee_scenario_unknown');
      const minimumQuantity=Math.min(...quantities),maximumQuantity=Math.max(...quantities);
      Object.assign(row,{status:'conditional_replay',budgetBasis:'purchase_gross_plus_opening_fee_per_round',...value,
        quantity:minimumQuantity===maximumQuantity?minimumQuantity:null,quantityRange:{minimum:minimumQuantity,maximum:maximumQuantity},
        quantitiesByRound:quantities,filledRounds:clean.filter((value,i)=>value.filled&&quantities[i]>0).length,
        unfilledRounds:clean.filter((value,i)=>value.entry&&!value.filled&&quantities[i]>0).length,
        skippedRounds:quantities.filter(n=>n===0).length,cashCreditAvailability:'assumed_before_next_entry_not_verified'});
      if(value.netTradingPnlCents>0&&value.netTradingPnlCents>=totalJev&&result.minimumPerRoundBudgetCoverJevCents===null){
        result.minimumPerRoundBudgetCoverJevCents=row.budgetCents;result.minimumPerRoundStartingPoolCoverJevCents=value.minimumStartingTradingCapitalCents;
        result.minimumPerRoundNoCreditReusePoolCoverJevCents=value.noCreditReuseCapitalCents;
      }
    }
    return freeze(result);
  }

  function buildReview(input={},now=Date.now()){
    if(!finite(now))throw Error('research review requires as-of time');
    const assumptions=input.assumptions||{},fees=assumptions.fees||{},asOf=new Date(now).toISOString();
    let o=null;try{o=P.sanitizeObservation(input.observation);}catch{}
    const spot=P.sanitizeSpot(input.spot),fingerprint=o?P.contractFingerprint(o):null,estimate=E.buildEstimate(input.forecast);
    const start=Date.parse(o?.window?.start),end=Date.parse(o?.window?.end),quotes=P.quoteStatuses(o,now,5000);
    const fresh=!!o&&start<=now&&now<end&&P.sourceFresh(o.sourceHealth,now)&&!!spot&&P.sourceFresh(spot,now)&&Date.parse(spot.observedAt)<=now
      &&['YES','NO'].every(side=>(quotes[side]?.bidStatus==='fresh'||quotes[side]?.askStatus==='fresh'));
    const current=!!estimate&&fresh&&estimate.roundKey===o.roundKey&&Date.parse(estimate.inputAsOf)<=now
      &&Date.parse(estimate.inputAsOf)>=start&&now<Date.parse(estimate.expiresAt)
      &&P.contractFingerprint(input.forecast.inputObservation)===fingerprint;
    const dates=[end,Date.parse(estimate?.expiresAt),Date.parse(o?.sourceHealth?.lastSourceUpdateAt)+5000,Date.parse(spot?.lastSourceUpdateAt)+5000,
      ...['YES','NO'].map(side=>Date.parse(quotes[side]?.observedAt)+5000)].filter(finite);
    const expiry=dates.length?Math.min(...dates):now,running=money(assumptions.jevExpenseCents)?assumptions.jevExpenseCents:null;
    const sides={};
    for(const side of ['YES','NO']){
      const config=assumptions.sides?.[side]||{},q=quotes[side],proposal=proposalFor(input,side,o,fingerprint);
      const entry=fresh&&entryPrice(proposal?.limits?.recommendedCents)?proposal.limits.recommendedCents:fresh&&Number.isFinite(q?.bid)&&entryPrice(Math.floor(q.bid))?Math.floor(q.bid):null;
      const count=quantity(proposal?.quantity)?proposal.quantity:1,p=current?(side==='YES'?estimate.probabilityYes:1-estimate.probabilityYes):null;
      const binding=input.privateFacts?.binding,privateFresh=!!o&&binding?.roundKey===o.roundKey&&binding.contractFingerprint===fingerprint
        &&binding.sourceUrl===o?.sourceUrl&&now>=Date.parse(input.privateFacts?.observedAt)&&now-Date.parse(input.privateFacts?.observedAt)<5000;
      const ticket=privateFresh?input.privateFacts?.ticket:null;
      const native=ticket&&{...ticket,observedAt:input.privateFacts.observedAt,side:binding.side,
        action:binding.mode==='CLOSE'?'CLOSE':'BUY',contractFingerprint:fingerprint};
      const values={entryPriceCents:entry,p,n:count,fees,runningCostCents:running,settlementFeeCentsPerContract:fees.settlementFeeCentsPerContract,
        nativeReview:native,side,contractFingerprint:fingerprint,asOf};
      const hold=entry===null?{...net(null,running),entryCapitalCents:null,maximumSettlementLossCents:null,entryFee:{amountCents:null,source:'unknown',actual:false}}:evaluateQuantity(values);
      const exit=(name,value)=>{
        const exitPrice=price(value)?value:null,fee=estimateOrderFees({priceCents:exitPrice,quantity:count,schedule:fees.schedule,
          declaredFeeCentsPerContract:fees.closingFeeCentsPerContract,nativeReview:name==='currentClose'?native:null,side,action:'CLOSE',contractFingerprint:fingerprint,asOf});
        const trading=entry!==null&&exitPrice!==null&&hold.entryFee.amountCents!==null&&fee.amountCents!==null
          ?count*(exitPrice-entry)-hold.entryFee.amountCents-fee.amountCents:null;
        return {priceCents:exitPrice,fee,proposed:name!=='currentClose',executionGuaranteed:false,...net(trading,running)};
      };
      const target=exit('target',config.targetPriceCents),stop=exit('stop',config.stopPriceCents),currentClose=exit('currentClose',fresh&&q?.bidStatus==='fresh'?q.bid:null);
      const expiryP=probability(config.expiryProbabilityYes)?side==='YES'?config.expiryProbabilityYes:1-config.expiryProbabilityYes:null;
      const expiryTrading=entry!==null&&expiryP!==null&&hold.entryFee.amountCents!==null&&money(fees.settlementFeeCentsPerContract)
        ?count*(100*expiryP-entry)-hold.entryFee.amountCents-count*fees.settlementFeeCentsPerContract:null;
      const expiryBranch={settlementProbability:expiryP,probabilitySource:'explicit_conditional_no_exit_scenario',...net(expiryTrading,running)};
      const weights=config.exitProbabilities,validWeights=weights&&['target','stop','expiry'].every(key=>probability(weights[key]))
        &&Math.abs(weights.target+weights.stop+weights.expiry-1)<1e-9;
      const branches={target,stop,expiry:expiryBranch};let conditional=null;
      if(validWeights&&Object.keys(branches).every(key=>weights[key]===0||branches[key].netTradingPnlCents!==null))
        conditional=Object.keys(branches).reduce((sum,key)=>sum+(weights[key]===0?0:weights[key]*branches[key].netTradingPnlCents),0);
      const fill=probability(config.entryFillProbability)?config.entryFillProbability:null;
      const total=fill===0?0:fill!==null&&conditional!==null?fill*conditional:null;
      const losses=[hold.maximumSettlementLossCents,...[target,stop].filter(value=>value.priceCents!==null)
        .map(value=>value.netTradingPnlCents===null?null:Math.max(0,-value.netTradingPnlCents)),
        currentClose.netTradingPnlCents===null?null:Math.max(0,-currentClose.netTradingPnlCents)];
      const maximumPlanLoss=losses.every(value=>value!==null)?Math.max(...losses):null;
      const actual=input.privateFacts?.confirmedTradeCosts;
      const actualBound=privateFresh&&actual?.verified===true&&actual.side===side&&actual.quantity===count
        &&actual.roundKey===o?.roundKey&&actual.contractFingerprint===fingerprint;
      const actualTradeCosts=actualBound&&['openingFeeCents','closingFeeCents','settlementFeeCents'].every(key=>money(actual[key]))
        ?{status:'confirmed_fill_evidence',openingFeeCents:actual.openingFeeCents,closingFeeCents:actual.closingFeeCents,
          settlementFeeCents:actual.settlementFeeCents,totalFeeCents:rounded(actual.openingFeeCents+actual.closingFeeCents+actual.settlementFeeCents)}
        :{status:'unknown',totalFeeCents:null};
      sides[side]={side,quantity:count,entryPriceCents:entry,entryBasis:proposal?'current_proposal_limit_conditional_on_fill':'current_bid_limit_conditional_on_fill',
        probability:p,probabilityStatus:'uncalibrated_jev_judgment',spreadCents:fresh&&Number.isFinite(q?.ask)&&Number.isFinite(q?.bid)?rounded(q.ask-q.bid):null,
        holdToSettlement:hold,executedTarget:target,executedStop:stop,neitherExitExecutes:expiryBranch,currentClose,
        entryUnfilled:net(0,running),exitProbabilities:validWeights?{target:weights.target,stop:weights.stop,expiry:weights.expiry}:null,
        conditionalFilledPlan:net(conditional,running),entryFillProbability:fill,wholePlan:net(total,running),
        actualTradeCosts,
        risk:{plannedStopLossCents:stop.netTradingPnlCents===null?null:Math.max(0,-stop.netTradingPnlCents),
          maximumSettlementLossCents:hold.maximumSettlementLossCents,minimumEntryCapitalCents:hold.entryCapitalCents,
          exitFeeReserveCents:currentClose.fee.amountCents,maximumConfiguredPlanLossCents:maximumPlanLoss,guaranteed:false,
          maximumLossAfterJevCents:maximumPlanLoss!==null&&running!==null?rounded(maximumPlanLoss+running):null,
          assumption:'Long contracts only; settlement loss bound is conditional on stated fees; stop execution and sale price are not guaranteed'},
        };
    }
    const math=input.decisionMath,mathAt=Date.parse(math?.asOf),mathCurrent=math?.roundKey===o?.roundKey&&finite(mathAt)&&mathAt<=now&&now-mathAt<5000;
    const challenges=[{code:'settlement_basis',fact:'Robinhood BTC context is not established as the final-sixty-second settlement feed',source:'contract_and_context_distinction'},
      {code:'fill_and_adverse_selection',fact:'An early passive bid can remain unfilled or fill after the outlook deteriorates',source:'execution_assumption'},
      {code:'opposing_outcome',fact:'Either side can lose its full entry outlay if the opposing settlement condition holds',source:'binary_contract_payoff'},
      {code:'time_and_swing',fact:mathCurrent?{
        secondsToCutoff:finite(math.round?.secondsToCutoff)&&math.round.secondsToCutoff>=0&&math.round.secondsToCutoff<=900?math.round.secondsToCutoff:null,
        relation:['above','below','equal'].includes(math.round?.relation)?math.round.relation:'unknown',
        gapUsd:finite(math.round?.gapUsd)&&Math.abs(math.round.gapUsd)<=1e9?math.round.gapUsd:null,
        movementStatus:['insufficient_coverage','no_measured_variation','estimated_uncalibrated'].includes(math.movement?.status)?math.movement.status:'unknown',
        coveredSeconds:finite(math.movement?.coverage?.coveredSeconds)&&math.movement.coverage.coveredSeconds>=0&&math.movement.coverage.coveredSeconds<=3600?math.movement.coverage.coveredSeconds:null
      }:null,source:'as_of_deterministic_math'}];
    const result=freeze({schemaVersion:'research-review/v1',asOf,status:current?'ready_for_review':'incomplete',executionEnabled:false,profitabilityVerified:false,
      primaryEconomics:'trading_fees_only',jevTreatment:'separate_development_expense',privacy:'ephemeral_ui_only_no_model_or_public_log',
      binding:{roundKey:o?.roundKey||null,sourceUrl:o?.sourceUrl||null,contractFingerprint:fingerprint,window:o?.window?{...o.window}:null,
        marketFingerprint:o?P.marketFingerprint(o,spot):null,forecastInputAsOf:estimate?.inputAsOf||null,
        forecastSignature:current?forecastSignature(input.forecast,estimate):null,
        feeBasis:feeBasis(fees),scenarioBasis:scenarioBasis(assumptions)},
      expiresAt:new Date(finite(expiry)?expiry:now).toISOString(),sourceAgesMs:{event:o?now-Date.parse(o.observedAt):null,btc:spot?now-Date.parse(spot.observedAt):null},
      invalidation:['expiry','contract_or_window_change','price_change','stale_or_missing_source','new_forecast','fee_basis_change'],
      sides,budgetComparison:budgetComparison({history:input.history,feeScenario:assumptions.budgetFeeScenario},now),
      challenge:{provenance:'deterministic_stress_review_not_independent_model_opinion',items:challenges},
      limitations:['Future target/stop prices require explicit configuration and are proposed exits, not executable quotes',
        'Expected values are conditional scenarios, not calibrated probabilities or proof of ten-cycle profit',
        'Spread is represented by entry and exit prices and is not deducted again']});
    currentEvidence.set(result,transientEvidence(input,now));return result;
  }

  function validatePlan(plan,input={},now=Date.now()){
    const isPublic=plan?.schemaVersion==='research-public-plan/v1';
    if(isPublic){const {observation,spot,forecast,decisionMath,assumptions}=input;input={observation,spot,forecast,decisionMath,assumptions};}
    const reasons=[];let o=null;try{o=P.sanitizeObservation(input.observation);}catch{}
    const s=P.sanitizeSpot(input.spot);
    if(!plan||!['research-review/v1','research-public-plan/v1'].includes(plan.schemaVersion)||plan.status!=='ready_for_review')reasons.push('plan_incomplete');
    if(!finite(now)||!finite(Date.parse(plan?.asOf))||!finite(Date.parse(plan?.expiresAt))
      ||now<Date.parse(plan?.asOf)||now>=Date.parse(plan?.expiresAt))reasons.push('expired_or_clock_changed');
    if(!o||P.contractFingerprint(o)!==plan?.binding?.contractFingerprint||o.window?.end!==plan?.binding?.window?.end)reasons.push('contract_changed');
    if(!s||!P.sourceFresh(s,now)||!P.sourceFresh(o?.sourceHealth,now)
      ||!['YES','NO'].every(side=>['bidStatus','askStatus'].some(field=>P.quoteStatuses(o,now,5000)[side]?.[field]==='fresh')))reasons.push('sources_unavailable');
    if(o&&P.marketFingerprint(o,s)!==plan?.binding?.marketFingerprint)reasons.push('price_changed');
    const estimate=E.buildEstimate(input.forecast);
    if(!estimate||Date.parse(estimate.inputAsOf)>now||now>=Date.parse(estimate.expiresAt)
      ||!o||P.contractFingerprint(input.forecast.inputObservation)!==P.contractFingerprint(o)
      ||forecastSignature(input.forecast,estimate)!==plan?.binding?.forecastSignature)reasons.push('forecast_changed');
    if(currentEvidence.has(plan)?currentEvidence.get(plan)!==transientEvidence(input,now):!isPublic)reasons.push('current_private_evidence_unavailable_or_changed');
    if(feeBasis(input.assumptions?.fees)!==plan?.binding?.feeBasis)reasons.push('fee_basis_changed');
    if(scenarioBasis(input.assumptions)!==plan?.binding?.scenarioBasis)reasons.push('research_assumptions_changed');
    return freeze({valid:reasons.length===0,reasons});
  }
  function buildPublicPlan(input={},now=Date.now()){
    const {observation,spot,forecast,decisionMath,assumptions}=input;
    const review=buildReview({observation,spot,forecast,decisionMath,assumptions},now);
    const sides=Object.fromEntries(['YES','NO'].map(side=>{
      const {actualTradeCosts,...publicSide}=review.sides[side];return [side,publicSide];
    }));
    const result=freeze({schemaVersion:'research-public-plan/v1',asOf:review.asOf,status:review.status,binding:review.binding,
      expiresAt:review.expiresAt,sourceAgesMs:review.sourceAgesMs,invalidation:review.invalidation,
      primaryEconomics:review.primaryEconomics,jevTreatment:review.jevTreatment,sides,challenge:review.challenge,
      executionEnabled:false,profitabilityVerified:false,privacy:'public_reference_no_private_inputs',limitations:review.limitations});
    currentEvidence.set(result,currentEvidence.get(review));return result;
  }
  const api={buildReview,buildPublicPlan,validatePlan,estimateOrderFees,evaluateQuantity,budgetComparison};
  if(typeof module!=='undefined')module.exports=api;root.ResearchReview=api;
})(globalThis);
