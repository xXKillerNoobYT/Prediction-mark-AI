(function(root){
  'use strict';
  const E=typeof module!=='undefined'?require('./estimate.js'):root.Estimates;
  const P=typeof module!=='undefined'?require('./public-records.js'):root.PublicRecords;
  const S=typeof module!=='undefined'?require('./order-sizing.js'):root.OrderSizing;
  const POLICY='ev-entry-action-v3';
  const rating=(edge,confidence)=>Number.isFinite(edge)&&Number.isInteger(confidence)
    ?Math.min(confidence,Math.max(1,Math.min(10,1+Math.floor(Math.max(0,edge-3)/2)))):null;
  const decimal=(numerator,denominator)=>Number(`${numerator}e-${denominator.toString().length-1}`);
  function ratioNumber(numerator,denominator){
    if(numerator===0n)return 0;
    const magnitude=numerator<0n?-numerator:numerator;
    const scale=Math.max(0,denominator.toString().length-magnitude.toString().length+20);
    const digits=numerator*10n**BigInt(scale)/denominator;
    return Number(`${digits}e-${scale}`)||(numerator<0n?-Number.MIN_VALUE:Number.MIN_VALUE);
  }
  function displayProbability({numerator,denominator}){
    // The displayed probability keeps its decimal precision independently of entry math.
    const rounded=(numerator*1000000000000n+denominator/2n)/denominator;
    return Number(`${rounded}e-12`);
  }
  function proposalRatio(probability,ratio){
    if(!Number.isFinite(probability)||probability<0||probability>1)return null;
    if(ratio===undefined)return E.probabilityRatio(probability);
    if(!ratio||typeof ratio!=='object'||Array.isArray(ratio)||Object.keys(ratio).length!==2)return null;
    const {numerator,denominator}=ratio??{};
    if(typeof numerator!=='string'||typeof denominator!=='string'
      || !/^(0|[1-9][0-9]{0,335})$/.test(numerator)||!/^[1-9][0-9]{0,335}$/.test(denominator))return null;
    const value={numerator:BigInt(numerator),denominator:BigInt(denominator)};
    return value.numerator<=value.denominator&&displayProbability(value)===probability?value:null;
  }
  function cappedRatio(yes,side,ceiling){
    if(ceiling===null)return null;
    const {numerator,denominator}=yes, cap=E.probabilityRatio(ceiling);
    const sideNumerator=side==='YES'?numerator:denominator-numerator;
    return sideNumerator*cap.denominator>cap.numerator*denominator?cap:{numerator:sideNumerator,denominator};
  }
  function validateEvHistory(history){
    if(!history||typeof history!=='object'||Array.isArray(history))return null;
    const {wins,losses,settled,pending}=history;
    if(![wins,losses,settled,pending].every(n=>Number.isSafeInteger(n)&&n>=0)
      ||settled>100||wins+losses!==settled)return null;
    const actualRate=settled?wins/settled:null,evRate=settled?Math.min(actualRate,.5):null;
    return history.actualRate===actualRate&&history.evRate===evRate?history:null;
  }
  function estimateEvHistory(history){
    if(!validateEvHistory(history))return null;
    // The remaining alternating slots always end in a loss.
    const wins=history.wins+Math.floor((100-history.settled)/2),estimatedRate=wins/100;
    return {wins,losses:100-wins,estimatedRate,evRate:Math.min(.5,estimatedRate)};
  }
  function entryHistory(book){
    const history=book?.evHistory;
    if(history==null)return {key:null,ceiling:book?.scope==='app-owned-entry' ? .5 : 1};
    const estimate=estimateEvHistory(history);
    if(!estimate)return {key:null,ceiling:null};
    // A reservation changes pending. Bind approval to the actual settled sample.
    const key=history.settled?`${history.wins}/${history.settled}`:null;
    return {key,ceiling:estimate.evRate};
  }
  function matchesEntryHistory(proposal,book){
    const {key,ceiling}=entryHistory(book);
    if(ceiling===null||(proposal?.entryHistoryKey??null)!==key)return false;
    if(proposal?.probabilityRatio===undefined&&ceiling===1)return true;
    const value=proposalRatio(proposal?.probability,proposal?.probabilityRatio), cap=E.probabilityRatio(ceiling);
    return !!value&&value.numerator*cap.denominator<=cap.numerator*value.denominator;
  }
  function weightedEntry(forecast,observation,now){
    const stats = forecast.btcCycleStats;
    const input = forecast.inputObservation;
    if (!stats || forecast.researchOnly || !['YES','NO'].includes(stats.side)
      || stats.crossCount!==672 || stats.winCount!==672
      || input?.roundKey!==observation.roundKey
      || input.acquisition?.generation!==observation.acquisition?.generation
      || P.contractFingerprint(input)!==P.contractFingerprint(observation)) return null;

    const exact = Object.hasOwn(stats,'crossHits') || Object.hasOwn(stats,'winHits');
    const valid = (rate,hits,count) => exact
      ? Number.isInteger(hits) && hits>=0 && hits<=count && rate===100*hits/count
      : Number.isInteger(rate) && rate>=0 && rate<=100;
    if (!valid(stats.winPercent,stats.winHits,stats.winCount)
      || !valid(stats.crossPercent,stats.crossHits,stats.crossCount)) return null;

    const asOf = Date.parse(forecast.inputAsOf);
    const end = Date.parse(input.window?.end), remaining = end-asOf;
    if (!Number.isSafeInteger(remaining) || remaining<30000 || remaining>870000
      || stats.secondsLeft!==Math.ceil(remaining/5000)*5
      || !P.snapshot(input,input.spotContext,false,'unknown',asOf).liveUsable) return null;
    // The final point is active at exactly 30 seconds left. Every other point
    // expires when the next checkpoint is reached.
    const checkpointUntil = stats.secondsLeft===30 ? end-29999 : end-(stats.secondsLeft-5)*1000;
    if (now<asOf || now>=checkpointUntil) return null;

    const {numerator,denominator} = E.probabilityRatio(forecast.probabilityYes);
    const chartDenominator = BigInt(exact?stats.winCount:100);
    const chartWins = BigInt(exact?stats.winHits:stats.winPercent);
    const chartYes = stats.side==='YES'?chartWins:chartDenominator-chartWins;
    const chartWeight = BigInt(remaining), totalWeight = 1740000n;
    const blendedNumerator = numerator*chartDenominator*(totalWeight-chartWeight) + chartYes*denominator*chartWeight;
    const blendedDenominator = denominator*chartDenominator*totalWeight;
    return {ratio:{numerator:blendedNumerator,denominator:blendedDenominator},checkpointUntil};
  }
  // Signed percent of a full payout, equal to cents per $1 contract.
  // Score 1 is the fallback below the floor for score 2.
  const entryFloors=Object.freeze([null,null,-30,-20,-10,0,10,20,25,30,35]);
  function entryEdgeFloor(score){
    return Number.isInteger(score)&&score>=2&&score<=10?entryFloors[score]:null;
  }
  function entryValue(p,ask,reserve,exact){
    const fee=E.probabilityRatio(reserve);
    const denominator=p.denominator*fee.denominator;
    const available=100n*p.numerator*fee.denominator-(2n*fee.denominator+fee.numerator)*p.denominator;
    const numerator=available-BigInt(ask)*denominator;
    // The largest whole-cent limit strictly below the fee-adjusted valuation.
    const maximum=Number((available-1n)/denominator);
    let score=1;
    for(let band=2;band<=10;band++)if(numerator>=BigInt(entryEdgeFloor(band))*denominator)score=band;
    return {score,netCents:exact?ratioNumber(numerator,denominator):decimal(numerator,denominator),
      maximum:maximum>=1?Math.min(99,maximum):null};
  }
  const fresh=(value,now)=>Number.isFinite(Date.parse(value))&&Date.parse(value)<=now&&now-Date.parse(value)<5000;
  function inactiveBookRow(o,side,now){
    if(!['YES','NO'].includes(side)||!(Date.parse(o?.window?.start)<=now&&now<Date.parse(o?.window?.end)))return null;
    const rows=o.pairs?.filter(row=>row.side===side);
    if(rows?.length!==1)return null;
    const row=rows[0],e=row.quoteEvidence;
    const times=[row.observedAt,e?.receivedAt,e?.validatedAt,e?.identityVerifiedAt,e?.metadataReceivedAt];
    if(row.provenance!=='companion-public-book'||e?.kind!=='companion-public-book'||e.quoteState!=='inactive'
      ||e.eventState!=='ARSENAL_EVENT_STATE_ACTIVE'||e.contractTradability!=='EVENT_CONTRACT_TRADABILITY_TRADABLE'
      ||!e.instrumentId||e.instrumentId!==o.exchangeContractId||!e.eventId||!e.symbol||e.roundKey!==o.roundKey||e.sourceUrl!==o.sourceUrl
      ||row.observedAt!==e.sourceUpdatedAt||!times.every(at=>fresh(at,now)&&Date.parse(at)>=Date.parse(o.window.start))
      ||![row.bid,row.ask].every(n=>Number.isFinite(n)&&n>=0&&n<=100)||row.ask<=0||row.bid>row.ask)return null;
    return row;
  }
  function complementaryPrices(a,b){
    const x=E.probabilityRatio(a),y=E.probabilityRatio(b);
    return x.numerator*y.denominator+y.numerator*x.denominator===100n*x.denominator*y.denominator;
  }
  function initialBuyQuoteProof(o,side,now=Date.now()){
    const target=inactiveBookRow(o,side,now);
    if(!target)return null;
    const witnesses=o.pairs.filter(row=>row.quoteEvidence?.nativeTicketQuote);
    if(witnesses.length!==1)return null;
    const source=inactiveBookRow(o,witnesses[0].side,now),w=source?.quoteEvidence.nativeTicketQuote;
    if(!w||w.side!==source.side||w.bid!==source.bid||w.ask!==source.ask||w.roundKey!==o.roundKey||w.instrumentId!==o.exchangeContractId
      ||!fresh(w.observedAt,now)||Date.parse(w.observedAt)<Date.parse(o.window.start))return null;
    const rows=source===target?[target]:[source,target];
    const dates=[Date.parse(o.window.end),Date.parse(w.observedAt)+5000];
    for(const row of rows){
      const e=row.quoteEvidence;
      if(rows.length===2){
        if(!['eventId','symbol','sourceUpdatedAt','bidVenueTimestamp','askVenueTimestamp'].every(key=>e[key]===source.quoteEvidence[key])
          ||![e.bidVenueTimestamp,e.askVenueTimestamp].every(at=>fresh(at,now)&&Date.parse(at)>=Date.parse(o.window.start)))return null;
        dates.push(Date.parse(e.bidVenueTimestamp)+5000,Date.parse(e.askVenueTimestamp)+5000);
      }
      for(const at of [e.sourceUpdatedAt,e.receivedAt,e.validatedAt,e.identityVerifiedAt,e.metadataReceivedAt])dates.push(Date.parse(at)+5000);
    }
    if(rows.length===2&&(!complementaryPrices(source.bid,target.ask)||!complementaryPrices(source.ask,target.bid)))return null;
    return {side,bid:target.bid,ask:target.ask,instrumentId:o.exchangeContractId,roundKey:o.roundKey,sourceUrl:o.sourceUrl,validFrom:now,
      contractFingerprint:P.contractFingerprint(o),validUntil:Math.min(...dates),
      rows:rows.map(row=>({side:row.side,bid:row.bid,ask:row.ask,sourceUpdatedAt:row.observedAt,
        eventId:row.quoteEvidence.eventId,symbol:row.quoteEvidence.symbol}))};
  }
  function matchesEntryQuoteProof(o,proof,now=Date.now()){
    if(!proof||!Number.isFinite(proof.validFrom)||!Number.isFinite(proof.validUntil)||now<proof.validFrom||now>=proof.validUntil
      ||proof.validUntil>proof.validFrom+5000||proof.roundKey!==o?.roundKey||proof.sourceUrl!==o.sourceUrl
      ||proof.contractFingerprint!==P.contractFingerprint(o)||proof.instrumentId!==o.exchangeContractId
      ||!Array.isArray(proof.rows)||![1,2].includes(proof.rows.length))return false;
    const rows=proof.rows.map(original=>inactiveBookRow(o,original.side,now));
    if(!rows.every((row,i)=>row&&row.bid===proof.rows[i].bid&&row.ask===proof.rows[i].ask&&row.quoteEvidence.symbol===proof.rows[i].symbol
      &&row.quoteEvidence.eventId===proof.rows[i].eventId&&Date.parse(row.observedAt)>=Date.parse(proof.rows[i].sourceUpdatedAt)))return false;
    const w=rows.find(row=>row.side===proof.side);
    if(!w||w.ask!==proof.ask||w.bid!==proof.bid)return false;
    return rows.length===1||rows.every(row=>['sourceUpdatedAt','bidVenueTimestamp','askVenueTimestamp'].every(key=>row.quoteEvidence[key]===rows[0].quoteEvidence[key])
      &&[row.quoteEvidence.bidVenueTimestamp,row.quoteEvidence.askVenueTimestamp].every(at=>fresh(at,now)&&Date.parse(at)>=Date.parse(o.window.start)));
  }
  function buildScenarios({forecast,observation,spot,running,jevRunning=running,position,threshold=7,entryMode,sessionDeadline=null,orderSizing,runningCostEstimate,settlementFeeCents,executionBook},now=Date.now()) {
    threshold=Number.isInteger(threshold)&&threshold>=1&&threshold<=10?threshold:7;
    const estimate=E.buildEstimate(forecast),s=P.snapshot(observation,spot,!running,'unknown',now);
    const identity=o=>P.contractFingerprint?P.contractFingerprint(o):JSON.stringify([o?.roundKey,o?.terms]);
    const contractFingerprint=identity(observation);
    const current=!!estimate&&running&&jevRunning&&s.liveUsable&&forecast.roundKey===observation?.roundKey
      &&(forecast.contractFingerprint||identity(forecast.inputObservation))===contractFingerprint
      &&Date.parse(forecast.inputAsOf)>=Date.parse(observation.window.start)&&Date.parse(forecast.inputAsOf)<=now&&now<Date.parse(forecast.expiresAt);
    // Scenario position is supplied explicitly; it is never evidence of a live holding.
    const held=position?.state==='held'&&['YES','NO'].includes(position.side)&&Number.isSafeInteger(position.quantity)&&position.quantity>0;
    const scenarios=observation?E.quoteScenarios(observation,now):{};
    const liveQuotes=P.quoteStatuses(observation,now,5000);
    const quoteStateVerified=!observation?.pairs?.some(pair=>pair.quoteEvidence?.quoteState==='inactive');
    const roundCost=roundRunningCost(runningCostEstimate,observation?.window?.start,now);
    const exitFeeReserveCents=planningExitFeeCents(settlementFeeCents);
    const {key:entryHistoryKey,ceiling}=entryHistory(executionBook);
    const weighted=current?weightedEntry(forecast,observation,now):null;
    const sides={YES:[],NO:[]};
    for(const side of ['YES','NO']) {
      const q=scenarios[side],raw=E.sideRatio(estimate?.probabilityYes,side);
      const p=raw?decimal(raw.numerator,raw.denominator):null;
      const entryRatio=weighted?cappedRatio(weighted.ratio,side,ceiling):E.sideRatio(estimate?.probabilityYes,side,ceiling);
      const entryProbability=entryRatio?(weighted?displayProbability(entryRatio):decimal(entryRatio.numerator,entryRatio.denominator)):null;
      const exact=weighted&&entryRatio?Object.freeze({numerator:String(entryRatio.numerator),denominator:String(entryRatio.denominator)}):null;
      const actual=(liveQuotes[side]?.bidStatus==='fresh'||liveQuotes[side]?.askStatus==='fresh')&&q?.fresh===true&&!q.implied;
      const askReady=actual&&liveQuotes[side].askStatus==='fresh'&&Number.isFinite(q.ask),bidReady=actual&&liveQuotes[side].bidStatus==='fresh'&&Number.isFinite(q.bid)&&Math.floor(q.bid)>=1;
      const entryLimit=askReady?Math.max(1,Math.ceil(q.ask)):null;
      const valuation=current&&entryRatio&&askReady&&exitFeeReserveCents!==null?entryValue(entryRatio,entryLimit,exitFeeReserveCents,exact):null;
      const maximum=valuation?.maximum??null;
      const low=maximum!==null?Math.max(1,Math.min(Math.floor(Number.isFinite(q.bid)?q.bid:q.ask),maximum-2)):null;
      const buyEdge=askReady&&entryProbability!==null?(exact
        ?marginalValue({action:'BUY',quantity:1,priceCents:entryLimit,probability:entryProbability,probabilityRatio:exact,feesCents:2})
        :entryProbability*100-entryLimit-2):null;
      const closeEdge=bidReady&&p!==null?Math.min(99,Math.floor(q.bid))-2-p*100:null;
      const holdEdge=bidReady&&p!==null?p*100-(Math.min(99,Math.floor(q.bid))-2):null;
      const initialBuyProof=quoteStateVerified?null:initialBuyQuoteProof(observation,side,now);
      const common={side,roundKey:observation?.roundKey||null,sourceUrl:observation?.sourceUrl||null,
        inputAsOf:forecast?.inputAsOf||null,inputFingerprint:forecast?.inputFingerprint||null,contractFingerprint,expiresAt:forecast?.expiresAt||null,
        quoteKind:q?q.implied?'implied':'observed':'unavailable',quoteObservedAt:q?.observedAt||null,currentQuoteObservedAt:liveQuotes[side]?.observedAt||null,
        sessionDeadline,policy:POLICY,eligibilityScope:'public-scenario',quoteStateVerified,
        automaticReasons:quoteStateVerified?[]:['quote_state_unverified'],bidCents:actual?q.bid:null,askCents:actual?q.ask:null,ratingLabel:'Price-aware heuristic capped by recommendation strength; not win probability',recommendationStrength:current?estimate?.strength:null,actionConfidence:current&&Number.isFinite(forecast?.actionConfidence)&&forecast.actionConfidence>=0&&forecast.actionConfidence<=1?forecast.actionConfidence:null,probability:current?p:null,forecastAgeMs:forecast?now-Date.parse(forecast.inputAsOf):null,
        feeCents:null,hypotheticalFeeCents:2,netProfitCents:null};
      const actions=held&&position.side===side?['BUY_MORE','HOLD','CLOSE']:['BUY'];
      for(const action of actions) {
        const edge=action==='CLOSE'?closeEdge:action==='HOLD'?holdEdge:buyEdge;
        const entry=action==='BUY'||action==='BUY_MORE';
        const value=entry?valuation:null;
        const entryNet=value?.netCents??null;
        let strength=current&&actual?entry?value?.score??null:rating(edge,10):null;
        const quoteReady=action==='CLOSE'||action==='HOLD'?bidReady:askReady;
        const reasons=[];
        if(!s.liveUsable)reasons.push('live_inputs_unavailable');
        if(entry&&ceiling===null)reasons.push('entry_history_unverified');
        const witnessedBuy=action==='BUY'&&initialBuyProof;
        if(entry&&!quoteStateVerified&&!witnessedBuy)reasons.push('quote_state_unverified');
        if(entry&&entryNet!==null&&entryNet<=0)reasons.push('entry_edge_not_positive');
        if(entry&&forecast?.researchOnly)reasons.push('forecast_unavailable_or_changed');
        if(entry&&!['YES','NO','WAIT'].includes(forecast?.modelAction))reasons.push('model_action_unverified');
        if(action!=='CLOSE'&&!current)reasons.push('forecast_unavailable_or_changed');
        if(action==='CLOSE'&&(!running||!s.usable))reasons.push('observation_unavailable');
        if(!quoteReady)reasons.push('fresh_observed_quote_required');
        const minimum=entryMode==='manual'&&action==='BUY'?1:threshold;
        if(action!=='CLOSE'&&(strength===null||strength<minimum))reasons.push('strength_below_entry_threshold');
        let available=0,quantity=1,limits=null;
        if(action==='CLOSE') {
          if(!held||position.side!==side)reasons.push('matching_position_required');
          available=held&&Number.isSafeInteger(position.availableCloseQuantity)?Math.min(position.availableCloseQuantity,position.quantity):0;
          quantity=available;
          if(!Number.isInteger(available)||available<1)reasons.push('close_quantity_unavailable');
          if(bidReady){const bid=Math.min(99,Math.floor(q.bid));limits={minimumCents:bid,recommendedCents:bid,maximumCents:Number.isFinite(q.ask)?Math.min(99,Math.max(bid,Math.ceil(q.ask))):bid};}
        }else if(action==='HOLD') {
          quantity=0;reasons.push('hold_has_no_form_action');
        }else {
          limits=current&&askReady&&maximum!==null?{minimumCents:low,recommendedCents:entryLimit<=maximum?entryLimit:null,maximumCents:maximum}:null;
          if(held&&position.side!==side)reasons.push('opposite_position_held');
          if(!limits||limits.maximumCents===null||!askReady||entryLimit>limits.maximumCents)reasons.push('ask_above_maximum');
        }
        const sizing=action==='BUY'||action==='BUY_MORE'?S.resolve(orderSizing,actual?q:null,entryLimit):null;
        if(sizing){quantity=sizing.quantity||0;if(sizing.reason)reasons.push(sizing.reason);}
        if(entry&&quantity<1)strength=null;
        if(limits&&!Object.values(limits).every(value=>Number.isInteger(value)&&value>=1&&value<=99))reasons.push('limit_unavailable');
        const entryCost=held&&Number.isFinite(position.averageEntryCents)?quantity*position.averageEntryCents:null;
        const proceeds=action==='CLOSE'&&actual&&limits?limits.recommendedCents*quantity:null;
        const entryTradingNetCents=entryNet===null?null:quantity*entryNet;
        const entryPlanningNetCents=entryTradingNetCents!==null&&roundCost!==null?entryTradingNetCents-roundCost:null;
        const ratingLabel=entry?'Entry EV heuristic. Break-even scores 5. EV 6 through 10 require net edges of 10%, 20%, 25%, 30% and 35% of possible payouts after trading fees.'
          :`${action==='CLOSE'?'Exit':'Hold'}-value heuristic; not Jev confidence or win probability`;
        const proposal={...common,threshold:minimum,...(witnessedBuy?{quoteStateVerified:true,automaticReasons:[],initialBuyQuoteProof:initialBuyProof}:{}),
          ...(entry?{probability:current?entryProbability:null}:{}),...(entry&&entryHistoryKey?{entryHistoryKey}:{}),
          ...(entry&&exact?{probabilityRatio:exact}:{}),
          valuationLimitCents:entry?entryLimit:null,ratingLabel,publicInputsReady:current&&quoteReady,action,mode:action==='CLOSE'?'CLOSE':action==='HOLD'?'HOLD':'BUY',strength,scenarioEdgeCents:edge,
          quantity,sizing,availableCloseQuantity:action==='CLOSE'?available:null,limits,eligible:reasons.length===0,reasons,
          estimatedProceedsCents:proceeds,entryCostCents:entryCost,entryPlanningNetCents,entryTradingNetCents,exitFeeReserveCents,
          netAfterTradingCostsCents:entryTradingNetCents,netAfterAllCostsCents:entryPlanningNetCents,jevExpenseCents:roundCost,
          profitabilityBasis:'trading_fees_only',jevExpenseAllocation:'same-cycle operating expense; separate from action profitability',
          exitFeeReserveStatus:exitFeeReserveCents===null?'unverified':Number.isFinite(settlementFeeCents)&&settlementFeeCents>=2?'declared':'assumed',
          hypotheticalNetProfitCents:proceeds!==null&&entryCost!==null?proceeds-entryCost-4*quantity:null,
          incrementalCostCents:action==='BUY'||action==='BUY_MORE'?askReady&&quantity?entryLimit*quantity:null:null,
          resultingQuantity:action==='BUY'||action==='BUY_MORE'?(held?position.quantity:0)+quantity:held?position.quantity:null,
          settlementValueCents:held&&p!==null?p*100*position.quantity:null};
        if(action==='CLOSE'&&!current&&actual){proposal.inputAsOf=q.observedAt;proposal.expiresAt=new Date(Math.min(Date.parse(q.observedAt)+5000,Date.parse(observation.window.end))).toISOString();}
        const chartDeadline=entry?weighted?.checkpointUntil:null;
        if(chartDeadline) proposal.expiresAt=new Date(Math.min(Date.parse(proposal.expiresAt),chartDeadline)).toISOString();
        proposal.id=JSON.stringify([proposal.roundKey,side,action,proposal.inputAsOf,proposal.inputFingerprint,limits,
          ...(proposal.entryHistoryKey?[proposal.entryHistoryKey]:[]),...(chartDeadline?[chartDeadline,exact]:[])]);
        sides[side].push(Object.freeze(proposal));
      }
    }
    return {policy:POLICY,current,sides};
  }
  const positive=value=>Number.isSafeInteger(value)&&value>0;
  function planningExitFeeCents(value){
    return value==null?2:Number.isFinite(value)&&value>=0&&value<=1000000?Math.max(2,value):null;
  }
  function roundRunningCost(value,roundStart,now=Date.now()){
    const start=Date.parse(roundStart),at=Date.parse(value?.asOf);
    return ['assumed','calculated'].includes(value?.status)&&Number.isFinite(value.value)&&value.value>=0&&value.value<=1000000
      &&Number.isFinite(start)&&start%900000===0&&Date.parse(value.roundStart)===start&&start<=now&&now<start+900000
      &&at>=start&&at<=now?value.value:null;
  }
  function validLimits(v){
    return v&&Object.keys(v).every(key=>['maxContracts','maxOrders','maxSpendCents','maxLossCents','minRating','roundLimit','runningCostCentsPerOrder','maxPriceCents','maxContractsPerCycle'].includes(key))
      &&['maxSpendCents','maxContracts','maxOrders'].every(key=>positive(v[key]))
      &&(v.maxLossCents===undefined||positive(v.maxLossCents))
      &&Number.isSafeInteger(v.roundLimit)&&v.roundLimit>=0
      &&Number.isInteger(v.minRating)&&v.minRating>=1&&v.minRating<=10
      &&Number.isFinite(v.runningCostCentsPerOrder)&&v.runningCostCentsPerOrder>=0
      &&(v.maxPriceCents===undefined||Number.isInteger(v.maxPriceCents)&&v.maxPriceCents>=1&&v.maxPriceCents<=99)
      &&(v.maxContractsPerCycle===undefined||positive(v.maxContractsPerCycle));
  }
  function publicEligible(p,limits,now=Date.now()){
    return p?.eligible===true&&p.publicInputsReady===true&&p.quoteStateVerified!==false&&['BUY','BUY_MORE','CLOSE'].includes(p.action)&&['YES','NO'].includes(p.side)
      &&typeof p.id==='string'&&p.id.length>0&&positive(p.quantity)
      &&Number.isInteger(p.limits?.recommendedCents)&&p.limits.recommendedCents>=1&&p.limits.recommendedCents<=99
      &&Number.isInteger(limits?.minRating)&&limits.minRating>=1&&limits.minRating<=10
      &&Number.isInteger(p.strength)&&p.strength>=1&&p.strength<=10&&(p.action==='CLOSE'||p.strength>=limits.minRating)
      &&Number.isFinite(p.scenarioEdgeCents)&&p.scenarioEdgeCents>0&&Number.isFinite(p.probability)&&p.probability>=0&&p.probability<=1
      &&(p.probabilityRatio===undefined||!!proposalRatio(p.probability,p.probabilityRatio))
      &&(p.action==='CLOSE'||Number.isFinite(p.entryTradingNetCents)&&p.entryTradingNetCents>0)
      &&(p.reviewedTradingNetCents==null||Number.isFinite(p.reviewedTradingNetCents)&&p.reviewedTradingNetCents>0)
      &&Number.isFinite(Date.parse(p.expiresAt))&&now<Date.parse(p.expiresAt);
  }
  function select(proposals,limits,now=Date.now()){
    return (Array.isArray(proposals)?proposals:[]).filter(p=>publicEligible(p,limits,now))
      .sort((a,b)=>b.scenarioEdgeCents*b.quantity-a.scenarioEdgeCents*a.quantity)[0]||null;
  }
  function marginalValue({action,quantity,priceCents,probability,probabilityRatio,feesCents,reserveCents=0}){
    if(!['BUY','BUY_MORE','CLOSE'].includes(action)||!positive(quantity)||![priceCents,feesCents,reserveCents].every(Number.isFinite)
      ||priceCents<0||priceCents>100||feesCents<0||reserveCents<0)return null;
    const p=proposalRatio(probability,probabilityRatio);
    if(!p)return null;
    const exact=probabilityRatio!==undefined;
    // The reviewed fee is per order and the reserve is per contract. Combine
    // them as decimal ratios so rounding cannot change a threshold decision.
    const limit=E.probabilityRatio(priceCents), fee=E.probabilityRatio(feesCents);
    if(reserveCents){
      const reserve=E.probabilityRatio(reserveCents);
      fee.numerator=fee.numerator*reserve.denominator+reserve.numerator*fee.denominator*BigInt(quantity);
      fee.denominator*=reserve.denominator;
    }
    const denominator=p.denominator*limit.denominator*fee.denominator;
    const gross=BigInt(quantity)*(100n*p.numerator*limit.denominator-limit.numerator*p.denominator)*fee.denominator;
    const numerator=(action==='CLOSE'?-gross:gross)-fee.numerator*p.denominator*limit.denominator;
    const value=exact?ratioNumber(numerator,denominator):decimal(numerator,denominator);
    return Number.isFinite(value)?value:null;
  }
  function allInValue(input){const trading=marginalValue(input),running=input?.runningCostCents;
    return trading!==null&&Number.isFinite(running)&&running>=0?trading-running:null;
  }
  const api={buildScenarios,entryEdgeFloor,validateEvHistory,estimateEvHistory,matchesEntryHistory,initialBuyQuoteProof,matchesEntryQuoteProof,rating,POLICY,validLimits,publicEligible,select,marginalValue,allInValue,roundRunningCost,planningExitFeeCents};
  if(typeof module!=='undefined')module.exports=api;
  root.AutoPolicy=api;
})(globalThis);
