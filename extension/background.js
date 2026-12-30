'use strict';
if (typeof importScripts === 'function') importScripts('market.js','public-records.js','public-settlement-proof.js','capture-background.js','settings.js','acquisition.js','estimate.js','order-sizing.js','own-orders.js','own-order-receipt.js','own-execution.js','predict-history.js','auto-policy.js','proposals.js','auto-session.js','workflow-session.js','companion-startup.js');
// storage.session survives worker suspension, but ends with the extension lifetime.
// local storage holds tab hints and evidence, never permission to restart on reload.
let updateEpoch=0;
let coldStopCommand=null,observerStartTask=null,observerStartEpoch=0;
async function initializeObserver(){
  const session=chrome.storage.session;
  if(session&&(await session.get('observerInitialized')).observerInitialized===true)return true;
  const prior=await chrome.storage.local.get(['collectorCommandId']);
  const id=Math.max(Date.now(),Number.isSafeInteger(prior.collectorCommandId)?prior.collectorCommandId:0)+1;
  await chrome.storage.local.set({enabled:false,collectorStatus:'stopped',collectorCommandId:id,
    collectorReadyCommandId:null,collectorActivationPending:null,observationBinding:null,jevRunning:false});
  if(session)await session.set({observerInitialized:true});
  coldStopCommand=id;
  return true;
}
async function bootObserver(){
  try{return await initializeObserver();}
  catch{
    // An unreadable lifetime must never restore a previous run or its ticket.
    try{await chrome.storage.local.set({enabled:false,collectorStatus:'stopped',collectorReadyCommandId:null,
      collectorActivationPending:null,observationBinding:null,jevRunning:false});}catch{}
    return false;
  }
}
let observerBoot=chrome.storage.session?bootObserver():null;
async function confirmColdStop(){
  if(!observerBoot||!await observerBoot||coldStopCommand===null)return;
  const commandId=coldStopCommand;
  const state=await chrome.storage.local.get(['enabled','collectorCommandId']);
  if(state.enabled!==false||state.collectorCommandId!==commandId)return;
  // The companion rejects older commands even if this arrives after Start.
  if((await workflowPost('/collector',{active:false,commandId}))?.status==='stopped')coldStopCommand=null;
}
function cancelObserverStart(){
  updateEpoch++;
  observerStartEpoch++;
  if(pendingWorkflowStart){pendingWorkflowStart.stopped=true;pendingWorkflowStart.terminal=null;}
}
let collectorNeedsActivation=false;
const companionStartup=globalThis.CompanionStartup?.create({chrome,onChange:()=>publishCompanionStartup(),onReady:value=>{
  if(value.state==='ready_started')collectorNeedsActivation=true;
  void confirmColdStop().catch(()=>{});
  connectObserver(true);
},onUnavailable:()=>{void ensureCompanion({refresh:true});}});
function publishCompanionStartup(){if(companionStartup)void chrome.storage.local.set({companionStartup:companionStartup.status()}).catch(()=>{});}
async function ensureCompanion(options={}){if(!companionStartup)return null;const task=companionStartup.ensure(options);publishCompanionStartup();const value=await task;publishCompanionStartup();return value;}
const companionReady=()=>!companionStartup||['ready_started','ready_preserved'].includes(companionStartup.status().state);
chrome.runtime.onStartup?.addListener(()=>{
  if(!chrome.storage.session)observerBoot=bootObserver();
  void ensureCompanion();
});
chrome.runtime.onInstalled?.addListener(details=>{
  void resumeUpdatedObserver(details).catch(()=>{});
  if(!chrome.storage.session)observerBoot=bootObserver();
  void chrome.storage.local.get(['intervalSeconds','liveSyncEnabled','strengthThreshold']).then(current=>{
    const patch=ObserverSettings.missing(current);if(Object.keys(patch).length)return chrome.storage.local.set(patch);
  }).catch(()=>{});
});
const publicCapture = globalThis.PublicCapture?.createCapture(chrome,fetch);
const tabNavigationVersions=new Map(),replacedTabs=new Map();
let collectorBindingVersion=0,marketVersion=0;
chrome.tabs.onReplaced?.addListener((added,removed)=>{replacedTabs.set(removed,added);releaseHistoryTab(removed);});
chrome.tabs.onRemoved?.addListener(releaseHistoryTab);
chrome.tabs.onUpdated?.addListener((tabId,change)=>{
  if(change.url&&change.url!==predictHistoryUrl)releaseHistoryTab(tabId);
  if(change.status==='complete'&&chrome.storage.session){
    void chrome.storage.session.get(['predictHistoryReload','dedicatedHistoryId','dedicatedHistoryDocument']).then(state=>{
      if(state.predictHistoryReload?.tabId!==tabId&&(state.dedicatedHistoryId!==tabId||state.dedicatedHistoryDocument))return;
      const read=()=>checkPredictHistory(true).catch(()=>{});
      return historyTask?historyTask.then(read,read):read();
    }).catch(()=>{});
  }
  if(!change.url&&change.status!=='loading')return;
  tabNavigationVersions.set(tabId,(tabNavigationVersions.get(tabId)||0)+1);
  void chrome.storage.local.get(['eventTabId']).then(state=>{
    if(state.eventTabId===tabId)return chrome.storage.local.set({collectorReadyCommandId:null,observationBinding:null,collectorStatus:'finding_current_market'});
  }).catch(()=>{});
});

async function writeRecord(record) {
  try {
    const response = await fetch('http://127.0.0.1:8765/records', {
      method:'POST',
      headers:{'Content-Type':'application/json', 'X-Market-Observer':'1'},
      body:JSON.stringify(record),
      signal:AbortSignal.timeout(3000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

let observing = false,observingOwner=null,publicationOwner=null;
let panelCollecting = false;
let lastPanelCollection = -Infinity;
const privateRequests=new Set();
let privateRelaySequence=0;
const privateRounds=new Map();
let ownEpoch=0;
let pendingWorkflowStart=null;
let refusedWorkflowSetup=null;
let workingBudgetSavePending=false,automaticArmPending=0;
let entryEvidenceRun=null;
let manualContinuationRun=null;
let autoContinuationRun=null;
let confirmedAutoPause=null;
const ownStoreKey='appOwnedEntryJournal',ownEnrollmentKey='appOwnedEntryEnrollment';
const historyFillKey='appOwnedHistoryFills';
let historyFillSnapshot,settledCostSnapshot,accountSample;
const settledCostKey='appOwnedSettledCosts';
const ratingsFenceKey='manualRatingsOrderHold';
let ratingsFence=false,ordinaryRunAdmitted=false,ratingsGeneration=0;
const ratingsFenceBoot=chrome.storage.local.get(ratingsFenceKey).then(value=>{
  ratingsFence=value[ratingsFenceKey]!==undefined&&value[ratingsFenceKey]!==false;
}).catch(()=>{ratingsFence=true;});
const ratingsHold=()=>ratingsFence&&(!ordinaryRunAdmitted||workflow?.status().state!=='running');
const manualPriorOrderScope=()=>manualContinuationRun!==null||entryEvidenceRun?.mode==='manual'&&entryEvidenceRun.priorHold===true;
const financialCommand=event=>['ARM','UPDATE','PREPARE','PREPARE_CANCEL','COMMIT'].includes(event);
const ratingsLocked=()=>({status:{kind:'PAUSED',reason:'own_submission_unresolved'},order:{kind:'PAUSED',reason:'own_submission_unresolved'}});
// Public results are independent of the private order journal. Do not upload trade identifiers,
// fetch broker pages, or feed the history into Jev to compute the local win rate.
// An unavailable result feed cannot stand in for a verified empty history.
let settlementRows=null,settlementRead=null,nextSettlementRead=0;
function refreshSettlementHistory(){
  if(settlementRead)return settlementRead;
  if(!companionReady()||Date.now()<nextSettlementRead)return null;
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),1200);
  settlementRead=(async()=>{
    const response=await fetch('http://127.0.0.1:8765/settlement-history',{
      method:'GET',credentials:'omit',redirect:'error',cache:'no-store',signal:controller.signal});
    if(!response.ok)return null;
    const result=await response.json();
    return result?.version===1&&Array.isArray(result.rows)?result.rows:null;
  })().catch(()=>null).then(rows=>{
    settlementRows=rows;
    nextSettlementRead=Date.now()+(rows?30000:5000);
  }).finally(()=>{
    clearTimeout(timer);settlementRead=null;
  });
  return settlementRead;
}
const ownExecution=globalThis.OwnExecution?.create({core:globalThis.OwnOrders,receipts:globalThis.OwnOrderReceipt,now:Date.now,
  settlements:()=>Date.now()<nextSettlementRead?settlementRows:null,
  noKnownLegacyOwnUnresolved:()=>![...privateRounds.values()].some(value=>value.order?.review?.eligibilityScope!=='app-owned-entry'&&value.order?.scope!=='app-owned-entry'
    &&['UNKNOWN','SUBMITTING','PENDING','PARTIALLY_FILLED'].includes(value.order?.kind)),
  storage:{evHistory:()=>accountSample,costs:()=>settledCostSnapshot,async writeCosts(value){
    await chrome.storage.local.set({[settledCostKey]:value});
    settledCostSnapshot=(await chrome.storage.local.get(settledCostKey))[settledCostKey];
    return settledCostSnapshot;
  },history:()=>historyFillSnapshot,async writeHistory(value){
    await chrome.storage.local.set({[historyFillKey]:value});
    historyFillSnapshot=(await chrome.storage.local.get(historyFillKey))[historyFillKey];
    return historyFillSnapshot;
  },async read(){
    const saved=await chrome.storage.local.get([ownStoreKey,ownEnrollmentKey,historyFillKey,settledCostKey,activityKey]),marker=saved[ownEnrollmentKey],value=saved[ownStoreKey];
    historyFillSnapshot=saved[historyFillKey];
    settledCostSnapshot=saved[settledCostKey];
    accountSample=undefined;
    if(saved[activityKey]!==undefined){
      const view=activityView(saved[activityKey],marker,false);
      accountSample=view.latest??{status:'unavailable'};
    }
    if(marker!==undefined){
      if(marker?.schema!=='app-owned-enrollment/v1'||marker.ledgerId!==value?.ledger?.ledgerId||marker.profileScope!==value?.ledger?.accountScope)throw Error('own_ledger_unavailable');
    }
    return value==null?null:OwnExecution.restoreObservations(value,marker);
  },async write(value){
    const {journal,observations,submissions}=OwnExecution.separateObservations(value);
    await chrome.storage.local.set({[ownStoreKey]:journal,[ownEnrollmentKey]:{schema:'app-owned-enrollment/v1',
      ledgerId:journal.ledger.ledgerId,profileScope:journal.ledger.accountScope,
      ...(observations.length?{observations}:{}),...(submissions.length?{submissions}:{})}});
  }}});
function revokeOwnExecution(){confirmedAutoPause=null;ownEpoch++;ownExecution?.revoke();}
function revokeWorkflowStopAuthority(){
  updateEpoch++;
  refusedWorkflowSetup=null;
  if(pendingWorkflowStart){pendingWorkflowStart.stopped=true;pendingWorkflowStart.terminal=null;}
  const heldRun=manualContinuationRun||autoContinuationRun||autoSession?.ownedRolloverHold?.()?.runId;
  manualContinuationRun=null;autoContinuationRun=null;
  entryEvidenceRun=null;
  revokeSettlementAuthority();revokeOwnExecution();
  const previousRunAdmitted=ordinaryRunAdmitted;ordinaryRunAdmitted=false;
  void ratingsFenceBoot.then(()=>{
    if(heldRun)return ownExecution.stopRun({runId:heldRun});
    if(!ratingsFence||previousRunAdmitted)return ownBook(null).then(book=>book.activeRun&&ownExecution.stopRun({runId:book.activeRun.runId}));
  }).catch(()=>{});
}
async function collectorDependencyCurrent(collectorCommandId){
  const state=await chrome.storage.local.get(['enabled','collectorCommandId']);
  return (state.enabled===false||state.enabled===undefined)&&(state.collectorCommandId??null)===collectorCommandId;
}
const ownUnavailable=()=>({schema:'app-owned-entry/v1',scope:'app-owned-entry',authority:'projection-only',state:'blocked',reason:'own_ledger_unavailable',validatedAt:Date.now(),currentRound:null});
const entryMarketKeys=['enabled','eventTabId','collectorCommandId','collectorReadyCommandId','observation','observationBinding','spot'];
function entryMarketProof(state){
  try{
    const observationMaxAge=observerWatch?.cadenceRevision
      ? observerWatch.cadenceConfirmed?PublicRecords.observationFreshnessMs(observerWatch.intervalSeconds):null : undefined;
    if(observationMaxAge===null)return null;
    const observation=PublicRecords.sanitizeObservation(state.observation),binding=state.observationBinding;
    if(observerWatch?.requiredCaptureAt&&!(Date.parse(observation.acquisition?.capturedAt)>=observerWatch.requiredCaptureAt))return null;
    if(state.enabled!==true||!Number.isInteger(state.eventTabId)||!Number.isSafeInteger(state.collectorCommandId)
      ||state.collectorCommandId<1||state.collectorCommandId!==state.collectorReadyCommandId
      ||binding?.eventTabId!==state.eventTabId||binding.collectorCommandId!==state.collectorCommandId
      ||binding.roundKey!==observation.roundKey||binding.sourceUrl!==observation.sourceUrl
      ||observerSocket?.readyState!==1||!connectionGeneration||observation.acquisition?.generation!==connectionGeneration
      ||!PublicRecords.snapshot(observation,state.spot,false,'unknown',Date.now(),observationMaxAge).liveUsable)return null;
    const identityBinding={roundKey:observation.roundKey,sourceUrl:observation.sourceUrl,
      contractFingerprint:PublicRecords.contractFingerprint(observation)};
    const identity=PublicSettlementProof.captureIdentity(observation,identityBinding,Date.now());
    return identity?{observation,binding:identityBinding,identity}:null;
  }catch{return null;}
}
const samePublicContract=(a,b)=>!!a&&!!b&&['sourceUrl','eventId','instrumentId','symbol'].every(key=>a[key]===b[key]);
async function verifyRecoveredMarket(resume){
  const proof=entryMarketProof(await chrome.storage.local.get(entryMarketKeys));
  return !!proof&&proof.observation.acquisition.generation===resume.observerGeneration
    &&proof.binding.roundKey===resume.market.roundKey&&samePublicContract(resume.market,proof.identity);
}
function verifiedCurrentRound(proof,book,ratingsOnly=false){
  const round=book?.currentRound,budget=book?.budget,orders=round?.ownOrders,at=Date.now();
  const priorOnly=ratingsOnly&&book?.earlierAttemptsOnly===true&&book.activeRun===null;
  const held=priorOnly&&book.state==='blocked'&&book.reason==='declared_cap_exceeded';
  if(!proof||book?.schema!=='app-owned-entry/v1'||book.scope!=='app-owned-entry'||book.authority!=='projection-only'
    ||(!held&&(book.state!=='ready'||book.reason!==null))||(!priorOnly&&book.priorIdentityConflict===true)
    ||typeof book.ledgerId!=='string'||!book.ledgerId||!Number.isSafeInteger(book.revision)||book.revision<0
    ||!Number.isSafeInteger(book.coverageStartedAt)||book.coverageStartedAt<0||book.coverageStartedAt>book.validatedAt
    ||!Number.isSafeInteger(book.validatedAt)||book.validatedAt>at||at-book.validatedAt>=5000
    ||round?.roundKey!==proof.binding.roundKey||round?.contractFingerprint!==proof.binding.contractFingerprint
    ||round.initialBuyBlockedReason!==book.reason||round.ownPosition?.state!=='none'||orders?.state!=='known'
    ||!['submissionPendingQuantity','pendingEntryQuantity','filledEntryQuantity','pendingCloseQuantity','filledCloseQuantity'].every(k=>orders[k]===0)
    ||budget?.kind!=='user-declared'||!['declaredCapCents','reservedCents','debitedCents','availableDeclaredCents'].every(k=>Number.isSafeInteger(budget[k])&&budget[k]>=0)
    ||budget.declaredCapCents<=0)return null;
  // The ledger reports zero available when historic commitments exceed the cap. It remains blocked for entry.
  const remaining=budget.declaredCapCents-budget.reservedCents-budget.debitedCents;
  if(held?remaining>=0||budget.availableDeclaredCents!==0:budget.availableDeclaredCents!==remaining)return null;
  return round;
}
function currentEntryAudit(proof,book){
  const round=verifiedCurrentRound(proof,book);
  if(!round||book.budget.availableDeclaredCents<=0)return null;
  return {schema:'current-entry-audit/v1',roundKey:round.roundKey,contractFingerprint:round.contractFingerprint,
    coverageStartedAt:book.coverageStartedAt,validatedAt:book.validatedAt};
}
function priorOrderStartProof(proof,book,incidentId,audit,incidentStart,pausedStart){
  // The ledger has already checked every commitment and identified conflicting windows.
  // The companion checks the incident window and, at rollover, the paused run's window.
  const history=book.priorOrderMarkets??[];
  const rows=incidentStart||pausedStart?history.filter(row=>row.start===incidentStart||row.start===pausedStart)
    :history.length===1?history:[];
  return {incidentId,observerGeneration:proof.observation.acquisition.generation,roundKey:proof.binding.roundKey,
    contractFingerprint:proof.binding.contractFingerprint,eventId:proof.identity.eventId,instrumentId:proof.identity.instrumentId,
    symbol:proof.identity.symbol,priorOrderMarkets:rows,...(audit?{currentEntryAudit:audit}:{})};
}
async function currentRunEntryMarket(observation,read=null){
  const run=entryEvidenceRun,status=workflow?.status();
  if(!run||!observation||!status||status.mode!==run.mode||status.stopPending
    ||!(['starting','running'].includes(status.state)||status.state==='paused'&&status.recoveryPending))return null;
  const state=await chrome.storage.local.get(entryMarketKeys),proof=entryMarketProof(state);
  if(entryEvidenceRun!==run||!proof||observation.acquisition?.generation!==proof.observation.acquisition.generation)return null;
  if(read&&(read.tabId!==state.eventTabId||read.collectorCommandId!==state.collectorCommandId))return null;
  if(read?.market){
    if(read.market.run!==run||JSON.stringify(read.market.identity)!==JSON.stringify(proof.identity)
      ||read.market.fingerprint!==proof.binding.contractFingerprint)return null;
  }else{
    if(!samePublicContract(proof.identity,PublicSettlementProof.captureIdentity(observation,proof.binding,Date.now())))return null;
    if(read)read.market={run,identity:proof.identity,fingerprint:proof.binding.contractFingerprint};
  }
  return {...proof,mode:run.mode};
}
async function ownBook(observation,read=null,{waitForSettlementHistory=false}={}){
  if(!ownExecution)return ownUnavailable();
  const run=entryEvidenceRun;
  const proof=await currentRunEntryMarket(observation,read);
  const binding=observation?{roundKey:observation.roundKey,sourceUrl:observation.sourceUrl,
    contractFingerprint:PublicRecords.contractFingerprint(observation)}:null;
  let book=await ownExecution.readBook(binding,proof,{runId:run?.runId});
  if(book.readTargets?.some(t=>t.lastReceipt?.filledQuantity>0)){
    const refresh=refreshSettlementHistory();
    if(refresh&&waitForSettlementHistory){
      await refresh;
      book=await ownExecution.readBook(binding,proof,{runId:run?.runId});
    }
  }
  // Metadata can expire during journal I/O. Refresh only the projection, never a native command.
  if(read&&!read.recheckedMarket&&proof&&book.reason==='current_market_unverified'&&entryEvidenceRun===run&&Date.now()<read.expiresAt){
    read.recheckedMarket=true;
    const fresh=await currentRunEntryMarket(observation,read);
    if(fresh)book=await ownExecution.readBook(binding,fresh,{runId:run.runId});
  }
  return proof&&(entryEvidenceRun!==run||book.activeRun?.runId!==run?.runId)
    ?ownExecution.readBook(binding):book;
}
function entryMarketPairPending(state){
  if(!globalThis.PublicSettlementProof)return false;
  const observation=state.observation,binding=state.observationBinding,at=Date.now();
  const start=Date.parse(observation?.window?.start),end=Date.parse(observation?.window?.end);
  return !Number.isFinite(start)||!Number.isFinite(end)||at<start||at>=end
    ||observation?.acquisition?.status!=='paired'||observerSocket?.readyState!==1||!connectionGeneration
    ||state.collectorReadyCommandId!==state.collectorCommandId
    ||observation?.acquisition?.generation!==connectionGeneration
    ||binding?.eventTabId!==state.eventTabId||binding?.collectorCommandId!==state.collectorCommandId
    ||binding?.roundKey!==observation?.roundKey||binding?.sourceUrl!==observation?.sourceUrl;
}
async function waitForEntryMarket(attempt,current){
  let pair=await chrome.storage.local.get(entryMarketKeys);
  for(let retry=0;!entryMarketProof(pair)&&current()&&(retry<2||entryMarketPairPending(pair));retry++){
    await new Promise(resolve=>setTimeout(resolve,Math.min(500,attempt.admissionExpiresAt-Date.now())));
    if(!current())return;
    pair=await chrome.storage.local.get(entryMarketKeys);
  }
}
const manualRatingsReasons=new Set(['execution_uncertain','event_missing','event_stale','btc_missing','btc_stale','quotes_missing',
  'quotes_stale','capture_unpaired','source_unverified','round_expired','transport_disconnected','round_unverified']);
function boundPriorHold(safety,prior){
  const firstSeen=Date.parse(safety.firstSeenAt);
  return safety.boundPriorExecution===true&&safety.acknowledged===false
    &&firstSeen>=prior&&firstSeen<prior+900000&&safety.firstSeenAt===new Date(firstSeen).toISOString();
}
function manualRatingsBlocker(proof,book,safety){
  const market=safety.ratingsOnlyMarket,at=Date.now(),prior=Date.parse(safety.priorExecutionWindowStart);
  const captured=Date.parse(market?.capturedAt),start=Date.parse(proof.observation.window.start);
  const history=book.priorOrderMarkets??[];
  // A durable supervisor binding can date an earlier incident even when its entry fingerprint is unavailable.
  // Historical orders still require a verified expired permit. This proof never admits an entry.
  const boundHold=boundPriorHold(safety,prior);
  if(!(safety.state==='paused'&&safety.ready===false&&safety.ratingsOnlyReady===true&&safety.resumeAvailable===false
    &&safety.persistence==='durable'&&Array.isArray(safety.reasons)&&safety.reasons.includes('execution_uncertain')
    &&new Set(safety.reasons).size===safety.reasons.length&&safety.reasons.every(reason=>manualRatingsReasons.has(reason))
    &&typeof safety.incidentId==='string'&&!!safety.incidentId&&typeof safety.observerInstanceId==='string'&&!!safety.observerInstanceId))
    return 'promotion_scope_incident';
  if(!(safety.observerGeneration===proof.observation.acquisition.generation
    &&market?.boundary===false&&market.roundKey===proof.binding.roundKey&&market.exchangeContractId===proof.identity.instrumentId
    &&market.start===proof.observation.window.start&&market.end===proof.observation.window.end
    &&captured>=start&&captured<=at&&at-captured<5000&&market.capturedAt===new Date(captured).toISOString()))
    return 'current_market_unverified';
  if(!(Number.isSafeInteger(prior)&&prior%900000===0&&prior<start&&safety.priorExecutionWindowStart===new Date(prior).toISOString()))
    return 'promotion_scope_history';
  // Public analysis only needs a verified later window. Keep the original hold even when
  // matching a broker receipt or reconstructing an old entry fingerprint is impossible.
  const priorOnly=boundHold&&book.earlierAttemptsOnly===true;
  if(!priorOnly){
    if(!(boundHold||history.some(row=>row.start===safety.priorExecutionWindowStart)||safety.boundPriorExecution===true&&book.coverageStartedAt<=prior))
      return 'promotion_scope_history';
    if(!book.priorOwnedRounds.every(order=>order.state!=='RESERVED'&&(!['UNKNOWN','DISPATCHED'].includes(order.state)
      ||order.historical===true&&(boundHold||history.some(row=>row.roundKey===order.roundKey)))))
      return 'promotion_scope_history';
  }
  return verifiedCurrentRound(proof,book,priorOnly)?null:'own_ledger_unavailable';
}
function manualTargetLedger(proof,book){
  const audit=currentEntryAudit(proof,book);
  if(!audit||book.earlierAttemptsOnly!==true||book.activeRun!==null||book.priorMarketSubmissionHeld!==true
    ||!book.priorOwnedRounds?.length||!book.priorOwnedRounds.every(row=>row.historical===true)
    ||audit.validatedAt<Date.parse(proof.observation.window.start))return null;
  return audit;
}
function targetCoverage(book,safety){
  if(!safety||safety.persistence!=='durable')return false;
  const prior=Date.parse(safety.priorExecutionWindowStart),firstSeen=Date.parse(safety.firstSeenAt);
  if(!boundPriorHold(safety,prior))return false;
  if(book.coverageStartedAt<=prior)return true;
  // A later enrollment covers only an independently verified attempt in the
  // incident window. The supervisor matches this row to its private round key.
  const row=book.priorOrderMarkets?.find(row=>row.start===safety.priorExecutionWindowStart&&Date.parse(row.end)===prior+900000);
  return !!row&&book.priorOwnedRounds.some(order=>order.historical===true&&order.roundKey===row.roundKey
    &&Number.isSafeInteger(order.createdAt)&&book.coverageStartedAt<=order.createdAt&&order.createdAt<=firstSeen);
}
function targetEntryAudit(proof,book,safety,mode='manual'){
  const priorAudit=manualTargetLedger(proof,book);
  const fullyCovered=book.coverageStartedAt<=Date.parse(safety?.priorExecutionWindowStart);
  const cleanAudit=fullyCovered&&book.currentWindowUnused===true
    &&book.earlierAttemptsOnly!==true&&book.priorOwnedRounds.every(order=>order.historical===true)
    ?currentEntryAudit(proof,book):null;
  const audit=priorAudit||cleanAudit;
  if(!audit||audit.validatedAt<Date.parse(proof.observation.window.start)
    ||!targetCoverage(book,safety)||manualRatingsBlocker(proof,book,safety)!==null)return null;
  return {...audit,schema:mode+'-current-entry-audit/v1'};
}
function targetEntryAuditBlocker(book,safety){
  if(book.reason==='own_ledger_unavailable')return book.reason;
  if(book.currentWindowUnused!==true)return 'own_submission_unresolved';
  if(book.budget?.availableDeclaredCents===0)return 'spending_limit_reached';
  if(!targetCoverage(book,safety)||book.earlierAttemptsOnly!==true
    &&book.coverageStartedAt>Date.parse(safety?.priorExecutionWindowStart))return 'coverage_unverified';
  return 'own_submission_unresolved';
}
function manualTargetTicket(snapshot,proof,state){
  const binding=snapshot?.binding,age=Date.now()-Date.parse(snapshot?.observedAt);
  return snapshot?.ticket?.verified===true&&snapshot.ticket.stage==='ENTRY'&&snapshot.liveUsable===true
    &&age>=0&&age<5000&&binding?.mode==='BUY'&&['YES','NO'].includes(binding.side)
    &&typeof binding.documentId==='string'&&!!binding.documentId
    &&binding.tabId===state.eventTabId&&binding.collectorCommandId===state.collectorCommandId
    &&['sourceUrl','roundKey','contractFingerprint'].every(key=>binding[key]===proof.binding[key])
    &&snapshot.contractFingerprint===binding.contractFingerprint&&!OrderSizing.currentEntrySeen(snapshot)
    &&snapshot.position?.state!=='held'&&!(snapshot.orders?.state==='known'&&!knownOrdersClear(snapshot.orders));
}
async function authorizePriorMarketStart(attempt,book,current){
  const quiet=()=>current()&&![...privateRequests].some(record=>financialCommand(record.event))
    &&!['armed','submitting'].includes(autoSession?.status().state);
  if(attempt.message.requireStopped!==true||!quiet())return null;
  const unresolved=book.reason==='own_submission_unresolved',mode=attempt.message.mode;
  attempt.entryDiagnosticReason=null;
  const state=await chrome.storage.local.get(entryMarketKeys),proof=entryMarketProof(state);
  const target=state.observation&&Market.settlementFamily(
    PublicRecords.snapshot(proof?.observation??state.observation,state.spot,false,'unknown',Date.now()))==='closing_brti_at_least_target';
  const manualTarget=mode==='manual'&&target,targetEntry=manualTarget||mode==='auto'&&target;
  if(targetEntry&&unresolved)attempt.targetEntryHold=true;
  if(!proof)attempt.entryDiagnosticReason='current_market_unverified';
  if(!proof||!quiet())return null;
  const readScoped=market=>ownExecution.readBook(market.binding,{...market,mode},{checkRatingsWindow:targetEntry===true});
  const scoped=await readScoped(proof);
  if(manualTarget&&unresolved)attempt.entryDiagnosticReason='own_ledger_unavailable';
  if(!quiet()||scoped.ledgerId!==book.ledgerId||scoped.revision!==book.revision)return null;
  const entryBlocked=scoped.state!=='ready'||(unresolved&&scoped.priorMarketSubmissionHeld!==true);
  const ratingsOnly=entryBlocked&&manualTarget&&unresolved&&scoped.earlierAttemptsOnly===true;
  if(entryBlocked&&!ratingsOnly){
    if(manualTarget)attempt.entryDiagnosticReason='promotion_scope_history';
    return null;
  }
  if(manualTarget)attempt.entryDiagnosticReason='promotion_context_unavailable';
  const provider=await workflowProvider();
  if(!quiet())return null;
  if(!['running','requestInFlight','analysisResumePending','forecastRefreshPending'].every(flag=>provider[flag]===false)){
    if(manualTarget)attempt.entryDiagnosticReason='provider_busy';
    return null;
  }
  if(manualTarget)attempt.entryDiagnosticReason='promotion_scope_capture';
  if(provider.safety?.observerGeneration!==proof.observation.acquisition.generation)return null;
  const manualPublicFeedResume=attempt.message.mode==='manual'?PublicRecords.publicFeedResumeProof(provider.safety):null;
  if(ratingsOnly&&(provider.safety.ready!==false||manualPublicFeedResume))return null;
  const recovered=manualPublicFeedResume?.market;
  if(recovered&&(recovered.roundKey!==proof.binding.roundKey||!samePublicContract(recovered,proof.identity)))return null;
  const mutation=lastTicketMutation,version=collectorBindingVersion,nav=tabNavigationVersions.get(state.eventTabId);
  const targetQuiet=()=>quiet()&&automaticQuiet()&&mutation===lastTicketMutation
    &&version===collectorBindingVersion&&nav===tabNavigationVersions.get(state.eventTabId);
  async function verifyTargetEntry(previous){
    if(!targetQuiet())return null;
    const fresh=(await requestPrivate({type:'privateTicket',event:'READ'}))?.snapshot;
    if(!fresh||!targetQuiet())return null;
    const verified=await readScoped(proof);
    const after=await chrome.storage.local.get(entryMarketKeys),latest=entryMarketProof(after);
    if(!targetQuiet()||verified.ledgerId!==scoped.ledgerId||verified.revision!==scoped.revision
      ||after.eventTabId!==state.eventTabId||after.collectorCommandId!==state.collectorCommandId
      ||!latest||latest.observation.acquisition.generation!==provider.safety.observerGeneration
      ||latest.binding.contractFingerprint!==proof.binding.contractFingerprint||!samePublicContract(latest.identity,proof.identity)
      ||!manualTargetTicket(fresh,latest,after))return null;
    if(previous){
      if(!['documentId','side','mode'].every(key=>fresh.binding[key]===previous.binding[key])
        ||!targetEntryAudit(latest,verified,provider.safety,mode))return null;
    }else if(!manualTargetLedger(latest,verified))return null;
    return {book:verified,proof:{...latest,mode},manualPublicFeedResume};
  }
  // A supervisor may have scoped the previous incident before a Stop or a failed startup.
  // Its healthy status cannot attest the current ticket or authorize Auto on a later start.
  if(target&&unresolved&&(provider.safety.ready===true||manualPublicFeedResume)){
    attempt.targetEntryHold=true;
    if(!targetEntry||provider.safety.state!=='healthy'||provider.safety.ready!==true
      ||provider.safety.incidentId!==null||!manualTargetLedger(proof,scoped))return null;
    return verifyTargetEntry(null);
  }
  if(provider.safety.ready!==true&&!manualPublicFeedResume){
    if(targetEntry&&provider.safety.reasons?.includes('execution_uncertain'))attempt.targetEntryHold=true;
    if(provider.safety.ratingsOnlyReady!==true||!provider.safety.incidentId)return null;
    if(!scoped.priorOrderMarkets?.length&&provider.safety.boundPriorExecution!==true){
      attempt.entryDiagnosticReason='promotion_scope_history';
      return null;
    }
    const readTargetTicket=targetEntry&&targetQuiet()&&!!targetEntryAudit(proof,scoped,provider.safety,mode);
    const ticket=readTargetTicket?(await requestPrivate({type:'privateTicket',event:'READ'}))?.snapshot:null;
    const latestState=await chrome.storage.local.get(entryMarketKeys),captured=entryMarketProof(latestState);
    if(!quiet()||!captured||captured.binding.contractFingerprint!==proof.binding.contractFingerprint
      ||!samePublicContract(captured.identity,proof.identity)||captured.observation.acquisition.generation!==provider.safety.observerGeneration)return null;
    const checked=await readScoped(captured);
    if(!quiet()||checked.ledgerId!==scoped.ledgerId||checked.revision!==scoped.revision)return null;
    const audit=targetEntry
      ?ticket&&targetQuiet()&&manualTargetTicket(ticket,captured,latestState)
        &&targetEntryAudit(captured,checked,provider.safety,mode)
      :currentEntryAudit(captured,checked);
    const ratingsFallback=entryFailure=>{
      const safety=provider.safety;
      if(!attempt.targetEntryHold)return null;
      attempt.entryDiagnosticReason=manualRatingsBlocker(captured,checked,safety);
      if(attempt.entryDiagnosticReason!==null)return null;
      return {entryFailure:entryFailure&&{roundKey:captured.binding.roundKey,reason:entryFailure},async verifyManualRatings(next){
        if(!ratingsHold()||!automaticQuiet()||[...privateRequests].some(record=>financialCommand(record.event))
          ||!['observerGeneration','observerInstanceId','incidentId','priorExecutionWindowStart'].every(key=>next?.[key]===safety[key]))return false;
        const state=await chrome.storage.local.get([...entryMarketKeys,ratingsFenceKey]),latest=entryMarketProof(state);
        if(!latest||state[ratingsFenceKey]!==true||latest.binding.contractFingerprint!==proof.binding.contractFingerprint
          ||!samePublicContract(latest.identity,proof.identity))return false;
        const ledger=await readScoped(latest);
        return ratingsHold()&&automaticQuiet()&&![...privateRequests].some(record=>financialCommand(record.event))
          &&ledger.ledgerId===checked.ledgerId&&ledger.revision===checked.revision
          &&manualRatingsBlocker(latest,ledger,next)===null;
      }};
    };
    if(!audit){
      let entryFailure=null;
      if(targetEntry&&targetQuiet()){
        const auditNow=targetEntryAudit(captured,checked,provider.safety,mode);
        entryFailure=auditNow?(readTargetTicket?'ticket_unverified':null)
          :targetEntryAuditBlocker(checked,provider.safety);
      }
      if(manualTarget)return ratingsFallback(entryFailure);
      if(entryFailure)attempt.entryDiagnosticReason=entryFailure;
      return null;
    }
    attempt.entryDiagnosticReason='prior_order_proof_refused';
    let authorized;
    try{
      authorized=await workflowPost('/safety/prior-order-start',
        priorOrderStartProof(captured,checked,provider.safety.incidentId,audit,provider.safety.priorExecutionWindowStart),
        mode==='manual'?reason=>{attempt.entryDiagnosticReason=reason;}:null);
    }catch(error){
      if(targetEntry&&error.httpStatus===409)return manualTarget&&quiet()?ratingsFallback(attempt.entryDiagnosticReason):null;
      throw error;
    }
    if(authorized?.state!=='healthy'||authorized.ready!==true||authorized.incidentId!==null
      ||authorized.observerGeneration!==provider.safety.observerGeneration)return null;
    if(targetEntry)return verifyTargetEntry(ticket);
  }else if(!unresolved&&!scoped.historicalAccounting)return null;
  const latest=entryMarketProof(await chrome.storage.local.get(entryMarketKeys));
  if(!quiet()||!latest||latest.binding.contractFingerprint!==proof.binding.contractFingerprint
    ||!samePublicContract(latest.identity,proof.identity)||latest.observation.acquisition.generation!==proof.observation.acquisition.generation)return null;
  return {book:scoped,proof:{...latest,mode},manualPublicFeedResume};
}
function matchesOlderAppReview(book,order){
  const review=order?.review,binding=review?.binding;
  if(book?.state!=='ready'||order?.kind!=='UNKNOWN'||!book.currentRound||review?.eligibilityScope!=='app-owned-entry'
    ||!binding||binding.roundKey===book.currentRound.roundKey)return false;
  const matches=row=>row.roundKey===binding.roundKey&&row.sourceUrl===binding.sourceUrl
    &&row.contractFingerprint===binding.contractFingerprint&&row.reviewFingerprint===review.fingerprint;
  if(book.priorMarketSubmissionHeld===true&&book.priorOwnedRounds?.some(row=>matches(row)
    &&['RESERVED','DISPATCHED','UNKNOWN'].includes(row.state)&&(row.historical!==true||row.reviewId===review.id)))return true;
  return typeof review.id==='string'&&book.priorOrderMarkets?.some(row=>row.roundKey===binding.roundKey)
    &&book.readTargets?.some(row=>row.reviewId===review.id&&matches(row)
      &&['PENDING','PARTIALLY_FILLED','FILLED','CANCELED','REJECTED','EXPIRED','SETTLED'].includes(row.state));
}
const ownStartReasons=new Set(['declared_pool_required','own_ledger_unavailable','own_fees_unknown','own_contract_conflict','own_opposite_positions','declared_cap_exceeded','run_cap_exceeded','private_identity_unverified']);
function requestedAutoWindow(message,at){
  if(message.mode!=='auto'||message.requireStopped!==true)return null;
  const anchor=Math.floor(at/900000)*900000,limit=message.cycleLimit;
  return Object.freeze({requestedAt:at,anchorStart:new Date(anchor).toISOString(),
    deadline:limit?new Date(anchor+limit*900000).toISOString():null,limit});
}
function autoSetupCountdown(window,at){
  return window.limit===0?null:Math.max(0,Math.ceil((Date.parse(window.deadline)-at)/900000));
}
function pendingSetupStatus(status){
  const attempt=pendingWorkflowStart;
  if(attempt?.terminal&&canShowRefusal(status,true))return attempt.terminal;
  if(!attempt||attempt.stopped||attempt.confirmingStop||status.stopPending||status.recoveryPending
    ||status.state==='running'||status.state==='starting')return null;
  const {mode,cycleLimit}=attempt.message;
  if(attempt.autoWindow&&!attempt.handedOff){
    if(!attempt.current())return attempt.terminal??null;
    return {state:'starting',mode,cycleLimit,remainingCycles:autoSetupCountdown(attempt.autoWindow,Date.now()),
      deadline:attempt.autoWindow.deadline,reason:'startup_waiting_for_sources',autoStartPending:true,stopPending:false,recoveryPending:false};
  }
  return {state:'starting',mode,cycleLimit,remainingCycles:cycleLimit||null,deadline:null,reason:null,
    stopPending:false,recoveryPending:false};
}
function canShowRefusal(status,terminal=false){
  return (status.state==='stopped'||terminal&&status.state==='completed')&&!status.stopPending&&!status.recoveryPending;
}
function refusedSetupStatus(status){
  if(!refusedWorkflowSetup||!canShowRefusal(status,refusedWorkflowSetup.terminal))return null;
  const {summary,limits}=refusedWorkflowSetup;
  const {diagnostic,...session}=status;
  return {...session,...summary,setupBlocked:true,startBlocker:null,entryDiagnosticReason:summary.entry?.reason,limits};
}
async function panelWorkflowStatus(){
  const status=await workflow.refresh(),setup=pendingSetupStatus(status);
  return setup?{...status,...setup,setupPending:setup.state==='starting',startBlocker:null,limits:pendingWorkflowStart.message.limits}:refusedSetupStatus(status)??status;
}
function observerWorkflowStatus(){
  const status=workflow.publicStatus();
  return pendingSetupStatus(status)??(refusedWorkflowSetup&&canShowRefusal(status,refusedWorkflowSetup.terminal)?refusedWorkflowSetup.summary:status);
}
function startPanelWorkflow(message){
  updateEpoch++;
  const initial=workflow.status();
  if(!['manual','auto'].includes(message.mode)||!Number.isInteger(message.cycleLimit)||message.cycleLimit<0||message.cycleLimit>20
    ||!AutoSession.validLimits(message.limits))return Promise.resolve({...initial,reason:'invalid_workflow_limits'});
  if(initial.purpose==='ratings_only'&&['starting','running'].includes(initial.state)&&!pendingWorkflowStart?.confirmingStop)return Promise.resolve(initial);
  if(pendingWorkflowStart){
    if(pendingWorkflowStart.stopped)return Promise.resolve(initial);
    const previous=pendingWorkflowStart.message;
    if(previous.mode!==message.mode||previous.cycleLimit!==message.cycleLimit||Object.keys({...previous.limits,...message.limits}).some(k=>previous.limits[k]!==message.limits[k])){
      if(pendingWorkflowStart.confirmingStop)pendingWorkflowStart.stopped=true;
      return Promise.resolve({...initial,reason:'run_already_active'});
    }
    return pendingWorkflowStart.reply;
  }
  if(initial.state==='running'||initial.state==='starting'||initial.recoveryPending)return workflow.start(message);
  const confirmOriginal=initial.stopPending&&message.requireStopped===true?workflow.pendingStopForStart():null;
  const at=Date.now(),autoWindow=requestedAutoWindow(message,at);
  const attempt={message:{...message,limits:{...message.limits}},confirmingStop:!!confirmOriginal,stopped:false,provisionalRunId:null,autoWindow,lastAt:at,
    autoOriginEpoch:observerSocket?connectionEpoch:null};
  const monotonicStart=globalThis.performance?.now?.();
  const valid=attempt.current=()=>{
    if(pendingWorkflowStart!==attempt||attempt.stopped)return false;
    if(!autoWindow||attempt.handedOff)return true;
    const now=Date.now(),elapsed=globalThis.performance?.now?.()-monotonicStart;
    const clockInvalid=!Number.isFinite(now)||now<attempt.lastAt||Number.isFinite(elapsed)&&now<at+elapsed-1000;
    const remaining=autoSetupCountdown(autoWindow,attempt.lastAt);
    attempt.lastAt=now;
    if(!clockInvalid&&(autoWindow.deadline===null||now<Date.parse(autoWindow.deadline)))return true;
    attempt.stopped=true;
    attempt.terminal={state:clockInvalid?'paused':'completed',mode:'auto',
      reason:clockInvalid?'clock_changed':'countdown_complete',cycleLimit:autoWindow.limit,
      remainingCycles:clockInvalid?remaining:0,deadline:autoWindow.deadline,stopPending:false,recoveryPending:false};
    return false;
  };
  let reportWaiting;
  const waitingReply=new Promise(resolve=>{reportWaiting=resolve;});
  attempt.reportWaiting=()=>{
    const status=workflow.status(),setup=pendingSetupStatus(status);
    if(setup?.autoStartPending){
      attempt.waitingReported=true;
      reportWaiting({...status,...setup,setupPending:true,startBlocker:null,limits:attempt.message.limits});
    }
  };
  refusedWorkflowSetup=null;
  pendingWorkflowStart=attempt;
  const start=async()=>{
    const observer=await startObserver(valid,null,autoWindow&&!confirmOriginal?attempt:null);
    if(!valid())return workflow.status();
    if(observer.status!=='started')return observer;
    const receivers=observer.receivers;
    if(autoWindow&&(attempt.autoTransport
      ?!await autoStartTransport(attempt,valid,true)||!receivers?.current()
      :attempt.autoOriginEpoch!==null&&attempt.autoOriginEpoch!==connectionEpoch))
      return {...workflow.status(),status:'observations_not_ready',reason:'collector_changed'};
    if(initial.stopPending){
      const current=()=>valid()&&receivers?.current()===true;
      let confirmed=false;
      if(confirmOriginal&&receivers.verify&&current()){
        try{confirmed=await messageDeadline(confirmOriginal(current,receivers.verify),10000);}catch{}
      }
      if(!valid())return workflow.status();
      if(!confirmed||!current()){
        const status=workflow.status();
        return status.stopPending?{...status,observations:'active'}:{status:'prior_stop',observations:'active'};
      }
    }
    const admissionCurrent=()=>valid()&&receivers.current();
    let admission;
    attempt.admissionStartedAt=Date.now();attempt.admissionExpiresAt=attempt.admissionStartedAt+5000;
    try{admission=await messageDeadline(prepareOwnedWorkflow(attempt,admissionCurrent),5000);}
    catch{admission={status:'app_entry_blocked',reason:'own_ledger_unavailable'};}
    if(!valid())return workflow.status();
    if(!admissionCurrent())return {...workflow.status(),status:'observations_not_ready',reason:'collector_changed'};
    const recoveredStart=confirmOriginal?{current:admissionCurrent,verify:()=>messageDeadline(receivers.verify(),1800)}:null;
    const observerProof={...(autoWindow?{autoStartWindow:autoWindow}:{}),current:admissionCurrent,accepts:roundKey=>admissionCurrent()&&roundKey===receivers.roundKey,
      verifyManualRatings:attempt.verifyManualRatings,entryFailure:attempt.entryFailure,
    verifyRatingsMarket:receivers.verifyRatingsMarket,
      verify:()=>messageDeadline(receivers.verifyPair(),1800).catch(()=>false)};
    if(autoWindow&&attempt.waitingReported&&attempt.purpose==='ratings_only')return {status:'app_entry_blocked',reason:'execution_uncertain'};
    if(autoWindow&&!admission){
      if(!valid())return workflow.status();
      attempt.handedOff=true;
    }
    const result=admission||await workflow.start(attempt.message,attempt.purpose,recoveredStart,attempt.manualPublicFeedResume,observerProof);
    if(recoveredStart&&result.state==='running'&&!admissionCurrent()&&workflow.status().state==='running')
      return workflow.stop('paused','source_or_safety_paused');
    // The explicitly requested countdown may own a run while waiting for its
    // first fresh forecast. ratingsHold still fences commands until running.
    const waiting=result.mode==='auto'&&result.state==='paused'&&result.recoveryPending===true
      &&result.reason==='startup_waiting_for_forecast'&&workflow.firstForecastPending?.()===true
      &&entryEvidenceRun?.runId===attempt.provisionalRunId;
    if(!admission&&valid()&&attempt.provisionalRunId&&!result.stopPending&&result.purpose!=='ratings_only'
      &&(waiting||result.state==='running'&&!result.recoveryPending&&workflow.status().state==='running')){
      manualContinuationRun=null;
      autoContinuationRun=null;
      if(ratingsFence)ordinaryRunAdmitted=true;
      attempt.provisionalRunId=null;
    }
    return valid()?{...result,observations:'active'}:workflow.status();
  };
  attempt.task=start().then(result=>{
    if(attempt.terminal&&pendingWorkflowStart===attempt&&canShowRefusal(workflow.status(),true)){
      refusedWorkflowSetup={summary:attempt.terminal,limits:attempt.message.limits,terminal:true};
      return refusedSetupStatus(workflow.status());
    }
    if(!valid()||message.requireStopped!==true)return result;
    const entryBlocked=result.status==='app_entry_blocked'&&(result.reason==='execution_uncertain'||ownStartReasons.has(result.reason));
    if(!entryBlocked&&result.status!=='observations_not_ready')return result;
    const status=workflow.status();
    if(!canShowRefusal(status))return result;
    // Setup precedes workflow.start. Keep this refusal out of the session that owns Stop and its proof.
    const {mode,cycleLimit,limits}=message;
    const summary={state:'stopped',mode,reason:entryBlocked?result.reason:'startup_data_unavailable',
      cycleLimit,remainingCycles:cycleLimit||null,deadline:null,stopPending:false,recoveryPending:false};
    if(summary.reason==='execution_uncertain')summary.entry={phase:'held',reason:attempt.entryDiagnosticReason??'own_submission_unresolved'};
    refusedWorkflowSetup={summary,limits};
    return {...result,setupStatus:refusedSetupStatus(status)};
  }).finally(()=>{
    // Queue retirement behind the original journal write and before a subsequent Start can enroll.
    if(attempt.provisionalRunId&&entryEvidenceRun?.runId===attempt.provisionalRunId)entryEvidenceRun=null;
    if(attempt.provisionalRunId)void ownExecution.discardProvisionalRun(attempt.provisionalRunId).catch(()=>{});
    if(pendingWorkflowStart===attempt)pendingWorkflowStart=null;
  });
  attempt.reply=autoWindow?Promise.race([attempt.task,waitingReply]):attempt.task;
  return attempt.reply;
}
async function prepareOwnedWorkflow(attempt,valid){
  const message=attempt.message;
  const status=workflow.status();
  if(status.stopPending||status.recoveryPending)return status;
  if(status.purpose==='ratings_only'&&(status.state==='starting'||status.state==='running'))return status;
  if(!ownExecution){
    await ratingsFenceBoot;
    return ratingsFence?{status:'app_entry_blocked',reason:'own_ledger_unavailable'}:undefined;
  }
  revokeOwnExecution();let checkedAt=attempt.admissionStartedAt,clockInvalid=false;
  const withinStart=()=>{
    const at=Date.now();if(!Number.isFinite(at)||at<checkedAt||at>=attempt.admissionExpiresAt)clockInvalid=true;
    checkedAt=at;return valid()&&!clockInvalid;
  };
  try{
    await ratingsFenceBoot;if(!withinStart())return workflow.status();
    if(message.requireStopped===true){
      const mutation=lastTicketMutation,quiet=()=>withinStart()&&lastTicketMutation===mutation
        &&![...privateRequests].some(record=>financialCommand(record.event))&&!['armed','submitting'].includes(autoSession?.status().state);
      const before=await ownBook(null);if(!quiet())return workflow.status();
      if(before.reason==='own_submission_unresolved')await waitForEntryMarket(attempt,quiet);
      if(!quiet())return workflow.status();
    }
    const epoch=ownEpoch,current=()=>withinStart()&&epoch===ownEpoch;
    let book=await ownBook(null);if(!current())return workflow.status();
    let priorMarket=null;
    const stoppedSafetyHold=message.requireStopped===true&&book.state==='ready'&&
      (ratingsFence||(await chrome.storage.local.get('safetyState')).safetyState==='paused');
    const hasOwnedReceipt=book.state==='ready'&&book.priorOwnedRounds?.some(order=>typeof order.brokerOrderId==='string');
    const historicalAccountingHold=['own_fees_unknown','run_cap_exceeded'].includes(book.reason);
    if(book.reason==='own_submission_unresolved'||message.requireStopped===true&&(stoppedSafetyHold||hasOwnedReceipt||historicalAccountingHold)){
      const checkedAt=Date.now();
      try{priorMarket=await authorizePriorMarketStart(attempt,book,current);}catch(error){
        const elapsed=Date.now()-checkedAt;
        if(error.httpStatus===409&&current()&&elapsed>=0&&elapsed<1000){
          await new Promise(resolve=>setTimeout(resolve,500));
          if(current())try{priorMarket=await authorizePriorMarketStart(attempt,book,current);}catch{}
        }
      }
      if(!current())return workflow.status();
      if(!priorMarket&&attempt.targetEntryHold)throw Error('own_submission_unresolved');
      if(priorMarket?.book)book=priorMarket.book;
    }
    if(priorMarket?.verifyManualRatings||!priorMarket&&message.requireStopped===true&&book.reason==='own_submission_unresolved'
      &&book.priorOwnedRounds?.some(order=>order.state==='UNKNOWN')
      &&!book.priorOwnedRounds.some(order=>['RESERVED','DISPATCHED'].includes(order.state))
      &&![...privateRequests].some(record=>financialCommand(record.event))&&autoSession?.status().state!=='submitting'){
      ratingsFence=true;ordinaryRunAdmitted=false;ratingsGeneration++;
      await chrome.storage.local.set({[ratingsFenceKey]:true});
      if(!current())return workflow.status();
      if((await chrome.storage.local.get(ratingsFenceKey))[ratingsFenceKey]!==true)throw Error('own_ledger_unavailable');
      if(!current())return workflow.status();
      attempt.purpose='ratings_only';
      attempt.verifyManualRatings=priorMarket?.verifyManualRatings;
      attempt.entryFailure=priorMarket?.entryFailure;
      return;
    }
    if(message.mode==='manual'&&!ratingsFence&&book.reason==='declared_pool_required')return;
    if(book.state!=='ready')throw Error(book.reason||'own_ledger_unavailable');
    const state=await chrome.storage.local.get('orderSizing');
    if(!current())return workflow.status();
    if(book.activeRun)await ownExecution.stopRun({runId:book.activeRun.runId});
    if(!current())return workflow.status();
    attempt.provisionalRunId='run-'+crypto.randomUUID();
    await ownExecution.beginRun({runId:attempt.provisionalRunId,mode:message.mode,maxSpendCents:message.limits.maxSpendCents,
      maxContractsPerCycle:message.limits.maxContractsPerCycle,maxPriceCents:message.limits.maxPriceCents,quantitySettingsFingerprint:OrderSizing.fingerprint(state.orderSizing)},priorMarket?.proof);
    if(!current())return workflow.status();
    attempt.manualPublicFeedResume=priorMarket?.manualPublicFeedResume??null;
    entryEvidenceRun={runId:attempt.provisionalRunId,mode:message.mode,priorHold:!!priorMarket};
  }catch(error){const reason=['own_submission_unresolved','legacy_own_submission_unresolved'].includes(error.message)?'execution_uncertain'
    :ownStartReasons.has(error.message)?error.message:'own_ledger_unavailable';
    return {status:'app_entry_blocked',reason};}
}
// A completion observation preserves the full liability. Dismissing its panel
// never supplies an order ID, changes a fill, or grants another submission.
async function finishOwnedCompletion(record,result,outcome,book){
  const {ownPermit:permit,ownReview:review}=record,native=result.order?.nativeOutcome;
  const observed=outcome.kind==='completion',receipt=observed?outcome.completion:outcome.receipt;
  if(!observed&&(outcome.kind!=='receipt'||receipt.status!=='FILLED'))return;
  if(record.event!=='COMMIT'||!record.dispatched||!record.completionCurrent?.()||record.commandId!==lastTicketMutation
    ||book?.ledgerId!==permit.ledgerId||!(book.revision>permit.revision)
    ||result.order?.review?.id!==permit.reviewId||result.order.review.fingerprint!==review.fingerprint
    ||!['tabId','documentId','collectorCommandId','roundKey','sourceUrl','contractFingerprint'].every(key=>
      result.snapshot?.binding?.[key]===permit.binding[key]))return;
  const rows=observed?book.observedCompletions:book.readTargets;
  const matching=rows?.filter(row=>row.attemptId===permit.attemptId);
  const saved=matching?.length===1?matching[0]:null;
  if(!saved||!['roundKey','contractFingerprint','sourceUrl'].every(key=>saved[key]===permit.binding[key])
    ||!['side','quantity','limitCents'].every(key=>saved[key]===review[key]))return;
  if(observed){
    if(saved.observedAt!==receipt.observedAt||saved.priceCents!==receipt.priceCents
      ||book.readTargets?.some(row=>row.attemptId===permit.attemptId))return;
  }else if(saved.reviewId!==permit.reviewId||saved.reviewFingerprint!==review.fingerprint||saved.state!=='FILLED'
    ||saved.brokerOrderId!==receipt.brokerOrderId||saved.lastReceipt?.status!=='FILLED'
    ||!['brokerOrderId','sourceUpdatedAt','observedAt','filledQuantity','remainingQuantity','feeCents','feeUnit']
      .every(key=>saved.lastReceipt[key]===receipt[key]))return;
  if(native.donePending!==true)return observed?'completion_recorded':undefined;
  const proof={attemptId:permit.attemptId,submitRequestId:permit.submitRequestId,reviewId:permit.reviewId,
    generation:permit.binding.generation,observedAt:receipt.observedAt,...(observed?{}:
      {brokerOrderId:saved.brokerOrderId,sourceUpdatedAt:saved.lastReceipt.sourceUpdatedAt})};
  const expiresAt=Math.min(record.continuation?record.observeUntil:permit.expiresAt,Date.now()+450);
  try{
    const reply=await messageDeadline(chrome.tabs.sendMessage(record.tabId,{type:'dismissOwnedCompletion',
      tabId:record.tabId,expiresAt,proof}),500);
    if(reply?.dismissed===true)return observed?'completion_dismissed':undefined;
  }catch{}
  return observed?'completion_recorded':undefined;
}
let manualObservation=null;
function sameObservationBinding(binding,permit){
  return ['tabId','documentId','collectorCommandId','roundKey','sourceUrl','contractFingerprint']
    .every(key=>binding?.[key]===permit.binding[key]);
}
function waitingForReceipt(record){
  return {kind:'AWAITING_RECEIPT',reason:'awaiting_receipt',scope:'app-owned-entry',
    review:record.ownReview,observeUntil:record.observeUntil};
}
function syncOwnedBuyAnalysis(executionBook,observation){
  const run=entryEvidenceRun,active=executionBook?.activeRun,round=executionBook?.currentRound;
  if(!run||active?.runId!==run.runId||active.mode!==run.mode||active.closedAt!==null||!observation)return;
  const contractFingerprint=PublicRecords.contractFingerprint(observation);
  if(!contractFingerprint||round?.roundKey!==observation.roundKey||round.contractFingerprint!==contractFingerprint)return;
  const receipts=round.ownOrders?.items?.filter(item=>item.action==='BUY'&&item.id);
  if(receipts?.length)void workflow?.syncEntryAnalysis?.(
    {roundKey:observation.roundKey,contractFingerprint,roundEnd:observation.window.end},run.mode,receipts);
}
async function observeManualCompletion(record,target){
  const {ownPermit:permit,ownReview:review,observeUntil}=record;
  const identity={attemptId:permit.attemptId,submitRequestId:permit.submitRequestId,
    reviewId:review.id,generation:record.commandId};
  const current=()=>manualObservation===record&&record.observationCurrent();
  try{
    if(!current())return;
    const late=await messageDeadline(chrome.tabs.sendMessage(record.tabId,{type:'observeOwnedCompletion',
      tabId:record.tabId,...identity,observeUntil}),observeUntil-Date.now());
    if(!current()||!sameObservationBinding(late?.binding,permit)
      ||!Object.keys(identity).every(key=>late[key]===identity[key]))return;
    const {receipt,completion}=late;
    if(!!receipt===!!completion||target&&receipt?.brokerOrderId!==target.brokerOrderId
      ||receipt&&(receipt.status!=='FILLED'||receipt.filledQuantity!==review.quantity||receipt.remainingQuantity!==0
        ||!['side','quantity','limitCents'].every(key=>receipt[key]===review[key])))return;
    const at=Date.now(),facts=receipt||completion;
    if(!Number.isSafeInteger(facts.observedAt)||facts.observedAt<record.ownStartedAt||facts.observedAt>at||at-facts.observedAt>=5000)return;
    const latest=await chrome.storage.local.get(['enabled','eventTabId','collectorCommandId','observation','jevRunning','safetyState']);
    if(!current()||latest.enabled!==true||latest.jevRunning!==true||latest.safetyState!=='healthy'
      ||latest.eventTabId!==record.tabId||latest.collectorCommandId!==record.collectorCommandId
      ||PublicRecords.contractFingerprint(latest.observation)!==permit.binding.contractFingerprint)return;
    const nativeOutcome={clicked:true,receipt,completion,donePending:late.donePending===true};
    const observed=await ownPrivateResponse({snapshot:{binding:late.binding},order:{review,nativeOutcome}},
      {...record,continuation:true,knownTarget:target,completionCurrent:current,receiptDiagnosticCurrent:current});
    if(current()&&observed.order?.kind==='FILLED'){
      syncOwnedBuyAnalysis(observed.executionBook,latest.observation);
      await workflow?.observePrivate(null,undefined,observed.order);
    }
  }catch{
    // Lost delivery never authorizes a second observation or another submission.
  }finally{
    if(manualObservation===record){
      manualObservation=null;
      if(!target&&Date.now()>=observeUntil)ownExecution.expireManualWatch(permit);
    }
    const prior=privateRounds.get(permit.binding.roundKey);
    if(prior?.order?.kind==='AWAITING_RECEIPT'&&prior.order.review?.id===permit.reviewId)
      prior.order={kind:'UNKNOWN',reason:'own_submission_unresolved',scope:'app-owned-entry'};
  }
}
async function ownPrivateResponse(value,record){
  const {preClickRefusal,...payload}=value||{};
  let result=payload,book,verifiedRefusal=false,completionDiagnostic;
  if(record.ownReadTargets){
    const b=result.snapshot?.binding,rows=Array.isArray(result.ownedReads)?result.ownedReads:[];
    const matched=b?.tabId===record.tabId&&b.collectorCommandId===record.collectorCommandId
      &&b.roundKey===record.originalObservation?.roundKey&&b.sourceUrl===record.originalObservation?.sourceUrl
      &&b.contractFingerprint===PublicRecords.contractFingerprint(record.originalObservation)&&typeof b.documentId==='string';
    for(const target of record.ownReadTargets){
      const found=rows.filter(row=>row.attemptId===target.attemptId);
      if(!matched||!found.length||found.length===1&&found[0].kind==='unobserved')continue;
      const r=found.length===1&&found[0].kind==='receipt'?found[0].receipt:null;
      let outcome={kind:'unknown'};
      if(r?.brokerOrderId===target.brokerOrderId&&r.side===target.side&&r.quantity===target.quantity&&r.limitCents===target.limitCents){
        const binding={documentId:b.documentId,collectorCommandId:b.collectorCommandId,generation:record.commandId};
        outcome={kind:'read',currentBinding:binding,receipt:{attemptId:target.attemptId,brokerOrderId:r.brokerOrderId,accountScope:target.accountScope,
          contractFingerprint:target.contractFingerprint,reviewFingerprint:target.reviewFingerprint,receiptSequence:target.lastReceipt.receiptSequence+1,
          status:r.status,filledQuantity:r.filledQuantity,remainingQuantity:r.remainingQuantity,ownership:'native-submit-correlated',
          observedAt:r.observedAt,receivedAt:r.receivedAt,sourceUpdatedAt:r.sourceUpdatedAt,feeCents:r.feeCents,feeUnit:r.feeUnit},
          proof:{adapterId:target.adapterId,requestId:record.ownReadRequest,kind:'own_order_read',binding,requestStartedAt:record.ownStartedAt,observedAt:r.observedAt,receivedAt:r.receivedAt}};
      }
      await ownExecution.recordNativeOutcome(target.attemptId,outcome).catch(()=>{});
    }
    const {ownedReads,...safe}=result;result=safe;
  }
  if(record.ownPermit){
    const native=result.order?.nativeOutcome,review=record.ownReview,permit=record.ownPermit;
    const currentBinding={documentId:permit.binding.documentId,collectorCommandId:permit.binding.collectorCommandId,generation:permit.binding.generation};
    const receivedAt=Date.now(),binding=result.snapshot?.binding;
    verifiedRefusal=!!preClickRefusal&&native===undefined&&result.order?.kind==='PAUSED'
      &&(result.order.reason==='review_changed'||result.order.reason==='current_entry_already_attempted'&&OrderSizing.currentEntrySeen(result.snapshot))
      &&record.event==='COMMIT'&&record.dispatched===true&&!record.terminal
      &&preClickRefusal.attemptId===permit.attemptId&&preClickRefusal.submitRequestId===permit.submitRequestId
      &&preClickRefusal.reviewId===permit.reviewId&&preClickRefusal.generation===currentBinding.generation
      &&['tabId','documentId','collectorCommandId','roundKey','sourceUrl','contractFingerprint'].every(key=>binding?.[key]===permit.binding[key])
      &&Number.isSafeInteger(preClickRefusal.observedAt)&&preClickRefusal.observedAt>=record.ownStartedAt
      &&receivedAt>=preClickRefusal.observedAt&&receivedAt<permit.expiresAt;
    let outcome={kind:'unknown'};
    if(native?.clicked===false&&Number.isFinite(native.observedAt)&&Number.isFinite(native.receivedAt))outcome={kind:'no-click',permit,
      proof:{kind:'affirmed-no-click',clicked:false,dispatched:record.dispatched===true,accountScope:record.ownPool,
        contractFingerprint:review.binding.contractFingerprint,reviewFingerprint:review.fingerprint,observedAt:native.observedAt,receivedAt:native.receivedAt}};
    if(verifiedRefusal)outcome={kind:'no-click',permit,
      proof:{kind:'affirmed-no-click',clicked:false,dispatched:true,accountScope:record.ownPool,
        contractFingerprint:review.binding.contractFingerprint,reviewFingerprint:review.fingerprint,observedAt:preClickRefusal.observedAt,receivedAt}};
    const r=native?.receipt;
    if(native?.clicked===true&&!r&&native.completion&&record.event==='COMMIT'&&record.dispatched===true&&!record.terminal
      &&result.order.review?.id===permit.reviewId&&result.order.review.fingerprint===review.fingerprint
      &&['tabId','documentId','collectorCommandId','roundKey','sourceUrl','contractFingerprint'].every(key=>binding?.[key]===permit.binding[key])){
      outcome={kind:'completion',permit,currentBinding,completion:native.completion,requestStartedAt:record.ownStartedAt,receivedAt};
    }
    if(native?.clicked===true&&r&&r.side===review.side&&r.quantity===review.quantity&&r.limitCents===review.limitCents)outcome={kind:'receipt',permit,currentBinding,
      receipt:{attemptId:permit.attemptId,brokerOrderId:r.brokerOrderId,accountScope:record.ownPool,contractFingerprint:review.binding.contractFingerprint,
        reviewFingerprint:review.fingerprint,receiptSequence:1,status:r.status,filledQuantity:r.filledQuantity,remainingQuantity:r.remainingQuantity,
        ownership:'native-submit-correlated',observedAt:r.observedAt,receivedAt:r.receivedAt,sourceUpdatedAt:r.sourceUpdatedAt,feeCents:r.feeCents,feeUnit:r.feeUnit},
      proof:{adapterId:'native-ticket-v1',requestId:permit.submitRequestId,kind:'submit_ack',binding:currentBinding,requestStartedAt:record.ownStartedAt,
        observedAt:r.observedAt,receivedAt:r.receivedAt}};
    if(record.continuation){
      if(!record.completionCurrent())return {};
      outcome.continuation=true;
      if(record.knownTarget&&outcome.kind==='receipt'){
        outcome.receipt.receiptSequence=record.knownTarget.lastReceipt.receiptSequence+1;
        outcome.proof={...outcome.proof,kind:'own_order_read',requestId:'read-'+crypto.randomUUID()};
      }
    }
    const watching=!record.continuation&&native?.clicked===true&&native.observationPending===true
      &&record.observationCurrent?.()&&record.dispatched&&result.order.review?.id===permit.reviewId
      &&result.order.review.fingerprint===review.fingerprint&&sameObservationBinding(binding,permit)
      &&!native.completion&&(!r||['PENDING','PARTIALLY_FILLED'].includes(r.status));
    if(watching&&!r)outcome={kind:'unobserved'};
    if(!record.continuation&&record.event==='COMMIT'&&record.dispatched===true&&!record.terminal
      &&native?.clicked===true&&result.order?.review?.id===permit.reviewId&&result.order.review.fingerprint===review.fingerprint
      &&sameObservationBinding(binding,permit)&&Number.isSafeInteger(native.submittedAt)&&native.submittedAt>=record.ownStartedAt
      &&Number.isSafeInteger(native.observedAt)&&Number.isSafeInteger(native.receivedAt)
      &&native.submittedAt<=native.observedAt&&native.observedAt<=native.receivedAt&&native.receivedAt<=receivedAt){
      outcome={...outcome,permit,submission:{at:native.submittedAt,observedAt:native.observedAt,receivedAt:native.receivedAt}};
    }
    try{book=await ownExecution.recordNativeOutcome(permit.attemptId,record.knownTarget?{...outcome,kind:'read'}:outcome);}catch{book=ownUnavailable();}
    completionDiagnostic=await finishOwnedCompletion(record,result,outcome,book);
    if(watching&&record.observationCurrent()&&book.ledgerId===permit.ledgerId&&book.activeRun?.mode==='manual'){
      const target=book.readTargets?.find(t=>t.attemptId===permit.attemptId);
      if(r?target?.brokerOrderId===r.brokerOrderId&&target?.state===r.status:!target&&book.reason==='own_submission_unresolved'){
        manualObservation=record;
        void observeManualCompletion(record,target);
      }
    }
    if(result.order){const {nativeOutcome,...order}=result.order;result={...result,order};}
  }
  if(!book||entryEvidenceRun)book=await ownBook(record.originalObservation,record.event==='READ'?record:null).catch(ownUnavailable);
  if(['own_submission_unresolved','own_ledger_unavailable','legacy_own_submission_unresolved'].includes(book.reason))result={...result,order:{kind:'UNKNOWN',reason:book.reason,scope:'app-owned-entry'}};
  else if(matchesOlderAppReview(book,result.order))result={...result,order:{kind:'IDLE',reason:'previous_app_order_retained',scope:'app-owned-entry'}};
  else if(record.ownPermit||result.order?.review?.eligibilityScope==='app-owned-entry'||result.snapshot&&book.currentRound?.ownOrders?.items?.length){
    const items=book.currentRound?.ownOrders?.items||[],review=result.order?.review;
    const target=typeof review?.id==='string'?book.readTargets?.find(row=>row.reviewId===review.id
      &&row.reviewFingerprint===review.fingerprint&&row.roundKey===review.binding?.roundKey):null;
    const orderId=record.ownPermit?value?.order?.nativeOutcome?.receipt?.brokerOrderId:target?.brokerOrderId;
    // Review terms can match an earlier zero-fill order. Only its exact Review ID can inherit a receipt.
    const matched=record.ownPermit||review?items.filter(item=>item.id===orderId):items;
    if(matched.length===1&&['PENDING','PARTIALLY_FILLED','FILLED','CANCELED','REJECTED','EXPIRED','SETTLED'].includes(matched[0].status))
      result={...result,order:{kind:matched[0].status,reason:null,review:record.ownReview||result.order?.review,result:matched[0],scope:'app-owned-entry'}};
    else if(record.ownPermit&&book.state==='ready'&&(verifiedRefusal||value?.order?.nativeOutcome?.clicked===false))
      result={...result,order:{kind:'PAUSED',reason:verifiedRefusal?result.order.reason:'submission_not_started',
        review:record.ownReview,noClickConfirmed:true,scope:'app-owned-entry'}};
    else if(book.state==='ready'&&target&&target.roundKey!==book.currentRound?.roundKey
      &&['PENDING','PARTIALLY_FILLED','FILLED','CANCELED','REJECTED','EXPIRED','SETTLED'].includes(target.state))
      result={...result,order:{kind:'IDLE',reason:'previous_app_order_retained',scope:'app-owned-entry'}};
  }
  if(completionDiagnostic&&record.receiptDiagnosticCurrent?.()&&result.order?.reason==='own_submission_unresolved')
    result={...result,order:{...result.order,receiptDiagnostic:completionDiagnostic}};
  const active=manualObservation;
  if(!record.continuation&&active&&active.observationCurrent()&&result.order?.reason==='own_submission_unresolved'
    &&book.ledgerId===active.ownPermit.ledgerId&&sameObservationBinding(result.snapshot?.binding,active.ownPermit))
    result={...result,order:waitingForReceipt(active)};
  return {...result,executionBook:book};
}
const terminalPrivateAudit=[];
let privateOverflow=null,privateCapacityBlocked=false,settlementAuthority=0,settlementFlight=null;
function revokeSettlementAuthority(){settlementAuthority++;settlementFlight?.controller.abort();}
let automaticSequence=0,automaticRead=null,automaticReadAt=0;
const entryInstance=globalThis.crypto?.randomUUID?.()||Date.now()+'-'+Math.random().toString(36).slice(2);
let entryEpoch=0,entryMutation=null,entryCached=null,entryQueue=Promise.resolve(),entryReady=false;
const entryBoot=Promise.resolve().then(()=>chrome.storage.local.get('researchEntryMutation')).then(value=>{
  const saved=value.researchEntryMutation;
  if(entryEpoch===0&&saved!==undefined)entryMutation={confirmed:false,restored:true};
  entryReady=true;publishEntry(entryMutation?.roundKey||saved?.roundKey);
}).catch(()=>{if(entryEpoch===0)entryMutation={confirmed:false,restored:true};entryReady=true;publishEntry(entryMutation?.roundKey);});
const entryAction=value=>['BUY','BUY_MORE'].includes(value?.action);
const entryStamp=roundKey=>({instance:entryInstance,epoch:entryEpoch,roundKey});
const entryBlocked=roundKey=>!entryReady||!!entryMutation&&(!entryMutation.roundKey||entryMutation.roundKey===roundKey)
  &&(!entryMutation.confirmed||entryMutation.hold!==false);
const entryCurrent=(stamp,roundKey)=>!!stamp&&stamp.instance===entryInstance&&stamp.epoch===entryEpoch
  &&stamp.roundKey===roundKey&&!entryBlocked(roundKey);
const entryPaused=()=>({order:{kind:'PAUSED',reason:'research_entry_changed'},status:{kind:'PAUSED',reason:'research_entry_changed'}});
function entryView(roundKey,entry=entryCached?.entry){return {authority:entryStamp(roundKey),blocked:entryBlocked(roundKey),
  confirmed:!entryMutation||entryMutation.confirmed===true,entry:entry?.roundKey===roundKey||entry?.roundKey===undefined?entry:null};}
function revokedEntry(stamp){return {...entryView(stamp.roundKey),authority:stamp,blocked:true,confirmed:false,entry:null};}
function publishEntry(roundKey){void chrome.storage.local.set({researchEntryAuthority:{...entryStamp(roundKey),blocked:entryBlocked(roundKey)}}).catch(()=>{});}
async function readResearchEntry(roundKey,stamp=entryStamp(roundKey)){
  await entryBoot;
  const response=await fetch('http://127.0.0.1:8765/entry',{cache:'no-store',credentials:'omit',redirect:'error',signal:AbortSignal.timeout(2000)});
  if(!response.ok)throw Error('entry_unavailable');const entry=await response.json();
  if(stamp.instance!==entryInstance||stamp.epoch!==entryEpoch)return revokedEntry(stamp);
  entryCached={entry,authority:stamp};return entryView(roundKey,entry);
}
function mutateResearchEntry(message){
  revokeOwnExecution();
  const change={roundKey:message.roundKey,state:message.state,hold:message.hold,epoch:++entryEpoch,confirmed:false};
  const authority=entryStamp(change.roundKey);
  entryMutation=change;entryCached=null;publishEntry(change.roundKey);
  let persistenceFailed=false;
  const persisted=Promise.resolve().then(()=>chrome.storage.local.set({researchEntryMutation:{pending:true,blocked:true}}))
    .catch(()=>{persistenceFailed=true;});
  const task=entryQueue.catch(()=>{}).then(async()=>{
    await entryBoot;await persisted;if(entryMutation!==change)return revokedEntry(authority);
    try{
      if(persistenceFailed)throw Error('entry_persistence_unconfirmed');
      const current=await chrome.storage.local.get('observation');
      if(entryMutation!==change)return revokedEntry(authority);
      if(current.observation?.roundKey!==change.roundKey)throw Error('entry_round_changed');
      const response=await fetch('http://127.0.0.1:8765/entry',{method:'POST',credentials:'omit',redirect:'error',
        headers:{'Content-Type':'application/json','X-Market-Observer':'1'},body:JSON.stringify({roundKey:change.roundKey,state:change.state,hold:change.hold}),signal:AbortSignal.timeout(3000)});
      if(!response.ok)throw Error('entry_unconfirmed');
      const view=await readResearchEntry(change.roundKey,authority),entry=view.entry,at=Date.parse(entry?.asOf);
      if(entryMutation!==change)return revokedEntry(authority);
      if(entry?.origin!=='user'||entry.roundKey!==change.roundKey||entry.state!==change.state||entry.hold!==change.hold
        ||typeof entry.researchRunning!=='boolean'||!Number.isFinite(at)||Date.now()<at||Date.now()-at>=5000)throw Error('entry_unconfirmed');
      change.confirmed=true;entryCached={entry,authority:entryStamp(change.roundKey)};
    }catch{if(entryMutation===change)change.confirmed=false;}
    publishEntry(entryMutation?.roundKey||change.roundKey);return entryMutation===change?entryView(change.roundKey):revokedEntry(authority);
  });entryQueue=task;return task;
}
const entryExpiry=(value)=>{const at=typeof value==='number'?value:Date.parse(value);return Number.isFinite(at)?at:Infinity;};
const automaticRequest=(event,proposal,extra={},onPauseFailure,onPauseDispatch,registerCommitAbort)=>manualPriorOrderScope()&&financialCommand(event)
  ?Promise.resolve(ratingsLocked()):requestPrivate({type:'privateTicket',event,proposal,...extra,
  commandId:automaticSequence=Math.max(automaticSequence+1,Date.now()),expiresAt:event==='COMMIT'&&proposal?.action==='BUY'?Math.min(Date.now()+2000,entryExpiry(proposal.validUntil),entryExpiry(proposal.expiresAt),entryExpiry(proposal.sessionDeadline)):Date.now()+(event==='PREPARE'?8000:2000)},false,onPauseFailure,onPauseDispatch,registerCommitAbort);
async function automaticUnavailable(reason,observation=null){
  const executionBook=ownExecution?await ownBook(observation).catch(ownUnavailable):null;
  automaticRead={ready:false,reason,...(executionBook?{privateReply:{executionBook}}:{})};automaticReadAt=Date.now();return automaticRead;
}
// An empty split form can never authorize entry. Keep just enough public and
// ledger identity to distinguish a temporary redraw from a different session.
function autoFormEvidence(state,provider,reply,snapshot,reason,at,entryAnalysisPaused){
  const source=reply?.snapshot,book=reply?.executionBook,round=book?.currentRound;
  const consumed=['own_cycle_entry_consumed','own_order_pending'].includes(round?.initialBuyBlockedReason);
  // Live Sync stays enabled but inert after the worker pauses or reviews an order.
  const sync=reply?.status,passive=sync?.kind==='PAUSED'&&Number.isSafeInteger(sync.generation)&&sync.generation>0
    &&['user_pause','manual_order_review'].includes(sync.reason);
  if(![null,'private_state_unverified'].includes(reason)||!source||book?.state!=='ready'
    ||book.activeRun?.mode!=='auto'||!entryEvidenceRun||book.activeRun.runId!==entryEvidenceRun.runId
    ||book.activeRun.closedAt!==null||provider.safety?.state!=='healthy'||provider.safety.incidentId
    ||provider.safety.observerGeneration!==connectionGeneration
    ||provider.estimateValidity?.forecastCurrent!==true&&!(entryAnalysisPaused&&consumed)
    ||(!passive&&sync?.kind!=='OFF')||sync?.reason==='manual_edit'||reply.order?.reason==='manual_edit'
    ||!(at-Date.parse(source.observedAt)>=0&&at-Date.parse(source.observedAt)<5000)
    ||Market.settlementFamily(snapshot)!=='closing_brti_at_least_target')return null;
  const proof=entryMarketProof(state);
  if(!proof||round?.roundKey!==proof.binding.roundKey||round.contractFingerprint!==proof.binding.contractFingerprint
    ||source.contractFingerprint!=null&&source.contractFingerprint!==round.contractFingerprint)return null;
  const scope=JSON.stringify([book.ledgerId,book.activeRun.runId,state.eventTabId,state.collectorCommandId,collectorBindingVersion,
    tabNavigationVersions.get(state.eventTabId),connectionEpoch,connectionGeneration,proof.identity.instrumentId,round.contractFingerprint]);
  const b=source.binding,t=source.ticket;
  const missing=reason==='private_state_unverified'&&b&&typeof b==='object'&&!Array.isArray(b)&&Object.keys(b).length===0
    &&source.position?.state==='unknown'&&source.orders?.state==='unknown'&&!source.entryObservedFor
    &&t?.verified===false&&t.reason==='current_market_not_verified'
    &&(t.identityReason==='split_form'||consumed&&t.identityReason==='split_action');
  return {scope,missing:!!missing,verified:reason===null&&manualTargetTicket(source,proof,state),consumed};
}
let autoRatingRevision=0;
function savedAutoEntryRating(preferences){
  const rating=preferences?.autoMinRating;
  return Number.isInteger(rating)&&rating>=1&&rating<=10?rating:null;
}
async function automaticContext(statusOnly=false){
  const readEpoch=entryEpoch;
  const started=Date.now(),keys=['enabled','eventTabId','observation','observationBinding','spot','collectorCommandId','collectorReadyCommandId','orderSizing','jevRunning','safetyState','workflowPreferences'];
  try{
    const state=await chrome.storage.local.get(keys);
    if(statusOnly&&(state.enabled!==true||state.jevRunning!==true||state.safetyState!=='healthy')){
      return automaticUnavailable('jev_or_safety_paused',state.observation);
    }
    if(statusOnly){
      const response=await fetch('http://127.0.0.1:8765/provider/status',{cache:'no-store',credentials:'omit',redirect:'error',signal:AbortSignal.timeout(2000)});
      if(!response.ok)throw Error('provider_unavailable');
      const provider=await response.json();
      if(provider.running!==true||provider.safety?.ready!==true)return automaticUnavailable('jev_or_safety_paused',state.observation);
    }
    const privateReply=await automaticRequest('READ');
    if(privateReply?.status?.kind==='PAUSED'&&privateReply.status.reason==='native_pause_pending'&&!privateReply.snapshot){
      return automaticUnavailable('native_pause_pending',state.observation);
    }
    const ratingRevision=autoRatingRevision;
    const latest=await chrome.storage.local.get(keys);
    if(ratingRevision===autoRatingRevision)autoSession?.setEntryRating(savedAutoEntryRating(latest.workflowPreferences));
    const statusResponse=await fetch('http://127.0.0.1:8765/provider/status',
      {cache:'no-store',credentials:'omit',redirect:'error',signal:AbortSignal.timeout(2000)});
    if(!statusResponse.ok)throw Error('provider_unavailable');
    const provider=await statusResponse.json();
    const entryState=await readResearchEntry(latest.observation?.roundKey,{instance:entryInstance,epoch:readEpoch,roundKey:latest.observation?.roundKey});
    const entry=entryState.blocked?null:entryState.entry;
    if(statusOnly&&(provider.running!==true||provider.safety?.ready!==true)){
      return automaticUnavailable('jev_or_safety_paused',latest.observation);
    }
    const at=Date.now(),o=latest.observation;
    const entryAnalysisPaused=workflow?.entryAnalysisPaused?.(o)===true;
    const snapshot=PublicRecords.snapshot(o,latest.spot,!latest.enabled,'unknown',at);
    const quotes=PublicRecords.quoteStatuses(o,at,5000),binding=latest.observationBinding,session=provider.analysisSession;
    const privateContext=privateReply?.snapshot,held=privateContext?.position;
    const appContext=globalThis.Proposals?.appContext?.(privateReply,at);
    const nativeBinding=privateContext?.binding;
    const matchingTicket=Number.isSafeInteger(latest.collectorCommandId)&&Number.isSafeInteger(latest.eventTabId)
      &&typeof o?.roundKey==='string'&&o.roundKey.trim()&&typeof o?.sourceUrl==='string'&&o.sourceUrl.trim()
      &&o.terms&&Date.parse(o.window?.start)<=at&&at<Date.parse(o.window?.end)
      &&Date.parse(o.window.end)-Date.parse(o.window.start)===900000
      &&nativeBinding?.tabId===latest.eventTabId&&nativeBinding?.collectorCommandId===latest.collectorCommandId
      &&nativeBinding?.roundKey===o.roundKey&&nativeBinding?.sourceUrl===o.sourceUrl
      &&typeof nativeBinding?.contractFingerprint==='string'&&nativeBinding.contractFingerprint.trim()
      &&nativeBinding.contractFingerprint===PublicRecords.contractFingerprint(o);
    const freshnessWait=latest.collectorReadyCommandId!==latest.collectorCommandId&&matchingTicket;
    const entrySourcesReady=['YES','NO'].some(side=>quotes[side]?.askStatus==='fresh');
    const heldBid=quotes[held?.side],closeSourceReady=held?.state==='held'&&privateContext?.orders?.state==='known'
      &&heldBid?.bidStatus==='fresh'&&Number.isFinite(heldBid.bid)&&Math.floor(heldBid.bid)>=1;
    const recoverySource=workflow?.autoRecoverySource?.(provider);
    let reason=null;
    if(at<started||at-started>=3000)reason='context_read_stale';
    else if(recoverySource==='unverified'||latest.enabled!==true||latest.collectorCommandId!==state.collectorCommandId||latest.eventTabId!==state.eventTabId
      ||latest.observation?.roundKey!==state.observation?.roundKey)reason='observation_session_changed';
    else if(binding?.collectorCommandId!==latest.collectorCommandId||binding?.eventTabId!==latest.eventTabId
      ||binding?.roundKey!==o?.roundKey||binding?.sourceUrl!==o?.sourceUrl||latest.collectorReadyCommandId!==latest.collectorCommandId&&!freshnessWait)reason='current_market_unverified';
    else if(provider.running!==true||provider.safety?.ready!==true||latest.jevRunning!==true||latest.safetyState!=='healthy')reason='jev_or_safety_paused';
    else if(session?.phase!=='active'||!session.anchorStart)reason='analysis_session_inactive';
    else if(freshnessWait||!snapshot.liveUsable||!entrySourcesReady&&!closeSourceReady)reason='fresh_observed_quotes_required';
    const collectorLag=reason==='jev_or_safety_paused'&&provider.running===true&&provider.safety?.ready===true
      &&provider.safety.state==='healthy'&&!provider.safety.incidentId&&typeof latest.jevRunning==='boolean'
      &&['healthy','syncing','paused'].includes(latest.safetyState)&&matchingTicket&&!freshnessWait
      &&recoverySource==='current';
    const cost=provider.runningCostEstimate,runningCostEstimate=cost?{status:cost.status,value:cost.value,roundStart:cost.roundStart,asOf:cost.asOf}:null;
    const settlementFeeCents=provider.settings?.decisionCosts?.settlementFeeCents??null;
    const proposals=Proposals.build({forecast:provider.lastForecast,observation:o,spot:latest.spot,running:latest.enabled,
      jevRunning:provider.running,entry:entry?.roundKey===o?.roundKey?entry:null,privateContext,executionBook:privateReply?.executionBook,tabId:latest.eventTabId,collectorCommandId:latest.collectorCommandId,
      preparedReview:privateReply?.order?.kind==='REVIEW_READY'?privateReply.order.review:null,
      orderSizing:latest.orderSizing,threshold:1,sessionDeadline:session?.deadline,runningCostEstimate,settlementFeeCents},at);
    const waitingForNextCycle=!reason&&workflow?.waitingForNextCycle(provider,o,privateContext)===true;
    const settlementContextReady=!reason&&privateContext?.position?.state==='none'&&knownOrdersClear(privateContext?.orders)
      &&!unresolvedOrder(privateReply?.order)&&privateContext?.binding?.roundKey===o?.roundKey
      &&Number.isFinite(Date.parse(privateContext?.observedAt))&&at>=Date.parse(privateContext.observedAt)&&at-Date.parse(privateContext.observedAt)<5000;
    const priors=privateContext?.previousRounds||[];
    const settlementPending=settlementContextReady&&priors.length>0&&priors.every(item=>item.status==='settlement_pending'&&item.identityVerified===true);
    const settlementWait=settlementPending&&!settlingPositionsAreHistorical(priors,appContext,latest);
    if(settlementWait)reason='settlement_pending';
    if(!reason&&!proposals.current&&!waitingForNextCycle&&!entryAnalysisPaused)reason='forecast_unavailable_or_changed';
    if(!reason&&(proposals.orders.state!=='known'||!['none','held'].includes(proposals.position.state)))reason='private_state_unverified';
    if(!reason&&!appContext&&privateContext?.previousRounds?.length)reason='previous_round_unresolved';
    const priorTicket=nativeBinding&&nativeBinding.roundKey!==o?.roundKey;
    const successorProof=priorTicket&&provider.running===true&&provider.safety?.ready===true&&latest.safetyState==='healthy'
      &&entryMarketProof(latest);
    const lossRun=privateReply?.executionBook?.activeRun;
    const lossBudget=lossRun?.mode==='auto'?await ownExecution?.readAutoLoss(lossRun.runId):null;
    if(Date.now()<started||Date.now()-started>=3000)reason='context_read_stale';
    const value={ready:!reason,reason,collectorLag,lossBudget,autoForm:autoFormEvidence(latest,provider,privateReply,snapshot,reason,at,entryAnalysisPaused),
      verifiedSuccessorTicketWait:!!successorProof&&successorProof.binding.roundKey===o.roundKey,
      boundaryGrace:provider.running===true&&provider.safety?.state==='syncing'
        &&provider.safety.boundaryGrace===true&&!provider.safety.incidentId,recoveryDeadline:provider.safety?.recoveryDeadline,
      acquisitionGrace:provider.running===true&&provider.safety?.state==='syncing'&&provider.safety.acquisitionGrace===true&&!provider.safety.incidentId,
      dataRecoveryPending:provider.analysisResumePending===true&&provider.safety?.dataRecoveryEligible===true,
      forecastRefreshPending:provider.forecastRefreshPending===true&&provider.safety?.ready===true,
      sessionId:session?.anchorStart,roundKey:o?.roundKey,roundEnd:o?.window?.end,instrumentId:o?.exchangeContractId??null,
      sessionDeadline:session?.deadline,elapsedRounds:session?.elapsedWindows||0,roundLimit:session?.limit,runningCostEstimate,settlementFeeCents,
      sizingFingerprint:OrderSizing.fingerprint(latest.orderSizing),proposals:waitingForNextCycle||collectorLag||entryAnalysisPaused?[]:Object.values(proposals.sides).flat().map(p=>entryAction(p)
        ?{...p,entryAuthority:entryState.authority,...(entryState.blocked?{eligible:false,syncEligible:false,reasons:[...(p.reasons||[]),'research_entry_changed']}:{} )}:p),privateReply,waitingForNextCycle,
      workflowCycle:workflow?.cycleStatus(o?.roundKey),settlementContextReady,settlementWait};
    if(settlementPending)queueSettlementProof(value,latest);
    automaticRead=value;automaticReadAt=at;return value;
  }catch{return automaticUnavailable('automatic_context_unavailable');}
}
const autoSession=globalThis.AutoSession?.create({read:automaticContext,now:Date.now,executionPolicy:'buy_hold',requireLossEvidence:true,
  receiptStage:(id,fingerprint,key)=>ownExecution?.receiptStage?.(id,fingerprint,key),
  request:(event,proposal,extra,registerCommitAbort)=>automaticRequest(event,proposal,extra,undefined,undefined,registerCommitAbort),
  onComplete:async()=>{
    if(autoSession?.status().reason==='loss_limit_reached'){
      const run=workflow?.status();
      if(run?.state==='running'&&run.mode==='auto'&&!run.stopPending)await workflow.stop('completed','loss_limit_reached');
      return;
    }
    if(autoSession?.status().reason==='spending_limit_reached'&&workflow?.status().state!=='stopped'){
      if(workflow.status().state!=='completed')await workflow.stop('completed','spending_limit_reached');
      return;
    }
    await fetch('http://127.0.0.1:8765/provider/control',{method:'POST',headers:{'Content-Type':'application/json','X-Market-Observer':'1'},
      credentials:'omit',redirect:'error',signal:AbortSignal.timeout(2000),body:JSON.stringify({action:'stop',commandId:Date.now()+1})});
  },
  reportIssue:async value=>{
    const roundKey=typeof value==='string'?value:value?.roundKey;
    if(!roundKey)return;
    await fetch('http://127.0.0.1:8765/safety/issue',{method:'POST',headers:{'Content-Type':'application/json','X-Market-Observer':'1'},
      credentials:'omit',redirect:'error',signal:AbortSignal.timeout(2000),
      body:JSON.stringify({reason:'execution_uncertain',active:true,roundKey})}).catch(()=>{});
  }});
function automaticStatus(){
  const status=autoSession?.status(automaticRead)||{state:'disarmed',reason:'automatic_module_unavailable',limits:null,progress:{}};
  return {...status,canArm:!pendingWorkflowStart?.autoWindow&&!workflow?.firstForecastPending?.()&&!manualPriorOrderScope()&&(!ratingsFence||ordinaryRunAdmitted)
    &&status.canArm===true&&automaticRead?.ready===true&&Date.now()>=automaticReadAt&&Date.now()-automaticReadAt<3000};
}
let workflowCommandId=0;
function workflowError(error){
  const code=['http_error','malformed_reply','timeout'].includes(error?.workflowCode)?error.workflowCode
    :['AbortError','TimeoutError'].includes(error?.name)?'timeout':error?.name==='SyntaxError'?'malformed_reply':'unavailable';
  return Object.assign(Error('workflow_unavailable'),{workflowCode:code,...(error?.httpStatus===409?{httpStatus:409}:{})});
}
async function workflowPost(path,value,reportRefusal){
  try{const response=await fetch('http://127.0.0.1:8765'+path,{method:'POST',headers:{'Content-Type':'application/json','X-Market-Observer':'1'},
    credentials:'omit',redirect:'error',signal:AbortSignal.timeout(2500),body:JSON.stringify(value)});
    if(!response.ok){
      if(response.status===409&&reportRefusal){
        const reason=PublicRecords.sanitizePromotionRefusal((await response.json().catch(()=>null))?.entryRefusal);
        if(reason)reportRefusal(reason);
      }
      throw Object.assign(Error('workflow_unavailable'),{workflowCode:'http_error',httpStatus:response.status});
    }
    return await response.json();
  }catch(error){throw workflowError(error);}
}
async function workflowProvider(){
  try{const response=await fetch('http://127.0.0.1:8765/provider/status',{cache:'no-store',credentials:'omit',redirect:'error',signal:AbortSignal.timeout(2000)});
    if(!response.ok)throw Object.assign(Error('provider_unavailable'),{workflowCode:'http_error'});return await response.json();
  }catch(error){throw workflowError(error);}
}
const automaticQuiet=hold=>hold?autoSession?.ownedRolloverHold?.()===hold:automaticStatus().state==='disarmed';
// A stop needs a bound receiver. The displayed contract can already have expired.
function manualStopPage(state,hold){
  const o=state.observation,b=state.observationBinding;
  if(state.enabled!==true||state.eventTabId!==hold.tabId||state.collectorCommandId!==hold.collectorCommandId
    ||state.collectorReadyCommandId!=null&&state.collectorReadyCommandId!==hold.collectorCommandId||b?.eventTabId!==hold.tabId
    ||b.collectorCommandId!==hold.collectorCommandId||!o||b.roundKey!==o.roundKey||b.sourceUrl!==o.sourceUrl
    ||!connectionGeneration||o.acquisition?.generation!==connectionGeneration||observerSocket?.readyState!==1)return null;
  const contractFingerprint=PublicRecords.contractFingerprint(o);
  if(o.roundKey===hold.roundKey)return o.sourceUrl===hold.sourceUrl&&contractFingerprint===hold.contractFingerprint?contractFingerprint:null;
  // On a changed page check identity at capture only. This is never a trading proof.
  const captured=Date.parse(o.observedAt);
  const finalPage=o.window?.end===hold.confirmationStart&&Date.parse(o.window.start)>=Date.parse(hold.windowEnd);
  return (finalPage||o.window?.start===hold.confirmationStart)&&captured<=Date.now()
    &&PublicSettlementProof.captureIdentity(o,{roundKey:o.roundKey,sourceUrl:o.sourceUrl,contractFingerprint},captured)?contractFingerprint:null;
}
function matchesManualStop(book,order,hold){
  const row=book.priorOwnedRounds?.find(item=>item.attemptId===hold.attemptId);
  // A receipt timeout keeps the original dispatch reserved. An acknowledged
  // pause proves this receiver stopped, without resolving that dispatch.
  if(book.ledgerId!==hold.ledgerId||book.activeRun&&book.activeRun.runId!==hold.runId
    ||row?.roundKey!==hold.roundKey||!['DISPATCHED','UNKNOWN','PENDING','PARTIALLY_FILLED','FILLED','SETTLED','CANCELED','REJECTED','EXPIRED'].includes(row.state)
    ||order?.reason!=='user_pause')return false;
  if(order.kind==='PAUSED')return !order.review&&order.paused!==false;
  const review=order.review;
  return ['UNKNOWN','PENDING','PARTIALLY_FILLED'].includes(order.kind)&&order.paused===true
    &&review?.eligibilityScope==='app-owned-entry'&&review.id===hold.reviewId&&review.fingerprint===hold.reviewFingerprint
    &&['tabId','documentId','collectorCommandId','roundKey','sourceUrl','contractFingerprint'].every(key=>review.binding?.[key]===hold[key]);
}
function matchesFinalEntryPause(book,order,hold){
  if(book.state!=='ready'||book.ledgerId!==hold.ledgerId||book.priorIdentityConflict
    ||book.activeRun&&book.activeRun.runId!==hold.runId
    ||!book.priorOwnedRounds?.some(row=>row.attemptId===hold.attemptId&&row.roundKey===hold.roundKey
      &&row.state==='UNKNOWN'&&row.reviewFingerprint===hold.reviewFingerprint))return false;
  if(order?.reason!=='user_pause')return false;
  if(order.kind==='PAUSED')return !order.review&&order.paused!==false;
  return order.paused===true&&order.review?.id===hold.reviewId&&order.review.fingerprint===hold.reviewFingerprint
    &&order.review.binding?.tabId===hold.tabId&&order.review.binding.collectorCommandId===hold.collectorCommandId
    &&order.review.binding.documentId===hold.documentId
    &&matchesOlderAppReview(book,order);
}
async function historicalPauseProof(order,route,valid,autoHold,finalHold){
  const quiet=()=>valid()&&automaticQuiet(autoHold)&&![...privateRequests].some(record=>financialCommand(record.event));
  if(!ownExecution||!route||!quiet())return false;
  let checkedAt=route.sentAt;
  const current=()=>{
    const at=Date.now();
    if(at<checkedAt||at>=route.expiresAt)return false;
    checkedAt=at;
    return quiet()&&route.bindingVersion===collectorBindingVersion&&route.navigationVersion===tabNavigationVersions.get(route.tabId);
  };
  if(!current())return false;
  const state=await chrome.storage.local.get(entryMarketKeys);
  if(finalHold?.confirmationStart){
    const page=manualStopPage(state,finalHold);
    if(!page||!current()||route.tabId!==finalHold.tabId||route.collectorCommandId!==finalHold.collectorCommandId)return false;
    const book=await ownExecution.readBook(null);
    if(!current()||!matchesManualStop(book,order,finalHold))return false;
    const after=await chrome.storage.local.get(entryMarketKeys);
    return current()&&manualStopPage(after,finalHold)===page;
  }
  const proof=entryMarketProof(state);
  if(!proof||!current()||route.tabId!==state.eventTabId||route.collectorCommandId!==state.collectorCommandId)return false;
  const book=await ownExecution.readBook(proof.binding,proof);
  if(!current())return false;
  if(finalHold?proof.observation.window.start!==(finalHold.confirmationStart??finalHold.windowEnd)||route.tabId!==finalHold.tabId
    ||route.collectorCommandId!==finalHold.collectorCommandId||!matchesFinalEntryPause(book,order,finalHold)
    :!matchesOlderAppReview(book,order))return false;
  const after=await chrome.storage.local.get(entryMarketKeys),latest=entryMarketProof(after);
  if(after.eventTabId!==state.eventTabId||after.collectorCommandId!==state.collectorCommandId)return false;
  return current()&&!!latest&&proof.binding.contractFingerprint===latest.binding.contractFingerprint
    &&proof.observation.acquisition.generation===latest.observation.acquisition.generation&&samePublicContract(proof.identity,latest.identity);
}
async function pauseWorkflowActions(purpose,valid=()=>false,observeContainment,hold){
  let pauseRoute,dispatch;
  const finalHold=purpose==='entry_final_stop'?hold:null,autoHold=finalHold?null:hold;
  const epoch=connectionEpoch;
  if(finalHold){
    const state=await chrome.storage.local.get(entryMarketKeys);
    const bound=finalHold.confirmationStart?manualStopPage(state,finalHold):entryMarketProof(state)?.observation.window.start===finalHold.windowEnd;
    if(!valid()||!bound
      ||state.eventTabId!==finalHold.tabId||state.collectorCommandId!==finalHold.collectorCommandId
      ||!automaticQuiet(null)||[...privateRequests].some(record=>financialCommand(record.event)))return 'awaiting_market';
  }
  const recordDispatch=purpose==='manual_historical_stop'||observeContainment||finalHold?route=>{dispatch=route;}:undefined;
  const value=await automaticRequest('PAUSE',undefined,{},route=>{pauseRoute=route;},recordDispatch),status=value?.status,order=value?.order;
  const research=purpose==='ratings_only',unknown=order?.kind==='UNKNOWN'&&order.paused===true&&order.reason==='user_pause';
  const nativePaused=['OFF','PAUSED'].includes(status?.kind)&&status.reason==='user_pause'
    &&Number.isSafeInteger(status.generation)&&status.generation>=0;
  const remaining=dispatch?dispatch.expiresAt-Date.now():0;
  const historicalPause=nativePaused&&(finalHold||unknown)&&(!finalHold&&!observeContainment&&entryEvidenceRun
    &&matchesOlderAppReview(await ownBook((await chrome.storage.local.get('observation')).observation),order)
    ||remaining>0&&(!finalHold||!pauseRoute)&&await messageDeadline(historicalPauseProof(order,dispatch,valid,autoHold,finalHold),remaining).catch(()=>false)
      &&Date.now()>=dispatch.sentAt&&Date.now()<dispatch.expiresAt);
  // This acknowledges pausing native preparations, never cancellation of broker orders.
  if(research&&(!ratingsHold()||!order||[...privateRequests].some(record=>financialCommand(record.event)))
    ||!nativePaused||finalHold&&!historicalPause
    ||order&&!(research&&unknown)&&!historicalPause&&!(order.reason==='user_pause'&&(order.kind==='PAUSED'
      ||['PENDING','PARTIALLY_FILLED'].includes(order.kind)&&order.paused===true))){
    const reasons=['owned_event_tab_unavailable','owned_event_tab_changed','observer_tab_changed','request_timeout','ticket_timeout_stop_unconfirmed'];
    const code=reasons.includes(status?.reason)?status.reason:!['OFF','PAUSED'].includes(status?.kind)||status.reason!=='user_pause'
      ||!Number.isSafeInteger(status.generation)||status.generation<0?'invalid_pause_ack':'order_pause_unconfirmed';
    throw Object.assign(Error('workflow_pause_unconfirmed'),{workflowCode:code,pauseRoute});
  }
  if(finalHold){
    const generation=connectionGeneration;
    return {current:provider=>valid()&&automaticQuiet(null)&&![...privateRequests].some(record=>financialCommand(record.event))
      &&epoch===connectionEpoch&&observerSocket?.readyState===1
      &&generation===connectionGeneration&&generation===provider.safety?.observerGeneration
      &&dispatch.commandId===lastTicketMutation&&dispatch.bindingVersion===collectorBindingVersion
      &&dispatch.navigationVersion===tabNavigationVersions.get(dispatch.tabId)};
  }
  observeContainment?.(!!dispatch&&Date.now()>=dispatch.sentAt&&Date.now()<dispatch.expiresAt
    &&(!!historicalPause||order.kind==='PAUSED'&&order.reason==='user_pause'));
  return true;
}
async function prepareManualContinuation(pause,successor,valid,mode='manual',autoHold,safety){
  const manual=mode==='manual',incidentStart=safety?.priorExecutionWindowStart;
  if(!manual&&(mode!=='auto'||!autoHold))return false;
  const originalConnection=connectionEpoch;
  const quiet=()=>valid()&&originalConnection===connectionEpoch&&!pendingWorkflowStart&&automaticQuiet(autoHold)
    &&![...privateRequests].some(record=>financialCommand(record.event));
  const matches=proof=>!!proof&&proof.observation.roundKey===successor.roundKey
    &&proof.observation.window.start===pause.windowEnd&&proof.observation.window.start===successor.start
    &&proof.observation.window.end===successor.end&&proof.identity.instrumentId===successor.exchangeContractId
    &&proof.observation.acquisition.generation===pause.observerGeneration;
  if(!ownExecution||!quiet())return false;
  await ratingsFenceBoot;
  const before=await chrome.storage.local.get(entryMarketKeys),market=entryMarketProof(before);
  if(!quiet())return false;
  if(!market)return 'awaiting_market';
  if(!matches(market))return false;
  const bindingVersion=collectorBindingVersion,nav=tabNavigationVersions.get(before.eventTabId);
  const current=()=>quiet()&&collectorBindingVersion===bindingVersion&&tabNavigationVersions.get(before.eventTabId)===nav;
  const readHeldRun=proof=>manual?ownExecution.heldManualRunForMarket(pause,proof):ownExecution.heldAutoRunForMarket(autoHold,proof);
  const heldRun=await readHeldRun(market);
  if(!heldRun||autoHold&&heldRun!==autoHold.runId||!current())return false;
  const target=Market.settlementFamily(PublicRecords.snapshot(market.observation,before.spot,false,'unknown',Date.now()))==='closing_brti_at_least_target';
  const readTicket=async()=>(await requestPrivate({type:'privateTicket',event:'READ'}))?.snapshot;
  const ticket=target?await readTicket():null;
  if(!current())return false;
  if(target&&!manualTargetTicket(ticket,market,before))return 'awaiting_market';
  const successorProof=async()=>{
    const proof=entryMarketProof(await chrome.storage.local.get(entryMarketKeys));
    return current()&&matches(proof)&&proof.binding.contractFingerprint===market.binding.contractFingerprint
      &&samePublicContract(market.identity,proof.identity)?proof:null;
  };
  if(manual){manualContinuationRun=heldRun;autoSession?.disarm('mode_changed');}
  else autoContinuationRun=heldRun;
  ratingsFence=true;ordinaryRunAdmitted=false;ratingsGeneration++;
  revokeSettlementAuthority();revokeOwnExecution();
  await chrome.storage.local.set({[ratingsFenceKey]:true});
  if(!current()||(await chrome.storage.local.get(ratingsFenceKey))[ratingsFenceKey]!==true||!current())return false;
  let contained=false;
  if(await pauseWorkflowActions('ratings_only',current,value=>{contained=value;},autoHold).catch(()=>false)!==true||!current())return false;
  // While admission is pending the worker already has a native pause on this successor.
  // A second panel reporting the original incident must not invalidate that proof.
  if(autoHold&&contained)confirmedAutoPause={hold:autoHold,current};
  const after=await successorProof();
  if(!after||await readHeldRun(after)!==heldRun||!current())return false;
  if(!contained)return manual;

  const epoch=ownEpoch;
  const scopedForRun=book=>book.state==='ready'&&book.priorIdentityConflict!==true&&book.activeRun?.runId===heldRun&&book.activeRun.mode===mode
    // heldManualRunForMarket requires the exact expired watch for this DISPATCHED
    // attempt. Only the target path also revalidates its successor ticket and audit.
    &&!(manual&&!target&&book.priorOwnedRounds?.some(row=>row.roundKey===pause.roundKey&&row.state==='DISPATCHED'))
    &&(book.priorMarketSubmissionHeld===true||book.historicalAccounting===true)&&book.currentRound?.initialBuyBlockedReason===null
    &&book.priorOrderMarkets?.some(row=>row.roundKey===pause.roundKey&&row.start===pause.windowStart&&row.end===pause.windowEnd);
  const mutation=lastTicketMutation;
  const readBook=proof=>ownExecution.readBook(proof.binding,{...proof,mode},{checkRatingsWindow:target});
  const auditFor=(proof,book)=>{
    const audit=currentEntryAudit(proof,book);
    if(!audit||audit.validatedAt<Date.parse(successor.start)||!targetCoverage(book,safety)
      ||!book.priorOwnedRounds.every(row=>row.historical===true))return null;
    return {...audit,schema:mode+'-current-entry-audit/v1'};
  };
  const book=await readBook(after);
  if(!current()||epoch!==ownEpoch)return false;
  if(!scopedForRun(book))return manual;
  const audit=target?auditFor(after,book):null;
  if(!(await successorProof())||epoch!==ownEpoch||target&&(!audit||mutation!==lastTicketMutation
    ||!manualTargetTicket(ticket,after,before)))return false;
  return {
    priorOrderStart:priorOrderStartProof(after,book,pause.ratingsIncidentId,audit,incidentStart,pause.windowStart),
    async accept(){
      const fresh=target?await readTicket():null;
      const proof=await successorProof();
      if(!proof||epoch!==ownEpoch)return false;
      const latest=await readBook(proof);
      if(!scopedForRun(latest)||latest.ledgerId!==book.ledgerId||latest.revision!==book.revision
        ||!(await successorProof())||epoch!==ownEpoch)return false;
      if(target&&(mutation!==lastTicketMutation||!auditFor(proof,latest)||!manualTargetTicket(fresh,proof,before)
        ||!['documentId','side','mode'].every(key=>fresh.binding[key]===ticket.binding[key])))return false;
      entryEvidenceRun={runId:heldRun,mode,priorHold:true};
      ordinaryRunAdmitted=true;
      return true;
    }
  };
}
async function prepareRatingsEntry(intent,valid,incidentStart,recheck){
  const blocked=blocker=>({blocker});
  const quiet=()=>valid()&&!pendingWorkflowStart&&ratingsFence&&!ordinaryRunAdmitted
    &&automaticQuiet()&&![...privateRequests].some(record=>financialCommand(record.event));
  if(!ownExecution||!quiet())return blocked('own_ledger_unavailable');
  await ratingsFenceBoot;
  const keys=recheck?[...entryMarketKeys,ratingsFenceKey,'orderSizing']:entryMarketKeys;
  const before=await chrome.storage.local.get(keys),market=entryMarketProof(before);
  if(!quiet()||!market||market.observation.acquisition.generation!==intent.observerGeneration)return blocked('current_market_unverified');
  if(recheck&&(intent.mode!=='manual'||recheck.roundKey!==market.binding.roundKey||before[ratingsFenceKey]!==true
    ||Market.settlementFamily(PublicRecords.snapshot(market.observation,before.spot,false,'unknown',Date.now()))!=='closing_brti_at_least_target'))
    return blocked('current_market_unverified');
  const version=collectorBindingVersion,nav=tabNavigationVersions.get(before.eventTabId);
  const mutation=lastTicketMutation,originalEpoch=ownEpoch,fence=ratingsGeneration;
  const originalSizing=recheck&&OrderSizing.fingerprint(before.orderSizing);
  const current=()=>quiet()&&collectorBindingVersion===version&&tabNavigationVersions.get(before.eventTabId)===nav
    &&(!recheck||!workingBudgetSavePending&&lastTicketMutation===mutation&&ownEpoch===originalEpoch&&ratingsGeneration===fence);
  const freshProof=async()=>{
    const state=await chrome.storage.local.get(keys),proof=entryMarketProof(state);
    if(recheck&&(state[ratingsFenceKey]!==true||state.eventTabId!==before.eventTabId||state.collectorCommandId!==before.collectorCommandId
      ||OrderSizing.fingerprint(state.orderSizing)!==originalSizing))return null;
    return current()&&proof&&proof.observation.acquisition.generation===intent.observerGeneration
      &&proof.binding.contractFingerprint===market.binding.contractFingerprint&&samePublicContract(proof.identity,market.identity)?proof:null;
  };
  const readBook=proof=>ownExecution.readBook(proof.binding,{...proof,mode:intent.mode},{checkRatingsWindow:!!recheck});
  const auditFor=(proof,book)=>recheck?targetEntryAudit(proof,book,recheck.safety):currentEntryAudit(proof,book);
  const readTicket=async()=>{
    if(!current())return null;
    const reply=await requestPrivate({type:'privateTicket',event:'READ'});
    return current()&&['OFF','PAUSED'].includes(reply?.status?.kind)&&manualTargetTicket(reply.snapshot,market,before)?reply.snapshot:null;
  };
  const initial=await readBook(market);
  if(!current())return blocked('private_identity_unverified');
  if(!auditFor(market,initial))return blocked(recheck?targetEntryAuditBlocker(initial,recheck.safety)
    :initial.reason==='own_ledger_unavailable'?'own_ledger_unavailable':'own_submission_unresolved');
  let contained=false,ticket;
  if(recheck){
    ticket=await readTicket();
    if(!ticket)return blocked('ticket_unverified');
  }else if(await pauseWorkflowActions('ratings_only',current,value=>{contained=value;}).catch(()=>false)!==true||!current()||!contained)
    return blocked('native_pause_unconfirmed');
  const epoch=ownEpoch,proof=await freshProof();
  if(!proof||epoch!==ownEpoch)return blocked('private_identity_unverified');
  const book=await readBook(proof),audit=auditFor(proof,book);
  if(!current()||epoch!==ownEpoch||!audit||book.ledgerId!==initial.ledgerId||book.revision!==initial.revision)
    return blocked('own_submission_unresolved');
  const sizing=OrderSizing.fingerprint((await chrome.storage.local.get('orderSizing')).orderSizing);
  if(!(await freshProof())||epoch!==ownEpoch)return blocked('private_identity_unverified');
  let attempted=false,provisionalRunId=null;
  function admit(){
    entryEvidenceRun={runId:provisionalRunId,mode:intent.mode,priorHold:true};ordinaryRunAdmitted=true;provisionalRunId=null;
  }
  return {
    priorOrderStart:priorOrderStartProof(proof,book,intent.incidentId,audit,incidentStart),
    admit,
    async accept(){
      if(attempted)return false;attempted=true;
      if(recheck){
        const fresh=await readTicket();
        if(!fresh||!['documentId','side','mode'].every(key=>fresh.binding[key]===ticket.binding[key]))return false;
      }
      const latestProof=await freshProof();
      if(!latestProof||epoch!==ownEpoch)return false;
      const latest=await readBook(latestProof);
      if(!current()||epoch!==ownEpoch||!auditFor(latestProof,latest)||latest.ledgerId!==book.ledgerId||latest.revision!==book.revision)return false;
      const settings=await chrome.storage.local.get('orderSizing');
      if(!current()||epoch!==ownEpoch||OrderSizing.fingerprint(settings.orderSizing)!==sizing||!(await freshProof()))return false;
      if(latest.activeRun)await ownExecution.stopRun({runId:latest.activeRun.runId});
      if(!current()||epoch!==ownEpoch)return false;
      const finalProof=await freshProof();
      if(!finalProof||epoch!==ownEpoch)return false;
      provisionalRunId='run-'+crypto.randomUUID();
      await ownExecution.beginRun({runId:provisionalRunId,mode:intent.mode,maxSpendCents:intent.limits.maxSpendCents,
        maxContractsPerCycle:intent.limits.maxContractsPerCycle,maxPriceCents:intent.limits.maxPriceCents,quantitySettingsFingerprint:sizing},{...finalProof,mode:intent.mode});
      if(!current()||epoch!==ownEpoch)return false;
      const readback=await ownExecution.readBook(finalProof.binding,{...finalProof,mode:intent.mode});
      if(!current()||epoch!==ownEpoch||!currentEntryAudit(finalProof,readback)||readback.activeRun?.runId!==provisionalRunId
        ||recheck&&readback.revision!==book.revision+1
        ||readback.activeRun.mode!==intent.mode||readback.ledgerId!==book.ledgerId||!(await freshProof())||epoch!==ownEpoch)return false;
      if(!recheck)admit();
      return true;
    },
    async discard(){
      if(provisionalRunId){const runId=provisionalRunId;provisionalRunId=null;await ownExecution.discardProvisionalRun(runId);}
    }
  };
}
// Standalone observation, Manual and confirmed Auto share one setup operation.
// Only the workflow caller can proceed to Jev, and only after a fresh pair.
const observerPairWaitMs=60000;
function startObserver(requested=()=>true,handoff=null,autoAttempt=null){
  const epoch=observerStartEpoch;
  const failed=reason=>({status:'observations_not_ready',reason});
  if(observerStartTask){
    if(observerStartTask.epoch===epoch)return observerStartTask.promise;
    // Let the stopped Start finish before a new one claims or creates tabs.
    return observerStartTask.promise.then(()=>epoch===observerStartEpoch&&requested()
      ?startObserver(requested,handoff,autoAttempt):failed('collector_changed'));
  }
  let open=true;
  const valid=()=>open&&epoch===observerStartEpoch&&requested();
  async function start(){
    if(observerBoot&&!await observerBoot)return failed('observer_initialization_failed');
    if(!valid())return failed('collector_changed');
    if(companionStartup){
      let dependency;
      try{dependency=await messageDeadline(ensureCompanion({retry:true,pendingStart:handoff?undefined:valid}),globalThis.CompanionStartup.BUDGET_MS+1000);}
      catch{dependency={state:'blocked',code:'STARTUP_TIMEOUT'};}
      if(!valid())return failed('collector_changed');
      if(!companionReady()||!['ready_started','ready_preserved'].includes(dependency?.state))return {status:'companion_not_ready',dependency};
    }
    try{
      const setup=ensureWorkflowObservations(valid,handoff,autoAttempt);
      const receivers=await (autoAttempt?setup:messageDeadline(setup,observerPairWaitMs+10000,
        Object.assign(Error('observer_setup_timeout'),{workflowCode:'observer_setup_timeout'})));
      return valid()&&receivers?{status:'started',receivers}:failed('collector_changed');
    }catch(error){
      const reason=error.workflowCode;
      return ['execution_uncertain','private_identity_unverified'].includes(reason)
        ?{status:'app_entry_blocked',reason}:failed(reason||'observations_unavailable');
    }
  }
  const task=start().finally(()=>{open=false;if(observerStartTask?.promise===task)observerStartTask=null;});
  observerStartTask={epoch,promise:task};
  return task;
}
function missingReceiver(error){
  return /receiving end does not exist/i.test(error?.message||'');
}
function observedPair(state,url){
  const o=state.observation,b=state.observationBinding;
  if(!o||!state.spot||state.collectorReadyCommandId!==state.collectorCommandId
    ||b?.collectorCommandId!==state.collectorCommandId||b.eventTabId!==state.eventTabId
    ||b.roundKey!==o.roundKey||b.sourceUrl!==o.sourceUrl||url.split('?')[0]!==o.sourceUrl
    ||!Market.publicEventUrl(url))return false;
  try{return PublicRecords.snapshot(o,state.spot,false,'unknown',Date.now()).liveUsable===true;}
  catch{return false;}
}
async function autoStartTransport(attempt,valid,force=false){
  const epoch=connectionEpoch,generation=connectionGeneration,at=Date.now();
  const bound=attempt.autoTransport;
  if(!bound&&attempt.autoOriginEpoch!==null&&attempt.autoOriginEpoch!==epoch){
    attempt.stopped=true;
    return false;
  }
  if(!observerSocket)return false;
  attempt.autoOriginEpoch??=epoch;
  if(!generation||observerSocket.readyState!==1)return false;
  if(bound?.epoch===epoch&&bound.generation===generation&&!force)return true;
  if(!force&&at<(attempt.transportReadAt??-Infinity)+1000)return false;
  attempt.transportReadAt=at;
  let transport;
  try{
    const response=await fetch('http://127.0.0.1:8765/snapshot',{cache:'no-store',credentials:'omit',redirect:'error',signal:AbortSignal.timeout(2000)});
    if(!response.ok)return false;
    transport=(await response.json())?.observerConnection;
  }catch{return false;}
  if(!valid()||epoch!==connectionEpoch||generation!==connectionGeneration||observerSocket?.readyState!==1)return false;
  if(bound&&transport?.connected===true&&transport.generation===generation&&transport.instanceId&&transport.instanceId!==observerInstanceId){
    attempt.stopped=true;
    return false;
  }
  if(!transport||transport.connected!==true||transport.generation!==generation||transport.instanceId!==observerInstanceId
    ||!Number.isSafeInteger(transport.disconnectSequence)||transport.disconnectSequence<0
    ||!Number.isSafeInteger(transport.hardDisconnectSequence)||transport.hardDisconnectSequence<0)return false;
  if(bound){
    const same=bound.epoch===epoch&&bound.generation===generation;
    const disconnected=Date.parse(transport.lastDisconnectedAt);
    if(transport.hardDisconnectSequence!==bound.hardDisconnectSequence
      ||(same?transport.disconnectSequence!==bound.disconnectSequence
        :generation===bound.generation||transport.disconnectSequence!==bound.disconnectSequence+1
        ||!['capture_ack_timeout','socket_closed','socket_error','superseded'].includes(transport.lastDisconnectReason)
        ||!(disconnected>=bound.at&&disconnected<=Date.now()))){
      attempt.stopped=true;
      return false;
    }
  }
  attempt.autoTransport={epoch,generation,at,disconnectSequence:transport.disconnectSequence,hardDisconnectSequence:transport.hardDisconnectSequence};
  return true;
}
async function ensureWorkflowObservations(valid,handoff,autoAttempt=null){
  const current=await chrome.storage.local.get(['enabled','eventTabId','spotTabId','collectorCommandId','collectorActivationPending','observation','observationBinding','cyclePublicOnly']);
  if(!valid())return;
  const changed=()=>Object.assign(Error('collector_changed'),{workflowCode:'collector_changed'});
  if(handoff&&(current.enabled!==false||current.collectorCommandId!==handoff.bootId
    ||current.eventTabId!==handoff.eventTabId||current.spotTabId!==handoff.spotTabId
    ||JSON.stringify(cycleLabel(current.observation,handoff.at))!==JSON.stringify(handoff.cycle)))throw changed();
  function matches(tab,kind,url){
    if(!roleUrl(kind,tab?.url))return false;
    const path=tab.url.split('?')[0];
    return kind==='spot'||path===url||Market.publicEventUrl(tab.url)&&(path===current.observation?.sourceUrl||Market.discoveryCandidate(tab.url,tab.title));
  }
  async function ensure(id,kind,url){
    const tab=await collectorTab(id);
    if(!valid())return null;
    if(handoff){
      if(!matches(tab,kind,url)||tab.pendingUrl||tab.discarded||tab.frozen||kind==='event'&&(
        tab.url.split('?')[0]!==current.observation.sourceUrl||!Market.publicEventUrl(tab.url)
        ||![handoff.cycle.title,handoff.cycle.title+' | Robinhood'].includes(tab.title)))throw changed();
      return id;
    }
    if(matches(tab,kind,url))return id;
    const tabs=await chrome.tabs.query({url:'https://robinhood.com/*'});if(!valid())return null;
    const found=tabs.find(tab=>tab.url?.split('?')[0]===url)||tabs.find(tab=>matches(tab,kind,url));if(found)return found.id;
    return (await chrome.tabs.create({url,active:false})).id;
  }
  const spotUrl='https://robinhood.com/crypto/BTC';
  let eventTabId=await ensure(current.eventTabId,'event',marketHub);if(!valid())return;
  const spotTabId=await ensure(current.spotTabId,'spot',spotUrl);if(!valid())return;
  let commandId=current.collectorCommandId;
  const reuse=!collectorNeedsActivation&&current.collectorActivationPending==null&&current.enabled===true&&current.eventTabId===eventTabId
    &&current.spotTabId===spotTabId&&Number.isSafeInteger(commandId)&&commandId>0;
  const bound=state=>state.collectorCommandId===commandId&&state.eventTabId===eventTabId&&state.spotTabId===spotTabId;
  if(!reuse){
    const before=await chrome.storage.local.get(['enabled','eventTabId','spotTabId','collectorCommandId']);if(!valid())return;
    if(['enabled','eventTabId','spotTabId','collectorCommandId'].some(key=>before[key]!==current[key]))throw changed();
    commandId=Math.max(Date.now(),current.collectorCommandId||0)+1;
    await chrome.storage.local.set({eventTabId,spotTabId,collectorCommandId:commandId,collectorActivationPending:commandId,collectorReadyCommandId:null,observationBinding:null});if(!valid())return;
    const result=await workflowPost('/collector',{active:true,commandId});if(!valid())return;
    if(result?.status!=='waiting')throw Object.assign(Error('collector_not_confirmed'),{workflowCode:'collector_not_confirmed'});
    const latest=await chrome.storage.local.get(['collectorCommandId','eventTabId','spotTabId']);if(!valid())return;
    if(!bound(latest))throw changed();
    await chrome.storage.local.set({enabled:true,collectorStatus:'waiting',collectorActivationPending:null,cyclePublicOnly:!!handoff});if(!valid())return;
    collectorNeedsActivation=false;
  }else if(!handoff&&current.cyclePublicOnly){
    await chrome.storage.local.set({cyclePublicOnly:false});if(!valid())return;
  }
  connectObserver();
  // History can be delayed or absent. Never hold up a fresh public pair on it.
  if(!handoff)void checkPredictHistory(true).catch(()=>{});
  // A reused tab can navigate or still be loading its document-idle receiver.
  const openedAt=Date.now(),refreshed=new Set();
  const withinWait=()=>Date.now()>=openedAt&&(!!autoAttempt?.autoTransport||Date.now()-openedAt<observerPairWaitMs);
  // An expired binding may be left over from discovery. A current one belongs
  // to this Start even if the BTC receiver has not answered its first probe.
  function currentMarket(state){
    const b=state.observationBinding,o=state.observation,at=Date.now();
    return b?.collectorCommandId===commandId&&b.eventTabId===eventTabId&&b.roundKey
      &&b.roundKey===o?.roundKey&&b.sourceUrl===o.sourceUrl
      &&Date.parse(o.window?.start)<=at&&at<Date.parse(o.window?.end)?b.roundKey:null;
  }
  let pairedWait=false,market=reuse?currentMarket(current):null,nextHubProbe=openedAt;
  for(let n=0;(autoAttempt?.autoTransport||n<observerPairWaitMs/200)&&valid()&&withinWait();n++){
    if(!observerSocket&&companionReady())connectObserver();
    const roles=[{id:eventTabId,kind:'event',url:marketHub},{id:spotTabId,kind:'spot',url:spotUrl}];
    const missingReceivers=new Map();
    const probeRoles=()=>Promise.all(roles.map(async({id,kind,url})=>{
      const version=tabNavigationVersions.get(id),reply=await messageDeadline(
        chrome.tabs.sendMessage(id,{type:'observerStartupStatus',tabId:id,collectorCommandId:commandId},{frameId:0}),1500).catch(error=>{
        if(missingReceiver(error))missingReceivers.set(id,version);
        return null;
      });
      const tab=await collectorTab(id);
      return reply?.status==='ready'&&reply.role===kind&&reply.collectorCommandId===commandId
        &&(matches(tab,kind,url)||kind==='event'&&Market.publicEventUrl(tab?.url))
        &&reply.sourceUrl===tab.url.split('?')[0]?{version,href:tab.url,documentId:reply.documentId}:null;
    }));
    const ready=await probeRoles();
    if(!valid())return;
    const bindingVersion=collectorBindingVersion,latest=await chrome.storage.local.get([...entryMarketKeys,'spotTabId','collectorRecovery','collectorDiagnostics']);if(!valid())return;
    if(latest.enabled!==true||!bound(latest))throw changed();
    if(!withinWait())break;
    const observed=currentMarket(latest);
    if(observed!==null&&market!==null&&market!==observed&&!autoAttempt?.autoTransport)throw changed();
    if(observed!==null)market=observed;
    if(!handoff&&!autoAttempt?.autoTransport&&market===null&&Date.now()>=nextHubProbe&&stalledHub(latest)){
      nextHubProbe=Date.now()+5000;
      const version=marketVersion,spotNavigation=tabNavigationVersions.get(spotTabId);
      const unchanged=()=>valid()&&withinWait()&&bindingVersion===collectorBindingVersion&&version===marketVersion
        &&spotNavigation===tabNavigationVersions.get(spotTabId)&&!replacedTabs.has(spotTabId);
      const successor=await findHubSuccessor(latest,{generation:'startup',cycleId:0},unchanged);
      if(!valid())return;
      if(!withinWait())break;
      if(!unchanged())throw changed();
      if(successor!==null){
        eventTabId=successor;
        commandId=Math.max(Date.now(),commandId)+1;
        await bindCollectorRoles(latest,{eventTabId},commandId);
        continue;
      }
    }
    const paired=ready.every(Boolean)&&observed!==null&&observedPair(latest,ready[0].href);
    const hasAutoSocket=autoAttempt&&observerInstanceId&&typeof WebSocket!=='undefined';
    if(hasAutoSocket&&autoAttempt.autoOriginEpoch===null&&observerSocket)autoAttempt.autoOriginEpoch=connectionEpoch;
    const unchanged=autoAttempt?.autoOriginEpoch===null||autoAttempt?.autoOriginEpoch===connectionEpoch;
    const transportReady=!hasAutoSocket||paired&&!autoAttempt.autoTransport&&unchanged
      ||await autoStartTransport(autoAttempt,valid);
    if(!valid())return;
    if(autoAttempt?.autoTransport&&(!transportReady||!ready.every(Boolean)||!observed))autoAttempt.reportWaiting();
    if(ready.every(Boolean)){
      const tabs=await Promise.all(roles.map(role=>collectorTab(role.id)));if(!valid())return;
      if(!withinWait())break;
      const connection=connectionEpoch,version=marketVersion;
      const current=()=>connection===connectionEpoch&&version===marketVersion&&bindingVersion===collectorBindingVersion&&ready.every((value,index)=>
        value.version===tabNavigationVersions.get(roles[index].id)&&!replacedTabs.has(roles[index].id));
      if(current()&&ready.every((value,index)=>value.href===tabs[index]?.url)){
        pairedWait=true;
        if(transportReady&&observed!==null&&observedPair(latest,ready[0].href)){
          if(hasAutoSocket){
            const proof=entryMarketProof(latest),fresh=proof?.observation.acquisition.generation===connectionGeneration;
            if(!fresh){
              await autoStartTransport(autoAttempt,valid);
              if(autoAttempt.autoTransport)autoAttempt.reportWaiting();
              await new Promise(resolve=>setTimeout(resolve,500));
              continue;
            }
            const snapshot=PublicRecords.snapshot(proof.observation,latest.spot,false,'unknown',Date.now());
            if(Market.settlementFamily(snapshot)==='closing_brti_at_least_target'){
              const reply=await requestPrivate({type:'privateTicket',event:'READ'}).catch(()=>null);
              if(!valid())return;
              const state=await chrome.storage.local.get([...entryMarketKeys,'spotTabId']);
              if(!valid())return;
              if(!bound(state))throw changed();
              const currentProof=entryMarketProof(state),live=reply?.snapshot;
              const missing=!live||live.ticket?.verified===false&&['split_form','split_book'].includes(live.ticket.identityReason);
              const currentTicket=live?.binding?.roundKey===proof.binding.roundKey;
              const uncertain=reply?.order?.kind==='SUBMITTING'||unresolvedOrder(reply?.order)&&(!live?.binding?.roundKey||currentTicket);
              if(current()&&(uncertain&&(autoAttempt.autoTransport||missing)||currentTicket
                &&(live.position?.state==='held'||live.orders?.state==='known'&&!knownOrdersClear(live.orders))))
                throw Object.assign(Error('own_submission_unresolved'),{workflowCode:'execution_uncertain'});
              const matched=current()&&currentProof&&['roundKey','sourceUrl','contractFingerprint'].every(
                key=>currentProof.binding[key]===proof.binding[key]);
              const expected={...proof.binding,tabId:eventTabId,documentId:ready[0].documentId,collectorCommandId:commandId};
              const native=live?.binding,fields=['tabId','documentId','collectorCommandId','roundKey','sourceUrl','contractFingerprint'];
              const conflict=native&&fields.some(key=>native[key]!=null&&native[key]!==expected[key]);
              const verified=matched&&native&&fields.every(key=>native[key]!=null&&native[key]===expected[key])
                &&manualTargetTicket(live,currentProof,state);
              const deferred=autoAttempt.waitingReported||autoAttempt.autoTransport;
              if(deferred&&matched&&(conflict||!missing&&!verified))
                throw Object.assign(Error('private_identity_unverified'),{workflowCode:'private_identity_unverified'});
              if(!matched||!verified&&missing){
                await autoStartTransport(autoAttempt,valid);
                if(autoAttempt.autoTransport)autoAttempt.reportWaiting();
                await new Promise(resolve=>setTimeout(resolve,500));
                continue;
              }
            }
            if(autoAttempt.autoTransport&&(!await autoStartTransport(autoAttempt,valid,true)||!current())){
              autoAttempt.reportWaiting();
              await new Promise(resolve=>setTimeout(resolve,500));
              continue;
            }
          }
          // Keep Stop confirmation bound to the original documents. Recheck the
          // live pair separately after journal writes and provider configuration.
          const verify=async(requirePair=false)=>{
            if(!current())return false;
            const checked=await probeRoles();
            const state=await chrome.storage.local.get([...entryMarketKeys,'spotTabId']);
            return current()&&state.enabled===true&&bound(state)&&checked.every((value,index)=>
              value&&value.documentId===ready[index].documentId&&value.href===ready[index].href)
              &&(!requirePair||state.observation?.roundKey===latest.observation.roundKey&&observedPair(state,ready[0].href));
          };
          const verifyPair=()=>verify(true);
          const verifyRatingsMarket=async(market,generation)=>{
            const epoch=connectionEpoch,collectorVersion=collectorBindingVersion;
            const state=await chrome.storage.local.get([...entryMarketKeys,'spotTabId']);
            const proof=entryMarketProof(state);
            return epoch===connectionEpoch&&collectorVersion===collectorBindingVersion&&bound(state)
              &&connectionGeneration===generation&&proof?.binding.roundKey===market.roundKey
              &&proof.observation.window.start===market.start&&proof.observation.window.end===market.end
              &&proof.identity.instrumentId===market.exchangeContractId;
          };
          if(!ready.every(value=>typeof value.documentId==='string'&&value.documentId.length>0))return {current,verifyPair,verifyRatingsMarket,roundKey:observed};
          return {current,verifyPair,verifyRatingsMarket,roundKey:observed,verify:()=>verify()};
        }
      }
    }else if(Date.now()-openedAt>=5000&&chrome.tabs.reload){
      // Reloading an unpacked extension leaves pre-existing documents without
      // receivers. Only refresh a still-bound, complete public tab once.
      for(const [index,role] of roles.entries()){
        if(ready[index]||refreshed.has(role.id)||!missingReceivers.has(role.id))continue;
        const tab=await collectorTab(role.id);
        if(!valid()||bindingVersion!==collectorBindingVersion)throw changed();
        if(!withinWait())break;
        if(tab?.status!=='complete'||tab.pendingUrl||!matches(tab,role.kind,role.url)
          ||tabNavigationVersions.get(role.id)!==missingReceivers.get(role.id)||replacedTabs.has(role.id))continue;
        refreshed.add(role.id);
        await chrome.tabs.reload(role.id).catch(()=>{});
      }
    }
    if(autoAttempt?.autoTransport)autoAttempt.reportWaiting();
    await new Promise(resolve=>setTimeout(resolve,pairedWait||autoAttempt?.autoTransport?500:200));
  }
  const reason=pairedWait?'observer_pair_unavailable':'observer_document_unavailable';
  if(valid())throw Object.assign(Error(reason),{workflowCode:reason});
}
const workflow=globalThis.WorkflowSession?.create({now:Date.now,readProvider:workflowProvider,configureProvider:settings=>workflowPost('/provider/settings',settings),
  controlProvider:value=>workflowPost('/provider/control',{...value,commandId:workflowCommandId=Math.max(Date.now(),workflowCommandId)+1}),
  pauseActions:pauseWorkflowActions,prepareManualContinuation,prepareRatingsEntry,verifyRecoveredMarket,
  automatic:{status:automaticStatus,arm:(limits,accepts)=>autoSession.arm(limits,accepts),disarm:reason=>autoSession?.disarm(reason),pauseRecovery:()=>autoSession?.pauseRecovery(),
    ownedRolloverHold:()=>autoSession?.ownedRolloverHold?.(),resumeOwnedRollover:(hold,successor)=>autoSession?.resumeOwnedRollover?.(hold,successor)}});
chrome.storage.onChanged?.addListener((changes,area)=>{
  if(area!=='local')return;
  if(changes.intervalSeconds&&observerWatch?.cadenceRevision&&observerWatch.socket.readyState===1)void syncObserverSampling(observerWatch);
  if(changes.workflowPreferences){
    autoRatingRevision++;
    autoSession?.setEntryRating(savedAutoEntryRating(changes.workflowPreferences.newValue));
  }
  if(changes[activityKey]||changes[ownEnrollmentKey]){
    activityRevision++;
    payoutProjection=null;
  }
  if(pendingWorkflowStart?.autoWindow&&!pendingWorkflowStart.handedOff
    &&(changes.orderSizing||changes.enabled?.newValue===false||pendingWorkflowStart.autoTransport
      &&(changes.collectorCommandId||changes.eventTabId||changes.spotTabId)))pendingWorkflowStart.stopped=true;
  if(changes.observation&&changes.observation.oldValue?.roundKey!==changes.observation.newValue?.roundKey)marketVersion++;
  if(changes.enabled||changes.eventTabId||changes.spotTabId||changes.collectorCommandId)collectorBindingVersion++;
  if(changes.enabled?.newValue===false||changes.jevRunning?.newValue===false||changes.safetyState?.newValue==='paused'||changes.orderSizing
    ||changes.collectorCommandId||changes.eventTabId||changes.observation&&changes.observation.oldValue?.roundKey!==changes.observation.newValue?.roundKey)revokeOwnExecution();
    if(changes.enabled?.newValue===false||changes.orderSizing||changes.collectorCommandId
    ||changes.jevRunning?.newValue===false&&['armed','submitting'].includes(autoSession?.status().state)){
    revokeSettlementAuthority();autoSession?.disarm('settings_or_session_changed');
  }
});
const unresolvedOrder=order=>['SUBMITTING','AWAITING_RECEIPT','UNKNOWN','PENDING','PARTIALLY_FILLED'].includes(order?.kind);
const knownOrderKinds=new Set(['IDLE','PAUSED','FILLED','CANCELED','REJECTED','EXPIRED','SETTLED']);
function knownOrdersClear(orders){return orders?.state==='known'
  &&['submissionPendingQuantity','pendingEntryQuantity','pendingCloseQuantity'].every(key=>orders[key]===0)
  &&(orders.items||[]).every(item=>['FILLED','CANCELED','REJECTED','EXPIRED','SETTLED'].includes(item.status));}
function heldCanSettle(item){return item?.position?.state==='held'&&Number.isSafeInteger(item.position.quantity)&&item.position.quantity>0
  &&knownOrdersClear(item.orders)&&knownOrderKinds.has(item.order?.kind)&&!!item.publicIdentity&&!item.publicIdentityConflict;}
function settlingPositionsAreHistorical(priors,app,collector){
  const book=app?.book,run=book?.activeRun,observation=collector.observation,start=Date.parse(observation?.window?.start);
  if(book?.state!=='ready'||book.reason!==null||book.currentRound.initialBuyBlockedReason!==null||app.position?.state!=='none'
    ||!knownOrdersClear(app.orders)||run?.mode!=='auto'||run.closedAt!==null||run.quantitySettingsFingerprint!==OrderSizing.fingerprint(collector.orderSizing)
    ||!Number.isSafeInteger(book.budget?.availableDeclaredCents)||book.budget.availableDeclaredCents<=0||!Number.isFinite(start)
    ||app.binding.tabId!==collector.eventTabId||app.binding.collectorCommandId!==collector.collectorCommandId
    ||app.binding.sourceUrl!==observation.sourceUrl||app.binding.contractFingerprint!==PublicRecords.contractFingerprint(observation))return false;
  // Historical identity disjoins these positions from this ticket. The app ledger still charges their exposure.
  return priors.every(prior=>{
    const item=privateRounds.get(prior.roundKey),identity=item?.publicIdentity;
    return prior.roundKey!==observation.roundKey&&heldCanSettle(item)&&item.contractFingerprint===item.publicContractFingerprint
      &&Date.parse(identity.window.end)<=start;
  });
}
function privateBlockers(key){
  const prior=[...privateRounds.values(),...(privateOverflow?[privateOverflow]:[])].filter(item=>item.roundKey!==key
    &&(unresolvedOrder(item.order)||!knownOrdersClear(item.orders)||!['none','held'].includes(item.position?.state)
      ||item.position?.state==='held'&&!item.terminalContractProof));
  const result=prior.map(item=>heldCanSettle(item)&&!item.terminalContractProof
    ?{roundKey:item.roundKey,status:'settlement_pending',orderKind:item.order.kind,identityVerified:true}
    :{roundKey:item.roundKey,status:'unresolved',orderKind:item.order?.kind||'UNKNOWN'});
  if(privateCapacityBlocked)result.push({roundKey:key,status:'capacity_blocked',orderKind:'UNKNOWN'});
  return result;
}
function safeToArchive(item){return knownOrdersClear(item.orders)&&knownOrderKinds.has(item.order?.kind)
  &&(item.position?.state==='none'||heldCanSettle(item)&&!!item.terminalContractProof);}
// Independent of the bounded private history, including its overflow slot.
let observedEntryMarker=null;
function sameMarketEntry(prior,stored,observation){
  if(!observation||(!prior?.entryObservedFor&&!stored&&!observedEntryMarker))return false;
  const identity=PublicRecords.contractFingerprint(observation);
  return prior?.entryObservedFor===identity||stored===identity||observedEntryMarker===identity;
}
function retainPrivateReply(value,commandId,observation,stored){
  const snapshot=value?.snapshot,key=snapshot?.binding?.roundKey;
  if(!key)return value;
  const previous=privateRounds.get(key)||(privateOverflow?.roundKey===key?privateOverflow:null);
  if(previous&&commandId<previous.commandId)return {order:previous.order,status:value.status};
  if(previous&&previous.order?.review?.eligibilityScope!=='app-owned-entry'&&previous.order?.scope!=='app-owned-entry'&&unresolvedOrder(previous.order)&&(previous.documentId!==snapshot.binding.documentId||previous.order.reason==='previous_document_submission_unresolved')){
    const knownId=previous.order.result?.id,review=previous.order.review;
    const candidates=snapshot.orders?.state==='known'?(snapshot.orders.items||[]).filter(item=>knownId?item.id===knownId
      :review?.action==='CANCEL'?item.id===review.orderId:item.id&&!previous.orderIds?.includes(item.id)&&item.side===review?.side
        &&item.action===(review?.action==='CLOSE'?'CLOSE':'BUY')&&item.quantity===review?.quantity&&item.limitCents===review?.limitCents):[];
    const receipt=candidates.length===1?candidates[0]:null;
    const resolved=receipt&&['FILLED','CANCELED','REJECTED','EXPIRED','SETTLED'].includes(receipt.status);
    value={...value,order:resolved?{...previous.order,kind:receipt.status,result:receipt,reason:null}
      :{...previous.order,kind:receipt&&['PENDING','PARTIALLY_FILLED'].includes(receipt.status)?receipt.status:'UNKNOWN',
        ...(receipt?{result:receipt}:{}),reason:'previous_document_submission_unresolved'}};
  }
  const identity=globalThis.PublicSettlementProof?.captureIdentity(observation,snapshot.binding,Date.now());
  const signature=JSON.stringify([snapshot.binding,value.order||previous?.order,snapshot.position,snapshot.orders]);
  const item=previous||{roundKey:key,version:0,proofNextAt:0};
  // A missing section on a later read (including a replacement document)
  // cannot undo a positive match. Retain only the public contract fingerprint.
  const at=Date.now(),age=at-Date.parse(snapshot.observedAt);
  // Broker evidence is independent of enrollment and of other app-ledger holds.
  if(observation?.roundKey===key&&observation.sourceUrl===snapshot.binding.sourceUrl
    &&Date.parse(observation.window?.start)<=at&&at<Date.parse(observation.window?.end)&&age>=0&&age<5000
    &&PublicRecords.contractFingerprint(observation)===snapshot.binding.contractFingerprint
    &&(stored===snapshot.binding.contractFingerprint||observedEntryMarker===snapshot.binding.contractFingerprint
      ||OrderSizing.currentEntrySeen(snapshot))){
    observedEntryMarker=snapshot.binding.contractFingerprint;
    item.entryObservedFor=observedEntryMarker;
  }
  if(item.signature!==signature){item.version++;item.signature=signature;}
  Object.assign(item,{documentId:snapshot.binding.documentId,contractFingerprint:snapshot.binding.contractFingerprint,order:value.order||previous?.order,orders:snapshot.orders,
    position:snapshot.position,commandId,observedAt:snapshot.observedAt,orderIds:unresolvedOrder(previous?.order)?previous.orderIds:(snapshot.orders?.items||[]).map(order=>order.id).filter(Boolean)});
  if(identity){
    if(item.publicIdentity&&JSON.stringify(item.publicIdentity)!==JSON.stringify(identity))item.publicIdentityConflict=true;
    else if(!item.publicIdentity){item.publicIdentity=identity;item.publicContractFingerprint=snapshot.binding.contractFingerprint;}
  }
  if(!privateRounds.has(key)&&privateRounds.size>=11){
    const safe=[...privateRounds.values()].find(old=>old.roundKey!==key&&safeToArchive(old));
    if(safe){privateRounds.delete(safe.roundKey);if(safe.position?.state==='held'){terminalPrivateAudit.push(safe);if(terminalPrivateAudit.length>11)terminalPrivateAudit.shift();}}
  }
  if(privateRounds.has(key)||privateRounds.size<11){privateRounds.set(key,item);if(privateOverflow===item)privateOverflow=null;}
  else if(!privateOverflow||privateOverflow===item)privateOverflow=item;
  privateCapacityBlocked=!!privateOverflow;
  return {...value,snapshot:{...snapshot,previousRounds:privateBlockers(key),
    ...(item.entryObservedFor&&item.entryObservedFor===snapshot.binding.contractFingerprint?{entryObservedFor:item.entryObservedFor}:{})}};
}
function queueSettlementProof(context,state){
  if(settlementFlight||!globalThis.PublicSettlementProof||!['armed','submitting'].includes(autoSession?.status().state))return;
  const at=Date.now(),item=[...privateRounds.values()].find(old=>old.roundKey!==context.roundKey&&heldCanSettle(old)
    &&!old.terminalContractProof&&at>=old.proofNextAt&&at>=Date.parse(old.publicIdentity.window.end));
  if(!item)return;
  const identity=item.publicIdentity,version=item.version,authority=settlementAuthority,epoch=connectionEpoch,sourceGeneration=connectionGeneration;
  const controller=new AbortController(),flight={controller};settlementFlight=flight;item.proofNextAt=at+5000;
  const timer=setTimeout(()=>controller.abort(),2000);
  void (async()=>{
    try{
      const response=await fetch('http://127.0.0.1:8765/public-settlement',{method:'POST',credentials:'omit',redirect:'error',
        headers:{'Content-Type':'application/json','X-Market-Observer':'1'},body:JSON.stringify({identity}),signal:controller.signal});
      if(!response.ok)return;
      const body=await response.text();if(body.length>8192)return;
      const proof=await PublicSettlementProof.verifyTerminalProof(identity,JSON.parse(body),Date.now());if(!proof)return;
      const latest=await chrome.storage.local.get(['enabled','collectorCommandId','eventTabId','jevRunning','safetyState']);
      const now=Date.now(),status=autoSession?.status(),end=Date.parse(context.sessionDeadline);
      if(now<at||now-Date.parse(proof.observedAt)>=5000||now<Date.parse(proof.observedAt)||controller.signal.aborted
        ||authority!==settlementAuthority||epoch!==connectionEpoch||sourceGeneration!==connectionGeneration
        ||privateRounds.get(item.roundKey)!==item||item.version!==version
        ||item.publicIdentity!==identity||!heldCanSettle(item)||!['armed','submitting'].includes(status?.state)
        ||automaticRead?.settlementContextReady!==true||automaticRead.sessionId!==context.sessionId
        ||automaticRead.sessionDeadline!==context.sessionDeadline||automaticRead.roundLimit!==context.roundLimit
        ||now<automaticReadAt||now-automaticReadAt>=3000
        ||workflow?.status().state!=='running'&&workflow?.status().state!=='stopped'
        ||latest.enabled!==true||latest.jevRunning!==true||latest.safetyState!=='healthy'
        ||latest.collectorCommandId!==state.collectorCommandId||latest.eventTabId!==state.eventTabId
        ||Number.isFinite(end)&&now>=end||context.roundLimit>0&&context.elapsedRounds>context.roundLimit)return;
      item.terminalContractProof=proof;
    }catch{}finally{
      clearTimeout(timer);if(settlementFlight===flight)settlementFlight=null;
      if(!item.terminalContractProof){item.proofFailures=Math.min(4,(item.proofFailures||0)+1);item.proofNextAt=Date.now()+Math.min(60000,5000*2**(item.proofFailures-1));}
    }
  })();
}
const observerInstanceId=globalThis.crypto?.randomUUID?.()||null;
let observerSocket=null,connectionEpoch=0,pairedCollecting=false,pairOwner=null,connectionGeneration=null,lastSocketCycle=-1,observerRunCanRecover=false;
let observerWatch=null;
chrome.tabs.onActivated?.addListener(({tabId})=>{
  releaseHistoryTab(tabId);
  if(pairOwner&&tabId===pairOwner.spotTabId)pairOwner.spotActivated=true;
});
let recordDrain=false;
const pendingRecords=[];
function queueRecord(record){
  if(pendingRecords.length>=20){void chrome.storage.local.set({logStatus:'Log backlog full'}).catch(()=>{});return;}
  pendingRecords.push(record);
  if(!recordDrain)void drainRecords();
}
async function drainRecords(){
  recordDrain=true;
  try{
    while(pendingRecords.length){
      const record=pendingRecords.shift();
      if(record.type==='observation'&&record.observation?.acquisition){
        const summary=await messageDeadline(forecastPayouts(),150).catch(()=>null);
        if(summary)record.matchedPayouts=summary;
      }
      const saved=await writeRecord(record);
      await chrome.storage.local.set({logStatus:saved?'Recording':'Log unavailable'}).catch(()=>{});
    }
  }finally{recordDrain=false;}
}
function messageDeadline(promise,ms,timeoutError) {
  let timer;
  return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(timeoutError??Error('content_timeout')),ms);})])
    .finally(()=>clearTimeout(timer));
}
async function collectFromVisiblePanel() {
  if(observerBoot&&!await observerBoot)return {status:'inactive'};
  if(observerSocket?.readyState===1)return {status:'background_owned'};
  const state = await chrome.storage.local.get(['enabled','eventTabId','spotTabId','intervalSeconds','observation','collectorStatus']);
  await chrome.storage.local.set({panelLastTickAt:Date.now()});
  if (!state.enabled) return {status:'inactive'};
  const end = Date.parse(state.observation?.window?.end);
  const now = Date.now();
  const burst = Number.isFinite(end) && now >= end-60000 && now <= end+60000;
  const interval=state.intervalSeconds===undefined?1:state.intervalSeconds;
  if(PublicRecords.observationFreshnessMs(interval)===null)return {status:'inactive'};
  const normal = interval*1000;
  const delay = state.collectorStatus === 'recovery_failed' ? Math.max(60000,normal) : burst ? 1000 : normal;
  if (panelCollecting || now-lastPanelCollection < delay) return {status:'coalesced'};
  panelCollecting = true; lastPanelCollection = now;
  const bridge={at:new Date().toISOString(),event:{result:'not_checked'},spot:{result:'not_checked'}};
  try {
    for (const [kind,id] of [['event',state.eventTabId],['spot',state.spotTabId]]) {
      if (!Number.isInteger(id)) continue;
      try {
        const tab = await chrome.tabs.get(id);
        bridge[kind]={result:'pending',discarded:typeof tab.discarded==='boolean'?tab.discarded:null,
          frozen:typeof tab.frozen==='boolean'?tab.frozen:null};
        const valid = kind === 'spot' ? tab.url?.startsWith('https://robinhood.com/crypto/BTC')
          : tab.url === 'https://robinhood.com/prediction-markets'
            || /^https:\/\/robinhood\.com\/events\/[A-Za-z0-9-]+(?:\?|$)/.test(tab.url || '');
        const current = await chrome.storage.local.get('enabled');
        if (valid && current.enabled === true) {
          const result=await messageDeadline(chrome.tabs.sendMessage(id,{type:'collectNow'}),1500);
          bridge[kind].result=['completed','coalesced','inactive','context_invalidated','unavailable'].includes(result?.status)?result.status:'replied';
        } else bridge[kind].result='inactive_or_other_tab';
      } catch(error) {bridge[kind]={...bridge[kind],result:error.message==='content_timeout'?'timeout':'unavailable'};}
    }
    return {status:'requested',nextDelayMs:delay};
  } finally {
    panelCollecting = false;
    await chrome.storage.local.set({panelBridgeDiagnostics:bridge}).catch(()=>{});
  }
}
async function saveObservation(message, sender) {
  if(message.captureOwner&&(!captureAlive(message.captureOwner)||message.epoch!==connectionEpoch))return {status:'inactive'};
  if (observing) return {status:'busy'};
  const owner=message.captureOwner||{};observing = true;observingOwner=owner;
  const navigationVersion=message.navigationVersion??(tabNavigationVersions.get(sender.tab.id)||0);
  try {
    const state = await chrome.storage.local.get(['eventTabId', 'enabled', 'spot', 'history','observation','collectorCommandId']);
    if (!state.enabled || sender.tab.id !== state.eventTabId) return {status:'inactive'};
    if (message.collectorCommandId !== state.collectorCommandId) return {status:'inactive'};
    const maxAgeMs=message.captureOwner?.observationMaxAge??4999;
    const direct=PublicRecords.sanitizeObservation({...message.observation,spotContext:message.pairedSpot||state.spot||null},maxAgeMs);
    const now=Date.now(),start=Date.parse(direct.window?.start),end=Date.parse(direct.window?.end),observed=Date.parse(direct.observedAt);
    if (!/^BTC 15 min · /.test(direct.title) || !direct.terms || !(start<=now && now<end)
      || !(start<=observed && observed<=now && now-observed<30000)) return {status:'finding_current_market'};
    const observation = PublicRecords.mergeObservations(state.observation,direct,maxAgeMs);
    const history = [...(Array.isArray(state.history) ? state.history : []), observation].slice(-20);
    const tab=await chrome.tabs.get(sender.tab.id).catch(()=>null);
    const current=await chrome.storage.local.get(['enabled','collectorCommandId','eventTabId','spotTabId']);
    if (current.enabled!==true || current.collectorCommandId!==state.collectorCommandId
      ||message.expiresAt!==undefined&&Date.now()>=message.expiresAt
      ||message.captureOwner&&!captureAlive(message.captureOwner)
      ||current.eventTabId!==sender.tab.id||tab?.url?.split('?')[0]!==direct.sourceUrl
      ||navigationVersion!==(tabNavigationVersions.get(sender.tab.id)||0)
      ||message.pairedSpot&&(current.spotTabId!==message.spotTabId||message.spotNavigationVersion!==(tabNavigationVersions.get(message.spotTabId)||0))
      ||message.epoch!==undefined&&(message.epoch!==connectionEpoch
        ||direct.acquisition?.generation!==connectionGeneration||direct.acquisition?.cycleId!==lastSocketCycle)) return {status:'inactive'};
    const saved=await publishObservedState({observation, history,
      observationBinding:{collectorCommandId:state.collectorCommandId,eventTabId:state.eventTabId,sourceUrl:observation.sourceUrl,roundKey:observation.roundKey},
      ...(message.pairedSpot?{spot:message.pairedSpot}:{}),
      collectorReadyCommandId:message.pairedSpot&&!(direct.sourceHealth?.sourceStatus==='fresh'&&message.pairedSpot.sourceStatus==='fresh')?null:state.collectorCommandId},owner,async()=>{
        if(message.captureOwner)return captureAlive(message.captureOwner);
        const latest=await chrome.storage.local.get(['enabled','collectorCommandId','eventTabId']);
        return latest.enabled===true&&latest.collectorCommandId===state.collectorCommandId&&latest.eventTabId===sender.tab.id
          &&navigationVersion===(tabNavigationVersions.get(sender.tab.id)||0);
      });
    if(!saved||message.captureOwner&&!captureAlive(message.captureOwner))return {status:'inactive'};
    if(message.pairedSpot){
      // The embedded spot and event must reach the companion in one commit.
      // A separate spot write temporarily invalidates the preceding pair.
      const index=message.eventIndex;
      const eventIndex=index?.status==='observed'&&Number.isFinite(index.usd)&&index.usd>0&&index.usd<1e9
        &&Math.round(index.usd*100)/100===index.usd?{status:'observed',usd:index.usd}
        :{status:!index||index.status==='missing'?'missing':'ambiguous'};
      queueRecord({type:'observation',at:direct.observedAt,observation:direct,eventIndex});
      return {status:'received'};
    }
    const observationSaved = await writeRecord({
      type:'observation', at:direct.observedAt, observation:direct,
    });
    let reference;
    if (observation.roundKey) {
      const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(observation.roundKey));
      reference = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
    }
    const signalSaved = await writeRecord({
      type:'signal', at:observation.observedAt, action:'WAIT', reference,
    });
    await chrome.storage.local.set({
      logStatus:observationSaved && signalSaved ? 'Recording' : 'Log unavailable',
    });
    return {status:observationSaved ? 'received' : 'log unavailable'};
  } finally {
    owner.publicationPending=false;
    if(observingOwner===owner){observing=false;observingOwner=null;}
  }
}

async function handleMessage(message, sender) {
  if(observerBoot&&!await observerBoot)return message.type==='checkTab'?false:{status:'inactive'};
  if(message.type==='publicBtc'){
    const sourceUrl='https://robinhood.com/crypto/BTC',id=sender.tab.id;
    if(sender.frameId!==0||!Number.isInteger(id)||sender.tab.url.split('?')[0]!==sourceUrl||message.sourceUrl!==sourceUrl
      ||typeof message.documentId!=='string'||!message.documentId||message.documentId.length>100)return {status:'unavailable'};
    const state=await chrome.storage.local.get(['enabled','collectorCommandId']);
    if(state.enabled!==true)return {status:'inactive'};
    const navigation=tabNavigationVersions.get(id)||0,tab=await chrome.tabs.get(id);
    if(tab?.url!==sender.tab.url||tab.frozen||tab.discarded)return {status:'unavailable'};
    const response=await fetch('http://127.0.0.1:8765/public-btc',{method:'GET',credentials:'omit',redirect:'error',cache:'no-store',
      headers:{'X-Market-Observer':'1'},signal:AbortSignal.timeout(3000)});
    if(!response.ok)return {status:'unavailable'};
    const body=await response.json(),currentTab=await chrome.tabs.get(id);
    const current=await chrome.storage.local.get(['enabled','collectorCommandId']);
    if(current.enabled!==true||current.collectorCommandId!==state.collectorCommandId||currentTab?.url!==tab.url
      ||currentTab.frozen||currentTab.discarded||navigation!==(tabNavigationVersions.get(id)||0))return {status:'unavailable'};
    const spot=body?.status==='fresh'?PublicRecords.sanitizeSpot(body.spot):null;
    return spot?.sourceEvidence&&PublicRecords.sourceFresh(spot,Date.now())
      ?{status:'fresh',spot,documentId:message.documentId,sourceUrl}:{status:'unavailable'};
  }
  if (message.type==='collectorDiagnostics') {
    const state=await chrome.storage.local.get(['enabled','eventTabId']);
    if (state.enabled!==true || sender.tab.id!==state.eventTabId) return {status:'inactive'};
    const diagnostics=PublicRecords.sanitizeCollectorDiagnostics(message);
    await chrome.storage.local.set({collectorDiagnostics:diagnostics});
    void fetch('http://127.0.0.1:8765/collector',{method:'POST',
      headers:{'Content-Type':'application/json','X-Market-Observer':'1'},body:JSON.stringify({diagnostics}),
      signal:AbortSignal.timeout(3000)}).catch(()=>{});
    return {status:'received'};
  }
  if (message.type === 'checkTab') {
    const state = await chrome.storage.local.get(['enabled', 'eventTabId', 'spotTabId']);
    return state.enabled === true
      && (sender.tab.id === state.eventTabId || sender.tab.id === state.spotTabId);
  }
  if (message.type === 'spot') {
    if(observerSocket?.readyState===1)return {status:'unpaired_read'};
    if(publicationOwner)return {status:'busy'};
    const state = await chrome.storage.local.get(['spotTabId', 'enabled','collectorCommandId']);
    if (!state.enabled || sender.tab.id !== state.spotTabId) return {status:'inactive'};
    if (!/^\$[\d,]+(?:\.\d{2})?$/.test(message.price || '')
      || !Number.isFinite(Date.parse(message.observedAt))) return {status:'invalid'};
    const spot = PublicRecords.sanitizeSpot(message);
    const saved=await publishObservedState({spot},{},async()=>{
      const latest=await chrome.storage.local.get(['spotTabId','enabled','collectorCommandId']);
      return latest.enabled===true&&latest.spotTabId===state.spotTabId&&latest.collectorCommandId===state.collectorCommandId;
    });
    if(!saved)return {status:'inactive'};
    await writeRecord({type:'spot', at:spot.observedAt, spot});
    return {status:'received'};
  }
  if (message.type === 'observation') return observerSocket?.readyState===1?{status:'unpaired_read'}:saveObservation(message, sender);
  if (message.type === 'collectorStatus') {
    const state = await chrome.storage.local.get(['enabled', 'eventTabId']);
    if (!state.enabled || sender.tab.id !== state.eventTabId) return {status:'inactive'};
    try {
      await fetch('http://127.0.0.1:8765/collector', {
        method:'POST',
        headers:{'Content-Type':'application/json', 'X-Market-Observer':'1'},
        body:JSON.stringify({status:message.status}),
        signal:AbortSignal.timeout(3000),
      });
    } catch {}
    return {status:'received'};
  }
  return {status:'unsupported'};
}

function currentCollectorSession(current,expected,request,epoch){
  return epoch===connectionEpoch&&request.generation===connectionGeneration
    &&(!request.captureOwner||captureAlive(request.captureOwner))
    &&current.enabled===true&&current.collectorCommandId===expected.collectorCommandId
    &&current.eventTabId===expected.eventTabId&&current.spotTabId===expected.spotTabId;
}
function roleUrl(kind,url){
  return kind==='event'?/^https:\/\/robinhood\.com\/(?:events\/[A-Za-z0-9-]+(?:\?|$)|prediction-markets(?:\?|$))/.test(url||'')
    :/^https:\/\/robinhood\.com\/crypto\/BTC(?:\?|$)/.test(url||'');
}
async function collectorTab(id){return Number.isInteger(id)?chrome.tabs.get(id).catch(()=>null):null;}
function verifiedRole(result,kind,tab,request){
  const now=Date.now(),read=Date.parse(result?.readAt);
  if(result?.status!=='identified'||result.kind!==kind||result.generation!==request.generation||result.cycleId!==request.cycleId
    ||typeof result.documentId!=='string'||!result.documentId||result.sourceUrl!==tab.url.split('?')[0]
    ||!(read<=now&&now-read<5000))return false;
  if(kind==='spot'){
    const spot=PublicRecords.sanitizeSpot(result.spot);
    return !!spot&&spot.observedAt===result.readAt&&spot.lastReadAt===result.readAt;
  }
  try{
    const observation=PublicRecords.sanitizeObservation(result.observation),start=Date.parse(observation.window?.start),end=Date.parse(observation.window?.end),observed=Date.parse(observation.observedAt);
    return /^BTC 15 min · /.test(observation.title)&&!!observation.terms&&!!observation.roundKey
      &&observation.sourceUrl===result.sourceUrl&&observation.sourceHealth?.lastReadAt===result.readAt
      &&start<=observed&&observed<=read&&now-observed<5000&&start<=now
      &&(now<end?result.recoveryOnly!==true:result.recoveryOnly===true)&&end-start===900000&&start%900000===0
      &&!(observation.conflicts?.length);
  }catch{return false;}
}
function invalidatePrivateRole(){
  autoSession?.disarm('observer_tab_changed');
  for(const pending of privateRequests){
    pending.roleInvalidated=true;pending.expiresAt=0;
    if(pending.event!=='READ'&&pending.tabId!==null)
      void chrome.tabs.sendMessage(pending.tabId,{type:'privateTicket',event:'CANCEL',commandId:pending.commandId}).catch(()=>{});
  }
  for(const value of privateRounds.values())if(value.order?.kind==='REVIEW_READY')value.order={kind:'PAUSED',reason:'observer_tab_changed'};
}
async function identifyCollectorTab(tab,kinds,request){
  try{
    const navigationVersion=tabNavigationVersions.get(tab.id)||0;
    const result=await messageDeadline(chrome.tabs.sendMessage(tab.id,{type:'identifyObserverRole',generation:request.generation,cycleId:request.cycleId}),1800);
    const current=await chrome.tabs.get(tab.id);
    if(current?.url!==tab.url||navigationVersion!==(tabNavigationVersions.get(tab.id)||0))return null;
    const kind=kinds.find(value=>roleUrl(value,tab.url)&&verifiedRole(result,value,tab,request));
    return kind?{kind,tab,result,navigationVersion}:null;
  }catch{return null;}
}
const marketHub='https://robinhood.com/prediction-markets';
function stalledHub(state,allowExhaustedCandidate=false){
  const diagnostic=state.collectorDiagnostics,recovery=state.collectorRecovery,now=Date.now();
  const age=now-Date.parse(diagnostic?.at);
  const candidateCount=diagnostic?.discoveryCandidateCount;
  const exhaustedWithCandidate=allowExhaustedCandidate&&candidateCount===1&&state.collectorStatus==='recovery_failed'
    &&diagnostic.recoveryAttemptCount===3&&recovery?.reloads===3;
  // The content script leaves the count null throughout the five-second settle.
  return state.enabled===true&&Number.isSafeInteger(state.collectorCommandId)&&state.collectorCommandId>=0
    &&recovery?.collectorCommandId===state.collectorCommandId&&recovery.lastNow<=now
    &&diagnostic?.sourceUrl===marketHub&&diagnostic.phase==='hub'&&age>=0&&age<5000
    &&(candidateCount===0||exhaustedWithCandidate)&&diagnostic.plannedAction==='WAIT'&&diagnostic.attemptedAction==='NONE'
    &&(!Number.isFinite(recovery.lastProgressAt)||now-recovery.lastProgressAt>=5000)
    &&(!Number.isFinite(recovery.lastReloadAt)||now-recovery.lastReloadAt>=5000);
}
let lastHubProbe=null;
async function findHubSuccessor(state,request,valid){
  const inCapture=!!request.captureOwner;
  if(!stalledHub(state,inCapture)||typeof chrome.tabs.query!=='function'||!valid())return null;
  const admittedCandidateCount=state.collectorDiagnostics.discoveryCandidateCount;
  const {eventTabId,spotTabId,collectorCommandId}=state,now=Date.now();
  const navigation=tabNavigationVersions.get(eventTabId),binding=collectorBindingVersion;
  const unchanged=()=>valid()&&binding===collectorBindingVersion&&navigation===tabNavigationVersions.get(eventTabId)
    &&!replacedTabs.has(eventTabId);
  const ready=tab=>tab&&!tab.pendingUrl&&tab.status!=='loading'&&!tab.frozen&&!tab.discarded&&!replacedTabs.has(tab.id);
  const hub=await collectorTab(eventTabId);
  if(!unchanged()||!ready(hub)||hub.url?.split('?')[0]!==marketHub)return null;
  if(inCapture){
    if(lastHubProbe?.eventTabId===eventTabId&&lastHubProbe.collectorCommandId===collectorCommandId
      &&now-lastHubProbe.at<5000)return null;
    lastHubProbe={eventTabId,collectorCommandId,at:now};
  }
  const candidates=(await chrome.tabs.query({url:'https://robinhood.com/events/*'}).catch(()=>[])).filter(tab=>Number.isInteger(tab.id)
    &&tab.id!==eventTabId&&tab.id!==spotTabId&&ready(tab)&&roleUrl('event',tab.url)&&Market.publicEventUrl(tab.url));
  if(!unchanged()||!candidates.length||candidates.length>24)return null;
  const identified=await Promise.all(candidates.map(tab=>identifyCollectorTab(tab,['event'],request)));
  const matches=identified.filter(value=>value&&value.result.recoveryOnly!==true);
  if(matches.length!==1||!unchanged())return null;
  const [{tab,result,navigationVersion}]=matches;
  const [origin,target]=await Promise.all([collectorTab(eventTabId),collectorTab(tab.id)]);
  const current=await chrome.storage.local.get(['enabled','collectorCommandId','eventTabId','spotTabId','collectorRecovery','collectorDiagnostics','collectorStatus']);
  if(!unchanged()||!stalledHub(current,inCapture)||current.collectorDiagnostics.discoveryCandidateCount!==admittedCandidateCount
    ||current.collectorCommandId!==collectorCommandId
    ||current.eventTabId!==eventTabId||current.spotTabId!==spotTabId||!ready(origin)||origin.url!==hub.url
    ||!ready(target)||target.url!==tab.url||replacedTabs.has(tab.id)||navigationVersion!==(tabNavigationVersions.get(tab.id)||0)
    ||!verifiedRole(result,'event',tab,request))return null;
  return tab.id;
}
async function bindCollectorRoles(state,patch,commandId=Math.max(Date.now(),state.collectorCommandId||0)+1){
  invalidatePrivateRole();
  await chrome.storage.local.set({...patch,collectorCommandId:commandId,
    collectorReadyCommandId:null,observationBinding:null});
  return 'reattached';
}
async function reattachCollectorRoles(state,request,epoch){
  if(state.cyclePublicOnly)return null;
  if(typeof chrome.tabs.query!=='function')return null;
  const kinds=['event','spot'],tabs=await Promise.all(kinds.map(kind=>collectorTab(state[kind+'TabId'])));
  if(request.captureOwner&&!captureAlive(request.captureOwner))return 'superseded';
  const atHub=tabs[0]?.url?.split('?')[0]===marketHub;
  const titleGuard=!atHub&&state.collectorDiagnostics?.phase==='title_guard'&&state.collectorDiagnostics.titleRecognized===false
    &&Date.now()-Date.parse(state.collectorDiagnostics.at)>=0&&Date.now()-Date.parse(state.collectorDiagnostics.at)<5000;
  const missing=kinds.filter((kind,index)=>!roleUrl(kind,tabs[index]?.url)||kind==='event'&&titleGuard);
  if(!missing.length){
    if(!atHub)return null;
    const valid=()=>!observerStartTask&&captureAlive(request.captureOwner)&&request.cycleId===lastSocketCycle
      &&request.generation===connectionGeneration;
    const eventTabId=await findHubSuccessor(state,request,valid);
    return eventTabId!==null&&valid()?bindCollectorRoles(state,{eventTabId}):null;
  }
  const candidates=(await chrome.tabs.query({url:'https://robinhood.com/*'})).filter(tab=>Number.isInteger(tab.id)
    &&missing.some(kind=>roleUrl(kind,tab.url))&&!tab.discarded&&!tab.frozen);
  if(request.captureOwner&&!captureAlive(request.captureOwner))return 'superseded';
  if(candidates.length>24)return null;
  const identified=await Promise.all(candidates.map(tab=>identifyCollectorTab(tab,missing,request)));
  const selected=missing.map(kind=>{
    const all=identified.filter(value=>value?.kind===kind),current=all.filter(value=>value.result.recoveryOnly!==true);
    const matches=current.length?current:all,replacement=replacedTabs.get(state[kind+'TabId']);
    return matches.find(value=>value.tab.id===replacement)||(matches.length===1?matches[0]:null);
  }).filter(value=>value&&value.tab.id!==state[value.kind+'TabId']);
  if(!selected.length)return null;
  const currentTabs=await Promise.all(selected.map(value=>collectorTab(value.tab.id)));
  const oldTabs=await Promise.all(kinds.map(kind=>collectorTab(state[kind+'TabId'])));
  const current=await chrome.storage.local.get(['enabled','collectorCommandId','eventTabId','spotTabId']);
  if(!currentCollectorSession(current,state,request,epoch)||request.cycleId!==lastSocketCycle
    ||selected.some((value,index)=>currentTabs[index]?.url!==value.tab.url||value.navigationVersion!==(tabNavigationVersions.get(value.tab.id)||0)
      ||!verifiedRole(value.result,value.kind,value.tab,request))
    ||selected.some(value=>oldTabs[kinds.indexOf(value.kind)]?.url!==tabs[kinds.indexOf(value.kind)]?.url))return 'superseded';
  const patch=Object.fromEntries(selected.map(value=>[value.kind+'TabId',value.tab.id]));
  return bindCollectorRoles(state,patch);
}
function currentCaptureReply(result,kind,request,now=Date.now(),read=Date.parse(result?.readAt)){
  return result?.kind===kind&&result.generation===request.generation&&result.cycleId===request.cycleId
    &&typeof result.documentId==='string'&&!!result.documentId&&Date.parse(request.at)<=read&&read<=now&&now-read<5000;
}
function validatedCapture(result,kind,request){
  const now=Date.now(),read=Date.parse(result?.readAt);
  if(result?.status!=='captured'||!currentCaptureReply(result,kind,request,now,read))return false;
  const maxAgeMs=request.captureOwner?.observationMaxAge??4999;
  if(kind==='spot'){
    const spot=PublicRecords.sanitizeSpot(result.spot,maxAgeMs);
    return !!spot&&spot.observedAt===result.readAt&&spot.lastReadAt===result.readAt;
  }
  try{
    const observation=PublicRecords.sanitizeObservation(result.observation,maxAgeMs),start=Date.parse(observation.window?.start),end=Date.parse(observation.window?.end);
    return observation.sourceUrl===result.sourceUrl&&/^BTC 15 min · /.test(observation.title)&&!!observation.terms&&!!observation.roundKey
      &&observation.sourceHealth?.lastReadAt===result.readAt&&Date.parse(observation.observedAt)<=read
      &&start<=Date.parse(observation.observedAt)&&start<=now&&now<end&&end-start===900000&&start%900000===0&&!observation.conflicts?.length;
  }catch{return false;}
}
let previousSpotTimeout=null;
function consecutiveSpotTimeout(request,state,epoch,event){
  const previous=previousSpotTimeout;
  const {eventTabId,spotTabId,collectorCommandId,spotRecovery}=state;
  const {navigation}=request.captureOwner;
  const at=Date.now();
  previousSpotTimeout={epoch,eventTabId,spotTabId,collectorCommandId,at,cycle:request.cycleId,
    navigation,roundKey:event.observation.roundKey,lastReloadAt:spotRecovery?.lastReloadAt};
  return previous?.epoch===epoch&&previous.collectorCommandId===collectorCommandId
    &&previous.eventTabId===eventTabId&&previous.spotTabId===spotTabId
    &&previous.navigation.event===navigation.event&&previous.navigation.spot===navigation.spot
    &&previous.roundKey===event.observation.roundKey&&previous.lastReloadAt===spotRecovery?.lastReloadAt
    &&previous.cycle+1===request.cycleId&&at>=previous.at&&at-previous.at<=10000;
}
async function updateTabRecovery(id,kind,expected,request,epoch,expectedUrl,outcome='unavailable',isolatedEvent=null,repeatedTimeout=false){
  if(typeof chrome.tabs.reload!=='function')return;
  const key=kind==='event'?'eventTransportRecovery':'spotRecovery';
  if(outcome==='reachable'&&!Number.isFinite(expected[key]?.unavailableSince))return;
  if(outcome==='captured'&&expected[key]?.reloads===0&&!Number.isFinite(expected[key]?.unavailableSince)&&expected[key].lastReloadAt===null)return;
  const keys=['enabled','collectorCommandId','eventTabId','spotTabId',key,...(kind==='event'?['collectorRecovery']:[])];
  const ownsTab=(state,tab)=>pairedCollecting&&!observing&&currentCollectorSession(state,expected,request,epoch)
    &&tab?.url===expectedUrl&&roleUrl(kind,tab.url)&&!tab.pendingUrl&&tab.status!=='loading'&&!replacedTabs.has(id)
    &&request.captureOwner.navigation[kind]===(tabNavigationVersions.get(id)||0)
    &&(!isolatedEvent||request.cycleId===lastSocketCycle&&!replacedTabs.has(expected.eventTabId)
      &&request.captureOwner.bindingVersion===collectorBindingVersion&&tab.active===false&&!tab.discarded&&!tab.frozen&&!request.captureOwner.spotActivated
      &&request.captureOwner.navigation.event===(tabNavigationVersions.get(expected.eventTabId)||0));
  const tab=await chrome.tabs.get(id).catch(()=>null);
  const state=await chrome.storage.local.get(keys);
  if(!ownsTab(state,tab))return;
  const prior=state[key]||(kind==='event'?{reloads:state.collectorRecovery?.reloads,lastReloadAt:state.collectorRecovery?.lastReloadAt}:{});
  const reloads=Number.isSafeInteger(prior.reloads)?Math.max(0,Math.min(3,prior.reloads)):0,now=Date.now();
  if(outcome==='reachable'||outcome==='captured'){
    const {unavailableSince,settlingSpotTabId,stallScope,...recovered}=prior;
    await chrome.storage.local.set({[key]:outcome==='captured'?{...recovered,startedAt:now,reloads:0,lastReloadAt:null}:recovered});return;
  }
  // A short first wait cannot carry across a new command, market or navigation.
  const stallScope=isolatedEvent&&JSON.stringify([request.generation,state.collectorCommandId,state.eventTabId,id,
    isolatedEvent.observation.roundKey,isolatedEvent.documentId,request.captureOwner.navigation]);
  const changedScope=prior.stallScope!==stallScope&&(prior.stallScope||outcome==='missing');
  if(!Number.isFinite(prior.unavailableSince)||!reloads&&changedScope){
    await chrome.storage.local.set({[key]:{...prior,startedAt:Number.isFinite(prior.startedAt)?prior.startedAt:now,
      ...(kind==='spot'?{stallScope}:{}),unavailableSince:now,reloads}});return;
  }
  const from=Math.max(prior.unavailableSince,Number.isFinite(prior.lastReloadAt)?prior.lastReloadAt:-Infinity);
  const cooldown=isolatedEvent&&reloads===0?5000:60000*Math.pow(2,reloads);
  if(reloads>=3)return;
  const early=now-from<cooldown;
  // Restrict the shorter second wait to a continuously stalled background tab.
  if(early&&(!repeatedTimeout||reloads!==1||prior.settlingSpotTabId!==id||!Number.isFinite(prior.lastReloadAt)||now-from<30000))return;
  const healthy=event=>event?.url?.split('?')[0]===isolatedEvent.sourceUrl&&!event.pendingUrl&&event.status!=='loading'
    &&!event.discarded&&!event.frozen&&validatedCapture(isolatedEvent,'event',request)
    &&PublicRecords.sourceFresh(isolatedEvent.observation.sourceHealth,Date.now());
  if(isolatedEvent&&(!healthy(await collectorTab(expected.eventTabId))||!ownsTab(state,tab)))return;
  await chrome.storage.local.set({[key]:{...prior,reloads:reloads+1,lastReloadAt:now,
    ...(isolatedEvent?{settlingSpotTabId:id}:{})},collectorReadyCommandId:null});
  if(isolatedEvent){
    const current=await chrome.storage.local.get(keys);
    const [spot,event]=await Promise.all([collectorTab(id),collectorTab(expected.eventTabId)]);
    if(healthy(event)&&ownsTab(current,spot))
      await chrome.tabs.reload(id);
    return;
  }
  const currentTab=await chrome.tabs.get(id).catch(()=>null);
  const current=await chrome.storage.local.get(keys);
  if(ownsTab(current,currentTab))await chrome.tabs.reload(id);
}
function captureAlive(owner){return pairOwner===owner&&owner.epoch===connectionEpoch&&Date.now()<owner.expiresAt
  &&(owner.cadenceRevision===undefined||owner.cadenceRevision===observerWatch?.cadenceRevision&&observerWatch.cadenceConfirmed);}
async function publishObservedState(value,owner,valid){
  if(publicationOwner)return false;
  publicationOwner=owner;owner.publicationPending=true;
  try{
    await chrome.storage.local.set(value);
    if(!await valid()){
      await chrome.storage.local.set({collectorReadyCommandId:null,observationBinding:null});return false;
    }
    return true;
  }finally{
    owner.publicationPending=false;if(publicationOwner===owner)publicationOwner=null;
  }
}
function releaseCapture(owner){
  if(pairOwner===owner){pairOwner=null;pairedCollecting=false;}
  if(observingOwner===owner&&!owner.publicationPending){observingOwner=null;observing=false;}
}
async function collectPaired(request,epoch){
  if(observerBoot&&!await observerBoot)return {status:'inactive'};
  if(publicationOwner)return {status:'busy'};
  if(pairedCollecting)return {status:'coalesced'};
  const expiresAt=Math.min(Date.now()+4500,Date.parse(request.at)+4500);
  if(!Number.isFinite(expiresAt)||Date.now()>=expiresAt)return {status:'unavailable'};
  const observationMaxAge=request.intervalSeconds===undefined?4999:PublicRecords.observationFreshnessMs(request.intervalSeconds);
  const owner={epoch,expiresAt,bindingVersion:collectorBindingVersion,cadenceRevision:request.cadenceRevision,observationMaxAge};pairOwner=owner;pairedCollecting=true;
  let timer;
  const deadline=new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(Error('capture_deadline')),expiresAt-Date.now());
  });
  try{return await Promise.race([collectPairedTask({...request,captureOwner:owner},epoch),deadline]);}
  catch(error){return {status:error.message==='capture_deadline'?'timeout':'unavailable'};}
  finally{clearTimeout(timer);releaseCapture(owner);}
}
async function collectPairedTask(request,epoch){
  const expiresAt=request.captureOwner.expiresAt;
  const observationMaxAge=request.captureOwner.observationMaxAge;
  const state=await chrome.storage.local.get(['enabled','eventTabId','spotTabId','collectorCommandId','collectorRecovery','eventTransportRecovery','spotRecovery','collectorDiagnostics','collectorStatus','cyclePublicOnly']);
  if(!captureAlive(request.captureOwner))return {status:'superseded'};
  if(!state.enabled)return {status:'inactive'};
  companionStartup?.collected?.(state.collectorCommandId);
  request.captureOwner.spotTabId=state.spotTabId;
  const diagnostics={at:new Date().toISOString(),generation:request.generation,cycleId:request.cycleId,event:{result:'missing'},spot:{result:'missing'},
    networkMs:0,refreshMs:0,eventCaptureMs:0,spotCaptureMs:0,retryRole:'none',rereadRole:'none',eventAttempts:0,spotAttempts:0};
  const timing=value=>Number.isSafeInteger(value)&&value>=0&&value<=60000?value:null;
  const addElapsed=(key,started)=>{
    const elapsed=timing(Date.now()-started);
    diagnostics[key]=diagnostics[key]===null||elapsed===null?null:timing(diagnostics[key]+elapsed);
  };
  const finish=value=>{
    const result=v=>['missing','pending','wrong_tab','discarded','frozen','document_changed','captured','incomplete','coalesced','inactive','context_invalidated','unavailable','timeout'].includes(v)?v:'unavailable';
    const source=v=>['fresh','stale','missing','unknown'].includes(v)?v:'unknown';
    return {...value,diagnostics:{eventResult:result(diagnostics.event.result),spotResult:result(diagnostics.spot.result),
      eventSource:source(diagnostics.event.sourceStatus),spotSource:source(diagnostics.spot.sourceStatus),
      pairStatus:['paired','incomplete','stale','skewed'].includes(diagnostics.status)?diagnostics.status:'unavailable',
      ...Object.fromEntries(['networkMs','refreshMs','eventCaptureMs','spotCaptureMs'].map(key=>[key,timing(diagnostics[key])])),
      ...Object.fromEntries(['retryRole','rereadRole'].map(key=>[key,['none','event','spot'].includes(diagnostics[key])?diagnostics[key]:'none'])),
      ...Object.fromEntries(['eventAttempts','spotAttempts'].map(key=>[key,Number.isInteger(diagnostics[key])&&diagnostics[key]>=0&&diagnostics[key]<=3?diagnostics[key]:null]))}};
  };
  try{
    const rebound=await reattachCollectorRoles(state,request,epoch);
    if(rebound)return finish({status:rebound});
    const fetchPublicInput=async(kind,deadline)=>{
      const tab=await collectorTab(state[kind+'TabId']);
      if(!captureAlive(request.captureOwner)||!roleUrl(kind,tab?.url)||tab.frozen||tab.discarded)return null;
      const networkBudget=deadline-Date.now();if(networkBudget<=0)return null;
      const event=kind==='event',sourceUrl=tab.url.split('?')[0];
      if(event&&!/^https:\/\/robinhood\.com\/events\/[A-Za-z0-9-]+$/.test(sourceUrl))return null;
      try{
        const response=await messageDeadline(fetch('http://127.0.0.1:8765/'+(event?'public-book':'public-btc'),{
          method:event?'POST':'GET',credentials:'omit',redirect:'error',cache:'no-store',
          headers:{'X-Market-Observer':'1',...(event?{'Content-Type':'application/json'}:{})},
          ...(event?{body:JSON.stringify({sourceUrl})}:{}),signal:AbortSignal.timeout(Math.floor(networkBudget)),
        }).then(async response=>response.ok?response.json():null),networkBudget);
        if(Date.now()>=deadline||response?.status!=='fresh')return null;
        if(event)return {sourceUrl,publicBook:response};
        const spot=PublicRecords.sanitizeSpot(response.spot,observationMaxAge);
        return spot?.sourceEvidence&&PublicRecords.sourceFresh(spot,Date.now(),observationMaxAge)?{sourceUrl,publicSpot:spot}:null;
      }catch{return null;}
    };
    const fetchInputs=async(kinds,budget,timingKey)=>{
      const started=Date.now(),deadline=Math.min(expiresAt-500,started+budget);
      if(deadline<=started)return kinds.map(()=>null);
      try{return await Promise.all(kinds.map(kind=>fetchPublicInput(kind,deadline)));}
      finally{addElapsed(timingKey,started);}
    };
    const network=await fetchInputs(['event','spot'],2200,'networkMs');
    const afterNetwork=await chrome.storage.local.get(['enabled','collectorCommandId','eventTabId','spotTabId']);
    if(Date.now()>=expiresAt||!currentCollectorSession(afterNetwork,state,request,epoch)||request.cycleId!==lastSocketCycle)return finish({status:'superseded'});
    const initialNavigation=['event','spot'].map(kind=>tabNavigationVersions.get(state[kind+'TabId'])||0);
    request.captureOwner.navigation={event:initialNavigation[0],spot:initialNavigation[1]};
    const stillCurrent=async()=>{
      const latest=await chrome.storage.local.get(['enabled','collectorCommandId','eventTabId','spotTabId']);
      return Date.now()<expiresAt&&currentCollectorSession(latest,state,request,epoch)&&request.cycleId===lastSocketCycle
        &&initialNavigation.every((version,index)=>version===(tabNavigationVersions.get(state[index===0?'eventTabId':'spotTabId'])||0));
    };
    let chartSent=false;
    async function sendChartEvent(result,expectedUrl,navigationVersion){
      const socket=observerSocket,index=result.eventIndex;
      if(chartSent||socket?.readyState!==1||!Number.isSafeInteger(state.collectorCommandId)||state.collectorCommandId<1
        ||index?.status!=='observed'||!Number.isFinite(index.usd)||index.usd<=0||index.usd>=1e9
        ||Math.round(index.usd*100)/100!==index.usd)return;
      const partial=result.status==='incomplete';
      const raw=partial?result.chartObservation:result.observation;
      if(raw?.sourceUrl!==result.sourceUrl||result.sourceUrl!==expectedUrl.split('?')[0])return;
      if(partial&&(result.observation!==null||!Array.isArray(raw.pairs)||raw.pairs.length!==2
        ||!['YES','NO'].every(side=>raw.pairs.some(pair=>pair?.side===side))))return;
      const {sourceUrl,title,window,terms,threshold,roundKey,exchangeContractId,observedAt,sourceHealth,pairs,conflicts}=
        PublicRecords.sanitizeObservation(raw);
      if(observedAt!==result.readAt||!exchangeContractId||pairs?.length!==2||!pairs.every(pair=>
        pair.provenance==='companion-public-book'&&pair.quoteEvidence?.instrumentId===exchangeContractId
        &&pair.quoteEvidence.eventId===pairs[0].quoteEvidence?.eventId
        &&pair.quoteEvidence.eventState==='ARSENAL_EVENT_STATE_ACTIVE'
        &&pair.quoteEvidence.contractTradability==='EVENT_CONTRACT_TRADABILITY_TRADABLE'))return;
      const observation={sourceUrl,title,window,terms,threshold,roundKey,exchangeContractId,observedAt,sourceHealth,conflicts,
        pairs:pairs.map(({quoteEvidence:{nativeTicketQuote,...quoteEvidence},...pair})=>({...pair,quoteEvidence}))};
      const [latest,tab]=await Promise.all([
        chrome.storage.local.get(['enabled','collectorCommandId','collectorActivationPending','eventTabId','spotTabId']),
        collectorTab(state.eventTabId),
      ]);
      const now=Date.now();
      if(chartSent||socket!==observerSocket||socket.readyState!==1||latest.collectorActivationPending!=null
        ||!currentCollectorSession(latest,state,request,epoch)||request.cycleId!==lastSocketCycle
        ||request.captureOwner.bindingVersion!==collectorBindingVersion||navigationVersion!==(tabNavigationVersions.get(state.eventTabId)||0)
        ||tab?.url!==expectedUrl||tab.pendingUrl||tab.status==='loading'||tab.discarded||tab.frozen||replacedTabs.has(state.eventTabId)
        ||!currentCaptureReply(result,'event',request,now)||!PublicRecords.sourceFresh(sourceHealth,now))return;
      const quotes=PublicRecords.quoteStatuses(observation,now,5000);
      if(partial){
        const start=Date.parse(window?.start),end=Date.parse(window?.end);
        if(!title||!terms||!roundKey||start%900000!==0||end-start!==900000||now>=end
          ||!pairs.every(pair=>Date.parse(pair.observedAt)>=start&&quotes[pair.side].ageMs>=0&&quotes[pair.side].ageMs<5000)
          ||!pairs.some(pair=>pair.bid===null||pair.ask===null)
          ||!pairs.some(pair=>Number.isFinite(pair.bid)||Number.isFinite(pair.ask)))return;
      }else if(quotes.YES.status!=='fresh'||quotes.NO.status!=='fresh')return;
      const payload=JSON.stringify({type:'chart_event',generation:request.generation,cycleId:request.cycleId,
        eventReadAt:result.readAt,observation,eventIndex:{status:'observed',usd:index.usd}});
      if(new TextEncoder().encode(payload).byteLength>8192)return;
      chartSent=true;
      socket.send(payload);
    }
    let stalledSpotUrl=null;
    const captureRole=async(kind,attemptDeadline=Math.min(expiresAt,Date.now()+1500))=>{
      const id=state[kind==='event'?'eventTabId':'spotTabId'];
      if(!Number.isInteger(id))return null;
      if(kind==='spot'){
        stalledSpotUrl=null;
        if(state.spotRecovery?.settlingSpotTabId===id&&Date.now()-state.spotRecovery.lastReloadAt<5000){
          diagnostics.spot.result='pending';return null;
        }
      }
      const started=Date.now();diagnostics[kind+'Attempts']++;
      let expectedUrl=null;
      try{
        const tab=await chrome.tabs.get(id);
        const valid=roleUrl(kind,tab?.url),navigationVersion=tabNavigationVersions.get(id)||0;
        diagnostics[kind]={result:'pending',frozen:tab.frozen===true,discarded:tab.discarded===true};
        if(navigationVersion!==initialNavigation[kind==='event'?0:1]){diagnostics[kind].result='document_changed';return null;}
        if(!valid){diagnostics[kind].result='wrong_tab';return null;}
        expectedUrl=tab.url;
        if(tab.discarded){
          diagnostics[kind].result='discarded';
          await updateTabRecovery(id,kind,state,request,epoch,expectedUrl);
          return null;
        }
        if(tab.frozen){diagnostics[kind].result='frozen';await updateTabRecovery(id,kind,state,request,epoch,expectedUrl);return null;}
        const remaining=attemptDeadline-Date.now();if(remaining<=0){diagnostics[kind].result='timeout';return null;}
        const supplied=network[kind==='event'?0:1],publicInput=supplied?.sourceUrl===tab.url.split('?')[0]
          ?kind==='event'?{publicBook:supplied.publicBook}:{publicSpot:supplied.publicSpot}:{};
        const result=await messageDeadline(chrome.tabs.sendMessage(id,{type:'capturePair',generation:request.generation,cycleId:request.cycleId,
          expiresAt:attemptDeadline,...(request.intervalSeconds===undefined?{}:{intervalSeconds:request.intervalSeconds}),...publicInput}),remaining);
        if(Date.now()>=attemptDeadline)throw Error('content_timeout');
        const currentTab=await chrome.tabs.get(id);
        if(currentTab.url!==tab.url||navigationVersion!==(tabNavigationVersions.get(id)||0)){diagnostics[kind].result='document_changed';return null;}
        if(result?.status!=='captured'){
          const status=['incomplete','coalesced','inactive','context_invalidated','unavailable'].includes(result?.status)?result.status:'unavailable';
          diagnostics[kind].result=status;
          if(kind==='event'&&status==='incomplete'&&request.chartEvent===true&&result.chartObservation)
            void sendChartEvent(result,expectedUrl,navigationVersion).catch(()=>{});
          // Defer a bound missing quote until we know whether the event is healthy.
          if(kind==='spot'&&(status==='coalesced'||status==='incomplete'&&result.spot===null
            &&result.sourceUrl===tab.url.split('?')[0]&&currentCaptureReply(result,kind,request))){
            stalledSpotUrl=expectedUrl;return null;
          }
          await updateTabRecovery(id,kind,state,request,epoch,expectedUrl,['incomplete','inactive'].includes(status)?'reachable':'unavailable');
          return null;
        }
        if(result.sourceUrl!==tab.url.split('?')[0]){diagnostics[kind].result='document_changed';return null;}
        if(!validatedCapture(result,kind,request)){
          diagnostics[kind].result='unavailable';await updateTabRecovery(id,kind,state,request,epoch,expectedUrl);return null;
        }
        // The chart can use a verified direct index even while the spot capture is pending.
        if(kind==='event'&&request.chartEvent===true)void sendChartEvent(result,expectedUrl,navigationVersion).catch(()=>{});
        // A stale quote proves reachability but must not refill the reload budget.
        const recovery=kind==='spot'&&!PublicRecords.sourceFresh(result.spot,Date.now(),observationMaxAge)?'reachable':'captured';
        await updateTabRecovery(id,kind,state,request,epoch,expectedUrl,recovery);
        diagnostics[kind].result=result.status;
        diagnostics[kind].sourceStatus=(kind==='event'?result?.observation?.sourceHealth:result?.spot)?.sourceStatus||'unknown';
        return {...result,tabNavigationVersion:navigationVersion};
      }catch(error){
        diagnostics[kind].result=error.message==='content_timeout'?'timeout':'unavailable';
        if(kind==='spot'&&diagnostics.spot.result==='timeout')stalledSpotUrl=expectedUrl;
        else if(expectedUrl)await updateTabRecovery(id,kind,state,request,epoch,expectedUrl).catch(()=>{});
        return null;
      }finally{addElapsed(kind+'CaptureMs',started);}
    };
    // Account for a stalled tab once per pair, after any ordinary retry.
    const recoverStalledSpot=async event=>{
      if(!stalledSpotUrl)return;
      const isolated=validatedCapture(event,'event',request)&&PublicRecords.sourceFresh(event.observation.sourceHealth,Date.now(),observationMaxAge);
      const repeated=isolated&&diagnostics.spot.result==='timeout'&&diagnostics.retryRole==='spot'
        &&diagnostics.spotAttempts===2&&consecutiveSpotTimeout(request,state,epoch,event);
      const outcome=diagnostics.spot.result==='incomplete'?(isolated?'missing':'reachable'):'unavailable';
      await updateTabRecovery(state.spotTabId,'spot',state,request,epoch,stalledSpotUrl,outcome,isolated?event:null,repeated).catch(()=>{});
      stalledSpotUrl=null;
    };
    const firstDeadline=Math.min(expiresAt,Date.now()+1500);
    const results=await Promise.all(['event','spot'].map(kind=>captureRole(kind,firstDeadline)));
    for(let index=0;index<results.length;index++)if(results[index]&&results[index].tabNavigationVersion!==(tabNavigationVersions.get(state[index===0?'eventTabId':'spotTabId'])||0)){
      results[index]=null;diagnostics[index===0?'event':'spot'].result='document_changed';
    }
    if(stalledSpotUrl&&!results[0])await recoverStalledSpot(null);
    const current=await chrome.storage.local.get(['enabled','collectorCommandId','eventTabId','spotTabId']);
    if(Date.now()>=expiresAt||!currentCollectorSession(current,state,request,epoch)||request.cycleId!==lastSocketCycle)return finish({status:'superseded'});
    const retryIndex=!results[0]&&diagnostics.event.result==='timeout'&&results[1]?0
      :!results[1]&&diagnostics.spot.result==='timeout'&&results[0]?1:-1;
    if(retryIndex>=0&&expiresAt-Date.now()>=500){
      diagnostics.retryRole=retryIndex===0?'event':'spot';
      const peerIndex=1-retryIndex,priorPeer=results[peerIndex];
      // Retry with current public inputs for both roles. A new document read
      // must not make a cycle-start quote appear to have renewed its source age.
      const refreshed=await fetchInputs(['event','spot'],1000,'refreshMs');
      if(!await stillCurrent())return finish({status:'superseded'});
      network.splice(0,2,...refreshed);
      // A BTC timeout needs time to persist the incident and recheck ownership.
      // Otherwise the outer deadline wins the race and loses every slow retry.
      const retryDeadline=Math.min(expiresAt-(retryIndex===1?250:0),Date.now()+1500);
      const repeated=await Promise.all(['event','spot'].map(kind=>captureRole(kind,retryDeadline)));
      const peer=repeated[peerIndex];
      if(peer&&(peer.documentId!==priorPeer.documentId||peer.sourceUrl!==priorPeer.sourceUrl
        ||peer.tabNavigationVersion!==priorPeer.tabNavigationVersion))return finish({status:'superseded'});
      results.splice(0,2,...repeated);
      const latest=await chrome.storage.local.get(['enabled','collectorCommandId','eventTabId','spotTabId']);
      if(Date.now()>=expiresAt||!currentCollectorSession(latest,state,request,epoch)||request.cycleId!==lastSocketCycle)return finish({status:'superseded'});
      for(let i=0;i<results.length;i++)if(initialNavigation[i]!==(tabNavigationVersions.get(state[i===0?'eventTabId':'spotTabId'])||0)){
        diagnostics[i===0?'event':'spot'].result='document_changed';return finish({status:'superseded'});
      }
    }
    let captured=globalThis.Acquisition?.pair(results[0],results[1],request,Date.now())||{status:'unavailable'};
    if(captured.status==='skewed'&&expiresAt-Date.now()>=500){
      const index=Date.parse(results[0].readAt)<Date.parse(results[1].readAt)?0:1,prior=results[index];
      diagnostics.rereadRole=index===0?'event':'spot';
      const refreshed=await fetchInputs([diagnostics.rereadRole],1000,'refreshMs');
      if(!await stillCurrent())return finish({status:'superseded'});
      network[index]=refreshed[0];
      const repeated=await captureRole(index===0?'event':'spot');
      if(repeated&&repeated.documentId===prior.documentId&&repeated.sourceUrl===prior.sourceUrl
        &&repeated.tabNavigationVersion===prior.tabNavigationVersion)results[index]=repeated;
      else results[index]=null;
      const latest=await chrome.storage.local.get(['enabled','collectorCommandId','eventTabId','spotTabId']);
      if(Date.now()>=expiresAt||!currentCollectorSession(latest,state,request,epoch)||request.cycleId!==lastSocketCycle)return finish({status:'superseded'});
      for(let i=0;i<results.length;i++)if(results[i]&&results[i].tabNavigationVersion!==(tabNavigationVersions.get(state[i===0?'eventTabId':'spotTabId'])||0))results[i]=null;
      captured=globalThis.Acquisition?.pair(results[0],results[1],request,Date.now())||{status:'unavailable'};
    }
    if(stalledSpotUrl)await recoverStalledSpot(results[0]);
    diagnostics.status=captured.status;
    if(captured.status==='paired'){
      const saved=await saveObservation({observation:captured.observation,pairedSpot:captured.spot,collectorCommandId:state.collectorCommandId,epoch,captureOwner:request.captureOwner,
        expiresAt,eventIndex:results[0].eventIndex,
        navigationVersion:results[0].tabNavigationVersion,spotTabId:state.spotTabId,spotNavigationVersion:results[1].tabNavigationVersion},{tab:{id:state.eventTabId}});
      if(saved.status!=='finding_current_market')return finish(saved);
      diagnostics.status=saved.status;
    }
    const result=results[1];
    const spot=result?.kind==='spot'&&result.status==='captured'&&result.generation===request.generation
      &&result.cycleId===request.cycleId&&typeof result.documentId==='string'&&result.documentId
      ?PublicRecords.sanitizeSpot(result.spot,observationMaxAge):null;
    const tab=spot?await chrome.tabs.get(state.spotTabId).catch(()=>null):null;
    const latest=await chrome.storage.local.get(['enabled','collectorCommandId','eventTabId','spotTabId','spot']);
    if(epoch!==connectionEpoch||request.generation!==connectionGeneration||request.cycleId!==lastSocketCycle
      ||!captureAlive(request.captureOwner)
      ||!latest.enabled||latest.collectorCommandId!==state.collectorCommandId
      ||latest.eventTabId!==state.eventTabId||latest.spotTabId!==state.spotTabId||Date.now()>=expiresAt)return finish({status:'superseded'});
    const priorRead=Date.parse(latest.spot?.lastReadAt||latest.spot?.observedAt);
    const fresh=spot&&typeof tab?.url==='string'&&tab.url.split('?')[0]===result.sourceUrl&&!tab.frozen&&!tab.discarded
      &&result.tabNavigationVersion===(tabNavigationVersions.get(state.spotTabId)||0)
      &&spot.observedAt===result.readAt&&spot.lastReadAt===result.readAt
      &&PublicRecords.sourceFresh(spot,Date.now(),observationMaxAge)&&(!Number.isFinite(priorRead)||Date.parse(result.readAt)>priorRead);
    const saved=await publishObservedState({collectorReadyCommandId:null,...(fresh?{spot}:{})},request.captureOwner,
      ()=>captureAlive(request.captureOwner)&&request.cycleId===lastSocketCycle);
    if(fresh&&saved&&captureAlive(request.captureOwner)&&request.cycleId===lastSocketCycle)queueRecord({type:'spot',at:spot.observedAt,spot});
    return finish({status:diagnostics.status});
  }finally{
    if(captureAlive(request.captureOwner))void chrome.storage.local.set({acquisitionDiagnostics:diagnostics}).catch(()=>{});
  }
}
const observerMonotonic=()=>globalThis.performance?.now?.()??Date.now();
function socketStalled(watch){
  const idle=watch?.cadenceConfirmed&&watch.intervalSeconds===null;
  return watch&&(watch.socket.readyState>=2||!idle&&observerMonotonic()-watch.lastCollect>=15000+(watch.intervalSeconds??0)*1000);
}
async function syncObserverSampling(watch){
  const revision=++watch.cadenceRevision;
  watch.cadenceConfirmed=false;
  const state=await chrome.storage.local.get('intervalSeconds').catch(()=>null);
  if(watch!==observerWatch||watch.socket.readyState!==1||revision!==watch.cadenceRevision)return;
  const saved=state&&state.intervalSeconds===undefined?1:state?.intervalSeconds;
  watch.desiredInterval=PublicRecords.observationFreshnessMs(saved)===null?null:saved;
  watch.lastCollect=observerMonotonic();
  try{watch.socket.send(JSON.stringify({type:'sampling_interval',intervalSeconds:watch.desiredInterval,revision}));}
  catch{watch.socket.close();}
}
function discardStalledSocket(watch){
  watch.retire();
  try{watch.socket.close();}catch{}
}
async function checkObserverConnection(){
  // The companion keeps the independently configured schedule while Jev is idle.
  // A browser can retain a dead OPEN or CONNECTING handle without firing close.
  const watch=observerWatch;
  if(!socketStalled(watch)&&companionReady()){connectObserver();return;}
  if(observerBoot&&!await observerBoot)return;
  const version=collectorBindingVersion,epoch=connectionEpoch;
  const state=await chrome.storage.local.get(['enabled','collectorCommandId','collectorActivationPending']);
  if(version!==collectorBindingVersion||epoch!==connectionEpoch||watch!==observerWatch)return;
  const observerCommand=state.enabled===true&&state.collectorActivationPending==null?state.collectorCommandId:null;
  if(watch){
    if(!socketStalled(watch)||!companionStartup?.canRecover?.(observerCommand))return;
    discardStalledSocket(watch);
  }
  const currentEpoch=connectionEpoch;
  const stillCurrent=()=>version===collectorBindingVersion&&currentEpoch===connectionEpoch&&!observerSocket;
  await ensureCompanion({refresh:!!watch,observerCommand,stillCurrent});
}
function connectObserver(verifiedNow=false){
  if(!companionReady()){void ensureCompanion();return;}
  // A fresh explicit verification can replace a stale socket even before
  // the first collection. It never needs a second native readiness request.
  if(observerWatch?.socket.readyState>=2||verifiedNow&&socketStalled(observerWatch))discardStalledSocket(observerWatch);
  if(typeof WebSocket==='undefined'||!observerInstanceId||observerSocket)return;
  const socket=new WebSocket('ws://127.0.0.1:8765/observer',['pmai-observer-v1','instance-'+observerInstanceId]);observerSocket=socket;
  const epoch=++connectionEpoch;connectionGeneration=null;lastSocketCycle=-1;
  const watch=observerWatch={socket,lastCollect:observerMonotonic(),retire:null,cadenceRevision:0,cadenceConfirmed:false,intervalSeconds:null};
  socket.onopen=()=>{
    if(epoch!==connectionEpoch)return;
    void chrome.storage.local.set({observerConnection:{status:'connected',at:new Date().toISOString()}}).catch(()=>{});
    if(socket.protocol==='pmai-observer-v1')void syncObserverSampling(watch);
  };
  socket.onmessage=event=>{
    let message;try{message=JSON.parse(event.data);}catch{return;}
    if(epoch!==connectionEpoch||typeof message?.generation!=='string'||message.generation.length>100
      ||connectionGeneration&&message.generation!==connectionGeneration)return;
    if(message.type==='sampling_interval'){
      if(!watch.cadenceRevision||message.revision!==watch.cadenceRevision||message.intervalSeconds!==watch.desiredInterval)return;
      connectionGeneration=message.generation;
      if(watch.pausedForInterval&&message.intervalSeconds!==null)watch.requiredCaptureAt=Date.now();
      watch.pausedForInterval=message.intervalSeconds===null;
      watch.cadenceConfirmed=true;watch.intervalSeconds=message.intervalSeconds;
      void chrome.storage.local.set({observerConnection:{status:'connected',at:new Date().toISOString(),
        generation:message.generation,intervalSeconds:watch.intervalSeconds}}).catch(()=>{});
      return;
    }
    if(message.type!=='collect'||!Number.isSafeInteger(message.cycleId)||message.cycleId<0)return;
    const age=Date.now()-Date.parse(message.at);
    if(!(age>=0&&age<5000)||message.cycleId<=lastSocketCycle)return;
    watch.lastCollect=observerMonotonic();
    connectionGeneration=message.generation;lastSocketCycle=message.cycleId;
    if(watch.cadenceRevision){
      if(!watch.cadenceConfirmed||watch.intervalSeconds===null){
        socket.send(JSON.stringify({type:'cycle',generation:message.generation,cycleId:message.cycleId,status:'unavailable'}));
        return;
      }
      message.intervalSeconds=watch.intervalSeconds;message.cadenceRevision=watch.cadenceRevision;
    }
    observerRunCanRecover=message.safety?.observerInstanceId===observerInstanceId
      &&(message.jevRunning===true||message.safety?.dataRecoveryEligible===true);
    const recoveryGrace=message.safety?.state==='syncing'&&(message.safety.boundaryGrace===true||message.safety.acquisitionGrace===true)&&!message.safety.incidentId;
    const sourceRecovery=message.safety?.acquisitionGrace===true||message.safety?.dataRecoveryEligible===true;
    if(sourceRecovery&&(['armed','submitting'].includes(autoSession?.status().state)||autoSession?.status().recoveryPending))autoSession.pauseRecovery();
    else if((message.jevRunning!==true||message.safety?.ready!==true&&!recoveryGrace)
      &&(['armed','submitting'].includes(autoSession?.status().state)||autoSession?.status().recoveryPending))autoSession.disarm('source_or_safety_paused');
    if(typeof message.jevRunning==='boolean')void chrome.storage.local.set({jevRunning:message.jevRunning,
      safetyState:['stopped','syncing','healthy','paused'].includes(message.safety?.state)?message.safety.state:'paused'}).catch(()=>{});
    const checkId=message.jevRunning===true&&workflow?.status()?.manualEntryCheckId;
    void collectPaired(message,epoch).catch(()=>({status:'unavailable'})).then(async result=>{
      const automatic=autoSession?.status()?.state;
      const automaticState=['disarmed','armed','submitting','paused','completed'].includes(automatic)?automatic:null;
      if(epoch===connectionEpoch&&socket.readyState===1)socket.send(JSON.stringify({type:'cycle',generation:message.generation,cycleId:message.cycleId,status:result.status,
        diagnostics:{...result.diagnostics,automaticState,...(workflow?{workflow:observerWorkflowStatus()}: {})}}));
      if(epoch===connectionEpoch)await workflow?.refresh();
      // Only the accepted pair can trigger this check. A status poll must never enqueue
      // itself behind refresh, or reuse a check from another countdown.
      if(checkId&&result.status==='received'&&epoch===connectionEpoch&&message.cycleId===lastSocketCycle){
        const proof=entryMarketProof(await chrome.storage.local.get(entryMarketKeys).catch(()=>({})));
        const pair=proof?.observation.acquisition;
        if(pair?.generation===message.generation&&pair.cycleId===message.cycleId
          &&message.cycleId===lastSocketCycle&&epoch===connectionEpoch
          &&workflow.status().manualEntryCheckId===checkId)void workflow.recheckBuy(checkId,proof.binding.roundKey);
      }
      // During a public rollover no current order can be prepared. Wait for proof before
      // asking the automatic session to interpret the ledger's deliberately unscoped read.
      const priorRun=entryEvidenceRun;
      if(priorRun?.mode==='auto'&&message.safety?.ready===true&&message.jevRunning===true
        &&!entryMarketProof(await chrome.storage.local.get(entryMarketKeys).catch(()=>({}))))return;
      if(epoch===connectionEpoch&&!manualPriorOrderScope()&&message.safety?.ready===true&&message.jevRunning===true
        &&(autoSession?.status().state==='armed'||autoSession?.status().recoveryPending))void autoSession.tick();
    });
  };
  watch.retire=()=>{
    if(epoch!==connectionEpoch)return;
    connectionEpoch++;observerSocket=null;observerWatch=null;connectionGeneration=null;
    if(pairOwner)releaseCapture(pairOwner);
    if(['armed','submitting'].includes(autoSession?.status().state)||autoSession?.status().recoveryPending){
      if(observerRunCanRecover)autoSession.pauseRecovery();else autoSession.disarm('observer_disconnected');
    }
    void chrome.storage.local.set({collectorReadyCommandId:null,jevRunning:false,observerConnection:{status:'disconnected',at:new Date().toISOString()}}).catch(()=>{});
    return true;
  };
  socket.onclose=()=>{if(watch.retire())void ensureCompanion({refresh:true});};
  socket.onerror=()=>socket.close();
}
// Change the build label with each reviewed local package. A verified marker
// must name this exact worker as its predecessor. An ordinary wake has no grant.
const observerWorkerBuild='pmai-20261230-1';
let updateChecking=false;
function cycleLabel(o,at){
  const start=Date.parse(o?.window?.start),end=Date.parse(o?.window?.end);
  if(!Number.isFinite(start)||start%900000!==0||end!==start+900000||start>at||at>=end+60000
    ||!o?.terms||o.conflicts?.length||!o.roundKey||!o.exchangeContractId||!Market.publicEventUrl(o.sourceUrl)
    ||Market.roundKey(o.window,o.threshold,o.sourceUrl)!==o.roundKey)return null;
  const day=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',month:'long',day:'numeric',year:'numeric'}).format(start);
  const parsed=Market.windowUtc(day,o.title);
  return parsed?.start===o.window.start&&parsed.end===o.window.end
    ?{day,title:o.title,start:o.window.start,end:o.window.end,roundKey:o.roundKey,instrument:o.exchangeContractId}:null;
}
function updateIdle(){
  const w=workflow?.status();
  return !!w&&['stopped','completed','paused'].includes(w.state)&&!w.stopPending&&!w.recoveryPending
    &&!pendingWorkflowStart&&!observerStartTask&&!automaticArmPending&&!workingBudgetSavePending
    &&automaticStatus().state==='disarmed'&&!entryEvidenceRun&&!manualContinuationRun&&!autoContinuationRun
    &&![...privateRequests].some(r=>financialCommand(r.event));
}
async function reloadReceipt(){
  const response=await fetch('http://127.0.0.1:8765/extension-update',
    {cache:'no-store',credentials:'omit',redirect:'error',signal:AbortSignal.timeout(2000)});
  if(!response.ok)return null;
  const r=(await response.json())?.update;
  return r&&typeof r.nonce==='string'&&r.nonce.length===36&&r.instanceId&&Date.parse(r.verifiedAt)<=Date.now()
    &&Date.now()<Date.parse(r.expiresAt)&&Date.parse(r.expiresAt)-Date.parse(r.verifiedAt)===3600000?r:null;
}
async function checkCycleUpdate(){
  const at=Date.now(),epoch=updateEpoch,mutation=lastTicketMutation;
  if(updateChecking||!chrome.runtime.reload||!chrome.storage.session||at%900000>=60000||!updateIdle())return;
  updateChecking=true;
  const valid=()=>epoch===updateEpoch&&mutation===lastTicketMutation&&at<=Date.now()
    &&Date.now()-at<5000&&Date.now()%900000<60000&&updateIdle();
  try{
    const r=await reloadReceipt();
    if(!r||r.fromBuild!==observerWorkerBuild||r.toBuild===observerWorkerBuild||!valid())return;
    const keys=['enabled','collectorCommandId','eventTabId','spotTabId','observation','cycleReloadNonce'];
    const state=await chrome.storage.local.get(keys);
    if(state.cycleReloadNonce===r.nonce||!valid())return;
    const cycle=state.enabled===true?cycleLabel(state.observation,at):null;
    if(typeof state.enabled!=='boolean'||state.enabled&&(!cycle||!Number.isSafeInteger(state.collectorCommandId)
      ||!Number.isInteger(state.eventTabId)||!Number.isInteger(state.spotTabId)||state.eventTabId===state.spotTabId))return;
    const confirm=await reloadReceipt();
    if(!valid()||confirm?.nonce!==r.nonce||confirm.fromBuild!==r.fromBuild||confirm.instanceId!==r.instanceId||confirm.toBuild!==r.toBuild)return;
    // Persist one-shot public observation intent only. Never restore Jev or an order from storage.
    const handoff=cycle?{at,cycle,nonce:r.nonce,instanceId:r.instanceId,toBuild:r.toBuild,
      eventTabId:state.eventTabId,spotTabId:state.spotTabId,commandId:state.collectorCommandId}:null;
    await chrome.storage.local.set({cycleReloadNonce:r.nonce,cycleReloadHandoff:handoff});
    const fresh=await chrome.storage.local.get(keys);
    if(!valid()||fresh.cycleReloadNonce!==r.nonce||keys.slice(0,4).some(k=>fresh[k]!==state[k])
      ||cycle&&JSON.stringify(cycleLabel(fresh.observation,at))!==JSON.stringify(cycle)){
      await chrome.storage.local.set({cycleReloadHandoff:null});return;
    }
    chrome.runtime.reload();
  }finally{updateChecking=false;}
}
async function resumeUpdatedObserver(details){
  const epoch=updateEpoch;
  if(details?.reason!=='update'||!observerBoot||!await observerBoot)return;
  const state=await chrome.storage.local.get(['cycleReloadHandoff','cycleReloadNonce','enabled','eventTabId','spotTabId','observation','collectorCommandId']);
  const h=state.cycleReloadHandoff;
  if(!h)return;
  await chrome.storage.local.set({cycleReloadHandoff:null});
  const valid=()=>epoch===updateEpoch&&Date.now()>=h.at&&Date.now()-h.at<90000;
  if(!valid()||!h.cycle||state.enabled!==false||state.cycleReloadNonce!==h.nonce||h.toBuild!==observerWorkerBuild
    ||h.eventTabId!==state.eventTabId||h.spotTabId!==state.spotTabId||!(h.commandId<state.collectorCommandId)
    ||JSON.stringify(cycleLabel(state.observation,h.at))!==JSON.stringify(h.cycle))return;
  const r=await reloadReceipt();
  if(!valid()||!updateIdle()||r?.nonce!==h.nonce||r.instanceId!==h.instanceId||r.toBuild!==observerWorkerBuild)return;
  const [event,spot]=await Promise.all([collectorTab(h.eventTabId),collectorTab(h.spotTabId)]);
  if(!valid()||!updateIdle()||event?.pendingUrl||spot?.pendingUrl||!roleUrl('spot',spot?.url)
    ||!Market.publicEventUrl(event?.url)||event.url.split('?')[0]!==state.observation.sourceUrl
    ||![h.cycle.title,h.cycle.title+' | Robinhood'].includes(event.title))return;
  // Public startup requires a new pair with current terms. Saved prices never satisfy it.
  await startObserver(valid,{...h,bootId:state.collectorCommandId});
}

chrome.alarms?.onAlarm?.addListener(alarm=>{
  if(alarm.name==='predict-history-due'){void checkPredictHistory(true).catch(()=>{});return;}
  if(alarm.name!=='observer-reconnect')return;
  void checkCycleUpdate().catch(()=>{});
  void checkObserverConnection().catch(()=>{});void workflow?.refresh();
  if(!activityRead)void checkPredictHistory(true).then(maybeReadAccountHistory).catch(()=>{});
});
if(chrome.alarms?.create)Promise.resolve(chrome.alarms.create('observer-reconnect',{periodInMinutes:0.5})).catch(()=>{});
connectObserver();

const receiptDiagnostics=new Set(['review_still_visible','review_quantity_error','review_gone','receipt_id_unverified','receipt_fields_unverified']);
const pauseDeadline=Symbol('pause deadline');
let lastTicketMutation=0;
const readUnavailable=()=>({status:{kind:'UNKNOWN',reason:'private_read_unavailable'}});
async function ownedAutoRolloverProof(record,reply){
  const hold=record.autoHoldCandidate;
  if(!hold||!record.dispatched||reply?.order?.kind!=='UNKNOWN'||reply.order.reason!=='own_submission_unresolved'
    ||reply.executionBook?.currentRound?.roundKey!==hold.roundKey)return null;
  const current=()=>!record.roleInvalidated&&record.autoDispatchEpoch===ownEpoch
    &&record.autoNavigationVersion===tabNavigationVersions.get(record.tabId)
    &&autoSession?.status().state==='submitting'&&workflow?.status().mode==='auto'&&workflow.status().state==='running'
    &&Date.now()<Date.parse(hold.windowEnd);
  const matching=state=>{
    const proof=entryMarketProof(state);
    return current()&&proof&&state.eventTabId===record.tabId&&state.collectorCommandId===record.collectorCommandId
      &&proof.binding.roundKey===hold.roundKey&&proof.binding.contractFingerprint===record.ownReview.binding.contractFingerprint
      &&proof.observation.window.start===hold.windowStart&&proof.observation.window.end===hold.windowEnd?proof:null;
  };
  if(!current())return null;
  const market=matching(await chrome.storage.local.get(entryMarketKeys));
  if(!market||await ownExecution.heldAutoRunForMarket(hold,market)!==hold.runId)return null;
  const after=matching(await chrome.storage.local.get(entryMarketKeys));
  if(!after||after.observation.acquisition.generation!==market.observation.acquisition.generation
    ||!samePublicContract(market.identity,after.identity))return null;
  workflow.retainFinalAutoHold?.({...hold,reviewId:record.ownReview.id,documentId:record.ownReview.binding.documentId,
    tabId:record.tabId,collectorCommandId:record.collectorCommandId});
  return hold;
}
async function manualBuyProblem(target,executionBook,review=null){
  if(!target||!['YES','NO'].includes(target.side))return 'proposal_changed';
  try{
    const provider=await workflowProvider();
    const state=await chrome.storage.local.get(['workflowPreferences','observation','observationBinding','spot','orderSizing',
      'enabled','jevRunning','safetyState','eventTabId','collectorCommandId','collectorReadyCommandId']);
    const run=workflow?.status(),observation=state.observation,binding=state.observationBinding,at=Date.now();
    if(run?.state!=='running'||run.mode!=='manual'||run.stopPending||run.recoveryPending)return 'workflow_stopped';
    if(provider.running!==true||provider.safety?.ready!==true||!state.enabled||state.jevRunning!==true||state.safetyState!=='healthy')
      return 'waiting_for_fresh_data';
    if(state.eventTabId!==target.tabId||state.collectorCommandId!==target.collectorCommandId
      ||state.collectorReadyCommandId!==state.collectorCommandId||binding?.eventTabId!==target.tabId
      ||binding?.collectorCommandId!==target.collectorCommandId||binding?.sourceUrl!==target.sourceUrl
      ||binding?.roundKey!==target.roundKey||observation?.roundKey!==target.roundKey||observation.sourceUrl!==target.sourceUrl
      ||PublicRecords.contractFingerprint(observation)!==target.contractFingerprint)return 'current_market_unverified';
    if(!Number.isFinite(target.validFrom)||!Number.isFinite(target.validUntil)||at<target.validFrom||at>=target.validUntil)
      return 'proposal_expired';
    const minRating=state.workflowPreferences?.limits?.minRating??run.limits?.minRating;
    if(!Number.isInteger(minRating)||minRating<1||minRating>10)return 'entry_threshold_invalid';
    const {sides}=AutoPolicy.buildScenarios({forecast:provider.lastForecast,observation,spot:state.spot,running:true,
      position:{state:'none'},entryMode:'manual',orderSizing:state.orderSizing,
      settlementFeeCents:provider.settings?.decisionCosts?.settlementFeeCents,executionBook},at);
    const current=sides[target.side].find(p=>p.action==='BUY');
    if(!current?.publicInputsReady||!Number.isInteger(current.strength))return 'forecast_unavailable_or_changed';
    if(!(current.entryTradingNetCents>0))return 'entry_edge_not_positive';
    if(current.strength<minRating)return 'strength_below_entry_threshold';
    if(current.id!==target.id||current.quantity!==target.quantity||current.limits?.recommendedCents!==target.limits?.recommendedCents
      ||current.bidCents!==target.bidCents||current.askCents!==target.askCents||current.strength!==target.strength
      ||current.probability!==target.probability||current.exitFeeReserveCents!==target.exitFeeReserveCents
      ||current.probabilityRatio?.numerator!==target.probabilityRatio?.numerator
      ||current.probabilityRatio?.denominator!==target.probabilityRatio?.denominator)return 'proposal_changed';
    if(!review)return null;
    if(review.verified!==true||review.proposalId!==current.id||review.side!==current.side
      ||review.quantity!==current.quantity||review.limitCents!==current.limits?.recommendedCents)return 'review_changed';
    return Proposals.reviewedEntryProblem(current,review,minRating);
  }catch{return 'forecast_unavailable_or_changed';}
}
const privateNoClick=reason=>({order:{kind:'PAUSED',reason,noClickConfirmed:true}});
function requestPrivate(message,manualUi=false,onPauseFailure,onPauseDispatch,registerCommitAbort){
  const fenceGeneration=ratingsGeneration;
  if(financialCommand(message.event)&&manualObservation?.observationCurrent())
    return Promise.resolve({status:{kind:'PAUSED',reason:'native_order_pending'}});
  if(message.event==='COMMIT'&&workingBudgetSavePending)return Promise.resolve({status:{kind:'PAUSED',reason:'working_budget_save_pending'}});
  if(financialCommand(message.event)&&ratingsHold())return Promise.resolve(ratingsLocked());
  const read=message.event==='READ';
  if(read){
    const pending=[...privateRequests];
    if(pending.some(record=>['PAUSE','OFF'].includes(record.event)))
      return Promise.resolve({status:{kind:'PAUSED',reason:'native_pause_pending'}});
    if(pending.some(record=>['PREPARE','PREPARE_CANCEL','COMMIT'].includes(record.event)
      &&!record.terminal&&Date.now()<(record.replyUntil??record.expiresAt)))
      return Promise.resolve({status:{kind:'PAUSED',reason:'native_order_pending'}});
  }
  message={...message,commandId:privateRelaySequence=Math.max(privateRelaySequence+1,Date.now())};
  if(!read)lastTicketMutation=message.commandId;
  if(['PAUSE','OFF','CANCEL'].includes(message.event))revokeOwnExecution();
  return new Promise(reply=>{
    const preparing=['PREPARE','PREPARE_CANCEL'].includes(message.event),manual=['PREPARE','PREPARE_CANCEL','COMMIT'].includes(message.event),pausing=['PAUSE','OFF'].includes(message.event);
    const record={event:message.event,commandId:message.commandId,tabId:null,terminal:false,entryAuthority:message.entryAuthority||message.proposal?.entryAuthority,
      entry:entryAction(message.proposal)&&['ARM','UPDATE','PREPARE'].includes(message.event)
        ||['ARM','UPDATE'].includes(message.event)&&message.proposal?.mode==='BUY',expiresAt:Math.min(Date.now()+(preparing?8000:manual||pausing?2000:1000),Number.isFinite(message.expiresAt)?message.expiresAt:Infinity)};
    let endManualRouting;
    const manualRouting=manual?new Promise(resolve=>{endManualRouting=resolve;}):null;
    const checkManualRouting=()=>{
      if(manual&&(record.terminal||Date.now()>=record.expiresAt))throw pauseDeadline;
    };
    if(['PAUSE','OFF','ARM','PREPARE','PREPARE_CANCEL'].includes(message.event))for(const pending of privateRequests){
      if(pending.event!=='READ'&&pending.tabId!==null&&pending.commandId<record.commandId)
        void chrome.tabs.sendMessage(pending.tabId,{type:'privateTicket',event:'CANCEL',commandId:pending.commandId}).catch(()=>{});
    }
    privateRequests.add(record);
    const readObsolete=()=>read&&(record.roleInvalidated||record.commandId<lastTicketMutation||Date.now()>=record.expiresAt);
    const obsoleteRead=()=>{
      const unavailable=readUnavailable();
      if(record.roleInvalidated||Date.now()>=record.expiresAt)return unavailable;
      const current=privateRounds.get(record.originalObservation?.roundKey);
      // Keep the current reservation visible without returning or retaining the stale native snapshot.
      return current?.commandId>record.commandId&&current.order?.kind==='SUBMITTING'
        ?{status:{kind:'PAUSED',reason:'native_order_pending'},order:current.order}:unavailable;
    };
    const publish=value=>{endManualRouting?.();privateRequests.delete(record);reply(value);};
    let commitPhase='routing';
    if(message.event==='COMMIT')registerCommitAbort?.(()=>{
      if(commitPhase!=='routing'||record.terminal||record.roleInvalidated||record.dispatched||Date.now()>=record.expiresAt)return false;
      commitPhase='canceled';
      record.terminal=true;
      publish({order:{kind:'PAUSED',reason:'source_recovery_wait',noClickConfirmed:true}});
      return true;
    });
    async function cancel(pauseFailure){
      if(read)return readUnavailable();
      if(record.submissionReserved){
        const previous=privateRounds.get(record.roundKey);
        if(previous){previous.version++;previous.order={...previous.order,kind:'UNKNOWN',reason:'previous_document_submission_unresolved'};}
        return {order:previous?.order||{kind:'UNKNOWN',reason:'submission_response_lost'},status:{kind:'UNKNOWN',reason:'submission_response_lost'}};
      }
      if(manual&&!record.dispatched){
        const paused={kind:'PAUSED',reason:'request_timeout'};
        return {status:paused,order:paused};
      }
      if(record.tabId===null)return {status:{kind:'UNKNOWN',reason:'ticket_timeout_stop_unconfirmed'}};
      try{
        const result=await messageDeadline(chrome.tabs.sendMessage(record.tabId,{type:'privateTicket',event:'CANCEL',commandId:record.commandId}),500,pauseFailure?pauseDeadline:undefined);
        const hasStatus=result?.status&&typeof result.status==='object';
        if(pauseFailure)pauseFailure.cancel=hasStatus?'replied':'unverified';
        return hasStatus?{status:result.status,...(result.order?{order:result.order}:{})}:{status:{kind:'UNKNOWN',reason:'ticket_timeout_stop_unconfirmed'},order:{kind:'UNKNOWN',reason:'request_outcome_unconfirmed'}};
      }catch(error){
        if(pauseFailure)pauseFailure.cancel=error===pauseDeadline?'deadline':'rejected';
        return {status:{kind:'UNKNOWN',reason:'ticket_timeout_stop_unconfirmed'}};
      }
    }
    let pauseStage='state_lookup';
    const routing=Promise.resolve().then(async()=>{
      if(financialCommand(message.event)){
        await ratingsFenceBoot;
        checkManualRouting();
        if(ratingsHold()||ratingsGeneration!==fenceGeneration)return ratingsLocked();
      }
      const state=await chrome.storage.local.get(['eventTabId','enabled','observation','orderSizing','collectorCommandId','observedEntryMarket']);
      record.observedEntryMarket=state.observedEntryMarket;
      if(pausing&&record.terminal)return;
      if(readObsolete())return readUnavailable();
      checkManualRouting();
      const p=message.proposal;
      if(['ARM','UPDATE','PREPARE'].includes(message.event)&&p&&(p.mode==='BUY'&&['CLOSE','HOLD','CANCEL'].includes(p.action)||p.mode==='CLOSE'&&['BUY','BUY_MORE'].includes(p.action)))return entryPaused();
      if(!Number.isInteger(state.eventTabId))return {status:{kind:'OFF',reason:'owned_event_tab_unavailable'}};
      record.tabId=state.eventTabId;record.originalObservation=state.observation;
      record.collectorCommandId=state.collectorCommandId;
      let executionBook=pausing?null:await ownBook(state.observation,read?record:null).catch(ownUnavailable);
      checkManualRouting();
      if(['PREPARE','PREPARE_CANCEL','COMMIT'].includes(message.event)){
        await workflow?.refresh();
        const publicState=await chrome.storage.local.get('observation');
        const prior=privateRounds.get(publicState.observation?.roundKey);
        if(privateCapacityBlocked&&message.proposal?.eligibilityScope!=='app-owned-entry'
          &&!(message.event==='COMMIT'&&prior?.order?.review?.eligibilityScope==='app-owned-entry'))return {order:{kind:'PAUSED',reason:'private_history_capacity'},status:{kind:'PAUSED',reason:'private_history_capacity'}};
        if(prior?.order?.reason==='previous_document_submission_unresolved')return {order:prior.order,status:{kind:'UNKNOWN',reason:prior.order.reason}};
        if(message.event==='PREPARE'){
          await workflow?.refresh();
          const failure=workflow?.check(message.proposal);if(failure)return {order:{kind:'PAUSED',reason:failure},status:{kind:'PAUSED',reason:failure}};
          if(message.proposal?.action==='BUY'&&ownExecution&&message.proposal.eligibilityScope!=='app-owned-entry')return {order:{kind:'PAUSED',reason:'app_entry_scope_required'}};
          if(message.proposal?.action==='BUY'&&sameMarketEntry(prior,record.observedEntryMarket,publicState.observation))
            return {order:{kind:'PAUSED',reason:'current_entry_already_attempted'}};
        }
      }
      pauseStage='tab_lookup';
      const tab=await chrome.tabs.get(state.eventTabId);
      if(pausing&&record.terminal)return;
      if(readObsolete())return readUnavailable();
      checkManualRouting();
      if(!/^https:\/\/robinhood\.com\/events\/[A-Za-z0-9-]+(?:\?|$)/.test(tab.url||'')
        &&!(pausing&&/^https:\/\/robinhood\.com\/prediction-markets(?:[/?#]|$)/.test(tab.url||'')))return {status:{kind:'PAUSED',reason:'owned_event_tab_changed'}};
      if(Date.now()>=record.expiresAt){if(pausing)throw pauseDeadline;return cancel();}
      if(manualUi&&message.event==='PREPARE'&&p?.action==='BUY'){
        const problem=await manualBuyProblem(p,executionBook);
        checkManualRouting();
        if(problem)return privateNoClick(problem);
      }
      if(message.event==='COMMIT'){
        const publicState=await chrome.storage.local.get('observation'),prior=privateRounds.get(publicState.observation?.roundKey);
        checkManualRouting();
        if(prior?.order?.kind!=='REVIEW_READY'||prior.order.review?.id!==message.reviewId)return {order:unresolvedOrder(prior?.order)?prior.order:{kind:'PAUSED',reason:'review_not_current'}};
        if(prior.order.review.action==='BUY'&&sameMarketEntry(prior,record.observedEntryMarket,publicState.observation))
          return {order:{kind:'PAUSED',reason:'current_entry_already_attempted',noClickConfirmed:true}};
        const autoBuy=!manualUi&&prior.order.review.action==='BUY'&&executionBook?.activeRun?.mode==='auto';
        const autoEntryRatingChanged=async()=>{
          const {workflowPreferences}=await chrome.storage.local.get('workflowPreferences');
          const active=autoSession?.status().limits?.minRating,saved=savedAutoEntryRating(workflowPreferences);
          return active!==message.entryMinRating||saved!==null&&saved!==message.entryMinRating;
        };
        const ratingChanged={order:{kind:'PAUSED',reason:'entry_threshold_changed',noClickConfirmed:true}};
        if(autoBuy&&await autoEntryRatingChanged())return ratingChanged;
        const manualBuy=manualUi&&prior.order.review.action==='BUY',manualTarget=manualBuy?prior.manualBuy:null;
        if(manualBuy){
          const problem=await manualBuyProblem(manualTarget,executionBook,prior.order.review);
          checkManualRouting();
          if(prior.manualBuy!==manualTarget||prior.order?.kind!=='REVIEW_READY'||prior.order.review?.id!==message.reviewId)
            return privateNoClick('review_not_current');
          prior.manualBuy=null;
          if(problem)return privateNoClick(problem);
        }
        if(entryAction(prior.order.review)){
          record.expiresAt=Math.min(record.expiresAt,entryExpiry(publicState.observation?.window?.end),entryExpiry(workflow?.status().deadline));
          checkManualRouting();
          record.entry=true;record.entryAuthority=prior.entryAuthority?.reviewId===message.reviewId?prior.entryAuthority.stamp:null;
        }
        // From this point on the workflow or journal can hold a reservation.
        commitPhase='reserving';
        if(prior.order.review?.action!=='CANCEL'){
          const failure=workflow?.reserve(prior.order.review,publicState.observation?.window?.end);
          if(failure)return {order:{kind:'PAUSED',reason:failure},status:{kind:'PAUSED',reason:failure}};
        }
        if(record.entry&&!entryCurrent(record.entryAuthority,publicState.observation.roundKey)){
          workflow?.releaseReview(message.reviewId);
          const reply=entryPaused();
          return {...reply,order:{...reply.order,noClickConfirmed:true}};
        }
        if(prior.order.review.action==='BUY'&&ownExecution){
          const review=prior.order.review,epoch=ownEpoch,nav=tabNavigationVersions.get(state.eventTabId)||0,issuedAt=Date.now();
          if(review.eligibilityScope!=='app-owned-entry'||executionBook.state!=='ready'||!executionBook.activeRun)throw Error('own_entry_unverified');
          const scopedEntry=executionBook.priorMarketSubmissionHeld===true||executionBook.historicalAccounting===true;
          const entryMarket=scopedEntry?await currentRunEntryMarket(publicState.observation):null;
          checkManualRouting();
          if(scopedEntry&&(!entryMarket||executionBook.activeRun.runId!==entryEvidenceRun?.runId))throw Error('own_entry_unverified');
          const auto=executionBook.activeRun.mode==='auto';
          const lossLimit=()=>autoSession?.status().limits?.maxLossCents??autoSession?.status().limits?.maxSpendCents;
          const maxLossCents=auto?lossLimit():undefined;
          const autoCommitCurrent=()=>!auto||!manualUi&&workflow?.status().mode==='auto'
            &&autoSession?.status().state==='submitting'&&entryEvidenceRun?.runId===executionBook.activeRun?.runId
            &&Number.isSafeInteger(maxLossCents)&&maxLossCents>0&&lossLimit()===maxLossCents;
          if(!autoCommitCurrent()){
            workflow?.releaseReview(message.reviewId);
            return {order:{kind:'PAUSED',reason:'loss_budget_unverified',noClickConfirmed:true}};
          }
          const stillBound=()=>!record.terminal&&epoch===ownEpoch&&(tabNavigationVersions.get(state.eventTabId)||0)===nav&&Date.now()>=issuedAt
            &&entryCurrent(record.entryAuthority,publicState.observation.roundKey)&&workflow?.status().state==='running'
            &&workflow.status().stopPending===false&&workflow.status().recoveryPending===false&&!record.roleInvalidated;
          const isCurrent=()=>Date.now()<record.expiresAt&&stillBound()&&(record.dispatched||autoCommitCurrent());
          if(manualUi&&executionBook.activeRun.mode==='manual'){
            record.observeUntil=Math.min(issuedAt+60000,Date.parse(publicState.observation.window.end));
            record.observationCurrent=()=>Date.now()<record.observeUntil&&lastTicketMutation===record.commandId
              &&stillBound()&&workflow.status().mode==='manual';
          }
          record.completionCurrent=isCurrent;
          if(manualUi!==auto)record.receiptDiagnosticCurrent=()=>isCurrent()
            &&workflow.status().mode===(auto?'auto':'manual')&&autoCommitCurrent();
          const binding={...review.binding,generation:record.commandId};
          record.ownPool=executionBook.profileScope;record.ownReview=review;
          try{
            record.ownPermit=await ownExecution.reserveForCommit(review,{runId:executionBook.activeRun.runId,attemptId:'attempt-'+crypto.randomUUID(),
              adapterId:'native-ticket-v1',submitRequestId:'submit-'+crypto.randomUUID(),quantitySettingsFingerprint:OrderSizing.fingerprint(state.orderSizing),binding,
              marketWindow:publicState.observation.window,expiresAt:record.expiresAt,isCurrent,
              observeUntil:record.observeUntil,observationCurrent:record.observationCurrent,
              ...(auto?{maxLossCents}:{}),...(entryMarket?{entryMarket}:{})});
          }catch(error){
            if(!['loss_limit_reached','loss_budget_unverified'].includes(error.message))throw error;
            workflow?.releaseReview(message.reviewId);
            return {order:{kind:'PAUSED',reason:error.message,noClickConfirmed:true}};
          }
          checkManualRouting();
          const latest=await chrome.storage.local.get(['eventTabId','collectorCommandId','observation','enabled','jevRunning','safetyState']);
          if(!isCurrent()||latest.eventTabId!==state.eventTabId||latest.collectorCommandId!==state.collectorCommandId||latest.enabled!==true||latest.jevRunning!==true
            ||latest.safetyState!=='healthy'||PublicRecords.contractFingerprint(latest.observation)!==review.binding.contractFingerprint)throw Error('own_execution_revoked');
          executionBook=await ownBook(latest.observation);
          const dispatchMarket=entryMarket?await currentRunEntryMarket(latest.observation):null;
          if(auto&&!await ownExecution.confirmAutoLossPermit(record.ownPermit)){
            if(record.dispatched||!await ownExecution.releaseUnclaimedAutoLossPermit(record.ownPermit))throw Error('own_execution_revoked');
            record.ownPermit=null;
            workflow?.releaseReview(message.reviewId);
            return {order:{kind:'PAUSED',reason:'loss_budget_unverified',noClickConfirmed:true}};
          }
          if(autoBuy&&await autoEntryRatingChanged()){
            if(!await ownExecution.releaseUnclaimedAutoLossPermit(record.ownPermit))throw Error('own_execution_revoked');
            record.ownPermit=null;
            workflow?.releaseReview(message.reviewId);
            return ratingChanged;
          }
          if(manualBuy){
            const problem=await manualBuyProblem(manualTarget,executionBook,review);
            if(problem){
              if(!await ownExecution.releaseUnclaimedManualPermit(record.ownPermit))throw Error('own_execution_revoked');
              record.ownPermit=null;
              workflow?.releaseReview(message.reviewId);
              return privateNoClick(problem);
            }
          }
          checkManualRouting();
          if(entryMarket&&(!dispatchMarket||!samePublicContract(dispatchMarket.identity,entryMarket.identity)
            ||dispatchMarket.observation.acquisition.generation!==entryMarket.observation.acquisition.generation
            ||!(executionBook.priorMarketSubmissionHeld===true||executionBook.historicalAccounting===true)
            ||executionBook.activeRun?.runId!==entryEvidenceRun?.runId)
            ||!isCurrent()||!ownExecution.claimPermit(record.ownPermit))throw Error('own_execution_revoked');
          record.ownStartedAt=Date.now();
          record.ownTransport={...record.ownPermit,reviewFingerprint:review.fingerprint,action:review.action,side:review.side,quantity:review.quantity,
            limitCents:review.limitCents,feesCents:review.feesCents,issuedAt:record.ownStartedAt,...(record.observeUntil?{observeUntil:record.observeUntil}:{})};
          if(!manualUi&&executionBook.activeRun?.mode==='auto'&&workflow.status().mode==='auto'&&autoSession?.status().state==='submitting'){
            record.autoDispatchEpoch=epoch;
            record.autoNavigationVersion=tabNavigationVersions.get(state.eventTabId);
            record.autoHoldCandidate={attemptId:record.ownPermit.attemptId,ledgerId:record.ownPermit.ledgerId,runId:executionBook.activeRun.runId,
              roundKey:review.binding.roundKey,windowStart:publicState.observation.window.start,windowEnd:publicState.observation.window.end,
              reviewFingerprint:review.fingerprint};
          }
        }
        record.roundKey=publicState.observation.roundKey;record.submissionReserved=true;
        prior.version++;prior.order={...prior.order,kind:'SUBMITTING',reason:null};prior.commandId=record.commandId;
      }
      if(record.entry&&!entryCurrent(record.entryAuthority,record.roundKey||state.observation?.roundKey))return entryPaused();
      if(financialCommand(message.event)&&(ratingsHold()||ratingsGeneration!==fenceGeneration))return ratingsLocked();
      const receiptTimeout=pausing?Math.max(0,record.expiresAt-Date.now()):preparing?8500:manual?2500:1500;
      if(pausing&&receiptTimeout===0)throw pauseDeadline;
      checkManualRouting();
      record.dispatched=true;
      if(manualUi&&record.ownPermit&&executionBook.activeRun?.mode==='manual'){
        const {attemptId,ledgerId,reviewId,binding}=record.ownPermit;
        workflow.retainManualDispatch?.({attemptId,ledgerId,reviewId,runId:executionBook.activeRun.runId,
          reviewFingerprint:record.ownReview.fingerprint,windowEnd:record.originalObservation.window.end,
          roundKey:binding.roundKey,sourceUrl:binding.sourceUrl,contractFingerprint:binding.contractFingerprint,
          tabId:binding.tabId,documentId:binding.documentId,collectorCommandId:binding.collectorCommandId});
      }
      if(pausing)onPauseDispatch?.({tabId:state.eventTabId,collectorCommandId:state.collectorCommandId,commandId:message.commandId,
        bindingVersion:collectorBindingVersion,navigationVersion:tabNavigationVersions.get(state.eventTabId),
        sentAt:Date.now(),expiresAt:record.expiresAt});
      if(manual)record.replyUntil=Date.now()+receiptTimeout;
      endManualRouting?.();
      if(message.event==='READ'&&ownExecution){record.ownReadTargets=(executionBook.readTargets||[]).filter(target=>target.roundKey===state.observation?.roundKey
        &&target.contractFingerprint===PublicRecords.contractFingerprint(state.observation)&&target.sourceUrl===state.observation?.sourceUrl);
        record.ownReadRequest='read-'+crypto.randomUUID();record.ownStartedAt=Date.now();}
      if(executionBook?.activeRun?.mode==='auto'&&executionBook.activeRun.closedAt===null
        &&(read||!manualUi&&['PREPARE','COMMIT'].includes(message.event))){
        const auto=autoSession?.status(),run=workflow?.status(),runId=executionBook.activeRun.runId;
        if(entryEvidenceRun?.mode==='auto'&&entryEvidenceRun.runId===runId&&run?.state==='running'&&run.mode==='auto'
          &&!run.stopPending&&!run.recoveryPending&&!auto?.recoveryPending&&['armed','submitting'].includes(auto?.state)
          &&Number.isSafeInteger(auto.limits?.minRating)){
          executionBook={...executionBook,autoEntry:{mode:'auto',runId,minRating:auto.limits.minRating}};
        }
      }
      pauseStage='delivery';
      const response=chrome.tabs.sendMessage(state.eventTabId,{type:'privateTicket',event:message.event,
        commandId:message.commandId,proposal:message.proposal,reviewId:message.reviewId,orderId:message.orderId,tabId:state.eventTabId,expiresAt:record.expiresAt,
        ...(ownExecution?{executionBook,ownPermit:record.ownTransport,...(record.ownReadTargets?{ownReadTargets:record.ownReadTargets}: {})}: {})});
      return pausing?response:messageDeadline(response,receiptTimeout);
    });
    const remaining=Math.max(0,record.expiresAt-Date.now());
    // Routing must settle by the original dispatch deadline. Once sent, retain the existing receipt wait.
    const outcome=pausing?messageDeadline(routing,remaining,pauseDeadline)
      :manual?Promise.race([routing,messageDeadline(manualRouting,remaining,pauseDeadline).then(()=>routing)]):routing;
    outcome.catch(error=>{
      if(commitPhase==='canceled')return;
      if(pausing||manual)record.terminal=true;
      if(!onPauseFailure)return cancel();
      const route={stage:pauseStage,failure:error===pauseDeadline?'deadline':'rejected',cancel:'no_target'};
      return cancel(route).then(response=>{onPauseFailure(route);return response;});
    }).then(async response=>{
      if(commitPhase==='canceled')return;
      const {receiptDiagnostic,ownedRolloverHold,...value}=response||{};
      if(pausing)record.terminal=true;
      if(readObsolete()||read&&value?.status?.reason==='private_read_unavailable')return publish(obsoleteRead());
      if(record.roleInvalidated){const stopped=record.submissionReserved?await cancel():{status:{kind:'PAUSED',reason:'observer_tab_changed'},order:{kind:'PAUSED',reason:'observer_tab_changed'}};
        return publish(record.ownPermit?await ownPrivateResponse(stopped,record):stopped);}
      const owned=ownExecution&&!pausing?await ownPrivateResponse(value,record):value;
      if(readObsolete())return publish(obsoleteRead());
      const retained=retainPrivateReply(owned,record.commandId,record.originalObservation,record.observedEntryMarket);
      // A single public contract identity survives worker or sidebar restarts.
      // It cannot prove a receipt or match a later quarter. Retry a failed write
      // on the next read while retaining the in-memory duplicate guard.
      const marker=observedEntryMarker;
      if(marker&&marker!==record.observedEntryMarket&&retained?.snapshot?.binding?.contractFingerprint===marker
        &&Date.now()<Date.parse(record.originalObservation.window?.end)){
        try{await chrome.storage.local.set({observedEntryMarket:marker});}catch{}
        if(readObsolete())return publish(obsoleteRead());
      }
      if(message.event==='PREPARE'&&record.entry&&record.dispatched&&retained?.order?.kind==='REVIEW_READY'){
        const prior=privateRounds.get(retained.snapshot?.binding?.roundKey);
        if(prior?.commandId===record.commandId&&prior.order.review?.id===retained.order.review.id){
          prior.entryAuthority={reviewId:retained.order.review.id,stamp:record.entryAuthority};
          prior.manualBuy=manualUi&&message.proposal?.action==='BUY'?message.proposal:null;
        }
      }
      // App entry reservations require affirmative no-click evidence; PAUSED alone is not a receipt.
      if(message.event==='COMMIT'&&record.submissionReserved&&retained?.order?.kind==='PAUSED'
        &&(!record.ownPermit||retained.order.noClickConfirmed===true)){
        workflow?.releaseReview(message.reviewId,{noClick:!record.dispatched||retained.order.noClickConfirmed===true});
      }
      if(retained?.snapshot){
        syncOwnedBuyAnalysis(retained.executionBook,record.originalObservation);
        void workflow?.observePrivate(retained.snapshot,undefined,retained.order);
        void chrome.storage.local.get('observation').then(publicState=>workflow?.observePrivate(retained.snapshot,publicState.observation?.window?.end,retained.order,publicState.observation,{allowBudgetComplete:message.event==='READ'})).catch(()=>{});
      }
      const autoHold=retained?.order===owned?.order?await ownedAutoRolloverProof(record,retained).catch(()=>null):null;
      const native=value.order?.nativeOutcome,review=value.order?.review,permit=record.ownPermit;
      const showDiagnostic=receiptDiagnostics.has(receiptDiagnostic)&&record.dispatched&&permit
        &&record.commandId===lastTicketMutation&&record.receiptDiagnosticCurrent?.()
        &&value.order?.kind==='UNKNOWN'&&native?.clicked===true&&!native.receipt&&!native.completion
        &&Number.isSafeInteger(native.observedAt)&&Number.isSafeInteger(native.receivedAt)
        &&record.ownStartedAt<=native.observedAt&&native.observedAt<=native.receivedAt&&native.receivedAt<=Date.now()
        &&review?.id===permit.reviewId&&review.fingerprint===record.ownReview.fingerprint
        &&sameObservationBinding(value.snapshot?.binding,permit)
        &&retained?.order===owned?.order&&retained.order?.kind==='UNKNOWN'&&retained.order.reason==='own_submission_unresolved';
      const responseWithHold=autoHold?{...retained,ownedRolloverHold:autoHold}:retained;
      publish(showDiagnostic?{...responseWithHold,order:{...retained.order,receiptDiagnostic}}:responseWithHold);
    }).finally(()=>{
      endManualRouting?.();privateRequests.delete(record);
      if(message.event==='COMMIT'&&record.dispatched){
        // Observe only. Never repeat COMMIT, including when its reply was lost.
        const after=()=>void checkPredictHistory(true).catch(()=>{});
        if(historyTask)historyTask.then(after,after);else after();
      }
    });
  });
}

const predictHistoryRequests=new Map();
// Account history is private reporting evidence. Never write these rows to the
// order ledger, send them to the companion or treat them as a permit to trade.
const activityKey='verifiedPredictActivity';
const activityFreshMs=900000;
let activityRevision=0,payoutProjection=null;
let activityRead=null,activityRetryAt=0;
// Let order-specific checks and post-close reloads run first. Only use an
// inactive observer-owned document. Never claim the user's account page.
async function maybeReadAccountHistory(result){
  if(!['history_checked','no_known_receipts','history_terms_unverified','history_tab_required'].includes(result?.status)
    ||typeof globalThis.OwnExecution?.mergePredictActivity!=='function'||!chrome.storage.session
    ||activityRead||historyTask||Date.now()<activityRetryAt)return;
  const state=await chrome.storage.local.get(['enabled','collectorCommandId','collectorReadyCommandId',activityKey,'cyclePublicOnly']);
  if(state.cyclePublicOnly||!state.enabled||!state.collectorCommandId||state.collectorReadyCommandId!==state.collectorCommandId)return;
  const last=state[activityKey],age=Date.now()-last?.checkedAt;
  if(age>=0&&age<(last.reachedCutoff&&last.latestCovered&&!last.unverified?activityFreshMs:120000))return;
  activityRetryAt=Date.now()+120000;
  return backfillPredictActivity();
}
function samePrivateHistory(a,b){
  if(a===b)return true;
  if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return false;
  const keys=Object.keys(a);
  return keys.length===Object.keys(b).length&&keys.every(k=>Object.hasOwn(b,k)&&samePrivateHistory(a[k],b[k]));
}
// Keep old records for reconciliation. A complete pass must corroborate
// both legs of a market before it can renew that market's reporting status.
// Store only missing quarter keys, never a second copy of the private rows.
function omittedHistoryMarkets(saved,activity,batch,coveredFrom){
  const missingFills=saved?.omitted??[],missingPayouts=saved?.missingPayouts??[];
  if(![missingFills,missingPayouts].every(keys=>Array.isArray(keys)&&keys.every(t=>Number.isSafeInteger(t)&&t>0&&t%900000===0)))return null;
  if(!saved?.activity||coveredFrom===null)return {missingFills,missingPayouts};
  const scan=OwnExecution.mergePredictActivity(null,batch);
  if(!scan)return null;
  // Check fills by quarter and payouts by settlement time. A delayed payout
  // can be in scope while its verified purchase is outside the traversal.
  const counts=new Map(),unseenFills=new Set(missingFills),unseenPayouts=new Set(missingPayouts);
  for(const row of scan.fills){
    const start=Date.parse(row.marketWindow.start);
    counts.set(start,(counts.get(start)??0)+1);
  }
  for(const row of activity.fills){
    const start=Date.parse(row.marketWindow.start);
    if(start+900000<=coveredFrom)continue;
    const count=counts.get(start)??0;
    if(!count)unseenFills.add(start);
    else {unseenFills.delete(start);counts.set(start,count-1);}
  }
  const seen=new Set(scan.payouts.map(row=>Date.parse(row.marketWindow.start)));
  for(const row of activity.payouts){
    if(row.settledAt<coveredFrom)continue;
    const start=Date.parse(row.marketWindow.start);
    if(seen.has(start))unseenPayouts.delete(start);
    else unseenPayouts.add(start);
  }
  return {missingFills:[...unseenFills],missingPayouts:[...unseenPayouts]};
}
function activityView(saved,owner,includeIntervals=true){
  if(saved===undefined&&includeIntervals)return {status:'history_not_read',intervals:globalThis.OwnExecution?.emptyIntervals?.()};
  if(!saved?.activity||owner?.schema!=='app-owned-enrollment/v1'
    ||saved.activity.ledgerId!==owner.ledgerId||saved.activity.profileScope!==owner.profileScope)
    return {status:'history_not_read'};
  const {checkedAt,reachedCutoff,unverified,exhausted=false,latestCovered=false}=saved;
  const now=Date.now();
  if(!Number.isSafeInteger(checkedAt)||checkedAt<=0||checkedAt>now||!Number.isSafeInteger(unverified)||unverified<0
    ||[reachedCutoff,exhausted,latestCovered].some(flag=>typeof flag!=='boolean'))return {status:'history_unverified'};
  const keys=[saved.omitted??[],saved.missingPayouts??[]];
  if(!keys.every(list=>Array.isArray(list)&&list.every(t=>Number.isSafeInteger(t)&&t>0&&t<=checkedAt&&t%900000===0)))
    return {status:'history_unverified'};
  const omitted=[...new Set(keys.flat())];
  const skip=new Set(omitted),eligible=row=>!skip.has(Date.parse(row?.marketWindow?.start));
  const activity=saved.activity;
  if(skip.size&&(!Array.isArray(activity.fills)||!Array.isArray(activity.payouts)))return {status:'history_unverified'};
  const options=includeIntervals?{complete:exhausted&&!unverified&&!skip.size,excluded:skip}:null;
  const report=OwnExecution.predictActivityReport(skip.size?{...activity,
    fills:activity.fills.filter(eligible),payouts:activity.payouts.filter(eligible)}:activity,now,checkedAt,skip.size?null:options);
  if(!report)return {status:'history_unverified'};
  // A disputed exit must not free a place for the 101st entry in that interval.
  const intervals=skip.size&&options?OwnExecution.predictActivityReport(activity,now,checkedAt,options)?.intervals:report.intervals;
  const {recent,latest}=report;
  const recentOmitted=omitted.filter(start=>start+900000>now-14*86400000).length;
  const relevant=new Set(omitted.filter(start=>exhausted||latest.settled<100||start>=latest.oldestStart));
  if(skip.size)for(const payout of activity.payouts){
    const start=Date.parse(payout?.marketWindow?.start);
    if(skip.has(start)&&payout.settledAt>=latest.oldestStart)relevant.add(start);
  }
  const missing=relevant.size;
  const complete=!missing&&(exhausted||latestCovered&&reachedCutoff&&latest.settled===100)
    &&!unverified&&!latest.conflicts&&!latest.ambiguous&&!latest.unmatchedPayouts&&!latest.unmatchedSells;
  return {...recent,checkedAt,reachedCutoff,unverified,exhausted,omitted:recentOmitted,...(intervals?{intervals}:{}),
    latest:{...latest,checkedAt,unverified,complete,omitted:missing},
    status:reachedCutoff&&!recentOmitted&&!unverified&&!recent.conflicts&&!recent.ambiguous?'history_range_read':'history_partial'};
}
async function predictActivityStatus(includeIntervals=true){
  const saved=await chrome.storage.local.get([activityKey,ownEnrollmentKey]);
  return activityView(saved[activityKey],saved[ownEnrollmentKey],includeIntervals);
}
async function forecastPayouts(){
  const revision=activityRevision;
  let now=Date.now();
  // Keep only aggregates between captures. The 14-day cutoff can move without a storage change.
  if(!payoutProjection||now<payoutProjection.at||now>=payoutProjection.until){
    const view=await predictActivityStatus(false);
    now=Date.now();
    if(revision!==activityRevision||!view.latest||now<view.checkedAt||now-view.checkedAt>=activityFreshMs)return null;
    const counts=({wins,losses},complete)=>({wins,losses,coverage:complete?'complete':'partial'});
    const {checkedAt}=view;
    const until=Math.min(checkedAt+activityFreshMs,view.oldestAt?view.oldestAt+14*86400000+1:Infinity,now+30000);
    const summary={checkedAt,last14Days:counts(view,view.status==='history_range_read'),
      latest100:counts(view.latest,view.latest.complete)};
    payoutProjection={at:now,until,summary};
  }
  return payoutProjection.summary;
}
function backfillPredictActivity(){
  if(activityRead)return activityRead;
  activityRead=scanPredictActivity().catch(()=>({status:'history_unavailable'})).finally(()=>{activityRead=null;});
  return activityRead;
}
// Only retain references to rows verified during this traversal. The merged
// archive may also contain earlier evidence that this pass has not seen.
function activityIndices(rows,stored){
  const byTime=new Map();
  for(const [index,row] of stored.entries()){
    const time=row.filledAt??row.settledAt;
    if(!byTime.has(time))byTime.set(time,[]);
    byTime.get(time).push(index);
  }
  return rows.flatMap(row=>byTime.get(row.filledAt??row.settledAt)
    ?.find(i=>samePrivateHistory(row,stored[i]))??[]);
}
function resumeActivity(prior,saved,scope){
  const activity=saved?.activity;
  if(!prior||!activity||!samePrivateHistory(prior.scope,scope)||prior.checkedAt!==saved.checkedAt
    ||activity.ledgerId!==scope.ledgerId||activity.profileScope!==scope.profileScope
    ||!Number.isSafeInteger(prior.checkedAt)||Date.now()<prior.checkedAt||Date.now()-prior.checkedAt>=20*60000
    ||!Number.isSafeInteger(prior.cursor)||prior.cursor<1||prior.cursor>=4096
    ||typeof prior.restarted!=='boolean'||typeof prior.reachedCutoff!=='boolean'
    ||saved.exhausted||saved.latestCovered||saved.reachedCutoff
    ||!Number.isSafeInteger(prior.unverified)||prior.unverified<0||prior.unverified<saved.unverified
    ||![prior.documentId,prior.previousHistoryRequest].every(s=>typeof s==='string'&&s.length>0&&s.length<=128)
    ||!['fills','payouts'].every(k=>Array.isArray(prior[k])&&Array.isArray(activity[k])
      &&prior[k].every(i=>Number.isSafeInteger(i)&&i>=0&&i<activity[k].length))
    ||prior.fills.length+prior.payouts.length+prior.unverified!==prior.cursor)return {};
  return {...prior,fills:prior.fills.map(i=>activity.fills[i]),payouts:prior.payouts.map(i=>activity.payouts[i])};
}
async function scanPredictActivity(){
  const epoch=observerStartEpoch,version=collectorBindingVersion;
  const quiet=()=>epoch===observerStartEpoch&&version===collectorBindingVersion&&!historyTask
    &&![...privateRequests].some(r=>r.event==='COMMIT')&&autoSession?.status().state!=='submitting';
  const fail={status:'history_unverified'};
  const keys=['enabled','collectorCommandId',ownEnrollmentKey];
  const saved=await chrome.storage.local.get([...keys,activityKey]);
  const owner=saved[ownEnrollmentKey],command=saved.collectorCommandId;
  if(!saved.enabled||!Number.isSafeInteger(command)||command<1)return {status:'inactive'};
  if(!owner||owner.schema!=='app-owned-enrollment/v1'||!owner.ledgerId||!owner.profileScope)return {status:'ledger_unavailable'};
  if(!quiet())return {status:'submission_pending'};
  const session=chrome.storage.session;
  if(!session)return fail;
  const target=await resolveHistoryTab(command,quiet,null);
  if(!target?.dedicated)return {status:'history_tab_required'};
  const {id,windowId}=target.tab;
  if(target.created){
    for(let i=0;i<8&&quiet();i++){
      await new Promise(resolve=>setTimeout(resolve,1000));
      const state=await session.get(['dedicatedHistoryId','offeredHistory']);
      if(state.offeredHistory!==command||state.dedicatedHistoryId!==id||!quiet())return fail;
      const opened=await chrome.tabs.get(id);
      if(opened.active)return fail;
      if(i>=4&&opened.status==='complete'&&!opened.pendingUrl)break;
      if(i===7)return {status:'history_opening'};
    }
  }
  const navigation=tabNavigationVersions.get(id)||0;
  async function safe(){
    if(!quiet())return false;
    const [state,tab,authority,inWindow]=await Promise.all([chrome.storage.local.get(keys),chrome.tabs.get(id),
      session.get(['dedicatedHistoryId','offeredHistory','predictHistoryReload']),sameHistoryWindow(target.eventTabId,windowId)]);
    const reload=authority.predictHistoryReload;
    if(reload!=null&&(!Number.isSafeInteger(reload.tabId)||reload.tabId<0||reload.tabId===id))return false;
    return inWindow&&quiet()&&authority.dedicatedHistoryId===id&&authority.offeredHistory===command
      &&state.enabled===true&&state.collectorCommandId===command&&state[ownEnrollmentKey]?.ledgerId===owner.ledgerId
      &&state[ownEnrollmentKey].profileScope===owner.profileScope&&navigation===(tabNavigationVersions.get(id)||0)
      &&tab.id===id&&tab.active===false&&historyTabReady(tab,windowId);
  }
  // Worker counters reset on suspension. The observer command, owner, tab,
  // pinned document and content script's prefix check survive a worker restart.
  const scope={id,command,ledgerId:owner.ledgerId,profileScope:owner.profileScope};
  const {activityContinuation:prior}=await session.get('activityContinuation');
  if(!await safe())return fail;
  if(prior)await session.set({activityContinuation:null});
  let {fills=[],payouts=[],documentId=null,unverified=0,reachedCutoff=false,checkedAt,
    cursor=0,previousHistoryRequest=null,restarted=false}=resumeActivity(prior,saved[activityKey],scope);
  if(target.documentId&&documentId&&documentId!==target.documentId)return fail;
  documentId??=target.documentId??null;
  let exhausted=false,latestCovered=false,more=false,oldestCovered=null;
  let nextDepthCheck=200;
  const input=()=>({ledgerId:owner.ledgerId,profileScope:owner.profileScope,
    observedAt:checkedAt,historicalFills:fills,historicalPayouts:payouts});
  const deadline=Date.now()+20000;
  // Keep the request budget across restarts. Replaying an anonymous card
  // within one merge would turn a single trade into ambiguous evidence.
  for(let request=0;request<512;request++){
    if(!await safe())return fail;
    const requestId=crypto.randomUUID(),start=Date.now();
    const pending=new Promise((resolve,reject)=>{
      predictHistoryRequests.set(requestId,{tabId:id,url:predictHistoryUrl,resolve});
      chrome.tabs.sendMessage(id,{type:'predictHistoryRead',requestId,orderIds:[],readHistoricalFills:true,
        expandHistorical:true,includeOlder:true,historyCursor:cursor,previousHistoryRequest},
        {frameId:0,...(documentId?{documentId}:{})}).catch(reject);
    });
    let receipt;
    try{receipt=await messageDeadline(pending,3500);}
    finally{predictHistoryRequests.delete(requestId);}
    if(!await safe())return fail;
    const {result,receivedAt}=receipt;
    if(!receipt.documentId||documentId&&documentId!==receipt.documentId||result?.requestId!==requestId
      ||!Number.isSafeInteger(result.observedAt)||!Number.isSafeInteger(receivedAt)
      ||result.observedAt<start||receivedAt<result.observedAt||receivedAt>Date.now()||Date.now()-start>=5000)return fail;
    documentId=receipt.documentId;
    if(request===0&&!target.documentId)await session.set({dedicatedHistoryDocument:{id,windowId,documentId}});
    const {historicalFills,historicalPayouts,historyPage:p}=result;
    if(!Array.isArray(historicalFills)||!Array.isArray(historicalPayouts)||historicalFills.length+historicalPayouts.length>1
      ||!p||!['advanced','rendered','waiting','exhausted','incomplete','changed'].includes(p.pagination)
      ||!Number.isSafeInteger(p.unverified)||p.unverified<0||p.unverified>1||typeof p.reachedCutoff!=='boolean'
      ||p.unverified+historicalFills.length+historicalPayouts.length>1
      ||!p.reachedCutoff&&!p.unverified&&!historicalFills.length&&!historicalPayouts.length
        &&['rendered','advanced','waiting'].includes(p.pagination)
      ||p.nextCursor!==(['advanced','rendered','waiting'].includes(p.pagination)?cursor+1:null))return fail;
    more=false;
    if(p.retryCursor===true){
      if(!cursor||p.pagination!=='incomplete'||p.reachedCutoff||p.cutoffQuarter!==undefined
        ||p.unverified||historicalFills.length||historicalPayouts.length)return fail;
      previousHistoryRequest=requestId;
      more=true;
      break;
    }
    if(p.pagination==='changed'){
      if(p.reachedCutoff||p.cutoffQuarter!==undefined||p.unverified||historicalFills.length||historicalPayouts.length)return fail;
      if(restarted||request===511||Date.now()>=deadline){
        if(!cursor)return fail;
        reachedCutoff=false;
        break;
      }
      restarted=true;
      nextDepthCheck=200;
      fills.length=payouts.length=cursor=unverified=0;
      reachedCutoff=false;
      previousHistoryRequest=null;
      continue;
    }
    const at=historicalFills[0]?.filledAt??historicalPayouts[0]?.settledAt;
    if(p.cutoffQuarter!==undefined||p.reachedCutoff!==(Number.isSafeInteger(at)&&at<result.observedAt-14*86400000))return fail;
    fills.push(...historicalFills);payouts.push(...historicalPayouts);
    unverified+=p.unverified;
    checkedAt=result.observedAt;
    exhausted=p.pagination==='exhausted';
    reachedCutoff||=p.reachedCutoff||exhausted;
    if(exhausted){latestCovered=true;break;}
    if(reachedCutoff&&Number.isSafeInteger(at)&&fills.length+payouts.length>=nextDepthCheck
      &&typeof OwnExecution.predictActivityReport==='function'){
      // Use just this traversal for depth. Old cached pairs cannot prove
      // that the current page actually covered the 100th settlement.
      const scan=OwnExecution.mergePredictActivity(null,input());
      if(!scan)return fail;
      const latest=OwnExecution.predictActivityReport(scan,checkedAt)?.latest;
      if(latest?.settled===100&&Number.isSafeInteger(latest.oldestStart)&&at<latest.oldestStart){
        latestCovered=true;
        oldestCovered=latest.oldestStart;
        break;
      }
      nextDepthCheck=fills.length+payouts.length+Math.max(1,100-(latest?.settled??0));
    }
    if(p.nextCursor===null)break;
    cursor=p.nextCursor;
    previousHistoryRequest=requestId;
    more=cursor<4096;
    if(!more||Date.now()>=deadline)break;
  }
  const activity=OwnExecution.mergePredictActivity(saved[activityKey]?.activity,input());
  if(!activity||!await safe())return fail;
  const recentFrom=checkedAt-14*86400000;
  const coveredFrom=unverified||more?null:exhausted?0:reachedCutoff?Math.min(recentFrom,oldestCovered??recentFrom):null;
  const omitted=omittedHistoryMarkets(saved[activityKey],activity,input(),coveredFrom);
  if(!omitted)return fail;
  const {missingFills,missingPayouts}=omitted;
  const next={activity,checkedAt,reachedCutoff:reachedCutoff&&!more,unverified,exhausted,latestCovered,
    ...(missingFills.length?{omitted:missingFills}:{}),...(missingPayouts.length?{missingPayouts}:{})};
  try{
    await chrome.storage.local.set({[activityKey]:next});
    const read=(await chrome.storage.local.get(activityKey))[activityKey];
    if(!samePrivateHistory(read,next))return {status:'history_save_failed'};
  }catch{return {status:'history_save_failed'};}
  if(!await safe())return fail;
  if(more){
    const fillRefs=activityIndices(fills,activity.fills),payoutRefs=activityIndices(payouts,activity.payouts);
    await session.set({activityContinuation:{scope,documentId,cursor,previousHistoryRequest,
      fills:fillRefs,payouts:payoutRefs,unverified:cursor-fillRefs.length-payoutRefs.length,
      reachedCutoff,checkedAt,restarted}});
  }
  return activityView(next,owner);
}
async function readPredictHistory(){
  return checkPredictHistory(false);
}
let historyTask=null;
const predictHistoryUrl='https://robinhood.com/account/history?type=eventContracts';
// Remember an already offered tab for this observation command. Closing it
// must not cause a new tab every 30 seconds or on the next worker wake.
let offeredHistory=null,historyOpening=false;
// Derive work from durable execution windows. A missed alarm is recovered by
// the ordinary observer heartbeat or a fresh Start, including after a restart.
function historySchedule(ends,now){
  const quarter=900000;
  const deadlines=(ends||[]).map(end=>Date.parse(end)+300000).filter(Number.isSafeInteger);
  const first=Math.min(...deadlines);
  if(!Number.isFinite(first))return null;
  const due=now<first?null:first+Math.floor((now-first)/quarter)*quarter;
  const when=due===null?first:due+quarter;
  if(chrome.alarms?.create)void Promise.resolve(chrome.alarms.create('predict-history-due',{when})).catch(()=>{});
  return due;
}
function releaseHistoryTab(id){
  const session=chrome.storage.session;
  if(session)void session.get('dedicatedHistoryId').then(state=>{
    if(state.dedicatedHistoryId===id)return session.set({dedicatedHistoryId:null,dedicatedHistoryDocument:null});
  }).catch(()=>{});
}
function historyPage(tab){
  return [tab.url,tab.pendingUrl].some(url=>/^https:\/\/robinhood\.com\/account\/history\/?(?:[?#]|$)/.test(url));
}
function historyTabReady(tab,windowId){
  return Number.isInteger(tab.id)&&tab.id>=0&&tab.windowId===windowId&&tab.incognito===false
    &&tab.url===predictHistoryUrl&&tab.status==='complete'&&!tab.pendingUrl&&!tab.discarded&&!tab.frozen;
}
async function sameHistoryWindow(eventTabId,windowId){
  const [state,event]=await Promise.all([chrome.storage.local.get(['eventTabId']),chrome.tabs.get(eventTabId)]);
  return state.eventTabId===eventTabId&&event.id===eventTabId&&event.incognito===false&&event.windowId===windowId;
}
async function renewHistoryTab(tab,authority,commandId,eventTabId,current){
  const {id,windowId}=tab,{documentId}=authority.dedicatedHistoryDocument;
  const [before,inWindow]=await Promise.all([chrome.tabs.get(id),sameHistoryWindow(eventTabId,windowId)]);
  if(!inWindow||!current()||before.id!==id||before.active!==false||!historyTabReady(before,windowId))return false;
  const requestId=crypto.randomUUID(),start=Date.now(),navigation=tabNavigationVersions.get(id);
  const pending=new Promise((resolve,reject)=>{
    predictHistoryRequests.set(requestId,{tabId:id,url:predictHistoryUrl,resolve});
    chrome.tabs.sendMessage(id,{type:'predictHistoryRead',requestId,orderIds:[],checkRefresh:true},
      {frameId:0,documentId}).catch(reject);
  });
  try{
    const proof=await messageDeadline(pending,2000),result=proof.result;
    if(proof.documentId!==documentId||result?.requestId!==requestId||result.readSafe!==true||result.refreshSafe!==true
      ||!Number.isSafeInteger(result.observedAt)||!Number.isSafeInteger(proof.receivedAt)
      ||result.observedAt<start||proof.receivedAt<result.observedAt||proof.receivedAt>Date.now()||Date.now()-start>=5000)return false;
    const session=chrome.storage.session;
    const [latest,state,owner,stillInWindow]=await Promise.all([chrome.tabs.get(id),chrome.storage.local.get(['enabled','collectorCommandId']),
      session.get(['dedicatedHistoryId','dedicatedHistoryDocument','offeredHistory']),sameHistoryWindow(eventTabId,windowId)]);
    if(!stillInWindow||!current()||state.enabled!==true||state.collectorCommandId!==commandId
      ||latest.id!==id||latest.active!==false||!historyTabReady(latest,windowId)||tabNavigationVersions.get(id)!==navigation
      ||owner.offeredHistory!==authority.offeredHistory||owner.dedicatedHistoryId!==id
      ||owner.dedicatedHistoryDocument?.documentId!==documentId)return false;
    await session.set({offeredHistory:commandId});
    return true;
  }catch{return false;}
  finally{predictHistoryRequests.delete(requestId);}
}
async function resolveHistoryTab(commandId,current,due){
  const {eventTabId}=await chrome.storage.local.get(['eventTabId']);
  if(!Number.isInteger(eventTabId)||!current())return null;
  const event=await chrome.tabs.get(eventTabId),windowId=event.windowId;
  if(event.id!==eventTabId||event.incognito!==false||!Number.isInteger(windowId)||windowId<0)return null;
  const session=chrome.storage.session;
  // Pending navigations may still have a different committed URL. A different
  // History filter blocks creation but never authorizes a receipt read.
  const matches=(await chrome.tabs.query({windowId})).filter(historyPage);
  const authority=await session?.get(['offeredHistory','dedicatedHistoryId','dedicatedHistoryDocument','predictHistoryReload']);
  if(!current()||historyOpening)return null;
  if(matches.length){
    const [tab]=matches;
    if(matches.length!==1||!historyTabReady(tab,windowId))return null;
    const binding=authority?.dedicatedHistoryDocument,previous=authority?.predictHistoryReload;
    const pinned=binding?.id===tab.id&&binding.windowId===windowId&&typeof binding.documentId==='string'&&binding.documentId.length>0;
    const dedicated=commandId!==null&&authority?.dedicatedHistoryId===tab.id&&tab.active===false
      &&(authority.offeredHistory===commandId||pinned&&Number.isSafeInteger(authority.offeredHistory)
        &&authority.offeredHistory>0&&authority.offeredHistory<commandId&&await renewHistoryTab(tab,authority,commandId,eventTabId,current));
    return {tab,eventTabId,dedicated,previous,documentId:dedicated&&pinned&&previous?.tabId!==tab.id?binding.documentId:null};
  }
  if(commandId===null||authority?.offeredHistory===commandId||offeredHistory===commandId||!chrome.tabs.create)return null;
  historyOpening=true;
  try{
    const state=await chrome.storage.local.get(['enabled','collectorCommandId','eventTabId']);
    if(!current()||state.enabled!==true||state.collectorCommandId!==commandId||state.eventTabId!==eventTabId)return null;
    const existing=await chrome.tabs.query({url:'https://robinhood.com/account/history*'});
    if(existing.some(tab=>!tab.url&&!tab.pendingUrl||historyPage(tab))||!await sameHistoryWindow(eventTabId,windowId)||!current())return null;
    const tab=await chrome.tabs.create({url:predictHistoryUrl,active:false,windowId});
    offeredHistory=commandId;
    const dedicated=!!session&&Number.isInteger(tab?.id)&&tab.id>=0&&tab.windowId===windowId&&tab.incognito===false&&tab.active===false;
    if(session)await session.set({offeredHistory:commandId,dedicatedHistoryId:dedicated?tab.id:null,dedicatedHistoryDocument:null,
      ...(dedicated&&due!==null?{predictHistoryReload:{due,tabId:tab.id,documentId:null}}:{})});
    return {tab,eventTabId,dedicated,created:true};
  }finally{historyOpening=false;}
}
let historyRetry=null;
function retryHistory(attempt,epoch,version){
  if(historyRetry||attempt>=6||typeof setTimeout!=='function')return;
  const retry={epoch,version};
  historyRetry=retry;
  setTimeout(()=>{
    if(historyRetry!==retry)return;
    historyRetry=null;
    if(epoch!==observerStartEpoch||version!==collectorBindingVersion)return;
    return checkPredictHistory(true,attempt+1).catch(()=>{});
  },Math.min(500*2**attempt,8000));
}
function checkPredictHistory(automatic,attempt=0){
  if(historyTask)return historyTask;
  const epoch=automatic?observerStartEpoch:null,version=automatic?collectorBindingVersion:null;
  const check={};
  historyTask=collectPredictHistory(automatic,check).catch(()=>({status:'history_unavailable'})).then(async result=>{
    if(!automatic||epoch!==observerStartEpoch||version!==collectorBindingVersion||!chrome.storage.session)return result;
    if(historyRetry&&(historyRetry.epoch!==epoch||historyRetry.version!==version))historyRetry=null;
    if(result.status==='submission_pending'||check.recent&&result.status!=='no_known_receipts')
      retryHistory(attempt,epoch,version);
    if(['inactive','no_known_receipts'].includes(result.status))return result;
    const reason=result.status!=='history_checked'?result.status:result.updated?'receipt_updated':
      check.matched?'fill_matched':'no_verified_change';
    const session=chrome.storage.session;
    const prior=(await session.get('predictHistoryStatus')).predictHistoryStatus;
    if(epoch===observerStartEpoch&&version===collectorBindingVersion)
      await session.set({predictHistoryStatus:{checkedAt:Date.now(),reason,
        readAt:check.readAt??prior?.readAt??null,rowUpdatedAt:check.readAt?check.rowUpdatedAt??null:prior?.rowUpdatedAt??null}});
    return result;
  }).finally(()=>{historyTask=null;});
  return historyTask;
}
async function collectPredictHistory(automatic,check){
  if(!ownExecution)return {status:'ledger_unavailable'};
  const epoch=automatic?observerStartEpoch:null,version=automatic?collectorBindingVersion:null;
  if(automatic&&observerBoot&&!await observerBoot)return {status:'inactive'};
  const owner=automatic?await chrome.storage.local.get(['enabled','collectorCommandId','cyclePublicOnly']):null;
  if(automatic&&(owner.cyclePublicOnly||owner.enabled!==true||!Number.isSafeInteger(owner.collectorCommandId)||owner.collectorCommandId<1))return {status:'inactive'};
  const quiet=()=>(!automatic||epoch===observerStartEpoch&&version===collectorBindingVersion)
    &&![...privateRequests].some(record=>record.event==='COMMIT')&&autoSession?.status().state!=='submitting';
  if(!quiet())return {status:'submission_pending'};
  const book=await ownExecution.readBook(null,null,{includeHistory:true});
  if(!book.ledgerId)return {status:'ledger_unavailable'};
  const orderIds=[],settled=[];
  for(const target of book.readTargets){
    if(target.state!=='SETTLED'||target.lastReceipt.feeCents===null)orderIds.push(target.brokerOrderId);
    else if(target.marketWindow)settled.push(target.brokerOrderId);
  }
  // Hints omit local identifiers. Maintain the association after rejecting
  // unsupported terms, and never interpret an aggregate count as a receipt.
  const session=chrome.storage?.session;
  const comparisons=book.historyComparisons||[];
  const known=new Map(book.readTargets.map(t=>[t.brokerOrderId,t]));
  if(!orderIds.length&&!comparisons.length&&!settled.length)return {status:'no_known_receipts'};
  const progress=automatic?(await chrome.storage.local.get('predictHistoryProgress')).predictHistoryProgress:null;
  const due=automatic?historySchedule(book.historyMarketEnds,Date.now()):null;
  const pending=book.historyPendingAt;
  const age=Date.now()-pending;
  const recent=automatic&&session&&Number.isSafeInteger(pending)&&age>=0&&age<1200000;
  check.recent=recent&&age<45000;
  const scheduled=due!==null&&progress?.completed!==due;
  // A verified payout can be corrected later. Use a bounded rotating tail
  // behind unresolved IDs, leaving ordinary observer ticks free of this work.
  const settlementIds=[];
  const cursorKey=automatic?'predictSettlementCursor':'manualSettlementCursor';
  let nextSettlement=null;
  if(settled.length&&(!automatic||scheduled)){
    const cursor=(await chrome.storage.local.get(cursorKey))[cursorKey];
    const first=Number.isSafeInteger(cursor)&&cursor>=0&&cursor<settled.length?cursor:settled.length-1;
    const count=Math.min(16,settled.length);
    for(let i=0;i<count;i++)settlementIds.push(settled[(first-i+settled.length)%settled.length]);
    // Each replacement can disclose one settled card. A coprime stride lets
    // every ID lead a batch, even when the queue size is a multiple of 16.
    const gcd=(a,b)=>b?gcd(b,a%b):a;
    let stride=count;
    while(gcd(stride,settled.length)!==1)stride--;
    nextSettlement=(first-stride+settled.length)%settled.length;
  }
  const immediate=recent&&(!progress?.refreshedThrough||pending>progress.refreshedThrough);
  const needsRefresh=scheduled||immediate;
  const refreshAt=immediate?Math.max(pending,scheduled?due:0):scheduled?due:null;
  // Corroboration is not settlement. Recheck those terms on a scheduled
  // document replacement, without polling matched rows on ordinary ticks.
  const unresolved=comparisons.filter(row=>(!automatic||!row.matched||
    session&&scheduled&&Date.parse(row.marketWindow?.end)+300000<=due)&&PredictHistory.confirmationHints([row]).length);
  const cursor=Number.isSafeInteger(progress?.cursor)&&progress.cursor>=0?progress.cursor%unresolved.length||0:0;
  const targets=unresolved.slice(cursor,cursor+256);
  if(targets.length<256)targets.push(...unresolved.slice(0,Math.min(cursor,256-targets.length)));
  const candidates=targets.flatMap(row=>PredictHistory.confirmationHints([row]).map(hint=>({attemptId:row.attemptId,hint})));
  const confirmations=candidates.map(item=>item.hint);
  if(!orderIds.length&&!confirmations.length&&!settlementIds.length)return {status:unresolved.length||comparisons.some(row=>!row.matched)?'history_terms_unverified':'no_known_receipts'};
  const target=await resolveHistoryTab(automatic?owner.collectorCommandId:null,quiet,refreshAt);
  if(!target)return {status:'history_tab_required'};
  if(target.created)return {status:'history_opening'};
  const {tab,dedicated,previous}=target,navigation=tabNavigationVersions.get(tab.id)||0;
  const sameTab=()=>navigation===(tabNavigationVersions.get(tab.id)||0);
  const canExpand=dedicated&&tab.active===false;
  const canRefresh=needsRefresh&&canExpand&&!!chrome.tabs.reload;
  if(needsRefresh&&!canRefresh)return {status:'history_refresh_deferred'};
  let refreshed=false;
  let document=null,updated=0,corroborated=0;
  // The bridge accepts at most 256 exact, already-owned IDs per read. Each batch
  // has a separate deadline, navigation check and ledger write. Absence carries no outcome.
  const batches=[];
  for(let i=0;i<orderIds.length;i+=256)batches.push(orderIds.slice(i,i+256));
  if(!batches.length&&confirmations.length)batches.push([]);
  if(settlementIds.length)batches.push(settlementIds);
  for(const [offset,batch] of batches.entries()){
    const [before,authority,inWindow]=await Promise.all([chrome.tabs.get(tab.id),
      canExpand?session.get(['dedicatedHistoryId','offeredHistory']):null,sameHistoryWindow(target.eventTabId,tab.windowId)]);
    if(!inWindow||!quiet()||!sameTab()||before.id!==tab.id||!historyTabReady(before,tab.windowId)
      ||canExpand&&(before.active!==false||authority.dedicatedHistoryId!==tab.id||authority.offeredHistory!==owner.collectorCommandId))
      return {status:'history_unverified',updated};
    const requestId=crypto.randomUUID(),requestStartedAt=Date.now();
    const knownHints=canExpand?batch.flatMap(id=>{
      const target=known.get(id);
      return target?.marketWindow&&(needsRefresh||['UNKNOWN','PENDING','PARTIALLY_FILLED'].includes(target.state))
        ?PredictHistory.confirmationHints([target]):[];
    }):[];
    let receipt;
    const pending=new Promise((resolve,reject)=>{
      predictHistoryRequests.set(requestId,{tabId:tab.id,url:tab.url,resolve});
      chrome.tabs.sendMessage(tab.id,{type:'predictHistoryRead',requestId,orderIds:batch,
        ...(canRefresh&&offset===0?{checkRefresh:true}:{}),
        ...(offset===0&&confirmations.length?{confirmations}:{}),
        ...(knownHints.length?{knownHints}:{}),
        ...(canExpand&&(knownHints.length||offset===0&&confirmations.length)
          &&(!canRefresh||previous?.tabId===tab.id&&previous.due===refreshAt)?{expandMatching:true}:{})},
        {frameId:0,...(target.documentId?{documentId:target.documentId}:{})}).catch(reject);
    });
    try{receipt=await messageDeadline(pending,2000);}
    catch{return {status:'history_unverified',updated};}
    finally{predictHistoryRequests.delete(requestId);}
    const {result,documentId,receivedAt}=receipt;
    const [after,stillInWindow]=await Promise.all([chrome.tabs.get(tab.id),sameHistoryWindow(target.eventTabId,tab.windowId)]);
    const isCurrent=()=>stillInWindow&&quiet()&&sameTab()&&after.id===tab.id&&historyTabReady(after,tab.windowId);
    if(!isCurrent()||target.documentId&&documentId!==target.documentId||document!==null&&document!==documentId
      ||result?.requestId!==requestId||!Number.isSafeInteger(result.observedAt)
      ||!Array.isArray(result.rows)||result.rows.length>batch.length||!result.rows.every(row=>batch.includes(row?.brokerOrderId)))
      return {status:'history_unverified',updated};
    document=documentId;
    if(result.observedAt<requestStartedAt||receivedAt<result.observedAt||Date.now()-result.observedAt>=5000)
      return {status:'history_unverified',updated};
    // A worker can stop between persisting the marker and requesting reload.
    // Only a later scheduled read may re-enter the guarded navigation below.
    if(previous?.tabId===tab.id&&document===previous.documentId
      &&!(offset===0&&needsRefresh&&refreshAt>previous.due))return {status:'history_refresh_pending'};
    if(offset===0&&canRefresh){
      const waiting=previous?.tabId===tab.id&&previous.due===refreshAt;
      const readable=waiting&&document!==previous.documentId&&result.readSafe===true;
      if(!readable&&result.refreshSafe!==true||after.active!==false)return {status:'history_refresh_deferred'};
      if(waiting&&document!==previous.documentId){
        refreshed=true;
      }else{
        const latest=await chrome.tabs.get(tab.id);
        if(!isCurrent()||latest.id!==tab.id||latest.active!==false||!historyTabReady(latest,tab.windowId))return {status:'history_refresh_deferred'};
        await chrome.storage.session.set({predictHistoryReload:{due:refreshAt,tabId:tab.id,documentId:document}});
        try{
          const [final,authority,inWindow]=await Promise.all([chrome.tabs.get(tab.id),session.get(['dedicatedHistoryId','offeredHistory']),
            sameHistoryWindow(target.eventTabId,tab.windowId)]);
          if(!inWindow||!isCurrent()||authority.dedicatedHistoryId!==tab.id||authority.offeredHistory!==owner.collectorCommandId
            ||final.id!==tab.id||final.active!==false||!historyTabReady(final,tab.windowId)){
            await chrome.storage.session.set({predictHistoryReload:null});
            return {status:'history_refresh_deferred'};
          }
          await chrome.tabs.reload(tab.id);
        }catch{
          await chrome.storage.session.set({predictHistoryReload:null});
          return {status:'history_unverified',updated};
        }
        return {status:'history_refresh_pending'};
      }
    }
    if(offset===0&&canExpand&&!target.documentId){
      await session.set({dedicatedHistoryDocument:{id:tab.id,windowId:tab.windowId,documentId}});
      if(!await sameHistoryWindow(target.eventTabId,tab.windowId)||!isCurrent())return {status:'history_unverified',updated};
    }
    check.readAt=result.observedAt;
    if(offset===0&&Number.isSafeInteger(result.corroborated)&&result.corroborated>0&&result.corroborated<=confirmations.length)
      corroborated=result.corroborated;
    if(offset===0&&result.matches!==undefined){
      if(!Array.isArray(result.matches)||result.matches.length!==corroborated
        ||!result.matches.every(m=>Number.isSafeInteger(m?.index)&&m.index>=0&&m.index<candidates.length))
        return {status:'history_unverified',updated};
      if(corroborated){
        const matches=result.matches.map(({index,priceCents,feeCents})=>({attemptId:candidates[index].attemptId,priceCents,feeCents}));
        const count=await ownExecution.recordHistoryFills({ledgerId:book.ledgerId,revision:book.revision,
          observedAt:result.observedAt,matches,isCurrent});
        if(count===null||!isCurrent())return {status:'history_unverified',updated};
        check.matched=true;
      }
    }
    if(!batch.length)continue;
    const count=await ownExecution.reconcilePredictHistory({rows:result.rows,binding:{documentId,collectorCommandId:0,generation:navigation},
      requestId,requestStartedAt,observedAt:result.observedAt,receivedAt,isCurrent});
    if(count===null)return {status:'history_unverified',updated};
    updated+=count;
    if(count===1&&result.rows.length===1&&Number.isSafeInteger(result.rows[0].sourceUpdatedAt))
      check.rowUpdatedAt=result.rows[0].sourceUpdatedAt;
  }
  if(nextSettlement!==null&&quiet()&&sameTab()&&settled.length>1)
    await chrome.storage.local.set({[cursorKey]:nextSettlement});
  if(automatic&&quiet()&&sameTab()&&(refreshed||unresolved.length>256)){
    await chrome.storage.local.set({predictHistoryProgress:{
      ...(refreshed&&scheduled?{completed:due}:progress?.completed?{completed:progress.completed}:{}),
      ...(refreshed&&immediate?{refreshedThrough:pending}:progress?.refreshedThrough?{refreshedThrough:progress.refreshedThrough}:{}),
      cursor:unresolved.length>256?(cursor+targets.length)%unresolved.length:0}});
    if(refreshed)await chrome.storage.session.set({predictHistoryReload:null});
  }
  return {status:'history_checked',updated,...(confirmations.length?{corroborated}:{})};
}
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if(sender.id===chrome.runtime.id&&['sidepanel.html','popup.html','settings.html'].some(page=>sender.url===chrome.runtime.getURL(page))
    &&Object.keys(message).length===1){
    if(message.type==='OBSERVER_CANCEL_START'){cancelObserverStart();reply({status:'received'});return false;}
    if(message.type==='OBSERVER_START'){
      updateEpoch++;
      startObserver().then(value=>reply(value.status==='started'?{status:'started'}:value),
        ()=>reply({status:'observations_not_ready',reason:'observations_unavailable'}));
      return true;
    }
  }
  if(sender.id===chrome.runtime.id&&['sidepanel.html','popup.html'].some(page=>sender.url===chrome.runtime.getURL(page))
    &&Object.keys(message).length===1&&['PREDICT_ACTIVITY_READ','PREDICT_ACTIVITY_STATUS'].includes(message.type)){
    const task=message.type==='PREDICT_ACTIVITY_READ'?backfillPredictActivity():predictActivityStatus();
    task.then(reply,()=>reply({status:'history_unavailable'}));return true;
  }
  if(message.type==='PREDICT_HISTORY_RESULT'){
    const pending=predictHistoryRequests.get(message.requestId);
    if(pending&&sender.id===chrome.runtime.id&&sender.tab?.id===pending.tabId&&sender.frameId===0
      &&sender.url===pending.url&&PredictHistory.isHistoryUrl(sender.url)
      &&typeof sender.documentId==='string'&&sender.documentId){
      pending.resolve({result:message,documentId:sender.documentId,receivedAt:Date.now()});
    }
    return false;
  }
  if(sender.id===chrome.runtime.id&&['sidepanel.html','popup.html','settings.html'].some(page=>sender.url===chrome.runtime.getURL(page))
    &&['COMPANION_STATUS','COMPANION_ENSURE'].includes(message.type)){
    if(Object.keys(message).some(key=>!['type','retry'].includes(key))||message.retry!==undefined&&typeof message.retry!=='boolean'){
      reply({state:'blocked',code:'HOST_PROTOCOL_REJECTED'});return false;
    }
    if(message.type==='COMPANION_STATUS'){reply(companionStartup?.status()||{state:'unavailable',code:'HOST_TRANSPORT_UNAVAILABLE'});return false;}
    ensureCompanion({retry:message.retry===true}).then(reply,()=>reply({state:'blocked',code:'HOST_TRANSPORT_UNAVAILABLE'}));return true;
  }
  if(sender.id===chrome.runtime.id&&['sidepanel.html','popup.html','settings.html'].some(page=>sender.url===chrome.runtime.getURL(page))
    &&['RESEARCH_ENTRY_STATUS','RESEARCH_ENTRY_SET'].includes(message.type)){
    if(message.type==='RESEARCH_ENTRY_SET'){
      if(typeof message.roundKey!=='string'||!message.roundKey||!['none','filled','unknown'].includes(message.state)||typeof message.hold!=='boolean'){
        reply({blocked:true,confirmed:false});return false;
      }
      mutateResearchEntry(message).then(reply,()=>reply({blocked:true,confirmed:false}));return true;
    }
    readResearchEntry(message.roundKey).then(reply,()=>reply({...entryView(message.roundKey),blocked:true,entry:null}));return true;
  }
  if(sender.id===chrome.runtime.id&&['sidepanel.html','popup.html'].some(page=>sender.url===chrome.runtime.getURL(page))
    &&message.type==='OWN_HISTORY_READ'){
    readPredictHistory().then(reply,()=>reply({status:'history_unavailable'}));return true;
  }
  if(sender.id===chrome.runtime.id&&['sidepanel.html','popup.html','settings.html'].some(page=>sender.url===chrome.runtime.getURL(page))
    &&['OWN_POOL_STATUS','OWN_POOL_ENROLL','OWN_POOL_UPDATE'].includes(message.type)){
    if(message.type==='OWN_POOL_UPDATE'){
      if(!ownExecution){reply({saved:false,reason:'own_ledger_unavailable'});return false;}
      if(workingBudgetSavePending){reply({saved:false,reason:'working_budget_save_pending'});return false;}
      const stoppedState=()=>{
        const status=workflow?.status();
        if(!['stopped','completed'].includes(status?.state)||status.stopPending||status.recoveryPending
          ||pendingWorkflowStart||automaticArmPending||['armed','submitting'].includes(autoSession?.status().state)
          ||[...privateRequests].some(record=>record.event==='COMMIT'))return null;
        return status.state==='stopped'&&status.reason==='user_stopped'?'confirmed_stopped':status.state;
      };
      if(!stoppedState()){reply({saved:false,reason:'working_budget_not_stopped'});return false;}
      workingBudgetSavePending=true;
      ownExecution.updateDeclaredPoolCap(message.declaredCapCents,stoppedState).then(
        book=>({saved:true,book}),
        error=>({saved:false,reason:['declared_pool_required','working_budget_amount_invalid','working_budget_not_stopped','working_budget_submission_pending'].includes(error.message)
          ?error.message:'own_ledger_unavailable'})
      ).finally(()=>{workingBudgetSavePending=false;}).then(reply);
      return true;
    }
    (async()=>{
      const state=await chrome.storage.local.get('observation');
      if(message.type==='OWN_POOL_ENROLL'){
        if(!ownExecution||message.declared!==true||message.noUnconfirmedAppOrders!==true||!Number.isSafeInteger(message.declaredCapCents)||message.declaredCapCents<1
          ||!['stopped','completed'].includes(workflow?.status().state)||workflow.status().stopPending||workflow.status().recoveryPending)throw Error('declaration_not_verified');
        await ownExecution.enrollDeclaredPool({declared:true,ledgerId:'ledger-'+crypto.randomUUID(),accountScope:'pool-'+crypto.randomUUID(),declaredCapCents:message.declaredCapCents});
      }
      const book=await ownBook(state.observation,null,{waitForSettlementHistory:true});
      if(message.type!=='OWN_POOL_STATUS'||!book.ledgerId||typeof OwnExecution.submissionIntervalReport!=='function')return book;
      const history=await ownExecution.readBook(null,null,{includeEntrySubmissions:true});
      if(history.ledgerId!==book.ledgerId||history.revision!==book.revision||!Array.isArray(history.entrySubmissions))return book;
      return {...book,submissionIntervals:OwnExecution.submissionIntervalReport(history.entrySubmissions)};
    })().then(reply,()=>reply(ownUnavailable()));return true;
  }
  if(message.type==='WORKFLOW_RECHECK_BUY'){
    if(sender.id!==chrome.runtime.id||!['sidepanel.html','popup.html'].some(page=>sender.url===chrome.runtime.getURL(page)))return false;
    const refuse=()=>reply({workflow:workflow?.status(),reason:'private_identity_unverified'});
    if(!workflow?.recheckBuy||Object.keys(message).sort().join(',')!=='checkId,roundKey,type'
      ||typeof message.checkId!=='string'||typeof message.roundKey!=='string'||!message.roundKey){
      refuse();return false;
    }
    workflow.recheckBuy(message.checkId,message.roundKey).then(reply,refuse);return true;
  }
  if(sender.id===chrome.runtime.id&&['sidepanel.html','popup.html','settings.html'].some(page=>sender.url===chrome.runtime.getURL(page))
    &&['WORKFLOW_STATUS','WORKFLOW_START','WORKFLOW_STOP'].includes(message.type)){
    if(message.type==='WORKFLOW_START'&&workingBudgetSavePending){
      reply({...workflow?.status(),reason:'working_budget_save_pending'});return false;
    }
    const dependencyStop=message.type==='WORKFLOW_STOP'&&message.origin==='collector_dependency';
    if(message.type==='WORKFLOW_STOP'){
      const keys=dependencyStop?['type','origin','collectorCommandId']:['type'];
      if(Object.keys(message).some(key=>!keys.includes(key))||dependencyStop&&message.collectorCommandId!==null
        &&(!Number.isSafeInteger(message.collectorCommandId)||message.collectorCommandId<1)){
        reply({state:'paused',reason:'workflow_unavailable'});return false;
      }
      if(!dependencyStop)revokeWorkflowStopAuthority();
    }
    if(message.type==='WORKFLOW_START'&&!pendingWorkflowStart&&workflow?.status().state!=='starting')revokeSettlementAuthority();
    const task=!workflow?Promise.resolve({state:'paused',reason:'workflow_unavailable'}):message.type==='WORKFLOW_START'?startPanelWorkflow(message)
      :dependencyStop?workflow.stopForCollectorDependency(()=>collectorDependencyCurrent(message.collectorCommandId),revokeWorkflowStopAuthority)
        :message.type==='WORKFLOW_STOP'?workflow.stop():panelWorkflowStatus();
    task.then(reply,()=>reply({state:'paused',reason:'workflow_unavailable'}));return true;
  }
  if(message.type==='autoIntervention'&&sender.id===chrome.runtime.id&&sender.frameId===0&&sender.tab
    &&/^https:\/\/robinhood\.com\/events\/[A-Za-z0-9-]+(?:\?|$)/.test(sender.url||sender.tab.url||'')){
    chrome.storage.local.get('eventTabId').then(state=>{
      if(state.eventTabId===sender.tab.id){
        if(pendingWorkflowStart?.autoWindow&&!pendingWorkflowStart.handedOff)pendingWorkflowStart.stopped=true;
        revokeSettlementAuthority();autoSession?.disarm('manual_intervention');
      }reply({status:'received'});
    });return true;
  }
  if(sender.id===chrome.runtime.id&&['sidepanel.html','popup.html'].some(page=>sender.url===chrome.runtime.getURL(page))
    &&message.type==='AUTO_BUY'){
    const run=workflow?.status();
    if(!autoSession||run?.mode!=='auto'||run.state!=='running'||run.purpose==='ratings_only'
      ||run.stopPending||run.recoveryPending||run.entryRecoveryPending){reply(automaticStatus());return false;}
    Promise.resolve(autoSession.buy(message)).then(reply,()=>reply(automaticStatus()));return true;
  }
  if(sender.id===chrome.runtime.id&&['sidepanel.html','popup.html','settings.html'].some(page=>sender.url===chrome.runtime.getURL(page))
    &&['AUTO_STATUS','AUTO_ARM','AUTO_DISARM'].includes(message.type)){
    if(message.type==='AUTO_DISARM'){
      const status=workflow?.status();
      if(pendingWorkflowStart?.autoWindow&&!pendingWorkflowStart.handedOff)revokeWorkflowStopAuthority();
      if(status?.mode==='auto'&&(['starting','running'].includes(status.state)||status.recoveryPending||autoSession?.ownedRolloverHold?.())){
        revokeWorkflowStopAuthority();
        void workflow.stop('stopped','user_stopped');
      }else{revokeSettlementAuthority();autoSession?.disarm('user_disarmed');}
      reply(automaticStatus());return false;
    }
    (async()=>{
      if(!autoSession)return automaticStatus();
      if(message.type==='AUTO_ARM'&&!companionReady())return {...automaticStatus(),state:'paused',reason:'companion_not_ready',canArm:false};
      if(message.type==='AUTO_ARM'){
        if(pendingWorkflowStart?.autoWindow||workflow?.firstForecastPending?.())return automaticStatus();
        if(workingBudgetSavePending)return {...automaticStatus(),state:'paused',reason:'working_budget_save_pending',canArm:false};
        automaticArmPending++;
        try{
          await ratingsFenceBoot;
          if(workflow?.firstForecastPending?.())return automaticStatus();
          if(manualPriorOrderScope()||ratingsHold())return {...automaticStatus(),state:'paused',reason:'own_submission_unresolved',canArm:false};
          revokeSettlementAuthority();await autoSession.arm(message.limits);
        }finally{automaticArmPending--;}
      }
      else if(!['armed','submitting'].includes(autoSession.status().state)
        &&(Date.now()-automaticReadAt>=1000||Date.now()<automaticReadAt))await automaticContext(true);
      return automaticStatus();
    })().then(reply,()=>reply({state:'paused',reason:'automatic_control_unavailable',canArm:false}));return true;
  }
  if(sender.id===chrome.runtime.id&&sender.url===chrome.runtime.getURL('sidepanel.html')&&message.type==='catchUp'){
    chrome.storage.local.get(['enabled','eventTabId']).then(async state=>{
      if(!state.enabled||!Number.isInteger(state.eventTabId))return {status:'inactive'};
      return messageDeadline(chrome.tabs.sendMessage(state.eventTabId,{type:'catchUp'}),1800);
    }).then(reply,()=>reply({status:'unavailable'}));return true;
  }
  if(sender.id===chrome.runtime.id&&['sidepanel.html','popup.html'].some(page=>sender.url===chrome.runtime.getURL(page))&&message.type==='privateTicket'){
    if(message.event==='READ'&&['armed','submitting'].includes(autoSession?.status().state)){
      const age=Date.now()-automaticReadAt;
      reply(age>=0&&age<5000&&automaticRead?.privateReply?automaticRead.privateReply:{status:{kind:'PAUSED',reason:'automatic_read_pending'}});return false;
    }
    if(message.event!=='READ'){
      revokeSettlementAuthority();
      // Only the worker can hold a rollover. Coalesce a panel notification only while
      // the exact worker pause is still confirmed and no order can be in flight.
      const hold=message.event==='PAUSE'&&message.origin==='execution_incident'&&autoSession?.ownedRolloverHold?.();
      const run=hold&&workflow?.status(),at=Date.now();
      const sameIncident=hold&&run?.mode==='auto'&&run.stopPending===false&&(run.state==='running'||run.recoveryPending)
        &&hold.roundKey===message.pausedRoundKey&&run.deadline===message.pausedDeadline
        &&Number.isSafeInteger(message.expiresAt)&&at<message.expiresAt&&message.expiresAt<=at+2000;
      if(sameIncident&&confirmedAutoPause?.hold===hold&&confirmedAutoPause.current()){
        reply({status:{kind:'PAUSED',reason:'pending_next_cycle'}});return false;
      }
      if(!sameIncident)autoSession?.disarm('manual_action');
    }
    Promise.resolve().then(()=>requestPrivate(message,true)).then(reply);return true;
  }
  if (sender.id === chrome.runtime.id && ['sidepanel.html','popup.html','settings.html']
    .some(page=>sender.url===chrome.runtime.getURL(page)) && message.type==='cancelCapture') {
    publicCapture?.cancel();reply({status:'cancelled'});return false;
  }
  if (sender.id === chrome.runtime.id && sender.url === chrome.runtime.getURL('sidepanel.html')
    && message.type === 'captureFallback') {
    if (!publicCapture) {reply({status:'unavailable',reason:'Capture module unavailable'});return false;}
    publicCapture.run().then(reply,()=>reply({status:'unavailable',reason:'Capture unavailable'}));
    return true;
  }
  if (sender.id === chrome.runtime.id && sender.url === chrome.runtime.getURL('sidepanel.html')
    && message.type === 'panelTick') {
    collectFromVisiblePanel().then(reply,()=>reply({status:'unavailable'}));
    return true;
  }
  if (sender.id !== chrome.runtime.id || !sender.tab?.url?.startsWith('https://robinhood.com/')) {
    return false;
  }
  handleMessage(message, sender).then(reply, () => reply(message.type==='checkTab'?false:{status:'unavailable'}));
  return true;
});
if (chrome.sidePanel?.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({openPanelOnActionClick:true}).catch(()=>{});
}
