(function(root){
  'use strict';
  const DEFAULT={mode:'manual',manualContracts:1,autoBudgetCents:null,autoMaxContracts:null,revision:0};
  function normalize(value){
    if(value===undefined)return {...DEFAULT};
    if(!value||!['manual','auto'].includes(value.mode)||!Number.isSafeInteger(value.manualContracts)||value.manualContracts<1
      ||!Number.isSafeInteger(value.revision)||value.revision<0)return null;
    const budget=value.autoBudgetCents,cap=value.autoMaxContracts;
    if(budget!==null&&(!Number.isSafeInteger(budget)||budget<1)||cap!==null&&(!Number.isSafeInteger(cap)||cap<1))return null;
    return {mode:value.mode,manualContracts:value.manualContracts,autoBudgetCents:budget,autoMaxContracts:cap,revision:value.revision};
  }
  const fingerprint=value=>{const policy=normalize(value);return policy?JSON.stringify(policy):null;};
  function resolve(value,quote,limitCents){
    const policy=normalize(value),base={policy,settingsFingerprint:fingerprint(value),quantity:null,
      budgetCents:policy?.mode==='auto'?policy.autoBudgetCents:null,estimatedNotionalCents:null,
      feesCents:null,totalCostCents:null,affordability:'unverified',reason:null};
    if(!policy)return {...base,reason:'sizing_settings_invalid'};
    if(!Number.isInteger(limitCents)||limitCents<1||limitCents>99||!Number.isFinite(quote?.ask)||quote.ask<0||quote.ask>100)
      return {...base,reason:'sizing_quote_unavailable'};
    if(policy.mode==='auto'&&(policy.autoBudgetCents===null||policy.autoMaxContracts===null))return {...base,reason:'auto_sizing_not_configured'};
    const quantity=policy.mode==='manual'?policy.manualContracts:Math.min(policy.autoMaxContracts,
      Math.floor(policy.autoBudgetCents/Math.max(quote.ask,limitCents)));
    const notional=quantity*limitCents;
    if(!Number.isSafeInteger(quantity)||quantity<1||!Number.isSafeInteger(notional))return {...base,reason:'quantity_outside_budget'};
    return {...base,quantity,estimatedNotionalCents:notional};
  }
  function validateProposal(proposal,value){
    if(!['BUY','BUY_MORE'].includes(proposal?.action)&&proposal?.mode!=='BUY')return null;
    const policy=normalize(value);
    if(!policy)return 'sizing_settings_invalid';
    const size=proposal.sizing,legacy=!size&&policy.mode==='manual'&&policy.manualContracts===1&&policy.revision===0;
    if(!legacy&&size?.settingsFingerprint!==fingerprint(policy))return 'sizing_settings_changed';
    if(!Number.isSafeInteger(proposal.quantity)||proposal.quantity<1)return 'entry_quantity_invalid';
    if(policy.mode==='manual')return proposal.quantity===policy.manualContracts?null:'entry_quantity_changed';
    if(policy.autoBudgetCents===null||policy.autoMaxContracts===null)return 'auto_sizing_not_configured';
    if(proposal.quantity>policy.autoMaxContracts||size?.budgetCents!==policy.autoBudgetCents
      ||proposal.quantity*proposal.limits?.recommendedCents>policy.autoBudgetCents)return 'quantity_outside_budget';
    return null;
  }
  function reviewError(proposal,value,review){
    const error=validateProposal(proposal,value);if(error)return error;
    if(!['BUY','BUY_MORE'].includes(proposal.action))return null;
    if(!Number.isFinite(review?.feesCents)||review.feesCents<0)return 'actual_fees_unverified';
    const policy=normalize(value),total=review.quantity*review.limitCents+review.feesCents;
    if(!Number.isFinite(total)||total<0)return 'actual_total_unverified';
    return policy.mode==='auto'&&total>policy.autoBudgetCents?'review_total_exceeds_budget':null;
  }
  function entryExposureProblem(orders,side,roundKey){
    const unknown='order_exposure_unknown',filled={BUY:{YES:0,NO:0},CLOSE:{YES:0,NO:0}},ids=new Set();
    if(orders?.state!=='known'||!['YES','NO'].includes(side)||typeof roundKey!=='string'||!roundKey
      ||!['filledEntryQuantity','filledCloseQuantity'].every(key=>Number.isSafeInteger(orders[key])&&orders[key]>=0)
      ||orders.items!==undefined&&!Array.isArray(orders.items))return unknown;
    for(const item of orders.items||[]){
      if(!item||!Number.isSafeInteger(item.quantity)||item.quantity<1||!Number.isSafeInteger(item.filledQuantity)
        ||item.filledQuantity<0||item.filledQuantity>item.quantity
        ||!['SUBMITTING','PENDING','PARTIALLY_FILLED','FILLED','CANCELED','REJECTED','EXPIRED','SETTLED'].includes(item.status)
        ||['FILLED','SETTLED'].includes(item.status)&&item.filledQuantity!==item.quantity)return unknown;
      if(!item.filledQuantity)continue;
      if(!['BUY','CLOSE'].includes(item.action)||!['YES','NO'].includes(item.side)||item.roundKey!==roundKey)return unknown;
      if(item.id!==undefined&&item.id!==null){if(typeof item.id!=='string'||!item.id||ids.has(item.id))return unknown;ids.add(item.id);}
      filled[item.action][item.side]+=item.filledQuantity;
      if(!Number.isSafeInteger(filled[item.action][item.side]))return unknown;
    }
    if(filled.BUY.YES+filled.BUY.NO!==orders.filledEntryQuantity||filled.CLOSE.YES+filled.CLOSE.NO!==orders.filledCloseQuantity
      ||['YES','NO'].some(value=>filled.CLOSE[value]>filled.BUY[value]))return unknown;
    const opposite=side==='YES'?'NO':'YES';
    return filled.BUY[opposite]>filled.CLOSE[opposite]?'opposite_entry_fill_unresolved':null;
  }
  // A matching broker entry prevents another initial buy, regardless of who
  // placed it. It is never a receipt or a credit to the app's own ledger.
  function currentEntrySeen(snapshot){
    const {binding,position,orders}=snapshot||{};
    if(!binding?.roundKey||!binding.contractFingerprint||snapshot.contractFingerprint!==binding.contractFingerprint)return false;
    if(snapshot.entryObservedFor===binding.contractFingerprint)return true;
    if(position?.state==='held'&&['YES','NO'].includes(position.side)&&Number.isSafeInteger(position.quantity)&&position.quantity>0
      &&(position.roundKey===undefined||position.roundKey===binding.roundKey))return true;
    return orders?.state==='known'&&Array.isArray(orders.items)&&orders.items.some(item=>
      item?.action==='BUY'&&item.roundKey===binding.roundKey&&Number.isSafeInteger(item.quantity)&&item.quantity>0
      &&Number.isSafeInteger(item.filledQuantity)&&item.filledQuantity>=0&&item.filledQuantity<=item.quantity
      &&(item.filledQuantity>0||['SUBMITTING','PENDING','PARTIALLY_FILLED'].includes(item.status)&&item.remainingQuantity>0));
  }
  const api={normalize,fingerprint,resolve,validateProposal,reviewError,entryExposureProblem,currentEntrySeen};
  if(typeof module!=='undefined')module.exports=api;
  root.OrderSizing=api;
})(globalThis);
