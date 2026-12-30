(function(root){
  'use strict';
  const P=typeof module!=='undefined'?require('./public-records.js'):root.PublicRecords;
  const A=typeof module!=='undefined'?require('./auto-policy.js'):root.AutoPolicy;
  const S=typeof module!=='undefined'?require('./order-sizing.js'):root.OrderSizing;
  function appContext(reply,now=Date.now()){
    const book=reply?.executionBook,s=reply?.snapshot,b=s?.binding,round=book?.currentRound;
    if(book?.schema!=='app-owned-entry/v1'||book.scope!=='app-owned-entry'||book.authority!=='projection-only'
      ||!b||typeof b!=='object'||Array.isArray(b)||!round||typeof round!=='object'||Array.isArray(round)
      ||!['roundKey','contractFingerprint'].every(key=>typeof b[key]==='string'&&b[key].trim().length>0
        &&typeof round[key]==='string'&&round[key].trim().length>0&&round[key]===b[key])
      ||!Number.isFinite(book.validatedAt)||now<book.validatedAt||now-book.validatedAt>=5000)return null;
    return {scope:'app-owned-entry',binding:b,observedAt:s.observedAt,position:round.ownPosition,orders:round.ownOrders,
      previousRounds:book.priorOwnedRounds,book};
  }
  function build(args,now=Date.now()){
    const {observation,privateContext,collectorCommandId,tabId,entry}=args;
    const contractFingerprint=P.contractFingerprint(observation),position=privateContext?.position,orders=privateContext?.orders;
    const privateFresh=!!privateContext&&!!observation?.roundKey&&privateContext.binding?.roundKey===observation.roundKey
      &&privateContext.binding?.sourceUrl===observation.sourceUrl&&privateContext.binding?.collectorCommandId===collectorCommandId
      &&privateContext.binding?.contractFingerprint===contractFingerprint
      &&now-Date.parse(privateContext.observedAt)>=0&&now-Date.parse(privateContext.observedAt)<5000;
    const knownOrders=privateFresh&&orders?.state==='known'&&['submissionPendingQuantity','pendingEntryQuantity','filledEntryQuantity','pendingCloseQuantity','filledCloseQuantity']
      .every(field=>Number.isSafeInteger(orders[field])&&orders[field]>=0);
    const knownPosition=privateFresh&&(position?.state==='none'||position?.state==='held'
      &&['YES','NO'].includes(position.side)&&Number.isSafeInteger(position.quantity)&&position.quantity>0);
    const held=knownPosition&&position.state==='held';
    const app=appContext({snapshot:privateContext,executionBook:args.executionBook},now);
    const appPosition=app?.position,appReady=privateFresh&&app?.book.state==='ready'&&app.book.reason===null;
    const available=knownOrders&&held&&Number.isInteger(position.availableCloseQuantity)?Math.min(position.availableCloseQuantity,position.quantity-orders.pendingCloseQuantity):0;
    const model=A.buildScenarios({...args,position:app?appPosition:knownPosition?{...position,availableCloseQuantity:available}:{state:'unknown'}},now);
    const sides={YES:[],NO:[]};
    for(const side of ['YES','NO'])for(const base of model.sides[side]){
      const review=args.preparedReview,guard=privateContext?.preparedEntryQuote;
      const applyingReview=privateFresh&&base.action==='BUY'&&base.quoteStateVerified===false&&review?.verified===true&&review.action==='BUY'
        &&typeof review.id==='string'&&typeof base.id==='string'&&guard?.proposalId===base.id&&review.proposalId===base.id
        &&review.side===side&&guard.proof?.side===side&&review.quantity===base.quantity&&review.limitCents===base.limits?.recommendedCents
        &&['tabId','documentId','collectorCommandId','roundKey','sourceUrl','contractFingerprint'].every(key=>review.binding?.[key]===privateContext.binding?.[key])
        &&A.matchesEntryQuoteProof(observation,guard.proof,now);
      const value=applyingReview?{...base,quoteStateVerified:true,reviewOnlyId:review.id,initialBuyQuoteProof:guard.proof,
        reasons:base.reasons.filter(code=>code!=='quote_state_unverified'),automaticReasons:[]}:base;
      const {action,quantity,limits}=value,reasons=[...value.reasons];
      const appEntry=action==='BUY'&&args.executionBook?.scope==='app-owned-entry';
      if(appEntry){
        const run=app?.book.activeRun;
        const problem=appReady?app.book.currentRound.initialBuyBlockedReason
          :args.executionBook.reason==='own_submission_unresolved'&&(!app||!privateFresh)?'fresh_entry_evidence_required'
          :args.executionBook.reason||'own_ledger_unavailable';
        if(problem)reasons.push(problem);
        // About can identify the public market while the order form still shows $TBD.
        // Side selection and editable settings are preparation steps, not identity evidence.
        const ticket=privateContext?.ticket;
        if(privateFresh&&ticket?.verified===false&&['ticket_target_pending','ticket_contract_identity',
          'ambiguous_ticket','current_market_not_verified'].includes(ticket.reason))reasons.push(ticket.reason);
        if(privateFresh&&S.currentEntrySeen(privateContext))reasons.push('current_entry_already_attempted');
        if(!run||run.closedAt!==null||run.quantitySettingsFingerprint!==S.fingerprint(args.orderSizing))reasons.push('own_run_unavailable');
        else if(quantity>run.maxContractsPerCycle||limits?.recommendedCents>run.maxPriceCents)reasons.push('entry_limit_reached');
      }else{
        if(!knownOrders)reasons.push('order_state_unknown');
        if(knownOrders&&orders.submissionPendingQuantity>0)reasons.push('order_submission_pending');
        if(!knownPosition)reasons.push('position_state_unknown');
      }
      if(action==='BUY'||action==='BUY_MORE'){
        if(!appEntry&&knownOrders&&(orders.pendingEntryQuantity>0||orders.pendingCloseQuantity>0))reasons.push('order_pending');
        if(!appEntry&&knownOrders){const exposure=S.entryExposureProblem(orders,side,observation.roundKey);if(exposure)reasons.push(exposure);}
        if(!P.researchEntryAllowed(entry,observation?.roundKey,{running:args.running===true&&(args.jevRunning??args.running)===true,allowReported:true,now}))reasons.push('research_entry_held');
      }
      const fee=privateFresh&&privateContext?.ticket?.verified&&privateContext.binding?.side===side&&privateContext.binding?.mode===(action==='CLOSE'?'CLOSE':'BUY')
        &&privateContext.ticket.quantity===quantity&&privateContext.ticket.limitCents===limits?.recommendedCents
        &&Number.isFinite(privateContext.ticket.feesCents)&&privateContext.ticket.feesCents>=0?privateContext.ticket.feesCents:null;
      const entryFees=held&&Number.isFinite(position.entryFeesCents)?position.entryFeesCents*quantity/position.quantity:null;
      const reviewedTradingNetCents=fee!==null&&limits&&(action==='CLOSE'||Number.isFinite(value.exitFeeReserveCents))?A.marginalValue({action,quantity,priceCents:limits.recommendedCents,
        probability:value.probability,probabilityRatio:value.probabilityRatio,feesCents:fee,
        reserveCents:action==='CLOSE'?0:value.exitFeeReserveCents}):null;
      const availableDeclaredCents=appEntry&&Number.isSafeInteger(app?.book.budget?.availableDeclaredCents)?app.book.budget.availableDeclaredCents:null;
      if(appEntry&&(availableDeclaredCents===null||entryDebit(quantity,limits?.recommendedCents,fee)>availableDeclaredCents))reasons.push('declared_cap_exceeded');
      if(action==='BUY'&&fee!==null&&(reviewedTradingNetCents===null||reviewedTradingNetCents<=0))reasons.push('reviewed_edge_not_positive');
      const validUntil=Math.min(value.initialBuyQuoteProof?.validUntil??Infinity,Date.parse(value.expiresAt),Date.parse(value.currentQuoteObservedAt)+5000,Date.parse(privateContext?.observedAt)+5000,
        appEntry?(app?.book.validatedAt??-Infinity)+5000:Infinity,Date.parse(observation?.window?.end));
      sides[side].push(Object.freeze({...value,tabId,collectorCommandId,availableDeclaredCents,validFrom:now,validUntil:Number.isFinite(validUntil)?validUntil:null,eligibilityScope:appEntry?'app-owned-entry':'verified-private-context',reasons,eligible:reasons.length===0,
        syncEligible:!value.initialBuyQuoteProof&&reasons.length===0&&(action!=='BUY'||args.entryMode!=='manual'||value.strength>=args.threshold)
          &&privateContext?.ticket?.verified===true&&privateContext.binding?.side===side
          &&privateContext.binding?.mode===(action==='CLOSE'?'CLOSE':'BUY'),feeCents:fee,reviewedTradingNetCents,
        netProfitCents:value.estimatedProceedsCents!==null&&value.entryCostCents!==null&&entryFees!==null&&fee!==null
          ?value.estimatedProceedsCents-value.entryCostCents-entryFees-fee:null}));
    }
    return {...model,sides,position:app?appPosition:knownPosition?position:{state:'unknown'},orders:app?app.orders:knownOrders?orders:{state:'unknown'},positionScope:app?'app-owned-entry':'verified-private-context'};
  }
  function entryDebit(quantity,limit,fee){
    if(!Number.isSafeInteger(quantity)||quantity<1||!Number.isSafeInteger(limit))return null;
    return quantity*limit+(fee??2*quantity);
  }
  // Eligibility is a projection. Native review and submission still revalidate their inputs.
  function entryDecision(p,minRating,now=Date.now()){
    const thresholdReason='strength_below_entry_threshold';
    const original=Array.isArray(p?.reasons)?p.reasons:[];
    const reasons=original.filter(value=>value!==thresholdReason);
    const add=value=>{if(!reasons.includes(value))reasons.push(value);};
    if(p?.action!=='BUY'||!['verified-private-context','app-owned-entry'].includes(p.eligibilityScope)
      ||p.eligible!==true&&!original.length)add('proposal_unavailable');
    if(!Number.isFinite(p?.validUntil)||!Number.isFinite(p?.validFrom)||!Number.isFinite(now)||now<p.validFrom||now>=p.validUntil)add('fresh_entry_evidence_required');
    if(p?.quoteStateVerified===false)add('quote_state_unverified');
    const requiredCents=entryDebit(p?.quantity,p?.limits?.recommendedCents,p?.feeCents);
    const shortfallCents=requiredCents!==null&&Number.isSafeInteger(p?.availableDeclaredCents)
      ?Math.max(0,requiredCents-p.availableDeclaredCents):null;
    if(shortfallCents>0)add('declared_cap_exceeded');
    if(p?.reviewedTradingNetCents!=null&&!(p.reviewedTradingNetCents>0))add('reviewed_edge_not_positive');
    if(!reasons.length&&!A.publicEligible({...p,eligible:true},{minRating:1},now))add('no_eligible_opportunity');
    const baseEligible=!reasons.length;
    if(!Number.isInteger(minRating)||minRating<1||minRating>10)add('entry_threshold_invalid');
    else if(!Number.isInteger(p?.strength)||p.strength<minRating)add(thresholdReason);
    return {side:p?.side??null,roundKey:p?.roundKey??null,contractFingerprint:p?.contractFingerprint??null,score:p?.strength??null,
      limitCents:p?.limits?.recommendedCents??null,quantity:p?.quantity??null,expiresAt:p?.expiresAt??null,
      availableDeclaredCents:p?.availableDeclaredCents??null,requiredCents,shortfallCents,baseEligible,eligible:!reasons.length,blocker:reasons[0]??null,reasons};
  }
  function manualEntryDecision(proposal,now=Date.now()){
    return entryDecision(proposal,1,now);
  }
  function reviewedEntryProblem(proposal,review,minRating){
    if(!Number.isInteger(minRating)||minRating<1||minRating>10)return 'entry_threshold_invalid';
    if(!Number.isSafeInteger(review?.feesCents)||review.feesCents<0||!Number.isFinite(proposal?.exitFeeReserveCents))
      return 'reviewed_edge_unverified';
    const order={action:'BUY',quantity:review.quantity,priceCents:review.limitCents,probability:proposal.probability,
      probabilityRatio:proposal.probabilityRatio,feesCents:review.feesCents,reserveCents:proposal.exitFeeReserveCents};
    const net=A.marginalValue(order);
    if(!Number.isFinite(net))return 'reviewed_edge_unverified';
    if(net<=0)return 'reviewed_edge_not_positive';
    if(minRating<=5)return null;
    const excess=A.marginalValue({...order,priceCents:order.priceCents+A.entryEdgeFloor(minRating)});
    return !Number.isFinite(excess)?'reviewed_edge_unverified':excess<0?'strength_below_entry_threshold':null;
  }
  function advisoryPrices(value){
    const {minimumCents,recommendedCents,maximumCents}=value.limits;
    const midpoint=Math.floor((value.bidCents+value.askCents)/2);
    const passive=Math.max(minimumCents,Math.min(midpoint,maximumCents-1));
    return {minimumCents,recommendedCents:recommendedCents??passive,maximumCents};
  }
  function ratings(args,now=Date.now()){
    const model=A.buildScenarios({...args,position:{state:'unknown'}},now);
    const quotes=P.quoteStatuses(args.observation,now,5000),sides={};
    // A matched, fresh public book can value a hypothetical entry even when
    // the exchange labels its quotes inactive. Never supply order limits here.
    const pairs=args.observation?.pairs;
    const inactiveBook=Array.isArray(pairs)&&pairs.length===2&&['YES','NO'].every(side=>{
      const pair=pairs.find(p=>p.side===side);
      return pair?.quoteEvidence?.kind==='companion-public-book'&&pair.quoteEvidence.quoteState==='inactive'
        &&Number.isFinite(pair.bid)&&Number.isFinite(pair.ask)
        &&quotes[side]?.bidStatus==='fresh'&&quotes[side]?.askStatus==='fresh';
    });
    for(const side of ['YES','NO']){
      const value=model.sides[side].find(option=>option.action==='BUY');
      const ready=value?.publicInputsReady===true&&(value.quoteStateVerified||inactiveBook)&&value.quoteKind==='observed'
        &&quotes[side]?.askStatus==='fresh'&&!args.forecast?.researchOnly;
      const advisoryPriceReason=!ready||quotes[side].bidStatus!=='fresh'||!Number.isFinite(value.bidCents)?'fresh_inputs'
        :!Number.isFinite(value.exitFeeReserveCents)?'fees':value.reasons.includes('entry_history_unverified')?'history'
        :!value.limits?'no_positive_limit':null;
      sides[side]=[{side,action:'BUY',threshold:args.threshold,eligible:false,syncEligible:false,
        reasons:['own_submission_unresolved'],ratingLabel:'Advisory entry EV',publicInputsReady:ready,
        strength:ready?value.strength:null,probability:ready?value.probability:null,limits:ready&&!inactiveBook?value.limits:null,quantity:value?.quantity,
        advisoryPriceReason,advisoryPrices:advisoryPriceReason?null:advisoryPrices(value),
        ...(inactiveBook?{quoteStateVerified:false,inactiveAdvisory:true}:{}),
        valuationLimitCents:ready?value.valuationLimitCents:null,askCents:ready?value.askCents:null,quoteKind:value?.quoteKind,quoteObservedAt:ready?value.currentQuoteObservedAt:null,
        expiresAt:value?.expiresAt,entryTradingNetCents:ready?value.entryTradingNetCents:null,exitFeeReserveCents:value?.exitFeeReserveCents}];
    }
    return {current:model.current,sides,position:{state:'unknown'},orders:{state:'unknown'},purpose:'ratings_only'};
  }
  const api={build,ratings,appContext,entryDecision,manualEntryDecision,reviewedEntryProblem,rating:A.rating,POLICY:A.POLICY};
  if(typeof module!=='undefined')module.exports=api;root.Proposals=api;
})(globalThis);
