'use strict';
const Public=require('../extension/public-records.js');
const {identityFromObservation}=require('./public-settlement.cjs');
const {evaluateResearch}=require('./research-evaluation.cjs');
const {validateDataset,digest,freeze}=require('./backtest-data.cjs');
const Q=900000,iso=n=>new Date(n).toISOString(),time=Date.parse;
const known=(r,asOf)=>r.evidenceReceivedAt?Math.max(time(r.at),time(r.evidenceReceivedAt)):time(asOf);
const finiteSum=values=>values.length&&values.every(Number.isFinite)?values.reduce((a,b)=>a+b,0):null;
const subtotal=values=>values.some(Number.isFinite)?values.filter(Number.isFinite).reduce((a,b)=>a+b,0):null;
const round=v=>Number.isFinite(v)?Number(v.toFixed(10)):null;
const trustedReports=new WeakSet();
const TARGET_SEMANTICS=freeze({
 yellow:'Ex-ante optimistic passive bid plausibly reached before this cycle cutoff, with declared fill evidence and positive conditional value; never current bid/ask or a later minimum.',
 green:'Selected passive resting bid balancing price-conditioned fill probability and conditional winning value; never an instruction to cross at market.',
 red:'Highest allowed tick meeting the declared required EV margin and strictly positive fee-adjusted conditional net value; zero net is break-even. Green also obeys the declared margin and constraints.',
 requiredEvidence:['candidate_price','prediction_as_of','arrival_time','cycle_cutoff','price_conditioned_fill_probability','win_probability_given_that_fill','fee_basis','invalidation_horizon'],
 filledValueFormula:'100 * P(win | fill at candidate) - candidate cents - applicable trading fees',
 opportunityValueFormula:'P(fill before cutoff) * filled conditional value - one separately allocated cycle expense',
 probabilityRule:'Unconditional forecast probability is not P(win | fill), and opposite-side fill-conditioned probabilities are not assumed complementary.'});
function calibration(rows){
 const bins=Array.from({length:10},(_,index)=>({minimum:index/10,maximum:(index+1)/10,count:0,probabilitySum:0,yes:0}));
 let wins=0,brier=0,logLoss=0,modelWins=0,modelDenominator=0;
 for(const row of rows){const y=row.winner==='YES'?1:0,p=row.probabilityYes,c=Math.max(1e-15,Math.min(1-1e-15,p));
  wins+=(p>=.5?'YES':'NO')===row.winner?1:0;brier+=(p-y)**2;logLoss-=y*Math.log(c)+(1-y)*Math.log(1-c);
  const bin=bins[Math.min(9,Math.floor(p*10))];bin.count++;bin.probabilitySum+=p;bin.yes+=y;
  if(['YES','NO'].includes(row.modelAction)){modelDenominator++;modelWins+=row.modelAction===row.winner?1:0;}
 }
 return {denominator:rows.length,directionalWins:wins,directionalAccuracy:rows.length?round(wins/rows.length):null,
  brier:rows.length?round(brier/rows.length):null,logLoss:rows.length?round(logLoss/rows.length):null,
  modelSideDenominator:modelDenominator,modelSideWins:modelWins,modelSideAccuracy:modelDenominator?round(modelWins/modelDenominator):null,
  calibrationBins:bins.map(b=>({minimum:b.minimum,maximum:b.maximum,count:b.count,meanProbability:b.count?round(b.probabilitySum/b.count):null,yesRate:b.count?round(b.yes/b.count):null})),
  interpretation:'Retrospective descriptive scores, not calibrated skill or independent forecast samples.'};
}
function officialLabels(dataset){
 const labels=new Map(),conflicts=new Set();
 for(const row of dataset.shadow.rounds){const s=row.settlement;if(!s||!row.identity||time(s.observedAt)>time(dataset.asOf))continue;
  const key=row.identity.fingerprint,old=labels.get(key);
  if(old&&(old.winner!==s.winner||old.value!==s.value)){labels.delete(key);conflicts.add(key);}
  else if(!conflicts.has(key))labels.set(key,s);
 }
 return {labels,conflicts};
}
function forecasts(dataset,labelState){
 const issued=dataset.records.filter(r=>r.type==='forecast'),rejected={missingOriginalReceipt:0,latePublication:0,missingIdentity:0,unresolvedOutcome:0},rows=[];
 for(const r of issued){const f=r.forecast,cutoff=time(f.inputObservation.window.end),available=known(r,dataset.asOf);
  if(!r.evidenceReceivedAt){rejected.missingOriginalReceipt++;continue;}
  if(time(f.inputAsOf)>=cutoff||time(r.at)<time(f.inputAsOf)||available>=cutoff){rejected.latePublication++;continue;}
  const identity=identityFromObservation(f.inputObservation);if(!identity){rejected.missingIdentity++;continue;}
  const label=labelState.labels.get(identity.fingerprint);if(!label){rejected.unresolvedOutcome++;continue;}
  rows.push({reference:r.reference,roundKey:f.roundKey,inputAsOf:f.inputAsOf,issuedAt:r.at,availableAt:iso(available),
   cutoff:identity.window.end,probabilityYes:f.probabilityYes,modelAction:f.modelAction||f.recommendation?.side||'WAIT',
   winner:label.winner,labelObservedAt:label.observedAt,identityFingerprint:identity.fingerprint,
   outcomeSource:'identity_bound_robinhood_reported',direction:(f.probabilityYes>=.5?'YES':'NO'),
   directionalWin:(f.probabilityYes>=.5?'YES':'NO')===label.winner,tradingFreshAtPublication:available<time(f.expiresAt)});
 }
 rows.sort((a,b)=>a.availableAt.localeCompare(b.availableAt)||a.inputAsOf.localeCompare(b.inputAsOf)||a.reference.localeCompare(b.reference));
 const first=new Map();for(const row of rows)if(!first.has(row.roundKey))first.set(row.roundKey,row);
 return {issued:issued.length,scored:rows.length,rejected,conflictingOfficialLabels:labelState.conflicts.size,
  allIssued:calibration(rows),fixedFirstAvailablePerCycle:{selectionRule:'First captured eligible original receipt per exact market cycle within selected dataset, ordered by original availability; earlier receipts may be omitted; no best-later selection',
   firstInCompleteCycleVerified:false,...calibration([...first.values()])},
  repeatedForecastsShareOutcomes:true,rows};
}
function marksAtDecision(dataset){
 const marks=new Map();
 for(const record of dataset.records){if(record.type!=='observation'||!record.evidenceReceivedAt)continue;
  const o=record.observation,identity=identityFromObservation(o);if(!identity)continue;
  const at=known(record,dataset.asOf),quotes=Public.quoteStatuses(o,at,5000);
  for(const side of ['YES','NO']){const q=quotes[side],pair=o.pairs.find(p=>p.side===side);
   if(q.bidStatus!=='fresh'&&q.askStatus!=='fresh'||pair?.quoteEvidence?.quoteState&&pair.quoteEvidence.quoteState!=='active')continue;
   const key=JSON.stringify([identity.fingerprint,side,q.observedAt]),entry={bid:q.bidStatus==='fresh'?q.bid:null,ask:q.askStatus==='fresh'?q.ask:null,knownAt:at};
   const prior=marks.get(key);if(prior&&(prior.bid!==entry.bid||prior.ask!==entry.ask))marks.set(key,{ambiguous:true});
   else if(!prior||!prior.ambiguous&&entry.knownAt<prior.knownAt)marks.set(key,entry);
  }
 }
 return marks;
}
function entryReport(dataset,labels){
 const marks=marksAtDecision(dataset),rows=[];
 for(const r of dataset.shadow.rounds){const e=r.entry;if(!e||time(e.preparedAt)>time(dataset.asOf))continue;
  const q=marks.get(JSON.stringify([r.identity?.fingerprint,e.side,e.quoteSourceAt])),at=time(e.preparedAt);
  const eligible=q&&!q.ambiguous&&q.knownAt<=at&&at-time(e.quoteSourceAt)<5000;
  const marketability=eligible&&Number.isFinite(q.ask)?q.ask<=e.limitCents?'marketable':'resting':'unknown';
  const label=labels.get(r.identity?.fingerprint);
  rows.push({roundId:r.id,cohortId:r.cohortId,side:e.side,preparedAt:e.preparedAt,cutoff:r.end,
   originalLimitCents:e.limitCents,marketabilityAtDecision:marketability,
   marketabilityBasis:'Comparison with the originally available actual ask; not proof of an order resting or executing',
   decisionBidCents:eligible?q.bid:null,decisionAskCents:eligible?q.ask:null,
   proposedImprovementVersusAskCents:eligible&&Number.isFinite(q.ask)?round(q.ask-e.limitCents):null,
   decisionQuoteEvidence:eligible?'original_actual_quote_available_before_decision':'unavailable_or_ambiguous',
   referenceFill:e.fill?{status:'hypothetical_quote_crossing',at:e.fill.at,limitCents:e.fill.priceCents,crossingQuoteCents:e.fill.quoteCents}:null,
   phase:e.fill?'modeled_filled':time(r.end)<=time(dataset.asOf)?'unfilled':'resting',
   settlementWin:e.fill&&label?e.side===label.winner:null,
   entryFillProbability:null,conditionalWinGivenFill:null,actualExecutionVerified:false});
 }
 return {prepared:rows.length,modeledFilled:rows.filter(r=>r.referenceFill).length,unfilled:rows.filter(r=>r.phase==='unfilled').length,
  resting:rows.filter(r=>r.phase==='resting').length,knownBeforeDecisionQuotes:rows.filter(r=>r.decisionQuoteEvidence==='original_actual_quote_available_before_decision').length,
  observedCrossingRate:rows.length?round(rows.filter(r=>r.referenceFill).length/rows.length):null,
  fillProbability:'unknown; crossing frequency is not actual queue/depth fill probability',
  entryQuality:'descriptive original-price and bid-excursion evidence only; no optimal-entry or positive-EV proof',rows};
}
function cycleEconomics(dataset){
 const asOf=time(dataset.asOf),starts=[];
 for(const r of dataset.records){const w=r.observation?.window||r.forecast?.inputObservation?.window;
  if(w&&time(w.end)<=asOf)starts.push(time(w.start));}
 for(const r of dataset.shadow.rounds)if(time(r.end)<=asOf)starts.push(time(r.start));
 if(!starts.length)return {status:'unavailable',reason:'no_completed_observed_calendar_cycles',calendarCycles:0,cycles:[],tradingNetCents:null,allInNetCents:null};
 const first=Math.min(...starts),last=Math.max(...starts),available=(last-first)/Q+1,begin=Math.max(first,last-127*Q);
 const byStart=new Map();for(const row of dataset.shadow.rounds){const start=time(row.start);if(time(row.end)>asOf)continue;
  const old=byStart.get(start);byStart.set(start,old===undefined?row:null);}
 const cycles=[],marksByStart=new Map();for(const r of dataset.records)if(r.type==='observation'){
  const start=time(r.observation.window?.start);if(!marksByStart.has(start))marksByStart.set(start,[]);marksByStart.get(start).push(r);}
 for(let start=begin;start<=last;start+=Q){const row=byStart.get(start);
  if(!row){cycles.push({start:iso(start),end:iso(start+Q),phase:byStart.has(start)?'ambiguous_cohorts':'missing',
   coverageComplete:false,tradingPnlCents:null,reportedJevCents:null,allInAfterReportedJevCents:null});continue;}
  const single=evaluateResearch({shadow:{mode:'shadow',status:'recording',asOf:dataset.asOf,rounds:[row]},publicRecords:marksByStart.get(start)||[],asOf:dataset.asOf});
  const value=single.performance.cycles[0];
  cycles.push({start:iso(start),end:iso(start+Q),roundId:row.id,cohortId:row.cohortId,phase:value?.phase||'invalid',
   coverageComplete:value?.coverageComplete===true,tradingPnlCents:value?.tradingPnlCents??null,
   prospectiveJevPlanningCents:value?.jevExpenseCents??null,settlementOutcome:value?.settlementOutcome??null,
   maximumAdverseCents:single.excursions[0]?.maximumAdverseCents??null,maximumFavorableCents:single.excursions[0]?.maximumFavorableCents??null,
   reportedJevCents:null,allInAfterReportedJevCents:null});
 }
 const costs=new Map();let calls=0;
 for(const record of dataset.records){if(record.type!=='forecast')continue;const at=time(record.at),start=Math.floor(at/Q)*Q;
  const old=costs.get(start)||{cents:0,calls:0};costs.set(start,{cents:old.cents+record.forecast.reportedCost*100,calls:old.calls+1});calls++;}
 for(const cycle of cycles){const start=time(cycle.start),knownCost=costs.get(start)?.cents??null;
  cycle.reportedJevCalls=costs.get(start)?.calls||0;
  cycle.reportedJevCents=round(knownCost);
  cycle.allInAfterReportedJevCents=Number.isFinite(cycle.tradingPnlCents)&&knownCost!==null?round(cycle.tradingPnlCents-knownCost):null;}
 const trading=cycles.map(c=>c.tradingPnlCents),allIn=cycles.map(c=>c.allInAfterReportedJevCents);
 const fullCoverage=cycles.length>0&&cycles.every(c=>c.coverageComplete),tradingNet=fullCoverage?finiteSum(trading):null;
 return {status:fullCoverage&&tradingNet!==null&&!dataset.partialReasons.length?'complete_reference_window':'partial',
  calendarCycles:cycles.length,observedCalendarSpanCycles:available,excludedOlderCalendarCycles:Math.max(0,available-cycles.length),
  evaluationLimitCycles:128,cyclePolicy:'All selected calendar slots, including skipped, unfilled and missing; overlap between cohorts is unknown',
  completeCoverage:fullCoverage,knownTradingCycles:trading.filter(Number.isFinite).length,tradingNetCents:round(tradingNet),knownTradingSubtotalCents:round(subtotal(trading)),
  datasetReportedJevCalls:calls,reportedJevCalls:cycles.reduce((n,c)=>n+c.reportedJevCalls,0),reportedJevSubtotalCents:round(subtotal(cycles.map(c=>c.reportedJevCents))),
  reportedCostCoverage:'logged successful-response reportedCost only; missing/failed/discarded call costs are not established',
  providerBillingComplete:false,actualTradingFeesVerified:false,allInNetCents:null,
  allInUnknownReason:'complete provider billing and actual execution expenses unavailable',
  conditionalAllInAfterReportedJevSubtotalCents:round(subtotal(allIn)),
  referenceProfitableCycles:trading.filter(v=>Number.isFinite(v)&&v>0).length,referenceLosingCycles:trading.filter(v=>Number.isFinite(v)&&v<0).length,
  conditionalAllInProfitableCycles:allIn.filter(v=>Number.isFinite(v)&&v>0).length,knownConditionalAllInCycles:allIn.filter(Number.isFinite).length,
  cycleExpenseRule:'Reported Jev expense allocated once by original forecast issue quarter, including skipped or unfilled quarters; never multiplied by fill probability or added to planning expense',
  actualProfitVerified:false,cycles};
}
function evaluateBacktest(dataset){
 validateDataset(dataset);const labelState=officialLabels(dataset),forecast=forecasts(dataset,labelState),entries=entryReport(dataset,labelState.labels),economics=cycleEconomics(dataset);
 const report=freeze({schemaVersion:'public-backtest-report/v1',asOf:dataset.asOf,datasetFingerprint:dataset.fingerprint,
  sourceCoverage:{status:dataset.status,partialReasons:[...dataset.partialReasons],selection:dataset.selection,sources:dataset.sources,
   prefixIntegrity:'hash of captured bytes; arrival times are source receipts, not independently attested'},
  forecasts:forecast,entries,economics,targets:{status:'unknown',reason:'no_logged_ex_ante_reachable_price_and_price_conditioned_fill_win_evidence',
   yellowMinimumCents:null,greenRecommendedCents:null,redMaximumCents:null,semantics:TARGET_SEMANTICS},
  limitations:['Original logged Jev forecasts are reused; no new model calls','Quote-crossing reference fills are not actual execution',
   'A settled prediction win and a profitable early close are different outcomes','Consumed historical holdouts are exploratory, not a new untouched test',
   'No calibrated fill probability, calibrated optimizer, verified model skill or actual-profit claim'],
  executionEnabled:false,modelCalls:0});trustedReports.add(report);return report;
}
function createReviewPacket(dataset,report=evaluateBacktest(dataset)){
 validateDataset(dataset);if(report.datasetFingerprint!==dataset.fingerprint)throw Error('report_dataset_mismatch');
 if(!trustedReports.has(report)||!Object.isFrozen(report))throw Error('untrusted_report');
 const examples=report.forecasts.rows.slice(0,40).map(r=>({...r}));
 return freeze({schemaVersion:'public-backtest-review/v1',purpose:'Public retrospective research review; execution OFF',asOf:dataset.asOf,
  datasetFingerprint:dataset.fingerprint,reportFingerprint:digest(report),sourceCoverage:{status:dataset.status,partialReasons:[...dataset.partialReasons],
   capturedPublicFiles:dataset.sources.map(s=>({basename:s.basename,status:s.status,prefixBytes:s.prefixBytes,sha256:s.sha256||null}))},
  forecastMetrics:{issued:report.forecasts.issued,allIssued:report.forecasts.allIssued,fixedFirstAvailablePerCycle:report.forecasts.fixedFirstAvailablePerCycle,rejected:report.forecasts.rejected},
  entryMetrics:{prepared:report.entries.prepared,modeledFilled:report.entries.modeledFilled,unfilled:report.entries.unfilled,fillProbability:report.entries.fillProbability},
  economics:{calendarCycles:report.economics.calendarCycles,tradingNetCents:report.economics.tradingNetCents,knownTradingSubtotalCents:report.economics.knownTradingSubtotalCents??null,
   reportedJevSubtotalCents:report.economics.reportedJevSubtotalCents??null,allInNetCents:null,actualProfitVerified:false},
  targets:report.targets,recordedForecastExamples:examples,omittedScoredForecasts:Math.max(0,report.forecasts.rows.length-examples.length),
  reviewQuestions:['Are forecast direction and trade profit denominators distinct?','What official outcome, quote coverage, fee or fill evidence remains missing?',
   'Which ex-ante candidate-specific conditional win and fill estimates would be needed before scoring passive targets?'],
  privacy:'sanitized-public-research-only',executionEnabled:false,modelCalls:0});
}
module.exports={evaluateBacktest,createReviewPacket,TARGET_SEMANTICS};
