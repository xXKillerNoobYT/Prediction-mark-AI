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
    for(const side of ['YES','NO'])for(const value of model.sides[side]){
      const {action,quantity,limits}=value,reasons=[...value.reasons];
      const appEntry=action==='BUY'&&args.executionBook?.scope==='app-owned-entry';
      if(appEntry){
        const run=app?.book.activeRun,problem=!appReady?app?.book.reason||args.executionBook.reason||'own_ledger_unavailable':app.book.currentRound.initialBuyBlockedReason;
        if(problem)reasons.push(problem);
        if(!run||run.closedAt!==null||run.quantitySettingsFingerprint!==S.fingerprint(args.orderSizing))reasons.push('own_run_unavailable');
        else if(quantity>run.maxContractsPerCycle||limits?.recommendedCents>run.maxPriceCents)reasons.push('entry_limit_reached');
        if(!Number.isSafeInteger(app?.book.budget?.availableDeclaredCents)||quantity*limits?.recommendedCents>app.book.budget.availableDeclaredCents)reasons.push('declared_cap_exceeded');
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
      const fee=privateContext?.ticket?.verified&&privateContext.binding?.side===side&&privateContext.binding?.mode===(action==='CLOSE'?'CLOSE':'BUY')
        &&privateContext.ticket.quantity===quantity&&privateContext.ticket.limitCents===limits?.recommendedCents
        &&Number.isFinite(privateContext.ticket.feesCents)&&privateContext.ticket.feesCents>=0?privateContext.ticket.feesCents:null;
      const entryFees=held&&Number.isFinite(position.entryFeesCents)?position.entryFeesCents*quantity/position.quantity:null;
      const reviewedTradingNetCents=fee!==null&&limits&&(action==='CLOSE'||Number.isFinite(value.exitFeeReserveCents))?A.marginalValue({action,quantity,priceCents:limits.recommendedCents,
        probability:value.probability,feesCents:fee+(action==='CLOSE'?0:value.exitFeeReserveCents*quantity)}):null;
      sides[side].push(Object.freeze({...value,tabId,collectorCommandId,eligibilityScope:appEntry?'app-owned-entry':'verified-private-context',reasons,eligible:reasons.length===0,
        syncEligible:reasons.length===0&&privateContext?.ticket?.verified===true&&privateContext.binding?.side===side
          &&privateContext.binding?.mode===(action==='CLOSE'?'CLOSE':'BUY'),feeCents:fee,reviewedTradingNetCents,
        netProfitCents:value.estimatedProceedsCents!==null&&value.entryCostCents!==null&&entryFees!==null&&fee!==null
          ?value.estimatedProceedsCents-value.entryCostCents-entryFees-fee:null}));
    }
    return {...model,sides,position:app?appPosition:knownPosition?position:{state:'unknown'},orders:app?app.orders:knownOrders?orders:{state:'unknown'},positionScope:app?'app-owned-entry':'verified-private-context'};
  }
  function ratings(args,now=Date.now()){
    const model=A.buildScenarios({...args,position:{state:'unknown'}},now);
    const quotes=P.quoteStatuses(args.observation,now,5000),sides={};
    for(const side of ['YES','NO']){
      const value=model.sides[side].find(option=>option.action==='BUY');
      const ready=value?.publicInputsReady===true&&value.quoteStateVerified&&value.quoteKind==='observed'
        &&quotes[side]?.askStatus==='fresh'&&!args.forecast?.researchOnly;
      sides[side]=[{side,action:'BUY',threshold:args.threshold,eligible:false,syncEligible:false,
        reasons:['own_submission_unresolved'],ratingLabel:'Advisory entry EV',publicInputsReady:ready,
        strength:ready?value.strength:null,limits:ready?value.limits:null,quantity:value?.quantity,
        askCents:ready?value.askCents:null,quoteKind:value?.quoteKind,quoteObservedAt:ready?value.currentQuoteObservedAt:null,
        expiresAt:value?.expiresAt,entryTradingNetCents:ready?value.entryTradingNetCents:null,exitFeeReserveCents:value?.exitFeeReserveCents}];
    }
    return {current:model.current,sides,position:{state:'unknown'},orders:{state:'unknown'},purpose:'ratings_only'};
  }
  const api={build,ratings,appContext,rating:A.rating,POLICY:A.POLICY};
  if(typeof module!=='undefined')module.exports=api;root.Proposals=api;
})(globalThis);
