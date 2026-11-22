'use strict';
const {createHash}=require('node:crypto'),{isDeepStrictEqual:equal}=require('node:util');
const Public=require('../extension/public-records.js'),Market=require('../extension/market.js');
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex'),HEX=/^[a-f0-9]{64}$/;
const finite=v=>Number.isFinite(v)&&Math.abs(v)<=1e10,nullable=f=>v=>v===null||f(v);
const cash=v=>finite(v)&&v>=0,prob=v=>Number.isFinite(v)&&v>=0&&v<=1,price=v=>finite(v)&&v>=0&&v<=100;
const date=v=>typeof v==='string'&&new Date(Date.parse(v)).toISOString()===v;
const literal=expected=>v=>equal(v,expected);
function object(value,shape,optional=[]){return !!value&&typeof value==='object'&&!Array.isArray(value)
  &&Object.keys(value).every(k=>Object.hasOwn(shape,k))&&Object.keys(shape).every(k=>optional.includes(k)&&!Object.hasOwn(value,k)||shape[k](value[k]));}
const net={netTradingPnlCents:nullable(finite),jevExpenseCents:nullable(cash),netAfterJevCents:nullable(finite)};
function fee(v){
  const common={amountCents:nullable(cash),source:literal(v?.source),actual:literal(false)};
  if(v?.source==='unknown')return object(v,common)&&v.amountCents===null;
  if(v?.source==='declared_per_contract_assumption')return object(v,common)&&cash(v.amountCents);
  return v?.source==='official_schedule_explicit_tier_and_venue'&&object(v,{...common,commissionCents:cash,exchangeFeeCents:cash,
    sourceUrl:literal('https://cdn.robinhood.com/assets/robinhood/legal/RHD_Fee_Schedule.pdf'),
    assumption:literal('Account tier and venue are explicit inputs, not inferred; native review can differ')})&&cash(v.amountCents);
}
const exit=proposed=>v=>object(v,{priceCents:nullable(price),fee,proposed:literal(proposed),executionGuaranteed:literal(false),...net});
const weights=v=>v===null||object(v,{target:prob,stop:prob,expiry:prob})&&Math.abs(v.target+v.stop+v.expiry-1)<1e-9;
function side(v,name){return object(v,{side:literal(name),quantity:literal(1),entryPriceCents:nullable(n=>Number.isInteger(n)&&n>=1&&n<=99),
  entryBasis:literal('current_bid_limit_conditional_on_fill'),probability:nullable(prob),probabilityStatus:literal('uncalibrated_jev_judgment'),spreadCents:nullable(cash),
  holdToSettlement:x=>object(x,{quantity:literal(1),entryFee:fee,entryCapitalCents:nullable(cash),maximumSettlementLossCents:nullable(cash),...net},['quantity']),
  executedTarget:exit(true),executedStop:exit(true),currentClose:exit(false),
  neitherExitExecutes:x=>object(x,{settlementProbability:nullable(prob),probabilitySource:literal('explicit_conditional_no_exit_scenario'),...net}),
  entryUnfilled:x=>object(x,net),exitProbabilities:weights,conditionalFilledPlan:x=>object(x,net),entryFillProbability:nullable(prob),wholePlan:x=>object(x,net),
  risk:x=>object(x,{plannedStopLossCents:nullable(cash),maximumSettlementLossCents:nullable(cash),minimumEntryCapitalCents:nullable(cash),
    exitFeeReserveCents:nullable(cash),maximumConfiguredPlanLossCents:nullable(cash),guaranteed:literal(false),maximumLossAfterJevCents:nullable(cash),
    assumption:literal('Long contracts only; settlement loss bound is conditional on stated fees; stop execution and sale price are not guaranteed')})});}
function binding(v,asOf){
  if(!object(v,{roundKey:x=>typeof x==='string',sourceUrl:x=>/^https:\/\/robinhood\.com\/events\/[A-Za-z0-9-]+$/.test(x||''),
    contractFingerprint:x=>typeof x==='string',window:x=>object(x,{start:date,end:date}),marketFingerprint:x=>typeof x==='string',
    forecastInputAsOf:nullable(date),forecastSignature:nullable(x=>typeof x==='string'),feeBasis:x=>typeof x==='string',scenarioBasis:x=>typeof x==='string'}))return false;
  const c=JSON.parse(v.contractFingerprint),m=JSON.parse(v.marketFingerprint),start=Date.parse(v.window.start),end=Date.parse(v.window.end);
  if(end-start!==900000||start%900000!==0)return false;
  const format=n=>new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',hour:'numeric',minute:'2-digit',hour12:true}).format(n);
  const zone=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',timeZoneName:'short'}).formatToParts(end).find(p=>p.type==='timeZoneName').value;
  const title=`BTC 15 min · ${format(start)}–${format(end)} ${zone}`;
  const o=Public.sanitizeObservation({sourceUrl:v.sourceUrl,title,terms:c.terms,window:v.window,observedAt:asOf,pairs:m.pairs});
  const spot=m.spotPrice===undefined?null:Public.sanitizeSpot({price:m.spotPrice,observedAt:asOf});
  if(!equal(c,JSON.parse(Public.contractFingerprint(o)))||!equal(m,JSON.parse(Public.marketFingerprint(o,spot)))
    ||v.roundKey!==Market.roundKey(v.window,o.threshold,v.sourceUrl)||v.forecastInputAsOf!==null&&Date.parse(v.forecastInputAsOf)>Date.parse(asOf))return false;
  if(v.forecastSignature!==null){const f=JSON.parse(v.forecastSignature);
    if(!Array.isArray(f)||![5,8].includes(f.length)||!date(f[0])||!date(f[1])||f[0]!==v.forecastInputAsOf
      ||! /^(?:~)?typesafe\/jev[-\w.]+$/.test(f[2])||!prob(f[3])||!Number.isInteger(f[4])||f[4]<1||f[4]>10
      ||f.length===8&&(!(f[5]===null||HEX.test(f[5]||''))||!(f[6]===null||['YES','NO','WAIT'].includes(f[6]))||!nullable(prob)(f[7])))return false;}
  const f=JSON.parse(v.feeBasis),s=JSON.parse(v.scenarioBasis);
  const scenario=x=>object(x,{target:nullable(price),stop:nullable(price),expiryProbabilityYes:nullable(prob),entryFillProbability:nullable(prob),
    weights:w=>Array.isArray(w)&&w.length===3&&w.every(nullable(prob))});
  return object(f,{tier:x=>x===null||['gold','non_gold'].includes(x),venue:x=>x===null||['kalshi','other'].includes(x),exchangeFeeVerified:x=>typeof x==='boolean',
    exchangeFeeCentsPerContract:nullable(cash),opening:nullable(cash),closing:nullable(cash),settlement:nullable(cash)})
    &&object(s,{jevExpenseCents:nullable(cash),sides:x=>object(x,{YES:scenario,NO:scenario})});
}
const challenges=[
  {code:'settlement_basis',fact:'Robinhood BTC context is not established as the final-sixty-second settlement feed',source:'contract_and_context_distinction'},
  {code:'fill_and_adverse_selection',fact:'An early passive bid can remain unfilled or fill after the outlook deteriorates',source:'execution_assumption'},
  {code:'opposing_outcome',fact:'Either side can lose its full entry outlay if the opposing settlement condition holds',source:'binary_contract_payoff'}];
function challenge(v){return object(v,{provenance:literal('deterministic_stress_review_not_independent_model_opinion'),items:items=>Array.isArray(items)&&items.length===4
  &&items.slice(0,3).every((item,i)=>equal(item,challenges[i]))&&object(items[3],{code:literal('time_and_swing'),source:literal('as_of_deterministic_math'),
    fact:x=>x===null||object(x,{secondsToCutoff:nullable(cash),relation:r=>['above','below','equal','unknown'].includes(r),gapUsd:nullable(finite),
      movementStatus:s=>['insufficient_coverage','no_measured_variation','estimated_uncalibrated','unknown'].includes(s),coveredSeconds:nullable(cash)})})});}
function publicPlan(v){return object(v,{schemaVersion:literal('research-public-plan/v1'),asOf:date,status:s=>['ready_for_review','incomplete'].includes(s),
  binding:b=>binding(b,v.asOf),expiresAt:date,sourceAgesMs:x=>object(x,{event:nullable(finite),btc:nullable(finite)}),
  invalidation:literal(['expiry','contract_or_window_change','price_change','stale_or_missing_source','new_forecast','fee_basis_change']),
  primaryEconomics:literal('trading_fees_only'),jevTreatment:literal('separate_development_expense'),sides:x=>object(x,{YES:s=>side(s,'YES'),NO:s=>side(s,'NO')}),
  challenge,executionEnabled:literal(false),profitabilityVerified:literal(false),privacy:literal('public_reference_no_private_inputs'),
  limitations:literal(['Future target/stop prices require explicit configuration and are proposed exits, not executable quotes',
    'Expected values are conditional scenarios, not calibrated probabilities or proof of ten-cycle profit','Spread is represented by entry and exit prices and is not deducted again'])});}
function feeBasis(v){return object(v,{openingFeeCentsPerContract:literal(2),closingFeeCentsPerContract:literal(2),settlementFeeCentsPerContract:nullable(cash),
  declaredRunningCostPerRoundCents:nullable(cash),developmentCostMethod:literal('previous-three-completed-rounds-else-two-cent-baseline'),
  nativeFeeSchedule:literal(null),actualFeesVerified:literal(false)});}
function cleanResearchRecord(type,value){
  try{
    if(type==='research_plan'&&object(value,{schemaVersion:literal('research-plan-record/v1'),id:x=>HEX.test(x||''),forecastReference:x=>HEX.test(x||''),recordedAt:date,plan:publicPlan})
      &&value.recordedAt===value.plan.asOf&&value.id===hash([value.forecastReference,value.plan]))return structuredClone(value);
    if(type==='research_study'&&object(value,{schemaVersion:literal('research-study-record/v1'),id:x=>HEX.test(x||''),createdAt:date,feeBasis,
      codeFingerprints:x=>object(x,{rule:h=>HEX.test(h||''),input:h=>HEX.test(h||''),cost:h=>HEX.test(h||''),regime:h=>HEX.test(h||'')}),
      manifest:m=>{const clean=require('./research-evaluation.cjs').freezeHoldout(m);return m.schemaVersion==='research-holdout/v1'&&equal(m,clean);}})
      &&value.id===value.manifest.fingerprint&&value.createdAt===value.manifest.frozenAt
      &&value.manifest.ruleFingerprint===value.codeFingerprints.rule&&value.manifest.inputFingerprint===value.codeFingerprints.input
      &&value.manifest.costFingerprint===hash([value.codeFingerprints.cost,value.feeBasis])
      &&value.manifest.regimeDefinitionFingerprint===value.codeFingerprints.regime)return structuredClone(value);
  }catch{}
  return null;
}
function planRecord(forecastReference,plan){const value={schemaVersion:'research-plan-record/v1',id:hash([forecastReference,plan]),forecastReference,recordedAt:plan.asOf,plan};
  const clean=cleanResearchRecord('research_plan',value);if(!clean)throw Error('invalid public research plan');return clean;}
module.exports={cleanResearchRecord,planRecord};
