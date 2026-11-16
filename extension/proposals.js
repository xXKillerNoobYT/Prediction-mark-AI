(function(root){
  'use strict';
  const E=typeof module!=='undefined'?require('./estimate.js'):root.Estimates;
  const P=typeof module!=='undefined'?require('./public-records.js'):root.PublicRecords;
  const S=typeof module!=='undefined'?require('./order-sizing.js'):root.OrderSizing;
  const POLICY='price-aware-action-v1';
  const rating=(edge,confidence)=>Number.isFinite(edge)&&Number.isInteger(confidence)
    ?Math.min(confidence,Math.max(1,Math.min(10,1+Math.floor(Math.max(0,edge-3)/2)))):null;
  function build({forecast,observation,spot,running,jevRunning=running,entry,privateContext,tabId,collectorCommandId,threshold=7,sessionDeadline=null,orderSizing},now=Date.now()) {
    threshold=Number.isInteger(threshold)&&threshold>=1&&threshold<=10?threshold:7;
    const estimate=E.buildEstimate(forecast),s=P.snapshot(observation,spot,!running,'unknown',now);
    const identity=o=>P.contractFingerprint?P.contractFingerprint(o):JSON.stringify([o?.roundKey,o?.terms]);
    const contractFingerprint=identity(observation);
    const current=!!estimate&&running&&jevRunning&&s.liveUsable&&forecast.roundKey===observation?.roundKey
      &&(forecast.contractFingerprint||identity(forecast.inputObservation))===contractFingerprint&&now<Date.parse(forecast.expiresAt);
    const position=privateContext?.position,orders=privateContext?.orders;
    const privateFresh=!!privateContext&&!!observation?.roundKey&&privateContext.binding?.roundKey===observation.roundKey
      &&privateContext.binding?.sourceUrl===observation.sourceUrl&&privateContext.binding?.collectorCommandId===collectorCommandId
      &&privateContext.binding?.contractFingerprint===contractFingerprint
      &&now-Date.parse(privateContext.observedAt)>=0&&now-Date.parse(privateContext.observedAt)<5000;
    const knownOrders=privateFresh&&orders?.state==='known'&&['submissionPendingQuantity','pendingEntryQuantity','filledEntryQuantity','pendingCloseQuantity','filledCloseQuantity']
      .every(field=>Number.isSafeInteger(orders[field])&&orders[field]>=0);
    const knownPosition=privateFresh&&(position?.state==='none'||position?.state==='held'
      &&['YES','NO'].includes(position.side)&&Number.isSafeInteger(position.quantity)&&position.quantity>0);
    const held=knownPosition&&position.state==='held';
    const scenarios=observation?E.quoteScenarios(observation,now):{};
    const liveQuotes=P.quoteStatuses(observation,now,5000);
    const sides={YES:[],NO:[]};
    for(const side of ['YES','NO']) {
      const q=scenarios[side],p=estimate?(side==='YES'?estimate.probabilityYes:1-estimate.probabilityYes):null;
      const maximum=estimate?E.sideMaximumCents(estimate.probabilityYes,side):null;
      const low=q&&maximum!==null?Math.max(1,Math.min(Math.floor(q.bid),maximum-2)):null;
      const preferred=low!==null?Math.max(low,Math.min(Math.floor((q.bid+q.ask)/2),Math.max(low,maximum-1))):null;
      const actual=liveQuotes[side]?.status==='fresh'&&q&&!q.implied;
      const buyEdge=q?.fresh&&p!==null?p*100-q.ask-2:null;
      const closeEdge=q?.fresh&&p!==null?q.bid-2-p*100:null;
      const holdEdge=q?.fresh&&p!==null?p*100-(q.bid-2):null;
      const common={side,roundKey:observation?.roundKey||null,sourceUrl:observation?.sourceUrl||null,tabId,collectorCommandId,
        inputAsOf:forecast?.inputAsOf||null,inputFingerprint:forecast?.inputFingerprint||null,contractFingerprint,expiresAt:forecast?.expiresAt||null,
        quoteKind:q?q.implied?'implied':'observed':'unavailable',quoteObservedAt:q?.observedAt||null,currentQuoteObservedAt:liveQuotes[side]?.observedAt||null,
        threshold,sessionDeadline,policy:POLICY,ratingLabel:'Price-aware heuristic capped by recommendation strength; not win probability',recommendationStrength:current?estimate?.strength:null,actionConfidence:current&&Number.isFinite(forecast?.actionConfidence)&&forecast.actionConfidence>=0&&forecast.actionConfidence<=1?forecast.actionConfidence:null,probability:current?p:null,forecastAgeMs:forecast?now-Date.parse(forecast.inputAsOf):null,
        feeCents:null,hypotheticalFeeCents:2,netProfitCents:null};
      const actions=held&&position.side===side?['BUY_MORE','HOLD','CLOSE']:['BUY'];
      for(const action of actions) {
        const edge=action==='CLOSE'?closeEdge:action==='HOLD'?holdEdge:buyEdge;
        const strength=current&&actual?rating(edge,estimate?.strength):null;
        const reasons=[];
        if(!s.liveUsable)reasons.push('live_inputs_unavailable');
        if((action==='BUY'||action==='BUY_MORE')&&forecast?.modelAction!==side)reasons.push(forecast?.modelAction==='WAIT'?'model_wait':!['YES','NO'].includes(forecast?.modelAction)?'model_action_unverified':'model_recommends_other_side');
        if(action!=='CLOSE'&&!current)reasons.push('forecast_unavailable_or_changed');
        if(action==='CLOSE'&&(!running||!s.usable))reasons.push('observation_unavailable');
        if(!actual)reasons.push('fresh_observed_quote_required');
        if(!knownOrders)reasons.push('order_state_unknown');
        if(knownOrders&&orders.submissionPendingQuantity>0)reasons.push('order_submission_pending');
        if(!knownPosition)reasons.push('position_state_unknown');
        if(action!=='CLOSE'&&(strength===null||strength<threshold))reasons.push('strength_below_entry_threshold');
        let available=0,quantity=1,limits=null;
        if(action==='CLOSE') {
          if(!held||position.side!==side)reasons.push('matching_position_required');
          available=knownOrders&&held&&Number.isInteger(position.availableCloseQuantity)?Math.min(position.availableCloseQuantity,position.quantity-orders.pendingCloseQuantity):0;
          quantity=available;
          if(!Number.isInteger(available)||available<1)reasons.push('close_quantity_unavailable');
          if(q?.fresh)limits={minimumCents:Math.max(1,Math.floor(q.bid)),recommendedCents:Math.max(1,Math.floor(q.bid)),maximumCents:Math.min(99,Math.max(1,Math.ceil(q.ask)))};
        }else if(action==='HOLD') {
          quantity=0;reasons.push('hold_has_no_form_action');
        }else {
          limits=current&&actual&&maximum!==null?{minimumCents:low,recommendedCents:preferred,maximumCents:maximum}:null;
          if(knownOrders&&(orders.pendingEntryQuantity>0||orders.pendingCloseQuantity>0))reasons.push('order_pending');
          if(held&&position.side!==side)reasons.push('opposite_position_held');
          if(!['none','filled'].includes(entry?.state)||entry?.hold!==false)reasons.push('research_entry_held');
          if(!limits||limits.maximumCents===null||!q||q.ask>limits.maximumCents)reasons.push('ask_above_maximum');
        }
        const sizing=action==='BUY'||action==='BUY_MORE'?S.resolve(orderSizing,actual?q:null,limits?.recommendedCents):null;
        if(sizing){quantity=sizing.quantity||0;if(sizing.reason)reasons.push(sizing.reason);}
        if(limits&&!Object.values(limits).every(value=>Number.isInteger(value)&&value>=1&&value<=99))reasons.push('limit_unavailable');
        const entryCost=held&&Number.isFinite(position.averageEntryCents)?quantity*position.averageEntryCents:null;
        const entryFees=held&&Number.isFinite(position.entryFeesCents)?position.entryFeesCents*quantity/position.quantity:null;
        const fee=privateContext?.ticket?.verified&&privateContext.binding?.side===side&&privateContext.binding?.mode===(action==='CLOSE'?'CLOSE':'BUY')
          &&privateContext.ticket.quantity===quantity&&privateContext.ticket.limitCents===limits?.recommendedCents
          &&Number.isFinite(privateContext.ticket.feesCents)?privateContext.ticket.feesCents:null;
        const proceeds=action==='CLOSE'&&actual&&limits?limits.recommendedCents*quantity:null;
        const syncEligible=reasons.length===0&&privateContext?.ticket?.verified===true&&privateContext.binding?.side===side
          &&privateContext.binding?.mode===(action==='CLOSE'?'CLOSE':'BUY');
        const proposal={...common,action,mode:action==='CLOSE'?'CLOSE':action==='HOLD'?'HOLD':'BUY',strength,scenarioEdgeCents:edge,
          quantity,sizing,availableCloseQuantity:action==='CLOSE'?available:null,limits,eligible:reasons.length===0,syncEligible,reasons,
          feeCents:fee,estimatedProceedsCents:proceeds,entryCostCents:entryCost,
          netProfitCents:proceeds!==null&&entryCost!==null&&entryFees!==null&&fee!==null?proceeds-entryCost-entryFees-fee:null,
          hypotheticalNetProfitCents:proceeds!==null&&entryCost!==null?proceeds-entryCost-2*quantity-2:null,
          incrementalCostCents:action==='BUY'||action==='BUY_MORE'?actual&&quantity?q.ask*quantity:null:null,
          resultingQuantity:action==='BUY'||action==='BUY_MORE'?(held?position.quantity:0)+quantity:held?position.quantity:null,
          settlementValueCents:held&&p!==null?p*100*position.quantity:null};
        if(action==='CLOSE'&&!current&&actual){proposal.inputAsOf=q.observedAt;proposal.expiresAt=new Date(Math.min(Date.parse(q.observedAt)+5000,Date.parse(observation.window.end))).toISOString();}
        proposal.id=JSON.stringify([proposal.roundKey,side,action,proposal.inputAsOf,proposal.inputFingerprint,limits]);
        sides[side].push(Object.freeze(proposal));
      }
    }
    return {policy:POLICY,current,sides,position:knownPosition?position:{state:'unknown'},orders:knownOrders?orders:{state:'unknown'}};
  }
  const api={build,rating,POLICY};
  if(typeof module!=='undefined')module.exports=api;
  root.Proposals=api;
})(globalThis);
