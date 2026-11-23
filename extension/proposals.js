(function(root){
  'use strict';
  const P=typeof module!=='undefined'?require('./public-records.js'):root.PublicRecords;
  const A=typeof module!=='undefined'?require('./auto-policy.js'):root.AutoPolicy;
  const S=typeof module!=='undefined'?require('./order-sizing.js'):root.OrderSizing;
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
    const available=knownOrders&&held&&Number.isInteger(position.availableCloseQuantity)?Math.min(position.availableCloseQuantity,position.quantity-orders.pendingCloseQuantity):0;
    const model=A.buildScenarios({...args,position:knownPosition?{...position,availableCloseQuantity:available}:{state:'unknown'}},now);
    const sides={YES:[],NO:[]};
    for(const side of ['YES','NO'])for(const value of model.sides[side]){
      const {action,quantity,limits}=value,reasons=[...value.reasons];
      if(!knownOrders)reasons.push('order_state_unknown');
      if(knownOrders&&orders.submissionPendingQuantity>0)reasons.push('order_submission_pending');
      if(!knownPosition)reasons.push('position_state_unknown');
      if(action==='BUY'||action==='BUY_MORE'){
        if(knownOrders&&(orders.pendingEntryQuantity>0||orders.pendingCloseQuantity>0))reasons.push('order_pending');
        if(knownOrders){const exposure=S.entryExposureProblem(orders,side,observation.roundKey);if(exposure)reasons.push(exposure);}
        if(!P.researchEntryAllowed(entry,observation?.roundKey,{running:args.running===true&&(args.jevRunning??args.running)===true,allowReported:true,now}))reasons.push('research_entry_held');
      }
      const fee=privateContext?.ticket?.verified&&privateContext.binding?.side===side&&privateContext.binding?.mode===(action==='CLOSE'?'CLOSE':'BUY')
        &&privateContext.ticket.quantity===quantity&&privateContext.ticket.limitCents===limits?.recommendedCents
        &&Number.isFinite(privateContext.ticket.feesCents)&&privateContext.ticket.feesCents>=0?privateContext.ticket.feesCents:null;
      const entryFees=held&&Number.isFinite(position.entryFeesCents)?position.entryFeesCents*quantity/position.quantity:null;
      const reviewedTradingNetCents=fee!==null&&limits&&(action==='CLOSE'||Number.isFinite(value.exitFeeReserveCents))?A.marginalValue({action,quantity,priceCents:limits.recommendedCents,
        probability:value.probability,feesCents:fee+(action==='CLOSE'?0:value.exitFeeReserveCents*quantity)}):null;
      sides[side].push(Object.freeze({...value,tabId,collectorCommandId,eligibilityScope:'verified-private-context',reasons,eligible:reasons.length===0,
        syncEligible:reasons.length===0&&privateContext?.ticket?.verified===true&&privateContext.binding?.side===side
          &&privateContext.binding?.mode===(action==='CLOSE'?'CLOSE':'BUY'),feeCents:fee,reviewedTradingNetCents,
        netProfitCents:value.estimatedProceedsCents!==null&&value.entryCostCents!==null&&entryFees!==null&&fee!==null
          ?value.estimatedProceedsCents-value.entryCostCents-entryFees-fee:null}));
    }
    return {...model,sides,position:knownPosition?position:{state:'unknown'},orders:knownOrders?orders:{state:'unknown'}};
  }
  const api={build,rating:A.rating,POLICY:A.POLICY};
  if(typeof module!=='undefined')module.exports=api;root.Proposals=api;
})(globalThis);
