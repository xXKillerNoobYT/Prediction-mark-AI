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
  const api={normalize,fingerprint,resolve,validateProposal,reviewError};
  if(typeof module!=='undefined')module.exports=api;
  root.OrderSizing=api;
})(globalThis);
