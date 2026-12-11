'use strict';
const {createHash}=require('node:crypto');
const Public=require('../extension/public-records.js');
const {sanitizeIdentity,identityFromObservation}=require('./public-settlement.cjs');
const {roundEconomics}=require('./shadow-ledger.cjs');
const Q=900000,HEX=/^[a-f0-9]{64}$/,SIDES=['YES','NO'];
const REGIMES=new Set(['low_volatility','high_volatility','trend_up','trend_down','range','mixed','unknown']);
const stamp=n=>new Date(n).toISOString(),time=v=>typeof v==='string'?Date.parse(v):NaN;
const money=v=>Number.isFinite(v)&&v>=0&&v<=1000000?v:null;
const rounded=v=>Number.isFinite(v)?Number(v.toFixed(8)):null;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const total=values=>values.length&&values.every(Number.isFinite)?rounded(values.reduce((a,b)=>a+b,0)):null;
const units=v=>{const [whole,part='']=v.replace(/,/g,'').split('.');return BigInt(whole)*100000000n+BigInt(part.padEnd(8,'0'));};

function order(value,action,start,end,asOf){
  if(value===null)return null;
  if(!value||value.action!==action||value.wouldPrepare!==true||value.exactLiveSubmission!==false
    ||!SIDES.includes(value.side)||value.quantity!==1||!HEX.test(value.decisionId||'')
    ||!Number.isInteger(value.limitCents)||value.limitCents<1||value.limitCents>99
    ||!Number.isInteger(value.strength)||value.strength<7||value.strength>10
    ||!Number.isFinite(value.probability)||value.probability<0||value.probability>1)throw Error('invalid_order');
  const times=Object.fromEntries(['preparedAt','forecastInputAt','forecastExpiresAt','quoteSourceAt'].map(key=>[key,time(value[key])]));
  if(Object.values(times).some(n=>!Number.isFinite(n))||times.preparedAt<start||times.preparedAt>=end||times.preparedAt>asOf
    ||times.forecastInputAt<start||times.forecastInputAt>times.preparedAt||times.forecastExpiresAt<=times.preparedAt
    ||times.quoteSourceAt<start||times.quoteSourceAt>times.preparedAt||times.preparedAt-times.quoteSourceAt>=5000
    ||value.evidenceReceivedAt!==undefined&&(!Number.isFinite(time(value.evidenceReceivedAt))||time(value.evidenceReceivedAt)>times.preparedAt))throw Error('late_or_future_order');
  let fill=null;
  if(value.fill){
    const at=time(value.fill.at),sourceAt=time(value.fill.sourceAt),quote=money(value.fill.quoteCents);
    if(!Number.isFinite(at)||!Number.isFinite(sourceAt)||at<times.preparedAt||at>=end||at>asOf
      ||sourceAt<times.quoteSourceAt||sourceAt>at||at-sourceAt>=5000||value.fill.quantity!==1
      ||value.fill.priceCents!==value.limitCents||quote===null||quote>100
      ||action==='BUY'&&quote>value.limitCents||action==='CLOSE'&&quote<value.limitCents)throw Error('invalid_fill');
    fill={at:stamp(at),sourceAt:stamp(sourceAt),priceCents:value.limitCents,quoteCents:quote,quantity:1};
  }
  return {action,side:value.side,decisionId:value.decisionId,quantity:1,limitCents:value.limitCents,strength:value.strength,
    probability:value.probability,...Object.fromEntries(Object.entries(times).map(([k,v])=>[k,stamp(v)])),fill};
}
function settlement(value,identity,asOf){
  if(!value)return null;
  if(!identity||value.status!=='settled'||value.identityFingerprint!==identity.fingerprint
    ||value.source!=='robinhood-reported-settlement-value'||value.derivation!=='exact-about-at-or-above'
    ||!/^\d{1,12}(?:\.\d{1,8})?$/.test(value.value||''))return null;
  const at=time(value.observedAt),resolved=time(value.resolutionTime),settled=time(value.settlementTime);
  if(!Number.isFinite(at)||!Number.isFinite(settled)||resolved!==time(identity.window.end)||settled<resolved||settled>at||at>asOf)return null;
  const winner=units(value.value)>=units(identity.threshold)?'YES':'NO';
  return winner===value.winner?{winner,observedAt:stamp(at),identityFingerprint:identity.fingerprint}:null;
}
function normalize(value,asOf){
  const start=time(value?.start),end=time(value?.end),at=time(value?.at),p=value?.policy;
  if(!Number.isFinite(start)||start%Q!==0||end-start!==Q||!Number.isFinite(at)||at<start||at>asOf
    ||!HEX.test(value.id||'')||!HEX.test(value.cohortId||'')||value.id!==hash([value.cohortId,stamp(start)])
    ||!p||!['price-aware-action-v1','ev-entry-action-v2','ev-entry-action-v3'].includes(p.id)||p.version!==1||p.quantity!==1||p.entryFeeCents!==2||p.exitFeeCents!==2||p.minRating!==7
    ||typeof value.partialStart!=='boolean'||typeof value.hasGap!=='boolean'||typeof value.observedData!=='boolean')throw Error('invalid_or_future_round');
  const identity=value.identity===null?null:sanitizeIdentity(value.identity);
  if(value.identity!==null&&(!identity||time(identity.window.start)!==start||time(identity.window.end)!==end))throw Error('ambiguous_identity');
  const entry=order(value.entry,'BUY',start,end,asOf),exit=order(value.exit,'CLOSE',start,end,asOf);
  if(entry&&!identity||exit&&(!entry?.fill||exit.side!==entry.side||time(exit.preparedAt)<time(entry.fill.at)))throw Error('ambiguous_binding');
  const originalAt=time(entry?.preparedAt)||end,estimate=p.runningCostEstimate;
  let running=money(p.runningCostPerRoundCents);
  if(estimate&&(!['assumed','calculated'].includes(estimate.status)||estimate.value!==running
    ||!['user-baseline-per-round','previous-three-completed-rounds'].includes(estimate.source)
    ||estimate.source==='user-baseline-per-round'&&(estimate.status!=='assumed'||estimate.value!==2)
    ||estimate.source==='previous-three-completed-rounds'&&estimate.status!=='calculated'
    ||estimate.asOf!==null&&(!Number.isFinite(time(estimate.asOf))||time(estimate.asOf)>originalAt)
    ||estimate.roundStart!==null&&time(estimate.roundStart)!==start))running=null;
  const frozenPolicy={id:p.id,version:p.version,quantity:1,entryFeeCents:2,exitFeeCents:2,runningCostPerRoundCents:running,settlementFeeCents:money(p.settlementFeeCents)};
  const coverage=value.coverage,coveredUntil=time(coverage?.coveredUntil),first=time(coverage?.firstFreshAt),last=time(coverage?.lastFreshAt);
  const coverageComplete=!!identity&&!value.partialStart&&!value.hasGap&&value.observedData&&first===start&&last<end
    &&last>=start&&coveredUntil===end&&coveredUntil-last<=5000&&coverage?.maxGapMs===0;
  return {id:value.id,cohortId:value.cohortId,start:stamp(start),end:stamp(end),at:stamp(at),identity,
    entry,exit,settlement:settlement(value.settlement,identity,asOf),policy:frozenPolicy,
    partialStart:value.partialStart,hasGap:value.hasGap,observedData:value.observedData,coverageComplete};
}
function economics(row,asOf){
  const e=roundEconomics(row,asOf),filled=!!row.entry?.fill,terminal=filled&&(!!row.exit?.fill||!!row.settlement);
  const trading=e.grossPnlCents===null||e.feesCents===null?null:rounded(e.grossPnlCents-e.feesCents);
  const running=row.policy.runningCostPerRoundCents;
  return {phase:e.phase,filled,terminal,settlementOutcome:e.settlementOutcome,tradingPnlCents:trading,
    settlementEvidence:row.settlement?'identity_bound_robinhood_reported':'unavailable_or_unverified',
    jevExpenseCents:running,allInNetCents:trading===null||running===null?null:rounded(trading-running)};
}
function summary(cycles,key){
  const values=cycles.map(c=>c[key]),known=values.filter(Number.isFinite),net=total(values),trades=cycles.filter(c=>c.terminal),tradeValues=trades.map(c=>c[key]);
  let equity=0,peak=0,maxDrawdown=0,complete=true;
  const curve=cycles.map(c=>{if(c[key]===null)complete=false;if(complete){equity+=c[key];peak=Math.max(peak,equity);maxDrawdown=Math.max(maxDrawdown,peak-equity);}
    return {end:c.end,valueCents:complete?rounded(equity):null};});
  const mean=net===null?null:net/cycles.length;
  const volatility=mean!==null&&cycles.length>1?Math.sqrt(values.reduce((n,v)=>n+(v-mean)**2,0)/(cycles.length-1)):null;
  const knownTrades=tradeValues.filter(Number.isFinite),profitable=knownTrades.filter(n=>n>0).length;
  return {netCents:net,knownNetCents:known.length?rounded(known.reduce((a,b)=>a+b,0)):null,knownCycles:known.length,
    calendarExpectancyCents:rounded(mean),tradeExpectancyCents:tradeValues.length&&tradeValues.every(Number.isFinite)?rounded(total(tradeValues)/tradeValues.length):null,
    calendarNetPerCompletedTradeCents:net!==null&&trades.length?rounded(net/trades.length):null,
    profitableTrades:profitable,losingTrades:knownTrades.filter(n=>n<0).length,breakEvenTrades:knownTrades.filter(n=>n===0).length,
    tradeWinRate:knownTrades.length?rounded(profitable/knownTrades.length):null,tradeWinRateDenominator:knownTrades.length,
    cumulativeEquity:curve,maxDrawdownCents:complete&&cycles.length?rounded(maxDrawdown):null,
    profitStdDevCentsPerCycle:rounded(volatility),volatilityMethod:'sample standard deviation; no annualization',
    returnVolatility:null,returnVolatilityReason:'capital_base_unavailable'};
}
function sourceMarks(records,asOf,rejections){
  const marks=[];
  for(const raw of records){
    if(raw?.type!=='observation')continue;
    try{
      const r=Public.sanitize(raw),known=Math.max(time(r.at),time(r.evidenceReceivedAt||r.at));
      if(!Number.isFinite(known)||known>asOf||known<time(r.observation.observedAt)||known-time(r.observation.observedAt)>=5000)throw Error();
      const identity=identityFromObservation(r.observation);if(!identity)throw Error();
      const quotes=Public.quoteStatuses(r.observation,known,5000);
      for(const side of SIDES){const q=quotes[side],pair=r.observation.pairs.find(v=>v.side===side);
        if(q?.bidStatus!=='fresh'||!Number.isFinite(q.bid)||pair?.quoteEvidence?.quoteState&&pair.quoteEvidence.quoteState!=='active')continue;
        marks.push({identity:identity.fingerprint,side,at:time(q.observedAt),knownAt:known,bidCents:q.bid});}
    }catch{rejections.publicRecords++;}
  }
  return marks;
}
function excursion(row,marks,asOf){
  const fill=row.entry?.fill,until=Math.min(asOf,time(row.exit?.fill?.at)||time(row.end));
  const selected=fill?marks.filter(m=>m.identity===row.identity?.fingerprint&&m.side===row.entry.side
    &&m.at>=time(fill.at)&&m.knownAt>=time(fill.at)&&m.at<=until&&m.knownAt<=until).sort((a,b)=>a.at-b.at||a.knownAt-b.knownAt):[];
  const groups=new Map();for(const m of selected){const prior=groups.get(m.at);groups.set(m.at,prior&&prior.bidCents!==m.bidCents?{...m,ambiguous:true}:prior||m);}
  const usable=[...groups.values()].filter(m=>!m.ambiguous),deltas=usable.map(m=>m.bidCents-fill.priceCents);
  return {roundId:row.id,status:!fill?'no_filled_reference_entry':deltas.length?'observed_bid_bounds':'marks_unavailable',sampleCount:deltas.length,
    firstSourceAt:usable.length?stamp(usable[0].at):null,lastSourceAt:usable.length?stamp(usable.at(-1).at):null,
    maximumAdverseCents:deltas.length?rounded(Math.max(0,-Math.min(...deltas))):null,
    maximumFavorableCents:deltas.length?rounded(Math.max(0,Math.max(...deltas))):null,
    units:'US cents per one hypothetical contract',continuousCoverageVerified:false,executionVerified:false};
}
function freezeHoldout(value){
  const frozen=time(value?.frozenAt),start=time(value?.evaluationStart),end=time(value?.evaluationEnd),trainingEnd=time(value?.trainingEnd);
  if(!Number.isFinite(frozen)||!Number.isFinite(start)||!Number.isFinite(end)||!Number.isFinite(trainingEnd)
    ||trainingEnd>frozen||frozen>=start||start%Q!==0||end%Q!==0||end<=start||end-start>128*Q
    ||!['ruleFingerprint','inputFingerprint','costFingerprint','regimeDefinitionFingerprint'].every(k=>HEX.test(value[k]||''))
    ||!Array.isArray(value.trainingRoundIds)||value.trainingRoundIds.length>128||value.trainingRoundIds.some(id=>!HEX.test(id)))throw Error('invalid_holdout_manifest');
  const out={schemaVersion:'research-holdout/v1',frozenAt:stamp(frozen),trainingEnd:stamp(trainingEnd),evaluationStart:stamp(start),evaluationEnd:stamp(end),
    ruleFingerprint:value.ruleFingerprint,inputFingerprint:value.inputFingerprint,costFingerprint:value.costFingerprint,regimeDefinitionFingerprint:value.regimeDefinitionFingerprint,
    trainingRoundIds:[...new Set(value.trainingRoundIds)].sort()};
  return Object.freeze({...out,trainingRoundIds:Object.freeze(out.trainingRoundIds),fingerprint:hash(out)});
}
function holdoutCheck(manifest,fingerprints,rows,asOf){
  if(!manifest)return {status:'not_requested',valid:false};
  try{const frozen=freezeHoldout(manifest);
    if(manifest.schemaVersion!=='research-holdout/v1'||manifest.fingerprint!==frozen.fingerprint||time(frozen.frozenAt)>asOf
      ||['rule','input','cost'].some(k=>fingerprints?.[k]!==frozen[k+'Fingerprint'])
      ||rows.some(r=>frozen.trainingRoundIds.includes(r.id)&&(time(r.start)>=time(frozen.evaluationStart)
        ||time(r.end)>time(frozen.trainingEnd)||time(r.at)>time(frozen.trainingEnd))))throw Error();
    return {status:asOf<time(frozen.evaluationStart)?'waiting_for_evaluation_start':asOf<time(frozen.evaluationEnd)?'partial_declared_holdout':'completed_declared_holdout',valid:true,manifest:frozen};
  }catch{return {status:'invalid_or_leaking_manifest',valid:false};}
}
function validateInput({shadow,publicRecords=[],asOf=shadow?.asOf,regimeLabels=[]}={}){
  const at=time(asOf);if(!Number.isFinite(at)||!Number.isFinite(time(shadow?.asOf))||at>time(shadow.asOf)
    ||shadow?.mode!=='shadow'||!Array.isArray(shadow.rounds)||shadow.rounds.length>128
    ||!Array.isArray(publicRecords)||publicRecords.length>100000||!Array.isArray(regimeLabels)||regimeLabels.length>128)throw Error('invalid_research_input');
  return at;
}
function evaluateCore({shadow,publicRecords=[],asOf=shadow?.asOf,holdoutManifest=null,fingerprints=null,regimeLabels=[]}={},prepared=null){
  const at=validateInput({shadow,publicRecords,asOf,regimeLabels});
  const rejected={rounds:0,ambiguousCycles:0,publicRecords:0,regimeLabels:0};
  const normalized=[],starts=[];
  for(const raw of shadow.rounds){const start=time(raw?.start),end=time(raw?.end);if(start%Q===0&&end-start===Q&&end<=at)starts.push(start);
    try{const r=normalize(raw,at);if(time(r.end)<=at)normalized.push(r);}catch{rejected.rounds++;}}
  if(new Set(normalized.map(r=>r.cohortId)).size>1)throw Error('ambiguous_cohort');
  if(new Set(normalized.map(r=>r.policy.id)).size>1)throw Error('ambiguous_policy');
  const holdout=holdoutCheck(holdoutManifest,fingerprints,normalized,at),manifest=holdout.valid?holdout.manifest:null;
  const include=n=>holdoutManifest&&!holdout.valid?false:!manifest||n>=time(manifest.evaluationStart)&&n+Q<=time(manifest.evaluationEnd);
  const windowStarts=starts.filter(include),byStart=new Map();
  for(const r of normalized.filter(r=>include(time(r.start)))){const n=time(r.start),old=byStart.get(n);
    if(byStart.has(n)&&(!old||hash(old)!==hash(r))){byStart.set(n,null);rejected.ambiguousCycles++;}else byStart.set(n,r);}
  const first=manifest?time(manifest.evaluationStart):Math.min(...windowStarts),last=manifest?Math.min(time(manifest.evaluationEnd),Math.floor(at/Q)*Q)-Q:Math.max(...windowStarts);
  if(Number.isFinite(first)&&Number.isFinite(last)&&last-first>=128*Q)throw Error('research_window_too_large');
  const rows=[],cycles=[];
  if(Number.isFinite(first)&&Number.isFinite(last))for(let start=first;start<=last;start+=Q){const r=byStart.get(start);
    if(r){rows.push(r);cycles.push({roundId:r.id,start:r.start,end:r.end,coverageComplete:r.coverageComplete,...economics(r,at)});}
    else cycles.push({roundId:null,start:stamp(start),end:stamp(start+Q),phase:'missing',coverageComplete:false,filled:false,terminal:false,settlementOutcome:null,
      tradingPnlCents:null,jevExpenseCents:null,allInNetCents:null});}
  const trading=summary(cycles,'tradingPnlCents'),allIn=summary(cycles,'allInNetCents'),running=total(cycles.map(r=>r.jevExpenseCents));
  const noTrade=cycles.map(c=>({...c,filled:false,terminal:false,comparatorNetCents:c.jevExpenseCents===null?null:-c.jevExpenseCents}));
  const hold=cycles.map(c=>{const r=rows.find(v=>v.id===c.roundId);let net=null;
    if(r&&!r.entry?.fill)net=c.jevExpenseCents===null?null:-c.jevExpenseCents;
    else if(r?.settlement&&r.policy.settlementFeeCents!==null&&c.jevExpenseCents!==null)
      net=(r.settlement.winner===r.entry.side?100:0)-r.entry.fill.priceCents-2-r.policy.settlementFeeCents-c.jevExpenseCents;
    return {...c,terminal:!!r?.entry?.fill&&!!r?.settlement,comparatorNetCents:net};});
  const marks=prepared?prepared.marks:sourceMarks(publicRecords,at,rejected),regimes=new Map();
  if(prepared)rejected.publicRecords=prepared.rejections;
  for(const c of cycles){const r=rows.find(v=>v.id===c.roundId),decision=time(r?.entry?.preparedAt)||time(c.start);
    const labels=regimeLabels.filter(v=>v?.roundId===c.roundId),valid=labels.filter(v=>REGIMES.has(v.label)
      &&Number.isFinite(time(v.observedAt))&&time(v.observedAt)<=decision&&time(v.receivedAt)>=time(v.observedAt)&&time(v.receivedAt)<=decision
      &&HEX.test(v.definitionFingerprint||'')&&(!manifest||v.definitionFingerprint===manifest.regimeDefinitionFingerprint));
    rejected.regimeLabels+=labels.length-valid.length;
    const label=valid.length&&new Set(valid.map(v=>v.label)).size===1?valid[0].label:'unknown';
    if(!regimes.has(label))regimes.set(label,[]);regimes.get(label).push(c);}
  const sourceUsable=['recording','completed','closed'].includes(shadow.status);
  const coverageComplete=sourceUsable&&cycles.length>0&&cycles.every(c=>c.coverageComplete)&&rejected.rounds===0&&rejected.ambiguousCycles===0;
  const tenTradingCycleComplete=cycles.length===10&&coverageComplete&&trading.knownCycles===10;
  const tenAllInCycleComplete=tenTradingCycleComplete&&allIn.knownCycles===10;
  const budgetHistory=tenAllInCycleComplete?{schemaVersion:'research-history/v1',asOf:stamp(at),sourceMode:'shadow_reference',minimumCycles:10,
    feeScenario:null,actualExecutionVerified:false,cycles:cycles.map(c=>{const r=rows.find(v=>v.id===c.roundId),intent=r.entry,entry=intent?.fill,exit=r.exit?.fill;
      return {roundId:c.roundId,start:c.start,end:c.end,coverageComplete:true,referenceQuantity:1,modeledFill:!!entry,filled:!!entry,
        entry:intent?{priceCents:entry?.priceCents??intent.limitCents,side:intent.side,at:entry?.at??intent.preparedAt,priceObservedAt:entry?.sourceAt??intent.quoteSourceAt}:null,
        exit:exit?{priceCents:exit.priceCents,at:exit.at,priceObservedAt:exit.sourceAt}:null,
        settlement:r.settlement?{winner:r.settlement.winner,observedAt:r.settlement.observedAt}:null,jevExpenseCents:c.jevExpenseCents};})}:null;
  return {schemaVersion:'research-evaluation/v1',mode:'shadow-research',asOf:stamp(at),units:{cash:'US cents',cycle:'15-minute calendar quarter'},
    basis:{policyId:normalized[0]?.policy.id??null,policyVersion:normalized[0]?.policy.version??null,fills:'hypothetical quote crossing; not actual execution',tradingFees:'saved reference policy assumptions',jev:'frozen prospective per-cycle planning expense; not provider bill',
      originalAvailability:'saved order timestamps; no independent arrival attestation',sourceStatus:sourceUsable?shadow.status:'unavailable_or_unverified',
      billingAddedAgain:false,actualAccountPnl:'unknown'},
    coverage:{calendarCycles:cycles.length,knownTradingCycles:trading.knownCycles,knownAllInCycles:allIn.knownCycles,
      partialCycles:cycles.filter(c=>!c.coverageComplete).length,coverageComplete,tenCycleComplete:tenAllInCycleComplete,tenTradingCycleComplete,tenAllInCycleComplete,
      eightCycleSmokeOnly:cycles.length===8,requestedWindow:manifest?{start:manifest.evaluationStart,end:manifest.evaluationEnd}:null},
    performance:{trading,jev:{planningExpenseCents:running,billingVerified:false},allIn,
      counts:{filledEntries:cycles.filter(c=>c.filled).length,completedTrades:cycles.filter(c=>c.terminal).length,
        settlementWins:cycles.filter(c=>c.settlementOutcome==='win').length,settlementLosses:cycles.filter(c=>c.settlementOutcome==='loss').length,
        skippedCycles:cycles.filter(c=>c.phase==='skipped').length,unfilledCycles:cycles.filter(c=>c.phase==='unfilled').length,
        unknownTradingCycles:cycles.filter(c=>c.tradingPnlCents===null).length,missingCycles:cycles.filter(c=>c.phase==='missing').length},cycles},
    comparators:{noTradeSameJevCost:summary(noTrade,'comparatorNetCents'),holdSameOriginalEntry:summary(hold,'comparatorNetCents'),
      entrySelection:'same original side, quantity, time and price; no future-best-entry selection',profitabilityVerified:false},
    excursions:rows.map(r=>excursion(r,marks,at)),
    holdout:{status:holdout.status,manifestFingerprint:manifest?.fingerprint||null,timestampIndependentlyVerified:false,
      regimes:[...regimes].sort(([a],[b])=>a.localeCompare(b)).map(([label,list])=>({label,cycles:list.length,trading:summary(list,'tradingPnlCents'),allIn:summary(list,'allInNetCents')})),
      multipleRegimesObserved:[...regimes].filter(([label,list])=>label!=='unknown'&&list.some(c=>c.coverageComplete)).length>=2,
      trainedOrFitted:false,calibrated:false,incrementalJevSkillVerified:false},
    budgetHistory,capitalScenarios:{stakeDollars:Array.from({length:100},(_,i)=>i+1),currentReferenceContracts:1,minimumSizeStatus:'not_established; requires measured positive edge and complete uncertainty/accounting evidence',executionLimitsChanged:false},
    rejected,profitabilityVerified:false};
}
function evaluateResearch(input){return evaluateCore(input);}
async function evaluateResearchAsync(input){
  validateInput(input);
  // Freeze availability and evidence before yielding to live collection. Never
  // let records arriving during this calculation enter its earlier as-of view.
  const frozen=structuredClone(input),at=time(frozen.asOf??frozen.shadow.asOf);
  const records=frozen.publicRecords||[],marks=[],rejected={publicRecords:0};
  for(let i=0;i<records.length;i+=8){
    await new Promise(resolve=>setImmediate(resolve));
    marks.push(...sourceMarks(records.slice(i,i+8),at,rejected));
  }
  return evaluateCore(frozen,{marks,rejections:rejected.publicRecords});
}
module.exports={evaluateResearch,evaluateResearchAsync,freezeHoldout};
